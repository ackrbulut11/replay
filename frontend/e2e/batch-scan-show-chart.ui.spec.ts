/**
 * Toplu tarama sürerken "Grafikte Göster".
 *
 * Hata: buton, grafiğe geçmeden önce o sembolün tekli değerlendirmesini
 * BEKLİYORDU. Tarama sürerken backend meşgul olduğu için bu bekleme taramanın
 * sonuna kadar uzuyor, tıklama hiçbir şey yapmıyor gibi görünüyordu.
 *
 * Bu test değerlendirme isteğini BİLEREK hiç cevaplamaz: grafik sekmesine
 * geçiş yine de hemen olmalı ve oklar beklenirken bir gösterge görünmeli.
 */
import { expect, test, type Page, type Route } from '@playwright/test';

const E2E_SESSION_KEY = 'replay_e2e_session';

const FAKE_USER = {
  id: 'user-e2e',
  email: 'e2e@example.com',
  name: 'E2E Trader',
  initial_balance: 10000,
  currency: 'USD',
  is_admin: false,
};

const STRATEGY = {
  id: 'strat-1',
  name: 'Test Stratejisi',
  description: '',
  version: 1,
  created_at: '2026-01-01T00:00:00',
  updated_at: '2026-01-01T00:00:00',
  parameters: [],
  entry_rules: { logic: 'AND', conditions: [] },
  exit_rules: { logic: 'AND', conditions: [] },
  timeframe_filters: [],
  allow_short: false,
};

function resultItem(symbol: string, pnl: number) {
  return {
    symbol,
    total_bars: 3000,
    buy_count: 4,
    sell_count: 4,
    total_trades: 8,
    winning_trades: 3,
    losing_trades: 5,
    win_rate: 37.5,
    total_pnl_percent: pnl,
  };
}

/** Tarama hâlâ sürüyor: 2/30 sembol bitmiş. */
const RUNNING_SCAN = {
  scan_id: 'scan-1',
  strategy_id: STRATEGY.id,
  strategy_name: STRATEGY.name,
  provider: 'binance',
  timeframe: '4h',
  created_at: '2026-12-12T10:00:00',
  scanned_count: 2,
  total_symbols: 30,
  status: 'running',
  results: [resultItem('SOLUSDT', 17.19), resultItem('ETHUSDT', 10.18)],
};

function fakeCandles(count = 200) {
  const start = Math.floor(Date.UTC(2024, 0, 1) / 1000);
  return Array.from({ length: count }, (_, i) => {
    const close = 100 + i * 0.1;
    return { time: start + i * 14400, open: close, high: close * 1.01, low: close * 0.99, close, volume: 1 };
  });
}

async function stubApi(page: Page, heldEvaluations: Route[]): Promise<void> {
  await page.route('**/api/**', async (route) => {
    const url = route.request().url();
    if (url.includes('/auth/me')) return route.fulfill({ json: FAKE_USER });
    if (url.includes('/auth/refresh')) {
      return route.fulfill({ json: { access_token: 'sahte-token', token_type: 'bearer' } });
    }
    if (url.includes(`/strategy/${STRATEGY.id}/evaluate`)) {
      // Hiç cevaplanmaz: backend taramayla meşgulmüş gibi.
      heldEvaluations.push(route);
      return;
    }
    if (url.includes(`/strategy/${STRATEGY.id}/scans`)) {
      if (url.includes('/status')) return route.fulfill({ json: RUNNING_SCAN });
      return route.fulfill({ json: { strategy_id: STRATEGY.id, scans: [RUNNING_SCAN], latest: RUNNING_SCAN } });
    }
    if (url.includes('/strategy/list')) return route.fulfill({ json: { strategies: [STRATEGY], count: 1 } });
    if (url.includes('/strategy/indicators')) return route.fulfill({ json: { indicators: [] } });
    if (url.includes('/strategy/evaluations')) return route.fulfill({ json: { evaluations: [], count: 0 } });
    if (url.includes('/market/data') || url.includes('/market/window')) {
      return route.fulfill({ json: fakeCandles() });
    }
    if (url.includes('/market/quotes')) return route.fulfill({ json: [] });
    if (url.includes('/journal/trades')) return route.fulfill({ json: [] });
    if (url.includes('/alerts')) return route.fulfill({ json: { alerts: [], count: 0 } });
    return route.fulfill({ json: {} });
  });
}

test('tarama sürerken Grafikte Göster değerlendirmeyi beklemeden grafiğe geçer', async ({ page }) => {
  const held: Route[] = [];
  await stubApi(page, held);
  await page.addInitScript((key) => window.localStorage.setItem(key, '1'), E2E_SESSION_KEY);

  await page.goto('/app/strategy');
  await page.getByText(STRATEGY.name, { exact: true }).first().click();
  await page.getByRole('tab', { name: /Toplu tarama/ }).click();

  // Tarama gerçekten "sürüyor" durumunda.
  await expect(page.getByText(/Taranıyor/)).toBeVisible();

  const solRow = page.locator('tr', { hasText: 'SOLUSDT' });
  await solRow.getByRole('button', { name: /Grafikte Göster/ }).click();

  // Değerlendirme hâlâ cevapsızken grafik sekmesine geçilmiş olmalı.
  await expect(page).toHaveURL(/\/app\/chart/, { timeout: 3_000 });
  await expect(page.getByTestId('strategy-signals-pending')).toBeVisible();
  expect(held.length).toBe(1);
  expect(JSON.parse(held[0].request().postData() ?? '{}')).toMatchObject({
    symbol: 'SOLUSDT',
    provider: 'binance',
    timeframe: '4h',
  });
});
