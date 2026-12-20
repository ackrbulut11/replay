import type {
  IPrimitivePaneView,
  IPrimitivePaneRenderer,
  SeriesAttachedParameter,
  ISeriesPrimitiveBase,
  IChartApiBase,
  ISeriesApi,
  PrimitiveHoveredItem,
  SeriesType,
  Time,
  Logical,
  UTCTimestamp,
} from 'lightweight-charts';
import type { CanvasRenderingTarget2D } from 'fancy-canvas';
import type { Drawing, DrawingLineStyle, DrawingPoint, FibLevel } from './types';
import {
  HIT_THRESHOLD, LINE_STYLE_CAPABLE_TOOLS, MIN_DOTTED_LINE_WIDTH,
  FREEHAND_TOOLS, FIB_TOOLS, FIB_ANCHOR_COLOR,
  DEFAULT_FIB_RETRACEMENT_LEVELS, DEFAULT_FIB_EXTENSION_LEVELS,
} from './types';

export interface CandleData {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface PixelPoint {
  x: number;
  y: number;
}

/**
 * Ekrana düşmüş tek bir Fibonacci seviyesi.
 *
 * `y` fiyat ölçeğinden geçirilerek hesaplanır (bkz. `_fibLinesFor`); piksel
 * uzayında oranlayarak türetilmez, çünkü logaritmik ölçekte fiyat ile piksel
 * arasındaki ilişki doğrusal değildir ve seviyeler kayardı.
 */
export interface PixelFibLine {
  y: number;
  color: string;
  label: string;
}

export interface PixelDrawing {
  id?: string;
  tool: Drawing['tool'];
  points: PixelPoint[];
  color: string;
  lineWidth: number;
  opacity: number;
  lineStyle?: DrawingLineStyle;
  fillOpacity?: number;
  logicalPoints?: DrawingPoint[];
  fibLines?: PixelFibLine[];
}

/**
 * `lineStyle`'ı canvas'ın `setLineDash` deseline çevirir.
 *
 * Desen `lineWidth` ile ölçeklenir; aksi halde kalın çizgilerde boşluklar
 * kapanıp üç stil de birbirinin aynısı görünüyor. `solid` her zaman boş dizi
 * döndürür, böylece önceki çizimden kalan desen sıfırlanır.
 */
function dashPatternFor(lineStyle: DrawingLineStyle | undefined, lineWidth: number): number[] {
  const w = Math.max(1, lineWidth);
  switch (lineStyle) {
    case 'dashed':
      return [8 * w, 4 * w];
    case 'dotted':
      return [2 * w, 4 * w];
    case 'solid':
    default:
      return [];
  }
}

/**
 * Tek bir çizim için canvas durumunu sıfırdan kurar: renk yalnızca
 * `color`'dan gelir, desen yalnızca `lineStyle`'dan. Böylece bir önceki
 * çizimden (ör. pozisyon aracının kırmızı/yeşil konturu ya da cetvelin
 * kesikli deseni) sızan hiçbir stil kalmaz.
 */
function applyLineStyle(
  ctx: CanvasRenderingContext2D,
  color: string,
  lineWidth: number,
  lineStyle: DrawingLineStyle | undefined,
) {
  // Noktalı stilde 1px noktalar görünmüyor; daha önce 1px kaydedilmiş
  // çizimler de dahil olmak üzere en az MIN_DOTTED_LINE_WIDTH uygulanır.
  const w = lineStyle === 'dotted' ? Math.max(MIN_DOTTED_LINE_WIDTH, lineWidth) : lineWidth;
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = w;
  ctx.setLineDash(dashPatternFor(lineStyle, w));
  ctx.lineDashOffset = 0;
  ctx.lineCap = lineStyle === 'dotted' ? 'round' : 'butt';
  ctx.lineJoin = 'round';
}

const HANDLE_RADIUS = 5;
const HIT_RADIUS = HIT_THRESHOLD;
/**
 * Çizginin gövdesine tıklama toleransı (px). Kalın çizgilerde tolerans
 * çizginin yarı kalınlığı kadar büyür, böylece görsel olarak çizginin
 * üstündeyken tıklama her zaman algılanır.
 */
const BODY_HIT_THRESHOLD = 10;

function bodyHitThresholdFor(lineWidth: number): number {
  return Math.max(BODY_HIT_THRESHOLD, lineWidth / 2 + 5);
}

function distToSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  let t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

export function getRectHandlePositions(d: PixelDrawing): PixelPoint[] {
  if (d.points.length < 2) return [];
  const x1 = Math.min(d.points[0].x, d.points[1].x);
  const y1 = Math.min(d.points[0].y, d.points[1].y);
  const x2 = Math.max(d.points[0].x, d.points[1].x);
  const y2 = Math.max(d.points[0].y, d.points[1].y);
  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2;
  return [
    { x: x1, y: y1 }, { x: mx, y: y1 }, { x: x2, y: y1 },
    { x: x2, y: my },
    { x: x2, y: y2 }, { x: mx, y: y2 }, { x: x1, y: y2 },
    { x: x1, y: my },
  ];
}

export function getPositionHandlePositions(d: PixelDrawing): PixelPoint[] {
  if (d.points.length < 2) return [];
  const startX = d.points[0].x;
  const rightX = d.points[1].x;
  const mx = (startX + rightX) / 2;

  const yEntry = d.points[0].y;
  const yTarget = d.points[1].y;
  const yStop = d.points.length >= 3 ? d.points[2].y : (yEntry + (yEntry - yTarget) / 2);

  return [
    { x: mx, y: yTarget },   // 0: Target
    { x: mx, y: yStop },     // 1: Stop
    { x: mx, y: yEntry },    // 2: Entry
    { x: rightX, y: yEntry },// 3: Right time limit
  ];
}

/**
 * Paralel kanalın tutamaçları: dört köşe + her çizginin ortasında birer tane.
 *
 * Kanal üç noktayla saklanır (taban çizginin iki ucu + ofset çizginin
 * başlangıcı); dördüncü köşe taban çizginin yön vektörü eklenerek türetilir,
 * böylece iki çizgi tanım gereği paralel kalır.
 */
export function getChannelHandlePositions(d: PixelDrawing): PixelPoint[] {
  if (d.points.length < 3) return [];
  const dx = d.points[1].x - d.points[0].x;
  const dy = d.points[1].y - d.points[0].y;
  const offsetEnd = { x: d.points[2].x + dx, y: d.points[2].y + dy };
  return [
    d.points[0],
    d.points[1],
    d.points[2],
    offsetEnd,
    { x: (d.points[0].x + d.points[1].x) / 2, y: (d.points[0].y + d.points[1].y) / 2 },
    { x: (d.points[2].x + offsetEnd.x) / 2, y: (d.points[2].y + offsetEnd.y) / 2 },
  ];
}

export const RECT_HANDLE_LABELS = ['tl', 't', 'tr', 'r', 'br', 'b', 'bl', 'l'];
export const POSITION_HANDLE_LABELS = ['target', 'stop', 'entry', 'right'];
export const CHANNEL_HANDLE_LABELS = ['start', 'end', 'offsetStart', 'offsetEnd', 'baseMid', 'offsetMid'];

/**
 * Orta tutamaçlar kare çizilir ve köşelerden farklı davranır: ilgili çizgiyi
 * paralelliği bozmadan yukarı/aşağı kaydırır, yani kanalı genişletir/daraltır.
 */
const CHANNEL_MID_HANDLES: ReadonlySet<number> = new Set([4, 5]);

function getHandlePositions(d: PixelDrawing): PixelPoint[] {
  if (d.tool === 'rectangle' || d.tool === 'ruler') return getRectHandlePositions(d);
  if (d.tool === 'longPosition' || d.tool === 'shortPosition') return getPositionHandlePositions(d);
  if (d.tool === 'parallelChannel') return getChannelHandlePositions(d);
  // Serbest el çiziminde yüzlerce nokta var; her birine tutamaç koymak hem
  // ekranı doldurur hem de vuruş testini anlamsızlaştırır. Kalem seçilebilir
  // ve silinebilir, ama noktaları tek tek taşınmaz.
  if (FREEHAND_TOOLS.has(d.tool)) return [];
  return d.points;
}

function formatNumberTR(val: number, decimals: number = 2): string {
  const parts = val.toFixed(decimals).split('.');
  const intPart = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  if (decimals > 0 && parts[1]) {
    const dec = parts[1].replace(/0+$/, '');
    if (dec.length > 0) return `${intPart},${dec}`;
    return intPart;
  }
  return intPart;
}

/** Etiketlerde okunabilir ondalık sayısı: ucuz paritelerde 2 hane yetmiyor. */
function priceDecimalsFor(price: number): number {
  const abs = Math.abs(price);
  if (abs >= 100) return 2;
  if (abs >= 1) return 4;
  return 6;
}

/**
 * Bir Fibonacci seviyesinin fiyatı.
 *
 * Düzeltme iki noktayla ölçülür: oran 0 hareketin **bitişine** (p1), oran 1
 * başlangıcına (p0) denk gelir — dipten tepeye çizildiğinde %0'ın tepede
 * çıkması beklenen davranıştır.
 *
 * Uzantı trend tabanlıdır: A→B hareketinin boyu C noktasından ileri taşınır.
 */
export function fibLevelPrice(
  tool: Drawing['tool'],
  points: DrawingPoint[],
  level: number,
): number | null {
  if (tool === 'fibRetracement') {
    if (points.length < 2) return null;
    return points[1].price + (points[0].price - points[1].price) * level;
  }
  if (tool === 'fibExtension') {
    if (points.length < 3) return null;
    return points[2].price + (points[1].price - points[0].price) * level;
  }
  return null;
}

function fibLevelLabel(level: number, price: number): string {
  const pct = formatNumberTR(level * 100, 1);
  return `${pct}%  ${formatNumberTR(price, priceDecimalsFor(price))}`;
}

function drawRoundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + h - r);
  ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.lineTo(x + r, y + h);
  ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
}

