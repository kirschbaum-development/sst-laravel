/**
 * Classifies a Laravel Rust app's `APP_URL`. Free of imports: the CLI uses
 * it without loading Pulumi, and the `EnvFile` provider, which is
 * serialized, uses it too.
 */

/**
 * What the `APP_URL` of the environment is good for: `usable` is an
 * absolute http(s) URL of a host other than this machine.
 */
export type AppUrlStatus = 'missing' | 'loopback' | 'usable' | 'invalid';

/**
 * Whether an `APP_URL` can be the app's address in production. Laravel Rust
 * answers 400 to a request for any other host than `APP_URL`'s, so a
 * `localhost` URL left from development breaks every page.
 */
export function classifyAppUrl(value: string | undefined): AppUrlStatus {
  if (value === undefined || value.trim() === '') {
    return 'missing';
  }

  // Laravel Rust reads the host from the value as written: `https:example.com`
  // or a padded value would give it another host than `new URL` finds.
  if (!/^https?:\/\/[^\s/?#@]+(?:[/?#]\S*)?$/i.test(value)) {
    return 'invalid';
  }

  let url: URL;

  try {
    url = new URL(value);
  } catch {
    return 'invalid';
  }

  const host = url.hostname.toLowerCase().replace(/\.$/, '');

  // Laravel Rust would take `user@example.com` for the host.
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !host || url.username || url.password) {
    return 'invalid';
  }

  const loopback = host === 'localhost'
    || host.endsWith('.localhost')
    || /^127\.\d+\.\d+\.\d+$/.test(host)
    || host === '0.0.0.0'
    || host === '[::1]'
    || host === '[::]'
    || /^\[::ffff:(127\.|7f)/.test(host);

  return loopback ? 'loopback' : 'usable';
}
