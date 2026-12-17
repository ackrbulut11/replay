/**
 * Veri yükleyen ekranların ortak durum (state) modeli.
 *
 * Eskiden her ekran `loading`/`error`/`data` gibi ayrı bayraklar tutuyordu.
 * Bayraklar birbirinden bağımsız olduğu için anlamsız kombinasyonlara izin
 * veriyorlardı: `loading=false, error=null, data=[]` hem "henüz hiç
 * yüklenmedi" hem "yüklendi ama boş" demek olabiliyordu; sembol aramada bir
 * ağ hatası bu yüzden "sembol bulunamadı" diye görünüyordu.
 *
 * Discriminated union ile her an TAM OLARAK bir durum geçerlidir ve her
 * durum yalnızca kendisine ait alanları taşır. Durumları `switch` ile işlerken
 * `default` dalında `assertNever` çağrılırsa, yeni bir durum eklenip bir ekranda
 * unutulduğunda `tsc` derlemeyi kırar.
 */

import type { EvaluateRequest, EvaluateResponse } from './strategy';

/** Boş sonucun nedeni — her biri farklı başlık/açıklama/aksiyon gerektirir. */
export type EmptyReason =
  /** Kullanıcının henüz hiç kaydı yok (ilk kullanım). */
  | 'first_use'
  /** Strateji çalıştı ama hiç işlem üretmedi. */
  | 'no_trades'
  /** Arama/filtre hiçbir kayıtla eşleşmedi. */
  | 'no_match'
  /** Seçilen tarih aralığında hiç mum yok. */
  | 'empty_range';

/** Hatanın kaynağı — kullanıcıya "kimin hatası" olduğunu söyler. */
export type ErrorSource =
  /** Veri sağlayıcı (Yahoo, Binance, Twelve Data…) veri vermedi. */
  | 'data'
  /** Strateji/parametre geçersiz — kullanıcı düzeltebilir. */
  | 'strategy'
  /** Sunucunun kendi hatası. */
  | 'server'
  /** Sunucuya hiç ulaşılamadı (bağlantı yok, uyku modu…). */
  | 'network';

/** Arayüzde gösterilecek normalize edilmiş hata. */
export interface AppError {
  /** Makine tarafından okunur sabit kod (ör. `data_range_empty`); kopyalanabilir. */
  code: string;
  /** Kullanıcıya gösterilecek Türkçe mesaj. */
  message: string;
  source: ErrorSource;
  /** Aynı istek tekrar denenirse düzelebilir mi? Retry butonu yalnızca o zaman çıkar. */
  retryable: boolean;
}

/**
 * Liste/arama gibi tek seferlik yüklemelerin genel durumu.
 *
 * `previous`: yeniden yüklenirken ya da hata alındığında bir önceki başarılı
 * veri soluk olarak gösterilmeye devam edebilir — içeriği boşaltıp spinner
 * koymak layout shift'e yol açar.
 */
export type AsyncState<T> =
  | { status: 'idle' }
  | { status: 'loading'; previous?: T }
  | { status: 'empty'; reason: EmptyReason }
  | { status: 'error'; error: AppError; previous?: T }
  | { status: 'success'; data: T };

/** Tamamlanmış bir testte kullanıcıya hata değil uyarı olarak gösterilecek durum. */
export interface RunWarning {
  code: string;
  message: string;
}

/**
 * Tekli strateji testinin (backtest) durumu.
 *
 * `requestKey`, sonucu üreten isteğin kimliğidir. Formdaki ayarlar değişince
 * sonuç "güncel değil" sayılır; bu ayrı bir durum değil, `requestKey`'in
 * formdan türetilen anahtarla karşılaştırılmasından TÜRETİLİR — aksi halde
 * her durumun bir de "bayat" eşi gerekirdi.
 */
export type BacktestRun =
  | { status: 'idle' }
  | { status: 'running'; startedAt: number; requestKey: string; stage?: 'data' | 'evaluate' }
  | {
      status: 'empty';
      reason: Extract<EmptyReason, 'no_trades' | 'empty_range'>;
      requestKey: string;
      /** `no_trades` durumunda test yine de bir sonuç (mum sayısı, al-tut) döndürür. */
      result?: EvaluateResponse;
      /**
       * Testi üreten istek. Açıklama/aksiyon formun ŞU ANKİ hâline değil
       * buna göre seçilir: kullanıcı tarih filtresini temizleyince "aralıkta
       * veri yok" metni "sağlayıcı bu sembol için veri vermedi"ye dönüyordu.
       */
      request?: EvaluateRequest;
    }
  | { status: 'error'; error: AppError; requestKey: string }
  | { status: 'done'; result: EvaluateResponse; requestKey: string; warnings: RunWarning[] }
  | {
      status: 'cancelled';
      requestKey: string;
      /** `user`: kullanıcı iptal etti; `interrupted`: sayfa yenilenirken yarıda kaldı. */
      reason?: 'user' | 'interrupted';
    };

/**
 * Exhaustive `switch` için derleme zamanı koruması.
 *
 * `switch (state.status) { ...; default: return assertNever(state); }` —
 * bir durum işlenmeden kalırsa `state` burada `never` olmaz ve tsc hata verir.
 * Çalışma anında buraya gelinmesi (ör. backend'den beklenmeyen bir değer)
 * sessizce yanlış ekran göstermek yerine hata fırlatır; ErrorBoundary yakalar.
 */
export function assertNever(value: never): never {
  throw new Error(`İşlenmemiş durum: ${JSON.stringify(value)}`);
}
