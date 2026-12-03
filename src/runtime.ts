import type { LaravelArgs } from '../laravel-sst';

/** What the app is written in: Laravel (PHP), Laravel Rust, or Laravel Go. */
export type Runtime = 'php' | 'rust' | 'go';

/**
 * The runtimes whose app is one binary, built in the image and run under
 * s6 as the web server, queue worker, and scheduler: Laravel Rust and
 * Laravel Go. They share the image layout, the processes, and how the
 * environment reaches the app.
 */
export type BinaryRuntime = 'rust' | 'go';

export function isBinaryRuntime(runtime: Runtime | undefined): runtime is BinaryRuntime {
  return runtime === 'rust' || runtime === 'go';
}

/** The framework's name, for messages. */
export function frameworkName(runtime: Runtime): string {
  return runtime === 'rust' ? 'Laravel Rust' : runtime === 'go' ? 'Laravel Go' : 'Laravel';
}

/** The Rust image tag the binary is built with. Laravel Rust 0.1 needs 1.99 or later. */
export const DEFAULT_RUST_VERSION = '1.100';

/** The Go image tag the binary is built with. Laravel Go 0.1 needs 1.27 or later. */
export const DEFAULT_GO_VERSION = '1.27';

/** The Node.js image the frontend is built with. */
export const DEFAULT_NODE_VERSION = '24';

/** The command that runs the app's binary in the Rust and Go images. */
export const RUST_BINARY = 'app';
export const APP_BINARY = RUST_BINARY;

/**
 * The runtime the component deploys, from `type`. It decides which images,
 * commands, and variables every service gets, so it must be known while the
 * services are planned: a plain string, not an `Input`.
 */
export function resolveRuntime(type: unknown): Runtime {
  if (type === undefined || type === 'php') {
    return 'php';
  }

  if (type === 'rust' || type === 'go') {
    return type;
  }

  throw new Error(`type must be "php", "rust", or "go" as a plain string, not ${describe(type)}.`);
}

function describe(value: unknown): string {
  return typeof value === 'string' ? JSON.stringify(value) : `a ${typeof value === 'object' ? 'value that is not a string (an Output?)' : typeof value}`;
}

/**
 * Checks that the options fit the runtime: the PHP options don't apply to a
 * Laravel Rust or Laravel Go app, and `config.rust` and `config.go` only
 * apply to their own.
 */
export function assertRuntimeOptions(runtime: Runtime, args: LaravelArgs): void {
  const config = args.config ?? {};

  if (config.rust !== undefined && runtime !== 'rust') {
    throw new Error('config.rust only applies with type: "rust".');
  }

  if (config.go !== undefined && runtime !== 'go') {
    throw new Error('config.go only applies with type: "go".');
  }

  if (!isBinaryRuntime(runtime)) {
    return;
  }

  const name = frameworkName(runtime);
  const phpOptions = (['php', 'opcache', 'phpExtensions'] as const).filter((key) => config[key] !== undefined);

  if (phpOptions.length > 0) {
    throw new Error(`config.${phpOptions[0]} only applies to PHP apps; remove it with type: "${runtime}".`);
  }

  // It decides which resources the app gets (the uploaded environment of
  // its links, the APP_URL of its task definitions).
  const autoInject = config.environment?.autoInject;
  if (autoInject !== undefined && typeof autoInject !== 'boolean') {
    throw new Error(`config.environment.autoInject must be true or false with type: "${runtime}", not an Output.`);
  }

  // The build leaves the env file out of every layer, by its path.
  const file = config.environment?.file;
  if (file !== undefined && typeof file !== 'string') {
    throw new Error(`config.environment.file must be a plain string with type: "${runtime}", not an Output.`);
  }

  if (config.environment?.inImage) {
    throw new Error(`config.environment.inImage is not supported with type: "${runtime}": the environment is never stored in the images.`);
  }

  const blocks: [string, { horizon?: unknown } | undefined][] = [
    ['web', args.web],
    ...(args.workers ?? []).map((worker, index): [string, { horizon?: unknown }] => [`workers[${(worker.name as string | undefined) || `worker-${index + 1}`}]`, worker]),
  ];

  for (const [label, block] of blocks) {
    if (block?.horizon !== undefined) {
      throw new Error(`${label}.horizon only applies to PHP apps: ${name} has no Horizon. Use ${label}.queue to run a queue worker.`);
    }
  }

  if (args.web?.accessLogs !== undefined) {
    throw new Error(`web.accessLogs only applies to PHP apps, whose web container runs nginx. ${name} serves HTTP itself; use web.loadBalancer.accessLogs for request logs.`);
  }

  // Laravel Go's `reverb:start` is a server for local development: its
  // guides send production broadcasting to Laravel Cloud's managed Reverb.
  if (runtime === 'go' && args.reverb) {
    throw new Error('reverb is not supported with type: "go": Laravel Go\'s reverb:start is a server for local development. Broadcast through a hosted Pusher-compatible service, such as Laravel Cloud\'s managed Reverb, and set its credentials in the environment.');
  }
}
