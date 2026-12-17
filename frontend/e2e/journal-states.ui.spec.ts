/**
 * İşlem günlüğünün durumları: yükleme hatası "henüz işlem yok" ile
 * karışmamalı, tekrar denenebilmeli; filtreli boş sonuçta filtre
 * temizlenebilmeli.
 */
import { expect, test, type Page } from '@playwright/test';

const E2E_SESSION_KEY = 'replay_e2e_session';
const FAKE_USER = {
  id: 'user-e2e', email: 'e2e@example.com', name: 'E2E Trader',
  initial_balance: 10000, currency: 'USD', is_admin: false,
};
const EMPTY_REPORT = {
  total_trades: 0, winning_trades: 0, losing_trades: 0, breakeven_trades: 0, win_rate: null, loss_rate: null,
  net_profit: 0, net_profit_pct: null, weighted_return_pct: null, gross_profit: 0, gross_loss: 0,
  profit_factor: null, average_win: null, average_loss: null, expectancy: null, largest_win: null,
  largest_loss: null, max_drawdown: 0, max_drawdown_pct: null, sharpe_ratio: null,
  starting_balance: 10000, ending_balance: 10000, equity_curve: [],
};

async function setup(page: Page, tradesHandler: () => { status: number; json?: unknown }) {
  await page.route('**/api/**', async (route) => {
    const url = route.request().url();
    if (url.includes('/auth/me')) return route.fulfill({ json: FAKE_USER });
    if (url.includes('/auth/refresh')) return route.fulfill({ json: { access_token: 't', token_type: 'bearer' } });
    if (url.includes('/journal/trades')) {
      const r = tradesHandler();
      return r.status === 200 ? route.fulfill({ json: r.json }) : route.fulfill({ status: r.status, body: '' });
    }
    if (url.includes('/journal/performance')) return route.fulfill({ json: EMPTY_REPORT });
    if (url.includes('/strategy/list')) return route.fulfill({ json: { strategies: [], count: 0 } });
    if (url.includes('/alerts')) return route.fulfill({ json: { alerts: [], count: 0 } });
    if (url.includes('/market/quotes')) return route.fulfill({ json: [] });
    return route.fulfill({ json: {} });
  });
  await page.addInitScript((key) => window.localStorage.setItem(key, '1'), E2E_SESSION_KEY);
  await page.goto('/app/journal');
}

test('yükleme hatası boş günlük gibi görünmez ve tekrar denenebilir', async ({ page }) => {
  let fail = true;
  await setup(page, () => (fail ? { status: 503 } : { status: 200, json: [] }));
  const error = page.getByTestId('journal-error');
  await expect(error).toBeVisible();
  await expect(page.getByTestId('journal-empty')).toHaveCount(0);

  fail = false;
  await error.getByRole('button', { name: 'Tekrar dene' }).click();
  await expect(page.getByTestId('journal-empty')).toContainText('Henüz işlem yok');
  await expect(page.getByTestId('journal-error')).toHaveCount(0);
});
