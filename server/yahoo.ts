// Yahoo Finance（非公式 API: yahoo-finance2）からの取得。キー不要・個人利用向け。
// 仕様変更で突然取れなくなることがあるため、呼び出し側で FMP にフォールバックする。
import { tx } from './lang.ts';
import YahooFinance from 'yahoo-finance2';
import { ExtendedCookieJar } from 'yahoo-finance2/lib/cookieJar';
import { CookieJar, MemoryCookieStore } from 'tough-cookie';
import type { AnalystData, Bar, Earnings, HeatItem, NewsItem, PriceTarget, Quote, Valuation } from '../src/types.ts';
import { MAJOR_SECTOR, SECTOR_JA } from './universe.ts';
import { cached, HOUR, MIN, storeGet, storePut } from './cache.ts';

import { AsyncLocalStorage } from 'node:async_hooks';

// Yahoo は株価以外（quoteSummary など）に「crumb」という認証用の文字列とクッキーを求める。
// ライブラリの既定では全クライアントで 1 つのクッキー置き場を共有し、crumb の取得も共有されるため、
// Workers では別のリクエストが始めた取得を待って止まる。かといって毎回取り直すと Yahoo に制限される（429）。
// そこで、取れたクッキーと crumb を「文字列として」メモリと KV に保存し、リクエストごとに新しい置き場へ読み込む
const newClient = (jar = new ExtendedCookieJar()) => new YahooFinance({ suppressNotices: ['yahooSurvey'], cookieJar: jar });
const shared = newClient();
const perRequest = new AsyncLocalStorage<InstanceType<typeof YahooFinance>>();

const JAR_KEY = 'yf:jar:v1';
const JAR_TTL_SEC = 7 * 24 * 3600; // crumb は長く使える。取り直す回数を減らす（Yahoo に制限されやすいため）
let jarMemo: { json: string; crumb: string; exp: number } | null = null;

const crumbOf = (data: { cookies?: { key?: string; value?: string }[] } | null) => data?.cookies?.find((c) => c.key === 'crumb')?.value ?? '';

async function loadJar(): Promise<{ jar: ExtendedCookieJar; crumb: string }> {
  let json = jarMemo && jarMemo.exp > Date.now() ? jarMemo.json : null;
  if (!json) json = await storeGet(JAR_KEY);
  const store = new MemoryCookieStore();
  let crumb = '';
  if (json) {
    try {
      const data = JSON.parse(json);
      CookieJar.deserializeSync(data, store);
      crumb = crumbOf(data);
      if (!jarMemo || jarMemo.json !== json) jarMemo = { json, crumb, exp: Date.now() + JAR_TTL_SEC * 1000 };
    } catch {
      /* 壊れていたら取り直す */
    }
  }
  return { jar: new ExtendedCookieJar(store), crumb };
}

async function saveJar(jar: ExtendedCookieJar, before: string) {
  const data = jar.serializeSync() as { cookies?: { key?: string; value?: string }[] } | undefined;
  const crumb = crumbOf(data ?? null);
  if (!crumb || crumb === before) return; // crumb が新しく取れたときだけ保存する（KV の書き込みを減らす）
  const json = JSON.stringify(data);
  jarMemo = { json, crumb, exp: Date.now() + JAR_TTL_SEC * 1000 };
  await storePut(JAR_KEY, json, JAR_TTL_SEC);
}

// crumb の取得を Yahoo に断られた（429）ら、10 分間は crumb が要る呼び出し（quote・quoteSummary）をやめる。
// Workers の送信元 IP は多くの利用者と共有なので、繰り返すと制限が長引く。止めている間は crumb なしの
// chart やほかの取得元（Finnhub・FMP）を使う。止める期限は数値として KV にも置き、ほかのインスタンスと共有する
const BLOCK_KEY = 'yf:crumb-block';
let crumbBlockedUntil = 0;
let blockCheckedAt = 0;

export class YahooBlocked extends Error {}

