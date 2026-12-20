/**
 * Misafir oturumunun sınırları — arayüz tarafındaki tek kaynak.
 *
 * Asıl kısıt sunucuda (misafir token'ı yalnızca piyasa uçlarında geçerli,
 * zaman dilimi ve fiyat listesi orada da sınırlı); buradaki sabitler yalnızca
 * kilitleri ve açıklamaları doğru yerde göstermek için.
 */
import type { NavigationTab } from '../Sidebar';
import type { GuestLimit } from '../../store/guestPromptStore';

/** Sunucudaki `GUEST_TIMEFRAMES` ile aynı. */
export const GUEST_TIMEFRAMES: readonly string[] = ['1h', '4h', '1d'];

/** Sunucudaki `GUEST_MAX_QUOTE_SYMBOLS` ile aynı. */
export const GUEST_MAX_WATCHLIST = 3;

export const GUEST_LOCKED_TABS: ReadonlySet<NavigationTab> = new Set<NavigationTab>([
  'strategy',
  'replay',
  'scanner',
  'backtest',
  'journal',
  'admin',
]);

export function isGuestTimeframe(tf: string): boolean {
  return GUEST_TIMEFRAMES.includes(tf);
}

export type LockedFeature = 'strategy' | 'replay' | 'journal' | 'scanner' | 'backtest';

export interface LockedFeatureCopy {
  name: string;
  title: string;
  body: string;
  points: string[];
}

/**
 * Kilitli sekmelerin metni. Yalnızca ürünün gerçekten yaptığını anlatır:
 * kazanç vaadi, uydurma sayı yok (PRODUCT.md, "Ölçmediğini iddia etme").
 */
export const LOCKED_FEATURES: Record<LockedFeature, LockedFeatureCopy> = {
  strategy: {
    name: 'Strateji Motoru',
    title: 'Kuralını kod yazmadan kur, geçmiş veride sına.',
    body:
      'RSI, EMA, ATR gibi göstergeleri VE/VEYA gruplarıyla birleştir; tek sembolde değerlendir ya da ' +
      'izleme listenin tamamını tek seferde tara.',
    points: [
      'Komisyon ve kayma dahil performans raporu',
      'Kâr al / zarar durdur, açığa satış, sinyal gecikmesi',
      'Toplu tarama ve sermaye paylaşımlı portföy sonucu',
    ],
  },
  replay: {
    name: 'Replay Modu',
    title: 'Piyasayı geleceği görmeden, mum mum yeniden yaşa.',
    body:
      'Geçmişte bir tarihe dön, grafiği o andan itibaren oynat ve kararını yalnızca kapanmış mumlara ' +
      'bakarak ver. Sonraki mum, sen ilerletene kadar gizli kalır.',
    points: [
      'İstediğin tarih, sembol ve zaman diliminde başla',
      'Oynatırken alış/satış aç, işlemlerin günlüğe yazılsın',
      'Kör mod: sembolü ve tarihi gizleyerek pratik yap',
    ],
  },
  journal: {
    name: 'Trade Journal',
    title: 'Manuel kararlarını stratejinle aynı terazide tart.',
    body:
      'Replay sırasında açtığın işlemler burada toplanır. Aynı pencerede bir stratejiyi çalıştırıp iki ' +
      'tarafı aynı rapor, aynı maliyet ve aynı başlangıç bakiyesiyle karşılaştırabilirsin.',
    points: [
      'Oturum bazında işlem listesi ve performans',
      'Manuel ↔ otomatik karşılaştırma, metrik bazında fark',
      'İşlemler maliyetsiz saklanır, maliyet karşılaştırmada eklenir',
    ],
  },
  scanner: {
    name: 'Scanner',
    title: 'Bir kuralı bütün listende aynı anda çalıştır.',
    body:
      'Tarama bugün Strateji Motoru içindeki toplu tarama sekmesinde. Ayrı Scanner ekranı geliştiriliyor; ' +
      'ikisi de hesabına bağlı stratejilerle çalışır.',
    points: [
      'Favorilerindeki her sembolde aynı kural',
      'Sembol bazında sonuç ve açık pozisyon durumu',
      'Geçmiş taramalar hesabında saklanır',
    ],
  },
  backtest: {
    name: 'Backtest',
    title: 'Stratejinin geçmişini tek sayfada oku.',
    body:
      'Özkaynak eğrisi ve drawdown raporları bu sekmeye geliyor. Bugün bir kuralın geçmiş performansını ' +
      'Strateji Motoru üzerinden ölçebilirsin.',
    points: [
      'Al-tut ile kıyaslı getiri',
      'Kazanma oranı, en büyük düşüş, işlem sayısı',
      'Aynı rapor manuel günlükte de kullanılır',
    ],
  },
};

export const GUEST_LIMIT_COPY: Record<GuestLimit, string> = {
  timeframe: 'Misafir modunda 1 saat, 4 saat ve 1 gün açık. Dakikalık ve haftalık grafikler hesapla açılır.',
  watchlist: `Misafir olarak en fazla ${GUEST_MAX_WATCHLIST} favori tutabilirsin. Hesapla sınır kalkar, favorilerin de taşınır.`,
  alerts: 'Alarmlar sunucuda senin adına izlenir; bunun için bir hesap gerekiyor.',
  lists: 'Özel listeler hesabında saklanır. Misafir olarak yalnızca Favoriler kullanılabilir.',
};
