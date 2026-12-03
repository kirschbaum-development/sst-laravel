# Laravel Rust

> **Experimental.** Laravel Rust support is new, and Laravel Rust itself is in beta (0.x). Options, defaults, and the image may change in a minor release of SST Laravel, and releases of the framework before 1.0 may change how an app is configured. Try it on a `dev` stage first, and pin the package version.

[Laravel Rust](https://laravel.com/rust) is Laravel's full-stack framework written in Rust. SST Laravel deploys a Laravel Rust app the way it deploys a PHP one: a web service, workers, Reverb, and linked AWS resources, on Fargate in your own account. Set `type: "rust"`:

```ts
// sst.config.ts
const vpc = new sst.aws.Vpc("RustVpc");
const database = new sst.aws.Postgres("RustDB", { vpc });
const jobs = new sst.aws.Queue("Jobs", {
  transform: { queue: { receiveWaitTimeSeconds: 20 } },
});

const app = new LaravelService("Laravel-Rust-App", {
  type: "rust",
  vpc,
  link: [database, jobs],
  config: {
    environment: { file: `.env.${$app.stage}` },
    deployment: { script: "infra/deploy.sh" },
  },
  web: { domain: "app.example.com" },
  workers: [{ name: "queue", queue: true, scheduler: true }],
});
```

## Quick start

### With your coding agent

Start in your Laravel Rust app (the folder with `Cargo.toml`) and paste this into your coding agent:

```text
Fetch and follow the instructions at https://cdn.jsdelivr.net/npm/@kirschbaum-development/sst-laravel/docs/agent-setup.md to set up and deploy this Laravel app with SST Laravel.
```

The agent recognizes a Laravel Rust app, notes that support is experimental, installs the package and the [SST Laravel skill](../resources/boost/skills/sst-laravel/SKILL.md), inspects your `Cargo.toml` features and app setup, and shows you a plan with monthly costs before changing anything. Once you approve, it scaffolds `sst.config.ts`, generates `.env.dev` with a fresh `APP_KEY` (never printed), configures `trust_proxies` and needed Cargo features, deploys `dev`, and checks `/up`.

### Manual first deploy

1. **Prerequisites and AWS access.** You need Node.js, [Docker](https://docs.docker.com/get-docker/) running, and the AWS CLI signed in to your account. See [Requirements](getting-started.md#requirements) and [AWS access](getting-started.md#aws-access). You don't need to build the Rust binary or frontend assets on your machine — the Docker image builds both.

2. **Install the package and create `sst.config.ts`.** From the folder with `Cargo.toml`:

   ```bash
   npm install @kirschbaum-development/sst-laravel --save
   npx sst-laravel init
   ```

   When `init` detects a Laravel Rust app (`Cargo.toml` depending on `laravel-rust`, and no `artisan`), it generates:
   - a VPC and a linked `sst.aws.Postgres` database;
   - a `web` service (`type: "rust"`, no domain yet);
   - a `queue` worker running both the queue worker and the scheduler;
   - `infra/deploy.sh` to run `app migrate --force` when a web container starts;
   - `.sst`, `.env.*`, and `!.env.example` in `.gitignore`.

   If you want a cheaper first deploy (background work inside `web`, or no database yet), adjust `sst.config.ts` before deploying. See [Services and background work](#services-and-background-work) and [Deploying without a database](#deploying-without-a-database).

3. **Create `.env.dev` and set `APP_KEY`.** Copy `.env.example` to `.env.dev` and check that:
   - `APP_ENV=production` and `APP_DEBUG=false`;
   - `APP_KEY` is set from `cargo run -- key:generate --show`;
   - `LOG_CHANNEL=stderr` stays set (so logs reach CloudWatch);
   - `DB_CONNECTION` and `DATABASE_URL` are left out when using a linked database (SST Laravel injects them);
   - `.env.dev` is ignored by Git (`git check-ignore .env.dev`) and contains no AWS access keys.

   You can leave `APP_URL=http://localhost:8000` in `.env.dev` for now — SST Laravel replaces a local `APP_URL` with the web service's URL automatically (see [`APP_URL`](#app_url)).

4. **Check your app code.** Ensure `src/app.rs` trusts the VPC proxy range (`10.0.0.0/8`), registers `.health("/up")`, and that `Cargo.toml` enables the Cargo features for every resource you link. See [App code requirements](#app-code-requirements).

5. **Run readiness checks and deploy.**

   ```bash
   npx sst-laravel doctor
   npx sst-laravel deploy --stage dev
   ```

   Fix anything `doctor` marks `FIX` first. The first build compiles every crate (about 5 minutes on a recent laptop).

6. **Verify the deployment and database.**

   ```bash
   npx sst-laravel status --stage dev --wait
   npx sst-laravel command:run migrate:status --stage dev
   ```

   Without a domain, the printed load balancer URL serves `http://` only (`https://` times out until you add `web.domain`).

## App code requirements

Check these three items in your Rust app before deploying:

- **Trust the load balancer** in `src/app.rs` so `request.ip()` returns the client's IP and generated URLs use `https://`:

  ```rust
  .with_middleware(|middleware, _| {
      middleware.trust_proxies(["10.0.0.0/8"]);
  })
  ```

- **Register the `/up` health route** in `src/app.rs` (new apps include this by default):

  ```rust
  .with_routing(|routing, _| {
      routing.web(routes::web::routes).health("/up");
  })
  ```

  The load balancer checks `/up` by default. Without it, every container fails its health check and ECS rolls back the deploy (`npx sst-laravel doctor` checks for it). Set `web.healthCheck.path` to use another path.

- **Enable matching Cargo features** of `laravel-rust` in `Cargo.toml` for every linked resource or service you use: `database-postgres`, `database-mysql`, `redis`, `sqs`, `ses`, `s3`, and `reverb`.

## Services and background work

| Service | Processes |
| --- | --- |
| `web` | The HTTP server (`app`, on port 8080). With `scheduler: true`, `app schedule:work`; with `queue`, `app queue:work`; and your `tasks`. |
| `workers[]` | `app queue:work` with `queue`, `app schedule:work` with `scheduler: true`, and your `tasks`. |
| `reverb` | `app reverb:start` (needs the `reverb` Cargo feature; load balancer checks `/up`). |

Every process runs as `www-data` under s6-overlay, as in the PHP images. Custom `tasks` run in the app folder; invoke the binary as `app`:

```ts
web: {
  tasks: {
    feeds: { command: "exec app feeds:watch", dependencies: ["laravel-server"] },
  },
},
```

The HTTP server runs as the `laravel-server` s6 process, which other `web.tasks` may depend on (and no custom task may be named `laravel-server`). When `laravel-server` exits, the container stops so ECS replaces it — an app with an invalid environment doesn't restart behind the load balancer forever. In `workers[]`, the container stops when `queue` or `scheduler` exits.

To save on a dedicated worker container on smaller apps, move `queue: true` and `scheduler: true` into `web` instead of `workers[]`.

### Queue workers

```ts
workers: [
  { name: "queue", queue: true },
  { name: "emails", queue: { connection: "sqs", queues: ["emails", "default"], concurrency: 8 } },
],
```

`concurrency` runs that many jobs at once in one worker, which suits jobs that wait on the network or a database.

### The scheduler

`scheduler: true` runs `app schedule:work`, which runs due tasks at the start of every minute and waits for in-progress runs when the container stops. If the web service scales beyond one container (or both `web` and a worker run the scheduler), every replica runs the schedule: mark tasks that should run once with `on_one_runner()`, and set `CACHE_STORE` to a store every container shares, such as `database` or `redis`.

### Migrations

Migrations are compiled into the binary. `init` creates `infra/deploy.sh` and wires it into `config.deployment.script` so the first deploy creates the tables for sessions, cache, and jobs:

```sh
cd "$APP_BASE_DIR"

if [ "$CONTAINER_TYPE" = "web" ]; then
    app migrate --force
fi
```

`CONTAINER_TYPE` is `web` in the web container and `cli` in workers and Reverb, as in the PHP images.

> **Scaling caveat:** Every web container that starts runs the deployment script, and Laravel Rust's `migrate` takes **no database lock**. Two containers starting together can run the same migration at once. Keep `infra/deploy.sh` only while `web` runs a single container (no `scaling`, or `max: 1`). Before scaling out (`max > 1`), remove `config.deployment.script` and run migrations once after each deploy instead:
>
> ```bash
> npx sst-laravel command:run migrate --force --stage production
> ```

### Deploying without a database

Because `init` adds a Postgres database and `infra/deploy.sh` by default, remove them if you want a web-only deploy without a database:

1. Remove `sst.aws.Postgres`, its entry in `link`, `config.deployment`, and any database-backed queue worker from `sst.config.ts`.
2. In `.env.<stage>`, remove `DB_CONNECTION` / `DATABASE_URL` and set:
   ```ini
   SESSION_DRIVER=cookie
   CACHE_STORE=memory
   QUEUE_CONNECTION=sync
   ```
   (Laravel Rust has no `file` cache store; `memory` keeps a cache per process.)

## Linked resources

Laravel Rust connects with URLs, so linked resources inject these variables:

| Resource | Variables | Cargo feature |
| --- | --- | --- |
| `sst.aws.Postgres`, `sst.aws.Mysql`, `sst.aws.Aurora` | `DB_CONNECTION` (`postgres` or `mysql`), `DATABASE_URL` (password percent-encoded) | `database-postgres` or `database-mysql` |
| PlanetScale (`sst.Linkable`) | Same, with verified TLS: `sslmode=verify-full` (Postgres) or `ssl-mode=VERIFY_IDENTITY` (MySQL) against the image's CA bundle | `database-postgres` or `database-mysql` |
| `sst.aws.Redis` | `REDIS_URL=rediss://default:<token>@<host>:6379/0` | `redis` |
| `sst.aws.Queue` | `SQS_QUEUE` (queue URL), `AWS_DEFAULT_REGION` | `sqs` |
| `sst.aws.Email` | `MAIL_MAILER=ses`, `AWS_DEFAULT_REGION` | `ses` |
| `sst.aws.Bucket` | `FILESYSTEM_DISK=s3`, `AWS_BUCKET`, `AWS_DEFAULT_REGION` | `s3` |

AWS services authenticate with the task's IAM role: Laravel Rust's AWS clients pick it up automatically when `AWS_ACCESS_KEY_ID` is empty or unset (as in a new app's `.env`). When a queue, email identity, or bucket is linked, `AWS_DEFAULT_REGION` is set to the deploy region over your env file's value (a new app's `.env` defaults to `us-east-1`). Override it with `envFrom` if needed. To dispatch jobs to SQS, also set `QUEUE_CONNECTION=sqs`.

`envFrom` adds or overrides variables the same way as for a PHP app. See [Linking Resources](linking-resources.md).

### Redis (cluster mode)

Create Redis with `cluster: false`:

```ts
const redis = new sst.aws.Redis("MyRedis", { vpc, cluster: false });
```

`sst.aws.Redis` enables cluster mode by default, where multi-key commands must hit a single hash slot. Laravel Rust's queue worker reads its restart signal and paused queues from the default cache store in one command (`MGET`): with `CACHE_STORE=redis` on a cluster-mode Redis, that fails with `CrossSlot` on every poll — logging warnings continuously and breaking `queue:restart` and paused queues (the worker still processes jobs). The deploy warns when a cluster-mode Redis is linked unless `autoInject: false`.

ElastiCache cannot disable cluster mode in place (adding `cluster: false` to an existing Redis fails the deploy). To migrate off an existing cluster-mode Redis:

1. Declare a new Redis alongside the old one with a new name and `cluster: false`, link the new one instead, deploy, and verify (the new Redis starts empty).
2. Remove the old declaration and deploy again to delete it.

Renaming the resource in a single deploy does both at once. Note that `removal: "retain"` (which `init` sets for `production`) does not retain Redis — SST only retains databases, buckets, tables, and the VPC with `retain` (`retain-all` retains everything).

`REDIS_URL` includes `/0`, so the cache uses database 0 too instead of `REDIS_CACHE_DB`.

### SQS (long polling)

Enable long polling on `sst.aws.Queue`:

```ts
const queue = new sst.aws.Queue("Jobs", {
  transform: { queue: { receiveWaitTimeSeconds: 20 } },
});
```

Laravel Rust's worker doesn't pass a wait time per request, so SQS falls back to the queue's default (`0`). With short polling, low-traffic queues frequently return empty responses and the worker sleeps between polls (in testing, jobs waited up to a minute with short polling vs. immediate pickup with long polling). A worker consuming multiple queues waits up to 20 seconds on each empty queue in turn.

## Environment

Containers receive their environment the same way as PHP apps: SST Laravel reads `config.environment.file` or `RemoteEnvVault`, adds linked-resource variables, uploads the result to a private S3 bucket, and ECS injects them at container startup. See [Environment Variables](environment-variables.md). Secrets are never baked into images.

Laravel Rust reads process environment variables first and `.env` second, so ECS values always win. At startup, the container also writes them to `.env` so commands run via `npx sst-laravel command:run` see the same values.

Key differences from PHP apps:

- **Parser:** The env file is parsed the way Laravel Rust parses it ([dotenvy](https://github.com/allan2/dotenvy)): the **first** value of a variable wins, `$NAME` and `${NAME}` expand, and `#` starts a comment only after whitespace.
- **Logging:** `LOG_FORMAT=json` is injected unless your environment sets `LOG_FORMAT`, so each log entry is a single CloudWatch event readable by `logs:errors`. Set `config.logFormat: "text"` to keep text lines. Keep `LOG_CHANNEL=stderr` and leave `daily` out in production (files written inside a container are lost when it is replaced).
- **Image-owned variables:** `SERVER_HOST`, `SERVER_PORT`, and `APP_BASE_PATH` are excluded from the uploaded environment because the image configures them.
- **No `inImage`:** `config.environment.inImage` is not supported.
- **Plain config values:** `config.environment.file` and `config.environment.autoInject` must be plain values (a string / boolean), not Pulumi `Output`s.
- **Linked-only mode:** Even without `config.environment.file` or `secrets`, linked-resource variables are still uploaded. Your app still needs `APP_KEY` from an env file or `RemoteEnvVault` (never put secrets in `config.environment.vars`, which is visible in the ECS task definition).

### APP_URL

Laravel Rust returns `400 Bad Request` for any `Host` header other than the host in `APP_URL` (and its subdomains), unless the app trusts other hosts. A new app's `.env` has `APP_URL=http://localhost:8000`, which would break every route except `/up`.

When the environment's `APP_URL` is missing, a loopback address (`localhost`, `127.0.0.1`, `0.0.0.0`, `::1`), or not an `http(s)` URL, SST Laravel automatically sets `APP_URL` on the containers to the web service's URL (`https://<web.domain>`, or the load balancer's `http://` address without a domain) and logs a warning. Any other public `APP_URL` (such as a CDN domain) is preserved. Passing a local or invalid `APP_URL` in `config.environment.vars` fails the deploy.

### Frontend variables (`VITE_*`)

Vite compiles `VITE_*` variables into your JavaScript bundle, so they are public. The frontend build stage receives every `VITE_*` variable after linked-resource injection and `${...}` expansion, with `config.environment.vars` overriding the env file. For example, `VITE_REVERB_HOST="${REVERB_HOST}"` receives the injected Reverb host. `VITE_*` variables are Docker build arguments and part of the build cache key, so changing one rebuilds the frontend. Never put a secret in a `VITE_*` variable.

With `RemoteEnvVault`, `env:push` evaluates `${...}` references locally at push time (so `VITE_REVERB_HOST="${REVERB_HOST}"` stores the local `REVERB_HOST`). Set such values explicitly, or set them in `config.environment.vars`.

## How the app is built

`Dockerfile.rust` builds from your source in three stages, so you don't need to build anything locally before deploying:

1. **Frontend (`assets`):** Runs `npm ci && npm run build` on Node.js 24 when `package.json` has a `build` script (`npm install` without `package-lock.json`). For pnpm, Yarn, or Bun, set `config.rust.assets`. Installs run inside the image from the app directory only, so `file:` dependencies outside the app folder won't resolve; all dependencies in `package.json` (including `sst` and this package) are installed.
2. **Binary (`build`):** Runs `cargo build --release` on Rust 1.100 (with `--locked` if `Cargo.lock` exists). Uses `config.rust.binary`, or `default-run` in `Cargo.toml`, or `[package].name`, and installs it as `/usr/local/bin/app`.
3. **Runtime (`deploy`):** Debian slim with `/usr/local/bin/app`, `public/` (including built frontend assets), `resources/views/`, `bootstrap/`, and empty `storage/` directories — no source code.

The build stages copy your project without `.sst`, `target/`, `node_modules/`, local env files (`.env`, `.env.*`, `config.environment.file`, and any symlink target), files written locally under `storage/`, and `.cargo/config.local.toml`. None of these enter any build layer or the ECR build cache. If you keep other env files outside `.env*` (such as `config/staging.env` next to `config/production.env`), add them to `.dockerignore` so they aren't copied into layers or trigger unnecessary rebuilds.

The binary and frontend build on your machine's host platform, and the binary is cross-compiled for the container architecture (`advanced.architecture`, `x86_64` by default). Apple Silicon Macs therefore compile Rust natively instead of under emulation. Target-platform steps (such as `apt-get` in `buildCommands`) still use Docker emulation when targeting a different architecture.

```ts
config: {
  rust: {
    version: "1.100",                      // official rust image tag (Laravel Rust 0.1 needs 1.99+)
    binary: "example-app",                 // needed for workspaces or packages with multiple binaries
    node: "24",                            // official node image tag
    assets: "npm ci && npm run build:ssr", // custom frontend command, or false to skip
  },
  buildCommands: [
    "apt-get update && apt-get install -y --no-install-recommends poppler-utils && rm -rf /var/lib/apt/lists/*",
  ],
},
```

`buildCommands` customizes the final runtime image (as for PHP). The frontend and Rust compile stages cannot be customized.

### Build time and caching

A first build compiles every crate: roughly 5 minutes for a new app on a recent laptop, longer for larger apps or cross-architecture setups. Cargo's registry, git, and target folders live in local Docker BuildKit cache mounts, so subsequent builds on the same machine only recompile your crates and changes.

Because BuildKit cache mounts stay on the builder host and are not pushed to ECR's registry cache, an ephemeral CI runner (like standard GitHub-hosted runners) recompiles all crates on any code change. Environment-only deploys still reuse cached layers from ECR. To keep CI builds fast, deploy from a runner that preserves Docker build state between runs.

Without a `.dockerignore`, the first deploy writes one that excludes `target/`, `node_modules/`, `public/build`, local env files, and local `storage/` files (while keeping `tests/`, which Cargo manifests may declare). If you already have a `.dockerignore`, make sure it excludes `target` — otherwise every build sends gigabytes of build output to Docker (`npx sst-laravel doctor` checks this).

## Graceful shutdown

ECS sends `SIGTERM` when stopping a container and sends `SIGKILL` after its stop timeout:

- **Server-only containers (`web` without background tasks, `reverb`):** 30-second ECS stop timeout (s6 kills after 25s). The server stops accepting connections and waits up to `SERVER_SHUTDOWN_TIMEOUT` (default 20s) for in-flight requests.
- **Containers with a queue worker, scheduler, or custom `tasks`:** 120-second ECS stop timeout (the Fargate maximum). The queue worker stops claiming jobs and finishes running ones; the scheduler waits for in-progress runs. s6 kills each process 110 seconds after telling it to stop.

Laravel Rust recommends a stop timeout of more than twice your longest job's `timeout`, so a job timing out on its final attempt still runs its `failed` hook. With 110 seconds available, keep job timeouts under 55 seconds (the framework's default is 60). A job killed mid-deploy is picked up by another worker roughly a minute later as one attempt if attempts remain.

ECS's stop timeout covers the whole container, and each process gets its own shutdown window once told to stop. A task that depends on `laravel-server` stops **before** the server, delaying the server's shutdown — keep such tasks quick to stop so ECS doesn't kill the container before requests drain.

## Commands and local development

Run framework commands inside a running container:

```bash
npx sst-laravel command:run --stage production migrate:status
npx sst-laravel command:run --stage production --service queue queue:failed
```

`command:run` prefixes commands with `app` automatically when run in a Laravel Rust folder (or one whose `sst.config.ts` has `type: "rust"`). Pass `--runtime rust` from another directory, or `--raw` for arbitrary shell commands.

In `sst dev`, services run from your app folder using `cargo run`: `cargo run` for `web`, and `cargo run -- queue:work`, `schedule:work`, or `reverb:start` for workers and Reverb (with `--bin <binary>` when `config.rust.binary` is set).

## Unsupported options and limitations

### Options that fail with `type: "rust"`

These PHP-only options throw an error during deploy:

- `config.php`, `config.opcache`, `config.phpExtensions`
- `config.go`
- `config.environment.inImage`
- `web.horizon` and `workers[].horizon` (use `queue` instead)
- `web.accessLogs` (no nginx; use [`web.loadBalancer.accessLogs`](load-balancer.md#access-logs-in-s3) instead)

### Not supported yet

- Inertia server-side rendering (requires Node.js alongside the binary at runtime).
- Customizing the Rust or frontend build stages (for example, installing a system library that a crate links against at compile time).
- Exporting compiled Cargo dependencies to ECR's registry cache for ephemeral CI runners.
