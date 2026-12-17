import { z } from 'zod';
import { EgressPolicy } from './egress.js';
import { refsIn } from './refs.js';
import { Size } from './sizes.js';
import { Sleep } from './sleep.js';
import { Ttl } from './ttl.js';

/**
 * DNS-safe name: lowercase, digits, single dashes between runs, 1-32 chars. At most 32, so a
 * briq name and a short suffix fit one hostname label.
 */
export const DnsName = z
  .string()
  .min(1)
  .max(32)
  .regex(
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
    'must be lowercase letters, digits and single dashes between them',
  );

/**
 * A team volume name: lowercase letters and digits in runs joined by single dots or dashes, 1-63
 * chars. No slash, underscore or space, so a name never looks like a `vol_…` id.
 */
export const VolumeName = z
  .string()
  .min(1)
  .max(63)
  .regex(
    /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/,
    'must be lowercase letters, digits, and single dots or dashes between them',
  );

export const ImageRef = z
  .string()
  .min(3)
  .max(255)
  .regex(
    /^[a-z0-9][a-z0-9._\/-]*(?::[\w.-]+)?(?:@sha256:[a-f0-9]{64})?$/,
    'invalid OCI image reference',
  );

/**
 * `creating`, `stopping`, `starting` and `destroying` are on their way to `running`, `stopped`,
 * `running` and `destroyed`. Asking for the same move again while one is in flight waits for it
 * instead of starting a second one. `sleeping`: stopped after its `sleep` without use, and woken by
 * the next use; `stopped` waits for `briq_start`. `resizing`: getting another size or a bigger
 * volume, then back to `running` (restarted for a new size) or to where it was stopped. `moving`: going
 * into another stack or out of it, then back where it was (restarted when it joins a stack that
 * already has briqs).
 */
export const BriqState = z.enum([
  'creating',
  'running',
  'stopping',
  'stopped',
  'sleeping',
  'starting',
  'resizing',
  'moving',
  'destroying',
  'destroyed',
  'error',
]);
export type BriqState = z.infer<typeof BriqState>;

/**
 * Why a briq is stopped. `idle` and `provider` are stops nobody asked for that changed nothing
 * about the briq: it is asleep, and the next call or visit wakes it. `cap` and `credits` are
 * limits: the briq sleeps again once the limit has cleared (the next UTC day for a key's spend
 * cap, a top-up for credits). `user` is someone's `briq_stop`. `exited` is the briq's own process
 * ending (a crash, a command that ran to completion): starting it again would only repeat that,
 * so it stays stopped until someone fixes the cause and calls start.
 */
export const StopReason = z.enum([
  'idle',
  'cap',
  'credits',
  'user',
  'provider',
  'exited',
  'blocked',
  'abuse_suspended',
]);
export type StopReason = z.infer<typeof StopReason>;
/**
 * The last time a briq's main process ended on its own: not stopped by briq, but exited or killed.
 * The provider restarts a failing process a few times before giving up, so a briq can be running
 * and still have one of these from a moment ago.
 */
export const ProcessExit = z.object({
  /** The exit status; 128 + n for a process killed by signal n. */
  code: z.number().int(),
  /** Killed for using more memory than its size has. */
  oomKilled: z.boolean(),
  at: z.string().datetime(),
});
export type ProcessExit = z.infer<typeof ProcessExit>;

/**
 * An environment variable name, as images use them: `PGDATA`, `http_proxy`, `discovery.type`.
 * Never `=`, a space or a control character, which a container runtime would read as something
 * else or refuse halfway through a create.
 */
export const EnvName = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z_][A-Za-z0-9_.-]*$/, 'must be a variable name: letters, digits, _ . -');

/** Bounds on what a spec may carry: it is returned with the briq in every list. */
export const MAX_ENV_VALUE = 32_768;
const MAX_ENV_VARS = 100;
const MAX_ARGS = 64;
const MAX_ARG = 8_192;

/**
 * What a command (`spec.cmd`) may carry, in characters: one argument, and all of them (the most
 * the 64 arguments of 8,192 characters a stored spec could have, so none is refused again).
 */
export const MAX_CMD_ARG = 64 * 1024;
export const MAX_CMD = 64 * 8_192;
/** What `execve` takes in one argument, in bytes: a command's characters may need up to 3 each. */
const MAX_EXEC_ARG_BYTES = 128 * 1024 - 1;

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;
const grouped = (n: number) => n.toLocaleString('en-US');
const SCRIPT_HINT = '. For a longer script, put it in a file (files) and run the file with cmd';

/** A string of at most `max` characters; a longer one is refused with its length and the limit. */
const text = (max: number, hint = '') =>
  z.string({
    errorMap: (issue, ctx) =>
      issue.code === 'too_big' && typeof ctx.data === 'string'
        ? {
            message: `too long: ${grouped(ctx.data.length)} characters; the limit is ${grouped(max)}${hint}`,
          }
        : { message: ctx.defaultError },
  });

