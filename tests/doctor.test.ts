import { describe, expect, it } from 'vitest';
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { envValue, isGitIgnored, rustAppChecks, rustAppUrlCheck, rustHealthRouteCheck, secretEnvFiles } from '../bin/commands/doctor';

const makeRepo = (gitignore: string, files: string[] = []): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sst-laravel-doctor-'));
  execSync('git init -q', { cwd: dir });
  fs.writeFileSync(path.join(dir, '.gitignore'), gitignore);
  for (const file of files) {
    fs.writeFileSync(path.join(dir, file), 'APP_KEY=\n');
  }
  return dir;
};

describe('isGitIgnored', () => {
  it('asks git about the real file, so .env.production does not cover .env.dev', () => {
    // Laravel's default .gitignore
    const repo = makeRepo('.env\n.env.backup\n.env.production\n');

    expect(isGitIgnored(repo, '.env')).toBe(true);
    expect(isGitIgnored(repo, '.env.production')).toBe(true);
    expect(isGitIgnored(repo, '.env.dev')).toBe(false);
  });

  it('works for files that do not exist yet and honours negations', () => {
    const repo = makeRepo('.env.*\n!.env.example\n');

    expect(isGitIgnored(repo, '.env.staging')).toBe(true);
    expect(isGitIgnored(repo, '.env.example')).toBe(false);
  });

  it('returns null outside a git repository', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sst-laravel-nogit-'));

    expect(isGitIgnored(dir, '.env.dev')).toBeNull();
  });
});

describe('secretEnvFiles', () => {
  it('lists the env files on disk plus the stage file, without the example', () => {
    const repo = makeRepo('', ['.env', '.env.example', '.env.production']);

    expect(secretEnvFiles(repo, '.env.dev')).toEqual(['.env', '.env.dev', '.env.production']);
    expect(secretEnvFiles(repo, null)).toEqual(['.env', '.env.production']);
  });
});

describe('envValue', () => {
  it('reads a value and strips quotes', () => {
    expect(envValue('DB_CONNECTION="sqlite"\nAPP_DEBUG=true\n', 'DB_CONNECTION')).toBe('sqlite');
    expect(envValue('APP_KEY=\n', 'APP_KEY')).toBeNull();
  });
});

describe('rustAppChecks', () => {
  it('asks for a Cargo.lock and a .dockerignore that leaves out target', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sst-laravel-doctor-rust-'));
    fs.writeFileSync(path.join(dir, '.dockerignore'), 'node_modules\n');

    expect(rustAppChecks(dir).map(({ label, status }) => [label, status])).toEqual([['Cargo.lock', 'warn'], ['.dockerignore', 'fix']]);

    fs.writeFileSync(path.join(dir, 'Cargo.lock'), '');
    fs.appendFileSync(path.join(dir, '.dockerignore'), 'target\n');
    expect(rustAppChecks(dir).map(({ status }) => status)).toEqual(['ok', 'ok']);
  });
});

describe('rustAppUrlCheck', () => {
  it('warns about a local or missing APP_URL without printing it', () => {
    const local = rustAppUrlCheck('APP_URL=http://localhost:8000/?token=sentinel-secret\n', '.env.dev');

    expect(local).toMatchObject({ label: 'APP_URL (.env.dev)', status: 'warn' });
    expect(JSON.stringify(local)).not.toContain('sentinel-secret');
    expect(local!.detail).toMatch(/^a local address/);
    expect(rustAppUrlCheck('APP_KEY=x\n', '.env.dev')!.detail).toMatch(/^not set/);
    expect(rustAppUrlCheck('APP_URL=https:example.com\n', '.env.dev')!.detail).toMatch(/^not an http\(s\) URL/);
  });

  it('accepts a public URL, a localhost lookalike included', () => {
    expect(rustAppUrlCheck('APP_URL=https://localhost.example.com\n', '.env.dev')).toBeNull();
    expect(rustAppUrlCheck('APP_URL=https://app.example.com\n', '.env.dev')).toBeNull();
  });
});

describe('rustHealthRouteCheck', () => {
  const appRs = (route: string) => `routing.web(routes::web::routes)${route};`;

  it('is ok when the app registers the path the load balancer checks', () => {
    expect(rustHealthRouteCheck(appRs('.health("/up")'), '').status).toBe('ok');
    expect(rustHealthRouteCheck(appRs('.health("/healthz")'), 'web: { healthCheck: { path: "/healthz" } }').status).toBe('ok');
  });

  it('warns, never fails, when the route is missing or differs', () => {
    expect(rustHealthRouteCheck(appRs(''), '')).toMatchObject({ status: 'warn', detail: expect.stringContaining('no `.health("/up")`') });
    expect(rustHealthRouteCheck(appRs('.health("/healthz")'), '')).toMatchObject({ status: 'warn', detail: expect.stringContaining('path: "/healthz"') });
    // A commented-out health check isn't the configured one.
    expect(rustHealthRouteCheck(appRs('.health("/up")'), '// healthCheck: { path: "/healthz" },').status).toBe('ok');
  });
});
