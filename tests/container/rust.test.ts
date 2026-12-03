/**
 * Builds the Laravel Rust image (`Dockerfile.rust`) with the files the
 * component generates, for a stand-in app (tests/container/rust-app: a
 * dependency-free binary with the commands of a Laravel Rust app), starts
 * it, and checks what the containers run, as whom, with which environment,
 * and how they stop. Run with `npm run test:containers`.
 *
 * Needs Docker, or Podman (`CONTAINER_RUNTIME=podman`). The images are kept,
 * tagged `localhost/sst-laravel-test-rust-<app>-<kind>`, and the Cargo and
 * npm caches live in the builder, so the next run is fast.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { gunzipSync } from 'zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { output } from '@pulumi/pulumi';
import type { LaravelArgs } from '../../laravel-sst';
import { writeS6TaskFiles } from '../../src/background-tasks';
import { stageDeploymentScript, stageEnvironmentScript, stageWorkerConf } from '../../src/build-files';
import { loadDotenvyFile } from '../../src/dotenvy';
import { buildImage, environmentSourceInContext, serializeViteEnvironment } from '../../src/image';
import { planServices, resolveReverbArgs, RUST_SHUTDOWN, ServicePlan } from '../../src/services';

const packageRoot = path.resolve(__dirname, '../..');
const prefix = `sst-laravel-test-rust-${process.pid}`;
const runtime = process.env.CONTAINER_RUNTIME
  ?? (spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0 ? 'docker' : 'podman');
const { NOTIFY_SOCKET: _notifySocket, ...runtimeEnv } = process.env;

const run = (args: string[], options: { allowFailure?: boolean } = {}) => {
  const result = spawnSync(runtime, args, { env: runtimeEnv, encoding: 'utf-8', maxBuffer: 512 * 1024 * 1024 });

  if (result.status !== 0 && !options.allowFailure) {
    throw new Error(`${runtime} ${args.join(' ')} failed:\n${result.stdout}\n${result.stderr}`);
  }

  return { status: result.status, output: `${result.stdout}${result.stderr}` };
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(check: () => T | undefined | Promise<T | undefined>, timeoutMs: number, what: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const value = await check();

    if (value !== undefined) {
      return value;
    }

    await sleep(500);
  }

  throw new Error(`Timed out waiting for ${what}`);
}

interface Process {
  pid: number;
  uid: number;
  command: string;
}

const processes = (container: string): Process[] =>
  run([
    'exec',
    container,
    'sh',
    '-c',
    'for p in /proc/[0-9]*; do u=$(awk \'/^Uid:/{print $2}\' $p/status 2>/dev/null); c=$(tr "\\0" " " 2>/dev/null < $p/cmdline); [ -n "$c" ] && echo "${p#/proc/} $u $c"; done; exit 0',
  ])
    .output.trim()
    .split('\n')
    .map((line) => line.match(/^(\d+) (\d+) (.*)$/))
    .filter((match): match is RegExpMatchArray => match !== null)
    .map((match) => ({ pid: Number(match[1]), uid: Number(match[2]), command: match[3].trim() }));

const findProcess = (container: string, command: string) => processes(container).find((process) => process.command === command);

const WWW_DATA = 33;

const isRunning = (container: string) =>
  run(['inspect', '--format', '{{.State.Running}}', container]).output.trim() === 'true';

const exitCode = (container: string) => Number(run(['inspect', '--format', '{{.State.ExitCode}}', container]).output.trim());

const logs = (container: string) => run(['logs', container]).output;

/** Stops the container with its STOPSIGNAL, as ECS does, and returns how long it took. */
const stop = (container: string, timeoutSeconds = 60) => {
  const started = Date.now();
  run(['stop', '--time', String(timeoutSeconds), container]);
  return Date.now() - started;
};

const hostPort = (container: string, port: number) => {
  const match = run(['port', container, `${port}/tcp`]).output.trim().match(/:(\d+)\s*$/m);

  if (!match) {
    throw new Error(`${container} does not publish port ${port}`);
  }

  return Number(match[1]);
};