function drawArrowHead(ctx: CanvasRenderingContext2D, fromX: number, fromY: number, toX: number, toY: number, size: number = 8) {
  const angle = Math.atan2(toY - fromY, toX - fromX);
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(toX, toY);
  ctx.lineTo(
    toX - size * Math.cos(angle - Math.PI / 6),
    toY - size * Math.sin(angle - Math.PI / 6)
  );
  ctx.lineTo(
    toX - size * Math.cos(angle + Math.PI / 6),
    toY - size * Math.sin(angle + Math.PI / 6)
  );
  ctx.closePath();
  ctx.fillStyle = ctx.strokeStyle;
  ctx.fill();
  ctx.restore();
}

function computeRulerStats(p1: DrawingPoint, p2: DrawingPoint, candles: CandleData[]) {
  const price1 = p1.price;
  const price2 = p2.price;
  const priceDiff = price2 - price1;
  const pricePercent = price1 !== 0 ? (priceDiff / price1) * 100 : 0;

  const absPrice = Math.abs(price1);
  let tickSize = 0.01;
  if (absPrice >= 10000) tickSize = 0.1;
  else if (absPrice >= 100) tickSize = 0.01;
  else if (absPrice >= 1) tickSize = 0.001;
  else tickSize = 0.00001;

  const ticks = Math.round(Math.abs(priceDiff) / tickSize);

  const priceDiffFormatted = formatNumberTR(Math.abs(priceDiff), 1);
  const percentFormatted = formatNumberTR(Math.abs(pricePercent), 2);
  const ticksFormatted = formatNumberTR(ticks, 0);

  const line1 = `${priceDiff < 0 ? '-' : ''}${priceDiffFormatted} (${pricePercent < 0 ? '-' : ''}${percentFormatted}%) ${ticksFormatted}`;

  const t1 = p1.time;
  const t2 = p2.time;
  const minTime = Math.min(t1, t2);
  const maxTime = Math.max(t1, t2);

  let barCount = 0;
  let volumeSum = 0;

  if (candles.length > 0) {
    for (const c of candles) {
      if (c.time >= minTime && c.time <= maxTime) {
        barCount++;
        volumeSum += c.volume || 0;
      }
    }
  }

  if (barCount === 0) barCount = 1;

  const durationSec = Math.abs(t2 - t1);
  const seconds = durationSec > 1e11 ? Math.floor(durationSec / 1000) : durationSec;
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);

  let durationStr = '';
  if (days > 0) {
    durationStr = `${days}g`;
  } else if (hours > 0) {
    durationStr = `${hours}sa`;
  } else if (minutes > 0) {
    durationStr = `${minutes}dk`;
  } else {
    durationStr = `${seconds}s`;
  }

  const line2 = `${barCount} çubukta, ${durationStr}`;

  let volStr = '';
  if (volumeSum >= 1e9) {
    volStr = formatNumberTR(volumeSum / 1e9, 2) + ' B';
  } else if (volumeSum >= 1e6) {
    volStr = formatNumberTR(volumeSum / 1e6, 2) + ' M';
  } else if (volumeSum >= 1e3) {
    volStr = formatNumberTR(volumeSum / 1e3, 2) + ' K';
  } else {
    volStr = formatNumberTR(volumeSum, 0);
  }

  const line3 = `Hacim ${volStr}`;

  return { line1, line2, line3, isPositive: priceDiff >= 0 };
}

