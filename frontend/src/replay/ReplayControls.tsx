/**
 * Replay kontrolleri — grafiğin solundaki replay panelinin üst bölümü
 * (bkz. CandleChart'taki replay düzeni).
 *
 * Bilinçli olarak simge tabanlıdır: etiketli sürüm (her düğmede metin + kısayol
 * rozeti) grafiğin üst şeridinin büyük bölümünü kaplıyor ve mumları örtüyordu.
 * Özellikler birebir korunur — kesme, oynat/durdur, tek adım, sıfırlama, hız,
 * ilerleme sayacı ve çıkış — ama kısayol/açıklama metinleri `title` ipucuna
 * taşındı. Kısayol tuşları CandleChart'taki dinleyicide yaşar; buradaki
 * ipuçları yalnızca onları duyurur.
 */

import { replayStore, useReplayStore } from '../store/replayStore';
import {
  Play,
  Pause,
  Eye,
  EyeOff,
  SkipForward,
  Scissors,
  RotateCcw,
  X,
  FastForward,
  Layers,
} from 'lucide-react';

interface ReplayControlsProps {
  totalBars: number;
  onStepForward: () => void;
  onTogglePlay: () => void;
  onStartSelection: () => void;
  onExitReplay: () => void;
  onResetToCutoff: () => void;
}

const SPEED_OPTIONS = [
  { label: '0.2s', value: 200 },
  { label: '0.5s', value: 500 },
  { label: '1s', value: 1000 },
  { label: '2s', value: 2000 },
];

export default function ReplayControls({
  totalBars,
  onStepForward,
  onTogglePlay,
  onStartSelection,
  onExitReplay,
  onResetToCutoff,
}: ReplayControlsProps) {
  const [replayState, setReplayState] = useReplayStore();
  const { isSelectingCutoff, currentIndex, isPlaying, speedMs, isBlindMode } = replayState;

  const currentBar = currentIndex !== null ? currentIndex + 1 : totalBars;
  const isAtEnd = currentIndex !== null && currentIndex >= totalBars - 1;

  // İlerleme çizgisinin doluluğu (görsel; hesap değil, yalnızca oran).
  const progress = totalBars > 0 ? Math.min(100, (currentBar / totalBars) * 100) : 0;

  // Simge düğmelerinin ortak sınıfı — ızgara hücresini tam doldurur.
  const iconButton =
    'flex items-center justify-center w-full h-[30px] rounded-md hover:bg-white/[0.08] hover:text-content-strong disabled:opacity-30 disabled:cursor-not-allowed transition-colors cursor-pointer';

  return (
    /* Sol paneldeki dikey düzen: beş eşit sütunlu ızgara. İlk satır beş
       eylem düğmesi; ikinci satır hız (2 sütun), mum sayacı (2 sütun) ve
       çıkış. Sütun çizgileri iki satırda da aynı, böylece her şey hizalı. */
    <div className="flex flex-col gap-1.5 p-2.5 border-b border-line">
      <div className="grid grid-cols-5 gap-1">
      {/* Mum Kes */}
      <button
        onClick={onStartSelection}
        title="Mum Kes — grafikte son görünecek mumu seçmek için bir muma tıklayın (C)"
        className={`${iconButton} ${
          isSelectingCutoff ? 'bg-warn-500/20 text-warn-300 animate-pulse' : 'text-warn-400'
        }`}
      >
        <Scissors className="w-4 h-4" />
      </button>

      {/* Oynat / Durdur */}
      {/*
        Kör mod: sembol adını ve tarihi gizler. Manuel backtest'in bilinen en
        büyük hilesi sonucu bilerek geçmişe bakmaktır; bu düğme onu kapatır.
      */}
      <button
        onClick={() => replayStore.toggleBlindMode()}
        title={isBlindMode ? 'Kör mod açık — sembol ve tarih gizli (B)' : 'Kör mod: sembolü ve tarihi gizle (B)'}
        className={`${iconButton} border ${
          isBlindMode
            ? 'bg-accent-500/20 border-accent-500/50 text-accent-300'
            : 'bg-white/[0.03] border-line text-content-muted hover:text-content'
        }`}
      >
        {isBlindMode ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
      </button>

      <button
        onClick={onTogglePlay}
        disabled={isAtEnd}
        title={isPlaying ? 'Durdur (P)' : 'Oynat / Başlat (P)'}
        className={`${iconButton} ${
          isPlaying
            ? 'bg-accent-500/20 text-accent-400'
            : 'bg-ink-50 text-ink-950 hover:bg-accent-300 hover:text-ink-950'
        }`}
      >
        {isPlaying ? (
          <Pause className="w-4 h-4 fill-current" />
        ) : (
          <Play className="w-4 h-4 fill-current ml-px" />
        )}
      </button>

      {/* Tek İlerle */}
      <button
        onClick={onStepForward}
        disabled={isPlaying || isAtEnd}
        title="Tek tek 1 mum ilerlet (Space)"
        className={`${iconButton} text-accent-400`}
      >
        <SkipForward className="w-4 h-4" />
      </button>

      {/* Kesim noktasına sıfırla */}
      <button
        onClick={onResetToCutoff}
        title="Kesim noktasına sıfırla (R)"
        className={`${iconButton} text-content-muted`}
      >
        <RotateCcw className="w-4 h-4" />
      </button>
      </div>

      <div className="grid grid-cols-5 gap-1">
        {/* Oynatma hızı — dört ayrı düğme yerine tek açılır liste. */}
        <label
          className="col-span-2 flex h-7 items-center gap-1 rounded-md border border-line bg-white/[0.03] px-1.5 cursor-pointer"
          title="Oynatma hızı (kısayollar: 1-4)"
        >
          <FastForward className="w-3.5 h-3.5 shrink-0 text-content-faint" />
          <select
            value={speedMs}
            onChange={(e) => setReplayState({ speedMs: Number(e.target.value) })}
            className="min-w-0 flex-1 bg-transparent border-none outline-none text-2xs font-mono font-medium text-accent-400 cursor-pointer focus:ring-0"
          >
            {SPEED_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value} className="bg-canvas text-content-strong">
                {opt.label}
              </option>
            ))}
          </select>
        </label>

        {/* Mum ilerleme bilgisi */}
        <span
          className="col-span-2 flex h-7 items-center justify-center gap-1 text-2xs font-mono text-content-muted tabular-nums"
          title={`${currentBar}. mum / toplam ${totalBars}`}
        >
          <Layers className="w-3 h-3 shrink-0 text-accent-400" />
          {currentBar}/{totalBars}
        </span>

        {/* Replay modundan çıkış */}
        <button
          onClick={onExitReplay}
          title="Replay Modundan Çık (X)"
          className={`${iconButton} !h-7 text-loss-400 hover:bg-loss-500/20 hover:text-loss-300`}
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* İlerleme çizgisi: kalan mum sayısı bir bakışta okunsun. */}
      <div className="h-0.5 rounded-full bg-white/[0.06]" aria-hidden="true">
        <div className="h-full rounded-full bg-accent-400" style={{ width: `${progress}%` }} />
      </div>
    </div>
  );
}
