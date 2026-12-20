/**
 * Tarayıcı mum önbelleği — saf mantık testleri (bkz. src/utils/candleCache.ts).
 * Depolama bellek içi uyarlamayla taklit edilir; IndexedDB uyarlaması
 * candle-cache.ui.spec.ts'te gerçek tarayıcıda test edilir.
 */
import { expect, test } from '@playwright/test';
import {
  CandleCache,
  FIELDS_PER_BAR,
  MemoryCandleCacheBackend,
  chartCacheKey,
  decodeCandles,
  encodeCandles,
  formatUtcDate,
  formatUtcDateTime,
  hasPeriodSpacing,
  isCacheableRange,
  isEntryUsable,
  mergeTail,
  sanitizeForCache,
  selectEvictions,
  type CachedCandle,
  type CandleCacheBackend,
  type CandleCacheMeta,
} from '../src/utils/candleCache';

const DAY = 86_400;

function bar(time: number, close = 100): CachedCandle {
  return { time, open: close, high: close + 1, low: close - 1, close, volume: 10 };
}

function series(startTime: number, count: number, step = DAY): CachedCandle[] {
  return Array.from({ length: count }, (_, i) => bar(startTime + i * step, 100 + i));
}

function meta(key: string, bars: number, lastAccess: number): CandleCacheMeta {
  return { key, bars, lastAccess, oldestTime: 0, newestTime: 1, complete: true, historyFetchedAt: 0 };
}

test.describe('anahtar ve aralık', () => {
  test('sağlayıcı küçük, sembol büyük harfe normalize edilir', () => {
    expect(chartCacheKey('Binance', ' btcusdt ', '1d')).toBe('binance|BTCUSDT|1d');
    expect(chartCacheKey('forex', 'eur/usd', '1h')).toBe(chartCacheKey('FOREX', 'EUR/USD', '1h'));
  });

  test('farklı zaman dilimleri farklı kayıttır', () => {
    expect(chartCacheKey('binance', 'BTCUSDT', '1d')).not.toBe(chartCacheKey('binance', 'BTCUSDT', '4h'));
  });

  test('yalnızca varsayılan aralık önbelleğe girer', () => {
    expect(isCacheableRange('', '')).toBe(true);
    expect(isCacheableRange('   ', '')).toBe(true);
    expect(isCacheableRange('2024-01-01', '')).toBe(false);
    expect(isCacheableRange('', '2024-06-01')).toBe(false);
  });

  test('UTC tarih biçimi backend formatıyla aynı', () => {
    const t = Date.UTC(2024, 0, 5, 3, 7, 9) / 1000;
    expect(formatUtcDateTime(t)).toBe('2024-01-05 03:07:09');
    expect(formatUtcDate(t)).toBe('2024-01-05');
  });
});

test.describe('mergeTail', () => {
  test('oluşmakta olan son mum sunucunun kopyasıyla değişir ve yeniler eklenir', () => {
    const cached = series(0, 3); // 0, 1g, 2g
    const tail = [bar(2 * DAY, 999), bar(3 * DAY, 1000)];
    const merged = mergeTail(cached, tail);
    expect(merged.map((c) => c.time)).toEqual([0, DAY, 2 * DAY, 3 * DAY]);
    expect(merged[2].close).toBe(999);
  });

  test('boş kuyruk aynı diziyi (referans) döndürür', () => {
    const cached = series(0, 3);
    expect(mergeTail(cached, [])).toBe(cached);
  });

  test('sırasız ve tekrar eden kuyruk düzeltilir, sonuncu kazanır', () => {
    const cached = series(0, 2);
    const tail = [bar(3 * DAY, 3), bar(DAY, 1), bar(DAY, 11), bar(2 * DAY, 2)];
    const merged = mergeTail(cached, tail);
    expect(merged.map((c) => c.time)).toEqual([0, DAY, 2 * DAY, 3 * DAY]);
    expect(merged[1].close).toBe(11);
  });

  test('kuyruk önbellekten daha geriden başlarsa çakışan kısım sunucudan gelir', () => {
    const cached = series(0, 5);
    const tail = [bar(2 * DAY, 50), bar(3 * DAY, 51)];
    const merged = mergeTail(cached, tail);
    // Önbellekteki 4g mumu kuyruğun gerisinde değil: sunucu onu döndürmediyse
    // artık yok sayılır (sağlayıcı geri çekmiş olabilir).
    expect(merged.map((c) => c.time)).toEqual([0, DAY, 2 * DAY, 3 * DAY]);
    expect(merged[2].close).toBe(50);
  });

  test('girdi dizileri değiştirilmez', () => {
    const cached = series(0, 3);
    const tail = [bar(5 * DAY), bar(4 * DAY)];
    const before = JSON.stringify([cached, tail]);
    mergeTail(cached, tail);
    expect(JSON.stringify([cached, tail])).toBe(before);
  });
});

