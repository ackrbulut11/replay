/**
 * Yükleme göstergesini gecikmeli gösterip en az bir süre ekranda tutar.
 *
 * `const showSpinner = useDelayedFlag(isLoading);` — `isLoading` 250 ms'den
 * kısa sürerse spinner hiç görünmez; görünürse en az 500 ms kalır.
 * Mantık ve gerekçe: utils/delayedFlag.ts.
 */

import { useEffect, useRef, useState } from 'react';
import { createDelayedFlag, type DelayedFlag } from '../utils/delayedFlag';

export const SPINNER_DELAY_MS = 250;
export const SPINNER_MIN_VISIBLE_MS = 500;

export function useDelayedFlag(
  active: boolean,
  { delayMs = SPINNER_DELAY_MS, minVisibleMs = SPINNER_MIN_VISIBLE_MS } = {},
): boolean {
  const [visible, setVisible] = useState(false);
  const flagRef = useRef<DelayedFlag | null>(null);
  // Son bildirilen durum; render sırasında değil aşağıdaki effect'te güncellenir.
  const activeRef = useRef(active);

  useEffect(() => {
    const flag = createDelayedFlag({ delayMs, minVisibleMs, onChange: setVisible });
    flagRef.current = flag;
    // Süreler değişip denetleyici yeniden kurulduysa güncel durumu hemen ilet.
    flag.set(activeRef.current);
    return () => {
      flag.dispose();
      flagRef.current = null;
      setVisible(false);
    };
  }, [delayMs, minVisibleMs]);

  useEffect(() => {
    activeRef.current = active;
    flagRef.current?.set(active);
  }, [active]);

  return visible;
}
