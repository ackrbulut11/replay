/**
 * Yükleme göstergesinin titreme önleme kuralları (utils/delayedFlag.ts) ve
 * ortak durum modelinin çalışma anı koruması (types/async.ts).
 *
 * Zamanlayıcı sahte: zaman yalnızca `advance()` ile ilerler, testler beklemez.
 */
import { expect, test } from '@playwright/test';
import { createDelayedFlag, type FlagScheduler } from '../src/utils/delayedFlag';
import { assertNever, type AsyncState } from '../src/types/async';

function fakeScheduler() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; callback: () => void }>();

  const scheduler: FlagScheduler = {
    now: () => now,
    setTimeout: (callback, ms) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, callback });
      return id;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number);
    },
  };

  /** Zamanı ilerletir, vadesi gelen zamanlayıcıları sırayla çalıştırır. */
  const advance = (ms: number) => {
    const target = now + ms;
    for (;;) {
      const due = [...timers.entries()]
        .filter(([, t]) => t.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].callback();
    }
    now = target;
  };

  return { scheduler, advance, pending: () => timers.size };
}

function setup() {
  const clock = fakeScheduler();
  const changes: boolean[] = [];
  const flag = createDelayedFlag({
    delayMs: 250,
    minVisibleMs: 500,
    onChange: (v) => changes.push(v),
    scheduler: clock.scheduler,
  });
  return { ...clock, changes, flag };
}

test('gecikmeden önce biten yükleme göstergeyi hiç göstermez', () => {
  const { flag, advance, changes, pending } = setup();
  flag.set(true);
  advance(200);
  flag.set(false);
  advance(1000);
  expect(changes).toEqual([]);
  expect(pending()).toBe(0);
});

test('gecikmeyi aşan yükleme göstergeyi gösterir', () => {
  const { flag, advance, changes } = setup();
  flag.set(true);
  advance(249);
  expect(changes).toEqual([]);
  advance(1);
  expect(changes).toEqual([true]);
});

test('görünen gösterge en az minimum süre kalır', () => {
  const { flag, advance, changes } = setup();
  flag.set(true);
  advance(260); // 250'de göründü
  flag.set(false); // görüneli 10 ms oldu
  advance(489);
  expect(changes).toEqual([true]);
  advance(1); // 250 + 500 = 750
  expect(changes).toEqual([true, false]);
});

test('minimum süreyi zaten doldurmuş gösterge hemen kaybolur', () => {
  const { flag, advance, changes } = setup();
  flag.set(true);
  advance(2000);
  flag.set(false);
  expect(changes).toEqual([true, false]);
});

test('kaybolmayı beklerken yeniden başlayan yükleme göstergeyi kesintisiz tutar', () => {
  const { flag, advance, changes } = setup();
  flag.set(true);
  advance(300);
  flag.set(false);
  advance(100);
  flag.set(true); // yeni istek
  advance(5000);
  expect(changes).toEqual([true]);
  flag.set(false);
  expect(changes).toEqual([true, false]);
});

test('aynı durumun tekrar bildirilmesi zamanlayıcıyı sıfırlamaz', () => {
  const { flag, advance, changes } = setup();
  flag.set(true);
  advance(200);
  flag.set(true); // ör. yeniden render
  advance(50);
  expect(changes).toEqual([true]);
});

test('dispose sonrası hiçbir değişiklik bildirilmez', () => {
  const { flag, advance, changes, pending } = setup();
  flag.set(true);
  flag.dispose();
  advance(1000);
  flag.set(false);
  expect(changes).toEqual([]);
  expect(pending()).toBe(0);
});

test('assertNever beklenmeyen bir durumda hata fırlatır', () => {
  const describe = (state: AsyncState<string[]>): string => {
    switch (state.status) {
      case 'idle':
        return 'idle';
      case 'loading':
        return 'loading';
      case 'empty':
        return `empty:${state.reason}`;
      case 'error':
        return `error:${state.error.code}`;
      case 'success':
        return `success:${state.data.length}`;
      default:
        return assertNever(state);
    }
  };

  expect(describe({ status: 'empty', reason: 'no_match' })).toBe('empty:no_match');
  expect(describe({ status: 'success', data: ['a', 'b'] })).toBe('success:2');
  // Çalışma anında bilinmeyen bir değer (ör. sunucudan) sessizce yutulmaz.
  expect(() => describe({ status: 'stale' } as unknown as AsyncState<string[]>)).toThrow(
    /İşlenmemiş durum/,
  );
});
