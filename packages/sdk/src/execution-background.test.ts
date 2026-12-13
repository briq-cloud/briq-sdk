import { afterEach, describe, expect, it, vi } from 'vitest';
import { BriqApiError } from './errors.js';
import { ExecutionRouter } from './execution.js';
import { Briq } from './index.js';
import { nativeSandbox } from './native-sandbox.js';

const open: Array<ReturnType<typeof deferred>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const held of open.splice(0)) held.resolve();
  await tick();
});

const result = {
  stdout: 'done',
  stderr: '',
  exitCode: 0,
  timedOut: false,
  truncated: false,
  costLine: 'cost',
};
const grant = (id: string, token = `token-${id}`) => ({
  version: 1,
  briqId: id,
  origin: 'https://commands.example',
  region: 'region-one',
  operations: ['exec'],
  transports: ['http'],
  token,
  expiresAt: new Date(Date.now() + 30_000).toISOString(),
  routeGeneration: 'generation-one',
});
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const tick = () => new Promise((r) => setTimeout(r, 5));
const row = (id: string, state = 'running') => ({
  id,
  name: id,
  state,
  image: 'img',
  createdAt: new Date().toISOString(),
});

/** A control API whose `/access` answers when the test says so. */
function api(state = 'running') {
  const gates: Array<ReturnType<typeof deferred>> = [];
  const log: string[] = [];
  const bodies: Array<Record<string, unknown>> = [];
  let accessStatus = 200;
  let accessBody: (id: string) => unknown = grant;
  const control = vi.fn<typeof fetch>(async (url, init) => {
    const path = new URL(String(url)).pathname;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    log.push(`${init?.method ?? 'GET'} ${path}`);
    if (path.endsWith('/access')) {
      const held = deferred();
      gates.push(held);
      open.push(held);
      await held.promise;
      if (accessStatus !== 200)
        return Response.json({ error: { code: 'x', message: 'x' } }, { status: accessStatus });
      return Response.json(accessBody(path.split('/')[3]!));
    }
    if (path.endsWith('/exec')) return Response.json(result);
    if (path === '/v1/briqs' && init?.method === 'POST') {
      bodies.push(body);
      return Response.json({ briqs: [row('bq_one', state)] });
    }
    return Response.json({ briq: row('bq_one', state) });
  });
  const regional = vi.fn<typeof fetch>(async () => Response.json(result));
  return {
    control,
    regional,
    gates,
    log,
    bodies,
    refuse: (status: number) => {
      accessStatus = status;
    },
    answerWith: (make: (id: string) => unknown) => {
      accessBody = make;
    },
    count: (suffix: string) => log.filter((l) => l.endsWith(suffix)).length,
  };
}
const input = { spec: { name: 'one', image: 'img' } } as never;
const client = (f: ReturnType<typeof api>, execution = {}) =>
  new Briq('k', {
    fetch: f.control,
    execution: { fetch: f.regional, access: 'background', ...execution },
  });
const defaultClient = (f: ReturnType<typeof api>, execution = {}) =>
  new Briq('k', { fetch: f.control, execution: { fetch: f.regional, ...execution } });
const lazyClient = (f: ReturnType<typeof api>, execution = {}) =>
  defaultClient(f, { access: 'lazy', ...execution });

