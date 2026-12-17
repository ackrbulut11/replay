/**
 * Sembol arama modalının durumları:
 *  - hata, "sembol bulunamadı" boş durumuyla KARIŞMAMALI (eskiden karışıyordu)
 *  - filtreli boş sonuçta "Tüm piyasalarda ara" aksiyonu çıkmalı
 *  - geç dönen eski sorgu cevabı yeni sorgunun sonucunu ezmemeli
 */
import { expect, test, type Page, type Route } from '@playwright/test';

const E2E_SESSION_KEY = 'replay_e2e_session';
const FAKE_USER = {
  id: 'user-e2e', email: 'e2e@example.com', name: 'E2E Trader',
  initial_balance: 10000, currency: 'USD', is_admin: false,
};

type SearchHandler = (route: Route, q: string, provider: string | null) => Promise<void> | void;

async function stubApi(page: Page, onSearch: SearchHandler): Promise<void> {
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path.includes('/auth/me')) return route.fulfill({ json: FAKE_USER });
    if (path.includes('/auth/refresh')) return route.fulfill({ json: { access_token: 't', token_type: 'bearer' } });
    if (path.includes('/market/search')) {
      return onSearch(route, url.searchParams.get('q') ?? '', url.searchParams.get('provider'));
    }
    if (path.includes('/market/data') || path.includes('/market/window')) return route.fulfill({ json: [] });
    if (path.includes('/market/quotes')) return route.fulfill({ json: [] });
    if (path.includes('/alerts')) return route.fulfill({ json: { alerts: [], count: 0 } });
    if (path.includes('/strategy/list')) return route.fulfill({ json: { strategies: [], count: 0 } });
    return route.fulfill({ json: {} });
  });
}

const sym = (symbol: string, name = `${symbol} Inc.`) => ({ symbol, name, exchange: 'NASDAQ' });

async function openSearch(page: Page) {
  await page.addInitScript((key) => window.localStorage.setItem(key, '1'), E2E_SESSION_KEY);
  await page.goto('/app/chart');
  await page.getByTitle(/Sembol Ara/).first().click();
  return page.getByRole('dialog', { name: 'Sembol ara' });
}

test('sunucu hatası boş sonuç gibi değil, kaynaklı hata olarak görünür ve tekrar denenebilir', async ({ page }) => {
  let fail = true;
  await stubApi(page, (route) =>
    fail
      ? route.fulfill({ status: 503, body: '' })
      : route.fulfill({ json: [sym('AAPL', 'Apple Inc.')] }),
  );
  const dialog = await openSearch(page);

  const error = dialog.getByTestId('symbol-search-error');
  await expect(error).toBeVisible();
  await expect(error).toContainText('Bağlantı');
  await expect(dialog.getByText(/bulunamadı/)).toHaveCount(0);

  fail = false;
  await error.getByRole('button', { name: 'Tekrar dene' }).click();
  await expect(dialog.getByText('Apple Inc.')).toBeVisible();
  await expect(dialog.getByTestId('symbol-search-count')).toHaveText('1 sembol gösteriliyor');
});

test('filtreli boş sonuçta tüm piyasalarda arama önerilir', async ({ page }) => {
  await stubApi(page, (route, _q, provider) =>
    route.fulfill({ json: provider ? [] : [sym('THYAO', 'Türk Hava Yolları')] }),
  );
  const dialog = await openSearch(page);
  await dialog.getByRole('tab', { name: 'BIST' }).click();
  await dialog.getByLabel('Sembol veya şirket ara').fill('zzz');

  const empty = dialog.getByTestId('symbol-search-empty');
  await expect(empty).toContainText('"zzz" için sembol bulunamadı');
  await empty.getByRole('button', { name: 'Tüm piyasalarda ara' }).click();
  await expect(dialog.getByRole('tab', { name: 'Tümü' })).toHaveAttribute('aria-selected', 'true');
  await expect(dialog.getByText('Türk Hava Yolları')).toBeVisible();
});

test('geç dönen eski sorgunun cevabı yeni sonucu ezmez', async ({ page }) => {
  let releaseSlow: (() => void) | null = null;
  await stubApi(page, async (route, q) => {
    if (q === 'A') {
      // İlk sorgu yavaş: yeni sorgudan SONRA dönecek.
      await new Promise<void>((resolve) => { releaseSlow = resolve; });
      return route.fulfill({ json: [sym('AMZN', 'Eski Sonuç')] }).catch(() => undefined);
    }
    return route.fulfill({ json: q === 'AAPL' ? [sym('AAPL', 'Yeni Sonuç')] : [] });
  });
  const dialog = await openSearch(page);
  const input = dialog.getByLabel('Sembol veya şirket ara');

  await input.fill('A');
  await expect.poll(() => releaseSlow !== null).toBe(true);
  await input.fill('AAPL');
  await expect(dialog.getByText('Yeni Sonuç')).toBeVisible();

  releaseSlow!();
  await page.waitForTimeout(300);
  await expect(dialog.getByText('Yeni Sonuç')).toBeVisible();
  await expect(dialog.getByText('Eski Sonuç')).toHaveCount(0);
});
