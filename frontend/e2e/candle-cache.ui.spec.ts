/**
 * Mum önbelleği — gerçek tarayıcıda uçtan uca.
 *
 * Sahte backend, istenen aralığa göre GERÇEKÇİ günlük mumlar üretir; böylece
 * hızlı pencere / arkaplan derinleştirmesi / kuyruk istekleri gerçekteki gibi
 * ayrışır ve hangi isteğin gittiği doğrulanabilir.
 */
import { expect, test, type Page } from '@playwright/test';

const E2E_SESSION_KEY = 'replay_e2e_session';
const DAY = 86_400;
const KEY = 'binance|BTCUSDT|1d';
const IDB_MODULE = '/src/utils/candleCacheIdb.ts';

const FAKE_USER = {
  id: 'user-e2e', email: 'e2e@example.com', name: 'E2E Trader',
  initial_balance: 10000, currency: 'USD', is_admin: false,
};

function parseUtc(value: string | null): number | null {
  if (!value) return null;
  const iso = value.includes(' ') ? `${value.replace(' ', 'T')}Z` : `${value}T00:00:00Z`;
  return Math.floor(Date.parse(iso) / 1000);
}

/** Backend `/market/data` davranışı: başlangıç yoksa 10 yıl, bitiş yoksa bugün. */
function dailyCandles(startParam: string | null, endParam: string | null) {
  const today = Math.floor(Date.now() / 1000 / DAY) * DAY;
  const end = Math.min(parseUtc(endParam) ?? today, today);
  const start = parseUtc(startParam) ?? end - 3650 * DAY;
  const first = Math.ceil(start / DAY) * DAY;
  const out = [];
  for (let t = first; t <= end; t += DAY) {
    const close = 100 + Math.sin(t / DAY / 9) * 5;
    out.push({ time: t, open: close, high: close + 1, low: close - 1, close, volume: 1 });
  }
  return out;
}

interface DataRequest { start: string; end: string }

async function stubApi(page: Page, opts: { failTail?: boolean } = {}): Promise<DataRequest[]> {
  const dataRequests: DataRequest[] = [];
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path.endsWith('/auth/me')) return route.fulfill({ json: FAKE_USER });
    if (path.endsWith('/auth/refresh')) {
      const authed = await page.evaluate((k) => Boolean(window.localStorage.getItem(k)), E2E_SESSION_KEY);
      return authed
        ? route.fulfill({ json: { access_token: 'sahte-token', token_type: 'bearer' } })
        : route.fulfill({ status: 401, json: { detail: 'yetkisiz' } });
    }
    if (path.endsWith('/market/data')) {
      const start = url.searchParams.get('start') ?? '';
      const end = url.searchParams.get('end') ?? '';
      dataRequests.push({ start, end });
      if (opts.failTail && start.includes(':')) {
        return route.fulfill({ status: 500, json: { detail: 'sağlayıcı hatası' } });
      }
      return route.fulfill({ json: dailyCandles(start || null, end || null) });
    }
    if (path.endsWith('/market/quotes')) return route.fulfill({ json: [] });
    if (path.includes('/strategy/list')) return route.fulfill({ json: { strategies: [], count: 0 } });
    if (path.includes('/strategy/evaluations')) return route.fulfill({ json: { evaluations: [], count: 0 } });
    if (path.includes('/alerts')) return route.fulfill({ json: { alerts: [], count: 0 } });
    return route.fulfill({ json: {} });
  });
  return dataRequests;
}

async function cacheMeta(page: Page) {
  return page.evaluate(async ({ mod, key }) => {
    const m = await import(/* @vite-ignore */ mod);
    const metas = await m.getCandleCache().listMeta();
    return metas.find((x: { key: string }) => x.key === key) ?? null;
  }, { mod: IDB_MODULE, key: KEY });
}

async function waitForCompleteCache(page: Page) {
  await expect.poll(async () => (await cacheMeta(page))?.complete ?? false, { timeout: 15_000 }).toBe(true);
}

