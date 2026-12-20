/**
 * Tarayıcı tarafı mum önbelleği — saf mantık.
 *
 * Neden var: grafik her sembol/zaman dilimi değişiminde `/market/data`'ya
 * baştan gidiyordu ve istemcide hiçbir kopya tutulmuyordu. Üretimde backend
 * (Render free) uykudan uyanınca RAM ve parquet önbelleği de boş olduğundan,
 * daha önce açılmış bir pariteye dönmek bile saniyeler sürebiliyordu.
 *
 * Yaklaşım "önce önbellek, sonra yalnızca kuyruk":
 *   1. Önbellekte kayıt varsa anında çizilir.
 *   2. Sunucudan YALNIZCA önbellekteki son mumdan sonrası istenir; son mum da
 *      tekrar istenir çünkü o mum hâlâ oluşuyor olabilir.
 *   3. Geçmiş henüz tam inmemişse (`complete=false`) eski davranıştaki
 *      arkaplan derinleştirmesi devam eder.
 *
 * Bu dosya depolamadan bağımsızdır: IndexedDB uyarlaması `candleCacheIdb.ts`
 * içindedir. Böylece mantık tarayıcısız `logic` testleriyle doğrulanabiliyor.
 *
 * Lookahead açısından: önbellek yalnızca canlı grafiğin (replay DIŞI, tarih
 * aralığı seçilmemiş) verisini tutar. Replay penceresi hiç yazılmaz, okunmaz.
 */

export interface CachedCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/** Kaydın veri olmadan okunabilen özeti — çıkarma kararı bununla verilir. */
export interface CandleCacheMeta {
  key: string;
  bars: number;
  oldestTime: number;
  newestTime: number;
  /** Geçmişin tamamı (arkaplan derinleştirmesi dahil) indi mi? */
  complete: boolean;
  /**
   * Geçmişin sunucudan EN SON baştan çekildiği an (ms). Kuyruk tazelemesi bunu
   * güncellemez: hisse bölünmesi gibi geçmişe dönük düzeltmeler ancak geçmiş
   * baştan çekilince yansır, bu yüzden kayıt `maxHistoryAgeMs`'den yaşlıysa
   * yok sayılır.
   */
  historyFetchedAt: number;
  /** Son okunma/yazılma anı (ms) — LRU çıkarma sırası. */
  lastAccess: number;
}

export interface CandleCacheEntry extends CandleCacheMeta {
  candles: CachedCandle[];
}

export interface StoredRecord {
  meta: CandleCacheMeta;
  /** `FIELDS_PER_BAR` alanlı ardışık paket (bkz. encodeCandles). */
  packed: Float64Array;
}

/**
 * Depolama arayüzü. IndexedDB ve bellek uyarlamaları bunu uygular.
 * Uyarlamalar hata fırlatabilir; `CandleCache` hepsini yutar — önbellek hiçbir
 * koşulda grafiğin yüklenmesini bozmamalı.
 */
export interface CandleCacheBackend {
  read(key: string): Promise<StoredRecord | undefined>;
  write(record: StoredRecord): Promise<void>;
  writeMeta(meta: CandleCacheMeta): Promise<void>;
  listMeta(): Promise<CandleCacheMeta[]>;
  remove(keys: string[]): Promise<void>;
  clear(): Promise<void>;
}

export interface CandleCacheOptions {
  /** En fazla kayıt sayısı (sembol × zaman dilimi). */
  maxEntries: number;
  /** Tüm kayıtların toplam mum sayısı tavanı (≈ 48 bayt/mum). */
  maxTotalBars: number;
  /** Tek kayıt bundan büyükse hiç yazılmaz (kırpmak geçmişi sessizce kısaltırdı). */
  maxBarsPerEntry: number;
  /** Geçmiş bu kadar eskiyse kayıt kullanılmaz (bkz. historyFetchedAt). */
  maxHistoryAgeMs: number;
  now: () => number;
}