class DrawingsPaneRenderer implements IPrimitivePaneRenderer {
  private _drawings: PixelDrawing[] = [];
  private _preview: PixelDrawing | null = null;
  private _selectedId: string | null = null;
  private _hoveredId: string | null = null;
  private _candles: CandleData[] = [];
  /** Fibonacci seviyeleri sağ kenara kadar uzatılır; genişlik draw() sırasında alınır. */
  private _width = 0;

  setDrawings(drawings: PixelDrawing[]) {
    this._drawings = drawings;
  }

  setPreview(preview: PixelDrawing | null) {
    this._preview = preview;
  }

  setSelectedId(id: string | null) {
    this._selectedId = id;
  }

  setHoveredId(id: string | null) {
    this._hoveredId = id;
  }

  setCandles(candles: CandleData[]) {
    this._candles = candles;
  }

  draw(target: CanvasRenderingTarget2D): void {
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      this._width = mediaSize.width;
      // Her çizim kendi save/restore çiftiyle tam izole edilir: bir çizimin
      // rengi, dash deseni veya globalAlpha'sı bir sonrakine sızamaz.
      for (const d of this._drawings) {
        ctx.save();
        ctx.globalAlpha = d.tool === 'ruler' ? 1 : d.opacity;
        const showHandles = d.id === this._selectedId || d.id === this._hoveredId;
        this._render(ctx, d, false, showHandles);
        ctx.restore();
      }

      if (this._preview) {
        ctx.save();
        ctx.globalAlpha = this._preview.tool === 'ruler' ? 1 : this._preview.opacity;
        this._render(ctx, this._preview, true, false);
        ctx.restore();
      }

      // Canvas durumunu tamamen temizle (reset context).
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
    });
  }

  private _render(ctx: CanvasRenderingContext2D, d: PixelDrawing, isPreview: boolean, showHandles: boolean) {
    if (d.points.length < 1) return;

    // Serbest el çizimde "önizleme" aslında kullanıcının o an çizmekte olduğu
    // çizginin kendisidir — ince kesikli bir taslağa dönüştürülürse kalem
    // bırakılana kadar çizginin gerçek hali görünmez.
    const isFreehand = FREEHAND_TOOLS.has(d.tool);
    const isSketch = isPreview && !isFreehand;

    const lw = isSketch ? 1.5 : d.lineWidth;
    // Önizleme her zaman kesikli bir "taslak" olarak gösterilir. Kalıcı çizimde
    // kullanıcının seçtiği stil yalnızca çizgi tabanlı araçlarda geçerlidir;
    // cetvel/pozisyon araçları kendi sabit stilini kullandığı için 'solid'e
    // sabitlenir, aksi halde bir önceki çizimin deseni onlara sızar.
    const effectiveStyle: DrawingLineStyle = isSketch
      ? 'dashed'
      : (LINE_STYLE_CAPABLE_TOOLS.has(d.tool) ? (d.lineStyle ?? 'solid') : 'solid');
    applyLineStyle(ctx, d.color, lw, effectiveStyle);

    switch (d.tool) {
      case 'trendLine': {
        if (d.points.length < 2) return;
        ctx.beginPath();
        ctx.moveTo(d.points[0].x, d.points[0].y);
        ctx.lineTo(d.points[1].x, d.points[1].y);
        ctx.stroke();
        break;
      }

      case 'horizontalRay': {
        ctx.beginPath();
        ctx.moveTo(d.points[0].x, d.points[0].y);
        ctx.lineTo(d.points[0].x + 99999, d.points[0].y);
        ctx.stroke();
        break;
      }

      case 'brush':
      case 'brushTemp': {
        // Tek noktalık dokunuş da görünmeli: sıfır uzunluklu bir çizgi hiçbir
        // şey çizmediği için o durumda küçük bir daire konur.
        if (d.points.length === 1) {
          ctx.beginPath();
          ctx.arc(d.points[0].x, d.points[0].y, Math.max(1, lw / 2), 0, Math.PI * 2);
          ctx.fill();
          break;
        }
        // Kalemin tutamacı yok (bkz. getHandlePositions), bu yüzden seçili ya
        // da imlecin altındaki darbe ancak çevresindeki hâle ile belli olur.
        if (showHandles) {
          ctx.save();
          ctx.setLineDash([]);
          ctx.lineCap = 'round';
          ctx.lineJoin = 'round';
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
          ctx.lineWidth = lw + 6;
          ctx.beginPath();
          ctx.moveTo(d.points[0].x, d.points[0].y);
          for (let i = 1; i < d.points.length; i++) {
            ctx.lineTo(d.points[i].x, d.points[i].y);
          }
          ctx.stroke();
          ctx.restore();
          applyLineStyle(ctx, d.color, lw, effectiveStyle);
        }

        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        ctx.moveTo(d.points[0].x, d.points[0].y);
        for (let i = 1; i < d.points.length; i++) {
          ctx.lineTo(d.points[i].x, d.points[i].y);
        }
        ctx.stroke();
        break;
      }

      case 'fibRetracement':
      case 'fibExtension': {
        if (d.points.length < 2) return;

        // Uçları birleştiren yardımcı çizgi: hangi hareketin ölçüldüğünü
        // gösterir, seviye çizgilerinden ayrılsın diye her zaman kesikli.
        ctx.save();
        applyLineStyle(ctx, FIB_ANCHOR_COLOR, Math.max(1, lw - 0.5), 'dashed');
        ctx.beginPath();
        ctx.moveTo(d.points[0].x, d.points[0].y);
        for (let i = 1; i < d.points.length; i++) {
          ctx.lineTo(d.points[i].x, d.points[i].y);
        }
        ctx.stroke();
        ctx.restore();

        const lines = d.fibLines ?? [];
        if (lines.length === 0) break;

        const startX = Math.min(...d.points.map((p) => p.x));
        const maxPointX = Math.max(...d.points.map((p) => p.x));
        // Seviyeler sağ kenara kadar uzatılır (fiyat oraya gelmeden önce
        // seviyeyi görmek gerekir); genişlik bilinmiyorsa hareketin sağına
        // makul bir pay eklenir.
        const endX = this._width > 0 ? this._width : maxPointX + 240;

        for (const line of lines) {
          if (!isFinite(line.y)) continue;
          applyLineStyle(ctx, line.color, lw, effectiveStyle);
          ctx.beginPath();
          ctx.moveTo(startX, line.y);
          ctx.lineTo(endX, line.y);
          ctx.stroke();

          ctx.save();
          ctx.setLineDash([]);
          ctx.font = '10px monospace';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'bottom';
          const textW = ctx.measureText(line.label).width;
          // Etiket zeminini koyulaştır — mumların üstünde gri metin okunmuyor.
          ctx.fillStyle = 'rgba(9, 13, 22, 0.72)';
          ctx.fillRect(startX + 3, line.y - 14, textW + 6, 13);
          ctx.fillStyle = line.color;
          ctx.fillText(line.label, startX + 6, line.y - 3);
          ctx.restore();
        }
        break;
      }

      case 'rectangle': {
        if (d.points.length < 2) return;
        const x = Math.min(d.points[0].x, d.points[1].x);
        const y = Math.min(d.points[0].y, d.points[1].y);
        const w = Math.abs(d.points[1].x - d.points[0].x);
        const h = Math.abs(d.points[1].y - d.points[0].y);
        if (!isFinite(w) || !isFinite(h)) return;

        // İç dolgu (dolgu her zaman düz renk; çizgi tipi yalnızca kenarlığa uygulanır)
        if (d.fillOpacity != null && d.fillOpacity > 0) {
          ctx.save();
          ctx.setLineDash([]);
          ctx.globalAlpha = ctx.globalAlpha * d.fillOpacity;
          ctx.fillStyle = d.color;
          ctx.fillRect(x, y, w, h);
          ctx.restore();
        }

        // Kenar çizgisi — stil dolgudan etkilenmesin diye yeniden uygulanır.
        applyLineStyle(ctx, d.color, lw, effectiveStyle);
        ctx.beginPath();
        ctx.rect(x, y, w, h);
        ctx.stroke();
        break;
      }

      case 'parallelChannel': {
        // İlk aşamada (2 nokta) yalnızca taban çizgi vardır: ofset henüz
        // seçilmediği için kanal çizilemez, ama kullanıcı çizerken taban
        // çizgiyi görmeli — aksi halde ikinci tıklamaya kadar ekranda hiçbir
        // şey görünmüyor.
        if (d.points.length === 2) {
          ctx.beginPath();
          ctx.moveTo(d.points[0].x, d.points[0].y);
          ctx.lineTo(d.points[1].x, d.points[1].y);
          ctx.stroke();
          break;
        }
        if (d.points.length < 3) return;
        const dx = d.points[1].x - d.points[0].x;
        const dy = d.points[1].y - d.points[0].y;
        if (!isFinite(dx) || !isFinite(dy)) return;
        const p2x = d.points[2].x + dx;
        const p2y = d.points[2].y + dy;

        // Üst sınır çizgisi (1. ve 2. tıklama)
        ctx.beginPath();
        ctx.moveTo(d.points[0].x, d.points[0].y);
        ctx.lineTo(d.points[1].x, d.points[1].y);
        ctx.stroke();

        // Alt sınır çizgisi (3. tıklamayla ofsetlenmiş paralel)
        ctx.beginPath();
        ctx.moveTo(d.points[2].x, d.points[2].y);
        ctx.lineTo(p2x, p2y);
        ctx.stroke();

        // Ortadaki orta çizgi — her zaman kesikli ve biraz daha ince.
        const midStartX = (d.points[0].x + d.points[2].x) / 2;
        const midStartY = (d.points[0].y + d.points[2].y) / 2;
        const midEndX = (d.points[1].x + p2x) / 2;
        const midEndY = (d.points[1].y + p2y) / 2;

        ctx.save();
        applyLineStyle(ctx, d.color, Math.max(1, lw - 0.5), 'dashed');
        ctx.beginPath();
        ctx.moveTo(midStartX, midStartY);
        ctx.lineTo(midEndX, midEndY);
        ctx.stroke();
        ctx.restore();
        break;
      }

      case 'ruler': {
        if (d.points.length < 2) return;
        const x1 = d.points[0].x;
        const y1 = d.points[0].y;
        const x2 = d.points[1].x;
        const y2 = d.points[1].y;

        const minX = Math.min(x1, x2);
        const maxX = Math.max(x1, x2);
        const minY = Math.min(y1, y2);
        const maxY = Math.max(y1, y2);
        const rectW = maxX - minX;
        const rectH = maxY - minY;

        // Kardaysa Mavi, Zarardaysa Koyu Kırmızı; Çizerken ve bitince birebir aynı şeffaflık (%14)
        const isPositive = d.logicalPoints && d.logicalPoints.length >= 2
          ? d.logicalPoints[1].price >= d.logicalPoints[0].price
          : y2 <= y1;

        const mainColor = isPositive ? '#2962ff' : '#a71d2a'; // Kar: Mavi, Zarar: Koyu Kırmızı
        const fillColor = isPositive ? 'rgba(41, 98, 255, 0.14)' : 'rgba(167, 29, 42, 0.14)'; // Çizerkenki %14 şeffaflık sabit

        // 1. Fill shaded background box
        ctx.fillStyle = fillColor;
        ctx.fillRect(minX, minY, rectW, rectH);

        // 2. Dashed crosshair lines
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.7)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(minX, minY); ctx.lineTo(maxX, minY);
        ctx.moveTo(minX, maxY); ctx.lineTo(maxX, maxY);
        ctx.moveTo(minX, minY); ctx.lineTo(minX, maxY);
        ctx.moveTo(maxX, minY); ctx.lineTo(maxX, maxY);
        ctx.stroke();
        ctx.setLineDash([]);

        // 3. Directional vectors / arrows
        const midX = (x1 + x2) / 2;
        const midY = (y1 + y2) / 2;

        ctx.strokeStyle = mainColor;
        ctx.fillStyle = mainColor;
        ctx.lineWidth = 2;

        // Vertical arrow (price span)
        ctx.beginPath();
        ctx.moveTo(midX, y1);
        ctx.lineTo(midX, y2);
        ctx.stroke();
        drawArrowHead(ctx, midX, y1, midX, y2, 8);

        // Horizontal arrow (time span)
        ctx.beginPath();
        ctx.moveTo(x1, midY);
        ctx.lineTo(x2, midY);
        ctx.stroke();
        drawArrowHead(ctx, x1, midY, x2, midY, 8);

        // 4. Callout Tooltip Badge
        if (d.logicalPoints && d.logicalPoints.length >= 2) {
          const stats = computeRulerStats(d.logicalPoints[0], d.logicalPoints[1], this._candles);

          const fontHeader = 'bold 13px system-ui, -apple-system, sans-serif';
          const fontBody = '13px system-ui, -apple-system, sans-serif';

          ctx.font = fontHeader;
          const w1 = ctx.measureText(stats.line1).width;
          ctx.font = fontBody;
          const w2 = ctx.measureText(stats.line2).width;
          const w3 = ctx.measureText(stats.line3).width;

          const maxTextWidth = Math.max(w1, w2, w3);
          const boxPaddingX = 14;
          const boxPaddingY = 10;
          const lineHeight = 18;
          const boxW = maxTextWidth + boxPaddingX * 2;
          const boxH = lineHeight * 3 + boxPaddingY * 2;

          const boxX = midX - boxW / 2;
          let boxY = minY - boxH - 12;

          if (boxY < 10) {
            boxY = maxY + 12;
          }

          // Draw badge background (Kar: Mavi, Zarar: Kırmızı)
          ctx.fillStyle = mainColor;
          drawRoundRect(ctx, boxX, boxY, boxW, boxH, 8);
          ctx.fill();

          // Draw badge text
          ctx.fillStyle = '#ffffff';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'top';

          const textCenterX = boxX + boxW / 2;
          let textY = boxY + boxPaddingY;

          ctx.font = fontHeader;
          ctx.fillText(stats.line1, textCenterX, textY);

          textY += lineHeight;
          ctx.font = fontBody;
          ctx.fillText(stats.line2, textCenterX, textY);

          textY += lineHeight;
          ctx.fillText(stats.line3, textCenterX, textY);
        }

        break;
      }

      case 'longPosition':
      case 'shortPosition': {
        if (d.points.length < 2) return;
        const x1 = d.points[0].x;
        const yEntry = d.points[0].y;
        const x2 = d.points[1].x;
        const yTarget = d.points[1].y;
        const yStop = d.points.length >= 3 ? d.points[2].y : (yEntry + (yEntry - yTarget) / 2);

        const minX = Math.min(x1, x2);
        const maxX = Math.max(x1, x2);
        const rectW = Math.max(2, maxX - minX);

        const isLong = d.tool === 'longPosition';

        // Long: Target arriba (yTarget < yEntry), Stop abajo (yStop > yEntry)
        // Short: Target abajo (yTarget > yEntry), Stop arriba (yStop < yEntry)
        const profitTopY = Math.min(yEntry, yTarget);
        const profitHeight = Math.abs(yEntry - yTarget);

        const lossTopY = Math.min(yEntry, yStop);
        const lossHeight = Math.abs(yEntry - yStop);

        // 1. Kar Bölgesi (Yeşil Dolgu)
        const fillAlpha = d.fillOpacity ?? 0.18;
        ctx.fillStyle = `rgba(16, 185, 129, ${fillAlpha})`;
        ctx.fillRect(minX, profitTopY, rectW, profitHeight);
        ctx.strokeStyle = 'rgba(16, 185, 129, 0.85)';
        ctx.lineWidth = 1.5;
        ctx.strokeRect(minX, profitTopY, rectW, profitHeight);

        // 2. Zarar Bölgesi (Kırmızı Dolgu)
        ctx.fillStyle = `rgba(239, 68, 68, ${fillAlpha})`;
        ctx.fillRect(minX, lossTopY, rectW, lossHeight);
        ctx.strokeStyle = 'rgba(239, 68, 68, 0.85)';
        ctx.lineWidth = 1.5;
        ctx.strokeRect(minX, lossTopY, rectW, lossHeight);

        // 3. Giriş Çizgisi (Mavi Ortadaki Çizgi)
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(minX, yEntry);
        ctx.lineTo(maxX, yEntry);
        ctx.stroke();

        // 4. Değer Rozeti (Merkez Bilgi Kutusu - Yalnızca üstüne tıklandığında/seçildiğinde gösterilir)
        if (showHandles && d.logicalPoints && d.logicalPoints.length >= 2) {
          const pEntry = d.logicalPoints[0].price;
          const pTarget = d.logicalPoints[1].price;
          const pStop = d.logicalPoints.length >= 3 ? d.logicalPoints[2].price : (pEntry - (pTarget - pEntry) / 2);

          let targetDiff: number, targetPct: number, stopDiff: number, stopPct: number;
          if (isLong) {
            targetDiff = pTarget - pEntry;
            targetPct = (targetDiff / pEntry) * 100;
            stopDiff = pEntry - pStop;
            stopPct = (stopDiff / pEntry) * 100;
          } else {
            targetDiff = pEntry - pTarget;
            targetPct = (targetDiff / pEntry) * 100;
            stopDiff = pStop - pEntry;
            stopPct = (stopDiff / pEntry) * 100;
          }
          const rrRatio = stopDiff !== 0 ? Math.abs(targetDiff / stopDiff) : 0;

          const text1 = `R:R  ${formatNumberTR(rrRatio, 2)}`;
          const text2 = `Hedef: ${targetPct >= 0 ? '+' : ''}${formatNumberTR(targetPct, 2)}% (${targetDiff >= 0 ? '+' : ''}${formatNumberTR(targetDiff, 2)})`;
          const text3 = `Stop: -${formatNumberTR(Math.abs(stopPct), 2)}% (-${formatNumberTR(Math.abs(stopDiff), 2)})`;

          ctx.font = 'bold 11px system-ui, -apple-system, sans-serif';
          const w1 = ctx.measureText(text1).width;
          const w2 = ctx.measureText(text2).width;
          const w3 = ctx.measureText(text3).width;
          const badgeW = Math.max(w1, w2, w3) + 20;
          const badgeH = 54;
          const badgeX = minX + (rectW - badgeW) / 2;
          const badgeY = yEntry - badgeH / 2;

          ctx.fillStyle = 'rgba(15, 23, 42, 0.70)';
          ctx.strokeStyle = 'rgba(51, 65, 85, 0.6)';
          ctx.lineWidth = 1;
          drawRoundRect(ctx, badgeX, badgeY, badgeW, badgeH, 6);
          ctx.fill();
          ctx.stroke();

          ctx.textAlign = 'center';
          ctx.textBaseline = 'top';

          ctx.fillStyle = '#f59e0b';
          ctx.fillText(text1, minX + rectW / 2, badgeY + 6);

          ctx.fillStyle = '#34d399';
          ctx.fillText(text2, minX + rectW / 2, badgeY + 22);

          ctx.fillStyle = '#f87171';
          ctx.fillText(text3, minX + rectW / 2, badgeY + 38);

          ctx.textAlign = 'left';
        }

        // 5. Sağ Kenar Fiyat Etiketleri
        if (d.logicalPoints && d.logicalPoints.length >= 2) {
          const pEntry = d.logicalPoints[0].price;
          const pTarget = d.logicalPoints[1].price;
          const pStop = d.logicalPoints.length >= 3 ? d.logicalPoints[2].price : (pEntry - (pTarget - pEntry));

          ctx.font = '10px monospace';
          ctx.textBaseline = 'middle';

          // Kar Al Etiketi
          const tText = `Kar Al: ${formatNumberTR(pTarget)}`;
          const tW = ctx.measureText(tText).width + 8;
          ctx.fillStyle = 'rgba(16, 185, 129, 0.9)';
          drawRoundRect(ctx, maxX + 4, yTarget - 8, tW, 16, 3);
          ctx.fill();
          ctx.fillStyle = '#ffffff';
          ctx.fillText(tText, maxX + 8, yTarget);

          // Durdur Etiketi
          const sText = `Durdur: ${formatNumberTR(pStop)}`;
          const sW = ctx.measureText(sText).width + 8;
          ctx.fillStyle = 'rgba(239, 68, 68, 0.9)';
          drawRoundRect(ctx, maxX + 4, yStop - 8, sW, 16, 3);
          ctx.fill();
          ctx.fillStyle = '#ffffff';
          ctx.fillText(sText, maxX + 8, yStop);

          // Giriş Etiketi
          const eText = `Giriş: ${formatNumberTR(pEntry)}`;
          const eW = ctx.measureText(eText).width + 8;
          ctx.fillStyle = 'rgba(56, 189, 248, 0.9)';
          drawRoundRect(ctx, maxX + 4, yEntry - 8, eW, 16, 3);
          ctx.fill();
          ctx.fillStyle = '#0f172a';
          ctx.fillText(eText, maxX + 8, yEntry);
        }

        break;
      }
    }

    // Tutamaçlar (handles) her zaman düz çizilir; kesikli/noktalı çizgi
    // deseni tutamaçlara sızmasın diye burada sıfırlanır.
    ctx.setLineDash([]);

    if (showHandles) {
      this._drawHandles(ctx, d);
    }
  }

  private _drawHandles(ctx: CanvasRenderingContext2D, d: PixelDrawing) {
    const positions = getHandlePositions(d);
    ctx.save();
    ctx.setLineDash([]);
    ctx.lineCap = 'butt';
    ctx.lineWidth = 2;
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = d.color;
    for (let i = 0; i < positions.length; i++) {
      const p = positions[i];
      ctx.beginPath();
      // Kanalın orta tutamaçları köşelerden ayrılsın diye kare çizilir:
      // davranışları da farklı (genişlet/daralt).
      if (d.tool === 'parallelChannel' && CHANNEL_MID_HANDLES.has(i)) {
        const s = HANDLE_RADIUS - 0.5;
        ctx.rect(p.x - s, p.y - s, s * 2, s * 2);
      } else {
        ctx.arc(p.x, p.y, HANDLE_RADIUS, 0, Math.PI * 2);
      }
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }
}

