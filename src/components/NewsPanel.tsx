import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { useT } from '../lib/i18n';
import type { GoogleNewsItem, NewsItem } from '../types';
import { Card } from './ui';

function ago(iso: string, t: (ja: string, en: string) => string) {
  const min = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (min < 1) return t('たった今', 'just now');
  if (min < 60) return t(`${min}分前`, `${min}m ago`);
  const h = Math.round(min / 60);
  if (h < 24) return t(`${h}時間前`, `${h}h ago`);
  const d = Math.round(h / 24);
  return t(`${d}日前`, `${d}d ago`);
}

type Src = 'google' | 'yahoo';
const KEY = 'shiome.news.src';
const readSrc = (): Src => {
  try {
    return localStorage.getItem(KEY) === 'yahoo' ? 'yahoo' : 'google';
  } catch {
    return 'google';
  }
};

/**
 * 選択中の銘柄のニュース。refreshKey が変わると再取得
 *  - Google ニュース（SearchApi）: 日本語の画面では日本語の記事、英語の画面では英語の記事
 *  - Yahoo Finance: 英語の記事（関連銘柄つき）
 */
export function NewsPanel({ symbol, name, refreshKey, google = false }: { symbol: string | null; name?: string; refreshKey: number; google?: boolean }) {
  const { t, lang } = useT();
  const [pick, setPick] = useState<Src>(readSrc);
  const src: Src = google ? pick : 'yahoo';
  const [yahoo, setYahoo] = useState<{ symbol: string; news: NewsItem[]; error: string | null } | null>(null);
  const [gnews, setGnews] = useState<{ key: string; news: GoogleNewsItem[]; error: string | null } | null>(null);
  const [loading, setLoading] = useState(false);
  const gKey = `${symbol}|${lang}`;

  useEffect(() => {
    try {
      localStorage.setItem(KEY, pick);
    } catch {
      /* 無視 */
    }
  }, [pick]);

  useEffect(() => {
    if (!symbol) return;
    let alive = true;
    setLoading(true);
    const done = () => alive && setLoading(false);
    if (src === 'yahoo') {
      api.news(symbol).then(
        (r) => alive && setYahoo({ symbol, news: r.news, error: null }),
        (e) => alive && setYahoo({ symbol, news: [], error: e instanceof Error ? e.message : String(e) }),
      ).finally(done);
    } else {
      const key = `${symbol}|${lang}`;
      api.gnews(symbol, name ?? '').then(
        (r) => alive && setGnews({ key, news: r.news, error: null }),
        (e) => alive && setGnews({ key, news: [], error: e instanceof Error ? e.message : String(e) }),
      ).finally(done);
    }
    return () => {
      alive = false;
    };
    // name は銘柄が決まれば決まるので、依存に入れない（読み込みのたびに取り直さない）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol, refreshKey, src, lang]);

  const yNews = yahoo?.symbol === symbol ? yahoo : null;
  const gNews = gnews?.key === gKey ? gnews : null;
  const error = src === 'yahoo' ? yNews?.error : gNews?.error;
  const empty = src === 'yahoo' ? yNews && !yNews.news.length : gNews && !gNews.news.length;

  return (
    <Card
      title={`${t('ニュース', 'News')}${symbol ? ` · ${symbol}` : ''}`}
      className="flex min-h-0 min-w-0 flex-col"
      right={
        google ? (
          <span className="flex items-center gap-1.5">
            {loading && <span className="text-[10px] text-mute">{t('更新中…', 'Updating…')}</span>}
            <span className="flex overflow-hidden rounded border border-line text-[10px]" role="tablist">
              {(
                [
                  ['google', t('Google（日本語）', 'Google')],
                  ['yahoo', 'Yahoo'],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  role="tab"
                  aria-selected={src === k}
                  onClick={() => setPick(k)}
                  className={`border-l border-line px-1.5 py-0.5 first:border-l-0 ${src === k ? 'bg-accent/15 text-accent' : 'text-mute hover:text-ink'}`}
                >
                  {label}
                </button>
              ))}
            </span>
          </span>
        ) : (
          <span className="text-[10px] text-mute">{loading ? t('更新中…', 'Updating…') : 'Yahoo Finance'}</span>
        )
      }
    >
      <ul className="min-h-0 flex-1 overflow-auto">
        {error && <li className="p-3 text-xs text-downc">{error}</li>}
        {src === 'yahoo' &&
          (yNews?.news ?? []).map((n) => {
            const direct = symbol ? n.related.includes(symbol) : false;
            return (
              <li key={n.id} className="border-b border-line/50 last:border-0">
                <a href={n.link} target="_blank" rel="noreferrer noopener" className="flex gap-2 px-2.5 py-1.5 hover:bg-white/[0.04]">
                  {n.thumbnail && <img src={n.thumbnail} alt="" loading="lazy" referrerPolicy="no-referrer" className="h-10 w-14 shrink-0 rounded object-cover" />}
                  <div className="min-w-0 flex-1">
                    <p className={`line-clamp-2 text-xs leading-snug ${direct ? 'text-ink' : 'text-mute'}`}>{n.title}</p>
                    <p className="mt-0.5 truncate text-[10px] text-mute">
                      {n.publisher} · {ago(n.time, t)}
                      {n.related.length > 0 && <span className="ml-1 text-accent/80">{n.related.slice(0, 4).join(' ')}</span>}
                    </p>
                  </div>
                </a>
              </li>
            );
          })}
        {src === 'google' &&
          (gNews?.news ?? []).map((n) => (
            <li key={n.link} className="border-b border-line/50 last:border-0">
              <a href={n.link} target="_blank" rel="noreferrer noopener" className="flex gap-2 px-2.5 py-1.5 hover:bg-white/[0.04]" title={n.snippet}>
                {n.thumbnail && <img src={n.thumbnail} alt="" loading="lazy" referrerPolicy="no-referrer" className="h-10 w-14 shrink-0 rounded object-cover" />}
                <div className="min-w-0 flex-1">
                  <p className="line-clamp-2 text-xs leading-snug text-ink">{n.title}</p>
                  <p className="mt-0.5 truncate text-[10px] text-mute">
                    {n.source}
                    {n.time && ` · ${ago(n.time, t)}`}
                  </p>
                </div>
              </a>
            </li>
          ))}
        {!loading && empty && !error && <li className="p-3 text-xs text-mute">{t('ニュースはありません', 'No news')}</li>}
      </ul>
    </Card>
  );
}
