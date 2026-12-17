import { SessionChangedError } from '../auth/authSession';
/**
 * Strateji Store.
 *
 * Mevcut projedeki store convention'ına uygun (replayStore gibi custom store).
 * Strateji listesi, aktif strateji, yükleme/hata durumu yönetimi.
 */

import { useState, useEffect } from 'react';
import type {
  Strategy,
  StrategyCreateRequest,
  StrategyUpdateRequest,
  EvaluateRequest,
  EvaluateResponse,
  IndicatorInfo,
  SingleEvaluationLogItem,
} from '../types/strategy';
import { strategyApi } from '../services/strategyApi';
import { errorMessage, isAbortError, toAppError } from '../utils/errors';
import type { AppError, BacktestRun } from '../types/async';

export interface StrategyState {
  strategies: Strategy[];
  activeStrategy: Strategy | null;
  indicators: IndicatorInfo[];
  /**
   * Tekli testin durumu — test panelinin tek kaynağı (bkz. types/async.ts).
   * Aşağıdaki `evaluateResult`/`isEvaluating` bundan türetilir ve grafiğin
   * sinyal okları gibi yalnızca "sonuç var mı" diye bakan yerler için durur.
   */
  evalRun: BacktestRun;
  /** Grafikte çizilecek sonuç: `done` ya da işlemsiz (`no_trades`) testte dolu. */
  evaluateResult: EvaluateResponse | null;
  singleEvalHistory: SingleEvaluationLogItem[];
  isLoading: boolean;
  isEvaluating: boolean;
  /**
   * Strateji listesi/CRUD hatası. Test hataları BURAYA YAZILMAZ (evalRun'da):
   * eskiden ikisi ortaktı ve strateji silme hatası test panelinde görünüyordu.
   */
  error: string | null;
  /** `error`'ın kaynak/retry bilgili hâli (liste hatasında ErrorState için). */
  errorInfo: AppError | null;
}

/**
 * Bir testin istek kimliği. Sonuç bu anahtarla saklanır; formdaki ayarlardan
 * aynı yolla üretilen anahtar farklıysa sonuç "güncel değil" sayılır.
 *
 * Stratejinin `updated_at`'i de dahil: kurallar kaydedilip değiştiğinde de
 * eski sonuç bayatlar. Anahtar sırası sabit tutulur (JSON.stringify nesne
 * sırasına duyarlı).
 */
export function evaluationRequestKey(
  strategyId: string,
  strategyStamp: string | undefined,
  params: EvaluateRequest,
): string {
  const keys = params.param_overrides ? Object.keys(params.param_overrides).sort() : [];
  // `{}` ile hiç verilmemiş aynı şey: ikisi de stratejinin varsayılanları.
  const overrides = keys.length > 0 ? keys.map((k) => [k, params.param_overrides![k]]) : null;
  return JSON.stringify([
    strategyId,
    strategyStamp ?? '',
    params.provider,
    params.symbol.toUpperCase(),
    params.timeframe,
    params.start || null,
    params.end || null,
    params.limit_bars ?? null,
    Boolean(params.allow_short),
    overrides,
    // starting_balance/sizing bilerek YOK: test paneli bunları göndermiyor
    // (sunucu varsayılanı), ama sunucunun kaydettiği geçmiş istek
    // varsayılanlarla dolu döner — dahil edilseydi geçmişten açılan her
    // sonuç sebepsiz yere "güncel değil" görünürdü.
  ]);
}

function strategyStamp(id: string): string | undefined {
  const s = currentState.strategies.find((x) => x.id === id) ??
    (currentState.activeStrategy?.id === id ? currentState.activeStrategy : null);
  return s?.updated_at;
}

// ─── Sayfa yenilemeye dayanıklılık ──────────────────────────────────────────
//
// Son testin isteği sekme oturumunda (sessionStorage) tutulur. Sayfa
// yenilenince ya da Strateji sekmesine geri dönülünce form bu istekle
// doldurulur ve sonuç sunucudaki test geçmişinden geri yüklenir — sunucu her
// tekli testi zaten kaydediyor (strategy_evaluations). sessionStorage: yeni
// sekme temiz başlar, aynı sekmede yenileme durumu korur.

const EVAL_SESSION_KEY = 'replay_eval_session';