describe('create without inline access', () => {
  it.each([{}, { access: 'lazy' as const }, { access: 'background' as const }])(
    'sends no access on create by default (%o)',
    async (execution) => {
      const f = api();
      await defaultClient(f, execution).run(input);
      expect(f.bodies[0]!.access).toBeUndefined();
    },
  );

  it('restores inline access with the option or BRIQ_SDK_ACCESS=inline, and fetches nothing in the background', async () => {
    const f = api();
    await client(f, { access: 'inline' }).run(input);
    expect(f.bodies[0]!.access).toBeDefined();
    vi.stubEnv('BRIQ_SDK_ACCESS', 'inline');
    await defaultClient(f).run(input);
    expect(f.bodies[1]!.access).toBeDefined();
    await tick();
    expect(f.count('/access')).toBe(0);
  });

  it('lets the option win over BRIQ_SDK_ACCESS, and ignores an unknown value of it', async () => {
    const f = api();
    vi.stubEnv('BRIQ_SDK_ACCESS', 'inline');
    await client(f, { access: 'background' }).run(input);
    expect(f.bodies[0]!.access).toBeUndefined();
    vi.stubEnv('BRIQ_SDK_ACCESS', 'nonsense');
    const g = api();
    const unknown = defaultClient(g);
    await unknown.run(input);
    expect(g.bodies[0]!.access).toBeUndefined();
    await unknown.exec('bq_one', ['true']);
    await tick();
    expect(g.count('/access')).toBe(0);
    await unknown.exec('bq_one', ['true']);
    await tick();
    expect(g.count('/access')).toBe(0);
  });

  it('reads lazy and background from BRIQ_SDK_ACCESS', async () => {
    const asked = async () => {
      const f = api();
      await defaultClient(f).run(input);
      await tick();
      return f.count('/access');
    };
    expect(await asked()).toBe(0);
    vi.stubEnv('BRIQ_SDK_ACCESS', 'background');
    expect(await asked()).toBe(1);
    vi.stubEnv('BRIQ_SDK_ACCESS', 'lazy');
    expect(await asked()).toBe(0);
  });

  it('rejects an unknown mode given as an option', () => {
    expect(() => new ExecutionRouter({ access: 'later' as never }, false)).toThrow(TypeError);
  });

  it('starts no background fetch for a create that asked for none', async () => {
    const f = api();
    await client(f).run(input, { access: false });
    await tick();
    expect(f.bodies[0]!.access).toBeUndefined();
    expect(f.count('/access')).toBe(0);
  });
});

describe('background access', () => {
  it('runs the first command through the API while /access is in flight, then goes regional', async () => {
    const f = api();
    const briq = client(f);
    await briq.run(input);
    await tick();
    expect(f.count('/access')).toBe(1);
    await expect(briq.exec('bq_one', ['true'])).resolves.toMatchObject({ stdout: 'done' });
    expect(f.regional).not.toHaveBeenCalled();
    expect(f.count('/v1/briqs/bq_one/exec')).toBe(1);
    expect(f.count('/access')).toBe(1);
    f.gates[0]!.resolve();
    await tick();
    await briq.exec('bq_one', ['true']);
    expect(f.regional).toHaveBeenCalledTimes(1);
    expect(f.count('/v1/briqs/bq_one/exec')).toBe(1);
  });

  it('does not fetch for a briq that is not running yet, and its first command goes through the API', async () => {
    const f = api('creating');
    const briq = client(f);
    await briq.run(input);
    await tick();
    expect(f.count('/access')).toBe(0);
    await briq.exec('bq_one', ['true']);
    expect(f.regional).not.toHaveBeenCalled();
    expect(f.count('/v1/briqs/bq_one/exec')).toBe(1);
    expect(f.count('/access')).toBe(1);
  });

  it.each([401, 403])('falls back to the API on %s from the regional origin', async (status) => {
    const f = api();
    f.regional.mockImplementation(async () => new Response('no', { status }));
    const briq = client(f);
    await briq.run(input);
    f.gates[0]!.resolve();
    await tick();
    await expect(briq.exec('bq_one', ['true'])).resolves.toMatchObject({ stdout: 'done' });
    expect(f.regional).toHaveBeenCalledTimes(1);
    expect(f.count('/v1/briqs/bq_one/exec')).toBe(1);
    await briq.exec('bq_one', ['true']);
    expect(f.regional).toHaveBeenCalledTimes(1);
    expect(f.count('/v1/briqs/bq_one/exec')).toBe(2);
  });

  it('keeps going through the API when /access fails, without asking again at once', async () => {
    const f = api();
    f.refuse(403);
    const briq = client(f);
    await briq.run(input);
    f.gates[0]!.resolve();
    await tick();
    await briq.exec('bq_one', ['true']);
    await briq.exec('bq_one', ['true']);
    expect(f.regional).not.toHaveBeenCalled();
    expect(f.count('/v1/briqs/bq_one/exec')).toBe(2);
    expect(f.count('/access')).toBe(1);
  });

  it('drops an invalid descriptor and keeps going through the API', async () => {
    const f = api();
    f.answerWith((id) => ({ ...grant(id), origin: 'http://commands.example' }));
    const briq = client(f);
    await briq.run(input);
    f.gates[0]!.resolve();
    await tick();
    await expect(briq.exec('bq_one', ['true'])).resolves.toMatchObject({ stdout: 'done' });
    expect(f.regional).not.toHaveBeenCalled();
    expect(f.count('/v1/briqs/bq_one/exec')).toBe(1);
  });

  it('sends every miss through the API and asks for the next grant in the background', async () => {
    const f = api();
    const briq = client(f, { maxCommands: 1 });
    await briq.run(input);
    f.gates[0]!.resolve();
    await tick();
    await briq.exec('bq_one', ['true']);
    expect(f.regional).toHaveBeenCalledTimes(1);
    await briq.exec('bq_one', ['true']);
    expect(f.regional).toHaveBeenCalledTimes(1);
    expect(f.count('/v1/briqs/bq_one/exec')).toBe(1);
    await tick();
    expect(f.count('/access')).toBe(2);
  });

  it('forgets a briq on destroy: its grant is dropped and a late answer is discarded', async () => {
    const f = api();
    const briq = client(f);
    await briq.run(input);
    await tick();
    await briq.destroy('bq_one');
    f.gates[0]!.resolve();
    await tick();
    await briq.exec('bq_one', ['true']);
    expect(f.regional).not.toHaveBeenCalled();
  });

  it('drops a stored grant on destroy', async () => {
    const f = api();
    const briq = client(f);
    await briq.run(input);
    f.gates[0]!.resolve();
    await tick();
    await briq.destroy('bq_one');
    await briq.exec('bq_one', ['true']);
    expect(f.regional).not.toHaveBeenCalled();
  });
});