async function refreshBlock() {
  if (Date.now() - blockCheckedAt < 60_000) return;
  blockCheckedAt = Date.now();
  const v = Number(await storeGet(BLOCK_KEY));
  if (v > crumbBlockedUntil) crumbBlockedUntil = v;
}

function noteCrumbError(e: unknown) {
  const m = e instanceof Error ? e.message : String(e);
  if (/crumb/i.test(m) && /429|Too Many/i.test(m)) {
    crumbBlockedUntil = Date.now() + 10 * 60_000;
    void storePut(BLOCK_KEY, String(crumbBlockedUntil), 15 * 60);
  }
}

/** crumb が要る呼び出し用のクライアント。止めている間はすぐ失敗し、429 を受けたら止める */
export function yahooCrumb(): InstanceType<typeof YahooFinance> {
  if (Date.now() < crumbBlockedUntil) {
    throw new YahooBlocked(tx('Yahoo の認証が一時的に制限されています（数分で戻ります）', 'Yahoo auth is temporarily rate-limited (back in a few minutes)'));
  }
  const c = client();
  return new Proxy(c, {
    get(target, prop) {
      const v = (target as unknown as Record<string | symbol, unknown>)[prop];
      if (typeof v !== 'function') return v;
      return (...args: unknown[]) =>
        Promise.resolve((v as (...a: unknown[]) => unknown).apply(target, args)).catch((e: unknown) => {
          noteCrumbError(e);
          throw e;
        });
    },
  });
}

/** Workers 用: リクエストごとに、保存しておいたクッキーと crumb を読み込んだ Yahoo クライアントを使う */
export async function withYahooSession<T>(fn: () => Promise<T>): Promise<T> {
  const [{ jar, crumb }] = await Promise.all([loadJar(), refreshBlock().catch(() => {})]);
  try {
    return await perRequest.run(newClient(jar), fn);
  } finally {
    await saveJar(jar, crumb).catch(() => {});
  }
}
// Workers では全リクエスト共通のクライアントは使わない（共有すると crumb の取得を待ち合って止まる）。
// リクエストごとのクライアントが見つからないときは、保存してある crumb でその場で作る
const IS_WORKERS = typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers';
function ephemeral() {
  console.warn('yahoo: no per-request client; creating one');
  const store = new MemoryCookieStore();
  try {
    if (jarMemo) CookieJar.deserializeSync(JSON.parse(jarMemo.json), store);
  } catch {
    /* 空の置き場で始める */
  }
  return newClient(new ExtendedCookieJar(store));
}
const client = () => perRequest.getStore() ?? (IS_WORKERS ? ephemeral() : shared);

/** 指数・先物・為替など、記号をそのまま渡すときに使う（BRK.B の変換をしない） */
export const yahooRaw = client;

/** Yahoo はクラス株を BRK-B のようにハイフンで表す */
const ySym = (s: string) => s.replace('.', '-');

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : typeof v === 'string' ? v : null);

type RawQuote = Record<string, unknown>;

function toQuote(q: RawQuote): Quote {
  const price = num(q.regularMarketPrice) ?? 0;
  const state = String(q.marketState ?? '');
  const src = String(q.quoteSourceName ?? '');
  const realtime = /real\s*time/i.test(src);
  const delay = num(q.exchangeDataDelayedBy) ?? 0;
  // 時間外の価格（プレ / アフター）
  const isPre = state === 'PRE';
  const ext = isPre ? num(q.preMarketPrice) : state === 'REGULAR' ? null : num(q.postMarketPrice);
  const extPct = isPre ? num(q.preMarketChangePercent) : ext !== null ? num(q.postMarketChangePercent) : null;
  return {
    symbol: String(q.symbol),
    name: String(q.longName ?? q.shortName ?? q.symbol),
    price,
    change: num(q.regularMarketChange) ?? 0,
    changePercent: num(q.regularMarketChangePercent) ?? 0,
    previousClose: num(q.regularMarketPreviousClose) ?? price,
    dayLow: num(q.regularMarketDayLow) ?? price,
    dayHigh: num(q.regularMarketDayHigh) ?? price,
    yearLow: num(q.fiftyTwoWeekLow) ?? price,
    yearHigh: num(q.fiftyTwoWeekHigh) ?? price,
    marketCap: num(q.marketCap),
    volume: num(q.regularMarketVolume),
    exchange: String(q.fullExchangeName ?? q.exchange ?? ''),
    time: iso(q.regularMarketTime),
    marketState: state || null,
    feed: realtime ? `リアルタイム（${src.replace(/\s*Real\s*Time\s*Price/i, '') || 'Yahoo'}）` : delay ? `${delay}分遅延` : 'Yahoo',
    realtime,
    extPrice: ext,
    extChangePercent: extPct,
    extLabel: ext === null ? null : isPre ? 'プレ' : 'アフター',
  };
}