/**
 * Varsayılan bütçe. Tek kayıt tavanı backend'in en büyük saklama sınırına
 * (RETENTION_1M = 100.000) eşit: pratikte hiçbir tam yükleme reddedilmez.
 * Toplam 600.000 mum ≈ 29 MB — tarayıcı kotalarının çok altında.
 */
export const DEFAULT_CACHE_OPTIONS: CandleCacheOptions = {
  maxEntries: 40,
  maxTotalBars: 600_000,
  maxBarsPerEntry: 100_000,
  maxHistoryAgeMs: 3 * 24 * 60 * 60 * 1000,
  now: () => Date.now(),
};

export const FIELDS_PER_BAR = 6;

/**
 * Grafik ilk açıldığında hemen gösterilecek "hızlı" pencere (gün). Kalan
 * geçmiş arkaplanda çekilir. App.tsx ve favori ön yüklemesi aynı pencereyi
 * kullanır; ayrıca önbellekteki son mum bu kadar eskiyse kuyruk tazelemesi
 * yerine normal yükleme yapılır (kuyruk, hızlı pencereden büyük olmamalı).
 */
export const QUICK_WINDOW_DAYS: Record<string, number> = {
  '1m': 14,
  '5m': 30,
  '15m': 45,
  '1h': 120,
  '4h': 240,
  '1d': 730,
  '1w': 1825,
  '1mo': 3650,
};

export function quickWindowDays(timeframe: string): number {
  return QUICK_WINDOW_DAYS[timeframe] ?? 365;
}

/**
 * Önbellek anahtarı. Sağlayıcı küçük, sembol büyük harfe çevrilir: grafik ve
 * izleme listesi aynı sembolü farklı yazımla taşıyabiliyor ve ikisi aynı
 * kayda denk gelmeli.
 */
export function chartCacheKey(provider: string, symbol: string, timeframe: string): string {
  return `${provider.trim().toLowerCase()}|${symbol.trim().toUpperCase()}|${timeframe}`;
}

/**
 * Yalnızca "varsayılan aralık" (başlangıç/bitiş seçilmemiş) önbelleğe girer.
 * Kullanıcının seçtiği özel bir aralık başka bir veri kümesidir; aynı
 * anahtara yazılırsa sonraki açılışta yanlış aralık gösterilirdi.
 */
export function isCacheableRange(start: string, end: string): boolean {
  return !(start && start.trim()) && !(end && end.trim());
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** Haftalık/aylık iki mum arasında olabilecek en kısa aralığın altı (sn). */
const MIN_PERIOD_GAP_SEC: Record<string, number> = {
  '1w': 6 * 86_400,
  '1mo': 27 * 86_400,
};

/**
 * Haftalık/aylık kayıt gerçekten o dilimin mumlarını mı taşıyor?
 *
 * Binance'in KuCoin yedeği eskiden `1mo` isteğine günlük mum döndürüyordu ve
 * bu seri `…|1mo` anahtarıyla önbelleğe yazıldı. Böyle bir kayıt (ya da sona
 * eklenmiş "son gün" satırı) bir sonraki açılışta yine günlük grafik
 * gösterirdi; reddedilip sunucudan baştan çekilir.
 */
export function hasPeriodSpacing(candles: { time: number }[], timeframe: string): boolean {
  const minGap = MIN_PERIOD_GAP_SEC[timeframe];
  if (minGap === undefined) return true;
  for (let i = 1; i < candles.length; i++) {
    if (candles[i].time - candles[i - 1].time < minGap) return false;
  }
  return true;
}

/** Saniye → backend'in kabul ettiği UTC `YYYY-MM-DD HH:MM:SS`. */
export function formatUtcDateTime(timeSec: number): string {
  const d = new Date(timeSec * 1000);
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
  );
}

/** Saniye → UTC `YYYY-MM-DD`. */
export function formatUtcDate(timeSec: number): string {
  return formatUtcDateTime(timeSec).slice(0, 10);
}

/**
 * Önbellekteki seriye sunucudan gelen kuyruğu ekler.
 *
 * Kuyruğun ilk mumundan itibaren önbellek değil sunucu kazanır: son mum
 * önbelleğe yazıldığında hâlâ oluşuyor olabilirdi, sunucunun kopyası daha
 * güncel. Kuyruk boşsa aynı dizi (referans olarak) döner — çağıran "değişti
 * mi" sorusunu `!==` ile cevaplayabilsin.
 */