const Argv = z.array(text(MAX_ARG).max(MAX_ARG)).max(MAX_ARGS);
const cmdText = (min: number) =>
  text(MAX_CMD_ARG, SCRIPT_HINT)
    .min(min)
    .max(MAX_CMD_ARG)
    .refine(
      (a) => utf8Bytes(a) <= MAX_EXEC_ARG_BYTES,
      (a) => ({
        message: `too long: ${grouped(utf8Bytes(a))} bytes encoded in UTF-8; the limit is ${grouped(MAX_EXEC_ARG_BYTES)}${SCRIPT_HINT}`,
      }),
    )
    .refine((a) => !a.includes('\0'), 'a command cannot contain NUL');
const CmdArgv = z
  .array(cmdText(0))
  .max(MAX_ARGS)
  .refine(
    (argv) => argv.reduce((n, a) => n + a.length, 0) <= MAX_CMD,
    (argv) => ({
      message: `too long: ${grouped(argv.reduce((n, a) => n + a.length, 0))} characters in all; the limit is ${grouped(MAX_CMD)}${SCRIPT_HINT}`,
    }),
  );

/**
 * A command: a string, run with `sh -c` (`npm start`, `a && b`), or the argv itself. Where a
 * service takes its command from a person or an agent, as a GitHub Actions step takes `run`.
 */
export const Command = z.union([cmdText(1), CmdArgv]);
export type Command = z.infer<typeof Command>;

/** A command as the argv a container runs. */
export const toArgv = (c: Command): string[] => (typeof c === 'string' ? ['sh', '-c', c] : c);

/**
 * A plain value, or a secret: write-only, stored encrypted, masked in status, logs and audit.
 * `{ secret: NAME }` alone has briq generate the value; `{ secret: NAME, value }` stores one the
 * caller has (a password from another service). Either way the spec keeps only the marker (`{ secret: NAME }`, plus `literal: true` when given),
 * and its `scope` when it has one.
 *
 * `scope: "boot"` keeps the secret out of the machine's environment, which every `briq_exec`
 * inherits. It reaches the briq as a file, `/briq/secrets/<VARIABLE>`. A recipe's boot script
 * reads it for its steps (a clone, an install from a private registry) and deletes it before the
 * process starts: it is no longer at that path or in the environment the code and any later
 * command run in. An image's own command
 * takes one only when the spec says `readsBootSecrets: true`: that command must read the values it
 * needs, remove every file there at every start and start its work only after that succeeds.
 * briq cannot check that or enforce it, and removing a file is not erasing it
 * (`BriqSpec.readsBootSecrets`). The value comes with the spec on an image, never
 * generated.
 *
 * `hosts` makes a secret of this briq's own that it never holds: the value is given here and
 * stored for this briq, its environment gets a placeholder, and the team's credential gateway
 * puts the real value into its outbound requests to those hosts, in `locations` (request headers
 * unless said otherwise; `"body"` for a form or JSON field). For code that runs in a sandbox and
 * calls an API with a credential.
 *
 * `scope: "team"` names a team secret (`POST /v1/secrets`, the dashboard's Secrets page), added
 * once for every briq of the team, with its hosts: the same placeholder and gateway, the value
 * never given here.
 */
/** A host a secret may be sent to: `api.github.com`, or `*.example.com` for its subdomains. */
export const SecretHost = z
  .string()
  .min(1)
  .max(253)
  .regex(
    /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i,
    'a host name (api.github.com), or *.example.com for every subdomain',
  )
  .transform((h) => h.toLowerCase());

/** Where in a request the placeholder is replaced: request headers, the body, or both. */
export const SecretLocation = z.enum(['header', 'body']);
export type SecretLocation = z.infer<typeof SecretLocation>;

/** OS environment keys: any nonempty name except `=` and NUL, within spec bounds. */
export const EnvKey = z
  .string()
  .min(1)
  .max(128)
  .refine((v) => !/[=\0]/.test(v), 'environment names cannot contain = or NUL');

export const EnvValue = z.union([
  z
    .string()
    .max(MAX_ENV_VALUE)
    .refine((v) => !v.includes('\0'), 'environment values cannot contain NUL'),
  z
    .object({
      secret: EnvName,
      value: z
        .string()
        .max(MAX_ENV_VALUE)
        .refine((v) => !v.includes('\0'), 'environment values cannot contain NUL')
        .optional(),
      literal: z.literal(true).optional(),
      scope: z.enum(['boot', 'team']).optional(),
      hosts: z.array(SecretHost).min(1).max(20).optional(),
      locations: z.array(SecretLocation).min(1).optional(),
    })
    .strict()
    .superRefine((v, ctx) => {
      if (
        v.literal &&
        (v.scope !== undefined || v.hosts !== undefined || v.locations !== undefined)
      )
        ctx.addIssue({
          code: 'custom',
          message: 'literal secrets cannot have scope, hosts or locations',
        });
      if (!v.literal && v.value !== undefined && refsIn([v.value]).length)
        ctx.addIssue({
          code: 'custom',
          message:
            'a secret value cannot hold a {{briq:…}} reference: put the address in a plain variable',
        });
    }),
]);
// Zod 3 validates but drops own __proto__ record keys. Restore that accepted key
// through an intersection, retaining the ordinary record schema for API documentation.
export const EnvRecord = z
  .record(EnvKey, EnvValue)
  .superRefine((env, ctx) => {
    // Boot bindings also become file paths; keep their existing portable-name restriction.
    for (const [key, value] of Object.entries(env))
      if (typeof value === 'object' && value.scope === 'boot' && !EnvName.safeParse(key).success)
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: 'boot secret bindings require a portable variable name',
        });
  })
  .and(
    z.unknown().transform((raw, ctx) => {
      if (!raw || typeof raw !== 'object' || !Object.hasOwn(raw, '__proto__')) return {};
      const parsed = EnvValue.safeParse(Object.getOwnPropertyDescriptor(raw, '__proto__')?.value);
      if (!parsed.success) {
        for (const issue of parsed.error.issues)
          ctx.addIssue({ ...issue, path: ['__proto__', ...issue.path] });
        return z.NEVER;
      }
      return Object.fromEntries([['__proto__', parsed.data]]);
    }),
  );
