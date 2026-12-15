/**
 * Replay'de artımlı grafik besleme doğru mu?
 *
 * Grafik göstergeleri artık her replay adımında görünen önek üzerinde yeniden
 * hesaplanmıyor: TAM veri üzerinde bir kez hesaplanıp önek kadarı
 * gösteriliyor (bkz. `src/charts/seriesFeed.ts`). Bunun doğru olması iki şeye
 * bağlı:
 *
 *   1. Göstergeler nedensel olmalı — önek üzerinde hesap ile tam sonucun öneki
 *      BİREBİR aynı olmalı (yaklaşık değil). Aksi halde replay'deki grafik,
 *      backtest'in gördüğünden farklı olur ve gelecek mumlar görünen değerleri
 *      etkiler (lookahead).
 *   2. `SeriesFeeder` tek mum ilerlemede yalnızca `update` çağırmalı, diğer her
 *      durumda tam `setData` yapmalı.
 */

import { expect, test } from '@playwright/test';

import { SeriesFeeder, causalPrefixCount } from '../src/charts/seriesFeed';
import {
  calculateBollingerBands,
  calculateEMA,
  calculateMACD,
  calculateRSI,
  warmupBars,
} from '../src/utils/indicators';

function makeCandles(n: number, seed = 7) {
  let x = seed;
  const rand = () => {
    x = (x * 1103515245 + 12345) % 2147483648;
    return x / 2147483648;
  };
  const out: { time: number; close: number }[] = [];
  let price = 100;
  for (let i = 0; i < n; i++) {
    price *= 1 + (rand() - 0.5) * 0.04;
    // Ara sıra yatay fiyat: RSI'ın "kayıp yok" dalı da denensin.
    if (i % 17 === 0) price = out.length ? out[out.length - 1].close : price;
    out.push({ time: 1_700_000_000 + i * 3600, close: price });
  }
  return out;
}

test.describe('nedensel önek eşdeğerliği', () => {
  const data = makeCandles(400);

  test('EMA/RSI/Bollinger: önek hesabı == tam sonucun öneki', () => {
    for (const period of [2, 5, 14, 20, 50]) {
      const emaFull = calculateEMA(data, period);
      const rsiFull = calculateRSI(data, period);
      const bbFull = calculateBollingerBands(data, period, 2);
      for (let n = 0; n <= data.length; n += n < 80 ? 1 : 7) {
        const prefix = data.slice(0, n);
        const ema = calculateEMA(prefix, period);
        expect(emaFull.slice(0, causalPrefixCount(emaFull.length, data.length, n, warmupBars('EMA', period))))
          .toEqual(ema);
        const rsi = calculateRSI(prefix, period);
        expect(rsiFull.slice(0, causalPrefixCount(rsiFull.length, data.length, n, warmupBars('RSI', period))))
          .toEqual(rsi);
        const bb = calculateBollingerBands(prefix, period, 2);
        const bbCount = causalPrefixCount(bbFull.middle.length, data.length, n, warmupBars('BollingerBands', period));
        expect(bbFull.upper.slice(0, bbCount)).toEqual(bb.upper);
        expect(bbFull.middle.slice(0, bbCount)).toEqual(bb.middle);
        expect(bbFull.lower.slice(0, bbCount)).toEqual(bb.lower);
      }
    }
  });

  test('MACD: önek hesabı == tam sonucun öneki', () => {
    for (const [fast, slow, signal] of [[12, 26, 9], [5, 35, 5], [3, 10, 2]]) {
      const full = calculateMACD(data, fast, slow, signal);
      const warmup = warmupBars('MACD', fast, slow, signal);
      for (let n = 0; n <= data.length; n += n < 80 ? 1 : 7) {
        const prefix = calculateMACD(data.slice(0, n), fast, slow, signal);
        const count = causalPrefixCount(full.macd.length, data.length, n, warmup);
        expect(full.macd.slice(0, count)).toEqual(prefix.macd);
        expect(full.signal.slice(0, count)).toEqual(prefix.signal);
        expect(full.histogram.slice(0, count)).toEqual(prefix.histogram);
      }
    }
  });

  test('boş veri ve ısınmadan kısa önek', () => {
    expect(causalPrefixCount(0, 0, 0, 14)).toBe(0);
    expect(causalPrefixCount(386, 400, 14, 14)).toBe(0);
    expect(causalPrefixCount(386, 400, 15, 14)).toBe(1);
    expect(causalPrefixCount(386, 400, 400, 14)).toBe(386);
  });
});

test.describe('SeriesFeeder', () => {
  class FakeSeries {
    setCalls: number[][] = [];
    updates: number[] = [];
    setData(points: number[]) {
      this.setCalls.push([...points]);
    }
    update(point: number) {
      this.updates.push(point);
    }
  }

  const id = (v: number) => v;

  test('tek mum ilerleme yalnızca update, aynı durum hiçbir şey', () => {
    const feeder = new SeriesFeeder();
    const series = new FakeSeries();
    const source = [1, 2, 3, 4, 5];

    expect(feeder.feed(series, source, 3, id)).toBe('set');
    expect(series.setCalls).toEqual([[1, 2, 3]]);

    expect(feeder.feed(series, source, 4, id)).toBe('update');
    expect(series.updates).toEqual([4]);

    expect(feeder.feed(series, source, 4, id)).toBe('skip');
    expect(series.setCalls.length).toBe(1);
  });

  test('geri sarma, sıçrama ve yeni kaynak tam setData yapar', () => {
    const feeder = new SeriesFeeder();
    const series = new FakeSeries();
    const source = [1, 2, 3, 4, 5];

    feeder.feed(series, source, 4, id);
    expect(feeder.feed(series, source, 3, id)).toBe('set'); // geri sarma
    expect(feeder.feed(series, source, 5, id)).toBe('set'); // iki mum ileri
    expect(feeder.feed(series, [9, 8, 7, 6, 5, 4], 6, id)).toBe('set'); // yeni veri
    expect(series.setCalls.at(-1)).toEqual([9, 8, 7, 6, 5, 4]);
    expect(series.updates).toEqual([]);
  });

  test('forget sonrası tam setData, sayı sınırlanır', () => {
    const feeder = new SeriesFeeder();
    const series = new FakeSeries();
    const source = [1, 2, 3];

    feeder.feed(series, source, 2, id);
    feeder.forget(series);
    expect(feeder.feed(series, source, 3, id)).toBe('set');
    expect(feeder.feed(series, source, 99, id)).toBe('skip');
    expect(feeder.feed(series, source, -1, id)).toBe('set');
    expect(series.setCalls.at(-1)).toEqual([]);
  });
});
