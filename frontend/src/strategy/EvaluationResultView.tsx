/**
 * Tekli strateji testinin sonuç görünümü (metrikler, al-tut kıyası, açık
 * pozisyon, sinyal tablosu).
 *
 * StrategyPage'den ayrıldı: sayfa artık testin DURUMUNA (çalışıyor / boş /
 * hata / iptal / bitti) göre ne gösterileceğine karar veriyor, bu bileşen
 * yalnızca "bitti" durumunu çiziyor.
 *
 * Biçimlendirme utils/format.ts'ten: tanımsız metrik "—" (eskiden
 * `win_rate || 0` null'u %0'a çeviriyordu), sayılar Türkçe yerelle.
 */

import { useEffect, useState } from 'react';
import { ArrowDownRight, ArrowUpRight, Download, X } from 'lucide-react';
import { useDelayedFlag } from '../hooks/useDelayedFlag';
import type { EvaluateResponse } from '../types/strategy';
import { csvNumber, csvTimestamp, downloadCsv } from '../utils/csv';
import {
  formatCount,
  formatDateTime,
  formatInteger,
  formatNumber,
  formatPercent,
  formatPrice,
  isFiniteNumber,
  signTone,
} from '../utils/format';
import EquityPanel from './EquityPanel';

/** Tabloda bir seferde gösterilen sinyal sayısı; tamamı CSV'de. */
const SIGNAL_PAGE_SIZE = 100;

const TONE_CLASS = {
  positive: 'text-profit-400',
  negative: 'text-loss-400',
  neutral: 'text-content-strong',
} as const;

/**
 * Test sonucundaki sinyalleri CSV olarak indirir.
 *
 * Hem sinyalin ÜRETİLDİĞİ mum hem de emrin GERÇEKLEŞTİĞİ mum yazılır: ikisi
 * `bar_delay` yüzünden farklı olabiliyor ve dışarıda analiz eden biri için
 * bu ayrım kritik.
 */
function exportSignalsCsv(result: EvaluateResponse): void {
  const rows = result.signals.map((signal) => [
    new Date(signal.timestamp * 1000).toISOString(),
    signal.signal_timestamp ? new Date(signal.signal_timestamp * 1000).toISOString() : '',
    signal.signal,
    csvNumber(signal.price, 10),
    csvNumber(signal.entry_price, 10),
    csvNumber(signal.pnl_percent),
    signal.conditions_met.join(' | '),
  ]);

  downloadCsv(
    `${result.strategy_name}_${result.symbol}_${result.timeframe}_${csvTimestamp()}`,
    ['Gerçekleşme Zamanı', 'Sinyal Zamanı', 'Sinyal', 'Fiyat', 'Giriş Fiyatı', 'Kar/Zarar (%)', 'Karşılanan Koşullar'],
    rows,
  );
}

interface Props {
  result: EvaluateResponse;
  onNavigateToChart: () => void;
  /** Sonuç formdaki ayarlarla üretilmedi: soluk gösterilir. */
  stale?: boolean;
  /** Bakiye eğrisi açıldı: panel onu gösterecek kadar yükselsin. */
  onExpand?: () => void;
}

