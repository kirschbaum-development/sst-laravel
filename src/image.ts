import * as fs from 'fs';
import * as path from 'path';
import { CustomResourceOptions, Input, output, Resource } from '@pulumi/pulumi';
import { appendDependsOn, composeTransform } from './service-args.js';
import { BinaryRuntime, DEFAULT_GO_VERSION, DEFAULT_NODE_VERSION, DEFAULT_RUST_VERSION } from './runtime.js';

/** Additional extension names, passed as words to install-php-extensions. */
export function serializePhpExtensions(extensions: string[]): string {
  if (!Array.isArray(extensions) || extensions.some((extension) =>
    typeof extension !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(extension))) {
    throw new Error('config.phpExtensions must be an array of PHP extension names, such as ["imagick", "pdo_pgsql"].');
  }

  return [...new Set(extensions)].join(' ');
}

/**
 * Each entry gets its own shell, like separate shell-form RUN instructions.
 * Quoting preserves the command verbatim until that shell executes it; &&
 * stops the build if an entry fails, even if later entries would succeed.
 */
export function serializeBuildCommands(commands: string[]): string {
  if (!Array.isArray(commands) || commands.some((command) =>
    typeof command !== 'string' || !command.trim() || command.includes('\0'))) {
    throw new Error('config.buildCommands must be an array of non-empty shell commands without null bytes.');
  }

  return commands.map((command) => `/bin/sh -c '${command.replace(/'/g, "'\\''")}'`).join(' && ');
}

/** Only built images are retained: deleting a shared digest can break the replacement. */
export function managedImageTransform(environmentFile?: Resource, user?: unknown) {
  return (args: object, opts: CustomResourceOptions, name: string): undefined => {
    opts.retainOnDelete ??= true;
    composeTransform(() => {}, user)(args, opts, name);

    // Keep the user's dependencies as well as the file the build must wait for.
    if (environmentFile) {
      appendDependsOn(opts, [environmentFile]);
    }

    return undefined;
  };
}

/** How the Laravel Rust or Go image builds the frontend: `config.rust.assets` or `config.go.assets`. */
export function resolveAssetsArgs(assets: string | false | undefined, option = 'config.rust.assets'): { ASSETS_MODE: string; ASSETS_COMMAND: string } {
  if (assets === undefined) {
    return { ASSETS_MODE: 'auto', ASSETS_COMMAND: '' };
  }

  if (assets === false) {
    return { ASSETS_MODE: 'none', ASSETS_COMMAND: '' };
  }

  if (typeof assets !== 'string' || !assets.trim() || assets.includes('\0')) {
    throw new Error(`${option} must be a shell command, or false to skip the frontend build.`);
  }

  return { ASSETS_MODE: 'command', ASSETS_COMMAND: assets };
}

const VERSION = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const BINARY = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;

/**
 * A Rust image tag, a Node.js image tag, or a Cargo binary name, checked
 * now when it's a plain string, or when the Output resolves.
 */
function checkedName(option: string, value: Input<string>, pattern: RegExp, example: string): Input<string> {
  const check = (resolved: unknown) => {
    if (typeof resolved !== 'string' || !pattern.test(resolved)) {
      throw new Error(`${option} must be a string such as ${example}, not ${JSON.stringify(resolved)}.`);
    }

    return resolved;
  };

  return typeof value === 'string' ? check(value) : output(value).apply(check);
}

/**
 * The `VITE_*` variables, as JSON with sorted keys, for the frontend build
 * (`SST_VITE_ENV`): Vite compiles them into the JavaScript, so they are
 * public, and the build gets only them.
 */
export function serializeViteEnvironment(variables: Record<string, string | undefined>): string {
  return JSON.stringify(Object.fromEntries(
    Object.keys(variables)
      .filter((key) => key.startsWith('VITE_') && variables[key] !== undefined)
      .sort()
      .map((key) => [key, variables[key]]),
  ));
}

/**
 * The paths of `config.environment.file` in the build context, relative and
 * with `/`, one per line: the path as configured and, when it's a symlink,
 * the file it points to. A path outside the app folder isn't in the
 * context. Nothing without a file.
 */
export function environmentSourceInContext(absSitePath: string, file: unknown): string | undefined {
  if (typeof file !== 'string' || !file) {
    return undefined;
  }

  const inContext = (root: string, target: string) => {
    const relative = path.relative(root, target);

    return relative && relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative)
      ? relative.split(path.sep).join('/')
      : undefined;
  };
  const real = (target: string) => {
    try {
      return fs.realpathSync(target);
    } catch {
      return undefined;
    }
  };
  const configured = path.resolve(absSitePath, file);
  const realRoot = real(absSitePath);
  const realFile = real(configured);
  const paths = new Set([
    inContext(absSitePath, configured),
    realRoot && realFile ? inContext(realRoot, realFile) : undefined,
  ].filter((value): value is string => value !== undefined));

  // The build reads the paths one per line: one with a line break would
  // stay in its layers.
  if ([...paths].some((value) => /[\r\n]/.test(value))) {
    throw new Error('config.environment.file, or the file it links to, has a line break in its path, so the build could not leave it out of the image. Rename it.');
  }

  return paths.size > 0 ? [...paths].join('\n') : undefined;
}