class DrawingsPaneView implements IPrimitivePaneView {
  private _renderer: DrawingsPaneRenderer;

  constructor(renderer: DrawingsPaneRenderer) {
    this._renderer = renderer;
  }

  renderer(): IPrimitivePaneRenderer {
    return this._renderer;
  }
}

function getDrawingSegments(d: PixelDrawing): [PixelPoint, PixelPoint][] {
  // horizontalRay tek noktayla tanımlanır (yalnızca başlangıç); diğer tüm
  // araçlar en az 2 nokta gerektirir. Bu kontrol yanlış yapılırsa (ör.
  // "points.length < 2" tüm araçlara uygulanırsa) yatay ışının gövde segmenti
  // hiç üretilmez ve yalnızca tek tutamağı (en sol nokta) tıklanabilir olur.
  if (d.tool === 'horizontalRay') {
    if (d.points.length < 1) return [];
    return [[d.points[0], { x: d.points[0].x + 99999, y: d.points[0].y }]];
  }
  if (d.points.length < 2) return [];
  const segs: [PixelPoint, PixelPoint][] = [];
  switch (d.tool) {
    case 'trendLine':
      segs.push([d.points[0], d.points[1]]);
      break;
    case 'brush':
    case 'brushTemp': {
      // Serbest el çizimin gövdesi ardışık noktaların oluşturduğu poligondur;
      // tutamacı olmadığı için seçilebilmesinin tek yolu budur.
      for (let i = 1; i < d.points.length; i++) {
        segs.push([d.points[i - 1], d.points[i]]);
      }
      break;
    }
    case 'fibRetracement':
    case 'fibExtension': {
      // Hem uçları birleştiren yardımcı çizgi hem de seviye çizgileri tıklanabilir.
      for (let i = 1; i < d.points.length; i++) {
        segs.push([d.points[i - 1], d.points[i]]);
      }
      const startX = Math.min(...d.points.map((p) => p.x));
      for (const line of d.fibLines ?? []) {
        if (!isFinite(line.y)) continue;
        segs.push([{ x: startX, y: line.y }, { x: startX + 99999, y: line.y }]);
      }
      break;
    }
    case 'rectangle':
    case 'ruler': {
      const x1 = Math.min(d.points[0].x, d.points[1].x);
      const y1 = Math.min(d.points[0].y, d.points[1].y);
      const x2 = Math.max(d.points[0].x, d.points[1].x);
      const y2 = Math.max(d.points[0].y, d.points[1].y);
      segs.push([{ x: x1, y: y1 }, { x: x2, y: y1 }]);
      segs.push([{ x: x2, y: y1 }, { x: x2, y: y2 }]);
      segs.push([{ x: x2, y: y2 }, { x: x1, y: y2 }]);
      segs.push([{ x: x1, y: y2 }, { x: x1, y: y1 }]);
      break;
    }
    case 'longPosition':
    case 'shortPosition': {
      const x1 = d.points[0].x;
      const x2 = d.points[1].x;
      const minX = Math.min(x1, x2);
      const maxX = Math.max(x1, x2);
      const yEntry = d.points[0].y;
      const yTarget = d.points[1].y;
      const yStop = d.points.length >= 3 ? d.points[2].y : (yEntry + (yEntry - yTarget) / 2);

      segs.push([{ x: minX, y: yTarget }, { x: maxX, y: yTarget }]);
      segs.push([{ x: minX, y: yEntry }, { x: maxX, y: yEntry }]);
      segs.push([{ x: minX, y: yStop }, { x: maxX, y: yStop }]);
      segs.push([{ x: minX, y: yTarget }, { x: minX, y: yStop }]);
      segs.push([{ x: maxX, y: yTarget }, { x: maxX, y: yStop }]);
      break;
    }
    case 'parallelChannel': {
      if (d.points.length < 3) break;
      const dx = d.points[1].x - d.points[0].x;
      const dy = d.points[1].y - d.points[0].y;
      const p2x = d.points[2].x + dx;
      const p2y = d.points[2].y + dy;
      segs.push([d.points[0], d.points[1]]);
      segs.push([d.points[2], { x: p2x, y: p2y }]);
      break;
    }
  }
  return segs;
}

