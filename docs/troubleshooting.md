# Troubleshooting

## The app isn't healthy after a deploy

1. Run `npx sst-laravel status --stage <stage> --wait` to see the expected service revisions from `deployment: app.deployment`, private ECR image availability, and the `/up` health check, in one view. It checks the URL the last `sst-laravel deploy` of the stage saved; pass `--url <url>` to check another address. A 502 or 503 in the first minutes after a deploy only means the new tasks are still starting.
1. Run `npx sst-laravel logs web --stage <stage> --no-follow` to see recent errors. It reads the log groups, so it works even when no task is running.
1. Run `npx sst-laravel status --stage <stage> --since 1h` to see the tasks that stopped, why, and their exit codes.

The usual causes are a missing `APP_KEY`, wrong environment variable names, a database the containers can't reach, a wrong health check path, or AWS keys in the environment file (see [below](#cd-aws-credentials-are-not-configured)).

## The deploy fails with "rolled back to the previous revision"

```
[FIX] MyLaravelApp-Web: the deployment of MyLaravelApp-Web-Task:43 failed and ECS rolled back to the previous revision: ...
```

The new tasks kept failing to start or failing their health checks, so the ECS deployment circuit breaker put the previous revision back. The app still answers, from the previous revision, but your changes are not running. Check the logs of the failing service (`npx sst-laravel logs <web|reverb|worker name> --stage <stage> --no-follow`) and why its tasks stopped (`npx sst-laravel status --stage <stage> --since 1h`), fix the cause, and deploy again. In the ECS console, the service's **Deployments** tab shows the failed deployment and its reason.

## "older than ServerSideUp v5" during the build

```
The serversideup/php base image is older than ServerSideUp v5, probably a copy Docker downloaded before. ...
```

Docker built the web image on a copy of the base image it downloaded before ServerSideUp v5. That copy starts the background processes from another folder, so it would skip them. Pull the current image for the PHP version of `config.php` (8.4 by default), then deploy again:

```bash
docker pull serversideup/php:8.4-fpm-nginx
```

## https:// times out on the load balancer address

Without a domain, the load balancer only listens on port 80, so `https://<load-balancer>` times out. Use `http://`, or add a domain (`web.domain`) to get HTTPS.

## "failed to configure registry cache importer" during the build

```
ERROR: failed to configure registry cache importer: ...: not found
```

This shows on the first deploy of a stage. SST points Docker at a build cache in your registry, and the cache doesn't exist until a build has run. The build continues without it, and the message goes away on the next deploy.

## The deploy says "not logged in" or uses the wrong account

The commands use the AWS CLI's credentials. With several named profiles, export `AWS_PROFILE=<name>` so `sst-laravel doctor`, `deploy`, `status`, and `sst` itself all use the same one, and log in with `aws sso login --profile <name>`. `npx sst-laravel doctor` shows the account and profile in use. To set up a login for the first time, see [AWS access](getting-started.md#aws-access).

## Assets load over HTTP instead of HTTPS

SST Laravel puts the container behind a load balancer, so your application must trust the load balancer as a proxy. Otherwise generated URLs and assets may use `http://` instead of `https://`, and client IP detection returns the load balancer's IP.

- **PHP (`bootstrap/app.php`):**
  ```php
  ->withMiddleware(function (Middleware $middleware) {
      $middleware->trustProxies(at: '*');
  })
  ```
