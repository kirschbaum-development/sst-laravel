import { CustomResourceOptions, Input, Output, dynamic } from '@pulumi/pulumi';
import { loadEnvFile, parseEnvFile, toEcsEnvFileContent, toEnvFileContent } from './dotenv.js';
import { loadDotenvyFile, toDotenvyFileContent } from './dotenvy.js';

// The provider runs in Pulumi's dynamic provider host, which gets it
// serialized: everything it uses must be in this file, `./dotenv`, or
// `./dotenvy`, and modules are imported inside the functions.

/** Where the containers get their variables from, instead of an image file. */
export interface EnvFileStorage {
  /** The bucket the env files are uploaded to. */
  bucket: string;
  region: string;
  partition: string;
  /** The customer-managed key that encrypts the env file and the secret. */
  kmsKeyArn?: string;
  /**
   * The Secrets Manager secret that holds the values that span lines. Each
   * `EnvFile` has its own, as it deletes it when it is removed.
   */
  secretName: string;
}

export interface EnvFileInputs {
  /** Where to write the env file, when the images copy it. */
  envFilePath: Input<string>;
  /** The env file to start from (`config.environment.file`), copied as written. */
  sourcePath?: Input<string>;
  /** The Secrets Manager path of a `RemoteEnvVault` to start from. */
  secretPath?: Input<string>;
  /** Changes with the source, so the file is rewritten when the source changes. */
  fingerprint: Input<string>;
  autoInject?: Input<boolean>;
  appUrl?: Input<string | undefined>;
  /** `LOG_STDERR_FORMATTER`, added when the source sets none. */
  logFormatter?: Input<string>;
  linkedEnvironment?: Input<Record<string, Input<string | undefined> | undefined>>;
  linkedSecrets?: Input<Array<{ name: Input<string>; value: Input<string> }>>;
  /** Upload the variables for ECS instead of writing the file the images copy. */
  storage?: Input<EnvFileStorage>;
  /**
   * Where the env file is uploaded to in the bucket, set with `storage`. It
   * changes with the other inputs (`envFileObjectKey`), and is known before
   * the upload, so the services' execution roles, which the bucket policy
   * names, don't wait for it, and the upload can wait for the bucket policy.
   */
  objectKey?: Input<string>;
  /** The containers' own variables, which `${VAR}` in the env file can read. */
  runtimeEnvironment?: Input<Record<string, Input<string>>>;
  /**
   * `rust` for a Laravel Rust app: the env file is read the way Laravel
   * Rust reads it (dotenvy), and the resource outputs `publicVariables` and
   * `appUrlStatus`. Left out for PHP, so a PHP app's inputs don't change.
   */
  runtime?: 'rust';
  /** `LOG_FORMAT`, added when the source sets none (Laravel Rust). */
  logFormat?: Input<string>;
}

export interface ResolvedEnvFileInputs {
  envFilePath: string;
  sourcePath?: string;
  secretPath?: string;
  fingerprint: string;
  autoInject?: boolean;
  appUrl?: string;
  logFormatter?: string;
  linkedEnvironment?: Record<string, string | undefined>;
  linkedSecrets?: Array<{
    name: string;
    value: string;
  }>;
  storage?: EnvFileStorage;
  objectKey?: string;
  runtimeEnvironment?: Record<string, string>;
  runtime?: 'rust';
  logFormat?: string;
}

/**
 * What the `APP_URL` of the environment is good for: `usable` is an
 * absolute http(s) URL of a host other than this machine.
 */
export type AppUrlStatus = 'missing' | 'loopback' | 'usable' | 'invalid';

export interface EnvFileOutputs extends ResolvedEnvFileInputs {
  /** The values that span lines, as `ssm` references to `secretArn`. */
  ssm?: Record<string, string>;
  secretArn?: string;
  /** Variables left out because the images set them. */
  ignoredVariables?: string[];
  /** Laravel Rust: the `VITE_*` variables, which the frontend build compiles in. */
  publicVariables?: Record<string, string>;
  /** Laravel Rust: what the `APP_URL` of the environment is, never the URL itself. */
  appUrlStatus?: AppUrlStatus;
}

