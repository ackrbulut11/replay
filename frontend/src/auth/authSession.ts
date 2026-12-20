// Access token yalnızca bu sekmenin belleğinde yaşar. Sayfa yenilendiğinde
// httpOnly refresh cookie üzerinden yeniden alınır; localStorage'daki bir token
// XSS tarafından kalıcı olarak okunamaz.
let currentAccessToken: string | null = null;
let refreshInFlight: Promise<string | null> | null = null;
let refreshController: AbortController | null = null;
let sessionGeneration = 0;

export class SessionChangedError extends Error {
  constructor() {
    super('Oturum değişti; önceki isteğin sonucu kullanılmadı.');
    this.name = 'SessionChangedError';
  }
}

export const getSessionGeneration = () => sessionGeneration;
export function assertSessionGeneration(generation: number): void {
  if (generation !== sessionGeneration) throw new SessionChangedError();
}

export const TOKEN_STORAGE_KEY = 'replay_access_token';
export const UNAUTHORIZED_EVENT = 'replay:unauthorized';
export const SESSION_CLEARED_EVENT = 'replay:session-cleared';
export const TOKEN_CHANGED_EVENT = 'replay:token-changed';

const LEGACY_SESSION_KEYS = [
  TOKEN_STORAGE_KEY,
  'replay_auth_token',
  'replay_user',
  'replay_single_eval_history',
  'replay_strategy_order',
  'replay_watchlists_v2',
];

export function getAccessToken(): string | null {
  return currentAccessToken;
}

export function hasAccessToken(): boolean {
  return currentAccessToken !== null;
}

export function setSessionAccessToken(token: string | null): void {
  currentAccessToken = token;
  window.dispatchEvent(new CustomEvent(TOKEN_CHANGED_EVENT, { detail: token }));
}

// ─── Misafir oturumu ────────────────────────────────────────────────────────
//
// Misafir token'ı sunucuda hiçbir kayda bağlı değil ve yalnızca piyasa
// uçlarında (grafik verisi, sembol arama, en fazla 3 sembollük fiyat) geçerli.
// Refresh cookie'si olmadığı için sayfa yenilenince kaybolmasın diye
// localStorage'da tutulur — gerçek kullanıcı token'ının aksine, sızsa bile
// hiçbir kişisel veriye erişim vermez.

export const GUEST_SESSION_KEY = 'replay_guest_session';

let guestSession = false;

export interface StoredGuestSession<U> {
  token: string;
  user: U;
}

export function isGuestSession(): boolean {
  return guestSession;
}

export function startGuestSession<U>(token: string, user: U): void {
  guestSession = true;
  try {
    localStorage.setItem(GUEST_SESSION_KEY, JSON.stringify({ token, user }));
  } catch {
    // Depolama kapalıysa oturum yalnızca bu sekmede yaşar.
  }
  setSessionAccessToken(token);
}

/** Kayıtlı misafir oturumunu okur; süresi dolmuşsa siler ve null döner. */
export function readStoredGuestSession<U>(): StoredGuestSession<U> | null {
  try {
    const raw = localStorage.getItem(GUEST_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredGuestSession<U>;
    if (typeof parsed?.token !== 'string' || tokenExpired(parsed.token)) {
      localStorage.removeItem(GUEST_SESSION_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/** JWT'nin `exp` alanına bakar (imza doğrulaması sunucunun işi). */
function tokenExpired(token: string): boolean {
  try {
    const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return typeof payload.exp !== 'number' || payload.exp * 1000 <= Date.now();
  } catch {
    return true;
  }
}

export function clearStoredSession(): void {
  sessionGeneration += 1;
  refreshController?.abort();
  refreshController = null;
  refreshInFlight = null;
  LEGACY_SESSION_KEYS.forEach((key) => localStorage.removeItem(key));
  guestSession = false;
  localStorage.removeItem(GUEST_SESSION_KEY);
  setSessionAccessToken(null);
  window.dispatchEvent(new Event(SESSION_CLEARED_EVENT));
}

export function notifyUnauthorized(): void {
  clearStoredSession();
  window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
}

export async function refreshAccessToken(): Promise<string | null> {
  // Misafirin refresh cookie'si yok; süresi dolan misafir yeniden başlar.
  if (guestSession) return null;
  if (refreshInFlight) return refreshInFlight;
  const generation = sessionGeneration;
  const controller = new AbortController();
  refreshController = controller;

  refreshInFlight = (async () => {
    try {
      const response = await fetch('/api/auth/refresh', {
        method: 'POST',
        credentials: 'include',
        signal: controller.signal,
      });
      if (!response.ok) return null;
      const data = await response.json();
      assertSessionGeneration(generation);
      const token = typeof data.access_token === 'string' ? data.access_token : null;
      setSessionAccessToken(token);
      return token;
    } catch {
      return null;
    } finally {
      if (generation === sessionGeneration) {
        refreshInFlight = null;
        refreshController = null;
      }
    }
  })();

  return refreshInFlight;
}
