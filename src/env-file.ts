import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { ComponentResource, Input, Output, output, rootStackResource, runtime, unsecret } from '@pulumi/pulumi';
import type { LaravelArgs, LaravelLink } from '../laravel-sst';
import { buildLinkedEnvironment } from './links';
import { EnvFile, EnvFileInputs, isImageVariable, stableStringify } from './env-file-resource';
import { EnvStorage, envFileStorageInput } from './env-storage';
import { parseEnvFile } from './dotenv';
import { loadGodotenvFile } from './godotenv';
import { fingerprintSecrets, pullSecrets } from './secrets-manager';

/**
 * The `.env` the images copy when ECS sets the variables instead. The
 * container replaces it when it starts (see `stageEnvironmentScript`).
 */
export const PLACEHOLDER_ENV_FILE = '# sst-laravel: ECS sets the environment variables. The container writes them here when it starts.\n';

export interface EnvironmentFileOptions {
  /** The component that owns the resources created here. */
  parent: ComponentResource;
  name: string;
  /** The env file the images copy into the app. */
  envFilePath: string;
  absSitePath: string;
  environment?: NonNullable<LaravelArgs['config']>['environment'];
  links?: LaravelLink[];
  /** Variables added after the linked resources' (Reverb's). */
  variables: Record<string, Input<string | undefined>>;
  appUrl?: Input<string | undefined>;
  /** `LOG_STDERR_FORMATTER`, added when the source sets none. */
  logFormatter?: string;
  /** Notes for the deploy output. */
  messages: string[];
  /**
   * Where the variables are uploaded for ECS. Without it, the env file is
   * written for the images to copy.
   */
  storage?: EnvStorage;
  /** The containers' own variables, which `${VAR}` in the env file can read. */
  runtimeEnvironment?: Input<Record<string, Input<string>>>;
  /** `rust` for a Laravel Rust app, `go` for a Laravel Go app (see `EnvFileInputs.runtime`). */
  runtime?: 'rust' | 'go';
  /** `LOG_FORMAT`, added when the source sets none (Laravel Rust and Go). */
  logFormat?: string;
  /** The region the app is deployed to (Laravel Rust's and Go's AWS_DEFAULT_REGION). */
  region?: Input<string>;
  /**
   * Create the resource without `file` or `secrets`, for the variables the
   * package adds alone (a Laravel Rust or Go app with linked resources).
   */
  withoutSource?: boolean;
}

export interface EnvironmentFile {
  resource: EnvFile;
  /** With `storage`, the uploaded env file, for the services' `environmentFiles`. */
  objectArn?: Output<string>;
}

/**
 * Creates the resource that provides the containers' environment, from
 * `config.environment.file` or a `RemoteEnvVault` (which wins when both are
 * set). With `storage`, it uploads the variables for ECS to set, once the
 * bucket's policies are in place, and the images copy a placeholder `.env`.
 * Otherwise it writes the `.env` the images copy. Returns it, so the images
 * or the services can depend on it. Without either source, the images get no
 * `.env` of their own.
 */
