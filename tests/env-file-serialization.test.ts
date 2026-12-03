/**
 * The EnvFile provider runs in Pulumi's dynamic provider host, which gets it
 * through Pulumi's closure serialization: a value it captures that doesn't
 * survive that, such as a module-level `Set`, works in the other tests and
 * fails every deploy. Vite's module transform keeps Pulumi from serializing
 * the provider in a test, so this compiles it with `tsc`, and serializes and
 * runs it in a plain Node process, as a deploy does.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..');
let dir: string;

const RUNNER = `
const path = require('path');
const fs = require('fs');
const { serializeFunction } = require('@pulumi/pulumi/runtime/closure/serializeClosure.js');
const { envFileProvider } = require('./out/env-file-resource.js');

(async () => {
  const serialized = await serializeFunction(() => envFileProvider, { allowSecrets: false });
  const file = path.join(__dirname, 'serialized-provider.js');
  fs.writeFileSync(file, serialized.text);
  const provider = require(file)[serialized.exportName]();
  const source = path.join(__dirname, '.env.dev');
  fs.writeFileSync(source, process.argv[2]);
  const results = {};
  for (const runtime of ['go', 'rust', 'php']) {
    const envFilePath = path.join(__dirname, 'out-' + runtime);
    await provider.create({ envFilePath, sourcePath: source, fingerprint: 'f', logFormat: 'json', ...(runtime === 'php' ? {} : { runtime }) });
    results[runtime] = fs.readFileSync(envFilePath, 'utf8');
  }
  process.stdout.write(JSON.stringify(results));
})().catch((error) => { process.stderr.write(String(error && error.stack || error)); process.exit(1); });
`;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sst-laravel-serialize-'));
  execFileSync(path.join(root, 'node_modules/.bin/tsc'), [
    '--outDir', path.join(dir, 'out'),
    '--module', 'commonjs',
    '--target', 'es2022',
    '--moduleResolution', 'node',
    '--esModuleInterop',
    '--skipLibCheck',
    path.join(root, 'src/env-file-resource.ts'),
  ]);
  fs.mkdirSync(path.join(dir, 'node_modules'));
  fs.symlinkSync(path.join(root, 'node_modules/@pulumi'), path.join(dir, 'node_modules/@pulumi'));
  fs.writeFileSync(path.join(dir, 'run.cjs'), RUNNER);
}, 120000);

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('the EnvFile provider, serialized as Pulumi does', () => {
  it('reads and writes the env file of every runtime', () => {
    const source = 'APP_NAME="My App"\nMAIL_FROM_NAME="${APP_NAME} Support"\nPASSWORD=\'p$ss #1\'\nA=1\nA=2\n';
    const results = JSON.parse(execFileSync(process.execPath, [path.join(dir, 'run.cjs'), source], { cwd: dir }).toString());

    // Laravel Go: godotenv, the last value wins.
    expect(results.go).toContain("MAIL_FROM_NAME='My App Support'\n");
    expect(results.go).toContain('A=2\n');
    // Laravel Rust: dotenvy, the first value wins.
    expect(results.rust).toContain('A=1\n');
    expect(results.rust).toContain('PASSWORD="p\\$ss #1"\n');
    // PHP: the source as written, with the added variables after it.
    expect(results.php).toContain('MAIL_FROM_NAME="${APP_NAME} Support"\n');
    expect(results.php).toContain('LOG_FORMAT=json');
  }, 60000);
});
