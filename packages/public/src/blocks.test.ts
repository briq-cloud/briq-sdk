import { describe, expect, it } from 'vitest';
import { BLOCK_REASONS, BLOCK_REASON_LABELS, blockedMessage, suspendedMessage } from './blocks.js';

describe('block reasons', () => {
  it('has a short label for every reason', () => {
    expect(BLOCK_REASON_LABELS).toEqual({
      multiple_personal_teams: 'Multiple accounts',
      crypto_mining: 'Crypto mining',
      free_tier_abuse: 'Free tier abuse',
      resource_abuse: 'Resource abuse',
      terms_violation: 'Terms violation',
      network_flood: 'Network flood',
      network_scan: 'Network scan',
      other: 'Other',
    });
    expect(Object.keys(BLOCK_REASON_LABELS)).toEqual([...BLOCK_REASONS]);
  });
});

describe('suspendedMessage', () => {
  it('uses the enum-derived reason sentence', () => {
    expect(suspendedMessage('network_flood', 'hello@briq.cloud')).toBe(
      'Your team has been suspended: Network flood. Contact us at hello@briq.cloud.',
    );
    expect(suspendedMessage('other', 'hello@briq.cloud')).toBe(
      'Your team has been suspended. Contact us at hello@briq.cloud.',
    );
  });
});

describe('blockedMessage', () => {
  it('names the label and the contact address', () => {
    expect(blockedMessage('crypto_mining', 'hello@briq.cloud')).toBe(
      'Your team has been blocked: Crypto mining. Contact us at hello@briq.cloud if you think this is an error.',
    );
    expect(blockedMessage('multiple_personal_teams', 'hello@briq.cloud')).toBe(
      'Your team has been blocked: Multiple accounts. Contact us at hello@briq.cloud if you think this is an error.',
    );
  });

  it('names no reason for other', () => {
    expect(blockedMessage('other', 'hello@briq.cloud')).toBe(
      'Your team has been blocked. Contact us at hello@briq.cloud if you think this is an error.',
    );
  });
});
