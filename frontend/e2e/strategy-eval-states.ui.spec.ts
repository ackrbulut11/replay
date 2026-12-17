/**
 * Strateji test panelinin durumları (StrategyPage + strategyStore.evalRun):
 * ilk kullanım, çalışıyor/iptal, 0 işlem, aralıkta veri yok, kaynaklı hata
 * + tekrar dene, kısmi veri uyarısı, "güncel değil" göstergesi, null metrik.
 * API `page.route` ile taklit edilir; backend gerekmez.
 */
import { expect, test, type Page, type Route } from '@playwright/test';

const E2E_SESSION_KEY = 'replay_e2e_session';
const FAKE_USER = {
  id: 'user-e2e', email: 'e2e@example.com', name: 'E2E Trader',
  initial_balance: 10000, currency: 'USD', is_admin: false,
};
const STRATEGY = {
  id: 'strat-1', name: 'Test Stratejisi', description: '', version: 1,
  created_at: '2026-01-01T00:00:00', updated_at: '2026-01-01T00:00:00',
  parameters: [], entry_rules: { logic: 'AND', conditions: [] },
  exit_rules: { logic: 'AND', conditions: [] }, timeframe_filters: [], allow_short: false,
};

function evalResult(extra: Record<string, unknown> = {}) {
  return {
    strategy_id: STRATEGY.id, strategy_name: STRATEGY.name, symbol: 'BTCUSDT', provider: 'binance',
    timeframe: '1d', total_bars: 1000,
    signals: [
      { timestamp: 1_700_000_000, signal: 'BUY', price: 35000.5, conditions_met: ['RSI < 30'] },
      { timestamp: 1_700_086_400, signal: 'SELL', price: 36000, conditions_met: ['RSI > 70'], pnl_percent: 2.857 },
    ],
    buy_count: 1, sell_count: 1, total_trades: 1, winning_trades: 1, losing_trades: 0,
    win_rate: 100, total_pnl_percent: 2.857, from_cache: false, warnings: [],
    performance: {
      max_drawdown_pct: 1.2, profit_factor: null, sharpe_ratio: null, ending_balance: 10285.7,
    },
    ...extra,
  };
}

type EvalHandler = (route: Route, body: Record<string, unknown>) => Promise<void> | void;

async function setup(
  page: Page,
  onEvaluate: EvalHandler,
  opts: { listFails?: boolean; history?: () => unknown[] } = {},
) {
  await page.route('**/api/**', async (route) => {
    const url = route.request().url();
    if (url.includes('/auth/me')) return route.fulfill({ json: FAKE_USER });
    if (url.includes('/auth/refresh')) return route.fulfill({ json: { access_token: 't', token_type: 'bearer' } });
    if (url.includes(`/strategy/${STRATEGY.id}/evaluate`)) {
      return onEvaluate(route, JSON.parse(route.request().postData() ?? '{}'));
    }
    if (url.includes(`/strategy/${STRATEGY.id}/scans`)) {
      return route.fulfill({ json: { strategy_id: STRATEGY.id, scans: [], latest: null } });
    }
    if (url.includes('/strategy/list')) {
      return opts.listFails
        ? route.fulfill({ status: 503, body: '' })
        : route.fulfill({ json: { strategies: [STRATEGY], count: 1 } });
    }
    if (url.includes('/strategy/indicators')) return route.fulfill({ json: { indicators: [] } });
    if (url.includes('/strategy/evaluations')) {
      const evaluations = opts.history?.() ?? [];
      return route.fulfill({ json: { evaluations, count: evaluations.length } });
    }
    if (url.includes('/strategy/templates')) return route.fulfill({ json: { templates: [] } });
    if (url.includes('/market/data') || url.includes('/market/window')) return route.fulfill({ json: [] });
    if (url.includes('/market/quotes')) return route.fulfill({ json: [] });
    if (url.includes('/alerts')) return route.fulfill({ json: { alerts: [], count: 0 } });
    return route.fulfill({ json: {} });
  });
  await page.addInitScript((key) => window.localStorage.setItem(key, '1'), E2E_SESSION_KEY);
  await page.goto('/app/strategy');
  if (!opts.listFails) await page.getByText(STRATEGY.name, { exact: true }).first().click();
}

