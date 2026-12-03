import { Command } from 'commander';
import { execSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { activeProfile, configuredRegion } from '../utils/aws.js';
import { detectRuntime, isGenericAppName, localPhpVersion, stripComments } from '../utils/project.js';
import { ignoresCargoTarget } from '../../src/docker-ignore.js';
import { classifyAppUrl } from '../../src/app-url.js';
import { loadGodotenvFile } from '../../src/godotenv.js';
import {
  extractEnvironmentFile,
  extractSecretsConfig,
  extractSstProjectName,
  findSstConfig,
} from '../utils/sst-config.js';

type CheckStatus = 'ok' | 'warn' | 'fix';

export interface CheckResult {
  label: string;
  status: CheckStatus;
  detail: string;
}

function runCommand(command: string): string | null {
  try {
    return execSync(command, {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15000,
    })
      .toString()
      .trim();
  } catch {
    return null;
  }
}

function readFileIfExists(filePath: string): string | null {
  try {
    if (fs.existsSync(filePath)) {
      return fs.readFileSync(filePath, 'utf-8');
    }
  } catch {
    // Ignore unreadable files and treat them as missing.
  }

  return null;
}

export function envValue(content: string, key: string): string | null {
  const match = content.match(new RegExp(`^${key}=(.+)$`, 'm'));
  if (!match) {
    return null;
  }

  return match[1].trim().replace(/^["']|["']$/g, '');
}

/**
 * Whether git ignores the path. Works for files that do not exist yet, so
 * the stage file can be checked before it is created. Null outside a git
 * repository.
 */
export function isGitIgnored(cwd: string, file: string): boolean | null {
  const result = spawnSync('git', ['check-ignore', '-q', '--', file], { cwd, stdio: 'ignore' });

  if (result.error || result.status === null || result.status >= 2) {
    return null;
  }

  return result.status === 0;
}

/**
 * The environment files that may hold secrets: every `.env*` in the folder
 * except the example, plus the stage file even when it is not created yet.
 */
export function secretEnvFiles(cwd: string, stageFile: string | null): string[] {
  const existing = fs
    .readdirSync(cwd)
    .filter((name) => name === '.env' || (name.startsWith('.env.') && name !== '.env.example'));

  return [...new Set([...existing, ...(stageFile ? [stageFile] : [])])].sort();
}

/** Newest modification time under a folder, for the asset staleness check. */
function newestMtime(dir: string, budget = { files: 5000 }): number {
  let newest = 0;

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (budget.files-- <= 0) {
      break;
    }

    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      newest = Math.max(newest, newestMtime(entryPath, budget));
    } else if (entry.isFile()) {
      newest = Math.max(newest, fs.statSync(entryPath).mtimeMs);
    }
  }

  return newest;
}

/**
 * A warning when a Laravel Rust app's env file has no APP_URL that works in
 * production. It says what the value is, never the value, which may hold a
 * token.
 */
export function rustAppUrlCheck(content: string, source: string, framework = 'Laravel Rust'): CheckResult | null {
  return appUrlValueCheck(envValue(content, 'APP_URL'), source, framework);
}

/** `rustAppUrlCheck` for a value already read from the env file. */
export function appUrlValueCheck(appUrl: string | null, source: string, framework: string): CheckResult | null {
  const status = classifyAppUrl(appUrl ?? undefined);

  if (status === 'usable') {
    return null;
  }

  return {
    label: `APP_URL (${source})`,
    status: 'warn',
    detail: `${{ missing: 'not set', loopback: 'a local address', invalid: 'not an http(s) URL' }[status]} — ${framework} answers 400 to requests for any other host than APP_URL's; the deploy gives the containers the web URL instead, so it can stay until the app has its own domain; then set it to that URL`,
  };
}

/**
 * A Laravel Go app's env file as the app reads it, or the problem that
 * stops it, which says where and never what the file holds.
 */
export function readGoEnvValues(content: string, source: string): { values?: Record<string, string>; problem?: CheckResult } {
  try {
    return { values: loadGodotenvFile(content) };
  } catch (error) {
    return {
      problem: {
        label: `Env file (${source})`,
        status: 'fix',
        detail: `Laravel Go can't read it: ${(error as Error).message} — the deploy fails, and so would the app`,
      },
    };
  }
}

/** The Go files of the app's bootstrap package, where its options are. */
function goBootstrapSource(cwd: string): string {
  const dir = path.join(cwd, 'bootstrap');

  try {
    return fs.readdirSync(dir)
      .filter((name) => name.endsWith('.go') && !name.endsWith('_test.go'))
      .map((name) => fs.readFileSync(path.join(dir, name), 'utf-8'))
      .join('\n');
  } catch {
    return '';
  }
}

/** The path sst.config.ts health-checks the web service at: `/up`, or `healthCheck: { path }`. */
function checkedHealthPath(sstConfig: string): string {
  return stripComments(sstConfig).match(/healthCheck\s*:\s*\{[^}]*\bpath\s*:\s*["']([^"']+)["']/)?.[1] ?? '/up';
}

/** A Go source file without its comments, for a quick look at its options. */
function stripGoComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

/**
 * Whether a Laravel Go app answers the load balancer's health check: the
 * `Health` route bootstrap/app.go registers against the path sst.config.ts
 * checks. Only a warning: the options may be built elsewhere.
 */
export function goHealthRouteCheck(bootstrapApp: string, sstConfig: string): CheckResult {
  const route = stripGoComments(bootstrapApp).match(/\bHealth\s*:\s*"([^"]*)"/)?.[1];
  const checked = checkedHealthPath(sstConfig);

  if (route === checked) {
    return { label: 'Health route', status: 'ok', detail: `${route} is registered (the load balancer checks it)` };
  }

  return {
    label: 'Health route',
    status: 'warn',
    detail: route === undefined
      ? `no \`Health: "${checked}"\` in the Routes of bootstrap/app.go — the load balancer checks ${checked}; unless the app registers it elsewhere, add it or the web containers fail their health check`
      : `the app answers health checks at ${route}, the load balancer checks ${checked} — set \`web.healthCheck: { path: "${route}" }\` in sst.config.ts`,
  };
}