test.describe('isEntryUsable', () => {
  const nowMs = Date.UTC(2026, 11, 12);
  const nowSec = nowMs / 1000;
  const fresh = { bars: 10, historyFetchedAt: nowMs - 1000 };

  test('son mum hızlı pencere içindeyse kullanılabilir', () => {
    expect(isEntryUsable({ ...fresh, newestTime: nowSec - 10 * DAY }, '1m', nowMs, 3 * DAY * 1000)).toBe(true);
    expect(isEntryUsable({ ...fresh, newestTime: nowSec - 700 * DAY }, '1d', nowMs, 3 * DAY * 1000)).toBe(true);
  });

  test('son mum hızlı pencereden eskiyse kullanılmaz', () => {
    expect(isEntryUsable({ ...fresh, newestTime: nowSec - 15 * DAY }, '1m', nowMs, 3 * DAY * 1000)).toBe(false);
    expect(isEntryUsable({ ...fresh, newestTime: nowSec - 800 * DAY }, '1d', nowMs, 3 * DAY * 1000)).toBe(false);
  });

  test('bilinmeyen zaman dilimi 365 gün sayılır', () => {
    expect(isEntryUsable({ ...fresh, newestTime: nowSec - 300 * DAY }, '2h', nowMs, 3 * DAY * 1000)).toBe(true);
    expect(isEntryUsable({ ...fresh, newestTime: nowSec - 400 * DAY }, '2h', nowMs, 3 * DAY * 1000)).toBe(false);
  });

  test('geçmiş çok eskiden çekildiyse kullanılmaz (bölünme düzeltmeleri)', () => {
    const old = { bars: 10, historyFetchedAt: nowMs - 4 * DAY * 1000, newestTime: nowSec - DAY };
    expect(isEntryUsable(old, '1d', nowMs, 3 * DAY * 1000)).toBe(false);
  });

  test('boş kayıt kullanılmaz', () => {
    expect(isEntryUsable({ bars: 0, historyFetchedAt: nowMs, newestTime: nowSec }, '1d', nowMs, 1e12)).toBe(false);
  });
});

test.describe('hasPeriodSpacing', () => {
  test('aylık kayıtta günlük mumlar reddedilir', () => {
    expect(hasPeriodSpacing(series(0, 5), '1mo')).toBe(false);
  });

  test('gerçek aylık/haftalık seri kabul edilir', () => {
    const months = [0, 31, 59, 90].map((d) => ({ time: d * DAY }));
    expect(hasPeriodSpacing(months, '1mo')).toBe(true);
    const weeks = [0, 7, 14].map((d) => ({ time: d * DAY }));
    expect(hasPeriodSpacing(weeks, '1w')).toBe(true);
  });

  test('sona eklenmiş "son gün" mumu reddedilir', () => {
    const months = [0, 31, 48].map((d) => ({ time: d * DAY }));
    expect(hasPeriodSpacing(months, '1mo')).toBe(false);
  });

  test('diğer dilimler denetlenmez', () => {
    expect(hasPeriodSpacing(series(0, 5), '1d')).toBe(true);
  });
});

test.describe('paketleme', () => {
  test('gidiş-dönüş değerleri birebir korur', () => {
    const candles = [
      { time: 1_700_000_000, open: 0.000123, high: 1e9, low: -5, close: 42.4242, volume: 0 },
      { time: 1_700_000_060, open: 1, high: 2, low: 0.5, close: 1.5, volume: 123456789.987 },
    ];
    const packed = encodeCandles(candles);
    expect(packed.length).toBe(2 * FIELDS_PER_BAR);
    expect(decodeCandles(packed, 2)).toEqual(candles);
  });

  test('boyut uyuşmazlığı bozuk sayılır', () => {
    const packed = encodeCandles(series(0, 3));
    expect(decodeCandles(packed, 4)).toBeNull();
    expect(decodeCandles(packed.subarray(0, 10), 2)).toBeNull();
  });

  test('artan sırada olmayan zaman bozuk sayılır', () => {
    const packed = encodeCandles([bar(10), bar(20)]);
    packed[FIELDS_PER_BAR] = 5;
    expect(decodeCandles(packed, 2)).toBeNull();
  });

  test('NaN zaman bozuk sayılır', () => {
    const packed = encodeCandles([bar(10)]);
    packed[0] = Number.NaN;
    expect(decodeCandles(packed, 1)).toBeNull();
  });
});