/** Sunucunun test geçmişine yazdığı kayıt (strategy_evaluations). */
function historyItem(request: Record<string, unknown>, executedAt: string) {
  return {
    id: 'ev-1', strategy_id: STRATEGY.id, strategy_name: STRATEGY.name,
    symbol: request.symbol, provider: request.provider, timeframe: request.timeframe,
    executed_at: executedAt, total_bars: 1000, total_trades: 1, win_rate: 100, total_pnl_percent: 2.857,
    request: { starting_balance: 10000, sizing: null, param_overrides: null, ...request },
    result: evalResult({ symbol: request.symbol }),
  };
}

const runButton = (page: Page) => page.getByRole('button', { name: /^Çalıştır$/ });

test('ilk kullanımda boş durum ve aksiyonu testi başlatır', async ({ page }) => {
  await setup(page, (route) => route.fulfill({ json: evalResult() }));
  const idle = page.getByTestId('eval-idle');
  await expect(idle).toContainText('Bu stratejiyi henüz test etmediniz');
  await idle.getByRole('button', { name: 'İlk testi çalıştır' }).click();
  await expect(page.getByTestId('eval-result')).toBeVisible();
});

test('yüklenen sonuç: Türkçe biçim ve tanımsız metrik "—"', async ({ page }) => {
  await setup(page, (route) => route.fulfill({ json: evalResult() }));
  await runButton(page).click();
  const result = page.getByTestId('eval-result');
  await expect(result).toContainText('1.000'); // test edilen mum
  await expect(result).toContainText('+%2,86'); // net kâr/zarar
  await expect(result).toContainText('%100,0'); // kazanma oranı
  // profit_factor ve sharpe null → "—", 0 değil.
  const pf = result.locator('div', { has: page.getByText('Profit factor', { exact: true }) }).last();
  await expect(pf).toContainText('—');
  await expect(result).toContainText('35.000,50');
});

test('0 işlem üreten test hata değil, açıklamalı boş durum', async ({ page }) => {
  const bodies: Record<string, unknown>[] = [];
  await setup(page, (route, body) => {
    bodies.push(body);
    return route.fulfill({
      json: evalResult({ signals: [], total_trades: 0, winning_trades: 0, win_rate: 0, total_pnl_percent: 0 }),
    });
  });
  await runButton(page).click();
  const empty = page.getByTestId('eval-no-trades');
  await expect(empty).toContainText('hiç işlem üretmedi');
  await expect(empty).toContainText('1.000 mum test edildi');
  await expect(page.getByRole('alert')).toHaveCount(0);

  await empty.getByRole('button', { name: 'Tüm veriyle dene' }).click();
  await expect.poll(() => bodies.length).toBe(2);
  expect(bodies[1].limit_bars).toBe(0);
});

test('aralıkta veri yoksa boş durum; filtre kaldırılıp yeniden çalıştırılır', async ({ page }) => {
  const bodies: Record<string, unknown>[] = [];
  await setup(page, (route, body) => {
    bodies.push(body);
    return body.start
      ? route.fulfill({
          status: 404,
          json: { detail: 'Belirtilen aralıkta veri bulunamadı', code: 'data_range_empty', message: 'Belirtilen aralıkta veri bulunamadı', source: 'data', retryable: false },
        })
      : route.fulfill({ json: evalResult() });
  });
  await page.getByLabel('Başlangıç').fill('2001-01-01');
  await runButton(page).click();
  const empty = page.getByTestId('eval-empty-range');
  await expect(empty).toContainText('Seçilen aralıkta veri yok');
  await expect(empty).toContainText('Bu tarih aralığında');
  await expect(page.getByRole('alert')).toHaveCount(0);

  // Filtre elle temizlense bile açıklama testin ayarlarına göre kalır
  // ("sağlayıcı bu sembol için veri vermedi"ye dönmez).
  await page.getByLabel('Başlangıç').fill('');
  await expect(empty).toContainText('Bu tarih aralığında');
  await page.getByLabel('Başlangıç').fill('2001-01-01');

  await empty.getByRole('button', { name: 'Tarih filtresini kaldırıp çalıştır' }).click();
  await expect(page.getByLabel('Başlangıç')).toHaveValue('');
  await expect(page.getByTestId('eval-result')).toBeVisible();
  expect(bodies.at(-1)?.start).toBeUndefined();
});