const httpGet = async (port: number, urlPath: string) => {
  try {
    const response = await fetch(`http://127.0.0.1:${port}${urlPath}`, { signal: AbortSignal.timeout(2000) });
    return { status: response.status, body: await response.text() };
  } catch {
    return undefined;
  }
};

const kill = (container: string, pid: number, signal = 'TERM') => run(['exec', container, 'sh', '-c', `kill -${signal} ${pid}`]);

/** A file of a container, running or stopped. */
const readFile = (container: string, file: string) => {
  const result = spawnSync(runtime, ['cp', `${container}:${file}`, '-'], { env: runtimeEnv, maxBuffer: 64 * 1024 * 1024 });

  if (result.status !== 0) {
    return undefined;
  }

  // `cp` to stdout writes a tar archive of the one file: its content follows the 512-byte header.
  const archive = result.stdout as Buffer;
  const size = parseInt(archive.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim(), 8);
  return archive.subarray(512, 512 + size).toString('utf8');
};

/**
 * Which of `needles` the layers of an image contain. `save` writes the
 * layers compressed (the containerd image store), so each is unzipped
 * before it's searched.
 */
const layersContain = (image: string, needles: string[]) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sst-laravel-layers-'));

  try {
    const archive = path.join(dir, 'image.tar');
    run(['save', '--output', archive, image]);
    spawnSync('tar', ['-xf', archive, '-C', dir]);
    const found = new Set<string>();
    const walk = (folder: string) => {
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        const file = path.join(folder, entry.name);

        if (entry.isDirectory()) {
          walk(file);
        } else if (entry.name !== 'image.tar') {
          const raw = fs.readFileSync(file);
          const content = raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw;
          needles.filter((needle) => content.includes(needle)).forEach((needle) => found.add(needle));
        }
      }
    };

    walk(dir);
    return [...found].sort();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

const containers: string[] = [];

const startContainer = (image: string, options: { publish?: number; env?: Record<string, string> } = {}) => {
  const name = `${prefix}-${containers.length}`;
  run([
    'run',
    '--detach',
    '--name',
    name,
    ...(options.publish ? ['--publish', `127.0.0.1::${options.publish}`] : []),
    ...Object.entries(options.env ?? {}).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
    image,
  ]);
  containers.push(name);
  return name;
};

// The public variables the frontend build gets: a value with a `$` that
// Vite must not expand, and a Reverb host.
const viteEnvironment = { VITE_REVERB_HOST: 'ws.example.com', VITE_PRICE: '$5 or ${HOME}', SECRET_KEY: 'never-public' };

// Runs migrations from the web container only, like the deploy template.
const DEPLOY_SCRIPT = '#!/bin/sh\nif [ "$CONTAINER_TYPE" = "web" ]; then cd "$APP_BASE_DIR" && app migrate --force; fi\n';

/**
 * Stages a Laravel Rust `LaravelService` the way the component does, in
 * `<context>/.sst/laravel/<name>`, and builds the image of each service.
 */
async function buildApp(context: string, name: string, config: LaravelArgs) {
  const buildPath = path.join(context, '.sst/laravel', name);
  const deployPath = path.join(buildPath, 'deploy');
  const confPath = path.join(buildPath, 'conf');
  const plans = planServices(name, config, { sitePath: context, buildPath, reverb: resolveReverbArgs(config.reverb, 'rust') });

  fs.mkdirSync(deployPath, { recursive: true });
  fs.writeFileSync(path.join(context, 'deploy.sh'), DEPLOY_SCRIPT);
  stageDeploymentScript(context, 'deploy.sh', deployPath);
  stageEnvironmentScript(deployPath, 'rust');
  stageWorkerConf(packageRoot, confPath);

  const images: Record<string, string> = {};
  const builds: Record<string, { dockerfile: string; args: Record<string, string> }> = {};

  for (const plan of plans) {
    writeS6TaskFiles(plan.tasks, plan.buildPath);
    const built = await buildPlanImage(context, name, plan, deployPath, confPath, config.config);
    images[plan.label] = built.tag;
    builds[plan.label] = built;
  }

  return { plans, images, builds, context };
}

