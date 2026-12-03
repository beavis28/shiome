// 今日の動き: 米国株の先物、主要株の値上がり・値下がり、市場全体の値上がり・出来高上位
//  - 先物・市場全体: Google Finance（SearchApi。5 分保存）
//  - 主要株: ヒートマップと同じ約 120 銘柄の前日比（Yahoo）
import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { fmtPct } from '../lib/format';
import { useT } from '../lib/i18n';
import type { HeatItem, MarketMovers, Mover } from '../types';
import { Card, changeColor } from './ui';

const US = /^(NASDAQ|NYSE|NYSEARCA|NYSEAMERICAN|BATS)$/;

function Row({ sym, name, price, pct, onPick }: { sym: string; name: string; price: number | null; pct: number | null; onPick?: (s: string) => void }) {
  return (
    <li className="flex items-center gap-2 px-3 py-0.5 text-xs">
      {onPick ? (
        <button onClick={() => onPick(sym)} className="w-14 shrink-0 text-left font-semibold text-accent hover:underline">
          {sym}
        </button>
      ) : (
        <span className="w-14 shrink-0 font-semibold">{sym}</span>
      )}
      <span className="min-w-0 flex-1 truncate text-[11px] text-mute" title={name}>
        {name}
      </span>
      <span className="num w-16 shrink-0 text-right">{price === null ? '—' : price.toLocaleString('en-US', { maximumFractionDigits: 2 })}</span>
      <span className={`num w-14 shrink-0 text-right ${changeColor(pct)}`}>{fmtPct(pct, 2)}</span>
    </li>
  );
}

function Block({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <p className="px-3 pb-0.5 pt-1.5 text-[10px] font-semibold text-mute">{title}</p>
      <ul>{children}</ul>
    </div>
  );
}

export function MoversCard({ google, onPick }: { google: boolean; onPick: (s: string) => void }) {
  const { t } = useT();
  const [g, setG] = useState<MarketMovers | null>(null);
  const [gErr, setGErr] = useState<string | null>(null);
  const [major, setMajor] = useState<HeatItem[] | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => {
      if (document.hidden) return;
      api.heatmap('major', []).then((r) => alive && setMajor(r.items), () => {});
      if (google)
        api.movers().then(
          (r) => {
            if (!alive) return;
            setG(r);
            setGErr(null);
          },
          (e) => alive && setGErr(e instanceof Error ? e.message : String(e)),
        );
    };
    load();
    const id = setInterval(load, 5 * 60_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [google]);

  const withChange = (major ?? []).filter((i) => i.change1d !== null);
  const up = [...withChange].sort((a, b) => b.change1d! - a.change1d!).slice(0, 5);
  const down = [...withChange].sort((a, b) => a.change1d! - b.change1d!).slice(0, 5);
  const usOnly = (list: Mover[]) => list.filter((m) => US.test(m.exchange) && /^[A-Z]{1,5}(\.[A-Z]{1,2})?$/.test(m.symbol));

  return (
    <Card title={t('今日の動き', "Today's movers")} right={<span className="text-[10px] text-mute">{google ? 'Google Finance · Yahoo' : 'Yahoo'}</span>}>
      {google && g && g.futures.length > 0 && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 border-b border-line/50 px-3 py-1.5 text-[11px]">
          <span className="text-[10px] font-semibold text-mute">{t('先物', 'Futures')}</span>
          {g.futures.slice(0, 6).map((f) => (
            <span key={f.symbol} className="whitespace-nowrap" title={`${f.symbol}:${f.exchange}`}>
              <span className="text-mute">{f.name} </span>
              <span className="num">{f.price?.toLocaleString('en-US', { maximumFractionDigits: 2 }) ?? '—'}</span>{' '}
              <span className={`num ${changeColor(f.changePct)}`}>{fmtPct(f.changePct, 2)}</span>
            </span>
          ))}
        </div>
      )}
      <div className="grid grid-cols-1 gap-x-2 sm:grid-cols-2">
        <Block title={t('主要株の値上がり', 'Top gainers (majors)')}>
          {up.map((i) => (
            <Row key={i.symbol} sym={i.symbol} name={i.name} price={i.price} pct={i.change1d} onPick={onPick} />
          ))}
          {!major && <li className="px-3 text-[11px] text-mute">{t('読み込み中…', 'Loading…')}</li>}
        </Block>
        <Block title={t('主要株の値下がり', 'Top losers (majors)')}>
          {down.map((i) => (
            <Row key={i.symbol} sym={i.symbol} name={i.name} price={i.price} pct={i.change1d} onPick={onPick} />
          ))}
        </Block>
        {google && g && usOnly(g.gainers).length > 0 && (
          <Block title={t('市場全体の値上がり', 'Market gainers')}>
            {usOnly(g.gainers)
              .slice(0, 5)
              .map((m) => (
                <Row key={m.symbol} sym={m.symbol} name={m.name} price={m.price} pct={m.changePct} onPick={onPick} />
              ))}
          </Block>
        )}
        {google && g && usOnly(g.mostActive).length > 0 && (
          <Block title={t('出来高上位', 'Most active')}>
            {usOnly(g.mostActive)
              .slice(0, 5)
              .map((m) => (
                <Row key={m.symbol} sym={m.symbol} name={m.name} price={m.price} pct={m.changePct} onPick={onPick} />
              ))}
          </Block>
        )}
      </div>
      {gErr && <p className="px-3 pb-1 text-[10px] text-mute">{gErr}</p>}
      <p className="border-t border-line/50 px-3 py-1 text-[10px] text-mute">{t('銘柄を押すと詳細が開きます（ウォッチリストに足されます）。', 'Click a ticker to open it (adds it to your watchlist).')}</p>
    </Card>
  );
}