const OUTPUT_KEYS = ['ssm', 'secretArn', 'ignoredVariables', 'publicVariables', 'appUrlStatus'];

/**
 * The tag a deploy puts on the env file it replaces, with the time. S3's
 * lifecycle rules count from when an object was uploaded, not from when it
 * was tagged, so later deploys delete the files replaced more than
 * `SUPERSEDED_ENV_FILE_DAYS` ago themselves.
 */
export const SUPERSEDED_TAG = 'sst-laravel-superseded-at';

/** Days an env file is kept after a deploy replaces it, to roll back to. */
export const SUPERSEDED_ENV_FILE_DAYS = 30;

/** Lists the variables of the env file, so the container can write its `.env`. */
export const ENV_KEYS_VARIABLE = 'SST_LARAVEL_ENV_KEYS';

/**
 * Variables the ServerSideUp images or the package's Dockerfiles set. Laravel
 * never lets an `.env` override them, but ECS would, so they stay out of the
 * uploaded env file. Set them in `config.environment.vars` instead.
 */
const IMAGE_VARIABLES = [
  'APP_BASE_DIR', 'COMPOSER_ALLOW_SUPERUSER', 'COMPOSER_HOME', 'COMPOSER_MAX_PARALLEL_HTTP', 'CONTAINER_TYPE',
  'DISABLE_DEFAULT_CONFIG', 'GPG_KEYS', 'HEALTHCHECK_PATH', 'HOME', 'HOSTNAME', 'LOG_OUTPUT_LEVEL', 'PATH',
  'PHPIZE_DEPS', 'PHP_ASC_URL', 'PHP_CFLAGS', 'PHP_CPPFLAGS', 'PHP_DATE_TIMEZONE', 'PHP_DISABLE_FUNCTIONS',
  'PHP_DISPLAY_ERRORS', 'PHP_DISPLAY_STARTUP_ERRORS', 'PHP_ERROR_LOG', 'PHP_ERROR_REPORTING', 'PHP_FILE_UPLOADS',
  'PHP_HTML_ERRORS', 'PHP_INI_DIR', 'PHP_LDFLAGS', 'PHP_MAX_EXECUTION_TIME', 'PHP_MAX_FILE_UPLOADS',
  'PHP_MAX_INPUT_TIME', 'PHP_MAX_INPUT_VARS', 'PHP_MEMORY_LIMIT', 'PHP_OPEN_BASEDIR', 'PHP_POST_MAX_SIZE',
  'PHP_REALPATH_CACHE_SIZE', 'PHP_REALPATH_CACHE_TTL', 'PHP_SESSION_COOKIE_HTTPONLY', 'PHP_SESSION_COOKIE_SECURE',
  'PHP_SHA256', 'PHP_UPLOAD_MAX_FILE_SIZE', 'PHP_URL', 'PHP_VERSION', 'PHP_ZEND_DETECT_UNICODE',
  'PHP_ZEND_MULTIBYTE', 'SHOW_WELCOME_MESSAGE', 'SSL_CERTIFICATE_FILE', 'SSL_MODE', 'SSL_PRIVATE_KEY_FILE',
  'TRUSTED_PROXY', ENV_KEYS_VARIABLE,
];

/** The images' own settings, with names no app uses for anything else. */
const IMAGE_VARIABLE_PREFIXES = ['AUTORUN_', 'NGINX_', 'PHP_FPM_', 'PHP_OPCACHE_', 'S6_'];

/**
 * Variables the Laravel Rust image sets (`Dockerfile.rust`), or that would
 * move the app: where the server listens and where the app is. ECS would
 * let the environment override them.
 */
