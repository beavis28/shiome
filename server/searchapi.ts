// SearchApi（https://www.searchapi.io）経由の Google のデータ。1 回ごとにクレジットを使うので、どれも結果を保存して使い回す。
//  - Google Finance: 現在値（Yahoo と FMP がどちらも使えないときの最後の予備）、市場の動き（先物・値上がり・出来高上位）
//  - Google ニュース: 銘柄のニュース（日本語・英語）
//  - Google Trends: 銘柄の検索の人気度（個人投資家の注目度の目安）
//  - YouTube: ライブ配信の動画 ID（TV の予備）
//  - Google 検索: 相談チャットのウェブ検索（Exa・Tavily と併用）
// 1 日の回数にも上限を設ける（SEARCHAPI_DAILY_LIMIT、既定 3000 回）
import type { GoogleNewsItem, MarketMovers, Quote, TrendSeries } from '../src/types.ts';
import { cached, HOUR, MIN, storeGet, storePut } from './cache.ts';
import { tx } from './lang.ts';
import { sec } from './smart.ts';

const today = () => new Date().toISOString().slice(0, 10);

// 今日の使用回数。KV の書き込み回数（無料枠は 1 日 1000 回）を節約するため、メモリで数えて 20 回ごとに KV と合わせる
let counter = { day: '', used: 0, unsynced: 0 };
async function spend() {
  const limit = Number(process.env.SEARCHAPI_DAILY_LIMIT) || 3000;
  const key = `sa:count:${today()}`;
  if (counter.day !== today()) counter = { day: today(), used: Number(await storeGet(key)) || 0, unsynced: 0 };
  if (counter.used >= limit) throw new Error(tx(`SearchApi の 1 日の上限（${limit} 回）に達しました`, `SearchApi daily cap reached (${limit})`));
  counter.used++;
  if (++counter.unsynced >= 20) {
    const stored = Number(await storeGet(key)) || 0;
    counter.used = Math.max(counter.used, stored + counter.unsynced);
    counter.unsynced = 0;
    await storePut(key, String(counter.used), 2 * 24 * 3600);
  }
}

export const searchApiOn = () => !!process.env.SEARCHAPI_API_KEY;

