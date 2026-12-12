/**
 * Sunucu aynı testin kayıtlı sonucunu döndürdüğünde (from_cache) sonuç
 * panelinde bunu söyleyen bir not görünmeli; yeni hesaplanmışsa görünmemeli.
 */
import { expect, test, type Page } from '@playwright/test';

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

function evalResult(fromCache: boolean) {
  return {
    strategy_id: STRATEGY.id, strategy_name: STRATEGY.name, symbol: 'BTCUSDT', provider: 'binance',
    timeframe: '1d', total_bars: 300, signals: [], buy_count: 0, sell_count: 0, total_trades: 0,
    winning_trades: 0, losing_trades: 0, win_rate: 0, total_pnl_percent: 0, from_cache: fromCache,
  };
}

async function stubApi(page: Page, fromCache: boolean): Promise<void> {
  await page.route('**/api/**', async (route) => {
    const url = route.request().url();
    if (url.includes('/auth/me')) return route.fulfill({ json: FAKE_USER });
    if (url.includes('/auth/refresh')) {
      return route.fulfill({ json: { access_token: 'sahte-token', token_type: 'bearer' } });
    }
    if (url.includes(`/strategy/${STRATEGY.id}/evaluate`)) return route.fulfill({ json: evalResult(fromCache) });
    if (url.includes(`/strategy/${STRATEGY.id}/scans`)) {
      return route.fulfill({ json: { strategy_id: STRATEGY.id, scans: [], latest: null } });
    }
    if (url.includes('/strategy/list')) return route.fulfill({ json: { strategies: [STRATEGY], count: 1 } });
    if (url.includes('/strategy/indicators')) return route.fulfill({ json: { indicators: [] } });
    if (url.includes('/strategy/evaluations')) return route.fulfill({ json: { evaluations: [], count: 0 } });
    if (url.includes('/market/data') || url.includes('/market/window')) return route.fulfill({ json: [] });
    if (url.includes('/market/quotes')) return route.fulfill({ json: [] });
    if (url.includes('/alerts')) return route.fulfill({ json: { alerts: [], count: 0 } });
    return route.fulfill({ json: {} });
  });
}

for (const fromCache of [true, false]) {
  test(`test sonucu ${fromCache ? 'önbellekten geldiğinde not görünür' : 'yeni hesaplandığında not görünmez'}`, async ({ page }) => {
    await stubApi(page, fromCache);
    await page.addInitScript((key) => window.localStorage.setItem(key, '1'), E2E_SESSION_KEY);
    await page.goto('/app/strategy');
    await page.getByText(STRATEGY.name, { exact: true }).first().click();
    await page.getByRole('button', { name: /Çalıştır/ }).click();
    await expect(page.getByRole('button', { name: /Grafikte göster/ })).toBeVisible();
    await expect(page.getByTestId('eval-from-cache')).toHaveCount(fromCache ? 1 : 0);
  });
}
