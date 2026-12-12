/**
 * Mum önbelleğinin IndexedDB uyarlaması ve uygulama genelindeki tek örnek.
 *
 * İki ayrı nesne deposu var:
 *   - `meta`: kaydın özeti (küçük). Çıkarma kararı için tüm kayıtların
 *     özetini okumak, hiçbir mum verisini belleğe almadan yapılabilsin.
 *   - `bars`: paketlenmiş mumlar (Float64Array, bkz. candleCache.encodeCandles).
 *
 * IndexedDB yoksa ya da açılamıyorsa (gizli pencere kısıtları, kota, eski
 * tarayıcı) bellek içi depoya düşülür — önbellek bu sekmenin ömrüyle sınırlı
 * kalır ama uygulama aynen çalışır.
 */

import { SESSION_CLEARED_EVENT } from '../auth/authSession';
import {
  CandleCache,
  MemoryCandleCacheBackend,
  type CandleCacheBackend,
  type CandleCacheMeta,
  type StoredRecord,
} from './candleCache';

export const CANDLE_CACHE_DB_NAME = 'replay-candle-cache';
const DB_VERSION = 1;
const META_STORE = 'meta';
const BARS_STORE = 'bars';

interface BarsRow {
  key: string;
  packed: Float64Array;
}

function requestToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB işlemi iptal edildi'));
    tx.onerror = () => reject(tx.error);
  });
}

export class IndexedDbCandleCacheBackend implements CandleCacheBackend {
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(private readonly dbName: string = CANDLE_CACHE_DB_NAME) {}

  private open(): Promise<IDBDatabase> {
    if (!this.dbPromise) {
      this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(this.dbName, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE, { keyPath: 'key' });
          if (!db.objectStoreNames.contains(BARS_STORE)) db.createObjectStore(BARS_STORE, { keyPath: 'key' });
        };
        req.onsuccess = () => {
          const db = req.result;
          // Başka bir sekme şemayı yükseltmek isterse bağlantıyı bırak; bir
          // sonraki çağrı yeniden açar.
          db.onversionchange = () => {
            db.close();
            this.dbPromise = null;
          };
          resolve(db);
        };
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(new Error('IndexedDB açılışı engellendi'));
      }).catch((err) => {
        this.dbPromise = null;
        throw err;
      });
    }
    return this.dbPromise;
  }

  async read(key: string): Promise<StoredRecord | undefined> {
    const db = await this.open();
    const tx = db.transaction([META_STORE, BARS_STORE], 'readonly');
    const [meta, bars] = await Promise.all([
      requestToPromise(tx.objectStore(META_STORE).get(key) as IDBRequest<CandleCacheMeta | undefined>),
      requestToPromise(tx.objectStore(BARS_STORE).get(key) as IDBRequest<BarsRow | undefined>),
    ]);
    if (!meta || !bars) return undefined;
    return { meta, packed: bars.packed };
  }

  async write(record: StoredRecord): Promise<void> {
    const db = await this.open();
    const tx = db.transaction([META_STORE, BARS_STORE], 'readwrite');
    tx.objectStore(META_STORE).put(record.meta);
    tx.objectStore(BARS_STORE).put({ key: record.meta.key, packed: record.packed } satisfies BarsRow);
    await txDone(tx);
  }

  async writeMeta(meta: CandleCacheMeta): Promise<void> {
    const db = await this.open();
    const tx = db.transaction([META_STORE], 'readwrite');
    const store = tx.objectStore(META_STORE);
    // Kayıt bu arada silinmişse yalnızca özetini geri yazmak, verisi olmayan
    // bir "hayalet" kayıt bırakırdı.
    const existing = await requestToPromise(store.get(meta.key) as IDBRequest<CandleCacheMeta | undefined>);
    if (existing) store.put(meta);
    await txDone(tx);
  }

  async listMeta(): Promise<CandleCacheMeta[]> {
    const db = await this.open();
    const tx = db.transaction([META_STORE], 'readonly');
    return requestToPromise(tx.objectStore(META_STORE).getAll() as IDBRequest<CandleCacheMeta[]>);
  }

  async remove(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    const db = await this.open();
    const tx = db.transaction([META_STORE, BARS_STORE], 'readwrite');
    keys.forEach((k) => {
      tx.objectStore(META_STORE).delete(k);
      tx.objectStore(BARS_STORE).delete(k);
    });
    await txDone(tx);
  }

  async clear(): Promise<void> {
    const db = await this.open();
    const tx = db.transaction([META_STORE, BARS_STORE], 'readwrite');
    tx.objectStore(META_STORE).clear();
    tx.objectStore(BARS_STORE).clear();
    await txDone(tx);
  }
}

/**
 * IndexedDB'yi dener; ilk işlem başarısız olursa kalıcı olarak bellek içi
 * depoya geçer. Her çağrıda IndexedDB'yi yeniden denemek, bozuk bir ortamda
 * her grafik yüklemesine boşuna bir hata turu eklerdi.
 */
class FallbackBackend implements CandleCacheBackend {
  private active: CandleCacheBackend;
  private fellBack = false;

  constructor(primary: CandleCacheBackend | null, private readonly memory: CandleCacheBackend) {
    this.active = primary ?? memory;
    if (!primary) this.fellBack = true;
  }

  private async run<T>(op: (b: CandleCacheBackend) => Promise<T>): Promise<T> {
    try {
      return await op(this.active);
    } catch (err) {
      if (this.fellBack) throw err;
      this.fellBack = true;
      this.active = this.memory;
      console.warn('Mum önbelleği IndexedDB kullanamıyor, bellek içi depoya geçildi:', err);
      return op(this.active);
    }
  }

  read(key: string) { return this.run((b) => b.read(key)); }
  write(record: StoredRecord) { return this.run((b) => b.write(record)); }
  writeMeta(meta: CandleCacheMeta) { return this.run((b) => b.writeMeta(meta)); }
  listMeta() { return this.run((b) => b.listMeta()); }
  remove(keys: string[]) { return this.run((b) => b.remove(keys)); }
  clear() { return this.run((b) => b.clear()); }
}

let instance: CandleCache | null = null;

/** Uygulama genelindeki tek mum önbelleği. */
export function getCandleCache(): CandleCache {
  if (!instance) {
    const hasIdb = typeof indexedDB !== 'undefined';
    instance = new CandleCache(
      new FallbackBackend(hasIdb ? new IndexedDbCandleCacheBackend() : null, new MemoryCandleCacheBackend())
    );
  }
  return instance;
}

// Çıkışta (ya da oturum düşünce) önbellek silinir: piyasa verisi kişisel
// değil, ama ortak bir bilgisayarda bir sonraki kullanıcı hangi sembollere
// bakıldığını görmemeli.
if (typeof window !== 'undefined') {
  window.addEventListener(SESSION_CLEARED_EVENT, () => {
    void getCandleCache().clear();
  });
}