/** 複数銘柄の現在値を 1 回の呼び出しで取得（10 秒キャッシュ） */
export async function yahooQuotes(symbols: string[]): Promise<Record<string, Quote>> {
  const key = [...symbols].sort().join(',');
  return cached(`yf:quotes:${key}`, 10_000, async () => {
    const rows = (await yahooCrumb().quote(symbols.map(ySym), {}, { validateResult: false })) as unknown as RawQuote[];
    const out: Record<string, Quote> = {};
    for (const r of rows ?? []) {
      if (!r || r.regularMarketPrice === undefined) continue;
      const q = toQuote(r);
      const orig = symbols.find((s) => ySym(s) === String(r.symbol).toUpperCase()) ?? q.symbol;
      out[orig] = { ...q, symbol: orig };
    }
    return out;
  });
}

/** crumb なしで取れる現在値（chart の meta）。Yahoo の quote が使えないときの代わり（15 秒キャッシュ） */
export function yahooChartQuote(symbol: string, raw = false): Promise<Quote> {
  return cached(`yf:cq:${symbol}`, 15_000, async () => {
    const c = (await client().chart(raw ? symbol : ySym(symbol), { period1: new Date(Date.now() - 5 * 86400_000), interval: '1d' }, { validateResult: false })) as {
      meta?: Record<string, unknown>;
    };
    const m = c.meta ?? {};
    const price = num(m.regularMarketPrice);
    if (price === null) throw new Error(tx('Yahoo に現在値がありません', 'No price on Yahoo'));
    const pct = num(m.regularMarketChangePercent);
    const prev = pct !== null ? price / (1 + pct / 100) : (num(m.chartPreviousClose) ?? price);
    // 取引時間の区切りから、いまの市場の状態を決める
    const tp = (m.currentTradingPeriod ?? {}) as Record<string, { start?: string; end?: string }>;
    const now = Date.now();
    const within = (k: string) => tp[k]?.start && tp[k]?.end && now >= new Date(tp[k].start!).getTime() && now < new Date(tp[k].end!).getTime();
    const state = within('regular') ? 'REGULAR' : within('pre') ? 'PRE' : within('post') ? 'POST' : 'CLOSED';
    return {
      symbol,
      name: String(m.longName ?? m.shortName ?? symbol),
      price,
      change: price - prev,
      changePercent: pct ?? ((price - prev) / prev) * 100,
      previousClose: prev,
      dayLow: num(m.regularMarketDayLow) ?? price,
      dayHigh: num(m.regularMarketDayHigh) ?? price,
      yearLow: num(m.fiftyTwoWeekLow) ?? price,
      yearHigh: num(m.fiftyTwoWeekHigh) ?? price,
      marketCap: null,
      volume: num(m.regularMarketVolume),
      exchange: String(m.fullExchangeName ?? m.exchangeName ?? ''),
      time: iso(m.regularMarketTime),
      marketState: state,
      feed: 'Yahoo',
      realtime: false,
      extPrice: null,
      extChangePercent: null,
      extLabel: null,
    };
  });
}