test.describe('sanitizeForCache', () => {
  test('replay dolgusu (tf alanı) asla yazılmaz', () => {
    expect(sanitizeForCache([{ ...bar(1), tf: '1d' }, bar(2)])).toBeNull();
  });

  test('boş, sayı olmayan, sırasız ya da tekrar eden seri reddedilir', () => {
    expect(sanitizeForCache([])).toBeNull();
    expect(sanitizeForCache([{ ...bar(1), close: Number.NaN }])).toBeNull();
    expect(sanitizeForCache([bar(2), bar(1)])).toBeNull();
    expect(sanitizeForCache([bar(1), bar(1)])).toBeNull();
  });

  test('eksik hacim sıfıra çekilir, fazladan alanlar atılır', () => {
    const input = [{ ...bar(1), volume: Number.NaN, extra: 'x' } as CachedCandle];
    expect(sanitizeForCache(input)).toEqual([{ ...bar(1), volume: 0 }]);
  });
});

test.describe('selectEvictions', () => {
  test('kayıt sayısı aşılınca en uzun süredir kullanılmayan atılır', () => {
    const metas = [meta('a', 1, 100), meta('b', 1, 300), meta('c', 1, 200)];
    expect(selectEvictions(metas, { maxEntries: 2, maxTotalBars: 1e9 })).toEqual(['a']);
  });

  test('toplam mum bütçesi aşılınca eskiler atılır', () => {
    const metas = [meta('a', 50, 100), meta('b', 60, 300), meta('c', 30, 200)];
    // b(60)+c(30)=90 sığar, a(50) sığmaz.
    expect(selectEvictions(metas, { maxEntries: 10, maxTotalBars: 100 })).toEqual(['a']);
  });

  test('büyük bir kayıt sığmasa da daha küçük eski kayıtlar korunabilir', () => {
    const metas = [meta('new', 10, 300), meta('big', 95, 200), meta('small', 5, 100)];
    expect(selectEvictions(metas, { maxEntries: 10, maxTotalBars: 20 })).toEqual(['big']);
  });

  test('az önce yazılan kayıt en eski olsa da atılmaz', () => {
    const metas = [meta('pinned', 80, 1), meta('b', 30, 500)];
    expect(selectEvictions(metas, { maxEntries: 1, maxTotalBars: 100 }, 'pinned')).toEqual(['b']);
  });

  test('bütçe içindeyse hiçbir şey atılmaz', () => {
    expect(selectEvictions([meta('a', 1, 1), meta('b', 1, 2)], { maxEntries: 5, maxTotalBars: 10 })).toEqual([]);
  });
});

