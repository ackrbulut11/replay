/**
 * Replay sırasında manuel işlem paneli (Faz 4).
 *
 * Replay oynatılırken long/short pozisyon açar, stop-loss / take-profit
 * belirler ve pozisyonu kapatır. Grafiğin solundaki replay panelinde durur.
 *
 * Kâr/zarar ve seviye hesabı burada YAPILMAZ: finansal hesap mantığı arayüze
 * yazılmaz (RULES.md "Yasaklar"). Yüzdeyle girilen stop/hedef sunucuya yüzde
 * olarak gönderilir; mutlak fiyata çevirme işi `replay_engine` içindedir.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { TrendingUp, TrendingDown, X, Loader2, AlertTriangle } from 'lucide-react';

import { advanceTrade, closeTrade, openTrade } from '../services/journalApi';
import type { ReplayBarPayload } from '../services/journalApi';
import { journalStore, useJournalStore } from '../store/journalStore';
import { replayStore, useReplayStore } from '../store/replayStore';
import { logError, logEvent } from '../services/eventLog';
import type { TradeSide } from '../types/journal';
import { errorMessage } from '../utils/errors';
import { formatPercent } from '../utils/format';
import { getSessionGeneration } from '../auth/authSession';
import { pendingReplayBars } from '../utils/replayBars';

/** Stop/hedef kontrolü için gereken mum alanları. */
export interface ReplayBarInput {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

interface ReplayTradePanelProps {
  symbol: string;
  provider: string;
  timeframe: string;
  /** Replay'in bulunduğu mumun kapanış fiyatı — giriş/çıkış bu fiyattan yapılır. */
  currentPrice?: number;
  currentBarIndex: number | null;
  /** Mumun zamanı (saniye cinsinden epoch, lightweight-charts biçimi). */
  currentBarTime?: number;
  /**
   * Replay'in o ana kadar açığa çıkardığı mumlar (imlecin ilerisi DAHİL DEĞİL).
   *
   * Stop/hedef kontrolü için gerekli: panel yalnızca kapanış fiyatını
   * biliyordu, tetiklenme ise mumun yükseği/düşüğüne bakıyor. Karar yine
   * sunucuda veriliyor (bkz. advanceTrade), buradan yalnızca ham mum geçiyor.
   */
  bars?: ReplayBarInput[];
}

type LevelMode = 'price' | 'percent';

function formatPrice(value?: number | null): string {
  if (value === undefined || value === null) return '—';
  return value.toLocaleString('tr-TR', { maximumFractionDigits: 8 });
}

/**
 * Negatif ve hatalı girişleri eler.
 *
 * Fiyat da yüzde de negatif olamaz; kullanıcı "-1" yazdığında sessizce
 * geçersiz sayılır (input `min` özniteliği klavyeyle yazmayı engellemiyor).
 */
function parsePositive(raw: string): number | null {
  if (!raw.trim()) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}

export default function ReplayTradePanel({
  symbol,
  provider,
  timeframe,
  currentPrice,
  currentBarIndex,
  currentBarTime,
  bars,
}: ReplayTradePanelProps) {
  const { trades } = useJournalStore();
  // İşlemler açık replay oturumuna bağlanır; panel de yalnızca o oturumun
  // pozisyonlarını görür (bkz. journalStore.reload).
  const [{ sessionId }] = useReplayStore();
  // `trades` yalnızca bu oturuma değil, aynı sembolde daha önce "Kaydet" ile
  // kalıcılaştırılmış işlemlere de sahip olabilir (bkz. journalStore.reload,
  // include_saved). Session filtresi olmadan, eski bir oturumdan kalma ve
  // hâlâ OPEN durumdaki kaydedilmiş bir işlem burada "güncel pozisyon" gibi
  // gösterilir — fiyatı o oturumdan kalma olduğundan ekrandaki anlık fiyatla
  // hiç ilgisi olmaz.
  const position = trades.find((t) => t.status === 'OPEN' && t.session_id === sessionId) ?? null;

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [levelMode, setLevelMode] = useState<LevelMode>('price');
  const [stopLoss, setStopLoss] = useState('');
  const [takeProfit, setTakeProfit] = useState('');
  const [quantity, setQuantity] = useState('1');

  // ─── Veri ───────────────────────────────────────────────────────────────
  useEffect(() => {
    journalStore.reload(symbol, sessionId);
    setError(null);
  }, [symbol, sessionId]);

  // ─── Stop-loss / take-profit tetiklemesi ────────────────────────────────
  //
  // Seviyeler eskiden yalnızca KAYDEDİLİYORDU: panelde çiziliyor, grafikte
  // görünüyor ama hiçbir zaman tetiklenmiyordu. Tek kapanış yolu "Kapat"
  // düğmesiydi; kullanıcı stop koyup fiyat oradan geçtiğinde pozisyon açık
  // kalıyordu ve manuel backtest, disiplinli bir stop'un değil "elle kapatana
  // kadar taşı"nın sonucunu ölçüyordu.
  //
  // Karar burada VERİLMEZ (RULES.md: finansal hesap arayüze yazılmaz); geçilen
  // ham mumlar sunucuya gönderilir, tetikleme ve çıkış fiyatı replay_engine'de
  // hesaplanır.
  const lastCheckedTimeRef = useRef<number | null>(null);
  const advanceInFlightRef = useRef<string | null>(null);
  const activePositionRef = useRef<string | null>(null);
  const [advanceRevision, setAdvanceRevision] = useState(0);
  // Açık pozisyonun anlık K/Z'si — `/advance` cevabından (sunucu hesaplar).
  // Hangi pozisyona ait olduğu da tutulur: yeni pozisyona geçildiğinde eski
  // pozisyonun yüzdesi bir an bile gösterilmesin.
  const [livePnl, setLivePnl] = useState<{
    positionId: string; percent: number; mark: number | null;
  } | null>(null);
  const positionId = position?.id ?? null;
  const positionEntryTime = position?.entry_time ?? null;
  const positionEntryBar = position?.entry_bar_index ?? null;

  useEffect(() => {
    activePositionRef.current = positionId;
    lastCheckedTimeRef.current = null;
    return () => { activePositionRef.current = null; };
  }, [positionId]);

  useEffect(() => {
    if (!positionId || currentBarIndex === null || !bars?.length) return;
    if (advanceInFlightRef.current === positionId) return;
    const generation = getSessionGeneration();
    const pending = pendingReplayBars(bars, currentBarIndex, positionEntryTime,
      positionEntryBar, lastCheckedTimeRef.current);
    if (!pending.length) return;
    const payload: ReplayBarPayload[] = pending.map(({ bar, index }) => ({
      bar_index: index, timestamp: new Date(bar.time * 1000).toISOString(),
      open: bar.open, high: bar.high, low: bar.low, close: bar.close,
    }));
    const isCurrent = () => activePositionRef.current === positionId
      && generation === getSessionGeneration();
    let succeeded = false;
    advanceInFlightRef.current = positionId;
    advanceTrade(positionId, payload)
      .then((updated) => {
        if (!isCurrent()) return;
        lastCheckedTimeRef.current = pending[pending.length - 1].bar.time;
        succeeded = true;
        if (updated.status !== 'CLOSED' && updated.unrealized_pnl_percent != null) {
          setLivePnl({
            positionId,
            percent: updated.unrealized_pnl_percent,
            mark: updated.mark_price ?? null,
          });
        }
        if (updated.status === 'CLOSED') {
          replayStore.setState({ isPlaying: false });
          void journalStore.reload(symbol, sessionId);
          void logEvent('replay_trade_level_hit', {
            context: { symbol, reason: updated.exit_reason, pnl: updated.pnl },
          });
        }
      })
      .catch((err: unknown) => {
        if (!isCurrent()) return;
        replayStore.setState({ isPlaying: false });
        setError('Stop/hedef kontrolü tamamlanamadı. Devam etmeden önce tekrar deneyin.');
        logError('replay_trade_advance_failed', err, { symbol });
      })
      .finally(() => {
        if (advanceInFlightRef.current === positionId) advanceInFlightRef.current = null;
        // İstek sürerken ilerleyen mumlar da yeni bir turda işlenir.
        if (succeeded && isCurrent()) setAdvanceRevision((value) => value + 1);
      });
  }, [positionId, positionEntryTime, positionEntryBar, currentBarIndex, bars,
    symbol, sessionId, advanceRevision]);

  const barTimeIso = currentBarTime ? new Date(currentBarTime * 1000).toISOString() : null;

  const handleOpen = useCallback(
    async (side: TradeSide) => {
      if (!currentPrice || busy) return;
      // Emir anında oynatma durdurulur. Fiyat/mum zaten tıklama anında
      // alınıyor; ama sunucu cevabı gelene kadar replay ilerlemeye devam
      // ettiğinden işaret ekranda birkaç mum GERİDE beliriyor ve işlem
      // "eski mumdan yapılmış" gibi görünüyordu.
      replayStore.setState({ isPlaying: false });

      const stop = parsePositive(stopLoss);
      const target = parsePositive(takeProfit);
      const qty = parsePositive(quantity);
      const byPercent = levelMode === 'percent';

      // Girilmiş ama geçersiz (negatif/sıfır) bir seviyeyi sessizce yok saymak,
      // pozisyonu stop'suz açmak demektir — hata verip işlemi durdur.
      if (stopLoss.trim() && stop === null) {
        setError('Stop pozitif bir değer olmalı.');
        return;
      }
      if (takeProfit.trim() && target === null) {
        setError('Hedef pozitif bir değer olmalı.');
        return;
      }
      if (qty === null) {
        setError('Miktar pozitif bir değer olmalı.');
        return;
      }

      setBusy(true);
      setError(null);
      try {
        // Oturum ön yüklemede açılmış olmalı; olmadıysa (ör. sunucu o an
        // uykudaydı) burada garanti edilir. `journal_trades.session_id`
        // gerçek bir `replay_sessions` satırına yabancı anahtar olduğundan
        // uydurma bir kimlikle pozisyon açılamaz.
        const activeSessionId = await replayStore.ensureSession(symbol, timeframe);

        await openTrade({
          symbol,
          provider,
          timeframe,
          side,
          entry_price: currentPrice,
          quantity: qty,
          // Yüzde modunda çevrimi sunucu yapar (RULES.md "Yasaklar").
          stop_loss: byPercent ? null : stop,
          take_profit: byPercent ? null : target,
          stop_loss_pct: byPercent ? stop : null,
          take_profit_pct: byPercent ? target : null,
          entry_bar_index: currentBarIndex,
          entry_time: barTimeIso,
          session_id: activeSessionId,
        });
        setStopLoss('');
        setTakeProfit('');
        await journalStore.reload(symbol, activeSessionId);
        logEvent('replay_trade_opened', { context: { symbol, side } });
      } catch (err: unknown) {
        setError(errorMessage(err, 'Pozisyon açılamadı.'));
        logError('replay_trade_open_failed', err, { symbol, side });
      } finally {
        setBusy(false);
      }
    },
    [busy, currentPrice, stopLoss, takeProfit, quantity, levelMode, symbol, provider, timeframe, currentBarIndex, barTimeIso]
  );

  const handleClose = useCallback(async () => {
    if (!position || !currentPrice || busy) return;
      // Emir anında oynatma durdurulur. Fiyat/mum zaten tıklama anında
      // alınıyor; ama sunucu cevabı gelene kadar replay ilerlemeye devam
      // ettiğinden işaret ekranda birkaç mum GERİDE beliriyor ve işlem
      // "eski mumdan yapılmış" gibi görünüyordu.
      replayStore.setState({ isPlaying: false });

    setBusy(true);
    setError(null);
    try {
      const closed = await closeTrade(position.id, {
        exit_price: currentPrice,
        exit_bar_index: currentBarIndex,
        exit_time: barTimeIso,
        exit_reason: 'manual',
      });
      await journalStore.reload(symbol, sessionId);
      logEvent('replay_trade_closed', { context: { symbol, pnl: closed.pnl } });
    } catch (err: unknown) {
      setError(errorMessage(err, 'Pozisyon kapatılamadı.'));
      logError('replay_trade_close_failed', err, { symbol });
    } finally {
      setBusy(false);
    }
  }, [position, currentPrice, busy, currentBarIndex, barTimeIso, symbol, sessionId]);

  // Klavye kısayolları: L (long), S (short), K (kapat).
  //
  // Replay'in hızı fareyle sınırlıydı — her işlem için panele nişan almak
  // gerekiyordu. Mum ilerletme zaten boşluk tuşunda (bkz. CandleChart), işlem
  // açma/kapatma da elin klavyeden ayrılmaması için buraya alındı.
  //
  // Dinleyici panelin kendisinde: kısayol yalnızca panel ekrandayken, yani
  // gerçekten işlem yapılabilecek durumdayken çalışsın.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      // Form alanına yazarken kısayol tetiklenmemeli (stop/hedef girerken
      // "s" yazmak short açardı).
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      // Tarayıcı/işletim sistemi kısayollarına karışma.
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      const key = e.key.toLowerCase();
      if (key === 'l' && !position) {
        e.preventDefault();
        void handleOpen('long');
      } else if (key === 's' && !position) {
        e.preventDefault();
        void handleOpen('short');
      } else if (key === 'k' && position) {
        e.preventDefault();
        void handleClose();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleOpen, handleClose, position]);