export function mergeTail<T extends { time: number }>(cached: T[], tail: T[]): T[] {
  if (tail.length === 0) return cached;
  const sortedTail = [...tail].sort((a, b) => a.time - b.time);
  const firstTailTime = sortedTail[0].time;
  const head = cached.filter((c) => c.time < firstTailTime);
  // Kuyruk kendi içinde tekrar eden zaman taşıyorsa sonuncusu kazanır.
  const dedupedTail: T[] = [];
  for (const bar of sortedTail) {
    const last = dedupedTail[dedupedTail.length - 1];
    if (last && last.time === bar.time) dedupedTail[dedupedTail.length - 1] = bar;
    else dedupedTail.push(bar);
  }
  return [...head, ...dedupedTail];
}

/**
 * Bir kaydın kullanılabilir olup olmadığı.
 *
 * - Son mum hızlı pencereden daha eskiyse kuyruk, ilk açılış penceresinden
 *   büyük olurdu: normal yükleme daha ucuz ve doğru.
 * - Geçmiş `maxHistoryAgeMs`'den önce çekildiyse geçmişe dönük düzeltmeler
 *   (bölünme/temettü ayarlaması) kaçırılmış olabilir.
 */
export function isEntryUsable(
  meta: Pick<CandleCacheMeta, 'newestTime' | 'historyFetchedAt' | 'bars'>,
  timeframe: string,
  nowMs: number,
  maxHistoryAgeMs: number
): boolean {
  if (meta.bars <= 0) return false;
  if (nowMs - meta.historyFetchedAt > maxHistoryAgeMs) return false;
  const maxGapSec = quickWindowDays(timeframe) * 24 * 60 * 60;
  return nowMs / 1000 - meta.newestTime <= maxGapSec;
}

/**
 * Mumları kompakt bir Float64Array'e paketler. Nesne dizisi yerine tek bir
 * tamponu saklamak IndexedDB'de hem yer hem yapısal kopyalama süresi kazandırır.
 */
export function encodeCandles(candles: CachedCandle[]): Float64Array {
  const packed = new Float64Array(candles.length * FIELDS_PER_BAR);
  candles.forEach((c, i) => {
    const o = i * FIELDS_PER_BAR;
    packed[o] = c.time;
    packed[o + 1] = c.open;
    packed[o + 2] = c.high;
    packed[o + 3] = c.low;
    packed[o + 4] = c.close;
    packed[o + 5] = c.volume;
  });
  return packed;
}

/**
 * Paketi geri açar. Bozuk bir paket (boyut uyuşmazlığı, sıralı olmayan ya da
 * sayı olmayan zaman) `null` döner — yarım veriyi grafiğe vermektense kaydı
 * atmak doğru.
 */
export function decodeCandles(packed: Float64Array, expectedBars: number): CachedCandle[] | null {
  if (!(packed instanceof Float64Array)) return null;
  if (packed.length !== expectedBars * FIELDS_PER_BAR) return null;
  const out: CachedCandle[] = new Array(expectedBars);
  let prevTime = -Infinity;
  for (let i = 0; i < expectedBars; i += 1) {
    const o = i * FIELDS_PER_BAR;
    const time = packed[o];
    if (!Number.isFinite(time) || time <= prevTime) return null;
    prevTime = time;
    out[i] = {
      time,
      open: packed[o + 1],
      high: packed[o + 2],
      low: packed[o + 3],
      close: packed[o + 4],
      volume: packed[o + 5],
    };
  }
  return out;
}

/**
 * Kaydedilecek seriyi doğrular ve normalize eder. Saklanmaması gereken bir
 * seri için `null` döner:
 *   - boş seri,
 *   - `tf` alanı taşıyan mumlar (replay penceresinin görsel dolgusu — canlı
 *     grafiğin verisi değil),
 *   - sayı olmayan alan,
 *   - artan sırada olmayan ya da tekrar eden zaman.
 */
