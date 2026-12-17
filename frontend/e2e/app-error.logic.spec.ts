/**
 * Hata gövdesinin çözülmesi (services/api.ts `describeError`) ve arayüzün
 * ortak `AppError` biçimine çevrilmesi (utils/errors.ts `toAppError`).
 */
import { expect, test } from '@playwright/test';
import { ApiError, describeError } from '../src/services/api';
import { toAppError } from '../src/utils/errors';

test('standart hata gövdesi code/source/retryable alanlarıyla okunur', () => {
  const body = JSON.stringify({
    detail: 'Belirtilen aralıkta veri bulunamadı',
    code: 'data_range_empty',
    message: 'Belirtilen aralıkta veri bulunamadı',
    source: 'data',
    retryable: false,
  });
  const d = describeError(body, 404);
  expect(d.message).toBe('Belirtilen aralıkta veri bulunamadı');
  expect(d.meta).toEqual({ code: 'data_range_empty', source: 'data', retryable: false });

  const app = toAppError(new ApiError(d.message, 404, d.transient, d.meta));
  expect(app).toEqual({
    code: 'data_range_empty',
    message: 'Belirtilen aralıkta veri bulunamadı',
    source: 'data',
    retryable: false,
  });
});

test('yalnızca detail taşıyan eski gövde durum kodundan tahmin edilir', () => {
  const d = describeError(JSON.stringify({ detail: 'Geçersiz parametre' }), 400);
  const app = toAppError(new ApiError(d.message, 400, d.transient, d.meta));
  expect(app).toMatchObject({ code: 'http_400', source: 'strategy', retryable: false });
});

test('sunucunun açık "yeniden denenemez" bildirimi 502 tahminini ezer', () => {
  const body = JSON.stringify({
    detail: 'Sembol sağlayıcıda yok',
    code: 'provider_symbol_unknown',
    source: 'data',
    retryable: false,
  });
  const d = describeError(body, 502);
  expect(d.transient).toBe(false);
  expect(toAppError(new ApiError(d.message, 502, d.transient, d.meta)).retryable).toBe(false);
});

test('gövdesiz 5xx ve bağlantı hatası ağ kaynaklı ve yeniden denenebilir', () => {
  const d = describeError('', 500);
  expect(d.transient).toBe(true);
  expect(toAppError(new ApiError(d.message, 500, d.transient, d.meta))).toMatchObject({
    source: 'network',
    retryable: true,
  });
  expect(toAppError(new ApiError('x', 0, true))).toMatchObject({
    code: 'network_unreachable',
    source: 'network',
    retryable: true,
  });
  expect(toAppError(new TypeError('Failed to fetch'))).toMatchObject({ source: 'network' });
});

test('HTML gövde arayüze basılmaz; bilinmeyen kaynak değeri yok sayılır', () => {
  const d = describeError('<html><body>Bad gateway</body></html>', 400);
  expect(d.message).toBe('API hatası: 400');
  const weird = describeError(JSON.stringify({ detail: 'x', source: 'uzay' }), 400);
  expect(weird.meta.source).toBeUndefined();
});

test('429 istek sınırı yeniden denenebilir sunucu hatasıdır', () => {
  expect(toAppError(new ApiError('Çok fazla istek', 429))).toMatchObject({
    code: 'rate_limited',
    source: 'server',
    retryable: true,
  });
});
