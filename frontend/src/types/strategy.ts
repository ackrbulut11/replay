/**
 * Strateji Motoru TypeScript Tipleri.
 *
 * Backend Pydantic modellerinin frontend karşılıkları.
 */

// ─── Enum Tipleri ────────────────────────────────────────────────────────────

export type OperatorType =
  | '>'
  | '<'
  | '>='
  | '<='
  | '=='
  | '!='
  | 'cross_above'
  | 'cross_below'
  | 'between'
  // Sağ operand eşik değil, "kaç bar öncesine göre" anlamındadır.
  | 'rising'
  | 'falling';

export type LogicType = 'AND' | 'OR';

export type SignalType = 'BUY' | 'SELL' | 'NEUTRAL';

export type OperandType = 'indicator' | 'price' | 'value' | 'pnl' | 'expr';

/** Aritmetik operandın desteklediği işlemler. */
export type ArithmeticOp = '+' | '-' | '*' | '/';

export type ParameterType = 'int' | 'float';

// ─── Operand Tipleri ─────────────────────────────────────────────────────────

export interface IndicatorOperand {
  type: 'indicator';
  name: string;
  period: number | string; // sayı veya parametre referansı "$fast_ema"
  field?: string;
  timeframe?: string;
  /** Kaç bar GERİDEKİ değer okunsun (0 = mevcut bar). Negatif yasak (lookahead). */
  offset?: number;
}

export interface PriceOperand {
  type: 'price';
  field: string; // open, high, low, close, volume
  timeframe?: string;
  /** Kaç bar GERİDEKİ değer okunsun (0 = mevcut bar). */
  offset?: number;
}

export interface ValueOperand {
  type: 'value';
  value: number | string; // sayı veya parametre referansı "$rsi_threshold"
}

export interface PnlOperand {
  type: 'pnl';
}

/** Aritmetik ifade: `left <op> right`. "close - 2*ATR(14)" gibi. */
export interface ExprOperand {
  type: 'expr';
  op: ArithmeticOp;
  left: Operand;
  right: Operand;
}

export type Operand =
  | IndicatorOperand
  | PriceOperand
  | ValueOperand
  | PnlOperand
  | ExprOperand;


// ─── Koşul Tipleri ───────────────────────────────────────────────────────────

export interface Condition {
  left: Operand;
  operator: OperatorType;
  right: Operand;
  right2?: Operand; // 'between' operatörü için
}

/**
 * Koşul grubu.
 *
 * `conditions` hem düz koşul hem ALT GRUP içerebilir; böylece
 * `(A VE B) VEYA (C VE D)` ifade edilebilir.
 */
export interface ConditionGroup {
  logic: LogicType;
  conditions: Array<Condition | ConditionGroup>;
}

/** Bir öğe alt grup mu, düz koşul mu? (backend `is_condition_group` ile aynı ölçüt) */
export function isConditionGroup(item: Condition | ConditionGroup): item is ConditionGroup {
  return (item as ConditionGroup).conditions !== undefined;
}

// ─── Parametre Tipi ──────────────────────────────────────────────────────────

export interface StrategyParameter {
  name: string;
  type: ParameterType;
  default: number;
  min?: number;
  max?: number;
  description?: string;
}

// ─── Timeframe Filtre ────────────────────────────────────────────────────────

export interface TimeframeFilter {
  timeframe: string;
  logic: LogicType;
  conditions: Array<Condition | ConditionGroup>;
}

// ─── Strateji Modeli ─────────────────────────────────────────────────────────

export interface Strategy {
  id: string;
  name: string;
  description: string;
  version: number;
  created_at: string;
  updated_at: string;
  parameters: StrategyParameter[];
  entry_rules: ConditionGroup;
  exit_rules: ConditionGroup;
  timeframe_filters: TimeframeFilter[];
  allow_short?: boolean;
  take_profit_pct?: number | null;
  stop_loss_pct?: number | null;
  /** Sinyal ile emrin gerçekleşmesi arasındaki mum sayısı. 1 = kural uyumlu, 0 = intrabar. */
  bar_delay?: number;
  /** Her bacak için komisyon, baz puan (1 bps = %0,01). */
  commission_bps?: number;
  /** Emrin istenen fiyattan ne kadar kötü dolduğu (bps). */
  slippage_bps?: number;
}

