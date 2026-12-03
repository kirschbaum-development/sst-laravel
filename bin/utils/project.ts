import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Names that come from the Laravel skeleton rather than the project. SST
 * keys its state by app name and stage, so two projects with the same name
 * deploying the same stage into one AWS account overwrite each other.
 */
export const GENERIC_APP_NAMES = ['laravel', 'app', 'example-app', 'my-laravel-app', 'laravel-app', 'example', 'laravel-rust-skeleton'];

// ServerSideUp v5, which the images build on, starts at 8.1.
export const SUPPORTED_PHP_VERSIONS = ['8.1', '8.2', '8.3', '8.4', '8.5'];
export const DEFAULT_PHP_VERSION = '8.4';

export const slugify = (name: string): string =>
  name
    .trim()
    .replace(/^["']|["']$/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

export const isGenericAppName = (name: string): boolean => GENERIC_APP_NAMES.includes(slugify(name));

export interface AppNameResolution {
  name: string;
  source: 'composer.json' | 'Cargo.toml' | 'folder' | '.env' | 'default';
  generic: boolean;
}

const readComposerName = (cwd: string): string | null => {
  try {
    const composer = JSON.parse(fs.readFileSync(path.join(cwd, 'composer.json'), 'utf-8'));
    const name = typeof composer.name === 'string' ? composer.name : '';
    // "vendor/project" -> "project"
    return name.includes('/') ? name.split('/').pop() ?? null : name || null;
  } catch {
    return null;
  }
};

/** The `[package]` name of a Laravel Rust app's Cargo.toml. */
const readCargoName = (cwd: string): string | null => {
  try {
    const manifest = fs.readFileSync(path.join(cwd, 'Cargo.toml'), 'utf-8');
    // The [package] table runs to the next table header.
    const table = manifest.match(/^\[package\][ \t]*$([\s\S]*?)(?=^\[|(?![\s\S]))/m)?.[1] ?? '';
    return table.match(/^name\s*=\s*"([^"]+)"/m)?.[1] ?? null;
  } catch {
    return null;
  }
};

/** What the app in a folder is written in: Laravel (PHP), Laravel Rust, or Laravel Go. */
export type ProjectRuntime = 'php' | 'rust' | 'go';

/** The runtimes `--runtime` takes. */
export const PROJECT_RUNTIMES: ProjectRuntime[] = ['php', 'rust', 'go'];

/** Laravel Rust and Laravel Go apps run their binary, `app`, in the containers. */
export const isBinaryProjectRuntime = (runtime: ProjectRuntime): boolean => runtime === 'rust' || runtime === 'go';

/** The framework's name, for messages. */
export const projectFrameworkName = (runtime: ProjectRuntime): string =>
  runtime === 'rust' ? 'Laravel Rust' : runtime === 'go' ? 'Laravel Go' : 'Laravel';

/**
 * Whether go.mod requires `go.laravel.com`: on a `require` line, or in a
 * `require ( ... )` block, as a bare or quoted module path. Not in a
 * `replace`, `exclude`, or other block, and not in a comment.
 */
export const requiresLaravelGo = (goMod: string): boolean => {
  const module = /^(?:go\.laravel\.com|"go\.laravel\.com"|`go\.laravel\.com`)\s+v/;
  let block: string | null = null;

  for (const raw of goMod.split('\n')) {
    const line = raw.replace(/\/\/.*$/, '').trim();

    if (block !== null) {
      if (line === ')') {
        block = null;
      } else if (block === 'require' && module.test(line)) {
        return true;
      }
      continue;
    }

    const opening = line.match(/^(\w+)\s*\($/);
    if (opening) {
      block = opening[1];
      continue;
    }

    const require = line.match(/^require\s+(.*)$/);
    if (require && module.test(require[1])) {
      return true;
    }
  }

  return false;
};

/**
 * A dependency on `laravel-rust`, written any way Cargo allows: `laravel-rust
 * = ...`, `[dependencies.laravel-rust]`, `laravel-rust.workspace = true`, or
 * renamed with `package = "laravel-rust"`.
 */
const LARAVEL_RUST_DEPENDENCY = /^\s*laravel-rust(\.workspace)?\s*=|^\[[\w.-]*dependencies\.laravel-rust\]|\bpackage\s*=\s*"laravel-rust"/m;

/**
 * `rust` when the folder's Cargo.toml depends on `laravel-rust` and there is
 * no `artisan`, `go` when its go.mod requires `go.laravel.com` and there is
 * no `artisan`, or the `type` its sst.config.ts deploys; `php` otherwise.
 */
export const detectRuntime = (cwd: string): ProjectRuntime => {
  if (fs.existsSync(path.join(cwd, 'artisan'))) {
    return 'php';
  }

  const read = (file: string) => {
    try {
      return fs.readFileSync(path.join(cwd, file), 'utf-8');
    } catch {
      return '';
    }
  };

  if (LARAVEL_RUST_DEPENDENCY.test(read('Cargo.toml'))) {
    return 'rust';
  }

  if (requiresLaravelGo(read('go.mod'))) {
    return 'go';
  }

  const type = stripComments(read('sst.config.ts') || read('sst.config.js')).match(/\btype\s*:\s*["'](rust|go)["']/)?.[1];

  return type === 'rust' || type === 'go' ? type : 'php';
};

/**
 * A config file without its comments, for a quick look at its options.
 * Strings (`'`, `"`, and template literals) and regular expression literals
 * are kept as they are, so a `//` in a URL is not a comment, and a quote in
 * a regular expression or a comment doesn't start a string.
 */
export const stripComments = (source: string): string => {
  let result = '';
  let quote: string | null = null;

  // A `/` starts a regular expression where an expression can start: after
  // an operator, an opening bracket, a keyword, or at the start.
  const startsRegex = () => {
    const before = result.replace(/\s+$/, '');
    return before === '' || /[(,=:[!&|?{};+\-*%<>~^]$/.test(before) || /\b(return|typeof|case|in|of|new|delete|void|throw)$/.test(before);
  };

  for (let i = 0; i < source.length; i++) {
    const char = source[i];

    if (quote) {
      result += char;

      if (char === '\\') {
        result += source[++i] ?? '';
      } else if (char === quote) {
        quote = null;
      }
    } else if (char === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i++;
      result += '\n';
    } else if (char === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 1;
    } else if (char === '/' && startsRegex()) {
      let inClass = false;
      result += char;

      for (i++; i < source.length && source[i] !== '\n'; i++) {
        result += source[i];

        if (source[i] === '\\') {
          result += source[++i] ?? '';
        } else if (source[i] === '[') {
          inClass = true;
        } else if (source[i] === ']') {
          inClass = false;
        } else if (source[i] === '/' && !inClass) {
          break;
        }
      }
    } else {
      if (char === '"' || char === "'" || char === '`') {
        quote = char;
      }

      result += char;
    }
  }

  return result;
};

/** `--runtime`, checked, or else what `detectRuntime` finds in the folder. */
export const resolveRuntimeOption = (option: string | undefined, cwd: string): ProjectRuntime => {
  if (option === undefined) {
    return detectRuntime(cwd);
  }

  if (!PROJECT_RUNTIMES.includes(option as ProjectRuntime)) {
    throw new Error(`--runtime must be "php", "rust", or "go", not "${option}".`);
  }

  return option as ProjectRuntime;
};

const readEnvAppName = (cwd: string): string | null => {
  try {
    const match = fs.readFileSync(path.join(cwd, '.env'), 'utf-8').match(/^APP_NAME=(.+)$/m);
    return match ? match[1] : null;
  } catch {
    return null;
  }
};

/**
 * Picks the SST app name: the composer project name, then the folder name,
 * then `APP_NAME`. Skeleton values (`laravel/laravel`, `APP_NAME=Laravel`)
 * are skipped, so a fresh app gets its folder name instead of `laravel`.
 */
export const resolveAppName = (cwd: string): AppNameResolution => {
  const candidates: Array<[AppNameResolution['source'], string | null]> = [
    ['composer.json', readComposerName(cwd)],
    ['Cargo.toml', readCargoName(cwd)],
    ['folder', path.basename(path.resolve(cwd))],
    ['.env', readEnvAppName(cwd)],
  ];

  for (const [source, raw] of candidates) {
    const name = raw ? slugify(raw) : '';
    if (name && !isGenericAppName(name)) {
      return { name, source, generic: false };
    }
  }

  const fallback = candidates.map(([, raw]) => (raw ? slugify(raw) : '')).find(Boolean);
  return fallback
    ? { name: fallback, source: candidates.find(([, raw]) => raw && slugify(raw) === fallback)?.[0] ?? 'default', generic: true }
    : { name: 'my-laravel-app', source: 'default', generic: true };
};

/** `major.minor` of the PHP on this machine, or null when PHP is missing. */
export const localPhpVersion = (): string | null => {
  try {
    return execSync('php -r "echo PHP_MAJOR_VERSION . \'.\' . PHP_MINOR_VERSION;"', {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15000,
    })
      .toString()
      .trim();
  } catch {
    return null;
  }
};

/**
 * The PHP version for the containers. The image uses the local `vendor`
 * folder, whose platform check expects the PHP it was installed with, so
 * the local version wins when the image supports it.
 */
export const resolvePhpVersion = (local: string | null = localPhpVersion()): string =>
  local && SUPPORTED_PHP_VERSIONS.includes(local) ? local : DEFAULT_PHP_VERSION;

/**
 * Appends the entries that are missing from `.gitignore`. Returns the ones
 * it added.
 */
export const ensureGitIgnore = (cwd: string, entries: string[]): string[] => {
  const gitignorePath = path.join(cwd, '.gitignore');
  const existing = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, 'utf-8') : '';
  const lines = existing.split('\n').map((line) => line.trim());
  const missing = entries.filter((entry) => !lines.includes(entry) && !lines.includes(`${entry}/`));

  if (missing.length === 0) {
    return [];
  }

  const separator = existing === '' || existing.endsWith('\n') ? '' : '\n';
  fs.writeFileSync(gitignorePath, `${existing}${separator}\n# sst\n${missing.join('\n')}\n`);

  return missing;
};
