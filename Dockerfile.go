# syntax=docker/dockerfile:1

# The image of every service of a Laravel Go app (`type: "go"`): the app's
# binary, run by s6-overlay as www-data, like the PHP and Rust images.
#
# The binary and the frontend are built on the machine's own platform, and
# Go cross-compiles the binary for the target platform itself (CGO off), so
# building for the other architecture doesn't compile Go under emulation.
# The few RUN steps of the target platform (apt, s6-overlay, buildCommands)
# still need binfmt/QEMU for that, as the PHP and Rust images do.

ARG GO_VERSION=1.27
ARG NODE_VERSION=24
ARG DEBIAN_VERSION=trixie

########
# Assets
########
FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-${DEBIAN_VERSION}-slim AS assets

WORKDIR /app

# The app, without .sst (deployment files), the build outputs (node_modules
# and the `app` file `go build -o app .` writes; a folder named `app` is a
# package, which stays), and local env files: none of them belongs in a
# layer, and the build cache SST exports keeps the layers of every stage.
#
# In the same step, so no layer has them: SST_ENV_SOURCE (config.environment
# .file and the file it points to, one per line) is removed, and so is what
# a local copy wrote to storage (logs, uploads, sessions), keeping its
# folders, and public/hot, which `npm run dev` writes and which would make
# the app load its assets from the Vite dev server.
ARG SST_ENV_SOURCE=""
RUN --mount=type=bind,target=/app-source \
    find /app-source -mindepth 1 -maxdepth 1 ! -name .sst ! -name node_modules ! \( -name app -type f \) ! -name .env ! -name '.env.*' -exec cp -dR --preserve=mode -t /app -- {} + \
    && printf '%s\n' "$SST_ENV_SOURCE" | while IFS= read -r source; do [ -z "$source" ] || rm -f -- "/app/$source"; done \
    && if [ -d /app/storage ]; then find /app/storage -mindepth 1 ! -type d ! -name .gitignore -delete; fi \
    && rm -f /app/public/hot

# `auto` builds with npm when package.json has a `build` script, `none`
# skips the frontend, `command` runs ASSETS_COMMAND. The build gets the
# public `VITE_*` variables (SST_VITE_ENV) as its own environment, which
# Vite prefers to any .env file and doesn't expand again.
ARG ASSETS_MODE=auto
ARG ASSETS_COMMAND=""
ARG SST_VITE_ENV="{}"
RUN --mount=type=cache,target=/root/.npm,sharing=locked \
    set -eu; \
    mkdir -p public storage/app storage/logs; \
    case "$ASSETS_MODE" in \
      none) exit 0 ;; \
      command) command="$ASSETS_COMMAND" ;; \
      *) \
        if [ ! -f package.json ] || ! node -e 'process.exit(require("./package.json").scripts?.build ? 0 : 1)'; then exit 0; fi; \
        if [ -f package-lock.json ]; then command="npm ci --no-audit --no-fund && npm run build"; else command="npm install --no-audit --no-fund && npm run build"; fi ;; \
    esac; \
    node -e ' \
      const { spawnSync } = require("node:child_process"); \
      const { SST_VITE_ENV, ...env } = process.env; \
      const result = spawnSync("/bin/sh", ["-c", process.argv[1]], { stdio: "inherit", env: { ...env, ...JSON.parse(SST_VITE_ENV || "{}") } }); \
      process.exit(result.status ?? 1); \
    ' "$command"


#######
# Build
#######
FROM --platform=$BUILDPLATFORM golang:${GO_VERSION}-${DEBIAN_VERSION} AS build

ARG TARGETOS
ARG TARGETARCH

WORKDIR /app

# The source, without the frontend's files and the env file, as in the
# assets stage. Go's build cache is keyed by content, not by the files'
# times, so an older checkout never looks up to date.
ARG SST_ENV_SOURCE=""
RUN --mount=type=bind,target=/app-source \
    find /app-source -mindepth 1 -maxdepth 1 ! -name .sst ! -name node_modules ! \( -name app -type f \) ! -name .env ! -name '.env.*' -exec cp -dR --preserve=mode -t /app -- {} + \
    && printf '%s\n' "$SST_ENV_SOURCE" | while IFS= read -r source; do [ -z "$source" ] || rm -f -- "/app/$source"; done \
    && if [ -d /app/storage ]; then find /app/storage -mindepth 1 ! -type d ! -name .gitignore -delete; fi \
    && rm -f /app/public/hot