/** Yeni sonuçta sayfalamanın sıfırlanması için çağıran `key` verir. */
export default function EvaluationResultView({ result, onNavigateToChart, stale, onExpand }: Props) {
  const [visibleSignals, setVisibleSignals] = useState(SIGNAL_PAGE_SIZE);
  const [view, setView] = useState<'signals' | 'equity'>('signals');
  const onShowMoreSignals = () => setVisibleSignals((n) => n + SIGNAL_PAGE_SIZE);
  const totalTrades = result.total_trades ?? 0;
  // 0 işlemde kazanma oranı TANIMSIZ, %0 değil.
  const winRate = totalTrades > 0 ? result.win_rate : null;
  const pnl = result.total_pnl_percent;
  const signals = Array.isArray(result.signals) ? result.signals : [];
  const shown = Math.min(visibleSignals, signals.length);
  // Eski kayıtlarda bakiye eğrisi olmayabilir; tek noktalı eğri (0 işlem) çizilmez.
  const balances = result.performance?.equity_curve ?? [];
  const hasCurve = balances.length > 1;

  return (
    <div
      data-testid="eval-result"
      data-stale={stale ? 'true' : undefined}
      className={`custom-scrollbar flex-1 min-h-0 flex flex-col transition-opacity ${
        view === 'equity' ? 'overflow-y-auto overflow-x-hidden' : 'overflow-hidden'
      } ${stale ? 'opacity-60' : ''}`}
    >
      {/* Özet metrikler.
          Önceden dokuz ayrı kart vardı (5 + 4); her biri bir etiket ve bir
          sayı taşıyordu, aralarındaki boşluk sayıları karşılaştırmayı
          zorlaştırıyordu. Tek bir ızgara, ayraçlarla bölünmüş.

          Getiri tek başına yanıltıcıdır — aynı getiriyi %60 düşüşle alan
          strateji aynı strateji değildir — bu yüzden risk metrikleri
          sonuçla aynı blokta durur. */}
      <div className="mb-2.5 flex-shrink-0 overflow-hidden rounded-lg border border-line">
        <dl className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5">
          {(
            [
              ['Test edilen mum', formatInteger(result.total_bars), 'neutral'],
              ['Tamamlanan işlem', formatInteger(totalTrades), 'neutral'],
              ['Kazanma oranı', formatPercent(winRate, { digits: 1 }), 'neutral'],
              [
                'Kazanan / kaybeden',
                `${formatInteger(result.winning_trades ?? 0)} / ${formatInteger(result.losing_trades ?? 0)}`,
                'neutral',
              ],
              ['Net kâr / zarar', formatPercent(pnl, { signed: true }), signTone(pnl)],
            ] as const
          ).map(([label, value, tone]) => (
            <div key={label} className="border-b border-r border-line-subtle px-3 py-2 last:border-r-0">
              <dt className="text-2xs text-content-faint">{label}</dt>
              <dd className={`mt-1 font-mono text-sm ${TONE_CLASS[tone]}`}>{value}</dd>
            </div>
          ))}
        </dl>

        {result.performance && (
          <dl className="grid grid-cols-2 border-t border-line sm:grid-cols-4">
            {(
              [
                ['Max düşüş', formatPercent(result.performance.max_drawdown_pct), 'text-loss-400', 'Zirveden dibe en büyük özkaynak kaybı.'],
                ['Profit factor', formatNumber(result.performance.profit_factor), '', "Brüt kâr / brüt zarar. 1'in üstü kârlı. Zararlı işlem yoksa tanımsız (—)."],
                ['Sharpe', formatNumber(result.performance.sharpe_ratio), '', 'Getirinin oynaklığa oranı; işlem bazlı, yıllıklandırılmamış.'],
                ['Son bakiye', formatNumber(result.performance.ending_balance, 0), '', ''],
              ] as const
            ).map(([label, value, tone, hint]) => (
              <div key={label} title={hint || undefined} className="border-r border-line-subtle px-3 py-2 last:border-r-0">
                <dt className="text-2xs text-content-faint">{label}</dt>
                <dd className={`mt-1 font-mono text-sm ${tone || 'text-content-strong'}`}>{value}</dd>
              </div>
            ))}
          </dl>
        )}

        {/* Al-tut kıyası. Sembol zaten %60 yükseldiyse stratejinin %40
            getirisi bir başarı değil. */}
        {isFiniteNumber(result.buy_and_hold?.return_pct) && (
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-t border-line bg-surface-raised px-3 py-2 text-xs">
            <span className="text-content-muted">
              Aynı dönemde al-tut{' '}
              <span className="font-mono text-content">
                {formatPercent(result.buy_and_hold?.return_pct, { signed: true })}
              </span>{' '}
              getirdi
            </span>
            {isFiniteNumber(result.outperformance_pct) && (
              <span className={`font-mono ${result.outperformance_pct >= 0 ? 'text-profit-400' : 'text-loss-400'}`}>
                Strateji {formatPercent(Math.abs(result.outperformance_pct))}{' '}
                {result.outperformance_pct >= 0 ? 'önde' : 'geride'}
              </span>
            )}
          </div>
        )}

        {/* Test sonunda hâlâ açık pozisyon. Yukarıdaki metriklere GİRMEZ
            (kâr/zarar gerçekleşmemiştir); gösterilmesinin sebebi, al-tut
            benzeri bir stratejinin aksi halde "0 işlem, %0 getiri" görünüp
            al-tut'un yüzlerce puan gerisinde sanılması. */}
        {result.open_position && (
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-t border-line bg-surface-raised px-3 py-2 text-xs">
            <span className="text-content-muted">
              Test sonunda{' '}
              <span className={`font-medium ${result.open_position.side === 'LONG' ? 'text-profit-400' : 'text-loss-400'}`}>
                {result.open_position.side === 'LONG' ? 'ALIŞ' : 'SATIŞ'}
              </span>{' '}
              pozisyonu açık —{' '}
              <span className="font-mono text-content">{formatPrice(result.open_position.entry_price)}</span> girişli,{' '}
              {formatCount(result.open_position.bars_held, 'mumdur')} taşınıyor
            </span>
            <span
              className={`font-mono ${
                signTone(result.open_position.unrealized_pnl_percent) === 'negative' ? 'text-loss-400' : 'text-profit-400'
              }`}
              title="Gerçekleşmemiş kâr/zarar — yukarıdaki metriklere dahil DEĞİLDİR"
            >
              {formatPercent(result.open_position.unrealized_pnl_percent, { signed: true })}
              <span className="ml-1 text-content-faint">(gerçekleşmemiş)</span>
            </span>
          </div>
        )}
      </div>

      {signals.length > 0 && (
        <div className="mb-2 flex flex-shrink-0 items-center justify-between gap-2">
          <div className="flex items-center gap-1 text-xs">
            {(
              [
                ['signals', formatCount(signals.length, 'sinyal')],
                ...(hasCurve ? [['equity', 'Bakiye eğrisi'] as const] : []),
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={view === id}
                onClick={() => {
                  setView(id);
                  if (id === 'equity') onExpand?.();
                }}
                className={`rounded-md px-2 py-1 transition-colors ease-out ${
                  view === id ? 'bg-surface-raised text-content-strong' : 'text-content-muted hover:text-content'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <button
            onClick={() => exportSignalsCsv(result)}
            className="flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-content-muted transition-colors ease-out hover:bg-surface-hover hover:text-content"
            title="Sinyal listesini CSV olarak indir (Excel uyumlu)"
          >
            <Download className="h-3.5 w-3.5" strokeWidth={1.75} />
            CSV indir
          </button>
        </div>
      )}

      {hasCurve && view === 'equity' && (
        <div className="flex-shrink-0 pb-2">
          <EquityPanel balances={balances} />
        </div>
      )}

      {/* Sinyal tablosu. Sayısal sütunlar sağa dayalı; dar ekranda tablo
          kendi kabında yatay kayar. Binlerce sinyal DOM'a basılmaz: ilk
          sayfa gösterilir, "daha fazla" ile artar, tamamı CSV'de. */}
      {signals.length > 0 && view === 'signals' && (
        <div className="custom-scrollbar min-h-0 flex-1 overflow-auto rounded-lg border border-line">
          <table className="w-full min-w-[560px] text-xs">
            <thead className="sticky top-0 z-10 bg-surface-raised">
              <tr className="text-2xs text-content-faint">
                <th className="px-3 py-2 text-left font-normal">Zaman</th>
                <th className="px-3 py-2 text-left font-normal">Sinyal</th>
                <th className="px-3 py-2 text-right font-normal">Fiyat</th>
                <th className="px-3 py-2 text-right font-normal">Kâr / zarar</th>
                <th className="px-3 py-2 text-left font-normal">Karşılanan kurallar</th>
              </tr>
            </thead>
            <tbody>
              {signals.slice(0, shown).map((signal, i) => {
                const conditions = Array.isArray(signal.conditions_met) ? signal.conditions_met.join(' & ') : '';
                return (
                  <tr
                    key={i}
                    onClick={onNavigateToChart}
                    className="cursor-pointer border-t border-line-subtle transition-colors ease-out hover:bg-surface-hover"
                    title="Tıklayarak grafiğe geçin ve sinyali görün"
                  >
                    <td className="px-3 py-1.5 font-mono text-content-muted">{formatDateTime(signal.timestamp)}</td>
                    <td className="px-3 py-1.5">
                      <span className={`flex items-center gap-1 ${signal.signal === 'BUY' ? 'text-profit-400' : 'text-loss-400'}`}>
                        {signal.signal === 'BUY' ? (
                          <ArrowUpRight className="h-3 w-3" strokeWidth={2} />
                        ) : (
                          <ArrowDownRight className="h-3 w-3" strokeWidth={2} />
                        )}
                        {signal.signal}
                      </span>
                    </td>
                    <td className="px-3 py-1.5 text-right font-mono text-content">{formatPrice(signal.price)}</td>
                    <td className="px-3 py-1.5 text-right font-mono">
                      {signal.signal === 'SELL' && isFiniteNumber(signal.pnl_percent) ? (
                        <span className={signal.pnl_percent >= 0 ? 'text-profit-400' : 'text-loss-400'}>
                          {formatPercent(signal.pnl_percent, { signed: true })}
                        </span>
                      ) : (
                        <span className="text-content-faint">—</span>
                      )}
                    </td>
                    {/* Uzun kural listesi kesilir, tamamı ipucunda. */}
                    <td
                      className="max-w-xs truncate px-3 py-1.5 font-mono text-2xs text-content-faint"
                      title={conditions || undefined}
                    >
                      {conditions || '—'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {signals.length > shown && (
            <div className="flex items-center justify-center gap-3 border-t border-line-subtle bg-surface-raised py-2 text-2xs text-content-faint">
              <span>
                {formatInteger(shown)} / {formatInteger(signals.length)} sinyal gösteriliyor · tamamı CSV'de
              </span>
              <button
                type="button"
                onClick={onShowMoreSignals}
                className="rounded px-2 py-0.5 text-content-muted hover:bg-surface-hover hover:text-content"
              >
                {formatInteger(Math.min(SIGNAL_PAGE_SIZE, signals.length - shown))} tane daha göster
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Metrik ızgarasıyla aynı ölçüde iskelet: sonuç gelince panel zıplamaz. */
function MetricsSkeleton() {
  return (
    <div className="mb-2.5 flex-shrink-0 overflow-hidden rounded-lg border border-line" aria-hidden>
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5">
        {Array.from({ length: 5 }, (_, i) => (
          <div key={i} className="border-b border-r border-line-subtle px-3 py-2 last:border-r-0">
            <div className="h-2.5 w-20 animate-pulse rounded-sm bg-ink-750" />
            <div className="mt-2 h-4 w-14 animate-pulse rounded-sm bg-ink-800" />
          </div>
        ))}
      </div>
      <div className="grid grid-cols-2 border-t border-line sm:grid-cols-4">
        {Array.from({ length: 4 }, (_, i) => (
          <div key={i} className="border-r border-line-subtle px-3 py-2 last:border-r-0">
            <div className="h-2.5 w-16 animate-pulse rounded-sm bg-ink-750" />
            <div className="mt-2 h-4 w-12 animate-pulse rounded-sm bg-ink-800" />
          </div>
        ))}
      </div>
    </div>
  );
}

/** Geçen süre bu eşiği aşınca gösterilir (NN/g: ~1 sn dikkat, ~10 sn sabır sınırı). */
const SHOW_ELAPSED_AFTER_S = 3;
const SLOW_HINT_AFTER_S = 10;

interface RunningProps {
  startedAt: number;
  onCancel: () => void;
}

/**
 * Test sürerken gösterilen görünüm.
 *
 * Gerçek bir ilerleme yüzdesi YOK: tekli test tek bir senkron istek, sunucu
 * ara durum bildirmiyor. Sahte bir çubuk yanıltıcı olurdu; bunun yerine
 * belirsiz gösterge + geçen süre + uzun sürerse olası sebep ve iptal.
 */
export function EvaluationRunningView({ startedAt, onCancel }: RunningProps) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  // Hızlı testlerde (çoğu < 250 ms) iskelet hiç görünmesin.
  const visible = useDelayedFlag(true);
  const elapsed = Math.max(0, Math.floor((now - startedAt) / 1000));

  return (
    <div data-testid="eval-running" aria-busy="true" className="flex-1 min-h-0 flex flex-col overflow-hidden">
      {visible && <MetricsSkeleton />}
      <div role="status" aria-live="polite" className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-content-faint">
        {visible && (
          <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-line-strong border-t-accent-400" aria-hidden />
        )}
        <span>
          Strateji test ediliyor…
          {elapsed >= SHOW_ELAPSED_AFTER_S && <span className="ml-1 font-mono">{elapsed} sn</span>}
        </span>
        {elapsed >= SLOW_HINT_AFTER_S && (
          <span data-testid="eval-slow-hint" className="text-warn-300">
            Normalden uzun sürüyor — sunucu uyku modundan uyanıyor olabilir.
          </span>
        )}
        <button
          type="button"
          onClick={onCancel}
          className="ml-auto flex items-center gap-1 rounded-md border border-line-strong px-2 py-1 text-xs text-content transition-colors hover:border-ink-500 hover:bg-surface-hover"
        >
          <X className="h-3 w-3" strokeWidth={1.75} aria-hidden />
          İptal
        </button>
      </div>
    </div>
  );
}
