/**
 * İzleme listesi seçici menüsü panel genişliğini izlemeli.
 *
 * Eskiden menü sabit 240 px'ti ve butona göre konumlanıyordu: panel
 * daraltılınca sağ tarafı (liste adları, sayılar) pencerenin dışına taşıyordu.
 */
import { expect, test, type Page } from '@playwright/test';

const E2E_SESSION_KEY = 'replay_e2e_session';
const FAKE_USER = {
  id: 'user-e2e', email: 'e2e@example.com', name: 'E2E Trader',
  initial_balance: 10000, currency: 'USD', is_admin: false,
};

async function stubApi(page: Page): Promise<void> {
  await page.route('**/api/**', async (route) => {
    const url = route.request().url();
    if (url.includes('/auth/me')) return route.fulfill({ json: FAKE_USER });
    if (url.includes('/auth/refresh')) {
      return route.fulfill({ json: { access_token: 'sahte-token', token_type: 'bearer' } });
    }
    if (url.includes('/market/data') || url.includes('/market/window')) return route.fulfill({ json: [] });
    if (url.includes('/market/quotes')) return route.fulfill({ json: [] });
    if (url.includes('/strategy/evaluations')) return route.fulfill({ json: { evaluations: [], count: 0 } });
    if (url.includes('/alerts')) return route.fulfill({ json: { alerts: [], count: 0 } });
    return route.fulfill({ json: {} });
  });
}

for (const width of [220, 288, 480]) {
  test(`liste menüsü ${width} px panelde tamamen görünür ve panel genişliğini izler`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await stubApi(page);
    await page.addInitScript((k) => window.localStorage.setItem(k, '1'), E2E_SESSION_KEY);
    await page.goto('/app/chart');

    const menuButton = page.getByRole('button', { name: /Favoriler/ }).first();
    await expect(menuButton).toBeVisible();
    // Paneli sürüklenmiş gibi ayarla (usePanelResize aynı CSS değişkenini yazar).
    await menuButton.evaluate((el, w) => {
      const panel = el.closest('.animate-slideInRight') as HTMLElement;
      panel.style.setProperty('--panel-w', `${w}px`);
    }, width);

    await menuButton.click();
    const menu = page.getByTestId('watchlist-list-menu');
    await expect(menu).toBeVisible();

    const { menuBox, panelBox, viewport } = await menu.evaluate((el) => {
      const panel = el.closest('.animate-slideInRight') as HTMLElement;
      const r = el.getBoundingClientRect();
      const p = panel.getBoundingClientRect();
      return {
        menuBox: { left: r.left, right: r.right, width: r.width },
        panelBox: { left: p.left, right: p.right, width: p.width, inner: panel.clientWidth },
        viewport: window.innerWidth,
      };
    });

    expect(Math.round(panelBox.width)).toBe(width);
    expect(menuBox.left).toBeGreaterThanOrEqual(panelBox.left);
    expect(menuBox.right).toBeLessThanOrEqual(panelBox.right);
    expect(menuBox.right).toBeLessThanOrEqual(viewport);
    // Panelin iç genişliği (sol kenarlık hariç) eksi 8 px + 12 px kenar boşluğu.
    expect(Math.round(menuBox.width)).toBe(panelBox.inner - 20);

    // Her satırın sayısı (ör. "(6)") menünün içinde kalmalı.
    const counts = menu.locator('button span.font-mono');
    const n = await counts.count();
    expect(n).toBeGreaterThan(0);
    for (let i = 0; i < n; i += 1) {
      const box = await counts.nth(i).boundingBox();
      expect(box!.x + box!.width).toBeLessThanOrEqual(menuBox.right);
    }

    await page.screenshot({
      path: testInfo.outputPath(`liste-menusu-${width}.png`),
      clip: { x: panelBox.left - 10, y: 0, width: panelBox.width + 10, height: 420 },
    });
  });
}
