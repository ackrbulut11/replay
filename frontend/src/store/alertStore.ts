import { getSessionGeneration, isGuestSession, SessionChangedError } from '../auth/authSession';
import { useState, useEffect } from 'react';
import { apiRequest, GuestRestrictedError } from '../services/api';
import { guestPromptStore } from './guestPromptStore';
import { errorMessage } from '../utils/errors';

export interface AlertItem {
  id: string;
  symbol: string;
  provider: string;
  timeframe: string;
  target_type: 'price' | 'EMA' | 'SMA' | 'RSI' | 'MACD' | 'ATR' | 'BollingerBands' | 'EMA_CROSS' | 'PERCENT_CHANGE';
  indicator_period?: number;
  indicator_period_fast?: number;
  indicator_period_slow?: number;
  indicator_field?: string;
  condition: 'rises_above' | 'falls_below';
  threshold_value: number;
  note?: string;
  status: 'ACTIVE' | 'TRIGGERED' | 'DISABLED';
  created_at: string;
  triggered_at?: string;
  last_value?: number;
}

export interface AlertStoreState {
  alerts: AlertItem[];
  loading: boolean;
  error: string | null;
  isCreateModalOpen: boolean;
  modalSymbol: string;
  modalProvider: string;
  modalCurrentPrice?: number;
  latestTriggeredAlert: AlertItem | null;
}

const listeners = new Set<() => void>();

const INITIAL_STATE: AlertStoreState = {
  alerts: [],
  loading: false,
  error: null,
  isCreateModalOpen: false,
  modalSymbol: 'BTCUSDT',
  modalProvider: 'binance',
  modalCurrentPrice: undefined,
  latestTriggeredAlert: null,
};

let state: AlertStoreState = { ...INITIAL_STATE };

function emitChange() {
  listeners.forEach(listener => listener());
}

/**
 * Süren bir alarm kontrolü var mı.
 *
 * Sunucu tarafı artık veri yükleyip gösterge hesaplıyor; yavaş bir sağlayıcıda
 * ya da barındırma uyanırken (ücretsiz katmanda ilk istek ~50 sn) tek bir
 * çağrı periyottan uzun sürebiliyor ve istekler üst üste biniyordu.
 */
let alertCheckInFlight = false;

let alarmAudioCtx: AudioContext | null = null;
let alarmAudioTimeout: ReturnType<typeof setTimeout> | null = null;

export function playBellSound(durationSec: number = 5) {
  try {
    stopBellSound();
    // Safari hâlâ önekli adı kullanıyor; `window` tipinde tanımlı değil.
  const AudioContextClass =
    window.AudioContext ||
    (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioContextClass) return;
    const ctx = new AudioContextClass();
    alarmAudioCtx = ctx;

    const now = ctx.currentTime;
    
    // Çan sesi harmonikleri (A5: 880Hz, 1320Hz, 1760Hz, 2640Hz)
    const freqs = [880, 1320, 1760, 2640];
    const gains = [0.35, 0.22, 0.14, 0.08];

    // 5 saniye içinde 3 kez çan vuruşu (0s, 1.6s, 3.2s)
    [0, 1.6, 3.2].forEach(strikeOffset => {
      freqs.forEach((freq, idx) => {
        const osc = ctx.createOscillator();
        const gainNode = ctx.createGain();

        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now + strikeOffset);

        const startTime = now + strikeOffset;
        gainNode.gain.setValueAtTime(0, startTime);
        gainNode.gain.linearRampToValueAtTime(gains[idx], startTime + 0.015);
        gainNode.gain.exponentialRampToValueAtTime(0.0001, startTime + 1.2);

        osc.connect(gainNode);
        gainNode.connect(ctx.destination);

        osc.start(startTime);
        osc.stop(startTime + 1.25);
      });
    });

    alarmAudioTimeout = setTimeout(() => {
      stopBellSound();
    }, durationSec * 1000);
  } catch (e) {
      if (e instanceof SessionChangedError) return;
    console.warn('AudioContext error:', e);
  }
}