test('kaynaklı hata, kod kopyalanabilir, tekrar dene çalışır; form korunur', async ({ page }) => {
  let fail = true;
  await setup(page, (route) =>
    fail
      ? route.fulfill({
          status: 502,
          json: { detail: 'Piyasa verisi yüklenemedi.', code: 'provider_unavailable', message: 'Piyasa verisi yüklenemedi.', source: 'data', retryable: true },
        })
      : route.fulfill({ json: evalResult() }),
  );
  await page.getByLabel('Sembol', { exact: true }).fill('ETHUSDT');
  await runButton(page).click();

  const error = page.getByTestId('eval-error');
  await expect(error).toContainText('Veri sağlayıcı');
  await expect(error).toContainText('Piyasa verisi yüklenemedi.');
  await expect(error).toHaveAttribute('data-error-code', 'provider_unavailable');
  await expect(page.getByLabel('Sembol', { exact: true })).toHaveValue('ETHUSDT');

  fail = false;
  await error.getByRole('button', { name: 'Tekrar dene' }).click();
  await expect(page.getByTestId('eval-result')).toBeVisible();
});

test('yeniden denenemez hatada "Tekrar dene" yok', async ({ page }) => {
  await setup(page, (route) =>
    route.fulfill({
      status: 400,
      json: { detail: 'Geçersiz parametre', code: 'invalid_parameters', message: 'Geçersiz parametre', source: 'strategy', retryable: false },
    }),
  );
  await runButton(page).click();
  const error = page.getByTestId('eval-error');
  await expect(error).toContainText('Strateji / parametre');
  await expect(error.getByRole('button', { name: 'Tekrar dene' })).toHaveCount(0);
});

test('kısmi veri: sonuç gösterilir, üstünde uyarı', async ({ page }) => {
  await setup(page, (route) =>
    route.fulfill({
      json: evalResult({
        total_bars: 200,
        warnings: [{ code: 'fewer_bars', message: 'İstenen 1.000 mumun yalnızca 200 tanesi bulundu.', requested: 1000, actual: 200 }],
      }),
    }),
  );
  await runButton(page).click();
  await expect(page.getByTestId('eval-warning-fewer_bars')).toContainText('yalnızca 200');
  await expect(page.getByTestId('eval-result')).toBeVisible();
  await expect(page.getByTestId('eval-error')).toHaveCount(0);
});

test('ayar değişince sonuç "güncel değil" olur; geri alınca kaybolur', async ({ page }) => {
  await setup(page, (route) => route.fulfill({ json: evalResult() }));
  await runButton(page).click();
  await expect(page.getByTestId('eval-result')).toBeVisible();
  await expect(page.getByTestId('eval-stale')).toHaveCount(0);

  const range = page.getByLabel('Test aralığı');
  await range.selectOption('365');
  await expect(page.getByTestId('eval-stale')).toBeVisible();
  await expect(page.getByTestId('eval-result')).toHaveAttribute('data-stale', 'true');

  await range.selectOption('1000');
  await expect(page.getByTestId('eval-stale')).toHaveCount(0);
});

test('uzun süren test iptal edilebilir; geç gelen cevap gösterilmez', async ({ page }) => {
  let release: (() => void) | null = null;
  await setup(page, async (route) => {
    await new Promise<void>((resolve) => { release = resolve; });
    await route.fulfill({ json: evalResult() }).catch(() => undefined);
  });
  await runButton(page).click();
  const running = page.getByTestId('eval-running');
  await expect(running).toBeVisible();
  await running.getByRole('button', { name: 'İptal' }).click();
  await expect(page.getByTestId('eval-cancelled')).toBeVisible();

  release!();
  await page.waitForTimeout(300);
  await expect(page.getByTestId('eval-result')).toHaveCount(0);
});

test('çok uzun süren testte süre ve olası sebep gösterilir', async ({ page }) => {
  await page.clock.install();
  await setup(page, () => new Promise<void>(() => undefined)); // hiç dönmez
  await runButton(page).click();
  await expect(page.getByTestId('eval-running')).toBeVisible();
  await page.clock.runFor(11_000);
  await expect(page.getByTestId('eval-slow-hint')).toBeVisible();
  await expect(page.getByTestId('eval-running')).toContainText(/1\d sn/);
});

test('istemci zaman aşımı yeniden denenebilir hata olur', async ({ page }) => {
  await page.clock.install();
  await setup(page, () => new Promise<void>(() => undefined));
  await runButton(page).click();
  await expect(page.getByTestId('eval-running')).toBeVisible();
  await page.clock.runFor(121_000);
  const error = page.getByTestId('eval-error');
  await expect(error).toHaveAttribute('data-error-code', 'client_timeout');
  await expect(error.getByRole('button', { name: 'Tekrar dene' })).toBeVisible();
});

