import { ApiError } from '../services/api';
import type { AppError } from '../types/async';

/**
 * Yakalanan hatalardan kullanıcıya gösterilebilir mesaj çıkarma.
 *
 * Yakalanan hata her yerde `any` olarak tipleniyordu (32 yer). `any` yalnızca
 * RULES.md #10'a aykırı değil, aynı zamanda `err.message`'ı kontrolsüz okumaya
 * davet ediyor: fırlatılan şey bir `Error` olmak zorunda değil (bir string, bir
 * yanıt nesnesi ya da `undefined` de olabilir) ve o durumda arayüzde
 * "undefined" yazıyordu.
 *
 * Doğru tip `unknown`'dur; daraltmayı burada bir kez yapıyoruz.
 */

/** `Error`, `{message}` taşıyan nesne ya da düz string olabilir. */
export function errorMessage(error: unknown, fallback = 'Beklenmeyen bir hata oluştu.'): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error.trim()) return error;
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message;
  }
  return fallback;
}

/**
 * İstek iptal edildi mi? (`AbortController.abort()`)
 *
 * İptal bir HATA DEĞİLDİR: kullanıcı sembol/zaman dilimi değiştirdiğinde
 * eskiyen istekler bilerek iptal ediliyor ve bunu konsola hata olarak yazmak
 * gerçek arızaları gürültüde boğuyordu.
 */
export function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError')
  );
}

/**
 * Yakalanan herhangi bir hatayı arayüzün ortak `AppError` biçimine çevirir.
 *
 * Backend standart gövdeyi (`code/source/retryable`) gönderdiyse o kullanılır.
 * Göndermediyse (eski uçlar, ağ geçidi hataları) kaynak ve yeniden
 * denenebilirlik HTTP durum kodundan tahmin edilir:
 *   0 / ağ hatası → network, yeniden denenebilir
 *   400, 422      → strategy (kullanıcının girdisi), denenemez
 *   404           → data, denenemez
 *   429           → server, yeniden denenebilir (istek sınırı)
 *   502           → data (bu backend sağlayıcı arızasını 502 ile bildirir)
 *   5xx           → server, yeniden denenebilir
 */
export function toAppError(error: unknown, fallback = 'Beklenmeyen bir hata oluştu.'): AppError {
  const message = errorMessage(error, fallback);

  if (error instanceof ApiError) {
    const guessed = guessFromStatus(error.status, error.transient);
    return {
      code: error.code ?? guessed.code,
      message,
      source: error.source ?? guessed.source,
      retryable: error.retryable ?? guessed.retryable,
    };
  }
  // fetch, bağlantı hiç kurulamadığında TypeError fırlatır.
  if (error instanceof TypeError) {
    return { code: 'network_unreachable', message, source: 'network', retryable: true };
  }
  return { code: 'unexpected', message, source: 'server', retryable: true };
}

function guessFromStatus(
  status: number,
  transient: boolean,
): Pick<AppError, 'code' | 'source' | 'retryable'> {
  if (status === 0) return { code: 'network_unreachable', source: 'network', retryable: true };
  if (status === 400 || status === 422) return { code: `http_${status}`, source: 'strategy', retryable: false };
  if (status === 404) return { code: 'http_404', source: 'data', retryable: false };
  if (status === 429) return { code: 'rate_limited', source: 'server', retryable: true };
  if (status === 502) return { code: 'http_502', source: transient ? 'network' : 'data', retryable: true };
  if (status >= 500) return { code: `http_${status}`, source: transient ? 'network' : 'server', retryable: true };
  return { code: `http_${status}`, source: 'server', retryable: transient };
}
