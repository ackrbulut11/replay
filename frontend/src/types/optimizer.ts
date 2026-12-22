/** Optimizasyon (Faz 5) tipleri — backend `optimizer/` çıktılarının karşılığı. */

import type { EvaluateRequest } from './strategy';
import type { RunWarning } from './async';

export interface TunableRange {
  min: number;
  max: number;
  step: number;
}

/** Stratejideki ayarlanabilir bir sayı. */
export interface Tunable {
  key: string;
  label: string;
  integer: boolean;
  /** `null`: alan şu an boş (ör. kâr al tanımlı değil). */
  current: number | null;
  min: number | null;
  max: number | null;
  /** Kurallarda kaç yerde geçtiği; hepsi birlikte değişir. */
  uses: number;
  suggested: TunableRange;
}

export type OptimizeMethod = 'search' | 'walk_forward';
export type OptimizeObjective = 'return_dd' | 'return' | 'sharpe';
export type TunableValues = Record<string, number>;

export interface OptimizeRequest
  extends Pick<EvaluateRequest, 'symbol' | 'provider' | 'timeframe' | 'allow_short'> {
  limit_bars: number;
  method: OptimizeMethod;
  ranges: Record<string, TunableRange>;
  objective: OptimizeObjective;
  min_trades: number;
  folds?: number;
}

export interface OptimizeMetrics {
  return_pct: number | null;
  max_drawdown_pct: number;
  sharpe_ratio: number | null;
  profit_factor: number | null;
  win_rate: number | null;
  trades: number;
  buy_and_hold_pct: number | null;
}

export interface SearchRow {
  values: TunableValues;
  score: number;
  train: OptimizeMetrics;
  test: OptimizeMetrics;
}

export interface SearchCell {
  values: TunableValues;
  /** `null`: yeterli işlem açmadı, sıralanmadı. */
  score: number | null;
  return_pct: number | null;
  trades: number;
}

export interface SearchResult {
  axes: Record<string, number[]>;
  objective: OptimizeObjective;
  min_trades: number;
  cells: SearchCell[];
  top: SearchRow[];
  baseline: { train: OptimizeMetrics; test: OptimizeMetrics; score: number | null };
  /** En iyinin ızgaradaki komşularının ortalama puanı. */
  neighbour_score: number | null;
  verdict: 'held' | 'weakened' | 'failed' | 'no_trades' | 'unprofitable' | null;
  train_period: [string, string];
  test_period: [string, string];
  train_bars: number;
  test_bars: number;
}

export interface WalkForwardFold {
  train_period: [string, string];
  test_period: [string, string];
  /** `null`: hiçbir ayar yeterli işlem açmadı, dilim nakitte geçti. */
  values: TunableValues | null;
  train: OptimizeMetrics | null;
  test: OptimizeMetrics | null;
  baseline_test: OptimizeMetrics;
}

export interface WalkForwardResult {
  folds: WalkForwardFold[];
  combined: OptimizeMetrics;
  baseline_combined: OptimizeMetrics;
  equity_curve: number[];
  /** Mum başına test getirisi / eğitim getirisi. */
  efficiency: number | null;
  profitable_folds: number;
  test_period: [string, string];
}

export type OptimizerJobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

interface OptimizerJobBase {
  job_id: string;
  status: OptimizerJobStatus;
  done: number;
  total: number;
  error: string | null;
  strategy_id: string;
  symbol: string;
  provider: string;
  timeframe: string;
  warnings: RunWarning[];
  labels: Record<string, string>;
}

export type OptimizerJob = OptimizerJobBase &
  (
    | { method: 'search'; result: SearchResult | null }
    | { method: 'walk_forward'; result: WalkForwardResult | null }
  );

type Band = 'p5' | 'p25' | 'p50' | 'p75' | 'p95';

export interface MonteCarloResult {
  simulations: number;
  trades: number;
  return_pct: Record<Band, number>;
  max_drawdown_pct: Record<Band, number>;
  actual_return_pct: number;
  actual_max_drawdown_pct: number;
  loss_probability_pct: number;
  /** Anahtar: düşüş eşiği (yüzde). */
  drawdown_probability_pct: Record<string, number>;
  fan: { trade: number[] } & Record<Band, number[]>;
}
