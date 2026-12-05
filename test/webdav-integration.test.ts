import { describe, expect, it } from 'vitest';
import { createMemoryCacheStore } from '../src/cache.ts';
import { TokenManager, type FetchFn } from '../src/gdrive.ts';
import { createWorkerHandler } from '../src/index.ts';
import { FOLDER_MIME, type Env, type KVNamespaceLike } from '../src/types.ts';

interface MockDriveItem {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  content: Uint8Array;
  modifiedTime: string;
  createdTime: string;
}

interface MockDriveHarness {
  fetchFn: FetchFn;
  items: Map<string, MockDriveItem>;
  oauthCalls: number;
  requests: Array<{ method: string; url: string }>;
  setNextDriveStatus: (status: number, times?: number) => void;
  setQuota: (quota: { usage: string; limit?: string }) => void;
  setPageSizeLimit: (limit: number) => void;
}

function createMockDrive(rootId = 'root'): MockDriveHarness {
  let seq = 1;
  const items = new Map<string, MockDriveItem>();
  items.set(rootId, {
    id: rootId,
    name: '',
    mimeType: FOLDER_MIME,
    parents: [],
    content: new Uint8Array(0),
    modifiedTime: '2026-12-01T00:00:00.000Z',
    createdTime: '2026-12-01T00:00:00.000Z',
  });

  const resumableSessions = new Map<
    string,
    {
      existingId: string | null;
      name: string;
      parentId: string;
      mimeType: string;
      totalLength: number;
      chunks: Uint8Array[];
      received: number;
    }
  >();

  let oauthCalls = 0;
  let injectedStatus: { status: number; remaining: number } | null = null;
  let quota: { usage: string; limit?: string } = { usage: '1000', limit: '15000' };
  let pageSizeLimit = 1000;
  const requests: Array<{ method: string; url: string }> = [];

  const toMeta = (item: MockDriveItem) => ({
    id: item.id,
    name: item.name,
    mimeType: item.mimeType,
    size: String(item.content.byteLength),
    modifiedTime: item.modifiedTime,
    createdTime: item.createdTime,
    parents: item.parents,
  });

  const concatBytes = (parts: Uint8Array[]): Uint8Array => {
    const total = parts.reduce((acc, p) => acc + p.byteLength, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.byteLength;
    }
    return out;
  };

  const parseMultipart = (
    body: Uint8Array,
    contentType: string
  ): { metadata: { name: string; parents: string[]; mimeType?: string }; content: Uint8Array } => {
    const boundaryMatch = contentType.match(/boundary=([^\s;]+)/);
    if (!boundaryMatch) throw new Error('Missing boundary');
    const boundary = `--${boundaryMatch[1]}`;
    // Use latin1 ONLY to locate ASCII boundary byte offsets (1 char == 1 byte)
    const rawIndexStr = new TextDecoder('latin1').decode(body);

    const firstBoundary = `${boundary}\r\n`;
    const firstIdx = rawIndexStr.indexOf(firstBoundary);
    const metaHeaderEnd = rawIndexStr.indexOf('\r\n\r\n', firstIdx) + 4;
    const secondBoundary = `\r\n${boundary}\r\n`;
    const secondIdx = rawIndexStr.indexOf(secondBoundary, metaHeaderEnd);
    const metaBytes = body.slice(metaHeaderEnd, secondIdx);
    const metadata = JSON.parse(new TextDecoder('utf-8').decode(metaBytes));

    const contentHeaderEnd = rawIndexStr.indexOf('\r\n\r\n', secondIdx + 2) + 4;
    const endBoundaryIdx = rawIndexStr.indexOf(`\r\n${boundary}--`, contentHeaderEnd);
    const content = body.slice(contentHeaderEnd, endBoundaryIdx);

    return { metadata, content };
  };

  const fetchFn: FetchFn = async (input, init = {}) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init.method || 'GET').toUpperCase();
    requests.push({ method, url: urlStr });

    // 1. OAuth token endpoint
    if (urlStr === 'https://oauth2.googleapis.com/token') {
      oauthCalls++;
      return new Response(
        JSON.stringify({ access_token: `token-${oauthCalls}`, expires_in: 3600 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // 2. Resumable upload chunk PUT
    if (urlStr.startsWith('https://upload.mock.local/session/')) {
      const sessionId = urlStr.split('/').pop()!;
      const session = resumableSessions.get(sessionId);
      if (!session) return new Response('Session not found', { status: 404 });

      const chunk =
        init.body instanceof Uint8Array
          ? init.body
          : new Uint8Array(await new Response(init.body).arrayBuffer());
      session.chunks.push(chunk);
      session.received += chunk.byteLength;

      if (session.received < session.totalLength) {
        return new Response(null, {
          status: 308,
          headers: { Range: `bytes=0-${session.received - 1}` },
        });
      }

      const fullContent = concatBytes(session.chunks);
      resumableSessions.delete(sessionId);
      const now = new Date().toISOString();

      if (session.existingId) {
        const existing = items.get(session.existingId)!;
        existing.content = fullContent;
        existing.mimeType = session.mimeType;
        existing.modifiedTime = now;
        return new Response(JSON.stringify(toMeta(existing)), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      const id = `file-${seq++}`;
      const created: MockDriveItem = {
        id,
        name: session.name,
        mimeType: session.mimeType,
        parents: [session.parentId],
        content: fullContent,
        modifiedTime: now,
        createdTime: now,
      };
      items.set(id, created);
      return new Response(JSON.stringify(toMeta(created)), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Inject transient error if requested
    if (injectedStatus && injectedStatus.remaining > 0) {
      injectedStatus.remaining--;
      const status = injectedStatus.status;
      return new Response(
        JSON.stringify({ error: { message: status === 429 ? 'Rate Limit Exceeded' : 'Token expired' } }),
        { status, headers: { 'Content-Type': 'application/json' } }
      );
    }

    const url = new URL(urlStr);

    // 3. About / quota endpoint
    if (url.pathname === '/drive/v3/about') {
      return new Response(JSON.stringify({ storageQuota: quota }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // All Drive /files endpoints must pass supportsAllDrives=true
    expect(url.searchParams.get('supportsAllDrives')).toBe('true');

    // 4. Upload endpoints
    if (url.pathname.startsWith('/upload/drive/v3/files')) {
      const uploadType = url.searchParams.get('uploadType');
      const existingId = url.pathname.replace('/upload/drive/v3/files', '').replace(/^\//, '') || null;
      const headers = new Headers(init.headers);

      if (uploadType === 'resumable') {
        const meta = JSON.parse(String(init.body || '{}')) as {
          name?: string;
          parents?: string[];
          mimeType?: string;
        };
        const totalLength = Number(headers.get('X-Upload-Content-Length') || '0');
        const mimeType = headers.get('X-Upload-Content-Type') || meta.mimeType || 'application/octet-stream';
        const sessionId = `sess-${seq++}`;
        resumableSessions.set(sessionId, {
          existingId,
          name: meta.name || (existingId ? items.get(existingId)!.name : 'unnamed'),
          parentId: meta.parents?.[0] || (existingId ? items.get(existingId)!.parents[0] : rootId),
          mimeType,
          totalLength,
          chunks: [],
          received: 0,
        });
        return new Response(null, {
          status: 200,
          headers: { Location: `https://upload.mock.local/session/${sessionId}` },
        });
      }

      if (uploadType === 'media' && existingId) {
        const existing = items.get(existingId);
        if (!existing) return new Response('Not Found', { status: 404 });
        const bytes =
          init.body instanceof Uint8Array
            ? init.body
            : new Uint8Array(await new Response(init.body).arrayBuffer());
        existing.content = bytes;
        existing.mimeType = headers.get('Content-Type') || existing.mimeType;
        existing.modifiedTime = new Date().toISOString();
        return new Response(JSON.stringify(toMeta(existing)), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (uploadType === 'multipart') {
        const raw =
          init.body instanceof Uint8Array
            ? init.body
            : new Uint8Array(await new Response(init.body).arrayBuffer());
        const { metadata, content } = parseMultipart(raw, headers.get('Content-Type') || '');
        const id = `file-${seq++}`;
        const now = new Date().toISOString();
        const created: MockDriveItem = {
          id,
          name: metadata.name,
          mimeType: metadata.mimeType || 'application/octet-stream',
          parents: metadata.parents,
          content,
          modifiedTime: now,
          createdTime: now,
        };
        items.set(id, created);
        return new Response(JSON.stringify(toMeta(created)), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }

    // 5. Files query (GET /drive/v3/files)
    if (url.pathname === '/drive/v3/files' && method === 'GET') {
      const q = url.searchParams.get('q') || '';
      const parentMatch = q.match(/^'((?:\\.|[^'\\])*)' in parents/);
      const parentId = parentMatch ? parentMatch[1].replace(/\\'/g, "'").replace(/\\\\/g, '\\') : '';
      const nameMatch = q.match(/and name = '((?:\\.|[^'\\])*)'/);
      const nameFilter = nameMatch
        ? nameMatch[1].replace(/\\'/g, "'").replace(/\\\\/g, '\\')
        : null;

      let matched = Array.from(items.values()).filter((item) => item.parents.includes(parentId));
      if (nameFilter !== null) {
        matched = matched.filter((item) => item.name === nameFilter);
      }
      matched.sort((a, b) => {
        const aDir = a.mimeType === FOLDER_MIME ? 0 : 1;
        const bDir = b.mimeType === FOLDER_MIME ? 0 : 1;
        if (aDir !== bDir) return aDir - bDir;
        return a.name.localeCompare(b.name);
      });

      const offset = Number(url.searchParams.get('pageToken') || '0');
      const slice = matched.slice(offset, offset + pageSizeLimit);
      const nextPageToken =
        offset + pageSizeLimit < matched.length ? String(offset + pageSizeLimit) : undefined;

      return new Response(
        JSON.stringify({ files: slice.map(toMeta), nextPageToken }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // 6. Create folder or empty file (POST /drive/v3/files)
    if (url.pathname === '/drive/v3/files' && method === 'POST') {
      const meta = JSON.parse(String(init.body || '{}')) as {
        name: string;
        mimeType: string;
        parents: string[];
      };
      const id = `item-${seq++}`;
      const now = new Date().toISOString();
      const created: MockDriveItem = {
        id,
        name: meta.name,
        mimeType: meta.mimeType || 'application/octet-stream',
        parents: meta.parents,
        content: new Uint8Array(0),
        modifiedTime: now,
        createdTime: now,
      };
      items.set(id, created);
      return new Response(JSON.stringify(toMeta(created)), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // 7. File-specific endpoints (/drive/v3/files/{id} and /copy)
    const copyMatch = url.pathname.match(/^\/drive\/v3\/files\/([^/]+)\/copy$/);
    if (copyMatch && method === 'POST') {
      const source = items.get(decodeURIComponent(copyMatch[1]));
      if (!source) return new Response('Not Found', { status: 404 });
      if (source.mimeType === FOLDER_MIME) {
        return new Response('Folders cannot be copied via Drive copy API', { status: 403 });
      }
      const meta = JSON.parse(String(init.body || '{}')) as { name?: string; parents?: string[] };
      const id = `copy-${seq++}`;
      const now = new Date().toISOString();
      const copied: MockDriveItem = {
        id,
        name: meta.name || source.name,
        mimeType: source.mimeType,
        parents: meta.parents || [...source.parents],
        content: new Uint8Array(source.content),
        modifiedTime: now,
        createdTime: now,
      };
      items.set(id, copied);
      return new Response(JSON.stringify(toMeta(copied)), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const fileMatch = url.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/);
    if (fileMatch) {
      const id = decodeURIComponent(fileMatch[1]);
      const item = items.get(id);
      if (!item) return new Response('Not Found', { status: 404 });

      if (method === 'GET' && url.searchParams.get('alt') === 'media') {
        const reqHeaders = new Headers(init.headers);
        const range = reqHeaders.get('Range');
        if (range) {
          const m = range.match(/^bytes=(\d+)-(\d*)$/);
          if (m) {
            const start = Number(m[1]);
            const end = m[2] ? Math.min(Number(m[2]), item.content.byteLength - 1) : item.content.byteLength - 1;
            const slice = item.content.slice(start, end + 1);
            return new Response(slice, {
              status: 206,
              headers: {
                'Content-Type': item.mimeType,
                'Content-Length': String(slice.byteLength),
                'Content-Range': `bytes ${start}-${end}/${item.content.byteLength}`,
              },
            });
          }
        }
        return new Response(new Uint8Array(item.content), {
          status: 200,
          headers: {
            'Content-Type': item.mimeType,
            'Content-Length': String(item.content.byteLength),
          },
        });
      }

      if (method === 'DELETE') {
        // Delete item and any descendants
        const toDelete = new Set<string>([id]);
        let changed = true;
        while (changed) {
          changed = false;
          for (const candidate of items.values()) {
            if (!toDelete.has(candidate.id) && candidate.parents.some((p) => toDelete.has(p))) {
              toDelete.add(candidate.id);
              changed = true;
            }
          }
        }
        for (const delId of toDelete) items.delete(delId);
        return new Response(null, { status: 204 });
      }

      if (method === 'PATCH') {
        const addParents = url.searchParams.get('addParents');
        const removeParents = url.searchParams.get('removeParents');
        if (removeParents) {
          item.parents = item.parents.filter((p) => p !== removeParents);
        }
        if (addParents && !item.parents.includes(addParents)) {
          item.parents.push(addParents);
        }
        const meta = JSON.parse(String(init.body || '{}')) as { name?: string };
        if (meta.name) {
          item.name = meta.name;
        }
        item.modifiedTime = new Date().toISOString();
        return new Response(JSON.stringify(toMeta(item)), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }

    return new Response(`Unhandled mock Drive request: ${method} ${urlStr}`, { status: 500 });
  };

  return {
    fetchFn,
    items,
    get oauthCalls() {
      return oauthCalls;
    },
    requests,
    setNextDriveStatus(status: number, times = 1) {
      injectedStatus = { status, remaining: times };
    },
    setQuota(q: { usage: string; limit?: string }) {
      quota = q;
    },
    setPageSizeLimit(limit: number) {
      pageSizeLimit = limit;
    },
  };
}

const AUTH_HEADER = `Basic ${Buffer.from('admin:strong-pass', 'utf8').toString('base64')}`;

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    CLIENT_ID: 'test-client-id.apps.googleusercontent.com',
    CLIENT_SECRET: 'test-client-secret',
    REFRESH_TOKEN: '1//test-refresh-token',
    USERS: '{"admin":"strong-pass"}',
    ROOT_ID: 'root',
    PATH: '/',
    NAME: 'My WebDAV',
    ...overrides,
  };
}

function setupTestEnv(rootId = 'root', envOverrides: Partial<Env> = {}) {
  const drive = createMockDrive(rootId);
  const handler = createWorkerHandler({
    fetchFn: drive.fetchFn,
    memoryStore: createMemoryCacheStore(),
    tokenManager: new TokenManager(),
  });
  const env = makeEnv({ ROOT_ID: rootId, ...envOverrides });

  const req = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (!headers.has('Authorization')) {
      headers.set('Authorization', AUTH_HEADER);
    }
    return handler.fetch(new Request(`https://dav.example.com${path}`, { ...init, headers }), env);
  };

  return { drive, handler, env, req };
}

describe('WebDAV protocol integration', () => {
  it('responds to OPTIONS with DAV capabilities', async () => {
    const { req } = setupTestEnv();
    const res = await req('/', { method: 'OPTIONS' });
    expect(res.status).toBe(200);
    expect(res.headers.get('DAV')).toBe('1, 2');
    expect(res.headers.get('Allow')).toContain('PROPFIND');
    expect(res.headers.get('Allow')).toContain('MKCOL');
    expect(res.headers.get('Accept-Ranges')).toBe('bytes');
  });

  it('supports Clash Mi backup workflow: MKCOL -> PUT -> PROPFIND -> GET -> HEAD -> DELETE', async () => {
    const { req } = setupTestEnv();

    // Create backup directory
    const mkcol = await req('/clashmi/', { method: 'MKCOL' });
    expect(mkcol.status).toBe(201);

    // Duplicate MKCOL -> 405
    const dup = await req('/clashmi/', { method: 'MKCOL' });
    expect(dup.status).toBe(405);

    // Upload backup file
    const content = 'proxy-config-backup-v1';
    const put = await req('/clashmi/backup.zip', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/zip',
        'Content-Length': String(Buffer.byteLength(content)),
      },
      body: content,
    });
    expect(put.status).toBe(201);
    expect(put.headers.get('ETag')).toBeTruthy();

    // PROPFIND Depth 1 on /clashmi/
    const pf = await req('/clashmi/', { method: 'PROPFIND', headers: { Depth: '1' } });
    expect(pf.status).toBe(207);
    const xml = await pf.text();
    expect(xml).toContain('<D:href>/clashmi/</D:href>');
    expect(xml).toContain('<D:href>/clashmi/backup.zip</D:href>');
    expect(xml).toContain(`<D:getcontentlength>${content.length}</D:getcontentlength>`);

    // GET file
    const get = await req('/clashmi/backup.zip', { method: 'GET' });
    expect(get.status).toBe(200);
    expect(await get.text()).toBe(content);
    expect(get.headers.get('Content-Type')).toBe('application/zip');

    // Range GET
    const partial = await req('/clashmi/backup.zip', {
      method: 'GET',
      headers: { Range: 'bytes=0-4' },
    });
    expect(partial.status).toBe(206);
    expect(await partial.text()).toBe('proxy');
    expect(partial.headers.get('Content-Range')).toBe(`bytes 0-4/${content.length}`);

    // HEAD file
    const head = await req('/clashmi/backup.zip', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('Content-Length')).toBe(String(content.length));
    expect(head.headers.get('ETag')).toBeTruthy();

    // Overwrite file
    const v2 = 'proxy-config-backup-v2-longer';
    const overwrite = await req('/clashmi/backup.zip', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/zip' },
      body: v2,
    });
    expect(overwrite.status).toBe(204);
    expect(await (await req('/clashmi/backup.zip')).text()).toBe(v2);

    // DELETE file
    const del = await req('/clashmi/backup.zip', { method: 'DELETE' });
    expect(del.status).toBe(204);
    expect((await req('/clashmi/backup.zip')).status).toBe(404);
  });

  it('auto-creates missing parents on PUT, rejects MKCOL with missing parent (409) or body (415)', async () => {
    const { req } = setupTestEnv();

    expect((await req('/missing/sub/', { method: 'MKCOL' })).status).toBe(409);
    expect(
      (await req('/badbody/', { method: 'MKCOL', body: 'not-allowed' })).status
    ).toBe(415);

    // PUT auto-creates nested folders
    const put = await req('/auto/nested/file.txt', {
      method: 'PUT',
      body: 'hello',
    });
    expect(put.status).toBe(201);
    expect(await (await req('/auto/nested/file.txt')).text()).toBe('hello');

    // PUT when ancestor is a regular file -> 409 Conflict
    const conflict = await req('/auto/nested/file.txt/child.txt', {
      method: 'PUT',
      body: 'nope',
    });
    expect(conflict.status).toBe(409);

    // PUT onto an existing folder -> 405 Method Not Allowed
    expect((await req('/auto/nested', { method: 'PUT', body: 'nope' })).status).toBe(405);
  });

  it('handles empty files, overwrite-to-empty truncation, If-None-Match, and UTF-8 special names', async () => {
    const { req } = setupTestEnv();

    // Create 0-byte file
    const emptyCreate = await req('/empty.txt', {
      method: 'PUT',
      headers: { 'Content-Length': '0', 'Content-Type': 'text/plain' },
    });
    expect(emptyCreate.status).toBe(201);
    const getEmpty = await req('/empty.txt');
    expect(getEmpty.status).toBe(200);
    expect(await getEmpty.text()).toBe('');
    expect(getEmpty.headers.get('Content-Length')).toBe('0');

    // Range on 0-byte file -> 416
    expect(
      (await req('/empty.txt', { headers: { Range: 'bytes=0-0' } })).status
    ).toBe(416);

    // If-None-Match: * on existing file -> 412
    expect(
      (await req('/empty.txt', { method: 'PUT', headers: { 'If-None-Match': '*' }, body: 'x' }))
        .status
    ).toBe(412);

    // Write data, then truncate back to 0 bytes
    expect((await req('/empty.txt', { method: 'PUT', body: 'non-empty' })).status).toBe(204);
    expect(await (await req('/empty.txt')).text()).toBe('non-empty');
    expect(
      (await req('/empty.txt', { method: 'PUT', headers: { 'Content-Length': '0' } })).status
    ).toBe(204);
    expect(await (await req('/empty.txt')).text()).toBe('');

    // UTF-8 + XML special chars + apostrophe (Drive query escaping!)
    const specialName = "O'Reilly & <中文> #1.txt";
    const encoded = `/${encodeURIComponent(specialName)}`;
    expect((await req(encoded, { method: 'PUT', body: 'ok' })).status).toBe(201);
    expect(await (await req(encoded)).text()).toBe('ok');

    const pf = await req('/', { method: 'PROPFIND', headers: { Depth: '1' } });
    const xml = await pf.text();
    expect(xml).toContain('O&apos;Reilly &amp; &lt;中文&gt; #1.txt');
  });

  it('uploads files larger than 5 MiB via Google Drive resumable upload chunks', async () => {
    const { req, drive } = setupTestEnv();
    const totalSize = 6 * 1024 * 1024 + 123; // > 5 MiB -> 2 chunks
    const payload = new Uint8Array(totalSize);
    for (let i = 0; i < totalSize; i += 4096) {
      payload[i] = i % 251;
    }

    const put = await req('/large.bin', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(totalSize),
      },
      body: payload,
    });
    expect(put.status).toBe(201);

    const chunkPuts = drive.requests.filter((r) => r.url.startsWith('https://upload.mock.local/session/'));
    expect(chunkPuts.length).toBe(2);

    const downloaded = new Uint8Array(await (await req('/large.bin')).arrayBuffer());
    expect(downloaded.byteLength).toBe(totalSize);
    expect(downloaded[0]).toBe(payload[0]);
    expect(downloaded[4096]).toBe(payload[4096]);
    expect(downloaded[totalSize - 1]).toBe(payload[totalSize - 1]);
  });

  it('handles MOVE and COPY including overwrite semantics, folder copy, and cycle protection', async () => {
    const { req } = setupTestEnv();

    await req('/dir1/', { method: 'MKCOL' });
    await req('/dir2/', { method: 'MKCOL' });
    await req('/dir1/a.txt', { method: 'PUT', body: 'alpha' });
    await req('/dir2/existing.txt', { method: 'PUT', body: 'old' });

    // Overwrite: F -> 412
    const blockedMove = await req('/dir1/a.txt', {
      method: 'MOVE',
      headers: {
        Destination: 'https://dav.example.com/dir2/existing.txt',
        Overwrite: 'F',
      },
    });
    expect(blockedMove.status).toBe(412);
    expect(await (await req('/dir2/existing.txt')).text()).toBe('old');

    // Overwrite: T (default) -> 204
    const moveRes = await req('/dir1/a.txt', {
      method: 'MOVE',
      headers: { Destination: 'https://dav.example.com/dir2/existing.txt' },
    });
    expect(moveRes.status).toBe(204);
    expect((await req('/dir1/a.txt')).status).toBe(404);
    expect(await (await req('/dir2/existing.txt')).text()).toBe('alpha');

    // Move onto itself -> 204 no-op
    const selfMove = await req('/dir2/existing.txt', {
      method: 'MOVE',
      headers: { Destination: 'https://dav.example.com/dir2/existing.txt' },
    });
    expect(selfMove.status).toBe(204);
    expect(await (await req('/dir2/existing.txt')).text()).toBe('alpha');

    // Reject moving folder into its own descendant -> 403
    const cycleMove = await req('/dir2/', {
      method: 'MOVE',
      headers: { Destination: 'https://dav.example.com/dir2/sub/' },
    });
    expect(cycleMove.status).toBe(403);

    // Reject cross-origin Destination -> 502
    const crossOrigin = await req('/dir2/existing.txt', {
      method: 'COPY',
      headers: { Destination: 'https://other.example.com/copy.txt' },
    });
    expect(crossOrigin.status).toBe(502);

    // Recursive folder COPY (Google Drive /copy doesn't natively copy folders)
    const folderCopy = await req('/dir2/', {
      method: 'COPY',
      headers: { Destination: 'https://dav.example.com/dir2-backup/' },
    });
    expect(folderCopy.status).toBe(201);
    expect(await (await req('/dir2-backup/existing.txt')).text()).toBe('alpha');

    // Shallow folder COPY (Depth: 0)
    const shallowCopy = await req('/dir2/', {
      method: 'COPY',
      headers: {
        Destination: 'https://dav.example.com/dir2-empty/',
        Depth: '0',
      },
    });
    expect(shallowCopy.status).toBe(201);
    expect((await req('/dir2-empty/existing.txt')).status).toBe(404);

    // Deleting a folder invalidates cached descendant paths
    expect((await req('/dir2-backup/', { method: 'DELETE' })).status).toBe(204);
    expect((await req('/dir2-backup/existing.txt')).status).toBe(404);
  });

  it('enforces ROOT_ID boundary and PATH="/dav/" cold-start routing', async () => {
    const customRootId = 'folder-restricted-123';
    const { req, drive } = setupTestEnv(customRootId, { PATH: '/dav/' });

    // Very first request must honor PATH="/dav/" (regression test for cold-start bug)
    const first = await req('/dav/', { method: 'PROPFIND', headers: { Depth: '0' } });
    expect(first.status).toBe(207);

    // /dav without trailing slash -> 301 redirect to /dav/
    const redir = await req('/dav', { method: 'GET' });
    expect(redir.status).toBe(301);
    expect(redir.headers.get('Location')).toBe('https://dav.example.com/dav/');

    // Path outside /dav/ -> 404
    expect((await req('/secret', { method: 'GET' })).status).toBe(404);

    // Upload inside /dav/ stores under customRootId, never "root"
    expect((await req('/dav/scoped.txt', { method: 'PUT', body: 'scoped' })).status).toBe(201);
    const stored = Array.from(drive.items.values()).find((i) => i.name === 'scoped.txt');
    expect(stored?.parents).toEqual([customRootId]);

    // MOVE Destination outside /dav/ -> 403
    const escapeMove = await req('/dav/scoped.txt', {
      method: 'MOVE',
      headers: { Destination: 'https://dav.example.com/outside.txt' },
    });
    expect(escapeMove.status).toBe(403);
  });

  it('handles PROPFIND pagination, unlimited quota, PROPPATCH, LOCK, UNLOCK, and HTML index', async () => {
    const { req, drive } = setupTestEnv();
    drive.setPageSizeLimit(2);
    drive.setQuota({ usage: '500' }); // Unlimited Workspace drive (no limit field)

    await req('/a.txt', { method: 'PUT', body: '1' });
    await req('/b.txt', { method: 'PUT', body: '2' });
    await req('/c.txt', { method: 'PUT', body: '3' });

    // Root PROPFIND Depth 0 includes quota-used-bytes but NOT bogus 0 quota-available-bytes
    const rootPf = await req('/', { method: 'PROPFIND', headers: { Depth: '0' } });
    const rootXml = await rootPf.text();
    expect(rootXml).toContain('<D:quota-used-bytes>500</D:quota-used-bytes>');
    expect(rootXml).not.toContain('<D:quota-available-bytes>');

    // Paginated listing returns all 3 files
    const listPf = await req('/', { method: 'PROPFIND', headers: { Depth: '1' } });
    const listXml = await listPf.text();
    expect(listXml).toContain('/a.txt');
    expect(listXml).toContain('/b.txt');
    expect(listXml).toContain('/c.txt');

    // Invalid Depth header -> 400
    expect((await req('/', { method: 'PROPFIND', headers: { Depth: '2' } })).status).toBe(400);

    // HTML directory index on GET /
    const htmlRes = await req('/', { method: 'GET' });
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('Content-Type')).toContain('text/html');
    expect(await htmlRes.text()).toContain('a.txt');

    // PROPPATCH, LOCK, UNLOCK
    const pp = await req('/a.txt', { method: 'PROPPATCH' });
    expect(pp.status).toBe(207);

    const lock = await req('/a.txt', { method: 'LOCK' });
    expect(lock.status).toBe(200);
    expect(lock.headers.get('Lock-Token')).toMatch(/^<opaquelocktoken:.+>$/);
    expect(await lock.text()).toContain('<D:lockdiscovery>');

    const unlock = await req('/a.txt', { method: 'UNLOCK' });
    expect(unlock.status).toBe(204);
  });

  it('caches OAuth tokens, retries on 401 token expiry and 429 rate limits, and uses optional KV', async () => {
    const kvMap = new Map<string, string>();
    const mockKv: KVNamespaceLike = {
      async get<T>(key: string) {
        const raw = kvMap.get(key);
        return raw ? (JSON.parse(raw) as T) : null;
      },
      async put(key: string, value: string) {
        kvMap.set(key, value);
      },
      async delete(key: string) {
        kvMap.delete(key);
      },
    };

    const { req, drive } = setupTestEnv('root', { KV: mockKv });

    await req('/item.txt', { method: 'PUT', body: 'v1' });
    const callsAfterFirst = drive.oauthCalls;
    expect(callsAfterFirst).toBe(1);

    // Subsequent calls reuse cached token
    await req('/item.txt', { method: 'GET' });
    expect(drive.oauthCalls).toBe(1);
    expect(kvMap.size).toBeGreaterThan(0);

    // Simulate expired token (401) -> refreshes token and succeeds transparently
    drive.setNextDriveStatus(401, 1);
    const after401 = await req('/item.txt', { method: 'GET' });
    expect(after401.status).toBe(200);
    expect(drive.oauthCalls).toBe(2);

    // Simulate transient 429 rate limit on Drive query -> retries and succeeds
    drive.setNextDriveStatus(429, 1);
    const after429 = await req('/nonexistent.txt', { method: 'GET' });
    expect(after429.status).toBe(404);
  });
});
