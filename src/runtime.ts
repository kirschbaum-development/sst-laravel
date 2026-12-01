import type { LaravelArgs } from '../laravel-sst';

/** What the app is written in: Laravel (PHP), or Laravel Rust. */
export type Runtime = 'php' | 'rust';

/** The Rust image tag the binary is built with. Laravel Rust 0.1 needs 1.99 or later. */
export const DEFAULT_RUST_VERSION = '1.100';

/** The Node.js image the frontend is built with. */
export const DEFAULT_NODE_VERSION = '24';

/** The command that runs the app's binary in the Rust images. */
export const RUST_BINARY = 'app';

/**
 * The runtime the component deploys, from `type`. It decides which images,
 * commands, and variables every service gets, so it must be known while the
 * services are planned: a plain string, not an `Input`.
 */
export function resolveRuntime(type: unknown): Runtime {
  if (type === undefined || type === 'php') {
    return 'php';
  }

  if (type === 'rust') {
    return 'rust';
  }

  throw new Error(`type must be "php" or "rust" as a plain string, not ${describe(type)}.`);
}

function describe(value: unknown): string {
  return typeof value === 'string' ? JSON.stringify(value) : `a ${typeof value === 'object' ? 'value that is not a string (an Output?)' : typeof value}`;
}

/**
 * Checks that the options fit the runtime: the PHP options don't apply to a
 * Laravel Rust app, and `config.rust` doesn't apply to a PHP one.
 */
export function assertRuntimeOptions(runtime: Runtime, args: LaravelArgs): void {
  const config = args.config ?? {};

  if (runtime === 'php') {
    if (config.rust !== undefined) {
      throw new Error('config.rust only applies with type: "rust".');
    }

    return;
  }

  const phpOptions = (['php', 'opcache', 'phpExtensions'] as const).filter((key) => config[key] !== undefined);

  if (phpOptions.length > 0) {
    throw new Error(`config.${phpOptions[0]} only applies to PHP apps; remove it with type: "rust".`);
  }

  // It decides which resources a Laravel Rust app gets (the uploaded
  // environment of its links, the APP_URL of its task definitions).
  const autoInject = config.environment?.autoInject;
  if (autoInject !== undefined && typeof autoInject !== 'boolean') {
    throw new Error('config.environment.autoInject must be true or false with type: "rust", not an Output.');
  }

  // The build leaves the env file out of every layer, by its path.
  const file = config.environment?.file;
  if (file !== undefined && typeof file !== 'string') {
    throw new Error('config.environment.file must be a plain string with type: "rust", not an Output.');
  }

  if (config.environment?.inImage) {
    throw new Error('config.environment.inImage is not supported with type: "rust": the environment is never stored in the images.');
  }

  const blocks: [string, { horizon?: unknown } | undefined][] = [
    ['web', args.web],
    ...(args.workers ?? []).map((worker, index): [string, { horizon?: unknown }] => [`workers[${(worker.name as string | undefined) || `worker-${index + 1}`}]`, worker]),
  ];

  for (const [label, block] of blocks) {
    if (block?.horizon !== undefined) {
      throw new Error(`${label}.horizon only applies to PHP apps: Laravel Rust has no Horizon. Use ${label}.queue to run a queue worker.`);
    }
  }

  if (args.web?.accessLogs !== undefined) {
    throw new Error('web.accessLogs only applies to PHP apps, whose web container runs nginx. Laravel Rust serves HTTP itself; use web.loadBalancer.accessLogs for request logs.');
  }
}
