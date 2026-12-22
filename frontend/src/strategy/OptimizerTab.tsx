/**
 * Optimizasyon sekmesi (Faz 5): hangi sayılar, hangi aralıkta, hangi veride
 * taranacak; sürerken ilerleme, bitince `OptimizerResults`.
 */

import { useEffect, useState } from 'react';
import { Play, Square } from 'lucide-react';
import { DelayedSpinner, EmptyState, ErrorState, WarningBanner } from '../components/ui/StateViews';
import { getTunables } from '../services/optimizerApi';
import { isJobActive, optimizerStore, useOptimizerStore } from '../store/optimizerStore';
import type { AppError } from '../types/async';
import type { OptimizeMethod, OptimizeObjective, Tunable, TunableRange } from '../types/optimizer';
import { TIMEFRAMES, type Strategy } from '../types/strategy';
import { toAppError } from '../utils/errors';
import { formatInteger } from '../utils/format';
import { SearchResultView, WalkForwardResultView } from './OptimizerResults';

/** Sunucudaki sınırlarla aynı (optimizer/parameter_search.py, walk_forward.py). */
const MAX_TUNABLES = 3;
const MAX_COMBINATIONS = 400;
const MAX_EVALUATIONS = 1600;

const FIELD =
  'rounded-md border border-line-strong bg-surface-raised px-2 py-1.5 text-sm text-content outline-none transition-colors ease-out hover:border-ink-500 focus:border-accent-500 disabled:text-content-disabled';

const METHODS: [OptimizeMethod, string][] = [
  ['search', 'Tek tarama'],
  ['walk_forward', 'Yürüyen pencere'],
];

const METHOD_HINT: Record<OptimizeMethod, string> = {
  search:
    'Kombinasyonlar verinin ilk %70’inde yarışır; öne çıkanlar hiç görmedikleri son %30’da sınanır.',
  walk_forward:
    'Ayar her adımda geçmişten yeniden seçilir ve hemen sonraki dönemde kullanılır. Daha yavaş ama daha güvenilir bir sınavdır.',
};

type RangeText = Record<keyof TunableRange, string>;

const toText = (range: TunableRange): RangeText => ({
  min: String(range.min),
  max: String(range.max),
  step: String(range.step),
});

/** Metin geçerli bir aralık değilse `null`. */
function parseRange(text: RangeText): TunableRange | null {
  const [min, max, step] = [text.min, text.max, text.step].map((v) => (v.trim() === '' ? NaN : Number(v)));
  if (![min, max, step].every(Number.isFinite) || step <= 0 || max < min) return null;
  return { min, max, step };
}

const stepCount = (r: TunableRange) => Math.floor((r.max - r.min) / r.step + 1e-9) + 1;

interface Props {
  strategy: Strategy;
  /** Form, sekme ilk açıldığında test panelindeki sembolle başlar. */
  defaults: { symbol: string; provider: string; timeframe: string };
  onApplied: (strategy: Strategy) => void;
}

