import { describe, expect, it } from 'vitest';
import { buildCommandToRun } from '../bin/commands/command-run';

describe('buildCommandToRun', () => {
  it('prefixes artisan commands with php artisan', () => {
    expect(buildCommandToRun(['migrate', '--force'], false)).toBe('php artisan migrate --force');
  });

  it('runs raw commands without an artisan prefix', () => {
    expect(buildCommandToRun(['php', '-v'], true)).toBe('php -v');
  });

  it('requires a command', () => {
    expect(() => buildCommandToRun([], false)).toThrow('Command is required.');
  });
});

describe('buildCommandToRun for Laravel Rust', () => {
  it("runs the app's binary, or the command as given with --raw", () => {
    expect(buildCommandToRun(['migrate:status'], false, 'rust')).toBe('app migrate:status');
    expect(buildCommandToRun(['queue:retry', 'all'], false, 'rust')).toBe('app queue:retry all');
    expect(buildCommandToRun(['ls', '-la'], true, 'rust')).toBe('ls -la');
  });

  it("runs a Laravel Go app's binary the same way", () => {
    expect(buildCommandToRun(['migrate', '--force'], false, 'go')).toBe('app migrate --force');
  });
});
