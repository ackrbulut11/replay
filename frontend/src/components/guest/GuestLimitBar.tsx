import { useEffect } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { Lock, X } from 'lucide-react';
import { guestPromptStore, useGuestPromptStore } from '../../store/guestPromptStore';
import { GUEST_LIMIT_COPY } from './guestAccess';

/** Şeridin kendiliğinden kapanma süresi; okumak için yeterli, akışı tıkamaz. */
const AUTO_HIDE_MS = 9000;

/**
 * Misafirin grafikte bir sınıra çarptığını söyleyen alt şerit.
 *
 * Bilinçli olarak modal değil: kullanıcı grafiğin başında, bir zaman dilimi
 * seçti ya da favori ekledi. Odağı çalan bir pencere onu işinden koparırdı;
 * şerit neyin kapalı olduğunu ve nasıl açılacağını söyler, sonra çekilir.
 */
export default function GuestLimitBar() {
  const { limit, seq } = useGuestPromptStore();
  const navigate = useNavigate();
  const location = useLocation();

  useEffect(() => {
    if (!limit) return;
    const timer = setTimeout(() => guestPromptStore.close(), AUTO_HIDE_MS);
    return () => clearTimeout(timer);
  }, [limit, seq]);

  if (!limit) return null;

  return (
    /* `bottom-16`: grafiğin altındaki istatistik çubuğunun (≈44px) üstünde
       dursun, onu örtmesin. */
    <div className="pointer-events-none fixed inset-x-0 bottom-16 z-50 flex justify-center px-3 pb-safe">
      <div
        key={seq}
        role="status"
        className="pointer-events-auto flex w-full max-w-[560px] items-center gap-3 rounded-lg border border-line bg-surface-overlay py-2.5 pl-3.5 pr-2 shadow-xl animate-scaleUp"
      >
        <Lock className="h-4 w-4 shrink-0 text-accent-400" strokeWidth={1.75} aria-hidden />
        <p className="min-w-0 flex-1 text-sm leading-snug text-content">{GUEST_LIMIT_COPY[limit]}</p>
        <button
          type="button"
          onClick={() => {
            guestPromptStore.close();
            navigate('/login', { state: { from: location.pathname } });
          }}
          className="shrink-0 rounded-md bg-accent-600 px-3 py-1.5 text-xs font-medium text-ink-950 transition-colors ease-out hover:bg-accent-400"
        >
          Giriş yap
        </button>
        <button
          type="button"
          onClick={() => guestPromptStore.close()}
          aria-label="Kapat"
          className="tap-target flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-content-faint transition-colors ease-out hover:bg-surface-hover hover:text-content"
        >
          <X className="h-3.5 w-3.5" strokeWidth={1.75} />
        </button>
      </div>
    </div>
  );
}