/**
 * Whether the app's bootstrap package has the driver of each database
 * sst.config.ts creates: Laravel Go compiles only the drivers in `Drivers`,
 * and a new app lists only PostgreSQL's, so a MySQL database needs
 * `mysql.Driver`. The driver's package import counts too, under any alias.
 * Only a warning: the database may not be linked to this app.
 */
export function goDatabaseDriverCheck(bootstrapSource: string, sstConfig: string): CheckResult | null {
  const config = stripComments(sstConfig);
  const app = stripGoComments(bootstrapSource);
  const needed = [
    ...(/new\s+sst\.aws\.Postgres\s*\(|engine\s*:\s*["']postgres/.test(config) ? ['postgres'] : []),
    ...(/new\s+sst\.aws\.Mysql\s*\(|engine\s*:\s*["']mysql/.test(config) ? ['mysql'] : []),
  ];

  if (needed.length === 0) {
    return null;
  }

  const listed = (driver: string) => new RegExp(`\\b${driver}\\.Driver\\b|"go\\.laravel\\.com/db/${driver}"`).test(app);
  const missing = needed.filter((driver) => !listed(driver));

  return missing.length === 0
    ? { label: 'Database driver', status: 'ok', detail: `bootstrap/ has the ${needed.map((driver) => `${driver}.Driver`).join(' and ')} the database needs` }
    : {
        label: 'Database driver',
        status: 'warn',
        detail: `sst.config.ts creates a ${missing.map((driver) => (driver === 'mysql' ? 'MySQL' : 'PostgreSQL')).join(' and a ')} database, but bootstrap/ doesn't import go.laravel.com/db/${missing[0]} — if the app uses it, add ${missing.map((driver) => `${driver}.Driver`).join(' or ')} to Drivers and run \`go mod tidy\`, or the app stops when it starts`,
      };
}

/**
 * In Laravel Go, `DB_CONNECTION` makes one of the connections the app adds
 * to `cfg.Database.Connections` the default; the app stops when it names
 * another. A name the bootstrap package quotes may be one of them, so it is
 * fine; a PHP driver name (`pgsql`) is almost surely a habit, so it fails.
 */
export function goDbConnectionCheck(dbConnection: string | null, bootstrapSource: string, source: string): CheckResult | null {
  if (!dbConnection || stripGoComments(bootstrapSource).includes(JSON.stringify(dbConnection))) {
    return null;
  }

  const phpDriver = ['pgsql', 'mysql', 'mariadb', 'sqlite', 'sqlsrv'].includes(dbConnection);

  return {
    label: `DB_CONNECTION (${source})`,
    status: phpDriver ? 'fix' : 'warn',
    detail: `set to "${dbConnection}", which bootstrap/ doesn't name — in Laravel Go it names one of the connections the app adds to cfg.Database.Connections, and the app stops when it names another; remove it unless it names one of yours (DATABASE_URL is the default connection)`,
  };
}

/** A Go version's numbers (`1.27` → [1, 27], `1.27.4` → [1, 27, 4], `go1.27rc1` → [1, 27]). */
function goVersionParts(version: string): number[] | null {
  const match = version.match(/^(?:go)?(\d+)\.(\d+)(?:\.(\d+))?/);
  return match ? match.slice(1).filter((part) => part !== undefined).map(Number) : null;
}

/**
 * Whether the image's Go (`config.go.version`, 1.27 by default) is at least
 * the `go` version go.mod asks for: the image builds with its own Go
 * (GOTOOLCHAIN=local). go.mod's `toolchain` line is only a suggestion, which
 * that ignores. An image tag without a patch (`1.27`) is the newest 1.27.x;
 * one with a patch (`1.27.1`) is that release.
 */
export function goVersionCheck(goMod: string, sstConfig: string, defaultVersion = '1.27'): CheckResult {
  const required = goMod.replace(/\/\/[^\n]*/g, '').match(/^go\s+(\S+)/m)?.[1];
  const configured = stripComments(sstConfig).match(/\bgo\s*:\s*\{[^}]*\bversion\s*:\s*["']([^"']+)["']/)?.[1];
  const image = configured ?? defaultVersion;
  const need = required ? goVersionParts(required) : null;
  const have = goVersionParts(image);

  if (!need || !have) {
    return { label: 'Go version', status: 'ok', detail: `the image builds with Go ${image}` };
  }

  // A floating tag has every patch of its minor version.
  const compared = have.length === 2 ? need.slice(0, 2) : need;
  const difference = [0, 1, 2].map((i) => (have[i] ?? 0) - (compared[i] ?? 0)).find((delta) => delta !== 0) ?? 0;
  const enough = difference >= 0;

  return enough
    ? { label: 'Go version', status: 'ok', detail: `go.mod needs Go ${required}; the image builds with ${image}` }
    : {
        label: 'Go version',
        status: 'fix',
        detail: `go.mod needs Go ${required}, the image builds with ${image} — set \`config.go.version: "${need[0]}.${need[1]}"\` in sst.config.ts`,
      };
}

/** What a Laravel Go app needs to build in the image. */
export function goAppChecks(cwd: string, sstConfig: string): CheckResult[] {
  const results: CheckResult[] = [];
  const goMod = readFileIfExists(path.join(cwd, 'go.mod')) ?? '';

  results.push(goVersionCheck(goMod, sstConfig));

  results.push({
    label: 'go.sum',
    status: fs.existsSync(path.join(cwd, 'go.sum')) ? 'ok' : 'fix',
    detail: fs.existsSync(path.join(cwd, 'go.sum'))
      ? 'present (the image builds with the versions it lists)'
      : 'missing — run `go mod tidy` and commit go.sum; the image build fails without it',
  });

  // `go build -o app .` writes the binary into the build context. Only a
  // file: a folder named `app` is a package, which `/app` would leave out.
  const dockerIgnore = readFileIfExists(path.join(cwd, '.dockerignore'));
  const binary = path.join(cwd, 'app');
  if (dockerIgnore !== null && fs.existsSync(binary) && fs.statSync(binary).isFile()) {
    const ignoresBinary = dockerIgnore.split('\n').map((line) => line.trim()).some((line) => ['app', '/app'].includes(line));
    if (!ignoresBinary) {
      results.push({
        label: '.dockerignore',
        status: 'warn',
        detail: "doesn't leave out the local `app` binary — add an `/app` line, or every build sends it to Docker",
      });
    }
  }

  return results;
}

/**
 * Whether the app answers the load balancer's health check: the route
 * src/app.rs registers (`.health("/up")`) against the path sst.config.ts
 * checks (`/up`, or `healthCheck: { path }`). Only a warning: the route
 * may be registered elsewhere.
 */
export function rustHealthRouteCheck(appRs: string, sstConfig: string): CheckResult {
  const route = appRs.match(/\.health\(\s*"([^"]*)"/)?.[1];
  const checked = stripComments(sstConfig).match(/healthCheck\s*:\s*\{[^}]*\bpath\s*:\s*["']([^"']+)["']/)?.[1] ?? '/up';

  if (route === checked) {
    return { label: 'Health route', status: 'ok', detail: `${route} is registered (the load balancer checks it)` };
  }

  return {
    label: 'Health route',
    status: 'warn',
    detail: route === undefined
      ? `no \`.health("${checked}")\` in src/app.rs — the load balancer checks ${checked}; unless the app registers it elsewhere, add it to the routing or the web containers fail their health check`
      : `the app answers health checks at ${route}, the load balancer checks ${checked} — set \`web.healthCheck: { path: "${route}" }\` in sst.config.ts`,
  };
}

/** What a Laravel Rust app needs to build in the image. */
export function rustAppChecks(cwd: string): CheckResult[] {
  const results: CheckResult[] = [];

  results.push({
    label: 'Cargo.lock',
    status: fs.existsSync(path.join(cwd, 'Cargo.lock')) ? 'ok' : 'warn',
    detail: fs.existsSync(path.join(cwd, 'Cargo.lock'))
      ? 'present (the image builds with --locked)'
      : 'missing — run `cargo generate-lockfile` and commit it, or each build may pick newer crate versions',
  });

  const dockerIgnore = readFileIfExists(path.join(cwd, '.dockerignore'));
  if (dockerIgnore !== null) {
    const ignoresTarget = ignoresCargoTarget(dockerIgnore);
    results.push({
      label: '.dockerignore',
      status: ignoresTarget ? 'ok' : 'fix',
      detail: ignoresTarget
        ? 'leaves out target/'
        : "doesn't leave out target/ — add a `target` line, or every build sends Cargo's build output to Docker",
    });
  }

  return results;
}

export const doctorCommand = new Command('doctor')
  .description('Check that this machine and Laravel app are ready to deploy with SST Laravel')
  .option('-s, --stage <stage>', 'Stage whose environment file to check', 'dev')
  .action((options: { stage: string }) => {
    const cwd = process.cwd();
    const results: CheckResult[] = [];
    const stage = options.stage;
    const runtime = detectRuntime(cwd);
    const rust = runtime === 'rust';
    const go = runtime === 'go';
    // Laravel Rust or Laravel Go: the image builds the binary and the frontend.
    const binary = rust || go;

    // Tools
    if (rust) {
      // The image builds the binary; cargo is for `sst dev` and the app's own commands.
      const cargoVersion = runCommand('cargo --version');
      results.push({
        label: 'Cargo',
        status: cargoVersion !== null ? 'ok' : 'warn',
        detail: cargoVersion ?? 'not found — the deploy builds the app in the image, but `sst dev` and `laravel` commands need Rust (https://rustup.rs)',
      });
    } else if (go) {
      // The image builds the binary; go is for `sst dev` and the app's own commands.
      const goVersion = runCommand('go version');
      results.push({
        label: 'Go',
        status: goVersion !== null ? 'ok' : 'warn',
        detail: goVersion ?? 'not found — the deploy builds the app in the image, but `sst dev` and `laravel` commands need Go (https://go.dev/dl/)',
      });
    } else {
      const phpVersion = runCommand('php --version');
      results.push({
        label: 'PHP',
        status: phpVersion !== null ? 'ok' : 'fix',
        detail: phpVersion ? phpVersion.split('\n')[0] : 'not found — install PHP to run artisan commands',
      });
    }

    const nodeVersion = runCommand('node --version');
    results.push({
      label: 'Node.js',
      status: nodeVersion !== null ? 'ok' : 'fix',
      detail: nodeVersion ?? 'not found — SST needs Node.js',
    });

    const awsVersion = runCommand('aws --version');
    results.push({
      label: 'AWS CLI',
      status: awsVersion !== null ? 'ok' : 'fix',
      detail: awsVersion ?? 'not found — install it to deploy (https://docs.aws.amazon.com/cli/)',
    });

    // The deploy builds the container image on this machine, so the Docker
    // daemon must be running, not just installed.
    const dockerVersion = runCommand('docker --version');
    const dockerServer = dockerVersion ? runCommand('docker info --format "{{.ServerVersion}}"') : null;
    results.push({
      label: 'Docker',
      status: dockerServer !== null ? 'ok' : 'fix',
      detail: dockerServer
        ? `running (server ${dockerServer})`
        : dockerVersion
          ? 'installed but the daemon is not reachable — start Docker (and check your user can access it); the deploy builds the image on this machine'
          : 'not found — install Docker; the deploy builds the image on this machine (https://docs.docker.com/get-docker/)',
    });

    // AWS identity (never prints secrets, only the account/ARN names)
    const profile = activeProfile();
    const profileLabel = profile ? `profile ${profile}` : 'default profile';
    const identity = runCommand('aws sts get-caller-identity');
    if (identity) {
      try {
        const parsed = JSON.parse(identity) as { Account?: string; Arn?: string };
        results.push({
          label: 'AWS login',
          status: 'ok',
          detail: `account ${parsed.Account ?? '?'} (${parsed.Arn ?? 'unknown identity'}), ${profileLabel}`,
        });
      } catch {
        results.push({ label: 'AWS login', status: 'ok', detail: `connected, ${profileLabel}` });
      }
    } else {
      results.push({
        label: 'AWS login',
        status: 'fix',
        detail: profile
          ? `not logged in with ${profileLabel} — run \`aws sso login --profile ${profile}\` (or set its keys) and try again`
          : 'not logged in — with named profiles, run `aws sso login --profile <name>` and `export AWS_PROFILE=<name>` so every sst-laravel and sst command uses it; with no profile yet, run `aws configure sso` (see AWS access in docs/getting-started.md)',
      });
    }

    const region = configuredRegion();
    results.push({
      label: 'AWS region',
      status: region ? 'ok' : 'fix',
      detail: region ?? `none configured — set AWS_REGION or add \`region\` to the ${profileLabel} in ~/.aws/config`,
    });

    // Laravel app
    if (rust) {
      results.push({ label: 'Laravel Rust app', status: 'ok', detail: 'laravel-rust found in Cargo.toml' });
    } else if (go) {
      results.push({ label: 'Laravel Go app', status: 'ok', detail: 'go.laravel.com found in go.mod' });
    } else {
      const composer = readFileIfExists(path.join(cwd, 'composer.json'));
      const isLaravel = composer !== null && composer.includes('laravel/framework');
      results.push({
        label: 'Laravel app',
        status: isLaravel ? 'ok' : 'fix',
        detail: isLaravel ? 'laravel/framework found in composer.json' : 'no laravel/framework in composer.json — run this in your Laravel folder',
      });
    }

    // sst.config.ts imports the package, and `npx sst-laravel` only runs this
    // CLI once it is installed in the project.
    const packageInstalled = fs.existsSync(
      path.join(cwd, 'node_modules', '@kirschbaum-development', 'sst-laravel', 'package.json'),
    );
    results.push({
      label: 'SST Laravel package',
      status: packageInstalled ? 'ok' : 'fix',
      detail: packageInstalled
        ? 'installed in this project'
        : 'not installed — run `npm install @kirschbaum-development/sst-laravel --save`',
    });

    if (rust) {
      results.push(...rustAppChecks(cwd));
    }

    const sstConfigPath = findSstConfig();
    const sstConfig = sstConfigPath ? fs.readFileSync(sstConfigPath, 'utf-8') : '';

    if (go) {
      results.push(...goAppChecks(cwd, sstConfig));
    }

    // The PHP image copies the local vendor folder and built assets as they are.
    if (!binary) {
      const vendorInstalled = fs.existsSync(path.join(cwd, 'vendor', 'autoload.php'));
      results.push({
        label: 'Composer dependencies',
        status: vendorInstalled ? 'ok' : 'fix',
        detail: vendorInstalled
          ? 'vendor/ is installed (the image copies it as it is)'
          : 'vendor/ is missing — run `composer install`; the image copies the local vendor folder',
      });
    }

    // A Laravel Rust or Go image builds the frontend itself.
    const usesVite = !binary && fs.readdirSync(cwd).some((name) => /^vite\.config\.(js|ts|mjs|cjs|mts)$/.test(name));
    if (usesVite) {
      const manifest = path.join(cwd, 'public', 'build', 'manifest.json');
      if (!fs.existsSync(manifest)) {
        results.push({
          label: 'Frontend assets',
          status: 'fix',
          detail: 'public/build is missing — run `npm run build`; the image copies the built assets as they are',
        });
      } else {
        const resourcesDir = path.join(cwd, 'resources');
        const stale = fs.existsSync(resourcesDir) && newestMtime(resourcesDir) > fs.statSync(manifest).mtimeMs;
        results.push({
          label: 'Frontend assets',
          status: stale ? 'warn' : 'ok',
          detail: stale
            ? 'public/build is older than files in resources/ — run `npm run build` before deploying'
            : 'public/build is present',
        });
      }
    }

    // SST config
    const configPath = findSstConfig();
    results.push({
      label: 'sst.config.ts',
      status: configPath ? 'ok' : 'fix',
      detail: configPath ? 'found' : 'missing — run `npx sst-laravel init` to create one',
    });

    let stageFile: string | null = null;
    if (configPath) {
      const appName = extractSstProjectName(configPath);
      if (appName) {
        results.push({
          label: 'App name',
          status: isGenericAppName(appName) ? 'warn' : 'ok',
          detail: isGenericAppName(appName)
            ? `"${appName}" is generic — SST keys its state by app name and stage, so another project with the same name in this AWS account would overwrite it; pick a unique \`name\` in sst.config.ts`
            : appName,
        });
      }

      // The image copies the local vendor folder, whose platform check
      // expects the PHP it was installed with.
      const configuredPhp = fs.readFileSync(configPath, 'utf-8').match(/\bphp\s*:\s*['"]?(\d+\.\d+)/)?.[1];
      const localPhp = binary ? null : localPhpVersion();
      if (configuredPhp && localPhp && configuredPhp !== localPhp) {
        results.push({
          label: 'PHP version',
          status: 'warn',
          detail: `containers run PHP ${configuredPhp} but vendor/ was installed with PHP ${localPhp} — if dependencies require ${localPhp}, set \`config.php: ${localPhp}\` in sst.config.ts`,
        });
      }

      if (!extractSecretsConfig(configPath)) {
        stageFile = extractEnvironmentFile(configPath, stage);
      }
    }

    // Drivers, from the stage file when it exists, otherwise from the example
    const stageFileExists = stageFile !== null && fs.existsSync(path.join(cwd, stageFile));
    const driverSource = stageFileExists ? (stageFile as string) : '.env.example';
    const driverContent = readFileIfExists(path.join(cwd, driverSource));

    if (stageFile && !stageFileExists) {
      results.push({
        label: `Stage env file (${stage})`,
        status: 'fix',
        detail: `${stageFile} not found — sst.config.ts reads it for the ${stage} stage; create it from .env.example and set APP_KEY`,
      });
    }

    // A Laravel Go app's values as the app gets them (godotenv: the last
    // value wins, `${VAR}` filled in, `export` and `KEY: value` read).
    const goValues = go && driverContent !== null ? readGoEnvValues(driverContent, driverSource) : null;
    if (goValues?.problem) {
      results.push(goValues.problem);
    }
    const value = (key: string): string | null =>
      goValues?.values ? (goValues.values[key] || null) : driverContent !== null ? envValue(driverContent, key) : null;

    if (driverContent) {
      // Laravel Go picks the database by DATABASE_URL's scheme; never show the URL.
      const goDatabase = value('DATABASE_URL')?.match(/^([a-z][a-z0-9+.-]*):/i)?.[1].toLowerCase();
      const db = go
        ? (goDatabase ?? 'not set (a linked database sets DATABASE_URL)')
        : value('DB_CONNECTION') ?? (rust ? 'not set (a linked database sets it)' : 'not set');
      const drivers = [
        `database: ${db}`,
        `cache: ${value('CACHE_STORE') ?? 'not set'}`,
        `session: ${value('SESSION_DRIVER') ?? 'not set'}`,
        `queue: ${value('QUEUE_CONNECTION') ?? 'not set'}`,
      ].join(', ');

      if (db === 'sqlite') {
        results.push({
          label: `Drivers (${driverSource})`,
          status: 'warn',
          detail: `${drivers} — the SQLite file lives inside the container, so its data is wiped on every deploy and not shared between containers; link a database for anything but a demo`,
        });
      } else {
        results.push({
          label: `Drivers (${driverSource})`,
          status: 'ok',
          detail: `${drivers} — a persistent database is needed before enabling migrations`,
        });
      }

      if (stageFileExists) {
        const debug = value('APP_DEBUG');
        if (debug === 'true') {
          results.push({
            label: `APP_DEBUG (${driverSource})`,
            status: 'warn',
            detail: 'true — set it to false for any public endpoint',
          });
        }

        if (!value('APP_KEY')) {
          results.push({
            label: `APP_KEY (${driverSource})`,
            status: 'fix',
            detail: rust
              ? `empty — run \`cargo run -- key:generate --show\` and set APP_KEY in ${driverSource}`
              : go
                ? `empty — run \`go run . key:generate --show\` (or \`laravel key:generate --show\`) and set APP_KEY in ${driverSource}`
                : `empty — run \`php artisan key:generate --env=${stage}\``,
          });
        }

        const dbConnectionCheck = go ? goDbConnectionCheck(value('DB_CONNECTION'), goBootstrapSource(cwd), driverSource) : null;
        if (dbConnectionCheck) {
          results.push(dbConnectionCheck);
        }

        const appUrlCheck = binary ? appUrlValueCheck(value('APP_URL'), driverSource, go ? 'Laravel Go' : 'Laravel Rust') : null;
        if (appUrlCheck) {
          results.push(appUrlCheck);
        }
      }
    } else {
      results.push({ label: 'Drivers', status: 'fix', detail: `${driverSource} not found` });
    }

    // Trusted proxies (needed behind the load balancer)
    const appRs = rust ? readFileIfExists(path.join(cwd, 'src', 'app.rs')) : null;
    if (appRs !== null) {
      results.push(rustHealthRouteCheck(appRs, configPath ? fs.readFileSync(configPath, 'utf-8') : ''));

      const trustsProxies = appRs.includes('trust_proxies');
      results.push({
        label: 'Trusted proxies',
        status: trustsProxies ? 'ok' : 'warn',
        detail: trustsProxies
          ? 'trust_proxies is configured (needed behind the load balancer)'
          : 'missing — add `middleware.trust_proxies(["10.0.0.0/8"])` in src/app.rs (the VPC\'s range), or request.ip() is the load balancer and generated URLs use http',
      });
    }

    const bootstrapAppGo = go ? readFileIfExists(path.join(cwd, 'bootstrap', 'app.go')) : null;
    if (bootstrapAppGo !== null) {
      results.push(goHealthRouteCheck(bootstrapAppGo, sstConfig));

      const driverCheck = goDatabaseDriverCheck(goBootstrapSource(cwd), sstConfig);
      if (driverCheck) {
        results.push(driverCheck);
      }

      const trustsProxies = /\bProxies\s*=/.test(stripGoComments(bootstrapAppGo));
      results.push({
        label: 'Trusted proxies',
        status: trustsProxies ? 'ok' : 'warn',
        detail: trustsProxies
          ? 'm.Proxies is set (needed behind the load balancer)'
          : 'missing — add `m.Proxies = []string{"10.0.0.0/8"}` (the VPC\'s range) to the Middleware of bootstrap/app.go, or r.IP() is the load balancer and generated URLs use http',
      });
    }

    const bootstrapApp = binary ? null : readFileIfExists(path.join(cwd, 'bootstrap', 'app.php'));
    if (bootstrapApp) {
      const trustsProxies = bootstrapApp.includes('trustProxies');
      results.push({
        label: 'Trusted proxies',
        status: trustsProxies ? 'ok' : 'fix',
        detail: trustsProxies
          ? 'trustProxies is configured (needed behind the load balancer)'
          : 'missing — add `$middleware->trustProxies(at: "*")` in bootstrap/app.php or assets may load over http',
      });
    }

    // Secrets ignored by git: ask git about each real file instead of
    // pattern-matching .gitignore, which passed `.env.production` for `.env.dev`.
    const envFiles = secretEnvFiles(cwd, stageFile);
    const ignoreStatus = envFiles.map((file) => [file, isGitIgnored(cwd, file)] as const);
    if (envFiles.length === 0) {
      results.push({ label: 'Secrets ignored by git', status: 'ok', detail: 'no env files yet' });
    } else if (ignoreStatus.some(([, ignored]) => ignored === null)) {
      results.push({
        label: 'Secrets ignored by git',
        status: 'warn',
        detail: 'not a git repository (or git is missing) — make sure stage env files never get committed',
      });
    } else {
      const exposed = ignoreStatus.filter(([, ignored]) => ignored === false).map(([file]) => file);
      results.push({
        label: 'Secrets ignored by git',
        status: exposed.length === 0 ? 'ok' : 'fix',
        detail:
          exposed.length === 0
            ? `${envFiles.join(', ')} ignored`
            : `${exposed.join(', ')} not ignored — add them to .gitignore (for example \`.env.*\` with \`!.env.example\`); never commit secrets`,
      });
    }

    // Report
    console.log(`\nSST Laravel readiness check (stage: ${stage})\n`);

    let failed = 0;
    let warned = 0;
    for (const result of results) {
      const mark = { ok: 'ok  ', warn: 'warn', fix: 'FIX ' }[result.status];
      if (result.status === 'fix') {
        failed += 1;
      } else if (result.status === 'warn') {
        warned += 1;
      }
      console.log(`[${mark}] ${result.label}: ${result.detail}`);
    }

    console.log('');
    if (failed > 0) {
      console.log(`${failed} item(s) need attention above. Fix them, then run this check again.`);
      process.exit(1);
    }

    if (warned > 0) {
      console.log(`Ready, with ${warned} warning(s) above to consider. Next step: \`npx sst-laravel deploy --stage ${stage}\`.`);
      return;
    }

    console.log(`Everything looks ready. Next step: \`npx sst-laravel deploy --stage ${stage}\`.`);
  });
