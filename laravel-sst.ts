import * as path from 'path';
import * as fs from 'fs';
import * as pulumiAws from '@pulumi/aws';
import { all, ComponentResourceOptions, deferredOutput, Output, output, rootStackResource } from '@pulumi/pulumi';
import { ClusterArgs, Component, Dns, FunctionArgs, Input, ServiceArgs } from './src/sst-platform';
import { EnvCallback } from './src/laravel-env';
import { RemoteEnvVault, RemoteEnvVaultArgs } from './src/laravel-env-manager';
import { getPackagePath } from './src/config';
import { ensureDockerIgnore } from './src/docker-ignore';
import { writeS6TaskFiles } from './src/background-tasks';
import { stageDeploymentScript, stageEnvironmentScript, stageWorkerConf } from './src/build-files';
import { EnvironmentFile, prepareEnvironmentFile } from './src/env-file';
import { createEnvStorage, EnvStorage } from './src/env-storage';
import { buildContainerEnvironment, buildReverbEnvironment, getAppUrl, withServiceName } from './src/environment';
import { createEcsEventRecorder } from './src/ecs-events';
import { rustLogFormat, stderrLogFormatter } from './src/log-format';
import { buildImage, environmentSourceInContext, managedImageTransform, serializeViteEnvironment } from './src/image';
import { frameworkName, isBinaryRuntime, resolveRuntime, Runtime } from './src/runtime';
import { rustTaskDefinition, updateContainerDefinitions } from './src/rust-task-definition';
import { linkResources } from './src/links';
import { buildLoadBalancerHardening } from './src/load-balancer-transforms';
import { ClusterNetwork, resolveClusterNetwork, withContainerNetwork } from './src/network';
import { composeTransform, composeTransforms, disableInitProcess, LaravelAdvancedArgs, withDependencies } from './src/service-args';
import { planServices, resolveReverbArgs, ServicePlan } from './src/services';
import { ServiceSize } from './src/size';
import type { DeploymentManifest } from './src/deployment';

// Re-export RemoteEnvVault for external use
export { RemoteEnvVault, RemoteEnvVaultArgs };
export { EcsEventRecorder } from './src/ecs-event-recorder';
export type { EcsEventRecorderArgs, EcsEventRecorderCluster } from './src/ecs-event-recorder';
export type { PlanetScaleProperties } from './src/planetscale-env.js';
export type LaravelDeployment = DeploymentManifest<Input<string>>;

/** The `transform.service` hook of `sst.aws.Service` (the ECS service). */
type ServiceResourceTransform = NonNullable<ServiceArgs['transform']>['service'];

/** The resources a `LaravelService` creates. */
export interface LaravelServiceNodes {
    /** The ECS cluster the services run in. */
    cluster: sst.aws.Cluster;
    /** The web service, when `web` is set. */
    web?: sst.aws.Service;
    /** The Reverb service, when `reverb` is set. */
    reverb?: sst.aws.Service;
    /** The worker services, by worker name. */
    workers: Record<string, sst.aws.Service>;
}

/**
 * Created without a parent before 0.7.0: moves them under the component
 * instead of replacing them.
 */
const CREATED_WITHOUT_PARENT = [{ parent: rootStackResource }];

/** What every service of the component shares. */
interface SharedServiceArgs {
    cluster: sst.aws.Cluster;
    network: ClusterNetwork;
    links: any[];
    permissions: LaravelArgs['permissions'];
    sitePath: Input<string>;
    absSitePath: string;
    packagePath: string;
    deployPath: string;
    workerConfPath: string;
    php?: Input<number>;
    opcache?: Input<boolean>;
    phpExtensions?: Input<string[]>;
    buildCommands?: Input<string[]>;
    /** Variables the package adds to every container. */
    injectedEnvironment: Record<string, Input<string | undefined>>;
    vars: NonNullable<NonNullable<LaravelArgs['config']>['environment']>['vars'];
    /** The resource that provides the environment: a file the images copy, or one in S3. */
    environmentFile?: EnvironmentFile;
    /** Where ECS reads the environment from, unless the images carry it. */
    environmentStorage?: EnvStorage;
    runtime: Runtime;
    /** `config.rust` or `config.go`: how the binary and the frontend are built. */
    build?: LaravelRustArgs | LaravelGoArgs;
    /** Laravel Rust and Go: the public `VITE_*` variables of the frontend build. */
    viteEnvironment?: Output<string>;
    /** Laravel Rust and Go: the web service's URL, for an `APP_URL` the environment lacks. */
    appUrlTarget?: Output<string | undefined>;
    /** Laravel Rust and Go: `config.environment.file` in the build context, which the build removes. */
    environmentSource?: string;
}

export type LaravelDomain = Input<
    | string
    | {
          /**
           * Domain name. You are able to use variables from the SST config file here.
           *
           * @example
           * ```js
           * domain: {
           *   name: `${$app.stage}.example.com`,
           * }
           * ```
           */
          name: Input<string>;

          /**
           * Certificate ARN. Use this in case you are manually setting up the SSL certificate.
           * This is usually needed when your DNS is not in the same AWS account or is outside of AWS.
           *
           * @example
           * ```js
           * domain: {
           *   cert: 'arn:aws:acm:us-east-1:123456789012:certificate/12345678-1234-1234-1234-123456789012',
           * }
           * ```
           */
          cert?: Input<string>;

          /**
           * SST DNS configuration. You can use this configuration if your DNS is in Cloudflare or another AWS account.
           *
           * @see https://sst.dev/docs/component/cloudflare/dns/
           * @see https://sst.dev/docs/component/aws/dns/
           * @example
           * ```js
           * domain: {
           *   dns: sst.cloudflare.dns(),
           * }
           * ```
           */
          dns?: Input<false | (Dns & {})>;
      }