export type EnvValue = z.infer<typeof EnvValue>;
/** A secret in env, as a marker (`{ secret }`) or with its value. */
export type EnvSecret = Exclude<EnvValue, string>;
/** A secret that must never be in the machine's environment: the boot steps' only. */
export const isBootSecret = (v: EnvValue | undefined): v is EnvSecret & { scope: 'boot' } =>
  typeof v === 'object' && v !== null && v.scope === 'boot';
/** A team secret the credential gateway puts in: the briq holds a placeholder. */
export const isTeamSecret = (v: EnvValue | undefined): v is EnvSecret & { scope: 'team' } =>
  typeof v === 'object' && v !== null && v.scope === 'team';
/** A secret of the briq's own that the credential gateway puts in (`hosts`): a placeholder too. */
export const isProxiedSecret = (v: EnvValue | undefined): v is EnvSecret & { hosts: string[] } =>
  typeof v === 'object' && v !== null && Array.isArray(v.hosts) && v.hosts.length > 0;
/** A secret that reaches the briq as a placeholder and the destination as the value. */
export const viaCredentialGateway = (v: EnvValue | undefined) =>
  isTeamSecret(v) || isProxiedSecret(v);

/** A volume's size when the spec does not say: small, since a team's plan bounds the disk it holds. */
export const DEFAULT_VOLUME_GB = 2;

export const VolumeMissReason = z.enum([
  'new',
  'capacity',
  'busy',
  'stack',
  'size',
  'host_unavailable',
  'expired',
  'lost',
  'unsupported',
]);
export type VolumeMissReason = z.infer<typeof VolumeMissReason>;

/** A named volume's current state. Pending and lost volumes hold no billable disk. */
export const TeamVolumeState = z.enum(['pending', 'live', 'deleting', 'deleted', 'lost']);
export type TeamVolumeState = z.infer<typeof TeamVolumeState>;

export const MIN_VOLUME_IDLE_DAYS = 1;
export const MAX_VOLUME_IDLE_DAYS = 30;

/** The team-scoped view of a named volume; its host and runtime generation stay private. */
export const TeamVolume = z.object({
  id: z.string().describe('The volume id, vol_…'),
  name: z.string().describe('The name briqs start from it by: `volume.from`'),
  gb: z
    .number()
    .int()
    .describe(
      'Its size in GB, counted as disk held from its first publish until it is deleted or lost',
    ),
  region: z.string().describe('The region it lives in'),
  generation: z
    .number()
    .int()
    .nonnegative()
    .describe('How many times it was published; 0 before the first publish'),
  state: TeamVolumeState.describe(
    'pending: named by a briq, nothing published yet. live: a published copy that briqs start from. lost: its host no longer has it, the next briq starts empty. deleting: being removed. deleted: gone',
  ),
  idleDays: z
    .number()
    .int()
    .min(MIN_VOLUME_IDLE_DAYS)
    .max(MAX_VOLUME_IDLE_DAYS)
    .describe('Days without a restore or a publish before it is deleted'),
  lastUsedAt: z.string().describe('When a briq last restored or published it'),
  expiresAt: z
    .string()
    .nullable()
    .describe('When the idle limit deletes it. Null while a briq is attached or it is deleting'),
  briqs: z.array(z.string()).describe('The briqs attached to it now, as their ids'),
  publishedBy: z.string().nullable().describe('The briq whose volume is its current copy'),
  publishedAt: z.string().nullable().describe('When the current copy was published'),
  deletedAt: z.string().nullable().default(null).describe('When its deletion was confirmed'),
});
export type TeamVolume = z.infer<typeof TeamVolume>;

export const TeamVolumeUpdate = z
  .object({
    idleDays: z
      .number()
      .int()
      .min(MIN_VOLUME_IDLE_DAYS)
      .max(MAX_VOLUME_IDLE_DAYS)
      .describe('Days without a restore or a publish before the volume is deleted'),
  })
  .strict();
export type TeamVolumeUpdate = z.infer<typeof TeamVolumeUpdate>;

/** Why a briq that asked to publish did not become its volume's head. */
export const VolumePublishReason = z.enum(['unclean', 'refused', 'skipped', 'stale', 'deleting']);
export type VolumePublishReason = z.infer<typeof VolumePublishReason>;

