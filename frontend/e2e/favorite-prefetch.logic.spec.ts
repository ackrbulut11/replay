/** Favori ön yüklemesi — saf mantık (bkz. src/utils/favoritePrefetch.ts). */
import { expect, test } from '@playwright/test';
import {
  CandleCache,
  MemoryCandleCacheBackend,
  chartCacheKey,
  type CachedCandle,
  type CandleCacheMeta,
} from '../src/utils/candleCache';
import {
  abortableSleep,
  planFavoritePrefetch,
  runFavoritePrefetch,
  type PrefetchDeps,
  type PrefetchTarget,
} from '../src/utils/favoritePrefetch';

const DAY = 86_400;
const NOW = Date.UTC(2026, 11, 12);
const OPTS = { maxTargets: 15, maxHistoryAgeMs: 3 * DAY * 1000 };

function usableMeta(key: string): CandleCacheMeta {
  return {
    key, bars: 100, oldestTime: NOW / 1000 - 100 * DAY, newestTime: NOW / 1000 - DAY,
    complete: false, historyFetchedAt: NOW - 1000, lastAccess: NOW,
  };
}

const FAVS = [
  { provider: 'bist', symbol: 'THYAO' },
  { provider: 'nasdaq', symbol: 'AAPL' },
  { provider: 'binance', symbol: 'BTCUSDT' },
];

test.describe('planFavoritePrefetch', () => {
  test('önbellekte olmayan favoriler liste sırasıyla seçilir', () => {
    const targets = planFavoritePrefetch(FAVS, '1d', null, [], NOW, OPTS);
    expect(targets.map((t) => t.key)).toEqual([
      'bist|THYAO|1d', 'nasdaq|AAPL|1d', 'binance|BTCUSDT|1d',
    ]);
  });

  test('ekrandaki sembol atlanır', () => {
    const targets = planFavoritePrefetch(FAVS, '1d', chartCacheKey('binance', 'btcusdt', '1d'), [], NOW, OPTS);
    expect(targets.map((t) => t.symbol)).toEqual(['THYAO', 'AAPL']);
  });

  test('kullanılabilir kaydı olan atlanır, eskimiş olan yeniden çekilir', () => {
    const stale = { ...usableMeta('nasdaq|AAPL|1d'), historyFetchedAt: NOW - 4 * DAY * 1000 };
    const targets = planFavoritePrefetch(FAVS, '1d', null, [usableMeta('bist|THYAO|1d'), stale], NOW, OPTS);
    expect(targets.map((t) => t.symbol)).toEqual(['AAPL', 'BTCUSDT']);
  });

  test('kayıt başka zaman dilimindeyse sayılmaz', () => {
    const targets = planFavoritePrefetch(FAVS, '4h', null, [usableMeta('bist|THYAO|1d')], NOW, OPTS);
    expect(targets).toHaveLength(3);
  });

  test('tekrarlar, bölüm başlıkları ve boş semboller atlanır', () => {
    const favs = [
      { provider: 'bist', symbol: 'THYAO' },
      { provider: 'BIST', symbol: 'thyao' },
      { provider: 'bist', symbol: 'Bankalar', kind: 'section' },
      { provider: 'bist', symbol: '  ' },
      { provider: '', symbol: 'X' },
    ];
    expect(planFavoritePrefetch(favs, '1d', null, [], NOW, OPTS).map((t) => t.key)).toEqual(['bist|THYAO|1d']);
  });

  test('en fazla maxTargets kadar seçilir', () => {
    const favs = Array.from({ length: 30 }, (_, i) => ({ provider: 'binance', symbol: `S${i}USDT` }));
    expect(planFavoritePrefetch(favs, '1d', null, [], NOW, { ...OPTS, maxTargets: 4 })).toHaveLength(4);
  });

  test('sağlayıcı normalize edilir, sembol yazımı korunur', () => {
    const [t] = planFavoritePrefetch([{ provider: ' Forex ', symbol: 'EUR/USD' }], '1h', null, [], NOW, OPTS);
    expect(t).toEqual({ provider: 'forex', symbol: 'EUR/USD', key: 'forex|EUR/USD|1h' });
  });
});

function target(symbol: string): PrefetchTarget {
  return { provider: 'binance', symbol, key: `binance|${symbol}|1d` };
}

function candles(): CachedCandle[] {
  return [{ time: 1, open: 1, high: 1, low: 1, close: 1, volume: 1 }];
}

function deps(overrides: Partial<PrefetchDeps> = {}): PrefetchDeps & { order: string[]; sleeps: number[] } {
  const order: string[] = [];
  const sleeps: number[] = [];
  return {
    order,
    sleeps,
    signal: new AbortController().signal,
    gapMs: 1500,
    maxConsecutiveFailures: 2,
    fetchQuick: async (t) => { order.push(`fetch:${t.symbol}`); return candles(); },
    save: async (t) => { order.push(`save:${t.symbol}`); return true; },
    sleep: async (ms) => { sleeps.push(ms); },
    ...overrides,
  };
}

