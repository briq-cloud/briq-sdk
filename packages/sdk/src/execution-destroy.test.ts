import { afterEach, describe, expect, it, vi } from 'vitest';
import { BriqApiError } from './errors.js';
import { ExecutionRouter } from './execution.js';
import { Briq } from './index.js';

afterEach(() => vi.useRealTimers());

const refused = () => new BriqApiError(503, 'provider_error', 'protection_conflict');

function stalled() {
  let refuse!: () => void;
  const discover = vi.fn(
    () =>
      new Promise<unknown>((_, reject) => {
        refuse = () => reject(refused());
      }),
  );
  return { discover, refuse: () => refuse() };
}

describe('a briq destroyed while its access is being fetched', () => {
  it('is not asked for access again after forget, when the in-flight call is refused', async () => {
    vi.useFakeTimers();
    const target = new ExecutionRouter({ fetch: vi.fn(), access: 'background' }, false);
    const { discover, refuse } = stalled();
    target.fetchInBackground('bq_gone', discover);
    await vi.advanceTimersByTimeAsync(0);
    expect(discover).toHaveBeenCalledTimes(1);
    target.forget('bq_gone');
    refuse();
    await vi.advanceTimersByTimeAsync(2000);
    expect(discover).toHaveBeenCalledTimes(1);
  });

  it('is not asked again when forgotten while the retry waits', async () => {
    vi.useFakeTimers();
    const target = new ExecutionRouter({ fetch: vi.fn(), access: 'background' }, false);
    const discover = vi.fn(async () => {
      throw refused();
    });
    target.fetchInBackground('bq_gone', discover);
    await vi.advanceTimersByTimeAsync(0);
    expect(discover).toHaveBeenCalledTimes(1);
    target.forget('bq_gone');
    await vi.advanceTimersByTimeAsync(2000);
    expect(discover).toHaveBeenCalledTimes(1);
  });

  it('sets no holdoff for a briq that is gone', async () => {
    vi.useFakeTimers();
    const target = new ExecutionRouter({ fetch: vi.fn(), access: 'background' }, false);
    let refuse!: () => void;
    const first = new Promise<void>((resolve) => {
      refuse = resolve;
    });
    const discover = vi.fn(async () => {
      await first;
      throw refused();
    });
    target.fetchInBackground('bq_gone', discover);
    await vi.advanceTimersByTimeAsync(0);
    target.forget('bq_gone');
    refuse();
    await vi.advanceTimersByTimeAsync(5000);
    const next = vi.fn(async () => {
      throw refused();
    });
    await target.access('bq_gone', next);
    await vi.advanceTimersByTimeAsync(0);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('aborts the call still in flight', async () => {
    const target = new ExecutionRouter({ fetch: vi.fn(), access: 'background' }, false);
    let seen: AbortSignal | undefined;
    target.fetchInBackground('bq_gone', async (_max, signal) => {
      seen = signal;
      await new Promise(() => {});
    });
    await vi.waitFor(() => expect(seen).toBeDefined());
    expect(seen!.aborted).toBe(false);
    target.forget('bq_gone');
    expect(seen!.aborted).toBe(true);
  });

  it('still retries a briq that is not destroyed', async () => {
    vi.useFakeTimers();
    const target = new ExecutionRouter({ fetch: vi.fn(), access: 'background' }, false);
    const discover = vi.fn(async () => {
      throw refused();
    });
    target.fetchInBackground('bq_live', discover);
    await vi.advanceTimersByTimeAsync(2000);
    expect(discover).toHaveBeenCalledTimes(3);
  });

  it('aborts the access request of Briq.destroy', async () => {
    let signal: AbortSignal | null | undefined;
    const row = { id: 'bq_one', name: 'one', state: 'running', image: 'img' };
    const control = vi.fn<typeof fetch>(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/access')) {
        signal = init?.signal;
        return new Promise<Response>(() => {});
      }
      return Response.json(path === '/v1/briqs' ? { briqs: [row] } : { briq: row });
    });
    const briq = new Briq('k', {
      fetch: control,
      execution: { fetch: vi.fn(), access: 'background' },
    });
    await briq.run({ spec: { name: 'one', image: 'img' } } as never);
    await vi.waitFor(() => expect(signal).toBeDefined());
    expect(signal!.aborted).toBe(false);
    await briq.destroy('bq_one');
    expect(signal!.aborted).toBe(true);
  });
});
