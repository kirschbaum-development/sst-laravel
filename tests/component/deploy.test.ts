/**
 * Mock deploys of LaravelService against a real SST platform, with Pulumi
 * mocks in place of AWS. Run with `npm run test:component`, which copies the
 * package into a folder next to the platform before running this file there.
 *
 * Each scenario's resources are compared to a snapshot in `__snapshots__`,
 * so a refactor that changes what gets deployed shows up as a diff.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import * as pulumi from '@pulumi/pulumi';
import { checkImageInputs } from './provider-rpc';

// Same type and name as the real dynamic resource. Vitest rewrites the
// dynamic imports in its provider, which Pulumi can't serialize; SST's
// bundle keeps them native.
vi.mock('./pkg/@kirschbaum-development/sst-laravel/src/env-file-resource', async (importOriginal) => {
  const { CustomResource } = await import('@pulumi/pulumi');

  class EnvFile extends CustomResource {
    constructor(name: string, args: Record<string, unknown>, opts: pulumi.CustomResourceOptions) {
      super('pulumi-nodejs:dynamic:Resource', `${name}.sst.aws.EnvFile`, {
        ...args,
        ssm: undefined,
        ignoredVariables: undefined,
        ...(args.runtime ? { publicVariables: undefined, appUrlStatus: undefined } : {}),
      }, opts);
    }
  }

  return { ...(await importOriginal<object>()), EnvFile };
});

vi.mock('@aws-sdk/client-secrets-manager', () => ({
  SecretsManagerClient: class {
    async send() {
      return { SecretString: JSON.stringify({ APP_KEY: 'base64:test' }) };
    }
  },
  GetSecretValueCommand: class {},
  PutSecretValueCommand: class {},
  CreateSecretCommand: class {},
  DeleteSecretCommand: class {},
  DescribeSecretCommand: class {},
  ListSecretsCommand: class {},
  ResourceNotFoundException: class extends Error {},
}));

const ROOT = __dirname;
const PACKAGE = path.join(ROOT, 'pkg/@kirschbaum-development/sst-laravel');
const SNAPSHOTS = process.env.SST_LARAVEL_SNAPSHOTS!;

/** The marker Pulumi puts on secret values it serializes. */
const SECRET_SIG = '4dabf18193072939515e22adb298388d';

interface Recorded {
  type: string;
  name: string;
  inputs: Record<string, unknown>;
  parent?: string;
  aliases?: string[];
  dependsOn?: string[];
  retainOnDelete?: boolean;
}

const resources = new Map<string, Recorded>();
let full: any;
let rustApp: any;
let goApp: any;

const vpc = {
  id: 'vpc-1',
  securityGroups: ['sg-1'],
  containerSubnets: ['subnet-private'],
  loadBalancerSubnets: ['subnet-public'],
  cloudmapNamespaceId: 'ns-1',
  cloudmapNamespaceName: 'local',
};

const cert = 'arn:aws:acm:us-east-1:123456789012:certificate/test';

/** Resolves once no resource has been registered for a second. */
async function settle() {
  let count = -1;

  while (count !== resources.size) {
    count = resources.size;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

function startSstServer(): Promise<string> {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const { method } = JSON.parse(body);
      res.end(JSON.stringify(
        method === 'Provider.Aws.Bootstrap'
          ? {
              result: {
                asset: 'asset-bucket',
                assetEcrRegistryId: '123456789012',
                assetEcrUrl: '123456789012.dkr.ecr.us-east-1.amazonaws.com/sst-asset',
                state: 'state-bucket',
                appsyncHttp: '',
                appsyncRealtime: '',
              },
            }
          : { error: `rpc: can't find ${method}` },
      ));
    });
  });
  server.unref();

  return new Promise((resolve) => server.listen(0, () => {
    resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
  }));
}

