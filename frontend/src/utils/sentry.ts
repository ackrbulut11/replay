type SentryModule = typeof import('@sentry/react');
type CaptureContext = Parameters<SentryModule['captureException']>[1];

const SENTRY_DSN = import.meta.env.VITE_SENTRY_DSN;

// SDK yalnızca DSN doluysa, AYRI bir parça olarak indirilir. Eskiden
// `@sentry/react` statik import ediliyordu ve DSN boşken (yerel geliştirme,
// şu anki üretim) hiç kullanılmadığı halde her kullanıcının ilk yüklemesine
// biniyordu.
let sdk: SentryModule | null = null;
// SDK inene kadar yakalanan hatalar kaybolmasın: yüklenince gönderilir.
const pending: Array<[unknown, CaptureContext]> = [];
const MAX_PENDING = 20;

/**
 * Yalnızca VITE_SENTRY_DSN doluysa başlatılır (güvenli varsayılan: kapalı).
 * Böylece yerel geliştirmede hiçbir olay gönderilmez ve SDK indirilmez.
 */
export function initSentry(): void {
  if (!SENTRY_DSN) return;

  void import('@sentry/react')
    .then((mod) => {
      mod.init({
        dsn: SENTRY_DSN,
        environment: import.meta.env.PROD ? 'production' : 'development',
        // Ücretsiz/düşük plan kotasını hızla tüketmemek için düşük tutulur;
        // hata (exception) yakalama bundan etkilenmez.
        tracesSampleRate: 0.1,
      });
      sdk = mod;
      for (const [error, context] of pending.splice(0)) {
        mod.captureException(error, context);
      }
    })
    .catch(() => {
      // SDK indirilemezse (ağ, reklam engelleyici) uygulama etkilenmez.
      pending.length = 0;
    });
}

function captureException(error: unknown, context?: CaptureContext): void {
  if (!SENTRY_DSN) return;
  if (sdk) {
    sdk.captureException(error, context);
  } else if (pending.length < MAX_PENDING) {
    pending.push([error, context]);
  }
}

/** Çağıranlar için eski `Sentry.captureException(...)` arayüzü korunur. */
export const Sentry = { captureException };