>;

export interface LaravelLoadBalancerAccessLogsArgs {
    /**
     * An existing S3 bucket to deliver the access logs to: an
     * `sst.aws.Bucket` or a bucket name. When omitted, the package creates a
     * dedicated bucket with public access blocked and the Elastic Load
     * Balancing log-delivery policy attached. It uses the S3 default
     * encryption (SSE-S3), since ELB cannot deliver logs to a bucket
     * encrypted with a KMS key.
     *
     * When you bring your own bucket, you own its bucket policy. The package
     * does not attach one, because a bucket can only have a single policy.
     *
     * @example
     * ```js
     * web: {
     *   loadBalancer: {
     *     accessLogs: {
     *       bucket: myBucket,
     *     },
     *   },
     * }
     * ```
     */
    bucket?: Input<string> | { name: Input<string> };

    /**
     * S3 key prefix the logs are delivered under. Leading and trailing
     * slashes are stripped, since ELB rejects them. The prefix must not
     * include the reserved `AWSLogs` path segment.
     */
    prefix?: Input<string>;

    /**
     * Whether the load balancer ships access logs. Set to `false` to stop
     * shipping logs while keeping the bucket and the logs already in it.
     *
     * @default `true`
     */
    enabled?: Input<boolean>;

    /**
     * Days to keep access logs before they expire. Set to `false` to keep
     * them forever. Only used when the package creates the bucket.
     *
     * @default `90`
     */
    retentionDays?: number | false;
}

export interface LaravelIngressCidrsArgs {
    /**
     * IPv4 CIDR blocks allowed to reach the load balancer.
     */
    v4?: Input<string[]>;

    /**
     * IPv6 CIDR blocks allowed to reach the load balancer.
     */
    v6?: Input<string[]>;

    /**
     * Listener ports the ingress rules are generated for. Defaults to the
     * ports the load balancer listens on (`80`, plus `443` when a domain is
     * set). Only needed when `advanced.loadBalancer` is a value the package
     * cannot read before the deploy, in which case `80` and `443` are used.
     */
    ports?: Input<number[]>;
}

/**
 * Options for the load balancer SST creates in front of a service.
 *
 * The load balancer is hardened by default: its HTTPS listeners only accept
 * TLS 1.2 and 1.3, its security group only opens the ports it listens on,
 * and it drops HTTP headers with an invalid name.
 */
export interface LaravelLoadBalancerArgs {
    /**
     * SSL security policy for the HTTPS/TLS listeners of the load balancer.
     * The default is the policy AWS recommends, which accepts TLS 1.2 and
     * 1.3 only. Plain HTTP listeners reject an SSL policy, so the package
     * leaves them untouched.
     *
     * @default `"ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09"`
     *
     * @example
     * ```js
     * web: {
     *   loadBalancer: {
     *     sslPolicy: 'ELBSecurityPolicy-TLS13-1-2-2021-06',
     *   },
     * }
     * ```
     */
    sslPolicy?: Input<string>;

    /**
     * Only accept traffic to the load balancer from these CIDR blocks, for
     * example the edge ranges of the CDN or WAF in front of it, so nobody can
     * go around it by calling the load balancer address directly.
     *
     * By default the load balancer accepts traffic from everywhere, but only
     * on the ports it listens on (SST opens every port and protocol).
     *
     * Pass a list (IPv4 and IPv6 blocks are told apart for you), or an
     * object with `v4`, `v6`, and `ports`.
     *
     * @default `["0.0.0.0/0"]`
     *
     * @example
     * ```js
     * web: {
     *   loadBalancer: {
     *     ingressCidrs: ['173.245.48.0/20', '103.21.244.0/22', '2400:cb00::/32'],
     *   },
     * }
     * ```
     *
     * @example
     * ```js
     * web: {
     *   loadBalancer: {
     *     ingressCidrs: {
     *       v4: ['173.245.48.0/20', '103.21.244.0/22'],
     *       v6: ['2400:cb00::/32'],
     *     },
     *   },
     * }
     * ```
     */
    ingressCidrs?: Input<string[]> | LaravelIngressCidrsArgs;

    /**
     * Ship the load balancer access logs to an S3 bucket. Set to `true` to
     * let the package create the bucket, or pass an object to choose the
     * bucket, prefix, and retention.
     *
     * Not the same as `web.accessLogs`, which is about the nginx logs the
     * container sends to CloudWatch. Enabling this on `web` disables nginx
     * access logs by default; set `web.accessLogs: true` to keep both.
     *
     * Off by default, since it creates a bucket and adds storage cost to
     * every stage.
     *
     * @default `false`
     *
     * @example
     * ```js
     * web: {
     *   loadBalancer: {
     *     accessLogs: true,
     *   },
     * }
     * ```
     *
     * @example
     * ```js
     * web: {
     *   loadBalancer: {
     *     accessLogs: {
     *       prefix: 'alb',
     *       retentionDays: 365,
     *     },
     *   },
     * }
     * ```
     */
    accessLogs?: boolean | LaravelLoadBalancerAccessLogsArgs;
}

export interface LaravelServiceArgs {
    /**
     * Simple container size. Maps to a valid Fargate cpu/memory pair:
     * `small` (0.5 vCPU / 1 GB), `medium` (1 vCPU / 2 GB),
     * `large` (2 vCPU / 4 GB). Setting `cpu` or `memory` directly wins
     * over `size`.
     */
    size?: ServiceSize;
    cpu?: ServiceArgs['cpu'];
    memory?: ServiceArgs['memory'];
    scaling?: ServiceArgs['scaling'];
    permissions?: ServiceArgs['permissions'];

