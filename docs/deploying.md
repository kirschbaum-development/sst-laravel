# Deploying

## What goes into the image

For PHP apps, the deploy builds a Docker image of your project folder on your machine and uploads it to a private registry (ECR) in your AWS account. The Dockerfile copies the folder as it is: it doesn't run `composer install` or `npm run build`. Before you deploy:

```bash
composer install
npm run build
```

> **Laravel Rust and Laravel Go:** Skip `composer install` and `npm run build` — `Dockerfile.rust` and `Dockerfile.go` compile the binary and build the frontend inside Docker. See [Laravel Rust](rust.md#how-the-app-is-built) and [Laravel Go](go.md#how-the-app-is-built).

`vendor/` comes from your machine, dev packages included, and needs the PHP version it was installed with (`config.php`, which `init` sets to your local version). To ship a smaller image, build in CI with `composer install --no-dev --optimize-autoloader` (see [Deploying from GitHub Actions](#deploying-from-github-actions)).

The first deploy writes a `.dockerignore` when the project has none, so the image skips `.git`, `node_modules`, every `.env*` file (the containers get their own `.env`), local SQLite databases, uploads in `storage/app`, logs, and tests. Review it and commit it. Remove `node_modules` from it if the app needs it at runtime, for example for Inertia SSR. An existing `.dockerignore` is kept as it is; only the `.sst` lines are added.

## Deploy

To deploy your application, use the `sst-laravel deploy` command. You must be authenticated with AWS in your terminal session to deploy. With several named profiles, export `AWS_PROFILE=<name>` first.

```bash
npx sst-laravel deploy --stage {stage}
npx sst-laravel deploy --stage sandbox
npx sst-laravel deploy --stage production
```

Return the expected deployment alongside your existing outputs in `sst.config.ts`:

```ts
return {
  url: app.url,
  deployment: app.deployment,
};
```

For multiple `LaravelService` components, use `deployment: [app.deployment, otherApp.deployment]`.

`sst deploy` returns as soon as ECS accepts the new revision. `sst-laravel deploy` then checks exactly the services in this output, waits for their expected task definitions to finish rolling out with running tasks, verifies every private ECR image referenced by those definitions, and checks the app URL when present. Missing services, missing images, a rollback to an older revision, and an unrelated newer revision cannot pass. A service scaled to zero cannot pass the running check. It fails after 30 minutes if the rollout has not completed. See [`deploy`](cli.md#deploy). Pass `--no-wait` to explicitly skip verification.

The check needs `ecs:DescribeServices`, `ecs:ListServiceDeployments`, `ecs:DescribeServiceRevisions`, `ecs:DescribeTaskDefinition`, and `ecr:DescribeImages`. ECR calls use the account and region in each image reference. ECS calls use the app region (`--region` overrides it); register services and external tasks from that region. Errors reading AWS fail verification. This is a point-in-time availability check, not protection against subsequent ECR lifecycle expiration or manual deletion. Public ECR and other registries are not checked.

### External ECS tasks (opt in)

The library does not discover standalone tasks or unrelated services. To check the images of a separately declared `sst.aws.Task`, explicitly register its exact task definition:

```ts
return {
  url: app.url,
  deployment: {
    ...app.deployment,
    taskDefinitions: [taskRunner.taskDefinition],
  },
};
```

This checks every container's private ECR reference, including sidecars. Digest references check that digest; tag references check the tag's current image and cannot prove immutable identity. It does not run the task, alter its lifecycle, or check application-specific environment variables or IAM permissions.

> **Note:** If you're using `RemoteEnvVault` for secrets management, you should use `sst-laravel deploy` instead of `sst deploy` directly. This ensures secrets are fetched from AWS Secrets Manager before the Docker build.

## Readiness and status

Before deploying, check that the machine and app are ready:

```bash
npx sst-laravel doctor
```

It checks the tools (including a reachable Docker daemon), the AWS login and region, the app and its dependencies and built assets, `sst.config.ts`, the stage env file, trusted proxies, and that git ignores the env files. It never prints secret values. See [`doctor`](cli.md#doctor) for the full list.

`sst-laravel deploy` checks the rollout itself. After `npx sst deploy`, or to check a stage later, run `status`. It reads the stage's expected revisions from the `deployment` output, verifies their ECR images, and checks `/up`. Use `--wait` to keep checking while ECS rolls out:

```bash
npx sst-laravel status --stage production --wait
```

It fails when the last deployment was rolled back, even though the app still answers from the previous revision. It checks the app URL that the last `sst-laravel deploy` of the stage saved, from the `url` output of `sst.config.ts`. Pass `--url <url>` to check another address.

`deploy` saves expected targets in `.sst/laravel/deployments.json` before verification, even with `--no-wait` or if the check fails. A successful infrastructure deploy without that output clears the saved targets for its stage. `status` uses that record when `.sst/outputs.json` belongs to another stage. Keep this record to recheck a failed rollout. With only `--cluster` and no stage, `status` provides cluster diagnostics based on ECS history; it explicitly reports that expected revisions and image availability were not verified.

`/up` doesn't touch the database. To check the database and the migrations:

```bash
npx sst-laravel command:run migrate:status --stage production
```

Without a domain, the app URL is the load balancer address and serves `http://` only. `https://` times out until you add a domain.

## Upgrading from 0.7.1

The package supports SST `^4.17.1` without any `docker-build` provider override. Managed web, worker, and Reverb images default to `retainOnDelete: true` so replacing an image resource cannot delete an ECR manifest still referenced by the replacement when both produce the same digest.

Upgrade in this order:

1. Update `@kirschbaum-development/sst-laravel` and add `deployment: app.deployment` to your `run()` outputs. Keep any existing SST or `docker-build` provider pins and deploy once — this records `retainOnDelete` in state on the existing image resources.
2. Only after that deployment succeeds, apply any separate SST or provider upgrade. Setting retention in the same operation that replaces an unretained image does **not** protect the old resource.
3. Verify with `npx sst-laravel deploy` (or `npx sst-laravel status --stage <stage> --wait`). If a manifest was already deleted, rebuild and push it, then recheck.

Retained image manifests remain in ECR after replacement or `sst remove` and can incur storage costs until cleaned up manually (inventory active services, standalone tasks, and rollback revisions before pruning). To opt out on a managed service, set `opts.retainOnDelete = false` in `advanced.transform.image`. Standalone `sst.aws.Task` resources are app-owned and need their own `transform.image` retention if desired.

## Removing a stage

```bash
npx sst remove --stage dev
```

It removes the stage's resources according to their retention settings. Managed image manifests are retained and may need later cleanup (see [Upgrading from 0.7.1](#upgrading-from-071)). With the config from `init`, a database and its data go too, except on `production`, where `removal: "retain"` keeps them. See the [SST docs](https://sst.dev/docs/reference/cli/#remove).

## PHP version and OPcache

The containers run PHP 8.4 unless you set `config.php`. The available versions are 8.1, 8.2, 8.3, 8.4, and 8.5. The images build on the [ServerSideUp PHP images](https://serversideup.net/open-source/docker-php/) v5, which don't support 7.4 and 8.0. OPcache is on in every container. Set `config.opcache` to `false` to turn it off:

```ts
const app = new LaravelService('MyLaravelApp', {
  config: {
    php: 8.4,
    opcache: false,
  },
});
```

## Customizing the images

Use `config.phpExtensions` (PHP apps only) to install additional PHP extensions and `config.buildCommands` to install OS packages or write configuration files in the final runtime image. Both apply to every web, worker, and Reverb image in this `LaravelService`. On [Laravel Rust](rust.md) and [Laravel Go](go.md) apps, `config.phpExtensions` fails the deploy and `config.buildCommands` runs in the final runtime stage (not the compile stages).

```ts
const app = new LaravelService('MyLaravelApp', {
  vpc,
  web: {},
  workers: [{ name: 'background', horizon: true }],
  config: {
    phpExtensions: ['imagick', 'bcmath'],
    buildCommands: [
      'apt-get update && apt-get install -y --no-install-recommends poppler-utils && rm -rf /var/lib/apt/lists/*',
      'printf "%s\\n" "upload_max_filesize=64M" "post_max_size=64M" > /usr/local/etc/php/conf.d/zz-custom.ini',
    ],
  },
});
```

Extensions are added to the ones in the ServerSideUp base image and the package's `gd` and `intl`. Specify one extension name per entry, such as `imagick` or `pdo_pgsql`; version constraints, URLs, and installer flags are not supported by this option. The package uses ServerSideUp's [extension installer](https://serversideup.net/open-source/docker-php/docs/customizing-the-image/installing-additional-php-extensions). An unsupported extension or failed installation fails the build.

Build commands run **as root, after extension installation and before application files are copied**. Each entry executes in its own `/bin/sh -c`, in array order. Files persist between entries, but `cd`, shell variables, and exports do not. A nonzero exit from an entry stops the build; join dependent commands inside an entry with `&&` so an earlier failure is not hidden by a later success. Multiline shell scripts are supported.

Supply the shell command itself, without `RUN`. Dockerfile instructions such as `COPY`, `ENV`, and `USER`, and flags such as `RUN --mount`, are not supported. Use absolute paths for files you create. The application source, generated `.env`, linked-resource variables, and `config.environment.vars` are not available at this point; these commands are for preparing the runtime. Containers still start as `www-data`.

Commands run in one cached Docker layer. Changing a command rebuilds that layer and the layers after it; changing only application files can reuse the installation layers. An omitted option or an empty array adds no extensions or commands. The package continues to manage the application copy, environment, deployment script, and background processes.

Keep secrets out of both options: Docker build arguments can appear in image metadata and build logs. For commands that need the application and its environment at container startup, use the [deployment script](#deployment-script).

## Deployment script

A deployment script runs each time a container starts. Use it for migrations, caching, and similar steps:

```ts
const app = new LaravelService('MyLaravelApp', {
  config: {
    deployment: {
      script: './infra/deploy.sh'
    },
  },
});
```

Custom deployment script example:

```bash
#!/bin/sh

# Exit on error
set -e

echo "🚀 Running Deployment Script..."

cd "$APP_BASE_DIR"

echo "🚀 Running PHP Artisan Optimize..."
php artisan optimize

echo "🚀 Running Laravel Migrations..."
php artisan migrate --force
```

Only run migrations once the stage has a persistent database. Otherwise, they have nowhere to run and the containers fail to start.

For [Laravel Rust](rust.md#migrations) and [Laravel Go](go.md#migrations), invoke `app migrate --force` when `[ "$CONTAINER_TYPE" = "web" ]` (`init` generates `infra/deploy.sh` for you). Note that Laravel Rust's `migrate` takes no database lock, so remove the startup script before scaling `web` above 1 container; Laravel Go's `migrate` holds a lock and is safe when scaling out.

## Deploying from GitHub Actions

`sst-laravel github-iam` creates an IAM role that GitHub Actions can assume through OIDC, so your workflow deploys without stored AWS keys:

```bash
npx sst-laravel github-iam --branch main
```

It creates the GitHub OIDC provider in your AWS account if it's missing, creates the role, and prints the workflow steps to add. The role trusts only your repository (detected from the git remote, or set with `--repo`) and the branch you pass (all branches by default). It gets the `AdministratorAccess` policy, so restrict the branch to the ones that should deploy. See the [CLI reference](cli.md#github-iam) for all options.

The workflow needs your environment variables. With [`RemoteEnvVault`](environment-variables.md#aws-secrets-manager-remoteenvvault), the deploy fetches them. With `config.environment.file`, write the file in a step before the deploy, from S3, 1Password, or a GitHub Actions secret: [Environment File Sources](environment-file-sources.md) has the steps.

The printed workflow deploys with `npx sst-laravel deploy`, so the job fails when ECS rolls the new revision back. A workflow that runs `npx sst deploy` stays green in that case: add a step with `npx sst-laravel status --stage production --wait` after it.

> **Laravel Rust and Laravel Go in CI:** Cargo and Go build caches live in local Docker BuildKit cache mounts and are not pushed to ECR. On ephemeral GitHub-hosted runners, any code change recompiles all dependencies from scratch. Use a runner that preserves Docker build state between runs if build times matter.
