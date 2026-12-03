import { afterEach, describe, expect, it, vi } from 'vitest';
import { output } from '@pulumi/pulumi';
import type { LaravelLoadBalancerArgs } from '../laravel-sst';
import { buildContainerEnvironment } from '../src/environment';
import { planServices, resolveReverbArgs } from '../src/services';
import { SCHEDULER_COMMAND } from '../src/background-tasks';

const plan = (args: Record<string, unknown>) =>
  planServices('App', args as any, { sitePath: '.', buildPath: '/build', reverb: resolveReverbArgs(args.reverb as any) });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('resolveReverbArgs', () => {
  it('fills in the defaults', () => {
    expect(resolveReverbArgs(true)).toEqual({ command: 'php artisan reverb:start', host: '0.0.0.0', port: 8080 });
    expect(resolveReverbArgs({ port: 6001 })).toMatchObject({ port: 6001, host: '0.0.0.0' });
    expect(resolveReverbArgs(false)).toBeUndefined();
  });
});

describe('planServices', () => {
  it('plans web, the workers, then Reverb', () => {
    const plans = plan({
      web: { size: 'medium', horizon: true },
      workers: [{ name: 'queue', scheduler: true }, {}],
      reverb: true,
    });

    expect(plans.map(({ kind, workerName, label, resourceName, image, buildPath }) => ({ kind, workerName, label, resourceName, image, buildPath }))).toEqual([
      { kind: 'web', workerName: undefined, label: 'web', resourceName: 'App-Web', image: 'web', buildPath: '/build/web' },
      { kind: 'worker', workerName: 'queue', label: 'workers[queue]', resourceName: 'App-queue', image: 'worker', buildPath: '/build/worker-queue' },
      { kind: 'worker', workerName: 'worker-2', label: 'workers[worker-2]', resourceName: 'App-worker-2', image: 'worker', buildPath: '/build/worker-worker-2' },
      { kind: 'reverb', workerName: undefined, label: 'reverb', resourceName: 'App-Reverb', image: 'worker', buildPath: '/build/worker-reverb' },
    ]);
    expect(plans[0].serviceArgs).toEqual({ cpu: '1 vCPU', memory: '2 GB' });
    expect(Object.keys(plans[0].tasks)).toEqual(['laravel-horizon']);
    expect(Object.keys(plans[1].tasks)).toEqual(['laravel-scheduler']);
    expect(plans[3].tasks).toEqual({ 'laravel-reverb': { command: 'php artisan reverb:start' } });
  });

  it('gives web the default load balancer, redirecting to HTTPS with a domain', () => {
    const [web] = plan({ web: { domain: 'example.com', healthCheck: { path: '/up' } } });

    expect(web.loadBalancer).toEqual({
      domain: 'example.com',
      ports: [
        { listen: '80/http', redirect: '443/https' },
        { listen: '443/https', forward: '8080/http' },
      ],
      health: { '8080/http': { path: '/up' } },
    });
  });

  it('gives Reverb a load balancer on its port, and workers none', () => {
    const plans = plan({ workers: [{ name: 'queue' }], reverb: { port: 6001 } });

    expect(plans[0].loadBalancer).toBeUndefined();
    expect(plans[1].loadBalancer).toMatchObject({
      ports: [{ listen: '80/http', forward: '6001/http' }],
      health: { '6001/http': { path: '/apps', successCodes: '200-499' } },
    });
  });

  it('uses advanced.loadBalancer instead of the default', () => {
    const custom = { ports: [{ listen: '80/http', forward: '9000/http' }] };
    const [web] = plan({ web: { advanced: { loadBalancer: custom } } });

    expect(web.loadBalancer).toBe(custom);
    expect(web.serviceArgs).not.toHaveProperty('loadBalancer');
  });

  it('keeps the block transform apart from the service args', () => {
    const transform = { service: { desiredCount: 2 } };
    const [web] = plan({ web: { advanced: { transform, architecture: 'arm64' } } });

    expect(web.transform).toBe(transform);
    expect(web.serviceArgs).toEqual({ architecture: 'arm64' });
  });

  it('silences the nginx access logs of web only', () => {
    const plans = plan({ web: { accessLogs: false }, workers: [{ name: 'queue' }] });

    expect(plans[0].environment).toEqual({ NGINX_ACCESS_LOG: '/dev/null' });
    expect(plans[1].environment).toEqual({});
  });

  it.each<{
    alb: LaravelLoadBalancerArgs['accessLogs'];
    nginx?: boolean;
    silenced: boolean;
  }>([
    { alb: undefined, silenced: false },
    { alb: false, silenced: false },
    { alb: true, silenced: true },
    { alb: {}, silenced: true },
    { alb: { enabled: false }, silenced: false },
    { alb: { enabled: Promise.resolve(false) }, silenced: false },
    { alb: { enabled: output(true) }, silenced: true },
    { alb: true, nginx: true, silenced: false },
    { alb: { enabled: output(true) }, nginx: true, silenced: false },
    { alb: { enabled: false }, nginx: false, silenced: true },
  ])('defaults nginx logs from ALB logging, with an explicit override (case %#)', async ({ alb, nginx, silenced }) => {
    const [web] = plan({ web: { accessLogs: nginx, loadBalancer: { accessLogs: alb } } });
    const environment = await new Promise<Record<string, string>>((resolve) =>
      buildContainerEnvironment({ LOG_CHANNEL: 'stderr' }, undefined, web.environment).apply(resolve),
    );

    expect(environment).toEqual({
      LOG_CHANNEL: 'stderr',
      ...(silenced ? { NGINX_ACCESS_LOG: '/dev/null' } : {}),
    });
  });

  it('warns about deprecated keys with the block label', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    plan({ workers: [{ name: 'queue', architecture: 'arm64' }] });

    expect(warn).toHaveBeenCalledWith('[sst-laravel] workers[queue].architecture is deprecated. Use workers[queue].advanced.architecture instead.');
  });

  it('rejects a component name that is not a single folder name', () => {
    expect(() => planServices('../App', {} as any, { sitePath: '.', buildPath: '/build' })).toThrow('Invalid LaravelService name');
  });

  it('rejects two workers with the same name', () => {
    expect(() => plan({ workers: [{ name: 'queue' }, { name: 'queue' }] })).toThrow('Two workers are named "queue"');
  });

  it('rejects an unsafe worker name before planning anything', () => {
    expect(() => plan({ workers: [{ name: '../escape' }] })).toThrow('Invalid worker name');
  });

  it('stops worker containers when Horizon or the scheduler exits, and restarts everything else in place', () => {
    const plans = plan({
      web: { horizon: true, scheduler: true },
      workers: [{ name: 'queue', horizon: true, scheduler: true, tasks: { pulse: { command: 'php artisan pulse:work' } } }],
      reverb: true,
    });

    expect(plans[0].tasks).toEqual({
      'laravel-horizon': { command: 'php artisan horizon' },
      'laravel-scheduler': { command: SCHEDULER_COMMAND },
    });
    expect(plans[1].tasks).toEqual({
      pulse: { command: 'php artisan pulse:work' },
      'laravel-horizon': { command: 'php artisan horizon', stopContainerOnExit: true },
      'laravel-scheduler': { command: SCHEDULER_COMMAND, stopContainerOnExit: true },
    });
    expect(plans[2].tasks).toEqual({ 'laravel-reverb': { command: 'php artisan reverb:start' } });
  });

  it('lets web tasks depend on nginx and php-fpm, but not worker tasks', () => {
    const tasks = { pulse: { command: 'php artisan pulse:work', dependencies: ['php-fpm'] } };

    expect(() => plan({ web: { tasks } })).not.toThrow();
    expect(() => plan({ workers: [{ name: 'queue', tasks }] })).toThrow(
      'workers[queue].tasks.pulse depends on "php-fpm"',
    );
  });

  it('rejects a reserved task name before writing anything', () => {
    expect(() => plan({ web: { tasks: { base: { command: 'x' } } } })).toThrow('Invalid background task name "base"');
  });

  it.each([7.4, 8.0])('rejects PHP %s, which has no ServerSideUp v5 image', (php) => {
    expect(() => plan({ config: { php }, web: {} })).toThrow(`config.php ${php} is not supported`);
  });

  it.each([8.1, 8.4, 8.5])('accepts PHP %s', (php) => {
    expect(() => plan({ config: { php }, web: {} })).not.toThrow();
  });
});