export interface EvalSession {
  strategyId: string;
  request: EvaluateRequest;
  status: 'running' | 'settled';
  /**
   * Test başlarken aynı strateji/sembol/zaman dilimi için geçmişteki kaydın
   * zamanı. Yenilemeden sonra kayıt zamanı bundan farklıysa yarıda kalan
   * test sunucuda tamamlanmış demektir (saat karşılaştırması yok: istemci
   * ile sunucu saati farklı olabilir).
   */
  previousExecutedAt: string | null;
}

function hasSessionStorage(): boolean {
  try {
    return typeof sessionStorage !== 'undefined';
  } catch {
    return false;
  }
}

function writeEvalSession(session: EvalSession | null): void {
  if (!hasSessionStorage()) return;
  try {
    if (session) sessionStorage.setItem(EVAL_SESSION_KEY, JSON.stringify(session));
    else sessionStorage.removeItem(EVAL_SESSION_KEY);
  } catch {
    // Kota/gizli mod: kalıcılık yalnızca bir kolaylık.
  }
}

export function readEvalSession(): EvalSession | null {
  if (!hasSessionStorage()) return null;
  try {
    const raw = sessionStorage.getItem(EVAL_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as EvalSession;
    return parsed && typeof parsed.strategyId === 'string' && parsed.request ? parsed : null;
  } catch {
    return null;
  }
}

function sameCombo(item: SingleEvaluationLogItem, strategyId: string, req: EvaluateRequest): boolean {
  return (
    item.strategy_id === strategyId &&
    item.provider === req.provider &&
    item.symbol.toUpperCase() === req.symbol.toUpperCase() &&
    item.timeframe === req.timeframe
  );
}

/** Bir sonucun hangi duruma düştüğü: işlem yoksa ve açık pozisyon da yoksa "boş". */
function settleRun(result: EvaluateResponse, requestKey: string, request?: EvaluateRequest): BacktestRun {
  const trades = result.total_trades ?? 0;
  if (trades === 0 && !result.open_position) {
    return { status: 'empty', reason: 'no_trades', requestKey, result, request };
  }
  return {
    status: 'done',
    result,
    requestKey,
    warnings: (result.warnings ?? []).map((w) => ({ code: w.code, message: w.message })),
  };
}

/** `evalRun`'dan türetilen eski alanlar ile birlikte yazar (ikisi ayrışmasın). */
function setRun(run: BacktestRun, extra: Partial<StrategyState> = {}) {
  setState({
    ...extra,
    evalRun: run,
    isEvaluating: run.status === 'running',
    evaluateResult:
      run.status === 'done' ? run.result : run.status === 'empty' ? run.result ?? null : null,
  });
}

/** Kayıt kimliği: aynı strateji + parite + timeframe için tek kayıt tutulur. */
function evalLogKey(item: SingleEvaluationLogItem): string {
  return `${item.strategy_id}|${item.provider}|${item.symbol}|${item.timeframe}`;
}

/**
 * Aynı strateji/parite/timeframe için birden fazla kayıt varsa sadece en günceli kalır.
 * Liste en yeni en üstte olduğundan ilk görülen kayıt en güncel olandır.
 */
function dedupeEvalHistory(history: SingleEvaluationLogItem[]): SingleEvaluationLogItem[] {
  const seen = new Set<string>();
  return history.filter((item) => {
    const key = evalLogKey(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Tekli test geçmişi artık veritabanında, kullanıcıya bağlı olarak tutuluyor.
// Bu anahtar yalnızca eski tarayıcı verisini bir kez sunucuya taşımak için okunur.
const LEGACY_EVAL_HISTORY_KEY = 'replay_single_eval_history';

/** Tarayıcıda kalmış eski geçmişi okur (tek seferlik geçiş için). */
function readLegacyEvalHistory(): SingleEvaluationLogItem[] {
  try {
    const raw = localStorage.getItem(LEGACY_EVAL_HISTORY_KEY);
    return raw ? dedupeEvalHistory(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
}

export const INITIAL_STRATEGY_STATE: StrategyState = {
  strategies: [],
  activeStrategy: null,
  indicators: [],
  evalRun: { status: 'idle' },
  evaluateResult: null,
  // Giriş yapıldığında sunucudan yüklenir (fetchEvalHistory).
  singleEvalHistory: [],
  isLoading: false,
  isEvaluating: false,
  error: null,
  errorInfo: null,
};

type Listener = (state: StrategyState) => void;

let currentState: StrategyState = { ...INITIAL_STRATEGY_STATE };
const listeners: Set<Listener> = new Set();

function notify() {
  listeners.forEach((listener) => listener(currentState));
}

function setState(partial: Partial<StrategyState>) {
  currentState = { ...currentState, ...partial };
  notify();
}

/**
 * Tekli değerlendirme sıra numarası. Yalnızca EN SON başlatılan isteğin sonucu
 * state'e yazılır.
 *
 * "Grafikte Göster" artık değerlendirmeyi beklemeden grafiğe geçiyor; kullanıcı
 * arka arkaya iki sembole tıklayabiliyor. Toplu tarama sürerken backend meşgul
 * olduğundan istekler sırasız dönebiliyor ve geç dönen ESKİ sembolün sonucu,
 * yeni sembolün sinyallerinin üzerine yazılıyordu.
 */
let evaluateSeq = 0;
/** Sürmekte olan testin iptali (yeni test başlarken ya da kullanıcı isteğiyle). */
let evaluateAbort: AbortController | null = null;

/**
 * İstemci tarafı zaman aşımı. Tekli test senkron bir uç ve yerelde saniyenin
 * altında bitiyor; Render uykudan dönerken ilk istek onlarca saniye
 * sürebiliyor. Bu süreyi aşan istek kesilir ve yeniden denenebilir bir
 * hata gösterilir — sonsuz dönen spinner yerine.
 */
export const EVALUATE_TIMEOUT_MS = 120_000;

export const strategyStore = {
  getState: (): StrategyState => currentState,

  subscribe: (listener: Listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },

  // ─── Strateji Listesi ─────────────────────────────────────────────────

  fetchStrategies: async () => {
    setState({ isLoading: true, error: null, errorInfo: null });
    try {
      const strategies = await strategyApi.getStrategies();
      const savedOrderStr = localStorage.getItem('replay_strategy_order');
      if (savedOrderStr) {
        try {
          const savedOrder: string[] = JSON.parse(savedOrderStr);
          const map = new Map(strategies.map((s) => [s.id, s]));
          const ordered: Strategy[] = [];
          savedOrder.forEach((id) => {
            if (map.has(id)) {
              ordered.push(map.get(id)!);
              map.delete(id);
            }
          });
          map.forEach((s) => ordered.push(s));
          setState({ strategies: ordered, isLoading: false });
          return;
        } catch (e) {
      if (e instanceof SessionChangedError) return;
          console.warn('Failed to parse strategy order:', e);
        }
      }
      // Yeni eklenenler alta gelecek şekilde eskiden yeniye doğru sırala (asc)
      const sorted = [...strategies].sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
      setState({ strategies: sorted, isLoading: false });
    } catch (err: unknown) {
      if (err instanceof SessionChangedError) return;
      setState({ isLoading: false, error: errorMessage(err, 'Stratejiler yüklenemedi'), errorInfo: toAppError(err, 'Stratejiler yüklenemedi') });
    }
  },

  reorderStrategies: (fromIndex: number, toIndex: number) => {
    const list = [...currentState.strategies];
    if (fromIndex < 0 || fromIndex >= list.length || toIndex < 0 || toIndex >= list.length) return;
    const [moved] = list.splice(fromIndex, 1);
    list.splice(toIndex, 0, moved);
    localStorage.setItem('replay_strategy_order', JSON.stringify(list.map((s) => s.id)));
    setState({ strategies: list });
  },

  // ─── CRUD İşlemleri ───────────────────────────────────────────────────

  createStrategy: async (data: StrategyCreateRequest): Promise<Strategy | null> => {
    setState({ isLoading: true, error: null, errorInfo: null });
    try {
      const result = await strategyApi.createStrategy(data);
      const strategy = result.strategy;
      const updatedList = [...currentState.strategies, strategy];
      localStorage.setItem('replay_strategy_order', JSON.stringify(updatedList.map((s) => s.id)));
      setState({
        strategies: updatedList,
        activeStrategy: strategy,
        isLoading: false,
      });
      return strategy;
    } catch (err: unknown) {
      if (err instanceof SessionChangedError) return null;
      setState({ isLoading: false, error: errorMessage(err, 'Strateji oluşturulamadı'), errorInfo: toAppError(err, 'Strateji oluşturulamadı') });
      return null;
    }
  },

  updateStrategy: async (id: string, data: StrategyUpdateRequest): Promise<Strategy | null> => {
    setState({ isLoading: true, error: null, errorInfo: null });
    try {
      const result = await strategyApi.updateStrategy(id, data);
      const updated = result.strategy;
      setState({
        strategies: currentState.strategies.map((s) => (s.id === id ? updated : s)),
        activeStrategy: currentState.activeStrategy?.id === id ? updated : currentState.activeStrategy,
        isLoading: false,
      });
      return updated;
    } catch (err: unknown) {
      if (err instanceof SessionChangedError) return null;
      setState({ isLoading: false, error: errorMessage(err, 'Strateji güncellenemedi'), errorInfo: toAppError(err, 'Strateji güncellenemedi') });
      return null;
    }
  },

  deleteStrategy: async (id: string): Promise<boolean> => {
    setState({ isLoading: true, error: null, errorInfo: null });
    try {
      await strategyApi.deleteStrategy(id);
      setState({
        strategies: currentState.strategies.filter((s) => s.id !== id),
        activeStrategy: currentState.activeStrategy?.id === id ? null : currentState.activeStrategy,
        isLoading: false,
      });
      return true;
    } catch (err: unknown) {
      if (err instanceof SessionChangedError) return false;
      setState({ isLoading: false, error: errorMessage(err, 'Strateji silinemedi'), errorInfo: toAppError(err, 'Strateji silinemedi') });
      return false;
    }
  },

  // ─── Aktif Strateji ───────────────────────────────────────────────────

  setActiveStrategy: (strategy: Strategy | null) => {
    // Seçim kaldırıldı ama test sürüyor (ör. "Grafikte göster" testi başlatıp
    // grafiğe geçti): test sürsün, sonucu grafikteki okları çizer.
    if (strategy === null && currentState.evalRun.status === 'running') {
      setState({ activeStrategy: null });
      return;
    }
    // Aynı strateji yeniden seçildi (ör. kaydedildikten sonra): sonuç
    // silinmez. Kurallar değiştiyse `updated_at` da değiştiği için istek
    // anahtarı tutmaz ve sonuç "güncel değil" olarak gösterilir.
    if (strategy && strategy.id === currentState.activeStrategy?.id) {
      setState({ activeStrategy: strategy });
      return;
    }
    // Strateji değişince önceki stratejinin sürmekte olan testi de anlamsız.
    evaluateAbort?.abort();
    evaluateSeq += 1;
    setRun({ status: 'idle' }, { activeStrategy: strategy });
  },

  // ─── Değerlendirme ────────────────────────────────────────────────────

  evaluateStrategy: async (id: string, params: EvaluateRequest): Promise<EvaluateResponse | null> => {
    // Önceki istek iptal edilir; yine de dönerse sıra numarası tutmaz.
    evaluateAbort?.abort();
    const controller = new AbortController();
    evaluateAbort = controller;
    const seq = ++evaluateSeq;
    const requestKey = evaluationRequestKey(id, strategyStamp(id), params);

    setRun({ status: 'running', startedAt: Date.now(), requestKey });
    writeEvalSession({
      strategyId: id,
      request: params,
      status: 'running',
      previousExecutedAt:
        currentState.singleEvalHistory.find((h) => sameCombo(h, id, params))?.executed_at ?? null,
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, EVALUATE_TIMEOUT_MS);
    try {
      const result = await strategyApi.evaluateStrategy(id, params, controller.signal);
      // Bu arada daha yeni bir değerlendirme başladıysa ya da sonuç temizlendiyse
      // bu yanıt artık kimsenin beklediği şey değil.
      if (seq !== evaluateSeq) return null;
      result.symbol = params.symbol;
      result.provider = params.provider;
      result.timeframe = params.timeframe;

      setRun(settleRun(result, requestKey, params));
      writeEvalSession({ strategyId: id, request: params, status: 'settled', previousExecutedAt: null });

      // Sunucu değerlendirmeyi kendisi geçmişe yazıyor (aynı strateji/parite/
      // timeframe için eski kaydın üzerine); güncel listeyi oradan tazele.
      strategyStore.fetchEvalHistory();

      return result;
    } catch (err: unknown) {
      if (err instanceof SessionChangedError) return null;
      if (seq !== evaluateSeq) return null;
      if (!isAbortError(err) || timedOut) {
        writeEvalSession({ strategyId: id, request: params, status: 'settled', previousExecutedAt: null });
      }
      if (timedOut) {
        setRun({
          status: 'error',
          requestKey,
          error: {
            code: 'client_timeout',
            message: `Test ${EVALUATE_TIMEOUT_MS / 1000} saniyede tamamlanmadı. Sunucu meşgul ya da uykudan uyanıyor olabilir; daha kısa bir aralıkla tekrar deneyin.`,
            source: 'network',
            retryable: true,
          },
        });
        return null;
      }
      if (isAbortError(err)) return null;
      const error = toAppError(err, 'Değerlendirme başarısız');
      // Aralıkta hiç mum yok: kırmızı hata değil, "aralığı değiştir" boş durumu.
      if (error.code === 'data_range_empty') {
        setRun({ status: 'empty', reason: 'empty_range', requestKey, request: params });
      } else {
        setRun({ status: 'error', error, requestKey });
      }
      return null;
    } finally {
      clearTimeout(timer);
      if (evaluateAbort === controller) evaluateAbort = null;
    }
  },

  /**
   * Sürmekte olan testi iptal eder.
   *
   * Yalnızca İSTEMCİ tarafında: istek kesilir ve sonucu yok sayılır, ama
   * sunucu hesaplamayı bitirir (senkron uç; iptal edilebilir bir iş kuyruğu
   * yok). Sunucu sonucu geçmişe yine yazar.
   */
  cancelEvaluation: () => {
    const run = currentState.evalRun;
    if (run.status !== 'running') return;
    evaluateAbort?.abort();
    evaluateAbort = null;
    evaluateSeq += 1;
    setRun({ status: 'cancelled', requestKey: run.requestKey, reason: 'user' });
    const session = readEvalSession();
    if (session) writeEvalSession({ ...session, status: 'settled' });
  },

  /**
   * Sayfa yenilendikten sonra son testi geri yükler (bkz. EvalSession).
   *
   * - Sonuç geçmişte varsa (test bitmişti ya da yenileme sırasında sunucuda
   *   tamamlandı) o gösterilir.
   * - Test yenileme sırasında sürüyordu ve sonucu henüz yoksa "yarıda
   *   kaldı" durumu gösterilir; kullanıcı yeniden çalıştırabilir (aynı
   *   veriyle tekrar edilen test sunucu önbelleğinden hızlı döner).
   * - Hata/boş sonuçla bitmiş test geri yüklenmez: kaydı yok, panel ilk
   *   kullanım durumunda açılır.
   */
  restoreEvalSession: async (session: EvalSession): Promise<void> => {
    const seq = evaluateSeq;
    await strategyStore.fetchEvalHistory();
    // Bu arada kullanıcı yeni bir test başlattıysa ona dokunma.
    if (seq !== evaluateSeq || currentState.evalRun.status === 'running') return;
    if (currentState.activeStrategy?.id !== session.strategyId) return;

    const item = currentState.singleEvalHistory.find((h) => sameCombo(h, session.strategyId, session.request));
    const finished =
      item?.result && (session.status === 'settled' || item.executed_at !== session.previousExecutedAt);
    if (item && finished) {
      strategyStore.loadSingleEvalHistoryItem(item);
      return;
    }
    if (session.status === 'running') {
      setRun({
        status: 'cancelled',
        reason: 'interrupted',
        requestKey: evaluationRequestKey(session.strategyId, strategyStamp(session.strategyId), session.request),
      });
    }
  },

  loadSingleEvalHistoryItem: (item: SingleEvaluationLogItem) => {
    if (!item.result) return;
    // Eski kayıtlarda sembol/provider/timeframe sonuca yazılmamış olabilir; log'dan tamamla.
    const restored: EvaluateResponse = {
      ...item.result,
      symbol: item.result.symbol || item.symbol,
      provider: item.result.provider || item.provider,
      timeframe: item.result.timeframe || item.timeframe,
    };
    evaluateAbort?.abort();
    evaluateSeq += 1;
    // İsteği bilinmeyen eski kayıtların anahtarı hiçbir formla eşleşmez:
    // "güncel değil" gösterilir — hangi ayarlarla üretildiğini bilmiyoruz.
    const requestKey = item.request
      ? evaluationRequestKey(item.strategy_id, strategyStamp(item.strategy_id), item.request)
      : `history:${item.id}`;
    setRun(settleRun(restored, requestKey, item.request));
  },

  /**
   * Test geçmişini sunucudan yükler.
   *
   * Sunucu boşsa ve tarayıcıda eski kayıtlar varsa bunlar bir kez yukarı
   * taşınır; böylece localStorage'daki mevcut geçmiş kaybolmaz.
   */
  fetchEvalHistory: async () => {
    try {
      let history = await strategyApi.getEvaluationHistory();

      if (history.length === 0) {
        const legacy = readLegacyEvalHistory();
        if (legacy.length > 0) {
          await strategyApi.importEvaluationHistory(legacy);
          history = await strategyApi.getEvaluationHistory();
        }
      }

      // Aktarım sonrası tarayıcıdaki kopya artık gereksiz; tek kaynak sunucu.
      localStorage.removeItem(LEGACY_EVAL_HISTORY_KEY);
      setState({ singleEvalHistory: dedupeEvalHistory(history) });
    } catch (err) {
      if (err instanceof SessionChangedError) return;
      console.warn('Test geçmişi alınamadı:', err);
    }
  },

  deleteSingleEvalHistoryItem: async (id: string) => {
    // Arayüz anında tepki versin; hata olursa sunucudaki gerçek liste geri yüklenir.
    setState({ singleEvalHistory: currentState.singleEvalHistory.filter((h) => h.id !== id) });
    try {
      await strategyApi.deleteEvaluation(id);
    } catch (err) {
      if (err instanceof SessionChangedError) return;
      console.warn('Test kaydı silinemedi:', err);
      strategyStore.fetchEvalHistory();
    }
  },

  clearSingleEvalHistory: async (strategyId?: string) => {
    const previous = currentState.singleEvalHistory;
    setState({
      singleEvalHistory: strategyId
        ? previous.filter((h) => h.strategy_id !== strategyId)
        : [],
    });
    try {
      await strategyApi.clearEvaluationHistory(strategyId);
    } catch (err) {
      if (err instanceof SessionChangedError) return;
      console.warn('Test geçmişi temizlenemedi:', err);
      strategyStore.fetchEvalHistory();
    }
  },

  // ─── İndikatörler ─────────────────────────────────────────────────────

  fetchIndicators: async () => {
    try {
      const indicators = await strategyApi.getAvailableIndicators();
      setState({ indicators });
    } catch (err: unknown) {
      if (err instanceof SessionChangedError) return;
      console.error('İndikatör listesi yüklenemedi:', err);
    }
  },

  // ─── Değerlendirme Temizleme ─────────────────────────────────────────

  clearEvaluateResult: () => {
    // Sürmekte olan bir değerlendirme varsa onun sonucu temizlenmiş grafiğe
    // sonradan geri gelmesin.
    evaluateAbort?.abort();
    evaluateAbort = null;
    evaluateSeq += 1;
    setRun({ status: 'idle' });
    writeEvalSession(null);
  },

  // ─── Hata Temizleme ───────────────────────────────────────────────────

  clearError: () => {
    setState({ error: null, errorInfo: null });
  },
};

// ─── React Hook ──────────────────────────────────────────────────────────────

export function useStrategyStore(): StrategyState {
  const [state, setLocalState] = useState<StrategyState>(strategyStore.getState());

  useEffect(() => {
    const unsubscribe = strategyStore.subscribe((newState) => {
      setLocalState(newState);
    });
    return unsubscribe;
  }, []);

  return state;
}

window.addEventListener('replay:session-cleared', () => {
  writeEvalSession(null);
  evaluateAbort?.abort();
  evaluateAbort = null;
  evaluateSeq += 1;
  currentState = { ...INITIAL_STRATEGY_STATE };
  notify();
});
