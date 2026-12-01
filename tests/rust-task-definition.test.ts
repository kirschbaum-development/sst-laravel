import { describe, expect, it, vi } from 'vitest';
import * as pulumi from '@pulumi/pulumi';
import { output } from '@pulumi/pulumi';
import { rustTaskDefinition, updateContainerDefinitions } from '../src/rust-task-definition';

const definitions = JSON.stringify([{ name: 'App', environment: [{ name: 'APP_URL', value: 'http://localhost' }, { name: 'A', value: 'a' }] }]);

const transformed = (options: Parameters<typeof rustTaskDefinition>[0]) => {
  const args = { containerDefinitions: output(definitions) as pulumi.Input<string> };
  rustTaskDefinition(options)(args);

  return new Promise<any>((resolve, reject) => {
    pulumi.output(args.containerDefinitions).apply((value) => resolve(JSON.parse(value)));
    setTimeout(() => reject(new Error('the definitions never resolved')), 1000);
  });
};

const appUrl = (definition: any) => definition.environment.find((variable: any) => variable.name === 'APP_URL')?.value;

describe('rustTaskDefinition', () => {
  it('sets the stop timeout', async () => {
    const [definition] = await transformed({ stopTimeout: 120 });

    expect(definition.stopTimeout).toBe(120);
    expect(appUrl(definition)).toBe('http://localhost');
  });

  it('sets APP_URL to the web URL when the environment has none that works, without a trailing slash', async () => {
    for (const status of ['missing', 'loopback', 'invalid', undefined] as const) {
      const [definition] = await transformed({ appUrl: { target: 'https://example.com/', environmentStatus: status } });

      expect(appUrl(definition)).toBe('https://example.com');
      expect(definition.environment.filter((variable: any) => variable.name === 'APP_URL')).toHaveLength(1);
      expect(definition.environment).toContainEqual({ name: 'A', value: 'a' });
    }
  });

  it("leaves the environment's own usable APP_URL to it, and keeps one in vars", async () => {
    // The definitions hold the container variables; the uploaded file isn't
    // in them. ECS sets the container's APP_URL over the file's, so only an
    // unchanged definition lets the file's usable URL through.
    const fileOnly = JSON.stringify([{ name: 'App', environment: [{ name: 'A', value: 'a' }] }]);
    const update = (options: Parameters<typeof updateContainerDefinitions>[1]) =>
      JSON.parse(updateContainerDefinitions(fileOnly, options).definitions)[0];

    expect(appUrl(update({ appUrl: { target: 'http://lb', environmentStatus: 'usable' } }))).toBeUndefined();
    expect(appUrl(update({ appUrl: { target: 'http://lb', environmentStatus: 'missing' } }))).toBe('http://lb');

    const [fromVars] = await transformed({ appUrl: { target: 'http://lb', environmentStatus: 'loopback', vars: { APP_URL: 'https://cdn.example.com' } } });
    // vars put APP_URL in the definition; the transform leaves it.
    expect(appUrl(fromVars)).toBe('http://localhost');
  });

  it('does nothing without a web URL', async () => {
    const [definition] = await transformed({ appUrl: { target: undefined, environmentStatus: 'loopback' } });

    expect(appUrl(definition)).toBe('http://localhost');
  });

  it('warns once when it replaces a local APP_URL of the environment', async () => {
    const warn = vi.spyOn(pulumi.log, 'warn').mockResolvedValue();

    await transformed({ appUrl: { target: 'http://lb', environmentStatus: 'loopback', warn: true } });
    await transformed({ appUrl: { target: 'http://lb', environmentStatus: 'loopback' } });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('APP_URL=http://lb');
  });

  it('leaves one APP_URL: a multi-line one of the environment is a secret, which the container value replaces', () => {
    const withSecret = JSON.stringify([{
      name: 'App',
      environment: [{ name: 'A', value: 'a' }],
      secrets: [{ name: 'APP_URL', valueFrom: 'arn:secret:APP_URL::v1' }, { name: 'KEY', valueFrom: 'arn:secret:KEY::v1' }],
    }]);
    const count = (definition: any) => [...definition.environment, ...definition.secrets].filter((entry: any) => entry.name === 'APP_URL').length;

    const [replaced] = JSON.parse(updateContainerDefinitions(withSecret, { appUrl: { target: 'http://lb', environmentStatus: 'invalid' } }).definitions);
    expect(count(replaced)).toBe(1);
    expect(appUrl(replaced)).toBe('http://lb');
    expect(replaced.secrets).toEqual([{ name: 'KEY', valueFrom: 'arn:secret:KEY::v1' }]);

    // A usable APP_URL from vars is in the environment too.
    const fromVars = JSON.stringify([{ ...JSON.parse(withSecret)[0], environment: [{ name: 'APP_URL', value: 'https://app.example.com' }] }]);
    const [kept] = JSON.parse(updateContainerDefinitions(fromVars, { appUrl: { target: 'http://lb', varsAppUrl: 'https://app.example.com' } }).definitions);
    expect(count(kept)).toBe(1);
    expect(appUrl(kept)).toBe('https://app.example.com');
  });

  it('fails on a local or invalid APP_URL in config.environment.vars', () => {
    const update = (APP_URL: string) => () => updateContainerDefinitions(definitions, { appUrl: { target: 'http://lb', varsAppUrl: APP_URL } });

    expect(update('http://localhost:8000')).toThrow('It is a local address');
    expect(update('http://127.0.0.1')).toThrow('It is a local address');
    expect(update('ftp://example.com')).toThrow('It is not an http(s) URL');
    expect(update('https:example.com')).toThrow('It is not an http(s) URL');
    // ECS would set an empty container variable over the env file's value.
    expect(update('')).toThrow('It is empty');
    expect(update('https://example.com')).not.toThrow();
  });
});
