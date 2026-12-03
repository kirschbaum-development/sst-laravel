# SST Laravel Documentation

SST Laravel deploys a Laravel application to AWS Fargate with [SST](https://sst.dev). You describe the application in `sst.config.ts` with the `LaravelService` component: a web service, optional workers and Reverb, the environment, and the AWS resources it links to. SST Laravel builds the Docker images and deploys them to your own AWS account.

## Start here

If you are new to the package, read the pages in this order:

1. [Getting Started](getting-started.md) installs the package, creates `sst.config.ts`, and deploys a `dev` stage for a PHP Laravel app. (Deploying **Laravel Rust** or **Laravel Go**? Start with [Laravel Rust](rust.md) or [Laravel Go](go.md) instead.)
2. [Environment Variables](environment-variables.md) shows how the containers get their `.env`.
3. [Linking Resources](linking-resources.md) connects a database, Redis, or a bucket.

Everything else can be read as you need it.

## Pages

### Start here

| Page | What it covers |
| --- | --- |
| [Overview](overview.md) | What gets deployed, runtime comparison, quick start, requirements, and roadmap. |
| [Onboard your agent](overview.md#onboard-your-agent) | Set up your coding agent with the SST Laravel skill and deployment instructions. |
| [Why SST Laravel](why-sst-laravel.md) | What SST is, and what the setup gives you: infrastructure as code, auto-scaling, linked AWS resources, and security. |
| [Getting Started](getting-started.md) | Requirements, installation, the generated `sst.config.ts`, the first deploy, and checking it (PHP). |

### Experimental runtimes

| Page | What it covers |
| --- | --- |
| [Laravel Rust](rust.md) | Experimental: deploy a [Laravel Rust](https://laravel.com/rust) app with `type: "rust"` — quick start, app setup, workers, linked resources, and image builds. |
| [Laravel Go](go.md) | Experimental: deploy a [Laravel Go](https://laravel.com/go) app with `type: "go"` — quick start, app setup, workers, linked resources, and image builds. |

### Services & configuration

| Page | What it covers |
| --- | --- |
| [Web](web.md) | The HTTP service: domain, container size, scaling, health check, HTTPS redirect, and access logs. |
| [Workers](workers.md) | Queue workers, Horizon, the scheduler, and custom commands in worker containers or in the web container. |
| [Reverb](reverb.md) | A dedicated Laravel Reverb service for WebSockets, with its own domain. |
| [Load Balancer](load-balancer.md) | The secure defaults of the load balancer, the IP allowlist, and access logs in S3. |
| [Environment Variables](environment-variables.md) | Environment files, SST secrets, `RemoteEnvVault` (AWS Secrets Manager), and the variables SST Laravel adds. |
| [Environment File Sources](environment-file-sources.md) | Fetch the environment file from S3, 1Password, or a GitHub Actions secret before each deploy, on your machine and in CI. |
| [Linking Resources](linking-resources.md) | Linked databases, Redis, and buckets, PlanetScale, custom variable names, and IAM permissions. |

### Operations & reference

| Page | What it covers |
| --- | --- |
| [Deploying](deploying.md) | The `deploy` command, readiness and status checks, PHP settings, image customization, the deployment script, and GitHub Actions. |
| [Monitoring](monitoring.md) | Read-only checks for scripts and scheduled agents: the health of a window, stopped tasks and process restarts, and grouped errors. |
| [CLI](cli.md) | Every `sst-laravel` command and its options. |
| [Troubleshooting](troubleshooting.md) | Common errors and how to fix them. |
| [API Reference](api.md) | Every `LaravelService` and `RemoteEnvVault` option. |
| [Agent Setup](agent-setup.md) | The instructions a coding agent follows to set up and deploy an app. |

## Conventions

The examples show only the `LaravelService` call. It goes inside the `run()` function of `sst.config.ts`, with the component imported the same way `init` does it:

```ts
const { LaravelService } = await import("@kirschbaum-development/sst-laravel");
```

`$app.stage` is the SST stage you deploy, such as `dev` or `production`.