describe('central access (the default)', () => {
  it('sends no access on create and makes no /access call over many commands', async () => {
    const f = api();
    const briq = defaultClient(f);
    await briq.run(input);
    for (let i = 0; i < 6; i++) await briq.exec('bq_one', ['true']);
    await tick();
    expect(f.bodies[0]!.access).toBeUndefined();
    expect(f.count('/access')).toBe(0);
    expect(f.count('/v1/briqs/bq_one/exec')).toBe(6);
    expect(f.regional).not.toHaveBeenCalled();
  });

  it('is what an unset or unknown BRIQ_SDK_ACCESS gives, and what the option and the variable can name', async () => {
    const asked = async (execution = {}) => {
      const f = api();
      const briq = defaultClient(f, execution);
      await briq.run(input);
      for (let i = 0; i < 3; i++) await briq.exec('bq_one', ['true']);
      await tick();
      return f.count('/access');
    };
    expect(await asked()).toBe(0);
    vi.stubEnv('BRIQ_SDK_ACCESS', 'nonsense');
    expect(await asked()).toBe(0);
    vi.stubEnv('BRIQ_SDK_ACCESS', 'central');
    expect(await asked()).toBe(0);
    vi.stubEnv('BRIQ_SDK_ACCESS', 'lazy');
    expect(await asked()).toBe(1);
    vi.stubEnv('BRIQ_SDK_ACCESS', 'background');
    expect(await asked()).toBe(1);
    vi.stubEnv('BRIQ_SDK_ACCESS', 'lazy');
    expect(await asked({ access: 'central' })).toBe(0);
  });

  it('keeps nothing to forget: destroy leaves later commands on the API', async () => {
    const f = api();
    const briq = defaultClient(f);
    await briq.run(input);
    await briq.exec('bq_one', ['true']);
    await briq.destroy('bq_one');
    await briq.exec('bq_one', ['true']);
    expect(f.count('/access')).toBe(0);
    expect(f.regional).not.toHaveBeenCalled();
  });

  it('native sandbox: a create and its commands never ask for access', async () => {
    const f = api();
    const original = f.control.getMockImplementation()!;
    f.control.mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === '/v1/briqs' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        f.bodies.push(body);
        return Response.json({
          briqs: [
            {
              ...body.spec,
              ...body,
              id: 'bq_one',
              teamId: 't',
              state: 'running',
              createdAt: new Date().toISOString(),
            },
          ],
        });
      }
      return original(url, init);
    });
    const provider = nativeSandbox({
      apiKey: 'k',
      baseUrl: 'https://api.test',
      fetch: f.control,
      eagerChecks: false,
      execution: { fetch: f.regional },
    });
    const created = await provider.create({ labels: {} });
    const command = {
      cmd: ['true'],
      cwd: '/workspace',
      env: {},
      timeoutMs: 2000,
      live: false,
      onChunk: () => {},
    };
    for (let i = 0; i < 4; i++) await provider.run(created.id, command);
    await tick();
    expect(f.bodies[0]!.access).toBeUndefined();
    expect(f.count('/access')).toBe(0);
    expect(f.regional).not.toHaveBeenCalled();
  });
});

