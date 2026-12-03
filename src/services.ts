import * as path from 'path';
import { Input, output } from '@pulumi/pulumi';
import type {
  LaravelArgs,
  LaravelBackgroundTasksArgs,
  LaravelLoadBalancerArgs,
  LaravelReverbArgs,
  LaravelServiceArgs,
} from '../laravel-sst';
import {
  assertSafeS6ServiceName,
  assertSafeWorkerName,
  assertTaskDependencies,
  BackgroundTask,
  buildBackgroundTasks,
  BUILT_IN_S6_SERVICES,
} from './background-tasks';
import { buildDefaultPublicPorts, Port } from './load-balancer';
import { assertLoadBalancerArgs } from './load-balancer-hardening';
import { buildServiceArgs, findDeprecatedTopLevelKeys, resolveAdvancedArgs } from './service-args';
import { assertRuntimeOptions, BinaryRuntime, frameworkName, isBinaryRuntime, resolveRuntime, Runtime } from './runtime';
import { buildSizeDefaults } from './size';
import { buildWebServerEnvironment } from './web-server';

/** The `reverb` block with its defaults filled in. */
export type ResolvedReverbArgs = LaravelReverbArgs & {
  command: string;
  host: string;
  port: number;
};

/** The process that serves HTTP in the web container of a Laravel Rust or Go app. */
export const RUST_SERVER_TASK = 'laravel-server';

/**
 * How long a Laravel Rust or Go container gets to stop, by what it runs. ECS
 * allows `stopTimeout` seconds from SIGTERM to SIGKILL (120 at most on
 * Fargate); s6 kills a process `timeoutKill` ms after asking it to stop, so
 * the container exits before ECS kills it.
 *
 * - A server alone (web, Reverb) drains its requests: Laravel Rust and Go
 *   wait up to `SERVER_SHUTDOWN_TIMEOUT`, 20 seconds by default.
 * - A queue worker finishes the jobs it runs, and the scheduler the runs in
 *   progress, so they get as long as Fargate allows.
 */
export const RUST_SHUTDOWN = {
  server: { stopTimeout: 30, timeoutKill: 25_000 },
  worker: { stopTimeout: 120, timeoutKill: 110_000 },
} as const;

/** One `sst.aws.Service` the component creates: web, a worker, or Reverb. */
export interface ServicePlan {
  kind: 'web' | 'worker' | 'reverb';
  /** The worker's name (`name`, or `worker-<n>`), for workers. */
  workerName?: string;
  /** The block in messages: `web`, `reverb`, or `workers[<name>]`. */
  label: string;
  /** Logical name of the `sst.aws.Service`. */
  resourceName: string;
  /** The Dockerfile that builds the image: `Dockerfile.<image>`. */
  image: 'web' | 'worker' | BinaryRuntime;
  /**
   * `CONTAINER_TYPE` in the Laravel Rust and Go images: `web`, or `cli` for
   * workers and Reverb, as in the PHP images, so a deployment script can
   * tell them apart the same way.
   */
  containerType?: 'web' | 'cli';
  /** Seconds ECS gives the container to stop (Laravel Rust and Go). */
  stopTimeout?: number;
  /** Where `sst dev` runs `devCommand` (Laravel Rust and Go: the app folder). */
  devDirectory?: Input<string>;
  /** Build folder for the generated s6 services, copied into the image. */
  buildPath: string;
  /** Background processes supervised by s6 in the container. */
  tasks: Record<string, BackgroundTask>;
  /** The block's `sst.aws.Service` args, without `loadBalancer` and `transform`. */
  serviceArgs: Record<string, unknown>;
  scaling: LaravelServiceArgs['scaling'];
  /** The SST load balancer config: `advanced.loadBalancer`, or the package's default. */
  loadBalancer: unknown;
  /** The block's load balancer options (`sslPolicy`, `ingressCidrs`, `accessLogs`). */
  loadBalancerOptions?: LaravelLoadBalancerArgs;
  /** The block's own `advanced.transform`. */
  transform?: Record<string, unknown>;
  /** Container variables for this service only, applied over the shared ones. */
  environment: Input<Record<string, string>>;
  devCommand: Input<string>;
}

/**
 * Fills in the defaults of the `reverb` block. `true` runs Reverb with all
 * of them.
 */
export function resolveReverbArgs(config?: boolean | LaravelReverbArgs, runtime: Runtime = 'php'): ResolvedReverbArgs | undefined {
  if (!config) {
    return undefined;
  }

  const reverb = typeof config === 'boolean' ? {} : config;

  return {
    ...reverb,
    command: reverb.command ?? (isBinaryRuntime(runtime) ? 'exec app reverb:start' : 'php artisan reverb:start'),
    host: reverb.host ?? '0.0.0.0',
    port: reverb.port ?? 8080,
  };
}