/** What happened to a briq's `publish` once it was destroyed. */
export const VolumePublished = z.object({
  generation: z
    .number()
    .int()
    .nonnegative()
    .nullable()
    .describe('The generation the volume reached, or null when this briq did not become its head'),
  reason: VolumePublishReason.optional().describe(
    'Why not. unclean: no clean stop. refused: the host refused or could not publish. skipped: the briq started empty by placement, exited non-zero under onExit destroy, or was destroyed with publish false. stale: a later publish already held the head, or this briq started before the volume moved host. deleting: the volume was being deleted',
  ),
});
export type VolumePublished = z.infer<typeof VolumePublished>;

/** What a briq got when it asked to restore a named volume. */
export const VolumeAttachment = z.object({
  volume: z.string().nullable(),
  name: z.string(),
  generation: z.number().int().nonnegative().nullable(),
  restored: z.boolean(),
  reason: VolumeMissReason.optional(),
  published: VolumePublished.optional().describe(
    'Set once the briq is destroyed, when it asked to publish: the generation it became, or why it did not',
  ),
});
export type VolumeAttachment = z.infer<typeof VolumeAttachment>;

export const VolumeGb = z.number().int().min(1).max(500).default(DEFAULT_VOLUME_GB);

const VolumeFromDescription =
  'Start from the head of this team volume name, for example "deps-linux-x64". Lowercase letters, digits, dots and dashes, up to 63. An unknown name starts empty';

const VolumeFields = z.object({
  mount: z.string().startsWith('/').max(255),
  gb: VolumeGb,
  /** A team volume name; an unknown name starts empty. */
  from: z.string().min(1).max(512).optional().describe(VolumeFromDescription),
  /** Make this briq's volume the named volume's next head after a clean stop. */
  publish: z
    .boolean()
    .optional()
    .describe('Publish this volume after a clean stop. Requires from; defaults to false'),
  /**
   * `never`: what is on this volume stays on it. A fork of the briq is refused and the provider
   * keeps no backup of it. For a volume that holds sign-ins, which a copy would let two machines
   * use at once.
   */
  copy: z
    .literal('never')
    .optional()
    .describe(
      '"never": no fork of the briq and no backup of the volume, for one that holds sign-ins',
    ),
});

const checkVolume = (volume: z.infer<typeof VolumeFields>, ctx: z.RefinementCtx) => {
  if (volume.publish && !volume.from)
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['publish'],
      message: 'publish requires from',
    });
  if (volume.copy === 'never' && (volume.from !== undefined || volume.publish !== undefined))
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['from'],
      message: 'copy never cannot be combined with from or publish',
    });
};

/**
 * A volume as it is stored and read back. `from` is any string: a briq made under an older rule
 * keeps working, so `VolumeName` is not checked here.
 */
export const VolumeSpec = VolumeFields.superRefine(checkVolume);

/** A volume as a caller sends it: `from` must be a `VolumeName`. */
export const VolumeSpecIn = VolumeFields.extend({
  from: VolumeName.optional().describe(VolumeFromDescription),
}).superRefine(checkVolume);

/** Ports a spec may declare. Exposing a port it does not declare adds it, up to this. */
export const MAX_SPEC_PORTS = 32;

/** Boot files a spec may carry, in all: what a small app's sources need, not its data. */
export const MAX_SPEC_FILES = 64;
export const MAX_SPEC_FILES_BYTES = 256 * 1024;

/** An absolute path, without `..` or empty segments: where a boot file is written. */
export const FilePath = z
  .string()
  .max(255)
  .regex(/^\/(?:[^/\0]+\/)*[^/\0]+$/, 'must be an absolute path to a file, like /app/server.py')
  .refine((p) => !p.split('/').includes('..') && !p.split('/').includes('.'), {
    message: 'must not contain . or .. segments',
  });

/**
 * Why `s` is not padded base64, or undefined when it is. Agents write base64 out token by token,
 * and a long one cut short still looks like base64: its length is what gives it away, so it is
 * refused here rather than written and found broken by the program that reads it.
 */
export function base64Problem(s: string): string | undefined {
  const bad = /[^A-Za-z0-9+/=]/.exec(s);
  if (bad)
    return `contains ${JSON.stringify(bad[0])} at position ${bad.index}, which base64 does not use`;
  const pad = s.indexOf('=');
  if (pad !== -1 && !/^={1,2}$/.test(s.slice(pad)))
    return `has padding (=) at position ${pad}, before its end`;
  if (s.length % 4 !== 0)
    return `is ${s.length} characters, not a multiple of 4: it was cut short on its way here (send it again in full), or its = padding is missing`;
  return undefined;
}

/** A boot file's content: text as it is (UTF-8), or `{ base64 }` for anything binary. */
export const FileContent = z.union([
  z.string(),
  z.object({
    base64: z.string().superRefine((s, ctx) => {
      const problem = base64Problem(s);
      if (problem) ctx.addIssue({ code: 'custom', message: `base64 ${problem}` });
    }),
  }),
]);
export type FileContent = z.infer<typeof FileContent>;

/** The bytes of a boot file's content. */
export const fileBytes = (c: FileContent): number =>
  typeof c === 'string'
    ? new TextEncoder().encode(c).length
    : Math.floor((c.base64.length * 3) / 4) - (c.base64.match(/=*$/)?.[0].length ?? 0);