describe('lazy access', () => {
  it('asks for no access for a briq that runs one command', async () => {
    const f = api();
    const briq = lazyClient(f);
    await briq.run(input);
    await briq.exec('bq_one', ['true']);
    await tick();
    await briq.destroy('bq_one');
    await tick();
    expect(f.count('/access')).toBe(0);
    expect(f.regional).not.toHaveBeenCalled();
    expect(f.count('/v1/briqs/bq_one/exec')).toBe(1);
  });

  it('fetches once, when the second command is sent, and the third goes regional', async () => {
    const f = api();
    const briq = lazyClient(f);
    await briq.run(input);
    await briq.exec('bq_one', ['true']);
    await tick();
    expect(f.count('/access')).toBe(0);
    await briq.exec('bq_one', ['true']);
    expect(f.count('/access')).toBe(1);
    expect(f.count('/v1/briqs/bq_one/exec')).toBe(2);
    expect(f.regional).not.toHaveBeenCalled();
    f.gates[0]!.resolve();
    await tick();
    await briq.exec('bq_one', ['true']);
    expect(f.regional).toHaveBeenCalledTimes(1);
    expect(f.count('/v1/briqs/bq_one/exec')).toBe(2);
    expect(f.count('/access')).toBe(1);
  });

  it('does not repeat the fetch while one is in flight', async () => {
    const f = api();
    const briq = lazyClient(f);
    await briq.run(input);
    for (let i = 0; i < 4; i++) await briq.exec('bq_one', ['true']);
    expect(f.count('/access')).toBe(1);
  });

  it('cancels the fetch of a destroyed briq and discards its late answer', async () => {
    const f = api();
    const briq = lazyClient(f);
    await briq.run(input);
    await briq.exec('bq_one', ['true']);
    await briq.exec('bq_one', ['true']);
    expect(f.count('/access')).toBe(1);
    await briq.destroy('bq_one');
    f.gates[0]!.resolve();
    await tick();
    await briq.exec('bq_one', ['true']);
    expect(f.regional).not.toHaveBeenCalled();
    expect(f.count('/access')).toBe(1);
  });

  it('counts commands again for a briq destroyed between two commands', async () => {
    const f = api();
    const briq = lazyClient(f);
    await briq.run(input);
    await briq.exec('bq_one', ['true']);
    await briq.destroy('bq_one');
    await briq.exec('bq_one', ['true']);
    await tick();
    expect(f.count('/access')).toBe(0);
  });

  it('starts one fetch when two first commands are sent together, and the third goes regional', async () => {
    const f = api();
    const briq = lazyClient(f);
    await briq.run(input);
    await Promise.all([briq.exec('bq_one', ['true']), briq.exec('bq_one', ['true'])]);
    expect(f.count('/v1/briqs/bq_one/exec')).toBe(2);
    expect(f.count('/access')).toBe(1);
    expect(f.regional).not.toHaveBeenCalled();
    f.gates[0]!.resolve();
    await tick();
    await briq.exec('bq_one', ['true']);
    expect(f.regional).toHaveBeenCalledTimes(1);
    expect(f.count('/access')).toBe(1);
  });

  it('never sends an expired or spent grant, goes through the API and fetches the next one', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const f = api();
      const briq = lazyClient(f);
      await briq.run(input);
      await briq.exec('bq_one', ['true']);
      await briq.exec('bq_one', ['true']);
      f.gates[0]!.resolve();
      await tick();
      vi.setSystemTime(Date.now() + 60_000);
      await briq.exec('bq_one', ['true']);
      expect(f.regional).not.toHaveBeenCalled();
      expect(f.count('/v1/briqs/bq_one/exec')).toBe(3);
      expect(f.count('/access')).toBe(2);
      f.gates[1]!.resolve();
      await tick();
      await briq.exec('bq_one', ['true']);
      expect(f.regional).toHaveBeenCalledTimes(1);
      await briq.exec('bq_one', ['true']);
      expect(f.regional).toHaveBeenCalledTimes(1);
      expect(f.count('/v1/briqs/bq_one/exec')).toBe(4);
      expect(f.count('/access')).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does nothing when asked to fetch at create', () => {
    const discover = vi.fn(async () => grant('bq_one'));
    new ExecutionRouter({ fetch: vi.fn(), access: 'lazy' }, false).fetchInBackground(
      'bq_one',
      discover,
    );
    expect(discover).not.toHaveBeenCalled();
  });

  it('keeps the tracked briqs bounded', async () => {
    const router = new ExecutionRouter({ fetch: vi.fn(), access: 'lazy' }, false);
    const discover = vi.fn(async () => {
      throw new Error('no');
    });
    for (let i = 0; i < 1100; i++) await router.access(`bq_${i}`, discover);
    expect(discover).not.toHaveBeenCalled();
    await router.access('bq_1099', discover);
    expect(discover).toHaveBeenCalledTimes(1);
  });

  it('native sandbox: create and the first command ask for nothing, the second starts the fetch', async () => {
    const f = api();
    const original = f.control.getMockImplementation()!;
    f.control.mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === '/v1/briqs' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        f.bodies.push(body);
        return Response.json({
          briqs: [
            {
              ...body.spec,
              ...body,
              id: 'bq_one',
              teamId: 't',
              state: 'running',
              createdAt: new Date().toISOString(),
            },
          ],
        });
      }
      return original(url, init);
    });
    const provider = nativeSandbox({
      apiKey: 'k',
      baseUrl: 'https://api.test',
      fetch: f.control,
      eagerChecks: false,
      execution: { fetch: f.regional, access: 'lazy' },
    });
    const created = await provider.create({ labels: {} });
    const command = {
      cmd: ['true'],
      cwd: '/workspace',
      env: {},
      timeoutMs: 2000,
      live: false,
      onChunk: () => {},
    };
    await provider.run(created.id, command);
    await tick();
    expect(f.count('/access')).toBe(0);
    await provider.run(created.id, command);
    expect(f.count('/access')).toBe(1);
    expect(f.regional).not.toHaveBeenCalled();
    f.gates[0]!.resolve();
    await tick();
    await provider.run(created.id, command);
    expect(f.regional).toHaveBeenCalledTimes(1);
  });
});

