import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  detectRuntime,
  stripComments,
  resolveRuntimeOption,
  ensureGitIgnore,
  isGenericAppName,
  resolveAppName,
  resolvePhpVersion,
  slugify,
} from '../bin/utils/project';

const makeApp = (name: string, files: Record<string, string> = {}): string => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sst-laravel-project-')), name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, file), content);
  }
  return dir;
};

describe('slugify and isGenericAppName', () => {
  it('turns names into lowercase slugs', () => {
    expect(slugify('"My Shop App"')).toBe('my-shop-app');
    expect(slugify('Laravel')).toBe('laravel');
  });

  it('knows the skeleton names', () => {
    expect(isGenericAppName('Laravel')).toBe(true);
    expect(isGenericAppName('laravel/laravel')).toBe(false);
    expect(isGenericAppName('my-shop')).toBe(false);
  });
});

describe('resolveAppName', () => {
  it('uses the composer project name when it is not the skeleton', () => {
    const app = makeApp('folder-name', {
      'composer.json': JSON.stringify({ name: 'kirschbaum/my-shop' }),
      '.env': 'APP_NAME=Laravel\n',
    });

    expect(resolveAppName(app)).toEqual({ name: 'my-shop', source: 'composer.json', generic: false });
  });

  it('falls back to the folder name for a fresh skeleton', () => {
    const app = makeApp('sst-laravel-06-test', {
      'composer.json': JSON.stringify({ name: 'laravel/laravel' }),
      '.env': 'APP_NAME=Laravel\n',
    });

    expect(resolveAppName(app)).toEqual({ name: 'sst-laravel-06-test', source: 'folder', generic: false });
  });

  it('flags a generic name when nothing better exists', () => {
    const app = makeApp('laravel', {
      'composer.json': JSON.stringify({ name: 'laravel/laravel' }),
      '.env': 'APP_NAME=Laravel\n',
    });

    const resolved = resolveAppName(app);
    expect(resolved.name).toBe('laravel');
    expect(resolved.generic).toBe(true);
  });
});

describe('resolvePhpVersion', () => {
  it('keeps the local version when the image supports it', () => {
    expect(resolvePhpVersion('8.5')).toBe('8.5');
    expect(resolvePhpVersion('8.2')).toBe('8.2');
  });

  it('falls back to the default otherwise', () => {
    expect(resolvePhpVersion('9.0')).toBe('8.4');
    expect(resolvePhpVersion(null)).toBe('8.4');
  });
});

describe('ensureGitIgnore', () => {
  it('appends missing entries once', () => {
    const app = makeApp('app', { '.gitignore': '/vendor\n.env\n' });

    expect(ensureGitIgnore(app, ['.sst'])).toEqual(['.sst']);
    expect(fs.readFileSync(path.join(app, '.gitignore'), 'utf-8')).toBe('/vendor\n.env\n\n# sst\n.sst\n');
    expect(ensureGitIgnore(app, ['.sst'])).toEqual([]);
  });

  it('treats a trailing slash as the same entry and creates the file when missing', () => {
    const app = makeApp('app', { '.gitignore': '.sst/\n' });
    expect(ensureGitIgnore(app, ['.sst'])).toEqual([]);

    const fresh = makeApp('fresh');
    expect(ensureGitIgnore(fresh, ['.sst'])).toEqual(['.sst']);
    expect(fs.readFileSync(path.join(fresh, '.gitignore'), 'utf-8')).toBe('\n# sst\n.sst\n');
  });
});

