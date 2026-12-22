/**
 * İşlem ekseninde tek çizgi ve isteğe bağlı bantlar (bakiye eğrisi, Monte Carlo
 * yelpazesi).
 *
 * Zaman serisi grafiği değildir: yatay eksen kaçıncı işlem olduğudur, bu yüzden
 * mum grafiğinin kütüphanesi (`lightweight-charts`, zaman eksenli) yerine küçük
 * bir SVG yeter. Çizgi kâr/zarar renginde değil vurgu renginde: tek bir eğri hem
 * kazancı hem kaybı taşır, yönünü başlangıç çizgisine göre konumu söyler.
 */

import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

export interface ChartBand {
  low: number[];
  high: number[];
}

interface Props {
  /** Artan yatay değerler (işlem numarası). */
  x: number[];
  line: number[];
  /** Dıştan içe; içteki bant üst üste binerek koyulaşır. */
  bands?: ChartBand[];
  /** Yatay kılavuz: başlangıç bakiyesi ya da sıfır getiri. */
  baseline: number;
  formatY: (value: number) => string;
  /** Üzerine gelinen noktanın açıklaması. */
  tooltip: (index: number) => ReactNode;
  label: string;
  height?: number;
}

const PAD = { top: 10, right: 12, bottom: 20, left: 60 };

/** Eksende 3–5 yuvarlak değer. */
function niceTicks(low: number, high: number): number[] {
  const raw = (high - low) / 4;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * magnitude).find((s) => s >= raw) ?? raw;
  const ticks: number[] = [];
  for (let t = Math.ceil(low / step) * step; t <= high + step * 1e-6; t += step) ticks.push(t);
  return ticks;
}

export default function SeriesChart({ x, line, bands = [], baseline, formatY, tooltip, label, height = 200 }: Props) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [active, setActive] = useState<number | null>(null);

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const observer = new ResizeObserver(() => setWidth(box.clientWidth));
    observer.observe(box);
    setWidth(box.clientWidth);
    return () => observer.disconnect();
  }, []);

  const last = x.length - 1;
  let low = baseline;
  let high = baseline;
  for (const series of [line, ...bands.flatMap((b) => [b.low, b.high])]) {
    for (const value of series) {
      if (value < low) low = value;
      if (value > high) high = value;
    }
  }
  if (high === low) {
    high += Math.abs(high) * 0.01 || 1;
    low -= Math.abs(low) * 0.01 || 1;
  }

  const plotW = Math.max(width - PAD.left - PAD.right, 1);
  const plotH = height - PAD.top - PAD.bottom;
  const px = (i: number) => PAD.left + ((x[i] - x[0]) / (x[last] - x[0] || 1)) * plotW;
  const py = (value: number) => PAD.top + (1 - (value - low) / (high - low)) * plotH;
  const path = (values: number[]) => values.map((v, i) => `${i ? 'L' : 'M'}${px(i).toFixed(1)},${py(v).toFixed(1)}`).join('');
  const bandPath = (band: ChartBand) =>
    `${path(band.high)}${band.low.map((_, k) => last - k).map((i) => `L${px(i).toFixed(1)},${py(band.low[i]).toFixed(1)}`).join('')}Z`;

  const pick = (clientX: number, rect: DOMRect) => {
    const target = x[0] + ((clientX - rect.left - PAD.left) / plotW) * (x[last] - x[0]);
    let lo = 0;
    let hi = last;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (x[mid] < target) lo = mid + 1;
      else hi = mid;
    }
    setActive(lo > 0 && target - x[lo - 1] < x[lo] - target ? lo - 1 : lo);
  };

  return (
    <div ref={boxRef} className="relative w-full" style={{ height }}>
      {width > 0 && (
        <svg
          width={width}
          height={height}
          role="img"
          aria-label={label}
          tabIndex={0}
          className="block touch-pan-y"
          onPointerMove={(e) => pick(e.clientX, e.currentTarget.getBoundingClientRect())}
          onPointerLeave={() => setActive(null)}
          onBlur={() => setActive(null)}
          onKeyDown={(e) => {
            if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
            e.preventDefault();
            const step = e.key === 'ArrowLeft' ? -1 : 1;
            setActive((i) => Math.min(last, Math.max(0, (i ?? (step > 0 ? -1 : last + 1)) + step)));
          }}
        >
          {niceTicks(low, high).map((t) => (
            <g key={t}>
              <line x1={PAD.left} x2={width - PAD.right} y1={py(t)} y2={py(t)} className="stroke-line-subtle" />
              <text x={PAD.left - 8} y={py(t)} dy="0.32em" textAnchor="end" className="fill-content-faint font-mono text-2xs">
                {formatY(t)}
              </text>
            </g>
          ))}
          <text x={PAD.left} y={height - 5} className="fill-content-faint text-2xs">
            Başlangıç
          </text>
          <text x={width - PAD.right} y={height - 5} textAnchor="end" className="fill-content-faint text-2xs">
            {x[last]}. işlem
          </text>
          {bands.map((band, i) => (
            <path key={i} d={bandPath(band)} className="fill-accent-500" fillOpacity={0.18} />
          ))}
          <line
            x1={PAD.left}
            x2={width - PAD.right}
            y1={py(baseline)}
            y2={py(baseline)}
            strokeDasharray="4 4"
            className="stroke-ink-500"
          />
          <path d={path(line)} fill="none" strokeWidth={2} strokeLinejoin="round" className="stroke-accent-400" />
          {active !== null && active <= last && (
            <g pointerEvents="none">
              <line x1={px(active)} x2={px(active)} y1={PAD.top} y2={PAD.top + plotH} className="stroke-ink-500" />
              <circle cx={px(active)} cy={py(line[active])} r={4} strokeWidth={2} className="fill-accent-400 stroke-surface" />
            </g>
          )}
        </svg>
      )}
      {active !== null && active <= last && (
        <div
          role="status"
          className="pointer-events-none absolute top-2 z-10 whitespace-nowrap rounded-md border border-line bg-surface-overlay px-2.5 py-1.5 text-2xs text-content-muted shadow-md"
          style={px(active) > width / 2 ? { right: width - px(active) + 10 } : { left: px(active) + 10 }}
        >
          {tooltip(active)}
        </div>
      )}
    </div>
  );
}