export function stopBellSound() {
  if (alarmAudioTimeout) {
    clearTimeout(alarmAudioTimeout);
    alarmAudioTimeout = null;
  }
  if (alarmAudioCtx) {
    try {
      alarmAudioCtx.close();
    } catch {
      // AudioContext zaten kapalı olabilir.
    }
    alarmAudioCtx = null;
  }
}

export const alertStore = {
  getState: () => state,
  
  subscribe: (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },

  setState: (fn: (prev: AlertStoreState) => Partial<AlertStoreState>) => {
    state = { ...state, ...fn(state) };
    emitChange();
  },

  openCreateModal: (symbol: string = 'BTCUSDT', provider: string = 'binance', currentPrice?: number) => {
    // Misafir formu doldurup sonunda reddedilmesin: baştan söylenir.
    if (isGuestSession()) {
      guestPromptStore.open('alerts');
      return;
    }
    alertStore.setState(() => ({
      isCreateModalOpen: true,
      modalSymbol: symbol,
      modalProvider: provider,
      modalCurrentPrice: currentPrice,
    }));
  },

  closeCreateModal: () => {
    alertStore.setState(() => ({
      isCreateModalOpen: false,
    }));
  },

  dismissTriggeredAlert: () => {
    stopBellSound();
    alertStore.setState(() => ({
      latestTriggeredAlert: null,
    }));
  },

  fetchAlerts: async (symbol?: string) => {
    // Misafirin alarmı yok; panel kilitli görünümü gösterir.
    if (isGuestSession()) return;
    alertStore.setState(() => ({ loading: true, error: null }));
    try {
      const url = symbol ? `/api/alerts?symbol=${encodeURIComponent(symbol)}` : '/api/alerts';
      const data = await apiRequest<{ alerts: AlertItem[]; count: number }>(url);
      const fresh = data.alerts || [];

      // Sunucu artık alarmları ARKA PLANDA da değerlendiriyor (bkz. backend
      // AlertEngine.check_all_active_alerts): kullanıcı başka bir sembole
      // bakarken, hatta uygulama kapalıyken tetiklenen alarmlar olabiliyor.
      // Liste tazelendiğinde ACTIVE -> TRIGGERED geçişi yapmış olanlar burada
      // yakalanır, aksi halde kullanıcı yalnızca durumun değiştiğini görür ama
      // hiçbir bildirim almazdı.
      const previous = alertStore.getState().alerts;
      const wasActive = new Set(
        previous.filter((a) => a.status === 'ACTIVE').map((a) => a.id)
      );
      const newlyTriggered = fresh.filter(
        (a) => a.status === 'TRIGGERED' && wasActive.has(a.id)
      );

      alertStore.setState(() => ({
        alerts: fresh,
        loading: false,
        ...(newlyTriggered.length > 0
          ? { latestTriggeredAlert: newlyTriggered[newlyTriggered.length - 1] }
          : {}),
      }));

      if (newlyTriggered.length > 0) playBellSound(5);
    } catch (err: unknown) {
      if (err instanceof SessionChangedError) return;
      alertStore.setState(() => ({
        error: errorMessage(err, 'Alert fetch error'),
        loading: false,
      }));
    }
  },

  createAlert: async (alertData: {
    symbol: string;
    provider: string;
    timeframe?: string;
    target_type: string;
    indicator_period?: number;
    indicator_period_fast?: number;
    indicator_period_slow?: number;
    condition: string;
    threshold_value: number;
    note?: string;
  }) => {
    if (isGuestSession()) {
      guestPromptStore.open('alerts');
      alertStore.setState(() => ({ isCreateModalOpen: false }));
      throw new GuestRestrictedError();
    }
    try {
      const res = await apiRequest<{ message: string; alert: AlertItem }>('/api/alerts', {
        method: 'POST',
        body: JSON.stringify(alertData),
      });
      const newAlert: AlertItem = res.alert;

      alertStore.setState(prev => ({
        alerts: [newAlert, ...prev.alerts],
        isCreateModalOpen: false,
      }));

      return newAlert;
    } catch (err: unknown) {
      if (err instanceof SessionChangedError) return;
      console.error('Create alert error:', err);
      throw err;
    }
  },

  toggleAlertStatus: async (alertId: string, currentStatus: string) => {
    const nextStatus = currentStatus === 'ACTIVE' ? 'DISABLED' : 'ACTIVE';
    try {
      const res = await apiRequest<{ message: string; alert: AlertItem }>(`/api/alerts/${alertId}`, {
        method: 'PUT',
        body: JSON.stringify({ status: nextStatus }),
      });
      const updated: AlertItem = res.alert;

      alertStore.setState(prev => ({
        alerts: prev.alerts.map(a => (a.id === alertId ? updated : a)),
      }));
    } catch (err: unknown) {
      if (err instanceof SessionChangedError) return;
      console.error('Toggle alert error:', err);
    }
  },

  deleteAlert: async (alertId: string) => {
    try {
      await apiRequest<{ message: string; alert_id: string }>(`/api/alerts/${alertId}`, {
        method: 'DELETE',
      });

      alertStore.setState(prev => ({
        alerts: prev.alerts.filter(a => a.id !== alertId),
      }));
    } catch (err: unknown) {
      if (err instanceof SessionChangedError) return;
      console.error('Delete alert error:', err);
    }
  },

  /**
   * Sunucudan bu sembolün etkin alarmlarını değerlendirmesini ister.
   *
   * Fiyat ve gösterge değerleri artık gönderilmez: sunucu bunları kendi
   * verisinden hesaplıyor (bkz. backend AlertEngine.check_alerts). Eskiden
   * gösterge değerleri hiç gönderilmediği için fiyat dışındaki tüm alarm
   * tipleri hiç tetiklenmiyordu.
   */
  checkAlerts: async (symbol: string, provider: string) => {
    if (isGuestSession()) return;
    const generation = getSessionGeneration();
    // Önceki kontrol hâlâ sürüyorsa bu turu atla; sonuç zaten birazdan gelecek.
    if (alertCheckInFlight) return;
    alertCheckInFlight = true;
    try {
      const data = await apiRequest<{ checked_count: number; triggered_alerts: AlertItem[] }>(
        '/api/alerts/check',
        {
          method: 'POST',
          body: JSON.stringify({ symbol, provider }),
        }
      );
      const triggered: AlertItem[] = data.triggered_alerts || [];

      if (triggered.length > 0) {
        // Update local alerts list and set latest triggered alert for notification
        alertStore.setState(prev => {
          const updatedAlerts = prev.alerts.map(a => {
            const found = triggered.find(t => t.id === a.id);
            return found || a;
          });
          return {
            alerts: updatedAlerts,
            latestTriggeredAlert: triggered[triggered.length - 1],
          };
        });
        playBellSound(5);
      }
    } catch (err: unknown) {
      if (err instanceof SessionChangedError) return;
      console.error('Check alerts error:', err);
    } finally {
      if (generation === getSessionGeneration()) alertCheckInFlight = false;
    }
  },
};

export function useAlertStore(): [AlertStoreState, typeof alertStore] {
  const [state, setState] = useState(alertStore.getState());

  useEffect(() => {
    const unsubscribe = alertStore.subscribe(() => {
      setState(alertStore.getState());
    });
    return () => {
      unsubscribe();
    };
  }, []);

  return [state, alertStore];
}


window.addEventListener('replay:session-cleared', () => {
  stopBellSound();
  alertCheckInFlight = false;
  state = { ...INITIAL_STATE };
  emitChange();
});
