import * as fs from 'fs';
import * as path from 'path';

/**
 * Copies the deployment script (`config.deployment.script`) to where the
 * images pick it up, `<deployPath>/60-deploy.sh`. Without one, it writes a
 * script that does nothing, so the Docker COPY step never fails.
 */
export function stageDeploymentScript(absSitePath: string, script: string | undefined, deployPath: string): void {
  const destination = path.resolve(deployPath, '60-deploy.sh');

  fs.mkdirSync(deployPath, { recursive: true });

  if (script) {
    const source = path.resolve(absSitePath, script);

    if (fs.existsSync(source)) {
      fs.copyFileSync(source, destination);
      fs.chmodSync(destination, 0o755);
      return;
    }
  }

  fs.writeFileSync(destination, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(destination, 0o755);
}

/**
 * Runs when a container starts, before ServerSideUp's Laravel automations
 * (which end the worker image's entrypoint loop) and the deployment script.
 * When ECS sets the app's variables (`SST_LARAVEL_ENV_KEYS` lists them), it
 * writes them to `.env` as well, quoted the way `toEnvFileContent` quotes
 * them, so code and shells that read the file find what they did when the
 * image carried it. ECS leaves out the variables with empty values, so a
 * listed variable that isn't set is written empty, as Laravel would have read
 * it. The images source it, so it returns instead of exiting.
 */
export const ENVIRONMENT_SCRIPT = `#!/bin/sh
# Written by sst-laravel. ECS sets the app's environment variables; this
# writes them to the app's .env too, on the running container only.
if [ -n "$SST_LARAVEL_ENV_KEYS" ]; then
php <<'PHP' || return 1
<?php
$lines = [];
foreach (explode(',', getenv('SST_LARAVEL_ENV_KEYS')) as $key) {
    if ($key === '') {
        continue;
    }
    $value = getenv($key);
    if ($value === false) {
        $value = '';
    }
    if (!preg_match('/[\\s"\\'$\\\\\\\\#]/', $value)) {
        $lines[] = "$key=$value";
    } elseif (strpbrk($value, "'\\r\\n") === false) {
        $lines[] = "$key='$value'";
    } else {
        $lines[] = $key . '="' . str_replace(['\\\\', '$', '"'], ['\\\\\\\\', '\\\\$', '\\\\"'], $value) . '"';
    }
}
$path = (getenv('APP_BASE_DIR') ?: '/var/www/html') . '/.env';
if (file_put_contents($path, implode("\\n", $lines) . "\\n") === false || !chmod($path, 0600)) {
    fwrite(STDERR, "sst-laravel: could not write $path\\n");
    exit(1);
}
PHP
fi
`;

/**
 * `ENVIRONMENT_SCRIPT` for the Laravel Rust image, which has no PHP: awk
 * reads the values from `ENVIRON`, as they are, and writes them the way
 * `toDotenvyFileContent` does, which Laravel Rust reads back exactly. A
 * character at a time, as awks escape `gsub` replacements differently.
 */
export const RUST_ENVIRONMENT_SCRIPT = `#!/bin/sh
# Written by sst-laravel. ECS sets the app's environment variables; this
# writes them to the app's .env too, on the running container only.
if [ -n "$SST_LARAVEL_ENV_KEYS" ]; then
env_file="\${APP_BASE_DIR:-/var/www/html}/.env"
awk -v file="$env_file" 'BEGIN {
  count = split(ENVIRON["SST_LARAVEL_ENV_KEYS"], keys, ",")
  printf "" > file
  for (i = 1; i <= count; i++) {
    key = keys[i]
    if (key == "") continue
    value = (key in ENVIRON) ? ENVIRON[key] : ""
    if (value ~ /^[A-Za-z0-9_.,:\\/@%+=-]*$/) {
      print key "=" value > file
      continue
    }
    quoted = ""
    for (j = 1; j <= length(value); j++) {
      char = substr(value, j, 1)
      if (char == "\\\\" || char == "\\"" || char == "$") quoted = quoted "\\\\" char
      else if (char == "\\n") quoted = quoted "\\\\n"
      else quoted = quoted char
    }
    print key "=\\"" quoted "\\"" > file
  }
  if (close(file) != 0) exit 1
}' && chmod 600 "$env_file" || { echo "sst-laravel: could not write $env_file" >&2; return 1; }
fi
`;

/**
 * `ENVIRONMENT_SCRIPT` for the Laravel Go image, which has no PHP: awk
 * writes each value the way `toGodotenvValue` does, which Laravel Go's
 * godotenv reads back exactly. A value it can't read back is left out, with
 * a line on stderr: Laravel Go sets the process's variables, which ECS set,
 * over the file's, so the app still gets it. A byte at a time, as mawk
 * reads bytes and awks escape `gsub` replacements differently.
 */
export const GO_ENVIRONMENT_SCRIPT = `#!/bin/sh
# Written by sst-laravel. ECS sets the app's environment variables; this
# writes them to the app's .env too, on the running container only.
if [ -n "$SST_LARAVEL_ENV_KEYS" ]; then
env_file="\${APP_BASE_DIR:-/var/www/html}/.env"
awk -v file="$env_file" 'BEGIN {
  count = split(ENVIRON["SST_LARAVEL_ENV_KEYS"], keys, ",")
  printf "" > file
  for (i = 1; i <= count; i++) {
    key = keys[i]
    if (key == "") continue
    value = (key in ENVIRON) ? ENVIRON[key] : ""
    last = substr(value, length(value), 1)
    if (value ~ /^[A-Za-z0-9_.,:\\/@%+=-]*$/) {
      print key "=" value > file
      continue
    }
    if (index(value, "\\047") == 0 && index(value, "\\r") == 0 && last != "\\\\") {
      print key "=\\047" value "\\047" > file
      continue
    }
    if (last != "\\"" && last != "\\\\") {
      quoted = ""
      for (j = 1; j <= length(value); j++) {
        char = substr(value, j, 1)
        if (char == "\\\\" || char == "\\"" || char == "$") quoted = quoted "\\\\" char
        else if (char == "\\n") quoted = quoted "\\\\n"
        else if (char == "\\r") quoted = quoted "\\\\r"
        else quoted = quoted char
      }
      print key "=\\"" quoted "\\"" > file
      continue
    }
    if (value !~ /[\\n\\r]/ && index(value, "\\302\\205") == 0 && index(value, "\\302\\240") == 0 && value !~ /^["\\047]/ && value !~ /^[ \\t\\v\\f]/ && value !~ /[ \\t\\v\\f]$/ && value !~ /[ \\t\\v\\f]#/) {
      quoted = ""
      for (j = 1; j <= length(value); j++) {
        char = substr(value, j, 1)
        quoted = quoted (char == "$" ? "\\\\$" : char)
      }
      print key "=" quoted > file
      continue
    }
    print "sst-laravel: " key " is left out of " file ": Laravel Go can\\047t read its value back from a .env file. The app still gets it from the environment." > "/dev/stderr"
  }
  if (close(file) != 0) exit 1
}' && chmod 600 "$env_file" || { echo "sst-laravel: could not write $env_file" >&2; return 1; }
fi
`;

/**
 * Writes `ENVIRONMENT_SCRIPT` where the images copy it from, or for Laravel
 * Rust and Go, `RUST_ENVIRONMENT_SCRIPT` and `GO_ENVIRONMENT_SCRIPT`.
 */
export function stageEnvironmentScript(deployPath: string, runtime: 'php' | 'rust' | 'go' = 'php'): void {
  const destination = path.resolve(deployPath, '45-sst-laravel-env.sh');

  fs.mkdirSync(deployPath, { recursive: true });
  fs.writeFileSync(destination, runtime === 'rust' ? RUST_ENVIRONMENT_SCRIPT : runtime === 'go' ? GO_ENVIRONMENT_SCRIPT : ENVIRONMENT_SCRIPT);
  fs.chmodSync(destination, 0o755);
}

/**
 * Copies the package's `conf` folder (the s6-overlay installer and the
 * entrypoint) into the build directory the worker image copies it from. The
 * s6 services are generated per service by `writeS6TaskFiles`.
 *
 * The image can't copy it from the package itself: the package lives in
 * `node_modules`, which the project's `.dockerignore` usually leaves out of
 * the build context, while `.sst/laravel` is always kept. The directory is
 * wiped first so files removed from the package don't linger.
 */
export function stageWorkerConf(packagePath: string, buildPath: string): void {
  fs.rmSync(buildPath, { recursive: true, force: true });
  fs.cpSync(path.resolve(packagePath, 'conf'), buildPath, { recursive: true });
}