export const Healthcheck = z.object({
  cmd: Argv.min(1),
  intervalMs: z.number().int().min(500).max(4_294_967_295_000).default(2000),
  // Per attempt, five minutes at most. A process still up when it runs out is waited for again,
  // three attempts in all, before the create fails.
  timeoutMs: z.number().int().min(1000).max(300_000).default(60_000),
});

/** Control-plane labels; never passed to the guest's environment or machine metadata. */
const labelRecord = z.record(z.string().min(1).max(128), z.string().max(1024));
// Zod 3 drops __proto__ while constructing a record. Inspect JSON's own keys
// first, so accepted labels are never silently lost or excluded from the bound.
const rawLabels = z.preprocess((value, ctx) => {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (Object.hasOwn(value, '__proto__'))
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '__proto__ is not a supported label key',
      });
    if (Object.keys(value).length > 32)
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'at most 32 labels' });
  }
  return value;
}, labelRecord) as z.ZodEffects<typeof labelRecord, Record<string, string>, Record<string, string>>;
export const BriqLabels = rawLabels.refine(
  (labels) => new TextEncoder().encode(JSON.stringify(labels)).length <= 16_384,
  'labels must fit in 16 KiB of JSON',
);

/**
 * Commands that let a running service be copied from memory. `park` runs before the copy is
 * taken: it closes outbound connections and flushes files. `resume` runs in each copy before its
 * program carries on: it opens connections again and renews anything unique to one instance.
 * Both are argv arrays, run as the service's user in its environment. Not generally available.
 */
export const CloneHooks = z
  .object({
    park: Argv.min(1).describe('Run before the copy is taken, e.g. ["/app/park.sh"]'),
    resume: Argv.min(1).describe('Run in each copy before its program carries on'),
    parkTimeoutSeconds: z.number().int().min(1).max(300).optional().describe('Default 30'),
    resumeTimeoutSeconds: z.number().int().min(1).max(300).optional().describe('Default 30'),
  })
  .strict();
export type CloneHooks = z.infer<typeof CloneHooks>;

