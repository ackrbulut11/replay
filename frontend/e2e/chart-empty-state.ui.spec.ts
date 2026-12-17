/**
 * Grafik: yükleme başarılı ama aralıkta mum yoksa bu bir HATA değil boş
 * durumdur. Eskiden kırmızı "Veri Yüklenemedi" kutusunda, güncel olmayan
 * "önce bu veriyi indirdiğinizden emin olun" metniyle gösteriliyordu.
 */
import { expect, test } from '@playwright/test';

const E2E_SESSION_KEY = 'replay_e2e_session';
const FAKE_USER = {
  id: 'user-e2e', email: 'e2e@example.com', name: 'E2E Trader',
  initial_balance: 10000, currency: 'USD', is_admin: false,
};

test('aralıkta mum yoksa kırmızı hata değil, açıklamalı boş durum', async ({ page }) => {
  await page.route('**/api/**', async (route) => {
    const url = route.request().url();
    if (url.includes('/auth/me')) return route.fulfill({ json: FAKE_USER });
    if (url.includes('/auth/refresh')) return route.fulfill({ json: { access_token: 't', token_type: 'bearer' } });
    if (url.includes('/market/data') || url.includes('/market/window')) return route.fulfill({ json: [] });
    if (url.includes('/market/quotes')) return route.fulfill({ json: [] });
    if (url.includes('/alerts')) return route.fulfill({ json: { alerts: [], count: 0 } });
    if (url.includes('/strategy/list')) return route.fulfill({ json: { strategies: [], count: 0 } });
    return route.fulfill({ json: {} });
  });
  await page.addInitScript((key) => window.localStorage.setItem(key, '1'), E2E_SESSION_KEY);
  await page.goto('/app/chart');

  await expect(page.getByTestId('chart-empty')).toHaveText('Bu aralıkta veri yok');
  await expect(page.getByText('Veri Yüklenemedi')).toHaveCount(0);
  await expect(page.getByText(/indirdiğinizden emin olun/)).toHaveCount(0);
});