export default function OptimizerTab({ strategy, defaults, onApplied }: Props) {
  const store = useOptimizerStore();
  const mine = store.strategyId === strategy.id;
  const job = mine ? store.job : null;
  const busyElsewhere = !mine && isJobActive(store.job);
  const running = (mine && store.starting) || isJobActive(job);

  const [tunables, setTunables] = useState<Tunable[] | null>(null);
  const [loadError, setLoadError] = useState<AppError | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [ranges, setRanges] = useState<Record<string, RangeText>>({});

  const [symbol, setSymbol] = useState(defaults.symbol);
  const [provider, setProvider] = useState(defaults.provider);
  const [timeframe, setTimeframe] = useState(defaults.timeframe);
  const [limitBars, setLimitBars] = useState(5000);
  const [method, setMethod] = useState<OptimizeMethod>('search');
  const [folds, setFolds] = useState(5);
  const [objective, setObjective] = useState<OptimizeObjective>('return_dd');
  const [minTrades, setMinTrades] = useState(10);

  // Kurallar kaydedilince (sürüm artar) sayılar da değişmiş olabilir.
  useEffect(() => {
    let current = true;
    getTunables(strategy.id)
      .then((items) => {
        if (!current) return;
        setTunables(items);
        setLoadError(null);
        const known = new Set(items.map((t) => t.key));
        setRanges((prev) => Object.fromEntries(Object.entries(prev).filter(([key]) => known.has(key))));
      })
      .catch((err: unknown) => {
        if (current) setLoadError(toAppError(err, 'Stratejinin ayarları alınamadı.'));
      });
    return () => {
      current = false;
    };
  }, [strategy.id, strategy.version, attempt]);

  const selected = Object.keys(ranges);
  const parsed = Object.fromEntries(selected.map((key) => [key, parseRange(ranges[key])]));
  const invalid = Object.values(parsed).some((r) => r === null);
  const combinations = Object.values(parsed).reduce((n, r) => n * (r ? stepCount(r) : 0), selected.length ? 1 : 0);
  const evaluations = method === 'walk_forward' ? combinations * folds : combinations;

  const problem = busyElsewhere
    ? 'Başka bir stratejinin optimizasyonu sürüyor; bitmesini bekleyin.'
    : selected.length === 0
      ? 'Taranacak en az bir ayar seçin.'
      : invalid
        ? 'Aralıkları kontrol edin: en çok, en azdan küçük olamaz ve adım sıfırdan büyük olmalı.'
        : combinations < 2
          ? 'En az iki değer denenmeli.'
          : combinations > MAX_COMBINATIONS
            ? `Çok fazla kombinasyon (en çok ${MAX_COMBINATIONS}). Adımı büyütün.`
            : evaluations > MAX_EVALUATIONS
              ? `Çok fazla deneme (en çok ${formatInteger(MAX_EVALUATIONS)}). Adımı büyütün ya da dönem sayısını azaltın.`
              : symbol.trim() === ''
                ? 'Sembol girin.'
                : null;

  const toggle = (tunable: Tunable) =>
    setRanges((prev) => {
      if (!(tunable.key in prev)) return { ...prev, [tunable.key]: toText(tunable.suggested) };
      const { [tunable.key]: _removed, ...rest } = prev;
      return rest;
    });

  const start = () => {
    if (problem) return;
    void optimizerStore.start(strategy, {
      symbol: symbol.trim(),
      provider,
      timeframe,
      limit_bars: limitBars,
      method,
      folds,
      objective,
      min_trades: minTrades,
      ranges: parsed as Record<string, TunableRange>,
    });
  };

  const percent = job && job.total > 0 ? Math.min(100, Math.round((job.done / job.total) * 100)) : 0;
  const outdated = mine && store.strategyVersion !== strategy.version;

  return (
    <div data-testid="optimizer-tab" className="custom-scrollbar min-h-0 flex-1 overflow-y-auto">
      <div className="border-b border-line px-4 py-4">
        <h3 className="text-sm text-content-strong">Taranacak ayarlar</h3>
        <p className="mt-1 max-w-[75ch] text-xs leading-relaxed text-content-muted">
          Stratejideki sayılardan en çok üçünü seçin. Az ayar, geniş adım: ne kadar çok kombinasyon denenirse
          geçmişe rastgele uyan birini bulma ihtimali o kadar artar.
        </p>

        {loadError && (
          <ErrorState
            compact
            error={loadError}
            onRetry={() => {
              setLoadError(null);
              setAttempt((n) => n + 1);
            }}
          />
        )}
        {!loadError && !tunables && <DelayedSpinner active label="Ayarlar okunuyor…" />}
        {tunables && (
          <ul className="mt-3 max-w-3xl divide-y divide-line-subtle border-y border-line-subtle">
            {tunables.map((tunable) => {
              const text = ranges[tunable.key];
              const range = parsed[tunable.key];
              const full = !text && selected.length >= MAX_TUNABLES;
              return (
                <li key={tunable.key} className="flex min-h-[46px] flex-wrap items-center gap-x-4 gap-y-2 py-1.5">
                  <label
                    className={`flex min-w-[220px] flex-1 items-center gap-2.5 text-sm ${
                      full ? 'cursor-not-allowed text-content-disabled' : 'cursor-pointer text-content'
                    }`}
                  >
                    <input type="checkbox" checked={Boolean(text)} disabled={full || running} onChange={() => toggle(tunable)} />
                    <span>
                      {tunable.label}
                      {tunable.uses > 1 && (
                        <span className="ml-1.5 text-2xs text-content-faint">{tunable.uses} yerde</span>
                      )}
                    </span>
                    <span className="ml-auto font-mono text-xs text-content-faint">
                      {tunable.current === null ? 'kapalı' : `şu an ${tunable.current}`}
                    </span>
                  </label>
                  {text && (
                    <div className="flex flex-wrap items-center gap-2 text-2xs text-content-faint">
                      {(
                        [
                          ['min', 'en az'],
                          ['max', 'en çok'],
                          ['step', 'adım'],
                        ] as const
                      ).map(([field, name]) => (
                        <label key={field} className="flex items-center gap-1.5 whitespace-nowrap">
                          {name}
                          <input
                            type="number"
                            step="any"
                            value={text[field]}
                            disabled={running}
                            aria-label={`${tunable.label}: ${name}`}
                            aria-invalid={range === null}
                            onChange={(e) =>
                              setRanges((prev) => ({ ...prev, [tunable.key]: { ...prev[tunable.key], [field]: e.target.value } }))
                            }
                            className={`${FIELD} w-16 font-mono sm:w-20`}
                          />
                        </label>
                      ))}
                      <span className="w-14 text-right font-mono">{range ? `${stepCount(range)} değer` : '—'}</span>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        <div className="mt-4 flex flex-wrap items-end gap-x-3 gap-y-2.5">
          <label className="flex flex-col gap-1">
            <span className="text-2xs text-content-faint">Sembol</span>
            <input
              type="text"
              value={symbol}
              disabled={running}
              onChange={(e) => setSymbol(e.target.value.toUpperCase())}
              className={`${FIELD} w-28 font-mono`}
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-2xs text-content-faint">Piyasa</span>
            <select value={provider} disabled={running} onChange={(e) => setProvider(e.target.value)} className={FIELD}>
              <option value="binance">Kripto</option>
              <option value="bist">BIST</option>
              <option value="nasdaq">NASDAQ</option>
              <option value="forex">Forex</option>
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-2xs text-content-faint">Zaman dilimi</span>
            <select value={timeframe} disabled={running} onChange={(e) => setTimeframe(e.target.value)} className={FIELD}>
              {TIMEFRAMES.map((tf) => (
                <option key={tf} value={tf}>
                  {tf}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-2xs text-content-faint">Veri</span>
            <select value={limitBars} disabled={running} onChange={(e) => setLimitBars(Number(e.target.value))} className={FIELD}>
              {[2000, 5000, 10000].map((n) => (
                <option key={n} value={n}>
                  Son {formatInteger(n)} mum
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-2xs text-content-faint">Neye göre seçilsin</span>
            <select
              value={objective}
              disabled={running}
              onChange={(e) => setObjective(e.target.value as OptimizeObjective)}
              className={FIELD}
            >
              <option value="return_dd">Getiri / düşüş dengesi</option>
              <option value="return">Net getiri</option>
              <option value="sharpe">Sharpe</option>
            </select>
          </label>
          <label className="flex flex-col gap-1" title="Bundan az işlem açan ayar sıralamaya girmez: birkaç işlem şans olabilir.">
            <span className="text-2xs text-content-faint">En az işlem</span>
            <input
              type="number"
              min={1}
              max={1000}
              value={minTrades}
              disabled={running}
              onChange={(e) => setMinTrades(Math.min(1000, Math.max(1, Math.round(Number(e.target.value)) || 1)))}
              className={`${FIELD} w-20 font-mono`}
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-2xs text-content-faint">Yöntem</span>
            <select value={method} disabled={running} onChange={(e) => setMethod(e.target.value as OptimizeMethod)} className={FIELD}>
              {METHODS.map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          {method === 'walk_forward' && (
            <label className="flex flex-col gap-1">
              <span className="text-2xs text-content-faint">Dönem sayısı</span>
              <select value={folds} disabled={running} onChange={(e) => setFolds(Number(e.target.value))} className={FIELD}>
                {[3, 4, 5, 6, 7, 8].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
          )}
          {running ? (
            <button
              type="button"
              onClick={() => void optimizerStore.cancel()}
              disabled={!job}
              className="flex items-center gap-1.5 rounded-md border border-line-strong px-3.5 py-1.5 text-sm text-content transition-colors ease-out hover:border-ink-500 hover:bg-surface-hover disabled:text-content-disabled"
            >
              <Square className="h-3.5 w-3.5" strokeWidth={1.75} />
              Durdur
            </button>
          ) : (
            <button
              type="button"
              onClick={start}
              disabled={problem !== null}
              className="flex items-center gap-1.5 rounded-md bg-accent-400 px-3.5 py-1.5 text-sm font-medium text-ink-950 transition-colors ease-out hover:bg-accent-300 disabled:cursor-not-allowed disabled:bg-ink-650 disabled:text-content-disabled"
            >
              <Play className="h-3.5 w-3.5" strokeWidth={1.75} />
              Optimize et
            </button>
          )}
        </div>
        <p className="mt-2.5 max-w-[75ch] text-2xs leading-relaxed text-content-faint">
          {problem ?? (
            <>
              <span className="font-mono text-content-muted">{formatInteger(combinations)}</span> kombinasyon
              {method === 'walk_forward' && (
                <>
                  {' '}× {folds} dönem = <span className="font-mono text-content-muted">{formatInteger(evaluations)}</span> deneme
                </>
              )}
              . {METHOD_HINT[method]}
            </>
          )}
        </p>
      </div>

      <div className="px-4 py-4">
        {mine && store.error && <ErrorState error={store.error} onRetry={problem ? undefined : start} testId="optimizer-error" />}

        {running && (
          <div data-testid="optimizer-progress" className="max-w-md">
            <div className="flex items-baseline justify-between text-xs text-content-muted">
              <span>{!job ? 'Veri yükleniyor…' : job.status === 'queued' ? 'Sırada bekliyor…' : 'Kombinasyonlar deneniyor…'}</span>
              {job && (
                <span className="font-mono">
                  {formatInteger(job.done)} / {formatInteger(job.total)}
                </span>
              )}
            </div>
            <div
              role="progressbar"
              aria-label="Optimizasyon ilerlemesi"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent}
              className="mt-2 h-1.5 overflow-hidden rounded-sm bg-ink-750"
            >
              <div className="h-full bg-accent-400 transition-[width] duration-500 ease-out" style={{ width: `${percent}%` }} />
            </div>
            <p className="mt-2 text-2xs text-content-faint">Başka sekmeye geçebilirsiniz; tarama sürer.</p>
          </div>
        )}

        {!running && job?.status === 'failed' && (
          <ErrorState
            testId="optimizer-error"
            error={{
              code: 'optimizer_failed',
              source: 'strategy',
              retryable: true,
              message: job.error ?? 'Optimizasyon tamamlanamadı.',
            }}
            onRetry={problem ? undefined : start}
          />
        )}
        {!running && job?.status === 'cancelled' && (
          <EmptyState title="Optimizasyon durduruldu" description="Yarım kalan taramadan sonuç gösterilmez; kazanan henüz belli değildi." />
        )}
        {!running && !job && !(mine && store.error) && (
          <EmptyState
            title="Henüz optimizasyon yapılmadı"
            description="Yukarıdan taranacak sayıları seçin. Sonuçta hangi ayarın öne çıktığını ve görmediği dönemde dayanıp dayanmadığını görürsünüz."
          />
        )}

        {!running && job?.result && (
          <div className="space-y-4">
            {outdated && (
              <WarningBanner testId="optimizer-outdated">
                Strateji bu taramadan sonra değişti; sonuçlar eski kurallara ait. Uygulamak için yeniden tarayın.
              </WarningBanner>
            )}
            {job.warnings.map((w) => (
              <WarningBanner key={w.code}>{w.message}</WarningBanner>
            ))}
            {job.method === 'search' ? (
              <SearchResultView key={job.job_id} job={job} result={job.result} canApply={!outdated} onApplied={onApplied} />
            ) : (
              <WalkForwardResultView key={job.job_id} job={job} result={job.result} />
            )}
          </div>
        )}
      </div>
    </div>
  );
}
