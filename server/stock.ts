// 銘柄データの組み立て。取得元の優先順位:
//   現在値            : Yahoo（ほぼリアルタイム）→ FMP
//   日足・目標・決算日 : FMP（キーがある場合）→ Yahoo
import { tx } from './lang.ts';
import type { DataSource, Quote, Section, StockPayload } from '../src/types.ts';
import * as fmp from './fmp.ts';
import * as yahoo from './yahoo.ts';
import { finnhubEarnings } from './finnhub.ts';
import { googleQuote } from './searchapi.ts';

const hasFmp = () => !!process.env.FMP_API_KEY;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

type Source<T> = [DataSource, () => Promise<T>];

/** 上から順に試し、最初に成功したものを返す */
async function firstOf<T>(sources: Source<T>[]): Promise<Section<T>> {
  const errors: string[] = [];
  for (const [source, fn] of sources) {
    try {
      return { data: await fn(), error: null, source };
    } catch (e) {
      errors.push(`${source}: ${msg(e)}`);
    }
  }
  return { data: null, error: errors.join(' / ') || tx('取得元がありません', 'No data source available') };
}

const fmpQuote = async (s: string): Promise<Quote> => ({ ...(await fmp.getQuote(s)), feed: 'FMP' });

export async function fetchStock(symbol: string): Promise<StockPayload> {
  const useFmp = hasFmp();
  const [quote, history, target, earnings] = await Promise.all([
    // 現在値: Yahoo の quote → crumb なしの chart → FMP → Google Finance（SearchApi。クレジットを使うので最後）
    firstOf<Quote>([
      ['Yahoo', () => yahoo.yahooQuote(symbol)],
      ['Yahoo', () => yahoo.yahooChartQuote(symbol)],
      ...(useFmp ? [['FMP', () => fmpQuote(symbol)] as Source<Quote>] : []),
      ...(process.env.SEARCHAPI_API_KEY ? [['Google', () => googleQuote(symbol)] as Source<Quote>] : []),
    ]),
    // 日足は crumb の要らない Yahoo を先に使い、FMP の 1 日の上限（250 回）を節約する
    firstOf([['Yahoo', () => yahoo.yahooHistory(symbol)], ...(useFmp ? [['FMP', () => fmp.getHistory(symbol)] as Source<Awaited<ReturnType<typeof fmp.getHistory>>>] : [])]),
    firstOf([['Yahoo', () => yahoo.yahooTarget(symbol)], ...(useFmp ? [['FMP', () => fmp.getTarget(symbol)] as Source<Awaited<ReturnType<typeof fmp.getTarget>>>] : [])]),
    // 決算日: Yahoo → Finnhub（無料）→ FMP
    firstOf([
      ['Yahoo', () => yahoo.yahooEarnings(symbol)],
      ...(process.env.FINNHUB_API_KEY ? [['Finnhub', () => finnhubEarnings(symbol)] as Source<Awaited<ReturnType<typeof finnhubEarnings>>>] : []),
      ...(useFmp ? [['FMP', () => fmp.getEarnings(symbol)] as Source<Awaited<ReturnType<typeof fmp.getEarnings>>>] : []),
    ]),
  ]);
  return { symbol, demo: false, fetchedAt: new Date().toISOString(), quote, history, target, earnings };
}

/** 自動更新用: 複数銘柄の現在値だけをまとめて取得 */
export async function fetchQuotes(symbols: string[]): Promise<Record<string, Quote>> {
  let out: Record<string, Quote> = {};
  try {
    out = await yahoo.yahooQuotes(symbols);
  } catch (e) {
    console.warn('Yahoo quotes failed:', msg(e));
  }
  // quote が使えなかった銘柄は、crumb なしの chart で埋める
  await Promise.all(
    symbols
      .filter((s) => !out[s])
      .map(async (s) => {
        try {
          out[s] = await yahoo.yahooChartQuote(s);
        } catch {
          /* 次へ */
        }
      }),
  );
  const missing = symbols.filter((s) => !out[s]);
  if (missing.length && hasFmp()) {
    await Promise.all(
      missing.map(async (s) => {
        try {
          out[s] = await fmpQuote(s);
        } catch {
          /* 取得できなかった銘柄は省く */
        }
      }),
    );
  }
  return out;
}