export const BriqSpec = z.object({
  name: DnsName,
  image: ImageRef,
  egress: EgressPolicy.optional(),
  onExit: z
    .enum(['retain', 'destroy'])
    .optional()
    .describe(
      'Image runs without a healthcheck only: destroy after the main process finally exits following readiness. Default retain. Export outputs first: destruction removes disks and logs.',
    ),
  restart: z
    .enum(['on-failure', 'never'])
    .optional()
    .describe(
      'What happens when the main process exits on its own with a failure. on-failure (the default): it is started again, up to three times in a row. never: it is not; the briq stops (or is destroyed, with onExit destroy) after the first exit. A clean exit is never restarted',
    ),
  ttl: Ttl.optional(),
  labels: BriqLabels.optional()
    .transform((labels) => (labels && Object.keys(labels).length ? labels : undefined))
    .describe(
      'Optional control-plane labels: at most 32 pairs, keys 1–128 characters, values up to 1024 characters, 16 KiB JSON in all. Returned in status and lists; not secret',
    ),
  cmd: Command.transform(toArgv)
    .optional()
    .describe(
      'The command: a string, run with sh -c ("npm start"), or the argv. Default: the image\'s',
    ),
  entrypoint: Argv.optional(),
  env: EnvRecord.refine((env) => Object.keys(env).length <= MAX_ENV_VARS, {
    message: `at most ${MAX_ENV_VARS} environment variables`,
  })
    .default({})
    .describe(
      'A string; { secret: NAME } for a value briq generates; { secret: NAME, value } for a credential you have, stored encrypted and never returned. literal: true on an unscoped secret preserves its exact value without interpolation. Plain values are shown in status. {{briq:NAME}} in a plain value becomes the address of briq NAME in the stack; {{self:host}}, the hostname of its own URL when it is published as it is created (localhost without one)',
    ),
  ports: z
    .array(z.number().int().min(1).max(65535))
    .max(MAX_SPEC_PORTS)
    .default([])
    .describe('The ports the image listens on'),
  size: Size.default('small'),
  volume: VolumeSpec.optional(),
  kvm: z
    .boolean()
    .optional()
    .describe(
      '/dev/kvm in the briq, to run a hypervisor of your own inside it. Every start is a cold boot: no memory is kept while it sleeps',
    ),
  cloneHooks: CloneHooks.optional().describe(
    'Lets a template of this running service be sealed and copied from memory (POST /v1/briqs/{id}/templates). Not generally available',
  ),
  /**
   * The promise an image run makes to hold a boot-only secret (`env` value with
   * `scope: "boot"`): the command it runs (the image's, with its `entrypoint` and `cmd`) reads
   * the values it needs from `/briq/secrets/<VARIABLE>`, removes every file there at every start
   * and starts the workload only after that succeeds. The files are written before the command
   * at the first start, at every cold start and at the machine restarts that follow a failure; a
   * process restarted inside a running machine and a resume from memory do not write them again.
   * briq takes it as the caller's word: it cannot check that the command removes the files, keeps
   * the value out of its own environment, children, logs and disk, or runs before a `briq_exec`
   * or a file read can reach them. Removing a file is not erasing it: briq keeps the value to
   * write it again, code with root in the briq can reach it, and a memory snapshot can retain it.
   * The file is mode 0644: reading needs access through its parent directories, removing needs
   * write and search permission on its directory, which is made as root. A command running as
   * another user ships `/briq/secrets` owned by that user (0700), keeps the directory and
   * removes its files. Only `true`; left out, no promise is made. Not for a recipe or a
   * template copy. The promise covers that command only: a briq that holds a boot-only secret
   * refuses a new image, and a fork that overrides `cmd`.
   */
  readsBootSecrets: z
    .literal(true)
    .optional()
    .describe(
      'Image runs only. true: the command (the image\'s, with its entrypoint and cmd) reads the values it needs from /briq/secrets/<VARIABLE>, removes every file there at every start, and starts the work only after that succeeds. Required to give an image a boot-only secret ({ secret, value, scope: "boot" }). Not checked and not enforced; removing a file is not erasing it. Removing needs write and search permission on /briq/secrets, which is root\'s by default: a command running as another user needs that permission there (we recommend ownership by that user, mode 0700)',
    ),
  /**
   * Files written into the briq before its process starts, path → content: an app's sources,
   * a config file. What a command that reads them needs from its first second, which a file
   * uploaded after the start cannot be. Written again from here whenever the process starts over
   * (a restart, a cold start), so the spec is their source of truth: an edit made inside the briq
   * lasts until then. A resume from a memory snapshot is not a start over: the process carries on,
   * and so does its disk.
   * At most `MAX_SPEC_FILES` files and `MAX_SPEC_FILES_BYTES` in all; fetch anything bigger from
   * inside the briq (git clone, curl).
   */
  files: z
    .record(FilePath, FileContent)
    .refine((f) => Object.keys(f).length <= MAX_SPEC_FILES, {
      message: `at most ${MAX_SPEC_FILES} files`,
    })
    .refine((f) => Object.values(f).reduce((n, c) => n + fileBytes(c), 0) <= MAX_SPEC_FILES_BYTES, {
      message: `at most ${MAX_SPEC_FILES_BYTES / 1024} KB of files in all: fetch bigger ones from inside the briq (git clone, curl)`,
    })
    .optional()
    .describe(
      `Boot files, absolute path → text or { base64 }: written before the process starts and again whenever it starts over. At most ${MAX_SPEC_FILES} files and ${MAX_SPEC_FILES_BYTES / 1024} KB in all`,
    ),
  healthcheck: Healthcheck.optional(),
  /**
   * When the briq goes to sleep: after this long with no use (agent calls on any briq of its
   * stack, visits to any URL of its stack), or `"never"`. See `Sleep`. The default is
   * briq.cloud's; another environment may set its own.
   */
  sleep: Sleep.default('1h'),
  /**
   * The port a person is meant to reach, when this briq is the stack's front door.
   *
   * Declaring it is not exposing it: `briq_run({ expose })` and `briq_expose` still have to
   * ask. It says *which* briq and port a public URL points at, so a recipe can state that its
   * dashboard is the way in and its database is not. Publishing it restarts nothing.
   */
  expose: z
    .number()
    .int()
    .min(1)
    .max(65535)
    .optional()
    .describe(
      'The port a public URL delivers to, when the briq has several: its front door. Declaring it publishes nothing',
    ),
});
export type BriqSpec = z.infer<typeof BriqSpec>;
export type BriqSpecInput = z.input<typeof BriqSpec>;

/**
 * What a recipe run may set, beside `recipe`: the fields of a service, as a GitHub Actions service
 * or job takes them, never params of the recipe's own. Each recipe checks the ones it takes
 * (`GET /v1/recipes/{name}`); this shape is what the API and MCP describe.
 */
export const RecipeFields = z.object({
  egress: EgressPolicy.optional(),
  image: ImageRef.optional().describe(
    "Another tag (postgres:17) or a compatible image (pgvector/pgvector:pg16). Default: the recipe's",
  ),
  env: EnvRecord.optional().describe(
    "Added to the recipe's env, or replacing one of its values: a string, or { secret: NAME, value } for a credential",
  ),
  cmd: Command.optional().describe(
    'The command: a string run with sh -c ("npm start"), or the argv. A language recipe\'s start command',
  ),
  size: Size.optional(),
  volume: z
    .object({ gb: z.number().int().min(1).max(500) })
    .strict('a recipe takes volume: { gb } only; mount, from and publish are for an image run')
    .optional()
    .describe('The volume: { gb }'),
  files: z
    .record(z.string(), FileContent)
    .optional()
    .describe("Files, path → text or { base64 }: an app's code for a language recipe"),
  ports: z
    .array(z.number().int().min(1).max(65535))
    .optional()
    .describe('A language recipe: the port the app listens on, [8080] by default'),
  checkout: z
    .object({
      repo: z.string(),
      ref: z.string().optional(),
      path: z.string().optional(),
      token: z.object({ secret: EnvName, value: z.string().optional() }).optional(),
    })
    .optional()
    .describe(
      'A language or static recipe: the code from a repo, as actions/checkout. { repo: "github.com/owner/app", ref?, path?, token? }',
    ),
  steps: z
    .array(z.object({ run: z.string() }))
    .optional()
    .describe(
      'A language recipe: shell commands run before the app starts, as GitHub Actions steps. [{ run: "npm ci" }, { run: "npm run build" }]',
    ),
  routes: z
    .record(z.string(), z.string())
    .optional()
    .describe('The nginx recipe: path prefix → "briq:port", e.g. { "/api/": "backend:8080" }'),
});
export type RecipeFields = z.infer<typeof RecipeFields>;