/** How a Laravel Rust or Go image is built: `config.rust` or `config.go`. */
export interface BinaryImageOptions {
  /** `config.rust.version` or `config.go.version`. */
  version?: Input<string>;
  /** `config.rust.node` or `config.go.node`. */
  node?: Input<string>;
  /** `config.rust.binary` (Laravel Rust only). */
  binary?: Input<string>;
  /** `config.rust.assets` or `config.go.assets`. */
  assets?: Input<string | false>;
  /** The public variables of the frontend build (`serializeViteEnvironment`). */
  viteEnvironment?: Input<string>;
  /**
   * `config.environment.file` in the app folder, and the file it points to
   * (`environmentSourceInContext`): the build stages remove them right after
   * copying the app, so no layer of the build cache SST exports has them.
   */
  environmentSource?: string;
  containerType: 'web' | 'cli';
}

/** @deprecated Use `BinaryImageOptions`. */
export type RustImageOptions = BinaryImageOptions;

export interface ImageOptions {
  /** Builds `Dockerfile.<role>`: `web`, `worker`, `rust` for Laravel Rust, or `go` for Laravel Go. */
  role: 'web' | 'worker' | BinaryRuntime;
  /** With `role: 'rust'` or `'go'`. */
  build?: BinaryImageOptions;
  /** The app folder, the Docker build context. */
  sitePath: Input<string>;
  /** The app folder as an absolute path. */
  absSitePath: string;
  /** Where the package is installed. */
  packagePath: string;
  php?: Input<number>;
  opcache?: Input<boolean>;
  phpExtensions?: Input<string[]>;
  buildCommands?: Input<string[]>;
  /** The generated s6 services of the service (`CUSTOM_CONF_PATH`). */
  servicesPath: string;
  /** The folder with the env file and deployment script (`DEPLOY_PATH`). */
  deployPath: string;
  /** The package's worker config, copied into the build folder (`CONF_PATH`). */
  confPath?: string;
}

/**
 * The image of an `sst.aws.Service`. Every build arg needs a matching `ARG`
 * in the deploy stage of the Dockerfile, or Docker drops it.
 */
export function buildImage(options: ImageOptions) {
  // Paths in the Dockerfile are relative to the build context.
  const relative = (absolute: string) => absolute.replace(options.absSitePath, '');
  const dockerfile = path
    .resolve(options.packagePath, `Dockerfile.${options.role}`)
    .replace(options.absSitePath, '.');

  if (options.role === 'rust' || options.role === 'go') {
    const role = options.role;
    const build = options.build ?? { containerType: 'web' };
    const option = `config.${role}`;

    if (role === 'go' && build.binary !== undefined) {
      throw new Error('config.go has no binary option: a Laravel Go app\'s main package is the module root.');
    }

    return {
      context: options.sitePath,
      dockerfile,
      target: 'deploy',
      args: {
        ...(role === 'rust'
          ? { RUST_VERSION: checkedName(`${option}.version`, build.version ?? DEFAULT_RUST_VERSION, VERSION, '"1.100"') }
          : { GO_VERSION: checkedName(`${option}.version`, build.version ?? DEFAULT_GO_VERSION, VERSION, '"1.27"') }),
        NODE_VERSION: checkedName(`${option}.node`, build.node ?? DEFAULT_NODE_VERSION, VERSION, '"24"'),
        ...(build.binary !== undefined ? { BINARY: checkedName(`${option}.binary`, build.binary, BINARY, '"example-app"') } : {}),
        ...(typeof build.assets === 'string' || build.assets === false || build.assets === undefined
          ? resolveAssetsArgs(build.assets, `${option}.assets`)
          : {
              ASSETS_MODE: output(build.assets).apply((assets) => resolveAssetsArgs(assets, `${option}.assets`).ASSETS_MODE),
              ASSETS_COMMAND: output(build.assets).apply((assets) => resolveAssetsArgs(assets, `${option}.assets`).ASSETS_COMMAND),
            }),
        SST_VITE_ENV: output(build.viteEnvironment ?? '{}'),
        ...(build.environmentSource ? { SST_ENV_SOURCE: build.environmentSource } : {}),
        ...(options.buildCommands !== undefined ? { BUILD_COMMANDS: output(options.buildCommands).apply(serializeBuildCommands) } : {}),
        ...(options.confPath ? { CONF_PATH: relative(options.confPath) } : {}),
        CUSTOM_CONF_PATH: relative(options.servicesPath),
        DEPLOY_PATH: relative(options.deployPath),
        CONTAINER_TYPE: build.containerType,
      },
    };
  }

  return {
    context: options.sitePath,
    dockerfile,
    target: 'deploy',
    args: {
      PHP_VERSION: (options.php ?? 8.4).toString(),
      SST_PHP_OPCACHE_ENABLE: output(options.opcache).apply((opcache) => (opcache === false ? '0' : '1')),
      ...(options.phpExtensions !== undefined ? { PHP_EXTENSIONS: output(options.phpExtensions).apply(serializePhpExtensions) } : {}),
      ...(options.buildCommands !== undefined ? { BUILD_COMMANDS: output(options.buildCommands).apply(serializeBuildCommands) } : {}),
      ...(options.confPath ? { CONF_PATH: relative(options.confPath) } : {}),
      CUSTOM_CONF_PATH: relative(options.servicesPath),
      DEPLOY_PATH: relative(options.deployPath),
    },
  };
}