export async function yahooQuote(symbol: string): Promise<Quote> {
  const q = (await yahooQuotes([symbol]))[symbol];
  if (!q) throw new Error(tx('Yahoo に銘柄が見つかりません', 'Ticker not found on Yahoo'));
  return q;
}

export function yahooHistory(symbol: string) {
  return cached(`yf:hist:${symbol}`, 6 * HOUR, async (): Promise<Bar[]> => {
    type Row = { date: string | Date; open: number | null; high: number | null; low: number | null; close: number | null; volume: number | null };
    const c = (await client().chart(ySym(symbol), { period1: new Date(Date.now() - 600 * 86400_000), interval: '1d' }, { validateResult: false })) as { quotes?: Row[] };
    const bars = (c.quotes ?? [])
      .filter((b) => num(b.close) !== null && num(b.open) !== null)
      .map((b) => ({
        time: new Date(b.date).toISOString().slice(0, 10),
        open: +b.open!.toFixed(4),
        high: +b.high!.toFixed(4),
        low: +b.low!.toFixed(4),
        close: +b.close!.toFixed(4),
        volume: b.volume ?? 0,
      }));
    if (!bars.length) throw new Error(tx('Yahoo に価格履歴がありません', 'No price history on Yahoo'));
    return bars;
  });
}

function summary(symbol: string) {
  return cached(`yf:summary3:${symbol}`, 12 * HOUR, async () => {
    const s = await yahooCrumb().quoteSummary(
      ySym(symbol),
      { modules: ['financialData', 'calendarEvents', 'summaryDetail', 'defaultKeyStatistics', 'price', 'assetProfile'] },
      { validateResult: false },
    );
    return JSON.parse(JSON.stringify(s)) as {
      financialData?: Record<string, unknown>;
      calendarEvents?: { earnings?: Record<string, unknown> };
      summaryDetail?: Record<string, unknown>;
      defaultKeyStatistics?: Record<string, unknown>;
      price?: Record<string, unknown>;
      assetProfile?: Record<string, unknown>;
    };
  });
}

export async function yahooTarget(symbol: string): Promise<PriceTarget> {
  const fd = (await summary(symbol)).financialData;
  const mean = num(fd?.targetMeanPrice);
  if (mean === null) throw new Error(tx('ターゲット価格のデータがありません', 'No price-target data'));
  return {
    mean,
    median: num(fd?.targetMedianPrice),
    high: num(fd?.targetHighPrice),
    low: num(fd?.targetLowPrice),
    analysts: num(fd?.numberOfAnalystOpinions),
  };
}

export async function yahooEarnings(symbol: string): Promise<Earnings> {
  const e = (await summary(symbol)).calendarEvents?.earnings;
  const dates = ((e?.earningsDate as string[] | undefined) ?? []).map((d) => String(d).slice(0, 10)).sort();
  const today = new Date().toISOString().slice(0, 10);
  return {
    date: dates.find((d) => d >= today) ?? null,
    epsEstimated: num(e?.earningsAverage),
    revenueEstimated: num(e?.revenueAverage),
    lastDate: null,
    estimate: e?.isEarningsDateEstimate === true,
  };
}

/** 比較用の指標（PER・PSR・時価総額など）。quoteSummary を目標価格・決算日と共有（12 時間キャッシュ） */
export async function yahooValuation(symbol: string): Promise<Valuation> {
  const s = await summary(symbol);
  const sd = s.summaryDetail ?? {};
  const ks = s.defaultKeyStatistics ?? {};
  const fd = s.financialData ?? {};
  const pr = s.price ?? {};
  return {
    symbol,
    name: (pr.shortName as string | undefined) ?? (pr.longName as string | undefined) ?? null,
    marketCap: num(sd.marketCap) ?? num(pr.marketCap),
    trailingPE: num(sd.trailingPE),
    forwardPE: num(sd.forwardPE) ?? num(ks.forwardPE),
    psr: num(sd.priceToSalesTrailing12Months),
    pbr: num(ks.priceToBook),
    evToEbitda: num(ks.enterpriseToEbitda),
    peg: num(ks.pegRatio),
    dividendYield: num(sd.dividendYield),
    revenueGrowth: num(fd.revenueGrowth),
    profitMargin: num(fd.profitMargins) ?? num(ks.profitMargins),
    operatingMargin: num(fd.operatingMargins),
    roe: num(fd.returnOnEquity),
    beta: num(sd.beta) ?? num(ks.beta),
    source: 'Yahoo',
  };
}