/**
 * Who can open a briq's URL: `"public"` anyone, `"private"` only whoever has the URL, which
 * carries a secret checked before a request reaches the briq. A run left without one publishes
 * nothing; `briq_expose` can do it later.
 */
export const ExposeMode = z.enum(['public', 'private']);
export type ExposeMode = z.infer<typeof ExposeMode>;

/**
 * What an endpoint speaks. `http`: a URL. A database protocol: a TCP endpoint, a hostname under
 * `tcp.<domain>` served over TLS on the protocol's usual port. The caller names it; nothing is
 * inferred from the image.
 */
export const EndpointProtocol = z.enum([
  'http',
  'postgres',
  'mysql',
  'redis',
  'mongodb',
  'amqp',
  'bolt',
  'grpc',
]);
export type EndpointProtocol = z.infer<typeof EndpointProtocol>;

export const Endpoint = z.object({
  primary: z
    .boolean()
    .optional()
    .describe('HTTP only: true for the front-door URL, false for an additional URL'),
  id: z.string(),
  port: z.number().int(),
  protocol: EndpointProtocol.default('http').describe(
    'http: a URL; a database protocol (postgres, mysql, redis, mongodb, amqp, bolt, grpc): a TCP endpoint, reachable from outside over TLS, url is its address without the password',
  ),
  mode: ExposeMode.describe(
    'public: anyone can open the URL; private: only whoever has the URL, which carries a secret checked before a request reaches the briq',
  ),
  url: z.string().url(),
});
export type Endpoint = z.infer<typeof Endpoint>;

/** Days a briq stays in `error` before it is destroyed on its own, kept for its logs and its error. */
export const ERRORED_KEEP_DAYS = 7;

/**
 * When the steps of a briq's create happened, as the control plane saw them. Each is set once,
 * in order (`createdAt`, `placedAt`, `readyAt`), and is null until its step is done. They
 * describe the create only: a stop, a start or a wake never moves them. Null for a briq created
 * before they were recorded.
 */
export const BriqTimings = z.object({
  placedAt: z
    .string()
    .datetime()
    .nullable()
    .default(null)
    .describe(
      'When the provider accepted the create and the briq got its machine. The machine may still be pulling its image or booting. Null until then',
    ),
  readyAt: z
    .string()
    .datetime()
    .nullable()
    .default(null)
    .describe(
      'When the create finished. The machine is running, its healthcheck (if any) has passed and its endpoints are published. The briq is running for the first time. Null until then, and if the create fails',
    ),
});
export type BriqTimings = z.infer<typeof BriqTimings>;

/**
 * Where a briq runs, below the region. `host` is an opaque id of the machine host: equal for two
 * briqs of the same team on the same host, different for another team's, and meaningless outside
 * the response that carries it. It is not the host's name or address and cannot be turned back
 * into one.
 */
export const BriqPlacement = z.object({
  host: z
    .string()
    .nullable()
    .default(null)
    .describe(
      "An opaque id of the host its machine was placed on (hst_…): two briqs of the same team on the same host have the same value. It is derived per team, so another team's briq on that host has a different one, and it is neither the host's name nor reversible to it. The host of its placement as last known. Null means unknown: before it is placed, a provider that names no host, or a briq placed before it was recorded. Compare ids read together: they all change once if the key they derive from is replaced",
    ),
});
export type BriqPlacement = z.infer<typeof BriqPlacement>;