const RUST_IMAGE_VARIABLES = [
  'APP_BASE_DIR', 'APP_BASE_PATH', 'CONTAINER_TYPE', 'HOME', 'HOSTNAME', 'PATH', 'SERVER_HOST', 'SERVER_PORT',
  ENV_KEYS_VARIABLE,
];

export function isImageVariable(name: string, runtime: 'php' | 'rust' = 'php'): boolean {
  if (runtime === 'rust') {
    return RUST_IMAGE_VARIABLES.includes(name) || name.startsWith('S6_');
  }

  return IMAGE_VARIABLES.includes(name) || IMAGE_VARIABLE_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/**
 * Whether an `APP_URL` can be the app's address in production. Laravel Rust
 * answers 400 to a request for any other host than `APP_URL`'s, so a
 * `localhost` URL left from development breaks every page.
 */
export function classifyAppUrl(value: string | undefined): AppUrlStatus {
  if (value === undefined || value.trim() === '') {
    return 'missing';
  }

  // Laravel Rust reads the host from the value as written: `https:example.com`
  // or a padded value would give it another host than `new URL` finds.
  if (!/^https?:\/\/[^\s/?#@]+(?:[/?#]\S*)?$/i.test(value)) {
    return 'invalid';
  }

  let url: URL;

  try {
    url = new URL(value);
  } catch {
    return 'invalid';
  }

  const host = url.hostname.toLowerCase().replace(/\.$/, '');

  // Laravel Rust would take `user@example.com` for the host.
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !host || url.username || url.password) {
    return 'invalid';
  }

  const loopback = host === 'localhost'
    || host.endsWith('.localhost')
    || /^127\.\d+\.\d+\.\d+$/.test(host)
    || host === '0.0.0.0'
    || host === '[::1]'
    || host === '[::]'
    || /^\[::ffff:(127\.|7f)/.test(host);

  return loopback ? 'loopback' : 'usable';
}

export const envFileProvider: dynamic.ResourceProvider<ResolvedEnvFileInputs, EnvFileOutputs> = {
  async create(inputs) {
    return {
      id: `${inputs.secretPath ?? inputs.sourcePath ?? ''}:${inputs.envFilePath}`,
      outs: withoutUndefined(await writeEnvironment(inputs)),
    };
  },

  async diff(_, olds, news) {
    if (stableStringify(withoutOutputs(olds)) !== stableStringify(news)) {
      return { changes: true };
    }

    return { changes: !(news.storage ? await envFileObjectExists(olds) : await matchesEnvironmentFile(news)) };
  },

  async update(_, olds, news) {
    return { outs: withoutUndefined(await writeEnvironment(news, olds)) };
  },

  async delete(_, olds) {
    if (olds.storage && olds.objectKey) {
      await markSuperseded(olds.storage, olds.objectKey, new Date());
    }

    if (olds.storage && olds.secretArn) {
      await deleteMultilineSecret(olds.storage, olds.secretArn);
    }
  },
};

/**
 * Writes the variables the containers get: the env file or the
 * `RemoteEnvVault` it starts from, then the variables the package adds.
 * With `storage`, they are uploaded for ECS to set when a container starts.
 * Otherwise they are written to the `.env` the images copy. The images
 * depend on it, so they are built after it is written.
 */
export class EnvFile extends dynamic.Resource {
  // `declare`, so no class field is emitted: with ES2022 class fields, the
  // default for esbuild, which SST builds the app with, a field would reset
  // the output Pulumi sets in the constructor to undefined.

  /** The values that span lines, for the services' `ssm`. */
  declare public readonly ssm: Output<Record<string, string> | undefined>;
  /** Variables of the env file left out because the images set them. */
  declare public readonly ignoredVariables: Output<string[] | undefined>;
  /** Laravel Rust: the `VITE_*` variables, for the frontend build. */
  declare public readonly publicVariables: Output<Record<string, string> | undefined>;
  /** Laravel Rust: what the environment's `APP_URL` is good for. */
  declare public readonly appUrlStatus: Output<AppUrlStatus | undefined>;

  constructor(name: string, args: EnvFileInputs, opts?: CustomResourceOptions) {
    super(
      envFileProvider,
      `${name}.sst.aws.EnvFile`,
      {
        ...args,
        ssm: undefined,
        ignoredVariables: undefined,
        // Only Laravel Rust apps have them, so a PHP app's resource is the same as before.
        ...(args.runtime ? { publicVariables: undefined, appUrlStatus: undefined } : {}),
      },
      opts,
    );
  }
}

async function writeEnvironment(inputs: ResolvedEnvFileInputs, olds?: EnvFileOutputs): Promise<EnvFileOutputs> {
  if (!inputs.storage) {
    const source = await readSource(inputs);
    await writeEnvironmentFile(inputs, source);

    if (olds?.storage && olds.secretArn) {
      await deleteMultilineSecret(olds.storage, olds.secretArn);
    }

    return { ...inputs, ...rustOutputs(inputs, () => buildContainerVariables(source, inputs).variables) };
  }

  return { ...inputs, ...(await uploadEnvironment(inputs, inputs.storage, olds)) };
}

/**
 * The outputs only a Laravel Rust app's resource has: the public variables
 * of the frontend build, and what its `APP_URL` is.
 */
function rustOutputs(
  inputs: ResolvedEnvFileInputs,
  variables: () => Record<string, string>,
): Pick<EnvFileOutputs, 'publicVariables' | 'appUrlStatus'> {
  if (inputs.runtime !== 'rust') {
    return {};
  }

  const resolved = variables();

  return {
    publicVariables: Object.fromEntries(Object.entries(resolved).filter(([key]) => key.startsWith('VITE_'))),
    appUrlStatus: classifyAppUrl(resolved.APP_URL),
  };
}

async function readSource(inputs: ResolvedEnvFileInputs): Promise<EnvFileSource> {
  if (inputs.secretPath) {
    const secrets = await pullSecretsFromAws(inputs.secretPath, inputs.storage?.region);

    if (!secrets) {
      throw new Error(`RemoteEnvVault secret not found at ${inputs.secretPath}.`);
    }

    return { content: toEnvFileContent(secrets), variables: secrets };
  }

  const fs = await import('node:fs');
  const content = inputs.sourcePath && fs.existsSync(inputs.sourcePath) ? fs.readFileSync(inputs.sourcePath, 'utf8') : '';

  return { content, variables: parseEnvFile(content) };
}

/** The variables an env file starts from, and how they are written. */
export interface EnvFileSource {
  content: string;
  variables: Record<string, string>;
}

async function writeEnvironmentFile(inputs: ResolvedEnvFileInputs, source?: EnvFileSource) {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const content = buildEnvFileContent(source ?? await readSource(inputs), inputs);

  fs.mkdirSync(path.dirname(inputs.envFilePath), { recursive: true });
  fs.writeFileSync(inputs.envFilePath, content);
  fs.chmodSync(inputs.envFilePath, 0o600);
}

async function matchesEnvironmentFile(inputs: ResolvedEnvFileInputs) {
  const fs = await import('node:fs');

  if (!fs.existsSync(inputs.envFilePath)) {
    return false;
  }

  try {
    const expected = buildEnvFileContent(await readSource(inputs), inputs);

    return fs.readFileSync(inputs.envFilePath, 'utf8') === expected;
  } catch {
    return false;
  }
}

/**
 * Uploads the variables as an env file at `objectKey`, which changes with
 * the inputs, so a change gives the services a new task definition, and an
 * earlier one stays available to roll back to. Values that span lines go to
 * a Secrets Manager secret, referenced by version for the same reason. Only
 * once both are written is the file it replaces marked as replaced, and the
 * files replaced long ago deleted.
 */
async function uploadEnvironment(
  inputs: ResolvedEnvFileInputs,
  storage: EnvFileStorage,
  olds?: EnvFileOutputs,
): Promise<Pick<EnvFileOutputs, 'ssm' | 'secretArn' | 'ignoredVariables' | 'publicVariables' | 'appUrlStatus'>> {
  const objectKey = inputs.objectKey;

  if (!objectKey) {
    throw new Error('The env file has no objectKey to upload to.');
  }

  const { variables, ignoredVariables } = buildContainerVariables(await readSource(inputs), inputs);
  const plain: Record<string, string> = Object.create(null);
  const multiline: Record<string, string> = Object.create(null);

  for (const [key, value] of Object.entries(variables)) {
    (/[\r\n]/.test(value) ? multiline : plain)[key] = value;
  }

  // ECS leaves out empty values, so the container learns them from this list.
  plain[ENV_KEYS_VARIABLE] = Object.keys(variables).join(',');

  const { S3Client, PutObjectCommand } = await import('@aws-sdk/client-s3');

  await new S3Client({ region: storage.region }).send(new PutObjectCommand({
    Bucket: storage.bucket,
    Key: objectKey,
    Body: toEcsEnvFileContent(plain),
    ContentType: 'text/plain',
    ...(storage.kmsKeyArn
      ? { ServerSideEncryption: 'aws:kms' as const, SSEKMSKeyId: storage.kmsKeyArn }
      : { ServerSideEncryption: 'AES256' as const }),
  }));

  const sameSecret = olds?.storage?.secretName === storage.secretName;
  const secret = Object.keys(multiline).length > 0
    ? await putMultilineSecret(storage, multiline, sameSecret && olds?.storage?.kmsKeyArn !== storage.kmsKeyArn)
    : undefined;

  if (olds?.storage && olds.secretArn && !sameSecret) {
    await deleteMultilineSecret(olds.storage, olds.secretArn);
  }

  if (olds?.storage?.bucket === storage.bucket && olds.objectKey && olds.objectKey !== objectKey) {
    await markSuperseded(storage, olds.objectKey, new Date());
  }

  await deleteExpiredEnvFiles(storage, objectKey, new Date());

  return {
    ssm: secret
      ? Object.fromEntries(Object.keys(multiline).map((key) => [key, `${secret.arn}:${key}::${secret.versionId}`]))
      : {},
    secretArn: secret?.arn ?? (sameSecret ? olds?.secretArn : undefined),
    ignoredVariables,
    ...rustOutputs(inputs, () => variables),
  };
}

/**
 * The variables Laravel gets from the env file, for ECS to set: the source
 * as Laravel loads it, then the variables the package adds (see
 * `buildEnvFileContent`), without the ones the images set.
 */
export function buildContainerVariables(
  source: EnvFileSource,
  inputs: ResolvedEnvFileInputs,
): { variables: Record<string, string>; ignoredVariables: string[] } {
  // A RemoteEnvVault has the values themselves, a file has to be loaded,
  // the way the app reads it.
  const runtime = inputs.runtime === 'rust' ? 'rust' : 'php';
  const loaded = inputs.secretPath
    ? { ...source.variables }
    : runtime === 'rust'
      ? loadRustEnvFile(source.content, inputs.runtimeEnvironment)
      : loadEnvFile(source.content, inputs.runtimeEnvironment);
  const all = inputs.autoInject === false ? loaded : { ...loaded, ...buildAutoInjectedVariables(loaded, inputs) };
  // Without a prototype, so any variable name is kept, `__proto__` included.
  const variables: Record<string, string> = Object.create(null);
  const ignoredVariables: string[] = [];

  for (const [key, value] of Object.entries(all)) {
    if (isImageVariable(key, runtime)) {
      ignoredVariables.push(key);
    } else {
      variables[key] = value;
    }
  }

  return { variables, ignoredVariables };
}

/** Loads an env file the way Laravel Rust does, with an error that says so. */
function loadRustEnvFile(content: string, environment?: Record<string, string>): Record<string, string> {
  try {
    return loadDotenvyFile(content, environment);
  } catch (error) {
    throw new Error(`Laravel Rust can't read the environment file: ${(error as Error).message}.`);
  }
}

async function markSuperseded(storage: EnvFileStorage, objectKey: string, now: Date) {
  const { S3Client, PutObjectTaggingCommand } = await import('@aws-sdk/client-s3');

  try {
    await new S3Client({ region: storage.region }).send(new PutObjectTaggingCommand({
      Bucket: storage.bucket,
      Key: objectKey,
      Tagging: { TagSet: [{ Key: SUPERSEDED_TAG, Value: now.toISOString() }] },
    }));
  } catch (error) {
    // Already gone, or removed with its bucket.
    if (!isNotFound(error)) {
      throw error;
    }
  }
}

/**
 * Deletes the env files replaced more than `SUPERSEDED_ENV_FILE_DAYS` ago.
 * A file can't have been replaced before it was uploaded, so only the ones
 * uploaded that long ago need their tags read.
 */
async function deleteExpiredEnvFiles(storage: EnvFileStorage, currentKey: string, now: Date) {
  const { S3Client, ListObjectsV2Command, GetObjectTaggingCommand, DeleteObjectCommand } = await import(
    '@aws-sdk/client-s3'
  );
  const client = new S3Client({ region: storage.region });
  const cutoff = now.getTime() - SUPERSEDED_ENV_FILE_DAYS * 24 * 60 * 60 * 1000;
  let token: string | undefined;

  do {
    const page = await client.send(new ListObjectsV2Command({
      Bucket: storage.bucket,
      Prefix: 'env/',
      ContinuationToken: token,
    }));

    for (const object of page.Contents ?? []) {
      if (!object.Key || object.Key === currentKey || !object.LastModified || object.LastModified.getTime() > cutoff) {
        continue;
      }

      try {
        const { TagSet } = await client.send(new GetObjectTaggingCommand({ Bucket: storage.bucket, Key: object.Key }));
        const replacedAt = Date.parse(TagSet?.find((tag) => tag.Key === SUPERSEDED_TAG)?.Value ?? '');

        if (replacedAt <= cutoff) {
          await client.send(new DeleteObjectCommand({ Bucket: storage.bucket, Key: object.Key }));
        }
      } catch (error) {
        if (!isNotFound(error)) {
          throw error;
        }
      }
    }

    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
}

async function envFileObjectExists(outputs: EnvFileOutputs) {
  if (!outputs.storage || !outputs.objectKey) {
    return false;
  }

  // Listing, since the bucket policy denies reading the file to the deploy.
  const { S3Client, ListObjectsV2Command } = await import('@aws-sdk/client-s3');
  const response = await new S3Client({ region: outputs.storage.region }).send(new ListObjectsV2Command({
    Bucket: outputs.storage.bucket,
    Prefix: outputs.objectKey,
    MaxKeys: 1,
  }));

  return (response.Contents ?? []).some((object) => object.Key === outputs.objectKey);
}

/**
 * Writes the values that span lines as a new version of the secret. Its
 * state is read first (`DeletedDate` is set while it is scheduled for
 * deletion), rather than told apart by error messages: a secret removed
 * recently, with a stage removed and deployed again, is still in its
 * recovery window and can't be created again, so it is restored.
 */
async function putMultilineSecret(storage: EnvFileStorage, values: Record<string, string>, keyChanged: boolean) {
  const {
    SecretsManagerClient, CreateSecretCommand, DescribeSecretCommand, PutSecretValueCommand, RestoreSecretCommand, UpdateSecretCommand,
  } = await import('@aws-sdk/client-secrets-manager');
  const client = new SecretsManagerClient({ region: storage.region });
  const secretString = JSON.stringify(values);
  let moveKey = keyChanged;

  try {
    const secret = await client.send(new DescribeSecretCommand({ SecretId: storage.secretName }));

    if (secret.DeletedDate) {
      await client.send(new RestoreSecretCommand({ SecretId: storage.secretName }));
      // It keeps the key it was created with.
      moveKey = true;
    }
  } catch (error) {
    if (!isNotFound(error)) {
      throw error;
    }

    const response = await client.send(new CreateSecretCommand({
      Name: storage.secretName,
      Description: 'The environment variables of a Laravel app that span lines (sst-laravel).',
      SecretString: secretString,
      ...(storage.kmsKeyArn ? { KmsKeyId: storage.kmsKeyArn } : {}),
    }));

    return { arn: response.ARN!, versionId: response.VersionId! };
  }

  if (moveKey) {
    await client.send(new UpdateSecretCommand({
      SecretId: storage.secretName,
      KmsKeyId: storage.kmsKeyArn ?? 'alias/aws/secretsmanager',
    }));
  }

  const response = await client.send(new PutSecretValueCommand({ SecretId: storage.secretName, SecretString: secretString }));

  return { arn: response.ARN!, versionId: response.VersionId! };
}

async function deleteMultilineSecret(storage: EnvFileStorage, secretArn: string) {
  const { SecretsManagerClient, DeleteSecretCommand } = await import('@aws-sdk/client-secrets-manager');

  try {
    // The shortest recovery window, in case it is still needed after all.
    await new SecretsManagerClient({ region: storage.region }).send(
      new DeleteSecretCommand({ SecretId: secretArn, RecoveryWindowInDays: 7 }),
    );
  } catch (error) {
    if (!isNotFound(error)) {
      throw error;
    }
  }
}

async function pullSecretsFromAws(secretPath: string, region?: string): Promise<Record<string, string> | null> {
  const secretValue = await getSecretValue(secretPath, region);

  if (!secretValue) {
    return null;
  }

  const data = JSON.parse(secretValue);

  if (isChunkedSecret(data)) {
    return pullChunkedSecrets(secretPath, data.chunks, region);
  }

  return data;
}

async function pullChunkedSecrets(basePath: string, chunkCount: number, region?: string): Promise<Record<string, string>> {
  const allVars: Record<string, string> = {};
  const chunkPromises = Array.from({ length: chunkCount }, (_, i) =>
    getSecretValue(getChunkPath(basePath, i + 1), region)
  );

  const chunkValues = await Promise.all(chunkPromises);

  for (let i = 0; i < chunkValues.length; i++) {
    const chunkValue = chunkValues[i];

    if (chunkValue) {
      Object.assign(allVars, JSON.parse(chunkValue));
    } else {
      console.warn(`Warning: Chunk ${i + 1} not found at ${getChunkPath(basePath, i + 1)}`);
    }
  }

  return allVars;
}

async function getSecretValue(secretPath: string, region?: string): Promise<string | null> {
  const { SecretsManagerClient, GetSecretValueCommand } = await import('@aws-sdk/client-secrets-manager');
  const client = new SecretsManagerClient(region ? { region } : {});

  try {
    const response = await client.send(new GetSecretValueCommand({
      SecretId: secretPath,
    }));

    return response.SecretString || null;
  } catch (error) {
    if (isResourceNotFound(error)) {
      return null;
    }

    throw error;
  }
}

function isChunkedSecret(data: any): data is { chunked: true; chunks: number } {
  return data && typeof data === 'object' && data.chunked === true && typeof data.chunks === 'number';
}

function isResourceNotFound(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'name' in error && error.name === 'ResourceNotFoundException';
}

function isNotFound(error: unknown): boolean {
  return isResourceNotFound(error) || (!!error && typeof error === 'object' && 'name' in error
    && (error.name === 'NoSuchKey' || error.name === 'NoSuchBucket' || error.name === 'NotFound'));
}

function getChunkPath(basePath: string, chunkIndex: number): string {
  return `${basePath}/${chunkIndex}`;
}

/**
 * The variables the package adds to the source: `APP_URL`, `LOG_CHANNEL`, and
 * `LOG_STDERR_FORMATTER` when the source has none, the linked resources, and
 * the linked secrets.
 */
function buildAutoInjectedVariables(sourceVariables: Record<string, string>, inputs: ResolvedEnvFileInputs) {
  const autoInjected: Record<string, string> = {};

  if (!hasOwnVariable(sourceVariables, 'APP_URL') && inputs.appUrl) {
    autoInjected.APP_URL = inputs.appUrl;
  }

  if (!hasOwnVariable(sourceVariables, 'LOG_CHANNEL')) {
    autoInjected.LOG_CHANNEL = 'stderr';
  }

  if (!hasOwnVariable(sourceVariables, 'LOG_STDERR_FORMATTER') && inputs.logFormatter) {
    autoInjected.LOG_STDERR_FORMATTER = inputs.logFormatter;
  }

  if (!hasOwnVariable(sourceVariables, 'LOG_FORMAT') && inputs.logFormat) {
    autoInjected.LOG_FORMAT = inputs.logFormat;
  }

  Object.entries(inputs.linkedEnvironment || {}).forEach(([key, value]) => {
    if (typeof value === 'string') {
      autoInjected[key] = value;
    }
  });

  (inputs.linkedSecrets || []).forEach((secret) => {
    autoInjected[secret.name] = secret.value;
  });

  return autoInjected;
}

/**
 * The env file: the source as written, then the variables the package adds
 * (`APP_URL` and `LOG_CHANNEL` when the source has none, the linked
 * resources, and the linked secrets), unless `autoInject` is off. Laravel
 * reads the last value of a variable, so the linked resources' values win
 * over the same variables in the source.
 */
export function buildEnvFileContent(source: EnvFileSource, inputs: ResolvedEnvFileInputs): string {
  // Laravel Rust keeps the first value of a variable, so appending the
  // added variables wouldn't override the source: write the resolved ones.
  if (inputs.runtime === 'rust') {
    return toDotenvyFileContent(buildContainerVariables(source, inputs).variables) + '\n';
  }

  const content = source.content.replace(/\s+$/, '');

  if (inputs.autoInject === false) {
    return content + '\n';
  }

  const autoInjected = buildAutoInjectedVariables(source.variables, inputs);

  if (Object.keys(autoInjected).length === 0) {
    return content + '\n';
  }

  return [content, '# --- SST-LARAVEL AUTO-INJECTED VARIABLES ---', toEnvFileContent(autoInjected)]
    .filter(Boolean)
    .join('\n\n') + '\n';
}

function hasOwnVariable(vars: Record<string, string>, key: string) {
  return Object.prototype.hasOwnProperty.call(vars, key);
}

/**
 * The outputs without the properties that have no value, such as `secretArn`
 * when no value spans lines: the dynamic provider host sends the outputs to
 * the engine as a protobuf Struct, which can't hold `undefined` and fails the
 * deploy with "Unexpected struct type".
 */
function withoutUndefined<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.filter((item) => item !== undefined).map(withoutUndefined) as T;
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => [key, withoutUndefined(item)]),
    ) as T;
  }

  return value;
}

function withoutOutputs(outputs: EnvFileOutputs): ResolvedEnvFileInputs {
  return Object.fromEntries(
    Object.entries(outputs).filter(([key]) => !OUTPUT_KEYS.includes(key)),
  ) as ResolvedEnvFileInputs;
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortValue);
  }

  if (value && typeof value === 'object') {
    return Object.keys(value as Record<string, unknown>)
      .sort()
      .reduce((result, key) => {
        result[key] = sortValue((value as Record<string, unknown>)[key]);
        return result;
      }, {} as Record<string, unknown>);
  }

  return value;
}