describe('planServices for Laravel Rust', () => {
  const rust = (args: Record<string, unknown>) =>
    planServices('App', { type: 'rust', ...args } as any, { sitePath: './app', buildPath: '/build', reverb: resolveReverbArgs(args.reverb as any, 'rust') });
  const resolve = <T>(value: unknown) => new Promise<T>((done) => output(value).apply((resolved) => done(resolved as T)));

  it('builds every service from the Rust image, with the CONTAINER_TYPE of the PHP images', () => {
    const plans = rust({ web: {}, workers: [{ name: 'queue', queue: true }], reverb: true });

    expect(plans.map(({ kind, image, containerType, buildPath }) => ({ kind, image, containerType, buildPath }))).toEqual([
      { kind: 'web', image: 'rust', containerType: 'web', buildPath: '/build/web' },
      { kind: 'worker', image: 'rust', containerType: 'cli', buildPath: '/build/worker-queue' },
      { kind: 'reverb', image: 'rust', containerType: 'cli', buildPath: '/build/worker-reverb' },
    ]);
  });

  it('runs the server in the web container, and stops the container when it exits', () => {
    const [web] = rust({ web: {} });

    expect(web.tasks).toEqual({ 'laravel-server': { command: 'exec app', stopContainerOnExit: true, timeoutKill: 25000 } });
    expect(web.stopTimeout).toBe(30);
    expect(web.environment).toEqual({});
  });

  it('gives a web container with a scheduler, a queue worker, or a task the longest stop budget', () => {
    for (const web of [{ scheduler: true }, { queue: true }, { tasks: { pulse: { command: 'exec app pulse:work' } } }]) {
      const [plan] = rust({ web });

      expect(plan.stopTimeout).toBe(120);
      expect(Object.values(plan.tasks).map((task) => task.timeoutKill)).toEqual(Object.keys(plan.tasks).map(() => 110000));
    }
  });

  it('runs the scheduler and the queue worker with the binary', () => {
    const [web, worker] = rust({
      web: { scheduler: true },
      workers: [{ name: 'queue', queue: { connection: 'sqs', queues: ['high', 'default'], concurrency: 8 }, scheduler: true }],
    });

    expect(web.tasks['laravel-scheduler']).toEqual({ command: 'exec app schedule:work', timeoutKill: 110000 });
    expect(worker.tasks).toEqual({
      'laravel-scheduler': { command: 'exec app schedule:work', stopContainerOnExit: true, timeoutKill: 110000 },
      'laravel-queue': { command: 'exec app queue:work sqs --queue=high,default --concurrency=8', stopContainerOnExit: true, timeoutKill: 110000 },
    });
    expect(worker.stopTimeout).toBe(120);
  });

  it('lets web tasks depend on the server, but not take its name', () => {
    expect(() => rust({ web: { tasks: { sidecar: { command: 'exec app feeds:watch', dependencies: ['laravel-server'] } } } })).not.toThrow();
    expect(() => rust({ web: { tasks: { 'laravel-server': { command: 'x' } } } })).toThrow('web.tasks.laravel-server is the name of the process that serves HTTP');
    // Workers have no server to depend on.
    expect(() => rust({ workers: [{ name: 'queue', tasks: { a: { command: 'x', dependencies: ['laravel-server'] } } }] }))
      .toThrow('workers[queue].tasks.a depends on "laravel-server"');
    // A PHP app may still name a task laravel-server.
    expect(() => plan({ web: { tasks: { 'laravel-server': { command: 'x' } } } })).not.toThrow();
  });

  it('checks the health of the web service at /up, keeping the rest of web.healthCheck', async () => {
    const health = (plans: ReturnType<typeof rust>) => resolve<Record<string, unknown>>((plans[0].loadBalancer as any).health['8080/http']);

    expect(await health(rust({ web: {} }))).toEqual({ path: '/up' });
    expect(await health(rust({ web: { healthCheck: { interval: '10 seconds' } } }))).toEqual({ path: '/up', interval: '10 seconds' });
    expect(await health(rust({ web: { healthCheck: { path: '/healthz' } } }))).toEqual({ path: '/healthz' });
  });

  it("checks Reverb's own /up, strictly", () => {
    const [reverb] = rust({ reverb: true });

    expect(reverb.tasks).toEqual({ 'laravel-reverb': { command: 'exec app reverb:start', timeoutKill: 25000 } });
    expect((reverb.loadBalancer as any).health).toEqual({ '8080/http': { path: '/up', successCodes: '200' } });
  });

  it('runs the binary with cargo in sst dev, from the app folder', () => {
    const plans = rust({
      config: { rust: { binary: 'example-app' } },
      web: {},
      workers: [{ name: 'queue', queue: { queues: ['emails'] } }, { name: 'cron', scheduler: true }, { name: 'other' }],
      reverb: true,
    });

    expect(plans.map(({ devCommand, devDirectory }) => ({ devCommand, devDirectory }))).toEqual([
      { devCommand: 'cargo run --bin example-app', devDirectory: './app' },
      { devCommand: 'cargo run --bin example-app -- queue:work --queue=emails', devDirectory: './app' },
      { devCommand: 'cargo run --bin example-app -- schedule:work', devDirectory: './app' },
      { devCommand: 'cargo run --bin example-app -- queue:work', devDirectory: './app' },
      { devCommand: 'cargo run --bin example-app -- reverb:start', devDirectory: './app' },
    ]);
  });

  it('runs the binary of an Output in sst dev too', async () => {
    const [web, worker] = rust({ config: { rust: { binary: output('example-app') } }, web: {}, workers: [{ queue: true }] });

    expect(await resolve(web.devCommand)).toBe('cargo run --bin example-app');
    expect(await resolve(worker.devCommand)).toBe('cargo run --bin example-app -- queue:work');
  });

  it('rejects the PHP options before planning anything', () => {
    expect(() => rust({ web: { horizon: true } })).toThrow('web.horizon only applies to PHP apps');
    expect(() => rust({ config: { php: 8.4 }, web: {} })).toThrow('config.php only applies to PHP apps');
  });
});

