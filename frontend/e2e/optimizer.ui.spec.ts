/**
 * Optimizasyon sekmesi ve test sonucundaki bakiye eğrisi. Sunucu taklit edilir;
 * hesabın doğruluğu backend testlerinin işidir (test_optimizer_*.py).
 */
import { expect, test, type Page } from '@playwright/test';

const USER = {
  id: 'user-e2e', email: 'e2e@example.com', name: 'E2E Trader', initial_balance: 10000, currency: 'USD', is_admin: false,
};

const strategy = (id: string, name: string) => ({
  id, name, description: '', version: 1, created_at: '2026-01-01T00:00:00', updated_at: '2026-01-01T00:00:00',
  parameters: [], entry_rules: { logic: 'AND', conditions: [] }, exit_rules: { logic: 'AND', conditions: [] },
  timeframe_filters: [], allow_short: false,
});
const STRATEGY = strategy('strat-1', 'Test Stratejisi');
const COPY = strategy('strat-2', 'Test Stratejisi (optimize)');

const tunable = (key: string, label: string, current: number | null) => ({
  key, label, integer: true, current, min: 2, max: 500, uses: 2, suggested: { min: 10, max: 30, step: 10 },
});
const TUNABLES = [
  tunable('indicator:EMA:20', 'EMA periyodu (20)', 20),
  tunable('indicator:RSI:14', 'RSI periyodu (14)', 14),
  tunable('field:stop_loss_pct', 'Zarar durdur (%)', null),
  tunable('value:RSI:30', 'RSI için sabit (30)', 30),
];

const metrics = (return_pct: number) => ({
  return_pct, max_drawdown_pct: 5, sharpe_ratio: 0.2, profit_factor: 1.4, win_rate: 50, trades: 20, buy_and_hold_pct: 3,
});
const row = (ema: number, score: number, testReturn: number) => ({
  values: { 'indicator:EMA:20': ema }, score, train: metrics(score * 5), test: metrics(testReturn),
});
const SEARCH_RESULT = {
  axes: { 'indicator:EMA:20': [10, 20, 30] }, objective: 'return_dd', min_trades: 10,
  cells: [
    { values: { 'indicator:EMA:20': 10 }, score: 4, return_pct: 20, trades: 20 },
    { values: { 'indicator:EMA:20': 20 }, score: -1.5, return_pct: -7.5, trades: 18 },
    { values: { 'indicator:EMA:20': 30 }, score: null, return_pct: 1, trades: 2 },
  ],
  top: [row(10, 4, -6), row(20, -1.5, 2)],
  baseline: { train: metrics(-7.5), test: metrics(2), score: -1.5 },
  neighbour_score: -1.5, verdict: 'failed',
  train_period: ['2025-01-01T00:00:00', '2025-09-01T00:00:00'],
  test_period: ['2025-09-01T01:00:00', '2025-12-01T00:00:00'], train_bars: 700, test_bars: 300,
};

const job = (status: string, extra: object = {}) => ({
  job_id: 'job-1', status, done: 1, total: 6, error: null, result: null, strategy_id: STRATEGY.id, method: 'search',
  symbol: 'BTCUSDT', provider: 'binance', timeframe: '1d', warnings: [],
  labels: { 'indicator:EMA:20': 'EMA periyodu (20)' }, ...extra,
});

const BALANCES = Array.from({ length: 13 }, (_, i) => 10000 + i * 150 - (i % 3) * 300);
const band = (k: number) => [0, 5 * k, 10 * k];
const MONTE_CARLO = {
  simulations: 2000, trades: 12, actual_return_pct: 18, actual_max_drawdown_pct: 4, loss_probability_pct: 12.5,
  return_pct: { p5: -5, p25: 5, p50: 15, p75: 25, p95: 40 }, max_drawdown_pct: { p5: 2, p25: 4, p50: 7, p75: 10, p95: 18.5 },
  drawdown_probability_pct: { '10': 25, '20': 3, '30': 0.5, '50': 0 },
  fan: { trade: [0, 6, 12], p5: band(-0.5), p25: band(0.5), p50: band(1.5), p75: band(2.5), p95: band(4) },
};