async function sa(params: Record<string, string>, timeoutMs = 15_000): Promise<Record<string, unknown>> {
  const key = process.env.SEARCHAPI_API_KEY;
  if (!key) throw new Error(tx('SEARCHAPI_API_KEY が未設定です', 'SEARCHAPI_API_KEY is not set'));
  await spend();
  const res = await fetch(`https://www.searchapi.io/api/v1/search?${new URLSearchParams(params)}`, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 401) throw new Error(tx('SEARCHAPI_API_KEY が正しくありません', 'SEARCHAPI_API_KEY is invalid'));
  if (res.status === 429) throw new Error(tx('SearchApi の利用上限に達しました', 'SearchApi usage limit reached'));
  if (!res.ok) throw new Error(`SearchApi ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

/** 取引所の候補（SEC の一覧から。ETF は NYSE と書かれていても Google では NYSEARCA のことが多い） */
async function exchanges(symbol: string): Promise<string[]> {
  const map = await cached('sec:exchanges:v1', 7 * 24 * HOUR, async () => {
    const d = (await (await sec('https://www.sec.gov/files/company_tickers_exchange.json')).json()) as { data: [number, string, string, string | null][] };
    return Object.fromEntries(d.data.filter((r) => r[3]).map((r) => [r[2].replace('-', '.'), r[3] as string]));
  }).catch(() => ({}) as Record<string, string>);
  const ex = map[symbol];
  const first = ex === 'Nasdaq' ? 'NASDAQ' : ex === 'NYSE' ? 'NYSE' : ex === 'CBOE' ? 'BATS' : null;
  return [...new Set([first, 'NASDAQ', 'NYSE', 'NYSEARCA'].filter((x): x is string => !!x))];
}

const money = (s: unknown) => {
  const m = String(s ?? '').replace(/,/g, '').match(/-?\d+(\.\d+)?/);
  return m ? Number(m[0]) : null;
};
/** "3.21T USD" のような時価総額 */
const bigMoney = (s: unknown) => {
  const m = String(s ?? '').replace(/,/g, '').match(/(\d+(?:\.\d+)?)\s*([KMBT])?/i);
  if (!m) return null;
  return Number(m[1]) * ({ K: 1e3, M: 1e6, B: 1e9, T: 1e12 }[(m[2] ?? '').toUpperCase() as 'K'] ?? 1);
};
/** "$170.12 - $175.30" のような幅 */
const range = (s: unknown): [number | null, number | null] => {
  const parts = String(s ?? '').split(/\s+-\s+/);
  return parts.length === 2 ? [money(parts[0]), money(parts[1])] : [null, null];
};

/** "Dec 03, 09:16:52 AM UTC-05:00"（年がない）を ISO の時刻にする */
function googleTime(v: unknown): string | null {
  const m = String(v ?? '').match(/^(\w{3}) (\d{1,2}), (\d{1,2}):(\d{2}):(\d{2}) (AM|PM) UTC([+-]\d{2}):(\d{2})$/);
  if (!m) return null;
  const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].indexOf(m[1]);
  if (mon < 0) return null;
  const h = (Number(m[3]) % 12) + (m[6] === 'PM' ? 12 : 0);
  const offMin = Number(m[7]) * 60 + Math.sign(Number(m[7]) || 1) * Number(m[8]);
  const now = new Date();
  let t = Date.UTC(now.getUTCFullYear(), mon, Number(m[2]), h, Number(m[4]), Number(m[5])) - offMin * 60_000;
  if (t > Date.now() + 2 * 86400_000) t = Date.UTC(now.getUTCFullYear() - 1, mon, Number(m[2]), h, Number(m[4]), Number(m[5])) - offMin * 60_000; // 年をまたいだとき
  return new Date(t).toISOString();
}

function toQuote(symbol: string, exchange: string, d: Record<string, unknown>): Quote | null {
  const sm = (d.summary ?? {}) as Record<string, unknown>;
  const price = typeof sm.price === 'number' ? sm.price : money(sm.price);
  if (price === null) return null;
  const pc = (sm.price_change ?? {}) as Record<string, unknown>;
  // 変化額の符号は、amount がマイナスか movement が Down なら下げ
  const rawAmt = typeof pc.amount === 'number' ? pc.amount : 0;
  const signed = rawAmt < 0 || /down/i.test(String(pc.movement ?? '')) ? -Math.abs(rawAmt) : Math.abs(rawAmt);
  const stats = ((d.knowledge_graph as Record<string, unknown> | undefined)?.stats ?? []) as { label?: string; value?: string }[];
  const stat = (re: RegExp) => stats.find((s) => re.test(String(s.label ?? '')))?.value;
  // 実際の項目名は "Mkt. cap" "52-wk high" "52-wk low" "Volume" など（ドキュメントの例と違う）。前日終値の項目はない
  const prev = money(stat(/previous close/i)) ?? price - signed;
  const [dayLow, dayHigh] = range(stat(/day range/i));
  const [yrLow, yrHigh] = range(stat(/year range/i));
  const yearLow = money(stat(/52.?wk low|52.?week low/i)) ?? yrLow;
  const yearHigh = money(stat(/52.?wk high|52.?week high/i)) ?? yrHigh;
  return {
    symbol,
    name: String(sm.title ?? symbol),
    price,
    change: price - prev,
    changePercent: prev ? ((price - prev) / prev) * 100 : 0,
    previousClose: prev,
    dayLow: dayLow ?? price,
    dayHigh: dayHigh ?? price,
    yearLow: yearLow ?? price,
    yearHigh: yearHigh ?? price,
    marketCap: bigMoney(stat(/mkt\.? ?cap|market cap/i)),
    volume: bigMoney(stat(/^volume$/i)),
    exchange: String(sm.exchange ?? exchange),
    time: googleTime(sm.date),
    marketState: null,
    feed: 'Google Finance',
    realtime: false,
    extPrice: null,
    extChangePercent: null,
    extLabel: null,
  };
}

/** Google Finance の現在値（5 分保存）。見つかった取引所は 30 日覚えて、外れを繰り返さない */
export function googleQuote(symbol: string): Promise<Quote> {
  return cached(`sa:q:${symbol}`, 5 * MIN, async () => {
    const known = await storeGet(`sa:ex:${symbol}`);
    for (const ex of known ? [known] : await exchanges(symbol)) {
      const q = toQuote(symbol, ex, await sa({ engine: 'google_finance', q: `${symbol}:${ex}`, hl: 'en' }));
      if (q) {
        if (!known) await storePut(`sa:ex:${symbol}`, ex, 30 * 24 * 3600);
        return q;
      }
    }
    throw new Error(tx('Google Finance に見つかりません', 'Not found on Google Finance'));
  });
}

// ------------------------------------------------------------------ Google ニュース

/** 銘柄のニュース（日本語は日本の Google ニュース、英語は米国の Google ニュース。30 分保存） */
export function googleNews(symbol: string, query: string, lang: 'ja' | 'en'): Promise<GoogleNewsItem[]> {
  return cached(`sa:news:${lang}:${symbol}`, 30 * MIN, async () => {
    const d = await sa(lang === 'ja' ? { engine: 'google_news', q: query, hl: 'ja', gl: 'jp' } : { engine: 'google_news', q: query, hl: 'en', gl: 'us' });
    const rows = [...((d.top_stories as Record<string, unknown>[] | undefined) ?? []), ...((d.organic_results as Record<string, unknown>[] | undefined) ?? [])];
    const seen = new Set<string>();
    return rows
      .map((r) => ({
        title: String(r.title ?? ''),
        link: String(r.link ?? ''),
        source: String(r.source ?? ''),
        time: typeof r.iso_date === 'string' ? r.iso_date : null,
        snippet: String(r.snippet ?? ''),
        thumbnail: typeof r.thumbnail === 'string' && /^https:\/\//.test(r.thumbnail) ? r.thumbnail : null,
      }))
      .filter((n) => n.title && /^https:\/\//.test(n.link) && !seen.has(n.title) && seen.add(n.title))
      .sort((a, b) => (b.time ?? '').localeCompare(a.time ?? ''))
      .slice(0, 20);
  });
}

// ------------------------------------------------------------------ Google Trends

/** 検索の人気度（過去 90 日・米国。0〜100 の相対値。12 時間保存） */
export function googleTrends(symbol: string): Promise<TrendSeries> {
  return cached(`sa:trends:${symbol}`, 12 * HOUR, async () => {
    const query = `${symbol} stock`;
    const d = await sa({ engine: 'google_trends', q: query, data_type: 'TIMESERIES', time: 'today 3-m', geo: 'US' }, 30_000); // Trends は返事が遅いことがある
    const tl = ((d.interest_over_time as Record<string, unknown> | undefined)?.timeline_data ?? []) as {
      timestamp?: string;
      values?: { extracted_value?: number }[];
      is_partial?: boolean;
    }[];
    const points = tl
      .filter((p) => p.timestamp && !p.is_partial)
      .map((p) => [new Date(Number(p.timestamp) * 1000).toISOString().slice(0, 10), p.values?.[0]?.extracted_value ?? 0] as [string, number]);
    return { symbol, query, points };
  });
}

// ------------------------------------------------------------------ YouTube

/** チャンネルのライブ中の動画 ID（TV の予備。YouTube のページから取れなかったときだけ使う。15 分保存） */
export function youtubeLive(channelId: string, query: string): Promise<string | null> {
  return cached(
    `sa:yt:${channelId}`,
    15 * MIN,
    async () => {
      const d = await sa({ engine: 'youtube', q: query });
      const v = ((d.videos as Record<string, unknown>[] | undefined) ?? []).find(
        (x) => x.is_live === true && (x.channel as { id?: string } | undefined)?.id === channelId && /^[\w-]{11}$/.test(String(x.id)),
      );
      return v ? String(v.id) : null;
    },
    (v) => (v ? 15 * MIN : 5 * MIN),
  );
}

// ------------------------------------------------------------------ Google 検索（相談チャット）

export async function googleWeb(query: string) {
  // num・hl・期間の指定（time_period）を付けると数倍遅くなる（10〜30 秒）ので付けない。新しさは Exa・Tavily 側で絞る
  const d = await sa({ engine: 'google', q: query, gl: 'us' }, 10_000); // 遅いときは待たずに Exa・Tavily の結果だけで答える
  return ((d.organic_results as Record<string, unknown>[] | undefined) ?? [])
    .filter((r) => typeof r.link === 'string' && /^https?:\/\//.test(r.link as string))
    .map((r) => ({
      title: String(r.title ?? ''),
      url: String(r.link),
      date: typeof r.date === 'string' ? r.date : null,
      snippet: String(r.snippet ?? ''),
    }));
}

// ------------------------------------------------------------------ 市場の動き（Google Finance Markets）

type Row = { stock?: string; exchange?: string; company?: string; name?: string; price?: number; price_change?: { percentage?: number; amount?: number; movement?: string } };
const toMover = (r: Row) => {
  const pct = r.price_change?.percentage ?? null;
  const down = /down/i.test(r.price_change?.movement ?? '') || (r.price_change?.amount ?? 0) < 0;
  return {
    symbol: String(r.stock ?? ''),
    exchange: String(r.exchange ?? ''),
    name: String(r.name ?? r.company ?? r.stock ?? ''),
    price: typeof r.price === 'number' ? r.price : null,
    changePct: pct === null ? null : down ? -Math.abs(pct) : Math.abs(pct),
  };
};

/** 米国株の先物・指数、値上がり上位、出来高上位（5 分保存） */
export function marketMovers(): Promise<MarketMovers> {
  return cached('sa:movers:v1', 5 * MIN, async () => {
    const d = await sa({ engine: 'google_finance_markets', trend: 'gainers' });
    const m = (d.markets ?? {}) as Record<string, Row[]>;
    return {
      futures: (m.futures ?? []).map(toMover),
      us: (m.us ?? []).map(toMover),
      gainers: ((d.gainers as Row[] | undefined) ?? []).map(toMover),
      mostActive: ((d.most_active as Row[] | undefined) ?? []).map(toMover),
      asOf: new Date().toISOString(),
    };
  });
}