describe('planServices for Laravel Go', () => {
  const go = (args: Record<string, unknown>) =>
    planServices('App', { type: 'go', ...args } as any, { sitePath: './app', buildPath: '/build', reverb: resolveReverbArgs(args.reverb as any, 'go') });

  it('builds every service from the Go image, and runs them as Laravel Rust apps run', () => {
    const [web, worker] = go({ web: {}, workers: [{ name: 'queue', queue: { concurrency: 8 }, scheduler: true }] });

    expect([web, worker].map(({ kind, image, containerType }) => ({ kind, image, containerType }))).toEqual([
      { kind: 'web', image: 'go', containerType: 'web' },
      { kind: 'worker', image: 'go', containerType: 'cli' },
    ]);
    expect(web.tasks).toEqual({ 'laravel-server': { command: 'exec app', stopContainerOnExit: true, timeoutKill: 25000 } });
    expect(web.stopTimeout).toBe(30);
    expect(worker.tasks).toEqual({
      'laravel-scheduler': { command: 'exec app schedule:work', stopContainerOnExit: true, timeoutKill: 110000 },
      'laravel-queue': { command: 'exec app queue:work --concurrency=8', stopContainerOnExit: true, timeoutKill: 110000 },
    });
    expect(worker.stopTimeout).toBe(120);
  });

  it('runs the app with go run in sst dev, from the app folder', () => {
    const plans = go({ web: {}, workers: [{ name: 'queue', queue: { queues: ['emails'] } }, { name: 'cron', scheduler: true }] });

    expect(plans.map(({ devCommand, devDirectory }) => ({ devCommand, devDirectory }))).toEqual([
      { devCommand: 'go run .', devDirectory: './app' },
      { devCommand: 'go run . queue:work --queue=emails', devDirectory: './app' },
      { devCommand: 'go run . schedule:work', devDirectory: './app' },
    ]);
  });

  it('rejects Reverb, the PHP options, and the other runtimes\' options', () => {
    expect(() => go({ web: {}, reverb: true })).toThrow('reverb is not supported with type: "go"');
    expect(() => go({ web: { horizon: true } })).toThrow('web.horizon only applies to PHP apps: Laravel Go has no Horizon');
    expect(() => go({ config: { rust: {} }, web: {} })).toThrow('config.rust only applies with type: "rust".');
    expect(() => plan({ config: { go: {} }, web: {} })).toThrow('config.go only applies with type: "go".');
    expect(() => go({ web: { tasks: { 'laravel-server': { command: 'x' } } } })).toThrow('in a Laravel Go app');
  });
});