- **Laravel Rust (`src/app.rs`):** `middleware.trust_proxies(["10.0.0.0/8"]);` (see [Laravel Rust](rust.md#app-code-requirements)).
- **Laravel Go (`bootstrap/app.go`):** `m.Proxies = []string{"10.0.0.0/8"}` (see [Laravel Go](go.md#app-code-requirements)).

## loadBalancer does not take "rules"

```
[sst-laravel] web.loadBalancer does not take "rules". It takes sslPolicy, ingressCidrs, accessLogs. The SST load balancer config goes in web.advanced.loadBalancer.
```

Since version 0.6, `loadBalancer` holds the [load balancer options](load-balancer.md). The SST load balancer config (`rules`, `ports`, `domain`, `health`) moved to `advanced.loadBalancer`:

```ts
const app = new LaravelService('MyLaravelApp', {
  web: {
    advanced: {
      loadBalancer: {
        rules: [{ listen: '80/http', forward: '8080/http' }],
      },
    },
  },
});
```

You get the same error for a misspelled option, such as `ingressCidr`.

## Requests to the app time out

If this started after you set `loadBalancer.ingressCidrs`, the load balancer only accepts traffic from the ranges in that list. Check that the list has the current ranges of your CDN or WAF, and that your domain points to the CDN or WAF and not to the load balancer. Calling the load balancer address directly times out from any other address. See [IP allowlist](load-balancer.md#ip-allowlist).

## An old client can't connect over HTTPS

The load balancer only accepts TLS 1.2 and 1.3. To support a client that needs an older version, set another policy with `loadBalancer.sslPolicy`. See [TLS policy](load-balancer.md#tls-policy).

## Failed to build sst.config.ts

In case you get the following error when running SST commands, run `npx sst-laravel install`. If this fails, temporarily rename the `sst.config.ts` file, and run `npx sst install`.

```bash
✕  Failed to build sst.config.ts
   - node_modules/@kirschbaum-development/sst-laravel/src/sst-platform.ts:11:26 Could not resolve "../../../../.sst/platform/src/components/component.js"
```

The package loads SST's components from the app's `.sst/platform`, which `sst install` creates. It expects to be installed in the app's own `node_modules`.

## CD: AWS credentials are not configured

If you are getting the following error when deploying (usually via CI/CD), the issue is usually that you have a `.env` or `.env.{stage}` that contains the `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` keys. They should be removed from the environment file and you should be relying on the IAM role to give your app permissions to access AWS resources (which is more secure anyway).

```
✕  AWS credentials are not configured. Try configuring your profile in `~/.aws/config` and setting the `AWS_PROFILE` environment variable or specifying `providers.aws.profile` in your sst.config.ts
   aws: failed to refresh cached credentials, no EC2 IMDS role found, operation error ec2imds: GetMetadata, failed to get API token, operation error ec2imds: getToken, http response error StatusCode: 400, request to EC2 IMDS failed
```

## Unknown Dockerfile flag `exclude`, or missing ECR images after an upgrade

See [upgrading from 0.7.1](deploying.md#upgrading-from-071). The old `COPY --exclude` failure comes from Pulumi's embedded validator, so updating Docker alone is insufficient. The package Dockerfiles now work with SST 4.17.1's provider without a version override. Retention must be recorded before a separate image/provider replacement; it cannot recover a digest already deleted. Deploy/status verify the exact task definitions from the deployment output and fail if a referenced private ECR image is unavailable.

## Laravel Rust and Laravel Go issues

### Every page returns `400 Bad Request` except `/up`

Laravel Rust and Laravel Go reject requests whose `Host` header does not match `APP_URL` (or its subdomains) unless other hosts are explicitly trusted. Check `APP_URL` in your env file and `config.environment.vars` — if you put a custom domain or CDN in front of the app, set `APP_URL` to that public `https://` URL. See [Laravel Rust `APP_URL`](rust.md#app_url) or [Laravel Go `APP_URL`](go.md#app_url).

### Health check fails on `/up` and ECS rolls back

Both runtimes check `/up` on the load balancer by default. Confirm your app registers `.health("/up")` in `src/app.rs` (Rust) or `Health: "/up"` in `bootstrap/app.go` (Go), or set `web.healthCheck.path` to match your health route. Run `npx sst-laravel doctor` to check.

### Redis `CrossSlot` warnings (Rust) or cache flushing empties queues (Go)

`sst.aws.Redis` runs in cluster mode by default. Create the Redis with `cluster: false`:

```ts
const redis = new sst.aws.Redis("MyRedis", { vpc, cluster: false });
```

Because ElastiCache cannot turn cluster mode off in place, migrate to a new Redis resource in two deploys. See [Laravel Rust Redis](rust.md#redis-cluster-mode) or [Laravel Go Redis](go.md#redis-cluster-mode).

### App fails at startup with missing database driver or feature

- **Laravel Rust:** Add the matching `laravel-rust` Cargo feature in `Cargo.toml` (`database-postgres`, `database-mysql`, `redis`, `sqs`, `ses`, `s3`, or `reverb`).
- **Laravel Go:** Add the matching driver to `Drivers` in `bootstrap/app.go` (for MySQL, import `go.laravel.com/db/mysql`, add `mysql.Driver`, and run `go mod tidy`). Also remove any PHP-style `DB_CONNECTION=pgsql` from your env file — in Laravel Go `DB_CONNECTION` selects a named custom connection and stops startup if unknown.

### Docker build fails on Go version mismatch, or sends gigabytes of `target/` (Rust)

- **Laravel Go:** The image compiles with `GOTOOLCHAIN=local` (Go 1.27 by default). If `go.mod` requires a newer Go version, set `config.go.version` (for example `"1.28"`). Make sure `go.sum` is committed.
- **Laravel Rust:** Ensure your `.dockerignore` includes `target` so Docker doesn't upload local Cargo build artifacts on every deploy (`npx sst-laravel doctor` checks this).
