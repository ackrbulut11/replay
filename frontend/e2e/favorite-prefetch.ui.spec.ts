/**
 * Favori ön yüklemesi — gerçek tarayıcıda uçtan uca.
 *
 * Grafik (BTCUSDT 1g) yüklendikten birkaç saniye sonra Favoriler'deki diğer
 * semboller tek tek çekilip önbelleğe yazılmalı; bir favoriye tıklanınca
 * grafik önbellekten açılmalı ve sunucuya yalnızca kuyruk gitmeli.
 */
import { expect, test, type Page } from '@playwright/test';

const E2E_SESSION_KEY = 'replay_e2e_session';
const DAY = 86_400;
const IDB_MODULE = '/src/utils/candleCacheIdb.ts';

const FAKE_USER = {
  id: 'user-e2e', email: 'e2e@example.com', name: 'E2E Trader',
  initial_balance: 10000, currency: 'USD', is_admin: false,
};

const FAVORITES = {
  lists: [
    {
      id: 'favoriler', name: 'Favoriler', emoji: '⭐', color: '#f59e0b',
      items: [
        { id: 'binance:BTCUSDT', symbol: 'BTCUSDT', provider: 'binance', name: 'Bitcoin', exchange: 'BINANCE', flagColor: 'yellow' },
        { id: 'bist:THYAO', symbol: 'THYAO', provider: 'bist', name: 'THY', exchange: 'BIST', flagColor: 'red' },
        { id: 'nasdaq:AAPL', symbol: 'AAPL', provider: 'nasdaq', name: 'Apple', exchange: 'NASDAQ', flagColor: 'blue' },
      ],
    },
  ],
};

function parseUtc(value: string | null): number | null {
  if (!value) return null;
  const iso = value.includes(' ') ? `${value.replace(' ', 'T')}Z` : `${value}T00:00:00Z`;
  return Math.floor(Date.parse(iso) / 1000);
}

function dailyCandles(startParam: string | null, endParam: string | null) {
  const today = Math.floor(Date.now() / 1000 / DAY) * DAY;
  const end = Math.min(parseUtc(endParam) ?? today, today);
  const start = parseUtc(startParam) ?? end - 3650 * DAY;
  const out = [];
  for (let t = Math.ceil(start / DAY) * DAY; t <= end; t += DAY) {
    out.push({ time: t, open: 100, high: 101, low: 99, close: 100, volume: 1 });
  }
  return out;
}

interface DataRequest { provider: string; symbol: string; start: string; end: string }

async function stubApi(page: Page): Promise<DataRequest[]> {
  const requests: DataRequest[] = [];
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path.endsWith('/auth/me')) return route.fulfill({ json: FAKE_USER });
    if (path.endsWith('/auth/refresh')) {
      return route.fulfill({ json: { access_token: 'sahte-token', token_type: 'bearer' } });
    }
    if (path.endsWith('/watchlist') && route.request().method() === 'GET') {
      return route.fulfill({ json: FAVORITES });
    }
    if (path.endsWith('/market/data')) {
      const req = {
        provider: url.searchParams.get('provider') ?? '',
        symbol: url.searchParams.get('symbol') ?? '',
        start: url.searchParams.get('start') ?? '',
        end: url.searchParams.get('end') ?? '',
      };
      requests.push(req);
      return route.fulfill({ json: dailyCandles(req.start || null, req.end || null) });
    }
    if (path.endsWith('/market/quotes')) return route.fulfill({ json: [] });
    if (path.includes('/strategy/evaluations')) return route.fulfill({ json: { evaluations: [], count: 0 } });
    if (path.includes('/alerts')) return route.fulfill({ json: { alerts: [], count: 0 } });
    return route.fulfill({ json: {} });
  });
  return requests;
}

async function cacheKeys(page: Page): Promise<Record<string, boolean>> {
  return page.evaluate(async (mod) => {
    const m = await import(/* @vite-ignore */ mod);
    const metas = await m.getCandleCache().listMeta();
    return Object.fromEntries(metas.map((x: { key: string; complete: boolean }) => [x.key, x.complete]));
  }, IDB_MODULE);
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript((k) => window.localStorage.setItem(k, '1'), E2E_SESSION_KEY);
});

test('favoriler boşta önceden yüklenir, tıklanınca yalnızca kuyruk istenir', async ({ page }) => {
  const requests = await stubApi(page);
  await page.goto('/app/chart');

  await expect
    .poll(() => cacheKeys(page), { timeout: 20_000 })
    .toMatchObject({ 'bist|THYAO|1d': false, 'nasdaq|AAPL|1d': false });

  // Ön yükleme yalnızca hızlı pencereyi ister (tarih başlangıçlı, bitiş boş)
  // ve sembol başına bir kez.
  const prefetched = requests.filter((r) => r.symbol === 'THYAO' || r.symbol === 'AAPL');
  expect(prefetched).toHaveLength(2);
  for (const r of prefetched) {
    expect(r.start).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(r.end).toBe('');
  }

  requests.length = 0;
  await page.getByText('THYAO', { exact: true }).first().click();

  // Önbellekten açılış: ilk istek kuyruk (saatli başlangıç); ardından eksik
  // geçmiş arkaplanda derinleştirilir.
  await expect.poll(() => requests.filter((r) => r.symbol === 'THYAO').length, { timeout: 10_000 })
    .toBeGreaterThanOrEqual(2);
  const thyao = requests.filter((r) => r.symbol === 'THYAO');
  expect(thyao[0].start).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  expect(thyao[1]).toMatchObject({ start: '' });
  await expect.poll(async () => (await cacheKeys(page))['bist|THYAO|1d'], { timeout: 10_000 }).toBe(true);
});

test('önbellekte kullanılabilir kaydı olan favori tekrar çekilmez', async ({ page }) => {
  const requests = await stubApi(page);
  await page.goto('/app/chart');
  await expect
    .poll(() => cacheKeys(page), { timeout: 20_000 })
    .toMatchObject({ 'bist|THYAO|1d': false, 'nasdaq|AAPL|1d': false });

  requests.length = 0;
  await page.reload();
  // Ön yükleme gecikmesi (4 sn) + birkaç aralık kadar bekle.
  await page.waitForTimeout(8_000);
  expect(requests.filter((r) => r.symbol === 'THYAO' || r.symbol === 'AAPL')).toEqual([]);
});