test('strateji listesi yüklenemezse "henüz strateji yok" değil hata gösterilir', async ({ page }) => {
  await setup(page, (route) => route.fulfill({ json: evalResult() }), { listFails: true });
  await expect(page.getByTestId('strategy-list-error')).toBeVisible();
  await expect(page.getByTestId('strategy-list-empty')).toHaveCount(0);
});

test('sekmeden çıkıp dönünce seçim, form ve sonuç korunur', async ({ page }) => {
  // Geçmişte daha kârlı BAŞKA bir test var: dönüşte o, az önce çalıştırılan
  // testin yerine geçmemeli (StrategyBuilder "en iyi kaydı yükle" davranışı).
  const better = historyItem({ symbol: 'SOLUSDT', provider: 'binance', timeframe: '1d', limit_bars: 1000 }, '2026-12-01T10:00:00');
  better.total_pnl_percent = 99;
  await setup(
    page,
    (route) =>
      route.fulfill({
        json: evalResult({ warnings: [{ code: 'fewer_bars', message: 'İstenen 365 mumun yalnızca 200 tanesi bulundu.' }] }),
      }),
    { history: () => [better] },
  );
  await page.getByLabel('Test aralığı').selectOption('365');
  await runButton(page).click();
  await expect(page.getByTestId('eval-result')).toBeVisible();
  await expect(page.getByTestId('eval-warning-fewer_bars')).toBeVisible();

  const nav = page.getByRole('navigation', { name: 'Ana gezinme' });
  await nav.getByRole('button', { name: 'Grafik & Analiz' }).click();
  await expect(page).toHaveURL(/\/app\/chart/);
  await nav.getByRole('button', { name: 'Strateji Motoru' }).click();

  await expect(page.getByTestId('eval-result')).toBeVisible();
  await expect(page.getByLabel('Test aralığı')).toHaveValue('365');
  await expect(page.getByTestId('eval-warning-fewer_bars')).toBeVisible();
  await expect(page.getByTestId('eval-stale')).toHaveCount(0);
});

test('sayfa yenilenince son test sunucu geçmişinden geri yüklenir', async ({ page }) => {
  let saved: Record<string, unknown> | null = null;
  await setup(
    page,
    (route, body) => {
      saved = body;
      return route.fulfill({ json: evalResult({ symbol: body.symbol }) });
    },
    { history: () => (saved ? [historyItem(saved, '2026-12-17T10:00:00')] : []) },
  );
  await page.getByLabel('Sembol', { exact: true }).fill('ETHUSDT');
  await runButton(page).click();
  await expect(page.getByTestId('eval-result')).toBeVisible();

  await page.reload();
  await expect(page.getByTestId('eval-result')).toBeVisible();
  await expect(page.getByLabel('Sembol', { exact: true })).toHaveValue('ETHUSDT');
  // Geçmişteki istek varsayılanlarla dolu döner; yine de "güncel değil" sayılmamalı.
  await expect(page.getByTestId('eval-stale')).toHaveCount(0);
});

test('test sürerken sayfa yenilenirse "yarıda kaldı" gösterilir', async ({ page }) => {
  await setup(page, () => new Promise<void>(() => undefined));
  await runButton(page).click();
  await expect(page.getByTestId('eval-running')).toBeVisible();

  await page.reload();
  const interrupted = page.getByTestId('eval-interrupted');
  await expect(interrupted).toBeVisible();
  await expect(interrupted.getByRole('button', { name: 'Yeniden çalıştır' })).toBeVisible();
});

test('yenileme sırasında sunucuda tamamlanan test sonucu gösterilir', async ({ page }) => {
  let body: Record<string, unknown> | null = null;
  let completed = false;
  await setup(
    page,
    (_route, b) => {
      body = b;
      return new Promise<void>(() => undefined);
    },
    { history: () => (completed && body ? [historyItem(body, '2026-12-17T11:00:00')] : []) },
  );
  await runButton(page).click();
  await expect(page.getByTestId('eval-running')).toBeVisible();

  completed = true; // sunucu sonucu geçmişe yazdı
  await page.reload();
  await expect(page.getByTestId('eval-result')).toBeVisible();
});