export class DrawingsPrimitive implements ISeriesPrimitiveBase<SeriesAttachedParameter<Time, SeriesType>> {
  private _chart: IChartApiBase | null = null;
  private _series: ISeriesApi<SeriesType> | null = null;
  private _requestUpdate: (() => void) | null = null;
  private _renderer: DrawingsPaneRenderer = new DrawingsPaneRenderer();
  private _paneView: DrawingsPaneView = new DrawingsPaneView(this._renderer);
  private _drawings: Drawing[] = [];
  private _preview: Drawing | null = null;
  private _selectedId: string | null = null;
  private _hoveredId: string | null = null;
  private _candles: CandleData[] = [];

  attached(param: SeriesAttachedParameter<Time, SeriesType>): void {
    this._chart = param.chart;
    this._series = param.series;
    this._requestUpdate = param.requestUpdate;
    this._updateRenderer();
  }

  detached(): void {
    this._chart = null;
    this._series = null;
    this._requestUpdate = null;
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return [this._paneView];
  }

  updateAllViews(): void {
    this._updateRenderer();
  }

  hitTest(x: number, y: number): PrimitiveHoveredItem | null {
    const allPixels = this._drawings
      .map(d => ({ drawing: d, pixels: this._toPixelDrawingOrNull(d) }))
      .filter((r): r is { drawing: Drawing; pixels: PixelDrawing } => r.pixels !== null);

    let bestHandle: { id: string; index: number; dist: number; tool: Drawing['tool'] } | null = null;
    let bestBody: { id: string; dist: number } | null = null;

    for (const { drawing, pixels } of allPixels) {
      const handlePositions = getHandlePositions(pixels);
      for (let i = 0; i < handlePositions.length; i++) {
        const pos = handlePositions[i];
        const d = Math.hypot(x - pos.x, y - pos.y);
        if (d < HIT_RADIUS && (!bestHandle || d < bestHandle.dist)) {
          bestHandle = { id: drawing.id, index: i, dist: d, tool: drawing.tool };
        }
      }

      const threshold = bodyHitThresholdFor(pixels.lineWidth);
      const segs = getDrawingSegments(pixels);
      for (const [a, b] of segs) {
        const d = distToSegment(x, y, a.x, a.y, b.x, b.y);
        if (d < threshold && (!bestBody || d < bestBody.dist)) {
          bestBody = { id: drawing.id, dist: d };
        }
      }
    }

    if (bestHandle) {
      // Kanalın orta tutamağı yalnızca dikey çalıştığı için imleç de dikey
      // yeniden boyutlandırma okuna dönüşür.
      const cursorStyle = bestHandle.tool === 'parallelChannel' && CHANNEL_MID_HANDLES.has(bestHandle.index)
        ? 'ns-resize'
        : 'pointer';
      return { externalId: 'h:' + bestHandle.id + ':' + bestHandle.index, cursorStyle, zOrder: 'top' };
    }
    if (bestBody) {
      return { externalId: 'b:' + bestBody.id, cursorStyle: 'pointer', zOrder: 'top' };
    }
    return null;
  }

