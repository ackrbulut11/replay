/**
 * Sayı / yüzde / para / tarih biçimlendirme — tek yerden ve Türkçe yerelle.
 *
 * Eskiden her ekran kendi `toFixed`'ini yazıyordu: ondalık ayırıcı nokta
 * çıkıyordu ("12.50%"), `toLocaleString(undefined)` kullanan yerler tarayıcı
 * diline göre değişiyordu ve `value || 0` kalıbı tanımsız (null) bir metriği
 * sessizce 0'a çeviriyordu — "kazanma oranı %0" ile "kazanma oranı
 * hesaplanamadı (0 işlem)" aynı şey değil.
 *
 * Kural: tanımsız, NaN ya da sonsuz her değer "—" olarak gösterilir.
 */

export const LOCALE = 'tr-TR';
export const MISSING = '—';

/** Sonlu bir sayı mı? (null/undefined/NaN/±Infinity değil) */
export function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

const numberFormats = new Map<string, Intl.NumberFormat>();
function nf(options: Intl.NumberFormatOptions): Intl.NumberFormat {
  const key = JSON.stringify(options);
  let f = numberFormats.get(key);
  if (!f) {
    f = new Intl.NumberFormat(LOCALE, options);
    numberFormats.set(key, f);
  }
  return f;
}

/** 1234.5 → "1.234,50" (varsayılan 2 basamak). */
export function formatNumber(value: number | null | undefined, digits = 2): string {
  if (!isFiniteNumber(value)) return MISSING;
  return nf({ minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
}

/** Tam sayı: 12000 → "12.000". */
export function formatInteger(value: number | null | undefined): string {
  if (!isFiniteNumber(value)) return MISSING;
  return nf({ maximumFractionDigits: 0 }).format(value);
}

/**
 * Fiyat: büyüklüğe göre basamak — 0.00001234 gibi kripto fiyatları 2
 * basamakta "0,00" olurdu.
 */
export function formatPrice(value: number | null | undefined): string {
  if (!isFiniteNumber(value)) return MISSING;
  const abs = Math.abs(value);
  const digits = abs >= 1000 ? 2 : abs >= 1 ? 2 : abs >= 0.01 ? 4 : 8;
  return nf({ minimumFractionDigits: Math.min(digits, 2), maximumFractionDigits: digits }).format(value);
}

/**
 * Yüzde PUANI biçimlendirir (backend yüzdeleri 12.5 = %12,5 olarak verir).
 * `signed`: pozitifte "+" (getiri/fark gibi yönlü değerler için).
 * Türkçe yazımda yüzde işareti sayının önüne gelir: "%12,50".
 */
export function formatPercent(
  value: number | null | undefined,
  { digits = 2, signed = false }: { digits?: number; signed?: boolean } = {},
): string {
  if (!isFiniteNumber(value)) return MISSING;
  return nf({
    style: 'percent',
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
    signDisplay: signed ? 'exceptZero' : 'auto',
  }).format(value / 100);
}

/** Para: 10234.5, 'USD' → "$10.234,50". Para birimi bilinmiyorsa düz sayı. */
export function formatMoney(
  value: number | null | undefined,
  currency?: string | null,
  digits = 2,
): string {
  if (!isFiniteNumber(value)) return MISSING;
  if (!currency) return formatNumber(value, digits);
  try {
    return nf({ style: 'currency', currency, minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
  } catch {
    // Geçersiz para birimi kodu: sayıyı yine de göster.
    return `${formatNumber(value, digits)} ${currency}`;
  }
}

/** Unix saniyesi → "17 Ara 2026 14:30". Geçersizse "—". */
export function formatDateTime(unixSeconds: number | null | undefined): string {
  if (!isFiniteNumber(unixSeconds)) return MISSING;
  const d = new Date(unixSeconds * 1000);
  if (Number.isNaN(d.getTime())) return MISSING;
  return d.toLocaleString(LOCALE, {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

const pluralRules = new Intl.PluralRules(LOCALE);

/**
 * Sayı + isim: formatCount(12, 'işlem') → "12 işlem".
 *
 * Türkçede sayıdan sonra isim tekil kalır ("12 işlem", "12 trades" değil),
 * bu yüzden çoğu çağrıda tek biçim yeter; farklı biçim gereken yerler için
 * `{ one, other }` verilebilir (Intl.PluralRules ile seçilir).
 */
export function formatCount(
  count: number | null | undefined,
  noun: string | { one: string; other: string },
): string {
  if (!isFiniteNumber(count)) return MISSING;
  const word = typeof noun === 'string' ? noun : pluralRules.select(count) === 'one' ? noun.one : noun.other;
  return `${formatInteger(count)} ${word}`;
}

/** Yön rengi için: pozitif/negatif/nötr (tanımsız → nötr). */
export function signTone(value: number | null | undefined): 'positive' | 'negative' | 'neutral' {
  if (!isFiniteNumber(value) || value === 0) return 'neutral';
  return value > 0 ? 'positive' : 'negative';
}
