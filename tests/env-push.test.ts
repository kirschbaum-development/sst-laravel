import { describe, expect, it } from 'vitest';
import { readVariables } from '../bin/commands/env-push';
import { parseEnvFile } from '../src/dotenv';

describe('readVariables', () => {
  const file = 'APP_NAME="My App"\nHASH=a#b\nREVERB_HOST=localhost\nVITE_REVERB_HOST="${REVERB_HOST}"\nPRICE=\\$5\nA=first\nA=second\n';

  it("reads a PHP app's file as before", () => {
    expect(readVariables(file, 'php')).toEqual({ vars: parseEnvFile(file), resolved: [] });
    expect(readVariables(file, 'php').vars).toMatchObject({ A: 'second', VITE_REVERB_HOST: '${REVERB_HOST}' });
  });

  it("reads a Laravel Rust app's file as Laravel Rust does, and names the values references filled in", () => {
    const { vars, resolved } = readVariables(file, 'rust');

    expect(vars).toMatchObject({ APP_NAME: 'My App', HASH: 'a#b', A: 'first', VITE_REVERB_HOST: 'localhost', PRICE: '$5' });
    expect(resolved).toEqual(['VITE_REVERB_HOST']);
  });

  it("reads a Laravel Go app's file as godotenv does: the last value wins", () => {
    const { vars, resolved } = readVariables(file, 'go');

    expect(vars).toMatchObject({ APP_NAME: 'My App', HASH: 'a#b', A: 'second', VITE_REVERB_HOST: 'localhost', PRICE: '$5' });
    expect(resolved).toEqual(['VITE_REVERB_HOST']);
  });

  it("never fills references in from this machine's environment", () => {
    process.env.SST_LARAVEL_TEST_SECRET = 'from-the-shell';

    expect(readVariables('TOKEN=${SST_LARAVEL_TEST_SECRET}\n', 'rust').vars.TOKEN).toBe('');
    delete process.env.SST_LARAVEL_TEST_SECRET;
  });
});
