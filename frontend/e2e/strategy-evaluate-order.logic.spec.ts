/**
 * "Grafikte Göster" artık değerlendirmeyi beklemeden grafiğe geçiyor; bu yüzden
 * arka arkaya tıklamalarda istekler sırasız dönebilir. Bu testler, yalnızca
 * EN SON başlatılan değerlendirmenin sonucunun grafiğe yazıldığını doğrular.
 */
import { expect, test } from '@playwright/test';

type Deferred = { resolve: (r: Response) => void; reject: (e: unknown) => void };

const pending = new Map<string, Deferred>();

function setupGlobals(): void {
  const storage = new Map<string, string>();
  const localStorageMock = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
    clear: () => storage.clear(),
    key: () => null,
    get length() { return storage.size; },
  };
  Object.assign(globalThis, { window: new EventTarget(), localStorage: localStorageMock });

  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/evaluate')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { symbol: string };
      return new Promise<Response>((resolve, reject) => {
        pending.set(body.symbol, { resolve, reject });
      });
    }
    if (url.includes('/evaluations')) {
      return Promise.resolve(new Response(JSON.stringify({ evaluations: [], count: 0 }), { status: 200 }));
    }
    return Promise.resolve(new Response('{}', { status: 200 }));
  }) as typeof fetch;
}

function evalResponse(symbol: string): Response {
  return new Response(
    JSON.stringify({ symbol, signals: [{ type: 'BUY', bar_index: 1 }], total_trades: 1, total_bars: 10 }),
    { status: 200 }
  );
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await new Promise((r) => setTimeout(r, 0));
}

const REQ = { provider: 'binance', timeframe: '4h', limit_bars: 3000 };

test.describe.serial('tekli değerlendirme sırası', () => {
  test.beforeAll(() => setupGlobals());
  test.beforeEach(() => pending.clear());

  test('geç dönen eski sonuç yeni sembolün sonucunu ezmez', async () => {
    const { setSessionAccessToken } = await import('../src/auth/authSession');
    const { strategyStore } = await import('../src/store/strategyStore');
    setSessionAccessToken('test-token');

    const first = strategyStore.evaluateStrategy('s1', { ...REQ, symbol: 'SOLUSDT' });
    const second = strategyStore.evaluateStrategy('s1', { ...REQ, symbol: 'ETHUSDT' });
    await flush();
    expect([...pending.keys()].sort()).toEqual(['ETHUSDT', 'SOLUSDT']);

    // Yeni olan önce, eski olan sonra döner (tarama sürerken olağan).
    pending.get('ETHUSDT')!.resolve(evalResponse('ETHUSDT'));
    await expect(second).resolves.not.toBeNull();
    pending.get('SOLUSDT')!.resolve(evalResponse('SOLUSDT'));
    await expect(first).resolves.toBeNull();

    const state = strategyStore.getState();
    expect(state.evaluateResult?.symbol).toBe('ETHUSDT');
    expect(state.isEvaluating).toBe(false);
  });

  test('eski isteğin hatası yeni sonucun üstüne hata yazmaz', async () => {
    const { strategyStore } = await import('../src/store/strategyStore');

    const first = strategyStore.evaluateStrategy('s1', { ...REQ, symbol: 'BTCUSDT' });
    const second = strategyStore.evaluateStrategy('s1', { ...REQ, symbol: 'AVAXUSDT' });
    await flush();

    pending.get('AVAXUSDT')!.resolve(evalResponse('AVAXUSDT'));
    await second;
    pending.get('BTCUSDT')!.resolve(new Response(JSON.stringify({ detail: 'hata' }), { status: 400 }));
    await expect(first).resolves.toBeNull();

    const state = strategyStore.getState();
    expect(state.error).toBeNull();
    expect(state.evaluateResult?.symbol).toBe('AVAXUSDT');
  });

  test('sonuç temizlendikten sonra dönen değerlendirme oku geri getirmez', async () => {
    const { strategyStore } = await import('../src/store/strategyStore');

    const run = strategyStore.evaluateStrategy('s1', { ...REQ, symbol: 'ATOMUSDT' });
    await flush();
    expect(strategyStore.getState().isEvaluating).toBe(true);

    strategyStore.clearEvaluateResult();
    expect(strategyStore.getState().isEvaluating).toBe(false);

    pending.get('ATOMUSDT')!.resolve(evalResponse('ATOMUSDT'));
    await expect(run).resolves.toBeNull();
    expect(strategyStore.getState().evaluateResult).toBeNull();
  });

  test('tek istek normal şekilde sonuçlanır', async () => {
    const { strategyStore } = await import('../src/store/strategyStore');

    const run = strategyStore.evaluateStrategy('s1', { ...REQ, symbol: 'SOLUSDT' });
    await flush();
    expect(strategyStore.getState().isEvaluating).toBe(true);
    expect(strategyStore.getState().evaluateResult).toBeNull();

    pending.get('SOLUSDT')!.resolve(evalResponse('SOLUSDT'));
    const result = await run;
    expect(result?.symbol).toBe('SOLUSDT');
    expect(result?.provider).toBe('binance');
    expect(strategyStore.getState().evaluateResult?.timeframe).toBe('4h');
  });
});