/** ヒートマップ用: 多数の銘柄の時価総額と変化率をまとめて取得（60 秒キャッシュ） */
export async function yahooHeatmap(symbols: string[]): Promise<{ items: HeatItem[]; missing: string[] }> {
  const key = [...symbols].sort().join(',');
  return cached(`yf:heat:${key}`, 60_000, async () => {
    const rows: RawQuote[] = [];
    for (let i = 0; i < symbols.length; i += 60) {
      const part = symbols.slice(i, i + 60);
      rows.push(...((await yahooCrumb().quote(part.map(ySym), {}, { validateResult: false })) as unknown as RawQuote[]));
    }
    const bySym = new Map(rows.filter(Boolean).map((r) => [String(r.symbol).toUpperCase(), r]));
    const items: HeatItem[] = [];
    const missing: string[] = [];
    for (const s of symbols) {
      const r = bySym.get(ySym(s));
      const cap = num(r?.marketCap);
      if (!r || !cap) {
        missing.push(s);
        continue;
      }
      let sector = MAJOR_SECTOR[s];
      if (!sector) {
        try {
          sector = String((await summary(s)).assetProfile?.sector ?? '');
        } catch {
          sector = '';
        }
      }
      items.push({
        symbol: s,
        name: String(r.shortName ?? r.longName ?? s),
        sector: SECTOR_JA[sector] ?? (sector || 'その他'),
        marketCap: cap,
        price: num(r.regularMarketPrice) ?? 0,
        change1d: num(r.regularMarketChangePercent),
        vs50d: num(r.fiftyDayAverageChangePercent) !== null ? num(r.fiftyDayAverageChangePercent)! * 100 : null,
        change52w: num(r.fiftyTwoWeekChangePercent),
      });
    }
    return { items, missing };
  });
}