// ─── API İstek/Yanıt Tipleri ─────────────────────────────────────────────────

export interface StrategyCreateRequest {
  name: string;
  description?: string;
  parameters?: StrategyParameter[];
  entry_rules?: ConditionGroup;
  exit_rules?: ConditionGroup;
  timeframe_filters?: TimeframeFilter[];
  allow_short?: boolean;
  take_profit_pct?: number | null;
  stop_loss_pct?: number | null;
  /** Sinyal ile emrin gerçekleşmesi arasındaki mum sayısı. 1 = kural uyumlu, 0 = intrabar. */
  bar_delay?: number;
  /** Her bacak için komisyon, baz puan (1 bps = %0,01). */
  commission_bps?: number;
  /** Emrin istenen fiyattan ne kadar kötü dolduğu (bps). */
  slippage_bps?: number;
}

export interface StrategyUpdateRequest {
  name?: string;
  description?: string;
  parameters?: StrategyParameter[];
  entry_rules?: ConditionGroup;
  exit_rules?: ConditionGroup;
  timeframe_filters?: TimeframeFilter[];
  allow_short?: boolean;
  take_profit_pct?: number | null;
  stop_loss_pct?: number | null;
  /** Sinyal ile emrin gerçekleşmesi arasındaki mum sayısı. 1 = kural uyumlu, 0 = intrabar. */
  bar_delay?: number;
  /** Her bacak için komisyon, baz puan (1 bps = %0,01). */
  commission_bps?: number;
  /** Emrin istenen fiyattan ne kadar kötü dolduğu (bps). */
  slippage_bps?: number;
}

/** Pozisyon boyutlandırma kuralı. */
export type SizingMode = 'fixed_units' | 'fixed_cash' | 'percent_equity' | 'risk_percent';

export interface PositionSizing {
  mode: SizingMode;
  /** Anlamı moda göre değişir: adet / tutar / bakiye yüzdesi / risk yüzdesi. */
  value: number;
}

export interface EvaluateRequest {
  symbol: string;
  provider: string;
  timeframe: string;
  start?: string;
  end?: string;
  limit_bars?: number;
  allow_short?: boolean;
  param_overrides?: Record<string, number>;
  /** Nakit simülasyonu için başlangıç bakiyesi. */
  starting_balance?: number;
  sizing?: PositionSizing;
}

export interface SignalResult {
  /** Emrin GERÇEKLEŞTİĞİ mumun zamanı. */
  timestamp: number;
  signal: SignalType;
  price?: number;
  conditions_met: string[];
  entry_price?: number;
  pnl_percent?: number;
  /** Sinyali ÜRETEN kapanmış mumun zamanı; bar_delay=0 iken timestamp ile aynı. */
  signal_timestamp?: number;
}

/** `reports/performance_report.py` çıktısı. Tanımsız metrikler null döner. */
export interface PerformanceReport {
  total_trades: number;
  winning_trades: number;
  losing_trades: number;
  breakeven_trades: number;
  win_rate: number | null;
  loss_rate: number | null;
  net_profit: number;
  net_profit_pct: number | null;
  weighted_return_pct: number | null;
  gross_profit: number;
  gross_loss: number;
  profit_factor: number | null;
  average_win: number | null;
  average_loss: number | null;
  expectancy: number | null;
  largest_win: number | null;
  largest_loss: number | null;
  max_drawdown: number;
  max_drawdown_pct: number | null;
  sharpe_ratio: number | null;
  starting_balance: number;
  ending_balance: number;
  equity_curve: number[];
}

export interface BuyAndHoldResult {
  return_pct: number | null;
  entry_price: number | null;
  exit_price: number | null;
}