describe('detectRuntime', () => {
  const folder = (files: Record<string, string>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sst-laravel-runtime-'));
    for (const [file, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, file), content);
    }
    return dir;
  };

  it('finds a Laravel Rust app by its laravel-rust dependency', () => {
    expect(detectRuntime(folder({ 'Cargo.toml': '[dependencies]\nlaravel-rust = { version = "0.1", features = ["sqs"] }\n' }))).toBe('rust');
    expect(detectRuntime(folder({ 'Cargo.toml': '[dependencies]\naxum = "0.8"\n' }))).toBe('php');
    expect(detectRuntime(folder({ 'composer.json': '{}', artisan: '' }))).toBe('php');
    expect(detectRuntime(folder({ 'Cargo.toml': '[dependencies.laravel-rust]\nversion = "0.1"\n' }))).toBe('rust');
    expect(detectRuntime(folder({ 'Cargo.toml': '[dependencies]\nlaravel = { package = "laravel-rust", version = "0.1" }\n' }))).toBe('rust');
    expect(detectRuntime(folder({ 'Cargo.toml': '[dependencies]\nlaravel-rust.workspace = true\n' }))).toBe('rust');
    // A folder with the SST config of a Laravel Rust app, such as a monorepo's root.
    expect(detectRuntime(folder({ 'sst.config.ts': 'new LaravelService("App", { type: "rust", path: "api" });\n' }))).toBe('rust');
    expect(detectRuntime(folder({ 'sst.config.ts': 'new LaravelService("App", {});// type: "rust"\n' }))).toBe('php');
    expect(detectRuntime(folder({ 'sst.config.ts': 'const apostrophe = /\'/; // type: "rust"\n' }))).toBe('php');
    expect(detectRuntime(folder({ 'sst.config.ts': 'new LaravelService("App", { note: "see // docs", type: "rust" });\n' }))).toBe('rust');
    // Not a commented-out example.
    expect(detectRuntime(folder({ 'sst.config.ts': '// type: "rust",\n/* type: "rust" */\nnew LaravelService("App", {});\n' }))).toBe('php');
    // A PHP app with a Rust crate of its own is still a PHP app.
    expect(detectRuntime(folder({ artisan: '', 'Cargo.toml': 'laravel-rust = "0.1"\n' }))).toBe('php');
  });

  it('takes --runtime over the folder, and checks it', () => {
    const dir = folder({ 'Cargo.toml': 'laravel-rust = "0.1"\n' });

    expect(resolveRuntimeOption(undefined, dir)).toBe('rust');
    expect(resolveRuntimeOption('php', dir)).toBe('php');
    expect(resolveRuntimeOption('go', dir)).toBe('go');
    expect(() => resolveRuntimeOption('node', dir)).toThrow('--runtime must be "php", "rust", or "go", not "node".');
  });

  it('finds a Laravel Go app by its go.mod, unless the folder has artisan', () => {
    const goMod = 'module app\n\ngo 1.27\n\nrequire go.laravel.com v0.1.0\n';

    expect(detectRuntime(folder({ 'go.mod': goMod }))).toBe('go');
    expect(detectRuntime(folder({ 'go.mod': 'module app\n\nrequire (\n\tgo.laravel.com v0.1.0\n\tgithub.com/x/y v1.0.0\n)\n' }))).toBe('go');
    expect(detectRuntime(folder({ 'go.mod': goMod, artisan: '' }))).toBe('php');
    // Another Go module, or a commented requirement, isn't a Laravel Go app.
    expect(detectRuntime(folder({ 'go.mod': 'module app\n\nrequire github.com/x/y v1.0.0\n// go.laravel.com v0.1.0\n' }))).toBe('php');
    // Nor is go.laravel.com in a replace or exclude block.
    expect(detectRuntime(folder({ 'go.mod': 'module app\n\nexclude (\n\tgo.laravel.com v0.1.0\n)\nreplace (\n\tgo.laravel.com v0.1.0 => ../go\n)\n' }))).toBe('php');
    // A quoted module path is a requirement too.
    expect(detectRuntime(folder({ 'go.mod': 'module app\n\nrequire "go.laravel.com" v0.1.0\n' }))).toBe('go');
    expect(detectRuntime(folder({ 'go.mod': 'module app\n\nrequire (\n\t"go.laravel.com" v0.1.0 // indirect\n)\n' }))).toBe('go');
    expect(detectRuntime(folder({ 'sst.config.ts': 'new LaravelService("App", { type: "go" });' }))).toBe('go');
  });

  it("names the app after Cargo.toml's package, unless it's the skeleton's", () => {
    const named = fs.mkdtempSync(path.join(os.tmpdir(), 'laravel-rust-skeleton'));
    fs.writeFileSync(path.join(named, 'Cargo.toml'), '[package]\nauthors = ["A <a@example.com>"]\nname = "billing-api"\nversion = "0.1.0"\n\n[lib]\nname = "app"\n');
    const skeleton = fs.mkdtempSync(path.join(os.tmpdir(), 'x'));
    fs.writeFileSync(path.join(skeleton, 'Cargo.toml'), '[package]\nname = "laravel-rust-skeleton"\n');

    expect(resolveAppName(named)).toMatchObject({ name: 'billing-api', source: 'Cargo.toml' });
    expect(resolveAppName(skeleton).source).not.toBe('Cargo.toml');
  });
});

describe('stripComments', () => {
  it('removes comments, and leaves // in strings such as URLs', () => {
    expect(stripComments('const a = 1; // note\n/* block\n */ url: "https://example.com", type: "rust"'))
      .toBe('const a = 1; \n url: "https://example.com", type: "rust"');
  });

  it("reads strings and comments as JavaScript does", () => {
    // A comment right after code, and a string with " // " before the option.
    expect(stripComments('new LaravelService("App", {});// type: "rust"')).toBe('new LaravelService("App", {});\n');
    expect(stripComments('note: "a // b", type: "rust"')).toBe('note: "a // b", type: "rust"');
    expect(stripComments("a: 'it\\'s // fine', b: `x /* y */`")).toBe("a: 'it\\'s // fine', b: `x /* y */`");
    // A quote in a regular expression doesn't start a string; division isn't a regular expression.
    expect(stripComments('const apostrophe = /\'/; // type: "rust"')).toBe('const apostrophe = /\'/; \n');
    expect(stripComments('const re = /[/"]/g, half = a / 2; // c')).toBe('const re = /[/"]/g, half = a / 2; \n');
  });
});