/**
 * Merges a `web`, `workers[]`, or `reverb` block into the args for the
 * underlying `sst.aws.Service`. Simple options (`size`, `cpu`, `memory`,
 * `permissions`) stay first-class; everything else lives under `advanced`
 * with the old top-level keys kept as deprecated aliases (the `advanced`
 * value wins when both are set).
 */
export function resolveBlockServiceArgs(
  label: string,
  config?: LaravelServiceArgs & LaravelBackgroundTasksArgs,
): Record<string, unknown> & { loadBalancer?: unknown; transform?: Record<string, unknown> } {
  const advanced = (config?.advanced ?? {}) as Record<string, unknown>;

  for (const key of findDeprecatedTopLevelKeys(config)) {
    if (advanced[key] === undefined && (config as Record<string, unknown>)[key] !== undefined) {
      console.warn(`[sst-laravel] ${label}.${key} is deprecated. Use ${label}.advanced.${key} instead.`);
    }
  }

  const { loadBalancer, transform, ...advancedPassthrough } = resolveAdvancedArgs(config) as Record<string, unknown> & {
    loadBalancer?: unknown;
    transform?: Record<string, unknown>;
  };

  return {
    ...buildSizeDefaults(config),
    ...buildServiceArgs(config),
    ...advancedPassthrough,
    ...(loadBalancer !== undefined ? { loadBalancer } : {}),
    ...(transform !== undefined ? { transform } : {}),
  };
}

/**
 * The oldest PHP version with ServerSideUp v5 images. The 7.4 and 8.0 images
 * stopped at v4, whose s6-overlay doesn't start the background processes
 * where the package registers them.
 */
export const MINIMUM_PHP_VERSION = 8.1;

export function assertSupportedPhpVersion(php: unknown): void {
  if (typeof php === 'number' && php < MINIMUM_PHP_VERSION) {
    throw new Error(
      `config.php ${php} is not supported. The images need PHP ${MINIMUM_PHP_VERSION} or later: ServerSideUp no longer publishes images for older versions.`,
    );
  }
}

export interface PlanServicesOptions {
  /** The app folder, `args.path`. */
  sitePath: Input<string>;
  /** Where the component writes its build files (`.sst/laravel/<name>`). */
  buildPath: string;
  reverb?: ResolvedReverbArgs;
}

/**
 * Works out every service the component creates, in creation order: web,
 * the workers, then Reverb. Checks the options first, so a mistake fails the
 * deploy before anything is created or written.
 */
export function planServices(name: string, args: LaravelArgs, options: PlanServicesOptions): ServicePlan[] {
  const { sitePath, buildPath, reverb } = options;

  // The name is also the component's build folder.
  if (!name || name === '.' || name === '..' || /[/\\]/.test(name)) {
    throw new Error(`Invalid LaravelService name "${name}": names must not contain "/" or "\\".`);
  }

  const runtime = resolveRuntime(args.type);
  assertRuntimeOptions(runtime, args);
  assertSupportedPhpVersion(args.config?.php);

  const workers = (args.workers ?? []).map((worker, index) => ({
    worker,
    workerName: (worker.name || `worker-${index + 1}`) as string,
  }));

  const blocks: [string, LaravelServiceArgs | undefined][] = [
    ['web', args.web],
    ['reverb', reverb],
    ...workers.map(({ worker, workerName }): [string, LaravelServiceArgs] => [`workers[${workerName}]`, worker]),
  ];

  for (const [label, config] of blocks) {
    assertLoadBalancerArgs(label, config?.loadBalancer, resolveAdvancedArgs(config).loadBalancer);
  }

  workers.forEach(({ workerName }, index) => {
    assertSafeWorkerName(workerName);

    if (workers.findIndex((other) => other.workerName === workerName) !== index) {
      throw new Error(`Two workers are named "${workerName}". Give each worker its own name.`);
    }
  });

  const plans: ServicePlan[] = isBinaryRuntime(runtime)
    ? planBinaryServices(runtime, name, args, options, workers)
    : planPhpServices(name, args, options, workers);

  for (const plan of plans) {
    Object.keys(plan.tasks).forEach(assertSafeS6ServiceName);
    assertTaskDependencies(plan.label, plan.tasks, BUILT_IN_S6_SERVICES[plan.image]);
  }

  return plans;
}

type NamedWorkers = { worker: NonNullable<LaravelArgs['workers']>[number]; workerName: string }[];

