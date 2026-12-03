# Laravel Go

> **Experimental.** Laravel Go support is new, and Laravel Go itself is in beta (0.x). Options, defaults, and the image may change in a minor release of SST Laravel, and releases of the framework before 1.0 may change how an app is configured. Try it on a `dev` stage first, and pin the package version.

[Laravel Go](https://laravel.com/go) is Laravel's full-stack framework written in Go. SST Laravel deploys a Laravel Go app the way it deploys a PHP one: a web service, workers, and the AWS resources it links to, on Fargate in your own account. Set `type: "go"`:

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

`npx sst-laravel init` writes a similar setup when it finds a Laravel Go app (a `go.mod` that requires `go.laravel.com`, and no `artisan`): a linked Postgres, the web service without a domain, a `queue` worker that runs the queue worker and the scheduler, and an `infra/deploy.sh` that runs the migrations when a web container starts (see [Migrations](#migrations)).

## Get started with your agent

Start in your Laravel Go app (the folder with `go.mod`) and paste this into your coding agent:

```text
Fetch and follow the instructions at https://cdn.jsdelivr.net/npm/@kirschbaum-development/sst-laravel/docs/agent-setup.md to set up and deploy this Laravel app with SST Laravel.
```

It's the same prompt as for a PHP app. The agent recognizes a Laravel Go app and tells you that the support is experimental. Then it installs the package and the [SST Laravel skill](../resources/boost/skills/sst-laravel/SKILL.md), checks your machine and AWS access, and looks at what your app needs: its database and the driver `bootstrap/app.go` lists, its queues, and its scheduled tasks.

Before it changes anything, it shows you a plan: what it will create in AWS and the monthly cost, how the deploy works, and how to remove it. It asks what only you can decide, such as whether to add a database and where to keep your environment variables, and waits for your yes. Then it:

- runs `npx sst-laravel init` and trims what it writes to the plan, such as running the queue worker and the scheduler in the web container instead of a worker container
- creates the stage's env file, with a new `APP_KEY` from `go run . key:generate --show` that it never prints
- trusts the load balancer in `bootstrap/app.go`, and lists the database driver the linked database needs
- creates a Redis with `cluster: false`, and an SQS queue with long polling, when the plan has them
- deploys a `dev` stage, checks the live `/up` endpoint, and offers to move your deploys to CI

## How the app is built

The image is built from the app's source, so there's nothing to build on your machine first. `Dockerfile.go` has three stages:

- The frontend: `npm ci && npm run build` when `package.json` has a `build` script, on Node.js 24 (`npm install` without a `package-lock.json`). With pnpm, Yarn, or Bun, set `config.go.assets` to your build command. The install runs in the image, from the app folder only: a `file:` dependency outside it can't be installed there. It installs every dependency in `package.json`, `sst` and this package included.
- The binary: `go build` of the module root (`main.go`), on Go 1.27, as `go build -o app .` builds it. The image's Go builds it (`GOTOOLCHAIN=local`): when `go.mod` asks for a newer Go, set `config.go.version`.
- The image the containers run: Debian with the binary, `public/` (with the frontend build), and the folders of `storage/`, without what a local copy wrote in them. Not the source code: the views, migrations, and schema are compiled into the binary, and `bootstrap/` is a Go package of the app.

The build copies the app without `.sst`, `node_modules/`, the `app` binary that `go build -o app .` writes, local env files (`.env`, `.env.*`, and `config.environment.file` wherever it is, and the file it links to), and what a local copy wrote to `storage/`. None of them reaches a layer of any build stage, so they're not in the build cache SST pushes to ECR either. Other env files elsewhere in the app, such as `config/staging.env` next to `config/production.env`, aren't left out: list them in `.dockerignore`.

The binary and the frontend are built on your machine's platform. Go cross-compiles the binary for the containers' architecture (`advanced.architecture`, x86_64 by default) itself, so a Mac with Apple silicon doesn't compile Go under emulation. The binary is built with cgo off, which Laravel Go needs no more than its SQLite driver does: a dependency that needs cgo, such as `mattn/go-sqlite3`, doesn't work in the image. The few steps that run on the containers' platform, such as installing packages, still need Docker's emulation for the other architecture, as with the PHP images.

```ts
config: {
  go: {
    version: "1.27",           // the golang image tag; Laravel Go 0.1 needs 1.27 or later
    node: "24",                // the node image tag
    assets: "npm ci && npm run build", // or false for an app without a frontend
  },
  buildCommands: [
    "apt-get update && apt-get install -y --no-install-recommends poppler-utils && rm -rf /var/lib/apt/lists/*",
  ],
},
```

`buildCommands` customize the image the containers run, as for PHP. The build stages can't be changed.

### Build time and caching

A first build downloads the modules and compiles every package: a minute or so for a new app. Go's module cache and build cache live in Docker cache mounts on the machine that builds, so the next build there only compiles what changed.

Cache mounts stay on the builder: they're not part of the registry cache SST pushes to ECR. A build whose layers are all in that cache, such as a deploy that changed only the environment, reuses them on any machine, but on a CI runner that starts empty, any change to the code downloads the modules and compiles every package again.

The build context is the app folder. Without a `.dockerignore`, the first deploy writes one that leaves out `node_modules/`, the frontend build, local env files, and what the app wrote to `storage/`. It doesn't leave out `/app`, which would also leave out a package folder named `app`: when `go build -o app .` wrote a binary there, `npx sst-laravel doctor` suggests adding the line, so the build doesn't send it to Docker.

## What runs

| Service | Processes |
| --- | --- |
| `web` | The server (`app`), on port 8080. With `scheduler: true`, `app schedule:work`; with `queue`, `app queue:work`; and your `tasks`. |
| `workers[]` | `app queue:work` with `queue`, `app schedule:work` with `scheduler: true`, and your `tasks`. |

Every process runs as `www-data`, under s6-overlay, as in the PHP images. A custom task's command runs in the app folder; run the binary as `app`:

```ts
web: {
  tasks: {
    feeds: { command: "exec app feeds:watch", dependencies: ["laravel-server"] },
  },
},
```

The server is the `laravel-server` process of the web container, which other tasks may depend on. When it exits, the container stops and ECS replaces it, so an app that can't start, such as one with an invalid environment, doesn't restart behind the load balancer forever. In workers, the container stops when the queue worker or the scheduler exits.

`reverb` isn't available: Laravel Go's `reverb:start` is a server for local development. Broadcast through a hosted Pusher-compatible service, such as Laravel Cloud's managed Reverb, and set its credentials in the environment.

### The scheduler

`scheduler: true` runs `app schedule:work`, which runs the due tasks at the start of every minute, like the `schedule:run` cron entry Laravel Go's guides describe, and waits for the runs in progress when the container stops. When the web service and a worker both run it, or the web service scales out, every copy runs the schedule: mark the tasks that should run once with `OnOneRunner`, and set `CACHE_STORE` to a store every container shares, such as `database` or `redis`.

### Queue workers

```ts
workers: [
  { name: "queue", queue: true },
  { name: "emails", queue: { connection: "sqs", queues: ["emails", "default"], concurrency: 8 } },
],
```

`concurrency` runs that many jobs at once in one worker, each in a goroutine of its own, which suits jobs that wait on the network or a database.

### Stopping

ECS stops a container with `SIGTERM`, and kills it if it's still running when its stop timeout ends:

- A container that runs only the server gets 30 seconds. The server stops taking connections and waits up to `SERVER_SHUTDOWN_TIMEOUT` (20 seconds by default) for the requests in progress.
- A container that runs a queue worker, the scheduler, or a task of its own gets 120 seconds, the most Fargate allows. The queue worker stops claiming jobs and finishes the ones it runs; the scheduler waits for the runs in progress. Each process is killed if it's still running 110 seconds after it was told to stop.

Laravel Go recommends a stop timeout of more than twice your longest job's `Timeout`, so a job that times out on its last attempt still runs its `Failed` method. With 110 seconds, keep job timeouts under 55 seconds. A job killed during a deploy is picked up by another worker about a minute later, as one attempt.

## Environment

The containers get their variables the same way as a PHP app's: SST Laravel reads `config.environment.file` or the `RemoteEnvVault`, adds the variables of the linked resources, uploads them to a private S3 bucket, and ECS sets them when a container starts. See [Environment Variables](environment-variables.md). The images never contain the environment.

Laravel Go reads the `.env` file, then sets the process's variables over it, so the app gets exactly what ECS sets. The container also writes them to `.env` when it starts, so a command you run in it reads the same values.

A few things differ from a PHP app:

- The env file is read the way Laravel Go reads it ([godotenv](https://github.com/joho/godotenv)): the last value of a variable wins, `$NAME` and `${NAME}` are filled in from the lines above it only (never from your machine's environment), single-quoted values are kept as written, and `#` starts a comment only after a space. Put a value with a `$`, such as a password, in single quotes.
- A value no quoting lets godotenv read back (one that ends with `"` or `\` and has both a `'` and a line break) is left out of the container's `.env`, with a line in its log. The app still gets it from ECS.
- `LOG_FORMAT=json` is set unless the environment sets `LOG_FORMAT`, so each log entry is one CloudWatch event. `config.logFormat: "text"` leaves Laravel Go's text lines.
- `SERVER_HOST`, `SERVER_PORT`, and `APP_BASE_PATH` are left out of the environment: the image sets where the server listens and where the app is.
- `config.environment.inImage` isn't available.
- Without `config.environment.file` or `secrets`, the linked resources' variables are still uploaded. The app then needs `APP_KEY` from somewhere: set it in an env file or a `RemoteEnvVault`, never in `config.environment.vars`, whose values are visible in the task definition.

A new app's `.env` logs to standard error (`LOG_CHANNEL=stderr`), which is what CloudWatch gets. Leave `daily` out of `LOG_CHANNEL` in production: its files stay in the container and are gone when it's replaced.

### APP_URL

In production, Laravel Go answers `400 Bad Request` to a request for any other host than the one in `APP_URL` (and its subdomains), unless the app trusts other hosts. A new app's `.env` has `APP_URL=http://localhost:8000`, which would break every page except `/up`, the health check, which answers any host.

So when the environment has no `APP_URL` that can work, the containers get the web service's URL: `https://<web.domain>`, or the load balancer's `http://` address without a domain. That covers a missing `APP_URL`, a local address (`localhost`, `127.0.0.1`, ...), and a value that isn't an http(s) URL, and the deploy says when it replaced one. An `APP_URL` with another public host is kept, such as the domain of a CDN in front of the app. A local address in `config.environment.vars` fails the deploy, since it can't work.

### The frontend's variables

Vite compiles the `VITE_*` variables into the JavaScript, so they're public. The frontend build gets those of the environment, after the linked resources' are added and `${...}` references are filled in, with `config.environment.vars` over the env file. They're build arguments, part of the image's build cache key, so a change rebuilds the frontend. Never put a secret in a `VITE_*` variable.

## Linked resources

Laravel Go connects with URLs, so linked resources set these:

| Resource | Variables |
| --- | --- |
| `sst.aws.Postgres`, `sst.aws.Mysql`, `sst.aws.Aurora` | `DATABASE_URL`, with the password encoded |
| PlanetScale | The same, with TLS that verifies the server: `sslmode=verify-full` (Postgres) or `tls=true` (MySQL) |
| `sst.aws.Redis` | `REDIS_URL=rediss://default:<token>@<host>:6379` |
| `sst.aws.Queue` | `SQS_QUEUE`, the queue's URL, and `AWS_DEFAULT_REGION` |
| `sst.aws.Email` | `MAIL_MAILER=ses` and `AWS_DEFAULT_REGION` |
| `sst.aws.Bucket` | `FILESYSTEM_DISK=s3`, `AWS_BUCKET`, and `AWS_DEFAULT_REGION` |

Unlike a Laravel Rust app, no `DB_CONNECTION`: in Laravel Go it names one of the app's own connections, and `DATABASE_URL` is the default one. Leave it out of your env file too: a value from a PHP app's habits, such as `DB_CONNECTION=pgsql`, stops the app when it starts. `npx sst-laravel doctor` flags it.

Laravel Go compiles only the database drivers `bootstrap/app.go` lists in `Drivers`, and a new app lists only PostgreSQL's. For a MySQL or Aurora MySQL database, list `mysql.Driver` instead (import `go.laravel.com/db/mysql`) and run `go mod tidy`; `npx sst-laravel doctor` checks it. Redis, SQS, SES, and S3 need nothing in the code.

AWS services use the task's IAM role: Laravel Go's AWS clients find its credentials themselves when `AWS_ACCESS_KEY_ID` is empty or unset, as in a new app's `.env`. With a queue, an email identity, or a bucket linked, `AWS_DEFAULT_REGION` is set to the region you deploy to, over the env file's: a new app's `.env` sets `us-east-1`. Set it with `envFrom` to use another region. To queue jobs in SQS, also set `QUEUE_CONNECTION=sqs`.

Create the Redis with `cluster: false`. `sst.aws.Redis` runs in cluster mode by default, which only has database 0. `REDIS_URL` then names database 0, so the cache (database 1 by default) and the queue share it, and flushing the cache empties the queue. Laravel Go connects to `REDIS_URL` as to one server, which works in cluster mode only while the Redis has one shard, as SST's default does. The deploy warns when a Redis in cluster mode is linked.

```ts
const redis = new sst.aws.Redis("MyRedis", { vpc, cluster: false });
```

ElastiCache can't turn cluster mode off on an existing Redis: adding `cluster: false` to it fails the deploy. Add a new one next to it under another name, link it instead, deploy, and remove the old one in a second deploy.

Turn on long polling for an SQS queue, as in the example at the top: Laravel Go's guides recommend it, and `sst.aws.Queue` leaves the queue's wait time at 0, so an idle worker polls more often and a job can wait longer to be picked up.

`envFrom` adds or overrides variables, as for a PHP app. See [Linking Resources](linking-resources.md).

## Behind the load balancer

Laravel Go needs to trust the load balancer, so `r.IP()` is the client's and the URLs it generates use `https://`. In `bootstrap/app.go`, trust your VPC's address range:

```go
Middleware: func(m *laravel.Middleware, cfg *config.Config) {
    m.Proxies = []string{"10.0.0.0/8"}
    // ...
},
```

The load balancer checks the web containers at `/up`, which the app answers once it registers the health route, as a new app's `bootstrap/app.go` does:

```go
Routes: laravel.Routes{
    Web:    routes.Web,
    Health: "/up",
},
```

Without it, every container fails the check and the deploy is rolled back; `npx sst-laravel doctor` checks it. `web.healthCheck` changes the rest of the check, and its `path` replaces `/up`.

## Migrations

Migrations are compiled into the binary. `init` writes an `infra/deploy.sh` that runs them from the web container when it starts, and sets it as `config.deployment.script`, so the first deploy creates the tables a new app keeps its users, sessions, cache, and jobs in:

```sh
cd "$APP_BASE_DIR"

if [ "$CONTAINER_TYPE" = "web" ]; then
    app migrate --force
fi
```

`CONTAINER_TYPE` is `web` in the web container and `cli` in workers, as in the PHP images. Laravel Go's `migrate` holds a database lock (an advisory lock on PostgreSQL, a named lock on MySQL), so web containers that start together run each migration once.

## Commands

```bash
npx sst-laravel command:run --stage production migrate:status
npx sst-laravel command:run --stage production --service queue queue:failed
```

`command:run` runs `app <command>` when the folder you run it from is a Laravel Go app, or has an `sst.config.ts` with `type: "go"`. Pass `--runtime` to choose, or `--raw` for any other command.

In `sst dev`, the services run with `go run .` from the app folder: `go run .` for web, and `go run . queue:work` (or `schedule:work`) for the others.

## Not supported yet

- Reverb (`reverb`), which Laravel Go runs for local development only.
- Inertia server-side rendering, which needs Node.js next to the binary.
- Dependencies that need cgo, and changing the build stages.
- Caching compiled packages in the registry cache, for CI runners that start empty.