    /**
     * Options for the load balancer in front of the service: `sslPolicy`,
     * `ingressCidrs`, and `accessLogs`. It needs a load balancer, so it
     * applies to `web`, `reverb`, and workers with `advanced.loadBalancer`.
     *
     * The load balancer is hardened by default, so you only need this to
     * go further (an IP allowlist, access logs) or to pick another policy.
     *
     * The SST load balancer config (`rules`, `domain`, `health`, ...) does
     * not go here. Set `advanced.loadBalancer` for that.
     *
     * @example
     * ```js
     * web: {
     *   loadBalancer: {
     *     ingressCidrs: ['173.245.48.0/20', '2400:cb00::/32'],
     *     accessLogs: true,
     *   },
     * }
     * ```
     */
    loadBalancer?: LaravelLoadBalancerArgs;

    /**
     * Escape hatch for SST experts. Values here are passed straight to the
     * underlying `sst.aws.Service`. Prefer the simple options above — use
     * `advanced` only when you know what the SST Service does with the value.
     *
     * @example
     * ```js
     * web: {
     *   advanced: {
     *     architecture: 'arm64',
     *   },
     * }
     * ```
     */
    advanced?: LaravelAdvancedArgs;

    /** @deprecated Set `advanced.architecture` instead. */
    architecture?: ServiceArgs['architecture'];
    /** @deprecated Set `advanced.storage` instead. */
    storage?: ServiceArgs['storage'];
    /** @deprecated Set `advanced.logging` instead. */
    logging?: ServiceArgs['logging'];
    /**
     * @deprecated Set `advanced.health` instead. Note this is the
     * container-level check — different from `web.healthCheck`, which is
     * the load balancer URL check.
     */
    health?: ServiceArgs['health'];
    /** @deprecated Set `advanced.executionRole` instead. */
    executionRole?: ServiceArgs['executionRole'];

    /**
     * Transform the underlying ECS Service resources.
     *
     * `image` and `taskDefinition` are managed internally and cannot be
     * overridden here — they carry the env-file dependency wiring and the
     * `initProcessEnabled: false` setting required by this package.
     *
     * For the load balancer, reach for the `loadBalancer` options first.
     * A transform for the same resource runs after them, so it still has
     * the last word.
     *
     * Prefer `advanced.transform`. This top-level alias still works for
     * existing projects.
     *
     * @example
     * ```js
     * web: {
     *   advanced: {
     *     transform: {
     *       loadBalancer: (lbArgs) => {
     *         lbArgs.idleTimeout = 120;
     *       },
     *     },
     *   },
     * }
     * ```
     */
    transform?: Omit<
        NonNullable<ServiceArgs['transform']>,
        'image' | 'taskDefinition'
    >;
}

/**
 * A resource linked into the Laravel containers, with optional extra
 * environment variables.
 */
export interface LaravelLinkObject {
    resource: any;
    /**
     * Preferred. Receives the linked resource and returns extra environment
     * variables. Merged over the auto-injected defaults for that resource.
     *
     * @example
     * ```js
     * link: [
     *   {
     *     resource: database,
     *     envFrom: (db) => ({
     *       CUSTOM_DB_HOST: db.host,
     *     }),
     *   },
     * ],
     * ```
     */
    envFrom?: EnvCallback;
    /**
     * @deprecated Use `envFrom` instead. Kept working for existing projects.
     */
    environment?: EnvCallback;
}

export type LaravelLink = any | LaravelLinkObject;

/**
 * Shorthand for the load balancer health check applied to the default forward
 * port. Mirrors the inner shape of SST's `loadBalancer.health` entry, minus the
 * per-port keying which the package fills in for you.
 *
 * Not used when `advanced.loadBalancer` is provided — in that case configure
 * its `health` directly.
 */
export interface LaravelHealthCheck {
    /**
     * The URL path the load balancer pings for health checks.
     * @default `"/"`
     */
    path?: Input<string>;
    /**
     * Time between health check requests. Between `5 seconds` and `300 seconds`.
     * @default `"30 seconds"`
     */
    interval?: Input<`${number} ${'second' | 'seconds' | 'minute' | 'minutes'}`>;
    /**
     * Per-request timeout. Between `2 seconds` and `120 seconds`.
     * @default `"5 seconds"`
     */
    timeout?: Input<`${number} ${'second' | 'seconds' | 'minute' | 'minutes'}`>;
    /**
     * Consecutive successes required to mark a target healthy. Between 2 and 10.
     * @default `5`
     */
    healthyThreshold?: Input<number>;
    /**
     * Consecutive failures required to mark a target unhealthy. Between 2 and 10.
     * @default `2`
     */
    unhealthyThreshold?: Input<number>;
    /**
     * HTTP response codes treated as successful (e.g. `"200"`, `"200-299"`).
     * @default `"200"`
     */
    successCodes?: Input<string>;
}

/**
 * A queue worker: `true` works the app's default connection and queue.
 */
export interface LaravelQueueWorkerArgs {
    /**
     * The queue connection, such as `sqs`, `redis`, or `database`.
     *
     * @default the app's `QUEUE_CONNECTION`
     */
    connection?: string;

    /**
     * The queues to work, in priority order.
     *
     * @default the connection's default queue
     * @example
     * ```js
     * queue: { queues: ['high', 'default'] }
     * ```
     */
    queues?: string[];

    /**
     * Jobs one worker runs at once. Laravel Rust and Laravel Go only
     * (`type: "rust"` or `"go"`): their worker runs jobs concurrently in one
     * process, which suits jobs that wait on the network or a database.
     *
     * @default `1`
     */
    concurrency?: number;
}

/**
 * How a Laravel Rust app (`type: "rust"`) is built.
 */
export interface LaravelRustArgs {
    /**
     * The tag of the official `rust` image the app is compiled with. Laravel
     * Rust 0.1 needs 1.99 or later.
     *
     * @default `"1.100"`
     */
    version?: Input<string>;

