import { describe, expect, it } from 'vitest';
import {
  BriqSpec,
  TeamVolume,
  TeamVolumeUpdate,
  VolumeAttachment,
  VolumeSpec,
  VolumeSpecIn,
} from './briq.js';

const base = { name: 'app', image: 'alpine' };

describe('named volume schemas', () => {
  it('accepts a named source and publishing', () => {
    const spec = BriqSpec.parse({
      ...base,
      volume: { mount: '/work', gb: 50, from: 'deps-linux-x64', publish: true },
    });
    expect(spec.volume).toMatchObject({ from: 'deps-linux-x64', publish: true, gb: 50 });
  });

  it('describes the public volume fields', () => {
    let shape: { from: { description?: string }; publish: { description?: string } };
    let unwrapped: unknown = VolumeSpec;
    for (;;) {
      const candidate = unwrapped as {
        shape?: typeof shape;
        innerType?: () => unknown;
      };
      if (candidate.shape) {
        shape = candidate.shape;
        break;
      }
      unwrapped = candidate.innerType?.();
    }
    expect(shape.from.description).toContain('deps-linux-x64');
    expect(shape.publish.description).toContain('clean stop');
  });

  it('checks the name of a volume where a caller sends it, not where one is read back', () => {
    const volume = { mount: '/work', from: 'Old/Name_1' };
    expect(BriqSpec.parse({ ...base, volume }).volume?.from).toBe('Old/Name_1');
    expect(VolumeSpec.safeParse(volume).success).toBe(true);
    const refused = VolumeSpecIn.safeParse(volume);
    expect(refused.success).toBe(false);
    expect(JSON.stringify(refused.error?.issues)).toContain(
      'must be lowercase letters, digits, and single dots or dashes between them',
    );
    expect(VolumeSpecIn.safeParse({ mount: '/work', from: 'deps.v2-x64' }).success).toBe(true);
  });

  it('requires a source to publish', () => {
    expect(BriqSpec.safeParse({ ...base, volume: { mount: '/work', publish: true } }).success).toBe(
      false,
    );
  });

  it('keeps sign-in volumes out of volume restore and publish', () => {
    expect(
      BriqSpec.safeParse({
        ...base,
        volume: { mount: '/work', copy: 'never', from: 'sign-in-data' },
      }).success,
    ).toBe(false);
  });

  it('validates the volume and attachment shapes', () => {
    expect(
      TeamVolume.parse({
        id: 'vol_1',
        name: 'deps-app',
        gb: 50,
        region: 'eu',
        generation: 2,
        state: 'live',
        idleDays: 7,
        lastUsedAt: new Date().toISOString(),
        expiresAt: null,
        briqs: [],
        publishedBy: 'bq_1',
        publishedAt: null,
      }).generation,
    ).toBe(2);
    expect(
      VolumeAttachment.parse({
        volume: 'vol_1',
        name: 'deps-app',
        generation: null,
        restored: false,
        reason: 'new',
      }).reason,
    ).toBe('new');
  });

  it("keeps a volume's idle limit within 1 to 30 days", () => {
    expect(TeamVolumeUpdate.parse({ idleDays: 30 })).toEqual({ idleDays: 30 });
    for (const idleDays of [0, 31, 2.5])
      expect(TeamVolumeUpdate.safeParse({ idleDays }).success).toBe(false);
    expect(TeamVolumeUpdate.safeParse({ idleDays: 3, gb: 9 }).success).toBe(false);
  });

  it('never carries the host in the team view', () => {
    expect(Object.keys(TeamVolume.shape)).not.toEqual(
      expect.arrayContaining(['providerRef', 'headGeneration', 'host']),
    );
  });
});
