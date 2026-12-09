import { describe, expect, it } from 'vitest';
import { exposeOf, parseStackFile } from './stack-file.js';

describe('stack file', () => {
  it('keeps image exit policy and refuses recipe exit policy', () => {
    const image = parseStackFile({
      stack: 'batch',
      services: { worker: { image: 'alpine:3', onExit: 'destroy' } },
    });
    expect(image.ok && image.file.services.worker).toMatchObject({ onExit: 'destroy' });
    expect(
      parseStackFile({
        stack: 'batch',
        services: { worker: { recipe: 'redis', onExit: 'destroy' } },
      }).ok,
    ).toBe(false);
  });
  it('keeps ttl and restart on an image service and refuses them on a recipe', () => {
    const image = parseStackFile({
      stack: 'batch',
      services: { job: { image: 'alpine:3', ttl: '2h', restart: 'never' } },
    });
    expect(image.ok && image.file.services.job).toMatchObject({ ttl: '2h', restart: 'never' });
    for (const field of [{ ttl: '2h' }, { restart: 'never' }])
      expect(
        parseStackFile({ stack: 'batch', services: { db: { recipe: 'redis', ...field } } }).ok,
      ).toBe(false);
    expect(
      parseStackFile({ stack: 'batch', services: { job: { image: 'alpine:3', ttl: '1m' } } }).ok,
    ).toBe(false);
  });
  it('reads a recipe with the fields it changes, and an image with its settings', () => {
    const r = parseStackFile({
      stack: 'shop',
      sleep: '3h',
      services: {
        db: { recipe: 'postgres', image: 'pgvector/pgvector:pg16', volume: { gb: 10 } },
        web: {
          image: 'ghcr.io/acme/shop:1',
          cmd: 'npm start',
          ports: [3000],
          env: { PORT: 3000, DEBUG: false, DB: '{{briq:db}}', KEY: { secret: 'KEY' } },
          expose: 'private',
        },
      },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.file.services.db).toMatchObject({ recipe: 'postgres', volume: { gb: 10 } });
    // As written: a YAML number or boolean in env is its string; a command string runs with sh -c.
    expect(r.file.services.web).toMatchObject({
      cmd: ['sh', '-c', 'npm start'],
      env: { PORT: '3000', DEBUG: 'false', KEY: { secret: 'KEY' } },
    });
  });

  it('takes a named volume on an image service', () => {
    const volume = { mount: '/work', gb: 20, from: 'deps-api', publish: true };
    const image = parseStackFile({
      stack: 'app',
      services: { worker: { image: 'ghcr.io/acme/app:24', volume } },
    });
    expect(image.ok && image.file.services.worker).toMatchObject({ volume });
  });

  it('refuses a volume name outside the rule, and a recipe volume that is not a size', () => {
    const named = parseStackFile({
      stack: 'app',
      services: { worker: { image: 'alpine', volume: { mount: '/work', from: 'deps/api' } } },
    });
    expect(!named.ok && named.problems.join('\n')).toMatch(
      /services\.worker\.volume\.from: must be lowercase letters/,
    );
    for (const volume of [
      { gb: 2, from: 'deps-api' },
      { gb: 2, publish: true },
    ]) {
      const recipe = parseStackFile({
        stack: 'app',
        services: { db: { recipe: 'postgres', volume } },
      });
      expect(!recipe.ok && recipe.problems.join('\n')).toMatch(
        /services\.db\.volume: a recipe takes volume: \{ gb \} only/,
      );
    }
  });

  it('says every problem, by path', () => {
    const r = parseStackFile({
      stack: 'Not A Name',
      services: {
        'Bad Name': { image: 'nginx' },
        db: { recipe: 'postgres', params: {} },
        web: { image: 'nginx', expose: 'everyone' },
      },
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.problems.join('\n')).toMatch(/^stack: /m);
    expect(r.problems.join('\n')).toMatch(/services\.Bad Name: a service name/);
    expect(r.problems.join('\n')).toMatch(
      /services\.db: Unrecognized key\(s\) in object: 'params'/,
    );
    expect(r.problems.join('\n')).toMatch(/services\.web\.expose/);
    expect(parseStackFile({ stack: 'a', services: {} })).toEqual({
      ok: false,
      problems: ['services: declare at least one service'],
    });
    expect(parseStackFile('nope').ok).toBe(false);
  });

  it('reads expose as one shape', () => {
    expect(exposeOf(undefined)).toBeUndefined();
    expect(exposeOf('public')).toEqual({ mode: 'public', protocol: 'http' });
    expect(exposeOf({ port: 80 })).toEqual({ port: 80, mode: 'private', protocol: 'http' });
    expect(exposeOf({ protocol: 'postgres' })).toEqual({ mode: 'private', protocol: 'postgres' });
  });
});