    /**
     * The app's binary. By default, the one `cargo run` runs: the package's
     * `default-run`, or else its `name` in `Cargo.toml`. Set it for a
     * workspace, or a package with several binaries.
     *
     * @example
     * ```js
     * rust: { binary: 'example-app' }
     * ```
     */
    binary?: Input<string>;

    /**
     * The tag of the official `node` image the frontend is built with.
     *
     * @default `"24"`
     */
    node?: Input<string>;

    /**
     * The command that builds the frontend into `public/build`, or `false`
     * for an app without one. By default, `npm ci && npm run build` when
     * `package.json` has a `build` script, and nothing otherwise. The build
     * gets the app's `VITE_*` variables, which end up in the JavaScript, so
     * they must never hold a secret.
     *
     * @example
     * ```js
     * rust: { assets: 'npm ci && npm run build:ssr' }
     * ```
     */
    assets?: Input<string | false>;
}

/**
 * How a Laravel Go app (`type: "go"`) is built.
 */
export interface LaravelGoArgs {
    /**
     * The tag of the official `golang` image the app is compiled with.
     * Laravel Go 0.1 needs 1.27 or later.
     *
     * @default `"1.27"`
     */
    version?: Input<string>;

    /**
     * The tag of the official `node` image the frontend is built with.
     *
     * @default `"24"`
     */
    node?: Input<string>;

    /**
     * The command that builds the frontend into `public/build`, or `false`
     * for an app without one. By default, `npm ci && npm run build` when
     * `package.json` has a `build` script, and nothing otherwise. The build
     * gets the app's `VITE_*` variables, which end up in the JavaScript, so
     * they must never hold a secret.
     *
     * @example
     * ```js
     * go: { assets: 'npm ci && npm run build' }
     * ```
     */
    assets?: Input<string | false>;
}

/**
 * Background processes supervised by s6-overlay inside the container.
 *
 * On `workers[]`, these run as the container's main workload; if Horizon or
 * the scheduler dies, the container stops with its exit code and ECS
 * replaces it. Custom tasks are restarted in place.
 *
 * On `web`, these run alongside nginx/php-fpm. A crashed process is restarted
 * in place by s6 so HTTP traffic is never interrupted. Note that when the web
 * service scales beyond one container, every replica runs these processes —
 * Horizon tolerates this (shared queue), but scheduled jobs should use
 * `onOneServer()` backed by a shared cache store.
 */
export interface LaravelBackgroundTasksArgs {
    /**
     * Run Laravel Horizon (`php artisan horizon`). PHP apps only.
     */
    horizon?: Input<boolean>;

    /**
     * Run a queue worker: `php artisan queue:work`, or `app queue:work` in
     * a Laravel Rust or Laravel Go app. On `workers[]`, the container stops
     * when it exits, so ECS replaces it. When the container is stopped, the
     * worker finishes the jobs it runs first: a Laravel Rust or Laravel Go
     * worker container gets 120 seconds (Fargate's longest), and s6 kills
     * its processes after 110.
     *
     * @example
     * ```js
     * workers: [{ name: 'queue', queue: { connection: 'sqs', queues: ['high', 'default'] } }]
     * ```
     */
    queue?: boolean | LaravelQueueWorkerArgs;

    /**
     * Run the Laravel scheduler: `php artisan schedule:run` at the start of
     * every minute, like `schedule:work`, but with the output and errors of
     * the tasks apart, so the JSON log lines of a task stay whole. In a
     * Laravel Rust or Laravel Go app, `app schedule:work`, which runs the
     * due tasks every minute and waits for the runs in progress when the
     * container stops.
     */
    scheduler?: Input<boolean>;

    /**
     * Custom long-running commands, keyed by task name.
     *
     * `dependencies` lists services that must start first: other tasks of
     * the same container, `base` (s6-overlay's setup, which every task
     * depends on anyway), and on `web`, `nginx` and `php-fpm`.
     *
     * @example
     * ```js
     * tasks: {
     *   pulse: {
     *     command: 'php artisan pulse:work',
     *   },
     * }
     * ```
     */
    tasks?: Input<{
        [key: string]: Input<{
            command: Input<string>;
            dependencies?: Input<string[]>;
        }>;
    }>;
}

export interface LaravelWebArgs
    extends LaravelServiceArgs,
        LaravelBackgroundTasksArgs {
    /**
     * Custom domain for the web layer. (if you don't provide a domain name, you will be able to use the load balancer domain for testing (http only))
     */
    domain?: LaravelDomain;

    /**
     * Load balancer health check for the web service. The package wires this
     * to the default forward port (`8080/http`), so you only specify the
     * check itself — not the per-port key.
     *
     * Distinct from {@link LaravelServiceArgs.health}, which is the ECS
     * container-level health check.
     *
     * Ignored when `advanced.loadBalancer` is set — configure its `health`
     * yourself in that case.
     *
     * @example
     * ```js
     * web: {
     *   healthCheck: { path: '/up' },
     * }
     * ```
     */
    healthCheck?: Input<LaravelHealthCheck>;

    /**
     * When a `domain` is configured, redirect HTTP (port 80) traffic to the
     * HTTPS (port 443) listener instead of forwarding it straight to the
     * application. Set to `false` to keep forwarding HTTP traffic to the app.
     *
     * Has no effect when no `domain` is set (there is no HTTPS listener to
     * redirect to) or when `advanced.loadBalancer` is provided (configure
     * its `rules` yourself in that case).
     *
     * @default `true`
     *
     * @example
     * ```js
     * web: {
     *   domain: 'example.com',
     *   httpsRedirect: false,
     * }
     * ```
     */
    httpsRedirect?: boolean;

    /**
     * Stream the nginx access logs from the web container to CloudWatch.
     *
     * The web container runs nginx (`serversideup/php:*-fpm-nginx`), which logs
     * every request — including the load balancer health-check pings — to
     * stdout. Set this to `false` to silence those access logs (it points the
     * serversideup `NGINX_ACCESS_LOG` variable at `/dev/null`). Error logs and
     * the Laravel application logs are unaffected.
     *
     * Defaults to `false` when `web.loadBalancer.accessLogs` is enabled,
     * `true` otherwise. Set this explicitly to keep or silence nginx access
     * logs regardless of the load balancer setting. An access-log config with
     * `enabled: false` does not disable nginx access logs.
     *
     * Only the web container runs nginx, so this has no effect on workers or
     * the Reverb service.
     *
     * @default `false` when load balancer access logs are enabled, `true` otherwise
     *
     * @example
     * ```js
     * web: {
     *   accessLogs: false,
     * }
     * ```
     */
    accessLogs?: boolean;
}

