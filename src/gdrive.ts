import type { MetadataCache } from './cache.ts';
import { HttpError } from './errors.ts';
import { splitDrivePath } from './path.ts';
import {
  FOLDER_MIME,
  GOOGLE_APPS_MIME_PREFIX,
  type DriveFile,
  type DriveQuota,
  type RuntimeConfig,
} from './types.ts';

const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DRIVE_FILES_API = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3/files';
const DRIVE_ABOUT_API = 'https://www.googleapis.com/drive/v3/about';

const FILE_FIELDS = 'id,name,mimeType,size,modifiedTime,createdTime,parents,md5Checksum';
const MULTIPART_THRESHOLD = 5 * 1024 * 1024; // 5 MiB
const RESUMABLE_CHUNK_SIZE = 5 * 1024 * 1024; // 5 MiB (exact multiple of 256 KiB)
const MAX_RETRIES = 3;

export type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

interface CachedToken {
  accessToken: string;
  expiresAt: number;
}

export class TokenManager {
  private readonly cache = new Map<string, CachedToken>();
  private readonly inflight = new Map<string, Promise<string>>();

  private keyFor(config: RuntimeConfig): string {
    return `${config.clientId}\0${config.clientSecret}\0${config.refreshToken}`;
  }

  invalidate(config: RuntimeConfig): void {
    this.cache.delete(this.keyFor(config));
  }

  async getAccessToken(config: RuntimeConfig, fetchFn: FetchFn): Promise<string> {
    const key = this.keyFor(config);
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.accessToken;
    }

    const existing = this.inflight.get(key);
    if (existing) {
      return existing;
    }

    const promise = (async () => {
      try {
        const body = new URLSearchParams({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          refresh_token: config.refreshToken,
          grant_type: 'refresh_token',
        });

        const response = await fetchFn(OAUTH_TOKEN_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: body.toString(),
        });

        const data = (await response.json().catch(() => ({}))) as {
          access_token?: string;
          expires_in?: number;
          error?: string;
          error_description?: string;
        };

        if (!response.ok || !data.access_token) {
          const message =
            data.error_description || data.error || `OAuth token refresh failed (${response.status})`;
          throw new HttpError(response.status >= 400 && response.status <= 599 ? response.status : 502, message);
        }

        const ttlSeconds = Math.max(30, (Number(data.expires_in) || 3600) - 120);
        this.cache.set(key, {
          accessToken: data.access_token,
          expiresAt: Date.now() + ttlSeconds * 1000,
        });
        return data.access_token;
      } finally {
        this.inflight.delete(key);
      }
    })();

    this.inflight.set(key, promise);
    return promise;
  }
}

