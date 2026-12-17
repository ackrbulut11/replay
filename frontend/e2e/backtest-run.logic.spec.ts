/**
 * Tekli testin durum makinesi (strategyStore.evalRun, types/async.ts BacktestRun).
 *
 *  - 0 işlem → hata değil `empty/no_trades` (sonuç yine de grafiğe gider)
 *  - aralıkta veri yok (404 data_range_empty) → `empty/empty_range`
 *  - diğer hatalar → `error`, kaynak/retry bilgisiyle; CRUD `error`'una YAZILMAZ
 *  - uyarılar (`fewer_bars`) → `done.warnings`
 *  - iptal → `cancelled`, geç dönen cevap yok sayılır, istek gerçekten kesilir
 *  - istek anahtarı: aynı ayar aynı anahtar, farklı ayar farklı anahtar
 */
import { expect, test } from '@playwright/test';

type Pending = { resolve: (r: Response) => void; signal?: AbortSignal | null };
const pending = new Map<string, Pending>();

function setupGlobals(): void {
  const storage = new Map<string, string>();
  Object.assign(globalThis, {
    window: new EventTarget(),
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
      clear: () => storage.clear(),
      key: () => null,
      get length() { return storage.size; },
    },
  });

  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/evaluate')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { symbol: string };
      return new Promise<Response>((resolve, reject) => {
        const signal = init?.signal;
        signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        pending.set(body.symbol, { resolve, signal });
      });
    }
    if (url.includes('/evaluations')) {
      return Promise.resolve(new Response(JSON.stringify({ evaluations: [], count: 0 }), { status: 200 }));
    }
    return Promise.resolve(new Response('{}', { status: 200 }));
  }) as typeof fetch;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function result(symbol: string, extra: Record<string, unknown> = {}) {
  return json({ symbol, signals: [], total_trades: 3, total_bars: 100, ...extra });
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await new Promise((r) => setTimeout(r, 0));
}

const REQ = { provider: 'binance', timeframe: '1d', limit_bars: 1000 };

