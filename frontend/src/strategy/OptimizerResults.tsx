/**
 * Optimizasyon sonuçları.
 *
 * Ekranın önceliği "en iyi ayar" değil "bu ayara güvenilir mi" sorusudur: önce
 * hüküm cümlesi, sonra eğitim ve test sütunları yan yana, en son ısı haritası.
 */

import { useState } from 'react';
import { applyTunables } from '../services/optimizerApi';
import type { AppError } from '../types/async';
import type {
  OptimizeMetrics,
  OptimizeObjective,
  OptimizerJob,
  SearchCell,
  SearchResult,
  TunableValues,
  WalkForwardResult,
} from '../types/optimizer';
import type { Strategy } from '../types/strategy';
import { ErrorState } from '../components/ui/StateViews';
import { toAppError } from '../utils/errors';
import { LOCALE, formatInteger, formatNumber, formatPercent, signTone } from '../utils/format';
import { EquityCurve } from './EquityPanel';

const TONE = { positive: 'text-profit-400', negative: 'text-loss-400', neutral: 'text-content' } as const;

const OBJECTIVE_LABEL: Record<OptimizeObjective, string> = {
  return_dd: 'getiri / düşüş oranı',
  return: 'net getiri (%)',
  sharpe: 'Sharpe',
};

const VERDICT: Record<NonNullable<SearchResult['verdict']>, { title: string; text: string; tone: string }> = {
  held: {
    title: 'Seçilen ayar görmediği dönemde de tuttu',
    text: 'Test getirisi eğitimdekine yakın hızda sürdü. Yine de tek bir dönemdir; yürüyen pencere testiyle doğrulayın.',
    tone: 'text-content-strong',
  },
  weakened: {
    title: 'Kârlı kaldı ama getirisi yarıdan fazla eridi',
    text: 'Eğitimdeki sonucun bir kısmı büyük ihtimalle şanstı. Beklentinizi test sütununa göre kurun.',
    tone: 'text-warn-300',
  },
  failed: {
    title: 'Görmediği dönemde kâr edemedi',
    text: 'Ayar geçmişe fazla uymuş olabilir. Bu değerleri kullanmadan önce kuralın kendisini gözden geçirin.',
    tone: 'text-warn-300',
  },
  unprofitable: {
    title: 'Hiçbir kombinasyon eğitimde kâr etmedi',
    text: 'Aşağıdaki sıra “en az zarar edenler”dir. Sorun sayılarda değil kuralda ya da bu piyasada olabilir.',
    tone: 'text-warn-300',
  },
  no_trades: {
    title: 'Test döneminde hiç işlem açmadı',
    text: 'Ayarın dayanıklı olup olmadığı bu veriyle söylenemez. Daha fazla mum deneyin.',
    tone: 'text-warn-300',
  },
};

const formatValue = (value: number) => value.toLocaleString(LOCALE, { maximumFractionDigits: 4 });
const formatDay = (iso: string) =>
  new Date(iso).toLocaleDateString(LOCALE, { day: 'numeric', month: 'short', year: 'numeric' });
const formatPeriod = ([from, to]: [string, string]) => `${formatDay(from)} – ${formatDay(to)}`;
const valuesKey = (values: TunableValues) => JSON.stringify(values);

const TH = 'px-2.5 py-2 text-right font-normal';
const TD = 'px-2.5 py-1.5 text-right font-mono';

/** Getiri · düşüş · işlem üçlüsü; eğitim ve test sütunları aynı biçimde okunur. */
function MetricCells({ metrics }: { metrics: OptimizeMetrics | null }) {
  if (!metrics) return <td colSpan={3} className="border-l border-line-subtle px-2.5 py-1.5 text-center text-content-faint">nakitte</td>;
  return (
    <>
      <td className={`${TD} border-l border-line-subtle ${TONE[signTone(metrics.return_pct)]}`}>
        {formatPercent(metrics.return_pct, { signed: true, digits: 1 })}
      </td>
      <td className={`${TD} text-content-muted`}>{formatPercent(metrics.max_drawdown_pct, { digits: 1 })}</td>
      <td className={`${TD} text-content-muted`}>{formatInteger(metrics.trades)}</td>
    </>
  );
}

