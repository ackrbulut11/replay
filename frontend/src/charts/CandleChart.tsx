import { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import {
  createChart, ColorType, PriceScaleMode, CrosshairMode,
  CandlestickSeries, LineSeries, HistogramSeries,
} from 'lightweight-charts';
import { createSeriesMarkers, createTextWatermark } from 'lightweight-charts';
import type {
  Time,
  ISeriesApi,
  ISeriesMarkersPluginApi,
  IPriceLine,
  LineWidth,
  Logical,
  SeriesMarker,
  SeriesType,
  CandlestickData,
  HistogramData,
} from 'lightweight-charts';
import DrawingToolbar from './drawings/DrawingToolbar';
import DrawingEditPanel from './drawings/DrawingEditPanel';
import { DrawingsPrimitive, RECT_HANDLE_LABELS, POSITION_HANDLE_LABELS, CHANNEL_HANDLE_LABELS } from './drawings/DrawingPrimitive';
import {
  TOOL_CONFIG, generateDrawingId,
  DEFAULT_DRAWING_COLOR, DEFAULT_LINE_WIDTH, DEFAULT_OPACITY, DEFAULT_LINE_STYLE,
  FREEHAND_TOOLS, TRANSIENT_TOOLS, TEMP_DRAWING_MS,
} from './drawings/types';
import type { Drawing, DrawingPoint, DrawingTool, DrawingEditOptions } from './drawings/types';
import { logDrawingUsage } from '../services/chartAnalytics';
import { calculateEMA, calculateRSI, calculateMACD, calculateBollingerBands, warmupBars, type TimeValue } from '../utils/indicators';
import { OptionsCache, SeriesFeeder, causalPrefixCount } from './seriesFeed';

interface AlarmOverlay {
  id: string;
  y: number;
  symbol: string;
  condSym: string;
  val: string;
}

/** İki alarm katmanı listesi aynı mı (sıra dahil)? */
function sameAlarmOverlays(a: AlarmOverlay[], b: AlarmOverlay[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x.id !== y.id || x.y !== y.y || x.symbol !== y.symbol || x.condSym !== y.condSym || x.val !== y.val) {
      return false;
    }
  }
  return true;
}

/** İki sayı sözlüğü aynı mı? */
function sameNumberRecord(a: Record<string, number>, b: Record<string, number>): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((k) => Object.is(a[k], b[k]));
}

/** Gösterge noktasını çizgi serisi noktasına çevirir. */
const toLinePoint = (d: TimeValue) => ({ time: d.time as Time, value: d.value });
import type { IndicatorsState } from './IndicatorToolbar';
import type { NavigationTab } from '../components/Sidebar';

/**
 * lightweight-charts `Time` değerini unix saniyeye çevirir.
 *
 * `Time` üç biçimden biri olabilir (`UTCTimestamp | BusinessDay | string`);
 * bu grafik seriyi her zaman unix saniyeyle besliyor, ama tip bunu bilmiyor.
 * Beklenmeyen bir biçim gelirse `null` döner ve çağıran taraf eşleşme
 * bulamaz — sessizce yanlış bir mumu seçmektense hiçbirini seçmemek doğru.
 */
function toUnixTime(time: Time): number | null {
  if (typeof time === 'number') return time;
  if (typeof time === 'string') {
    const parsed = Date.parse(time);
    return Number.isNaN(parsed) ? null : Math.floor(parsed / 1000);
  }
  if (time && typeof time === 'object' && 'year' in time) {
    return Math.floor(Date.UTC(time.year, time.month - 1, time.day) / 1000);
  }
  return null;
}

/**
 * Efsanede (legend) gösterilen anlık gösterge değerleri.
 *
 * Alan bazlı tanımlanır (tek bir birleşim tipi değil): tek çizgili
 * göstergeler sayı, çok çıktılı olanlar kendi alan grubunu döndürüyor ve
 * arayüz her birini AYRI dalda okuyor.
 */
interface LegendValues {
  ema20?: number | null;
  ema50?: number | null;
  ema100?: number | null;
  ema200?: number | null;
  rsi?: number | null;
  bb?: { upper: number; middle: number; lower: number };
  macd?: { macd: number; signal: number; hist: number };
}

/** Efsanede okunan gösterge ayarları (EMA ve BB alanlarının birleşimi). */
type LegendIndicatorConfig = {
  period: number;
  color?: string;
  stdDev?: number;
  upperColor?: string;
};
import { Loader2, Calendar, SlidersHorizontal, AlertCircle, BarChart3, RotateCcw, Scissors, Search, Bookmark, Plus, Bell, Trash2, X, Zap, Settings2, ChevronRight, Eye, EyeOff, Play, Pause, SkipForward, PanelLeftOpen, PanelLeftClose } from 'lucide-react';
import { useVisibleInterval } from '../hooks/useVisibleInterval';
import { useReplayStore, replayStore } from '../store/replayStore';
import ReplayControls from '../replay/ReplayControls';
import ReplayTradePanel from '../replay/ReplayTradePanel';
import type { ReplayBarInput } from '../replay/ReplayTradePanel';
import ReplayHistoryPanel from '../replay/ReplayHistoryPanel';
import SymbolSearchModal from '../components/SymbolSearchModal';
import { useWatchlistStore, watchlistStore } from '../store/watchlistStore';
import { useCompareStore, compareStore } from '../store/compareStore';
import { getRange, type MarketCandle } from '../services/marketApi';
import { useAlertStore, alertStore } from '../store/alertStore';
import { useStrategyStore, strategyStore } from '../store/strategyStore';
import { useChartSettingsStore } from '../store/chartSettingsStore';
import { journalStore, useJournalStore } from '../store/journalStore';
import type { IndicatorSettingsMap } from '../store/chartSettingsStore';
import IndicatorSettingsModal from './IndicatorSettingsModal';
import CompareSettingsModal from './CompareSettingsModal';
import { formatPercent } from '../utils/format';
import { useAuth } from '../context/AuthContext';
import { guestPromptStore } from '../store/guestPromptStore';
import { isGuestTimeframe } from '../components/guest/guestAccess';

/** Zaman dilimi seçicisindeki sıra. */
const CHART_TIMEFRAMES = ['1m', '5m', '15m', '1h', '4h', '1d', '1w', '1mo'] as const;





// Etkin alarmların sunucuya kontrol ettirilme aralığı.
//
// Alarm değerlendirmesi artık sunucuda veri yükleyip gösterge hesaplıyor;
// istek başına maliyet düşük değil. 30 sn, izleme listesi fiyat yenileme
// aralığıyla (15 sn) aynı büyüklük mertebesinde ve gecikme kullanıcı için
// fark edilir değil.
const ALERT_CHECK_INTERVAL_MS = 30_000;

/**
 * Kalemle çizerken iki nokta arasındaki en küçük piksel mesafesi.
 *
 * Her fare hareketi kaydedilirse tek bir darbe yüzlerce nokta üretir; bu hem
 * kaydedilen veriyi hem de her imleç hareketinde çalışan vuruş testini
 * gereksiz yere şişirir. 3px, çizginin pürüzsüzlüğünü gözle görülür şekilde
 * bozmayan en büyük değer.
 */
const FREEHAND_MIN_PX = 3;

interface CandleData {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** Mumun geldiği zaman dilimi — yalnızca en eski muma çapalı görsel dolguda dolu (bkz. App.tsx). */
  tf?: string;
}

interface CandleChartProps {
  data: CandleData[];
  logScale: boolean;
  setLogScale: (v: boolean) => void;
  indicators: IndicatorsState;
  onToggleIndicator: (key: keyof IndicatorsState) => void;
  provider: string;
  setProvider: (v: string) => void;
  symbol: string;
  setSymbol: (v: string) => void;
  timeframe: string;
  setTimeframe: (v: string) => void;
  start: string;
  setStart: (v: string) => void;
  end: string;
  setEnd: (v: string) => void;
  loading?: boolean;
  error?: string | null;
  /** Yükleme başarılı ama aralıkta mum yok — hata değil, boş durum. */
  emptyMessage?: string | null;
  /** Grafiği engellemeyen bilgilendirme şeridi (bkz. App.tsx `notice`). */
  notice?: string | null;
  onDismissNotice?: () => void;
  onOpenSearchModal?: () => void;
  onSelectTab?: (tab: NavigationTab) => void;
}


interface DragState {
  drawingId: string;
  handleIndex: number;
}

/**
 * Hedef zamana denk gelen (ondan önceki son) mumun indeksini döndürür.
 *
 * Hedef tüm mumlardan ÖNCEYSE -1 döner. Eskiden bu durumda 0 dönüyordu; bu
 * sessiz kırpma yüzünden replay konumu zaman dilimi değişiminde alakasız bir
 * mumun üzerine kayıyor ve hedef zaman damgası da o mumun zamanıyla
 * eziliyordu (yani kullanıcının konumu kalıcı olarak kayboluyordu).
 */
function findCandleIndexByTimestamp(candles: CandleData[], targetTimestamp: number): number {
  let matchIdx = -1;
  for (let i = 0; i < candles.length; i++) {
    if (candles[i].time <= targetTimestamp) {
      matchIdx = i;
    } else {
      break;
    }
  }
  return matchIdx;
}

