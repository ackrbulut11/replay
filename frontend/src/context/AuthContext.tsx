import React, { createContext, useContext, useState, useEffect } from 'react';
import {
  clearStoredSession,
  getAccessToken,
  getSessionGeneration,
  assertSessionGeneration,
  isGuestSession,
  readStoredGuestSession,
  refreshAccessToken,
  startGuestSession,
  setSessionAccessToken,
  TOKEN_CHANGED_EVENT,
  UNAUTHORIZED_EVENT,
} from '../auth/authSession';

export interface User {
  id: string;
  email: string;
  name?: string;
  avatar_url?: string;
  initial_balance: number;
  currency: string;
  /** Sunucudaki ADMIN_EMAILS listesine göre hesaplanır; yalnızca arayüz ipucudur. */
  is_admin?: boolean;
  /** Misafir oturumu: yalnızca grafik, gösterge ve çizim açık (bkz. guestAccess.ts). */
  is_guest?: boolean;
}

interface AuthContextType {
  user: User | null;
  accessToken: string | null;
  /** Uygulamaya girebilir mi — misafir de dahil. */
  isAuthenticated: boolean;
  isGuest: boolean;
  isLoading: boolean;
  loginWithGoogle: (credential: string) => Promise<void>;
  loginAsGuest: () => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

const API_BASE_URL = '/api';

/** Giriş ekranı İngilizce olduğu için (bkz. LoginPage) bu metin de İngilizce. */
const SERVER_UNREACHABLE_MESSAGE =
  'Google sign-in worked, but the REPLAY server is not responding right now. ' +
  'It may be starting up — please try again in a minute.';

const GUEST_UNREACHABLE_MESSAGE =
  'The REPLAY server is not responding right now. It may be starting up — please try again in a minute.';

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);

  const clearSession = () => {
    clearStoredSession();
    setUser(null);
  };

  // Herhangi bir API çağrısı 401 dönerse oturumu düşür ve giriş ekranına dön.
  useEffect(() => {
    const handleUnauthorized = () => {
      setAccessToken(null);
      setUser(null);
    };
    window.addEventListener(UNAUTHORIZED_EVENT, handleUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, handleUnauthorized);
  }, []);

  useEffect(() => {
    const handleTokenChanged = (event: Event) => {
      setAccessToken((event as CustomEvent<string | null>).detail);
    };
    window.addEventListener(TOKEN_CHANGED_EVENT, handleTokenChanged);
    return () => window.removeEventListener(TOKEN_CHANGED_EVENT, handleTokenChanged);
  }, []);

  // Sayfa açıldığında httpOnly cookie ile oturumu yeniden kur.
  useEffect(() => {
    const initAuth = async () => {
      const generation = getSessionGeneration();
      // Önceki sürümlerden kalan okunabilir token/kullanıcı kopyalarını temizle.
      localStorage.removeItem('replay_access_token');
      localStorage.removeItem('replay_auth_token');
      localStorage.removeItem('replay_user');
      try {
        const token = await refreshAccessToken();
        assertSessionGeneration(generation);
        if (!token) {
          // Gerçek oturum yoksa süresi dolmamış bir misafir oturumu var mı?
          const guest = readStoredGuestSession<User>();
          if (guest) {
            startGuestSession(guest.token, guest.user);
            setUser(guest.user);
          }
        }
        if (token) {
          const userRes = await fetch(`${API_BASE_URL}/auth/me`, {
            headers: { 'Authorization': `Bearer ${token}` },
          });
          if (userRes.ok) {
            const restoredUser = await userRes.json();
            assertSessionGeneration(generation);
            setUser(restoredUser);
          } else {
            assertSessionGeneration(generation);
            setIsLoading(false);
            clearStoredSession();
          }
        }
      } catch (err) {
        console.error("Auth init silent refresh failed:", err);
      } finally {
        if (generation === getSessionGeneration()) setIsLoading(false);
      }
    };

    initAuth();
  }, []);

  const loginWithGoogle = async (credential: string) => {
    clearSession();
    const generation = getSessionGeneration();
    // `isLoading` burada BİLEREK değiştirilmez: o yalnızca açılıştaki oturum
    // geri yüklemesi içindir ve PublicOnlyRoute onu görünce giriş sayfasını
    // söküp yerine spinner koyar. Eskiden giriş isteği sırasında true
    // yapılıyordu; sayfa sökülüyor, istek başarısız olunca sıfırdan çiziliyor
    // ve hata mesajı da kayboluyordu — kullanıcıya "Google'la girdim ama beni
    // giriş sayfasına geri attı" gibi görünüyordu. Bekleme durumu LoginPage'in
    // kendi state'inde tutulur.
    let res: Response;
    try {
      res = await fetch(`${API_BASE_URL}/auth/google`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        credentials: 'include',
        body: JSON.stringify({ credential })
      });
    } catch {
      // Ağ hatası: tarayıcının ham "Failed to fetch" metni yerine.
      throw new Error(SERVER_UNREACHABLE_MESSAGE);
    }

    if (!res.ok) {
      // Gövde her zaman JSON değil: Vite dev proxy backend'e ulaşamadığında
      // düz metin bir 500 döndürüyor ve `res.json()` burada SyntaxError
      // fırlatıyordu — kullanıcı giriş ekranında "Unexpected token" görüyordu.
      let detail = '';
      try {
        detail = (await res.json())?.detail ?? '';
      } catch {
        detail = '';
      }
      // 502/503/504 backend'e hiç ulaşılamadığı demek (ör. Render'ın
      // uyutulan servisi uyanamadığında Vercel 503 döndürüyor). Google
      // girişi başarılı olduğu halde kullanıcı giriş sayfasında kalıyor;
      // sebebin bizim sunucumuz olduğu açıkça yazmalı.
      if (!detail && res.status >= 500) {
        detail = `${SERVER_UNREACHABLE_MESSAGE} (HTTP ${res.status})`;
      }
      throw new Error(detail || `Giriş başarısız (HTTP ${res.status})`);
    }

    const data = await res.json();
    assertSessionGeneration(generation);
    setSessionAccessToken(data.access_token);
    setUser(data.user);
  };

  /**
   * Misafir oturumu açar. Sunucu hiçbir kayıt tutmaz; token yalnızca piyasa
   * uçlarında geçerlidir ve 24 saat sonra düşer.
   */
  const loginAsGuest = async () => {
    clearSession();
    const generation = getSessionGeneration();
    let res: Response;
    try {
      res = await fetch(`${API_BASE_URL}/auth/guest`, { method: 'POST' });
    } catch {
      throw new Error(GUEST_UNREACHABLE_MESSAGE);
    }
    if (!res.ok) {
      let detail = '';
      try {
        detail = (await res.json())?.detail ?? '';
      } catch {
        detail = '';
      }
      throw new Error(
        res.status >= 500 ? `${GUEST_UNREACHABLE_MESSAGE} (HTTP ${res.status})` : detail || `HTTP ${res.status}`
      );
    }
    const data = await res.json();
    assertSessionGeneration(generation);
    startGuestSession(data.access_token, data.user);
    setUser(data.user);
  };

  const logout = async () => {
    const wasGuest = isGuestSession();
    const token = getAccessToken();
    clearSession();
    setIsLoading(false);
    // Misafirin sunucuda kapatılacak bir oturumu yok.
    if (wasGuest) return;
    try {
      await fetch(`${API_BASE_URL}/auth/logout`, {
        method: 'POST',
        credentials: 'include',
        headers: token
          ? { 'Authorization': `Bearer ${token}` }
          : undefined,
      });
    } catch (err) {
      console.error("Logout error:", err);
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        accessToken,
        isAuthenticated: !!accessToken && !!user,
        isGuest: !!user?.is_guest,
        isLoading,
        loginWithGoogle,
        loginAsGuest,
        logout
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
