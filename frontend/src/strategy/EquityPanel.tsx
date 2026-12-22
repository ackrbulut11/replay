/**
 * Bakiye eğrisi ve Monte Carlo.
 *
 * İkisi yan yana durur çünkü ikincisi birincinin yorumudur: eğri tek bir
 * sıralamanın sonucu, yelpaze aynı işlemlerin başka sıralarla ne verebileceği.
 */

import { useEffect, useState } from 'react';
import { DelayedSpinner, ErrorState } from '../components/ui/StateViews';
import { runMonteCarlo } from '../services/optimizerApi';
import type { AppError } from '../types/async';
import type { MonteCarloResult } from '../types/optimizer';
import { isAbortError, toAppError } from '../utils/errors';
import { formatInteger, formatNumber, formatPercent } from '../utils/format';
import SeriesChart from './SeriesChart';

/** Sunucudaki alt sınırla aynı (optimizer/monte_carlo.py `MIN_TRADES`). */
const MIN_TRADES = 10;

export function EquityCurve({ balances, height }: { balances: number[]; height?: number }) {
  return (
    <SeriesChart
      x={balances.map((_, i) => i)}
      line={balances}
      baseline={balances[0]}
      height={height}
      formatY={(v) => formatInteger(v)}
      label={`Bakiye eğrisi: ${balances.length - 1} işlemde ${formatInteger(balances[0])} → ${formatInteger(balances[balances.length - 1])}`}
      tooltip={(i) => (
        <>
          <div className="font-mono text-xs text-content-strong">{formatNumber(balances[i])}</div>
          <div>{i === 0 ? 'Başlangıç bakiyesi' : `${i}. işlemden sonra`}</div>
        </>
      )}
    />
  );
}

function MonteCarloView({ result }: { result: MonteCarloResult }) {
  const { fan } = result;
  const shallow = result.actual_max_drawdown_pct < result.max_drawdown_pct.p50;
  return (
    <>
      <SeriesChart
        x={fan.trade}
        line={fan.p50}
        bands={[
          { low: fan.p5, high: fan.p95 },
          { low: fan.p25, high: fan.p75 },
        ]}
        baseline={0}
        formatY={(v) => formatPercent(v, { digits: 0 })}
        label={`Monte Carlo yelpazesi: medyan getiri ${formatPercent(result.return_pct.p50)}`}
        tooltip={(i) => (
          <>
            <div className="font-mono text-xs text-content-strong">{formatPercent(fan.p50[i], { signed: true })} orta</div>
            <div className="font-mono">
              {formatPercent(fan.p25[i], { signed: true })} … {formatPercent(fan.p75[i], { signed: true })} (yarısı)
            </div>
            <div className="font-mono">
              {formatPercent(fan.p5[i], { signed: true })} … {formatPercent(fan.p95[i], { signed: true })} (%90'ı)
            </div>
          </>
        )}
      />
      <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-4">
        {(
          [
            ['Zararla bitme olasılığı', formatPercent(result.loss_probability_pct, { digits: 1 })],
            ['Beklenen max düşüş', formatPercent(result.max_drawdown_pct.p50, { digits: 1 })],
            ['Kötü senaryoda düşüş', formatPercent(result.max_drawdown_pct.p95, { digits: 1 })],
            ["%30'dan derin düşüş olasılığı", formatPercent(result.drawdown_probability_pct['30'], { digits: 1 })],
          ] as const
        ).map(([label, value]) => (
          <div key={label}>
            <dt className="text-2xs text-content-faint">{label}</dt>
            <dd className="mt-0.5 font-mono text-content-strong">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-2 text-2xs leading-relaxed text-content-faint">
        Testteki işlemler {formatInteger(result.simulations)} kez rastgele yeniden çekildi. Koyu bant sonuçların
        yarısını, açık bant %90'ını kapsar; kötü senaryo her 20 denemenin birinde aşılır.{' '}
        {shallow
          ? `Testteki düşüş (${formatPercent(result.actual_max_drawdown_pct, { digits: 1 })}) beklenenden sığ: daha derinine hazırlıklı olun.`
          : `Testteki düşüş ${formatPercent(result.actual_max_drawdown_pct, { digits: 1 })} idi.`}{' '}
        İşlemler birbirinden bağımsız varsayılır; art arda gelen kayıplar gerçekte daha derin düşüş yapabilir.
      </p>
    </>
  );
}

/** Çağıran, yeni sonuçta bileşeni `key` ile sıfırlar. */
export default function EquityPanel({ balances }: { balances: number[] }) {
  const [result, setResult] = useState<MonteCarloResult | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  const [attempt, setAttempt] = useState(0);
  const trades = balances.length - 1;
  const enough = trades >= MIN_TRADES;

  useEffect(() => {
    if (!enough) return;
    const controller = new AbortController();
    runMonteCarlo(balances, controller.signal)
      .then(setResult)
      .catch((err: unknown) => {
        if (!isAbortError(err)) setError(toAppError(err, 'Monte Carlo hesaplanamadı.'));
      });
    return () => controller.abort();
  }, [balances, enough, attempt]);

  return (
    <div data-testid="equity-panel" className="grid gap-x-8 gap-y-5 xl:grid-cols-2">
      <section className="min-w-0">
        <h3 className="mb-1.5 text-xs text-content">Bakiye eğrisi</h3>
        <EquityCurve balances={balances} />
      </section>
      <section className="min-w-0">
        <h3 className="mb-1.5 text-xs text-content">İşlemler başka sırayla gelseydi (Monte Carlo)</h3>
        {!enough && (
          <p className="text-2xs leading-relaxed text-content-faint">
            En az {MIN_TRADES} tamamlanmış işlem gerekir; bu testte {trades} var. Daha uzun bir aralık deneyin.
          </p>
        )}
        {enough && error && (
          <ErrorState
            compact
            error={error}
            onRetry={() => {
              setError(null);
              setAttempt((n) => n + 1);
            }}
          />
        )}
        {enough && !error && !result && <DelayedSpinner active label="Simülasyon çalışıyor…" />}
        {result && <MonteCarloView result={result} />}
      </section>
    </div>
  );
}