function planPhpServices(name: string, args: LaravelArgs, options: PlanServicesOptions, workers: NamedWorkers): ServicePlan[] {
  const { sitePath, buildPath, reverb } = options;
  const plans: ServicePlan[] = [];

  if (args.web) {
    const web = args.web;
    const { loadBalancer, transform, ...serviceArgs } = resolveBlockServiceArgs('web', web);

    plans.push({
      kind: 'web',
      label: 'web',
      resourceName: `${name}-Web`,
      image: 'web',
      buildPath: path.resolve(buildPath, 'web'),
      tasks: buildBackgroundTasks(web, { label: 'web' }),
      serviceArgs,
      scaling: web.scaling,
      loadBalancer: loadBalancer
        ? loadBalancer
        : {
            domain: web.domain,
            ports: buildDefaultPublicPorts({
              hasDomain: Boolean(web.domain),
              httpsRedirect: web.httpsRedirect ?? true,
            }),
            ...(web.healthCheck ? { health: { '8080/http': web.healthCheck } } : {}),
          },
      loadBalancerOptions: web.loadBalancer,
      transform,
      environment: buildWebServerEnvironment({
        accessLogs: web.accessLogs,
        loadBalancerAccessLogs: web.loadBalancer?.accessLogs,
      }),
      devCommand: `php ${sitePath}/artisan serve`,
    });
  }

  for (const { worker, workerName } of workers) {
    const resourceName = `${name}-${workerName}`;
    const { loadBalancer, transform, ...serviceArgs } = resolveBlockServiceArgs(`workers[${workerName}]`, worker);

    plans.push({
      kind: 'worker',
      workerName,
      label: `workers[${workerName}]`,
      resourceName,
      image: 'worker',
      buildPath: path.resolve(buildPath, `worker-${workerName}`),
      tasks: buildBackgroundTasks(worker, { stopContainerOnExit: true, label: `workers[${workerName}]` }),
      serviceArgs,
      scaling: worker.scaling,
      loadBalancer,
      loadBalancerOptions: worker.loadBalancer,
      transform,
      environment: {},
      devCommand: worker.queue && !worker.horizon ? `php ${sitePath}/artisan queue:work` : `php ${sitePath}/artisan horizon`,
    });
  }

  if (reverb) {
    const { loadBalancer, transform, ...serviceArgs } = resolveBlockServiceArgs('reverb', reverb);
    const reverbPort: Port = `${reverb.port}/http`;

    plans.push({
      kind: 'reverb',
      label: 'reverb',
      resourceName: `${name}-Reverb`,
      image: 'worker',
      buildPath: path.resolve(buildPath, 'worker-reverb'),
      tasks: buildBackgroundTasks({
        ...reverb,
        tasks: { 'laravel-reverb': { command: reverb.command } },
      }),
      serviceArgs,
      scaling: reverb.scaling,
      loadBalancer: loadBalancer ?? {
        domain: reverb.domain,
        ports: buildDefaultPublicPorts({
          hasDomain: Boolean(reverb.domain),
          forwardPort: reverb.port,
        }),
        health: {
          [reverbPort]: {
            path: '/apps',
            successCodes: '200-499',
          },
        },
      },
      loadBalancerOptions: reverb.loadBalancer,
      transform,
      environment: {},
      devCommand: `php ${sitePath}/artisan reverb:start`,
    });
  }

  return plans;
}

/**
 * Gives every process of a Laravel Rust or Go container its `timeoutKill`, and
 * returns the container's `stopTimeout`: a container that runs a queue
 * worker, the scheduler, or a task of its own gets the long budget, as those
 * may be in the middle of a job.
 */
function withShutdownBudget(tasks: Record<string, BackgroundTask>, servers: string[]) {
  const budget = Object.keys(tasks).some((task) => !servers.includes(task))
    ? RUST_SHUTDOWN.worker
    : RUST_SHUTDOWN.server;

  return {
    tasks: Object.fromEntries(Object.entries(tasks).map(([task, config]) => [task, { ...config, timeoutKill: budget.timeoutKill }])),
    stopTimeout: budget.stopTimeout,
  };
}

/** `cargo run`, with the binary when `config.rust.binary` names one, a plain value or an Output. */
function cargoRun(binary: Input<string> | undefined, command?: string): Input<string> {
  const run = (name: string | undefined) =>
    ['cargo run', ...(name ? [`--bin ${name}`] : []), ...(command ? [`-- ${command}`] : [])].join(' ');

  return typeof binary === 'string' || binary === undefined ? run(binary) : output(binary).apply(run);
}

/** `go run .`, from the app folder, with the app's command. */
function goRun(command?: string): string {
  return ['go run .', ...(command ? [command] : [])].join(' ');
}

/**
 * The services of a Laravel Rust or Laravel Go app. Every one runs the
 * `Dockerfile.rust` or `Dockerfile.go` image: the app's binary under
 * s6-overlay, as `www-data`. The web container runs the server (`app`, on
 * port 8080) as one of its processes.
 */
