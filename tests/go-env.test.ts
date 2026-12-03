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

import { applyGoLinkedResourcesEnv, buildGoRedisUrl, redisClusterMode } from '../src/go-env';
import { buildLinkedEnvironment } from '../src/links';

const resolve = <T>(value: Output<T>) => new Promise<T>((done) => value.apply((result) => { done(result); }));
const env = (links: unknown[]) => resolve(all(applyGoLinkedResourcesEnv(links)) as Output<Record<string, string>>);
const database = (values: Record<string, unknown> = {}) => ({
  host: output('db.internal'),
  port: output(5432),
  database: output('app'),
  username: output('postgres'),
  password: output('p@ss#w/rd'),
  ...values,
});
const redis = (cluster?: boolean) => {
  const resource = new sst.Redis({ host: output('redis.internal'), port: output(6379), username: output('default'), password: output('t#k') });

  if (cluster !== undefined) {
    Object.assign(resource, { nodes: { cluster: { clusterEnabled: output(cluster) } } });
  }

  return resource;
};

describe('buildGoRedisUrl', () => {
  it('connects over TLS with the auth token, without a database unless in cluster mode', () => {
    expect(buildGoRedisUrl({ host: 'redis.internal', port: 6379, username: 'default', password: '!&#$^<>-Tok' }))
      .toBe('rediss://default:%21%26%23%24%5E%3C%3E-Tok@redis.internal:6379');
    expect(buildGoRedisUrl({ host: 'redis.internal', port: 6379, password: '', cluster: true })).toBe('rediss://redis.internal:6379/0');
  });
});

describe('applyGoLinkedResourcesEnv', () => {
  it('connects to Postgres and MySQL with DATABASE_URL alone, kept secret', async () => {
    const postgres = applyGoLinkedResourcesEnv([new sst.Postgres(database())]);

    // DB_CONNECTION names one of the app's own connections in Laravel Go.
    expect(await env([new sst.Postgres(database())])).toEqual({
      DATABASE_URL: 'postgres://postgres:p%40ss%23w%2Frd@db.internal:5432/app',
    });
    expect(await isSecret(output(postgres.DATABASE_URL))).toBe(true);
    expect(await env([new sst.Mysql(database({ port: output(3306) }))])).toEqual({
      DATABASE_URL: 'mysql://postgres:p%40ss%23w%2Frd@db.internal:3306/app',
    });
  });

  it('tells an Aurora engine by its engine, or else its port', async () => {
    expect(await env([new sst.Aurora({ ...database(), engine: 'mysql' })])).toEqual({ DATABASE_URL: 'mysql://postgres:p%40ss%23w%2Frd@db.internal:5432/app' });
    expect(await env([new sst.Aurora(database({ port: output(3306) }))])).toEqual({ DATABASE_URL: 'mysql://postgres:p%40ss%23w%2Frd@db.internal:3306/app' });
  });

  it('verifies the certificate and host name of PlanetScale', async () => {
    const planetscale = (properties: Record<string, unknown>) => ({
      getSSTLink: () => ({ properties: { provider: 'planetscale', host: 'aws.connect.psdb.cloud', database: 'app', username: 'u', password: 'pscale_pw_#', ...properties } }),
    });

    expect(await env([planetscale({})])).toEqual({
      DATABASE_URL: 'mysql://u:pscale_pw_%23@aws.connect.psdb.cloud:3306/app?tls=true',
    });
    expect(await env([planetscale({ engine: 'postgres', sslCa: '/etc/ssl/ps.pem', port: 6432 })])).toEqual({
      DATABASE_URL: 'postgres://u:pscale_pw_%23@aws.connect.psdb.cloud:6432/app?sslmode=verify-full&sslrootcert=%2Fetc%2Fssl%2Fps.pem',
    });
  });

  it('connects to Redis over TLS, and to the AWS services with the task role', async () => {
    expect(await env([
      redis(false),
      new sst.Email(),
      new sst.Queue({ url: output('https://sqs.us-east-1.amazonaws.com/123456789012/jobs') }),
      new sst.Bucket({ name: output('uploads') }),
    ])).toEqual({
      REDIS_URL: 'rediss://default:t%23k@redis.internal:6379',
      MAIL_MAILER: 'ses',
      SQS_QUEUE: 'https://sqs.us-east-1.amazonaws.com/123456789012/jobs',
      FILESYSTEM_DISK: 's3',
      AWS_BUCKET: 'uploads',
    });
  });

  it('names database 0 of a Redis in cluster mode, and warns once', async () => {
    const pulumi = await import('@pulumi/pulumi');
    const warned = new Promise<string>((done) => {
      vi.spyOn(pulumi.log, 'warn').mockImplementation(async (message: string) => done(message));
    });

    try {
      expect(await env([redis(true)])).toEqual({ REDIS_URL: 'rediss://default:t%23k@redis.internal:6379/0' });
      expect(await warned).toContain('cluster: false');
      expect(pulumi.log.warn).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("sets the deploy region for the AWS services, over the new app's us-east-1", async () => {
    const queue = new sst.Queue({ url: output('https://sqs.eu-west-1.amazonaws.com/123456789012/jobs') });
    const withRegion = (links: unknown[]) => resolve(all(applyGoLinkedResourcesEnv(links, undefined, output('eu-west-1'))) as Output<Record<string, string>>);

    expect(await withRegion([queue])).toMatchObject({ AWS_DEFAULT_REGION: 'eu-west-1' });
    expect(await withRegion([new sst.Postgres(database())])).not.toHaveProperty('AWS_DEFAULT_REGION');
  });

  it('is what buildLinkedEnvironment uses for a Laravel Go app, with envFrom over it', async () => {
    const { linkedEnvironment } = buildLinkedEnvironment(
      [{ resource: new sst.Postgres(database()), envFrom: () => ({ DB_MAX_CONNECTIONS: '20' }) }],
      {},
      'go',
    );

    expect(await resolve(all(linkedEnvironment) as Output<Record<string, string>>)).toEqual({
      DATABASE_URL: 'postgres://postgres:p%40ss%23w%2Frd@db.internal:5432/app',
      DB_MAX_CONNECTIONS: '20',
    });
  });
});

describe('redisClusterMode', () => {
  it('is false without nodes, and in sst dev, where nodes.cluster throws; other errors are rethrown', async () => {
    const throwing = (message: string) => ({
      nodes: {
        get cluster(): never {
          throw new Error(message);
        },
      },
    });

    expect(await resolve(redisClusterMode({}))).toBe(false);
    expect(await resolve(redisClusterMode(throwing('Cannot access `nodes.cluster` in dev mode.')))).toBe(false);
    expect(() => redisClusterMode(throwing('something else'))).toThrow('something else');
  });
});
