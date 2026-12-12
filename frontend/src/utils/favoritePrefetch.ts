/**
 * Favorileri boştayken önceden yükleme.
 *
 * Uygulama açıldıktan ve grafik yüklendikten bir süre sonra, "Favoriler"
 * listesindeki sembollerin o anki zaman dilimindeki HIZLI penceresi sırayla
 * çekilip mum önbelleğine yazılır. Kullanıcı bir favoriye tıkladığında grafik
 * önbellekten anında çizilir, sunucuya yalnızca küçük bir kuyruk isteği gider
 * (bkz. candleCache.ts).
 *
 * Sunucuyu yormamak için bilinçli olarak tutumlu:
 *   - yalnızca önbellekte KULLANILABİLİR kaydı olmayan semboller çekilir
 *     (ilk turdan sonra birkaç gün boyunca hiçbir şey çekilmez),
 *   - istekler tek tek ve aralarında bekleyerek gider,
 *   - üst üste hata gelirse tur bırakılır (backend uyuyor/kısıtlıyor olabilir),
 *   - sembol/zaman dilimi değişince ya da sekme gizlenince tur iptal edilir.
 */

import {
  chartCacheKey,
  isEntryUsable,
  type CachedCandle,
  type CandleCacheMeta,
} from './candleCache';

export interface PrefetchSymbol {
  provider: string;
  symbol: string;
}

export interface PrefetchTarget extends PrefetchSymbol {
  key: string;
}

export interface PrefetchPlanOptions {
  maxTargets: number;
  maxHistoryAgeMs: number;
}

export const DEFAULT_PREFETCH = {
  /** Grafik yüklendikten sonra ilk istek için bekleme. */
  startDelayMs: 4000,
  /** İki ön yükleme isteği arası bekleme. */
  gapMs: 1500,
  /** Tek turda en fazla çekilecek sembol. */
  maxTargets: 15,
  /** Bu kadar üst üste hata gelirse tur bırakılır. */
  maxConsecutiveFailures: 2,
};

/**
 * Hangi favorilerin çekileceğine karar verir (saf).
 *
 * Atlananlar: ekrandaki sembol (onu grafik zaten yüklüyor), tekrarlar,
 * bölüm başlıkları/boş semboller ve önbellekte hâlâ kullanılabilir kaydı
 * olanlar. Sıra favori listesindeki sıradır — kullanıcının en üste koyduğu
 * semboller önce hazırlanır.
 */
export function planFavoritePrefetch(
  favorites: ReadonlyArray<PrefetchSymbol & { kind?: string }>,
  timeframe: string,
  currentKey: string | null,
  metas: ReadonlyArray<CandleCacheMeta>,
  nowMs: number,
  options: PrefetchPlanOptions
): PrefetchTarget[] {
  const metaByKey = new Map(metas.map((m) => [m.key, m]));
  const seen = new Set<string>();
  const targets: PrefetchTarget[] = [];

  for (const fav of favorites) {
    if (targets.length >= options.maxTargets) break;
    if (fav.kind === 'section') continue;
    if (!fav.symbol?.trim() || !fav.provider?.trim()) continue;

    const key = chartCacheKey(fav.provider, fav.symbol, timeframe);
    if (key === currentKey || seen.has(key)) continue;
    seen.add(key);

    const meta = metaByKey.get(key);
    if (meta && isEntryUsable(meta, timeframe, nowMs, options.maxHistoryAgeMs)) continue;

    targets.push({ provider: fav.provider.trim().toLowerCase(), symbol: fav.symbol.trim(), key });
  }
  return targets;
}

export interface PrefetchDeps {
  /** Hedefin hızlı penceresini çeker. */
  fetchQuick: (target: PrefetchTarget, signal: AbortSignal) => Promise<CachedCandle[]>;
  /** Önbelleğe yazar; yazılmadıysa (ör. bu arada daha iyisi yazıldı) false. */
  save: (target: PrefetchTarget, candles: CachedCandle[]) => Promise<boolean>;
  signal: AbortSignal;
  gapMs: number;
  maxConsecutiveFailures: number;
  /** Tur devam etmeli mi (ör. sekme görünür mü)? Her istekten önce sorulur. */
  shouldContinue?: () => boolean;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface PrefetchReport {
  saved: string[];
  skipped: string[];
  failed: string[];
  /** Tur neden bitti. */
  stoppedBy: 'done' | 'aborted' | 'failures' | 'paused';
}

/** İptal edilebilir bekleme; iptalde hata fırlatmadan döner. */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Hedefleri sırayla çeker ve yazar. Hiçbir koşulda hata fırlatmaz. */
export async function runFavoritePrefetch(
  targets: ReadonlyArray<PrefetchTarget>,
  deps: PrefetchDeps
): Promise<PrefetchReport> {
  const sleep = deps.sleep ?? abortableSleep;
  const report: PrefetchReport = { saved: [], skipped: [], failed: [], stoppedBy: 'done' };
  let consecutiveFailures = 0;

  for (let i = 0; i < targets.length; i += 1) {
    if (i > 0) await sleep(deps.gapMs, deps.signal);
    if (deps.signal.aborted) {
      report.stoppedBy = 'aborted';
      return report;
    }
    if (deps.shouldContinue && !deps.shouldContinue()) {
      report.stoppedBy = 'paused';
      return report;
    }

    const target = targets[i];
    try {
      const candles = await deps.fetchQuick(target, deps.signal);
      if (deps.signal.aborted) {
        report.stoppedBy = 'aborted';
        return report;
      }
      consecutiveFailures = 0;
      if (candles.length > 0 && (await deps.save(target, candles))) report.saved.push(target.key);
      else report.skipped.push(target.key);
    } catch {
      if (deps.signal.aborted) {
        report.stoppedBy = 'aborted';
        return report;
      }
      report.failed.push(target.key);
      consecutiveFailures += 1;
      if (consecutiveFailures >= deps.maxConsecutiveFailures) {
        report.stoppedBy = 'failures';
        return report;
      }
    }
  }
  return report;
}