test.describe('mum önbelleği', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript((k) => window.localStorage.setItem(k, '1'), E2E_SESSION_KEY);
  });

  test('ilk açılış tam yükler, ikinci açılış yalnızca kuyruğu ister', async ({ page }) => {
    const requests = await stubApi(page);

    await page.goto('/app/chart');
    await waitForCompleteCache(page);

    // İlk açılış: hızlı pencere (tarih) + arkaplan derinleştirmesi (start boş).
    expect(requests.some((r) => /^\d{4}-\d{2}-\d{2}$/.test(r.start) && r.end === '')).toBe(true);
    expect(requests.some((r) => r.start === '' && /^\d{4}-\d{2}-\d{2}$/.test(r.end))).toBe(true);

    const metaBefore = await cacheMeta(page);
    expect(metaBefore!.bars).toBeGreaterThan(3000);

    requests.length = 0;
    await page.reload();
    await expect.poll(() => requests.length, { timeout: 15_000 }).toBeGreaterThan(0);
    // Olası ek isteklere fırsat ver.
    await page.waitForTimeout(1500);

    // İkinci açılış: tek bir kuyruk isteği, son mumdan (saatli UTC) itibaren.
    expect(requests).toHaveLength(1);
    const lastBar = new Date(metaBefore!.newestTime * 1000).toISOString().slice(0, 19).replace('T', ' ');
    expect(requests[0]).toEqual({ start: lastBar, end: '' });

    const metaAfter = await cacheMeta(page);
    expect(metaAfter!.bars).toBe(metaBefore!.bars);
    expect(metaAfter!.complete).toBe(true);
    // Kuyruk tazelemesi geçmişin çekiliş anını değiştirmez.
    expect(metaAfter!.historyFetchedAt).toBe(metaBefore!.historyFetchedAt);
    await expect(page.getByText(/veri bulunamadı/)).toHaveCount(0);
  });

  test('kuyruk alınamazsa önbellekteki veri bir uyarıyla gösterilir', async ({ page, context }) => {
    await stubApi(page);
    await page.goto('/app/chart');
    await waitForCompleteCache(page);

    const page2 = await context.newPage();
    await stubApi(page2, { failTail: true });
    await page2.goto('/app/chart');
    await expect(page2.getByText(/önbellekteki son veri gösteriliyor/)).toBeVisible({ timeout: 15_000 });
    // Tam ekran hata katmanı yok: veri ekranda.
    await expect(page2.getByText(/Sunucu bağlantı hatası/)).toHaveCount(0);
  });

  test('kuyruk cevap vermese bile grafik önbellekten hemen çizilir', async ({ page, context }) => {
    await stubApi(page);
    await page.goto('/app/chart');
    await waitForCompleteCache(page);
    const bars = (await cacheMeta(page))!.bars;

    const page2 = await context.newPage();
    await stubApi(page2);
    // Sonradan eklenen route önce eşleşir: kuyruk isteği hiç cevaplanmaz
    // (Render uykudan uyanıyormuş gibi).
    await page2.route('**/api/market/data**', () => undefined);
    await page2.goto('/app/chart');
    await expect(page2.getByText(`${bars} mum`)).toBeVisible({ timeout: 5_000 });
  });

  test('çıkış yapınca önbellek silinir', async ({ page }) => {
    await stubApi(page);
    await page.goto('/app/chart');
    await waitForCompleteCache(page);

    await page.getByRole('button', { name: 'Çıkış yap' }).first().click();
    await expect.poll(() => cacheMeta(page), { timeout: 10_000 }).toBeNull();
  });
});

test.describe('IndexedDB uyarlaması', () => {
  test('kayıt, özet, silme ve temizleme gerçek IndexedDB üzerinde çalışır', async ({ page }) => {
    await page.route('**/api/**', (route) => route.fulfill({ status: 401, json: { detail: 'yetkisiz' } }));
    await page.goto('/login');

    const result = await page.evaluate(async (mod) => {
      const m = await import(/* @vite-ignore */ mod);
      const backend = new m.IndexedDbCandleCacheBackend(`test-db-${Math.random()}`);
      const meta = (key: string, bars: number) => ({
        key, bars, oldestTime: 1, newestTime: bars, complete: true, historyFetchedAt: 5, lastAccess: 7,
      });
      const packed = new Float64Array([1, 2, 3, 4, 5, 6]);
      await backend.write({ meta: meta('a', 1), packed });
      await backend.write({ meta: meta('b', 1), packed: new Float64Array(6) });

      const read = await backend.read('a');
      const listed = (await backend.listMeta()).map((x: { key: string }) => x.key).sort();

      await backend.writeMeta({ ...meta('a', 1), lastAccess: 99 });
      const touched = (await backend.read('a')).meta.lastAccess;
      // Silinmiş bir kaydın özeti geri yazılmamalı (hayalet kayıt).
      await backend.remove(['b']);
      await backend.writeMeta(meta('b', 1));
      const afterRemove = (await backend.listMeta()).map((x: { key: string }) => x.key);
      const readRemoved = await backend.read('b');

      await backend.clear();
      const afterClear = await backend.listMeta();

      return {
        isTyped: read.packed instanceof Float64Array,
        values: Array.from(read.packed),
        listed,
        touched,
        afterRemove,
        readRemoved: readRemoved ?? null,
        afterClear,
      };
    }, IDB_MODULE);

    expect(result).toEqual({
      isTyped: true,
      values: [1, 2, 3, 4, 5, 6],
      listed: ['a', 'b'],
      touched: 99,
      afterRemove: ['a'],
      readRemoved: null,
      afterClear: [],
    });
  });

  test('önbellek, tam bir yüklemeyi IndexedDB üzerinden geri okur', async ({ page }) => {
    await page.route('**/api/**', (route) => route.fulfill({ status: 401, json: { detail: 'yetkisiz' } }));
    await page.goto('/login');
    const ok = await page.evaluate(async () => {
      const core = await import(/* @vite-ignore */ '/src/utils/candleCache.ts');
      const idb = await import(/* @vite-ignore */ '/src/utils/candleCacheIdb.ts');
      const cache = new core.CandleCache(new idb.IndexedDbCandleCacheBackend(`test-db-${Math.random()}`));
      const candles = Array.from({ length: 5000 }, (_, i) => ({
        time: 1_600_000_000 + i * 60, open: i, high: i + 1, low: i - 1, close: i + 0.5, volume: i * 2,
      }));
      await cache.save('k', candles, { complete: true });
      const entry = await cache.get('k');
      return JSON.stringify(entry.candles) === JSON.stringify(candles) && entry.bars === 5000;
    });
    expect(ok).toBe(true);
  });
});