test.describe.serial('tekli test durum makinesi', () => {
  test.beforeAll(async () => {
    setupGlobals();
    const { setSessionAccessToken } = await import('../src/auth/authSession');
    setSessionAccessToken('test-token');
  });
  test.beforeEach(() => pending.clear());

  test('çalışırken running, istek anahtarı ile', async () => {
    const { strategyStore, evaluationRequestKey } = await import('../src/store/strategyStore');
    const run = strategyStore.evaluateStrategy('s1', { ...REQ, symbol: 'AAA' });
    await flush();
    const state = strategyStore.getState().evalRun;
    expect(state.status).toBe('running');
    expect(state.status === 'running' && state.requestKey).toBe(
      evaluationRequestKey('s1', undefined, { ...REQ, symbol: 'AAA' }),
    );
    pending.get('AAA')!.resolve(result('AAA'));
    await run;
    expect(strategyStore.getState().evalRun.status).toBe('done');
  });

  test('0 işlem üreten test boş durumdur ama sonuç grafiğe gider', async () => {
    const { strategyStore } = await import('../src/store/strategyStore');
    const run = strategyStore.evaluateStrategy('s1', { ...REQ, symbol: 'ZERO' });
    await flush();
    pending.get('ZERO')!.resolve(result('ZERO', { total_trades: 0 }));
    await run;
    const { evalRun, evaluateResult } = strategyStore.getState();
    expect(evalRun).toMatchObject({ status: 'empty', reason: 'no_trades' });
    expect(evaluateResult?.symbol).toBe('ZERO');
  });

  test('0 kapanmış işlem ama açık pozisyon varsa sonuç gösterilir', async () => {
    const { strategyStore } = await import('../src/store/strategyStore');
    const run = strategyStore.evaluateStrategy('s1', { ...REQ, symbol: 'OPEN' });
    await flush();
    pending.get('OPEN')!.resolve(
      result('OPEN', { total_trades: 0, open_position: { side: 'LONG', entry_price: 1, unrealized_pnl_percent: 2 } }),
    );
    await run;
    expect(strategyStore.getState().evalRun.status).toBe('done');
  });

  test('aralıkta veri yoksa boş durum, hata değil', async () => {
    const { strategyStore } = await import('../src/store/strategyStore');
    const run = strategyStore.evaluateStrategy('s1', { ...REQ, symbol: 'NODATA' });
    await flush();
    pending.get('NODATA')!.resolve(
      json({ detail: 'Belirtilen aralıkta veri bulunamadı', code: 'data_range_empty', source: 'data', retryable: false }, 404),
    );
    await run;
    expect(strategyStore.getState().evalRun).toMatchObject({ status: 'empty', reason: 'empty_range' });
    expect(strategyStore.getState().evaluateResult).toBeNull();
  });

  test('test hatası kaynağıyla evalRun\'a yazılır, CRUD hatasına yazılmaz', async () => {
    const { strategyStore } = await import('../src/store/strategyStore');
    const run = strategyStore.evaluateStrategy('s1', { ...REQ, symbol: 'FAIL' });
    await flush();
    pending.get('FAIL')!.resolve(
      json({ detail: 'Piyasa verisi yüklenemedi', code: 'provider_unavailable', source: 'data', retryable: true }, 502),
    );
    await run;
    const state = strategyStore.getState();
    expect(state.evalRun).toMatchObject({
      status: 'error',
      error: { code: 'provider_unavailable', source: 'data', retryable: true },
    });
    expect(state.error).toBeNull();
  });

  test('uyarılar done.warnings olarak taşınır', async () => {
    const { strategyStore } = await import('../src/store/strategyStore');
    const run = strategyStore.evaluateStrategy('s1', { ...REQ, symbol: 'SHORT' });
    await flush();
    pending.get('SHORT')!.resolve(
      result('SHORT', { warnings: [{ code: 'fewer_bars', message: 'az mum', requested: 1000, actual: 200 }] }),
    );
    await run;
    expect(strategyStore.getState().evalRun).toMatchObject({
      status: 'done',
      warnings: [{ code: 'fewer_bars', message: 'az mum' }],
    });
  });

  test('iptal isteği keser, durumu cancelled yapar ve geç cevabı yok sayar', async () => {
    const { strategyStore } = await import('../src/store/strategyStore');
    const run = strategyStore.evaluateStrategy('s1', { ...REQ, symbol: 'SLOW' });
    await flush();
    const req = pending.get('SLOW')!;

    strategyStore.cancelEvaluation();
    expect(req.signal?.aborted).toBe(true);
    await expect(run).resolves.toBeNull();
    const state = strategyStore.getState();
    expect(state.evalRun.status).toBe('cancelled');
    expect(state.isEvaluating).toBe(false);
    expect(state.evaluateResult).toBeNull();
  });

  test('yeni test öncekinin isteğini iptal eder', async () => {
    const { strategyStore } = await import('../src/store/strategyStore');
    void strategyStore.evaluateStrategy('s1', { ...REQ, symbol: 'OLD' });
    await flush();
    const old = pending.get('OLD')!;
    const next = strategyStore.evaluateStrategy('s1', { ...REQ, symbol: 'NEW' });
    await flush();
    expect(old.signal?.aborted).toBe(true);
    pending.get('NEW')!.resolve(result('NEW'));
    await next;
    expect(strategyStore.getState().evaluateResult?.symbol).toBe('NEW');
  });

  test('istek anahtarı ayar değişince değişir, sıra/büyük-küçük harften etkilenmez', async () => {
    const { evaluationRequestKey } = await import('../src/store/strategyStore');
    const base = evaluationRequestKey('s1', 't1', { ...REQ, symbol: 'btcusdt', param_overrides: { a: 1, b: 2 } });
    expect(evaluationRequestKey('s1', 't1', { symbol: 'BTCUSDT', timeframe: '1d', limit_bars: 1000, provider: 'binance', param_overrides: { b: 2, a: 1 } })).toBe(base);
    expect(evaluationRequestKey('s1', 't1', { ...REQ, symbol: 'BTCUSDT', param_overrides: { a: 1, b: 2 }, start: '' })).toBe(base);

    for (const changed of [
      evaluationRequestKey('s1', 't2', { ...REQ, symbol: 'BTCUSDT', param_overrides: { a: 1, b: 2 } }),
      evaluationRequestKey('s1', 't1', { ...REQ, symbol: 'BTCUSDT', param_overrides: { a: 1, b: 3 } }),
      evaluationRequestKey('s1', 't1', { ...REQ, symbol: 'BTCUSDT', param_overrides: { a: 1, b: 2 }, timeframe: '4h' }),
      evaluationRequestKey('s1', 't1', { ...REQ, symbol: 'BTCUSDT', param_overrides: { a: 1, b: 2 }, allow_short: true }),
      evaluationRequestKey('s1', 't1', { ...REQ, symbol: 'BTCUSDT', param_overrides: { a: 1, b: 2 }, start: '2024-01-01' }),
    ]) {
      expect(changed).not.toBe(base);
    }
  });
});