export const Briq = z.object({
  id: z.string(),
  labels: BriqLabels.default({}).describe(
    'Control-plane labels; empty for historical specs. Not sent to the guest',
  ),
  teamId: z.string(),
  stackId: z.string(),
  name: DnsName,
  image: ImageRef,
  size: Size,
  state: BriqState,
  internalHost: z.string().describe("Its address on the team's private network"),
  endpoints: z.array(Endpoint).describe('Its published HTTP URLs and TCP endpoints'),
  /** Ports the image listens on, as declared in the spec. */
  ports: z.array(z.number().int()).default([]),
  /** Database ports its recipe declares, and the protocol each speaks: what to pass `briq_expose`. */
  databasePorts: z
    .array(z.object({ port: z.number().int(), protocol: EndpointProtocol }))
    .default([])
    .describe("Its recipe's database ports: briq_expose one with its protocol for a TCP endpoint"),
  /** The port meant to be reached from outside, when the spec names one. See `BriqSpec.expose`. */
  expose: z.number().int().nullable().default(null),
  /** Env as declared: plain values and `{ secret: NAME }` markers. Secret values never appear here. */
  env: EnvRecord.default({}).describe(
    'As declared: plain values, and { secret: NAME } for secrets, whose values never appear',
  ),
  createdAt: z.string().datetime().describe('When the create was accepted'),
  timings: BriqTimings.default({ placedAt: null, readyAt: null }).describe(
    'When the steps of its create happened, after createdAt. Each is set once, in order, and a later stop or start never moves it. A null field: that step has not happened, or the briq predates them',
  ),
  imageDigest: z
    .string()
    .nullable()
    .default(null)
    .describe(
      'The digest of the image its host ran when the create finished (sha256:…), whatever tag image names. Null when the provider did not report one. Null before the create finishes',
    ),
  startedAt: z
    .string()
    .datetime()
    .nullable()
    .describe('When its current run started (its last run, while it is not running)'),
  onExit: z.enum(['retain', 'destroy']).optional(),
  restart: z.enum(['on-failure', 'never']).optional(),
  ttl: Ttl.optional(),
  readsBootSecrets: z
    .literal(true)
    .optional()
    .describe(
      'Set when the image run promised that its command reads and removes its boot-only secret files (spec.readsBootSecrets). Not checked by briq',
    ),
  sleep: Sleep,
  sleepsAt: z
    .string()
    .datetime()
    .nullable()
    .describe(
      'When it goes to sleep unless it is used before then: every use moves this later. Null when it is not running or never sleeps',
    ),
  /** Last use: an agent call on its stack, or traffic to its stack's URLs. Drives `sleepsAt`. */
  lastUsedAt: z.string().datetime().nullable(),
  costCentsSoFar: z.number().describe('Euro cents billed so far, fractions of a cent included'),
  error: z.string().nullable(),
  /**
   * When it is destroyed on its own: at the end of its `ttl`, or `ERRORED_KEEP_DAYS` after it got
   * into `error`, whichever comes first.
   */
  destroysAt: z
    .string()
    .datetime()
    .nullable()
    .default(null)
    .describe(
      'When the briq is destroyed automatically: at the end of its ttl, or seven days after it went into error, whichever is first. Null when neither applies',
    ),
  /** Why it is stopped or sleeping, while it is. See `StopReason`. */
  stoppedReason: StopReason.nullable()
    .default(null)
    .describe(
      'Why it is stopped or sleeping. idle and provider: asleep, the next call or visit wakes it. cap and credits: a limit, asleep again once it has cleared. user and exited: only briq_start runs it again',
    ),
  /** The last time its process exited on its own; `briq_logs` says why. See `ProcessExit`. */
  lastExit: ProcessExit.nullable()
    .default(null)
    .describe(
      'The last time its process ended on its own: exit code (128 + n for signal n), whether it ran out of memory, and when',
    ),
  /** Set while its process keeps ending within minutes of each start. See `lastExit`. */
  crashLoop: z
    .object({ since: z.string().datetime() })
    .nullable()
    .default(null)
    .describe(
      'Set when its process keeps ending within minutes of each start: the provider restarted it three times in a row, or gave up restarting it. since is when that was first seen. It clears once the briq has run ten minutes without ending. briq_logs says why',
    ),
  /** Its boot files (`BriqSpec.files`): written before the process starts, and whenever it starts over. */
  files: z
    .array(z.object({ path: z.string(), bytes: z.number().int() }))
    .default([])
    .describe('Its boot files, by path and size; their content is not returned'),
  /** The briq this one was forked from, when it is a fork. See `ForkCopy`. */
  forkedFrom: z.string().nullable().default(null),
  /** Where it was placed: a region id, null until it is. Can differ from the team's preferred region. */
  region: z
    .string()
    .nullable()
    .default(null)
    .describe(
      "Where it was placed, a region id from GET /v1/me. Null until it is placed. Can differ from the team's preferred region when that one had no capacity",
    ),
  /** Where it runs below its region: an opaque, per-team id of its host. */
  placement: BriqPlacement.default({ host: null }).describe(
    'Where it runs below its region. host: equal ids of your briqs mean the same host; null means unknown',
  ),
  /** Its volume, when it has one: kept until the briq is destroyed, grown by a resize. */
  volume: z
    .object({
      mount: z.string(),
      gb: z.number().int(),
      from: VolumeAttachment.optional().describe(
        'The named volume this briq started from: its id, whether it was restored, its generation, why not, and what its publish came to',
      ),
    })
    .nullable()
    .default(null)
    .describe('Its volume: where it is mounted and its size in GB; null without one'),
});
export type Briq = z.infer<typeof Briq>;

/**
 * What a fork carries over from its source, strongest first.
 *
 * - `memory`: the running processes too, so the fork resumes where the source was. Not offered
 *   today.
 * - `disk`: the volume, block for block, as it was at the moment of the fork. Processes in the fork
 *   start fresh on that disk, the way they would after a power cut: a database replays its log.
 * - `config`: image, command, env and secrets only. What a briq without a volume gets, since
 *   nothing it wrote outside a volume is kept anywhere a fork could copy it from.
 */
export const ForkCopy = z.enum(['memory', 'disk', 'config']);
export type ForkCopy = z.infer<typeof ForkCopy>;