describe('the queue option of a PHP app', () => {
  it('runs php artisan queue:work as the process s6 stops', () => {
    const [, worker] = plan({ web: {}, workers: [{ name: 'queue', queue: { connection: 'redis', queues: ['high', 'default'] } }] });

    expect(worker.tasks['laravel-queue']).toEqual({ command: 'exec php artisan queue:work redis --queue=high,default', stopContainerOnExit: true });
  });

  it('rejects concurrency, which only Laravel Rust and Go have', () => {
    expect(() => plan({ workers: [{ name: 'queue', queue: { concurrency: 2 } }] }))
      .toThrow('workers[queue].queue.concurrency only applies to Laravel Rust and Laravel Go apps');
  });
});

describe('sst dev commands of queue workers', () => {
  it('runs the queue worker of a PHP worker, and the first task of a Laravel Rust worker without one', () => {
    const [, php] = plan({ web: {}, workers: [{ name: 'queue', queue: true }] });
    const [rustWorker] = planServices('App', { type: 'rust', workers: [{ name: 'feeds', tasks: { feeds: { command: 'exec app feeds:watch' } } }] } as any, { sitePath: '.', buildPath: '/build' });

    expect(php.devCommand).toBe('php ./artisan queue:work');
    expect(rustWorker.devCommand).toBe('cargo run -- feeds:watch');
  });
});