export interface LaravelReverbArgs extends LaravelServiceArgs {
    /**
     * Custom domain for the Reverb service. When provided, Reverb requests are routed over HTTPS to the Reverb server running on port 8080 by default.
     */
    domain?: LaravelDomain;

    /**
     * Host the Reverb server listens on inside the container.
     *
     * @default `0.0.0.0`
     */
    host?: string;

    /**
     * Port the Reverb server listens on inside the container.
     *
     * @default `8080`
     */
    port?: number;

    /**
     * Command used to start Reverb.
     *
     * @default `php artisan reverb:start`
     */
    command?: string;
}

export interface LaravelWorkerConfig
    extends LaravelServiceArgs,
        LaravelBackgroundTasksArgs {
    name?: Input<string>;
}

export interface LaravelArgs extends ClusterArgs {
    /**
     * What the app is written in: `php` for Laravel, `rust` for
     * [Laravel Rust](https://laravel.com/rust), or `go` for
     * [Laravel Go](https://laravel.com/go) (both experimental). A Laravel
     * Rust or Laravel Go app is built from its source in the image (`cargo
     * build --release` or `go build`, and the frontend build), and runs its
     * binary as the web server, queue worker, and scheduler. See
     * `config.rust` and `config.go`. A plain string, not an `Input`.
     *
     * @default `"php"`
     */
    type?: 'php' | 'rust' | 'go';

    // dev?: false | DevArgs["dev"];
    path?: Input<string>;
    link?: LaravelLink[];

    permissions?: Array<{
        actions: string[];
        resources: string[];
    }>;

    /**
     * If enabled, a container will be created to handle HTTP traffic.
     */
    web?: LaravelWebArgs;

    /**
     * Multiple workers settings.
     */
    workers?: LaravelWorkerConfig[];

    /**
     * If enabled, a public worker-style container will be created to run Laravel Reverb.
     */
    reverb?: boolean | LaravelReverbArgs;

    /**
     * Record the cluster's ECS events in CloudWatch Logs: every task that
     * stops (services' and standalone tasks', such as task runners), with its
     * stop code, reason, and exit codes, plus deployments and service
     * actions. ECS lists stopped tasks for about an hour only; with this,
     * `sst-laravel status --since 24h` reports restarts and crashes over the
     * whole window. Creates a small Lambda function, two EventBridge rules,
     * and a log group (`/sst/cluster/<cluster>/sst-laravel/ecs-events`, kept
     * 30 days). It runs once per event, which costs next to nothing.
     *
     * @default `true`
     */
    ecsEvents?: boolean;

