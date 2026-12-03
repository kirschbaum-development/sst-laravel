import { all, log, Output, output, secret } from '@pulumi/pulumi';
import type { Input } from '@pulumi/pulumi';
import { Aurora, Bucket, Email, Mysql, Postgres, Queue, Redis } from './sst-platform.js';
import type { EnvCallback, EnvCallbacks } from './laravel-env.js';
import { getPlanetScaleProperties, PlanetScaleProperties } from './planetscale-env.js';
import { buildDatabaseUrl, encodeUrlPart, RedisClusterNodes } from './rust-env.js';

type EnvType = Record<string, string | Output<string>>;

/** The CA bundle of the Go image, which PlanetScale's certificates chain to. */
const CA_BUNDLE = '/etc/ssl/certs/ca-certificates.crt';

/**
 * `DATABASE_URL` for Laravel Go's drivers: pgx for `postgres://`, the Go
 * MySQL driver for `mysql://`. Both decode the user, password, and database
 * from the URL. Unlike Laravel Rust, no `DB_CONNECTION`: in Laravel Go it
 * names one of the app's own connections (`cfg.Database.Connections`), and
 * `DATABASE_URL` is the default one.
 */
function databaseEnv(scheme: 'postgres' | 'mysql', database: {
  host: Input<string>;
  port: Input<number | string>;
  database: Input<string>;
  username: Input<string>;
  password: Input<string>;
}, query?: Input<Record<string, string>>): EnvType {
  return {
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
 * pgx's `sslmode=verify-full` against the image's CA bundle for Postgres,
 * and the Go MySQL driver's `tls=true`, which checks against the system's
 * certificates, for MySQL.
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
    : { tls: 'true' })));
}

/**
 * The go-redis URL of an ElastiCache Redis: TLS (`rediss://`, SST always
 * enables it) and the auth token. Without a database, so Laravel Go keeps
 * its queue (`REDIS_DB`, 0) and its cache (`REDIS_CACHE_DB`, 1) apart; in
 * cluster mode, which only has database 0, with `/0`, which both then use.
 */
export function buildGoRedisUrl(parts: { host: string; port: string | number; username?: string; password?: string; cluster?: boolean }): string {
  const credentials = parts.password
    ? `${parts.username ? encodeUrlPart(parts.username) : ''}:${encodeUrlPart(parts.password)}@`
    : '';

  return `rediss://${credentials}${parts.host}:${parts.port}${parts.cluster ? '/0' : ''}`;
}

/**
 * Whether the linked Redis runs in cluster mode. `sst.aws.Redis` does by
 * default. In `sst dev`, `nodes.cluster` throws (the Redis is a local one),
 * so it doesn't; any other error is rethrown.
 */
export function redisClusterMode(redis: RedisClusterNodes): Output<boolean> {
  let cluster: { clusterEnabled?: Input<boolean> } | undefined;

  try {
    cluster = redis.nodes?.cluster;
  } catch (error) {
    if (error instanceof Error && error.message.includes('in dev mode')) {
      return output(false);
    }
    throw error;
  }

  return output(cluster?.clusterEnabled ?? false).apply(Boolean);
}

/**
 * Laravel Go connects to `REDIS_URL` as to one server, so a Redis in cluster
 * mode works while all its keys are on one shard (`sst.aws.Redis`'s
 * default, one node), and only with database 0. Returns whether it warned,
 * for tests.
 */
export function warnAboutGoRedisClusterMode(enabled: Output<boolean>): Output<boolean> {
  return enabled.apply((cluster) => {
    if (cluster) {
      log.warn('A Redis in cluster mode is linked. Laravel Go connects to it as to one server, which works while it has one shard (the default), and only with database 0: REDIS_URL names it, so the cache, the queue, and Redis sessions share it, and flushing the cache (cache:clear) empties the queue and logs everyone out. Use a Redis with `cluster: false` to keep them apart. Cluster mode can\'t be turned off on an existing one: create a new one under another name, which starts empty. See docs/go.md (Linked resources).');
    }
    return cluster;
  });
}

function isDatabase(link: unknown): link is Postgres | Mysql | Aurora {
  return link instanceof Postgres || link instanceof Mysql || link instanceof Aurora;
}

/**
 * The variables a Laravel Go app reads for the linked resources. Laravel Go
 * connects with URLs (`DATABASE_URL`, `REDIS_URL`), so the passwords are
 * encoded into them; AWS services use the task role, which Laravel Go's AWS
 * clients find themselves, so no keys are set.
 */
export function applyGoLinkedResourcesEnv(links: unknown[], callbacks?: EnvCallbacks, region?: Input<string>): EnvType {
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
      const cluster = warnAboutGoRedisClusterMode(redisClusterMode(link));

      merge({
        REDIS_URL: secret(all([link.host, link.port, link.username, link.password, cluster]).apply(([host, port, username, password, clustered]) =>
          buildGoRedisUrl({ host, port, username, password, cluster: clustered }))),
      }, callbacks?.redis, link);
    } else if (link instanceof Email) {
      merge({ MAIL_MAILER: 'ses' }, callbacks?.email, link);
    } else if (link instanceof Queue) {
      // A queue name that is a URL is used as it is (no SQS_PREFIX needed).
      merge({ SQS_QUEUE: link.url }, callbacks?.queue, link);
    } else if (link instanceof Bucket) {
      merge({ FILESYSTEM_DISK: 's3', AWS_BUCKET: link.name }, undefined, link);
    }
  }

  // Laravel Go's SQS, SES, and S3 clients take AWS_DEFAULT_REGION over the
  // region they'd find, and a new app's .env sets us-east-1.
  if (region && links.some((link) => link instanceof Queue || link instanceof Email || link instanceof Bucket)) {
    environment = { AWS_DEFAULT_REGION: output(region), ...environment };
  }

  return environment;
}
