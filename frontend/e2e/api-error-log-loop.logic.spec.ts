/**
 * Hata kaydının kendi hatası yeni bir hata kaydı doğurmamalı.
 *
 * `apiRequest` her başarısız istekte `logEvent('api_error')` ile
 * /api/analytics/events'e yazıyor ve `logEvent` de `apiRequest` kullanıyor.
 * Sunucuya ulaşılamadığında (Render uykuda, backend kapalı) kayıt isteği de
 * başarısız oluyor ve yeni bir kayıt isteği tetikliyordu: sonsuz döngü.
 * Manuel kontrolde backend durdurulunca bir dakikadan kısa sürede 5.500+
 * istek görüldü.
 */
import { expect, test } from '@playwright/test';

const calls: string[] = [];
let status = 500;
let body = '';

// Döngü varsa test asılı kalmasın, hızlıca başarısız olsun.
test.describe.configure({ mode: 'serial', timeout: 10_000 });

test.beforeAll(() => {
  const storage = new Map<string, string>();
  Object.assign(globalThis, {
    window: new EventTarget(),
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
      clear: () => storage.clear(),
      key: () => null,
      get length() { return storage.size; },
    },
  });
  // Sunucu ulaşılamaz: her istek gövdesiz 500 döner (Vite proxy davranışı).
  globalThis.fetch = ((input: RequestInfo | URL) => {
    calls.push(String(input));
    return Promise.resolve(new Response(body, { status }));
  }) as typeof fetch;
});

async function settle(): Promise<void> {
  for (let i = 0; i < 50; i += 1) await new Promise((r) => setTimeout(r, 0));
}

test('sunucuya ulaşılamıyorsa hata kaydı hiç gönderilmez', async () => {
  const { setSessionAccessToken } = await import('../src/auth/authSession');
  const { apiRequest } = await import('../src/services/api');
  setSessionAccessToken('test-token');
  calls.length = 0;
  status = 500; // gövdesiz 5xx = ulaşılamadı (Vite proxy / Vercel router)
  body = '';

  await expect(apiRequest('/api/strategy/list')).rejects.toThrow();
  await settle();
  expect(calls).toEqual(['/api/strategy/list']);
});

test('kalıcı hata tek kayıt gönderir; kaydın kendi hatası yeni kayıt doğurmaz', async () => {
  const { apiRequest } = await import('../src/services/api');
  calls.length = 0;
  status = 400; // kayıt ucu da 400 dönecek
  body = JSON.stringify({ detail: 'Geçersiz istek' });

  await expect(apiRequest('/api/strategy/list')).rejects.toThrow('Geçersiz istek');
  await settle();
  expect(calls.filter((u) => u.includes('/api/analytics/events'))).toHaveLength(1);
  expect(calls).toHaveLength(2);
});
