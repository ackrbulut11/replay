import React from 'react';
import { useNavigate, useLocation, Navigate, Link } from 'react-router-dom';
import { GoogleLogin } from '@react-oauth/google';
import type { CredentialResponse } from '@react-oauth/google';
import { ArrowRight, BarChart2, Zap, ShieldCheck, TrendingUp, CheckCircle2 } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
// Logo en fazla 36 px gösteriliyor; 1024 px'lik orijinal (324 KB) yerine
// retina için 4 kat büyüklükte küçük kopya (orijinal assets/logo.jpg'de duruyor).
import logoImg from '../assets/logo-144.jpg';
import { errorMessage } from '../utils/errors';

/**
 * Landing page ile aynı tasarım dili: siyah zemin (#0a0b0e), tek emerald
 * vurgu, ince beyaz kenarlıklar. Sağdaki illüstrasyon, landing hero'sundaki
 * ReplayPreview ile birebir aynı olmasın diye ayrı, elle çizilmiş bir grafik
 * animasyonu — eski tasarımın görsel formatı (cam efekti, gölge, döndürülmüş
 * rozetler) korunuyor, indigo/amber tonları emerald'a çevrildi.
 *
 * Ekran metni bilinçli olarak İngilizcedir (kullanıcı onayıyla) — landing
 * page İngilizce, giriş akışı ondan sonra geldiği için dil tutarlılığı
 * korunuyor. CLAUDE.md'nin "UI metni Türkçedir" kuralına bilerek istisna.
 */

const Container: React.FC<{ children: React.ReactNode; className?: string }> = ({
  children,
  className = '',
}) => (
  <div className={`mx-auto w-full max-w-[1080px] px-6 ${className}`}>{children}</div>
);

/**
 * Girişten sonra dönülecek yol. Yalnızca uygulama içi bir yol kabul edilir:
 * `state.from` istemciden geldiği için dış bir adrese yönlendirme yapılamasın.
 */
function safeReturnPath(from: unknown): string {
  const path =
    typeof from === 'string'
      ? from
      : from && typeof from === 'object' && typeof (from as { pathname?: unknown }).pathname === 'string'
        ? (from as { pathname: string }).pathname
        : '';
  return path.startsWith('/app') ? path : '/app';
}

const UP = '#3ecf8e';
const DOWN = '#ef5f6b';
/** Trend çizgisi ve altındaki dolgu için mavi-yeşil (teal) arası vurgu rengi. */
const TREND = '#22b8a3';

