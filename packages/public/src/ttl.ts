import { z } from 'zod';
import { sleepMinutes } from './sleep.js';

/**
 * A briq's maximum lifetime: it is destroyed this long after it was created, whatever its state
 * (running, asleep, stopped or in error). Written like `sleep`: one number and one unit, `"30m"`,
 * `"2h"`, `"7d"`. Unlike `sleep`, there is no `"never"`: leave `ttl` out for a briq that lives
 * until it is destroyed.
 */

/** Shorter lifetimes are over before the briq has started. */
export const MIN_TTL_MINUTES = 5;
/** The longest lifetime: thirty days. */
export const MAX_TTL_MINUTES = 43_200;

const PATTERN = /^[1-9][0-9]{0,4}[mhd]$/;
const FORMAT = '"30m", "2h" or "7d"';
export const TTL_SHAPE_MESSAGE = `ttl must be a number and a unit (m, h or d): ${FORMAT}`;

/** `"90m"` → 90. Undefined when `ttl` is not a ttl value at all. */
export function ttlMinutes(ttl: string): number | undefined {
  if (!PATTERN.test(ttl)) return undefined;
  return sleepMinutes(ttl) ?? undefined;
}

export const Ttl = z
  .string({
    errorMap: (issue, ctx) =>
      issue.code === 'invalid_type'
        ? {
            message:
              typeof ctx.data === 'number'
                ? `ttl must be a string: ${FORMAT}. You sent ${ctx.data}, a number. For ${ctx.data} minutes, pass "${ctx.data}m"`
                : `ttl must be a string: ${FORMAT}`,
          }
        : { message: ctx.defaultError },
  })
  .regex(PATTERN, TTL_SHAPE_MESSAGE)
  .superRefine((v, ctx) => {
    const minutes = ttlMinutes(v);
    if (minutes === undefined) return;
    if (minutes < MIN_TTL_MINUTES)
      ctx.addIssue({ code: 'custom', message: `ttl is at least "${MIN_TTL_MINUTES}m"` });
    if (minutes > MAX_TTL_MINUTES)
      ctx.addIssue({ code: 'custom', message: 'ttl is at most "30d"' });
  })
  .describe(
    `Maximum lifetime: the briq is destroyed this long after it was created, whatever its state (running, asleep, stopped, error), and its volume is never published. A string: ${FORMAT}, from "${MIN_TTL_MINUTES}m" to "30d". Not copied by a fork. Without it, the briq lives until destroyed`,
  );
export type Ttl = z.infer<typeof Ttl>;
