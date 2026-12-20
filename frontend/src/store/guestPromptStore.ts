import { useEffect, useState } from 'react';

/**
 * Misafirin grafik ekranında çarptığı küçük sınırlar (zaman dilimi, 4. favori,
 * alarm) için gösterilen alt şeridin durumu.
 *
 * Sekme düzeyindeki kilitler (replay, strateji, journal...) burada değil,
 * tam ekran `GuestLockedScreen` ile gösterilir; bu şerit grafiği örtmeden,
 * kullanıcının akışını kesmeden ne olduğunu ve nasıl açılacağını söyler.
 */
export type GuestLimit = 'timeframe' | 'watchlist' | 'alerts' | 'lists';

export interface GuestPromptState {
  limit: GuestLimit | null;
  /** Aynı uyarı art arda gelince şeridin yeniden belirmesi için sayaç. */
  seq: number;
}

type Listener = (state: GuestPromptState) => void;

let currentState: GuestPromptState = { limit: null, seq: 0 };
const listeners: Set<Listener> = new Set();

function setState(next: GuestPromptState) {
  currentState = next;
  listeners.forEach((l) => l(currentState));
}

export const guestPromptStore = {
  getState: (): GuestPromptState => currentState,
  open: (limit: GuestLimit) => setState({ limit, seq: currentState.seq + 1 }),
  close: () => setState({ ...currentState, limit: null }),
  subscribe: (listener: Listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};

export function useGuestPromptStore(): GuestPromptState {
  const [state, setLocal] = useState(guestPromptStore.getState());
  useEffect(() => guestPromptStore.subscribe(setLocal), []);
  return state;
}
