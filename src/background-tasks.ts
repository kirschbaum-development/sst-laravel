import * as fs from 'fs';
import * as path from 'path';
import { isBinaryRuntime, Runtime } from './runtime';

/**
 * A single supervised background process, matching the shape of the `tasks`
 * entries on the `web` and `workers[]` config blocks.
 */
export interface BackgroundTask {
  command: string;
  dependencies?: string[];
  /**
   * Stop the container when the process exits, so ECS replaces it, instead
   * of s6 restarting the process in place. Set on the Horizon and scheduler
   * of workers.
   */
  stopContainerOnExit?: boolean;
  /**
   * Milliseconds s6 waits for the process to exit after asking it to stop
   * (SIGTERM), before it kills it. Written as the service's `timeout-kill`.
   * Without it, s6 waits until the container is killed.
   */
  timeoutKill?: number;
}

/**
 * The task-bearing subset of a `web` or `workers[]` config block. Fields are
 * typed loosely because the component declares them as Pulumi `Input`s but
 * consumes them synchronously as plain values.
 */
export interface BackgroundTasksConfig {
  horizon?: unknown;
  scheduler?: unknown;
  queue?: unknown;
  tasks?: unknown;
}

/** Where a queue worker takes jobs from, and how many it runs at once. */
export interface QueueWorkerOptions {
  /** The queue connection, such as `sqs` or `redis`. The app's default when unset. */
  connection?: string;
  /** The queues to work, in priority order. The connection's default queue when unset. */
  queues?: string[];
  /** Jobs to run at once (Laravel Rust and Go only). */
  concurrency?: number;
}

/** Connection and queue names: safe in a shell command without quotes. */
const QUEUE_NAME = /^[A-Za-z0-9_.:-]+$/;

/**
 * The command of the queue worker of a `queue` option: `true`, or the
 * connection, queues, and concurrency. Laravel Rust's and Go's workers
 * finish the jobs they run when told to stop; `exec` makes the worker the
 * process s6 stops.
 */
export function buildQueueCommand(runtime: Runtime, label: string, queue: unknown): string {
  const worker = isBinaryRuntime(runtime) ? 'exec app queue:work' : 'exec php artisan queue:work';

  if (queue === true) {
    return worker;
  }

  if (!queue || typeof queue !== 'object' || Array.isArray(queue)) {
    throw new Error(`${label}.queue must be true or { connection?, queues?, concurrency? }.`);
  }

  const { connection, queues, concurrency, ...unknown } = queue as Record<string, unknown>;
  const extra = Object.keys(unknown);

  if (extra.length > 0) {
    throw new Error(`${label}.queue has an unknown option: ${extra[0]}. Use connection, queues, or concurrency.`);
  }

  if (connection !== undefined && (typeof connection !== 'string' || !QUEUE_NAME.test(connection))) {
    throw new Error(`${label}.queue.connection must be a connection name of letters, numbers, ".", "_", ":", or "-".`);
  }

  if (queues !== undefined && (!Array.isArray(queues) || queues.length === 0 || queues.some((name) => typeof name !== 'string' || !QUEUE_NAME.test(name)))) {
    throw new Error(`${label}.queue.queues must be a non-empty list of queue names of letters, numbers, ".", "_", ":", or "-".`);
  }

  if (concurrency !== undefined) {
    if (!isBinaryRuntime(runtime)) {
      throw new Error(`${label}.queue.concurrency only applies to Laravel Rust and Laravel Go apps (type: "rust" or "go"). Run more workers instead.`);
    }

    if (typeof concurrency !== 'number' || !Number.isInteger(concurrency) || concurrency < 1) {
      throw new Error(`${label}.queue.concurrency must be a positive whole number.`);
    }
  }

  return [
    worker,
    ...(connection ? [connection] : []),
    ...(queues ? [`--queue=${(queues as string[]).join(',')}`] : []),
    ...(concurrency !== undefined ? [`--concurrency=${concurrency}`] : []),
  ].join(' ');
}

/**
 * The s6 services a task can depend on besides the other tasks of its
 * container: s6-overlay's `base` bundle, and nginx and php-fpm on web. In
 * the Laravel Rust and Go images the server is a task of the web container
 * (`laravel-server`), so the other tasks can depend on it as on any task.
 */
export const BUILT_IN_S6_SERVICES = {
  web: ['base', 'nginx', 'php-fpm'],
  worker: ['base'],
  rust: ['base'],
  go: ['base'],
};

/**
 * Names s6-overlay and the ServerSideUp images already define. A task with
 * one of them fails to compile when the container starts.
 */
