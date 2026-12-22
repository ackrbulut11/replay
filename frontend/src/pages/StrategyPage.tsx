/**
 * StrategyPage — Strateji yönetim sayfası.
 *
 * Sol panel: strateji listesi, sağ panel: builder/editor.
 * Değerlendirme sonuçları alt panelde gösterilir.
 */

import { useEffect, useState, useRef } from 'react';
import {
  Play,
  ArrowLeft,
  Zap,
  Layers,
  BarChart3,
  GripHorizontal,
  SlidersHorizontal,
} from 'lucide-react';
import StrategyList from '../strategy/StrategyList';
import StrategyBuilder from '../strategy/StrategyBuilder';
import BatchScannerTab from '../strategy/BatchScannerTab';
import OptimizerTab from '../strategy/OptimizerTab';
import EvaluationResultView, { EvaluationRunningView } from '../strategy/EvaluationResultView';
import ErrorBoundary from '../components/ErrorBoundary';
import { DelayedSpinner, EmptyState, ErrorState, WarningBanner } from '../components/ui/StateViews';
import { useStrategyStore, strategyStore, evaluationRequestKey, readEvalSession } from '../store/strategyStore';
import { replayStore } from '../store/replayStore';
import type {
  Strategy,
  EvaluateRequest,
  PatternRegion,
  SingleEvaluationLogItem,
  Operand,
  ConditionGroup,
} from '../types/strategy';
import { TIMEFRAMES, isConditionGroup } from '../types/strategy';
import { assertNever } from '../types/async';
import { formatInteger } from '../utils/format';
import type { IndicatorsState } from '../charts/IndicatorToolbar';

interface StrategyPageProps {
  onSelectTab?: (tab: 'chart' | 'replay' | 'strategy') => void;
  setSymbol?: (s: string) => void;
  setProvider?: (p: string) => void;
  setTimeframe?: (tf: string) => void;
  onEnableIndicators?: (keys: (keyof IndicatorsState)[]) => void;
  currentSymbol?: string;
  currentProvider?: string;
  currentTimeframe?: string;
}