test.describe('CandleCache', () => {
  function makeCache(overrides: Partial<ConstructorParameters<typeof CandleCache>[1]> = {}) {
    let now = 1_000_000;
    const backend = new MemoryCandleCacheBackend();
    const cache = new CandleCache(backend, {
      maxEntries: 3,
      maxTotalBars: 1000,
      maxBarsPerEntry: 500,
      maxHistoryAgeMs: 10_000,
      now: () => now,
      ...overrides,
    });
    return { cache, backend, tick: (ms = 1) => { now += ms; }, setNow: (v: number) => { now = v; } };
  }

  test('yazılan seri aynen okunur ve özet doğru', async () => {
    const { cache } = makeCache();
    const candles = series(1000, 5);
    expect(await cache.save('k', candles, { complete: false, historyFetchedAt: 123 })).toBe(true);
    const entry = await cache.get('k');
    expect(entry?.candles).toEqual(candles);
    expect(entry).toMatchObject({
      bars: 5, oldestTime: 1000, newestTime: 1000 + 4 * DAY, complete: false, historyFetchedAt: 123,
    });
  });

  test('olmayan kayıt undefined döner', async () => {
    const { cache } = makeCache();
    expect(await cache.get('yok')).toBeUndefined();
  });

  test('paketleme çağrı anında yapılır: sonradan değişen dizi yazılanı etkilemez', async () => {
    const { cache } = makeCache();
    const candles = series(0, 3);
    const pending = cache.save('k', candles, { complete: true });
    candles.push(bar(10 * DAY));
    candles[0].close = -1;
    await pending;
    const entry = await cache.get('k');
    expect(entry?.bars).toBe(3);
    expect(entry?.candles[0].close).toBe(100);
  });

  test('aynı anahtara arka arkaya yazmalarda sonuncu kazanır', async () => {
    const { cache } = makeCache();
    const a = cache.save('k', series(0, 2), { complete: false });
    const b = cache.save('k', series(0, 4), { complete: true });
    await Promise.all([a, b]);
    expect((await cache.get('k'))?.bars).toBe(4);
    expect((await cache.get('k'))?.complete).toBe(true);
  });

  test('okuma, erişim damgasını tazeler ve LRU sırasını değiştirir', async () => {
    const { cache, tick } = makeCache({ maxEntries: 2 });
    await cache.save('a', series(0, 2), { complete: true });
    tick();
    await cache.save('b', series(0, 2), { complete: true });
    tick();
    await cache.get('a'); // a artık b'den yeni
    tick();
    await cache.save('c', series(0, 2), { complete: true });
    await new Promise((r) => setTimeout(r, 0));
    const keys = (await cache.listMeta()).map((m) => m.key).sort();
    expect(keys).toEqual(['a', 'c']);
  });

  test('tek kayıt tavanını aşan seri yazılmaz', async () => {
    const { cache } = makeCache({ maxBarsPerEntry: 3 });
    expect(await cache.save('k', series(0, 4), { complete: true })).toBe(false);
    expect(await cache.get('k')).toBeUndefined();
  });

  test('geçersiz seri yazılmaz ve var olan kaydı ezmez', async () => {
    const { cache } = makeCache();
    await cache.save('k', series(0, 3), { complete: true });
    expect(await cache.save('k', [{ ...bar(1), tf: '1d' }], { complete: true })).toBe(false);
    expect((await cache.get('k'))?.bars).toBe(3);
  });

  test('bozuk kayıt okunmaz ve silinir', async () => {
    const { cache, backend } = makeCache();
    await cache.save('k', series(0, 3), { complete: true });
    const record = await backend.read('k');
    await backend.write({ meta: { ...record!.meta, bars: 7 }, packed: record!.packed });
    expect(await cache.get('k')).toBeUndefined();
    expect(await backend.read('k')).toBeUndefined();
  });

  test('getUsable geçmiş yaşını ve kuyruk boşluğunu uygular', async () => {
    const nowMs = Date.UTC(2026, 0, 10);
    const { cache, setNow } = makeCache({ maxHistoryAgeMs: 60_000 });
    setNow(nowMs);
    await cache.save('k', series(nowMs / 1000 - 3 * DAY, 3), { complete: true });
    expect(await cache.getUsable('k', '1d')).toBeDefined();
    setNow(nowMs + 61_000);
    expect(await cache.getUsable('k', '1d')).toBeUndefined();
  });

  test('clear tüm kayıtları siler', async () => {
    const { cache } = makeCache();
    await cache.save('a', series(0, 2), { complete: true });
    await cache.save('b', series(0, 2), { complete: true });
    await cache.clear();
    expect(await cache.listMeta()).toEqual([]);
  });

  test('depo hata fırlatırsa önbellek yalnızca "kayıt yok" gibi davranır', async () => {
    const broken: CandleCacheBackend = {
      read: async () => { throw new Error('bozuk'); },
      write: async () => { throw new Error('kota'); },
      writeMeta: async () => { throw new Error('bozuk'); },
      listMeta: async () => { throw new Error('bozuk'); },
      remove: async () => { throw new Error('bozuk'); },
      clear: async () => { throw new Error('bozuk'); },
    };
    const cache = new CandleCache(broken);
    expect(await cache.get('k')).toBeUndefined();
    expect(await cache.save('k', series(0, 2), { complete: true })).toBe(false);
    expect(await cache.listMeta()).toEqual([]);
    await expect(cache.clear()).resolves.toBeUndefined();
    // Başarısız bir yazma sonraki işlemleri kilitlememeli.
    expect(await cache.get('k')).toBeUndefined();
  });

  test('bütçe aşılınca yazma sırasında eski kayıtlar çıkarılır', async () => {
    const { cache, tick } = makeCache({ maxTotalBars: 10 });
    await cache.save('a', series(0, 6), { complete: true });
    tick();
    await cache.save('b', series(0, 6), { complete: true });
    expect((await cache.listMeta()).map((m) => m.key)).toEqual(['b']);
  });
});