/** Builds one stage of a service's image, with the same build args. */
const buildStage = (app: Awaited<ReturnType<typeof buildApp>>, label: string, stage: string) => {
  const { dockerfile, args } = app.builds[label];
  const tag = `localhost/sst-laravel-test-rust-stage-${stage}`;

  run(['build', '--file', dockerfile, '--target', stage, ...Object.entries(args).flatMap(([key, value]) => ['--build-arg', `${key}=${value}`]), '--tag', tag, app.context]);
  return tag;
};

async function buildPlanImage(context: string, app: string, plan: ServicePlan, deployPath: string, confPath: string, config: LaravelArgs['config']) {
  const image = buildImage({
    role: plan.image,
    build: {
      ...config?.rust,
      viteEnvironment: serializeViteEnvironment(viteEnvironment),
      environmentSource: environmentSourceInContext(context, config?.environment?.file),
      containerType: plan.containerType ?? 'web',
    },
    sitePath: context,
    absSitePath: context,
    packagePath: packageRoot,
    buildCommands: config?.buildCommands,
    servicesPath: plan.buildPath,
    deployPath,
    confPath,
  });
  const args = await new Promise<Record<string, string>>((resolve) => output(image.args).apply(resolve));
  const tag = `localhost/sst-laravel-test-rust-${app.toLowerCase()}-${plan.kind}`;

  run([
    'build',
    '--file',
    image.dockerfile,
    '--target',
    image.target,
    ...Object.entries(args).flatMap(([key, value]) => ['--build-arg', `${key}=${value}`]),
    '--tag',
    tag,
    context,
  ]);

  return { tag, dockerfile: image.dockerfile, args };
}

const appConfig: LaravelArgs = {
  type: 'rust',
  config: {
    buildCommands: [`printf '%s\\n' "it's custom" > /usr/local/share/sst-laravel-build-test`],
    // In a folder of its own, where no .dockerignore rule leaves it out.
    environment: { file: 'config/production.env' },
  },
  web: {
    scheduler: true,
    tasks: { reports: { command: 'exec sleep infinity', dependencies: ['laravel-server'] } },
  },
  workers: [{ name: 'queue', queue: { connection: 'sqs', queues: ['high', 'default'], concurrency: 4 } }],
};

let context: string;
let apiContext: string;
let app: Awaited<ReturnType<typeof buildApp>>;
let plain: Awaited<ReturnType<typeof buildApp>>;
let api: Awaited<ReturnType<typeof buildApp>>;

beforeAll(async () => {
  context = fs.mkdtempSync(path.join(os.tmpdir(), 'sst-laravel-rust-'));
  fs.cpSync(path.join(__dirname, 'rust-app'), context, { recursive: true });
  // Local files that must never reach an image layer.
  fs.mkdirSync(path.join(context, '.sst/other-component'), { recursive: true });
  fs.writeFileSync(path.join(context, '.sst/other-component/secret'), 'sst-secret-must-not-ship');
  fs.writeFileSync(path.join(context, '.env.production'), 'APP_KEY=local-env-must-not-ship\n');
  fs.writeFileSync(path.join(context, '.env'), 'APP_KEY=local-env-must-not-ship\n');
  fs.mkdirSync(path.join(context, 'config'), { recursive: true });
  fs.writeFileSync(path.join(context, 'config/production.env'), 'APP_KEY=configured-env-must-not-ship\n');
  // An env file that is a symlink to another file of the app, and one in a folder named `..secrets`.
  fs.mkdirSync(path.join(context, 'deploy-env'), { recursive: true });
  fs.writeFileSync(path.join(context, 'deploy-env/credentials'), 'APP_KEY=linked-env-must-not-ship\n');
  fs.symlinkSync('credentials', path.join(context, 'deploy-env/env.link'));
  fs.mkdirSync(path.join(context, '..secrets'), { recursive: true });
  fs.writeFileSync(path.join(context, '..secrets/prod.env'), 'APP_KEY=dotdot-env-must-not-ship\n');
  // What a local copy of the app wrote.
  fs.writeFileSync(path.join(context, 'storage/logs/laravel.log'), 'storage-log-must-not-ship\n');
  fs.writeFileSync(path.join(context, 'storage/app/upload.txt'), 'storage-upload-must-not-ship\n');

  // An API-only app: a binary, without a frontend, views, or public files.
  apiContext = fs.mkdtempSync(path.join(os.tmpdir(), 'sst-laravel-rust-api-'));
  for (const file of ['Cargo.toml', 'Cargo.lock', 'src']) {
    fs.cpSync(path.join(__dirname, 'rust-app', file), path.join(apiContext, file), { recursive: true });
  }

  app = await buildApp(context, 'App', appConfig);
  plain = await buildApp(context, 'Plain', { type: 'rust', web: {} });
  api = await buildApp(apiContext, 'Api', { type: 'rust', web: {} });
}, 30 * 60 * 1000);

