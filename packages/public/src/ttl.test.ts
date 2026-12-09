import { describe, expect, it } from 'vitest';
import { BriqSpec } from './briq.js';
import { MAX_TTL_MINUTES, MIN_TTL_MINUTES, Ttl, ttlMinutes } from './ttl.js';

describe('Ttl', () => {
  it('reads one number and one unit', () => {
    expect(ttlMinutes('30m')).toBe(30);
    expect(ttlMinutes('2h')).toBe(120);
    expect(ttlMinutes('30d')).toBe(MAX_TTL_MINUTES);
    expect(ttlMinutes('never')).toBeUndefined();
    expect(ttlMinutes('1.5h')).toBeUndefined();
  });

  it('accepts the bounds and refuses what is outside them', () => {
    expect(Ttl.safeParse(`${MIN_TTL_MINUTES}m`).success).toBe(true);
    expect(Ttl.safeParse('30d').success).toBe(true);
    expect(Ttl.safeParse('4m').error?.issues[0]?.message).toContain('at least "5m"');
    expect(Ttl.safeParse('31d').error?.issues[0]?.message).toContain('at most "30d"');
    expect(Ttl.safeParse('721h').error?.issues[0]?.message).toContain('at most "30d"');
  });

  it('refuses never, a bare number and other shapes with the string to send', () => {
    expect(Ttl.safeParse('never').error?.issues[0]?.message).toContain('ttl must be a number');
    expect(Ttl.safeParse('2').error?.issues[0]?.message).toContain('ttl must be a number');
    expect(Ttl.safeParse(120).error?.issues[0]?.message).toContain('pass "120m"');
  });
});

describe('BriqSpec ttl and restart', () => {
  const base = { name: 'job', image: 'alpine:3' };

  it('both are optional: a spec without them is what it was', () => {
    const spec = BriqSpec.parse(base);
    expect(spec.ttl).toBeUndefined();
    expect(spec.restart).toBeUndefined();
  });

  it('takes a ttl and a restart policy', () => {
    expect(BriqSpec.parse({ ...base, ttl: '2h', restart: 'never' })).toMatchObject({
      ttl: '2h',
      restart: 'never',
    });
    expect(BriqSpec.parse({ ...base, restart: 'on-failure' }).restart).toBe('on-failure');
  });

  it('refuses another restart policy', () => {
    expect(BriqSpec.safeParse({ ...base, restart: 'always' }).success).toBe(false);
    expect(BriqSpec.safeParse({ ...base, restart: 'no' }).success).toBe(false);
  });
});