  setDrawings(drawings: Drawing[]) {
    this._drawings = drawings;
    this._updateRenderer();
    this._requestUpdate?.();
  }

  setPreview(preview: Drawing | null) {
    this._preview = preview;
    this._updateRenderer();
    this._requestUpdate?.();
  }

  setSelectedId(id: string | null) {
    this._selectedId = id;
    this._renderer.setSelectedId(id);
    this._requestUpdate?.();
  }

  setHoveredId(id: string | null) {
    this._hoveredId = id;
    this._renderer.setHoveredId(id);
    this._requestUpdate?.();
  }

  setCandles(candles: CandleData[]) {
    this._candles = candles;
    this._renderer.setCandles(candles);
    this._requestUpdate?.();
  }

  get chart() { return this._chart; }
  get series() { return this._series; }

  /**
   * `_candles` içindeki ardışık mumlar arasındaki EN KÜÇÜK pozitif zaman farkı
   * — tek bir mumun süresi. Son iki muma bakmak yetmiyordu: gün içi dilimlerde
   * seans kapanışı/açılışı ya da hafta sonu arasındaki sıçrama son çift olarak
   * yakalanırsa "adım" yanlış hesaplanıp ekstrapolasyon saçmalıyordu. En küçük
   * fark neredeyse her zaman GERÇEK mum süresidir; seans/hafta sonu
   * sıçramaları bundan büyüktür.
   */
  private _barStep(candles: CandleData[]): number {
    let step = Infinity;
    for (let i = 1; i < candles.length; i++) {
      const d = candles[i].time - candles[i - 1].time;
      if (d > 0 && d < step) step = d;
    }
    return isFinite(step) ? step : 86400;
  }

