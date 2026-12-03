# Laravel Go

> **Experimental.** Laravel Go support is new, and Laravel Go itself is in beta (0.x). Options, defaults, and the image may change in a minor release of SST Laravel, and releases of the framework before 1.0 may change how an app is configured. Try it on a `dev` stage first, and pin the package version.

[Laravel Go](https://laravel.com/go) is Laravel's full-stack framework written in Go. SST Laravel deploys a Laravel Go app the way it deploys a PHP one: a web service, workers, and linked AWS resources, on Fargate in your own account. Set `type: "go"`:

```ts
// sst.config.ts
const vpc = new sst.aws.Vpc("GoVpc");
const database = new sst.aws.Postgres("GoDB", { vpc });
const jobs = new sst.aws.Queue("Jobs", {
  transform: { queue: { receiveWaitTimeSeconds: 20 } },
});

const app = new LaravelService("Laravel-Go-App", {
  type: "go",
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

Start in your Laravel Go app (the folder with `go.mod`) and paste this into your coding agent:

```text
Fetch and follow the instructions at https://cdn.jsdelivr.net/npm/@kirschbaum-development/sst-laravel/docs/agent-setup.md to set up and deploy this Laravel app with SST Laravel.
```

The agent recognizes a Laravel Go app, notes that support is experimental, installs the package and the [SST Laravel skill](../resources/boost/skills/sst-laravel/SKILL.md), inspects `go.mod` and `bootstrap/app.go`, and shows you a plan with monthly costs before changing anything. Once you approve, it scaffolds `sst.config.ts`, generates `.env.dev` with a fresh `APP_KEY` (never printed), configures `m.Proxies` and database drivers, deploys `dev`, and checks `/up`.

### Manual first deploy

1. **Prerequisites and AWS access.** You need Node.js, [Docker](https://docs.docker.com/get-docker/) running, and the AWS CLI signed in to your account. See [Requirements](getting-started.md#requirements) and [AWS access](getting-started.md#aws-access). You don't need to build the Go binary or frontend assets on your machine — the Docker image builds both.

2. **Install the package and create `sst.config.ts`.** From the folder with `go.mod`:

   ```bash
   npm install @kirschbaum-development/sst-laravel --save
   npx sst-laravel init
   ```

   When `init` detects a Laravel Go app (`go.mod` requiring `go.laravel.com`, and no `artisan`), it generates:
   - a VPC and a linked `sst.aws.Postgres` database;
   - a `web` service (`type: "go"`, no domain yet);
   - a `queue` worker running both the queue worker and the scheduler;
   - `infra/deploy.sh` to run `app migrate --force` when a web container starts;
   - `.sst`, `.env.*`, and `!.env.example` in `.gitignore`.

   If you want a cheaper first deploy (background work inside `web`, or no database yet), adjust `sst.config.ts` before deploying. See [Services and background work](#services-and-background-work) and [Deploying without a database](#deploying-without-a-database).

3. **Create `.env.dev` and set `APP_KEY`.** Copy `.env.example` to `.env.dev` and check that:
   - `APP_ENV=production` and `APP_DEBUG=false`;
   - `APP_KEY` is set from `go run . key:generate --show`;
   - `LOG_CHANNEL=stderr` stays set (so logs reach CloudWatch);
   - `DATABASE_URL` is left out when using a linked database (SST Laravel injects it), and `DB_CONNECTION` is not set to a PHP driver name such as `pgsql`;
   - `.env.dev` is ignored by Git (`git check-ignore .env.dev`) and contains no AWS access keys.

   You can leave `APP_URL=http://localhost:8000` in `.env.dev` for now — SST Laravel replaces a local `APP_URL` with the web service's URL automatically (see [`APP_URL`](#app_url)).

4. **Check your app code.** Ensure `bootstrap/app.go` trusts the VPC proxy range (`10.0.0.0/8`), registers `Health: "/up"`, and lists the database driver matching your linked database in `Drivers`, and that `go.sum` is committed. See [App code requirements](#app-code-requirements).

5. **Run readiness checks and deploy.**

   ```bash
   npx sst-laravel doctor
   npx sst-laravel deploy --stage dev
   ```

   Fix anything `doctor` marks `FIX` first. A first build downloads modules and compiles the app in roughly a minute.

6. **Verify the deployment and database.**

   ```bash
   npx sst-laravel status --stage dev --wait
   npx sst-laravel command:run migrate:status --stage dev
   ```

   Without a domain, the printed load balancer URL serves `http://` only (`https://` times out until you add `web.domain`).

## App code requirements

Check these items in your Go app before deploying:

- **Trust the load balancer** in `bootstrap/app.go` so `r.IP()` returns the client's IP and generated URLs use `https://`:

  ```go
  Middleware: func(m *laravel.Middleware, cfg *config.Config) {
      m.Proxies = []string{"10.0.0.0/8"}
      // ...
  },
  ```

- **Register the `/up` health route** in `bootstrap/app.go` (new apps include this by default):

  ```go
  Routes: laravel.Routes{
      Web:    routes.Web,
      Health: "/up",
  },
  ```

  The load balancer checks `/up` by default. Without it, every container fails its health check and ECS rolls back the deploy (`npx sst-laravel doctor` checks for it). Set `web.healthCheck.path` to use another path.

- **Include the matching database driver in `Drivers`** in `bootstrap/app.go`. Laravel Go compiles only the drivers listed there, and a new app lists only `postgres.Driver`. For MySQL or Aurora MySQL, add `mysql.Driver` (import `go.laravel.com/db/mysql`) and run `go mod tidy` (`npx sst-laravel doctor` checks this). Redis, SQS, SES, and S3 need no code changes.

- **Commit `go.sum`** and match your Go version. The image builds with Go 1.27 (`GOTOOLCHAIN=local`); if `go.mod` requires a newer version, set `config.go.version`.

## Services and background work

| Service | Processes |
| --- | --- |
| `web` | The HTTP server (`app`, on port 8080). With `scheduler: true`, `app schedule:work`; with `queue`, `app queue:work`; and your `tasks`. |
| `workers[]` | `app queue:work` with `queue`, `app schedule:work` with `scheduler: true`, and your `tasks`. |

Every process runs as `www-data` under s6-overlay, as in the PHP images. Custom `tasks` run in the app folder; invoke the binary as `app`:

```ts
web: {
  tasks: {
    feeds: { command: "exec app feeds:watch", dependencies: ["laravel-server"] },
  },
},
```

The HTTP server runs as the `laravel-server` s6 process, which other `web.tasks` may depend on (and no custom task may be named `laravel-server`). When `laravel-server` exits, the container stops so ECS replaces it — an app with an invalid environment doesn't restart behind the load balancer forever. In `workers[]`, the container stops when `queue` or `scheduler` exits.

`reverb` is not supported with `type: "go"`: Laravel Go's `reverb:start` is a server for local development only. For production broadcasting, use a hosted Pusher-compatible service such as Laravel Cloud's managed Reverb and set its credentials in your environment.

To save on a dedicated worker container on smaller apps, move `queue: true` and `scheduler: true` into `web` instead of `workers[]`.

### Queue workers

```ts
workers: [
  { name: "queue", queue: true },
  { name: "emails", queue: { connection: "sqs", queues: ["emails", "default"], concurrency: 8 } },
],
```

`concurrency` runs that many jobs at once in one worker, each in its own goroutine, which suits jobs that wait on the network or a database.

### The scheduler

`scheduler: true` runs `app schedule:work`, which runs due tasks at the start of every minute (like the `schedule:run` cron entry in Laravel Go's guides) and waits for in-progress runs when the container stops. If the web service scales beyond one container (or both `web` and a worker run the scheduler), every replica runs the schedule: mark tasks that should run once with `OnOneRunner`, and set `CACHE_STORE` to a store every container shares, such as `database` or `redis`.

### Migrations

Migrations are compiled into the binary. `init` creates `infra/deploy.sh` and wires it into `config.deployment.script` so the first deploy creates the tables for users, sessions, cache, and jobs:

```sh
cd "$APP_BASE_DIR"

if [ "$CONTAINER_TYPE" = "web" ]; then
    app migrate --force
fi
```

`CONTAINER_TYPE` is `web` in the web container and `cli` in workers, as in the PHP images. Laravel Go's `migrate` holds a database lock (an advisory lock on PostgreSQL, a named lock on MySQL), so multiple web containers starting together run each migration only once.

### Deploying without a database

Because `init` adds a Postgres database and `infra/deploy.sh` by default, remove them if you want a web-only deploy without a database:

1. Remove `sst.aws.Postgres`, its entry in `link`, `config.deployment`, and any database-backed queue worker from `sst.config.ts`.
2. In `.env.<stage>`, remove `DATABASE_URL` and set:
   ```ini
   SESSION_DRIVER=cookie
   CACHE_STORE=memory
   QUEUE_CONNECTION=sync
   ```
   (Laravel Go has no `file` cache store; `memory` keeps a cache per process.)

## Linked resources

Laravel Go connects with URLs, so linked resources inject these variables:

| Resource | Variables |
| --- | --- |
| `sst.aws.Postgres`, `sst.aws.Mysql`, `sst.aws.Aurora` | `DATABASE_URL` (password percent-encoded) |
| PlanetScale (`sst.Linkable`) | Same, with verified TLS: `sslmode=verify-full` (Postgres) or `tls=true` (MySQL) |
| `sst.aws.Redis` | `REDIS_URL=rediss://default:<token>@<host>:6379` (adds `/0` in cluster mode) |
| `sst.aws.Queue` | `SQS_QUEUE` (queue URL), `AWS_DEFAULT_REGION` |
| `sst.aws.Email` | `MAIL_MAILER=ses`, `AWS_DEFAULT_REGION` |
| `sst.aws.Bucket` | `FILESYSTEM_DISK=s3`, `AWS_BUCKET`, `AWS_DEFAULT_REGION` |

Unlike Laravel Rust, SST Laravel does **not** set `DB_CONNECTION`: in Laravel Go it names one of the app's own configured connections, while `DATABASE_URL` is the default connection. Leave `DB_CONNECTION` out of your env file too — a PHP-style value like `DB_CONNECTION=pgsql` stops the app at startup (`npx sst-laravel doctor` flags it).

AWS services authenticate with the task's IAM role: Laravel Go's AWS clients pick it up automatically when `AWS_ACCESS_KEY_ID` is empty or unset (as in a new app's `.env`). When a queue, email identity, or bucket is linked, `AWS_DEFAULT_REGION` is set to the deploy region over your env file's value (a new app's `.env` defaults to `us-east-1`). Override it with `envFrom` if needed. To dispatch jobs to SQS, also set `QUEUE_CONNECTION=sqs`.

`envFrom` adds or overrides variables the same way as for a PHP app. See [Linking Resources](linking-resources.md).

### Redis (cluster mode)

Create Redis with `cluster: false`:

```ts
const redis = new sst.aws.Redis("MyRedis", { vpc, cluster: false });
```

`sst.aws.Redis` enables cluster mode by default, which only supports database 0. In cluster mode, `REDIS_URL` appends `/0`, forcing the cache (normally database 1), the queue, and Redis sessions onto the same database — flushing the cache (`cache:clear`) then empties the queue and logs users out. Laravel Go also connects to `REDIS_URL` as a single server, which only works in cluster mode while the cluster has a single shard (SST's default). The deploy warns when a cluster-mode Redis is linked unless `autoInject: false`.

ElastiCache cannot disable cluster mode in place (adding `cluster: false` to an existing Redis fails the deploy). To migrate off an existing cluster-mode Redis:

1. Declare a new Redis alongside the old one with a new name and `cluster: false`, link the new one instead, deploy, and verify (the new Redis starts empty).
2. Remove the old declaration and deploy again to delete it.

Renaming the resource in a single deploy does both at once. Note that `removal: "retain"` (which `init` sets for `production`) does not retain Redis — SST only retains databases, buckets, tables, and the VPC with `retain` (`retain-all` retains everything).

### SQS (long polling)

Enable long polling on `sst.aws.Queue`:

```ts
const queue = new sst.aws.Queue("Jobs", {
  transform: { queue: { receiveWaitTimeSeconds: 20 } },
});
```

`sst.aws.Queue` leaves `receiveWaitTimeSeconds` at `0` by default. Turning on long polling matches Laravel Go's guides, cuts empty-queue polling requests, and avoids delays picking up jobs. A worker consuming multiple queues waits up to 20 seconds on each empty queue in turn.

## Environment

Containers receive their environment the same way as PHP apps: SST Laravel reads `config.environment.file` or `RemoteEnvVault`, adds linked-resource variables, uploads the result to a private S3 bucket, and ECS injects them at container startup. See [Environment Variables](environment-variables.md). Secrets are never baked into images.

Laravel Go reads `.env` first and overlays process environment variables on top, so ECS values always win. At startup, the container also writes them to `.env` so commands run via `npx sst-laravel command:run` see the same values.

Key differences from PHP apps:

- **Parser:** The env file is parsed the way Laravel Go parses it ([godotenv](https://github.com/joho/godotenv)): the **last** value of a variable wins, `$NAME` and `${NAME}` expand from earlier lines in the file only (never from your machine's shell environment), single-quoted values are literal, and `#` starts a comment only after whitespace. Put values containing `$` (such as passwords) in single quotes, and keep referenced variables (such as `APP_NAME`) above variables that reference them (`MAIL_FROM_NAME="${APP_NAME}"`).
- **Unwritable `.env` edge case:** A value that cannot be quoted for godotenv to read back (one ending in `"` or `\` that also contains both `'` and a newline) is omitted from the container's `.env` with a log warning; the app still receives it from ECS.
- **Logging:** `LOG_FORMAT=json` is injected unless your environment sets `LOG_FORMAT`, so each log entry is a single CloudWatch event readable by `logs:errors`. Set `config.logFormat: "text"` to keep text lines. Keep `LOG_CHANNEL=stderr` and leave `daily` out in production (files written inside a container are lost when it is replaced).
- **Image-owned variables:** `SERVER_HOST`, `SERVER_PORT`, and `APP_BASE_PATH` are excluded from the uploaded environment because the image configures them.
- **No `inImage`:** `config.environment.inImage` is not supported.
- **Plain config values:** `config.environment.file` and `config.environment.autoInject` must be plain values (a string / boolean), not Pulumi `Output`s.
- **Linked-only mode:** Even without `config.environment.file` or `secrets`, linked-resource variables are still uploaded. Your app still needs `APP_KEY` from an env file or `RemoteEnvVault` (never put secrets in `config.environment.vars`, which is visible in the ECS task definition).

### APP_URL

In production, Laravel Go returns `400 Bad Request` for any `Host` header other than the host in `APP_URL` (and its subdomains), unless the app trusts other hosts. A new app's `.env` has `APP_URL=http://localhost:8000`, which would break every route except `/up`.

When the environment's `APP_URL` is missing, a loopback address (`localhost`, `127.0.0.1`, `0.0.0.0`, `::1`), or not an `http(s)` URL, SST Laravel automatically sets `APP_URL` on the containers to the web service's URL (`https://<web.domain>`, or the load balancer's `http://` address without a domain) and logs a warning. Any other public `APP_URL` (such as a CDN domain) is preserved. Passing a local or invalid `APP_URL` in `config.environment.vars` fails the deploy.

### Frontend variables (`VITE_*`)

Vite compiles `VITE_*` variables into your JavaScript bundle, so they are public. The frontend build stage receives every `VITE_*` variable after linked-resource injection and `${...}` expansion, with `config.environment.vars` overriding the env file. `VITE_*` variables are Docker build arguments and part of the build cache key, so changing one rebuilds the frontend. Never put a secret in a `VITE_*` variable.

With `RemoteEnvVault`, `env:push` evaluates `${...}` references from the file at push time. If a `VITE_*` variable references a variable injected at deploy time, set its final value explicitly or in `config.environment.vars`.

## How the app is built

`Dockerfile.go` builds from your source in three stages, so you don't need to build anything locally before deploying:

1. **Frontend (`assets`):** Runs `npm ci && npm run build` on Node.js 24 when `package.json` has a `build` script (`npm install` without `package-lock.json`). For pnpm, Yarn, or Bun, set `config.go.assets`. Installs run inside the image from the app directory only, so `file:` dependencies outside the app folder won't resolve; all dependencies in `package.json` (including `sst` and this package) are installed.
2. **Binary (`build`):** Runs `go build` on the module root (`main.go`) using Go 1.27 with `CGO_ENABLED=0` and `GOTOOLCHAIN=local`, installing the binary as `/usr/local/bin/app`. When `go.mod` asks for a newer Go version, set `config.go.version`.
3. **Runtime (`deploy`):** Debian slim (with `ca-certificates`, `tzdata`, and `procps`) containing `/usr/local/bin/app`, `public/` (with the built frontend), and empty `storage/` directories — no source code (views, migrations, and schema are compiled into the binary, and `bootstrap/` is a Go package).

The build stages copy your project without `.sst`, `node_modules/`, a top-level `app` binary file (leaving any `app/` package directory intact), `public/hot`, local env files (`.env`, `.env.*`, `config.environment.file`, and any symlink target), and files written locally under `storage/`. None of these enter any build layer or the ECR build cache. If you keep other env files outside `.env*` (such as `config/staging.env` next to `config/production.env`), add them to `.dockerignore` so they aren't copied into layers or trigger unnecessary rebuilds.

The binary and frontend build on your machine's host platform, and Go cross-compiles the binary for the container architecture (`advanced.architecture`, `x86_64` by default). Apple Silicon Macs therefore compile Go natively instead of under emulation. Because cgo is disabled (`CGO_ENABLED=0`), dependencies that require cgo (such as `mattn/go-sqlite3`) do not work in the image. Target-platform steps (such as `apt-get` in `buildCommands`) still use Docker emulation when targeting a different architecture.

```ts
config: {
  go: {
    version: "1.27",                   // official golang image tag (Laravel Go 0.1 needs 1.27+)
    node: "24",                        // official node image tag
    assets: "npm ci && npm run build", // custom frontend command, or false to skip
  },
  buildCommands: [
    "apt-get update && apt-get install -y --no-install-recommends poppler-utils && rm -rf /var/lib/apt/lists/*",
  ],
},
```

`buildCommands` customizes the final runtime image (as for PHP). The frontend and Go compile stages cannot be customized.

### Build time and caching

A first build downloads modules and compiles every package: roughly a minute for a new app. Go's module cache and build cache live in local Docker BuildKit cache mounts, so subsequent builds on the same machine only recompile what changed.

Because BuildKit cache mounts stay on the builder host and are not pushed to ECR's registry cache, an ephemeral CI runner (like standard GitHub-hosted runners) downloads modules and recompiles packages on any code change. Environment-only deploys still reuse cached layers from ECR.

Without a `.dockerignore`, the first deploy writes one that excludes `node_modules/`, `public/build`, local env files, and local `storage/` files. It intentionally does not add `/app` (which would also exclude a Go package directory named `app`); if `go build -o app .` created a local binary file there, `npx sst-laravel doctor` suggests ignoring it so Docker doesn't send it in the build context.

## Graceful shutdown

ECS sends `SIGTERM` when stopping a container and sends `SIGKILL` after its stop timeout:

- **Server-only containers (`web` without background tasks):** 30-second ECS stop timeout (s6 kills after 25s). The server stops accepting connections and waits up to `SERVER_SHUTDOWN_TIMEOUT` (default 20s) for in-flight requests.
- **Containers with a queue worker, scheduler, or custom `tasks`:** 120-second ECS stop timeout (the Fargate maximum). The queue worker stops claiming jobs and finishes running ones; the scheduler waits for in-progress runs. s6 kills each process 110 seconds after telling it to stop.

Laravel Go recommends a stop timeout of more than twice your longest job's `Timeout`, so a job timing out on its final attempt still runs its `Failed` method. With 110 seconds available, keep job timeouts under 55 seconds. A job killed mid-deploy is picked up by another worker roughly a minute later as one attempt.

ECS's stop timeout covers the whole container, and each process gets its own shutdown window once told to stop. A task that depends on `laravel-server` stops **before** the server, delaying the server's shutdown — keep such tasks quick to stop so ECS doesn't kill the container before requests drain.

## Commands and local development

Run framework commands inside a running container:

```bash
npx sst-laravel command:run --stage production migrate:status
npx sst-laravel command:run --stage production --service queue queue:failed
```

`command:run` prefixes commands with `app` automatically when run in a Laravel Go folder (or one whose `sst.config.ts` has `type: "go"`). Pass `--runtime go` from another directory, or `--raw` for arbitrary shell commands.

In `sst dev`, services run from your app folder using `go run .`: `go run .` for `web`, and `go run . queue:work` or `go run . schedule:work` for workers.

## Unsupported options and limitations

### Options that fail with `type: "go"`

These options throw an error during deploy:

- `reverb` (Laravel Go's `reverb:start` is for local development only)
- `config.php`, `config.opcache`, `config.phpExtensions`
- `config.rust` (and `config.go` has no `binary` option; main is the module root)
- `config.environment.inImage`
- `web.horizon` and `workers[].horizon` (use `queue` instead)
- `web.accessLogs` (no nginx; use [`web.loadBalancer.accessLogs`](load-balancer.md#access-logs-in-s3) instead)

### Not supported yet

- Reverb (`reverb`), which Laravel Go runs for local development only.
- Inertia server-side rendering (requires Node.js alongside the binary at runtime).
- Dependencies requiring cgo, and customizing the Go or frontend build stages.
- Exporting compiled Go packages to ECR's registry cache for ephemeral CI runners.
