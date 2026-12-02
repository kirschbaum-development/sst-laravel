import { all, log, Output, output, secret } from '@pulumi/pulumi';
import type { Input } from '@pulumi/pulumi';
import { Aurora, Bucket, Email, Mysql, Postgres, Queue, Redis } from './sst-platform.js';
import type { EnvCallback, EnvCallbacks } from './laravel-env.js';
import { getPlanetScaleProperties, PlanetScaleProperties } from './planetscale-env.js';

type EnvType = Record<string, string | Output<string>>;

/** The CA bundle of the Rust image, which PlanetScale's certificates chain to. */
const CA_BUNDLE = '/etc/ssl/certs/ca-certificates.crt';

/**
 * Percent-encodes a URL part, including the characters `encodeURIComponent`
 * leaves as they are (`!'()*`), so any password or token is read back as
 * written. sqlx and redis-rs decode the user, password and database.
 */
export function encodeUrlPart(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

interface DatabaseUrlParts {
  scheme: 'postgres' | 'mysql';
  host: string;
  port: string | number;
  database: string;
  username: string;
  password: string;
  query?: Record<string, string>;
}

/** A sqlx connection URL, with every part that can hold any character encoded. */
export function buildDatabaseUrl(parts: DatabaseUrlParts): string {
  const query = Object.entries(parts.query ?? {})
    .map(([key, value]) => `${key}=${encodeUrlPart(value)}`)
    .join('&');

  return `${parts.scheme}://${encodeUrlPart(parts.username)}:${encodeUrlPart(parts.password)}@${parts.host}:${parts.port}/${encodeUrlPart(parts.database)}${query ? `?${query}` : ''}`;
}

/**
 * The redis-rs URL of an ElastiCache Redis: TLS (`rediss://`, SST always
 * enables it), the auth token, and database 0. Naming the database makes
 * Laravel Rust use it for the cache connection too, instead of `REDIS_CACHE_DB`
 * (1 by default): `sst.aws.Redis` runs in cluster mode by default, which only
 * has database 0.
 */
export function buildRedisUrl(parts: { host: string; port: string | number; username?: string; password?: string }): string {
  const credentials = parts.password
    ? `${parts.username ? encodeUrlPart(parts.username) : ''}:${encodeUrlPart(parts.password)}@`
    : '';

  return `rediss://${credentials}${parts.host}:${parts.port}/0`;
}

function databaseEnv(scheme: 'postgres' | 'mysql', database: {
  host: Input<string>;
  port: Input<number | string>;
  database: Input<string>;
  username: Input<string>;
  password: Input<string>;
}, query?: Input<Record<string, string>>): EnvType {
  return {
    DB_CONNECTION: scheme,
    DATABASE_URL: secret(all([database.host, database.port, database.database, database.username, database.password, query ?? {}])
      .apply(([host, port, name, username, password, values]) =>
        buildDatabaseUrl({ scheme, host, port, database: name, username, password, query: values }))),
  };
}

function applyAuroraEnv(database: Aurora): EnvType {
  const engine = (database as unknown as { engine?: unknown }).engine;

  if (typeof engine === 'string') {
    return databaseEnv(engine.includes('mysql') ? 'mysql' : 'postgres', database);
  }

  // Without engine info, decide from the port, as the PHP mapping does.
  return {
    DB_CONNECTION: database.port.apply((port) => (port === 3306 ? 'mysql' : 'postgres')),
    DATABASE_URL: secret(all([database.host, database.port, database.database, database.username, database.password])
      .apply(([host, port, name, username, password]) => buildDatabaseUrl({
        scheme: port === 3306 ? 'mysql' : 'postgres',
        host,
        port,
        database: name,
        username,
        password,
      }))),
  };
}

/**
 * PlanetScale over TLS that checks the server's certificate and host name:
 * sqlx's `sslmode=verify-full` for Postgres, `ssl-mode=VERIFY_IDENTITY` for
 * MySQL, against the given CA bundle.
 */
function applyPlanetScaleEnv(database: PlanetScaleProperties): EnvType {
  const postgres = database.engine === 'postgres';
  const ca = output(database.sslCa ?? CA_BUNDLE);

  return databaseEnv(postgres ? 'postgres' : 'mysql', {
    host: database.host,
    port: database.port ?? (postgres ? 5432 : 3306),
    database: database.database,
    username: database.username,
    password: database.password,
  }, ca.apply((path): Record<string, string> => (postgres
    ? { sslmode: 'verify-full', sslrootcert: path }
    : { 'ssl-mode': 'VERIFY_IDENTITY', 'ssl-ca': path })));
}

/** The part of `sst.aws.Redis` the cluster-mode check reads. */
export interface RedisClusterNodes {
  nodes?: { readonly cluster?: { clusterEnabled?: Input<boolean> } };
}

/**
 * `sst.aws.Redis` runs in cluster mode by default, where a command may only
 * use keys of one hash slot. Laravel Rust's queue worker reads the restart
 * signal and the paused queues from the default cache store with one MGET,
 * so when that store is this Redis, in cluster mode it logs a warning on
 * every poll, and `queue:restart` and paused queues don't reach it. The
 * env's `CACHE_STORE` isn't known here, so the warning says when it applies.
 *
 * In `sst dev`, `nodes.cluster` throws (the Redis is a local one), so there's
 * nothing to check. Any other error is rethrown.
 *
 * Returns whether it warned, for tests.
 */
export function warnAboutRedisClusterMode(redis: RedisClusterNodes): Output<boolean> {
  let cluster: { clusterEnabled?: Input<boolean> } | undefined;

  try {
    cluster = redis.nodes?.cluster;
  } catch (error) {
    if (error instanceof Error && error.message.includes('in dev mode')) {
      return output(false);
    }
    throw error;
  }

  if (cluster?.clusterEnabled === undefined) {
    return output(false);
  }

  return output(cluster.clusterEnabled).apply((enabled) => {
    if (enabled) {
      log.warn('A Redis in cluster mode is linked. If the app\'s cache store is this Redis (CACHE_STORE=redis), Laravel Rust\'s queue worker reads its restart signal and paused queues with one command over several keys, which cluster mode refuses (CrossSlot): it logs a warning on every poll, and `queue:restart` and paused queues don\'t reach it. Use a Redis with `cluster: false`. Cluster mode can\'t be turned off on an existing one: adding `cluster: false` to it fails the deploy, so create a new one under another name, which starts empty. See docs/rust.md (Linked resources).');
    }
    return Boolean(enabled);
  });
}

function isDatabase(link: unknown): link is Postgres | Mysql | Aurora {
  return link instanceof Postgres || link instanceof Mysql || link instanceof Aurora;
}

/**
 * The variables a Laravel Rust app reads for the linked resources. Laravel
 * Rust connects with URLs (`DATABASE_URL`, `REDIS_URL`), so the passwords
 * are encoded into them; AWS services use the task role through the AWS
 * SDK's default credentials, so no keys are set.
 */
export function applyRustLinkedResourcesEnv(links: unknown[], callbacks?: EnvCallbacks, region?: Input<string>): EnvType {
  let environment: EnvType = {};
  const merge = (values: EnvType, callback: EnvCallback | undefined, link: unknown) => {
    environment = { ...environment, ...values, ...((callback ? callback(link) : {}) as EnvType) };
  };

  for (const link of links) {
    const planetscale = getPlanetScaleProperties(link);

    if (planetscale) {
      merge(applyPlanetScaleEnv(planetscale), callbacks?.planetscale, link);
    } else if (isDatabase(link)) {
      const values = link instanceof Aurora
        ? applyAuroraEnv(link)
        : databaseEnv(link instanceof Mysql ? 'mysql' : 'postgres', link);

      merge(values, link instanceof Mysql ? callbacks?.mysql : callbacks?.postgres, link);
    } else if (link instanceof Redis) {
      warnAboutRedisClusterMode(link);
      merge({
        REDIS_URL: secret(all([link.host, link.port, link.username, link.password]).apply(([host, port, username, password]) =>
          buildRedisUrl({ host, port, username, password }))),
      }, callbacks?.redis, link);
    } else if (link instanceof Email) {
      merge({ MAIL_MAILER: 'ses' }, callbacks?.email, link);
    } else if (link instanceof Queue) {
      merge({ SQS_QUEUE: link.url }, callbacks?.queue, link);
    } else if (link instanceof Bucket) {
      merge({ FILESYSTEM_DISK: 's3', AWS_BUCKET: link.name }, undefined, link);
    }
  }

  // Laravel Rust's SQS, SES, and S3 clients take AWS_DEFAULT_REGION over
  // the region the SDK finds, and a new app's .env sets us-east-1.
  if (region && links.some((link) => link instanceof Queue || link instanceof Email || link instanceof Bucket)) {
    environment = { AWS_DEFAULT_REGION: output(region), ...environment };
  }

  return environment;
}