function MetricHeads() {
  return (
    <>
      <th className={`${TH} border-l border-line-subtle`}>Getiri</th>
      <th className={TH}>Düşüş</th>
      <th className={TH}>İşlem</th>
    </>
  );
}

/**
 * İki ayarın ızgarası. Üçüncü ayar varsa bir değerde sabitlenir. Renk sıfırdan
 * iki yöne ayrılır (kâr/zarar), sayı her hücrede yazılıdır: renk tek başına
 * bilgi taşımaz.
 */
function Heatmap({ result, labels }: { result: SearchResult; labels: Record<string, string> }) {
  const [xKey, yKey, zKey] = Object.keys(result.axes);
  const [fixed, setFixed] = useState(result.top[0]?.values[zKey] ?? result.axes[zKey]?.[0]);
  const cells = new Map<string, SearchCell>(result.cells.map((c) => [valuesKey(c.values), c]));
  const strongest = Math.max(...result.cells.map((c) => Math.abs(c.score ?? 0)), 1e-9);
  const best = result.top[0] && valuesKey(result.top[0].values);
  const rows: (number | null)[] = yKey ? result.axes[yKey] : [null];

  return (
    <section>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h3 className="text-sm text-content-strong">Tüm kombinasyonlar</h3>
        {zKey && (
          <label className="flex items-center gap-2 text-2xs text-content-faint">
            {labels[zKey] ?? zKey}
            <select
              value={fixed}
              onChange={(e) => setFixed(Number(e.target.value))}
              className="rounded-md border border-line-strong bg-surface-raised px-2 py-1 font-mono text-xs text-content"
            >
              {result.axes[zKey].map((v) => (
                <option key={v} value={v}>
                  {formatValue(v)}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <p className="mt-1 max-w-[75ch] text-2xs leading-relaxed text-content-faint">
        Eğitim dönemindeki {OBJECTIVE_LABEL[result.objective]}. Güvenilir bir ayarın çevresi de iyidir; tek başına
        parlayan hücre çoğunlukla rastlantıdır. “—”: {result.min_trades} işlemden az.
      </p>
      <div className="custom-scrollbar mt-2 overflow-x-auto">
        <table data-testid="optimizer-heatmap" className="border-separate border-spacing-0.5 text-2xs">
          <thead>
            <tr>
              {yKey && <th className="pr-2 text-left font-normal text-content-faint">{labels[yKey] ?? yKey} ↓</th>}
              {result.axes[xKey].map((v) => (
                <th key={v} className="px-1 pb-1 font-mono font-normal text-content-muted">
                  {formatValue(v)}
                </th>
              ))}
              <th className="pl-2 text-left font-normal text-content-faint">← {labels[xKey] ?? xKey}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((y) => (
              <tr key={y ?? 'tek'}>
                {y !== null && <th className="pr-2 text-right font-mono font-normal text-content-muted">{formatValue(y)}</th>}
                {result.axes[xKey].map((x) => {
                  const values: TunableValues = { [xKey]: x };
                  if (yKey && y !== null) values[yKey] = y;
                  if (zKey) values[zKey] = fixed;
                  const key = valuesKey(values);
                  const cell = cells.get(key);
                  const score = cell?.score ?? null;
                  const strength = score === null ? 0 : Math.abs(score) / strongest;
                  return (
                    <td
                      key={x}
                      title={
                        cell
                          ? `${Object.entries(values).map(([k, v]) => `${labels[k] ?? k}: ${formatValue(v)}`).join('\n')}\nGetiri ${formatPercent(cell.return_pct, { signed: true })} · ${cell.trades} işlem`
                          : undefined
                      }
                      className={`relative h-8 min-w-[52px] rounded-sm bg-surface-raised px-1.5 text-center font-mono ${
                        key === best ? 'outline outline-2 outline-accent-300' : ''
                      } ${score === null ? 'text-content-faint' : 'text-content-strong'}`}
                    >
                      {score !== null && (
                        <span
                          aria-hidden
                          className={`absolute inset-0 rounded-sm ${score >= 0 ? 'bg-profit-600' : 'bg-loss-600'}`}
                          style={{ opacity: strength * 0.75 }}
                        />
                      )}
                      <span className="relative">{score === null ? '—' : formatNumber(score, 1)}</span>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {best && <p className="mt-1.5 text-2xs text-content-faint">Çerçeveli hücre: eğitimde en yüksek puan.</p>}
    </section>
  );
}

interface SearchProps {
  job: OptimizerJob;
  result: SearchResult;
  canApply: boolean;
  onApplied: (strategy: Strategy) => void;
}

export function SearchResultView({ job, result, canApply, onApplied }: SearchProps) {
  const [picked, setPicked] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const keys = Object.keys(result.axes);
  const best = result.top[0];

  if (!best || !result.verdict) {
    return (
      <div data-testid="optimizer-result" className="space-y-6">
        <div>
          <h3 className="text-base text-warn-300">Hiçbir kombinasyon yeterli işlem açmadı</h3>
          <p className="mt-1 text-xs text-content-muted">
            Sıralamaya girmek için eğitim döneminde en az {result.min_trades} işlem gerekiyordu. Daha fazla mum seçin ya
            da eşiği düşürün.
          </p>
        </div>
        <Heatmap result={result} labels={job.labels} />
      </div>
    );
  }

  const verdict = VERDICT[result.verdict];
  const isolated = result.neighbour_score !== null && best.score > 0 && result.neighbour_score < best.score / 2;

  const apply = async (asCopy: boolean) => {
    setSaving(true);
    setError(null);
    try {
      const { strategy } = await applyTunables(job.strategy_id, result.top[picked].values, asCopy);
      onApplied(strategy);
    } catch (err) {
      setError(toAppError(err, 'Ayarlar kaydedilemedi.'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div data-testid="optimizer-result" className="space-y-6">
      <div>
        <h3 data-testid="optimizer-verdict" className={`text-base ${verdict.tone}`}>
          {verdict.title}
        </h3>
        <p className="mt-1 max-w-[75ch] text-xs leading-relaxed text-content-muted">
          {verdict.text}
          {isolated && ' Komşu değerler belirgin biçimde daha kötü: tepe dar, küçük bir kayma sonucu bozar.'}
        </p>
        <p className="mt-1.5 text-2xs text-content-faint">
          {job.symbol} · {job.timeframe} · eğitim {formatPeriod(result.train_period)} · test {formatPeriod(result.test_period)}
        </p>
      </div>

      <section>
        <div className="custom-scrollbar overflow-x-auto rounded-lg border border-line">
          <table data-testid="optimizer-table" className="w-full min-w-[640px] text-xs">
            <thead className="bg-surface-raised text-2xs text-content-faint">
              <tr>
                <th rowSpan={2} className="w-8" aria-label="Seçim" />
                {keys.map((key) => (
                  <th key={key} rowSpan={2} className="px-2.5 py-2 text-left align-bottom font-normal">
                    {job.labels[key] ?? key}
                  </th>
                ))}
                <th colSpan={3} className="border-l border-line-subtle px-2.5 pt-2 text-center font-normal">
                  Eğitim
                </th>
                <th colSpan={3} className="border-l border-line-subtle px-2.5 pt-2 text-center font-normal text-content">
                  Test (görmediği dönem)
                </th>
              </tr>
              <tr>
                <MetricHeads />
                <MetricHeads />
              </tr>
            </thead>
            <tbody>
              <tr className="border-t border-line-subtle bg-surface-raised/50">
                <td />
                <td colSpan={keys.length} className="px-2.5 py-1.5 text-content-muted">
                  Bugünkü ayarlarınız
                </td>
                <MetricCells metrics={result.baseline.train} />
                <MetricCells metrics={result.baseline.test} />
              </tr>
              {result.top.map((row, i) => (
                <tr
                  key={valuesKey(row.values)}
                  onClick={() => setPicked(i)}
                  className={`cursor-pointer border-t border-line-subtle transition-colors ease-out ${
                    picked === i ? 'bg-accent-950' : 'hover:bg-surface-hover'
                  }`}
                >
                  <td className="pl-2.5">
                    <input
                      type="radio"
                      name="optimizer-pick"
                      checked={picked === i}
                      onChange={() => setPicked(i)}
                      aria-label={`${i + 1}. sıradaki ayarı seç`}
                    />
                  </td>
                  {keys.map((key) => (
                    <td key={key} className="px-2.5 py-1.5 text-left font-mono text-content-strong">
                      {formatValue(row.values[key])}
                    </td>
                  ))}
                  <MetricCells metrics={row.train} />
                  <MetricCells metrics={row.test} />
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-1.5 max-w-[75ch] text-2xs leading-relaxed text-content-faint">
          Sıra yalnızca eğitime göredir; test sütununa bakıp en iyisini seçmek testi de eğitime çevirir. Dönem sonunda
          açık kalan pozisyon son fiyattan kapatılmış sayılır. Aynı test döneminde al-tut:{' '}
          <span className="font-mono">{formatPercent(best.test.buy_and_hold_pct, { signed: true, digits: 1 })}</span>
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={saving || !canApply}
            onClick={() => void apply(true)}
            className="rounded-md bg-accent-400 px-3.5 py-1.5 text-sm font-medium text-ink-950 transition-colors ease-out hover:bg-accent-300 disabled:cursor-not-allowed disabled:bg-ink-650 disabled:text-content-disabled"
          >
            {saving ? 'Kaydediliyor…' : 'Seçileni yeni strateji olarak kaydet'}
          </button>
          <button
            type="button"
            disabled={saving || !canApply}
            onClick={() => void apply(false)}
            className="rounded-md border border-line-strong px-3 py-1.5 text-sm text-content transition-colors ease-out hover:border-ink-500 hover:bg-surface-hover disabled:cursor-not-allowed disabled:text-content-disabled"
          >
            Bu stratejinin üzerine yaz
          </button>
        </div>
        {error && <ErrorState compact error={error} onDismiss={() => setError(null)} />}
      </section>

      <Heatmap result={result} labels={job.labels} />
    </div>
  );
}

/** Test getirisinin eğitime göre korunma payını cümleye çevirir. */
function efficiencyText(efficiency: number | null): string {
  if (efficiency === null) return 'Ayarlar eğitimde de kâr etmedi; korunacak bir getiri yok.';
  if (efficiency <= 0) return 'Eğitimde görülen getiri sonraki dönemlerde tamamen kayboldu.';
  if (efficiency >= 1) return 'Sonraki dönemler eğitimden geri kalmadı.';
  return `Eğitimde görülen getirinin ${formatPercent(efficiency * 100, { digits: 0 })} kadarı sonraki dönemlerde sürdü.`;
}

export function WalkForwardResultView({ job, result }: { job: OptimizerJob; result: WalkForwardResult }) {
  const { combined, baseline_combined: baseline, folds } = result;
  const keys = Object.keys(job.labels);
  const profitable = (combined.return_pct ?? 0) > 0;

  return (
    <div data-testid="optimizer-walk-forward" className="space-y-6">
      <div>
        <h3 data-testid="optimizer-verdict" className={`text-base ${profitable ? 'text-content-strong' : 'text-warn-300'}`}>
          {profitable
            ? `Düzenli ayarlansaydı ${formatPercent(combined.return_pct, { signed: true, digits: 1 })} getirirdi`
            : 'Düzenli ayarlamak kâr ettirmezdi'}
        </h3>
        <p className="mt-1 max-w-[75ch] text-xs leading-relaxed text-content-muted">
          {folds.length} dönemin {result.profitable_folds} tanesi kârlı kapandı. {efficiencyText(result.efficiency)}
        </p>
        <p className="mt-1.5 text-2xs text-content-faint">
          {job.symbol} · {job.timeframe} · test dönemleri toplamı {formatPeriod(result.test_period)}
        </p>
      </div>

      <div className="grid gap-x-8 gap-y-5 xl:grid-cols-2">
        <section className="min-w-0">
          <h3 className="mb-1.5 text-xs text-content">Yalnızca test dönemlerinden bakiye eğrisi</h3>
          {result.equity_curve.length > 1 ? (
            <EquityCurve balances={result.equity_curve} />
          ) : (
            <p className="text-2xs text-content-faint">Test dönemlerinde hiç işlem açılmadı.</p>
          )}
        </section>
        <section className="custom-scrollbar min-w-0 overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="text-2xs text-content-faint">
              <tr>
                <th className="py-2 text-left font-normal">Aynı test dönemlerinde</th>
                <MetricHeads />
              </tr>
            </thead>
            <tbody>
              <tr className="border-t border-line-subtle">
                <td className="py-1.5 text-content">Her dönem yeniden ayarlanan</td>
                <MetricCells metrics={combined} />
              </tr>
              <tr className="border-t border-line-subtle">
                <td className="py-1.5 text-content">Bugünkü ayarlarınız, hiç değişmeden</td>
                <MetricCells metrics={baseline} />
              </tr>
              <tr className="border-t border-line-subtle">
                <td className="py-1.5 text-content">Al ve tut</td>
                <td className={`${TD} border-l border-line-subtle ${TONE[signTone(combined.buy_and_hold_pct)]}`}>
                  {formatPercent(combined.buy_and_hold_pct, { signed: true, digits: 1 })}
                </td>
                <td colSpan={2} />
              </tr>
            </tbody>
          </table>
        </section>
      </div>

      <section>
        <h3 className="text-sm text-content-strong">Dönem dönem</h3>
        <p className="mt-1 max-w-[75ch] text-2xs leading-relaxed text-content-faint">
          Seçilen değerler dönemden döneme savruluyorsa strateji belirli bir ayara değil o günün piyasasına uyuyor demektir.
        </p>
        <div className="custom-scrollbar mt-2 overflow-x-auto rounded-lg border border-line">
          <table data-testid="optimizer-folds" className="w-full min-w-[640px] text-xs">
            <thead className="bg-surface-raised text-2xs text-content-faint">
              <tr>
                <th rowSpan={2} className="px-2.5 py-2 text-left align-bottom font-normal">Test dönemi</th>
                {keys.map((key) => (
                  <th key={key} rowSpan={2} className="px-2.5 py-2 text-left align-bottom font-normal">
                    {job.labels[key]}
                  </th>
                ))}
                <th colSpan={3} className="border-l border-line-subtle px-2.5 pt-2 text-center font-normal">Eğitim</th>
                <th colSpan={3} className="border-l border-line-subtle px-2.5 pt-2 text-center font-normal text-content">Test</th>
              </tr>
              <tr>
                <MetricHeads />
                <MetricHeads />
              </tr>
            </thead>
            <tbody>
              {folds.map((fold) => (
                <tr key={fold.test_period[0]} className="border-t border-line-subtle">
                  <td className="whitespace-nowrap px-2.5 py-1.5 text-content-muted">{formatPeriod(fold.test_period)}</td>
                  {keys.map((key) => (
                    <td key={key} className="px-2.5 py-1.5 font-mono text-content-strong">
                      {fold.values ? formatValue(fold.values[key]) : '—'}
                    </td>
                  ))}
                  <MetricCells metrics={fold.train} />
                  <MetricCells metrics={fold.test} />
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
