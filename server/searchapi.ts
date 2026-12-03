// Google Finance の現在値（SearchApi 経由。https://www.searchapi.io/docs/google-finance）
// 1 回ごとに SearchApi のクレジットを使うので、Yahoo と FMP がどちらも使えないときの「最後の予備」にだけ使う。
//  - 詳細を開いた銘柄だけ（20 秒ごとの自動更新では使わない）
//  - 結果は 5 分保存し、1 日の回数にも上限を設ける（SEARCHAPI_DAILY_LIMIT、既定 100 回）
import type { Quote } from '../src/types.ts';
import { cached, HOUR, MIN, storeGet, storePut } from './cache.ts';
import { tx } from './lang.ts';
import { sec } from './smart.ts';

const today = () => new Date().toISOString().slice(0, 10);

/** 今日の使用回数を数え、上限を超えていたら止める（回数は KV に数値で置く） */
async function spend() {
  const limit = Number(process.env.SEARCHAPI_DAILY_LIMIT) || 100;
  const key = `sa:count:${today()}`;
  const used = Number(await storeGet(key)) || 0;
  if (used >= limit) throw new Error(tx(`SearchApi の 1 日の上限（${limit} 回）に達しました`, `SearchApi daily cap reached (${limit})`));
  await storePut(key, String(used + 1), 2 * 24 * 3600);
}

async function search(q: string): Promise<Record<string, unknown>> {
  const key = process.env.SEARCHAPI_API_KEY;
  if (!key) throw new Error(tx('SEARCHAPI_API_KEY が未設定です', 'SEARCHAPI_API_KEY is not set'));
  await spend();
  const res = await fetch(`https://www.searchapi.io/api/v1/search?${new URLSearchParams({ engine: 'google_finance', q, hl: 'en' })}`, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(15_000),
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
      const q = toQuote(symbol, ex, await search(`${symbol}:${ex}`));
      if (q) {
        if (!known) await storePut(`sa:ex:${symbol}`, ex, 30 * 24 * 3600);
        return q;
      }
    }
    throw new Error(tx('Google Finance に見つかりません', 'Not found on Google Finance'));
  });
}
