import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { buildImage } from '../src/image';

interface Stage {
  /** The image or stage it starts from. */
  from: string;
  args: string[];
  /** Stages it copies files from. */
  copiesFrom: string[];
}

function parseDockerfile(dockerfile: string) {
  const content = fs.readFileSync(path.resolve(__dirname, '..', dockerfile), 'utf-8');
  const globalArgs: string[] = [];
  const stages: Record<string, Stage> = {};
  let stage: Stage | undefined;

  for (const line of content.split('\n')) {
    const from = line.match(/^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/i);
    const arg = line.match(/^ARG\s+([A-Za-z_][A-Za-z0-9_]*)/);
    const copyFrom = line.match(/^COPY\s+.*--from=(\S+)/);

    if (from) {
      stage = { from: from[1], args: [], copiesFrom: [] };
      stages[from[2] ?? `stage-${Object.keys(stages).length}`] = stage;
    } else if (arg) {
      (stage ? stage.args : globalArgs).push(arg[1]);
    } else if (copyFrom && stage) {
      stage.copiesFrom.push(copyFrom[1]);
    }
  }

  return { content, globalArgs, stages };
}

/**
 * The build args a stage reads: the global ones (used in `FROM`), its own,
 * and those of the stages it builds on or copies from. Docker drops the
 * others.
 */
function argsReadBy(dockerfile: string, target: string): string[] {
  const { globalArgs, stages } = parseDockerfile(dockerfile);
  const args = new Set(globalArgs);
  const pending = [target];

  while (pending.length > 0) {
    const stage = stages[pending.pop()!];

    if (stage) {
      stage.args.forEach((arg) => args.add(arg));
      pending.push(stage.from, ...stage.copiesFrom);
    }
  }

  return [...args];
}

const imageOptions = {
  sitePath: '.',
  absSitePath: '/app',
  packagePath: '/package',
  servicesPath: '/app/.sst/laravel/web',
  deployPath: '/app/.sst/laravel/deploy',
  phpExtensions: ['calendar'],
  buildCommands: ['true'],
};

describe.each([
  ['web', 'Dockerfile.web', buildImage({ ...imageOptions, role: 'web' })],
  ['worker', 'Dockerfile.worker', buildImage({ ...imageOptions, role: 'worker', confPath: '/app/.sst/laravel/conf' })],
] as const)('the %s image', (_, dockerfile, image) => {
  it(`builds a stage ${dockerfile} has`, () => {
    expect(Object.keys(parseDockerfile(dockerfile).stages)).toContain(image.target);
  });

  it(`only passes build args ${dockerfile} reads`, () => {
    expect(argsReadBy(dockerfile, image.target)).toEqual(expect.arrayContaining(Object.keys(image.args)));
  });

  it('copies the app through a context mount without staging .sst in a layer', () => {
    const { content } = parseDockerfile(dockerfile);

    expect(content).toContain('RUN --mount=type=bind,target=/app-source');
    expect(content).toContain('! -name .sst -exec cp -a -t /var/www/html -- {} +');
    expect(content).not.toContain('--exclude');
    expect(content).not.toMatch(/^COPY [^\n]* \. \/var\/www\/html$/m);
  });

  it('passes the OPcache build arg on to the container', () => {
    expect(parseDockerfile(dockerfile).content).toContain('ENV PHP_OPCACHE_ENABLE=${SST_PHP_OPCACHE_ENABLE}');
  });
});

describe('the Laravel Rust image', () => {
  const dockerfile = 'Dockerfile.rust';
  const image = buildImage({
    ...imageOptions,
    phpExtensions: undefined,
    role: 'rust',
    confPath: '/app/.sst/laravel/conf',
    build: { binary: 'example-app', containerType: 'web' },
  });
  const { content, stages } = parseDockerfile(dockerfile);

  it('passes the binary', () => {
    expect(image.args).toHaveProperty('BINARY', 'example-app');
  });

  it('builds the deploy stage, from the assets and build stages', () => {
    expect(image.target).toBe('deploy');
    expect(Object.keys(stages)).toEqual(expect.arrayContaining(['xx', 'assets', 'build', 's6-build', 'base', 'deploy']));
    expect(stages.deploy.copiesFrom).toEqual(expect.arrayContaining(['assets', 'build']));
  });

  it('only passes build args Dockerfile.rust reads', () => {
    expect(argsReadBy(dockerfile, image.target)).toEqual(expect.arrayContaining(Object.keys(image.args)));
  });

  it('builds the binary and the frontend on the build platform', () => {
    expect(content).toMatch(/^FROM --platform=\$BUILDPLATFORM [^\n]* AS assets$/m);
    expect(content).toMatch(/^FROM --platform=\$BUILDPLATFORM [^\n]* AS build$/m);
    expect(content).toContain('xx-cargo build --release');
  });

  it('never copies .sst, local env files, or build outputs into a layer', () => {
    const copies = content.match(/find \/app-source [^\n]*/g)!;

    expect(copies).toHaveLength(2);
    for (const copy of copies) {
      for (const excluded of ['.sst', 'target', 'node_modules', '.env', "'.env.*'"]) {
        expect(copy).toContain(`! -name ${excluded}`);
      }
    }
    expect(content).not.toContain('--exclude');
    expect(content).not.toMatch(/^COPY[^\n]*\.env/m);
    expect(content).not.toMatch(/^COPY [^\n]* \. /m);
  });

  it("copies the app without its files' times, so Cargo never takes an older checkout for up to date", () => {
    const copies = content.match(/find \/app-source [^\n]*/g)!;

    for (const copy of copies) {
      expect(copy).toContain('cp -dR --preserve=mode');
      expect(copy).not.toMatch(/cp -a|--preserve=(all|timestamps)|-p /);
    }
  });

  it("removes the configured env file and the developer's Cargo settings in the step that copies them", () => {
    const copies = content.split(/^RUN /m).filter((step) => step.includes('find /app-source'));

    expect(copies).toHaveLength(2);
    for (const step of copies) {
      expect(step).toContain('while IFS= read -r source; do [ -z "$source" ] || rm -f -- "/app/$source"; done');
      expect(step).toContain('find /app/storage -mindepth 1 ! -type d ! -name .gitignore -delete');
    }
    expect(copies[1]).toContain('rm -f /app/.cargo/config.local.toml');
    // The compile step builds a copy newer than the cached target folder.
    expect(content).toContain('cp -dR --preserve=mode /app /tmp/app && cd /tmp/app');
  });

  it('stops on SIGTERM and runs s6-overlay through the entrypoint, as www-data', () => {
    expect(content).toMatch(/^STOPSIGNAL SIGTERM$/m);
    expect(content).toMatch(/^ENTRYPOINT \["entrypoint\.sh"\]$/m);
    expect(content).toMatch(/^CMD \["\/init"\]$/m);
    expect(content).toMatch(/^USER www-data$/m);
  });

  it('listens where the load balancer forwards, without setting APP_ENV', () => {
    expect(content).toContain('SERVER_HOST=0.0.0.0');
    expect(content).toContain('SERVER_PORT=8080');
    expect(content).not.toMatch(/APP_ENV=/);
  });
});

