import { lazy, Suspense } from 'react';
import { Routes, Route, Navigate } from 'react-router-dom';
import ProtectedRoute from './components/ProtectedRoute';
import PublicOnlyRoute from './components/PublicOnlyRoute';

// Uygulama kabuğu (grafik, izleme listesi, store'lar, @dnd-kit...) AYRI bir
// parça olarak yalnızca `/app/*` açılınca indirilir. Eskiden ana paketteydi:
// landing ve giriş sayfasına gelen her ziyaretçi kullanmayacağı ~120 KB'lık
// (gzip) kabuğu indirip çalıştırıyordu.
const MainApp = lazy(() => import('./App'));

// Doğrudan `/app` açılıyorsa kabuk ve grafik paralel indirilmeye başlar; aksi
// halde index -> App -> CandleChart sırayla (şelale) inerdi. Aynı modül
// sözleri `lazy()` tarafından paylaşıldığı için iki kez indirilmez.
if (typeof window !== 'undefined' && window.location.pathname.startsWith('/app')) {
  void import('./App');
  void import('./charts/CandleChart');
}
const LoginPage = lazy(() =>
  import('./pages/LoginPage').then((module) => ({ default: module.LoginPage }))
);
const LandingPage = lazy(() =>
  import('./pages/LandingPage').then((module) => ({ default: module.LandingPage }))
);

export function Root() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center bg-canvas text-sm text-content-muted" role="status">
          REPLAY yükleniyor…
        </div>
      }
    >
      <Routes>
        <Route
          path="/"
          element={
            <PublicOnlyRoute>
              <LandingPage />
            </PublicOnlyRoute>
          }
        />
        <Route
          path="/login"
          element={
            <PublicOnlyRoute>
              <LoginPage />
            </PublicOnlyRoute>
          }
        />
        <Route
          path="/app/*"
          element={
            <ProtectedRoute>
              <MainApp />
            </ProtectedRoute>
          }
        />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Suspense>
  );
}

export default Root;