export const LoginPage: React.FC<{ onBack?: () => void }> = () => {
  const { isAuthenticated, isGuest, loginWithGoogle, loginAsGuest } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [error, setError] = React.useState<string | null>(null);
  /** Google kimliği alındı, backend'e gönderiliyor (bkz. AuthContext.loginWithGoogle). */
  const [isSigningIn, setIsSigningIn] = React.useState(false);
  const [isStartingGuest, setIsStartingGuest] = React.useState(false);
  const [animKey, setAnimKey] = React.useState(0);

  // Misafirin kilitli bir bölümden geldiği yer: girişten sonra oraya döner.
  const returnTo = safeReturnPath((location.state as { from?: unknown } | null)?.from);

  if (isAuthenticated && !isGuest) {
    return <Navigate to={returnTo} replace />;
  }

  const handleGuest = async () => {
    try {
      setError(null);
      setIsStartingGuest(true);
      await loginAsGuest();
      navigate('/app/chart', { replace: true });
    } catch (err: unknown) {
      setIsStartingGuest(false);
      setError(errorMessage(err, 'Could not start a guest session.'));
    }
  };

  /**
   * `viaDev` yalnızca hata metnini seçmek için var.
   *
   * Dev girişi başarısız olduğunda backend, Google akışına düşüp "Sunucu
   * Google kimlik doğrulaması için yapılandırılmamış" diyordu — oysa
   * kullanıcı Google'a değil dev butonuna basmıştı ve gerçek sebep hemen
   * her zaman token uyuşmazlığı ya da kapalı backend oluyordu.
   */
  const handleSuccess = async (credentialResponse: CredentialResponse, viaDev = false) => {
    if (!credentialResponse.credential) {
      setError(
        viaDev
          ? 'VITE_DEV_LOGIN_TOKEN tanımlı değil. frontend/.env.local dosyasına ekleyip dev sunucusunu yeniden başlatın.'
          : 'Google did not return a credential. Please try again.'
      );
      return;
    }
    try {
      setError(null);
      setIsSigningIn(true);
      await loginWithGoogle(credentialResponse.credential);
      navigate(returnTo, { replace: true });
    } catch (err: unknown) {
      setIsSigningIn(false);
      const raw = errorMessage(err, '');
      // Yalnızca backend'in "Google kimlik doğrulaması …" reddi: sunucuya
      // ulaşılamadı metni de "Google" geçiyor ama token'la ilgisi yok.
      if (viaDev && raw.includes('Google kimlik')) {
        setError(
          'Dev girişi reddedildi: frontend/.env.local içindeki VITE_DEV_LOGIN_TOKEN ile ' +
            "backend/.env içindeki DEV_LOGIN_TOKEN birebir aynı olmalı. Değiştirdiyseniz " +
            'her iki sunucuyu da yeniden başlatın.'
        );
        return;
      }
      setError(raw || 'Something went wrong while signing in.');
    }
  };

  const handleError = () => {
    setError('Google sign-in failed. Please try again.');
  };

  return (
    /* Zemindeki parıltı yeşilden vurgu rengine alındı: yeşil bu üründe kâr
       demek ve hemen yanındaki "+68.4% Win Rate" rozetiyle aynı renk olunca
       ikisi birbirine karışıyordu. */
    <div className="flex min-h-screen items-center bg-canvas [background-image:radial-gradient(120%_100%_at_100%_0%,rgba(47,136,184,0.20),transparent_65%)] text-content-strong antialiased">
      <section className="relative w-full">
        <Container className="relative grid grid-cols-1 items-center gap-14 py-12 lg:grid-cols-[minmax(0,0.85fr)_minmax(0,1fr)] lg:gap-12">
          <div>
            <Link to="/" className="inline-block transition-opacity hover:opacity-80">
              <img
                src={logoImg}
                alt="REPLAY"
                className="h-9 w-9 rounded-md object-cover opacity-90"
              />
            </Link>
            <h1 className="mt-5 text-[30px] font-semibold leading-[1.15] tracking-[-0.025em] text-content-strong sm:text-[36px]">
              Sign in to REPLAY.
            </h1>
            <p className="mt-4 max-w-[380px] text-base leading-[1.75] text-content-muted">
              Test strategies, replay the market and review your data.
            </p>

            {error && (
              <p role="alert" className="mt-5 max-w-[380px] rounded-md border border-loss-500/20 bg-loss-500/[0.06] px-3 py-2 text-sm text-loss-400/90">
                {error}
              </p>
            )}

            {/* `color-scheme: light` bilerek: sayfa `dark`, Google'ın buton
                iframe'inin içi ise `light`. İkisi farklı olunca tarayıcı
                iframe'i şeffaf değil opak beyaz zeminle boyuyor — tanınmış
                hesapla gelen kişiselleştirilmiş butonun ("Sign in as …")
                çevresinde beyaz bir çerçeve kalıyordu. Aynı şemayı vermek
                zemini şeffaf bırakır; butonun kendi koyu teması değişmez. */}
            <div className="mt-8" style={{ colorScheme: 'light' }}>
              <GoogleLogin
                onSuccess={handleSuccess}
                onError={handleError}
                theme="filled_black"
                shape="pill"
                size="large"
                text="signin_with"
                locale="en"
              />
            </div>

            {isSigningIn && (
              <p role="status" className="mt-3 text-sm text-content-muted">
                Signing you in…
              </p>
            )}

            {/* Google girişi hesabı yoksa ilk girişte açar; ayrı bir kayıt
                adımı yok. Misafir girişi ikincil: kayıt duvarı olmadan
                grafiğe bakmak isteyen için. Misafirken buraya gelen kişiye
                tekrar sunulmaz, o zaten misafir. */}
            <p className="mt-3 max-w-[380px] text-xs leading-relaxed text-content-faint">
              No account yet? Signing in with Google creates one.
            </p>
            {!isGuest && (
              <button
                type="button"
                onClick={handleGuest}
                disabled={isStartingGuest || isSigningIn}
                className="group mt-6 inline-flex items-center gap-1.5 text-sm text-content-muted underline decoration-line-strong underline-offset-4 transition-colors ease-out hover:text-content-strong hover:decoration-accent-400 disabled:cursor-wait disabled:opacity-60"
              >
                {isStartingGuest ? 'Opening the chart…' : 'Continue as guest'}
                <ArrowRight
                  size={14}
                  strokeWidth={1.75}
                  className="transition-transform ease-out group-hover:translate-x-0.5"
                  aria-hidden
                />
              </button>
            )}
            {!isGuest && (
              <p className="mt-1.5 max-w-[380px] text-xs leading-relaxed text-content-faint">
                Charts, indicators and drawing tools on 1h, 4h and 1D. Nothing is saved to an account.
              </p>
            )}
            {isGuest && (
              <Link
                to="/app/chart"
                className="mt-6 inline-flex items-center gap-1.5 text-sm text-content-muted underline decoration-line-strong underline-offset-4 transition-colors ease-out hover:text-content-strong hover:decoration-accent-400"
              >
                Back to the chart
              </Link>
            )}

            {/* Yalnızca yerel geliştirme derlemesinde görünür (import.meta.env.DEV).
                Google akışını atlayıp backend'in DEV_LOGIN_TOKEN bypass'ını kullanır
                (bkz. backend/.env, .env.example ve auth/dependencies.py). Üretim
                build'inde bu buton hiç render edilmez. */}
            {import.meta.env.DEV && import.meta.env.VITE_DEV_LOGIN_TOKEN && (
              <button
                disabled={isSigningIn}
                onClick={() =>
                  handleSuccess({ credential: import.meta.env.VITE_DEV_LOGIN_TOKEN }, true)
                }
                className="mt-3 w-full max-w-[280px] rounded-md border border-dashed border-warn-500/40 px-4 py-2 text-xs font-medium text-warn-300 transition-colors ease-out hover:bg-warn-950"
              >
                Dev test girişi
              </button>
            )}

            {/* Küçük özellik rozetleri — Google butonunun hemen altında,
                landing page'in tek cümlelik açıklamalarına göre daha "cool"
                bir görünüm istendiği için düz metin yerine ikon+etiket
                kartlarına dönüldü. */}
            <div className="mt-8 grid grid-cols-3 gap-2 border-t border-line pt-6">
              <div className="flex items-center justify-center gap-1.5 rounded-lg border border-line bg-white/[0.03] p-2 text-center">
                <BarChart2 size={13} className="shrink-0 text-accent-400" />
                <span className="text-2xs text-content-muted">Replay</span>
              </div>
              <div className="flex items-center justify-center gap-1.5 rounded-lg border border-line bg-white/[0.03] p-2 text-center">
                <Zap size={13} className="shrink-0 text-accent-400" />
                <span className="text-2xs text-content-muted">Strategies</span>
              </div>
              <div className="flex items-center justify-center gap-1.5 rounded-lg border border-line bg-white/[0.03] p-2 text-center">
                <ShieldCheck size={13} className="shrink-0 text-accent-400" />
                <span className="text-2xs text-content-muted">Secure</span>
              </div>
            </div>
          </div>

          {/* Sağ taraf: elle çizilmiş trend çizgisi + mum illüstrasyonu.
              Bilinçli olarak kutu/kart görünümünde değil — kenarlık ve arka
              plan yok, sayfanın kendi zeminine oturuyor. Grafik gövdesi bir
              radial mask ile kenarlarda sayfaya doğru soluyor (daha doğal
              bir geçiş için); rozetler bu maskenin dışında, tam opak kalıyor. */}
          <div className="lg:pl-2">
            <button
              type="button"
              onClick={() => setAnimKey((k) => k + 1)}
              className="relative w-full cursor-pointer text-left"
              title="Click to replay the drawing animation"
              aria-label="Replay the chart drawing animation"
            >
              <style>{`
                @keyframes loginDrawLine {
                  0% { stroke-dashoffset: 600; }
                  100% { stroke-dashoffset: 0; }
                }
                @keyframes loginFadeInFill {
                  0% { opacity: 0; }
                  100% { opacity: 1; }
                }
              `}</style>

              <div className="absolute -top-3 left-2 z-20 flex items-center gap-2.5 rounded-2xl border border-accent-500/25 bg-surface-raised px-3 py-2 shadow-xl backdrop-blur-md transform -rotate-2">
                <div className="flex h-7 w-7 items-center justify-center rounded-xl bg-accent-500/15 text-accent-400">
                  <TrendingUp size={16} />
                </div>
                <div>
                  <div className="text-2xs font-medium text-content-muted">Signal integrity</div>
                  <div className="text-xs font-medium text-profit-400">Closed bars only</div>
                </div>
              </div>

              <div className="absolute -bottom-2 right-2 z-20 flex items-center gap-2.5 rounded-2xl border border-accent-500/25 bg-surface-raised px-3 py-2 shadow-xl backdrop-blur-md transform rotate-2">
                <div className="flex h-7 w-7 items-center justify-center rounded-xl bg-accent-500/15 text-accent-400">
                  <CheckCircle2 size={16} />
                </div>
                <div>
                  <div className="text-2xs font-medium text-content-muted">Execution model</div>
                  <div className="text-xs font-medium text-accent-300">Next-bar open</div>
                </div>
              </div>

              <div className="[mask-image:radial-gradient(ellipse_82%_82%_at_50%_48%,black_55%,transparent_100%)]">
                <svg viewBox="0 0 400 240" fill="none" xmlns="http://www.w3.org/2000/svg" className="h-auto w-full">
                  <defs>
                    <linearGradient id="loginChartFill" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor={TREND} stopOpacity="0.32" />
                      <stop offset="100%" stopColor={TREND} stopOpacity="0" />
                    </linearGradient>
                    <linearGradient id="loginChartLine" x1="0" y1="0" x2="1" y2="0">
                      <stop offset="0%" stopColor="#3454d1" />
                      <stop offset="60%" stopColor={TREND} />
                      <stop offset="100%" stopColor={UP} />
                    </linearGradient>
                  </defs>

                  <path
                    className="login-illustration-motion"
                    key={`fill-${animKey}`}
                    d="M30 180 Q80 140 120 160 T210 110 T290 80 T370 45 L370 200 L30 200 Z"
                    fill="url(#loginChartFill)"
                    style={{ animation: 'loginFadeInFill 2.2s ease-in-out forwards' }}
                  />
                  <path
                    className="login-illustration-motion"
                    key={`line-${animKey}`}
                    d="M30 180 Q80 140 120 160 T210 110 T290 80 T370 45"
                    stroke="url(#loginChartLine)"
                    strokeWidth="3.5"
                    strokeLinecap="round"
                    strokeDasharray="600"
                    strokeDashoffset="600"
                    style={{ animation: 'loginDrawLine 2.2s cubic-bezier(0.4, 0, 0.2, 1) forwards' }}
                  />

                  {[
                    [60, 130, 175, 54, 140, 24, UP],
                    [95, 125, 165, 89, 132, 22, DOWN],
                    [130, 115, 160, 124, 122, 28, UP],
                    [165, 100, 145, 159, 108, 20, DOWN],
                    [200, 80, 130, 194, 88, 32, UP],
                    [235, 65, 110, 229, 72, 26, UP],
                    [270, 60, 100, 264, 68, 18, DOWN],
                    [305, 40, 85, 299, 45, 32, UP],
                    [340, 25, 65, 334, 30, 28, UP],
                  ].map(([lx, ly1, ly2, rx, ry, rh, color], i) => (
                    <g key={i}>
                      <line x1={lx} y1={ly1} x2={lx} y2={ly2} stroke={color as string} strokeWidth="1.5" />
                      <rect x={rx} y={ry} width="12" height={rh} rx="2" fill={color as string} />
                    </g>
                  ))}

                  <circle cx="370" cy="45" r="5" fill={UP} />
                </svg>
              </div>
            </button>
          </div>
        </Container>
      </section>
    </div>
  );
};
