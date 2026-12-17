/**
 * Koşul editörü: sol işlenende yalnızca PERİYOT değişince kural korunmalı;
 * indikatörün kendisi değişince o indikatörün varsayılanları uygulanmalı.
 *
 * Manuel kontrolde bulundu: "EMA(5) > EMA(20)" kuralında periyodu 6 yapmak
 * kuralı sessizce "EMA(6) yukarı keser EMA(50)"ye çeviriyor ve kullanıcı
 * fark etmeden kaydediyordu.
 */
import { expect, test, type Page } from '@playwright/test';

const E2E_SESSION_KEY = 'replay_e2e_session';
const FAKE_USER = {
  id: 'user-e2e', email: 'e2e@example.com', name: 'E2E Trader',
  initial_balance: 10000, currency: 'USD', is_admin: false,
};
const ema = (op: string) => ({
  left: { type: 'indicator', name: 'EMA', period: 5 },
  operator: op,
  right: { type: 'indicator', name: 'EMA', period: 20 },
});
const STRATEGY = {
  id: 'strat-ce', name: 'EMA Kesişim', description: '', version: 1,
  created_at: '2026-01-01T00:00:00', updated_at: '2026-01-01T00:00:00',
  parameters: [], entry_rules: { logic: 'AND', conditions: [ema('>')] },
  exit_rules: { logic: 'AND', conditions: [ema('<')] }, timeframe_filters: [], allow_short: false,
};
const INDICATOR = (name: string, display: string) => ({
  name, display_name: display, category: 'trend', default_period: 14,
  min_period: 1, max_period: 500, fields: ['value'],
});

async function setup(page: Page): Promise<{ saved: () => Record<string, unknown> | null }> {
  let saved: Record<string, unknown> | null = null;
  await page.route('**/api/**', async (route) => {
    const req = route.request();
    const url = req.url();
    if (url.includes('/auth/me')) return route.fulfill({ json: FAKE_USER });
    if (url.includes('/auth/refresh')) return route.fulfill({ json: { access_token: 't', token_type: 'bearer' } });
    if (req.method() === 'PUT' && url.includes(`/strategy/${STRATEGY.id}`)) {
      saved = JSON.parse(req.postData() ?? '{}');
      return route.fulfill({ json: { strategy: { ...STRATEGY, ...saved, updated_at: '2026-01-02T00:00:00' } } });
    }
    if (url.includes(`/strategy/${STRATEGY.id}/scans`)) {
      return route.fulfill({ json: { strategy_id: STRATEGY.id, scans: [], latest: null } });
    }
    if (url.includes('/strategy/list')) return route.fulfill({ json: { strategies: [STRATEGY], count: 1 } });
    if (url.includes('/strategy/indicators')) {
      return route.fulfill({
        json: { indicators: [INDICATOR('EMA', 'Exponential Moving Average'), INDICATOR('RSI', 'Relative Strength Index')] },
      });
    }
    if (url.includes('/strategy/evaluations')) return route.fulfill({ json: { evaluations: [], count: 0 } });
    if (url.includes('/strategy/templates')) return route.fulfill({ json: { templates: [] } });
    if (url.includes('/market/quotes')) return route.fulfill({ json: [] });
    if (url.includes('/alerts')) return route.fulfill({ json: { alerts: [], count: 0 } });
    return route.fulfill({ json: {} });
  });
  await page.addInitScript((key) => window.localStorage.setItem(key, '1'), E2E_SESSION_KEY);
  await page.goto('/app/strategy');
  await page.getByText(STRATEGY.name, { exact: true }).first().click();
  return { saved: () => saved };
}

/** İlk koşulun (giriş) periyotları ve operatörü, ekranda görüldüğü gibi. */
async function firstEntryCondition(page: Page) {
  return page.evaluate(() => {
    const periods = [...document.querySelectorAll<HTMLInputElement>('input[placeholder="Periyot (ör: 20)"]')].map(
      (i) => i.value,
    );
    const operators = [...document.querySelectorAll<HTMLSelectElement>('select')]
      .filter((s) => [...s.options].some((o) => o.value === 'cross_above'))
      .map((s) => s.value);
    return { leftPeriod: periods[0], rightPeriod: periods[1], operator: operators[0] };
  });
}

test('periyot değişince operatör ve sağ işlenen korunur, kayıt da öyle gider', async ({ page }) => {
  const { saved } = await setup(page);
  const left = page.getByPlaceholder('Periyot (ör: 20)').first();
  await left.fill('6');

  await expect.poll(() => firstEntryCondition(page)).toEqual({ leftPeriod: '6', rightPeriod: '20', operator: '>' });

  await page.getByRole('button', { name: 'Güncelle' }).click();
  await expect.poll(() => saved()).not.toBeNull();
  const entry = (saved()!.entry_rules as { conditions: Array<Record<string, unknown>> }).conditions[0];
  expect(entry).toMatchObject({
    left: { type: 'indicator', name: 'EMA', period: 6 },
    operator: '>',
    right: { type: 'indicator', name: 'EMA', period: 20 },
  });
});

test('indikatörün kendisi değişince varsayılanlar yine uygulanır (RSI → 30 yukarı kesişim)', async ({ page }) => {
  await setup(page);
  const leftIndicator = page.locator('select').filter({ has: page.locator('option[value="RSI"]') }).first();
  await leftIndicator.selectOption('RSI');

  await expect
    .poll(() =>
      page.evaluate(() => ({
        operator: [...document.querySelectorAll<HTMLSelectElement>('select')].find((s) =>
          [...s.options].some((o) => o.value === 'cross_above'),
        )?.value,
        value: document.querySelector<HTMLInputElement>('input[placeholder="Sayı (ör: 0)"]')?.value,
      })),
    )
    .toEqual({ operator: 'cross_above', value: '30' });
});
