/**
 * Grafik serilerini artımlı besleme.
 *
 * Replay her adımda görünen veriyi bir mum uzatıyor. Eskiden her adımda bütün
 * seriler (mum, hacim, çizgi, her gösterge) `setData` ile BAŞTAN kuruluyordu:
 * 20.000 mumluk bir seride adım başına onlarca bin noktanın yeniden
 * dönüştürülüp kütüphaneye verilmesi demekti. Oysa çoğu adımda değişen tek şey
 * sona eklenen mumdur; `lightweight-charts` bunun için `update` sunar.
 *
 * `feedSeries` bir seriye son verilen kaynağı ve kaç elemanının gösterildiğini
 * hatırlar:
 *   - aynı kaynak, aynı sayı           → hiçbir şey yapılmaz,
 *   - aynı kaynak, bir eleman fazlası  → yalnızca `update(sonEleman)`,
 *   - diğer her durum                  → `setData(kaynak[0..sayı))`.
 *
 * Kaynak dizisi "değişmez" kabul edilir: içeriği değişen her durumda yeni bir
 * dizi gelmelidir (React `useMemo` çıktıları zaten böyledir). Aynı dizinin
 * içeriğini yerinde değiştirmek bu kontrolü yanıltır.
 */

export interface FeedableSeries<P> {
  setData(points: P[]): void;
  update(point: P): void;
}

interface FeedState {
  source: unknown;
  count: number;
}

export class SeriesFeeder {
  private readonly states = new WeakMap<object, FeedState>();

  /**
   * `source[0..count)` aralığını seriye yansıtır; `toPoint` kaynağın bir
   * elemanını serinin beklediği noktaya çevirir.
   *
   * Dönüş değeri hangi yolun kullanıldığıdır (test ve ölçüm için).
   */
  feed<S, P>(
    series: FeedableSeries<P>,
    source: readonly S[],
    count: number,
    toPoint: (item: S) => P
  ): 'skip' | 'update' | 'set' {
    const safeCount = Math.max(0, Math.min(count, source.length));
    const prev = this.states.get(series);

    if (prev && prev.source === source && prev.count === safeCount) {
      return 'skip';
    }

    this.states.set(series, { source, count: safeCount });

    if (prev && prev.source === source && safeCount === prev.count + 1 && safeCount > 0) {
      series.update(toPoint(source[safeCount - 1]));
      return 'update';
    }

    const points: P[] = new Array(safeCount);
    for (let i = 0; i < safeCount; i++) points[i] = toPoint(source[i]);
    series.setData(points);
    return 'set';
  }

  /** Seriyi unutur: bir sonraki besleme kesin olarak `setData` yapar. */
  forget(series: object | null | undefined): void {
    if (series) this.states.delete(series);
  }
}

/**
 * Nedensel bir göstergenin TAM veri üzerinde hesaplanmış sonucundan, verinin
 * ilk `visibleCount` mumuna karşılık gelen nokta sayısı.
 *
 * Buradaki göstergelerin (EMA, RSI, MACD, Bollinger) i. değeri yalnızca
 * 0..i mumlarına bağlıdır ve sonuç dizisi `warmup`. mumdan başlar. Dolayısıyla
 * önek üzerinde yeniden hesaplamak ile tam sonucun ilk
 * `visibleCount - warmup` elemanını almak BİREBİR aynıdır — replay'de gelecek
 * mumlar hiçbir görünen noktayı etkilemez.
 */
export function causalPrefixCount(
  fullLength: number,
  dataLength: number,
  visibleCount: number,
  warmup: number
): number {
  if (fullLength === 0 || visibleCount <= warmup) return 0;
  // Tam sonuç `dataLength - warmup` uzunluğundadır; görünen önek bundan uzun olamaz.
  return Math.min(fullLength, visibleCount - warmup, Math.max(0, dataLength - warmup));
}

/**
 * Seçenekleri yalnızca DEĞİŞTİYSE uygular.
 *
 * Gösterge efekti her replay adımında çalışıyor ve her seri için renk/kalınlık
 * ve görünürlük seçeneklerini yeniden veriyordu. `applyOptions` değer aynı
 * olsa bile grafiği geçersiz kılıp yeniden hesaplatıyor; profilde adım
 * süresinin kayda değer bir kısmı buydu.
 *
 * Aynı hedefe farklı seçenek kümeleri verilebildiği için (ör. renk ayrı,
 * görünürlük ayrı) önbellek, verilen ANAHTAR kümesine göre ayrı tutulur.
 */
export class OptionsCache {
  private readonly applied = new WeakMap<object, Map<string, string>>();

  apply<O extends object>(
    target: { applyOptions(options: O): void } | null | undefined,
    options: O
  ): boolean {
    if (!target) return false;
    const slot = Object.keys(options).sort().join(',');
    const value = JSON.stringify(options);
    let slots = this.applied.get(target);
    if (!slots) {
      slots = new Map();
      this.applied.set(target, slots);
    }
    if (slots.get(slot) === value) return false;
    slots.set(slot, value);
    target.applyOptions(options);
    return true;
  }
}
