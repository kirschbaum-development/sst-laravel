import { describe, expect, it, vi } from 'vitest';
import { output } from '@pulumi/pulumi';

// SST installs these modules in the consuming app's .sst directory.
vi.mock('../../../../.sst/platform/src/components/component.js', () => ({ Component: class {} }));
vi.mock('../../../../.sst/platform/src/components/aws/email.js', () => ({ Email: class {} }));
vi.mock('../../../../.sst/platform/src/components/aws/mysql.js', () => ({ Mysql: class {} }));
vi.mock('../../../../.sst/platform/src/components/aws/postgres.js', () => ({ Postgres: class {} }));
vi.mock('../../../../.sst/platform/src/components/aws/redis.js', () => ({ Redis: class {} }));
vi.mock('../../../../.sst/platform/src/components/aws/queue.js', () => ({ Queue: class {} }));
vi.mock('../../../../.sst/platform/src/components/aws/aurora.js', () => ({ Aurora: class {} }));
vi.mock('../../../../.sst/platform/src/components/aws/bucket.js', () => ({ Bucket: class {} }));
vi.mock('../../../../.sst/platform/src/components/secret.js', () => ({ Secret: class {} }));

import { envFileObjectKey } from '../src/env-file';

const key = (inputs: Parameters<typeof envFileObjectKey>[0]) =>
  new Promise<string>((resolve) => output(envFileObjectKey(inputs)).apply(resolve));

const php = {
  envFilePath: '/x/.env',
  sourcePath: '/x/.env.production',
  fingerprint: 'abc',
  autoInject: true,
  appUrl: 'https://example.com',
  logFormatter: 'Monolog\\Formatter\\JsonFormatter',
  linkedEnvironment: { DB_HOST: 'db', DB_PASSWORD: 'p' },
  linkedSecrets: [],
  storage: { bucket: 'b', region: 'us-east-1', partition: 'aws', secretName: 's' },
  runtimeEnvironment: { REVERB_HOST: 'ws' },
};

describe('envFileObjectKey', () => {
  // A new key gives every service a new task definition. This one is what
  // 0.8.1 computed for these inputs: a PHP app's key must not change.
  it("keeps a PHP app's key", async () => {
    expect(await key(php)).toBe('env/33b4d38e0fff2a911d7138c3d6b69688393ef015809202f9b6fd30384101e2f7.env');
  });

  it('gives a Laravel Rust app a key of its own', async () => {
    expect(await key({ ...php, runtime: 'rust', logFormat: 'json' })).not.toBe(await key(php));
  });
});