describe('the process-wide gate', () => {
  const router = () => new ExecutionRouter({ fetch: vi.fn(), access: 'background' }, false);

  it('keeps at most 8 background /access calls in flight across routers, and drains the queue', async () => {
    const gates: Array<ReturnType<typeof deferred>> = [];
    let active = 0;
    let high = 0;
    const done: string[] = [];
    const discover = (id: string) => async () => {
      active++;
      high = Math.max(high, active);
      const held = deferred();
      gates.push(held);
      await held.promise;
      active--;
      done.push(id);
      return grant(id);
    };
    const routers = Array.from({ length: 5 }, router);
    for (let i = 0; i < 20; i++) routers[i % 5]!.fetchInBackground(`bq_${i}`, discover(`bq_${i}`));
    await tick();
    expect(active).toBe(8);
    while (done.length < 20) {
      for (const g of gates) g.resolve();
      gates.length = 0;
      await tick();
    }
    expect(high).toBe(8);
    expect(active).toBe(0);
  });

  it('starts the queued fetches in order', async () => {
    const started: string[] = [];
    const gates: Array<ReturnType<typeof deferred>> = [];
    const target = router();
    for (let i = 0; i < 12; i++)
      target.fetchInBackground(`bq_o${i}`, async () => {
        started.push(`bq_o${i}`);
        const held = deferred();
        gates.push(held);
        await held.promise;
        return grant(`bq_o${i}`);
      });
    await tick();
    for (let round = 0; round < 3; round++) {
      for (const g of gates.splice(0)) g.resolve();
      await tick();
    }
    expect(started).toEqual(Array.from({ length: 12 }, (_, i) => `bq_o${i}`));
  });

  it('keeps the bound and gives every fetch its turn when discovery fails or answers something invalid', async () => {
    let active = 0;
    let high = 0;
    let ran = 0;
    const target = router();
    for (let i = 0; i < 20; i++)
      target.fetchInBackground(`bq_f${i}`, async () => {
        ran++;
        active++;
        high = Math.max(high, active);
        await tick();
        active--;
        if (i % 2) throw new Error('boom');
        return { version: 2 };
      });
    for (let i = 0; i < 12 && ran < 20; i++) await tick();
    await tick();
    expect(ran).toBe(20);
    expect(high).toBeLessThanOrEqual(8);
    expect(active).toBe(0);
  });

  it('drops a queued fetch on forget without calling discovery', async () => {
    const target = router();
    const held: Array<ReturnType<typeof deferred>> = [];
    const hold = (id: string) => async () => {
      const gate = deferred();
      held.push(gate);
      await gate.promise;
      return grant(id);
    };
    for (let i = 0; i < 8; i++) target.fetchInBackground(`bq_h${i}`, hold(`bq_h${i}`));
    const skipped = vi.fn(async () => grant('bq_late'));
    target.fetchInBackground('bq_late', skipped);
    target.forget('bq_late');
    await tick();
    expect(held).toHaveLength(8);
    for (const gate of held) gate.resolve();
    await tick();
    await tick();
    expect(skipped).not.toHaveBeenCalled();
  });

  it('never rejects, however discovery fails or answers', async () => {
    const target = router();
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onRejection);
    target.fetchInBackground('bq_throws', async () => {
      throw new Error('boom');
    });
    target.fetchInBackground('bq_invalid', async () => ({ version: 2 }));
    await tick();
    await tick();
    process.off('unhandledRejection', onRejection);
    expect(rejections).toEqual([]);
    await expect(target.access('bq_invalid', async () => ({ version: 2 }))).resolves.toBeNull();
  });
});