    /**
     * Config settings.
     */
    config?: {
        /**
         * PHP version.
         * Available versions: 8.1, 8.2, 8.3, 8.4, 8.5
         *
         * @default `8.4`
         */
        php?: Input<number>;

        /**
         * Additional PHP extensions for every web, worker, and Reverb image.
         * Keeps the base image's extensions and the package's gd and intl.
         * Use extension names, such as imagick or pdo_pgsql, one per entry.
         * Installed with ServerSideUp's install-php-extensions before buildCommands.
         *
         * @default `[]`
         */
        phpExtensions?: Input<string[]>;

        /**
         * Shell commands to customize every web, worker, and Reverb image.
         * Runs as root after PHP extensions are installed, before application
         * files and the generated environment are copied. Each entry runs in
         * its own /bin/sh -c, in order; a nonzero exit stops the build. Use &&
         * within an entry to stop if an intermediate command fails.
         *
         * Supply commands without the RUN prefix. Dockerfile instructions
         * (COPY, ENV, etc.) and RUN flags are not supported. Commands share one
         * cached Docker layer; use absolute paths for files you create. Do not
         * put secrets in commands: build arguments can appear in image metadata
         * and build logs. Containers still run as www-data.
         *
         * @default `[]`
         * @example
         * ```js
         * buildCommands: [
         *   'apt-get update && apt-get install -y --no-install-recommends poppler-utils && rm -rf /var/lib/apt/lists/*',
         * ],
         * ```
         */
        buildCommands?: Input<string[]>;

        /**
         * PHP Opcache should be enabled?
         *
         * @default `true`
         */
        opcache?: Input<boolean>;

        /**
         * How a Laravel Rust app (`type: "rust"`) is built: the Rust and
         * Node.js versions, the binary, and the frontend build.
         */
        rust?: LaravelRustArgs;

        /**
         * How a Laravel Go app (`type: "go"`) is built: the Go and Node.js
         * versions, and the frontend build.
         */
        go?: LaravelGoArgs;

        /**
         * How Laravel's `stderr` log channel writes to CloudWatch, through
         * `LOG_STDERR_FORMATTER`, unless the environment sets it. In a
         * Laravel Rust or Laravel Go app, through `LOG_FORMAT` (`json`, or
         * the framework's default text).
         *
         * - `json`: one JSON line per entry, with Monolog's JSON formatter,
         *   so each entry is one CloudWatch event, and Logs Insights can
         *   group them (`sst-laravel logs:errors`). The formatter leaves
         *   the stack trace out.
         * - `text`: Laravel's default lines; a stack trace arrives as one
         *   CloudWatch event per line.
         *
         * @default `"json"`
         */
        logFormat?: 'json' | 'text';

        environment?: {
            /**
             * Use this option if you want to import an .env file during build. By default, SST Laravel won't use your .env file since that might be the wrong file when deploying from your local machine.
             *
             * @example
             * ```js
             * # Use use a fila named .env.$stage as your .env file
             * environment: {
             *   file: `.env.${$app.stage}`,
             * }
             * OR
             * environment: {
             *   file: `.env`,
             * }
             * ```
             */
            file?: Input<string>;

            /**
             * Set this to false in case you don't want to auto inject environment variables from your linked resources.
             *
             * @default `true`
             */
            autoInject?: Input<boolean>;

            /**
             * Custom environment variables that will be automatically injected into your application.
             *
             * @example
             * ```js
             * environment: {
             *   vars: {
             *     SESSION_DRIVER: 'redis',
             *     QUEUE_CONNECTION: 'redis',
             *   }
             * }
             * ```
             */
            vars?: FunctionArgs['environment'];

            /**
             * Use a `RemoteEnvVault` component to manage environment variables in AWS Secrets Manager.
             * When provided, secrets will be fetched from AWS Secrets Manager at build time.
             *
             * @example
             * ```js
             * const env = new RemoteEnvVault("Env");
             *
             * new LaravelService("Laravel", {
             *   config: {
             *     environment: {
             *       secrets: env,
             *     },
             *   },
             * });
             * ```
             */
            secrets?: RemoteEnvVault;

            /**
             * Where the containers get the variables of `file` or `secrets` from.
             *
             * By default the package uploads them to a private S3 bucket, and
             * ECS sets them when a container starts, so no secret is stored in
             * the container image. Only the services can read the bucket. The
             * container also writes them to the app's `.env` when it starts.
             *
             * Set to `true` to copy the `.env` into the image instead, the way
             * versions before 0.7.4 did. Anyone who can pull the image can read
             * it. This option will be removed in a future version.
             *
             * @default `false`
             */
            inImage?: boolean;

            /**
             * Encrypt the environment with a customer-managed KMS key that only
             * the services can decrypt, so even a principal with access to the
             * bucket can't read it. Costs about $1 a month per key, and every
             * decryption is logged in CloudTrail.
             *
             * Not used with `inImage`.
             *
             * @default `false`
             */
            kms?: boolean;
        };

        /**
         * Custom deployment configurations.
         */
        deployment?: {
            // migrate?: Input<boolean>;
            // optimize?: Input<boolean>;
            script?: Input<string>;
        };
    };
}

export class LaravelService extends Component {
    private readonly _nodes: LaravelServiceNodes;
    private readonly _messages: string[] = [];