function planBinaryServices(runtime: BinaryRuntime, name: string, args: LaravelArgs, options: PlanServicesOptions, workers: NamedWorkers): ServicePlan[] {
  const { sitePath, buildPath, reverb } = options;
  const binary = runtime === 'rust' ? args.config?.rust?.binary : undefined;
  const run = (command?: string) => (runtime === 'go' ? goRun(command) : cargoRun(binary, command));
  const plans: ServicePlan[] = [];

  if (args.web) {
    const web = args.web;
    const { loadBalancer, transform, ...serviceArgs } = resolveBlockServiceArgs('web', web);
    const ownTasks = buildBackgroundTasks(web, { runtime, label: 'web' });

    if (RUST_SERVER_TASK in ownTasks) {
      throw new Error(`web.tasks.${RUST_SERVER_TASK} is the name of the process that serves HTTP in a ${frameworkName(runtime)} app. Name the task something else.`);
    }

    const { tasks, stopTimeout } = withShutdownBudget(
      {
        // When the server exits, the container stops, so ECS replaces it,
        // instead of s6 restarting an app that can't start, such as one
        // with an invalid environment, behind a load balancer.
        [RUST_SERVER_TASK]: { command: 'exec app', stopContainerOnExit: true },
        ...ownTasks,
      },
      [RUST_SERVER_TASK],
    );

    plans.push({
      kind: 'web',
      label: 'web',
      resourceName: `${name}-Web`,
      image: runtime,
      containerType: 'web',
      stopTimeout,
      buildPath: path.resolve(buildPath, 'web'),
      tasks,
      serviceArgs,
      scaling: web.scaling,
      loadBalancer: loadBalancer
        ? loadBalancer
        : {
            domain: web.domain,
            ports: buildDefaultPublicPorts({
              hasDomain: Boolean(web.domain),
              httpsRedirect: web.httpsRedirect ?? true,
            }),
            // `/up` answers the load balancer whatever the Host header is.
            // Every other route of a Laravel Rust or Go app answers 400 to
            // the task's IP address, which the load balancer sends.
            health: {
              '8080/http': output(web.healthCheck ?? {}).apply((healthCheck) => ({ path: '/up', ...healthCheck })),
            },
          },
      loadBalancerOptions: web.loadBalancer,
      transform,
      environment: {},
      devCommand: run(),
      devDirectory: sitePath,
    });
  }

  for (const { worker, workerName } of workers) {
    const label = `workers[${workerName}]`;
    const { loadBalancer, transform, ...serviceArgs } = resolveBlockServiceArgs(label, worker);
    const { tasks, stopTimeout } = withShutdownBudget(
      buildBackgroundTasks(worker, { stopContainerOnExit: true, runtime, label }),
      [],
    );
    // What the worker runs: its queue worker, else its scheduler, else its first task of the app's binary.
    const ownTask = Object.values((worker.tasks ?? {}) as Record<string, { command?: unknown }>)
      .map((task) => (typeof task.command === 'string' ? task.command.match(/^(?:exec )?app (.+)$/)?.[1] : undefined))
      .find(Boolean);
    const queue = tasks['laravel-queue']?.command.replace(/^exec app /, '');

    plans.push({
      kind: 'worker',
      workerName,
      label,
      resourceName: `${name}-${workerName}`,
      image: runtime,
      containerType: 'cli',
      stopTimeout,
      buildPath: path.resolve(buildPath, `worker-${workerName}`),
      tasks,
      serviceArgs,
      scaling: worker.scaling,
      loadBalancer,
      loadBalancerOptions: worker.loadBalancer,
      transform,
      environment: {},
      devCommand: run(queue ?? (worker.scheduler ? 'schedule:work' : ownTask ?? 'queue:work')),
      devDirectory: sitePath,
    });
  }

  if (reverb) {
    const { loadBalancer, transform, ...serviceArgs } = resolveBlockServiceArgs('reverb', reverb);
    const reverbPort: Port = `${reverb.port}/http`;
    const { tasks, stopTimeout } = withShutdownBudget({ 'laravel-reverb': { command: reverb.command } }, ['laravel-reverb']);

    plans.push({
      kind: 'reverb',
      label: 'reverb',
      resourceName: `${name}-Reverb`,
      image: runtime,
      containerType: 'cli',
      stopTimeout,
      buildPath: path.resolve(buildPath, 'worker-reverb'),
      tasks,
      serviceArgs,
      scaling: reverb.scaling,
      loadBalancer: loadBalancer ?? {
        domain: reverb.domain,
        ports: buildDefaultPublicPorts({
          hasDomain: Boolean(reverb.domain),
          forwardPort: reverb.port,
        }),
        // Laravel Rust's Reverb answers `/up` while it runs.
        health: {
          [reverbPort]: {
            path: '/up',
            successCodes: '200',
          },
        },
      },
      loadBalancerOptions: reverb.loadBalancer,
      transform,
      environment: {},
      devCommand: run('reverb:start'),
      devDirectory: sitePath,
    });
  }

  return plans;
}