describe('a busy refusal', () => {
  const busy = () => new BriqApiError(503, 'provider_error', 'busy');
  afterEach(() => vi.useRealTimers());

  it('is asked again, then left alone for seconds', async () => {
    vi.useFakeTimers();
    const target = new ExecutionRouter({ fetch: vi.fn(), access: 'background' }, false);
    const discover = vi.fn(async () => {
      throw busy();
    });
    target.fetchInBackground('bq_busy', discover);
    await vi.advanceTimersByTimeAsync(250);
    await vi.advanceTimersByTimeAsync(1000);
    expect(discover).toHaveBeenCalledTimes(3);
    expect(await target.access('bq_busy', discover)).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(discover).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await target.access('bq_busy', discover)).toBeNull();
    await vi.advanceTimersByTimeAsync(250);
    expect(discover.mock.calls.length).toBeGreaterThan(3);
  });

  it('that clears gives the briq its access', async () => {
    vi.useFakeTimers();
    const target = new ExecutionRouter({ fetch: vi.fn(), access: 'background' }, false);
    const discover = vi
      .fn()
      .mockRejectedValueOnce(busy())
      .mockRejectedValueOnce(busy())
      .mockResolvedValueOnce(grant('bq_busy'));
    target.fetchInBackground('bq_busy', discover);
    await vi.advanceTimersByTimeAsync(250);
    await vi.advanceTimersByTimeAsync(1000);
    expect(discover).toHaveBeenCalledTimes(3);
    expect(await target.access('bq_busy', discover)).toMatchObject({ token: 'token-bq_busy' });
  });
});

