# SST Laravel agent setup

Instructions for AI agents. Set up SST Laravel in the user's Laravel app, deploy it to AWS, and keep going until the `/up` health endpoint is healthy.

Run every command yourself. Only ask the user for what you can't do: approvals, an AWS login in the browser, or business decisions.

These rules hold from the first step to the last:

- Show the user a plan and get their yes before you write any configuration or deploy.
- Never print secret values, and never put AWS keys in `.env` files.
- Don't deploy to `production` unless the user says so.

## 1. Find the Laravel app

Work from the Laravel root: the folder with `artisan` and a `composer.json` that requires `laravel/framework`, or, for a [Laravel Rust](https://laravel.com/rust) app, the folder with a `Cargo.toml` that depends on `laravel-rust` (and no `artisan`), or, for a [Laravel Go](https://laravel.com/go) app, the folder with a `go.mod` that requires `go.laravel.com` (and no `artisan`). If you can't find any of them, stop and ask the user where the app is.

Deploy a Laravel Rust app with `type: "rust"`. `init`, `doctor`, `command:run`, `env:push`, and `env:pull` detect it. Laravel Rust support is experimental: tell the user so before the plan. The guide in step 4 has a section on Laravel Rust apps, with what changes from a PHP app; follow it, and [Laravel Rust](rust.md).

Deploy a Laravel Go app with `type: "go"`, which the same commands detect. Laravel Go support is experimental too: tell the user so before the plan. The guide in step 4 has a section on Laravel Go apps; follow it, and [Laravel Go](go.md).

## 2. Install the package

If `package.json` doesn't list `@kirschbaum-development/sst-laravel`, install it:

```bash
npm install @kirschbaum-development/sst-laravel --save
```

Install it before any `npx sst-laravel` command. Until it's installed, `npx` looks for a different, unscoped package with that name.

Keep `deployment: app.deployment` in the `run()` outputs so deploy/status can verify the expected task definitions and their ECR images. For an upgrade from 0.7.1, follow [the upgrade sequence](deploying.md#upgrading-from-071): persist image retention before a separate provider/resource replacement.

If the package is already installed, keep its version. Upgrading can change deployed infrastructure, so only upgrade when the user asks.

## 3. Install the skill for later sessions

```bash
npx sst-laravel skill:install
```

It copies the `sst-laravel` skill from the installed package and puts it where this project manages skills:

- **Laravel Boost 2.0+ set up for at least one agent** (`boost.json` lists `agents`; PHP apps only): into `.ai/skills/sst-laravel/`, then it runs `php artisan boost:update`, so Boost installs it for those agents.
- **Otherwise:** into `.agents/skills/sst-laravel/` and into the `skills` folder of every agent set up in the project (`.claude`, `.cursor`, `.gemini`, `.windsurf`, `.codex`).

Later sessions use the skill to deploy again, check the app, or fix a failed deploy. Commit the skill files so teammates get the same skill (with Boost, `.ai/skills/sst-laravel/`; Boost regenerates the agent folders). If Boost is installed but not set up, don't run `boost:install` yourself; it asks the user which agents to configure.

## 4. Follow the guide

```bash
npx sst-laravel guide
```

It prints the skill's instructions for the installed version, so you don't need to load the skill or restart. Follow them from the top: the readiness check, the plan for the user, the configuration, the first deploy, the health check, and the report at the end.

When the app needs additional PHP extensions or OS packages, use `config.phpExtensions` (extension names) and `config.buildCommands` (shell commands without a `RUN` prefix). Both apply to web, workers, and Reverb. Build commands run as root after extensions are installed and before app files or environment are copied; containers still run as `www-data`. Each entry runs in a separate shell and a nonzero exit fails the build. Use `&&` within an entry and never include secrets. See [Customizing the images](deploying.md#customizing-the-images); use `config.deployment.script` for application commands at startup. Laravel Rust and Laravel Go apps have no PHP: `config.phpExtensions` fails their deploy, while `config.buildCommands` installs OS packages in the runtime image.