export default function StrategyPage({
  onSelectTab,
  setSymbol,
  setProvider,
  setTimeframe,
  onEnableIndicators,
  currentSymbol,
  currentProvider,
  currentTimeframe,
}: StrategyPageProps = {}) {
  const { strategies, activeStrategy, indicators, evaluateResult, evalRun, isLoading, isEvaluating, errorInfo } =
    useStrategyStore();

  const [mode, setMode] = useState<'list' | 'edit' | 'new'>('list');
  const [activeSubTab, setActiveSubTab] = useState<'builder' | 'batch_scanner' | 'optimizer'>('builder');
  // İlk açılıştan sonra DOM'da kalır: kurallara bakıp dönen, aralıkları yeniden girmesin.
  const [optimizerOpened, setOptimizerOpened] = useState(false);


  // Evaluate form state — varsayılan olarak grafikte seçili sembolden başlar
  const [evalProvider, setEvalProvider] = useState(currentProvider || 'binance');
  const [evalSymbol, setEvalSymbol] = useState(currentSymbol || 'BTCUSDT');
  const [evalTimeframe, setEvalTimeframe] = useState(currentTimeframe || '1d');
  const [evalStart, setEvalStart] = useState('');
  const [evalEnd, setEvalEnd] = useState('');
  const [evalLimitBars, setEvalLimitBars] = useState<number>(1000);
  const [evalAllowShort, setEvalAllowShort] = useState<boolean>(false);
  /**
   * Sayfa yenilendikten sonra son test geçmişten geri yükleniyor. Bu birkaç
   * saniye sürebiliyor; o arada "henüz test etmediniz" demek yanlış olurdu.
   */
  const [restoringEval, setRestoringEval] = useState(false);
  const [evalPanelHeight, setEvalPanelHeight] = useState<number>(340);

  const isDraggingRef = useRef(false);
  const dragStartYRef = useRef(0);
  const dragStartHeightRef = useRef(0);

  const handleMouseDownResize = (e: React.MouseEvent) => {
    e.preventDefault();
    isDraggingRef.current = true;
    dragStartYRef.current = e.clientY;
    dragStartHeightRef.current = evalPanelHeight;

    const onMouseMove = (me: MouseEvent) => {
      if (!isDraggingRef.current) return;
      const deltaY = dragStartYRef.current - me.clientY;
      const newHeight = Math.max(100, Math.min(window.innerHeight - 150, dragStartHeightRef.current + deltaY));
      setEvalPanelHeight(newHeight);
    };

    const onMouseUp = () => {
      isDraggingRef.current = false;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };

    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  };

  // Grafik ekranında seçilen sembol değiştikçe strateji alanındaki sembolü güncele
  useEffect(() => {
    if (currentSymbol) setEvalSymbol(currentSymbol);
    if (currentProvider) setEvalProvider(currentProvider);
  }, [currentSymbol, currentProvider]);

  useEffect(() => {
    if (currentTimeframe) setEvalTimeframe(currentTimeframe);
  }, [currentTimeframe]);

  /** Bir test isteğini forma yazar (geçmişten seçim ve oturum geri yükleme). */
  const applyRequestToForm = (req: EvaluateRequest) => {
    setEvalSymbol(req.symbol);
    setEvalProvider(req.provider);
    setEvalTimeframe(req.timeframe);
    setEvalStart(req.start ?? '');
    setEvalEnd(req.end ?? '');
    if (req.limit_bars != null) setEvalLimitBars(req.limit_bars);
    if (req.allow_short != null) setEvalAllowShort(req.allow_short);
  };

  // İlk yükleme: strateji listesi ve indikatörleri çek.
  //
  // Sekme her geçişte yeniden kuruluyor. Eskiden burada seçim her seferinde
  // sıfırlanıyordu: grafiğe bakıp geri dönen kullanıcı stratejisini ve test
  // sonucunu kaybediyordu. Artık:
  //  - store'da seçili strateji varsa (sekme geçişi) o ve formu korunur;
  //  - yoksa ama bu sekmede son bir test kaydı varsa (sayfa yenilendi) strateji
  //    seçilir, form doldurulur ve sonuç sunucudaki geçmişten geri yüklenir;
  //  - ikisi de yoksa (ilk açılış) hiçbir strateji seçili değildir.
  useEffect(() => {
    const session = readEvalSession();
    const existing = strategyStore.getState().activeStrategy;
    if (existing) {
      setMode('edit');
      if (session?.strategyId === existing.id) applyRequestToForm(session.request);
    } else {
      setMode('list');
    }
    void strategyStore.fetchStrategies().then(() => {
      if (existing || !session || strategyStore.getState().activeStrategy) return;
      const saved = strategyStore.getState().strategies.find((st) => st.id === session.strategyId);
      if (!saved) return;
      strategyStore.setActiveStrategy(saved);
      setMode('edit');
      applyRequestToForm(session.request);
      setRestoringEval(true);
      void strategyStore.restoreEvalSession(session).finally(() => setRestoringEval(false));
    });
    strategyStore.fetchIndicators();
  }, []);

  useEffect(() => {
    if (activeStrategy) {
      setEvalAllowShort(Boolean(activeStrategy.allow_short));
    }
  }, [activeStrategy]);

  const handleSelectStrategy = (strategy: Strategy) => {
    strategyStore.setActiveStrategy(strategy);
    setMode('edit');
  };

  const handleNewStrategy = () => {
    strategyStore.setActiveStrategy(null);
    setMode('new');
  };

  const handleSaved = (strategy: Strategy) => {
    strategyStore.setActiveStrategy(strategy);
    setMode('edit');
    strategyStore.fetchStrategies();
  };

  const handleCancel = () => {
    setMode('list');
  };

  /**
   * Test geçmişinden bir kayıt seçildi: değerlendirme formunu o testin
   * parametreleriyle geri yükle ve paneli aç — sonuç yeni çalıştırılmış gibi görünsün.
   */
  const handleHistorySelect = (item: SingleEvaluationLogItem) => {
    applyRequestToForm(
      item.request ?? { symbol: item.symbol, provider: item.provider, timeframe: item.timeframe },
    );
  };

  /** Formdaki ayarlardan test isteği — hem çalıştırma hem "güncel mi" kontrolü bunu kullanır. */
  const buildEvalRequest = (overrides: Partial<EvaluateRequest> = {}): EvaluateRequest => ({
    symbol: evalSymbol,
    provider: evalProvider,
    timeframe: evalTimeframe,
    start: evalStart || undefined,
    end: evalEnd || undefined,
    limit_bars: evalLimitBars,
    allow_short: evalAllowShort,
    ...overrides,
  });

  const handleEvaluate = async (overrides: Partial<EvaluateRequest> = {}) => {
    if (!activeStrategy) return;
    await strategyStore.evaluateStrategy(activeStrategy.id, buildEvalRequest(overrides));
  };

  /**
   * Sonuç formdaki ayarlarla mı üretildi? Değilse (sembol, aralık, yön ya da
   * stratejinin kuralları değişti) sonuç silinmez ama "güncel değil" diye
   * işaretlenir — kullanıcı eski sonucu yeni ayarların sonucu sanmasın.
   */
  const currentEvalKey = activeStrategy
    ? evaluationRequestKey(activeStrategy.id, activeStrategy.updated_at, buildEvalRequest())
    : null;
  const runKey = evalRun.status === 'idle' ? null : evalRun.requestKey;
  const isResultStale =
    (evalRun.status === 'done' || evalRun.status === 'empty' || evalRun.status === 'error') &&
    runKey !== currentEvalKey;

  const handleNavigateToChartWithSymbol = (
    targetSymbol: string,
    targetProvider?: string,
    targetTimeframe?: string,
    overrides?: { limitBars?: number; allowShort?: boolean; start?: string; end?: string }
  ) => {
    const prov = targetProvider || evalProvider;
    const tf = targetTimeframe || evalTimeframe;

    if (setSymbol) setSymbol(targetSymbol);
    if (setProvider) setProvider(prov);
    if (setTimeframe) setTimeframe(tf);

    // Stratejiyi bu sembol için de tekli değerlendir (CandleChart üzerinde
    // BUY/SELL sinyal oklarının görünmesi için).
    //
    // BEKLENMEZ: grafiğe geçiş hemen olur, oklar sonuç gelince çizilir
    // (CandleChart sonucu store'dan reaktif okuyor). Eskiden burada `await`
    // vardı ve toplu tarama sürerken backend meşgul olduğu için "Grafikte
    // Göster" taramanın bitmesini bekliyordu — tıklama hiçbir şey yapmıyor
    // gibi görünüyordu. Arka arkaya tıklamalarda geç dönen eski sonucun yeniyi
    // ezmemesini strategyStore'daki sıra numarası sağlar.
    if (activeStrategy) {
      const request: EvaluateRequest = {
        symbol: targetSymbol,
        provider: prov,
        timeframe: tf,
        start: overrides?.start || undefined,
        end: overrides?.end || undefined,
        limit_bars: overrides?.limitBars ?? 1000,
        allow_short: overrides?.allowShort ?? Boolean(activeStrategy.allow_short),
      };
      void strategyStore.evaluateStrategy(activeStrategy.id, request);

      // Stratejide kullanılan indikatörleri otomatik olarak grafik üzerinde aktif et
      if (onEnableIndicators) {
        const keysToEnable: (keyof IndicatorsState)[] = [];
        const checkOperand = (op?: Operand) => {
          if (!op || op.type !== 'indicator') return;
          const name = String(op.name || '').toUpperCase();
          const period = Number(op.period) || 20;

          if (name === 'RSI') keysToEnable.push('rsi');
          else if (name === 'MACD') keysToEnable.push('macd');
          else if (name === 'EMA' || name === 'SMA') {
            if (period <= 30) keysToEnable.push('ema20');
            else if (period <= 75) keysToEnable.push('ema50');
            else if (period <= 150) keysToEnable.push('ema100');
            else keysToEnable.push('ema200');
          } else if (name.includes('BOLLINGER') || name === 'BB' || name.includes('BAND')) {
            keysToEnable.push('bb');
          }
        };

        // Alt gruplara da iner: iç içe bir grupta geçen gösterge aksi halde
        // grafikte otomatik açılmazdı (backend'deki iter_operands'ın karşılığı).
        const checkGroup = (group?: ConditionGroup) => {
          if (!group || !Array.isArray(group.conditions)) return;
          group.conditions.forEach((item) => {
            if (isConditionGroup(item)) {
              checkGroup(item);
              return;
            }
            checkOperand(item.left);
            checkOperand(item.right);
            checkOperand(item.right2);
          });
        };

        checkGroup(activeStrategy.entry_rules);
        checkGroup(activeStrategy.exit_rules);
        if (Array.isArray(activeStrategy.timeframe_filters)) {
          activeStrategy.timeframe_filters.forEach((tfItem) => checkGroup(tfItem));
        }

        if (keysToEnable.length > 0) {
          onEnableIndicators(keysToEnable);
        }
      }
    }

    if (onSelectTab) onSelectTab('chart');
  };

  /**
   * Bulunan bir örüntü eşleşmesine git (Faz 3.5).
   *
   * Replay imlecini o mumun üstüne koyar ve replay sekmesine geçer: kullanıcı
   * eşleşmeyi SONRASINI görmeden inceler. Örüntü aramanın bu üründeki asıl
   * değeri bu — bulunan yerler manuel backtest egzersizine dönüşür.
   *
   * `targetTimestamp` yazmak yeterli: App.tsx konuma çapalı pencereyi çekiyor,
   * CandleChart da yüklenen veride o zaman damgasını bulup currentIndex ve
   * cutoffIndex'i oraya hizalıyor.
   */
  const handleJumpToRegion = (region: PatternRegion) => {
    const provider = evalProvider;

    if (setSymbol) setSymbol(evalSymbol);
    if (setProvider) setProvider(provider);
    if (setTimeframe) setTimeframe(evalTimeframe);

    replayStore.setState({
      isReplayActive: true,
      targetTimestamp: region.start_time,
      currentIndex: null,
      cutoffIndex: null,
      isPlaying: false,
    });

    if (onSelectTab) onSelectTab('replay');
  };

  const handleNavigateToChart = () => {
    handleNavigateToChartWithSymbol(evalSymbol, evalProvider, evalTimeframe, {
      limitBars: evalLimitBars,
      allowShort: evalAllowShort,
      start: evalStart,
      end: evalEnd,
    });
  };


  const handleClearDateFilter = () => {
    setEvalStart('');
    setEvalEnd('');
  };

  /** Test panelinin gövdesi — `evalRun`'ın her durumu burada ele alınır. */
  const renderEvalBody = () => {
    const staleBanner = isResultStale && (
      <div className="mb-2 flex-shrink-0">
        <WarningBanner testId="eval-stale">
          <span>Sonuç güncel değil: ayarlar ya da kurallar son testten sonra değişti.</span>
          <button
            type="button"
            onClick={() => void handleEvaluate()}
            className="ml-2 underline underline-offset-2 hover:text-warn-300/80"
          >
            Yeniden çalıştır
          </button>
        </WarningBanner>
      </div>
    );

    switch (evalRun.status) {
      case 'idle':
        if (restoringEval) {
          return <DelayedSpinner active testId="eval-restoring" label="Son test yükleniyor…" />;
        }
        // İlk kullanım: bu strateji bu oturumda hiç test edilmedi.
        return (
          <EmptyState
            testId="eval-idle"
            title="Bu stratejiyi henüz test etmediniz"
            description="Yukarıdan sembol ve aralığı seçip çalıştırın; sonuç, al-tut kıyası ve tüm sinyaller burada görünür."
            action={{ label: 'İlk testi çalıştır', onClick: () => void handleEvaluate() }}
          />
        );
      case 'running':
        return <EvaluationRunningView startedAt={evalRun.startedAt} onCancel={() => strategyStore.cancelEvaluation()} />;
      case 'cancelled':
        return evalRun.reason === 'interrupted' ? (
          <EmptyState
            testId="eval-interrupted"
            title="Önceki test sayfa yenilenirken yarıda kaldı"
            description="Sonucu henüz kaydedilmemiş. Aynı ayarlarla yeniden çalıştırabilirsiniz; sunucu tamamladıysa kayıtlı sonuç hızlıca döner."
            action={{ label: 'Yeniden çalıştır', onClick: () => void handleEvaluate() }}
          />
        ) : (
          <EmptyState
            testId="eval-cancelled"
            title="Test iptal edildi"
            description="Sunucu hesaplamayı yine de tamamlayabilir; sonuç test geçmişinde görünür."
            action={{ label: 'Yeniden çalıştır', onClick: () => void handleEvaluate() }}
          />
        );
      case 'error':
        return (
          <>
            {staleBanner}
            <ErrorState testId="eval-error" error={evalRun.error} onRetry={() => void handleEvaluate()} />
          </>
        );
      case 'empty':
        if (evalRun.reason === 'empty_range') {
          // Testin kendi isteğine bakılır, formun şimdiki hâline değil.
          const hasDateFilter = Boolean(evalRun.request?.start || evalRun.request?.end);
          return (
            <>
              {staleBanner}
              <EmptyState
                testId="eval-empty-range"
                title="Seçilen aralıkta veri yok"
                description={
                  hasDateFilter
                    ? 'Bu tarih aralığında bu sembol için mum bulunamadı. Aralığı genişletin ya da tarih filtresini kaldırın.'
                    : 'Sağlayıcı bu sembol ve zaman dilimi için veri döndürmedi. Sembolü ya da zaman dilimini kontrol edin.'
                }
                action={
                  hasDateFilter
                    ? {
                        // Temizleyip hemen yeniden çalıştırır: yalnızca
                        // temizlemek kullanıcıyı "güncel değil" bandıyla
                        // ikinci bir tıklamaya bırakıyordu.
                        label: 'Tarih filtresini kaldırıp çalıştır',
                        onClick: () => {
                          handleClearDateFilter();
                          void handleEvaluate({ start: undefined, end: undefined });
                        },
                      }
                    : undefined
                }
              />
            </>
          );
        }
        // no_trades: test çalıştı ama giriş koşulları hiç sağlanmadı.
        return (
          <>
            {staleBanner}
            <EmptyState
              testId="eval-no-trades"
              title="Strateji bu aralıkta hiç işlem üretmedi"
              description={
                <>
                  {formatInteger(evalRun.result?.total_bars)} mum test edildi; giriş koşulları hiç birlikte
                  sağlanmadı. Daha uzun bir aralık deneyin ya da koşulları gevşetin.
                </>
              }
              action={
                evalLimitBars !== 0 && !evalStart
                  ? {
                      label: 'Tüm veriyle dene',
                      onClick: () => {
                        setEvalLimitBars(0);
                        void handleEvaluate({ limit_bars: 0 });
                      },
                    }
                  : undefined
              }
            />
          </>
        );
      case 'done':
        return (
          <>
            {staleBanner}
            {evalRun.warnings.length > 0 && (
              <div className="mb-2 flex-shrink-0 space-y-1.5">
                {evalRun.warnings.map((w) => (
                  <WarningBanner key={w.code} testId={`eval-warning-${w.code}`}>
                    {w.message}
                  </WarningBanner>
                ))}
              </div>
            )}
            <EvaluationResultView
              key={evalRun.requestKey}
              result={evalRun.result}
              stale={isResultStale}
              onExpand={() => setEvalPanelHeight((h) => Math.max(h, Math.round(window.innerHeight * 0.65)))}
              onNavigateToChart={handleNavigateToChart}
            />
          </>
        );
      default:
        return assertNever(evalRun);
    }
  };

  /**
   * Sağ panelde gösterilecek bir şey var mı?
   *
   * Dar ekranda liste ve düzenleyici yan yana sığmıyor (288px'lik liste,
   * 375px'lik bir telefonda içeriğe ~46px bırakıyordu), bu yüzden ikisi
   * ana-detay olarak sırayla gösterilir: seçim yokken liste, seçim varken
   * düzenleyici. `lg`den itibaren ikisi yine yan yana.
   */
  const isDetailOpen = !(mode === 'list' && !activeStrategy);

  const handleBackToList = () => {
    strategyStore.setActiveStrategy(null);
    setMode('list');
  };

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-canvas">
      {/* Ana İçerik */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Sol Panel — Strateji Listesi */}
        <div
          className={`${
            isDetailOpen ? 'hidden' : 'flex'
          } w-full min-h-0 flex-col overflow-hidden lg:flex lg:w-72 lg:flex-shrink-0 lg:border-r lg:border-line`}
        >
          <StrategyList
            strategies={strategies}
            activeStrategyId={activeStrategy?.id || null}
            onSelect={handleSelectStrategy}
            onNew={handleNewStrategy}
            isLoading={isLoading}
            error={errorInfo}
          />
        </div>

        {/* Sağ İçerik — Builder / Editor / Result */}
        <div
          className={`${
            isDetailOpen ? 'flex' : 'hidden'
          } min-h-0 flex-1 flex-col overflow-hidden bg-canvas lg:flex`}
        >
          {/* Listeye dön — dar ekranda liste gizli olduğu için tek çıkış yolu.
              Masaüstünde liste zaten solda duruyor, bu şerit orada yok. */}
          {isDetailOpen && (
            <button
              onClick={handleBackToList}
              className="flex flex-shrink-0 items-center gap-2 border-b border-line bg-surface px-3 py-2.5 text-left text-sm text-content transition-colors ease-out hover:bg-surface-hover lg:hidden"
            >
              <ArrowLeft className="h-4 w-4 shrink-0 text-content-muted" strokeWidth={1.75} />
              <span className="truncate">{activeStrategy?.name ?? 'Yeni strateji'}</span>
            </button>
          )}

          {mode === 'list' && !activeStrategy ? (
            /* Boş durum. Sola dayalı ve ikon karesiz: ortalanmış rozet +
               başlık + buton kalıbı her boş ekranı birbirine benzetiyordu.
               Hiç stratejisi olmayan biri "yeni oluştur" demeden önce bir
               stratejinin ne olduğunu bilmeli — metin onu anlatıyor. */
            <div className="flex flex-1 items-center justify-center p-8">
              <div className="max-w-[420px]">
                <h2 className="text-xl text-content-strong">
                  {strategies.length > 0 ? 'Bir strateji seçin' : 'Henüz stratejiniz yok'}
                </h2>
                <p className="mt-3 text-sm leading-relaxed text-content-muted">
                  {strategies.length > 0
                    ? 'Soldaki listeden bir stratejiye tıklayın; kurallarını düzenleyebilir, tek sembolde test edebilir veya tüm izleme listenizde tarayabilirsiniz.'
                    : 'Bir strateji, giriş ve çıkış koşullarından oluşan bir kural ağacıdır — kod değil. Örneğin “RSI 30’u yukarı keserse ve fiyat EMA200 üzerindeyse al”. Kaydettikten sonra aynı kuralı geçmiş veride test edebilir ve tüm listenizde tarayabilirsiniz.'}
                </p>
                <button
                  onClick={handleNewStrategy}
                  className="mt-6 inline-flex items-center gap-2 rounded-md bg-accent-400 px-4 py-2 text-sm font-medium text-ink-950 transition-colors ease-out hover:bg-accent-300"
                >
                  <Zap className="h-3.5 w-3.5" strokeWidth={1.75} />
                  Yeni strateji oluştur
                </button>
              </div>
            </div>
          ) : (
            <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
              {/* Alt Sekmeler Barı (Kurallar / Çoklu Sembol Taraması) */}
              {/* Alt sekmeler. Kenarlıklı hap yerine alt çizgi göstergesi:
                  standart sekme davranışı, daha az gürültü ve aktif olanın
                  hangi içeriğe bağlı olduğu net. */}
              {mode === 'edit' && activeStrategy && (
                <div
                  role="tablist"
                  className="flex flex-shrink-0 items-center gap-5 border-b border-line bg-surface px-4"
                >
                  {([
                    ['builder', 'Kurallar & test', Layers],
                    ['batch_scanner', 'Toplu tarama', BarChart3],
                    ['optimizer', 'Optimizasyon', SlidersHorizontal],
                  ] as const).map(([id, label, Icon]) => {
                    const isActive = activeSubTab === id;
                    return (
                      <button
                        key={id}
                        role="tab"
                        aria-selected={isActive}
                        onClick={() => {
                          setActiveSubTab(id);
                          if (id === 'optimizer') setOptimizerOpened(true);
                        }}
                        className={`-mb-px flex items-center gap-2 border-b-2 py-2.5 text-sm transition-colors ease-out ${
                          isActive
                            ? 'border-accent-400 text-content-strong'
                            : 'border-transparent text-content-muted hover:text-content'
                        }`}
                      >
                        <Icon className="h-3.5 w-3.5" strokeWidth={1.75} />
                        {label}
                      </button>
                    );
                  })}
                </div>
              )}

              {mode === 'edit' && activeStrategy && (
                <>
                  {/* Çoklu Sembol Taraması (Arka planda çalışmaya devam etmesi için DOM'da saklanır) */}
                  <div
                    className={
                      activeSubTab === 'batch_scanner'
                        ? 'flex-1 min-h-0 overflow-hidden flex flex-col'
                        : 'hidden'
                    }
                  >
                    <BatchScannerTab
                      // Strateji değişince bileşen sıfırdan kurulur: aksi halde yeni
                      // stratejinin kayıtlı taraması yoksa öncekinin sonuçları ekranda kalıyordu.
                      key={activeStrategy.id}
                      strategy={activeStrategy}
                      onSelectSymbolAndShowChart={(sym, prov, tf, limitBars) => {
                        handleNavigateToChartWithSymbol(sym, prov, tf, { limitBars });
                      }}
                    />
                  </div>

                  {optimizerOpened && (
                    <div className={activeSubTab === 'optimizer' ? 'flex min-h-0 flex-1 flex-col overflow-hidden' : 'hidden'}>
                      <OptimizerTab
                        key={activeStrategy.id}
                        strategy={activeStrategy}
                        defaults={{ symbol: evalSymbol, provider: evalProvider, timeframe: evalTimeframe }}
                        onApplied={handleSaved}
                      />
                    </div>
                  )}

                  {/* Builder */}
                  <div
                    className={
                      activeSubTab === 'builder'
                        ? 'flex-1 min-h-0 overflow-hidden flex flex-col'
                        : 'hidden'
                    }
                  >
                    <StrategyBuilder
                      strategy={activeStrategy}
                      indicators={indicators}
                      onSaved={handleSaved}
                      onCancel={handleCancel}
                      onHistorySelect={handleHistorySelect}
                      patternSearchContext={{
                        symbol: evalSymbol,
                        provider: evalProvider,
                        timeframe: evalTimeframe,
                        onJumpToRegion: handleJumpToRegion,
                      }}
                    />
                  </div>
                </>
              )}

              {mode === 'new' && (
                <div className="flex-1 min-h-0 overflow-hidden flex flex-col">
                  <StrategyBuilder
                    strategy={null}
                    indicators={indicators}
                    onSaved={handleSaved}
                    onCancel={handleCancel}
                    patternSearchContext={{
                      symbol: evalSymbol,
                      provider: evalProvider,
                      timeframe: evalTimeframe,
                      onJumpToRegion: handleJumpToRegion,
                    }}
                  />
                </div>
              )}



              {/* Değerlendirme Paneli (Sadece Builder sekmesindeyken gösterilir) */}
              {activeSubTab === 'builder' && mode === 'edit' && activeStrategy && (
                <>
                  {/* Sürükle-Bırak Ayırıcı Çizgi (Terminal Paneli Ayırıcı).
                      Fareyle sürüklenir; dokunmatikte hem tutamak çok ince hem
                      de panel orada sabit yükseklikle değil, içeriğine göre
                      ölçülüyor — bu yüzden dar ekranda gizli. */}
                  <div
                    onMouseDown={handleMouseDownResize}
                    onDoubleClick={() => setEvalPanelHeight(340)}
                    className="group relative z-10 hidden h-2.5 flex-shrink-0 cursor-row-resize select-none items-center justify-center border-y border-line bg-canvas transition-colors ease-out hover:bg-surface-hover lg:flex"
                    title="Yukarı / aşağı sürükleyerek panel boyutunu ayarlayın (çift tık: varsayılan)"
                  >
                    <GripHorizontal
                      className="h-3 w-3 text-content-faint transition-colors ease-out group-hover:text-content-muted"
                      strokeWidth={1.75}
                    />
                  </div>

                  {/* Değerlendirme Alt Paneli.
                      Yükseklik satır içi `style` yerine CSS değişkeniyle:
                      satır içi değer sınıfları ezerdi ve sürüklenerek
                      ayarlanmış masaüstü yüksekliği telefonda da dayatılırdı.
                      Dar ekranda panel içeriğine göre büyür, ekranın %60'ında
                      durur — altındaki kurallar bölümü tamamen kapanmasın. */}
                  <div
                    style={{ ['--eval-h' as string]: `${evalPanelHeight}px` }}
                    className="flex min-h-0 max-h-[60%] flex-shrink-0 flex-col border-t border-line bg-surface lg:max-h-none lg:h-[var(--eval-h)] lg:border-t-0"
                  >
                    {/* Değerlendirme formu.
                        Yedi kontrolün de görünür etiketi var. Öncesinde
                        anlamları yalnızca `title` ipucundaydı — fareyle
                        beklemeden hangi kutunun ne olduğu anlaşılmıyordu ve
                        klavyeyle gezen birine hiç ulaşmıyordu. */}
                    <div className="flex flex-shrink-0 flex-wrap items-end gap-x-3 gap-y-2.5 border-b border-line-subtle px-4 py-2.5">
                      <label className="flex flex-col gap-1">
                        <span className="text-2xs text-content-faint">Sembol</span>
                        <input
                          type="text"
                          value={evalSymbol}
                          onChange={(e) => {
                            const newSym = e.target.value.toUpperCase();
                            setEvalSymbol(newSym);
                            if (setSymbol && newSym.trim().length >= 2) setSymbol(newSym);
                          }}
                          placeholder="BTCUSDT"
                          className="w-28 rounded-md border border-line-strong bg-surface-raised px-2.5 py-1.5 font-mono text-sm text-content-strong outline-none transition-colors ease-out placeholder:text-content-faint hover:border-ink-500 focus:border-accent-500"
                        />
                      </label>

                      <label className="flex flex-col gap-1">
                        <span className="text-2xs text-content-faint">Piyasa</span>
                        <select value={evalProvider} onChange={(e) => {
                          setEvalProvider(e.target.value);
                          setProvider?.(e.target.value);
                        }} className="rounded-md border border-line-strong bg-surface-raised px-2 py-1.5 text-sm text-content">
                          <option value="binance">Kripto</option>
                          <option value="bist">BIST</option>
                          <option value="nasdaq">NASDAQ</option>
                          <option value="forex">Forex</option>
                        </select>
                      </label>

                      <label className="flex flex-col gap-1">
                        <span className="text-2xs text-content-faint">Zaman dilimi</span>
                        <select
                          value={evalTimeframe}
                          onChange={(e) => {
                            setEvalTimeframe(e.target.value);
                            if (setTimeframe) setTimeframe(e.target.value);
                          }}
                          className="rounded-md border border-line-strong bg-surface-raised px-2 py-1.5 text-sm text-content outline-none transition-colors ease-out hover:border-ink-500 focus:border-accent-500"
                        >
                          {TIMEFRAMES.map((tf) => (
                            <option key={tf} value={tf}>
                              {tf}
                            </option>
                          ))}
                        </select>
                      </label>

                      <label className="flex flex-col gap-1">
                        <span className="text-2xs text-content-faint">Test aralığı</span>
                        <select
                          value={evalLimitBars}
                          onChange={(e) => {
                            const val = parseInt(e.target.value, 10);
                            setEvalLimitBars(isNaN(val) ? 1000 : val);
                          }}
                          className="rounded-md border border-line-strong bg-surface-raised px-2 py-1.5 text-sm text-content outline-none transition-colors ease-out hover:border-ink-500 focus:border-accent-500"
                        >
                          <option value={1000}>Son 1000 mum</option>
                          <option value={365}>Son 365 mum</option>
                          <option value={100}>Son 100 mum</option>
                          <option value={0}>Tüm veri</option>
                        </select>
                      </label>

                      {/* Emoji kaldırıldı: seçeneğin anlamı zaten metinde.
                          Renkli kenarlık da kaldırıldı — yeşil "sadece long"
                          demek değil, kâr demek. */}
                      <label className="flex flex-col gap-1">
                        <span className="text-2xs text-content-faint">Pozisyon yönü</span>
                        <select
                          value={evalAllowShort ? 'short' : 'long'}
                          onChange={(e) => setEvalAllowShort(e.target.value === 'short')}
                          className="rounded-md border border-line-strong bg-surface-raised px-2 py-1.5 text-sm text-content outline-none transition-colors ease-out hover:border-ink-500 focus:border-accent-500"
                        >
                          <option value="long">Sadece long — sat ve nakde geç</option>
                          <option value="short">Long &amp; short — ters pozisyona dön</option>
                        </select>
                      </label>

                      <label className="flex flex-col gap-1">
                        <span className="text-2xs text-content-faint">Başlangıç</span>
                        <input
                          type="date"
                          value={evalStart}
                          onChange={(e) => setEvalStart(e.target.value)}
                          className="rounded-md border border-line-strong bg-surface-raised px-2 py-1.5 text-sm text-content outline-none transition-colors ease-out hover:border-ink-500 focus:border-accent-500"
                        />
                      </label>

                      <label className="flex flex-col gap-1">
                        <span className="text-2xs text-content-faint">Bitiş</span>
                        <input
                          type="date"
                          value={evalEnd}
                          onChange={(e) => setEvalEnd(e.target.value)}
                          className="rounded-md border border-line-strong bg-surface-raised px-2 py-1.5 text-sm text-content outline-none transition-colors ease-out hover:border-ink-500 focus:border-accent-500"
                        />
                      </label>

                      <button
                        onClick={() => void handleEvaluate()}
                        disabled={isEvaluating}
                        className="flex items-center gap-1.5 rounded-md bg-accent-400 px-3.5 py-1.5 text-sm font-medium text-ink-950 transition-colors ease-out hover:bg-accent-300 disabled:cursor-not-allowed disabled:bg-ink-650 disabled:text-content-disabled"
                      >
                        {isEvaluating ? (
                          <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-ink-500 border-t-transparent" />
                        ) : (
                          <Play className="h-3.5 w-3.5" strokeWidth={1.75} />
                        )}
                        {isEvaluating ? 'Çalışıyor…' : 'Çalıştır'}
                      </button>

                      {evaluateResult && !isEvaluating && (
                        <button
                          onClick={handleNavigateToChart}
                          className="flex items-center gap-1.5 rounded-md border border-line-strong px-3 py-1.5 text-sm text-content transition-colors ease-out hover:border-ink-500 hover:bg-surface-hover"
                        >
                          <BarChart3 className="h-3.5 w-3.5" strokeWidth={1.75} />
                          Grafikte göster
                        </button>
                      )}

                      {/* Aynı test aynı veriyle daha önce koşulduysa sunucu
                          kayıtlı sonucu döndürür (backend evaluation_cache). */}
                      {!isEvaluating && evaluateResult?.from_cache && (
                        <span
                          data-testid="eval-from-cache"
                          title="Strateji, ayarlar ve veri son testten beri değişmediği için kayıtlı sonuç gösteriliyor."
                          className="text-2xs text-content-faint"
                        >
                          Önbellekten · veri değişmedi
                        </span>
                      )}
                    </div>

                    {/* Test durumu. Her durum bu panelin içinde kalır:
                        bir hata ya da render hatası formu ve kuralları
                        etkilemez (ErrorBoundary yalnızca bu bölümü sarar). */}
                    <div className="flex-1 min-h-0 flex flex-col px-4 py-2 overflow-hidden">
                      <ErrorBoundary fallbackTitle="Test sonucu gösterilemedi" resetKey={runKey ?? 'idle'}>
                        {renderEvalBody()}
                      </ErrorBoundary>
                    </div>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}