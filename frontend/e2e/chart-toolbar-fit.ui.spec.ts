/**
 * Grafik araç çubuğu: düğmeler hiçbir genişlikte üst üste binmez.
 *
 * Şerit eskiden ekran genişliğine (`lg:`) bakıyordu; oysa grafiğin genişliği
 * sol ray ve sağdaki izleme listesi panelinden kalan yerdir. 1024 px ekranda
 * ~620 px'lik grafiğe tek satır sığmaya çalışılıyor, "Replay" düğmesi
 * "Indicators/Dates/LOG"un altına giriyordu. Artık şerit kendi genişliğine
 * (`@container chartbar`) bakıyor: dar grafikte ikincil araçlar "Araçlar"
 * düğmesinin arkasına geçer.
 */
import { expect, test, type Page } from '@playwright/test';

const E2E_SESSION_KEY = 'replay_e2e_session';
const FAKE_USER = {
  id: 'user-e2e', email: 'e2e@example.com', name: 'E2E Trader',
  initial_balance: 10000, currency: 'USD', is_admin: false,
};

async function openChart(page: Page) {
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
  await expect(page.getByTestId('chart-toolbar')).toBeVisible();
}

/** Şeritteki görünür düğme/seçim kutularının birbirine binen çiftleri. */
async function overlappingControls(page: Page): Promise<string[]> {
  return page.getByTestId('chart-toolbar').evaluate((bar) => {
    const boxes = [...bar.querySelectorAll('button, select')]
      .map((el) => ({ name: (el.textContent || '').trim().slice(0, 24), r: el.getBoundingClientRect() }))
      .filter((b) => b.r.width > 0 && b.r.height > 0);
    const out: string[] = [];
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i].r;
        const b = boxes[j].r;
        // İç içe denetimleri (ör. düğme içindeki seçim kutusu) sayma.
        const nested = (a.left <= b.left && a.right >= b.right && a.top <= b.top && a.bottom >= b.bottom)
          || (b.left <= a.left && b.right >= a.right && b.top <= a.top && b.bottom >= a.bottom);
        const overlap = a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
        if (overlap && !nested) out.push(`${boxes[i].name} × ${boxes[j].name}`);
      }
    }
    return out;
  });
}

for (const width of [1024, 1280, 1440, 1920]) {
  test(`araç çubuğu ${width} px ekranda üst üste binmez`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await openChart(page);
    expect(await overlappingControls(page)).toEqual([]);
  });
}

test('dar grafikte ikincil araçlar "Araçlar" arkasına geçer, açılınca da binmez', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await openChart(page);
  const bar = page.getByTestId('chart-toolbar');
  await expect(bar.getByRole('button', { name: 'Replay' })).toBeHidden();
  await bar.getByRole('button', { name: 'Araçlar' }).click();
  await expect(bar.getByRole('button', { name: 'Replay' })).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Indicators' })).toBeVisible();
  expect(await overlappingControls(page)).toEqual([]);
});

test('geniş grafikte her şey tek satırda, "Araçlar" gizli', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openChart(page);
  const bar = page.getByTestId('chart-toolbar');
  await expect(bar.getByRole('button', { name: 'Araçlar' })).toBeHidden();
  await expect(bar.getByRole('button', { name: 'Replay' })).toBeVisible();
  expect((await bar.boundingBox())!.height).toBeLessThanOrEqual(52);
});
