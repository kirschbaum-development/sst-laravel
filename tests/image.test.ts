import { describe, expect, it } from 'vitest';
import { buildImage, environmentSourceInContext, managedImageTransform, resolveAssetsArgs, serializeBuildCommands, serializePhpExtensions, serializeViteEnvironment } from '../src/image';
import { output, type CustomResourceOptions, type Resource } from '@pulumi/pulumi';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const options = {
  sitePath: '.',
  absSitePath: '/app',
  packagePath: '/app/node_modules/@kirschbaum-development/sst-laravel',
  servicesPath: '/app/.sst/laravel/web',
  deployPath: '/app/.sst/laravel/deploy',
};

describe('buildImage', () => {
  it('builds the deploy stage of the role Dockerfile from the app folder', () => {
    const image = buildImage({ ...options, role: 'web' });

    expect(image.context).toBe('.');
    expect(image.dockerfile).toBe('./node_modules/@kirschbaum-development/sst-laravel/Dockerfile.web');
    expect(image.target).toBe('deploy');
  });

  it('passes the paths relative to the app folder', () => {
    const image = buildImage({ ...options, role: 'worker', confPath: '/app/.sst/laravel/conf' });

    expect(image.args).toMatchObject({
      PHP_VERSION: '8.4',
      CONF_PATH: '/.sst/laravel/conf',
      CUSTOM_CONF_PATH: '/.sst/laravel/web',
      DEPLOY_PATH: '/.sst/laravel/deploy',
    });
  });

  it('uses the configured PHP version', () => {
    expect(buildImage({ ...options, role: 'web', php: 8.3 }).args.PHP_VERSION).toBe('8.3');
  });

  it('leaves customization args unset when the options are omitted', () => {
    const { args } = buildImage({ ...options, role: 'web' });
    expect(args).not.toHaveProperty('PHP_EXTENSIONS');
    expect(args).not.toHaveProperty('BUILD_COMMANDS');
  });

  it.each(['web', 'worker'] as const)('resolves customization Inputs for the %s image', async (role) => {
    const image = buildImage({
      ...options,
      role,
      phpExtensions: output(['imagick', 'pdo_pgsql']),
      buildCommands: Promise.resolve(['printf "%s" "it\'s working"']),
    });
    const args = await new Promise<Record<string, string>>((resolve) => output(image.args).apply(resolve));
    expect(args.PHP_EXTENSIONS).toBe('imagick pdo_pgsql');
    expect(spawnSync('/bin/sh', ['-c', args.BUILD_COMMANDS], { encoding: 'utf8' }).stdout).toBe("it's working");
  });

  it.each([
    [undefined, '1'],
    [true, '1'],
    [false, '0'],
  ])('sets SST_PHP_OPCACHE_ENABLE for opcache %s', async (opcache, expected) => {
    const value = await new Promise((resolve) =>
      buildImage({ ...options, role: 'web', opcache }).args.SST_PHP_OPCACHE_ENABLE.apply(resolve),
    );

    expect(value).toBe(expected);
  });
});

