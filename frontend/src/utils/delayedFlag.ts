/**
 * Yükleme göstergesinin ne zaman görüneceğini/kaybolacağını belirleyen saf mantık.
 *
 * İki ayrı titreme (flicker) sorununu çözer:
 *
 *  1. Hızlı istekler: çoğu cevap ~50 ms'de geliyor (yerel perf.jsonl'da tekli
 *     test medyanı 41 ms). Spinner'ı hemen göstermek, bir kare görünüp kaybolan
 *     rahatsız edici bir yanıp sönme yaratır. Gösterge ancak `delayMs` boyunca
 *     yükleme sürerse görünür.
 *  2. Görünür olduktan hemen sonra biten istekler: spinner 260 ms'de görünüp
 *     280 ms'de kaybolursa yine yanıp söner. Görünür olan gösterge en az
 *     `minVisibleMs` ekranda kalır.
 *
 * React'ten bağımsız tutuldu ki zamanlayıcı enjekte edilerek tarayıcısız test
 * edilebilsin (e2e/delayed-flag.logic.spec.ts); `useDelayedFlag` bunun ince
 * bir React sarmalayıcısıdır.
 */

export interface FlagScheduler {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface DelayedFlagOptions {
  /** Yükleme bu süreden uzun sürerse gösterge görünür. */
  delayMs: number;
  /** Görünen gösterge en az bu kadar ekranda kalır. */
  minVisibleMs: number;
  /** Görünürlük değiştiğinde çağrılır (yalnızca gerçek değişimlerde). */
  onChange: (visible: boolean) => void;
  scheduler?: FlagScheduler;
}

export interface DelayedFlag {
  /** Altta yatan yükleme durumunu bildirir. */
  set(active: boolean): void;
  /** Bekleyen zamanlayıcıları iptal eder; sonrasında `onChange` çağrılmaz. */
  dispose(): void;
}

const browserScheduler: FlagScheduler = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function createDelayedFlag(options: DelayedFlagOptions): DelayedFlag {
  const { delayMs, minVisibleMs, onChange } = options;
  const scheduler = options.scheduler ?? browserScheduler;

  let visible = false;
  let shownAt = 0;
  let showTimer: unknown = null;
  let hideTimer: unknown = null;
  let disposed = false;

  const clearShow = () => {
    if (showTimer !== null) scheduler.clearTimeout(showTimer);
    showTimer = null;
  };
  const clearHide = () => {
    if (hideTimer !== null) scheduler.clearTimeout(hideTimer);
    hideTimer = null;
  };

  const show = () => {
    showTimer = null;
    if (disposed) return;
    visible = true;
    shownAt = scheduler.now();
    onChange(true);
  };
  const hide = () => {
    hideTimer = null;
    if (disposed) return;
    visible = false;
    onChange(false);
  };

  return {
    set(active) {
      if (disposed) return;

      if (active) {
        // Kaybolmak üzereyken yükleme yeniden başladı: gösterge yerinde kalsın.
        clearHide();
        if (!visible && showTimer === null) {
          showTimer = scheduler.setTimeout(show, delayMs);
        }
        return;
      }

      // Gecikme dolmadan bitti: gösterge hiç görünmez.
      clearShow();
      if (!visible || hideTimer !== null) return;

      const remaining = minVisibleMs - (scheduler.now() - shownAt);
      if (remaining <= 0) hide();
      else hideTimer = scheduler.setTimeout(hide, remaining);
    },

    dispose() {
      disposed = true;
      clearShow();
      clearHide();
    },
  };
}