export function prepareEnvironmentFile(options: EnvironmentFileOptions): EnvironmentFile | undefined {
  const { envFilePath, environment } = options;
  const secrets = environment?.secrets;
  const file = environment?.file as string | undefined;

  if (!secrets && !file && !options.withoutSource) {
    return undefined;
  }

  const sourcePath = secrets || !file ? undefined : path.resolve(options.absSitePath, file);
  const source = sourcePath && fs.existsSync(sourcePath) ? fs.readFileSync(sourcePath) : undefined;

  if (sourcePath && !source) {
    const message = `config.environment.file "${file}" was not found, so the containers get an .env without your variables.`;
    console.warn(`[sst-laravel] ${message}`);
    options.messages.push(message);
  }

  const sourceNames = source ? sourceVariables(source.toString('utf8'), options.runtime) : undefined;

  if (sourceNames) {
    warnAboutGoDbConnection(sourceNames, options.messages, options.runtime);
  }

  if (options.storage) {
    // Nothing secret goes into the images, previews included.
    fs.mkdirSync(path.dirname(envFilePath), { recursive: true });
    fs.writeFileSync(envFilePath, PLACEHOLDER_ENV_FILE);
    fs.chmodSync(envFilePath, 0o600);

    if (sourceNames) {
      warnAboutImageVariables(Object.keys(sourceNames), options.messages, options.runtime);
    }
  } else if (runtime.isDryRun() && !fs.existsSync(envFilePath)) {
    // Previews don't create the resource, but may build the images: give them
    // a file when there is none yet. A deploy rewrites it before the build.
    fs.mkdirSync(path.dirname(envFilePath), { recursive: true });
    fs.writeFileSync(
      envFilePath,
      source ?? '# WARNING: RemoteEnvVault secrets are loaded during deployment. Preview uses a placeholder file.\n',
    );
    fs.chmodSync(envFilePath, 0o600);
  }

  const autoInject = environment?.autoInject !== false;
  const { linkedEnvironment, linkedSecrets } = autoInject
    ? buildLinkedEnvironment(options.links, options.variables, options.runtime ?? 'php', options.region)
    : { linkedEnvironment: {}, linkedSecrets: [] };

  const resourceName = secrets ? `${options.name}-RemoteEnv` : `${options.name}-EnvFile`;
  const shared = {
    envFilePath,
    autoInject,
    appUrl: options.appUrl,
    ...(options.logFormatter ? { logFormatter: options.logFormatter } : {}),
    linkedEnvironment,
    linkedSecrets,
    ...(options.runtime ? { runtime: options.runtime, ...(options.logFormat ? { logFormat: options.logFormat } : {}) } : {}),
    ...(options.storage
      ? {
          storage: envFileStorageInput(options.storage, resourceName),
          runtimeEnvironment: options.runtimeEnvironment,
        }
      : {}),
  };
  const inputs: EnvFileInputs = secrets
    ? {
        ...shared,
        secretPath: secrets.path,
        fingerprint: output(secrets.path).apply(async (secretPath) => {
          const variables = await pullSecrets(secretPath);

          if (options.storage && variables) {
            warnAboutImageVariables(Object.keys(variables), options.messages, options.runtime);
          }

          if (variables) {
            warnAboutGoDbConnection(variables, options.messages, options.runtime);
          }

          return fingerprintSecrets(variables);
        }),
      }
    : {
        ...shared,
        sourcePath,
        fingerprint: source ? createHash('sha256').update(source).digest('hex') : file ? 'missing' : 'none',
      };
  const objectKey = options.storage ? envFileObjectKey(inputs) : undefined;
  const resource = new EnvFile(
    resourceName,
    { ...inputs, objectKey },
    {
      parent: options.parent,
      dependsOn: options.storage?.policies,
      aliases: secrets
        ? [
            // Its name before it handled env files too, under the component
            // (0.6.1) and before it had a parent.
            { name: `${options.name}-RemoteEnv.sst.aws.RemoteEnvFile` },
            { name: `${options.name}-RemoteEnv.sst.aws.RemoteEnvFile`, parent: rootStackResource },
          ]
        : undefined,
    },
  );

  return { resource, objectArn: objectKey && options.storage?.objectArn(objectKey) };
}

/**
 * Where the env file goes in the bucket: named after a hash of everything it
 * is written from, the source's fingerprint included, so it changes when the
 * variables do. Local paths are left out, so every machine deploying the same
 * variables uploads to the same key and the services keep their task
 * definition. Worked out before the upload, so the services' execution roles
 * don't wait for it (see `EnvFileInputs.objectKey`). The hash reveals nothing
 * of the values, so the key isn't kept secret.
 */
export function envFileObjectKey(inputs: EnvFileInputs): Output<string> {
  const { envFilePath: _envFilePath, sourcePath: _sourcePath, ...written } = inputs;

  return unsecret(output(written).apply((resolved) =>
    `env/${createHash('sha256').update(stableStringify(resolved)).digest('hex')}.env`,
  ));
}

/**
 * The variables of the env file, for the deploy's messages: read the way a
 * Laravel Go app reads it (godotenv also takes `KEY: value`), or else as
 * phpdotenv does. A file Laravel Go can't read gives none here: the
 * deploy fails on it with the line.
 */
function sourceVariables(content: string, runtime?: 'rust' | 'go'): Record<string, string> {
  if (runtime !== 'go') {
    return parseEnvFile(content);
  }

  try {
    return loadGodotenvFile(content);
  } catch {
    return {};
  }
}

/**
 * In Laravel Go, `DB_CONNECTION` names one of the connections the app adds
 * itself, and the app stops when it names another, as a PHP habit such as
 * `pgsql` does. The deploy can't see the app's connections, so it says so
 * rather than fail.
 */
function warnAboutGoDbConnection(variables: Record<string, string>, messages: string[], runtime?: 'rust' | 'go') {
  if (runtime !== 'go' || !variables.DB_CONNECTION) {
    return;
  }

  const message = `The environment sets DB_CONNECTION=${JSON.stringify(variables.DB_CONNECTION)}. In Laravel Go it names one of the connections the app adds to cfg.Database.Connections, and the app stops when it names another; remove it unless it names one of yours (DATABASE_URL is the default connection).`;
  console.warn(`[sst-laravel] ${message}`);
  messages.push(message);
}

/**
 * Variables the images set are left out of what ECS sets: Laravel never let
 * the `.env` override them, so they had no effect there either.
 */
function warnAboutImageVariables(names: string[], messages: string[], runtime?: 'rust' | 'go') {
  const ignored = names.filter((name) => isImageVariable(name, runtime ?? 'php'));

  if (ignored.length > 0) {
    const message = runtime === 'rust' || runtime === 'go'
      ? `The environment sets ${ignored.join(', ')}, which the container image sets: where the server listens and where the app is. They are left out.`
      : `The environment sets ${ignored.join(', ')}, which the container image sets. They are left out, as Laravel ignored them in the .env. Set them in config.environment.vars to change them.`;
    console.warn(`[sst-laravel] ${message}`);
    messages.push(message);
  }
}