describe('image customization', () => {
  it('accepts extension names and removes duplicates', () => {
    expect(serializePhpExtensions(['imagick', 'pdo_pgsql', 'imagick'])).toBe('imagick pdo_pgsql');
    expect(serializePhpExtensions([])).toBe('');
  });

  it.each(['', 'gd intl', '--help', 'imagick; true', '$(true)', 'foo*', 'intl\nRUN true'])('rejects an invalid extension name %j', (name) => {
    expect(() => serializePhpExtensions([name])).toThrow('config.phpExtensions');
  });

  it.each(['', '  \n', 'echo\0hello'])('rejects invalid build commands without echoing their contents', (command) => {
    expect(() => serializeBuildCommands([command])).toThrow('config.buildCommands must be an array');
  });

  it('preserves quotes, multiline scripts, shell variables, and literal Dockerfile text', () => {
    const command = `value="it's working"
printf '%s\\n' "$value" 'literal $HOME' 'literal \`hostname\`'
cat <<'END'
RUN echo this is text
END`;
    const result = spawnSync('/bin/sh', ['-c', serializeBuildCommands([command])], { encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("it's working\nliteral $HOME\nliteral `hostname`\nRUN echo this is text\n");
  });

  it('runs entries in separate shells while preserving their filesystem changes', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sst-laravel-build-'));
    try {
      const result = spawnSync('/bin/sh', ['-c', serializeBuildCommands([
        'export SST_LARAVEL_TEST_LOCAL=yes; mkdir child; cd child; printf first > marker',
        'test -z "${SST_LARAVEL_TEST_LOCAL:-}" && cat child/marker',
      ])], { cwd, encoding: 'utf8' });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('first');
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('stops on a failed entry, preserving its exit status', () => {
    const result = spawnSync('/bin/sh', ['-c', serializeBuildCommands(['exit 42', 'printf should-not-run'])], { encoding: 'utf8' });
    expect(result.status).toBe(42);
    expect(result.stdout).toBe('');
  });

  it('continues after an entry exits successfully and accepts an empty list', () => {
    expect(spawnSync('/bin/sh', ['-c', serializeBuildCommands(['exit 0', 'printf next'])], { encoding: 'utf8' }).stdout).toBe('next');
    expect(spawnSync('/bin/sh', ['-c', serializeBuildCommands([])]).status).toBe(0);
  });
});

describe('managed image lifecycle', () => {
  it('keeps function transforms, resource options, and dependencies', () => {
    const env = {} as Resource;
    const dependency = {} as Resource;
    const args: Record<string, unknown> = { push: true };
    const opts: CustomResourceOptions = { dependsOn: [dependency], protect: true };
    const user = (image: Record<string, unknown>, options: CustomResourceOptions, name: string) => {
      image.labels = { name };
      options.customTimeouts = { create: '30m' };
    };
    managedImageTransform(env, user)(args, opts, 'Image');
    expect(args).toEqual({ push: true, labels: { name: 'Image' } });
    expect(opts).toMatchObject({ retainOnDelete: true, protect: true, dependsOn: [dependency, env], customTimeouts: { create: '30m' } });
  });

  it('preserves object transforms and an explicit retention override', () => {
    const args = {};
    const opts: CustomResourceOptions = { retainOnDelete: false };
    managedImageTransform(undefined, { buildOnPreview: false })(args, opts, 'Image');
    expect(args).toEqual({ buildOnPreview: false });
    expect(opts.retainOnDelete).toBe(false);
  });
});

describe('buildImage for Laravel Rust', () => {
  const resolved = (args: unknown) => new Promise<Record<string, string>>((resolve) => output(args).apply((value) => resolve(value as Record<string, string>)));

  it('builds Dockerfile.rust with the Rust build args and none of PHP', async () => {
    const image = buildImage({
      ...options,
      role: 'rust',
      confPath: '/app/.sst/laravel/conf',
      buildCommands: ['true'],
      build: { binary: 'example-app', viteEnvironment: '{"VITE_A":"a"}', containerType: 'cli' },
    });

    expect(image.dockerfile).toBe('./node_modules/@kirschbaum-development/sst-laravel/Dockerfile.rust');
    expect(await resolved(image.args)).toEqual({
      RUST_VERSION: '1.100',
      NODE_VERSION: '24',
      BINARY: 'example-app',
      ASSETS_MODE: 'auto',
      ASSETS_COMMAND: '',
      SST_VITE_ENV: '{"VITE_A":"a"}',
      BUILD_COMMANDS: "/bin/sh -c 'true'",
      CONF_PATH: '/.sst/laravel/conf',
      CUSTOM_CONF_PATH: '/.sst/laravel/web',
      DEPLOY_PATH: '/.sst/laravel/deploy',
      CONTAINER_TYPE: 'cli',
    });
  });

  it('resolves Outputs and checks the versions and the binary', async () => {
    const args = (rust: Record<string, unknown>) => resolved(buildImage({ ...options, role: 'rust', build: { containerType: 'web', ...rust } as any }).args);

    expect(await args({ version: output('1.99'), node: output('22'), binary: output('example-app') })).toMatchObject({
      RUST_VERSION: '1.99',
      NODE_VERSION: '22',
      BINARY: 'example-app',
    });
    expect(() => buildImage({ ...options, role: 'rust', build: { containerType: 'web', version: '1.99; rm -rf /' } }))
      .toThrow('config.rust.version must be a string such as "1.100", not "1.99; rm -rf /".');
    expect(() => buildImage({ ...options, role: 'rust', build: { containerType: 'web', binary: '../app' } }))
      .toThrow('config.rust.binary must be a string such as "example-app"');
    expect(() => buildImage({ ...options, role: 'rust', build: { containerType: 'web', node: '' } })).toThrow('config.rust.node must be a string');
  });
});

describe('buildImage for Laravel Go', () => {
  const resolved = (args: unknown) => new Promise<Record<string, string>>((resolve) => output(args).apply((value) => resolve(value as Record<string, string>)));

  it('builds Dockerfile.go with the Go build args and none of PHP or Rust', async () => {
    const image = buildImage({
      ...options,
      role: 'go',
      confPath: '/app/.sst/laravel/conf',
      build: { viteEnvironment: '{"VITE_A":"a"}', assets: false, containerType: 'web', environmentSource: '.env.production' },
    });

    expect(image.dockerfile).toBe('./node_modules/@kirschbaum-development/sst-laravel/Dockerfile.go');
    expect(await resolved(image.args)).toEqual({
      GO_VERSION: '1.27',
      NODE_VERSION: '24',
      ASSETS_MODE: 'none',
      ASSETS_COMMAND: '',
      SST_VITE_ENV: '{"VITE_A":"a"}',
      SST_ENV_SOURCE: '.env.production',
      CONF_PATH: '/.sst/laravel/conf',
      CUSTOM_CONF_PATH: '/.sst/laravel/web',
      DEPLOY_PATH: '/.sst/laravel/deploy',
      CONTAINER_TYPE: 'web',
    });
  });

  it('checks the versions and the assets command under config.go', () => {
    expect(() => buildImage({ ...options, role: 'go', build: { containerType: 'web', version: '1.27 && x' } }))
      .toThrow('config.go.version must be a string such as "1.27"');
    expect(() => buildImage({ ...options, role: 'go', build: { containerType: 'web', assets: ' ' } }))
      .toThrow('config.go.assets must be a shell command, or false');
    expect(() => buildImage({ ...options, role: 'go', build: { containerType: 'web', binary: 'app' } }))
      .toThrow('config.go has no binary option');
  });
});

describe('resolveAssetsArgs', () => {
  it('builds the frontend when there is a build script, skips it, or runs the given command', () => {
    expect(resolveAssetsArgs(undefined)).toEqual({ ASSETS_MODE: 'auto', ASSETS_COMMAND: '' });
    expect(resolveAssetsArgs(false)).toEqual({ ASSETS_MODE: 'none', ASSETS_COMMAND: '' });
    expect(resolveAssetsArgs('npm ci && npm run build:ssr')).toEqual({ ASSETS_MODE: 'command', ASSETS_COMMAND: 'npm ci && npm run build:ssr' });
    expect(() => resolveAssetsArgs('  ')).toThrow('config.rust.assets must be a shell command, or false');
  });
});

describe('serializeViteEnvironment', () => {
  it('keeps only the VITE_* variables, sorted, so the build cache key is stable', () => {
    expect(serializeViteEnvironment({ VITE_B: 'b', APP_KEY: 'secret', VITE_A: '$a', VITE_NONE: undefined }))
      .toBe('{"VITE_A":"$a","VITE_B":"b"}');
  });
});

describe('environmentSourceInContext', () => {
  it('names the env file in the build context, wherever it is in the app', () => {
    expect(environmentSourceInContext('/app', '.env.production')).toBe('.env.production');
    expect(environmentSourceInContext('/app', 'config/production.env')).toBe('config/production.env');
    expect(environmentSourceInContext('/app', '/app/config/./prod.env')).toBe('config/prod.env');
  });

  it('names a file whose name starts with two dots, which is in the build context', () => {
    expect(environmentSourceInContext('/app', '..secrets/prod.env')).toBe('..secrets/prod.env');
  });

  it('names the file a symlink points to as well', () => {
    const app = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sst-laravel-env-link-')));
    fs.mkdirSync(path.join(app, 'config'));
    fs.writeFileSync(path.join(app, 'config/credentials'), 'APP_KEY=x\n');
    fs.symlinkSync('config/credentials', path.join(app, '.env.production'));

    expect(environmentSourceInContext(app, '.env.production')).toBe('.env.production\nconfig/credentials');
    // A link to a file outside the app: only the link is in the context.
    fs.symlinkSync('/etc/hostname', path.join(app, 'outside.env'));
    expect(environmentSourceInContext(app, 'outside.env')).toBe('outside.env');
  });

  it("fails for a path the build can't name, a link's target included, without the file's contents", () => {
    const app = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sst-laravel-env-newline-')));
    fs.writeFileSync(path.join(app, 'odd\nname'), 'APP_KEY=sentinel-secret\n');
    fs.symlinkSync('odd\nname', path.join(app, '.env.production'));

    expect(() => environmentSourceInContext(app, '.env.production')).toThrow('has a line break in its path');
    expect(() => environmentSourceInContext(app, '.env.production')).not.toThrow(/sentinel-secret/);
  });

  it('names nothing outside the build context, or without a file', () => {
    expect(environmentSourceInContext('/app', '../secrets/.env')).toBeUndefined();
    expect(environmentSourceInContext('/app', '/etc/app.env')).toBeUndefined();
    expect(environmentSourceInContext('/app', undefined)).toBeUndefined();
    expect(environmentSourceInContext('/app', '')).toBeUndefined();
  });

  it('passes it to the Laravel Rust build', async () => {
    const image = buildImage({ ...options, role: 'rust', build: { containerType: 'web', environmentSource: 'config/production.env' } });

    expect(image.args).toMatchObject({ SST_ENV_SOURCE: 'config/production.env' });
  });
});