const RESERVED_TASK_NAMES = [
  'user',
  'user2',
  'base',
  'top',
  'fix-attrs',
  'legacy-cont-init',
  'legacy-services',
  'nginx',
  'php-fpm',
];

const SAFE_TASK_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

const isSafeS6Name = (name: string) => SAFE_TASK_NAME.test(name) && !name.includes('..');

/**
 * Ensures a task name is a single safe path segment, so generated s6 files
 * stay inside the build directory and cannot collide with the stock s6
 * services shipped in the base images.
 */
export function assertSafeS6ServiceName(name: string): void {
  if (!isSafeS6Name(name)) {
    throw new Error(
      `Invalid background task name "${name}": names must contain only letters, numbers, ".", "_" or "-", and must not start with "." or contain path separators.`,
    );
  }

  if (RESERVED_TASK_NAMES.includes(name) || name.startsWith('s6rc-')) {
    throw new Error(
      `Invalid background task name "${name}": this name is reserved by the s6 services built into the container image.`,
    );
  }
}

/**
 * Ensures every dependency of the tasks names another task of the same
 * container or one of the `builtIn` services. s6 refuses to start a
 * container whose services depend on one that doesn't exist.
 */
export function assertTaskDependencies(
  label: string,
  tasks: Record<string, BackgroundTask>,
  builtIn: string[],
): void {
  for (const [taskName, task] of Object.entries(tasks)) {
    for (const dependency of task.dependencies ?? []) {
      if (dependency === taskName || (!(dependency in tasks) && !builtIn.includes(dependency))) {
        throw new Error(
          `${label}.tasks.${taskName} depends on "${dependency}", which is not another task of ${label}. Tasks can depend on the other tasks of the same container, or on: ${builtIn.join(', ')}.`,
        );
      }
    }
  }
}

/**
 * Ensures a worker name is a single safe path segment. Worker names only
 * shape the `worker-<name>` build directory, so unlike task names they may
 * use any characters except path separators.
 */
export function assertSafeWorkerName(name: string): void {
  if (!name || name === '.' || name === '..' || /[/\\]/.test(name)) {
    throw new Error(
      `Invalid worker name "${name}": names must be a single path segment without "/" or "\\".`,
    );
  }
}

/**
 * The scheduler: `schedule:run` at the start of every minute, without
 * waiting for the previous one, like `schedule:work`. Not `schedule:work`
 * itself: it writes the output and the errors of `schedule:run` to its own
 * output, together, so a JSON log line a task writes, and the `sst_laravel`
 * event of a task that finished, end up after the task's "Running" line,
 * which isn't finished until the task is. Here `schedule:run` writes to the
 * container's stdout and stderr, apart.
 */
export const SCHEDULER_COMMAND = [
  'while true; do',
  '  sleep $((60 - 10#$(date +%S)))',
  '  php artisan schedule:run &',
  'done',
].join('\n');

/**
 * Laravel Rust's and Go's scheduler. `schedule:work` runs the due tasks at
 * the start of every minute, and when it's told to stop, starts no more and
 * waits for the runs in progress. Laravel Rust's runs each minute as a
 * process of its own; Laravel Go's runs them in the same process, which
 * writes each task's output to the container's.
 */
export const RUST_SCHEDULER_COMMAND = 'exec app schedule:work';

/**
 * Merges the custom `tasks` map with the `horizon`/`scheduler`/`queue`
 * defaults. The defaults win over same-named custom tasks. With
 * `stopContainerOnExit` (workers), the container stops when Horizon, the
 * scheduler, or the queue worker exits.
 */
export function buildBackgroundTasks(
  config: BackgroundTasksConfig,
  options: { stopContainerOnExit?: boolean; runtime?: Runtime; label?: string } = {},
): Record<string, BackgroundTask> {
  const runtime = options.runtime ?? 'php';
  const tasks: Record<string, BackgroundTask> = {
    ...((config.tasks as Record<string, BackgroundTask>) ?? {}),
  };
  const stop = options.stopContainerOnExit ? { stopContainerOnExit: true } : {};

  if (config.horizon) {
    tasks['laravel-horizon'] = { command: 'php artisan horizon', ...stop };
  }

  if (config.scheduler) {
    tasks['laravel-scheduler'] = { command: isBinaryRuntime(runtime) ? RUST_SCHEDULER_COMMAND : SCHEDULER_COMMAND, ...stop };
  }

  if (config.queue !== undefined && config.queue !== false) {
    tasks['laravel-queue'] = { command: buildQueueCommand(runtime, options.label ?? 'workers', config.queue), ...stop };
  }

  return tasks;
}

