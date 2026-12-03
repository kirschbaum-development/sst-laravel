import { describe, expect, it } from 'vitest';
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  envValue,
  goAppChecks,
  goDatabaseDriverCheck,
  goDbConnectionCheck,
  goHealthRouteCheck,
  goVersionCheck,
  readGoEnvValues,
  isGitIgnored,
  rustAppChecks,
  rustAppUrlCheck,
  rustHealthRouteCheck,
  secretEnvFiles,
} from '../bin/commands/doctor';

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

describe('Laravel Go checks', () => {
  const bootstrap = (extra = '') => `func Options() laravel.Options {
	return laravel.Options{
		Routes: laravel.Routes{
			Web:    routes.Web,
			Health: "/up",
		},
		Drivers: []db.Driver{postgres.Driver},
		${extra}
	}
}`;

  it('checks the health route of bootstrap/app.go against the one the load balancer checks', () => {
    expect(goHealthRouteCheck(bootstrap(), '').status).toBe('ok');
    expect(goHealthRouteCheck(bootstrap().replace('"/up"', '"/healthz"'), '')).toMatchObject({ status: 'warn', detail: expect.stringContaining('path: "/healthz"') });
    expect(goHealthRouteCheck('// Health: "/up"', '')).toMatchObject({ status: 'warn', detail: expect.stringContaining('no `Health: "/up"`') });
  });

  it('asks for the driver of the database sst.config.ts creates', () => {
    expect(goDatabaseDriverCheck(bootstrap(), 'new sst.aws.Postgres("DB", { vpc })')?.status).toBe('ok');
    // Only a warning: the database may not be this app's.
    expect(goDatabaseDriverCheck(bootstrap(), 'new sst.aws.Mysql("DB", { vpc })')).toMatchObject({ status: 'warn', detail: expect.stringContaining('mysql.Driver') });
    expect(goDatabaseDriverCheck(bootstrap(), '// new sst.aws.Mysql("DB", { vpc })')).toBeNull();
    // The driver's package, imported under another name.
    expect(goDatabaseDriverCheck(`import mydb "go.laravel.com/db/mysql"\n${bootstrap().replace('postgres.Driver', 'mydb.Driver')}`, 'new sst.aws.Mysql("DB", { vpc })')?.status).toBe('ok');
  });

  it('flags a DB_CONNECTION that names none of the app\'s connections, and fails on a PHP driver name', () => {
    const withConnection = `${bootstrap()}\ncfg.Database.Connections = map[string]config.Connection{"reporting": {URL: "x"}}`;

    expect(goDbConnectionCheck(null, bootstrap(), '.env.dev')).toBeNull();
    expect(goDbConnectionCheck('reporting', withConnection, '.env.dev')).toBeNull();
    expect(goDbConnectionCheck('pgsql', bootstrap(), '.env.dev')).toMatchObject({ status: 'fix', label: 'DB_CONNECTION (.env.dev)' });
    expect(goDbConnectionCheck('reports', bootstrap(), '.env.dev')?.status).toBe('warn');
  });

  it("checks the image's Go against go.mod's go line, the toolchain line being only a suggestion", () => {
    expect(goVersionCheck('module app\n\ngo 1.27\n', '').status).toBe('ok');
    expect(goVersionCheck('module app\n\ngo 1.28.1\n', '')).toMatchObject({ status: 'fix', detail: expect.stringContaining('config.go.version: "1.28"') });
    expect(goVersionCheck('module app\n\ngo 1.28.1\n', 'config: { go: { version: "1.28" } }').status).toBe('ok');
    expect(goVersionCheck('module app\n\ngo 1.27\ntoolchain go1.29.0\n', '').status).toBe('ok');
    // A pinned patch release is compared in full.
    expect(goVersionCheck('module app\n\ngo 1.27.4\n', 'config: { go: { version: "1.27.1" } }').status).toBe('fix');
    expect(goVersionCheck('module app\n\ngo 1.27.4\n', 'config: { go: { version: "1.27.4" } }').status).toBe('ok');
  });

  it('reads the env file as Laravel Go does, and names the line it cannot read without its content', () => {
    expect(readGoEnvValues('APP_KEY=${UNSET}\nexport APP_URL=https://a.example.com\nA=1\nA=2', '.env.dev').values)
      .toMatchObject({ APP_KEY: '', APP_URL: 'https://a.example.com', A: '2' });

    const { problem } = readGoEnvValues('A=1\nAPP_KEY="sentinel-secret', '.env.dev');
    expect(problem).toMatchObject({ status: 'fix', label: 'Env file (.env.dev)' });
    expect(problem!.detail).toContain('on line 2');
    expect(problem!.detail).not.toContain('sentinel-secret');
  });

  it('asks for go.sum, and for a .dockerignore that leaves out a local binary', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sst-laravel-doctor-go-'));
    fs.writeFileSync(path.join(dir, 'go.mod'), 'module app\n\ngo 1.27\n');
    fs.writeFileSync(path.join(dir, '.dockerignore'), 'node_modules\n');
    fs.writeFileSync(path.join(dir, 'app'), '');

    expect(goAppChecks(dir, '').map(({ label, status }) => [label, status])).toEqual([['Go version', 'ok'], ['go.sum', 'fix'], ['.dockerignore', 'warn']]);

    fs.writeFileSync(path.join(dir, 'go.sum'), '');
    fs.appendFileSync(path.join(dir, '.dockerignore'), '/app\n');
    expect(goAppChecks(dir, '').map(({ status }) => status)).toEqual(['ok', 'ok']);

    // A package folder named app isn't the binary: `/app` would leave it out.
    const withPackage = fs.mkdtempSync(path.join(os.tmpdir(), 'sst-laravel-doctor-go-'));
    fs.writeFileSync(path.join(withPackage, 'go.sum'), '');
    fs.writeFileSync(path.join(withPackage, '.dockerignore'), 'node_modules\n');
    fs.mkdirSync(path.join(withPackage, 'app'));
    expect(goAppChecks(withPackage, '').map(({ label }) => label)).not.toContain('.dockerignore');
  });

  it('names Laravel Go in the APP_URL warning', () => {
    expect(rustAppUrlCheck('APP_URL=http://localhost:8000\n', '.env.dev', 'Laravel Go')!.detail).toContain('Laravel Go answers 400');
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
