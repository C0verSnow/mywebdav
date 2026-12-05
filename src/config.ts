import type { Env, RuntimeConfig } from './types.ts';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Parse the USERS environment variable.
 *
 * Primary format: JSON object, e.g. `{"admin":"strong-password"}`.
 * Convenience fallback (only when input does not start with `{` or `[`):
 * comma-separated `user:pass` entries, e.g. `admin:secret` or `u1:p1,u2:p2`.
 *
 * Always fails closed (returns `{}`) on missing, empty, or malformed input.
 */
export function parseUsers(raw: Env['USERS']): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  if (!raw) return result;

  if (typeof raw === 'object') {
    if (Array.isArray(raw)) return result;
    for (const [key, value] of Object.entries(raw)) {
      if (!key || FORBIDDEN_KEYS.has(key) || typeof value !== 'string') continue;
      result[key] = value;
    }
    return result;
  }

  if (typeof raw !== 'string') return result;
  const trimmed = raw.trim();
  if (!trimmed) return result;

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return result;
      }
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (!key || FORBIDDEN_KEYS.has(key) || typeof value !== 'string') {
          continue;
        }
        result[key] = value;
      }
      return result;
    } catch {
      return result;
    }
  }

  // Shorthand format: "user:pass" or "user1:pass1,user2:pass2"
  for (const entry of trimmed.split(',')) {
    const item = entry.trim();
    if (!item) continue;
    const colonIndex = item.indexOf(':');
    if (colonIndex <= 0) {
      // Fail closed if any shorthand entry is malformed
      return Object.create(null);
    }
    const username = item.slice(0, colonIndex).trim();
    const password = item.slice(colonIndex + 1);
    if (!username || FORBIDDEN_KEYS.has(username)) {
      return Object.create(null);
    }
    result[username] = password;
  }

  return result;
}

/**
 * Normalize the mount path prefix so it always begins and ends with `/`.
 * Examples:
 * - undefined / "" / "/" -> "/"
 * - "dav" / "/dav" / "/dav/" -> "/dav/"
 */
export function normalizeBasePath(raw?: string): string {
  if (!raw) return '/';
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '/') return '/';
  const collapsed = trimmed.replace(/\/+/g, '/');
  const withLeading = collapsed.startsWith('/') ? collapsed : `/${collapsed}`;
  return withLeading.endsWith('/') ? withLeading : `${withLeading}/`;
}

/**
 * Resolve runtime configuration purely from `env` on every request
 * (no stale module-level singleton state).
 */
export function resolveConfig(env: Env | undefined): RuntimeConfig {
  const safeEnv = env ?? {};
  const rootId = (safeEnv.ROOT_ID ?? '').trim() || 'root';
  const name = (safeEnv.NAME ?? '').trim() || 'My WebDAV';

  return {
    clientId: (safeEnv.CLIENT_ID ?? '').trim(),
    clientSecret: (safeEnv.CLIENT_SECRET ?? '').trim(),
    refreshToken: (safeEnv.REFRESH_TOKEN ?? '').trim(),
    users: parseUsers(safeEnv.USERS),
    rootId,
    basePath: normalizeBasePath(safeEnv.PATH),
    name,
  };
}

export function getMissingDriveCredentials(config: RuntimeConfig): string[] {
  const missing: string[] = [];
  if (!config.clientId) missing.push('CLIENT_ID');
  if (!config.clientSecret) missing.push('CLIENT_SECRET');
  if (!config.refreshToken) missing.push('REFRESH_TOKEN');
  return missing;
}