export function sanitizeForCache(
  candles: ReadonlyArray<CachedCandle & { tf?: string }>
): CachedCandle[] | null {
  if (candles.length === 0) return null;
  const out: CachedCandle[] = new Array(candles.length);
  let prevTime = -Infinity;
  for (let i = 0; i < candles.length; i += 1) {
    const c = candles[i];
    if (c.tf !== undefined) return null;
    const { time, open, high, low, close, volume } = c;
    if (![time, open, high, low, close].every(Number.isFinite)) return null;
    if (time <= prevTime) return null;
    prevTime = time;
    out[i] = { time, open, high, low, close, volume: Number.isFinite(volume) ? volume : 0 };
  }
  return out;
}

/**
 * Hangi kayıtların atılacağını seçer: en son kullanılan önce korunur, sayı ve
 * toplam mum bütçesi aşılınca kalanlar atılır. `pinnedKey` (az önce yazılan)
 * hiçbir zaman atılmaz.
 */
export function selectEvictions(
  metas: CandleCacheMeta[],
  options: Pick<CandleCacheOptions, 'maxEntries' | 'maxTotalBars'>,
  pinnedKey?: string
): string[] {
  const sorted = [...metas].sort((a, b) => {
    if (a.key === pinnedKey) return -1;
    if (b.key === pinnedKey) return 1;
    return b.lastAccess - a.lastAccess;
  });
  const evict: string[] = [];
  let count = 0;
  let total = 0;
  for (const meta of sorted) {
    const fits = count + 1 <= options.maxEntries && total + meta.bars <= options.maxTotalBars;
    if (fits || meta.key === pinnedKey) {
      count += 1;
      total += meta.bars;
    } else {
      evict.push(meta.key);
    }
  }
  return evict;
}

/** Bellek içi depo — testler ve IndexedDB'nin olmadığı ortamlar için. */
export class MemoryCandleCacheBackend implements CandleCacheBackend {
  private records = new Map<string, StoredRecord>();

  async read(key: string): Promise<StoredRecord | undefined> {
    const r = this.records.get(key);
    return r ? { meta: { ...r.meta }, packed: r.packed } : undefined;
  }

  async write(record: StoredRecord): Promise<void> {
    this.records.set(record.meta.key, { meta: { ...record.meta }, packed: record.packed });
  }

  async writeMeta(meta: CandleCacheMeta): Promise<void> {
    const r = this.records.get(meta.key);
    if (r) this.records.set(meta.key, { meta: { ...meta }, packed: r.packed });
  }

  async listMeta(): Promise<CandleCacheMeta[]> {
    return [...this.records.values()].map((r) => ({ ...r.meta }));
  }

  async remove(keys: string[]): Promise<void> {
    keys.forEach((k) => this.records.delete(k));
  }

  async clear(): Promise<void> {
    this.records.clear();
  }
}

export interface SaveOptions {
  complete: boolean;
  /** Verilmezse "şimdi" — yani geçmiş az önce baştan çekildi. */
  historyFetchedAt?: number;
  /**
   * Doluysa (zaman dilimi), bu anahtar için o dilimde hâlâ KULLANILABİLİR bir
   * kayıt varsa yazma atlanır. Favori ön yüklemesi bunu kullanır: istek
   * sürerken kullanıcı o sembolü açıp tam geçmişi yazdıysa, ön yüklemenin
   * dar penceresi onu ezmemeli. Kontrol yazma kuyruğunun İÇİNDE yapılır,
   * yani aynı örnek üzerinden gelen diğer yazmalara göre atomiktir.
   */
  skipIfUsableFor?: string;
}

/**
 * Önbelleğin tek giriş noktası. Her yöntem hataları yutar: depo bozuk,
 * kota dolu ya da IndexedDB kapalı olsa bile çağıran yalnızca "kayıt yok"
 * görür ve normal yükleme yoluna düşer.
 */
