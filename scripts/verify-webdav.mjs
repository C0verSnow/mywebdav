#!/usr/bin/env node
/**
 * Live smoke test for a deployed mywebdav Cloudflare Worker.
 *
 * Usage:
 *   WEBDAV_URL="https://your-worker.workers.dev/" \
 *   WEBDAV_USER="admin" \
 *   WEBDAV_PASS="your-password" \
 *   npm run verify:live
 */

const baseUrl = (process.env.WEBDAV_URL || '').trim();
const user = process.env.WEBDAV_USER || '';
const pass = process.env.WEBDAV_PASS || '';

if (!baseUrl || !user || !pass) {
  console.error(
    'Usage: WEBDAV_URL="https://..." WEBDAV_USER="..." WEBDAV_PASS="..." npm run verify:live'
  );
  process.exit(1);
}

const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
const authHeader = `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;

async function req(path, options = {}) {
  const url = new URL(path.replace(/^\//, ''), normalizedBase).toString();
  const headers = { Authorization: authHeader, ...(options.headers || {}) };
  const res = await fetch(url, { ...options, headers });
  return { url, res, text: await res.text() };
}

function assertStatus(label, actual, expectedList) {
  if (!expectedList.includes(actual)) {
    throw new Error(`${label}: expected ${expectedList.join('/')}, got ${actual}`);
  }
  console.log(`PASS ${label} (${actual})`);
}

const probeDir = `.mywebdav-smoke-${Date.now()}`;
const fileA = `${probeDir}/hello.txt`;
const fileB = `${probeDir}/moved.txt`;
const payload = `mywebdav smoke test ${new Date().toISOString()}\n`;

try {
  // 1. Unauthenticated request must be 401 with WWW-Authenticate
  const unauth = await fetch(normalizedBase, { method: 'OPTIONS' });
  assertStatus('Unauthenticated OPTIONS -> 401', unauth.status, [401]);
  if (!unauth.headers.get('www-authenticate')) {
    throw new Error('401 response missing WWW-Authenticate header');
  }

  // 2. OPTIONS
  const opt = await req('', { method: 'OPTIONS' });
  assertStatus('OPTIONS', opt.res.status, [200]);

  // 3. PROPFIND root
  const pf = await req('', { method: 'PROPFIND', headers: { Depth: '0' } });
  assertStatus('PROPFIND / (Depth: 0)', pf.res.status, [207]);

  // 4. MKCOL probe directory
  const mkcol = await req(`${probeDir}/`, { method: 'MKCOL' });
  assertStatus(`MKCOL ${probeDir}/`, mkcol.res.status, [201]);

  // 5. PUT file
  const put = await req(fileA, {
    method: 'PUT',
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    body: payload,
  });
  assertStatus(`PUT ${fileA}`, put.res.status, [201, 204]);

  // 6. GET file and verify content
  const get = await req(fileA, { method: 'GET' });
  assertStatus(`GET ${fileA}`, get.res.status, [200]);
  if (get.text !== payload) {
    throw new Error(`GET content mismatch: expected ${JSON.stringify(payload)}, got ${JSON.stringify(get.text)}`);
  }

  // 7. MOVE file
  const destUrl = new URL(fileB, normalizedBase).toString();
  const mv = await req(fileA, { method: 'MOVE', headers: { Destination: destUrl } });
  assertStatus(`MOVE ${fileA} -> ${fileB}`, mv.res.status, [201, 204]);

  // 8. DELETE cleanup
  const del = await req(`${probeDir}/`, { method: 'DELETE' });
  assertStatus(`DELETE ${probeDir}/`, del.res.status, [204]);

  console.log('\nAll live WebDAV smoke checks passed.');
} catch (err) {
  console.error('\nSmoke test failed:', err.message);
  // Best-effort cleanup
  await req(`${probeDir}/`, { method: 'DELETE' }).catch(() => {});
  process.exit(1);
}
