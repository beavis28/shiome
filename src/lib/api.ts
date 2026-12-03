import { getLang } from './i18n';
import type { GoogleNewsItem, MarketMovers, TrendSeries, InsiderSentiment, AnalystData, Filings, SymbolHit, CongressTrade, FundHoldings, FundSummary, Ownership, AppConfig, EconPayload, NewsItem, OcrTicker, Quote, StockPayload, ValuationPayload, HeatmapPayload, MacroPayload, Prefs } from '../types';

const withLang = (init?: RequestInit): RequestInit => ({ ...init, headers: { ...(init?.headers as Record<string, string> | undefined), 'X-Lang': getLang() } });

async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, withLang(init));
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
  return body as T;
}

export const api = {
  config: () => getJson<AppConfig>('/api/config'),
  stock: (symbol: string) => getJson<StockPayload>(`/api/stock/${encodeURIComponent(symbol)}`),
  quotes: (symbols: string[]) =>
    getJson<{ quotes: Record<string, Quote>; at: string }>(`/api/quotes?symbols=${encodeURIComponent(symbols.join(','))}`),
  news: (symbol: string) => getJson<{ news: NewsItem[] }>(`/api/news/${encodeURIComponent(symbol)}`),
  valuation: (symbols: string[]) => getJson<ValuationPayload>(`/api/valuation?symbols=${encodeURIComponent(symbols.join(','))}`),
  heatmap: (universe: 'major' | 'watchlist', symbols: string[]) =>
    getJson<HeatmapPayload>(`/api/heatmap?universe=${universe}${symbols.length ? `&symbols=${encodeURIComponent(symbols.join(','))}` : ''}`),
  search: (q: string, signal?: AbortSignal) =>
    getJson<{ query: string; exact: SymbolHit | null; suggestions: SymbolHit[] }>(`/api/search?q=${encodeURIComponent(q)}`, { signal }),
  analyst: (symbol: string) => getJson<AnalystData>(`/api/analyst/${encodeURIComponent(symbol)}`),
  filings: (symbol: string) => getJson<Filings>(`/api/filings/${encodeURIComponent(symbol)}`),
  gnews: (symbol: string, name: string) =>
    getJson<{ query: string; news: GoogleNewsItem[] }>(`/api/gnews/${encodeURIComponent(symbol)}?name=${encodeURIComponent(name)}`),
  trends: (symbol: string) => getJson<TrendSeries>(`/api/trends/${encodeURIComponent(symbol)}`),
  movers: () => getJson<MarketMovers>('/api/movers'),
  peers: (symbol: string) => getJson<{ symbol: string; peers: string[] }>(`/api/peers/${encodeURIComponent(symbol)}`),
  insiderSentiment: (symbol: string) => getJson<InsiderSentiment>(`/api/insider-sentiment/${encodeURIComponent(symbol)}`),
  funds: () => getJson<{ funds: FundSummary[]; enabled: boolean }>('/api/funds'),
  fund: (cik: string) => getJson<FundHoldings>(`/api/funds/${encodeURIComponent(cik)}`),
  ownership: (symbol: string) => getJson<Ownership>(`/api/ownership/${encodeURIComponent(symbol)}`),
  congress: (symbol?: string) => getJson<{ trades: CongressTrade[] }>(`/api/congress${symbol ? `?symbol=${encodeURIComponent(symbol)}` : ''}`),
  macro: () => getJson<MacroPayload>('/api/macro'),
  tv: (channel: string) => getJson<{ videoId: string | null }>(`/api/tv/${encodeURIComponent(channel)}`),
  prefs: () => getJson<{ sync: boolean; prefs: Prefs | null }>('/api/prefs'),
  savePrefs: (prefs: Prefs) =>
    getJson<{ sync: boolean; prefs: Prefs }>('/api/prefs', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(prefs),
    }),
  me: () => getJson<{ email: string | null }>('/api/me'),
  /** 相談チャット（回答はテキストのストリームで返る） */
  chat: async (messages: { role: 'user' | 'assistant'; content: string }[], dashboard: unknown, webSearch: boolean, signal?: AbortSignal) => {
    const res = await fetch(
      '/api/chat',
      withLang({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages, dashboard, webSearch, lang: getLang() }),
        signal,
      }),
    );
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
    }
    return res;
  },
  econ: () => getJson<EconPayload>('/api/econ'),
  validate: (symbols: string[]) =>
    getJson<{ checked: boolean; results: Record<string, { name: string; exchange: string } | null> }>(
      `/api/validate?symbols=${encodeURIComponent(symbols.join(','))}`,
    ),
  ocr: (images: { data: string; mediaType: string }[]) =>
    getJson<{ tickers: OcrTicker[] }>('/api/ocr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ images }),
    }),
};