export class CandleCache {
  private readonly options: CandleCacheOptions;
  /**
   * Aynı anahtara arka arkaya gelen yazmaları sıraya koyar. Ön plan yüklemesi
   * ile arkaplan derinleştirmesi neredeyse aynı anda yazabiliyor; sıra
   * garanti edilmezse eski (kısa) seri yeni (uzun) serinin üzerine düşebilirdi.
   */
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(private readonly backend: CandleCacheBackend, options: Partial<CandleCacheOptions> = {}) {
    this.options = { ...DEFAULT_CACHE_OPTIONS, ...options };
  }

  /** Kaydı okur; bozuksa siler. Kullanılabilirlik kararı çağırana kalır. */
  async get(key: string): Promise<CandleCacheEntry | undefined> {
    try {
      await this.writeChain;
      const record = await this.backend.read(key);
      if (!record) return undefined;
      const candles = decodeCandles(record.packed, record.meta.bars);
      if (!candles || candles.length === 0) {
        await this.backend.remove([key]).catch(() => undefined);
        return undefined;
      }
      const meta: CandleCacheMeta = { ...record.meta, lastAccess: this.options.now() };
      // Erişim damgası en iyi çaba: başarısız olması okumayı bozmaz.
      void this.backend.writeMeta(meta).catch(() => undefined);
      return { ...meta, candles };
    } catch {
      return undefined;
    }
  }

  /**
   * Kayıt varsa VE bu zaman dilimi için hâlâ kullanılabilirse döner
   * (bkz. isEntryUsable).
   */
  async getUsable(key: string, timeframe: string): Promise<CandleCacheEntry | undefined> {
    const entry = await this.get(key);
    if (!entry) return undefined;
    if (!hasPeriodSpacing(entry.candles, timeframe)) return undefined;
    return isEntryUsable(entry, timeframe, this.options.now(), this.options.maxHistoryAgeMs)
      ? entry
      : undefined;
  }

  /**
   * Seriyi yazar. Paketleme ÇAĞRI ANINDA, eşzamanlı yapılır: çağıran diziyi
   * hemen ardından değiştirse bile yazılan, çağrı anındaki görüntüdür.
   * Yazılmadıysa (geçersiz/çok büyük seri ya da depo hatası) `false` döner.
   */
  save(key: string, candles: ReadonlyArray<CachedCandle & { tf?: string }>, opts: SaveOptions): Promise<boolean> {
    const clean = sanitizeForCache(candles);
    if (!clean || clean.length > this.options.maxBarsPerEntry || clean.length > this.options.maxTotalBars) {
      return Promise.resolve(false);
    }
    const now = this.options.now();
    const meta: CandleCacheMeta = {
      key,
      bars: clean.length,
      oldestTime: clean[0].time,
      newestTime: clean[clean.length - 1].time,
      complete: opts.complete,
      historyFetchedAt: opts.historyFetchedAt ?? now,
      lastAccess: now,
    };
    const packed = encodeCandles(clean);

    const run = async (): Promise<boolean> => {
      try {
        if (opts.skipIfUsableFor) {
          const existing = (await this.backend.listMeta()).find((m) => m.key === key);
          if (
            existing &&
            isEntryUsable(existing, opts.skipIfUsableFor, this.options.now(), this.options.maxHistoryAgeMs)
          ) {
            return false;
          }
        }
        await this.backend.write({ meta, packed });
        const metas = await this.backend.listMeta();
        const evict = selectEvictions(metas, this.options, key);
        if (evict.length > 0) await this.backend.remove(evict);
        return true;
      } catch {
        return false;
      }
    };
    const result = this.writeChain.then(run, run);
    this.writeChain = result;
    return result;
  }

  async listMeta(): Promise<CandleCacheMeta[]> {
    try {
      await this.writeChain;
      return await this.backend.listMeta();
    } catch {
      return [];
    }
  }

  async clear(): Promise<void> {
    try {
      await this.writeChain;
      await this.backend.clear();
    } catch {
      // Silinemeyen önbellek bir sonraki yazmada zaten çıkarılır.
    }
  }

  get settings(): Readonly<CandleCacheOptions> {
    return this.options;
  }
}
