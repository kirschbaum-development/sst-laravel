import { all, isSecret, Output, output } from '@pulumi/pulumi';
import { describe, expect, it, vi } from 'vitest';

const sst = vi.hoisted(() => {
  class Resource {
    constructor(values: Record<string, unknown> = {}) {
      Object.assign(this, values);
    }
  }

  return {
    Postgres: class extends Resource {},
    Mysql: class extends Resource {},
    Aurora: class extends Resource {},
    Redis: class extends Resource {},
    Email: class extends Resource {},
    Queue: class extends Resource {},
    Bucket: class extends Resource {},
  };
});

// SST installs these modules in the consuming app's .sst directory.
vi.mock('../../../../.sst/platform/src/components/component.js', () => ({ Component: class {} }));
vi.mock('../../../../.sst/platform/src/components/aws/email.js', () => ({ Email: sst.Email }));
vi.mock('../../../../.sst/platform/src/components/aws/mysql.js', () => ({ Mysql: sst.Mysql }));
vi.mock('../../../../.sst/platform/src/components/aws/postgres.js', () => ({ Postgres: sst.Postgres }));
vi.mock('../../../../.sst/platform/src/components/aws/redis.js', () => ({ Redis: sst.Redis }));
vi.mock('../../../../.sst/platform/src/components/aws/queue.js', () => ({ Queue: sst.Queue }));
vi.mock('../../../../.sst/platform/src/components/aws/aurora.js', () => ({ Aurora: sst.Aurora }));
vi.mock('../../../../.sst/platform/src/components/aws/bucket.js', () => ({ Bucket: sst.Bucket }));
vi.mock('../../../../.sst/platform/src/components/secret.js', () => ({ Secret: class {} }));

import { applyRustLinkedResourcesEnv, buildDatabaseUrl, buildRedisUrl, encodeUrlPart, warnAboutRedisClusterMode } from '../src/rust-env';
import { buildLinkedEnvironment } from '../src/links';

const resolve = <T>(value: Output<T>) => new Promise<T>((done) => value.apply((result) => { done(result); }));
const env = (links: unknown[]) => resolve(all(applyRustLinkedResourcesEnv(links)) as Output<Record<string, string>>);
const database = (values: Record<string, unknown> = {}) => ({
  host: output('db.internal'),
  port: output(5432),
  database: output('app'),
  username: output('postgres'),
  password: output('p@ss#w/rd'),
  ...values,
});

describe('encodeUrlPart', () => {
  it('encodes every character a URL could misread, so sqlx and redis-rs read it back as written', () => {
    expect(encodeUrlPart("p@ss#w/rd:?&=+ !'()*%")).toBe('p%40ss%23w%2Frd%3A%3F%26%3D%2B%20%21%27%28%29%2A%25');
    expect(decodeURIComponent(encodeUrlPart('!&#$^<>-Tok'))).toBe('!&#$^<>-Tok');
  });
});

describe('buildDatabaseUrl', () => {
  it('encodes the user, password, and database, and the query values', () => {
    expect(buildDatabaseUrl({
      scheme: 'mysql',
      host: 'db.internal',
      port: 3306,
      database: 'my app',
      username: 'u@x',
      password: 'p#1',
      query: { 'ssl-mode': 'VERIFY_IDENTITY', 'ssl-ca': '/etc/ssl/certs/ca.pem' },
    })).toBe('mysql://u%40x:p%231@db.internal:3306/my%20app?ssl-mode=VERIFY_IDENTITY&ssl-ca=%2Fetc%2Fssl%2Fcerts%2Fca.pem');
  });
});

describe('buildRedisUrl', () => {
  it('connects over TLS with the auth token, to database 0', () => {
    expect(buildRedisUrl({ host: 'redis.internal', port: 6379, username: 'default', password: '!&#$^<>-Tok' }))
      .toBe('rediss://default:%21%26%23%24%5E%3C%3E-Tok@redis.internal:6379/0');
    expect(buildRedisUrl({ host: 'redis.internal', port: 6379, password: '' })).toBe('rediss://redis.internal:6379/0');
  });
});

