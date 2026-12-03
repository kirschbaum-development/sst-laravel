# SST Laravel

![SST Laravel infrastructure: your Laravel app on Fargate, a load balancer, linked resources, and your AWS account](../images/infrastructure.png)

SST Laravel makes it easy to deploy secure, reliable, and scalable Laravel applications to AWS.

SST Laravel uses [SST](https://sst.dev) to deploy Laravel applications to AWS Fargate in your own AWS account. It is developed by [Kirschbaum Development](https://kirschbaumdevelopment.com).

Secure defaults, support for auto-scaling, and deployments with health checks and automatic rollbacks are built in.

## What gets deployed

Behind the scenes, SST Laravel uses the SST Cluster + Service component, which deploys custom Docker containers to AWS Fargate. It all gets deployed on your own AWS account, and you have full control over the infrastructure and which services are connected to your application.

This package deploys a full-blown infrastructure in AWS, with zero downtime deployments, as you can see in the image below.

Behind the scenes, we use the powerful PHP containers from [Serverside Up](https://serversideup.net/open-source/docker-php/).

It also deploys [Laravel Rust](https://laravel.com/rust) and [Laravel Go](https://laravel.com/go) apps, as an experimental feature: set `type: "rust"` or `type: "go"`, and the image compiles the app's binary and frontend.

| | Laravel (PHP) | Laravel Rust (experimental) | Laravel Go (experimental) |
| --- | --- | --- | --- |
| `type` | `"php"` (default) | `"rust"` | `"go"` |
| Image build | Copies local `vendor/` and `public/build` | Compiles binary (`cargo build --release`) and frontend in Docker | Compiles binary (`go build`, cgo off) and frontend in Docker |
| Web server | nginx + PHP-FPM | App binary (`app`) on port 8080 | App binary (`app`) on port 8080 |
| Queues & Horizon | `horizon: true` or `queue` | `queue` (with `concurrency`) | `queue` (with `concurrency`) |
| Reverb | Supported | Supported (`reverb` Cargo feature) | Not supported (local-only in Laravel Go) |
| Linked DB / Redis vars | `DB_*`, `REDIS_*` | `DB_CONNECTION`, `DATABASE_URL`, `REDIS_URL` | `DATABASE_URL`, `REDIS_URL` |
| Guide | [Getting Started](getting-started.md) | [Laravel Rust](rust.md) | [Laravel Go](go.md) |

[Why SST Laravel](why-sst-laravel.md) explains what this setup gives you: infrastructure as code, auto-scaling, linked AWS resources, and security without long-lived AWS keys.

![](../images/diagram.png)

## Quick start

In your Laravel application:

```bash
npm install @kirschbaum-development/sst-laravel --save
npx sst-laravel init
npm run build   # the image copies vendor/ and public/build as they are
npx sst-laravel deploy --stage dev
```

`init` creates a minimal `sst.config.ts`: a VPC and one small web container that reads its environment from `.env.<stage>`. Before the first deploy, create `.env.dev` and trust the load balancer in your app. [Getting Started](getting-started.md) walks through each step.

> **Using Laravel Rust or Laravel Go?** Skip `npm run build` (the Docker image compiles the binary and frontend for you) and follow the [Laravel Rust](rust.md#quick-start) or [Laravel Go](go.md#quick-start) quick start instead.

From there, add what your application needs:

```ts
const app = new LaravelService("MyLaravelApp", {
  vpc,
  link: [database, redis],
  web: {
    size: "medium",
    domain: "app.example.com",
    healthCheck: { path: "/up" },
    scaling: { min: 1, max: 3 },
  },
  workers: [{ name: "horizon", horizon: true }],
  reverb: { domain: "ws.example.com" },
  config: {
    environment: { file: `.env.${$app.stage}` },
  },
});
```

## Onboard your agent

Start in your Laravel application and paste this into your coding agent:

```text
Fetch and follow the instructions at https://cdn.jsdelivr.net/npm/@kirschbaum-development/sst-laravel/docs/agent-setup.md to set up and deploy this Laravel app with SST Laravel.
```

The agent installs the package and the [SST Laravel skill](../resources/boost/skills/sst-laravel/SKILL.md), checks your machine and AWS access, and looks at what your app needs. If you haven't set up AWS access yet, it walks you through it. Before it changes anything, it shows you a plan: why SST Laravel, what it will create in AWS and the monthly cost, how the deploy works, and how to remove it. It asks what only you can decide, such as whether to add a database and where to keep your environment variables, and waits for your yes. Then it deploys a `dev` stage, checks the live `/up` endpoint, and offers to move your deploys to CI. It never prints secret values.

The same prompt works in a [Laravel Rust](rust.md) or [Laravel Go](go.md) app: the agent recognizes it, tells you the support is experimental, and sets it up with `type: "rust"` or `type: "go"`.

To install or update only the skill:

```bash
npx sst-laravel skill:install
```

It copies the skill from the installed package, so it matches your version. With [Laravel Boost](https://laravel.com/docs/boost) set up, it goes to `.ai/skills` and `php artisan boost:update` runs. Otherwise it goes to `.agents/skills` and the folder of each agent set up in the project.

## Documentation

The documentation also lives in [`docs/`](README.md) and ships with the npm package:

### Start here

| Page | What it covers |
| --- | --- |
| [Onboard your agent](#onboard-your-agent) | Set up your coding agent with the SST Laravel skill and deployment instructions. |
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

## Requirements

- Node.js.
- SST 4.17.1 or later within version 4. The `init` command installs SST if it is missing.
- The [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html), installed and configured. See the SST guide on [setting up IAM credentials](https://sst.dev/docs/iam-credentials/).
- [Docker](https://docs.docker.com/get-docker/), running. The deploy builds the container image on your machine.

## Roadmap

- Stabilize Laravel Rust and Laravel Go support as the frameworks reach 1.0, including CI build-dependency caching
- Add support for Inertia SSR
- Add support for Octane with FrankenPHP
- Ability to extend base Docker images
- Dev mode

## Changelog

See [CHANGELOG.md](../CHANGELOG.md) for what changed in each release.

## Security

If you discover any security related issues, please email security@kirschbaumdevelopment.com instead of using the issue tracker.

## Sponsorship

Development of this package is sponsored by Kirschbaum Development Group, a developer driven company focused on problem solving, team building, and community. Learn more [about us](https://kirschbaumdevelopment.com) or [join us](https://careers.kirschbaumdevelopment.com)!

## License

The MIT License (MIT).
