# Reverb

You can deploy a dedicated Laravel Reverb service for WebSocket traffic. Reverb runs as a worker-style container using `php artisan reverb:start` (or `exec app reverb:start` in a [Laravel Rust](rust.md) app), with its own load balancer and public domain.

> **Runtime support:** Reverb works for PHP apps and [Laravel Rust](rust.md) apps (enable the `reverb` Cargo feature; its load balancer checks `/up`). It is **not supported** for [Laravel Go](go.md) (`type: "go"`), where `reverb:start` is a local development server only — use a hosted Pusher-compatible service such as Laravel Cloud's managed Reverb instead.

```ts
const app = new LaravelService('MyLaravelApp', {
  web: {
    domain: 'app.example.com',
  },

  reverb: {
    domain: {
      dns: sst.cloudflare.dns(),
      name: 'ws.example.com',
    },
  },
});

return {
  url: app.url,
  reverbUrl: app.reverbUrl,
};
```

To run Reverb with the default settings, set `reverb: true`. Check all the `reverb` options in the [API reference](api.md#reverb).

## Environment variables

When `reverb.domain` is configured, SST Laravel automatically injects the Reverb server variables:

```env
REVERB_SERVER_HOST=0.0.0.0
REVERB_SERVER_PORT=8080
REVERB_HOST=ws.example.com
REVERB_PORT=443
REVERB_SCHEME=https
```

## Load balancer hardening

Reverb has its own load balancer, hardened by default like the one of `web`. The `loadBalancer` options (`sslPolicy`, `ingressCidrs`, `accessLogs`) work on `reverb` the same way. See [Load Balancer](load-balancer.md).

## Scaling

If you enable horizontal scaling for Reverb, make sure your Laravel application is configured for Reverb scaling with Redis.