describe('applyRustLinkedResourcesEnv', () => {
  it('connects to Postgres and MySQL with a URL, kept secret', async () => {
    const postgres = applyRustLinkedResourcesEnv([new sst.Postgres(database())]);

    expect(await env([new sst.Postgres(database())])).toEqual({
      DB_CONNECTION: 'postgres',
      DATABASE_URL: 'postgres://postgres:p%40ss%23w%2Frd@db.internal:5432/app',
    });
    expect(await isSecret(output(postgres.DATABASE_URL))).toBe(true);
    expect(await env([new sst.Mysql(database({ port: output(3306) }))])).toMatchObject({
      DB_CONNECTION: 'mysql',
      DATABASE_URL: 'mysql://postgres:p%40ss%23w%2Frd@db.internal:3306/app',
    });
  });

  it('tells an Aurora engine by its engine, or else its port', async () => {
    expect(await env([new sst.Aurora({ ...database(), engine: 'mysql' })])).toMatchObject({ DB_CONNECTION: 'mysql' });
    expect(await env([new sst.Aurora({ ...database(), engine: 'postgres' })])).toMatchObject({ DB_CONNECTION: 'postgres' });
    expect(await env([new sst.Aurora(database({ port: output(3306) }))])).toEqual({
      DB_CONNECTION: 'mysql',
      DATABASE_URL: 'mysql://postgres:p%40ss%23w%2Frd@db.internal:3306/app',
    });
  });

  it('verifies the certificate and host name of PlanetScale, against the CA bundle', async () => {
    const planetscale = (properties: Record<string, unknown>) => ({
      getSSTLink: () => ({ properties: { provider: 'planetscale', host: 'aws.connect.psdb.cloud', database: 'app', username: 'u', password: 'pscale_pw_#', ...properties } }),
    });

    expect(await env([planetscale({})])).toEqual({
      DB_CONNECTION: 'mysql',
      DATABASE_URL: 'mysql://u:pscale_pw_%23@aws.connect.psdb.cloud:3306/app?ssl-mode=VERIFY_IDENTITY&ssl-ca=%2Fetc%2Fssl%2Fcerts%2Fca-certificates.crt',
    });
    expect(await env([planetscale({ engine: 'postgres', sslCa: '/etc/ssl/ps.pem', port: 6432 })])).toEqual({
      DB_CONNECTION: 'postgres',
      DATABASE_URL: 'postgres://u:pscale_pw_%23@aws.connect.psdb.cloud:6432/app?sslmode=verify-full&sslrootcert=%2Fetc%2Fssl%2Fps.pem',
    });
  });

  it('connects to Redis over TLS, and to the AWS services with the task role', async () => {
    expect(await env([
      new sst.Redis({ host: output('redis.internal'), port: output(6379), username: output('default'), password: output('t#k') }),
      new sst.Email(),
      new sst.Queue({ url: output('https://sqs.us-east-1.amazonaws.com/123456789012/jobs') }),
      new sst.Bucket({ name: output('uploads') }),
    ])).toEqual({
      REDIS_URL: 'rediss://default:t%23k@redis.internal:6379/0',
      MAIL_MAILER: 'ses',
      SQS_QUEUE: 'https://sqs.us-east-1.amazonaws.com/123456789012/jobs',
      FILESYSTEM_DISK: 's3',
      AWS_BUCKET: 'uploads',
    });
  });

  it("sets the deploy region for the AWS services, which Laravel Rust takes over the SDK's", async () => {
    const queue = new sst.Queue({ url: output('https://sqs.eu-west-1.amazonaws.com/123456789012/jobs') });
    const withRegion = (links: unknown[]) => resolve(all(applyRustLinkedResourcesEnv(links, undefined, output('eu-west-1'))) as Output<Record<string, string>>);

    expect(await withRegion([queue])).toMatchObject({ AWS_DEFAULT_REGION: 'eu-west-1' });
    expect(await withRegion([new sst.Email()])).toMatchObject({ AWS_DEFAULT_REGION: 'eu-west-1' });
    expect(await withRegion([new sst.Postgres(database())])).not.toHaveProperty('AWS_DEFAULT_REGION');
    // envFrom still has the last word.
    expect(await resolve(all(applyRustLinkedResourcesEnv([queue], { queue: () => ({ AWS_DEFAULT_REGION: 'us-west-2' }) }, 'eu-west-1')) as Output<Record<string, string>>))
      .toMatchObject({ AWS_DEFAULT_REGION: 'us-west-2' });
  });

  it('merges what envFrom returns over the defaults', async () => {
    const { linkedEnvironment } = buildLinkedEnvironment(
      [{ resource: new sst.Postgres(database()), envFrom: () => ({ DB_MAX_CONNECTIONS: '20', DB_CONNECTION: 'postgres' }) }],
      {},
      'rust',
    );

    expect(await resolve(all(linkedEnvironment) as Output<Record<string, string>>)).toEqual({
      DB_CONNECTION: 'postgres',
      DATABASE_URL: 'postgres://postgres:p%40ss%23w%2Frd@db.internal:5432/app',
      DB_MAX_CONNECTIONS: '20',
    });
  });
});

describe('warnAboutRedisClusterMode', () => {
  const resolved = <T>(value: Output<T>) => new Promise<T>((resolve) => value.apply(resolve));

  it('warns once when a linked Redis runs in cluster mode', async () => {
    const pulumi = await import('@pulumi/pulumi');
    const warned = new Promise<string>((resolve) => {
      vi.spyOn(pulumi.log, 'warn').mockImplementation(async (message: string) => resolve(message));
    });

    try {
      const redis = new sst.Redis({ host: output('redis.internal'), port: output(6379), username: output('default'), password: output('t') });
      Object.assign(redis, { nodes: { cluster: { clusterEnabled: output(true) } } });
      applyRustLinkedResourcesEnv([redis]);

      expect(await warned).toContain('cluster: false');
      expect(pulumi.log.warn).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('leaves PHP apps alone, whose worker doesn\'t read its signals that way', async () => {
    const pulumi = await import('@pulumi/pulumi');
    const warn = vi.spyOn(pulumi.log, 'warn').mockResolvedValue();

    try {
      const redis = new sst.Redis({ host: output('redis.internal'), port: output(6379), username: output('default'), password: output('t') });
      Object.assign(redis, { nodes: { cluster: { clusterEnabled: output(true) } } });
      const { linkedEnvironment } = buildLinkedEnvironment([redis], {}, 'php');
      await resolve(all(linkedEnvironment) as Output<Record<string, string>>);

      expect(warn).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('stays quiet for a Redis without cluster mode, or without nodes', async () => {
    expect(await resolved(warnAboutRedisClusterMode({ nodes: { cluster: { clusterEnabled: output(false) } } }))).toBe(false);
    expect(await resolved(warnAboutRedisClusterMode({}))).toBe(false);
  });

  it('skips the check in sst dev, where nodes.cluster throws, and rethrows other errors', async () => {
    const throwing = (message: string) => ({
      nodes: {
        get cluster(): never {
          throw new Error(message);
        },
      },
    });

    expect(await resolved(warnAboutRedisClusterMode(throwing('Cannot access `nodes.cluster` in dev mode.')))).toBe(false);
    expect(() => warnAboutRedisClusterMode(throwing('something else'))).toThrow('something else');
  });
});