/**
 * The `finish` script of a task. s6 runs it when the process exits. When s6
 * stopped the process (the container is shutting down), it does nothing.
 * Otherwise it logs a `process_exit` JSON line (the CLI's `status --since`
 * reads them), and with `stopContainer`, stops the container with the
 * process's exit code, so ECS replaces it; without, s6 restarts the process.
 * Task names are checked to be safe in the JSON and the shell.
 */
export function finishScript(taskName: string, stopContainer: boolean): string {
  const action = stopContainer ? 'stop_container' : 'restart';
  const next = stopContainer ? 'Stopping the container.' : 'Restarting it.';

  return [
    '#!/bin/sh',
    '# s6 passes the exit code, or 256 and the signal when a signal killed the process.',
    'if [ "$(/command/s6-svstat -o wantedup .)" = "false" ]; then',
    '  exit 0',
    'fi',
    '',
    'code="$1"',
    'if [ "$code" -eq 256 ]; then',
    '  code=$((128 + $2))',
    'fi',
    '',
    `echo '{"sst_laravel":"process_exit","process":"${taskName}","exit_code":'"$code"',"action":"${action}","message":"${taskName} exited with code '"$code"'. ${next}"}' >&2`,
    ...(stopContainer
      ? ['echo "$code" > /run/s6-linux-init-container-results/exitcode', 'exec /run/s6/basedir/bin/halt']
      : ['exit 0']),
    '',
  ].join('\n');
}

/**
 * Writes the s6-overlay services of the given tasks into a build directory
 * that is later copied over the image root:
 *
 * - `etc/s6-overlay/s6-rc.d/<task>`: the longrun, depending on s6-overlay's
 *   `base` bundle and the task's `dependencies`.
 * - `etc/s6-overlay/user-bundles.d/user/contents.d/<task>`: adds it to the
 *   `user` bundle, which s6-overlay starts.
 *
 * The bundle must stay out of `s6-rc.d`: s6-overlay 3.2.3.2 (ServerSideUp
 * v5) ignores `user-bundles.d` when `s6-rc.d/user` exists, so nginx and
 * php-fpm never start, and it writes to `/etc` at boot, which fails as
 * www-data.
 *
 * Always creates the `contents.d` folder, so the Docker COPY step never
 * fails, even when no tasks are configured. The build directory is wiped
 * before regenerating so tasks removed since the previous run don't linger.
 */
export function writeS6TaskFiles(
  tasks: Record<string, BackgroundTask>,
  buildPath: string,
): void {
  for (const [taskName, task] of Object.entries(tasks)) {
    assertSafeS6ServiceName(taskName);

    for (const dependency of task.dependencies ?? []) {
      if (!isSafeS6Name(dependency)) {
        throw new Error(`Invalid dependency "${dependency}" of background task "${taskName}".`);
      }
    }
  }

  fs.rmSync(buildPath, { recursive: true, force: true });

  const s6RcDPath = path.resolve(buildPath, 'etc/s6-overlay/s6-rc.d');
  const s6UserContentsPath = path.resolve(buildPath, 'etc/s6-overlay/user-bundles.d/user/contents.d');

  fs.mkdirSync(s6UserContentsPath, { recursive: true });

  Object.entries(tasks).forEach(([taskName, config]) => {
    const tasksDir = path.resolve(s6RcDPath, taskName);
    const dependenciesDir = path.join(tasksDir, 'dependencies.d');
    fs.mkdirSync(dependenciesDir, { recursive: true });

    fs.writeFileSync(
      path.join(tasksDir, 'script'),
      `#!/command/with-contenv bash\ncd /var/www/html\n${config.command}`,
      { mode: 0o777 },
    );
    fs.writeFileSync(
      path.join(tasksDir, 'run'),
      `#!/command/execlineb -P\n/etc/s6-overlay/s6-rc.d/${taskName}/script`,
      { mode: 0o777 },
    );
    fs.writeFileSync(path.join(tasksDir, 'type'), 'longrun');

    for (const dependency of ['base', ...(config.dependencies ?? [])]) {
      fs.writeFileSync(path.join(dependenciesDir, dependency), '');
    }

    fs.writeFileSync(path.join(tasksDir, 'finish'), finishScript(taskName, Boolean(config.stopContainerOnExit)), { mode: 0o777 });

    if (config.timeoutKill !== undefined) {
      fs.writeFileSync(path.join(tasksDir, 'timeout-kill'), `${config.timeoutKill}\n`);
    }

    fs.writeFileSync(path.join(s6UserContentsPath, taskName), '');
  });
}