  /**
   * Verilen zamanı, yüklü mum dizisine göre mantıksal (logical) bar konumuna
   * çevirir — dizinin öncesi, sonrası ya da ARASINDAKİ bir boşluk fark etmez.
   *
   * Neden gerekli: `timeScale().timeToCoordinate()` yalnızca dizide TAM o
   * zamanda bir mum varsa çalışır. Bir çizim başka bir zaman diliminde
   * çizildiyse (ör. 1g'de gece yarısına hizalı bir nokta, 15dk'da seans dışı
   * olduğu için hiç mum yok) ya da hafta sonu/seans kapanışı gibi bir boşluğa
   * denk geldiyse, zaman dizide YOKTUR — ama dizinin baştan/sondan İLERİSİNDE
   * de değildir. Eski kod yalnızca baştan/sondan ekstrapole ediyordu; bu
   * "arada kalan" durumu atlıyor, nokta `null` dönüp ÇİZİMİN TAMAMI
   * kayboluyordu (bir noktası çözülemeyen çizim hiç render edilmiyor, bkz.
   * `_toPixelDrawingOrNull`). Üst zaman diliminde çizilen bir şeklin alt
   * zaman dilimine geçince kaybolması şikâyetinin kök nedeni buydu — ve
   * simetrik olduğu için ters yönde de (alt dilimde çizilen üstte) aynı
   * şekilde oluyordu.
   *
   * Çözüm: zamanı kapsayan iki mum arasında ikili aramayla bulunup ORANTILI
   * konumlandırılır. Dizi sınırlarının dışındaysa aynı mantık en uç mumdan
   * EKSTRAPOLE eder (eski davranışla aynı sonucu verir).
   */
  private _logicalIndexForTime(time: number, candles: CandleData[]): number {
    const lastIdx = candles.length - 1;
    // Dizinin DIŞINA ekstrapolasyon, fare→zaman dönüşümüyle (CandleChart
    // `getPointFromPixel`: son iki mumun farkı) AYNI adımı kullanmalı; aksi
    // halde 1mo'da (28/30/31 gün) fare ile çizilen nokta birebir altında durmaz.
    const lastGap = lastIdx > 0 ? candles[lastIdx].time - candles[lastIdx - 1].time : 0;
    const edgeStep = lastGap > 0 ? lastGap : this._barStep(candles);

    if (time <= candles[0].time) {
      return -((candles[0].time - time) / edgeStep);
    }
    if (time >= candles[lastIdx].time) {
      return lastIdx + (time - candles[lastIdx].time) / edgeStep;
    }

    let lo = 0;
    let hi = lastIdx;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (candles[mid].time <= time) lo = mid; else hi = mid;
    }
    const span = candles[hi].time - candles[lo].time;
    const frac = span > 0 ? (time - candles[lo].time) / span : 0;
    return lo + frac * (hi - lo);
  }

  /**
   * Mantıksal indeksi piksele çevirir; KESİRLİ indekslerde de doğru çalışır.
   *
   * Neden gerekli: `timeScale().logicalToCoordinate()` son mumun ötesindeki
   * kesirli indekslerde `null` yerine `0` döndürüyordu. `0` geçerli bir
   * koordinat sayıldığından, sağdaki boş alana (gelecek) konan nokta ekranın en
   * soluna düşüyordu. Bu yalnızca aylıkta (1mo) görünüyordu: ay uzunlukları
   * (28/29/30/31 gün) mum adımına tam bölünmediği için gelecek indeks kesirli
   * çıkar; 1g ve 1w'de adım sabit olduğundan indeks hep tam sayıydı. Çözüm: komşu iki TAM indeksin koordinatı arasında
   * doğrusal enterpolasyon.
   */
  private _logicalToX(logical: number): number | null {
    const ts = this._chart?.timeScale();
    if (!ts || !isFinite(logical)) return null;
    const lo = Math.floor(logical);
    const x0 = ts.logicalToCoordinate(lo as Logical);
    if (x0 === null) return null;
    const frac = logical - lo;
    if (frac === 0) return x0;
    const x1 = ts.logicalToCoordinate((lo + 1) as Logical);
    if (x1 === null) return x0;
    return x0 + (x1 - x0) * frac;
  }

  pointToPixel(time: number, price: number): PixelPoint | null {
    if (!this._chart || !this._series) return null;
    const y = this._series.priceToCoordinate(price);
    if (y === null) return null;

    // Çizimler zamanı unix saniye olarak tutuyor; lightweight-charts'ın
    // `Time` birleşiminde bu `UTCTimestamp` dalıdır.
    let x: number | null = this._chart.timeScale().timeToCoordinate(time as UTCTimestamp);
    if (x === null) {
      const candles = this._candles;
      if (candles && candles.length > 0) {
        const targetLogical = this._logicalIndexForTime(time, candles);
        x = this._logicalToX(targetLogical);
      }
    }

    if (x === null) return null;
    return { x, y };
  }

  private _updateRenderer() {
    if (!this._chart || !this._series) return;
    this._renderer.setDrawings(
      this._drawings
        .map(d => this._toPixelDrawingOrNull(d))
        .filter((d): d is PixelDrawing => d !== null)
    );
    this._renderer.setSelectedId(this._selectedId);
    this._renderer.setHoveredId(this._hoveredId);
    if (this._preview) {
      this._renderer.setPreview(this._toPixelDrawingOrNull(this._preview));
    } else {
      this._renderer.setPreview(null);
    }
  }

  private _toPixelDrawingOrNull(d: Drawing): PixelDrawing | null {
    if (!this._chart || !this._series) return null;
    const points: PixelPoint[] = [];
    for (const p of d.points) {
      const pt = this.pointToPixel(p.time, p.price);
      if (pt === null) return null;
      points.push(pt);
    }
    return {
      id: d.id,
      tool: d.tool,
      points,
      color: d.color,
      lineWidth: d.lineWidth,
      opacity: d.opacity,
      lineStyle: d.lineStyle,
      fillOpacity: d.fillOpacity,
      logicalPoints: d.points,
      fibLines: this._fibLinesFor(d),
    };
  }

  /**
   * Fibonacci seviyelerini fiyat ölçeğinden geçirip piksel karşılıklarını
   * üretir. Ölçek dönüşümü burada yapılır ki logaritmik ölçekte de doğru
   * yerde dursunlar (bkz. PixelFibLine).
   */
  private _fibLinesFor(d: Drawing): PixelFibLine[] | undefined {
    if (!FIB_TOOLS.has(d.tool) || !this._series) return undefined;
    const levels: FibLevel[] = d.fibLevels ?? (
      d.tool === 'fibRetracement' ? DEFAULT_FIB_RETRACEMENT_LEVELS : DEFAULT_FIB_EXTENSION_LEVELS
    );
    const lines: PixelFibLine[] = [];
    for (const level of levels) {
      if (!level.enabled) continue;
      const price = fibLevelPrice(d.tool, d.points, level.value);
      if (price === null || !isFinite(price)) continue;
      const y = this._series.priceToCoordinate(price);
      if (y === null) continue;
      lines.push({ y, color: level.color, label: fibLevelLabel(level.value, price) });
    }
    return lines;
  }

  get drawings(): Drawing[] { return this._drawings; }
  get selectedId(): string | null { return this._selectedId; }
}