export interface EvaluateResponse {
  strategy_id: string;
  strategy_name: string;
  symbol: string;
  provider: string;
  timeframe: string;
  total_bars: number;
  signals: SignalResult[];
  buy_count: number;
  sell_count: number;
  total_trades?: number;
  winning_trades?: number;
  losing_trades?: number;
  win_rate?: number;
  total_pnl_percent?: number;
  /** Sharpe, drawdown, profit factor, bakiye eğrisi. */
  performance?: PerformanceReport | null;
  /** Aynı dönemde al-tut getirisi. */
  buy_and_hold?: BuyAndHoldResult | null;
  /** Stratejinin al-tut'a göre farkı. Pozitifse strateji öndedir. */
  outperformance_pct?: number | null;
  /**
   * Test aralığının sonunda hâlâ açık olan pozisyon.
   *
   * METRİKLERİN DIŞINDADIR: kâr/zararı gerçekleşmemiştir, bu yüzden
   * `total_pnl_percent`/`win_rate`/Sharpe onu saymaz. Gösterilmesinin sebebi,
   * al-tut benzeri bir stratejinin aksi halde "0 işlem, %0 getiri" görünmesi.
   */
  open_position?: OpenPositionInfo | null;
  /**
   * Sunucu bu sonucu yeniden hesaplamadan, aynı girdilerle (strateji, istek,
   * veri içeriği) daha önce üretilmiş kayıttan döndürdü.
   */
  from_cache?: boolean;
  /**
   * Test tamamlandı ama bir kısıtla — hata değil, sonucun üstünde uyarı
   * (ör. `fewer_bars`: istenenden az mum bulundu). Bkz. backend
   * `_coverage_warnings`.
   */
  warnings?: EvaluateWarning[];
}

export interface EvaluateWarning {
  code: string;
  message: string;
  requested?: number | string;
  actual?: number | string;
}

export interface OpenPositionInfo {
  side: 'LONG' | 'SHORT';
  entry_price: number;
  entry_timestamp: number | null;
  entry_bar_index: number | null;
  last_price: number;
  /** Maliyetler düşülmüş; şimdi kapatılsa elde kalacak yüzde. */
  unrealized_pnl_percent: number;
  bars_held: number;
}

export interface SingleEvaluationLogItem {
  id: string;
  strategy_id: string;
  strategy_name: string;
  symbol: string;
  provider: string;
  timeframe: string;
  executed_at: string;
  total_bars: number;
  total_trades: number;
  win_rate: number;
  total_pnl_percent: number;
  /** Testi üreten istek parametreleri — geçmişten seçilince form bu değerlerle geri yüklenir. */
  request?: EvaluateRequest;
  /** Testin tam sonucu (sinyaller dahil) — değerlendirme paneli bunu birebir gösterir. */
  result: EvaluateResponse;
}

// ─── İndikatör Bilgisi ───────────────────────────────────────────────────────

export interface IndicatorInfo {
  name: string;
  display_name: string;
  category: string;
  default_period: number;
  min_period: number;
  max_period: number;
  fields: string[];
  /**
   * Periyot kavramı var mı? Mum formasyonları (yutan mum, doji, çekiç) 1–3
   * barlıktır ve periyot almaz; koşul editörü onlarda anlamsız bir "Periyot"
   * kutusu çizmesin diye backend bunu açıkça bildiriyor. Eski yanıtlarda alan
   * yok — tanımsızsa `true` varsayılır.
   */
  uses_period?: boolean;
}

/** Koşulun geçmişte doğru olduğu bitişik bar aralığı (Faz 3.5 örüntü arama). */
export interface PatternRegion {
  start_index: number;
  end_index: number;
  start_time: number;
  end_time: number;
  bar_count: number;
  conditions_met: string[];
}

export interface PatternSearchResponse {
  symbol: string;
  provider: string;
  timeframe: string;
  total_bars: number;
  total_bars_scanned: number;
  /** Eşleşen BAR sayısı. */
  match_count: number;
  /** Bitişik BÖLGE sayısı — kırpılsa bile tam sayı. */
  region_count: number;
  regions: PatternRegion[];
  /** Liste `max_regions`'ta kırpıldı mı? */
  truncated: boolean;
}

