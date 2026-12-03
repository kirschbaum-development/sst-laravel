import { all, Input, log, output } from '@pulumi/pulumi';
import { AppUrlStatus, classifyAppUrl } from './env-file-resource';

export interface RustAppUrlOptions {
  /**
   * The web service's URL: `https://<domain>`, or the load balancer's
   * `http://` address. A deferred Output, resolved once the web service
   * exists, so it may only reach the task definition (see below).
   */
  target: Input<string | undefined>;
  /** What the APP_URL of the uploaded environment is (`EnvFile.appUrlStatus`). */
  environmentStatus?: Input<AppUrlStatus | undefined>;
  /** `config.environment.vars`, which ECS sets over the uploaded environment. */
  vars?: Input<Record<string, Input<string>> | undefined>;
  /** Log a warning when a local `APP_URL` is replaced (once per component). */
  warn?: boolean;
}

export interface RustTaskDefinitionOptions {
  /** The framework, for messages: `Laravel Rust` (the default) or `Laravel Go`. */
  framework?: string;
  /** Seconds ECS gives the container to stop before it kills it. */
  stopTimeout?: number;
  /** Set `APP_URL` when the environment has no usable one. */
  appUrl?: RustAppUrlOptions;
}

/**
 * The `taskDefinition` transform of a Laravel Rust service, after
 * `disableInitProcess`:
 *
 * - `stopTimeout`, so ECS waits for the queue worker or the server to stop.
 * - `APP_URL`, when neither `config.environment.vars` nor the uploaded
 *   environment has a usable one: Laravel Rust answers 400 to requests for
 *   any other host. It's the web service's own URL, which only exists once
 *   the load balancer does, so it's set here, on the final container
 *   definitions: SST reads the containers' `environment` while it creates
 *   the load balancer, which would then wait for itself.
 *
 * A container variable wins over the uploaded file on ECS, so a local
 * `APP_URL` there, such as the `http://localhost:8000` of a new app's
 * `.env`, is replaced. One in `config.environment.vars` is an error.
 */
export function rustTaskDefinition(options: RustTaskDefinitionOptions) {
  return (args: { containerDefinitions: Input<string> }): undefined => {
    const appUrl = options.appUrl;

    args.containerDefinitions = all([
      output(args.containerDefinitions),
      appUrl?.target,
      appUrl?.environmentStatus,
      output(appUrl?.vars ?? {}).apply((vars) => vars?.APP_URL),
    ]).apply(([definitions, target, status, varsAppUrl]) => {
      const result = updateContainerDefinitions(definitions, {
        framework: options.framework,
        stopTimeout: options.stopTimeout,
        appUrl: appUrl ? { target, environmentStatus: status, varsAppUrl: varsAppUrl as string | undefined } : undefined,
      });

      if (result.replaced && appUrl?.warn) {
        log.warn(result.replaced);
      }

      return result.definitions;
    });

    return undefined;
  };
}

/**
 * What `rustTaskDefinition` does to the container definitions (JSON), once
 * every value is known. `replaced` is the warning to log when a local or
 * invalid `APP_URL` of the environment is replaced.
 */
export function updateContainerDefinitions(
  definitions: string,
  options: {
    /** For messages: `Laravel Rust` (the default) or `Laravel Go`. */
    framework?: string;
    stopTimeout?: number;
    appUrl?: { target?: string; environmentStatus?: AppUrlStatus; varsAppUrl?: string };
  },
): { definitions: string; replaced?: string } {
  const appUrl = options.appUrl;
  const varsStatus = appUrl?.varsAppUrl === undefined ? 'missing' : classifyAppUrl(appUrl.varsAppUrl);

  // ECS sets a container variable over the uploaded file, an empty one too.
  if (appUrl && appUrl.varsAppUrl !== undefined && varsStatus !== 'usable') {
    throw new Error(
      `config.environment.vars.APP_URL must be the app's public http(s) URL: ${options.framework ?? 'Laravel Rust'} answers 400 to requests for any other host. It is ${varsStatus === 'loopback' ? 'a local address' : varsStatus === 'missing' ? 'empty' : 'not an http(s) URL'}.`,
    );
  }

  // SST's URL of a domain ends with a slash; an APP_URL doesn't.
  const url = appUrl?.target?.replace(/\/+$/, '');
  const replace = Boolean(appUrl && url && varsStatus === 'missing' && appUrl.environmentStatus !== 'usable');
  const status = appUrl?.environmentStatus;

  return {
    definitions: JSON.stringify((JSON.parse(definitions) as Array<Record<string, any>>).map((definition) => {
      const environment = replace
        ? [
            ...((definition.environment ?? []) as Array<{ name: string }>).filter((variable) => variable.name !== 'APP_URL'),
            { name: 'APP_URL', value: url },
          ]
        : definition.environment;
      // An APP_URL that spans lines is a secret of the task: the container's
      // own, set above or in vars, is the one the app gets.
      const ownAppUrl = ((environment ?? []) as Array<{ name: string }>).some((variable) => variable.name === 'APP_URL');
      const secrets = ownAppUrl && Array.isArray(definition.secrets)
        ? (definition.secrets as Array<{ name: string }>).filter((secret) => secret.name !== 'APP_URL')
        : definition.secrets;

      return {
        ...definition,
        ...(options.stopTimeout !== undefined ? { stopTimeout: options.stopTimeout } : {}),
        ...(environment !== undefined ? { environment } : {}),
        ...(secrets !== undefined ? { secrets } : {}),
      };
    })),
    ...(replace && (status === 'loopback' || status === 'invalid')
      ? { replaced: `The APP_URL of the environment is ${status === 'loopback' ? 'a local address' : 'not an http(s) URL'}, so the containers get APP_URL=${url}. Set APP_URL to the app's public URL to choose another.` }
      : {}),
  };
}
