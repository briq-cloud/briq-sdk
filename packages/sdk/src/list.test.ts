import { formatMoney } from '@briq/public';
import { describe, expect, it } from 'vitest';
import { Briq } from './index.js';

const rows = (from: number, n: number, cents: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: `bq_${from + i}`,
    costCentsSoFar: cents,
    sleepsAt: from + i === 700 ? '2027-01-01T18:42:00.000Z' : null,
  }));

/** An API that answers 500 briqs at a time, as the real one does. */
function client(total: number, cents = 1) {
  const calls: string[] = [];
  const c = new Briq('k', {
    baseUrl: 'http://api.test',
    fetch: async (input) => {
      const url = new URL(String(input));
      calls.push(url.search);
      const at = Number(url.searchParams.get('cursor') ?? 0);
      const limit = Number(url.searchParams.get('limit') ?? 500);
      const end = Math.min(total, at + limit);
      return new Response(
        JSON.stringify({
          briqs: rows(at, end - at, cents),
          costLine: 'of one answer',
          ...(end < total ? { nextCursor: String(end) } : {}),
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    },
  });
  return { c, calls };
}

describe('list', () => {
  it('follows the cursor to the end, with the same filters, and adds the cost up', async () => {
    const { c, calls } = client(1201);
    const r = await c.list({ all: true, stack: 'ci' });
    expect(r.briqs).toHaveLength(1201);
    expect(new Set(r.briqs.map((b) => b.id)).size).toBe(1201);
    expect(r.nextCursor).toBeUndefined();
    expect(r.costLine).toBe('cost so far €12.01 · sleeps at 18:42 UTC unless used');
    expect(calls).toEqual([
      '?stack=ci&all=true',
      '?stack=ci&all=true&cursor=500',
      '?stack=ci&all=true&cursor=1000',
    ]);
  });

  it("keeps the API's answer when one holds everything", async () => {
    const { c, calls } = client(3);
    expect((await c.list()).costLine).toBe('of one answer');
    expect(calls).toEqual(['']);
  });

  it('answers one page when a limit or a cursor is given', async () => {
    const { c, calls } = client(1201);
    const first = await c.list({ limit: 500 });
    expect(first.briqs).toHaveLength(500);
    expect(first.nextCursor).toBe('500');
    expect((await c.list({ cursor: '1000' })).briqs).toHaveLength(201);
    expect(calls).toHaveLength(2);
  });

  it('writes amounts as the API does', async () => {
    for (const cents of [0.000278, 0.01, 0.6, 1.234, 99, 123456.7]) {
      const { c } = client(501, cents / 501);
      const total = rows(0, 501, cents / 501).reduce((a, b) => a + b.costCentsSoFar, 0);
      expect((await c.list()).costLine).toBe(`cost so far ${formatMoney(total)}`);
    }
  });
});