    constructor(
        name: string,
        args: LaravelArgs,
        opts: ComponentResourceOptions = {},
    ) {
        super(__pulumiType, name, args, opts);

        const sitePath = args.path ?? '.';
        const absSitePath = path.resolve(sitePath.toString());
        const packagePath = getPackagePath();
        // SST sets __dirname to the .sst/platform directory. Each component
        // gets its own folder, so two of them don't overwrite each other.
        const buildPath = path.resolve(__dirname, '../laravel', name);
        const deployPath = path.resolve(buildPath, 'deploy');
        const workerConfPath = path.resolve(buildPath, 'conf');
        const runtime = resolveRuntime(args.type);
        // Laravel Rust or Laravel Go: one binary, built in the image.
        const binary = isBinaryRuntime(runtime);
        const reverb = resolveReverbArgs(args.reverb, runtime);

        // Checks the options before anything is created or written.
        const plans = planServices(name, args, { sitePath, buildPath, reverb });

        // A plain APP_URL in vars that can't work fails here too, before any
        // build file or resource, where the task definitions would get it;
        // an Output is checked in the task definition.
        const varsAppUrl = (args.config?.environment?.vars as Record<string, unknown> | undefined)?.APP_URL;
        if (binary && args.web && args.config?.environment?.autoInject !== false && !$dev && typeof varsAppUrl === 'string') {
            updateContainerDefinitions('[]', { appUrl: { varsAppUrl }, framework: frameworkName(runtime) });
        }

        fs.mkdirSync(deployPath, { recursive: true });

        const environment = args.config?.environment;
        const reverbEnvironment = buildReverbEnvironment(reverb);
        const logFormatter = binary ? undefined : stderrLogFormatter(args.config?.logFormat);
        const logFormat = binary ? rustLogFormat(args.config?.logFormat) : undefined;
        // With an env file, the formatter goes in it, where the file's own
        // value wins; ECS would let a container variable win over the file.
        const hasEnvironmentFile = Boolean(environment?.file || environment?.secrets);
        // A Laravel Rust or Go app gets its linked resources' variables
        // through the uploaded environment even without a file of its own.
        const linkedOnly = binary && !hasEnvironmentFile && environment?.autoInject !== false && (args.link?.length ?? 0) > 0;
        const injectedEnvironment = environment?.autoInject !== false
            ? {
                  ...reverbEnvironment,
                  ...(logFormatter && !hasEnvironmentFile ? { LOG_STDERR_FORMATTER: logFormatter } : {}),
                  ...(logFormat && !hasEnvironmentFile && !linkedOnly ? { LOG_FORMAT: logFormat } : {}),
              }
            : {};
        // The environment goes to S3 for ECS, unless there is none, nothing
        // runs it, or the app keeps it in the image (`sst dev` runs no containers).
        const environmentStorage =
            (hasEnvironmentFile || linkedOnly) && plans.length > 0 && !environment?.inImage && !$dev
                ? createEnvStorage(this, name, {
                      kms: environment?.kms,
                      secretPrefix: `/${$app.name}/${$app.stage}/sst-laravel/${name}/multiline-env`,
                  })
                : undefined;

        const environmentFile = prepareEnvironmentFile({
            parent: this,
            name,
            envFilePath: path.resolve(deployPath, '.env'),
            absSitePath,
            environment,
            links: args.link,
            variables: reverbEnvironment,
            // A Laravel Rust or Go app gets the web service's own URL in its
            // task definition instead (see rustTaskDefinition), which knows
            // the domain of advanced.loadBalancer too.
            appUrl: binary ? undefined : getAppUrl(args.web?.domain),
            logFormatter,
            messages: this._messages,
            storage: environmentStorage,
            runtimeEnvironment: buildContainerEnvironment(injectedEnvironment, environment?.vars, {}),
            ...(isBinaryRuntime(runtime) ? { runtime, logFormat, withoutSource: linkedOnly, region: pulumiAws.getRegionOutput({}, { parent: this }).region } : {}),
        });

        if (binary && !hasEnvironmentFile && plans.length > 0) {
            this._messages.push(`This ${frameworkName(runtime)} app has no config.environment.file or secrets: set APP_KEY and the other variables it needs in one of them, or the app refuses to start without the ones it requires.`);
        }

        stageEnvironmentScript(deployPath, runtime);
        stageDeploymentScript(
            absSitePath,
            args.config?.deployment?.script as string | undefined,
            deployPath,
        );

        if (plans.some((plan) => plan.image !== 'web')) {
            stageWorkerConf(packagePath, workerConfPath);
        }

        const network = resolveClusterNetwork(args.vpc);
        const cluster = new sst.aws.Cluster(
            `${name}-Cluster`,
            {
                vpc: network.vpc,
                forceUpgrade: args.forceUpgrade,
                transform: args.transform,
            },
            { parent: this, aliases: CREATED_WITHOUT_PARENT },
        );

        this._nodes = { cluster, workers: {} };

        if (args.ecsEvents !== false && !$dev) {
            createEcsEventRecorder(this, name, cluster.nodes.cluster);
        }

        const shared: SharedServiceArgs = {
            cluster,
            network,
            links: linkResources(args.link),
            permissions: args.permissions,
            sitePath,
            absSitePath,
            packagePath,
            deployPath,
            workerConfPath,
            php: args.config?.php,
            opcache: args.config?.opcache,
            phpExtensions: args.config?.phpExtensions,
            buildCommands: args.config?.buildCommands,
            injectedEnvironment,
            vars: environment?.vars,
            environmentFile,
            environmentStorage,
            runtime,
        };

        // The `APP_URL` a Laravel Rust or Go app gets when its environment
        // has no usable one: the web service's URL, known once the service is.
        const appUrlTarget = binary && args.web && environment?.autoInject !== false && !$dev
            ? deferredOutput<string | undefined>()
            : undefined;


        if (binary) {
            shared.build = runtime === 'go' ? args.config?.go : args.config?.rust;
            shared.environmentSource = environmentSourceInContext(absSitePath, environment?.file);
            shared.appUrlTarget = appUrlTarget?.[0];
            // What `VITE_*` variables the frontend gets: the uploaded ones,
            // and over them the containers' own, as on ECS.
            shared.viteEnvironment = all([
                environmentFile?.resource.publicVariables ?? {},
                buildContainerEnvironment(injectedEnvironment, environment?.vars, {}),
            ]).apply(([uploaded, container]) => serializeViteEnvironment({ ...(uploaded ?? {}), ...container }));
        }

        const services = plans.map((plan) => {
            const service = this.createService(plan, shared);

            if (plan.kind === 'worker') {
                this._nodes.workers[plan.workerName!] = service;
            } else {
                this._nodes[plan.kind] = service;
            }

            return service;
        });

        if (appUrlTarget) {
            let url: Output<string | undefined>;

            try {
                url = output(this._nodes.web!.url);
            } catch {
                // A web service without a public load balancer has no URL.
                url = output(undefined);
            }

            appUrlTarget[1](url);
        }

        // ECS reads the environment with each service's execution role.
        environmentStorage?.grantReaders(plans.map((plan, index) => ({
            serviceName: plan.resourceName,
            executionRole: services[index].nodes.executionRole!,
            ownRole: plan.serviceArgs.executionRole !== undefined,
        })));

        this.registerOutputs({ _hint: this.messages });
    }