# The module root is the app's main package (`main.go`), as `go build -o
# app .` builds it. The modules and the build cache live in cache mounts.
# GOTOOLCHAIN=local: the image's Go builds the app, or the build says which
# version go.mod needs (config.go.version). No VCS stamp: the image has no
# .git, or one owned by another user.
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    set -eu; \
    if [ ! -f go.mod ]; then echo "sst-laravel: the app has no go.mod. A Laravel Go app's go.mod is in its root folder." >&2; exit 1; fi; \
    if ! CGO_ENABLED=0 GOOS="$TARGETOS" GOARCH="$TARGETARCH" GOTOOLCHAIN=local \
      go build -trimpath -buildvcs=false -ldflags='-s -w' -o /out/app .; then \
      echo "sst-laravel: building the app with Go $(go env GOVERSION) failed. If go.mod needs a newer Go, set config.go.version." >&2; exit 1; \
    fi

##########
# S6 Build
##########
FROM debian:${DEBIAN_VERSION}-slim AS s6-build

ARG CONF_PATH
ARG S6_DIR='/opt/s6/'
ARG S6_SRC_URL="https://github.com/just-containers/s6-overlay/releases/download"

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl xz-utils \
    && rm -rf /var/lib/apt/lists/*

COPY --chmod=755 $CONF_PATH /

RUN s6-install.sh

############
# BASE IMAGE
############
FROM debian:${DEBIAN_VERSION}-slim AS base

ARG CONF_PATH

LABEL authors="Kirschbaum"
LABEL maintainer="Kirschbaum"

# The app talks TLS with Go's crypto/tls, which reads the system's CA
# certificates, and loads time zones from tzdata. procps gives a shell in
# the container (`sst-laravel ssh`) ps and kill.
RUN apt-get update \
    && apt-get upgrade -y \
    && apt-get install -y --no-install-recommends ca-certificates procps tzdata \
    && rm -rf /var/lib/apt/lists/*

# The entrypoint and s6-overlay, as in the PHP worker image.
COPY --chmod=755 $CONF_PATH /
COPY --from=s6-build /opt/s6/ /

# Runtime customization stays before the app copy so app changes reuse it.
# The component quotes each command for its own shell and stops on failure.
ARG BUILD_COMMANDS=""
RUN /bin/sh -c "$BUILD_COMMANDS"

##############
# Deploy image
##############
FROM base AS deploy

ARG CUSTOM_CONF_PATH
ARG DEPLOY_PATH=/.sst/laravel/deploy
ARG CONTAINER_TYPE=web

# The server listens on every interface, on the port the load balancer
# forwards to. APP_ENV is left unset (Laravel Go then runs as production),
# so the environment's own APP_ENV applies. Laravel Go reads .env from the
# working directory, where s6 starts every process; APP_BASE_PATH points
# public/ and storage/ there wherever a command starts.
ENV CONTAINER_TYPE=${CONTAINER_TYPE} \
    APP_BASE_DIR=/var/www/html \
    APP_BASE_PATH=/var/www/html \
    SERVER_HOST=0.0.0.0 \
    SERVER_PORT=8080 \
    S6_KILL_GRACETIME=3000 \
    S6_BEHAVIOUR_IF_STAGE2_FAILS=2

WORKDIR /var/www/html

# What the binary reads at runtime: the frontend build and storage, which
# it writes to. The views, migrations, and schema are compiled into it. No
# source code.
COPY --from=assets /app/public ./public
COPY --from=assets --chown=www-data:www-data /app/storage ./storage
COPY --from=build /out/app /usr/local/bin/app

# ECS sets the environment variables; the container writes them to this
# file when it starts (45-sst-laravel-env.sh), so commands run in the
# container read the same values. The image never carries the environment.
RUN printf '%s\n' '# sst-laravel: ECS sets the environment variables. The container writes them here when it starts.' > .env \
    && chmod 600 .env \
    && chown www-data:www-data /var/www/html .env \
    && chown -R www-data:www-data /run

COPY --chmod=755 $DEPLOY_PATH/45-sst-laravel-env.sh /etc/entrypoint.d/45-sst-laravel-env.sh
COPY --chmod=755 $DEPLOY_PATH/60-deploy.sh /etc/entrypoint.d/60-deploy.sh

# This service's generated s6-overlay services. It comes last so every
# layer above is the same for all services and comes from the build cache.
RUN test -n "$CUSTOM_CONF_PATH"
COPY --chmod=755 $CUSTOM_CONF_PATH /

USER www-data

EXPOSE 8080

ENTRYPOINT ["entrypoint.sh"]

# s6-overlay shuts down gracefully on SIGTERM; its SIGQUIT handler is empty.
STOPSIGNAL SIGTERM

CMD ["/init"]