/** `finished`: ikinci durum sorgusunda dönen iş. Yakalanan istek gövdelerini döndürür. */
async function open(page: Page, finished: object) {
  const sent: Record<string, unknown> = {};
  let polls = 0;
  await page.route('**/api/**', async (route) => {
    const url = route.request().url();
    const json = (body: unknown) => route.fulfill({ json: body });
    if (url.includes('/auth/me')) return json(USER);
    if (url.includes('/auth/refresh')) return json({ access_token: 'sahte-token', token_type: 'bearer' });
    if (url.includes('/optimizer/monte-carlo')) {
      sent.monteCarlo = route.request().postDataJSON();
      return json(MONTE_CARLO);
    }
    if (url.includes('/optimizer/jobs/')) return json(++polls === 1 ? job('running') : finished);
    if (url.endsWith('/tunables')) return json({ strategy_id: STRATEGY.id, tunables: TUNABLES });
    if (url.endsWith('/run')) {
      sent.run = route.request().postDataJSON();
      return route.fulfill({ status: 202, json: job('queued', { done: 0 }) });
    }
    if (url.endsWith('/apply')) {
      sent.apply = route.request().postDataJSON();
      return json({ message: 'ok', strategy: COPY });
    }
    if (url.includes('/evaluate')) {
      return json({
        strategy_id: STRATEGY.id, strategy_name: STRATEGY.name, symbol: 'BTCUSDT', provider: 'binance', timeframe: '1d',
        total_bars: 300, buy_count: 12, sell_count: 12, total_trades: 12, winning_trades: 7, losing_trades: 5, win_rate: 58,
        total_pnl_percent: 18, performance: { equity_curve: BALANCES, ending_balance: 11800 },
        signals: [{ timestamp: 1700000000, signal: 'BUY', price: 100, conditions_met: [] }],
      });
    }
    if (url.includes('/scans')) return json({ strategy_id: STRATEGY.id, scans: [], latest: null });
    if (url.includes('/strategy/list')) return json({ strategies: sent.apply ? [STRATEGY, COPY] : [STRATEGY], count: 1 });
    if (url.includes('/strategy/indicators')) return json({ indicators: [] });
    if (url.includes('/strategy/evaluations')) return json({ evaluations: [], count: 0 });
    if (url.includes('/market/')) return json([]);
    if (url.includes('/alerts')) return json({ alerts: [], count: 0 });
    return json({});
  });
  await page.addInitScript(() => window.localStorage.setItem('replay_e2e_session', '1'));
  await page.goto('/app/strategy');
  await page.getByText(STRATEGY.name, { exact: true }).first().click();
  return sent;
}

const openTab = (page: Page) => page.getByRole('tab', { name: 'Optimizasyon' }).click();
const startButton = (page: Page) => page.getByRole('button', { name: 'Optimize et' });

test('tarama başlar, ilerler, hükmü gösterir ve seçilen ayar kopyaya kaydedilir', async ({ page }) => {
  const sent = await open(page, job('completed', { done: 6, result: SEARCH_RESULT }));
  await openTab(page);
  await expect(startButton(page)).toBeDisabled();
  await page.getByRole('checkbox', { name: /EMA periyodu/ }).check();
  await startButton(page).click();

  await expect(page.getByTestId('optimizer-progress')).toBeVisible();
  await expect(page.getByTestId('optimizer-verdict')).toHaveText('Görmediği dönemde kâr edemedi');
  expect(sent.run).toMatchObject({ method: 'search', ranges: { 'indicator:EMA:20': { min: 10, max: 30, step: 10 } } });

  // Yetersiz işlem açan kombinasyon puansız görünür.
  await expect(page.getByTestId('optimizer-heatmap').locator('td')).toHaveText(['4,0', '-1,5', '—']);

  await page.getByRole('radio', { name: '2. sıradaki ayarı seç' }).check();
  await page.getByRole('button', { name: 'Seçileni yeni strateji olarak kaydet' }).click();
  await expect(page.getByText(COPY.name, { exact: true }).first()).toBeVisible();
  expect(sent.apply).toEqual({ values: { 'indicator:EMA:20': 20 }, as_copy: true });
});