export function escapeDriveQuery(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function concatUint8Arrays(chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function toArrayBufferBytes(data: Uint8Array): Uint8Array<ArrayBuffer> {
  if (data.buffer instanceof ArrayBuffer) {
    return data as Uint8Array<ArrayBuffer>;
  }
  const copy = new Uint8Array(new ArrayBuffer(data.byteLength));
  copy.set(data);
  return copy;
}

export class GDriveClient {
  private readonly config: RuntimeConfig;
  private readonly cache: MetadataCache;
  private readonly tokenManager: TokenManager;
  private readonly fetchFn: FetchFn;

  constructor(
    config: RuntimeConfig,
    cache: MetadataCache,
    tokenManager: TokenManager,
    fetchFn: FetchFn = fetch
  ) {
    this.config = config;
    this.cache = cache;
    this.tokenManager = tokenManager;
    this.fetchFn = fetchFn;
  }

  private async authorizedFetch(
    url: string,
    init: RequestInit = {},
    allowAuthRetry = true
  ): Promise<Response> {
    const token = await this.tokenManager.getAccessToken(this.config, this.fetchFn);
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${token}`);

    const response = await this.fetchFn(url, { ...init, headers });

    // If Google rejects a cached access token (revoked/expired early), invalidate and retry once.
    // Only retry when body is absent or repeatable (string/Uint8Array/ArrayBuffer).
    const bodyRepeatable =
      init.body === undefined ||
      init.body === null ||
      typeof init.body === 'string' ||
      init.body instanceof Uint8Array ||
      init.body instanceof ArrayBuffer;

    if (response.status === 401 && allowAuthRetry && bodyRepeatable) {
      this.tokenManager.invalidate(this.config);
      return this.authorizedFetch(url, init, false);
    }

    return response;
  }

  private async queryFiles(params: Record<string, string>, attempt = 0): Promise<{
    files?: DriveFile[];
    nextPageToken?: string;
  }> {
    const qs = new URLSearchParams(params);
    const response = await this.authorizedFetch(`${DRIVE_FILES_API}?${qs.toString()}`);

    const payload = (await response.json().catch(() => null)) as {
      files?: DriveFile[];
      nextPageToken?: string;
      error?: { message?: string };
    } | null;

    if (!response.ok || payload?.error) {
      const errMsg = payload?.error?.message || `Google Drive API error (${response.status})`;
      const retriable =
        response.status === 429 ||
        response.status >= 500 ||
        errMsg.includes('Rate Limit') ||
        errMsg.includes('Quota exceeded');

      if (retriable && attempt < MAX_RETRIES) {
        const delayMs = 200 * Math.pow(2, attempt);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return this.queryFiles(params, attempt + 1);
      }

      throw new HttpError(
        response.status >= 400 && response.status <= 599 ? response.status : 502,
        errMsg
      );
    }

    return payload ?? { files: [] };
  }

  private rootMetadata(): DriveFile {
    return {
      id: this.config.rootId,
      name: '',
      mimeType: FOLDER_MIME,
      size: 0,
    };
  }

  /**
   * Resolve a canonical drivePath (e.g. "/" or "/docs/readme.txt") strictly
   * starting from `config.rootId`.
   */
  async getMetadata(drivePath: string): Promise<DriveFile | null> {
    const normalized =
      drivePath.length > 1 && drivePath.endsWith('/')
        ? drivePath.slice(0, -1)
        : drivePath;

    if (normalized === '/' || normalized === '') {
      return this.rootMetadata();
    }

    const cached = await this.cache.get<DriveFile>('meta', normalized);
    if (cached) return cached;

    const segments = normalized.split('/').filter(Boolean);
    let current: DriveFile = this.rootMetadata();
    let walked = '';

    for (const segment of segments) {
      if (current.mimeType !== FOLDER_MIME) {
        return null;
      }

      walked += `/${segment}`;
      let next = await this.cache.get<DriveFile>('meta', walked);
      if (!next) {
        const escapedParent = escapeDriveQuery(current.id);
        const escapedName = escapeDriveQuery(segment);
        const result = await this.queryFiles({
          includeItemsFromAllDrives: 'true',
          supportsAllDrives: 'true',
          q: `'${escapedParent}' in parents and name = '${escapedName}' and trashed = false`,
          fields: `files(${FILE_FIELDS})`,
          pageSize: '2',
        });

        if (!result.files || result.files.length === 0) {
          return null;
        }
        next = result.files[0];
        await this.cache.set('meta', walked, next);
      }
      current = next;
    }

    return current;
  }

  async listChildren(folderId: string): Promise<DriveFile[]> {
    const cached = await this.cache.get<DriveFile[]>('list', folderId);
    if (cached) return cached;

    const items: DriveFile[] = [];
    let pageToken: string | undefined;
    const escapedId = escapeDriveQuery(folderId);

    do {
      const params: Record<string, string> = {
        pageSize: '1000',
        includeItemsFromAllDrives: 'true',
        supportsAllDrives: 'true',
        q: `'${escapedId}' in parents and trashed = false`,
        fields: `nextPageToken,files(${FILE_FIELDS})`,
        orderBy: 'folder,name',
      };
      if (pageToken) {
        params.pageToken = pageToken;
      }
      const result = await this.queryFiles(params);
      if (result.files) {
        items.push(...result.files);
      }
      pageToken = result.nextPageToken;
    } while (pageToken);

    await this.cache.set('list', folderId, items);
    return items;
  }

  async getStorageQuota(): Promise<DriveQuota | undefined> {
    try {
      const response = await this.authorizedFetch(`${DRIVE_ABOUT_API}?fields=storageQuota`);
      if (!response.ok) return undefined;
      const data = (await response.json().catch(() => null)) as {
        storageQuota?: { limit?: string; usage?: string };
      } | null;

      const sq = data?.storageQuota;
      if (!sq) return undefined;

      const used = Number(sq.usage);
      if (!Number.isFinite(used)) return undefined;

      const limit = sq.limit !== undefined ? Number(sq.limit) : NaN;
      if (Number.isFinite(limit) && limit >= 0) {
        return { used, available: Math.max(0, limit - used) };
      }
      // Unlimited Google Workspace drives omit `limit`; do not report 0 available bytes!
      return { used };
    } catch {
      return undefined;
    }
  }

  async downloadFile(file: DriveFile, rangeHeader: string | null): Promise<Response> {
    if (
      file.mimeType.startsWith(GOOGLE_APPS_MIME_PREFIX) &&
      file.mimeType !== FOLDER_MIME
    ) {
      throw new HttpError(
        415,
        `Google Workspace native file (${file.mimeType}) cannot be downloaded directly as raw media`
      );
    }

    const url = new URL(`${DRIVE_FILES_API}/${encodeURIComponent(file.id)}`);
    url.searchParams.set('alt', 'media');
    url.searchParams.set('supportsAllDrives', 'true');
    url.searchParams.set('acknowledgeAbuse', 'true');

    const headers: Record<string, string> = {};
    if (rangeHeader) {
      headers['Range'] = rangeHeader;
    }

    const response = await this.authorizedFetch(url.toString(), { headers });
    if (!response.ok && response.status !== 206) {
      const body = (await response.json().catch(() => null)) as {
        error?: { message?: string };
      } | null;
      throw new HttpError(
        response.status,
        body?.error?.message || `Failed to download file (${response.status})`
      );
    }
    return response;
  }

  async createFolder(parentId: string, name: string, drivePath: string): Promise<DriveFile> {
    const response = await this.authorizedFetch(
      `${DRIVE_FILES_API}?supportsAllDrives=true&fields=${encodeURIComponent(FILE_FIELDS)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: JSON.stringify({
          name,
          mimeType: FOLDER_MIME,
          parents: [parentId],
        }),
      }
    );

    if (!response.ok) {
      const text = await response.text();
      throw new HttpError(response.status, text || 'Failed to create folder');
    }

    const created = (await response.json()) as DriveFile;
    await this.cache.invalidatePathTree(drivePath, parentId);
    return created;
  }

  /**
   * Ensure all parent directories along `dirPath` exist (used by PUT).
   * Throws 409 Conflict if any ancestor already exists as a regular file.
   */
  async ensureDirectory(dirPath: string): Promise<DriveFile> {
    if (dirPath === '/' || dirPath === '') {
      return this.rootMetadata();
    }

    const segments = dirPath.split('/').filter(Boolean);
    let current = this.rootMetadata();
    let walked = '';

    for (const segment of segments) {
      walked += `/${segment}`;
      const existing = await this.getMetadata(walked);
      if (existing) {
        if (existing.mimeType !== FOLDER_MIME) {
          throw new HttpError(409, `Path component "${segment}" is not a directory`);
        }
        current = existing;
      } else {
        current = await this.createFolder(current.id, segment, walked);
      }
    }

    return current;
  }

  async uploadFile(options: {
    drivePath: string;
    parentId: string;
    existingFileId: string | null;
    name: string;
    mimeType: string;
    body: ReadableStream<Uint8Array> | Uint8Array | null;
    contentLength: number;
  }): Promise<DriveFile> {
    const { drivePath, parentId, existingFileId, name, mimeType, body, contentLength } = options;

    let uploaded: DriveFile;

    if (contentLength === 0 || body === null) {
      uploaded = await this.uploadEmptyFile(parentId, existingFileId, name, mimeType);
    } else if (contentLength <= MULTIPART_THRESHOLD) {
      const bytes =
        body instanceof Uint8Array
          ? body
          : new Uint8Array(await new Response(body).arrayBuffer());
      if (bytes.byteLength !== contentLength) {
        throw new HttpError(400, 'Request body size does not match Content-Length');
      }
      uploaded = await this.uploadSmallFile(parentId, existingFileId, name, mimeType, bytes);
    } else {
      const stream =
        body instanceof Uint8Array
          ? new Response(toArrayBufferBytes(body)).body!
          : body;
      uploaded = await this.uploadResumableFile(
        parentId,
        existingFileId,
        name,
        mimeType,
        stream,
        contentLength
      );
    }

    await this.cache.invalidatePathTree(drivePath, parentId);
    return uploaded;
  }

  private async uploadEmptyFile(
    parentId: string,
    existingFileId: string | null,
    name: string,
    mimeType: string
  ): Promise<DriveFile> {
    if (existingFileId) {
      const url = `${DRIVE_UPLOAD_API}/${encodeURIComponent(existingFileId)}?uploadType=media&supportsAllDrives=true&fields=${encodeURIComponent(FILE_FIELDS)}`;
      const response = await this.authorizedFetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': mimeType },
        body: new Uint8Array(0),
      });
      if (!response.ok) {
        throw new HttpError(response.status, await response.text());
      }
      return (await response.json()) as DriveFile;
    }

    const url = `${DRIVE_FILES_API}?supportsAllDrives=true&fields=${encodeURIComponent(FILE_FIELDS)}`;
    const response = await this.authorizedFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({ name, parents: [parentId], mimeType }),
    });
    if (!response.ok) {
      throw new HttpError(response.status, await response.text());
    }
    return (await response.json()) as DriveFile;
  }

  private async uploadSmallFile(
    parentId: string,
    existingFileId: string | null,
    name: string,
    mimeType: string,
    bytes: Uint8Array
  ): Promise<DriveFile> {
    if (existingFileId) {
      const url = `${DRIVE_UPLOAD_API}/${encodeURIComponent(existingFileId)}?uploadType=media&supportsAllDrives=true&fields=${encodeURIComponent(FILE_FIELDS)}`;
      const response = await this.authorizedFetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': mimeType },
        body: toArrayBufferBytes(bytes),
      });
      if (!response.ok) {
        throw new HttpError(response.status, await response.text());
      }
      return (await response.json()) as DriveFile;
    }

    const boundary = `mywebdav_${crypto.randomUUID().replace(/-/g, '')}`;
    const encoder = new TextEncoder();
    const metadataJson = JSON.stringify({ name, parents: [parentId], mimeType });
    const pre = encoder.encode(
      `--${boundary}\r\n` +
        'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
        `${metadataJson}\r\n` +
        `--${boundary}\r\n` +
        `Content-Type: ${mimeType}\r\n\r\n`
    );
    const post = encoder.encode(`\r\n--${boundary}--`);
    const payload = concatUint8Arrays([pre, bytes, post]);

    const url = `${DRIVE_UPLOAD_API}?uploadType=multipart&supportsAllDrives=true&fields=${encodeURIComponent(FILE_FIELDS)}`;
    const response = await this.authorizedFetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body: payload,
    });
    if (!response.ok) {
      throw new HttpError(response.status, await response.text());
    }
    return (await response.json()) as DriveFile;
  }

  private async uploadResumableFile(
    parentId: string,
    existingFileId: string | null,
    name: string,
    mimeType: string,
    stream: ReadableStream<Uint8Array>,
    contentLength: number
  ): Promise<DriveFile> {
    const initUrl = existingFileId
      ? `${DRIVE_UPLOAD_API}/${encodeURIComponent(existingFileId)}?uploadType=resumable&supportsAllDrives=true&fields=${encodeURIComponent(FILE_FIELDS)}`
      : `${DRIVE_UPLOAD_API}?uploadType=resumable&supportsAllDrives=true&fields=${encodeURIComponent(FILE_FIELDS)}`;

    const initMethod = existingFileId ? 'PATCH' : 'POST';
    const initBody = existingFileId
      ? JSON.stringify({ mimeType })
      : JSON.stringify({ name, parents: [parentId], mimeType });

    const initRes = await this.authorizedFetch(initUrl, {
      method: initMethod,
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mimeType,
        'X-Upload-Content-Length': String(contentLength),
      },
      body: initBody,
    });

    const uploadUrl = initRes.headers.get('Location');
    if (!initRes.ok || !uploadUrl) {
      const errText = await initRes.text().catch(() => '');
      throw new HttpError(
        initRes.status >= 400 ? initRes.status : 502,
        errText || 'Failed to initiate Google Drive resumable upload'
      );
    }

    const reader = stream.getReader();
    let offset = 0;
    let residual: Uint8Array | null = null;
    let finalFile: DriveFile | null = null;

    try {
      while (offset < contentLength) {
        const targetSize = Math.min(RESUMABLE_CHUNK_SIZE, contentLength - offset);
        const parts: Uint8Array[] = [];
        let collected = 0;

        while (collected < targetSize) {
          let chunk: Uint8Array;
          if (residual) {
            chunk = residual;
            residual = null;
          } else {
            const { done, value } = await reader.read();
            if (done) break;
            chunk = value;
          }

          const needed = targetSize - collected;
          if (chunk.byteLength <= needed) {
            parts.push(chunk);
            collected += chunk.byteLength;
          } else {
            parts.push(chunk.subarray(0, needed));
            residual = chunk.subarray(needed);
            collected += needed;
          }
        }

        if (collected !== targetSize) {
          throw new HttpError(400, 'Request body ended before declared Content-Length');
        }

        const chunkBuffer =
          parts.length === 1 ? toArrayBufferBytes(parts[0]) : concatUint8Arrays(parts);
        const end = offset + targetSize - 1;

        const chunkRes = await this.fetchFn(uploadUrl, {
          method: 'PUT',
          headers: {
            'Content-Type': mimeType,
            'Content-Length': String(targetSize),
            'Content-Range': `bytes ${offset}-${end}/${contentLength}`,
          },
          body: chunkBuffer,
        });

        if (chunkRes.status === 308) {
          offset += targetSize;
        } else if (chunkRes.status === 200 || chunkRes.status === 201) {
          finalFile = (await chunkRes.json().catch(() => ({
            id: existingFileId ?? 'unknown',
            name,
            mimeType,
          }))) as DriveFile;
          offset += targetSize;
        } else {
          const text = await chunkRes.text().catch(() => '');
          throw new HttpError(
            chunkRes.status >= 400 && chunkRes.status <= 599 ? chunkRes.status : 502,
            text || `Resumable upload chunk failed (${chunkRes.status})`
          );
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }

    if (!finalFile) {
      throw new HttpError(502, 'Resumable upload completed without Drive file metadata');
    }
    return finalFile;
  }

  async deleteFile(file: DriveFile, drivePath: string): Promise<void> {
    const url = `${DRIVE_FILES_API}/${encodeURIComponent(file.id)}?supportsAllDrives=true`;
    const response = await this.authorizedFetch(url, { method: 'DELETE' });
    if (!response.ok && response.status !== 204) {
      throw new HttpError(response.status, await response.text());
    }

    const parentId = await this.resolveParentId(file, drivePath);
    await this.cache.invalidatePathTree(drivePath, parentId);
  }

  async moveResource(options: {
    source: DriveFile;
    sourcePath: string;
    destPath: string;
    destParent: DriveFile;
    destName: string;
  }): Promise<DriveFile> {
    const { source, sourcePath, destPath, destParent, destName } = options;
    const { parentPath: sourceParentPath, name: sourceName } = splitDrivePath(sourcePath);
    const { parentPath: destParentPath } = splitDrivePath(destPath);

    const originalParentId = await this.resolveParentId(source, sourcePath);
    const params = new URLSearchParams({
      supportsAllDrives: 'true',
      fields: FILE_FIELDS,
    });

    if (destParentPath !== sourceParentPath) {
      params.set('addParents', destParent.id);
      if (originalParentId) {
        params.set('removeParents', originalParentId);
      }
    }

    const payload = destName !== sourceName ? JSON.stringify({ name: destName }) : '{}';
    const response = await this.authorizedFetch(
      `${DRIVE_FILES_API}/${encodeURIComponent(source.id)}?${params.toString()}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: payload,
      }
    );

    if (!response.ok) {
      throw new HttpError(response.status, await response.text());
    }

    const updated = (await response.json()) as DriveFile;
    await this.cache.invalidatePathTree(sourcePath, originalParentId);
    await this.cache.invalidatePathTree(destPath, destParent.id);
    return updated;
  }

  async copyResource(options: {
    source: DriveFile;
    destPath: string;
    destParent: DriveFile;
    destName: string;
    shallowFolder: boolean;
  }): Promise<DriveFile> {
    const { source, destPath, destParent, destName, shallowFolder } = options;

    if (source.mimeType === FOLDER_MIME) {
      const createdFolder = await this.createFolder(destParent.id, destName, destPath);
      if (!shallowFolder) {
        const children = await this.listChildren(source.id);
        for (const child of children) {
          const childDestPath = `${destPath}/${child.name}`;
          await this.copyResource({
            source: child,
            destPath: childDestPath,
            destParent: createdFolder,
            destName: child.name,
            shallowFolder: false,
          });
        }
      }
      await this.cache.invalidatePathTree(destPath, destParent.id);
      return createdFolder;
    }

    const url = `${DRIVE_FILES_API}/${encodeURIComponent(source.id)}/copy?supportsAllDrives=true&fields=${encodeURIComponent(FILE_FIELDS)}`;
    const response = await this.authorizedFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({
        name: destName,
        parents: [destParent.id],
      }),
    });

    if (!response.ok) {
      throw new HttpError(response.status, await response.text());
    }

    const copied = (await response.json()) as DriveFile;
    await this.cache.invalidatePathTree(destPath, destParent.id);
    return copied;
  }

  private async resolveParentId(file: DriveFile, drivePath: string): Promise<string | null> {
    if (file.parents && file.parents.length > 0) {
      return file.parents[0];
    }
    const { parentPath } = splitDrivePath(drivePath);
    const parent = await this.getMetadata(parentPath);
    return parent?.id ?? null;
  }
}
