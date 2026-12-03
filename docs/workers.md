# Workers

Beyond HTTP requests, you can set up one or more `workers` for your Laravel application. Workers are meant to run background commands like Laravel Horizon, the Laravel Scheduler, or any background command you may need to run.

SST Laravel automatically deploys and configures worker containers running your configured commands. Check all the `workers` options in the [API reference](api.md#workers).

## Running the Laravel scheduler

```ts
const app = new LaravelService('MyLaravelApp', {
  workers: [
    {
      name: 'scheduler',
      scheduler: true,
    },
  ],
});
```

For PHP apps, `scheduler: true` runs `php artisan schedule:run` at the start of every minute. For [Laravel Rust](rust.md) and [Laravel Go](go.md) apps, it runs `app schedule:work` (which runs due tasks every minute and waits for in-progress runs when the container stops).

## Running a queue worker

`queue` runs `php artisan queue:work`, or `app queue:work` in a [Laravel Rust](rust.md) or [Laravel Go](go.md) app. `true` works the app's default connection and queue; pass the connection and the queues to work, in priority order:

```ts
const app = new LaravelService('MyLaravelApp', {
  workers: [
    {
      name: 'queue',
      queue: { connection: 'sqs', queues: ['high', 'default'] },
    },
  ],
});
```

When the queue worker exits, the container stops, so ECS replaces it, as with Horizon. In a Laravel Rust or Go app, `concurrency` runs several jobs at once in one worker.

## Running Laravel Horizon

> **PHP apps only.** Setting `horizon` fails on [Laravel Rust](rust.md) and [Laravel Go](go.md) apps — use `queue` instead.

```ts
const app = new LaravelService('MyLaravelApp', {
  workers: [
    {
      name: 'horizon',
      horizon: true,
    },
  ],
});
```

## Running custom commands

```ts
const app = new LaravelService('MyLaravelApp', {
  workers: [
    {
      name: 'worker',
      tasks: {
        'queue': {
          command: 'php artisan queue:work',
        },
        'pulse': {
          command: 'php artisan pulse:work',
        },
      },
    },
  ],
});
```

For the scheduler, set `scheduler: true` rather than a `php artisan schedule:work` task: `schedule:work` writes the output and errors of the tasks together, so a log line a task writes ends up after its unfinished "Running" line, and isn't JSON any more.

Each task runs as `www-data` under [s6-overlay](https://github.com/just-containers/s6-overlay), which restarts it in place when it exits. Task names can use letters, numbers, `.`, `_`, and `-`. Names that s6-overlay or the images already use (`user`, `user2`, `base`, `top`, `fix-attrs`, `legacy-cont-init`, `legacy-services`, `nginx`, `php-fpm`, or anything starting with `s6rc-`) are rejected.

To start a task only after another one, list it in `dependencies`. A task can depend on the other tasks of the same container (including `laravel-horizon`, `laravel-scheduler`, and `laravel-queue` when enabled), on `nginx` and `php-fpm` in a PHP web container, or on `laravel-server` in a [Laravel Rust](rust.md) or [Laravel Go](go.md) web container. The deploy fails before building anything when a dependency names a service the container doesn't have:

```ts
tasks: {
  'pulse': {
    command: 'php artisan pulse:work',
    dependencies: ['queue'],
  },
},
```

## When a process exits

- In workers, when Horizon, the scheduler, or the queue worker exits, the container stops with the process's exit code, so ECS replaces the task. A deploy whose new worker process keeps exiting therefore fails and is rolled back, instead of looking healthy while the process restarts over and over.
- In a [Laravel Rust](rust.md) or [Laravel Go](go.md) web container, when the HTTP server (`laravel-server`) exits, the container also stops so ECS replaces it.
- Custom `tasks`, Reverb, and background processes in the web container are restarted in place by s6, so a background crash never interrupts HTTP traffic.

## Background processes in the web container

For smaller applications, you can run Horizon (PHP), the scheduler, a queue worker, or any custom long-running command inside the web container instead of paying for a dedicated worker service. The `web` block accepts the same `horizon`, `scheduler`, `queue`, and `tasks` options as `workers[]`:

```ts
const app = new LaravelService('MyLaravelApp', {
  web: {
    domain: 'app.example.com',
    horizon: true,
    scheduler: true,
    tasks: {
      pulse: {
        command: 'php artisan pulse:work',
      },
    },
  },
});
```

A few things to keep in mind:

- Background processes share the web container's CPU and memory with the HTTP server. If they need dedicated resources, use a `workers` entry instead.
- In the web container, s6 restarts background processes in place, so a crash never interrupts HTTP traffic. See [When a process exits](#when-a-process-exits).
- In a [Laravel Rust](rust.md) or [Laravel Go](go.md) app, adding `queue`, `scheduler`, or `tasks` to `web` increases the container's ECS stop timeout from 30 seconds to 120 seconds so in-flight jobs can finish cleanly.
- If the web service scales beyond one container, every replica runs these processes. Queues handle this fine (shared queue), but scheduled jobs should use `onOneServer()` (PHP), `on_one_runner()` (Rust), or `OnOneRunner` (Go) backed by a shared cache store to avoid running more than once.