beforeAll(async () => {
  process.env.SST_SERVER = await startSstServer();
  process.env.SST_LARAVEL_PACKAGE_ROOT = PACKAGE;

  pulumi.runtime.setMocks({
    newResource(args) {
      const recorded = resources.get(args.name) ?? { type: args.type, name: args.name, inputs: {} };
      recorded.inputs = args.inputs;
      resources.set(args.name, recorded);

      // What the EnvFile provider returns after uploading the environment.
      const uploaded = args.type === 'pulumi-nodejs:dynamic:Resource' && args.inputs.storage
        ? { ssm: { MULTILINE_KEY: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:test:MULTILINE_KEY::v1' } }
        : {};
      // A Laravel Rust app's env file: its public variables, and the
      // `APP_URL=http://localhost:8000` of a new app's .env.
      const rust = args.type === 'pulumi-nodejs:dynamic:Resource' && (args.inputs.runtime === 'rust' || args.inputs.runtime === 'go')
        ? { publicVariables: { VITE_FROM_FILE: 'file', VITE_FROM_VARS: 'file-loses' }, appUrlStatus: 'loopback' }
        : {};

      return {
        id: `${args.name}-id`,
        state: {
          ...args.inputs,
          ...uploaded,
          ...rust,
          arn: `arn:aws:mock:us-east-1:123456789012:${args.name}`,
          name: args.inputs.name ?? args.name,
          dnsName: `${args.name}.elb.amazonaws.com`,
          ref: `${args.name}-ref`,
          digest: 'sha256:test',
        },
      };
    },
    call(args) {
      const token = args.token;
      if (token.includes('getCallerIdentity')) return { accountId: '123456789012', arn: 'arn:aws:iam::123456789012:user/test', userId: 'test' };
      if (token.includes('getRegion')) return { name: 'us-east-1', region: 'us-east-1', id: 'us-east-1' };
      if (token.includes('getPartition')) return { partition: 'aws', dnsSuffix: 'amazonaws.com' };
      if (token.includes('getAuthorizationToken')) return { proxyEndpoint: 'https://123456789012.dkr.ecr.us-east-1.amazonaws.com', password: 'test', userName: 'AWS' };
      if (token.includes('getPolicyDocument')) return { json: '{}' };
      if (token.includes('getAvailabilityZones')) return { names: ['us-east-1a', 'us-east-1b'], zoneIds: ['use1-az1', 'use1-az2'] };
      return {};
    },
  }, 'app', 'dev', false);

  const g = globalThis as Record<string, unknown>;
  g.$app = { name: 'app', stage: 'dev', removal: 'remove', protect: false, providers: { aws: { region: 'us-east-1' }, 'docker-build': { version: '0.0.14' } } };
  g.$dev = false;
  g.$cli = { paths: { root: ROOT, work: path.join(ROOT, '.sst'), platform: path.join(ROOT, '.sst/platform') }, command: 'deploy', state: { version: {} } };
  g.$util = pulumi;
  g.$output = pulumi.output;
  g.$resolve = pulumi.all;
  g.$apply = pulumi.apply;
  g.$interpolate = pulumi.interpolate;
  g.$concat = pulumi.concat;
  g.$jsonParse = pulumi.jsonParse;
  g.$jsonStringify = pulumi.jsonStringify;
  g.aws = await import('@pulumi/aws');
  const component = await import('./.sst/platform/src/components/component.js');
  g.$transform = component.$transform;
  g.$asset = component.$asset;
  g.sst = await import('./.sst/platform/src/components/index.js');

  fs.writeFileSync(path.join(ROOT, '.env.dev'), 'APP_KEY=base64:test\nAPP_NAME="My App"\n');
  fs.writeFileSync(path.join(ROOT, 'deploy.sh'), '#!/bin/sh\nphp artisan migrate --force\n');
  fs.writeFileSync(path.join(ROOT, '.dockerignore'), '# user rules\nnode_modules\n.env*\ncustom-exclusion\n');

  const { EcsEventRecorder, LaravelService, RemoteEnvVault } = await import('./pkg/@kirschbaum-development/sst-laravel/laravel-sst.js');
  const sst = g.sst as any;

  await pulumi.runtime.runInPulumiStack(async () => {
    pulumi.runtime.registerStackTransformation((args) => {
      const recorded = resources.get(args.name) ?? { type: args.type, name: args.name, inputs: {} };
      recorded.parent = (args.opts.parent as any)?.__name;
      recorded.retainOnDelete = args.opts.retainOnDelete;
      // `rootStackResource` is undefined: an alias with a `parent` key set to
      // it means the root stack, one without the key the current parent.
      recorded.aliases = (args.opts.aliases as any[] | undefined)?.map((alias) =>
        typeof alias === 'string'
          ? alias
          : JSON.stringify({
              ...alias,
              ...('parent' in alias ? { parent: alias.parent?.__name ?? 'root stack' } : {}),
            }),
      );
      // Some dependencies are promises of resources created later.
      const dependsOn = [args.opts.dependsOn ?? []].flat() as any[];
      recorded.dependsOn = undefined;
      void Promise.all(dependsOn).then((resolved) => {
        recorded.dependsOn = resolved.length ? resolved.map((resource) => resource.__name).sort() : undefined;
      });
      resources.set(args.name, recorded);
      return undefined;
    });

    // Everything at once: domains, load balancer options, background tasks,
    // several workers, Reverb, an env file with a linked database, and
    // `vars` given as an Output.
    full = new LaravelService('Full', {
      vpc,
      link: [
        new sst.Linkable('FullDatabase', {
          properties: { provider: 'planetscale', host: 'db.example.com', database: 'app', username: 'app', password: 'secret' },
        }),
      ],
      permissions: [{ actions: ['s3:GetObject'], resources: ['*'] }],
      config: {
        php: 8.3,
        phpExtensions: pulumi.output(['imagick', 'pdo_pgsql']),
        buildCommands: pulumi.output(['printf "%s\\n" "it\'s custom" > /etc/sst-laravel-custom']),
        environment: { file: '.env.dev', vars: pulumi.output({ FROM_OUTPUT: 'yes' }) },
        deployment: { script: 'deploy.sh' },
      },
      web: {
        size: 'medium',
        horizon: true,
        healthCheck: { path: '/up' },
        domain: { name: 'example.com', dns: false, cert },
        loadBalancer: { ingressCidrs: ['10.0.0.0/8', '2400:cb00::/32'], accessLogs: true },
      },
      workers: [
        { name: 'queue', horizon: true, scheduler: true, size: 'small' },
        { name: 'pulse', tasks: { pulse: { command: 'php artisan pulse:work' } }, advanced: { architecture: 'arm64', executionRole: 'pulse-execution-role' } },
      ],
      reverb: { domain: { name: 'ws.example.com', dns: false, cert } },
    });

    // The environment from AWS Secrets Manager.
    new LaravelService('Vault', {
      vpc,
      config: { environment: { secrets: new RemoteEnvVault('VaultEnv'), kms: true } },
      web: {},
    });

    // The environment copied into the image, as before 0.8.
    new LaravelService('Baked', {
      vpc,
      config: { environment: { file: '.env.dev', inImage: true } },
      web: {},
    });

    // The smallest app: one web container, no environment file.
    new LaravelService('Mini', { vpc, web: {} });

    // An sst.aws.Vpc without NAT: containers in the public subnets, with a public IP.
    new LaravelService('Net', { vpc: new sst.aws.Vpc('NetVpc'), web: {}, workers: [{ name: 'queue' }] });

    // A worker behind its own load balancer, OPcache off.
    new LaravelService('Custom', {
      vpc,
      config: { opcache: false },
      workers: [{
        name: 'api',
        advanced: {
          loadBalancer: { ports: [{ listen: '80/http', forward: '8080/http' }] },
          transform: {
            image: (args: any, opts: pulumi.CustomResourceOptions) => {
              args.labels = { 'user-image-hook': 'preserved' };
              opts.customTimeouts = { create: '30m' };
            },
            service: { deploymentMinimumHealthyPercent: 50 },
          },
        },
      }],
    });

    // A Laravel Rust app without a domain: the load balancer's URL replaces
    // the env file's localhost APP_URL. A PlanetScale Postgres database, the
    // scheduler on web, a queue worker, and VITE_* values in the env file
    // and in vars.
    fs.writeFileSync(path.join(ROOT, '.env.rust'), 'APP_KEY=base64:test\nAPP_URL=http://localhost:8000\nVITE_FROM_FILE=file\n');
    rustApp = new LaravelService('RustApp', {
      type: 'rust',
      vpc,
      link: [
        new sst.Linkable('RustAppDatabase', {
          properties: { provider: 'planetscale', engine: 'postgres', host: 'db.example.com', database: 'app', username: 'app', password: 'p@ss#word/1' },
        }),
      ],
      config: {
        rust: { binary: 'example-app', version: '1.100' },
        buildCommands: ['true'],
        environment: { file: '.env.rust', vars: { VITE_FROM_VARS: 'vars' } },
      },
      web: { scheduler: true, healthCheck: { interval: '10 seconds' } },
      workers: [{ name: 'queue', queue: { connection: 'sqs', queues: ['high', 'default'], concurrency: 4 } }],
    });

    // A Laravel Rust app with a linked database and no environment config,
    // whose domain is in advanced.loadBalancer.
    new LaravelService('RustLinked', {
      type: 'rust',
      vpc,
      link: [new sst.Linkable('RustLinkedDatabase', {
        properties: { provider: 'planetscale', host: 'db.example.com', database: 'app', username: 'app', password: 'secret' },
      })],
      web: {
        advanced: {
          loadBalancer: {
            domain: { name: 'adv.example.com', dns: false, cert },
            ports: [{ listen: '80/http', forward: '8080/http' }, { listen: '443/https', forward: '8080/http' }],
          },
        },
      },
    });

    // A Laravel Rust app with a domain, without an env file or links.
    new LaravelService('RustSite', { type: 'rust', vpc, web: { domain: { name: 'rust.example.com', dns: false, cert } } });

    // A Laravel Go app without a domain: a PlanetScale MySQL database, an env
    // file with the localhost APP_URL of a new app, and a worker that runs
    // the queue worker and the scheduler.
    // With a PHP habit (DB_CONNECTION=pgsql) and an image variable in the
    // YAML style only godotenv reads.
    fs.writeFileSync(path.join(ROOT, '.env.go'), 'APP_KEY=base64:test\nAPP_URL=http://localhost:8000\nVITE_FROM_FILE=file\nDB_CONNECTION=pgsql\nSERVER_PORT: 9000\n');
    goApp = new LaravelService('GoApp', {
      type: 'go',
      vpc,
      link: [
        new sst.Linkable('GoAppDatabase', {
          properties: { provider: 'planetscale', host: 'db.example.com', database: 'app', username: 'app', password: 'p@ss#word/1' },
        }),
      ],
      config: {
        go: { version: '1.27' },
        environment: { file: '.env.go', vars: { VITE_FROM_VARS: 'vars' } },
      },
      web: {},
      workers: [{ name: 'queue', queue: { concurrency: 8 }, scheduler: true }],
    });

    // A Laravel Go app with a domain, without an env file or links.
    new LaravelService('GoSite', { type: 'go', vpc, web: { domain: { name: 'go.example.com', dns: false, cert } } });

    // The ECS events of a cluster that LaravelService didn't create.
    new EcsEventRecorder('TasksEvents', { cluster: new sst.aws.Cluster('Tasks', { vpc }) });

    await settle();
  });
});

/** Unwraps Pulumi secrets and parses JSON strings, so snapshot diffs are readable. */
function normalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(normalize);
  }

  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;

    if (object[SECRET_SIG]) {
      return { secret: normalize(object.value) };
    }

    return Object.fromEntries(
      Object.keys(object).sort().map((key) => [key, normalize(object[key])]),
    );
  }

  if (typeof value === 'string' && /^[[{]/.test(value)) {
    try {
      return normalize(JSON.parse(value));
    } catch {
      return value;
    }
  }

  return value;
}

/** The resources of one scenario: the names SST prefixes with its name. */
function snapshot(prefix: string): string {
  const entries = [...resources.values()]
    .filter((resource) => resource.name.startsWith(prefix))
    .sort((a, b) => `${a.type} ${a.name}`.localeCompare(`${b.type} ${b.name}`))
    .map(({ inputs, ...resource }) => ({ ...resource, inputs: normalize(inputs) }));

  return JSON.stringify(entries, null, 2)
    .replaceAll(ROOT, '<root>')
    // The random suffix SST adds to physical names (8 of its "pretty" letters).
    .replace(/-[abcdefhkmnorstuvwxz]{8}(?![A-Za-z0-9])/g, '-<random>')
    // The env file's key hashes the bucket name, random here too.
    .replace(/env\/[0-9a-f]{64}\.env/g, 'env/<hash>.env')
    + '\n';
}

function find(type: string, name: string): Recorded {
  const resource = resources.get(name);
  expect(resource?.type, `${type} ${name}`).toBe(type);
  return resource!;
}

function containerEnvironment(taskDefinition: string): Record<string, string> {
  const definitions = normalize(find('aws:ecs/taskDefinition:TaskDefinition', taskDefinition).inputs.containerDefinitions) as any;
  const container = (definitions.secret ?? definitions)[0];

  return Object.fromEntries(container.environment.map((variable: any) => [variable.name, variable.value]));
}

function buildArgs(image: string): Record<string, string> {
  return find('docker-build:index:Image', image).inputs.buildArgs as Record<string, string>;
}

describe.each(['Full', 'Vault', 'Mini', 'Net', 'Custom', 'RustApp', 'RustSite', 'RustLinked', 'GoApp', 'GoSite'])('%s resources', (scenario) => {
  it('match the snapshot', async () => {
    await expect(snapshot(scenario)).toMatchFileSnapshot(
      path.join(SNAPSHOTS, `${scenario.toLowerCase()}.json`),
    );
  });
});

describe('nodes', () => {
  it('exposes the cluster and every service', () => {
    expect(full.nodes.cluster.constructor.name).toBe('Cluster');
    expect(full.nodes.web.constructor.name).toBe('Service');
    expect(full.nodes.reverb.constructor.name).toBe('Service');
    expect(Object.keys(full.nodes.workers)).toEqual(['queue', 'pulse']);
  });

  it('exports the exact managed service and task definition ARNs for verification', async () => {
    const deployment = await new Promise<any>((resolve) => pulumi.output(full.deployment).apply(resolve));
    expect(deployment).toMatchObject({ version: 1, app: 'app', stage: 'dev', taskDefinitions: [] });
    expect(deployment.services).toHaveLength(4);
    expect(deployment.services.map((service: any) => service.taskDefinition)).toEqual([
      'arn:aws:mock:us-east-1:123456789012:Full-WebTask',
      'arn:aws:mock:us-east-1:123456789012:Full-queueTask',
      'arn:aws:mock:us-east-1:123456789012:Full-pulseTask',
      'arn:aws:mock:us-east-1:123456789012:Full-ReverbTask',
    ]);
  });
});

describe('deployed configuration', () => {
  it('passes shared image customization to web, every worker, and Reverb', () => {
    for (const name of ['Full-WebImageFull-Web', 'Full-queueImageFull-queue', 'Full-pulseImageFull-pulse', 'Full-ReverbImageFull-Reverb']) {
      expect(buildArgs(name)).toMatchObject({
        PHP_EXTENSIONS: 'imagick pdo_pgsql',
        BUILD_COMMANDS: expect.stringContaining("/bin/sh -c '"),
      });
      expect(buildArgs(name).BUILD_COMMANDS).toBe(buildArgs('Full-WebImageFull-Web').BUILD_COMMANDS);
    }
    expect(buildArgs('Mini-WebImageMini-Web')).not.toHaveProperty('PHP_EXTENSIONS');
    expect(buildArgs('Mini-WebImageMini-Web')).not.toHaveProperty('BUILD_COMMANDS');
  });

  it('keeps existing provider settings and user Docker ignore rules', () => {
    expect((globalThis as any).$app.providers).toEqual({ aws: { region: 'us-east-1' }, 'docker-build': { version: '0.0.14' } });
    expect(fs.readFileSync(path.join(ROOT, '.dockerignore'), 'utf8')).toBe('# user rules\nnode_modules\n.env*\ncustom-exclusion\n\n# sst\n.sst\n\n# sst-laravel\n!.sst/laravel\n');
  });
  it('retains built images, without retaining ECS services or task definitions', () => {
    for (const resource of resources.values()) {
      if (resource.type === 'docker-build:index:Image') expect(resource.retainOnDelete).toBe(true);
      if (resource.type.startsWith('aws:ecs/')) expect(resource.retainOnDelete).not.toBe(true);
    }
  });

  it('composes user image and service hooks through SST', () => {
    expect(find('docker-build:index:Image', 'Custom-apiImageCustom-api').inputs.labels).toEqual({ 'user-image-hook': 'preserved' });
    expect(find('aws:ecs/service:Service', 'Custom-apiService').inputs.deploymentMinimumHealthyPercent).toBe(50);
  });

  it('passes the SST-selected provider Check RPC with the real generated image inputs', async () => {
    for (const name of ['Full-WebImageFull-Web', 'Full-queueImageFull-queue']) {
      const inputs = find('docker-build:index:Image', name).inputs;
      // Credentials are irrelevant to Check; never pass or report registry secrets.
      const { context, dockerfile, buildArgs, target, platforms } = inputs;
      expect(await checkImageInputs({ context, dockerfile, buildArgs, target, platforms, push: false })).toEqual([]);
    }
  });

  it('reproduces the old COPY --exclude failure in provider 0.0.14', async () => {
    const version = JSON.parse(fs.readFileSync(path.join(ROOT, '.sst/platform/package.json'), 'utf8')).dependencies['@pulumi/docker-build'];
    if (version !== '0.0.14') return;
    const failures = await checkImageInputs({ context: { location: ROOT }, dockerfile: {
      inline: '# syntax=docker/dockerfile:1\nFROM scratch\nCOPY --exclude=.sst . /app\n',
    }, push: false });
    expect(failures.some((failure: any) => /exclude/.test(failure.reason))).toBe(true);
  });
  it('passes config.environment.vars to the containers when it is an Output', () => {
    expect(containerEnvironment('Full-WebTask')).toMatchObject({
      FROM_OUTPUT: 'yes',
      NGINX_ACCESS_LOG: '/dev/null',
      REVERB_HOST: 'ws.example.com',
    });
    expect(containerEnvironment('Full-queueTask')).toMatchObject({ FROM_OUTPUT: 'yes', REVERB_HOST: 'ws.example.com' });
    expect(containerEnvironment('Full-queueTask')).not.toHaveProperty('NGINX_ACCESS_LOG');
  });

  it('builds the deploy stage with OPcache on unless config.opcache is false', () => {
    expect(find('docker-build:index:Image', 'Full-WebImageFull-Web').inputs.target).toBe('deploy');
    expect(buildArgs('Full-WebImageFull-Web')).toMatchObject({ SST_PHP_OPCACHE_ENABLE: '1', PHP_VERSION: '8.3' });
    expect(buildArgs('Full-queueImageFull-queue')).toMatchObject({ SST_PHP_OPCACHE_ENABLE: '1' });
    expect(buildArgs('Custom-apiImageCustom-api')).toMatchObject({ SST_PHP_OPCACHE_ENABLE: '0' });
  });

  it('gives each component its own build folder', () => {
    expect(buildArgs('Full-WebImageFull-Web').DEPLOY_PATH).toBe('/pkg/@kirschbaum-development/laravel/Full/deploy');
    expect(buildArgs('Mini-WebImageMini-Web').DEPLOY_PATH).toBe('/pkg/@kirschbaum-development/laravel/Mini/deploy');
    expect(buildArgs('Full-WebImageFull-Web').CUSTOM_CONF_PATH).not.toBe(buildArgs('Mini-WebImageMini-Web').CUSTOM_CONF_PATH);
  });

  it('copies the worker s6 config from the build folder, not node_modules', () => {
    const confPath = buildArgs('Full-queueImageFull-queue').CONF_PATH;

    expect(confPath).not.toContain('node_modules');
    expect(fs.existsSync(path.join(ROOT, confPath, 'usr/local/bin/s6-install.sh'))).toBe(true);
    expect(buildArgs('Full-ReverbImageFull-Reverb').CONF_PATH).toBe(confPath);
  });

  it('uploads the environment once the policies that guard it exist, and starts the services after it', () => {
    const envFile = find('pulumi-nodejs:dynamic:Resource', 'Full-EnvFile.sst.aws.EnvFile');
    const definitions = normalize(find('aws:ecs/taskDefinition:TaskDefinition', 'Full-WebTask').inputs.containerDefinitions) as any;
    const objectKey = envFile.inputs.objectKey as string;

    expect(envFile.parent).toBe('Full');
    expect(envFile.inputs).toMatchObject({ sourcePath: path.join(ROOT, '.env.dev'), autoInject: true, appUrl: 'https://example.com' });
    // The bucket policy names the execution roles, so the roles can't wait
    // for the upload: the task definition knows the key beforehand.
    expect(objectKey).toMatch(/^env\/[0-9a-f]{64}\.env$/);
    expect((definitions.secret ?? definitions)[0].environmentFiles).toEqual([
      { type: 's3', value: `arn:aws:s3:::${find('aws:s3/bucket:Bucket', 'Full-EnvFiles').inputs.bucket}/${objectKey}` },
    ]);
    expect(envFile.dependsOn).toEqual(['Full-EnvFilesPolicy']);
    expect(find('pulumi-nodejs:dynamic:Resource', 'Vault-RemoteEnv.sst.aws.EnvFile').dependsOn).toEqual(['Vault-EnvFilesPolicy', 'Vault-EnvKeyPolicy']);
    expect(find('aws:ecs/service:Service', 'Full-WebService').dependsOn).toContain('Full-EnvFile.sst.aws.EnvFile');
    // The images copy a placeholder, so they don't wait.
    expect(find('docker-build:index:Image', 'Full-WebImageFull-Web').dependsOn).toBeUndefined();
  });

  it('records the ECS events of another cluster, like those of its own', () => {
    const own = find('aws:cloudwatch/logGroup:LogGroup', 'Mini-EcsEvents');
    const other = find('aws:cloudwatch/logGroup:LogGroup', 'TasksEvents-EcsEvents');
    const rule = find('aws:cloudwatch/eventRule:EventRule', 'TasksEvents-EcsEventsStoppedTasks');

    expect(other.parent).toBe('TasksEvents');
    expect(other.inputs.name).toMatch(/^\/sst\/cluster\/app-dev-TasksCluster-[a-z]+\/sst-laravel\/ecs-events$/);
    expect(other.inputs.retentionInDays).toBe(own.inputs.retentionInDays);
    expect((normalize(rule.inputs.eventPattern) as any).detail.clusterArn).toEqual(['arn:aws:mock:us-east-1:123456789012:TasksCluster']);
    expect(find('aws:lambda/function:Function', 'TasksEvents-EcsEventsRecorder').inputs.loggingConfig)
      .toEqual({ ...find('aws:lambda/function:Function', 'Mini-EcsEventsRecorder').inputs.loggingConfig, logGroup: other.inputs.name });
  });

  it('writes the env file the images copy, with a resource they wait for, when it stays in the image', () => {
    expect(find('docker-build:index:Image', 'Baked-WebImageBaked-Web').dependsOn).toEqual(['Baked-EnvFile.sst.aws.EnvFile']);
  });

  it('keeps the RemoteEnvVault env file where earlier versions created it', () => {
    const remoteEnv = find('pulumi-nodejs:dynamic:Resource', 'Vault-RemoteEnv.sst.aws.EnvFile');

    expect(remoteEnv.parent).toBe('Vault');
    expect(remoteEnv.aliases).toEqual([
      JSON.stringify({ name: 'Vault-RemoteEnv.sst.aws.RemoteEnvFile' }),
      JSON.stringify({ name: 'Vault-RemoteEnv.sst.aws.RemoteEnvFile', parent: 'root stack' }),
    ]);
  });
});

function containerDefinition(taskDefinition: string): Record<string, any> {
  const definitions = normalize(find('aws:ecs/taskDefinition:TaskDefinition', taskDefinition).inputs.containerDefinitions) as any;
  return (definitions.secret ?? definitions)[0];
}

describe('Laravel Rust', () => {
  it('builds every service from Dockerfile.rust, without PHP build args', () => {
    for (const [image, containerType] of [['RustApp-WebImageRustApp-Web', 'web'], ['RustApp-queueImageRustApp-queue', 'cli']]) {
      const inputs = find('docker-build:index:Image', image).inputs as any;

      expect(inputs.dockerfile.location).toMatch(/Dockerfile\.rust$/);
      expect(inputs.target).toBe('deploy');
      expect(buildArgs(image)).toMatchObject({
        RUST_VERSION: '1.100',
        NODE_VERSION: '24',
        BINARY: 'example-app',
        ASSETS_MODE: 'auto',
        CONTAINER_TYPE: containerType,
        BUILD_COMMANDS: "/bin/sh -c 'true'",
      });
      expect(Object.keys(buildArgs(image)).filter((key) => key.includes('PHP'))).toEqual([]);
    }
  });

  it('gives the frontend build the VITE_* variables, with vars over the env file', () => {
    expect(JSON.parse(buildArgs('RustApp-WebImageRustApp-Web').SST_VITE_ENV)).toEqual({ VITE_FROM_FILE: 'file', VITE_FROM_VARS: 'vars' });
    expect(buildArgs('RustSite-WebImageRustSite-Web').SST_VITE_ENV).toBe('{}');
  });

  it('sets APP_URL to the web URL when the environment has none that works, on every service', () => {
    const url = 'http://RustApp-WebLoadBalancer.elb.amazonaws.com';

    expect(containerEnvironment('RustApp-WebTask').APP_URL).toBe(url);
    expect(containerEnvironment('RustApp-queueTask').APP_URL).toBe(url);
    expect(containerEnvironment('RustSite-WebTask').APP_URL).toBe('https://rust.example.com');
  });

  it('gives a container with a queue worker or the scheduler the longest stop timeout', () => {
    expect(containerDefinition('RustApp-WebTask').stopTimeout).toBe(120);
    expect(containerDefinition('RustApp-queueTask').stopTimeout).toBe(120);
    expect(containerDefinition('RustSite-WebTask').stopTimeout).toBe(30);
    // s6-overlay is PID 1, as in the PHP images.
    expect(containerDefinition('RustSite-WebTask').linuxParameters).toEqual({ initProcessEnabled: false });
  });

  it('checks the health of the web service at /up, with the rest of its health check', () => {
    const groups = [...resources.values()].filter((resource) => resource.type === 'aws:lb/targetGroup:TargetGroup');
    const health = (prefix: string) => groups.find((group) => group.name.startsWith(prefix))!.inputs.healthCheck as any;

    expect(health('RustApp-Web')).toMatchObject({ path: '/up', interval: 10 });
    expect(health('RustSite-Web')).toMatchObject({ path: '/up' });
  });

  it('reads the env file the way Laravel Rust does, with its linked resources and JSON logs', () => {
    const envFile = find('pulumi-nodejs:dynamic:Resource', 'RustApp-EnvFile.sst.aws.EnvFile');
    const normalized = normalize(envFile.inputs.linkedEnvironment) as any;
    const linked = normalized.secret ?? normalized;

    expect(envFile.inputs).toMatchObject({ runtime: 'rust', logFormat: 'json', autoInject: true });
    expect(linked.DB_CONNECTION).toBe('postgres');
    expect(linked.DATABASE_URL).toBe('postgres://app:p%40ss%23word%2F1@db.example.com:5432/app?sslmode=verify-full&sslrootcert=%2Fetc%2Fssl%2Fcerts%2Fca-certificates.crt');
    // Without an env file, the containers get LOG_FORMAT themselves.
    expect(containerEnvironment('RustSite-WebTask')).toMatchObject({ LOG_FORMAT: 'json' });
    expect(containerEnvironment('RustSite-WebTask')).not.toHaveProperty('LOG_STDERR_FORMATTER');
  });

  // The component writes its build files next to the platform it runs from.
  const buildFile = (file: string) => fs.readFileSync(path.join(ROOT, 'pkg/@kirschbaum-development/laravel/RustApp', file), 'utf8');

  it('writes the queue worker and the shutdown budget into the s6 services', () => {
    expect(buildFile('worker-queue/etc/s6-overlay/s6-rc.d/laravel-queue/script')).toContain('exec app queue:work sqs --queue=high,default --concurrency=4');
    expect(buildFile('web/etc/s6-overlay/s6-rc.d/laravel-server/timeout-kill')).toBe('110000\n');
  });

  it('passes the SST-selected provider Check RPC with the Laravel Rust image inputs', async () => {
    for (const name of ['RustApp-WebImageRustApp-Web', 'RustApp-queueImageRustApp-queue']) {
      const { context, dockerfile, buildArgs, target, platforms } = find('docker-build:index:Image', name).inputs;
      expect(await checkImageInputs({ context, dockerfile, buildArgs, target, platforms, push: false })).toEqual([]);
    }
  });

  it('uploads the linked resources of an app without an env file, and takes the URL of advanced.loadBalancer', () => {
    const envFile = find('pulumi-nodejs:dynamic:Resource', 'RustLinked-EnvFile.sst.aws.EnvFile');
    const definition = containerDefinition('RustLinked-WebTask');

    expect(envFile.inputs).not.toHaveProperty('sourcePath');
    expect(envFile.inputs).not.toHaveProperty('appUrl');
    expect(envFile.inputs).toMatchObject({ fingerprint: 'none', runtime: 'rust', logFormat: 'json' });
    expect(definition.environmentFiles).toHaveLength(1);
    expect(containerEnvironment('RustLinked-WebTask').APP_URL).toBe('https://adv.example.com');
    // LOG_FORMAT is in the uploaded file then, not on the container.
    expect(containerEnvironment('RustLinked-WebTask')).not.toHaveProperty('LOG_FORMAT');
  });

  it('writes the .env of the containers without PHP', () => {
    expect(buildFile('deploy/45-sst-laravel-env.sh')).toContain('awk');
    expect(buildFile('deploy/45-sst-laravel-env.sh')).not.toMatch(/\bphp\b/);
  });

  it('lists the Laravel Rust services for deploy verification', async () => {
    const component = (await import('./pkg/@kirschbaum-development/sst-laravel/laravel-sst.js')).LaravelService;
    expect(component).toBeDefined();
    const deployment = await new Promise<any>((resolve) => pulumi.output(rustApp.deployment).apply(resolve));
    expect(deployment.services.map((service: any) => service.taskDefinition)).toEqual([
      'arn:aws:mock:us-east-1:123456789012:RustApp-WebTask',
      'arn:aws:mock:us-east-1:123456789012:RustApp-queueTask',
    ]);
  });
});

describe('Laravel Go', () => {
  it('builds every service from Dockerfile.go, without PHP or Rust build args', () => {
    for (const [image, containerType] of [['GoApp-WebImageGoApp-Web', 'web'], ['GoApp-queueImageGoApp-queue', 'cli']]) {
      const inputs = find('docker-build:index:Image', image).inputs as any;

      expect(inputs.dockerfile.location).toMatch(/Dockerfile\.go$/);
      expect(inputs.target).toBe('deploy');
      expect(buildArgs(image)).toMatchObject({ GO_VERSION: '1.27', NODE_VERSION: '24', ASSETS_MODE: 'auto', CONTAINER_TYPE: containerType });
      expect(Object.keys(buildArgs(image)).filter((key) => /PHP|RUST|BINARY/.test(key))).toEqual([]);
    }
  });

  it('gives the frontend build the VITE_* variables, with vars over the env file', () => {
    expect(JSON.parse(buildArgs('GoApp-WebImageGoApp-Web').SST_VITE_ENV)).toEqual({ VITE_FROM_FILE: 'file', VITE_FROM_VARS: 'vars' });
  });

  it('sets APP_URL to the web URL when the environment has none that works', () => {
    expect(containerEnvironment('GoApp-WebTask').APP_URL).toBe('http://GoApp-WebLoadBalancer.elb.amazonaws.com');
    expect(containerEnvironment('GoApp-queueTask').APP_URL).toBe('http://GoApp-WebLoadBalancer.elb.amazonaws.com');
    expect(containerEnvironment('GoSite-WebTask').APP_URL).toBe('https://go.example.com');
  });

  it('runs the server, the queue worker, and the scheduler, with the stop timeouts of Laravel Rust', () => {
    const buildFile = (file: string) => fs.readFileSync(path.join(ROOT, 'pkg/@kirschbaum-development/laravel/GoApp', file), 'utf8');

    expect(buildFile('web/etc/s6-overlay/s6-rc.d/laravel-server/script')).toContain('exec app');
    expect(buildFile('worker-queue/etc/s6-overlay/s6-rc.d/laravel-queue/script')).toContain('exec app queue:work --concurrency=8');
    expect(buildFile('worker-queue/etc/s6-overlay/s6-rc.d/laravel-scheduler/script')).toContain('exec app schedule:work');
    expect(buildFile('deploy/45-sst-laravel-env.sh')).toContain('Laravel Go');
    expect(containerDefinition('GoApp-WebTask').stopTimeout).toBe(30);
    expect(containerDefinition('GoApp-queueTask').stopTimeout).toBe(120);
  });

  it('sets the linked database\'s DATABASE_URL, without DB_CONNECTION, and JSON logs', () => {
    const envFile = find('pulumi-nodejs:dynamic:Resource', 'GoApp-EnvFile.sst.aws.EnvFile');
    const normalized = normalize(envFile.inputs.linkedEnvironment) as any;
    const linked = normalized.secret ?? normalized;

    expect(envFile.inputs).toMatchObject({ runtime: 'go', logFormat: 'json', autoInject: true });
    expect(linked).not.toHaveProperty('DB_CONNECTION');
    expect(linked.DATABASE_URL).toBe('mysql://app:p%40ss%23word%2F1@db.example.com:3306/app?tls=true');
    expect(containerEnvironment('GoSite-WebTask')).toMatchObject({ LOG_FORMAT: 'json' });
  });

  it('checks the health of the web service at /up', () => {
    const groups = [...resources.values()].filter((resource) => resource.type === 'aws:lb/targetGroup:TargetGroup');
    expect(groups.find((group) => group.name.startsWith('GoSite-Web'))!.inputs.healthCheck).toMatchObject({ path: '/up' });
  });

  it('passes the SST-selected provider Check RPC with the Laravel Go image inputs', async () => {
    for (const name of ['GoApp-WebImageGoApp-Web', 'GoApp-queueImageGoApp-queue']) {
      const { context, dockerfile, buildArgs, target, platforms } = find('docker-build:index:Image', name).inputs;
      expect(await checkImageInputs({ context, dockerfile, buildArgs, target, platforms, push: false })).toEqual([]);
    }
  });

  it('warns about DB_CONNECTION and the image variables of the env file, read as Laravel Go reads it', () => {
    const messages: string[] = goApp.messages;

    expect(messages.some((message) => message.includes('DB_CONNECTION="pgsql"') && message.includes('cfg.Database.Connections'))).toBe(true);
    expect(messages.some((message) => message.includes('The environment sets SERVER_PORT'))).toBe(true);
  });

  it('lists the Laravel Go services for deploy verification', async () => {
    const deployment = await new Promise<any>((resolve) => pulumi.output(goApp.deployment).apply(resolve));
    expect(deployment.services.map((service: any) => service.taskDefinition)).toEqual([
      'arn:aws:mock:us-east-1:123456789012:GoApp-WebTask',
      'arn:aws:mock:us-east-1:123456789012:GoApp-queueTask',
    ]);
  });
});
