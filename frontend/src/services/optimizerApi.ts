/**
 * Optimizasyon API Servisi (Faz 5): parametre taraması, yürüyen pencere, Monte Carlo.
 */

import type { MonteCarloResult, OptimizeRequest, OptimizerJob, Tunable, TunableValues } from '../types/optimizer';
import type { Strategy } from '../types/strategy';
import { apiRequest as request } from './api';

const API_BASE = '/api/optimizer';

export async function getTunables(strategyId: string): Promise<Tunable[]> {
  const data = await request<{ tunables: Tunable[] }>(`${API_BASE}/${strategyId}/tunables`);
  return data.tunables;
}

/** İşi arka planda başlatır; ilerleme `getOptimizerJob` ile sorulur. */
export async function startOptimization(strategyId: string, body: OptimizeRequest): Promise<OptimizerJob> {
  return request(`${API_BASE}/${strategyId}/run`, { method: 'POST', body: JSON.stringify(body) });
}

export async function getOptimizerJob(jobId: string): Promise<OptimizerJob> {
  return request(`${API_BASE}/jobs/${jobId}`);
}

export async function cancelOptimizerJob(jobId: string): Promise<{ message: string }> {
  return request(`${API_BASE}/jobs/${jobId}/cancel`, { method: 'POST' });
}

/** Seçilen ayarları yeni bir kopyaya (`asCopy`) ya da stratejinin kendisine yazar. */
export async function applyTunables(
  strategyId: string,
  values: TunableValues,
  asCopy: boolean,
): Promise<{ message: string; strategy: Strategy }> {
  return request(`${API_BASE}/${strategyId}/apply`, {
    method: 'POST',
    body: JSON.stringify({ values, as_copy: asCopy }),
  });
}

/** `balances`: başlangıç bakiyesi + her işlemden sonraki bakiye. */
export async function runMonteCarlo(balances: number[], signal?: AbortSignal): Promise<MonteCarloResult> {
  return request(`${API_BASE}/monte-carlo`, { method: 'POST', body: JSON.stringify({ balances }), signal });
}
