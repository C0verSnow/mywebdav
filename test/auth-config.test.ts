import { describe, expect, it } from 'vitest';
import {
  parseBasicAuth,
  sanitizeRealm,
  timingSafeEqualString,
  unauthorizedResponse,
  verifyCredentials,
} from '../src/auth.ts';
import {
  getMissingDriveCredentials,
  normalizeBasePath,
  parseUsers,
  resolveConfig,
} from '../src/config.ts';
import { createMemoryCacheStore } from '../src/cache.ts';
import { TokenManager } from '../src/gdrive.ts';
import { createWorkerHandler } from '../src/index.ts';

function basicHeader(user: string, pass: string): string {
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
}

describe('config parsing', () => {
  it('parses valid JSON USERS objects and ignores prototype keys', () => {
    const users = parseUsers('{"admin":"secret","__proto__":"bad","constructor":"bad","guest":"123"}');
    expect(users.admin).toBe('secret');
    expect(users.guest).toBe('123');
    expect(Object.keys(users)).toEqual(['admin', 'guest']);
  });

  it('fails closed on invalid JSON, arrays, or empty USERS', () => {
    expect(Object.keys(parseUsers(undefined))).toHaveLength(0);
    expect(Object.keys(parseUsers(''))).toHaveLength(0);
    expect(Object.keys(parseUsers('{invalid-json'))).toHaveLength(0);
    expect(Object.keys(parseUsers('["admin","secret"]'))).toHaveLength(0);
    expect(Object.keys(parseUsers('{"admin":123}'))).toHaveLength(0);
  });

  it('supports user:pass shorthand when not JSON', () => {
    const single = parseUsers('admin:p@ss:word');
    expect(single.admin).toBe('p@ss:word');

    const multi = parseUsers('alice:123, bob:456');
    expect(multi.alice).toBe('123');
    expect(multi.bob).toBe('456');

    expect(Object.keys(parseUsers('malformed-without-colon'))).toHaveLength(0);
  });

  it('normalizes base paths cleanly', () => {
    expect(normalizeBasePath(undefined)).toBe('/');
    expect(normalizeBasePath('')).toBe('/');
    expect(normalizeBasePath('/')).toBe('/');
    expect(normalizeBasePath('dav')).toBe('/dav/');
    expect(normalizeBasePath('/dav')).toBe('/dav/');
    expect(normalizeBasePath('//dav//sub//')).toBe('/dav/sub/');
  });

  it('detects missing Google Drive credentials', () => {
    const cfg = resolveConfig({ USERS: '{"a":"b"}' });
    expect(getMissingDriveCredentials(cfg)).toEqual([
      'CLIENT_ID',
      'CLIENT_SECRET',
      'REFRESH_TOKEN',
    ]);
  });
});

describe('Basic Auth & constant-time comparison', () => {
  it('parses valid Basic headers including UTF-8 and colons in password', () => {
    const creds = parseBasicAuth(basicHeader('用户', 'p@ss:with:colons'));
    expect(creds).toEqual({ user: '用户', pass: 'p@ss:with:colons' });

    const lowerScheme = parseBasicAuth(
      `basic   ${Buffer.from('admin:secret', 'utf8').toString('base64')}`
    );
    expect(lowerScheme).toEqual({ user: 'admin', pass: 'secret' });
  });

  it('rejects malformed, non-Basic, or control-char auth headers', () => {
    expect(parseBasicAuth(null)).toBeNull();
    expect(parseBasicAuth('Bearer token')).toBeNull();
    expect(parseBasicAuth('Basic !!!not-base64!!!')).toBeNull();
    expect(parseBasicAuth(`Basic ${Buffer.from('nocolon').toString('base64')}`)).toBeNull();
    expect(parseBasicAuth(`Basic ${Buffer.from('user:pass\n').toString('base64')}`)).toBeNull();
  });

  it('compares strings in constant time across equal and unequal lengths', async () => {
    expect(await timingSafeEqualString('secret', 'secret')).toBe(true);
    expect(await timingSafeEqualString('secret', 'Secret')).toBe(false);
    expect(await timingSafeEqualString('short', 'much-longer-secret')).toBe(false);
  });

  it('verifies credentials accurately', async () => {
    const users = parseUsers('{"admin":"s3cr3t"}');
    expect(await verifyCredentials(users, { user: 'admin', pass: 's3cr3t' })).toBe(true);
    expect(await verifyCredentials(users, { user: 'admin', pass: 'wrong' })).toBe(false);
    expect(await verifyCredentials(users, { user: 'ghost', pass: 's3cr3t' })).toBe(false);
  });

  it('always emits WWW-Authenticate with sanitized realm on 401', () => {
    expect(sanitizeRealm('My "Drive"\r\nX-Injected: 1')).toBe('My \\"Drive\\"  X-Injected: 1');
    const res = unauthorizedResponse('My "WebDAV"');
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toBe(
      'Basic realm="My \\"WebDAV\\"", charset="UTF-8"'
    );
  });
});

describe('worker auth & configuration guards', () => {
  const makeHandler = () =>
    createWorkerHandler({
      memoryStore: createMemoryCacheStore(),
      tokenManager: new TokenManager(),
      fetchFn: async () => new Response('unexpected upstream call', { status: 500 }),
    });

  it('serves /robots.txt and /favicon.ico without auth', async () => {
    const handler = makeHandler();
    const robots = await handler.fetch(new Request('https://dav.example.com/robots.txt'), {});
    expect(robots.status).toBe(200);
    expect(await robots.text()).toContain('Disallow: /');

    const fav = await handler.fetch(new Request('https://dav.example.com/favicon.ico'), {});
    expect(fav.status).toBe(204);
  });

  it('returns 500 when USERS is missing', async () => {
    const handler = makeHandler();
    const res = await handler.fetch(new Request('https://dav.example.com/', { method: 'OPTIONS' }), {
      CLIENT_ID: 'cid',
      CLIENT_SECRET: 'csec',
      REFRESH_TOKEN: 'rtok',
    });
    expect(res.status).toBe(500);
    expect(await res.text()).toContain('USERS');
  });

  it('returns 401 with WWW-Authenticate for missing or invalid credentials', async () => {
    const handler = makeHandler();
    const env = {
      USERS: '{"admin":"secret"}',
      CLIENT_ID: 'cid',
      CLIENT_SECRET: 'csec',
      REFRESH_TOKEN: 'rtok',
    };

    const missing = await handler.fetch(new Request('https://dav.example.com/', { method: 'OPTIONS' }), env);
    expect(missing.status).toBe(401);
    expect(missing.headers.get('WWW-Authenticate')).toContain('Basic realm=');

    const invalid = await handler.fetch(
      new Request('https://dav.example.com/', {
        method: 'OPTIONS',
        headers: { Authorization: basicHeader('admin', 'wrong') },
      }),
      env
    );
    expect(invalid.status).toBe(401);
    expect(invalid.headers.get('WWW-Authenticate')).toContain('Basic realm=');
  });

  it('returns 500 listing missing Google Drive env vars after auth succeeds', async () => {
    const handler = makeHandler();
    const res = await handler.fetch(
      new Request('https://dav.example.com/', {
        method: 'OPTIONS',
        headers: { Authorization: basicHeader('admin', 'secret') },
      }),
      { USERS: '{"admin":"secret"}' }
    );
    expect(res.status).toBe(500);
    const body = await res.text();
    expect(body).toContain('CLIENT_ID');
    expect(body).toContain('CLIENT_SECRET');
    expect(body).toContain('REFRESH_TOKEN');
  });
});