describe('the Laravel Go image', () => {
  const dockerfile = 'Dockerfile.go';
  const image = buildImage({
    ...imageOptions,
    phpExtensions: undefined,
    role: 'go',
    confPath: '/app/.sst/laravel/conf',
    build: { containerType: 'web', environmentSource: '.env.production' },
  });
  const { content, stages } = parseDockerfile(dockerfile);

  it('builds the deploy stage, from the assets and build stages', () => {
    expect(image.target).toBe('deploy');
    expect(Object.keys(stages)).toEqual(expect.arrayContaining(['assets', 'build', 's6-build', 'base', 'deploy']));
    expect(stages.deploy.copiesFrom).toEqual(expect.arrayContaining(['assets', 'build']));
  });

  it('only passes build args Dockerfile.go reads', () => {
    expect(argsReadBy(dockerfile, image.target)).toEqual(expect.arrayContaining(Object.keys(image.args)));
  });

  it('cross-compiles the binary on the build platform, without cgo, with the image\'s own Go', () => {
    expect(content).toMatch(/^FROM --platform=\$BUILDPLATFORM [^\n]* AS assets$/m);
    expect(content).toMatch(/^FROM --platform=\$BUILDPLATFORM golang:[^\n]* AS build$/m);
    expect(content).toContain('CGO_ENABLED=0 GOOS="$TARGETOS" GOARCH="$TARGETARCH" GOTOOLCHAIN=local');
    expect(content).toContain('go build -trimpath -buildvcs=false');
  });

  it('never copies .sst, local env files, or build outputs into a layer', () => {
    const copies = content.split(/^RUN /m).filter((step) => step.includes('find /app-source'));

    expect(copies).toHaveLength(2);
    for (const step of copies) {
      for (const excluded of ['.sst', 'node_modules', '.env', "'.env.*'"]) {
        expect(step).toContain(`! -name ${excluded}`);
      }
      // The binary `go build -o app .` writes, but not a package folder named app.
      expect(step).toContain('! \\( -name app -type f \\)');
      expect(step).toContain('rm -f /app/public/hot');
      expect(step).toContain('while IFS= read -r source; do [ -z "$source" ] || rm -f -- "/app/$source"; done');
      expect(step).toContain('find /app/storage -mindepth 1 ! -type d ! -name .gitignore -delete');
    }
    expect(content).not.toContain('--exclude');
    expect(content).not.toMatch(/^COPY[^\n]*\.env/m);
  });

  it('ships the binary, public/, and storage/, but no source: bootstrap/ is a Go package', () => {
    const copies = content.match(/^COPY --from=[^\n]*/gm)!;

    expect(copies).toEqual(expect.arrayContaining([
      'COPY --from=assets /app/public ./public',
      'COPY --from=assets --chown=www-data:www-data /app/storage ./storage',
      'COPY --from=build /out/app /usr/local/bin/app',
    ]));
    expect(content).not.toMatch(/^COPY --from=assets \/app\/bootstrap/m);
  });

  it('stops on SIGTERM, runs s6-overlay as www-data, and listens where the load balancer forwards', () => {
    expect(content).toMatch(/^STOPSIGNAL SIGTERM$/m);
    expect(content).toMatch(/^CMD \["\/init"\]$/m);
    expect(content).toMatch(/^USER www-data$/m);
    expect(content).toContain('SERVER_HOST=0.0.0.0');
    expect(content).toContain('SERVER_PORT=8080');
    expect(content).toContain('APP_BASE_PATH=/var/www/html');
    expect(content).not.toMatch(/APP_ENV=/);
  });
});