  const disabled = busy || !currentPrice;
  const currentPnl = livePnl && livePnl.positionId === positionId ? livePnl : null;
  const levelSuffix = levelMode === 'percent' ? '%' : '';

  // Dikey form: etiketler 52px'lik sabit sütunda, alanlar kalan genişlikte.
  // Böylece tüm alanların sol kenarı aynı çizgide durur.
  const rowClass = 'grid grid-cols-[52px_minmax(0,1fr)] items-center gap-2';
  const fieldLabel = 'text-2xs text-content-faint';
  const inputClass =
    'h-7 w-full min-w-0 bg-canvas border border-line-strong text-content text-2xs text-right rounded-md px-2 focus:border-accent-500 outline-none font-mono';
  const valueClass = 'text-right text-2xs font-mono tabular-nums truncate';

  return (
    // Grafiğin solundaki replay panelinin alt bölümü (bkz. CandleChart).
    // Eskiden grafiğin üstünde yüzen, sürüklenebilir yatay bir şeritti ve
    // mumları örtüyordu; artık kendi sütununda durur, taşınması gerekmez.
    <div className="flex flex-col gap-1.5 p-2.5">
      {/* Anlık fiyat */}
      <div className={rowClass}>
        <span className={fieldLabel}>Fiyat</span>
        <span className={`${valueClass} text-xs text-content-strong`}>{formatPrice(currentPrice)}</span>
      </div>

      {position ? (
        <>
          <div className={rowClass}>
            <span className={fieldLabel}>Pozisyon</span>
            <span className="flex items-center justify-end gap-1 text-2xs font-medium">
              {position.side === 'long' ? (
                <TrendingUp className="w-3 h-3 text-profit-400" />
              ) : (
                <TrendingDown className="w-3 h-3 text-loss-400" />
              )}
              <span className={position.side === 'long' ? 'text-profit-400' : 'text-loss-400'}>
                {position.side === 'long' ? 'LONG' : 'SHORT'}
              </span>
              <span className="text-content-faint font-mono">x{position.quantity ?? 1}</span>
            </span>
          </div>

          <div className={rowClass}>
            <span className={fieldLabel}>Giriş</span>
            <span className={`${valueClass} text-content`}>{formatPrice(position.entry_price)}</span>
          </div>
          <div className={rowClass}>
            <span className={fieldLabel}>Stop</span>
            <span className={`${valueClass} text-loss-400/90`}>{formatPrice(position.stop_loss)}</span>
          </div>
          <div className={rowClass}>
            <span className={fieldLabel}>Hedef</span>
            <span className={`${valueClass} text-profit-400/90`}>{formatPrice(position.take_profit)}</span>
          </div>

          {/* Anlık K/Z: girişten sonraki ilk mum geçene kadar "—". */}
          <div className={rowClass}>
            <span className={fieldLabel}>K/Z</span>
            <span
              title={
                currentPnl
                  ? `Son mum kapanışına (${formatPrice(currentPnl.mark)}) göre gerçekleşmemiş kâr/zarar`
                  : 'Kâr/zarar girişten sonraki ilk mumda görünür'
              }
              className={`${valueClass} font-semibold ${
                !currentPnl
                  ? 'text-content-faint'
                  : currentPnl.percent >= 0
                    ? 'text-profit-400'
                    : 'text-loss-400'
              }`}
            >
              {currentPnl ? formatPercent(currentPnl.percent, { signed: true }) : '—'}
            </span>
          </div>

          <button
            type="button"
            onClick={handleClose}
            disabled={disabled}
            title="Pozisyonu kapat (K)"
            className="mt-0.5 flex h-8 items-center justify-center gap-1 text-xs font-medium rounded-md bg-ink-50 text-ink-950 hover:bg-ink-100 disabled:opacity-50 disabled:cursor-not-allowed transition-all cursor-pointer"
          >
            {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <X className="w-3.5 h-3.5" />}
            Kapat
          </button>
        </>
      ) : (
        <>
          {/* Seviye birimi: mutlak fiyat mı, yüzde mi */}
          <div className="grid h-7 grid-cols-2 gap-0.5 bg-white/[0.03] border border-line rounded-md p-0.5">
            {(['price', 'percent'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => setLevelMode(mode)}
                title={mode === 'price' ? 'Seviyeleri fiyat olarak gir' : 'Seviyeleri yüzde olarak gir'}
                className={`text-2xs font-medium rounded transition-colors cursor-pointer ${
                  levelMode === mode
                    ? 'bg-accent-500/20 text-accent-300'
                    : 'text-content-faint hover:text-content'
                }`}
              >
                {mode === 'price' ? 'Fiyat' : 'Yüzde'}
              </button>
            ))}
          </div>

          <label className={rowClass}>
            <span className={fieldLabel}>Stop{levelSuffix}</span>
            <input
              type="number"
              min="0"
              step="any"
              value={stopLoss}
              onChange={(e) => setStopLoss(e.target.value)}
              placeholder="—"
              className={inputClass}
            />
          </label>

          <label className={rowClass}>
            <span className={fieldLabel}>Hedef{levelSuffix}</span>
            <input
              type="number"
              min="0"
              step="any"
              value={takeProfit}
              onChange={(e) => setTakeProfit(e.target.value)}
              placeholder="—"
              className={inputClass}
            />
          </label>

          <label className={rowClass}>
            <span className={fieldLabel}>Miktar</span>
            <input
              type="number"
              min="0"
              step="any"
              value={quantity}
              onChange={(e) => setQuantity(e.target.value)}
              className={inputClass}
            />
          </label>

          <div className="mt-0.5 grid grid-cols-2 gap-1.5">
            <button
              type="button"
              onClick={() => handleOpen('long')}
              disabled={disabled}
              title="Long pozisyon aç (L)"
              className="flex h-8 items-center justify-center gap-1 text-xs font-medium rounded-md bg-profit-500/15 text-profit-400 border border-profit-500/40 hover:bg-profit-500/25 disabled:opacity-40 disabled:cursor-not-allowed transition-all cursor-pointer"
            >
              <TrendingUp className="w-3.5 h-3.5" />
              Long
            </button>
            <button
              type="button"
              onClick={() => handleOpen('short')}
              disabled={disabled}
              title="Short pozisyon aç (S)"
              className="flex h-8 items-center justify-center gap-1 text-xs font-medium rounded-md bg-loss-500/15 text-loss-400 border border-loss-500/40 hover:bg-loss-500/25 disabled:opacity-40 disabled:cursor-not-allowed transition-all cursor-pointer"
            >
              <TrendingDown className="w-3.5 h-3.5" />
              Short
            </button>
          </div>
        </>
      )}

      {/* "Son işlem" özeti buradan kaldırıldı: aynı bilgi artık geçmiş
          şeridinde, tüm işlemlerle birlikte ve tarihleriyle duruyor
          (bkz. ReplayHistoryPanel). */}

      {error && (
        <div className="flex items-start gap-1 rounded-md border border-loss-500/30 bg-loss-500/10 px-2 py-1 text-2xs text-loss-400">
          <AlertTriangle className="w-3 h-3 flex-shrink-0 mt-px" />
          <span>{error}</span>
        </div>
      )}
    </div>
  );
}
