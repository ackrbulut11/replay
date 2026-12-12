/**
 * Kritik akış duman testleri (SKILLS.md "Test").
 *
 * **Backend'e gidilmez.** Ağ istekleri `page.route` ile taklit edilir; testler
 * çalışan bir API, veritabanı ya da Google OAuth oturumu gerektirmez. Bunları
 * şart koşmak testlerin pratikte hiç koşmaması demek olurdu — nitekim `e2e/`
 * dizini bugüne kadar boştu.
 *
 * Kapsam bilinçli olarak dar: "uygulama açılıyor mu, korumalı yol gerçekten
 * koruyor mu, oturum varken kabuk çiziliyor mu". Grafik/replay etkileşimleri
 * canvas üzerinde olduğu için ayrı bir iş.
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

/**
 * Sahte mum üretir — grafiğin veri beklemeden çizilebilmesi için.
 *
 * Biçim `MarketCandle[]`: backend düz bir DİZİ döndürüyor, sarmalanmış bir
 * nesne değil (bkz. services/marketApi.ts).
 */
function fakeCandles(count = 200) {
  const start = Math.floor(Date.UTC(2024, 0, 1) / 1000);
  return Array.from({ length: count }, (_, i) => {
    const close = 100 + Math.sin(i / 8) * 5 + i * 0.1;
    return {
      time: start + i * 86400,
      open: close,
      high: close * 1.01,
      low: close * 0.99,
      close,
      volume: 1000,
    };
  });
}

/** Tüm `/api/*` isteklerini taklit eder; hiçbir gerçek istek dışarı çıkmaz. */
async function stubApi(page: Page): Promise<void> {
  await page.route('**/api/**', async (route) => {
    const url = route.request().url();

    // Kimlik uçları yalnızca test bir oturum tohumladıysa başarılı döner;
    // aksi halde 401. Koşulsuz başarı döndürmek "korumalı yol gerçekten
    // koruyor mu" testini anlamsız kılardı.
    const authed = await page.evaluate(
      (key) => Boolean(window.localStorage.getItem(key)),
      E2E_SESSION_KEY
    );
    if (url.includes('/auth/me')) {
      return authed
        ? route.fulfill({ json: FAKE_USER })
        : route.fulfill({ status: 401, json: { detail: 'yetkisiz' } });
    }
    if (url.includes('/auth/refresh')) {
      return authed
        ? route.fulfill({ json: { access_token: 'sahte-token', token_type: 'bearer' } })
        : route.fulfill({ status: 401, json: { detail: 'yetkisiz' } });
    }
    if (url.includes('/market/data') || url.includes('/market/window')) {
      return route.fulfill({ json: fakeCandles() });
    }
    if (url.includes('/market/quotes')) {
      return route.fulfill({ json: [] });
    }
    if (url.includes('/strategy/list')) {
      return route.fulfill({ json: { strategies: [], count: 0 } });
    }
    if (url.includes('/strategy/indicators')) {
      return route.fulfill({ json: { indicators: [] } });
    }
    if (url.includes('/journal/trades')) {
      return route.fulfill({ json: [] });
    }
    if (url.includes('/alerts')) {
      return route.fulfill({ json: { alerts: [], count: 0 } });
    }
    // Kalan her şey için boş ama geçerli bir yanıt: test ettiğimiz şey
    // arayüzün ayakta kalması, uçların doğruluğu değil (o backend testlerinde).
    return route.fulfill({ json: {} });
  });
}

/** Refresh cookie varmış gibi davranan yalnızca teste ait oturum işaretçisi. */
async function seedSession(page: Page): Promise<void> {
  await page.addInitScript(
    (sessionKey) => {
      window.localStorage.setItem(sessionKey, '1');
    },
    E2E_SESSION_KEY
  );
}

test.describe('oturum açılmamışken', () => {
  test.beforeEach(async ({ page }) => {
    await stubApi(page);
  });

  test('landing sayfası açılır', async ({ page }) => {
    await page.goto('/');
    await expect(page).toHaveTitle(/replay/i);
    // Sayfa gerçekten boyandı mı (beyaz ekran değil)?
    await expect(page.locator('body')).not.toBeEmpty();
  });

  test('korumalı yol giriş ekranına yönlendirir', async ({ page }) => {
    await page.goto('/app/strategy');
    await page.waitForURL(/\/login/, { timeout: 15_000 });
    expect(page.url()).toContain('/login');
  });

  test('giriş sayfası açılır', async ({ page }) => {
    await page.goto('/login');
    await expect(page).toHaveURL(/\/login/);
    await expect(page.locator('body')).not.toBeEmpty();
  });
});

test.describe('oturum açıkken', () => {
  test.beforeEach(async ({ page }) => {
    await stubApi(page);
    await seedSession(page);
  });

  test('uygulama kabuğu çizilir ve giriş ekranına atmaz', async ({ page }) => {
    await page.goto('/app/strategy');
    await expect(page).not.toHaveURL(/\/login/);
    await expect(page.locator('body')).not.toBeEmpty();
  });

  test('hazır strateji tek tıkla tüm alanlarıyla kaydedilir', async ({ page }) => {
    const template = {
      key: 'rsi2_connors',
      name: 'RSI(2) Kısa Vade Dip (Connors)',
      description: 'Test şablonu',
      strategy: {
        parameters: [],
        entry_rules: { logic: 'AND', conditions: [] },
        exit_rules: { logic: 'AND', conditions: [] },
        timeframe_filters: [],
        allow_short: false,
        take_profit_pct: null,
        stop_loss_pct: 6,
        bar_delay: 1,
        commission_bps: 10,
        slippage_bps: 5,
      },
    };
    let created: Record<string, unknown> | null = null;

    // Sonra kaydedilen rota önce eşleşir: genel taklidin önüne geçer.
    await page.route('**/api/strategy/templates', (route) =>
      route.fulfill({ json: { templates: [template] } })
    );
    await page.route(/\/api\/strategy\/?$/, async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      created = route.request().postDataJSON();
      return route.fulfill({
        json: {
          message: 'ok',
          strategy: {
            ...template.strategy,
            id: 's-1',
            name: template.name,
            description: template.description,
            version: 1,
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
          },
        },
      });
    });

    await page.goto('/app/strategy');
    await page.getByRole('button', { name: 'Hazır' }).click();
    await page.getByRole('button', { name: `${template.name} stratejisini kaydet` }).click();

    await expect(page.getByText('Kayıtlı')).toBeVisible();
    expect(created).toMatchObject({
      name: template.name,
      stop_loss_pct: 6,
      commission_bps: 10,
      slippage_bps: 5,
    });
  });

  test('konsolda çalışma zamanı hatası oluşmaz', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));

    await page.goto('/app/strategy');
    await page.waitForLoadState('networkidle');

    expect(errors, `sayfa hataları: ${errors.join(' | ')}`).toHaveLength(0);
  });
});