test.describe('runFavoritePrefetch', () => {
  test('hedefler tek tek ve aralarında bekleyerek işlenir', async () => {
    const d = deps();
    const report = await runFavoritePrefetch([target('A'), target('B'), target('C')], d);
    expect(d.order).toEqual(['fetch:A', 'save:A', 'fetch:B', 'save:B', 'fetch:C', 'save:C']);
    expect(d.sleeps).toEqual([1500, 1500]);
    expect(report).toEqual({
      saved: ['binance|A|1d', 'binance|B|1d', 'binance|C|1d'], skipped: [], failed: [], stoppedBy: 'done',
    });
  });

  test('aynı anda en fazla bir istek uçar', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const d = deps({
      fetchQuick: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight -= 1;
        return candles();
      },
    });
    await runFavoritePrefetch([target('A'), target('B'), target('C')], d);
    expect(maxInFlight).toBe(1);
  });

  test('boş yanıt ve yazılmayan kayıt "atlandı" sayılır', async () => {
    const d = deps({
      fetchQuick: async (t) => (t.symbol === 'A' ? [] : candles()),
      save: async () => false,
    });
    const report = await runFavoritePrefetch([target('A'), target('B')], d);
    expect(report.skipped).toEqual(['binance|A|1d', 'binance|B|1d']);
    expect(report.saved).toEqual([]);
  });

  test('tek hata turu durdurmaz, üst üste hatalar durdurur', async () => {
    const fail = new Set(['B', 'D', 'E']);
    const d = deps({
      fetchQuick: async (t) => {
        d.order.push(`fetch:${t.symbol}`);
        if (fail.has(t.symbol)) throw new Error('502');
        return candles();
      },
    });
    const report = await runFavoritePrefetch(['A', 'B', 'C', 'D', 'E', 'F'].map(target), d);
    expect(report.failed).toEqual(['binance|B|1d', 'binance|D|1d', 'binance|E|1d']);
    expect(report.saved).toEqual(['binance|A|1d', 'binance|C|1d']);
    expect(report.stoppedBy).toBe('failures');
    expect(d.order).not.toContain('fetch:F');
  });

  test('iptal edilince yeni istek atılmaz ve yanıt yazılmaz', async () => {
    const controller = new AbortController();
    const d = deps({
      signal: controller.signal,
      fetchQuick: async (t) => {
        d.order.push(`fetch:${t.symbol}`);
        controller.abort();
        return candles();
      },
    });
    const report = await runFavoritePrefetch([target('A'), target('B')], d);
    expect(d.order).toEqual(['fetch:A']);
    expect(report.stoppedBy).toBe('aborted');
    expect(report.saved).toEqual([]);
  });

  test('iptal kaynaklı hata "başarısız" sayılmaz', async () => {
    const controller = new AbortController();
    const d = deps({
      signal: controller.signal,
      fetchQuick: async () => {
        controller.abort();
        throw new DOMException('aborted', 'AbortError');
      },
    });
    const report = await runFavoritePrefetch([target('A')], d);
    expect(report).toEqual({ saved: [], skipped: [], failed: [], stoppedBy: 'aborted' });
  });

  test('shouldContinue false dönerse (sekme gizli) tur durur', async () => {
    let visible = true;
    const d = deps({
      shouldContinue: () => visible,
      save: async (t) => { d.order.push(`save:${t.symbol}`); visible = false; return true; },
    });
    const report = await runFavoritePrefetch([target('A'), target('B')], d);
    expect(report.stoppedBy).toBe('paused');
    expect(d.order).toEqual(['fetch:A', 'save:A']);
  });

  test('boş hedef listesi hiçbir şey yapmaz', async () => {
    const d = deps();
    expect(await runFavoritePrefetch([], d)).toEqual({ saved: [], skipped: [], failed: [], stoppedBy: 'done' });
    expect(d.order).toEqual([]);
  });
});

test.describe('abortableSleep', () => {
  test('iptal edilince beklemeden döner', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const p = abortableSleep(10_000, controller.signal);
    controller.abort();
    await p;
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test('zaten iptal edilmiş sinyalde hemen döner', async () => {
    const controller = new AbortController();
    controller.abort();
    const started = Date.now();
    await abortableSleep(10_000, controller.signal);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

test.describe('CandleCache.save skipIfUsableFor', () => {
  function makeCache() {
    return new CandleCache(new MemoryCandleCacheBackend(), { now: () => NOW });
  }
  const full = Array.from({ length: 50 }, (_, i) => ({
    time: NOW / 1000 - (50 - i) * DAY, open: 1, high: 1, low: 1, close: 1, volume: 1,
  }));

  test('kullanılabilir tam seri, ön yüklemenin dar penceresiyle ezilmez', async () => {
    const cache = makeCache();
    await cache.save('k', full, { complete: true });
    const narrow = full.slice(-5);
    expect(await cache.save('k', narrow, { complete: false, skipIfUsableFor: '1d' })).toBe(false);
    const entry = await cache.get('k');
    expect(entry?.bars).toBe(50);
    expect(entry?.complete).toBe(true);
  });

  test('kayıt yoksa yazılır', async () => {
    const cache = makeCache();
    expect(await cache.save('k', full.slice(-5), { complete: false, skipIfUsableFor: '1d' })).toBe(true);
    expect((await cache.get('k'))?.bars).toBe(5);
  });

  test('var olan kayıt kullanılamaz durumdaysa üzerine yazılır', async () => {
    const cache = makeCache();
    await cache.save('k', full, { complete: true, historyFetchedAt: NOW - 10 * DAY * 1000 });
    expect(await cache.save('k', full.slice(-5), { complete: false, skipIfUsableFor: '1d' })).toBe(true);
    expect((await cache.get('k'))?.bars).toBe(5);
  });

  test('kontrol yazma kuyruğunda: önce sıraya giren tam seri kazanır', async () => {
    const cache = makeCache();
    const a = cache.save('k', full, { complete: true });
    const b = cache.save('k', full.slice(-5), { complete: false, skipIfUsableFor: '1d' });
    expect(await a).toBe(true);
    expect(await b).toBe(false);
    expect((await cache.get('k'))?.bars).toBe(50);
  });
});