/** 銘柄に関するニュース（10 分キャッシュ） */
export function yahooNews(symbol: string) {
  return cached(`yf:news:${symbol}`, 10 * MIN, async (): Promise<NewsItem[]> => {
    const r = (await client().search(ySym(symbol), { newsCount: 20, quotesCount: 0 }, { validateResult: false })) as { news?: Record<string, unknown>[] };
    const items: NewsItem[] = (r.news ?? []).map((raw) => {
      const thumbs = (raw.thumbnail as { resolutions?: { url: string; width: number }[] } | undefined)?.resolutions ?? [];
      const small = [...thumbs].sort((a, b) => a.width - b.width).find((t) => t.width >= 100) ?? thumbs[0];
      return {
        id: String(raw.uuid ?? raw.link),
        title: String(raw.title ?? ''),
        publisher: String(raw.publisher ?? ''),
        link: String(raw.link ?? ''),
        time: iso(raw.providerPublishTime) ?? new Date().toISOString(),
        related: ((raw.relatedTickers as string[] | undefined) ?? []).filter((t) => !t.startsWith('^')).map((t) => t.replace('-', '.')),
        thumbnail: small?.url ?? null,
      };
    });
    // その銘柄に関連付けられた記事を優先して並べる
    const direct = items.filter((n) => n.related.includes(symbol));
    const other = items.filter((n) => !n.related.includes(symbol));
    return [...direct, ...other].filter((n) => n.title && /^https:\/\//.test(n.link)).slice(0, 15);
  });
}

/** アナリストの評価の変更・業績予想の推移・決算サプライズ・空売り（6 時間キャッシュ） */
export function yahooAnalyst(symbol: string) {
  return cached(`yf:analyst:${symbol}`, 6 * HOUR, async (): Promise<AnalystData> => {
    const r = JSON.parse(
      JSON.stringify(
        await yahooCrumb().quoteSummary(
          ySym(symbol),
          { modules: ['upgradeDowngradeHistory', 'recommendationTrend', 'earningsTrend', 'earningsHistory', 'defaultKeyStatistics'] },
          { validateResult: false },
        ),
      ),
    ) as {
      upgradeDowngradeHistory?: { history?: Record<string, unknown>[] };
      recommendationTrend?: { trend?: Record<string, unknown>[] };
      earningsTrend?: { trend?: Record<string, unknown>[] };
      earningsHistory?: { history?: Record<string, unknown>[] };
      defaultKeyStatistics?: Record<string, unknown>;
    };
    const day = (v: unknown) => iso(v)?.slice(0, 10) ?? null;
    const since = new Date(Date.now() - 365 * 86400_000).toISOString().slice(0, 10);
    const ratings = (r.upgradeDowngradeHistory?.history ?? [])
      .map((h) => ({
        date: day(h.epochGradeDate) ?? '',
        firm: String(h.firm ?? ''),
        from: String(h.fromGrade ?? ''),
        to: String(h.toGrade ?? ''),
        action: String(h.action ?? ''),
        ptAction: String(h.priceTargetAction ?? ''),
        pt: num(h.currentPriceTarget) || null,
        priorPt: num(h.priorPriceTarget) || null,
      }))
      .filter((h) => h.date >= since)
      .slice(0, 40);
    const estimates = (r.earningsTrend?.trend ?? [])
      .filter((t) => ['0q', '+1q', '0y', '+1y'].includes(String(t.period)))
      .map((t) => {
        const ee = (t.earningsEstimate ?? {}) as Record<string, unknown>;
        const re = (t.revenueEstimate ?? {}) as Record<string, unknown>;
        const tr = (t.epsTrend ?? {}) as Record<string, unknown>;
        const rv = (t.epsRevisions ?? {}) as Record<string, unknown>;
        return {
          period: String(t.period),
          endDate: day(t.endDate),
          eps: num(ee.avg) ?? num(tr.current),
          eps7d: num(tr['7daysAgo']),
          eps30d: num(tr['30daysAgo']),
          eps90d: num(tr['90daysAgo']),
          up30: num(rv.upLast30days),
          down30: num(rv.downLast30days),
          analysts: num(ee.numberOfAnalysts),
          revenue: num(re.avg),
          growth: num(t.growth),
        };
      });
    const surprises = (r.earningsHistory?.history ?? []).map((h) => ({
      quarter: day(h.quarter),
      actual: num(h.epsActual),
      estimate: num(h.epsEstimate),
      surprisePct: num(h.surprisePercent),
    }));
    const k = r.defaultKeyStatistics ?? {};
    const shares = num(k.sharesShort);
    return {
      symbol,
      ratings,
      recommendation: (r.recommendationTrend?.trend ?? []).slice(0, 4).map((t) => ({
        period: String(t.period),
        strongBuy: num(t.strongBuy) ?? 0,
        buy: num(t.buy) ?? 0,
        hold: num(t.hold) ?? 0,
        sell: num(t.sell) ?? 0,
        strongSell: num(t.strongSell) ?? 0,
      })),
      estimates,
      surprises,
      short:
        shares === null && num(k.shortPercentOfFloat) === null
          ? null
          : {
              shares,
              prior: num(k.sharesShortPriorMonth), // 日付として返ってくることがあるので数値のときだけ使う
              pctFloat: num(k.shortPercentOfFloat),
              daysToCover: num(k.shortRatio),
              date: day(k.dateShortInterest),
              priorDate: day(k.sharesShortPreviousMonthDate),
            },
    };
  });
}