afterAll(() => {
  for (const container of containers) {
    run(['rm', '--force', container], { allowFailure: true });
  }

  for (const folder of [context, apiContext]) {
    if (folder) {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  }
});

const plan = (label: string) => app.plans.find((candidate) => candidate.label === label)!;

const waitForUp = async (container: string) => {
  const port = hostPort(container, 8080);
  await waitFor(async () => ((await httpGet(port, '/up'))?.status === 200 ? true : undefined), 60000, 'the server to answer /up');
  return port;
};

describe('the Laravel Rust image', () => {
  it('carries the binary, the frontend build, the views, and storage, without the source or any local env file', async () => {
    const image = app.images.web;
    const listing = run(['run', '--rm', '--entrypoint', 'sh', image, '-c', 'ls -A /var/www/html; ls -A /var/www/html/public/build; cat /var/www/html/.env; id -u']).output;

    expect(listing.split('\n')).toEqual(expect.arrayContaining(['.env', 'bootstrap', 'public', 'resources', 'storage', 'app.js', '33']));
    expect(listing).not.toMatch(/Cargo\.toml|^src$|\.sst|target|node_modules|deploy\.sh/m);
    expect(listing).toContain('# sst-laravel: ECS sets the environment variables.');

    // No layer of the image has a local env file, the configured one, the .sst folder, or local storage files.
    const secrets = ['local-env-must-not-ship', 'configured-env-must-not-ship', 'sst-secret-must-not-ship', 'storage-log-must-not-ship', 'storage-upload-must-not-ship'];
    // The scan finds what is there: the public files.
    expect(layersContain(image, [...secrets, 'User-agent'])).toEqual(['User-agent']);
  }, 180000);

  it('keeps the env files out of every layer of the build stages too, which the exported build cache holds', () => {
    // SST exports the build cache with mode=max: the layers of every stage.
    const secrets = ['local-env-must-not-ship', 'configured-env-must-not-ship', 'sst-secret-must-not-ship', 'storage-log-must-not-ship', 'storage-upload-must-not-ship'];

    for (const stage of ['assets', 'build']) {
      expect(layersContain(buildStage(app, 'web', stage), [...secrets, 'fn main()']), stage).toEqual(['fn main()']);
    }
  }, 600000);

  it.each([
    ['a symlink, with the file it points to', 'deploy-env/env.link', 'linked-env-must-not-ship'],
    ['in a folder whose name starts with two dots', '..secrets/prod.env', 'dotdot-env-must-not-ship'],
  ])('keeps an env file %s out of the build stages', async (_, file, secret) => {
    const variant = await buildApp(context, `Env${secret.slice(0, 6)}`, { type: 'rust', config: { environment: { file } }, web: {} });

    for (const stage of ['assets', 'build']) {
      expect(layersContain(buildStage(variant, 'web', stage), [secret, 'fn main()']), stage).toEqual(['fn main()']);
    }
  }, 600000);

  it('builds the binary of the source it copies, even from a copy step BuildKit restored from its cache', async () => {
    // A context of its own, so the copy step of A comes back from the cache.
    const own = fs.mkdtempSync(path.join(os.tmpdir(), 'sst-laravel-rust-stale-'));
    fs.cpSync(path.join(__dirname, 'rust-app'), own, { recursive: true });
    const main = path.join(own, 'src/main.rs');
    const original = fs.readFileSync(main, 'utf8');
    const marker = async (config: LaravelArgs) => {
      const built = await buildApp(own, 'Stale', config);
      return run(['run', '--rm', '--entrypoint', 'app', built.images.web, 'marker']).output.trim();
    };

    try {
      expect(await marker({ type: 'rust', web: {} })).toBe('original');

      fs.writeFileSync(main, original.replace('const MARKER: &str = "original";', 'const MARKER: &str = "changed";'));
      expect(await marker({ type: 'rust', web: {} })).toBe('changed');

      // A again: its copy step is in the cache, with the file times of the
      // first build, older than the target folder's build of B. Another
      // BINARY makes the compile step run again.
      fs.writeFileSync(main, original);
      expect(await marker({ type: 'rust', config: { rust: { binary: 'stub-app' } }, web: {} })).toBe('original');
    } finally {
      fs.rmSync(own, { recursive: true, force: true });
    }
  }, 900000);

  it('compiles the public VITE_* variables into the frontend, as they are, and nothing else', () => {
    const compiled = run(['run', '--rm', '--entrypoint', 'cat', app.images.web, '/var/www/html/public/build/app.js']).output;

    expect(compiled).toBe(`window.env = ${JSON.stringify({ VITE_PRICE: '$5 or ${HOME}', VITE_REVERB_HOST: 'ws.example.com' })};\n`);
  });

  it('runs buildCommands in the image', () => {
    expect(run(['run', '--rm', '--entrypoint', 'cat', app.images.web, '/usr/local/share/sst-laravel-build-test']).output).toBe("it's custom\n");
  });

  it('builds an app without a frontend, views, or public files', async () => {
    const container = startContainer(api.images.web, { publish: 8080 });
    await waitForUp(container);

    expect(run(['exec', container, 'ls', '-A', '/var/www/html/public', '/var/www/html/resources/views']).status).toBe(0);
  }, 120000);
});

describe('environment set by ECS', () => {
  const variables = {
    APP_NAME: 'My App',
    DB_PASSWORD: 'p$ss #1 "q" \\ end',
    APOSTROPHE: "it's $HOME",
    TABBED: 'a\tb',
    TRAILING_BACKSLASH: 'ends\\',
    TRAILING_CR: 'line\r',
    PRIVATE_KEY: '-----BEGIN\nabc\n-----END',
    PLAIN: 'base64:abc=',
  };
  const env = { ...variables, SST_LARAVEL_ENV_KEYS: [...Object.keys(variables), 'MAIL_PASSWORD'].join(',') };

  it.each(['web', 'workers[queue]'])('%s writes them to the .env, which Laravel Rust reads back exactly', async (label) => {
    const container = startContainer(app.images[label], { env });

    const written = await waitFor(() => {
      const content = run(['exec', container, 'cat', '/var/www/html/.env'], { allowFailure: true }).output;
      return content.includes('APP_NAME') ? content : undefined;
    }, 60000, 'the .env to be written');

    expect(loadDotenvyFile(written)).toEqual({ ...variables, MAIL_PASSWORD: '' });
    expect(run(['exec', container, 'stat', '-c', '%a %u', '/var/www/html/.env']).output.trim()).toBe('600 33');
  }, 120000);

  it('reach the server as process variables', async () => {
    const container = startContainer(app.images.web, { publish: 8080, env });
    const port = await waitForUp(container);

    expect((await httpGet(port, '/env/DB_PASSWORD'))?.body).toBe(variables.DB_PASSWORD);
    expect((await httpGet(port, '/env/SERVER_HOST'))?.body).toBe('0.0.0.0');
    expect((await httpGet(port, '/env/APP_ENV'))?.status).toBe(404);
  }, 120000);
});

describe('web', () => {
  it('serves HTTP on 8080 and runs the server, the scheduler, and its tasks as www-data', async () => {
    const container = startContainer(app.images.web, { publish: 8080 });
    await waitForUp(container);

    const commands = ['app', 'app schedule:work', 'sleep infinity'];
    await waitFor(() => (commands.every((command) => findProcess(container, command)) ? true : undefined), 30000, 'the processes');
    expect(processes(container).filter((process) => process.uid !== WWW_DATA)).toEqual([]);
    expect(logs(container)).not.toMatch(/permission denied|s6-rc-compile: fatal/i);
  }, 120000);

  it('runs the deployment script before the server, from the web container only', async () => {
    const web = startContainer(app.images.web, { publish: 8080 });
    await waitForUp(web);
    expect(run(['exec', web, 'cat', '/var/www/html/storage/app/migrated']).output).toBe('--force');

    const worker = startContainer(app.images['workers[queue]']);
    await waitFor(() => (findProcess(worker, 'app queue:work sqs --queue=high,default --concurrency=4') ? true : undefined), 30000, 'the worker');
    expect(run(['exec', worker, 'test', '-e', '/var/www/html/storage/app/migrated'], { allowFailure: true }).status).not.toBe(0);
  }, 120000);

  it('stops the container when the server dies, so ECS replaces it', async () => {
    const container = startContainer(app.images.web, { publish: 8080 });
    await waitForUp(container);
    kill(container, findProcess(container, 'app')!.pid, 'KILL');

    await waitFor(() => (isRunning(container) ? undefined : true), 30000, 'the container to stop');
    expect(exitCode(container)).toBe(137);
    expect(logs(container)).toContain('"process":"laravel-server","exit_code":137,"action":"stop_container"');
  }, 120000);

  it('stops gracefully with its stop signal', async () => {
    const container = startContainer(plain.images.web, { publish: 8080 });
    await waitForUp(container);

    expect(stop(container)).toBeLessThan(15000);
    expect(exitCode(container)).toBe(0);
  }, 120000);

  it('kills a server that ignores SIGTERM after its timeout-kill, before ECS would kill the container', async () => {
    const container = startContainer(plain.images.web, { publish: 8080, env: { STUB_IGNORE_TERM: '1' } });
    await waitForUp(container);

    const took = stop(container, 60);

    expect(took).toBeGreaterThanOrEqual(RUST_SHUTDOWN.server.timeoutKill - 1000);
    expect(took).toBeLessThan(RUST_SHUTDOWN.server.stopTimeout * 1000);
  }, 120000);

  it('gives each process the shutdown budget of its container', () => {
    const timeoutKill = (image: string, task: string) =>
      run(['run', '--rm', '--entrypoint', 'cat', image, `/etc/s6-overlay/s6-rc.d/${task}/timeout-kill`]).output.trim();

    expect(timeoutKill(plain.images.web, 'laravel-server')).toBe(String(RUST_SHUTDOWN.server.timeoutKill));
    // With the scheduler and a task, web gets a worker's budget.
    expect(timeoutKill(app.images.web, 'laravel-server')).toBe(String(RUST_SHUTDOWN.worker.timeoutKill));
    expect(timeoutKill(app.images['workers[queue]'], 'laravel-queue')).toBe(String(RUST_SHUTDOWN.worker.timeoutKill));
    expect(plan('web').stopTimeout).toBe(RUST_SHUTDOWN.worker.stopTimeout);
  });
});

describe('worker', () => {
  const command = 'app queue:work sqs --queue=high,default --concurrency=4';

  const startWorker = async () => {
    const container = startContainer(app.images['workers[queue]']);
    await waitFor(() => (findProcess(container, command) ? true : undefined), 60000, 'the queue worker');
    return container;
  };

  it('runs the queue worker as www-data, with its connection, queues, and concurrency', async () => {
    const container = await startWorker();

    expect(findProcess(container, command)?.uid).toBe(WWW_DATA);
    expect(processes(container).filter((process) => process.uid !== WWW_DATA)).toEqual([]);
  }, 120000);

  it('lets the job in progress finish when the container stops', async () => {
    const container = await startWorker();

    const took = stop(container);

    expect(took).toBeGreaterThanOrEqual(3000);
    expect(took).toBeLessThan(20000);
    expect(exitCode(container)).toBe(0);
    expect(readFile(container, '/var/www/html/storage/app/queue-finished')).toBe('done');
    expect(logs(container)).not.toContain('"process_exit"');
  }, 120000);

  it('stops the container when the queue worker dies, so ECS replaces it', async () => {
    const container = await startWorker();
    kill(container, findProcess(container, command)!.pid, 'KILL');

    await waitFor(() => (isRunning(container) ? undefined : true), 30000, 'the container to stop');
    expect(exitCode(container)).toBe(137);
    expect(logs(container)).toContain('"process":"laravel-queue","exit_code":137,"action":"stop_container"');
  }, 120000);
});