describe('native sandbox', () => {
  function native(execution: object = { access: 'background' }, eagerChecks = false) {
    const f = api();
    const original = f.control.getMockImplementation()!;
    let created: Record<string, unknown> | undefined;
    f.control.mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === '/v1/briqs' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        f.bodies.push(body);
        f.log.push('POST /v1/briqs');
        created = {
          ...body.spec,
          ...body,
          id: 'bq_one',
          teamId: 't',
          state: 'running',
          createdAt: new Date().toISOString(),
        };
        return Response.json({ briqs: [created] });
      }
      if (init?.method === 'DELETE') {
        f.log.push(`DELETE ${path}`);
        return Response.json({ briq: row('bq_one', 'destroyed') });
      }
      if (path === '/v1/briqs/bq_one' && created) return Response.json({ briq: created });
      return original(url, init);
    });
    const provider = nativeSandbox({
      apiKey: 'k',
      baseUrl: 'https://api.test',
      fetch: f.control,
      eagerChecks,
      execution: { fetch: f.regional, ...execution },
    });
    return { f, provider };
  }
  const command = {
    cmd: ['true'],
    cwd: '/workspace',
    env: {},
    timeoutMs: 2000,
    live: false,
    onChunk: () => {},
  };

  it('inline still sends access on create', async () => {
    const { f, provider } = native({ access: 'inline' });
    await provider.create({ labels: {} });
    expect(f.bodies[0]!.access).toBeDefined();
  });

  it('background: create has no access, the first command goes through the API, the second regional', async () => {
    const { f, provider } = native();
    const created = await provider.create({ labels: {} });
    expect(f.bodies[0]!.access).toBeUndefined();
    await tick();
    expect(f.count('/access')).toBe(1);
    await provider.run(created.id, command);
    expect(f.regional).not.toHaveBeenCalled();
    expect(f.count('/access')).toBe(1);
    f.gates[0]!.resolve();
    await tick();
    await provider.run(created.id, command);
    expect(f.regional).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403])('falls back to the API on %s from the regional origin', async (status) => {
    const { f, provider } = native();
    f.regional.mockImplementation(async () => new Response('no', { status }));
    const created = await provider.create({ labels: {} });
    f.gates[0]!.resolve();
    await tick();
    await provider.run(created.id, command);
    expect(f.regional).toHaveBeenCalledTimes(1);
    expect(f.count('/v1/briqs/bq_one/exec')).toBe(1);
  });

  it('destroy drops a grant that is still on its way', async () => {
    const { f, provider } = native();
    const created = await provider.create({ labels: {} });
    await tick();
    const destroyed = provider.destroy(created.id);
    f.gates[0]!.resolve();
    await destroyed;
    await tick();
    await provider.connect(created.id);
    await provider.run(created.id, command);
    expect(f.regional).not.toHaveBeenCalled();
    expect(f.count('/v1/briqs/bq_one/exec')).toBe(1);
  });

  it('forgets the grant of a create that failed its readiness check and was cleaned up', async () => {
    const { f, provider } = native({ access: 'background' }, true);
    const base = f.control.getMockImplementation()!;
    f.control.mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === '/v1/quota')
        return Response.json({
          team: { id: 't' },
          features: { briqLabels: true },
          availableSizes: ['small'],
          costLine: 'c',
        });
      if (path.endsWith('/exec') && f.log.filter((l) => l.endsWith('/exec')).length === 0) {
        f.log.push('POST /exec');
        return Response.json({ ...result, exitCode: 1 });
      }
      return base(url, init);
    });
    await expect(provider.create({ labels: {} })).rejects.toBeDefined();
    expect(f.gates).toHaveLength(1);
    f.gates[0]!.resolve();
    await tick();
    await provider.connect('bq_one');
    await provider.run('bq_one', command);
    expect(f.regional).not.toHaveBeenCalled();
  });
});
