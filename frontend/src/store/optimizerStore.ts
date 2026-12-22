/**
 * Süren optimizasyon işi ve son sonucu.
 *
 * Bileşende değil burada durur: tarama dakikalar sürebilir ve sekme değişince
 * bileşen sökülür. Kullanıcı grafiğe bakıp döndüğünde ilerleme kaldığı yerden
 * görünmeli. Kalıcı değildir; sunucu da işleri yalnızca bellekte tutar.
 */

import { useEffect, useState } from 'react';
import { SESSION_CLEARED_EVENT } from '../auth/authSession';
import { cancelOptimizerJob, getOptimizerJob, startOptimization } from '../services/optimizerApi';
import type { AppError } from '../types/async';
import type { OptimizeRequest, OptimizerJob } from '../types/optimizer';
import type { Strategy } from '../types/strategy';
import { toAppError } from '../utils/errors';

export interface OptimizerState {
  /** İşin başlatıldığı strateji ve sürümü: kurallar sonra değiştiyse sonuç eskidir. */
  strategyId: string | null;
  strategyVersion: number | null;
  job: OptimizerJob | null;
  starting: boolean;
  error: AppError | null;
}

type Listener = (state: OptimizerState) => void;

const IDLE: OptimizerState = { strategyId: null, strategyVersion: null, job: null, starting: false, error: null };
const POLL_MS = 1000;
/** Kısa bağlantı kopması işi "başarısız" göstermesin; iş sunucuda sürüyor. */
const MAX_POLL_FAILURES = 5;

let currentState: OptimizerState = IDLE;
const listeners: Set<Listener> = new Set();
/** Artınca önceki yoklama döngüsü kendini bırakır. */
let generation = 0;

function setState(partial: Partial<OptimizerState>) {
  currentState = { ...currentState, ...partial };
  listeners.forEach((listener) => listener(currentState));
}

export function isJobActive(job: OptimizerJob | null): boolean {
  return job?.status === 'queued' || job?.status === 'running';
}

async function poll(jobId: string, mine: number): Promise<void> {
  let failures = 0;
  while (mine === generation) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    if (mine !== generation) return;
    try {
      const job = await getOptimizerJob(jobId);
      if (mine !== generation) return;
      failures = 0;
      setState({ job });
      if (!isJobActive(job)) return;
    } catch (err) {
      if (mine !== generation) return;
      const error = toAppError(err, 'Optimizasyonun durumu alınamadı.');
      failures += 1;
      // Yeniden denenemeyen hata (404: sunucu yeniden başladı, iş kayboldu) beklemeyi gereksiz kılar.
      if (!error.retryable || failures >= MAX_POLL_FAILURES) {
        setState({ job: null, error });
        return;
      }
    }
  }
}

export const optimizerStore = {
  getState: (): OptimizerState => currentState,

  subscribe: (listener: Listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },

  start: async (strategy: Strategy, request: OptimizeRequest): Promise<void> => {
    const mine = ++generation;
    setState({ ...IDLE, strategyId: strategy.id, strategyVersion: strategy.version, starting: true });
    try {
      const job = await startOptimization(strategy.id, request);
      if (mine !== generation) return;
      setState({ job, starting: false });
      void poll(job.job_id, mine);
    } catch (err) {
      if (mine !== generation) return;
      setState({ starting: false, error: toAppError(err, 'Optimizasyon başlatılamadı.') });
    }
  },

  /** Durdurma isteği gider; "durduruldu" durumunu yoklama döngüsü yazar. */
  cancel: async (): Promise<void> => {
    const { job } = currentState;
    if (!job || !isJobActive(job)) return;
    try {
      await cancelOptimizerJob(job.job_id);
    } catch (err) {
      setState({ error: toAppError(err, 'Optimizasyon durdurulamadı.') });
    }
  },

  reset: (): void => {
    generation += 1;
    setState(IDLE);
  },
};

// Çıkış yapan kullanıcının sonucu sonraki hesapta görünmesin.
if (typeof window !== 'undefined') window.addEventListener(SESSION_CLEARED_EVENT, optimizerStore.reset);

export function useOptimizerStore(): OptimizerState {
  const [state, setLocal] = useState(currentState);
  useEffect(() => {
    setLocal(currentState);
    return optimizerStore.subscribe(setLocal);
  }, []);
  return state;
}
