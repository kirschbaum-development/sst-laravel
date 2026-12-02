# Laravel Rust

> **Experimental.** Laravel Rust support is new, and Laravel Rust itself is in beta (0.x). Options, defaults, and the image may change in a minor release of SST Laravel, and releases of the framework before 1.0 may change how an app is configured. Try it on a `dev` stage first, and pin the package version.

[Laravel Rust](https://laravel.com/rust) is Laravel's full-stack framework written in Rust. SST Laravel deploys a Laravel Rust app the way it deploys a PHP one: a web service, workers, and the AWS resources it links to, on Fargate in your own account. Set `type: "rust"`:

```ts
// sst.config.ts
const vpc = new sst.aws.Vpc("RustVpc");
const database = new sst.aws.Postgres("RustDB", { vpc });
const jobs = new sst.aws.Queue("Jobs");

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

`npx sst-laravel init` writes a similar setup when it finds a Laravel Rust app (a `Cargo.toml` that depends on `laravel-rust`, and no `artisan`): a linked Postgres, the web service without a domain, a `queue` worker that runs the queue worker and the scheduler, and an `infra/deploy.sh` that runs the migrations when a web container starts (see [Migrations](#migrations)).

## Get started with your agent

Start in your Laravel Rust app (the folder with `Cargo.toml`) and paste this into your coding agent:

```text
Fetch and follow the instructions at https://cdn.jsdelivr.net/npm/@kirschbaum-development/sst-laravel/docs/agent-setup.md to set up and deploy this Laravel app with SST Laravel.
```

It's the same prompt as for a PHP app. The agent recognizes a Laravel Rust app and tells you that the support is experimental. Then it installs the package and the [SST Laravel skill](../resources/boost/skills/sst-laravel/SKILL.md), checks your machine and AWS access, and looks at what your app needs: its database, queues, scheduled tasks, and the Cargo features of `laravel-rust`.

Before it changes anything, it shows you a plan: what it will create in AWS and the monthly cost, how the deploy works (the first build compiles every crate), and how to remove it. It asks what only you can decide, such as whether to add a database and where to keep your environment variables, and waits for your yes. Then it:

- runs `npx sst-laravel init` and trims what it writes to the plan, such as running the queue worker and the scheduler in the web container instead of a worker container
- creates the stage's env file, with a new `APP_KEY` from `cargo run -- key:generate --show` that it never prints
- trusts the load balancer in `src/app.rs`, and adds the Cargo features the linked resources need
- creates a Redis with `cluster: false`, and an SQS queue with long polling, when the plan has them
- deploys a `dev` stage, checks the live `/up` endpoint, and offers to move your deploys to CI

## How the app is built

The image is built from the app's source, so there's nothing to build on your machine first. `Dockerfile.rust` has three stages:

- The frontend: `npm ci && npm run build` when `package.json` has a `build` script, on Node.js 24 (`npm install` without a `package-lock.json`). With pnpm, Yarn, or Bun, set `config.rust.assets` to your build command. The install runs in the image, from the app folder only: a `file:` dependency outside it can't be installed there. It installs every dependency in `package.json`, `sst` and this package included.
- The binary: `cargo build --release` on Rust 1.100, with `--locked` when there is a `Cargo.lock`. The binary is the package's `default-run`, or else its `name`, as `cargo run` picks it, and it's installed as `app`.
- The image the containers run: Debian with the binary, `public/` (with the frontend build), `resources/views/`, `bootstrap/`, and the folders of `storage/`, without what a local copy wrote in them. Not the source code.

The build copies the app without `.sst`, `target/`, `node_modules/`, local env files (`.env`, `.env.*`, and `config.environment.file` wherever it is, and the file it links to), what a local copy wrote to `storage/`, and `.cargo/config.local.toml`, which holds settings for your own machine. None of them reaches a layer of any build stage, so they're not in the build cache SST pushes to ECR either. Other env files elsewhere in the app, such as `config/staging.env` next to `config/production.env`, aren't left out: list them in `.dockerignore`. An env file outside `.env*` is still sent to Docker as part of the app, so a change to it rebuilds the image; listing it in `.dockerignore` avoids that too.

The binary and the frontend are built on your machine's platform. The binary is cross-compiled for the containers' architecture (`advanced.architecture`, x86_64 by default), so a Mac with Apple silicon doesn't compile Rust under emulation. The few steps that run on the containers' platform, such as installing packages, still need Docker's emulation for the other architecture, as with the PHP images.

```ts
config: {
  rust: {
    version: "1.100",          // the rust image tag; Laravel Rust 0.1 needs 1.99 or later
    binary: "example-app",     // for a workspace, or a package with several binaries
    node: "24",                // the node image tag
    assets: "npm ci && npm run build:ssr", // or false for an app without a frontend
  },
  buildCommands: [
    "apt-get update && apt-get install -y --no-install-recommends poppler-utils && rm -rf /var/lib/apt/lists/*",
  ],
},
```

`buildCommands` customize the image the containers run, as for PHP. The build stages can't be changed.

### Build time and caching

A first build compiles every crate: about five minutes for a new app on a recent laptop, longer for the other architecture or a bigger app. Cargo's registry and target folders live in Docker cache mounts on the machine that builds, so the next build there only compiles the app's own crates and what changed.

Cache mounts stay on the builder: they're not part of the registry cache SST pushes to ECR. A build whose layers are all in that cache, such as a deploy that changed only the environment, reuses them on any machine, but on a CI runner that starts empty, any change to the code compiles every crate again. To keep that short, deploy from a runner that keeps its Docker state between runs.

The build context is the app folder. Without a `.dockerignore`, the first deploy writes one that leaves out `target/`, `node_modules/`, the frontend build, local env files, and what the app wrote to `storage/`. When the app has its own, make sure it leaves out `target`: otherwise every build sends Cargo's build folder, often gigabytes, to Docker. `npx sst-laravel doctor` checks it.

## What runs

| Service | Processes |
| --- | --- |
| `web` | The server (`app`), on port 8080. With `scheduler: true`, `app schedule:work`; with `queue`, `app queue:work`; and your `tasks`. |
| `workers[]` | `app queue:work` with `queue`, `app schedule:work` with `scheduler: true`, and your `tasks`. |
| `reverb` | `app reverb:start`, which needs the app's `reverb` Cargo feature. |

Every process runs as `www-data`, under s6-overlay, as in the PHP images. A custom task's command runs in the app folder; run the binary as `app`:

```ts
web: {
  tasks: {
    feeds: { command: "exec app feeds:watch", dependencies: ["laravel-server"] },
  },
},
```

The server is the `laravel-server` process of the web container, which other tasks may depend on. When it exits, the container stops and ECS replaces it, so an app that can't start, such as one with an invalid environment, doesn't restart behind the load balancer forever. In workers, the container stops when the queue worker or the scheduler exits.

### Queue workers

```ts
workers: [
  { name: "queue", queue: true },
  { name: "emails", queue: { connection: "sqs", queues: ["emails", "default"], concurrency: 8 } },
],
```

`concurrency` runs that many jobs at once in one worker, which suits jobs that wait on the network or a database.

### Stopping

ECS stops a container with `SIGTERM`, and kills it if it's still running when its stop timeout ends:

- A container that runs only the server (or Reverb) gets 30 seconds. The server stops taking connections and waits up to `SERVER_SHUTDOWN_TIMEOUT` (20 seconds by default) for the requests in progress.
- A container that runs a queue worker, the scheduler, or a task of its own gets 120 seconds, the most Fargate allows. The queue worker stops claiming jobs and finishes the ones it runs; the scheduler waits for the runs in progress. Each process is killed if it's still running 110 seconds after it was told to stop.

Laravel Rust recommends a stop timeout of more than twice your longest job's `timeout`, so a job that times out on its last attempt still runs its `failed` hook. With 110 seconds, keep job timeouts under 55 seconds; the framework's default is 60. A job killed during a deploy may be picked up by another worker about a minute later, as one attempt, if it has attempts left.

ECS's stop timeout is for the whole container, and each process has its own 110 seconds from when it's told to stop. A task that depends on `laravel-server` stops before the server, so the server is only told to stop once the task has: when both take long, ECS can kill the container before the server finishes. Keep such tasks quick to stop.

## Environment

The containers get their variables the same way as a PHP app's: SST Laravel reads `config.environment.file` or the `RemoteEnvVault`, adds the variables of the linked resources, uploads them to a private S3 bucket, and ECS sets them when a container starts. See [Environment Variables](environment-variables.md). The images never contain the environment.

Laravel Rust reads the variables of its process first, then the `.env` file, so the app gets exactly what ECS sets. The container also writes them to `.env` when it starts, so a command you run in it (`npx sst-laravel command:run`) reads the same values.

A few things differ from a PHP app:

- The env file is read the way Laravel Rust reads it ([dotenvy](https://github.com/allan2/dotenvy)): the first value of a variable wins, `$NAME` and `${NAME}` are filled in, and `#` starts a comment only after a space.
- `LOG_FORMAT=json` is set unless the environment sets `LOG_FORMAT`, so each log entry is one CloudWatch event. `config.logFormat: "text"` leaves Laravel Rust's text lines.
- `SERVER_HOST`, `SERVER_PORT`, and `APP_BASE_PATH` are left out of the environment: the image sets where the server listens and where the app is.
- `config.environment.inImage` isn't available.
- Without `config.environment.file` or `secrets`, the linked resources' variables are still uploaded. The app then needs `APP_KEY` from somewhere: set it in an env file or a `RemoteEnvVault`, never in `config.environment.vars`, whose values are visible in the task definition.

### APP_URL

Laravel Rust answers `400 Bad Request` to a request for any other host than the one in `APP_URL` (and its subdomains), unless the app trusts other hosts. A new app's `.env` has `APP_URL=http://localhost:8000`, which would break every page except `/up`, the health check, which answers any host.

So when the environment has no `APP_URL` that can work, the containers get the web service's URL: `https://<web.domain>`, or the load balancer's `http://` address without a domain. That covers a missing `APP_URL`, a local address (`localhost`, `127.0.0.1`, ...), and a value that isn't an http(s) URL, and the deploy says when it replaced one. An `APP_URL` with another public host is kept, such as the domain of a CDN in front of the app. A local address in `config.environment.vars` fails the deploy, since it can't work.

### The frontend's variables

Vite compiles the `VITE_*` variables into the JavaScript, so they're public. The frontend build gets those of the environment, after the linked resources' are added and `${...}` references are filled in, with `config.environment.vars` over the env file. For example, `VITE_REVERB_HOST="${REVERB_HOST}"` gets the Reverb host SST Laravel sets. They're build arguments, part of the image's build cache key, so a change rebuilds the frontend. Never put a secret in a `VITE_*` variable.

With a `RemoteEnvVault`, `env:push` stores the values a file's references have when you push it: `VITE_REVERB_HOST="${REVERB_HOST}"` is stored as the local `REVERB_HOST`. Set such a value to its final value, or in `config.environment.vars`.

## Linked resources

Laravel Rust connects with URLs, so linked resources set these:

| Resource | Variables |
| --- | --- |
| `sst.aws.Postgres`, `sst.aws.Mysql`, `sst.aws.Aurora` | `DB_CONNECTION` (`postgres` or `mysql`) and `DATABASE_URL`, with the password encoded |
| PlanetScale | The same, with TLS that verifies the server: `sslmode=verify-full` (Postgres) or `ssl-mode=VERIFY_IDENTITY` (MySQL), against the image's CA bundle |
| `sst.aws.Redis` | `REDIS_URL=rediss://default:<token>@<host>:6379/0` |
| `sst.aws.Queue` | `SQS_QUEUE`, the queue's URL, and `AWS_DEFAULT_REGION` |
| `sst.aws.Email` | `MAIL_MAILER=ses` and `AWS_DEFAULT_REGION` |
| `sst.aws.Bucket` | `FILESYSTEM_DISK=s3`, `AWS_BUCKET`, and `AWS_DEFAULT_REGION` |

The app needs the matching Cargo feature of `laravel-rust`: `database-postgres` or `database-mysql`, `redis`, `sqs`, `ses`, or `s3`. AWS services use the task's IAM role: Laravel Rust's AWS clients find its credentials themselves when `AWS_ACCESS_KEY_ID` is empty or unset, as in a new app's `.env`. With a queue, an email identity, or a bucket linked, `AWS_DEFAULT_REGION` is set to the region you deploy to, over the env file's: Laravel Rust takes it over the one the AWS SDK finds, and a new app's `.env` sets `us-east-1`. Set it with `envFrom` to use another region. To queue jobs in SQS, also set `QUEUE_CONNECTION=sqs`.

Create the Redis with `cluster: false`. `sst.aws.Redis` runs in cluster mode by default, where a command may only use keys of one hash slot. Laravel Rust's queue worker reads its restart signal and paused queues from the default cache store in one command, so when the cache is this Redis (`CACHE_STORE=redis`), in cluster mode that fails on every poll (`CrossSlot`): the worker logs a warning each time, and `queue:restart` and paused queues don't reach it. It still takes jobs. The deploy warns when a Redis in cluster mode is linked, unless `autoInject: false` turns off the linked resources' variables.

```ts
const redis = new sst.aws.Redis("MyRedis", { vpc, cluster: false });
```

ElastiCache can't turn cluster mode off on an existing Redis: adding `cluster: false` to it fails the deploy. When the cache uses one that already runs in cluster mode, move to a new one in two deploys:

1. Add the new Redis next to the old one, under another name, and link the new one instead: `new sst.aws.Redis("MyRedisNoCluster", { vpc, cluster: false })`. Deploy and check the app. The new one starts empty.
2. Remove the old declaration and deploy again, which deletes the old Redis and its data.

Renaming the Redis in one step does both at once. `removal: "retain"`, which `init` sets for `production`, doesn't keep a Redis: SST only retains databases, buckets, tables, and the VPC that way (`retain-all` keeps everything).

`REDIS_URL` names database 0, so the cache uses it too, instead of the `REDIS_CACHE_DB` of a new app's `.env`.

Turn on long polling for an SQS queue. Laravel Rust's worker doesn't ask for it, so SQS uses the queue's wait time, which `sst.aws.Queue` leaves at 0: each poll then asks only some of SQS's servers, often finds nothing in a queue with few messages, and the worker sleeps before the next one. In a test deploy, jobs waited up to a minute that way, and were taken at once with long polling:

```ts
const queue = new sst.aws.Queue("Jobs", {
  transform: { queue: { receiveWaitTimeSeconds: 20 } },
});
```

A worker of several queues waits on each queue in turn, up to that long, when it's empty.

`envFrom` adds or overrides variables, as for a PHP app. See [Linking Resources](linking-resources.md).

## Behind the load balancer

Laravel Rust needs to trust the load balancer, so `request.ip()` is the client's and the URLs it generates use `https://`. In `src/app.rs`, trust your VPC's address range:

```rust
.with_middleware(|middleware, _| {
    middleware.trust_proxies(["10.0.0.0/8"]);
})
```

The load balancer checks the web containers at `/up`, which the app answers once it registers the health route, as a new app's `src/app.rs` does:

```rust
.with_routing(|routing, _| {
    routing.web(routes::web::routes).health("/up");
})
```

Without it, every container fails the check and the deploy is rolled back; `npx sst-laravel doctor` checks it. `web.healthCheck` changes the rest of the check, and its `path` replaces `/up`.

## Migrations

Migrations are compiled into the binary. `init` writes an `infra/deploy.sh` that runs them from the web container when it starts, and sets it as `config.deployment.script`, so the first deploy creates the tables a new app keeps its sessions, cache, and jobs in:

```sh
cd "$APP_BASE_DIR"

if [ "$CONTAINER_TYPE" = "web" ]; then
    app migrate --force
fi
```

`CONTAINER_TYPE` is `web` in the web container and `cli` in workers and Reverb, as in the PHP images.

Every web container that starts runs the script, and Laravel Rust's `migrate` takes no lock, so two containers starting together can run the same migration at once. That's only safe while the web service runs one container: no `scaling`, or `max: 1`. A service that can scale out (`max` above 1) may run several containers when a deploy replaces them, so before you allow it, leave the script out and run the migrations once after each deploy:

```bash
npx sst-laravel command:run migrate --force --stage production
```

## Commands

```bash
npx sst-laravel command:run --stage production migrate:status
npx sst-laravel command:run --stage production --service queue queue:failed
```

`command:run` runs `app <command>` when the folder you run it from is a Laravel Rust app, or has an `sst.config.ts` with `type: "rust"`. Pass `--runtime` to choose, or `--raw` for any other command.

In `sst dev`, the services run with `cargo run` from the app folder: `cargo run` for web, and `cargo run -- queue:work` (or `schedule:work`, `reverb:start`) for the others.

## Not supported yet

- Inertia server-side rendering, which needs Node.js next to the binary.
- Changing the build stages, such as installing a system library a crate links to.
- Caching compiled dependencies in the registry cache, for CI runners that start empty.