test('çöken bir sekmenin hatası strateji ekranına taşınmaz', async ({ page }) => {
  await open(page, job('completed'));
  await page.getByRole('button', { name: 'Trade Journal' }).click(); // günlük ucu bozuk yanıt döner
  await expect(page.getByText('İşlem Günlüğü Hatası')).toBeVisible();
  await page.getByRole('button', { name: 'Strateji Motoru' }).click();
  await expect(page.getByRole('tab', { name: 'Optimizasyon' })).toBeVisible();
});

test('sekme değişse de süren tarama ve sonucu kaybolmaz', async ({ page }) => {
  await open(page, job('completed', { result: SEARCH_RESULT }));
  await openTab(page);
  await page.getByRole('checkbox', { name: /EMA periyodu/ }).check();
  await startButton(page).click();
  await expect(page.getByTestId('optimizer-progress')).toBeVisible();
  await page.getByRole('button', { name: 'Scanner' }).click();
  await expect(page.getByText('Scanner henüz burada değil')).toBeVisible();
  await page.getByRole('button', { name: 'Strateji Motoru' }).click();
  await openTab(page);
  await expect(page.getByTestId('optimizer-result')).toBeVisible();
});

test('sınırı aşan ya da bozuk aralık gönderilmez, en çok üç ayar seçilir', async ({ page }) => {
  await open(page, job('completed'));
  await openTab(page);
  for (const name of [/EMA periyodu/, /RSI periyodu/, /Zarar durdur/]) await page.getByRole('checkbox', { name }).check();
  await expect(page.getByRole('checkbox', { name: /RSI için sabit/ })).toBeDisabled();
  await expect(startButton(page)).toBeEnabled(); // 3 × 3 × 3 = 27

  const step = page.getByRole('spinbutton', { name: 'EMA periyodu (20): adım' });
  await step.fill('0.1');
  await expect(page.getByText(/Çok fazla kombinasyon/)).toBeVisible();
  await expect(startButton(page)).toBeDisabled();
  await step.fill('');
  await expect(page.getByText(/Aralıkları kontrol edin/)).toBeVisible();
  await expect(startButton(page)).toBeDisabled();
});

test('başarısız iş nedenini söyler', async ({ page }) => {
  await open(page, job('failed', { error: 'Veri yetersiz: ısınma payından sonra 12 mum kalıyor.' }));
  await openTab(page);
  await page.getByRole('checkbox', { name: /EMA periyodu/ }).check();
  await startButton(page).click();
  await expect(page.getByTestId('optimizer-error')).toContainText('Veri yetersiz');
});

test('test sonucunda bakiye eğrisi ve Monte Carlo açılır', async ({ page }) => {
  const sent = await open(page, job('completed'));
  await page.getByRole('button', { name: /^Çalıştır$/ }).click();
  await page.getByRole('button', { name: 'Bakiye eğrisi' }).click();
  const panel = page.getByTestId('equity-panel');
  await expect(panel.getByRole('img', { name: /Bakiye eğrisi: 12 işlemde/ })).toBeVisible();
  await expect(panel.getByRole('img', { name: /Monte Carlo/ })).toBeVisible();
  await expect(panel).toContainText('%18,5');
  expect(sent.monteCarlo).toEqual({ balances: BALANCES });

  // Klavyeyle de okunur: ilk ok başlangıç bakiyesine gider.
  await panel.getByRole('img', { name: /Bakiye eğrisi/ }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(panel.getByRole('status')).toContainText('Başlangıç bakiyesi');
});