    private createService(
        plan: ServicePlan,
        shared: SharedServiceArgs,
    ): sst.aws.Service {
        writeS6TaskFiles(plan.tasks, plan.buildPath);

        const image = buildImage({
            role: plan.image,
            ...(plan.image === 'rust' || plan.image === 'go'
                ? {
                      build: {
                          version: shared.build?.version,
                          node: shared.build?.node,
                          binary: (shared.build as LaravelRustArgs | undefined)?.binary,
                          assets: shared.build?.assets,
                          viteEnvironment: shared.viteEnvironment,
                          environmentSource: shared.environmentSource,
                          containerType: plan.containerType ?? 'web',
                      },
                  }
                : {}),
            sitePath: shared.sitePath,
            absSitePath: shared.absSitePath,
            packagePath: shared.packagePath,
            php: shared.php,
            opcache: shared.opcache,
            phpExtensions: shared.phpExtensions,
            buildCommands: shared.buildCommands,
            servicesPath: plan.buildPath,
            deployPath: shared.deployPath,
            confPath:
                plan.image !== 'web' ? shared.workerConfPath : undefined,
        });

        const dockerIgnoreMessage = ensureDockerIgnore(
            image.context.toString(),
            image.dockerfile,
            shared.runtime,
        );

        // Every service shares the ignore file: say it once.
        if (dockerIgnoreMessage && !this._messages.includes(dockerIgnoreMessage)) {
            this._messages.push(dockerIgnoreMessage);
        }

        const transform = composeTransforms(
            buildLoadBalancerHardening(
                this,
                plan.label,
                plan.resourceName,
                plan.loadBalancerOptions,
                plan.loadBalancer,
            ),
            plan.transform,
        );

        return new sst.aws.Service(
            plan.resourceName,
            {
                cluster: shared.cluster,
                link: shared.links,
                permissions: shared.permissions,
                ...plan.serviceArgs,
                image,
                environment: buildContainerEnvironment(
                    shared.injectedEnvironment,
                    shared.vars,
                    withServiceName(plan.environment, plan.workerName ?? plan.kind),
                ),
                ...(shared.environmentFile?.objectArn
                    ? {
                          environmentFiles: [shared.environmentFile.objectArn],
                          ssm: shared.environmentFile.resource.ssm as Output<Record<string, string>>,
                      }
                    : {}),
                scaling: plan.scaling,
                loadBalancer: plan.loadBalancer as ServiceArgs['loadBalancer'],
                dev: {
                    command: plan.devCommand,
                    ...(plan.devDirectory !== undefined ? { directory: plan.devDirectory } : {}),
                },
                transform: {
                    ...transform,
                    // Containers start once they can read their environment.
                    // Only the ECS service waits for the upload: the upload
                    // waits for the bucket policy, which names the execution
                    // role the service creates.
                    service: withDependencies(
                        shared.environmentStorage && shared.environmentFile
                            ? [
                                  shared.environmentFile.resource,
                                  ...shared.environmentStorage.readyFor(
                                      plan.resourceName,
                                      plan.serviceArgs.executionRole !== undefined,
                                  ),
                              ]
                            : [],
                        withContainerNetwork(shared.network, transform.service),
                    ) as ServiceResourceTransform,
                    ...(shared.environmentStorage
                        ? {
                              executionRole: composeTransform(
                                  shared.environmentStorage.executionRoleTransform,
                                  transform.executionRole,
                              ),
                          }
                        : {}),
                    // The images copy the .env, unless ECS sets the variables.
                    image: managedImageTransform(
                        shared.environmentStorage ? undefined : shared.environmentFile?.resource,
                        transform.image,
                    ),
                    taskDefinition: plan.image === 'rust' || plan.image === 'go'
                        ? composeTransform(disableInitProcess, rustTaskDefinition({
                              framework: frameworkName(shared.runtime),
                              stopTimeout: plan.stopTimeout,
                              appUrl: shared.appUrlTarget
                                  ? {
                                        target: shared.appUrlTarget,
                                        environmentStatus: shared.environmentFile?.resource.appUrlStatus,
                                        vars: shared.vars as Input<Record<string, Input<string>> | undefined>,
                                        warn: plan.kind === 'web',
                                    }
                                  : undefined,
                          }))
                        : disableInitProcess,
                },
            },
            {
                parent: this,
                aliases: CREATED_WITHOUT_PARENT,
                dependsOn: shared.environmentFile && !shared.environmentStorage
                    ? [shared.environmentFile.resource]
                    : [],
            },
        );
    }

    /**
     * The URL of the web service.
     *
     * If `web.domain` is set, this is the URL with the custom domain.
     * Otherwise, it's the auto-generated load balancer URL.
     * `undefined` when no `web` service is configured.
     */
    public get url() {
        return this._nodes.web?.url;
    }

    /**
     * The URL of the Reverb service.
     *
     * If `reverb.domain` is set, this is the URL with the custom domain.
     * Otherwise, it's the auto-generated load balancer URL.
     * `undefined` when no `reverb` service is configured.
     */
    public get reverbUrl() {
        return this._nodes.reverb?.url;
    }

    /**
     * Return this in `sst.config.ts` outputs as `deployment: app.deployment`.
     * The CLI verifies these exact services and task definitions, including
     * their ECR images. External tasks can opt in by adding their task
     * definition ARNs to `taskDefinitions` in the returned object.
     */
    public get deployment(): LaravelDeployment {
        return {
            version: 1 as const,
            app: $app.name,
            stage: $app.stage,
            services: $dev ? [] : [this._nodes.web, ...Object.values(this._nodes.workers), this._nodes.reverb]
                .filter((service): service is sst.aws.Service => service !== undefined)
                .map((service) => ({
                    cluster: this._nodes.cluster.nodes.cluster.arn,
                    service: service.nodes.service.arn,
                    taskDefinition: service.nodes.taskDefinition.arn,
                })),
            taskDefinitions: [] as Input<string>[],
        };
    }

    /**
     * The underlying resources: the ECS cluster and the `sst.aws.Service`
     * of web, Reverb, and each worker (by worker name). Use them to add
     * alarms, permissions, or outputs of your own.
     *
     * @example
     * ```js
     * const app = new LaravelService('MyLaravelApp', { ... });
     *
     * return {
     *   cluster: app.nodes.cluster.nodes.cluster.name,
     *   queue: app.nodes.workers.queue.service,
     * };
     * ```
     */
    public get nodes(): LaravelServiceNodes {
        return this._nodes;
    }

    /**
     * The messages from the service.
     *
     * This is useful for debugging and troubleshooting.
     */
    public get messages() {
        return this._messages;
    }
}

const __pulumiType = 'sst:aws:LaravelService';
// @ts-expect-error
LaravelService.__pulumiType = __pulumiType;
