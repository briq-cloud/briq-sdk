import { expect, it } from 'vitest';
import { BriqSpec, Command, MAX_CMD, MAX_CMD_ARG } from './briq.js';

const refusal = (cmd: unknown) => {
  const parsed = Command.safeParse(cmd);
  if (parsed.success) throw new Error('accepted');
  return { path: parsed.error.issues[0]?.path, message: parsed.error.issues[0]?.message };
};

it('takes a script of tens of kilobytes, as a string or as the last argument', () => {
  const script = `#!/bin/sh\n${'echo step\n'.repeat(4_000)}`;
  expect(script.length).toBeGreaterThan(32_000);
  expect(Command.safeParse(script).success).toBe(true);
  expect(Command.safeParse(['sh', '-c', script]).success).toBe(true);
  expect(Command.safeParse(['sh', '-c', 'x'.repeat(MAX_CMD_ARG)]).success).toBe(true);
});

it('names the length and the limit of an argument that is too long', () => {
  expect(refusal(['sh', '-c', 'x'.repeat(MAX_CMD_ARG + 1)])).toEqual({
    path: [2],
    message:
      'too long: 65,537 characters; the limit is 65,536. For a longer script, put it in a file (files) and run the file with cmd',
  });
  expect(refusal('x'.repeat(MAX_CMD_ARG + 1)).message).toContain('65,537 characters');
});

it('bounds the arguments in all, at what 64 arguments of 8,192 characters always made', () => {
  const arg = 'x'.repeat(MAX_CMD_ARG);
  expect(Command.safeParse(Array(8).fill(arg)).success).toBe(true);
  expect(Command.safeParse(Array(64).fill('y'.repeat(8_192))).success).toBe(true);
  expect(refusal(Array(9).fill(arg)).message).toContain(
    '589,824 characters in all; the limit is 524,288',
  );
  expect(MAX_CMD).toBe(524_288);
});

it('refuses a NUL, which no process could be started with', () => {
  expect(refusal(['sh', '-c', 'echo\0']).message).toBe('a command cannot contain NUL');
});

it('bounds one argument by the bytes execve takes, not the characters', () => {
  expect(Command.safeParse(['sh', '-c', '€'.repeat(43_000)]).success).toBe(true);
  expect(refusal(['sh', '-c', '€'.repeat(50_000)]).message).toContain(
    '150,000 bytes encoded in UTF-8; the limit is 131,071',
  );
});

it('keeps the entrypoint and the healthcheck at 8,192 characters, with the same message', () => {
  const long = 'x'.repeat(8_193);
  const spec = { name: 'box', image: 'redis:7' };
  expect(BriqSpec.safeParse({ ...spec, entrypoint: ['x'.repeat(8_192)] }).success).toBe(true);
  const refused = BriqSpec.safeParse({ ...spec, entrypoint: [long] });
  expect(refused.success ? '' : refused.error.issues[0]?.message).toBe(
    'too long: 8,193 characters; the limit is 8,192',
  );
  expect(BriqSpec.safeParse({ ...spec, healthcheck: { cmd: [long] } }).success).toBe(false);
});

it('leaves an empty command and a wrong type to zod', () => {
  expect(Command.safeParse('').success).toBe(false);
  expect(Command.safeParse(7).success).toBe(false);
});
