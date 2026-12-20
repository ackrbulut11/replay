import {
  getAccessToken,
  notifyUnauthorized,
  refreshAccessToken,
  getSessionGeneration,
  assertSessionGeneration,
  isGuestSession,
} from '../auth/authSession';
import { logEvent } from './eventLog';
import type { ErrorSource } from '../types/async';

const API_BASE_URL = '/api';

/** Hata/olay kayıt ucu (services/eventLog.ts) — kendi hatası kaydedilmez. */
const EVENT_LOG_URL = '/api/analytics/events';

export const fetchWithAuth = async (url: string, options: RequestInit = {}, token: string | null): Promise<Response> => {
  const headers = new Headers(options.headers || {});

  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  if (!headers.has('Content-Type') && !(options.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
  }

  const updatedOptions: RequestInit = {
    ...options,
    headers,
    credentials: 'include'
  };

  const fullUrl = url.startsWith('http') ? url : `${API_BASE_URL}${url.startsWith('/') ? '' : '/'}${url}`;
  return fetch(fullUrl, updatedOptions);
};

/** Misafir oturumunda yalnızca bu önekteki uçlara istek gider. */
const GUEST_ALLOWED_PREFIX = `${API_BASE_URL}/market/`;

function isGuestAllowedUrl(url: string): boolean {
  return url.startsWith(GUEST_ALLOWED_PREFIX);
}

/** Misafirin erişemediği bir uca istek atılmak istendi (istek gönderilmedi). */
export class GuestRestrictedError extends Error {
  constructor() {
    super('Bu özellik için giriş yapmanız gerekiyor.');
    this.name = 'GuestRestrictedError';
  }
}

/** HTTP durum kodunu taşıyan API hatası — çağıran taraf geçici hataları ayırt edebilsin. */
export class ApiError extends Error {
  readonly status: number;
  /** Sunucuya ulaşılamadığı için oluşmuş, yeniden denenebilir bir hata mı? */
  readonly transient: boolean;
  /**
   * Backend'in standart hata gövdesinden (`{detail, code, message, source,
   * retryable}`, bkz. backend app/core/errors.py) gelen alanlar. Eski uçlar
   * yalnızca `detail` döndürür; o zaman boştur ve `toAppError` durum
   * kodundan tahmin eder.
   */
  readonly code?: string;
  readonly source?: ErrorSource;
  readonly retryable?: boolean;

  constructor(
    message: string,
    status: number,
    transient = false,
    meta: { code?: string; source?: ErrorSource; retryable?: boolean } = {},
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.transient = transient;
    this.code = meta.code;
    this.source = meta.source;
    this.retryable = meta.retryable;
  }
}

const ERROR_SOURCES: readonly ErrorSource[] = ['data', 'strategy', 'server', 'network'];

/**
 * Geçici (yeniden denenebilir) hata mı?
 *
 * Sunucuya ulaşılamaması, çoğunlukla uyku modundan uyanan Render örneğine denk
 * gelen bir isteğe işaret eder; aynı istek birazdan başarılı olur.
 */
export function isTransientError(error: unknown): boolean {
  if (error instanceof ApiError) return error.transient;
  // fetch ağ hatasında TypeError fırlatır (bağlantı hiç kurulamadı).
  return error instanceof TypeError;
}

const UNREACHABLE_MESSAGE =
  'Sunucuya ulaşılamadı (uyku modundan uyanıyor olabilir). Lütfen tekrar deneyin.';

/**
 * Hata gövdesinden okunabilir bir mesaj ve "yeniden denenebilir mi" bilgisi üretir.
 *
 * Ağ geçidi hataları (Vercel/Render) JSON değil HTML sayfa döndürür; bu gövdeyi
 * olduğu gibi göstermek arayüze ham HTML basardı.
 *
 * Gövdesi boş bir 5xx de "ulaşılamadı" sayılır: uygulamanın kendi 500'ü her
 * zaman bir gövde taşır, boş gövde isteği hiç iletemeyen ara katmandan gelir
 * (Vercel router'ı 502, Vite dev proxy'si 500 döndürür).
 */
interface DescribedError {
  message: string;
  transient: boolean;
  meta: { code?: string; source?: ErrorSource; retryable?: boolean };
}

export function describeError(raw: string, status: number): DescribedError {
  const body = raw.trim();
  const unreachable =
    status === 502 || status === 503 || status === 504 || (status >= 500 && !body);

  let detail = '';
  const meta: DescribedError['meta'] = {};
  try {
    const json = JSON.parse(body) as Record<string, unknown> | null;
    const parsed = json?.detail;
    if (typeof parsed === 'string') detail = parsed.trim();
    else if (parsed) detail = JSON.stringify(parsed);
    if (typeof json?.message === 'string' && json.message.trim()) detail = json.message.trim();
    if (typeof json?.code === 'string') meta.code = json.code;
    if (typeof json?.source === 'string' && (ERROR_SOURCES as readonly string[]).includes(json.source)) {
      meta.source = json.source as ErrorSource;
    }
    if (typeof json?.retryable === 'boolean') meta.retryable = json.retryable;
  } catch {
    // JSON değil: aşağıdaki sabit mesajlara düşülür.
  }

  // Sunucu açıkça "yeniden denenemez" dediyse (ör. 502 ile dönen kalıcı bir
  // sağlayıcı hatası) bu, durum kodundan yapılan tahminden önce gelir.
  if (unreachable) {
    return { message: detail || UNREACHABLE_MESSAGE, transient: meta.retryable ?? true, meta };
  }
  if (detail) return { message: detail, transient: false, meta };

  // HTML/uzun gövdeyi arayüze basma; yalnızca kısa ve etiketsiz metne güven.
  if (body && body.length <= 200 && !body.includes('<')) {
    return { message: body, transient: false, meta };
  }

  return { message: `API hatası: ${status}`, transient: false, meta };
}

/**
 * `fetch`, bağlantı hiç kurulamadığında ham `TypeError: Failed to fetch`
 * fırlatır. Bu mesaj kullanıcıya gösterilemez; ulaşılamama durumunun geri
 * kalanıyla aynı biçime çevrilir.
 */
async function fetchOrThrow(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (err) {
    // İptal bir ağ hatası DEĞİLDİR: olduğu gibi iletilir ki çağıran
    // `isAbortError` ile ayırt edebilsin. Eskiden bu da "Sunucuya
    // ulaşılamadı"ya çevriliyordu; sembol değiştirirken iptal edilen eski
    // grafik isteği, yenisi yüklenirken ekrana bağlantı hatası basabiliyordu.
    if (init.signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) throw err;
    throw new ApiError(UNREACHABLE_MESSAGE, 0, true);
  }
}

/**
 * Kimlik doğrulamalı JSON isteği — backend'e giden tüm çağrıların ortak yolu.
 *
 * Token'ı sekme belleğinden okur, 401'de oturumu düşürür ve hata gövdesini
 * güvenilir biçimde çözer. Doğrudan `fetch` kullanmak yerine bunu tercih edin:
 * aksi halde istek token'sız gider ve 401 alır.
 */
export async function apiRequest<T>(url: string, options: RequestInit = {}): Promise<T> {
  // Misafir token'ı yalnızca piyasa uçlarında geçerli. Başka bir uca gitseydi
  // 401 alır ve `notifyUnauthorized` misafiri oturumdan atardı; istek hiç
  // gönderilmez. Arayüz bu durumları zaten kilitli gösterir — bu bir emniyet.
  if (isGuestSession() && !isGuestAllowedUrl(url)) {
    throw new GuestRestrictedError();
  }
  const generation = getSessionGeneration();
  const token = getAccessToken();

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((options.headers as Record<string, string>) || {}),
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  let response = await fetchOrThrow(url, { ...options, headers });
  assertSessionGeneration(generation);

  // Access token 30 dakikada doluyor: doğrudan oturumu düşürmeden önce
  // refresh_token cookie'siyle bir kez yeni token almayı dene.
  if (response.status === 401) {
    const newToken = await refreshAccessToken();
    assertSessionGeneration(generation);
    if (newToken) {
      headers['Authorization'] = `Bearer ${newToken}`;
      response = await fetchOrThrow(url, { ...options, headers });
      assertSessionGeneration(generation);
    }
  }

  if (!response.ok) {
    // Token yok/geçersiz/süresi dolmuş ve refresh de başarısız: oturumu düşür.
    if (response.status === 401) {
      notifyUnauthorized();
      throw new Error('Oturumunuz sona erdi. Lütfen tekrar giriş yapın.');
    }

    // Yakalanmamış sunucu hataları düz metin döner; doğrudan response.json()
    // çağırmak burada patlar ve gerçek hata mesajı kaybolur.
    const raw = await response.text().catch(() => '');
    assertSessionGeneration(generation);
    const { message: errorMessage, transient, meta } = describeError(raw, response.status);

    // Hata kaydının KENDİ hatası yeniden kaydedilmez: logEvent de bu
    // fonksiyonu kullanıyor. Sunucuya ulaşılamadığında kayıt isteği de
    // başarısız oluyor ve her başarısızlık yeni bir kayıt isteği doğuruyordu —
    // sonsuz döngü (backend kapalıyken bir dakikada 5.500+ istek; canlıda
    // Render her uyuduğunda Vercel'e ve Render'a istek yağmuru).
    // Ulaşılamama (transient) hataları da kaydedilmez: o anda kayıt ucuna da
    // ulaşılamıyor, istek yalnızca bağlantı havuzunu doldurur.
    if (!url.includes(EVENT_LOG_URL) && !transient) {
      void logEvent('api_error', {
        level: response.status >= 500 ? 'error' : 'warning',
        message: errorMessage,
        context: { status: response.status, url, transient, code: meta.code },
      });
    }

    throw new ApiError(errorMessage, response.status, transient, meta);
  }

  // 204 gibi gövdesiz yanıtlarda json() patlar.
  if (response.status === 204) {
    return undefined as T;
  }
  const data = await response.json();
  assertSessionGeneration(generation);
  return data;
}