// ─── Operatör Listesi ────────────────────────────────────────────────────────

export const OPERATORS: { value: OperatorType; label: string; description: string }[] = [
  { value: '>', label: '>', description: 'Büyüktür' },
  { value: '<', label: '<', description: 'Küçüktür' },
  { value: '>=', label: '≥', description: 'Büyük eşit' },
  { value: '<=', label: '≤', description: 'Küçük eşit' },
  { value: '==', label: '=', description: 'Eşittir' },
  { value: '!=', label: '≠', description: 'Eşit değil' },
  { value: 'cross_above', label: '↗ Yukarı Kesişim', description: 'Yukarı kesişim' },
  { value: 'cross_below', label: '↘ Aşağı Kesişim', description: 'Aşağı kesişim' },
  { value: 'between', label: '⟷ Arada', description: 'Arada (between)' },
];

export const PRICE_FIELDS = ['close', 'open', 'high', 'low', 'volume'];

export const TIMEFRAMES = ['1m', '5m', '15m', '1h', '4h', '1d', '1w'];

// ─── Yardımcılar ─────────────────────────────────────────────────────────────

export function createEmptyCondition(): Condition {
  return {
    left: { type: 'indicator', name: 'EMA', period: 20 },
    operator: '>',
    right: { type: 'indicator', name: 'EMA', period: 50 },
  };
}

export function createEmptyConditionGroup(): ConditionGroup {
  return {
    logic: 'AND',
    conditions: [],
  };
}

export function createEmptyStrategy(): StrategyCreateRequest {
  return {
    name: '',
    description: '',
    parameters: [],
    entry_rules: createEmptyConditionGroup(),
    exit_rules: createEmptyConditionGroup(),
    timeframe_filters: [],
    allow_short: false,
  };
}

// ─── Çoklu Sembol Tarama Tipleri ──────────────────────────────────────────────

export interface BatchEvaluateRequest {
  symbols: string[];
  provider: string;
  timeframe: string;
  start?: string;
  end?: string;
  limit_bars?: number;
  allow_short?: boolean;
  param_overrides?: Record<string, number>;
}

export interface BatchEvaluateResultItem {
  symbol: string;
  total_bars: number;
  buy_count: number;
  sell_count: number;
  total_trades: number;
  winning_trades: number;
  losing_trades: number;
  win_rate: number;
  total_pnl_percent: number;
  last_signal?: string | null;
  last_signal_time?: number | null;
  /**
   * Risk metrikleri — backend bunları zaten döndürüyordu ama tip tanımında
   * olmadıkları için tabloya hiç çıkmıyorlardı. Getiriyi tek başına göstermek
   * yanıltıcı: aynı getiriyi %60 düşüşle alan strateji aynı strateji değildir.
   */
  max_drawdown_pct?: number | null;
  profit_factor?: number | null;
  sharpe_ratio?: number | null;
  buy_and_hold_pct?: number | null;
  outperformance_pct?: number | null;
  /** Tarama sonunda hâlâ açık pozisyon (metriklere girmez, bkz. OpenPositionInfo). */
  open_side?: 'LONG' | 'SHORT' | null;
  open_pnl_percent?: number | null;
  error?: string | null;
}

/** Tarama durumu: "running" arka planda devam ediyor, "done"/"error" tamamlandı. */
/** `cancelled`: kullanıcı durdurdu; o ana kadar taranan sembollerin sonuçları korunur. */
export type ScanStatus = 'running' | 'done' | 'error' | 'cancelled';

export interface ScanHistoryItem {
  scan_id: string;
  strategy_id: string;
  strategy_name: string;
  provider: string;
  timeframe: string;
  created_at: string;
  scanned_count: number;
  total_symbols?: number | null;
  status: ScanStatus;
  error?: string | null;
  results: BatchEvaluateResultItem[];
}

export interface SaveScanRequest {
  provider: string;
  timeframe: string;
  results: BatchEvaluateResultItem[];
}

