import { describe, expect, it } from 'vitest';
import { output } from '@pulumi/pulumi';
import { assertRuntimeOptions, resolveRuntime } from '../src/runtime';

describe('resolveRuntime', () => {
  it('is php by default, or rust', () => {
    expect(resolveRuntime(undefined)).toBe('php');
    expect(resolveRuntime('php')).toBe('php');
    expect(resolveRuntime('rust')).toBe('rust');
  });

  it('rejects anything else, an Output included', () => {
    expect(() => resolveRuntime('node')).toThrow('type must be "php", "rust", or "go" as a plain string, not "node".');
    expect(() => resolveRuntime(output('rust'))).toThrow(/an Output/);
  });
});

describe('assertRuntimeOptions', () => {
  it('rejects config.rust on a PHP app', () => {
    expect(() => assertRuntimeOptions('php', { config: { rust: {} } })).toThrow('config.rust only applies with type: "rust".');
  });

  it.each([
    [{ config: { php: 8.4 } }, 'config.php only applies to PHP apps'],
    [{ config: { opcache: false } }, 'config.opcache only applies to PHP apps'],
    [{ config: { phpExtensions: ['gd'] } }, 'config.phpExtensions only applies to PHP apps'],
    [{ config: { environment: { inImage: true } } }, 'config.environment.inImage is not supported with type: "rust"'],
    [{ web: { horizon: true } }, 'web.horizon only applies to PHP apps'],
    [{ workers: [{ name: 'queue', horizon: true }] }, 'workers[queue].horizon only applies to PHP apps'],
    [{ workers: [{ horizon: false }] }, 'workers[worker-1].horizon only applies to PHP apps'],
    [{ web: { accessLogs: false } }, 'web.accessLogs only applies to PHP apps'],
  ])('rejects PHP options on a Laravel Rust app: %j', (args, message) => {
    expect(() => assertRuntimeOptions('rust', args as any)).toThrow(message);
  });

  it('needs a plain autoInject, which decides what resources a Laravel Rust app gets', () => {
    expect(() => assertRuntimeOptions('rust', { config: { environment: { autoInject: output(false) } } }))
      .toThrow('config.environment.autoInject must be true or false with type: "rust", not an Output.');
    expect(() => assertRuntimeOptions('rust', { config: { environment: { autoInject: false } } })).not.toThrow();
  });

  it('needs a plain env file path, which the build removes from its layers', () => {
    expect(() => assertRuntimeOptions('rust', { config: { environment: { file: output('.env.production') } } }))
      .toThrow('config.environment.file must be a plain string with type: "rust", not an Output.');
  });

  it('accepts the options both runtimes share', () => {
    expect(() => assertRuntimeOptions('rust', {
      config: { rust: { binary: 'app' }, buildCommands: ['true'], logFormat: 'text', environment: { file: '.env' } },
      web: { scheduler: true, queue: true },
      workers: [{ queue: { concurrency: 2 } }],
    })).not.toThrow();
  });
});
