/**
 * Veri yükleyen bileşenlerin ortak boş / hata / uyarı / yükleniyor görünümleri.
 *
 * Her ekran kendi metnini ve aksiyonunu verir; burada yalnızca tutarlı görünüm
 * ve davranış (retry yalnızca yeniden denenebilir hatada, hata kodu
 * kopyalanabilir, spinner gecikmeli) tek yerde tutulur.
 */

import { useState, type ReactNode } from 'react';
import { AlertTriangle, Check, Copy, Inbox, RefreshCw, TriangleAlert } from 'lucide-react';
import type { AppError, ErrorSource } from '../../types/async';
import { useDelayedFlag } from '../../hooks/useDelayedFlag';

export interface StateAction {
  label: string;
  onClick: () => void;
}

/** Hata kaynağının kullanıcıya gösterilen etiketi. */
export const ERROR_SOURCE_LABEL: Record<ErrorSource, string> = {
  data: 'Veri sağlayıcı',
  strategy: 'Strateji / parametre',
  server: 'Sunucu',
  network: 'Bağlantı',
};

interface EmptyStateProps {
  title: string;
  description?: ReactNode;
  action?: StateAction;
  /** Dar alanlarda (yan panel, modal listesi) daha az dolgu. */
  compact?: boolean;
  testId?: string;
}

export function EmptyState({ title, description, action, compact, testId }: EmptyStateProps) {
  return (
    <div
      data-testid={testId}
      className={`flex flex-col items-center justify-center gap-2 text-center ${compact ? 'px-3 py-6' : 'px-4 py-10'}`}
    >
      <Inbox className="h-5 w-5 text-content-faint" strokeWidth={1.5} aria-hidden />
      <p className="text-xs font-medium text-content">{title}</p>
      {description && <p className="max-w-sm text-2xs leading-relaxed text-content-faint">{description}</p>}
      {action && (
        <button
          type="button"
          onClick={action.onClick}
          className="mt-1 rounded-md border border-line-strong px-3 py-1.5 text-xs text-content transition-colors ease-out hover:border-ink-500 hover:bg-surface-hover"
        >
          {action.label}
        </button>
      )}
    </div>
  );
}

interface ErrorStateProps {
  error: AppError;
  /** Verilirse ve hata yeniden denenebilirse "Tekrar dene" butonu çıkar. */
  onRetry?: () => void;
  onDismiss?: () => void;
  compact?: boolean;
  testId?: string;
}

export function ErrorState({ error, onRetry, onDismiss, compact, testId }: ErrorStateProps) {
  const [copied, setCopied] = useState(false);

  const copyCode = async () => {
    try {
      await navigator.clipboard.writeText(`${error.code}: ${error.message}`);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Pano izni yoksa sessizce geç: kod zaten ekranda okunabilir durumda.
    }
  };

  return (
    <div
      role="alert"
      data-testid={testId}
      data-error-code={error.code}
      className={`rounded-md border border-loss-600/50 bg-loss-950 text-xs text-loss-300 ${compact ? 'px-2.5 py-2' : 'px-3 py-2.5'}`}
    >
      <div className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" strokeWidth={1.75} aria-hidden />
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-2xs uppercase tracking-wide text-loss-400/80">{ERROR_SOURCE_LABEL[error.source]}</p>
          <p className="break-words">{error.message}</p>
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            {onRetry && error.retryable && (
              <button
                type="button"
                onClick={onRetry}
                className="flex items-center gap-1 rounded border border-loss-600/60 px-2 py-0.5 text-2xs text-loss-300 transition-colors hover:bg-loss-900"
              >
                <RefreshCw className="h-3 w-3" strokeWidth={1.75} aria-hidden />
                Tekrar dene
              </button>
            )}
            <button
              type="button"
              onClick={() => void copyCode()}
              title="Hata kodunu panoya kopyala"
              className="flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-2xs text-loss-400/80 transition-colors hover:bg-loss-900"
            >
              {copied ? <Check className="h-3 w-3" aria-hidden /> : <Copy className="h-3 w-3" aria-hidden />}
              {copied ? 'Kopyalandı' : error.code}
            </button>
            {onDismiss && (
              <button
                type="button"
                onClick={onDismiss}
                className="ml-auto text-2xs text-loss-400/80 hover:text-loss-300"
              >
                Kapat
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

interface WarningBannerProps {
  children: ReactNode;
  testId?: string;
}

/** Hata değil: sonuç geçerli ama kullanıcının bilmesi gereken bir kısıt var. */
export function WarningBanner({ children, testId }: WarningBannerProps) {
  return (
    <div
      role="status"
      data-testid={testId}
      className="flex items-start gap-2 rounded-md border border-warn-500/40 bg-warn-950 px-3 py-2 text-xs text-warn-300"
    >
      <TriangleAlert className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" strokeWidth={1.75} aria-hidden />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

interface DelayedSpinnerProps {
  active: boolean;
  label?: string;
  testId?: string;
}

/** 250 ms'den kısa yüklemelerde hiç görünmeyen, görünürse en az 500 ms kalan spinner. */
export function DelayedSpinner({ active, label, testId }: DelayedSpinnerProps) {
  const visible = useDelayedFlag(active);
  if (!visible) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid={testId}
      className="flex items-center justify-center gap-2 py-6 text-xs text-content-faint"
    >
      <span className="h-4 w-4 animate-spin rounded-full border-2 border-line-strong border-t-accent-400" aria-hidden />
      {label && <span>{label}</span>}
    </div>
  );
}