export default function CandleChart({
  data,
  logScale,
  setLogScale,
  indicators,
  onToggleIndicator,
  provider,
  setProvider,
  symbol,
  setSymbol,
  timeframe,
  setTimeframe,
  start,
  setStart,
  end,
  setEnd,
  loading = false,
  error = null,
  emptyMessage = null,
  notice = null,
  onDismissNotice,
  onOpenSearchModal,
  onSelectTab,
}: CandleChartProps) {

  const [chartType, setChartType] = useState<'candlestick' | 'line'>('candlestick');

  const chartContainerRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  /**
   * Replay sırasında grafiğin kök kutuya göre kaydırıldığı mesafe.
   *
   * Replay kontrolleri artık grafiğin ÜSTÜNDE yüzmüyor: geçmiş şeridi üstte,
   * kontrol/işlem paneli solda kendi alanını alır ve grafik kalan yere sığar.
   * Grafik kutusu DOM'da yerini değiştirmez (yeniden mount edilirse
   * lightweight-charts boş bir düğüme bağlı kalır); yalnızca `top`/`left`
   * değerleri kaydırılır. Sağ ve alt kenar değişmez, bu yüzden fiyat
   * cetveline göre konumlanan katmanlar olduğu gibi kalır; y koordinatıyla
   * konumlananlar ise bu ofseti ekler. Replay dışında `null`.
   */
  const [chartOffset, setChartOffset] = useState<{ top: number; left: number } | null>(null);
  const chartOffsetRef = useRef<{ top: number; left: number } | null>(null);
  chartOffsetRef.current = chartOffset;
  // Replay çerçevesinde grafiğe ayrılan boş alan — ofset buradan ölçülür.
  const replayChartSlotRef = useRef<HTMLDivElement>(null);
  // Sol replay paneli daraltılabilir: telefonda 200px'lik panel grafiğe
  // ~30px bırakıyordu. Dar ekranda kapalı başlar; kapalıyken yalnızca ince
  // bir ikon şeridi (aç, oynat, ilerlet, çık) kalır.
  const [isReplayPanelCollapsed, setIsReplayPanelCollapsed] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(max-width: 767px)').matches
  );
  const chartRef = useRef<ReturnType<typeof createChart> | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const mainLineSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const volumeSeriesRef = useRef<ISeriesApi<'Histogram'> | null>(null);
  const primitiveRef = useRef<DrawingsPrimitive | null>(null);

  // ─── Kıyaslama (karşılaştırma) serileri ───────────────────────────────────
  // Sağ tık menüsünden eklenen semboller ana grafiğe çizgi olarak biner.
  const compareState = useCompareStore();
  /**
   * Kıyas sembollerinin ham mumları — `item.id` anahtarıyla, KAPSANAN aralıkla
   * birlikte tutulur.
   *
   * Eskiden anahtar `${id}|${timeframe}|${ilkZaman}|${sonZaman}` idi: ana
   * grafiğin yüklü aralığı BİR PİKSEL bile kayınca (arkaplan geçmiş
   * derinleştirmesi her ~1,2 sn'de bunu yapıyor) tüm kıyas sembollerinin
   * önbelleği geçersiz sayılıp SIRAYLA yeniden indiriliyordu. Prod log'unda
   * bunun izi: aynı sembole birkaç dakika içinde art arda tam geçmiş isteği,
   * süre her seferinde katlanarak artıyordu (Yahoo'nun IP'yi throttle'a
   * alması) — kaynağı bu döngüydü.
   *
   * Artık her girdi "şu ana kadar hangi aralığı indirdim" bilgisini taşıyor;
   * ana grafiğin ihtiyacı zaten kapsanıyorsa hiç istek atılmıyor, kapsanmıyorsa
   * yalnızca eksik kısmı içine alan TEK bir istek atılıp mevcut mumlarla
   * birleştiriliyor (ana grafiğin `mergeOlderData`/`mergeNewerData` deseniyle
   * aynı fikir). Zaman dilimi değişirse eski veri çözünürlük olarak
   * uyuşmadığından sıfırdan indirilir.
   */
  const compareCandlesRef = useRef<
    Map<string, { candles: MarketCandle[]; timeframe: string; coveredStart: number; coveredEnd: number }>
  >(new Map());
  const compareSeriesRef = useRef<Map<string, ISeriesApi<'Line'>>>(new Map());
  /** Ham veri geldiğinde çizim efektini tetiklemek için sayaç. */
  const [compareDataVersion, setCompareDataVersion] = useState(0);
  /** Lejantta gösterilen yüzdesel değişim (pencerenin ilk mumuna göre). */
  const [compareStats, setCompareStats] = useState<Record<string, number>>({});
  // Son verilen değer; değişmediyse setState çağrılmaz (bkz. alarmOverlaysRef).
  const compareStatsRef = useRef<Record<string, number>>({});
  const [compareLoadingIds, setCompareLoadingIds] = useState<string[]>([]);
  /** Görünür aralık kaydırıldığında/yakınlaştırıldığında kıyas çizgilerini
   *  yeniden hesaplayan fonksiyona en güncel referans (chart kurulumunda bir
   *  kez abone olunan subscribeVisibleLogicalRangeChange için). */
  const drawCompareSeriesRef = useRef<() => void>(() => {});
  // v5'te setMarkers seriden kaldirildi; isaretler ayri bir eklenti uzerinden yonetilir.
  const markersPluginRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);

  // Gösterge Serisi Referansları
  const ema20Ref = useRef<ISeriesApi<'Line'> | null>(null);
  const ema50Ref = useRef<ISeriesApi<'Line'> | null>(null);
  const ema100Ref = useRef<ISeriesApi<'Line'> | null>(null);
  const ema200Ref = useRef<ISeriesApi<'Line'> | null>(null);

  const rsiRef = useRef<ISeriesApi<'Line'> | null>(null);
  const rsiPriceLinesRef = useRef<{
    overbought?: IPriceLine;
    middle?: IPriceLine;
    oversold?: IPriceLine;
  }>({});

  const macdLineRef = useRef<ISeriesApi<'Line'> | null>(null);
  const macdSignalRef = useRef<ISeriesApi<'Line'> | null>(null);
  const macdHistRef = useRef<ISeriesApi<'Histogram'> | null>(null);

  const bbUpperRef = useRef<ISeriesApi<'Line'> | null>(null);
  const bbMiddleRef = useRef<ISeriesApi<'Line'> | null>(null);
  const bbLowerRef = useRef<ISeriesApi<'Line'> | null>(null);

  const alertPriceLinesRef = useRef<
    Array<{ line: IPriceLine; series: ISeriesApi<SeriesType> }>
  >([]);
  const [alertState] = useAlertStore();


  // Alt panel boyutlandırma durumu

  const [activeTool, setActiveTool] = useState<DrawingTool>('pointer');
  const [snapEnabled, setSnapEnabled] = useState(false);
  const [selectedDrawing, setSelectedDrawing] = useState<Drawing | null>(null);

  // Çizim araçlarının varsayılan stilleri (renk/kalınlık/opaklık/çizgi tipi) ve
  // gösterge ayarları kullanıcıya bağlı olarak sunucuda saklanır (bkz. chartSettingsStore).
  const [chartSettings, chartSettingsApi] = useChartSettingsStore();
  const toolSettings = chartSettings.drawingDefaults;
  const indicatorSettings = chartSettings.indicators;
  const [editingIndicator, setEditingIndicator] = useState<keyof IndicatorSettingsMap | null>(null);
  const [editingCompareId, setEditingCompareId] = useState<string | null>(null);
  const [isLegendExpanded, setIsLegendExpanded] = useState(false);
  // Lejanttaki göz simgesiyle "geçici gizleme": gösterge listede kalır, yalnızca
  // grafikteki çizgisi görünmez olur (tamamen kaldırmak için X kullanılır).
  const [hiddenIndicators, setHiddenIndicators] = useState<Partial<Record<keyof IndicatorsState, boolean>>>({});

  const toggleIndicatorVisibility = (key: keyof IndicatorsState) => {
    setHiddenIndicators((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  // Gösterge tamamen kapatılırken gizleme bayrağı da sıfırlanır; yeniden
  // açıldığında görünmez halde gelmesin.
  const removeIndicator = (key: keyof IndicatorsState) => {
    setHiddenIndicators((prev) => ({ ...prev, [key]: false }));
    onToggleIndicator(key);
  };

  // Sol üstteki lejantta gösterilen göstergeler (EMA/BB) — kıyaslama sembolleri
  // her zaman aynı lejantın altında, ayrı bir liste olarak eklenir (bkz. aşağıdaki JSX).
  const legendIndicatorKeys = useMemo(
    () => (['ema20', 'ema50', 'ema100', 'ema200', 'bb'] as const).filter((key) => indicators[key]),
    [indicators]
  );

  // Lejant kapalıyken yeni bir gösterge veya kıyaslama sembolü eklendiğinde
  // otomatik açılır, böylece eklendiği fark edilir. İlk render'da (mount)
  // yalnızca başlangıç sayısı kaydedilir; sayfa yüklendiğinde varsayılan
  // olarak aktif bir gösterge varsa lejant zorla açılmaz.
  const legendItemCountRef = useRef<number | null>(null);
  useEffect(() => {
    const total = legendIndicatorKeys.length + compareState.items.length;
    if (legendItemCountRef.current !== null && total > legendItemCountRef.current) {
      setIsLegendExpanded(true);
    }
    legendItemCountRef.current = total;
  }, [legendIndicatorKeys.length, compareState.items.length]);

  const toolSettingsRef = useRef(toolSettings);
  toolSettingsRef.current = toolSettings;

  // Bağımlılık dizisi boş olan (mount'ta bir kez çalışan) efektlerden erişim
  // için: chartSettingsApi kararlı bir referans olsa da doğrudan kullanmak
  // exhaustive-deps uyarısı üretir (diğer ref'lerle aynı desen, bkz. yukarı).
  const chartSettingsApiRef = useRef(chartSettingsApi);
  chartSettingsApiRef.current = chartSettingsApi;

  const [editOptions, setEditOptions] = useState<DrawingEditOptions>({
    color: DEFAULT_DRAWING_COLOR,
    lineWidth: DEFAULT_LINE_WIDTH,
    opacity: DEFAULT_OPACITY,
    lineStyle: DEFAULT_LINE_STYLE,
  });

  const activeToolRef = useRef<DrawingTool>('pointer');
  const snapEnabledRef = useRef(false);
  const drawingsRef = useRef<Drawing[]>([]);
  // Çizimler parite bazında saklanır (RULES.md: her sembolün kendi göstergesi)
  // ve kullanıcıya bağlı olarak sunucuda kalıcılaştırılır (bkz.
  // chartSettingsStore.drawings). Grafik bileşeni sembol değişse de yeniden
  // mount olmadığı için bu adım olmadan bir önceki paritenin çizimleri yeni
  // paritede kalır.
  const currentDrawingKeyRef = useRef<string>(`${provider}:${symbol}`.toUpperCase());
  const currentPointsRef = useRef<DrawingPoint[]>([]);
  const selectedDrawingRef = useRef<Drawing | null>(null);
  const dragStateRef = useRef<DragState | null>(null);
  const hoveredObjectIdRef = useRef<string | null>(null); // lightweight-charts'tan gelen hover ID
  const isDraggingDrawingRef = useRef(false); // gerçek sürükleme mi tıklama mı ayırt et
  // getPointFromPixel ve applyDrag useCallback ref'leri (global useEffect'ten erişim için)
  const getPointFromPixelRef = useRef<((x: number, y: number, snap: boolean) => DrawingPoint | null) | null>(null);
  const applyDragRef = useRef<((drawingId: string, handleIndex: number, point: DrawingPoint) => Drawing | null) | null>(null);
  const persistDrawingsRef = useRef<((key: string, drawings: Drawing[]) => void) | null>(null);

  // Kalem (serbest el): fare basılıyken biriken noktalar. null ise o an
  // çizim yapılmıyor demektir.
  const freehandRef = useRef<DrawingPoint[] | null>(null);
  // Son eklenen noktanın pikseli — noktalar bu mesafeye göre seyreltilir.
  const freehandLastPxRef = useRef<{ x: number; y: number } | null>(null);
  const finishFreehandRef = useRef<(() => void) | null>(null);
  // Geçici kalem çizimlerinin silme zamanlayıcıları (çizim id'si -> timer).
  const tempTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const [ctrlPressed, setCtrlPressed] = useState(false);
  const ctrlPressedRef = useRef(false);
  const shiftPressedRef = useRef(false);

  const [plusMenu, setPlusMenu] = useState<{ y: number; price: number } | null>(null);
  const plusMenuRef = useRef<{ y: number; price: number } | null>(null);
  plusMenuRef.current = plusMenu;
  const plusButtonRef = useRef<HTMLButtonElement | null>(null);
  const currentCrosshairYRef = useRef<number | null>(null);
  const currentCrosshairPriceRef = useRef<number | null>(null);
  const isHoveringPlusButtonRef = useRef(false);
  const [isHoveringPlusButton, setIsHoveringPlusButton] = useState(false);

  const [currentCrosshairY, setCurrentCrosshairY] = useState<number | null>(null);
  const [alarmOverlays, setAlarmOverlays] = useState<AlarmOverlay[]>([]);
  // Son verilen alarm katmanları ve crosshair Y'si. Crosshair işleyicisi
  // (grafik bir kez kurulurken abone olur) güncel listeyi buradan okur; ayrıca
  // değer DEĞİŞMEDİYSE setState hiç çağrılmaz.
  //
  // Neden ref ile karşılaştırma, fonksiyonel güncelleme değil: replay'de her
  // seri güncellemesi kütüphanenin crosshair olayını eşzamanlı tetikliyor ve
  // bu çağrılar efektlerin İÇİNDE oluyor. Değer aynı olsa bile çağrılan her
  // setState React'te "efekt içinde güncelleme planlandı" diye sayılıyor
  // (eager bailout bir önceki render'dan kalan şeritler yüzünden çoğu zaman
  // devreye girmiyor); art arda ~50 replay adımında React "Maximum update
  // depth exceeded" uyarısı veriyordu.
  const alarmOverlaysRef = useRef<AlarmOverlay[]>([]);
  const crosshairYStateRef = useRef<number | null>(null);
  const updateAlarmOverlaysRef = useRef<(() => void) | null>(null);

  // İşaret etiketleri iki basamak: kripto/forex için dört basamak
  // (ör. "78900.0000") etiketleri gereksiz uzatıyor ve mumları örtüyordu.
  const formatPriceLabel = useCallback((val?: number | null) => {
    if (val === undefined || val === null) return '—';
    return val.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }, []);


  // Strateji sinyallerini grafik üzerinde oklar (BUY/SELL) olarak çizdir
  const { evaluateResult, isEvaluating } = useStrategyStore();
  const { trades: journalTrades } = useJournalStore();
  // Sinyallerin kaçının grafikte gerçekten işaretlendiği: henüz yüklenmemiş
  // (arka planda hâlâ getirilen) geçmiş mumlara denk gelen sinyaller çizilemez;
  // rozette toplamla birlikte gösterilerek "sinyal sayısı tutmuyor" kafa karışıklığı önlenir.
  const [shownSignalCount, setShownSignalCount] = useState<number>(0);
  // İşaretler her replay adımında (efekt içinde) yeniden uygulanıyor; sayı
  // değişmediyse setState çağrılmaz (bkz. alarmOverlaysRef açıklaması).
  const shownSignalCountRef = useRef(0);
  const setShownSignalCountIfChanged = useCallback((count: number) => {
    if (shownSignalCountRef.current === count) return;
    shownSignalCountRef.current = count;
    setShownSignalCount(count);
  }, []);

  /**
   * Manuel işlemlerin giriş/çıkış işaretleri.
   *
   * Bilinçli olarak sade: küçük bir ok ve fiyat. Stop/hedef seviyeleri veya
   * kâr/zarar burada gösterilmez — grafik kalabalıklaşmasın.
   */
  const buildTradeMarkers = useCallback((): SeriesMarker<Time>[] => {
    if (!data || data.length === 0 || journalTrades.length === 0) return [];

    // Mum aralığı: işaretin yüklü veriye gerçekten denk gelip gelmediğini
    // ölçmek için. Sabit bir tolerans zaman dilimine göre yanlış olurdu.
    const barSpacing =
      data.length > 1 ? Math.abs(data[data.length - 1].time - data[data.length - 2].time) : 86400;
    const maxSnapDistance = barSpacing * 2;

    /**
     * ISO zamanı en yakın mumun zamanına oturtur.
     *
     * Yüklü aralığın dışında kalan işlemler için `null` döner; aksi halde en
     * yakın mum bulunur ve grafiğin kenarına alakasız bir işaret çizilirdi.
     */
    const snapToBar = (iso?: string | null): Time | null => {
      if (!iso) return null;
      const seconds = Math.floor(new Date(iso).getTime() / 1000);
      if (!Number.isFinite(seconds)) return null;

      let closest: CandleData | null = null;
      let minDiff = Infinity;
      for (const candle of data) {
        const diff = Math.abs(candle.time - seconds);
        if (diff < minDiff) {
          minDiff = diff;
          closest = candle;
        }
      }
      return closest && minDiff <= maxSnapDistance ? (closest.time as Time) : null;
    };

    const markers: SeriesMarker<Time>[] = [];

    journalTrades.forEach((trade) => {
      if (trade.symbol?.toUpperCase() !== symbol?.toUpperCase()) return;

      const isLong = trade.side === 'long';

      const entryTime = snapToBar(trade.entry_time);
      if (entryTime !== null) {
        markers.push({
          time: entryTime,
          position: isLong ? ('belowBar' as const) : ('aboveBar' as const),
          color: isLong ? '#34d399' : '#f87171',
          shape: isLong ? ('arrowUp' as const) : ('arrowDown' as const),
          text: formatPriceLabel(trade.entry_price),
        });
      }

      // Çıkış yalnızca kapanmış işlemlerde var. Etikette fiyatın yanında
      // yüzde kâr/zarar da yazılır — işlemin sonucunu grafikten okuyabilmek
      // için. Yüzde sunucudan gelir, burada HESAPLANMAZ (RULES.md "Yasaklar").
      const exitTime = snapToBar(trade.exit_time);
      if (exitTime !== null && trade.exit_price != null) {
        const pnlPercent = trade.pnl_percent;
        const hasPnl = pnlPercent !== null && pnlPercent !== undefined;
        const pnlLabel = hasPnl
          ? ` (${formatPercent(pnlPercent, { signed: true })})`
          : '';

        markers.push({
          time: exitTime,
          position: isLong ? ('aboveBar' as const) : ('belowBar' as const),
          // Kazançlı/zararlı çıkışı renkten de ayırt edilebilsin.
          color: hasPnl ? (pnlPercent >= 0 ? '#34d399' : '#f87171') : '#a1a1aa',
          shape: isLong ? ('arrowDown' as const) : ('arrowUp' as const),
          text: `${formatPriceLabel(trade.exit_price)}${pnlLabel}`,
        });
      }
    });

    return markers;
  }, [journalTrades, data, symbol, formatPriceLabel]);

  const applyStrategyMarkers = useCallback(() => {
    const targetSeries = candleSeriesRef.current || mainLineSeriesRef.current;
    if (!targetSeries) return;

    // Manuel işlem işaretleri strateji sinyallerinden bağımsız yaşar; tek bir
    // eklenti olduğu için ikisi burada birleştirilir, aksi halde biri
    // diğerinin işaretlerini silerdi.
    const tradeMarkers = buildTradeMarkers();

    const setMarkers = (strategyMarkers: SeriesMarker<Time>[]) => {
      const merged = [...tradeMarkers, ...strategyMarkers].sort(
        (a, b) => Number(a.time) - Number(b.time)
      );
      if (!markersPluginRef.current) {
        markersPluginRef.current = createSeriesMarkers(targetSeries, merged);
      } else {
        markersPluginRef.current.setMarkers(merged);
      }
    };

    if (!evaluateResult || !Array.isArray(evaluateResult.signals) || evaluateResult.signals.length === 0) {
      setShownSignalCountIfChanged(0);
      try {
        setMarkers([]);
      } catch {}
      return;
    }

    if (!data || data.length === 0) return;

    // Sembol kontrolü
    if (evaluateResult.symbol && symbol && evaluateResult.symbol.toUpperCase() !== symbol.toUpperCase()) {
      setShownSignalCountIfChanged(0);
      try {
        setMarkers([]);
      } catch {}
      return;
    }

    // Aynı muma "snap" olan farklı sinyalleri (ör. bir çıkış hemen ardından bir
    // yeniden giriş) zaman bazlı bir Map ile eşlemek biri diğerini sessizce
    // ezerdi — bu yüzden zaman + yön + orijinal timestamp birlikte anahtar olur,
    // yalnızca gerçekten birebir aynı sinyaller (savunma amaçlı) elenir.
    const seenKeys = new Set<string>();
    const markers: SeriesMarker<Time>[] = [];
    let unmatchedCount = 0;

    evaluateResult.signals.forEach((sig) => {
      if (!sig) return;
      let targetTime: Time | null = null;

      // Tam zaman eşleşmesi
      const exactMatch = data.find((d) => d.time === sig.timestamp);
      if (exactMatch) {
        targetTime = exactMatch.time as Time;
      } else {
        // En yakın mumu bul (en fazla 2 gün fark)
        let minDiff = Infinity;
        let closest: CandleData | null = null;
        for (const candle of data) {
          const diff = Math.abs(candle.time - sig.timestamp);
          if (diff < minDiff) {
            minDiff = diff;
            closest = candle;
          }
        }
        if (closest && minDiff <= 86400 * 2) {
          targetTime = closest.time as Time;
        }
      }

      if (!targetTime) {
        // Sinyalin mumu henüz yüklenmemiş (arka planda getirilen geçmiş veri
        // bekleniyor) ya da yüklü aralığın tamamen dışında — grafikte çizilemez.
        unmatchedCount += 1;
        return;
      }

      const dedupeKey = `${targetTime}-${sig.signal}-${sig.timestamp}`;
      if (seenKeys.has(dedupeKey)) return;
      seenKeys.add(dedupeKey);

      const isBuy = sig.signal === 'BUY';
      const priceText = typeof sig.price === 'number' && !isNaN(sig.price) ? sig.price.toFixed(2) : '';
      let labelText = `${sig.signal || ''}`;

      if (priceText) {
        labelText += ` @ ${priceText}`;
      }
      if (!isBuy && typeof sig.pnl_percent === 'number' && !isNaN(sig.pnl_percent)) {
        labelText += ` (${formatPercent(sig.pnl_percent, { signed: true })})`;
      }

      markers.push({
        time: targetTime,
        position: isBuy ? ('belowBar' as const) : ('aboveBar' as const),
        color: isBuy ? '#22d3ee' : '#f97316',
        shape: isBuy ? ('arrowUp' as const) : ('arrowDown' as const),
        text: labelText,
      });
    });

    markers.sort((a, b) => Number(a.time) - Number(b.time));

    if (unmatchedCount > 0) {
      console.warn(
        `Strateji sinyallerinden ${unmatchedCount}/${evaluateResult.signals.length} tanesi grafikte gösterilemedi ` +
          `(henüz yüklenmemiş ya da yüklü aralığın dışında kalan mumlara denk geliyor).`
      );
    }
    setShownSignalCountIfChanged(markers.length);

    try {
      setMarkers(markers);
    } catch (err) {
      console.warn('Set strategy markers error:', err);
    }
  }, [evaluateResult, symbol, data, buildTradeMarkers]);

  useEffect(() => {
    applyStrategyMarkers();
  }, [applyStrategyMarkers]);

  // Global Ctrl/Shift key listener to temporarily toggle snap/magnet and quick ruler
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Control') {
        ctrlPressedRef.current = true;
        setCtrlPressed(true);
      }
      if (e.key === 'Shift') {
        shiftPressedRef.current = true;
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Control') {
        ctrlPressedRef.current = false;
        setCtrlPressed(false);
      }
      if (e.key === 'Shift') {
        shiftPressedRef.current = false;
      }
    };

    const handleBlur = () => {
      ctrlPressedRef.current = false;
      shiftPressedRef.current = false;
      setCtrlPressed(false);
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    window.addEventListener('blur', handleBlur);

    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      window.removeEventListener('blur', handleBlur);
    };
  }, []);

  const [isIndicatorsOpen, setIsIndicatorsOpen] = useState(false);
  const [isDatesOpen, setIsDatesOpen] = useState(false);
  const [isSearchModalOpen, setIsSearchModalOpen] = useState(false);

  /**
   * Dar ekranda araç çubuğunun ikincil kontrolleri.
   *
   * Şerit tek satırda ~970px istiyor; 375px'lik bir telefonda Göstergeler,
   * Tarih ve LOG düğmeleri ekranın 600px kadar sağında, yani hiç
   * dokunulamayacak yerde kalıyordu. `lg`nin altında bu kontroller gizlenir ve
   * bu düğmeyle şeridin altına açılır — aynı JSX, iki yerleşim; kopyalanmış
   * ikinci bir menü değil.
   */
  const [isCompactToolsOpen, setIsCompactToolsOpen] = useState(false);


  // Reactive watchlist state — ensures bookmark button re-renders on add/remove
  const [watchlistState] = useWatchlistStore();
  const isBookmarked = watchlistState.lists.some((g) =>
    g.items.some((i) => i.id === `${provider.toLowerCase()}:${symbol.toUpperCase()}`)
  );


  // --- REPLAY ENGINE STATE & HANDLERS ---
  const [replayState, setReplayState] = useReplayStore();
  const { isGuest } = useAuth();

  const isSelectingCutoffRef = useRef(false);
  isSelectingCutoffRef.current = replayState.isSelectingCutoff;

  // Manuel işlem işaretleri yalnızca içinde bulunulan replay oturumunda
  // anlamlıdır. Store panel kapandıktan sonra da veriyi tuttuğu için, replay'den
  // çıkıldığında temizlenmezse giriş/çıkış okları normal grafik görünümünde
  // asılı kalıyordu. Mum kesme sırasında panel geçici olarak gizlenir ama replay
  // hâlâ aktiftir; bu yüzden temizlik panelin unmount'una değil, oturumun
  // kapanmasına bağlanır. Oturum değişiminde temizliği journalStore.reload
  // kendisi yapar (yükleme sürerken eski oturumun işaretleri kalmasın diye).
  useEffect(() => {
    if (!replayState.sessionId) {
      journalStore.reset();
    }
  }, [replayState.sessionId]);

  // Replay etkinleşince sunucuda gerçek bir `replay_sessions` satırı açılır:
  // `journal_trades.session_id` o tabloya yabancı anahtardır ve istemcide
  // uydurulmuş bir kimlik pozisyon açarken bütünlük hatasına (500) yol açar.
  // Burada yalnızca ÖN YÜKLEME yapılır — başarısız olursa işlem paneli
  // kilitlenmez, ilk Long/Short'ta `ensureSession` yeniden dener.
  useEffect(() => {
    if (!replayState.isReplayActive || replayState.sessionId) return;

    replayStore.ensureSession(symbol, timeframe).catch((err) => {
      console.error('Replay oturumu başlatılamadı:', err);
    });
  }, [replayState.isReplayActive, replayState.sessionId, symbol, timeframe]);

  // ─── Replay'de zaman dilimi değişimi ────────────────────────────────────
  // Burada eskiden bir kapsama kontrolü vardı: hedef tarih yeni zaman diliminin
  // parquet önbelleğinden eskiyse geçiş engelleniyordu. Artık gereksiz — replay
  // verisi `/market/window` üzerinden geliyor ve o uç bitişik önbelleğe bağlı
  // olmadığından, sağlayıcıda veri olan HER tarihi sabit maliyetle getirebiliyor
  // (bkz. App.tsx handleLoadChart ve loader.get_window). Gerçekten veri yoksa
  // pencere boş döner ve App.tsx hata mesajını gösterir.
  const handleTimeframeChange = useCallback(
    (nextTimeframe: string) => {
      // Misafir kilitli dilimi seçebiliyor (listeden görsün diye gizlenmedi)
      // ama grafik değişmez; neyin kapalı olduğunu şerit söyler.
      if (isGuest && !isGuestTimeframe(nextTimeframe)) {
        guestPromptStore.open('timeframe');
        return;
      }
      setTimeframe(nextTimeframe);
    },
    [setTimeframe, isGuest]
  );

  const fullDataRef = useRef<CandleData[]>(data);
  fullDataRef.current = data;
  // Seriye gerçekten verilen mumlar (tekilleştirilmiş, replay'de yalnızca görünen
  // önek). Fare→zaman dönüşümü, grafiğin mantıksal indeksiyle AYNI diziyi
  // kullanmalı; ham `data` ile indeksler kayınca sağdaki boş alan "mum aralığı"
  // sanılıp çizim noktası eski bir mumun zamanına (ekranın soluna) düşüyordu.
  const seriesCandlesRef = useRef<CandleData[] | null>(null);

  const prevVisibleLengthRef = useRef<number>(0);
  // Arkaplanda geçmişe dönük veri ekstansiyonunu (prepend) sembol/interval
  // değişiminden ve replay adımlarından ayırt edebilmek için önceki verinin
  // ilk/son zaman damgalarını tutar.
  const prevDataBoundsRef = useRef<{ firstTime: number; lastTime: number } | null>(null);

  const visibleData = useMemo(() => {
    if (!replayState.isReplayActive || replayState.currentIndex === null) {
      return data;
    }

    // Zaman dilimi değiştiğinde yeni mumlar gelene kadar `currentIndex` hâlâ
    // ESKİ dizinin indeksidir. Replay konumu yeni verinin başlangıcından da
    // eskiyse (düşük zaman dilimleri çok daha kısa geçmiş taşır) konum henüz
    // kurulamaz; seriyi olduğu gibi göstermek replay'i "şimdi"ye taşır ve
    // gelecekteki mumları sızdırır. Konum bulunana dek hiçbir mum gösterilmez.
    if (
      replayState.targetTimestamp !== null &&
      data.length > 0 &&
      data[0].time > replayState.targetTimestamp
    ) {
      return [];
    }

    const maxIdx = Math.min(replayState.currentIndex, data.length - 1);
    return data.slice(0, Math.max(0, maxIdx + 1));
  }, [data, replayState.isReplayActive, replayState.currentIndex, replayState.targetTimestamp]);

  // `visibleData` HER ZAMAN `data`'nın bir önekidir (tamamı, boş ya da
  // `slice(0, k)`). Aşağıdaki seriler bu yüzden tam veri üzerinde bir kez
  // kurulur ve görünen kısım yalnızca bir SAYI ile ifade edilir; replay
  // adımında değişen tek şey bu sayıdır (bkz. seriesFeed.ts).
  const visibleCount = visibleData.length;
  const [seriesFeeder] = useState(() => new SeriesFeeder());
  const [seriesOptions] = useState(() => new OptionsCache());

  // Çakışan zaman damgaları temizlenmiş tam veri ve her önekte kaç mumun
  // kaldığı (`keptAt[n]`: ilk n mumdan tekilleştirme sonrası kalan sayı).
  // İlk geleni tutar — eskiden görünen veri üzerinde her adımda yapılan
  // temizlikle aynı sonuç.
  const chartSeriesData = useMemo(() => {
    const unique: CandleData[] = [];
    const keptAt = new Int32Array(data.length + 1);
    const seenTimes = new Set<number>();
    for (let i = 0; i < data.length; i++) {
      const d = data[i];
      if (!seenTimes.has(d.time)) {
        seenTimes.add(d.time);
        unique.push(d);
      }
      keptAt[i + 1] = unique.length;
    }
    const candles: CandlestickData<Time>[] = unique.map((d) => ({
      time: d.time as Time,
      open: d.open,
      high: d.high,
      low: d.low,
      close: d.close,
    }));
    const volumes: HistogramData<Time>[] = unique.map((d) => ({
      time: d.time as Time,
      value: d.volume,
      color: d.close >= d.open ? 'rgba(16, 185, 129, 0.65)' : 'rgba(239, 68, 68, 0.65)',
    }));
    const lines = unique.map((d) => ({ time: d.time as Time, value: d.close }));
    return { unique, keptAt, candles, volumes, lines };
  }, [data]);

  // Replay playback timer effect
  useEffect(() => {
    if (!replayState.isReplayActive || !replayState.isPlaying) return;

    const timer = setInterval(() => {
      setReplayState((prev) => {
        if (prev.currentIndex === null) return { isPlaying: false };
        const nextIdx = prev.currentIndex + 1;
        if (nextIdx >= data.length) {
          return {
            isPlaying: false,
            currentIndex: data.length - 1,
            targetTimestamp: data[data.length - 1]?.time ?? null,
          };
        }
        return {
          currentIndex: nextIdx,
          targetTimestamp: data[nextIdx]?.time ?? null,
        };
      });
    }, replayState.speedMs);

    return () => clearInterval(timer);
  }, [replayState.isReplayActive, replayState.isPlaying, replayState.speedMs, data, setReplayState]);

  const handleStepForward = useCallback(() => {
    setReplayState((prev) => {
      if (prev.currentIndex === null) return {};
      const nextIdx = Math.min(prev.currentIndex + 1, data.length - 1);
      return {
        currentIndex: nextIdx,
        targetTimestamp: data[nextIdx]?.time ?? null,
      };
    });
  }, [data, setReplayState]);

  const handleTogglePlay = useCallback(() => {
    setReplayState((prev) => {
      if (prev.currentIndex !== null && prev.currentIndex >= data.length - 1) {
        const startIdx = prev.cutoffIndex ?? 0;
        return {
          isPlaying: true,
          currentIndex: startIdx,
          targetTimestamp: data[startIdx]?.time ?? null,
        };
      }
      return { isPlaying: !prev.isPlaying };
    });
  }, [data, setReplayState]);

  const handleStartSelection = useCallback(() => {
    setReplayState({ isSelectingCutoff: true, isPlaying: false });
  }, [setReplayState]);

  const handleToggleReplayMode = useCallback(() => {
    setReplayState((prev) => {
      if (prev.isReplayActive) {
        if (onSelectTab) onSelectTab('chart');
        return {
          isReplayActive: false,
          isSelectingCutoff: false,
          isPlaying: false,
          cutoffIndex: null,
          currentIndex: null,
          targetTimestamp: null,
        };
      } else {
        if (onSelectTab) onSelectTab('replay');
        const lastIdx = data.length > 0 ? data.length - 1 : null;
        const lastTime = lastIdx !== null ? data[lastIdx]?.time : null;
        return {
          isReplayActive: true,
          isSelectingCutoff: true,
          isPlaying: false,
          cutoffIndex: lastIdx,
          currentIndex: lastIdx,
          targetTimestamp: lastTime,
        };
      }
    });
  }, [data, setReplayState, onSelectTab]);

  const handleResetToCutoff = useCallback(() => {
    setReplayState((prev) => {
      const resetIdx = prev.cutoffIndex ?? 0;
      return {
        currentIndex: resetIdx,
        targetTimestamp: data[resetIdx]?.time ?? null,
        isPlaying: false,
      };
    });
  }, [data, setReplayState]);

  // Timeframe veya yeni veri yüklendiğinde Replay pozisyonunu koru
  useEffect(() => {
    if (!replayState.isReplayActive || !data || data.length === 0) return;

    if (replayState.targetTimestamp !== null) {
      const matchedIdx = findCandleIndexByTimestamp(data, replayState.targetTimestamp);

      // Hedef, yüklü verinin başlangıcından daha eski: henüz eşleşecek mum yok.
      // Konumu ilk muma kırpmak yerine hedefi OLDUĞU GİBİ KORU — arkaplanda
      // daha eski mumlar yüklendiğinde bu efekt yeniden çalışıp doğru mumu
      // bulacak. Hedefi ezmek, kullanıcının gittiği yeri kalıcı olarak silerdi.
      if (matchedIdx === -1) return;

      setReplayState({
        cutoffIndex: matchedIdx,
        currentIndex: matchedIdx,
        targetTimestamp: data[matchedIdx]?.time ?? replayState.targetTimestamp,
      });
    } else {
      const lastIdx = data.length - 1;
      setReplayState({
        cutoffIndex: lastIdx,
        currentIndex: lastIdx,
        targetTimestamp: data[lastIdx]?.time ?? null,
      });
    }
  }, [data, replayState.isReplayActive]);

  // Replay Kısayol Tuşları Dinleyicisi
  useEffect(() => {
    if (!replayState.isReplayActive) return;

    const handleReplayKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      const key = e.key.toLowerCase();

      if (e.code === 'Space' || key === ' ') {
        e.preventDefault();
        handleStepForward();
      } else if (key === 'p') {
        e.preventDefault();
        handleTogglePlay();
      } else if (key === 'c') {
        e.preventDefault();
        handleStartSelection();
      } else if (key === 'r') {
        e.preventDefault();
        handleResetToCutoff();
      } else if (key === 'x') {
        e.preventDefault();
        handleToggleReplayMode();
      } else if (key === 'b') {
        // Kör mod: sembol adını ve tarihi gizle/göster.
        e.preventDefault();
        replayStore.toggleBlindMode();
      } else if (key === '1') {
        setReplayState({ speedMs: 200 });
      } else if (key === '2') {
        setReplayState({ speedMs: 500 });
      } else if (key === '3') {
        setReplayState({ speedMs: 1000 });
      } else if (key === '4') {
        setReplayState({ speedMs: 2000 });
      }
    };

    window.addEventListener('keydown', handleReplayKeyDown);
    return () => window.removeEventListener('keydown', handleReplayKeyDown);
  }, [
    replayState.isReplayActive,
    handleStepForward,
    handleTogglePlay,
    handleStartSelection,
    handleResetToCutoff,
    handleToggleReplayMode,
    setReplayState,
  ]);

  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest('#indicators-popover')) {
        setIsIndicatorsOpen(false);
      }
      if (!target.closest('#dates-popover')) {
        setIsDatesOpen(false);
      }
      if (
        plusMenuRef.current &&
        !target.closest('#plus-menu-popover') &&
        !(plusButtonRef.current && plusButtonRef.current.contains(target))
      ) {
        setPlusMenu(null);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, []);

  // Çizim tutamacı sürüklemesi için pencere düzeyinde fare dinleyicileri
  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      // Kalem darbesi: noktalar biriktikçe çizgi anında güncellenir.
      if (freehandRef.current && chartContainerRef.current && primitiveRef.current) {
        const rect = chartContainerRef.current.getBoundingClientRect();
        const px = e.clientX - rect.left;
        const py = e.clientY - rect.top;

        // Seyreltme: her piksel hareketi kaydedilirse yüzlerce noktalık,
        // kaydedilmesi ve vuruş testi pahalı bir çizim çıkar.
        const lastPx = freehandLastPxRef.current;
        if (lastPx && Math.hypot(px - lastPx.x, py - lastPx.y) < FREEHAND_MIN_PX) return;

        const point = getPointFromPixelRef.current?.(px, py, false);
        if (!point) return;
        freehandRef.current.push(point);
        freehandLastPxRef.current = { x: px, y: py };

        const settings = toolSettingsRef.current[activeToolRef.current];
        primitiveRef.current.setPreview({
          id: 'preview',
          tool: activeToolRef.current,
          points: [...freehandRef.current],
          color: settings?.color ?? DEFAULT_DRAWING_COLOR,
          lineWidth: settings?.lineWidth ?? DEFAULT_LINE_WIDTH,
          opacity: settings?.opacity ?? DEFAULT_OPACITY,
          lineStyle: settings?.lineStyle ?? DEFAULT_LINE_STYLE,
        });
        return;
      }

      // Çizim handle sürükleme
      if (dragStateRef.current && chartContainerRef.current && primitiveRef.current) {
        isDraggingDrawingRef.current = true;
        const rect = chartContainerRef.current.getBoundingClientRect();
        const px = e.clientX - rect.left;
        const py = e.clientY - rect.top;
        const point = getPointFromPixelRef.current?.(px, py, snapEnabledRef.current || ctrlPressedRef.current);
        if (point) {
          const modified = applyDragRef.current?.(
            dragStateRef.current.drawingId,
            dragStateRef.current.handleIndex,
            point
          );
          if (modified) {
            const idx = drawingsRef.current.findIndex(d => d.id === dragStateRef.current!.drawingId);
            if (idx >= 0) drawingsRef.current[idx] = modified;
            primitiveRef.current.setDrawings(drawingsRef.current);
          }
        }
      }
    };

    const handleMouseUp = () => {
      if (freehandRef.current) {
        finishFreehandRef.current?.();
        return;
      }

      // Çizim handle sürükleme bitişi
      if (dragStateRef.current) {
        persistDrawingsRef.current?.(currentDrawingKeyRef.current, drawingsRef.current);
        dragStateRef.current = null;
        primitiveRef.current?.setPreview(null);
        isDraggingDrawingRef.current = false;
        document.body.style.cursor = '';
        chartRef.current?.applyOptions({
          handleScroll: true,
          handleScale: true,
        });
      }
    };

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
   
  }, []);

  const cancelDrawing = useCallback(() => {
    currentPointsRef.current = [];
    primitiveRef.current?.setPreview(null);
  }, []);

  /** Yarım kalmış kalem darbesini kaydetmeden atar (Escape / araç değişimi). */
  const abortFreehand = useCallback(() => {
    if (!freehandRef.current) return;
    freehandRef.current = null;
    freehandLastPxRef.current = null;
    primitiveRef.current?.setPreview(null);
    chartRef.current?.applyOptions({ handleScroll: true, handleScale: true });
  }, []);

  // Çizim setini kullanıcıya bağlı olarak sunucuda kalıcılaştırır. Cetvel
  // (ruler) her tıklamada zaten temizlenen geçici bir ölçüm aracı olduğu
  // için hiç kaydedilmez — aksi halde bir sonraki girişte anlamsız bir
  // ölçüm çizgisiyle karşılaşılır.
  const persistDrawings = useCallback((key: string, drawings: Drawing[]) => {
    chartSettingsApi.setSymbolDrawings(key, drawings.filter(d => !TRANSIENT_TOOLS.has(d.tool)));
  }, [chartSettingsApi]);
  persistDrawingsRef.current = persistDrawings;

  const changeTool = useCallback((tool: DrawingTool) => {
    abortFreehand();
    activeToolRef.current = tool;
    setActiveTool(tool);
    if (drawingsRef.current.some(d => d.tool === 'ruler')) {
      drawingsRef.current = drawingsRef.current.filter(d => d.tool !== 'ruler');
      primitiveRef.current?.setDrawings(drawingsRef.current);
    }
    if (tool === 'pointer') {
      cancelDrawing();
    } else {
      setSelectedDrawing(null);
      const settings = toolSettingsRef.current[tool] || { color: DEFAULT_DRAWING_COLOR, lineWidth: DEFAULT_LINE_WIDTH, opacity: DEFAULT_OPACITY, lineStyle: DEFAULT_LINE_STYLE };
      setEditOptions(settings);
    }
  }, [cancelDrawing, abortFreehand]);

  const clearAll = useCallback(() => {
    // Onay, DrawingToolbar'daki popover'da alınır.
    tempTimersRef.current.forEach(clearTimeout);
    tempTimersRef.current.clear();
    drawingsRef.current = [];
    primitiveRef.current?.setDrawings([]);
    currentPointsRef.current = [];
    primitiveRef.current?.setPreview(null);
    setSelectedDrawing(null);
    primitiveRef.current?.setSelectedId(null);
    persistDrawings(currentDrawingKeyRef.current, []);
  }, [persistDrawings]);

  const toggleSnap = useCallback(() => {
    setSnapEnabled(prev => {
      const next = !prev;
      snapEnabledRef.current = next;
      return next;
    });
  }, []);

  const getPointFromPixel = useCallback((x: number, y: number, snap: boolean): DrawingPoint | null => {
    const chart = chartRef.current;
    const series = candleSeriesRef.current;
    if (!chart || !series) return null;

    const candles = seriesCandlesRef.current ?? fullDataRef.current;
    if (!candles || candles.length === 0) return null;

    const snapPrice = series.coordinateToPrice(y);
    if (snapPrice === null) return null;

    if (snap) {
      const time = chart.timeScale().coordinateToTime(x);
      if (time !== null) {
        const timeVal = toUnixTime(time);
        const candle = candles.find(c => c.time === timeVal || (typeof c.time === 'object' && (c.time as { timestamp?: number }).timestamp === timeVal));

        if (candle) {
          const points = [candle.open, candle.close, candle.high, candle.low];
          const price = points.reduce((best, p) =>
            Math.abs(p - snapPrice) < Math.abs(best - snapPrice) ? p : best
          );
          return { time: candle.time, price };
        }
      }
    }

    const logical = chart.timeScale().coordinateToLogical(x);
    if (logical === null) return null;

    const totalBars = candles.length;
    const lastIdx = totalBars - 1;
    const lastCandle = candles[lastIdx];
    const prevCandle = candles[Math.max(0, lastIdx - 1)];
    const step = (totalBars > 1 && lastCandle.time > prevCandle.time)
      ? (lastCandle.time - prevCandle.time)
      : 86400;

    let time: number;

    if (logical > lastIdx) {
      // Future bars extrapolation (up to 1000+ bars ahead)
      const barsAhead = logical - lastIdx;
      time = Math.round(lastCandle.time + step * barsAhead);
    } else if (logical < 0) {
      // Past bars extrapolation
      const firstCandle = candles[0];
      time = Math.round(firstCandle.time + step * logical);
    } else {
      // In-range: grafiğin kendi coordinateToTime'ını kullan. Bu, iki mum
      // arasındaki pikseli zaman damgalarının farkına göre lineer enterpole
      // etmekten (aşağıdaki fallback) farklı olarak hafta sonu/tatil gibi
      // işlem yapılmayan aralıkları da doğru hesaba katar — aksi halde ör.
      // Cuma ile Pazartesi mumu arasına tıklanınca "Cumartesi" gibi hiçbir
      // muma karşılık gelmeyen bir zaman damgası üretiliyor, bu da render
      // sırasında timeToCoordinate'ın null dönüp cetvelin ekranın en soluna
      // kaymasına yol açıyordu.
      const nativeTime = chart.timeScale().coordinateToTime(x);
      const nativeUnix = nativeTime === null ? null : toUnixTime(nativeTime);
      if (nativeUnix !== null) {
        time = nativeUnix;
      } else {
        // In-range bar interpolation (fallback)
        const barIdx = Math.floor(logical);
        const fraction = logical - barIdx;
        const c1 = candles[barIdx];
        const c2 = candles[Math.min(lastIdx, barIdx + 1)];

        if (c1 && c2 && barIdx < lastIdx) {
          time = Math.round(c1.time + (c2.time - c1.time) * fraction);
        } else if (c1) {
          time = Math.round(c1.time + step * fraction);
        } else {
          time = lastCandle.time;
        }
      }
    }

    return { time, price: snapPrice };
  }, []);

  const selectDrawing = useCallback((drawingId: string) => {
    const drawing = drawingsRef.current.find(d => d.id === drawingId) || null;
    selectedDrawingRef.current = drawing;
    setSelectedDrawing(drawing);
    primitiveRef.current?.setSelectedId(drawingId);
    if (drawing) {
      setEditOptions({
        color: drawing.color,
        lineWidth: drawing.lineWidth,
        opacity: drawing.opacity,
        lineStyle: drawing.lineStyle,
        fillOpacity: drawing.fillOpacity,
        fibLevels: drawing.fibLevels,
      });
    }
  }, []);

  const deselectDrawing = useCallback(() => {
    selectedDrawingRef.current = null;
    setSelectedDrawing(null);
    primitiveRef.current?.setSelectedId(null);
  }, []);

  const deleteSelected = useCallback(() => {
    const sel = selectedDrawingRef.current;
    if (!sel) return;
    drawingsRef.current = drawingsRef.current.filter(d => d.id !== sel.id);
    primitiveRef.current?.setDrawings(drawingsRef.current);
    persistDrawings(currentDrawingKeyRef.current, drawingsRef.current);
    deselectDrawing();
  }, [deselectDrawing, persistDrawings]);

  /** Geçici kalem çizimini TEMP_DRAWING_MS sonunda kendiliğinden siler. */
  const scheduleTempRemoval = useCallback((drawingId: string) => {
    const timer = setTimeout(() => {
      tempTimersRef.current.delete(drawingId);
      drawingsRef.current = drawingsRef.current.filter(d => d.id !== drawingId);
      primitiveRef.current?.setDrawings(drawingsRef.current);
      if (selectedDrawingRef.current?.id === drawingId) deselectDrawing();
    }, TEMP_DRAWING_MS);
    tempTimersRef.current.set(drawingId, timer);
  }, [deselectDrawing]);

  /** Kalem darbesini sonlandırır: kalıcı modda kaydeder, geçici modda sayacı başlatır. */
  const finishFreehand = useCallback(() => {
    const points = freehandRef.current;
    freehandRef.current = null;
    freehandLastPxRef.current = null;
    primitiveRef.current?.setPreview(null);
    // Kalem basılıyken kapatılan kaydırma/yakınlaştırma geri açılır.
    chartRef.current?.applyOptions({ handleScroll: true, handleScale: true });

    const tool = activeToolRef.current;
    if (!points || points.length === 0 || !FREEHAND_TOOLS.has(tool)) return;

    const settings = toolSettingsRef.current[tool] || {
      color: DEFAULT_DRAWING_COLOR,
      lineWidth: DEFAULT_LINE_WIDTH,
      opacity: DEFAULT_OPACITY,
      lineStyle: DEFAULT_LINE_STYLE,
    };

    const drawing: Drawing = {
      id: generateDrawingId(),
      tool,
      points,
      color: settings.color,
      lineWidth: settings.lineWidth,
      opacity: settings.opacity,
      lineStyle: settings.lineStyle ?? DEFAULT_LINE_STYLE,
    };

    drawingsRef.current = [...drawingsRef.current, drawing];
    primitiveRef.current?.setDrawings(drawingsRef.current);

    if (TRANSIENT_TOOLS.has(tool)) {
      scheduleTempRemoval(drawing.id);
    } else {
      const [drawingProvider, drawingSymbol] = currentDrawingKeyRef.current.split(':');
      logDrawingUsage(tool, drawingSymbol, drawingProvider.toLowerCase());
      persistDrawingsRef.current?.(currentDrawingKeyRef.current, drawingsRef.current);
    }
    // Araç seçili kalır: kalemle arka arkaya çizim yapılabilsin.
  }, [scheduleTempRemoval]);
  finishFreehandRef.current = finishFreehand;

  useEffect(() => {
    const timers = tempTimersRef.current;
    return () => {
      timers.forEach(clearTimeout);
      timers.clear();
    };
  }, []);

  const updateSelectedOptions = useCallback((opts: DrawingEditOptions) => {
    setEditOptions(opts);
    const sel = selectedDrawingRef.current;
    if (sel) {
      sel.color = opts.color;
      sel.lineWidth = opts.lineWidth;
      sel.opacity = opts.opacity;
      sel.lineStyle = opts.lineStyle;
      sel.fillOpacity = opts.fillOpacity;
      sel.fibLevels = opts.fibLevels;
      drawingsRef.current = drawingsRef.current.map(d => d.id === sel.id ? sel : d);
      primitiveRef.current?.setDrawings(drawingsRef.current);
      persistDrawings(currentDrawingKeyRef.current, drawingsRef.current);

      chartSettingsApi.setDrawingDefault(sel.tool, opts);
    } else if (activeToolRef.current !== 'pointer') {
      chartSettingsApi.setDrawingDefault(activeToolRef.current, opts);
    }
  }, [chartSettingsApi, persistDrawings]);

  const applyDrag = useCallback((drawingId: string, handleIndex: number, newPoint: DrawingPoint): Drawing | null => {
    const drawing = drawingsRef.current.find(d => d.id === drawingId);
    if (!drawing) return null;

    if (drawing.tool === 'rectangle' || drawing.tool === 'ruler') {
      const oldTimeMin = Math.min(drawing.points[0].time, drawing.points[1].time);
      const oldTimeMax = Math.max(drawing.points[0].time, drawing.points[1].time);
      const oldPriceMin = Math.min(drawing.points[0].price, drawing.points[1].price);
      const oldPriceMax = Math.max(drawing.points[0].price, drawing.points[1].price);

      // p2: Yüksek Fiyat (Ekranın Üstü 't'), p1: Düşük Fiyat (Ekranın Altı 'b')
      let t1 = oldTimeMin, t2 = oldTimeMax, p1 = oldPriceMin, p2 = oldPriceMax;
      switch (RECT_HANDLE_LABELS[handleIndex]) {
        case 'tl': t1 = newPoint.time; p2 = newPoint.price; break;
        case 't':  p2 = newPoint.price; break;
        case 'tr': t2 = newPoint.time; p2 = newPoint.price; break;
        case 'r':  t2 = newPoint.time; break;
        case 'br': t2 = newPoint.time; p1 = newPoint.price; break;
        case 'b':  p1 = newPoint.price; break;
        case 'bl': t1 = newPoint.time; p1 = newPoint.price; break;
        case 'l':  t1 = newPoint.time; break;
      }

      if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
      if (p1 > p2) { const tmp = p1; p1 = p2; p2 = tmp; }

      return {
        ...drawing,
        points: [{ time: t1, price: p1 }, { time: t2, price: p2 }],
      };
    }

    if (drawing.tool === 'longPosition' || drawing.tool === 'shortPosition') {
      const tStart = drawing.points[0].time;
      const pEntry = drawing.points[0].price;
      const tEnd = drawing.points[1].time;
      const pTarget = drawing.points[1].price;
      const pStop = drawing.points.length >= 3 ? drawing.points[2].price : (pEntry - (pTarget - pEntry));

      let newEntry = pEntry;
      let newTarget = pTarget;
      let newStop = pStop;
      let newEnd = tEnd;

      switch (POSITION_HANDLE_LABELS[handleIndex]) {
        case 'target':
          newTarget = newPoint.price;
          break;
        case 'stop':
          newStop = newPoint.price;
          break;
        case 'entry': {
          const delta = newPoint.price - pEntry;
          newEntry = newPoint.price;
          newTarget = pTarget + delta;
          newStop = pStop + delta;
          break;
        }
        case 'right':
          newEnd = Math.max(tStart, newPoint.time);
          break;
      }

      return {
        ...drawing,
        points: [
          { time: tStart, price: newEntry },
          { time: newEnd, price: newTarget },
          { time: newEnd, price: newStop },
        ],
      };
    }

    if (drawing.tool === 'parallelChannel' && drawing.points.length >= 3) {
      // Kanal üç noktayla saklanır: taban çizginin iki ucu (p0, p1) ve ofset
      // çizginin sol ucu (p2). Ofset çizginin sağ ucu render'da p2 + (p1 - p0)
      // olarak türetildiği için iki çizgi tanım gereği paraleldir.
      //
      // Dört köşe de tek bir kurala uyar: sürüklenen köşe imlece gider, karşı
      // kenar sabit kalır ve kanal genişliği korunur — yani köşenin dikey eşi
      // (üst köşe sürükleniyorsa alttaki, alt köşe sürükleniyorsa üstteki) aynı
      // miktarda kayar. Kanalı genişletip daraltan tek hareket orta
      // tutamaçlardır.
      let p0 = drawing.points[0];
      let p1 = drawing.points[1];
      let p2 = drawing.points[2];
      // Kanal genişliği: ofset çizginin taban çizgiye olan fiyat farkı.
      // Köşe sürüklemelerinde sabit tutulur, bu yüzden mutasyondan önce alınır.
      const width = p2.price - p0.price;

      switch (CHANNEL_HANDLE_LABELS[handleIndex]) {
        case 'start':
          // Üst-sol köşe: sol kenarın tamamı imlece taşınır, sağ kenar sabit.
          p2 = { time: newPoint.time, price: newPoint.price + width };
          p0 = newPoint;
          break;
        case 'end':
          // Üst-sağ köşe: alt-sağ köşe p2 + (p1 - p0) ile türetildiği için
          // p1'i taşımak onu da aynı miktarda kaydırır; p2'ye dokunulmaz.
          p1 = newPoint;
          break;
        case 'offsetStart':
          // Alt-sol köşe: üst-sol köşenin aynadaki eşi. Alt-sol köşe doğrudan
          // p2 olduğu için imlece o gider, p0 genişlik kadar yukarıda kalır.
          p0 = { time: newPoint.time, price: newPoint.price - width };
          p2 = newPoint;
          break;
        case 'offsetEnd': {
          // Alt-sağ köşe: üst-sağ köşenin aynadaki eşi. Bu köşe p1'den
          // türetildiği için gerçekte taşınan nokta p1'dir — p2 + (p1 - p0)
          // ifadesi imlece eşitlenip p1 çözülür. Render bu köşeyi pixel
          // uzayında türetiyor (getChannelHandlePositions), zaman ekseni ise
          // hafta sonu/seans boşlukları yüzünden pixel'e doğrusal eşlenmiyor.
          // Bu yüzden çıkarımı zaman/fiyat yerine pixel uzayında yapıp sonucu
          // geri çeviriyoruz — aksi halde bu köşe sürüklenirken sıçrama olur.
          const primitive = primitiveRef.current;
          const p0px = primitive?.pointToPixel(p0.time, p0.price);
          const p2px = primitive?.pointToPixel(p2.time, p2.price);
          const newPx = primitive?.pointToPixel(newPoint.time, newPoint.price);
          const solved = p0px && p2px && newPx
            ? getPointFromPixel(newPx.x - p2px.x + p0px.x, newPx.y - p2px.y + p0px.y, false)
            : null;
          p1 = solved ?? {
            time: newPoint.time - p2.time + p0.time,
            price: newPoint.price - width,
          };
          break;
        }
        // Orta tutamaçlar: ilgili çizgiyi yalnızca dikey kaydırır (genişliği
        // değiştirir), zaman ekseninde hiç hareket etmezler.
        case 'baseMid': {
          const delta = newPoint.price - (p0.price + p1.price) / 2;
          p0 = { ...p0, price: p0.price + delta };
          p1 = { ...p1, price: p1.price + delta };
          break;
        }
        case 'offsetMid': {
          const currentMidPrice = p2.price + (p1.price - p0.price) / 2;
          p2 = { ...p2, price: p2.price + (newPoint.price - currentMidPrice) };
          break;
        }
      }

      return {
        ...drawing,
        points: [p0, p1, p2],
      };
    }

    const modified = { ...drawing, points: [...drawing.points] };
    modified.points[handleIndex] = newPoint;
    return modified;
  }, []);

  // Fonksiyon ref'lerini güncelle (global useEffect'ten erişim için)
  getPointFromPixelRef.current = getPointFromPixel;
  applyDragRef.current = applyDrag;

  useEffect(() => {
    if (!chartContainerRef.current) return;

    const chart = createChart(chartContainerRef.current, {
      layout: {
        background: { type: ColorType.Solid, color: '#090d16' },
        textColor: '#94a3b8',
        fontSize: 12,
        // Alt panellerin (RSI/MACD) sınırını fare ile sürükleyip yükseklik
        // ayarlanabilsin; varsayılan ayırıcı rengi arka planla neredeyse aynı
        // olduğu için görünmüyor ve tutulamıyordu.
        panes: {
          enableResize: true,
          separatorColor: '#334155',
          separatorHoverColor: 'rgba(100, 116, 139, 0.35)',
        },
      },
      grid: {
        vertLines: { color: '#1e293b' },
        horzLines: { color: '#1e293b' },
      },
      rightPriceScale: {
        borderColor: '#1e293b',
        autoScale: true,
        mode: logScale ? PriceScaleMode.Logarithmic : PriceScaleMode.Normal,
      },
      // Tüm fiyat eksenleri (ana grafik + RSI/MACD alt panelleri) elle
      // sürüklenerek yakınlaştırılıp uzaklaştırılabilsin (cetvel gibi).
      handleScale: {
        axisPressedMouseMove: { time: true, price: true },
        axisDoubleClickReset: { time: true, price: true },
        mouseWheel: true,
        pinch: true,
      },
      timeScale: {
        borderColor: '#1e293b',
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 25,
      },
      crosshair: {
        mode: CrosshairMode.Magnet,
        vertLine: {
          color: '#64748b',
          width: 1,
          style: 3,
          labelBackgroundColor: '#1e293b',
        },
        horzLine: {
          color: '#64748b',
          width: 1,
          style: 3,
          labelBackgroundColor: '#1e293b',
        },
      },
      width: chartContainerRef.current.clientWidth,
      height: chartContainerRef.current.clientHeight || 600,
    });

    // v5'te watermark bir chart secenegi degil, pane eklentisidir.
    createTextWatermark(chart.panes()[0], {
      horzAlign: 'center',
      vertAlign: 'center',
      lines: [{ text: 'Trading Research Platform', color: 'rgba(148, 163, 184, 0.05)', fontSize: 20 }],
    });

    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: '#10b981',
      downColor: '#ef4444',
      borderVisible: false,
      wickUpColor: '#10b981',
      wickDownColor: '#ef4444',
      visible: chartType === 'candlestick',
    });

    const mainLineSeries = chart.addSeries(LineSeries, {
      color: '#ffffff',
      lineWidth: 2,
      crosshairMarkerVisible: true,
      visible: chartType === 'line',
    });
    mainLineSeriesRef.current = mainLineSeries;

    const volumeSeries = chart.addSeries(HistogramSeries, {
      color: '#2563eb',
      priceFormat: { type: 'volume' },
      priceScaleId: 'volume_overlay',
    });

    try {
      chart.priceScale('volume_overlay').applyOptions({
        scaleMargins: { top: 0.75, bottom: 0 },
      });
    } catch (e) {
      console.warn('Volume price scale options error:', e);
    }

    const primitive = new DrawingsPrimitive();
    candleSeries.attachPrimitive(primitive);
    primitive.setCandles(fullDataRef.current || data);
    primitiveRef.current = primitive;

    // Bu paritenin daha önce kaydedilmiş çizimlerini yükle (localStorage'dan
    // anlık, sunucudan syncFromServer tamamlandığında aşağıdaki
    // drawingsVersion efektiyle güncellenir).
    const initialDrawings = chartSettingsApiRef.current.getState().drawings[currentDrawingKeyRef.current] || [];
    drawingsRef.current = initialDrawings;
    primitive.setDrawings(initialDrawings);

    chart.subscribeClick((param) => {
      if (!param.point) return;

      // Handle Replay candle cutoff selection click
      if (isSelectingCutoffRef.current) {
        const logical = chart.timeScale().coordinateToLogical(param.point.x);
        if (logical !== null) {
          let barIdx = Math.round(logical);
          const total = fullDataRef.current.length;
          if (total > 0) {
            if (barIdx < 0) barIdx = 0;
            if (barIdx >= total) barIdx = total - 1;

            replayStore.setState({
              cutoffIndex: barIdx,
              currentIndex: barIdx,
              // Kesim noktasının ZAMANI da yazılmalı: zaman dilimi değişiminde
              // konum bu zaman damgasından geri kurulur. Yazılmadığında replay
              // aktive edilirken konan "son mum" damgası geçerli kalıyor ve
              // interval değiştirir değiştirmez grafik güncele dönüyordu.
              targetTimestamp: fullDataRef.current[barIdx]?.time ?? null,
              isSelectingCutoff: false,
              isPlaying: false,
            });
            return;
          }
        }
      }

      // Her tıklamada mevcut cetvel temizlenir (geçici ölçüm aracı)
      if (drawingsRef.current.some(d => d.tool === 'ruler')) {
        drawingsRef.current = drawingsRef.current.filter(d => d.tool !== 'ruler');
        primitive.setDrawings(drawingsRef.current);
        primitive.setPreview(null);
      }

      if (activeToolRef.current === 'pointer') {
        // Sürükleme yapılmışsa tıklama işlemini pas geç
        if (isDraggingDrawingRef.current) {
          isDraggingDrawingRef.current = false;
          return;
        }

        const hitId = param.hoveredObjectId as string | undefined;
        if (hitId && hitId.length > 2) {
          if (hitId.startsWith('h:')) {
            const rest = hitId.substring(2);
            const sep = rest.lastIndexOf(':');
            const drawingId = sep >= 0 ? rest.substring(0, sep) : rest;
            selectDrawing(drawingId);
          } else {
            selectDrawing(hitId.substring(2));
          }
        } else {
          dragStateRef.current = null;
          deselectDrawing();
        }
        return;
      }

      const tool = activeToolRef.current;
      // Kalem tıklamayla değil sürüklemeyle çizilir (bkz. handleChartMouseDown);
      // tıklama sayacına girerse noktalar hiç tamamlanmadan birikir.
      if (FREEHAND_TOOLS.has(tool)) return;

      const config = TOOL_CONFIG[tool];
      if (!config) return;

      const point = getPointFromPixel(param.point.x, param.point.y, snapEnabledRef.current || ctrlPressedRef.current);
      if (!point) return;

      const newPoints = [...currentPointsRef.current, point];
      currentPointsRef.current = newPoints;

      if (newPoints.length === config.pointsNeeded) {
        const settings = toolSettingsRef.current[tool] || {
          color: DEFAULT_DRAWING_COLOR,
          lineWidth: DEFAULT_LINE_WIDTH,
          opacity: DEFAULT_OPACITY,
          lineStyle: DEFAULT_LINE_STYLE,
        };

        let finalPoints = newPoints;
        if (tool === 'longPosition') {
          const t0 = newPoints[0].time;
          const pEntry = newPoints[0].price;
          const t1 = newPoints[1].time;
          const diff = Math.max(pEntry * 0.03, Math.abs(newPoints[1].price - pEntry));
          const pTarget = pEntry + diff; // Buy/Long: Target Her Zaman Girişin Üstünde (pTarget > pEntry)
          const pStop = pEntry - (diff / 2); // Buy/Long: Stop Loss Her Zaman Girişin Altında (1:2 R:R)
          finalPoints = [
            { time: t0, price: pEntry },
            { time: t1, price: pTarget },
            { time: t1, price: pStop },
          ];
        } else if (tool === 'shortPosition') {
          const t0 = newPoints[0].time;
          const pEntry = newPoints[0].price;
          const t1 = newPoints[1].time;
          const diff = Math.max(pEntry * 0.03, Math.abs(pEntry - newPoints[1].price));
          const pTarget = pEntry - diff; // Sell/Short: Target Her Zaman Girişin Altında (pTarget < pEntry)
          const pStop = pEntry + (diff / 2); // Sell/Short: Stop Loss Her Zaman Girişin Üstünde (1:2 R:R)
          finalPoints = [
            { time: t0, price: pEntry },
            { time: t1, price: pTarget },
            { time: t1, price: pStop },
          ];
        } else if (tool === 'parallelChannel') {
          // Üçüncü tıklama yalnızca dikey ofseti belirler; ofset çizgi taban
          // çizgiyle aynı zaman aralığını kapsasın diye zamanı p0'a sabitlenir.
          finalPoints = [
            newPoints[0],
            newPoints[1],
            { time: newPoints[0].time, price: newPoints[2].price },
          ];
        }

        const drawing: Drawing = {
          id: generateDrawingId(),
          tool,
          points: finalPoints,
          color: settings.color,
          lineWidth: settings.lineWidth,
          opacity: settings.opacity,
          lineStyle: settings.lineStyle ?? DEFAULT_LINE_STYLE,
          fillOpacity: settings.fillOpacity ?? 0.18,
          // Her Fibonacci çizimi kendi seviye setini taşır; sonradan aracın
          // varsayılanı değişse bile eski çizimler olduğu gibi kalır.
          fibLevels: settings.fibLevels?.map((l) => ({ ...l })),
        };

        // Çizim tamamlandı: yarı saydam önizleme ("hayalet") her araçta
        // hemen temizlenmeli, yoksa kalıcı çizimin üzerinde durmaya devam
        // edip ancak bir sonraki çizimde siliniyor.
        primitive.setPreview(null);

        if (!TRANSIENT_TOOLS.has(tool)) {
          // Cetvel geçici bir ölçüm aracı olduğu için istatistiklere dahil edilmez.
          const [drawingProvider, drawingSymbol] = currentDrawingKeyRef.current.split(':');
          logDrawingUsage(tool, drawingSymbol, drawingProvider.toLowerCase());
        }
        drawingsRef.current = [...drawingsRef.current, drawing];
        primitive.setDrawings(drawingsRef.current);
        if (!TRANSIENT_TOOLS.has(tool)) {
          persistDrawingsRef.current?.(currentDrawingKeyRef.current, drawingsRef.current);
        }
        currentPointsRef.current = [];
        activeToolRef.current = 'pointer';
        setActiveTool('pointer');
      }
    });

    chart.timeScale().subscribeVisibleLogicalRangeChange(() => {
      updateAlarmOverlaysRef.current?.();
      drawCompareSeriesRef.current?.();
    });

    chart.subscribeCrosshairMove((param) => {
      updateAlarmOverlaysRef.current?.();
      // Crosshair Y'si yalnızca alarm çizgilerinin "yakınlık" vurgusunda
      // kullanılıyor. Eskiden alarm olmasa da her fare hareketinde (ve
      // replay'de her seri güncellemesinde — kütüphane crosshair'i o an
      // yeniden hesaplıyor) durum güncelleniyor, 3.700 satırlık bu bileşen
      // baştan render ediliyordu; hızlı replay adımlarında React "Maximum
      // update depth exceeded" uyarısı veriyordu.
      const nextCrosshairY = param.point ? param.point.y : null;
      if (
        (nextCrosshairY === null || alarmOverlaysRef.current.length > 0) &&
        crosshairYStateRef.current !== nextCrosshairY
      ) {
        crosshairYStateRef.current = nextCrosshairY;
        setCurrentCrosshairY(nextCrosshairY);
      }

      if (isHoveringPlusButtonRef.current) {
        return;
      }

      if (param.point && candleSeriesRef.current) {
        const y = param.point.y;
        const price = candleSeriesRef.current.coordinateToPrice(y);
        if (price !== null && !isNaN(price)) {
          currentCrosshairYRef.current = y;
          currentCrosshairPriceRef.current = price;
          if (plusButtonRef.current) {
            plusButtonRef.current.style.top = `${y - 12 + (chartOffsetRef.current?.top ?? 0)}px`;
            if (!plusMenuRef.current) {
              plusButtonRef.current.style.display = 'flex';
            }
          }
        } else {
          if (plusButtonRef.current && !plusMenuRef.current) plusButtonRef.current.style.display = 'none';
        }
      } else {
        if (plusButtonRef.current && !plusMenuRef.current) plusButtonRef.current.style.display = 'none';
      }

      if (!param.point) return;

      if (activeToolRef.current === 'pointer') {
        const hitId = param.hoveredObjectId as string | undefined;
        hoveredObjectIdRef.current = hitId || null; // her zaman güncelle
        let hoveredId: string | null = null;
        if (hitId && hitId.length > 2) {
          hoveredId = hitId.substring(2);
        }
        primitive.setHoveredId(hoveredId);
        return;
      }

      const config = TOOL_CONFIG[activeToolRef.current];
      if (!config || currentPointsRef.current.length === 0) return;
      if (currentPointsRef.current.length >= config.pointsNeeded) return;

      const point = getPointFromPixel(param.point.x, param.point.y, snapEnabledRef.current || ctrlPressedRef.current);
      if (!point) return;

      let previewPoints = [...currentPointsRef.current, point];
      if (activeToolRef.current === 'longPosition' || activeToolRef.current === 'shortPosition') {
        const pEntry = currentPointsRef.current[0].price;
        const t0 = currentPointsRef.current[0].time;
        const t1 = point.time;
        let pTarget: number, pStop: number;

        if (activeToolRef.current === 'longPosition') {
          const diff = Math.max(pEntry * 0.03, Math.abs(point.price - pEntry));
          pTarget = pEntry + diff;
          pStop = pEntry - (diff / 2);
        } else {
          const diff = Math.max(pEntry * 0.03, Math.abs(pEntry - point.price));
          pTarget = pEntry - diff;
          pStop = pEntry + (diff / 2);
        }

        previewPoints = [
          { time: t0, price: pEntry },
          { time: t1, price: pTarget },
          { time: t1, price: pStop },
        ];
      } else if (activeToolRef.current === 'parallelChannel' && currentPointsRef.current.length === 2) {
        // Ofset aşamasının önizlemesi: fare yalnızca dikey ofseti belirler.
        previewPoints = [
          currentPointsRef.current[0],
          currentPointsRef.current[1],
          { time: currentPointsRef.current[0].time, price: point.price },
        ];
      }

      const settings = toolSettingsRef.current[activeToolRef.current];
      primitive.setPreview({
        id: 'preview',
        tool: activeToolRef.current,
        points: previewPoints,
        color: settings ? settings.color : 'rgba(59, 130, 246, 0.5)',
        lineWidth: settings ? settings.lineWidth : DEFAULT_LINE_WIDTH,
        opacity: settings ? settings.opacity : DEFAULT_OPACITY,
        // Fibonacci'de seviyeler çizim bitmeden de görünmeli, yoksa ikinci
        // tıklamaya kadar yalnızca boş bir çizgi görünür.
        fibLevels: settings?.fibLevels,
      });
    });

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (width > 0 && height > 0) {
          chart.resize(width, height);
        }
      }
    });

    if (chartContainerRef.current) {
      resizeObserver.observe(chartContainerRef.current);
    }

    // Grafik container'ına mousedown ekle: cetvel temizleme ve handle tutup sürükleme başlatma
    const handleChartMouseDown = (e: MouseEvent) => {
      // Sol tık kontrolü
      if (e.button !== 0) return;

      if (drawingsRef.current.some(d => d.tool === 'ruler')) {
        drawingsRef.current = drawingsRef.current.filter(d => d.tool !== 'ruler');
        primitive.setDrawings(drawingsRef.current);
        primitive.setPreview(null);
      }

      // Kalem: tıklamayla değil, basılı tutup sürükleyerek çizilir. Grafiğin
      // kendi kaydırması bu sırada kapatılır, aksi halde çizim yerine grafik
      // kayar.
      if (FREEHAND_TOOLS.has(activeToolRef.current) && chartContainerRef.current) {
        const rect = chartContainerRef.current.getBoundingClientRect();
        const px = e.clientX - rect.left;
        const py = e.clientY - rect.top;
        const point = getPointFromPixelRef.current?.(px, py, false);
        if (point) {
          freehandRef.current = [point];
          freehandLastPxRef.current = { x: px, y: py };
          chartRef.current?.applyOptions({ handleScroll: false, handleScale: false });
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }

      // Pointer modundaysak ve imleç bir çizim/tutamaç üzerindeyse sürüklemeyi (drag) başlat
      if (activeToolRef.current === 'pointer' && hoveredObjectIdRef.current) {
        const hitId = hoveredObjectIdRef.current;
        if (hitId.startsWith('h:')) {
          const rest = hitId.substring(2);
          const sep = rest.lastIndexOf(':');
          const drawingId = sep >= 0 ? rest.substring(0, sep) : rest;
          const handleIndex = sep >= 0 ? parseInt(rest.substring(sep + 1), 10) : -1;
          
          if (handleIndex >= 0) {
            selectDrawing(drawingId);
            dragStateRef.current = { drawingId, handleIndex };
            isDraggingDrawingRef.current = false; // henüz hareket etmedi
            
            // Grafiğin sağa-sola kaymasını (panning) engelle
            chartRef.current?.applyOptions({
              handleScroll: false,
              handleScale: false,
            });
            e.preventDefault();
            e.stopPropagation();
          }
        }
      }
    };
    chartContainerRef.current?.addEventListener('mousedown', handleChartMouseDown, true);

    // Sağ tıkla çizim aletinden imlece dön
    const handleChartContextMenu = (e: MouseEvent) => {
      if (activeToolRef.current !== 'pointer') {
        e.preventDefault();
        cancelDrawing();
        changeTool('pointer');
      }
    };
    chartContainerRef.current?.addEventListener('contextmenu', handleChartContextMenu);

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (freehandRef.current) {
          abortFreehand();
        } else if (dragStateRef.current) {
          dragStateRef.current = null;
          primitive.setPreview(null);
        } else if (activeToolRef.current !== 'pointer') {
          cancelDrawing();
          changeTool('pointer');
        } else {
          deselectDrawing();
          if (drawingsRef.current.some(d => d.tool === 'ruler')) {
            drawingsRef.current = drawingsRef.current.filter(d => d.tool !== 'ruler');
            primitive.setDrawings(drawingsRef.current);
          }
        }
      }
      if (e.key === 'Delete' && selectedDrawingRef.current) {
        deleteSelected();
      }
      if (e.altKey && (e.key === 'a' || e.key === 'A')) {
        e.preventDefault();
        const currentPrice = currentCrosshairPriceRef.current ?? (fullDataRef.current.length > 0 ? fullDataRef.current[fullDataRef.current.length - 1].close : 0);
        if (currentPrice > 0) {
          const targetPrice = Number(currentPrice.toFixed(2));
          const lastPrice = fullDataRef.current.length > 0 ? fullDataRef.current[fullDataRef.current.length - 1].close : targetPrice;
          const condition = targetPrice >= lastPrice ? 'rises_above' : 'falls_below';
          alertStore.createAlert({
            symbol,
            provider,
            target_type: 'price',
            condition,
            threshold_value: targetPrice,
          }).catch(() => {
            // Misafirde reddedilir ve uyarı şeridi açılır; başka hata
            // createAlert içinde zaten loglanıyor.
          });
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);

    chartRef.current = chart;
    candleSeriesRef.current = candleSeries;
    volumeSeriesRef.current = volumeSeries;

    return () => {
      resizeObserver.disconnect();
      window.removeEventListener('keydown', handleKeyDown);
      chartContainerRef.current?.removeEventListener('mousedown', handleChartMouseDown, true);
      chartContainerRef.current?.removeEventListener('contextmenu', handleChartContextMenu);

      // Seri referanslarını temizle
      ema20Ref.current = null;
      ema50Ref.current = null;
      ema100Ref.current = null;
      ema200Ref.current = null;
      rsiRef.current = null;
      macdLineRef.current = null;
      macdSignalRef.current = null;
      macdHistRef.current = null;
      bbUpperRef.current = null;
      bbMiddleRef.current = null;
      bbLowerRef.current = null;

      chart.remove();
      chartRef.current = null;
      candleSeriesRef.current = null;
      volumeSeriesRef.current = null;
      primitiveRef.current = null;
      // Grafikle birlikte kıyaslama serileri de gitti; harita boşaltılmazsa
      // yeni grafikte ölü seri referansları kullanılmaya çalışılır.
      compareSeriesRef.current.clear();
    };
  }, []);

  // Sembol veya sağlayıcı değiştiğinde: aktif paritenin çizimlerini kaydet,
  // devam eden çizimi/seçimi iptal et, yeni paritenin (varsa) kayıtlı
  // çizimlerini yükle. Grafik bileşeni sembol değişince yeniden mount olmadığı
  // için bu adım olmadan çizimler tüm paritelerde ortak görünürdü.
  useEffect(() => {
    const newKey = `${provider}:${symbol}`.toUpperCase();
    const prevKey = currentDrawingKeyRef.current;
    if (newKey === prevKey) return;

    persistDrawings(prevKey, drawingsRef.current);

    currentPointsRef.current = [];
    selectedDrawingRef.current = null;
    setSelectedDrawing(null);
    primitiveRef.current?.setPreview(null);
    primitiveRef.current?.setSelectedId(null);

    const nextDrawings = chartSettingsApi.getState().drawings[newKey] || [];
    drawingsRef.current = nextDrawings;
    primitiveRef.current?.setDrawings(nextDrawings);

    currentDrawingKeyRef.current = newKey;
  }, [symbol, provider, chartSettingsApi, persistDrawings]);

  // Sunucudan gelen çizimler (bkz. syncFromServer) yalnızca aktif paritenin
  // grafiğe zaten uygulanmış hâliyle senkron değilse imperatif olarak
  // uygulanır. drawingsVersion yalnızca gerçek sunucu verisiyle arttığı için
  // yerel düzenlemeler bu efekti tetiklemez.
  useEffect(() => {
    if (!primitiveRef.current) return;
    if (dragStateRef.current || currentPointsRef.current.length > 0) return;
    const persisted = chartSettingsApi.getState().drawings[currentDrawingKeyRef.current] || [];
    drawingsRef.current = persisted;
    primitiveRef.current.setDrawings(persisted);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chartSettings.drawingsVersion]);

  useEffect(() => {
    if (!chartRef.current) return;
    chartRef.current.applyOptions({
      rightPriceScale: {
        mode: logScale ? PriceScaleMode.Logarithmic : PriceScaleMode.Normal,
      },
    });
  }, [logScale]);

  useEffect(() => {
    if (!chartRef.current) return;
    const isMagnet = snapEnabled || ctrlPressed;
    chartRef.current.applyOptions({
      crosshair: {
        mode: isMagnet ? CrosshairMode.Magnet : CrosshairMode.Normal,
      },
    });
  }, [snapEnabled, ctrlPressed]);

  useEffect(() => {
    if (candleSeriesRef.current) {
      candleSeriesRef.current.applyOptions({ visible: chartType === 'candlestick' });
    }
    if (mainLineSeriesRef.current) {
      mainLineSeriesRef.current.applyOptions({ visible: chartType === 'line' });
    }
  }, [chartType]);

  useEffect(() => {
    if (!candleSeriesRef.current || !volumeSeriesRef.current || !chartRef.current) return;

    if (visibleData && visibleData.length > 0) {
      // Çakışan zaman damgaları temizlenmiş görünen önek (tam veride bir kez
      // hesaplandı, bkz. `chartSeriesData`).
      const uniqueCount = chartSeriesData.keptAt[visibleCount];
      const uniqueData = chartSeriesData.unique.slice(0, uniqueCount);

      const chart = chartRef.current;
      const currentRange = chart ? chart.timeScale().getVisibleLogicalRange() : null;
      const prevLen = prevVisibleLengthRef.current;
      const currentLen = uniqueData.length;
      const prevBounds = prevDataBoundsRef.current;
      const newFirstTime = uniqueData[0].time as number;
      const newLastTime = uniqueData[uniqueData.length - 1].time as number;
      // Arkaplanda geçmişe dönük veri eklendiğinde (prepend) son mum aynı kalır,
      // sadece ilk mum daha eskiye gider — sembol/interval değişiminde veya replay
      // adımında ise son mumun zamanı da değişir, bu yüzden bu iki durumla
      // karışmaz.
      const isBackgroundPrepend =
        !!prevBounds &&
        prevLen > 0 &&
        newLastTime === prevBounds.lastTime &&
        newFirstTime < prevBounds.firstTime;
      const savedTimeRange = isBackgroundPrepend && chart ? chart.timeScale().getVisibleRange() : null;
      prevVisibleLengthRef.current = currentLen;
      prevDataBoundsRef.current = { firstTime: newFirstTime, lastTime: newLastTime };

      // Replay'de tek mum ilerlendiğinde yalnızca son mum `update` edilir;
      // diğer durumlarda (sembol/dilim değişimi, geri sarma) tam `setData`.
      const identity = <T,>(p: T) => p;
      seriesFeeder.feed(candleSeriesRef.current, chartSeriesData.candles, uniqueCount, identity);
      seriesFeeder.feed(volumeSeriesRef.current, chartSeriesData.volumes, uniqueCount, identity);
      primitiveRef.current?.setCandles(uniqueData);
      seriesCandlesRef.current = uniqueData;

      if (mainLineSeriesRef.current) {
        seriesFeeder.feed(mainLineSeriesRef.current, chartSeriesData.lines, uniqueCount, identity);
      }

      // Re-apply strategy markers after series setData
      applyStrategyMarkers();

      
      if (chart) {
        if (isBackgroundPrepend) {
          // Arkaplanda daha eski veri eklendi: kullanıcının baktığı zaman aralığını
          // aynen koru (index'ler kaydığı için logical range değil, zaman bazlı
          // aralık kullanılır) — sıçrama/kayma yaşanmaz.
          if (savedTimeRange) {
            chart.timeScale().setVisibleRange(savedTimeRange);
          }
        } else if (replayState.isReplayActive && currentRange && prevLen > 0 && currentLen === prevLen + 1) {
          // Replay sırasında yeni mum eklendiğinde ve ekran sağ kenarda ise pürüzsüz 1 birim sağa kaydır
          if (currentRange.to >= prevLen - 3) {
            chart.timeScale().setVisibleLogicalRange({
              from: (currentRange.from + 1) as Logical,
              to: (currentRange.to + 1) as Logical,
            });
          }
        } else if (!currentRange || Math.abs(currentLen - prevLen) > 3) {
          // Sembol değişimi, ilk yükleme veya kesim seçimi yapıldığında görünüm eksenini hizala
          chart.priceScale('right').applyOptions({ autoScale: true });
          chart.timeScale().setVisibleLogicalRange({
            from: Math.max(0, currentLen - 150) as Logical,
            to: (currentLen + 5) as Logical,
          });
        }
      }
    } else {
      seriesFeeder.forget(candleSeriesRef.current);
      seriesFeeder.forget(volumeSeriesRef.current);
      candleSeriesRef.current.setData([]);
      volumeSeriesRef.current.setData([]);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleData, replayState.isReplayActive, chartSeriesData]);

  // ─── Kıyaslama Serileri ────────────────────────────────────────────────────
  //
  // Kıyaslanan sembol ana grafiğin fiyat ekseninde, ekranda O AN görünen ilk
  // muma ORANLANARAK çizilir: değer = anaSembolünGörünenİlkKapanışı × (kıyas / kıyasınGörünenİlkKapanışı).
  // Böylece 4.300 dolarlık altınla 65.000 dolarlık bitcoin aynı grafikte
  // yüzdesel olarak karşılaştırılabilir ve ana fiyat ekseni bozulmaz. Kullanıcı
  // grafiği kaydırdıkça/yakınlaştırdıkça taban da güncellenir (bkz. aşağıdaki
  // subscribeVisibleLogicalRangeChange çağrısı).

  const compareIdsKey = compareState.items.map((i) => i.id).join(',');
  // Efekti TETİKLEYEN anahtar: ana grafiğin yüklü aralığı değiştiğinde kapsama
  // yeniden kontrol edilsin diye. Önbelleğin kendisi artık bu anahtara göre
  // DEĞİL, `item.id` + kapsanan aralığa göre tutuluyor (bkz. compareCandlesRef
  // yorumu) — burada yalnızca "bir şey değişti, bak" sinyali.
  const compareRangeKey =
    data.length > 0 ? `${timeframe}|${data[0].time}|${data[data.length - 1].time}` : '';

  // 1) Veri çekme — ana grafiğin YÜKLÜ aralığı zaten kapsanmıyorsa tamamlar.
  //
  // İki değişiklik: (a) kıyas sembolleri PARALEL çekiliyor (eskiden sıralıydı;
  // N sembolde en yavaşı diğer N-1'i de bekletiyordu), (b) yalnızca EKSİK kısım
  // istenip mevcut mumlarla birleştiriliyor (eskiden aralık bir piksel kayınca
  // bile TÜM semboller sıfırdan indiriliyordu — arkaplan geçmiş derinleştirmesi
  // bunu her ~1,2 sn'de tetikliyordu ve prod'da aynı sembole art arda tam
  // geçmiş isteği gitmesine, süresinin de Yahoo'nun IP'yi throttle'a almasıyla
  // katlanarak artmasına yol açıyordu).
  useEffect(() => {
    // Kaldırılan kıyas sembollerinin önbelleği temizlenir — aksi halde oturum
    // uzadıkça kullanılmayan mum dizileri bellekte birikir.
    const activeIds = new Set(compareState.items.map((i) => i.id));
    for (const id of compareCandlesRef.current.keys()) {
      if (!activeIds.has(id)) compareCandlesRef.current.delete(id);
    }

    if (data.length === 0 || compareState.items.length === 0) return;

    let cancelled = false;
    const controller = new AbortController();

    // Backend tarihleri saat dilimsiz (naive) karşılaştırır; mum zaman damgaları
    // da UTC saniye olarak geldiği için UTC biçimi doğru gidiş-dönüşü verir.
    const toApiDate = (unixSeconds: number) =>
      new Date(unixSeconds * 1000).toISOString().slice(0, 19).replace('T', ' ');

    const neededStart = data[0].time;
    // Son mum da kapsansın diye bitiş bir gün ileri alınır.
    const neededEnd = data[data.length - 1].time + 86400;

    /** İki mum dizisini zaman damgasına göre birleştirir; çakışanlarda yeni veri kazanır. */
    const mergeCandles = (existing: MarketCandle[], fresh: MarketCandle[]): MarketCandle[] => {
      const byTime = new Map(existing.map((c) => [c.time, c]));
      for (const candle of fresh) byTime.set(candle.time, candle);
      return Array.from(byTime.values()).sort((a, b) => a.time - b.time);
    };

    const fetchOne = async (item: (typeof compareState.items)[number]) => {
      const entry = compareCandlesRef.current.get(item.id);
      // Zaman dilimi değiştiyse önceki mumlar yanlış çözünürlükte; kapsama
      // sayılmaz, sıfırdan indirilir (aşağıda fetchStart/fetchEnd bunu yansıtır).
      const sameTimeframe = entry?.timeframe === timeframe;

      if (sameTimeframe && entry.coveredStart <= neededStart && entry.coveredEnd >= neededEnd) {
        return; // Zaten kapsanıyor — hiç istek atılmaz.
      }

      // İstenen aralık, varsa mevcut kapsamla BİRLEŞTİRİLİR: tek istekte hem
      // eksik hem elde olan indirilmez, yalnızca ihtiyaç duyulan birleşim.
      const fetchStart = sameTimeframe ? Math.min(entry.coveredStart, neededStart) : neededStart;
      const fetchEnd = sameTimeframe ? Math.max(entry.coveredEnd, neededEnd) : neededEnd;

      setCompareLoadingIds((prev) => (prev.includes(item.id) ? prev : [...prev, item.id]));
      try {
        const candles = await getRange({
          provider: item.provider,
          symbol: item.symbol,
          timeframe,
          start: toApiDate(fetchStart),
          end: toApiDate(fetchEnd),
          signal: controller.signal,
        });
        if (cancelled) return;
        const merged = sameTimeframe ? mergeCandles(entry.candles, candles) : candles;
        compareCandlesRef.current.set(item.id, {
          candles: merged,
          timeframe,
          coveredStart: fetchStart,
          coveredEnd: fetchEnd,
        });
        setCompareDataVersion((v) => v + 1);
      } catch (e) {
        // İptal edilen istekler normaldir (sembol/aralık değişti). Kalıcı bir
        // hata ise ÖNBELLEKTEKİ (varsa) veriyle çizim sürer; kullanıcı
        // lejanttan kaldırabilir. Eski veriyi silmiyoruz — geçici bir hata
        // yüzünden zaten gösterilen bir çizgiyi kaybettirmek yanlış olurdu.
        if (!cancelled) console.warn('Kıyaslama verisi alınamadı:', item.id, e);
      } finally {
        if (!cancelled) setCompareLoadingIds((prev) => prev.filter((id) => id !== item.id));
      }
    };

    void Promise.allSettled(compareState.items.map(fetchOne));

    return () => {
      cancelled = true;
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [compareIdsKey, compareRangeKey]);

  // 2) Çizim — seri oluşturma/kaldırma ve veriyi ana zaman eksenine oturtma.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;

    // Kıyaslamadan çıkarılan semboller grafikten de silinir.
    const activeIds = new Set(compareState.items.map((i) => i.id));
    compareSeriesRef.current.forEach((series, id) => {
      if (activeIds.has(id)) return;
      try {
        chart.removeSeries(series);
      } catch (err) {
        console.warn('Kıyaslama serisi kaldırılamadı:', err);
      }
      compareSeriesRef.current.delete(id);
    });

    const redraw = () => {
      if (!visibleData || visibleData.length === 0) return;

      // Kıyas çizgisinin başlangıcı grafikte O AN görünen ilk muma eşlenir
      // (sabit olarak yüklü verinin en başı değil): kullanıcı kaydırdıkça/
      // yakınlaştırdıkça taban da güncellenir ve performans karşılaştırması
      // ekrandaki güncel görünüme göre yeniden hesaplanır.
      const logicalRange = chart.timeScale().getVisibleLogicalRange();
      const startIndex = logicalRange
        ? Math.min(Math.max(Math.ceil(logicalRange.from), 0), visibleData.length - 1)
        : 0;
      const mainBase = visibleData[startIndex].close;
      const stats: Record<string, number> = {};

      compareState.items.forEach((item) => {
        let series = compareSeriesRef.current.get(item.id);
        if (!series) {
          series = chart.addSeries(LineSeries, {
            color: item.color,
            lineWidth: item.lineWidth as LineWidth,
            // Değerler oranlanmış olduğu için eksende fiyat etiketi gösterilmez;
            // gerçek değişim lejantta yüzde olarak yazar.
            lastValueVisible: false,
            priceLineVisible: false,
            crosshairMarkerVisible: false,
          });
          compareSeriesRef.current.set(item.id, series);
        }
        series.applyOptions({ color: item.color, lineWidth: item.lineWidth as LineWidth, visible: item.visible });

        // Zaman dilimi uyuşmuyorsa (henüz yeni dilim için indirilmediyse)
        // eski çözünürlükteki mumlar çizilmez — kısa bir an boş kalıp yeni
        // veri gelince dolar, yanlış ölçekte bir çizgi görünmesindense.
        const cached = compareCandlesRef.current.get(item.id);
        const raw = cached?.timeframe === timeframe ? cached.candles : undefined;
        if (!raw || raw.length === 0) {
          series.setData([]);
          return;
        }

        // Her ana mum için kıyas sembolünün O ANA KADARKİ son kapanışı alınır.
        // İleriye bakılmaz (RULES.md §19–23): replay'de kıyas çizgisi de
        // oynatma konumunda durur. Görünür pencerenin öncesi çizilmez.
        const points: Array<{ time: Time; value: number }> = [];
        let j = 0;
        let last: number | null = null;
        let base: number | null = null;

        for (let idx = startIndex; idx < visibleData.length; idx++) {
          const bar = visibleData[idx];
          while (j < raw.length && raw[j].time <= bar.time) {
            last = raw[j].close;
            j++;
          }
          if (last === null) continue;
          if (base === null) base = last;
          points.push({ time: bar.time as Time, value: mainBase * (last / base) });
        }

        series.setData(points);
        if (points.length > 0) {
          stats[item.id] = (points[points.length - 1].value / mainBase - 1) * 100;
        }
      });

      // Değişmediyse önceki nesne korunur. Bu efekt replay'in her adımında
      // çalışıyor; kıyaslama sembolü yokken bile her seferinde yeni bir `{}`
      // vermek bileşeni bir kez daha render ettiriyor ve art arda adımlarda
      // React'in "Maximum update depth exceeded" uyarısını tetikliyordu.
      if (!sameNumberRecord(compareStatsRef.current, stats)) {
        compareStatsRef.current = stats;
        setCompareStats(stats);
      }
    };

    redraw();
    drawCompareSeriesRef.current = redraw;
  }, [compareState.items, visibleData, compareDataVersion, compareRangeKey]);

  // Göstergeler TAM veri üzerinde, veri ya da ayar değiştiğinde BİR KEZ
  // hesaplanır. Eskiden her replay adımında görünen önek üzerinde baştan
  // hesaplanıyor (lejant için bir kez daha) ve bütün seriler setData ile
  // yeniden kuruluyordu. Göstergeler nedensel olduğu için (i. değer yalnızca
  // 0..i mumlarına bağlı) tam sonucun öneki, önek üzerindeki hesapla BİREBİR
  // aynıdır; gelecek mumlar görünen hiçbir noktayı etkilemez (bkz.
  // `causalPrefixCount`). Gizli (göz simgesi) göstergeler de hesaplanır —
  // eskiden de öyleydi, seri yalnızca görünmez yapılıyor.
  const fullIndicators = useMemo(() => ({
    ema20: indicators.ema20 ? calculateEMA(data, indicatorSettings.ema20.period) : null,
    ema50: indicators.ema50 ? calculateEMA(data, indicatorSettings.ema50.period) : null,
    ema100: indicators.ema100 ? calculateEMA(data, indicatorSettings.ema100.period) : null,
    ema200: indicators.ema200 ? calculateEMA(data, indicatorSettings.ema200.period) : null,
    rsi: indicators.rsi ? calculateRSI(data, indicatorSettings.rsi.period) : null,
    macd: indicators.macd
      ? calculateMACD(data, indicatorSettings.macd.fastPeriod, indicatorSettings.macd.slowPeriod, indicatorSettings.macd.signalPeriod)
      : null,
    bb: indicators.bb ? calculateBollingerBands(data, indicatorSettings.bb.period, indicatorSettings.bb.stdDev) : null,
  }), [data, indicators, indicatorSettings]);

  /** Tam gösterge sonucunun görünen öneke düşen eleman sayısı. */
  const prefixCount = (fullLength: number, warmup: number) =>
    causalPrefixCount(fullLength, data.length, visibleCount, warmup);

  // Gösterge Hesaplamaları ve Seri Güncellemeleri (serileri oluşturur/kaldırır, verileri ayarlar)
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || !visibleData || visibleData.length === 0) return;

    // --- SERİLERİ OLUŞTUR / KALDIR ---

    // EMA 20
    if (indicators.ema20) {
      if (!ema20Ref.current) {
        ema20Ref.current = chart.addSeries(LineSeries, {
          color: indicatorSettings.ema20.color,
          lineWidth: indicatorSettings.ema20.lineWidth as LineWidth,
          lastValueVisible: false,
          priceLineVisible: false,
          crosshairMarkerVisible: false,
          title: '',
        });
      } else {
        seriesOptions.apply(ema20Ref.current, {
          color: indicatorSettings.ema20.color,
          lineWidth: indicatorSettings.ema20.lineWidth as LineWidth,
        });
      }
      const ema20 = fullIndicators.ema20 ?? [];
      seriesFeeder.feed(ema20Ref.current, ema20, prefixCount(ema20.length, indicatorSettings.ema20.period), toLinePoint);
    } else if (ema20Ref.current) {
      chart.removeSeries(ema20Ref.current);
      ema20Ref.current = null;
    }

    // EMA 50
    if (indicators.ema50) {
      if (!ema50Ref.current) {
        ema50Ref.current = chart.addSeries(LineSeries, {
          color: indicatorSettings.ema50.color,
          lineWidth: indicatorSettings.ema50.lineWidth as LineWidth,
          lastValueVisible: false,
          priceLineVisible: false,
          crosshairMarkerVisible: false,
          title: '',
        });
      } else {
        seriesOptions.apply(ema50Ref.current, {
          color: indicatorSettings.ema50.color,
          lineWidth: indicatorSettings.ema50.lineWidth as LineWidth,
        });
      }
      const ema50 = fullIndicators.ema50 ?? [];
      seriesFeeder.feed(ema50Ref.current, ema50, prefixCount(ema50.length, indicatorSettings.ema50.period), toLinePoint);
    } else if (ema50Ref.current) {
      chart.removeSeries(ema50Ref.current);
      ema50Ref.current = null;
    }

    // EMA 100
    if (indicators.ema100) {
      if (!ema100Ref.current) {
        ema100Ref.current = chart.addSeries(LineSeries, {
          color: indicatorSettings.ema100.color,
          lineWidth: indicatorSettings.ema100.lineWidth as LineWidth,
          lastValueVisible: false,
          priceLineVisible: false,
          crosshairMarkerVisible: false,
          title: '',
        });
      } else {
        seriesOptions.apply(ema100Ref.current, {
          color: indicatorSettings.ema100.color,
          lineWidth: indicatorSettings.ema100.lineWidth as LineWidth,
        });
      }
      const ema100 = fullIndicators.ema100 ?? [];
      seriesFeeder.feed(ema100Ref.current, ema100, prefixCount(ema100.length, indicatorSettings.ema100.period), toLinePoint);
    } else if (ema100Ref.current) {
      chart.removeSeries(ema100Ref.current);
      ema100Ref.current = null;
    }

    // EMA 200
    if (indicators.ema200) {
      if (!ema200Ref.current) {
        ema200Ref.current = chart.addSeries(LineSeries, {
          color: indicatorSettings.ema200.color,
          lineWidth: indicatorSettings.ema200.lineWidth as LineWidth,
          lastValueVisible: false,
          priceLineVisible: false,
          crosshairMarkerVisible: false,
          title: '',
        });
      } else {
        seriesOptions.apply(ema200Ref.current, {
          color: indicatorSettings.ema200.color,
          lineWidth: indicatorSettings.ema200.lineWidth as LineWidth,
        });
      }
      const ema200 = fullIndicators.ema200 ?? [];
      seriesFeeder.feed(ema200Ref.current, ema200, prefixCount(ema200.length, indicatorSettings.ema200.period), toLinePoint);
    } else if (ema200Ref.current) {
      chart.removeSeries(ema200Ref.current);
      ema200Ref.current = null;
    }

    // RSI ve MACD kendi pane'lerinde (v5 çoklu panel API'si) yaşar
    const rsiPaneIndex = 1;
    const macdPaneIndex = indicators.rsi ? 2 : 1;

    if (indicators.rsi) {
      if (!rsiRef.current) {
        rsiRef.current = chart.addSeries(LineSeries, {
          color: indicatorSettings.rsi.color,
          lineWidth: indicatorSettings.rsi.lineWidth as LineWidth,
          title: '',
          lastValueVisible: false,
          priceLineVisible: false,
          crosshairMarkerVisible: false,
          // Ana fiyat ekseninden ayrı bir fiyat ölçeği: RSI'ın "Logaritmik"
          // görünümden (rightPriceScale) etkilenmemesi için ayrı tutuluyor.
          priceScaleId: 'rsi_scale',
        }, rsiPaneIndex);
        // Fiyat cetveli gibi davransın: sabit 0-100 bandına kilitlenmek yerine
        // görünen veriye göre otomatik ölçeklenir, kullanıcı sürükleyerek
        // yakınlaştırıp kaydırabilir (fiyat ekseniyle aynı davranış).
        // chart.priceScale(id) paneIndex belirtilmezse 0'ı arar; rsi_scale
        // kendi pane'inde (rsiPaneIndex) yaşadığı için paneIndex verilmezse
        // "incorrect ID" hatasıyla çöküyordu.
        chart.priceScale('rsi_scale', rsiPaneIndex).applyOptions({
          mode: PriceScaleMode.Normal,
          autoScale: true,
          scaleMargins: { top: 0.1, bottom: 0.1 },
        });

        rsiPriceLinesRef.current.overbought = rsiRef.current.createPriceLine({
          price: indicatorSettings.rsi.overbought,
          color: indicatorSettings.rsi.overboughtColor,
          lineWidth: 1,
          lineStyle: 2,
          axisLabelVisible: true,
          title: '',
        });
        rsiPriceLinesRef.current.middle = rsiRef.current.createPriceLine({
          price: 50,
          color: indicatorSettings.rsi.middleColor,
          lineWidth: 1,
          lineStyle: 3,
          axisLabelVisible: true,
          title: '',
        });
        rsiPriceLinesRef.current.oversold = rsiRef.current.createPriceLine({
          price: indicatorSettings.rsi.oversold,
          color: indicatorSettings.rsi.oversoldColor,
          lineWidth: 1,
          lineStyle: 2,
          axisLabelVisible: true,
          title: '',
        });
      } else {
        seriesOptions.apply(rsiRef.current, {
          color: indicatorSettings.rsi.color,
          lineWidth: indicatorSettings.rsi.lineWidth as LineWidth,
        });
        seriesOptions.apply(rsiPriceLinesRef.current.overbought, {
          price: indicatorSettings.rsi.overbought,
          color: indicatorSettings.rsi.overboughtColor,
        });
        seriesOptions.apply(rsiPriceLinesRef.current.middle, {
          color: indicatorSettings.rsi.middleColor,
        });
        seriesOptions.apply(rsiPriceLinesRef.current.oversold, {
          price: indicatorSettings.rsi.oversold,
          color: indicatorSettings.rsi.oversoldColor,
        });
      }
      const rsi = fullIndicators.rsi ?? [];
      seriesFeeder.feed(rsiRef.current, rsi, prefixCount(rsi.length, indicatorSettings.rsi.period), toLinePoint);
    } else if (rsiRef.current) {
      chart.removeSeries(rsiRef.current);
      rsiRef.current = null;
      rsiPriceLinesRef.current = {};
    }

    if (indicators.macd) {
      if (!macdHistRef.current || !macdLineRef.current || !macdSignalRef.current) {
        // MACD sıfır etrafında salınan bir momentum göstergesidir; ana fiyat
        // ekseniyle (rightPriceScale) aynı ölçeği paylaşırsa "Logaritmik" görünüm
        // bu ekseni de anlamsızca bozar — kendi ayrı ölçeğinde kalmalı.
        macdHistRef.current = chart.addSeries(HistogramSeries, { title: '', lastValueVisible: false, priceLineVisible: false, priceScaleId: 'macd_scale' }, macdPaneIndex);
        macdLineRef.current = chart.addSeries(LineSeries, { color: indicatorSettings.macd.macdColor, lineWidth: indicatorSettings.macd.macdWidth as LineWidth, title: '', lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false, priceScaleId: 'macd_scale' }, macdPaneIndex);
        macdSignalRef.current = chart.addSeries(LineSeries, { color: indicatorSettings.macd.signalColor, lineWidth: indicatorSettings.macd.signalWidth as LineWidth, title: '', lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false, priceScaleId: 'macd_scale' }, macdPaneIndex);
        // Aynı "incorrect ID" hatası macd_scale için de geçerliydi; paneIndex
        // belirtilmeden chart.priceScale() varsayılan olarak pane 0'ı arar.
        chart.priceScale('macd_scale', macdPaneIndex).applyOptions({ mode: PriceScaleMode.Normal });
      } else {
        for (const s of [macdHistRef.current, macdLineRef.current, macdSignalRef.current]) {
          if (s.getPane().paneIndex() !== macdPaneIndex) s.moveToPane(macdPaneIndex);
        }
        seriesOptions.apply(macdLineRef.current, {
          color: indicatorSettings.macd.macdColor,
          lineWidth: indicatorSettings.macd.macdWidth as LineWidth,
        });
        seriesOptions.apply(macdSignalRef.current, {
          color: indicatorSettings.macd.signalColor,
          lineWidth: indicatorSettings.macd.signalWidth as LineWidth,
        });
      }
      const macd = fullIndicators.macd ?? { macd: [], signal: [], histogram: [] };
      const macdCount = prefixCount(
        macd.macd.length,
        warmupBars('MACD', indicatorSettings.macd.fastPeriod, indicatorSettings.macd.slowPeriod, indicatorSettings.macd.signalPeriod)
      );
      const { histUpColor, histDownColor } = indicatorSettings.macd;
      seriesFeeder.feed(macdHistRef.current, macd.histogram, macdCount, (d) => ({
        time: d.time as Time,
        value: d.value,
        color: d.value >= 0 ? histUpColor : histDownColor,
      }));
      seriesFeeder.feed(macdLineRef.current, macd.macd, macdCount, toLinePoint);
      seriesFeeder.feed(macdSignalRef.current, macd.signal, macdCount, toLinePoint);
    } else {
      if (macdHistRef.current) { chart.removeSeries(macdHistRef.current); macdHistRef.current = null; }
      if (macdLineRef.current) { chart.removeSeries(macdLineRef.current); macdLineRef.current = null; }
      if (macdSignalRef.current) { chart.removeSeries(macdSignalRef.current); macdSignalRef.current = null; }
    }

    // Bollinger Bands (BB)
    if (indicators.bb) {
      if (!bbUpperRef.current || !bbMiddleRef.current || !bbLowerRef.current) {
        bbUpperRef.current = chart.addSeries(LineSeries, {
          color: indicatorSettings.bb.upperColor,
          lineWidth: indicatorSettings.bb.upperWidth as LineWidth,
          lastValueVisible: false,
          priceLineVisible: false,
          crosshairMarkerVisible: false,
          title: '',
        });
        bbMiddleRef.current = chart.addSeries(LineSeries, {
          color: indicatorSettings.bb.middleColor,
          lineWidth: indicatorSettings.bb.middleWidth as LineWidth,
          lastValueVisible: false,
          priceLineVisible: false,
          crosshairMarkerVisible: false,
          title: '',
        });
        bbLowerRef.current = chart.addSeries(LineSeries, {
          color: indicatorSettings.bb.lowerColor,
          lineWidth: indicatorSettings.bb.lowerWidth as LineWidth,
          lastValueVisible: false,
          priceLineVisible: false,
          crosshairMarkerVisible: false,
          title: '',
        });
      } else {
        seriesOptions.apply(bbUpperRef.current, {
          color: indicatorSettings.bb.upperColor,
          lineWidth: indicatorSettings.bb.upperWidth as LineWidth,
        });
        seriesOptions.apply(bbMiddleRef.current, {
          color: indicatorSettings.bb.middleColor,
          lineWidth: indicatorSettings.bb.middleWidth as LineWidth,
        });
        seriesOptions.apply(bbLowerRef.current, {
          color: indicatorSettings.bb.lowerColor,
          lineWidth: indicatorSettings.bb.lowerWidth as LineWidth,
        });
      }
      const bb = fullIndicators.bb ?? { upper: [], middle: [], lower: [] };
      const bbCount = prefixCount(bb.middle.length, indicatorSettings.bb.period);
      seriesFeeder.feed(bbUpperRef.current, bb.upper, bbCount, toLinePoint);
      seriesFeeder.feed(bbMiddleRef.current, bb.middle, bbCount, toLinePoint);
      seriesFeeder.feed(bbLowerRef.current, bb.lower, bbCount, toLinePoint);
    } else {
      if (bbUpperRef.current) { chart.removeSeries(bbUpperRef.current); bbUpperRef.current = null; }
      if (bbMiddleRef.current) { chart.removeSeries(bbMiddleRef.current); bbMiddleRef.current = null; }
      if (bbLowerRef.current) { chart.removeSeries(bbLowerRef.current); bbLowerRef.current = null; }
    }

    // Göz simgesiyle gizlenen göstergeler: seri kaldırılmaz, yalnızca
    // görünürlüğü kapatılır — ayarları ve lejanttaki yeri korunur.
    const visibilityMap: [keyof IndicatorsState, (ISeriesApi<SeriesType> | null)[]][] = [
      ['ema20', [ema20Ref.current]],
      ['ema50', [ema50Ref.current]],
      ['ema100', [ema100Ref.current]],
      ['ema200', [ema200Ref.current]],
      ['bb', [bbUpperRef.current, bbMiddleRef.current, bbLowerRef.current]],
    ];
    for (const [key, seriesList] of visibilityMap) {
      const visible = !hiddenIndicators[key];
      for (const s of seriesList) seriesOptions.apply(s, { visible });
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleData, indicators, indicatorSettings, hiddenIndicators, fullIndicators]);



  const latestIndicatorValues = useMemo(() => {
    if (!visibleData || visibleData.length === 0) return {};
    const res: LegendValues = {};
    // Lejant, görünen önekteki SON değeri gösterir — tam sonuçtan okunur,
    // ayrıca hesaplanmaz.
    const lastOf = (series: TimeValue[] | null, warmup: number): number | null => {
      if (!series) return null;
      const count = prefixCount(series.length, warmup);
      return count > 0 ? series[count - 1].value : null;
    };

    if (indicators.ema20) res.ema20 = lastOf(fullIndicators.ema20, indicatorSettings.ema20.period);
    if (indicators.ema50) res.ema50 = lastOf(fullIndicators.ema50, indicatorSettings.ema50.period);
    if (indicators.ema100) res.ema100 = lastOf(fullIndicators.ema100, indicatorSettings.ema100.period);
    if (indicators.ema200) res.ema200 = lastOf(fullIndicators.ema200, indicatorSettings.ema200.period);
    if (indicators.bb && fullIndicators.bb) {
      const count = prefixCount(fullIndicators.bb.middle.length, indicatorSettings.bb.period);
      if (count > 0) {
        res.bb = {
          upper: fullIndicators.bb.upper[count - 1].value,
          middle: fullIndicators.bb.middle[count - 1].value,
          lower: fullIndicators.bb.lower[count - 1].value,
        };
      }
    }
    if (indicators.rsi) res.rsi = lastOf(fullIndicators.rsi, indicatorSettings.rsi.period);
    if (indicators.macd && fullIndicators.macd) {
      const count = prefixCount(
        fullIndicators.macd.macd.length,
        warmupBars('MACD', indicatorSettings.macd.fastPeriod, indicatorSettings.macd.slowPeriod, indicatorSettings.macd.signalPeriod)
      );
      if (count > 0) {
        res.macd = {
          macd: fullIndicators.macd.macd[count - 1].value,
          signal: fullIndicators.macd.signal[count - 1].value,
          hist: fullIndicators.macd.histogram[count - 1].value,
        };
      }
    }
    return res;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleData, indicators, indicatorSettings, fullIndicators]);


  // --- PANE YERLEŞİMİ ---
  // v5'te RSI/MACD ayrı pane'lerde durur; her pane kendi fiyat cetvelini yönetir.
  // Burada yalnızca pane yükseklik oranları ve hacim overlay marjı ayarlanır.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;

    const panes = chart.panes();
    if (panes.length > 0) panes[0].setStretchFactor(3);
    for (let i = 1; i < panes.length; i++) panes[i].setStretchFactor(1);

    try {
      chart.priceScale('volume_overlay').applyOptions({
        scaleMargins: { top: 0.82, bottom: 0.02 },
      });
    } catch (e) {
      console.warn('Volume price scale error:', e);
    }
  }, [indicators]);


  const updateAlarmOverlays = useCallback(() => {
    const mainSeries = candleSeriesRef.current || mainLineSeriesRef.current;
    if (!mainSeries) {
      if (alarmOverlaysRef.current.length > 0) {
        alarmOverlaysRef.current = [];
        setAlarmOverlays([]);
      }
      return;
    }

    const matchingAlerts = alertState.alerts.filter(
      (a) => a.symbol.toUpperCase() === symbol.toUpperCase() && (a.status === 'ACTIVE' || a.status === 'TRIGGERED')
    );

    const overlays: AlarmOverlay[] = [];

    matchingAlerts.forEach((alert) => {
      let targetSeries: ISeriesApi<SeriesType> | null = mainSeries;
      if (alert.target_type === 'RSI' && rsiRef.current) {
        targetSeries = rsiRef.current;
      }
      if (!targetSeries) return;

      try {
        const y = targetSeries.priceToCoordinate(alert.threshold_value);
        if (y !== null && !isNaN(y) && y >= 0) {
          const isRises = alert.condition === 'rises_above';
          const condSym = isRises ? '>' : '<';
          const formattedVal = typeof alert.threshold_value === 'number'
            ? alert.threshold_value.toFixed(2)
            : alert.threshold_value;

          overlays.push({
            id: alert.id,
            y,
            symbol: alert.target_type === 'price' ? alert.symbol : alert.target_type,
            condSym,
            val: String(formattedVal),
          });
        }
      } catch {
        // Seri/çizgi zaten kaldırılmış olabilir; kaldırma işlemi
        // idempotent kabul edilir.
      }
    });

    // Değişmediyse hiçbir şey yapılmaz: bu fonksiyon her crosshair
    // hareketinde çağrılıyor ve her seferinde yeni bir dizi (alarm yokken
    // bile `[]`) bileşeni boşuna yeniden render ettiriyordu.
    if (sameAlarmOverlays(alarmOverlaysRef.current, overlays)) return;
    alarmOverlaysRef.current = overlays;
    setAlarmOverlays(overlays);
  }, [alertState.alerts, symbol]);

  updateAlarmOverlaysRef.current = updateAlarmOverlays;

  // Render alarm price lines on the chart
  useEffect(() => {
    // Clear old alert price lines
    alertPriceLinesRef.current.forEach(({ line, series }) => {
      try {
        series.removePriceLine(line);
      } catch {
        // Seri/çizgi zaten kaldırılmış olabilir; kaldırma işlemi
        // idempotent kabul edilir.
      }
    });
    alertPriceLinesRef.current = [];

    const mainSeries = candleSeriesRef.current || mainLineSeriesRef.current;
    if (!mainSeries) return;

    const matchingAlerts = alertState.alerts.filter(
      (a) => a.symbol.toUpperCase() === symbol.toUpperCase() && (a.status === 'ACTIVE' || a.status === 'TRIGGERED')
    );

    matchingAlerts.forEach((alert) => {
      let targetSeries: ISeriesApi<SeriesType> | null = mainSeries;
      if (alert.target_type === 'RSI' && rsiRef.current) {
        targetSeries = rsiRef.current;
      }

      if (!targetSeries) return;

      try {
        const line = targetSeries.createPriceLine({
          price: alert.threshold_value,
          color: '#f59e0b',
          lineWidth: alert.status === 'TRIGGERED' ? 2 : 1,
          lineStyle: 2, // Dashed
          axisLabelVisible: true,
          axisLabelColor: '#f59e0b',
          title: '', // Sarı metin etiketleri kaldırıldı, sadece çizgi ve eksen göstergesi kalır
        });
        alertPriceLinesRef.current.push({ line, series: targetSeries });
      } catch (err) {
        console.warn('PriceLine create failed:', err);
      }
    });

    updateAlarmOverlays();
    const t1 = setTimeout(updateAlarmOverlays, 60);
    const t2 = setTimeout(updateAlarmOverlays, 250);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [alertState.alerts, symbol, data, indicators, updateAlarmOverlays]);

  // Kör mod: zaman ekseninin etiketlerini gizler.
  //
  // Sembol adını gizlemek tek başına yetmiyor — tarih de güçlü bir ipucu
  // ("2020 Mart, çöküş vardı"). Mumlar ve fiyat ekseni görünür kalır; gizlenen
  // yalnızca hangi tarihe bakıldığıdır.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    chart.applyOptions({
      timeScale: { visible: !replayState.isBlindMode },
    });
  }, [replayState.isBlindMode]);

  // Etkin alarmları sunucuya kontrol ettir.
  //
  // Replay'de KAPALIDIR: replay'de ekrandaki son mum geçmişten gelir ve
  // 2019'a gidip oynatmak, 2019 fiyatlarıyla gerçek alarmları kalıcı olarak
  // TRIGGERED yapıyordu.
  //
  // Zamanlama `visibleData`ya bağlı değildir. Bağlıydı ve replay oynatılırken
  // her mumda bir POST gidiyordu (100 ms/mum hızda saniyede ~10 istek, her
  // biri bir veritabanı commit'i). Artık sembol/sağlayıcı değişiminde bir kez
  // ve sonrasında sabit aralıklarla kontrol edilir; fiyatı zaten sunucu
  // okuduğu için istemcinin mum başına tetikleme yapmasına gerek yok.
  //
  // Yalnızca sekme görünürken çalışır: arka plandaki bir sekme için alarm
  // sorgulamak sunucuda veri yükleyip gösterge hesaplattırıyor ve karşılığı yok.
  useVisibleInterval(
    () => alertStore.checkAlerts(symbol, provider),
    ALERT_CHECK_INTERVAL_MS,
    [symbol, provider],
    !replayState.isReplayActive && Boolean(symbol) && Boolean(provider),
  );

  // Replay çerçevesindeki grafik alanını ölç ve grafik kutusunu oraya kaydır.
  // Geçmiş şeridi açılıp kapandığında alanın boyu değişir; ResizeObserver
  // hem bunu hem pencere boyutunu yakalar. Grafiğin kendi ResizeObserver'ı
  // (bkz. createChart etkisi) yeni boyutla `chart.resize` çağırır.
  const isReplayActive = replayState.isReplayActive;
  useEffect(() => {
    const slot = replayChartSlotRef.current;
    const root = rootRef.current;
    if (!isReplayActive || !slot || !root) {
      setChartOffset(null);
      return;
    }
    const measure = () => {
      const s = slot.getBoundingClientRect();
      const r = root.getBoundingClientRect();
      // Kök kutunun 1px kenarlığı: absolute konum dolgu kutusuna göredir.
      const top = Math.round(s.top - r.top - root.clientTop);
      const left = Math.round(s.left - r.left - root.clientLeft);
      setChartOffset((prev) => (prev && prev.top === top && prev.left === left ? prev : { top, left }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(slot);
    observer.observe(root);
    return () => observer.disconnect();
  }, [isReplayActive]);

  // Grafiğe bağlı (ortalanan) katmanlar için yatay orta nokta.
  const chartCenterLeft = chartOffset
    ? `calc(${chartOffset.left}px + (100% - ${chartOffset.left}px) / 2)`
    : '50%';
  const offsetTop = chartOffset?.top ?? 0;
  // Daraltılmış replay şeridindeki oynat/ilerlet düğmeleri için (ReplayControls ile aynı kural).
  const replayAtEnd = replayState.currentIndex !== null && replayState.currentIndex >= data.length - 1;


  
  return (
    <div ref={rootRef} className="relative w-full h-full border border-line rounded-xl overflow-hidden bg-canvas">
      {/* Yüzen Kontrol Paneli Araç Çubuğu.
          `lg`nin altında tek satıra sığmıyor (etiketlerle birlikte ~970px
          istiyor), bu yüzden sarmalanabilir: ikincil kontroller "Araçlar"
          düğmesiyle şeridin altına açılır. Şerit `z-30` ve dolu zeminli
          olduğu için açıldığında altındaki çizim araç çubuğunun üstünü
          temiz şekilde örter. */}
      {/* Dış kutu `chartbar` container'ıdır: içteki `bar:`/`bar-xl:` sınıfları
          ekran genişliğine değil bu kutunun genişliğine bakar (bkz.
          tailwind.config.ts). Konumu `left-2 right-2` ile belirlendiği için
          genişliği içeriğe bağlı değildir — inline-size container güvenli. */}
      <div data-testid="chart-toolbar" className="absolute top-2 left-2 right-2 z-40 [container-type:inline-size] [container-name:chartbar] bg-canvas border border-line rounded-xl shadow-2xl backdrop-blur-md text-content-strong">
      <div
        className={`flex min-h-[3rem] flex-wrap items-center gap-y-2 px-2.5 py-1.5 bar:h-12 bar:flex-nowrap bar:justify-between bar:px-3.5 bar:py-0 ${
          /* Açıkken sola yaslanır: satırlar sıkı dolar ve okuma sırası
             bozulmaz. Kapalıyken iki uca yaslanır — sembol solda, "Araçlar"
             sağda. */
          isCompactToolsOpen ? 'justify-start' : 'justify-between'
        }`}
      >
        {/* Sol Taraf: Logo & Sembol & Sağlayıcı & Zaman Dilimi */}
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-2 bar:flex-nowrap bar:gap-x-3">
          {/* Logo / Başlık — dar ekranda yer kaplamasın diye gizli; kimlik
              zaten sol gezinme rayındaki logoda. */}
          <div className="hidden bar-xl:flex items-center gap-1.5 border-r border-line pr-3 h-5">
            {/* Landing'deki ikizi gibi bu wordmark de gradient metindi.
                Grafik araç çubuğunda, mumların hemen üstünde duran mavi-yeşil-mor
                bir geçiş, grafiğin kendi renkleriyle yarışıyordu. */}
            <span className="select-none font-sans text-xs font-medium tracking-[0.16em] text-content-strong">
              REPLAY
            </span>
          </div>

          {/* Sembol / Ticker Girişi ve Arama Butonu */}
          <div className="flex items-center gap-1">
            <button
              onClick={onOpenSearchModal || (() => setIsSearchModalOpen(true))}
              className="flex items-center gap-2 bg-white/[0.03] border border-line hover:border-accent-500/40 rounded-lg px-2.5 py-1 transition-all group"
              title="Sembol Ara (BIST 100, NASDAQ, Crypto)"
            >
              <Search className="w-3.5 h-3.5 shrink-0 text-accent-400 group-hover:scale-110 transition-transform" />
              <div className="flex items-center gap-1">
                <span className="hidden bar-xl:inline font-mono text-2xs text-content-faint font-medium select-none">Symbol:</span>
                <span className="text-xs font-medium text-content-strong font-mono tracking-tight group-hover:text-accent-400">
                  {/*
                    Kör modda sembol adı gizlenir: "bu BTC, 2021'de yükseldi"
                    bilgisi manuel backtest kararını önyargılı kılar. İşlem yine
                    gerçek sembole kaydedilir, yalnızca gösterim maskelenir.
                  */}
                  {replayState.isBlindMode ? '???' : symbol || 'ARA'}
                </span>
              </div>
            </button>

            {/* Quick Watchlist Bookmark Button — reactive via useWatchlistStore.
                Dar ekranda ikincil: "Araçlar" satırında yerini alır. */}
            <button
              onClick={() => watchlistStore.toggleSymbol(symbol, provider)}
              className={`hidden bar:block p-1.5 rounded-lg border transition-all ${
                isBookmarked
                  ? 'bg-warn-500/15 text-warn-300 border-warn-500/30 shadow-xs'
                  : 'bg-white/[0.03] border-line text-content-faint hover:text-warn-400 hover:bg-white/[0.06]'
              }`}
              title={isBookmarked ? 'İzleme Listesinden Çıkar' : 'İzleme Listesine Ekle'}
            >
              <Bookmark className={`w-3.5 h-3.5 ${isBookmarked ? 'fill-warn-400' : ''}`} />
            </button>
          </div>

          {/* Zaman Dilimi Seçimi — sembolle birlikte, her genişlikte görünen
              iki temel kontrolden biri. */}
          <div className="flex items-center gap-1 bg-white/[0.03] border border-line rounded-lg px-2.5 py-1">
            <span className="hidden bar-xl:inline font-mono text-2xs text-content-faint font-medium select-none">Interval</span>
            <select
              value={timeframe}
              onChange={(e) => handleTimeframeChange(e.target.value)}
              /* Dokunmatikte açılır listeler 18px yüksekliğinde kalıyordu —
                 parmakla isabet ettirilemeyecek kadar ince. Dolgu şeridin
                 yüksekliğini değiştirmez, yalnızca hedefi büyütür. */
              className="bg-transparent border-none outline-none text-xs font-medium text-content cursor-pointer focus:ring-0 touch:py-1.5"
            >
              {CHART_TIMEFRAMES.map((tf) => {
                const locked = isGuest && !isGuestTimeframe(tf);
                return (
                  <option
                    key={tf}
                    value={tf}
                    className={`bg-canvas ${locked ? 'text-content-faint' : 'text-content-strong'}`}
                  >
                    {locked ? `${tf} · üyelere açık` : tf}
                  </option>
                );
              })}
            </select>
          </div>

          {/* Görsel dolgu rozeti — geçmiş bölüm başka bir dilimden geliyor.
              Uyarı şeridi kapatılabildiği için kalıcı işaret burada durur:
              kullanıcı ekrandaki eski mumların gerçek konum verisi değil, salt
              bağlam için eklenmiş bir üst dilim olduğunu görebilsin. Dolgu
              dizinin başındadır, ilk muma bakmak yeter. */}
          {data.length > 0 && data[0].tf && data[0].tf !== timeframe && (
            <div
              className="flex items-center gap-1 bg-warn-500/10 border border-warn-500/30 rounded-lg px-2.5 py-1 text-2xs font-medium text-warn-300 select-none"
              title={`${timeframe} verisi replay konumunuza kadar geriye uzanmıyor: konumdan öncesi, salt görsel bağlam için ${data[0].tf} mumlarıyla gösteriliyor.`}
            >
              <AlertCircle className="w-3 h-3" />
              Geçmiş: {data[0].tf}
            </div>
          )}

          {/* Grafik Tipi Seçimi (Mum / Çizgi) */}
          <div
            className={`${
              isCompactToolsOpen ? 'flex' : 'hidden'
            } bar:flex items-center gap-1 bg-white/[0.03] border border-line rounded-lg px-2.5 py-1`}
          >
            <span className="hidden bar-xl:inline font-mono text-2xs text-content-faint font-medium select-none">Grafik</span>
            <select
              value={chartType}
              onChange={(e) => setChartType(e.target.value as 'candlestick' | 'line')}
              /* Dokunmatikte açılır listeler 18px yüksekliğinde kalıyordu —
                 parmakla isabet ettirilemeyecek kadar ince. Dolgu şeridin
                 yüksekliğini değiştirmez, yalnızca hedefi büyütür. */
              className="bg-transparent border-none outline-none text-xs font-medium text-content cursor-pointer focus:ring-0 touch:py-1.5"
            >
              <option value="candlestick" className="bg-canvas text-content-strong">Mum Grafiği</option>
              <option value="line" className="bg-canvas text-content-strong">Çizgi Grafiği</option>
            </select>
          </div>

          {/* Replay Modu Butonu */}
          <button
            onClick={handleToggleReplayMode}
            className={`${
              isCompactToolsOpen ? 'flex' : 'hidden'
            } bar:flex items-center gap-1.5 px-3 py-1 text-xs font-medium rounded-lg border transition-all select-none ${
              replayState.isReplayActive
                ? 'bg-warn-500/15 text-warn-300 border-warn-500/40 shadow-xs'
                : 'bg-white/[0.03] border-line text-content hover:bg-white/[0.06] hover:text-content-strong'
            }`}
            title="Replay Motorunu Aç/Kapat (Kısayol: X)"
          >
            <RotateCcw className={`w-3.5 h-3.5 ${replayState.isReplayActive ? 'text-warn-400' : 'text-accent-400'}`} />
            <span>Replay</span>
          </button>

          {/* "Grafikte Göster" değerlendirmeyi beklemeden grafiğe geçiyor;
              oklar gelene kadar bunun sürdüğü görünsün. */}
          {isEvaluating && !evaluateResult && (
            <div
              data-testid="strategy-signals-pending"
              className="flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-lg bg-accent-500/10 border border-accent-500/20 text-accent-400"
            >
              <Zap className="w-3.5 h-3.5 shrink-0 animate-pulse" />
              <span>Sinyaller hesaplanıyor…</span>
            </div>
          )}

          {/* Strateji Sinyalleri Temizleme Rozeti */}
          {evaluateResult && Array.isArray(evaluateResult.signals) && (
            <div
              className="flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-lg bg-accent-500/15 border border-accent-500/30 text-accent-400 shadow-xs"
              title={
                shownSignalCount < evaluateResult.signals.length
                  ? `${evaluateResult.signals.length} sinyalden ${shownSignalCount} tanesi grafikte gösteriliyor — geri kalanı henüz yüklenmemiş geçmiş mumlara denk geliyor.`
                  : undefined
              }
            >
              <Zap className="w-3.5 h-3.5 shrink-0 text-accent-400" />
              {/* Dar ekranda aynı bilgi kısaltılır: rozet tam metniyle
                  şeridi ikinci satıra taşırıp mumların üstünü kapatıyordu. */}
              <span className="hidden bar-2xl:inline">
                Strateji ({evaluateResult.total_trades ?? 0} İşlem ·{' '}
                {shownSignalCount < evaluateResult.signals.length
                  ? `${shownSignalCount}/${evaluateResult.signals.length}`
                  : evaluateResult.signals.length}{' '}
                Sinyal)
              </span>
              <span className="bar-2xl:hidden font-mono">
                {evaluateResult.total_trades ?? 0}i ·{' '}
                {shownSignalCount < evaluateResult.signals.length
                  ? `${shownSignalCount}/${evaluateResult.signals.length}`
                  : evaluateResult.signals.length}s
              </span>
              <button
                onClick={() => strategyStore.clearEvaluateResult()}
                className="ml-1 p-0.5 hover:bg-accent-300/30 text-accent-300 hover:text-content-strong rounded transition-colors"
                title="Strateji sinyallerini grafikten kaldır ve grafiği eski temiz haline getir"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>

        {/* Dar ekranda ikincil kontrolleri açan düğme. Masaüstünde hepsi zaten
            şeritte durduğu için gizli.

            Yükleme göstergesi burada da tekrar eder: açılır satır kapalıyken
            asıl spinner gizli kalıyor ve "bir şey oluyor mu" sorusu
            cevapsız kalıyordu. */}
        <div className="flex items-center gap-1 bar:hidden">
          {loading && <Loader2 className="w-4 h-4 animate-spin text-accent-400" />}
          <button
            onClick={() => setIsCompactToolsOpen((v) => !v)}
            aria-expanded={isCompactToolsOpen}
            className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ease-out ${
              isCompactToolsOpen
                ? 'border-accent-500/30 bg-accent-500/15 text-accent-400'
                : 'border-line bg-white/[0.03] text-content hover:bg-white/[0.06] hover:text-content-strong'
            }`}
          >
            {isCompactToolsOpen ? <X className="w-3.5 h-3.5" /> : <SlidersHorizontal className="w-3.5 h-3.5" />}
            Araçlar
          </button>
        </div>

        {/* Sağ Taraf: Göstergeler popover, Tarih aralığı popover, Log scale, Loading spinner */}
        <div
          className={`${
            isCompactToolsOpen ? 'flex w-full border-t border-line-subtle pt-2' : 'hidden'
          } bar:flex bar:w-auto bar:border-t-0 bar:pt-0 flex-wrap items-center gap-2`}
        >
          {/* İzleme listesi ve alarmlar — `lg`nin altında sağdaki dikey ray
              gizli olduğu için bu iki araç buradan açılır. */}
          <div className="flex items-center gap-2 lg:hidden">
            <button
              onClick={() => watchlistStore.setActiveRightTool('watchlist')}
              className="flex items-center gap-1.5 rounded-lg border border-line bg-white/[0.03] px-3 py-1 text-xs font-medium text-content transition-colors ease-out hover:bg-white/[0.06] hover:text-content-strong"
            >
              <Bookmark className={`w-3.5 h-3.5 ${isBookmarked ? 'fill-warn-400 text-warn-400' : 'text-accent-400'}`} />
              Liste
            </button>
            <button
              onClick={() => watchlistStore.setActiveRightTool('alerts')}
              className="flex items-center gap-1.5 rounded-lg border border-line bg-white/[0.03] px-3 py-1 text-xs font-medium text-content transition-colors ease-out hover:bg-white/[0.06] hover:text-content-strong"
            >
              <Bell className="w-3.5 h-3.5 text-accent-400" />
              Alarm
            </button>
          </div>

          {/* Göstergeler Popover */}
          <div className="relative" id="indicators-popover">
            <button
              onClick={() => setIsIndicatorsOpen(!isIndicatorsOpen)}
              className={`flex items-center gap-1.5 px-3 py-1 text-xs font-medium rounded-lg border transition-all ${
                isIndicatorsOpen
                  ? 'bg-accent-500/15 text-accent-400 border-accent-500/30 font-medium'
                  : 'bg-white/[0.03] border-line text-content hover:bg-white/[0.06] hover:text-content-strong'
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5 text-accent-400" />
              Indicators
            </button>

            {isIndicatorsOpen && (
              <div className="absolute right-0 top-9 mt-1 w-56 bg-canvas border border-white/[0.1] rounded-xl p-2.5 shadow-2xl z-50 backdrop-blur-md space-y-0.5 text-content-strong">
                <div className="font-mono text-2xs text-content-faint font-medium px-2 py-1 select-none">
                  Technical Indicators
                </div>
                <div className="w-full h-px bg-white/[0.06] my-1" />
                {Object.keys(indicators).map((key) => {
                  const indKey = key as keyof IndicatorsState;
                  const labels: Record<string, string> = {
                    ema20: `EMA ${indicatorSettings.ema20.period}`,
                    ema50: `EMA ${indicatorSettings.ema50.period}`,
                    ema100: `EMA ${indicatorSettings.ema100.period}`,
                    ema200: `EMA ${indicatorSettings.ema200.period}`,
                    rsi: `RSI (${indicatorSettings.rsi.period})`,
                    macd: `MACD (${indicatorSettings.macd.fastPeriod}, ${indicatorSettings.macd.slowPeriod}, ${indicatorSettings.macd.signalPeriod})`,
                    bb: `Bollinger (${indicatorSettings.bb.period}, ${indicatorSettings.bb.stdDev})`,
                  };
                  const dotColors: Record<string, string> = {
                    ema20: indicatorSettings.ema20.color,
                    ema50: indicatorSettings.ema50.color,
                    ema100: indicatorSettings.ema100.color,
                    ema200: indicatorSettings.ema200.color,
                    rsi: indicatorSettings.rsi.color,
                    macd: indicatorSettings.macd.macdColor,
                    bb: indicatorSettings.bb.upperColor,
                  };
                  return (
                    <div key={indKey}>
                      <label
                        className="flex items-center justify-between px-2.5 py-1.5 rounded-lg hover:bg-white/[0.04] cursor-pointer select-none"
                      >
                        <div className="flex items-center gap-2">
                          <span
                            className={`w-2 h-2 rounded-full shrink-0 ${indicators[indKey] ? 'animate-pulse' : ''}`}
                            style={{ backgroundColor: dotColors[indKey] }}
                          />
                          <span className="text-xs text-content font-medium">{labels[indKey]}</span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          {indicators[indKey] && (
                            <button
                              type="button"
                              title={`${labels[indKey]} ayarları`}
                              onClick={(e) => { e.preventDefault(); e.stopPropagation(); setEditingIndicator(indKey as keyof IndicatorSettingsMap); }}
                              className="p-0.5 rounded transition-colors text-content-muted hover:text-content-strong hover:bg-white/[0.08]"
                            >
                              <Settings2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                          <input
                            type="checkbox"
                            checked={indicators[indKey]}
                            onChange={() => onToggleIndicator(indKey)}
                            className="w-3.5 h-3.5 accent-accent-400 rounded border-white/[0.1] cursor-pointer bg-white/[0.03]"
                          />
                        </div>
                      </label>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Tarih Aralığı Popover */}
          <div className="relative" id="dates-popover">
            <button
              onClick={() => setIsDatesOpen(!isDatesOpen)}
              className={`flex items-center gap-1.5 px-3 py-1 text-xs font-medium rounded-lg border transition-all ${
                isDatesOpen || start || end
                  ? 'bg-accent-500/15 text-accent-400 border-accent-500/30 font-medium'
                  : 'bg-white/[0.03] border-line text-content hover:bg-white/[0.06] hover:text-content-strong'
              }`}
            >
              <Calendar className="w-3.5 h-3.5 text-accent-400" />
              {start || end ? `${start || '...'} to ${end || '...'}` : 'Dates'}
            </button>

            {isDatesOpen && (
              <div className="absolute right-0 top-9 mt-1 w-64 bg-canvas border border-white/[0.1] rounded-xl p-3 shadow-2xl z-50 backdrop-blur-md space-y-3 text-content-strong">
                <div className="font-mono text-2xs text-content-faint font-medium pb-1.5 border-b border-line select-none">
                  Select Date Range
                </div>
                <div className="flex flex-col gap-2">
                  <div className="flex flex-col gap-1">
                    <span className="font-mono text-2xs text-content-muted font-medium select-none">Start Date</span>
                    <input
                      type="date"
                      value={start}
                      onChange={(e) => setStart(e.target.value)}
                      className="bg-white/[0.03] border border-line rounded-lg px-2.5 py-1.5 text-xs text-content-strong focus:outline-none focus:border-accent-500/50 transition"
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <span className="font-mono text-2xs text-content-muted font-medium select-none">End Date</span>
                    <input
                      type="date"
                      value={end}
                      onChange={(e) => setEnd(e.target.value)}
                      className="bg-white/[0.03] border border-line rounded-lg px-2.5 py-1.5 text-xs text-content-strong focus:outline-none focus:border-accent-500/50 transition"
                    />
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Log Scale Toggle */}
          <button
            onClick={() => setLogScale(!logScale)}
            className={`px-3 py-1 rounded-lg text-xs font-medium border transition-all ${
              logScale
                ? 'bg-accent-500/20 text-accent-400 border-accent-500/30'
                : 'bg-canvas border-line text-content-muted hover:text-content hover:bg-surface-hover'
            }`}
          >
            LOG
          </button>

          {/* Loading Spinner — dar ekranda "Araçlar" düğmesinin yanındaki
              kopyası görünür (bu satır kapalıyken de haber verebilsin diye). */}
          {loading && (
            <div className="ml-1 hidden text-accent-400 animate-spin bar:block">
              <Loader2 className="w-4 h-4" />
            </div>
          )}
        </div>
      </div>
      </div>

      {/* Dikey Çizim Toolbarı - Yüzen Kontrol Paneli Araç Çubuğunun Altında
          Konumlandırılmıştır.

          Genişlik `max-w` ile sınırlanır, `right-2` ile DEĞİL: sağa kadar
          uzatılan şeffaf bir sütun, grafiğin o yatay bandındaki sürükleme ve
          yakınlaştırmayı yutardı. İçindeki şerit gerekirse kendi içinde
          yatay kayar. */}
      <div
        className="absolute z-20 flex flex-col items-start gap-1.5"
        /* Replay'de grafik alanının içine, sol paneli örtmeyecek şekilde
           taşınır. */
        style={
          chartOffset
            ? {
                top: chartOffset.top + 8,
                left: chartOffset.left + 8,
                maxWidth: `calc(100% - ${chartOffset.left + 16}px)`,
              }
            : { top: 62, left: 8, maxWidth: 'calc(100% - 1rem)' }
        }
      >
        <DrawingToolbar
          activeTool={activeTool}
          snapEnabled={snapEnabled}
          drawingCount={drawingsRef.current.filter(d => d.tool !== 'ruler').length}
          onChangeTool={changeTool}
          onToggleSnap={toggleSnap}
          onClearAll={clearAll}
        />
        {selectedDrawing ? (
          <DrawingEditPanel
            title={`Düzenle (${TOOL_CONFIG[selectedDrawing.tool]?.label || 'Çizim'}):`}
            options={editOptions}
            onChange={updateSelectedOptions}
            onDelete={deleteSelected}
            isRuler={selectedDrawing.tool === 'ruler'}
            tool={selectedDrawing.tool}
          />
        ) : activeTool !== 'pointer' ? (
          <DrawingEditPanel
            title={`Stil (${TOOL_CONFIG[activeTool]?.label || 'Araç'}):`}
            options={editOptions}
            onChange={updateSelectedOptions}
            isRuler={activeTool === 'ruler'}
            tool={activeTool}
          />
        ) : null}

        {/* Göstergeler İçin Canlı Lejant ve Hızlı Ayarlar (TradingView Tarzı) — çizim
            araç çubuğunun altında, aynı sütunda; üst üste binmesin diye ayrı bir
            absolute katman değil, bu sütunun bir parçası. Kıyaslama sembolleri
            (sağ tık menüsünden eklenenler) de aynı lejantın parçasıdır ve her
            zaman listenin en altında yer alır. */}
        {(() => {
          const shouldCollapse = legendIndicatorKeys.length > 0 || compareState.items.length > 0;
          const showItems = shouldCollapse && isLegendExpanded;

          return (
            <div className="flex flex-col gap-1.5 pointer-events-auto items-start">
              {shouldCollapse && (
                <button
                  type="button"
                  title={isLegendExpanded ? 'Göstergeleri Gizle' : 'Göstergeleri Göster'}
                  onClick={() => setIsLegendExpanded((v) => !v)}
                  className="flex items-center justify-center w-5 h-5 rounded-md bg-canvas border border-line text-content-muted hover:text-accent-400 hover:border-accent-500/30 transition-colors shadow-md backdrop-blur-md cursor-pointer"
                >
                  <ChevronRight className={`w-3 h-3 transition-transform ${isLegendExpanded ? 'rotate-90' : ''}`} />
                </button>
              )}
              {showItems &&
                legendIndicatorKeys.map((key) => {
                  const conf = indicatorSettings[key] as LegendIndicatorConfig;
                  // `legendIndicatorKeys` yalnızca ema*/bb içeriyor: bb bir
                  // bant grubu, diğerleri tek sayı.
                  const val = latestIndicatorValues[key] as
                    | number
                    | null
                    | { upper: number; middle: number; lower: number }
                    | undefined;
                  const label = key === 'bb' ? `BB (${conf.period}, ${conf.stdDev})` : `EMA ${conf.period}`;
                  const color = key === 'bb' ? conf.upperColor : conf.color;
                  const isHidden = !!hiddenIndicators[key];

                  return (
                    <div
                      key={key}
                      className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-canvas border border-line text-2xs shadow-md backdrop-blur-md select-none text-content-strong transition-opacity ${
                        isHidden ? 'opacity-45' : ''
                      }`}
                    >
                      <span
                        className="w-2 h-2 rounded-full shrink-0"
                        style={{ backgroundColor: isHidden ? 'transparent' : color, border: `1px solid ${color}` }}
                      />
                      <span className={`font-medium ${isHidden ? 'text-content-muted line-through decoration-line-strong' : 'text-content'}`}>
                        {label}
                      </span>
                      {val !== undefined && val !== null && (
                        <span className="font-mono text-content-muted text-2xs">
                          {typeof val === 'number' ? formatPriceLabel(val) : formatPriceLabel(val.upper)}
                        </span>
                      )}
                      <button
                        type="button"
                        title={isHidden ? `${label} Göster` : `${label} Gizle`}
                        onClick={() => toggleIndicatorVisibility(key)}
                        className={`p-0.5 transition-colors cursor-pointer ${
                          isHidden ? 'text-content-faint hover:text-content' : 'text-content-muted hover:text-accent-400'
                        }`}
                      >
                        {isHidden ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                      </button>
                      <button
                        type="button"
                        title={`${label} Ayarları`}
                        onClick={() => setEditingIndicator(key)}
                        className="p-0.5 text-content-muted hover:text-accent-400 transition-colors cursor-pointer"
                      >
                        <Settings2 className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        title="Kapat"
                        onClick={() => removeIndicator(key)}
                        className="p-0.5 text-content-faint hover:text-loss-400 transition-colors ml-0.5 cursor-pointer"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </div>
                  );
                })}
              {showItems &&
                compareState.items.map((item) => {
                  const pct = compareStats[item.id];
                  const isLoading = compareLoadingIds.includes(item.id);

                  return (
                    <div
                      key={item.id}
                      className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-canvas border border-line text-2xs shadow-md backdrop-blur-md select-none text-content-strong transition-opacity ${
                        item.visible ? '' : 'opacity-45'
                      }`}
                    >
                      <span
                        className="w-2 h-2 rounded-full shrink-0"
                        style={{
                          backgroundColor: item.visible ? item.color : 'transparent',
                          border: `1px solid ${item.color}`,
                        }}
                      />
                      <span
                        className={`font-medium font-mono ${
                          item.visible ? 'text-content' : 'text-content-muted line-through decoration-line-strong'
                        }`}
                      >
                        {item.symbol}
                      </span>
                      {isLoading ? (
                        <Loader2 className="w-3 h-3 text-content-muted animate-spin" />
                      ) : pct !== undefined ? (
                        <span
                          className={`font-mono text-2xs ${pct >= 0 ? 'text-profit-400' : 'text-loss-400'}`}
                        >
                          {formatPercent(pct, { signed: true })}
                        </span>
                      ) : (
                        <span className="font-mono text-2xs text-content-faint">veri yok</span>
                      )}
                      <button
                        type="button"
                        title={item.visible ? `${item.symbol} Gizle` : `${item.symbol} Göster`}
                        onClick={() => compareStore.toggleVisible(item.id)}
                        className={`p-0.5 transition-colors cursor-pointer ${
                          item.visible ? 'text-content-muted hover:text-accent-400' : 'text-content-faint hover:text-content'
                        }`}
                      >
                        {item.visible ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
                      </button>
                      <button
                        type="button"
                        title={`${item.symbol} Ayarları`}
                        onClick={() => setEditingCompareId(item.id)}
                        className="p-0.5 text-content-muted hover:text-accent-400 transition-colors cursor-pointer"
                      >
                        <Settings2 className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        title="Kıyaslamadan Kaldır"
                        onClick={() => compareStore.remove(item.id)}
                        className="p-0.5 text-content-faint hover:text-loss-400 transition-colors ml-0.5 cursor-pointer"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </div>
                  );
                })}
            </div>
          );
        })()}
      </div>

      {/* Durum Gösterge Katmanları */}
      {loading && (
        <div className="absolute inset-0 bg-canvas backdrop-blur-xs z-20 flex flex-col items-center justify-center gap-3 text-content-strong">
          <Loader2 className="w-10 h-10 text-accent-400 animate-spin" />
          <span className="text-content text-sm font-medium">Piyasa verileri yükleniyor...</span>
        </div>
      )}

      {error && !loading && (
        <div className="absolute inset-0 bg-canvas z-20 flex items-center justify-center p-4 text-content-strong">
          <div className="flex flex-col items-center text-center max-w-md p-6 space-y-3">
            <div className="p-3 bg-loss-500/10 border border-loss-500/20 rounded-full text-loss-400">
              <AlertCircle className="w-8 h-8" />
            </div>
            <h3 className="text-lg font-medium text-loss-300">Veri Yüklenemedi</h3>
            <p className="text-content text-sm leading-relaxed">{error}</p>
            <p className="text-content-faint text-xs">
              Lütfen İnternet bağlantınızı kontrol edin veya yukarıdaki sembol aramasından başka bir parite seçin.
            </p>
          </div>
        </div>
      )}

      {!error && data.length === 0 && !loading && (
        <div className="absolute inset-0 bg-canvas z-20 flex items-center justify-center p-4 text-content-strong">
          <div className="flex flex-col items-center text-center max-w-sm p-6 space-y-3">
            <div className="p-3 bg-white/[0.03] border border-line rounded-full text-content-muted">
              <BarChart3 className="w-8 h-8 text-accent-400" />
            </div>
            {emptyMessage ? (
              <>
                <h3 className="text-lg font-medium text-content-strong" data-testid="chart-empty">
                  Bu aralıkta veri yok
                </h3>
                <p className="text-content-muted text-sm leading-relaxed">{emptyMessage}</p>
              </>
            ) : (
              <>
                <h3 className="text-lg font-medium text-content-strong">Grafik Yüklenmeye Hazır</h3>
                <p className="text-content-muted text-sm leading-relaxed">
                  Yukarıdaki kontrol panelinden sembol (örn: BTCUSDT, THYAO, AAPL) veya zaman dilimi seçin.
                </p>
              </>
            )}
          </div>
        </div>
      )}

      {/* Replay düzeni (Faz 4): üstte yatay geçmiş şeridi, altında solda
          kontrol + manuel işlem paneli, sağda grafik.

          Eskiden bu üçü grafiğin ortasında yüzüyor ve mumları örtüyordu. Artık
          hiçbiri grafiğin üstüne binmez: çerçeve kendi içinde yer paylaştırır,
          grafiğe kalan alan (`replayChartSlotRef`) ölçülür ve grafik kutusu
          oraya kaydırılır (bkz. `chartOffset`). Çerçevenin kendisi tıklamayı
          geçirir; yalnızca şerit ve panel etkileşimlidir. */}
      {replayState.isReplayActive && (
        <div className="pointer-events-none absolute top-[62px] left-2 right-2 bottom-2 z-30 flex flex-col gap-2">
          {!replayState.isSelectingCutoff && (
            <div className="pointer-events-auto">
              <ReplayHistoryPanel symbol={symbol} />
            </div>
          )}
          <div className="flex min-h-0 flex-1 gap-2">
            <div
              data-testid="replay-side-panel"
              data-collapsed={isReplayPanelCollapsed || undefined}
              className={`pointer-events-auto flex ${
                isReplayPanelCollapsed ? 'w-11' : 'w-[200px]'
              } shrink-0 flex-col overflow-y-auto rounded-xl border border-line bg-canvas text-content-strong shadow-2xl select-none animate-fadeIn`}
            >
              {/* Daraltılmış hâl: dikey ikon şeridi. Yalnızca en sık
                  kullanılan eylemler; gerisi için panel açılır. */}
              {isReplayPanelCollapsed && (
                <div className="flex flex-col items-center gap-1 p-1.5">
                  <button
                    onClick={() => setIsReplayPanelCollapsed(false)}
                    title="Paneli aç"
                    aria-label="Replay panelini aç"
                    className="flex h-8 w-8 items-center justify-center rounded-md text-content-muted hover:bg-white/[0.08] hover:text-content-strong"
                  >
                    <PanelLeftOpen className="h-4 w-4" />
                  </button>
                  <div className="my-0.5 h-px w-6 bg-line" aria-hidden="true" />
                  <button
                    onClick={handleTogglePlay}
                    disabled={replayAtEnd}
                    title={replayState.isPlaying ? 'Durdur (P)' : 'Oynat (P)'}
                    aria-label={replayState.isPlaying ? 'Durdur' : 'Oynat'}
                    className={`flex h-8 w-8 items-center justify-center rounded-md disabled:cursor-not-allowed disabled:opacity-30 ${
                      replayState.isPlaying
                        ? 'bg-accent-500/20 text-accent-400'
                        : 'bg-ink-50 text-ink-950 hover:bg-accent-300'
                    }`}
                  >
                    {replayState.isPlaying ? (
                      <Pause className="h-4 w-4 fill-current" />
                    ) : (
                      <Play className="ml-px h-4 w-4 fill-current" />
                    )}
                  </button>
                  <button
                    onClick={handleStepForward}
                    disabled={replayState.isPlaying || replayAtEnd}
                    title="1 mum ilerlet (Space)"
                    aria-label="1 mum ilerlet"
                    className="flex h-8 w-8 items-center justify-center rounded-md text-accent-400 hover:bg-white/[0.08] disabled:cursor-not-allowed disabled:opacity-30"
                  >
                    <SkipForward className="h-4 w-4" />
                  </button>
                  <button
                    onClick={handleToggleReplayMode}
                    title="Replay Modundan Çık (X)"
                    aria-label="Replay modundan çık"
                    className="flex h-8 w-8 items-center justify-center rounded-md text-loss-400 hover:bg-loss-500/20 hover:text-loss-300"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              )}
              {/* Tam panel daraltılınca DOM'dan çıkarılmaz, yalnızca gizlenir:
                  ReplayTradePanel açık pozisyonun stop/hedef kontrolünü mum
                  ilerledikçe kendi içinde yapıyor; unmount edilse panel
                  kapalıyken stop'lar tetiklenmezdi. */}
              <div className={isReplayPanelCollapsed ? 'hidden' : 'flex flex-col'}>
              <div className="flex h-7 items-center justify-between border-b border-line pl-2.5 pr-1">
                <span className="text-2xs font-medium uppercase tracking-wide text-content-faint">Replay</span>
                <button
                  onClick={() => setIsReplayPanelCollapsed(true)}
                  title="Paneli daralt"
                  aria-label="Replay panelini daralt"
                  className="flex h-6 w-6 items-center justify-center rounded-md text-content-faint hover:bg-white/[0.08] hover:text-content-strong"
                >
                  <PanelLeftClose className="h-3.5 w-3.5" />
                </button>
              </div>
              <ReplayControls
                totalBars={data.length}
                onStepForward={handleStepForward}
                onTogglePlay={handleTogglePlay}
                onStartSelection={handleStartSelection}
                onExitReplay={handleToggleReplayMode}
                onResetToCutoff={handleResetToCutoff}
              />
              {!replayState.isSelectingCutoff && data.length > 0 && (
                <ReplayTradePanel
                  symbol={symbol}
                  provider={provider}
                  timeframe={timeframe}
                  currentPrice={
                    data[Math.min(replayState.currentIndex ?? data.length - 1, data.length - 1)]?.close
                  }
                  currentBarIndex={replayState.currentIndex}
                  currentBarTime={
                    data[Math.min(replayState.currentIndex ?? data.length - 1, data.length - 1)]?.time as number
                  }
                  /* Stop/hedef kontrolü mumun yükseğine/düşüğüne bakıyor; panel
                     yalnızca kapanışı biliyordu. `visibleData` imlecin ilerisini
                     içermez, yani lookahead sızıntısı yok. */
                  bars={visibleData as ReplayBarInput[]}
                />
              )}
              </div>
            </div>
            <div ref={replayChartSlotRef} className="min-w-0 flex-1" />
          </div>
        </div>
      )}

      {/* Mum Seçim İpucu Banner */}
      {replayState.isReplayActive && replayState.isSelectingCutoff && (
        /* Zıplama animasyonu kaldırıldı: talimat şeridi zaten ekranın
           ortasında ve tek başına duruyor, hareket okumayı kolaylaştırmıyordu
           — bir kez belirmesi yeterli. */
        <div
          /* Grafik alanının altında, zaman ekseninin hemen üstünde: üstteki
             çizim araç çubuğu ve gösterge lejantlarıyla çakışmaz. */
          style={{ left: chartCenterLeft, bottom: 44 }}
          className="pointer-events-none absolute z-30 flex whitespace-nowrap -translate-x-1/2 animate-scaleUp select-none items-center gap-2 rounded-md border border-warn-500/40 bg-surface-overlay px-3.5 py-2 text-xs text-warn-300 shadow-lg">
          <Scissors className="h-3.5 w-3.5" strokeWidth={1.75} />
          <span>Kesmek istediğiniz muma grafikte tıklayın</span>
        </div>
      )}

      {/* Bilgilendirme Şeridi — hata değil: veri var ama istenen yerde değil
          (ör. replay konumu bu zaman diliminde yok, en eski muma taşındı).
          Grafiği kapatmaz; kullanıcı kapatabilir, sonraki yüklemede sıfırlanır. */}
      {notice && !loading && (
        <div
          style={{
            left: chartCenterLeft,
            width: chartOffset ? `calc(100% - ${chartOffset.left + 24}px)` : 'calc(100% - 1.5rem)',
          }}
          className="absolute bottom-3 -translate-x-1/2 z-30 max-w-xl flex items-start gap-2.5 bg-warn-500/10 border border-warn-500/30 rounded-lg px-3.5 py-2.5 shadow-2xl backdrop-blur-md">
          <AlertCircle className="w-4 h-4 text-warn-400 shrink-0 mt-0.5" />
          <span className="text-warn-100/90 text-xs leading-relaxed">{notice}</span>
          <button
            type="button"
            title="Kapat"
            onClick={onDismissNotice}
            className="p-0.5 text-warn-200/60 hover:text-warn-100 transition-colors shrink-0 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* TradingView Tarzı Çizgi Üzerinde Açılan Alarm Rozeti ve Çöp Kutusu (Trash2) */}
      {alarmOverlays.map((item) => {
        const isNearLine = currentCrosshairY !== null && Math.abs(item.y - currentCrosshairY) <= 18;

        return (
          <div
            key={item.id}
            style={{ top: `${item.y - 14 + offsetTop}px`, left: chartCenterLeft }}
            className={`absolute -translate-x-1/2 z-30 flex items-center gap-2 px-3 py-1 rounded-md bg-[#131722]/95 border border-line-strong text-content-strong text-xs font-mono font-medium shadow-2xl backdrop-blur-md transition-all duration-150 select-none group ${
              isNearLine ? 'opacity-100 scale-100 pointer-events-auto' : 'opacity-0 scale-95 pointer-events-none hover:opacity-100 hover:pointer-events-auto'
            }`}
          >
            <span>
              {item.symbol} Kesişme {item.val}
            </span>
            <button
              onClick={(e) => {
                e.stopPropagation();
                e.preventDefault();
                alertStore.deleteAlert(item.id);
              }}
              className="p-0.5 text-content hover:text-loss-400 active:scale-90 transition-colors cursor-pointer shrink-0 ml-0.5"
              title="Alarmı Sil"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          </div>
        );
      })}

      {/* (+) Butonunun Üzerindeyken Fiyat Çizgisinin Kaybolmasını Engelleyen Yatay Çizgi Overlay'i */}
      {(isHoveringPlusButton || plusMenu !== null) && currentCrosshairYRef.current !== null && (
        <div
          style={{ top: `${currentCrosshairYRef.current + offsetTop}px`, left: chartOffset?.left ?? 0 }}
          className="absolute right-[56px] border-b border-dashed border-line-strong/80 z-20 pointer-events-none"
        />
      )}

      {/* Fiyat Göstergesi Yanındaki (+) Butonu - Doğrudan DOM Ref ile 0ms Gecikmesiz Konumlandırma */}
      <button
        ref={plusButtonRef}
        onMouseEnter={() => {
          isHoveringPlusButtonRef.current = true;
          setIsHoveringPlusButton(true);
        }}
        onMouseLeave={() => {
          isHoveringPlusButtonRef.current = false;
          setIsHoveringPlusButton(false);
        }}
        onClick={(e) => {
          e.stopPropagation();
          if (currentCrosshairYRef.current !== null && currentCrosshairPriceRef.current !== null) {
            setPlusMenu({ y: currentCrosshairYRef.current, price: currentCrosshairPriceRef.current });
            if (plusButtonRef.current) plusButtonRef.current.style.display = 'none';
          }
        }}
        style={{ display: 'none' }}
        className="absolute right-[76px] z-30 w-6 h-6 rounded-full bg-[#1e222d] border border-line-strong hover:border-warn-400 hover:bg-surface-hover text-content hover:text-warn-400 flex items-center justify-center shadow-xl cursor-pointer group"
        title="Alarm veya Seçenek Ekle (+)"
      >
        <Plus className="w-3.5 h-3.5 group-hover:scale-110 transition-transform" />
      </button>

      {/* Popover Menü Açıkken Dışarı Tıklama Yakalayıcı Backdrop */}
      {plusMenu && (
        <div
          className="absolute inset-0 z-[35] bg-transparent"
          onClick={() => setPlusMenu(null)}
          onContextMenu={(e) => {
            e.preventDefault();
            setPlusMenu(null);
          }}
        />
      )}

      {/* (+) Butonuna Tıklandığında Açılan Hızlı İşlem Menüsü Popover */}
      {plusMenu && (
        <div
          id="plus-menu-popover"
          style={{ top: `${Math.max(10, plusMenu.y - 18) + offsetTop}px` }}
          className="absolute right-[84px] z-40 w-[310px] max-w-[calc(100%-5.5rem)] bg-[#1e222d] border border-[#2a2e39] rounded-xl shadow-2xl py-1.5 text-xs animate-fadeIn select-none backdrop-blur-md"
        >
          {/* Alarm Ekle Menü Seçeneği - Modal Açmadan Doğrudan Anında Ekler */}
          <button
            onClick={async () => {
              const targetPrice = Number(plusMenu.price.toFixed(2));
              setPlusMenu(null);
              const lastPrice = fullDataRef.current.length > 0 ? fullDataRef.current[fullDataRef.current.length - 1].close : targetPrice;
              const condition = targetPrice >= lastPrice ? 'rises_above' : 'falls_below';

              try {
                await alertStore.createAlert({
                  symbol,
                  provider,
                  target_type: 'price',
                  condition,
                  threshold_value: targetPrice,
                });
              } catch (e) {
                console.error('Fast alert create error:', e);
              }
            }}
            className="w-full px-3 py-2 flex items-center justify-between text-content hover:bg-[#2a2e39] hover:text-content-strong transition group cursor-pointer"
          >
            <div className="flex items-center gap-2.5 truncate pr-2">
              <Bell className="w-4 h-4 text-[#f59e0b] shrink-0" />
              <span className="truncate">
                {formatPriceLabel(plusMenu.price)} üzerinden {symbol} için alarm ekle
              </span>
            </div>
            <span className="text-2xs text-content-muted font-mono shrink-0 bg-surface-hover px-1.5 py-0.5 rounded border border-line-strong">
              Alt + A
            </span>
          </button>
        </div>
      )}

      <div
        ref={chartContainerRef}
        className="absolute inset-0 z-10"
        style={chartOffset ? { top: chartOffset.top, left: chartOffset.left } : undefined}
      />

      {/* Alt Panel Gösterge Ayarları ve Lejantları (RSI & MACD) */}
      {(indicators.rsi || indicators.macd) && (
        <div
          className="absolute bottom-3 z-20 flex flex-wrap gap-2 pointer-events-auto"
          style={{ left: (chartOffset?.left ?? 0) + 12 }}
        >
          {indicators.rsi && (
            <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-canvas border border-line text-xs shadow-md backdrop-blur-md select-none text-content-strong">
              <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: indicatorSettings.rsi.color }} />
              <span className="font-medium text-content">
                RSI ({indicatorSettings.rsi.period}, {indicatorSettings.rsi.overbought}, {indicatorSettings.rsi.oversold})
              </span>
              {latestIndicatorValues.rsi !== undefined && latestIndicatorValues.rsi !== null && (
                <span className="font-mono font-medium text-accent-400 ml-1">
                  {latestIndicatorValues.rsi.toFixed(2)}
                </span>
              )}
              <button
                type="button"
                title="RSI Ayarlarını Aç"
                onClick={() => setEditingIndicator('rsi')}
                className="p-1 rounded hover:bg-white/[0.08] text-content-muted hover:text-accent-400 transition-colors ml-1 cursor-pointer"
              >
                <Settings2 className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                title="RSI Kapat"
                onClick={() => onToggleIndicator('rsi')}
                className="p-1 rounded hover:bg-white/[0.08] text-content-faint hover:text-loss-400 transition-colors cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {indicators.macd && (
            <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-canvas border border-line text-xs shadow-md backdrop-blur-md select-none text-content-strong">
              <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: indicatorSettings.macd.macdColor }} />
              <span className="font-medium text-content">
                MACD ({indicatorSettings.macd.fastPeriod}, {indicatorSettings.macd.slowPeriod}, {indicatorSettings.macd.signalPeriod})
              </span>
              {latestIndicatorValues.macd && (
                <span className="font-mono text-2xs text-content ml-1 flex items-center gap-1">
                  <span className="text-accent-400">{latestIndicatorValues.macd.macd.toFixed(2)}</span>
                  <span className="text-warn-400">{latestIndicatorValues.macd.signal.toFixed(2)}</span>
                </span>
              )}
              <button
                type="button"
                title="MACD Ayarlarını Aç"
                onClick={() => setEditingIndicator('macd')}
                className="p-1 rounded hover:bg-white/[0.08] text-content-muted hover:text-accent-400 transition-colors ml-1 cursor-pointer"
              >
                <Settings2 className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                title="MACD Kapat"
                onClick={() => onToggleIndicator('macd')}
                className="p-1 rounded hover:bg-white/[0.08] text-content-faint hover:text-loss-400 transition-colors cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>
      )}

      {/* Gösterge Ayarları Modal Penceresi */}
      <IndicatorSettingsModal
        isOpen={!!editingIndicator}
        indicatorKey={editingIndicator}
        onClose={() => setEditingIndicator(null)}
      />

      {/* Kıyaslama Sembolü Ayarları Modal Penceresi */}
      <CompareSettingsModal
        isOpen={!!editingCompareId}
        compareId={editingCompareId}
        onClose={() => setEditingCompareId(null)}
      />

      {/* Sembol Arama Modal Penceresi */}
      <SymbolSearchModal
        isOpen={isSearchModalOpen}
        onClose={() => setIsSearchModalOpen(false)}
        onSelectSymbol={(newSymbol, newProvider) => {
          setSymbol(newSymbol);
          setProvider(newProvider);
        }}
        currentProvider={provider}
      />
    </div>
  );
}


