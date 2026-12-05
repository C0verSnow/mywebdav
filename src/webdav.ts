import { HttpError } from './errors.ts';
import type { GDriveClient } from './gdrive.ts';
import { renderDirectoryHtml } from './html.ts';
import {
  encodeHrefPath,
  isDescendantPath,
  joinRequestPath,
  resolveWebDavPath,
  splitDrivePath,
} from './path.ts';
import {
  FOLDER_MIME,
  type DriveFile,
  type ResolvedWebDavPath,
  type RuntimeConfig,
  type WebDavEntry,
} from './types.ts';
import { buildLockXml, buildPropfindXml, buildProppatchXml } from './xml.ts';

const ALLOWED_METHODS = [
  'OPTIONS',
  'GET',
  'HEAD',
  'PUT',
  'DELETE',
  'PROPFIND',
  'PROPPATCH',
  'MKCOL',
  'COPY',
  'MOVE',
  'LOCK',
  'UNLOCK',
].join(', ');

function formatHttpDate(iso?: string): string {
  if (iso) {
    const d = new Date(iso);
    if (!Number.isNaN(d.getTime())) {
      return d.toUTCString();
    }
  }
  return new Date(0).toUTCString();
}

function buildEtag(file: DriveFile): string {
  if (file.md5Checksum) {
    return file.md5Checksum;
  }
  return `${file.id}-${file.modifiedTime ?? '0'}`;
}

function parseOverwriteHeader(request: Request): boolean {
  const raw = request.headers.get('Overwrite');
  if (!raw) return true;
  const upper = raw.trim().toUpperCase();
  if (upper === 'T') return true;
  if (upper === 'F') return false;
  throw new HttpError(400, 'Invalid Overwrite header');
}

function parsePropfindDepth(request: Request): '0' | '1' {
  const raw = request.headers.get('Depth');
  if (!raw) return '1';
  const lower = raw.trim().toLowerCase();
  if (lower === '0') return '0';
  // Cap "infinity" to depth 1 to avoid recursive Drive API exhaustion while staying compatible
  // with clients that send Depth: infinity or omit Depth.
  if (lower === '1' || lower === 'infinity') return '1';
  throw new HttpError(400, `Unsupported Depth header: ${raw}`);
}

export class WebDavHandler {
  private readonly config: RuntimeConfig;
  private readonly drive: GDriveClient;

  constructor(config: RuntimeConfig, drive: GDriveClient) {
    this.config = config;
    this.drive = drive;
  }

  async handle(request: Request, resolved: ResolvedWebDavPath): Promise<Response> {
    const method = request.method.toUpperCase();

    switch (method) {
      case 'OPTIONS':
        return this.handleOptions();
      case 'PROPFIND':
        return this.handlePropfind(request, resolved);
      case 'GET':
        return this.handleGet(request, resolved);
      case 'HEAD':
        return this.handleHead(resolved);
      case 'PUT':
        return this.handlePut(request, resolved);
      case 'MKCOL':
        return this.handleMkcol(request, resolved);
      case 'DELETE':
        return this.handleDelete(resolved);
      case 'MOVE':
        return this.handleMove(request, resolved);
      case 'COPY':
        return this.handleCopy(request, resolved);
      case 'PROPPATCH':
        return this.handleProppatch(resolved);
      case 'LOCK':
        return this.handleLock(request, resolved);
      case 'UNLOCK':
        return this.handleUnlock();
      default:
        return new Response('Method Not Allowed', {
          status: 405,
          headers: { Allow: ALLOWED_METHODS },
        });
    }
  }

  private handleOptions(): Response {
    return new Response(null, {
      status: 200,
      headers: {
        Allow: ALLOWED_METHODS,
        DAV: '1, 2',
        'MS-Author-Via': 'DAV',
        'Accept-Ranges': 'bytes',
      },
    });
  }

  private async handlePropfind(request: Request, resolved: ResolvedWebDavPath): Promise<Response> {
    const depth = parsePropfindDepth(request);
    const metadata = await this.drive.getMetadata(resolved.drivePath);
    if (!metadata) {
      return new Response('Not Found', { status: 404 });
    }

    const isDir = metadata.mimeType === FOLDER_MIME;
    const selfRawPath =
      isDir && !resolved.requestPath.endsWith('/')
        ? `${resolved.requestPath}/`
        : !isDir && resolved.requestPath.endsWith('/') && resolved.requestPath.length > 1
          ? resolved.requestPath.slice(0, -1)
          : resolved.requestPath;

    const selfEntry: WebDavEntry = {
      hrefPath: encodeHrefPath(selfRawPath),
      displayName: resolved.isRoot
        ? ''
        : metadata.name || resolved.segments[resolved.segments.length - 1] || '',
      isDir,
      size: Number(metadata.size) || 0,
      mimeType: metadata.mimeType || 'application/octet-stream',
      etag: buildEtag(metadata),
      lastModified: formatHttpDate(metadata.modifiedTime),
      createdTime: metadata.createdTime,
      quota:
        isDir && resolved.isRoot && depth === '0'
          ? await this.drive.getStorageQuota()
          : undefined,
    };

    const entries: WebDavEntry[] = [selfEntry];

    if (isDir && depth === '1') {
      const children = await this.drive.listChildren(metadata.id);
      for (const child of children) {
        const childIsDir = child.mimeType === FOLDER_MIME;
        entries.push({
          hrefPath: joinRequestPath(selfRawPath, child.name, childIsDir),
          displayName: child.name,
          isDir: childIsDir,
          size: Number(child.size) || 0,
          mimeType: child.mimeType || 'application/octet-stream',
          etag: buildEtag(child),
          lastModified: formatHttpDate(child.modifiedTime),
          createdTime: child.createdTime,
        });
      }
    }

    return new Response(buildPropfindXml(entries), {
      status: 207,
      headers: { 'Content-Type': 'application/xml; charset=utf-8' },
    });
  }

  private async handleGet(request: Request, resolved: ResolvedWebDavPath): Promise<Response> {
    const metadata = await this.drive.getMetadata(resolved.drivePath);
    if (!metadata) {
      return new Response('Not Found', { status: 404 });
    }

    if (metadata.mimeType === FOLDER_MIME) {
      const url = new URL(request.url);
      if (!url.pathname.endsWith('/')) {
        url.pathname += '/';
        return Response.redirect(url.toString(), 301);
      }

      const children = await this.drive.listChildren(metadata.id);
      const html = renderDirectoryHtml(
        this.config.name,
        this.config.basePath,
        resolved.requestPath,
        resolved.isRoot,
        children.map((c) => ({
          name: c.name,
          isDir: c.mimeType === FOLDER_MIME,
          size: Number(c.size) || 0,
          modifiedTime: c.modifiedTime,
        }))
      );
      return new Response(html, {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
        },
      });
    }

    const rangeHeader = request.headers.get('Range');
    const size = Number(metadata.size) || 0;
    if (rangeHeader && size === 0) {
      return new Response(null, {
        status: 416,
        headers: { 'Content-Range': 'bytes */0' },
      });
    }

    const driveResponse = await this.drive.downloadFile(metadata, rangeHeader);
    const headers = new Headers();
    headers.set('Content-Type', metadata.mimeType || driveResponse.headers.get('Content-Type') || 'application/octet-stream');
    headers.set('Accept-Ranges', 'bytes');
    headers.set('ETag', `"${buildEtag(metadata)}"`);
    headers.set('Last-Modified', formatHttpDate(metadata.modifiedTime));

    const contentLength = driveResponse.headers.get('Content-Length');
    if (contentLength !== null) {
      headers.set('Content-Length', contentLength);
    } else if (driveResponse.status === 200 && metadata.size !== undefined) {
      headers.set('Content-Length', String(size));
    }

    const contentRange = driveResponse.headers.get('Content-Range');
    if (contentRange) {
      headers.set('Content-Range', contentRange);
    }

    return new Response(driveResponse.body, {
      status: driveResponse.status,
      headers,
    });
  }

  private async handleHead(resolved: ResolvedWebDavPath): Promise<Response> {
    const metadata = await this.drive.getMetadata(resolved.drivePath);
    if (!metadata) {
      return new Response(null, { status: 404 });
    }

    const isDir = metadata.mimeType === FOLDER_MIME;
    const headers = new Headers({
      'Content-Type': isDir
        ? 'text/html; charset=utf-8'
        : metadata.mimeType || 'application/octet-stream',
      'Last-Modified': formatHttpDate(metadata.modifiedTime),
      ETag: `"${buildEtag(metadata)}"`,
      'Accept-Ranges': 'bytes',
    });

    if (!isDir) {
      headers.set('Content-Length', String(Number(metadata.size) || 0));
    }

    return new Response(null, { status: 200, headers });
  }

  private async handlePut(request: Request, resolved: ResolvedWebDavPath): Promise<Response> {
    if (resolved.isRoot || resolved.trailingSlash) {
      return new Response('Cannot PUT to a collection', { status: 405 });
    }

    const mimeType = request.headers.get('Content-Type') || 'application/octet-stream';
    const rawLength = request.headers.get('Content-Length');

    let contentLength: number;
    let body: ReadableStream<Uint8Array> | Uint8Array | null = request.body;

    if (rawLength !== null) {
      if (!/^\d+$/.test(rawLength.trim())) {
        throw new HttpError(400, 'Invalid Content-Length header');
      }
      contentLength = Number.parseInt(rawLength.trim(), 10);
      if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
        throw new HttpError(400, 'Invalid Content-Length header');
      }
    } else if (body) {
      // Chunked transfer encoding without Content-Length: buffer to determine exact size
      const buffered = new Uint8Array(await request.arrayBuffer());
      contentLength = buffered.byteLength;
      body = contentLength > 0 ? buffered : null;
    } else {
      contentLength = 0;
      body = null;
    }

    const existing = await this.drive.getMetadata(resolved.drivePath);
    if (existing) {
      if (existing.mimeType === FOLDER_MIME) {
        return new Response('Cannot overwrite a collection with PUT', { status: 405 });
      }
      if (request.headers.get('If-None-Match')?.trim() === '*') {
        return new Response('Precondition Failed', { status: 412 });
      }
    }

    const { parentPath, name } = splitDrivePath(resolved.drivePath);
    const parent = await this.drive.ensureDirectory(parentPath);

    const uploaded = await this.drive.uploadFile({
      drivePath: resolved.drivePath,
      parentId: parent.id,
      existingFileId: existing?.id ?? null,
      name,
      mimeType,
      body,
      contentLength,
    });

    return new Response(null, {
      status: existing ? 204 : 201,
      headers: {
        ETag: `"${buildEtag(uploaded)}"`,
      },
    });
  }

  private async handleMkcol(request: Request, resolved: ResolvedWebDavPath): Promise<Response> {
    if (resolved.isRoot) {
      return new Response('Root collection already exists', { status: 405 });
    }

    // RFC 4918 §9.3.1: reject MKCOL requests with an unsupported request body
    const contentLength = request.headers.get('Content-Length');
    if (contentLength && Number.parseInt(contentLength, 10) > 0) {
      return new Response('Unsupported Media Type', { status: 415 });
    }
    if (request.body) {
      const buf = await request.arrayBuffer();
      if (buf.byteLength > 0) {
        return new Response('Unsupported Media Type', { status: 415 });
      }
    }

    const existing = await this.drive.getMetadata(resolved.drivePath);
    if (existing) {
      return new Response('Resource already exists', { status: 405 });
    }

    const { parentPath, name } = splitDrivePath(resolved.drivePath);
    const parent = await this.drive.getMetadata(parentPath);
    if (!parent || parent.mimeType !== FOLDER_MIME) {
      // RFC 4918 §9.3.1: 409 Conflict when an intermediate parent collection is missing
      return new Response('Parent collection does not exist', { status: 409 });
    }

    await this.drive.createFolder(parent.id, name, resolved.drivePath);
    return new Response(null, { status: 201 });
  }

  private async handleDelete(resolved: ResolvedWebDavPath): Promise<Response> {
    if (resolved.isRoot) {
      return new Response('Cannot delete root collection', { status: 403 });
    }

    const metadata = await this.drive.getMetadata(resolved.drivePath);
    if (!metadata) {
      return new Response('Not Found', { status: 404 });
    }

    await this.drive.deleteFile(metadata, resolved.drivePath);
    return new Response(null, { status: 204 });
  }

  private resolveDestination(request: Request): ResolvedWebDavPath {
    const destination = request.headers.get('Destination');
    if (!destination) {
      throw new HttpError(400, 'Missing Destination header');
    }
    const requestOrigin = new URL(request.url).origin;
    const dest = resolveWebDavPath(destination.trim(), this.config.basePath, requestOrigin);
    if (dest.outsideBasePath) {
      throw new HttpError(403, 'Destination is outside configured WebDAV base path');
    }
    return dest;
  }

  private async handleMove(request: Request, resolved: ResolvedWebDavPath): Promise<Response> {
    if (resolved.isRoot) {
      return new Response('Cannot move root collection', { status: 403 });
    }

    const dest = this.resolveDestination(request);
    if (dest.isRoot) {
      return new Response('Cannot move onto root collection', { status: 403 });
    }

    if (dest.drivePath === resolved.drivePath) {
      return new Response(null, { status: 204 });
    }

    if (isDescendantPath(resolved.drivePath, dest.drivePath)) {
      return new Response('Cannot move a collection into itself', { status: 403 });
    }

    const overwrite = parseOverwriteHeader(request);
    const source = await this.drive.getMetadata(resolved.drivePath);
    if (!source) {
      return new Response('Not Found', { status: 404 });
    }

    const { parentPath: destParentPath, name: destName } = splitDrivePath(dest.drivePath);
    const destParent = await this.drive.getMetadata(destParentPath);
    if (!destParent || destParent.mimeType !== FOLDER_MIME) {
      return new Response('Destination parent collection does not exist', { status: 409 });
    }

    const existingDest = await this.drive.getMetadata(dest.drivePath);
    if (existingDest) {
      if (!overwrite) {
        return new Response('Precondition Failed', { status: 412 });
      }
      await this.drive.deleteFile(existingDest, dest.drivePath);
    }

    await this.drive.moveResource({
      source,
      sourcePath: resolved.drivePath,
      destPath: dest.drivePath,
      destParent,
      destName,
    });

    return existingDest
      ? new Response(null, { status: 204 })
      : new Response(null, {
          status: 201,
          headers: { Location: encodeHrefPath(dest.requestPath) },
        });
  }

  private async handleCopy(request: Request, resolved: ResolvedWebDavPath): Promise<Response> {
    if (resolved.isRoot) {
      return new Response('Cannot copy root collection', { status: 403 });
    }

    const dest = this.resolveDestination(request);
    if (dest.isRoot) {
      return new Response('Cannot copy onto root collection', { status: 403 });
    }

    if (dest.drivePath === resolved.drivePath) {
      return new Response('Cannot copy resource onto itself', { status: 403 });
    }

    if (isDescendantPath(resolved.drivePath, dest.drivePath)) {
      return new Response('Cannot copy a collection into itself', { status: 403 });
    }

    const overwrite = parseOverwriteHeader(request);
    const depthHeader = request.headers.get('Depth')?.trim().toLowerCase();
    const shallowFolder = depthHeader === '0';

    const source = await this.drive.getMetadata(resolved.drivePath);
    if (!source) {
      return new Response('Not Found', { status: 404 });
    }

    const { parentPath: destParentPath, name: destName } = splitDrivePath(dest.drivePath);
    const destParent = await this.drive.getMetadata(destParentPath);
    if (!destParent || destParent.mimeType !== FOLDER_MIME) {
      return new Response('Destination parent collection does not exist', { status: 409 });
    }

    const existingDest = await this.drive.getMetadata(dest.drivePath);
    if (existingDest) {
      if (!overwrite) {
        return new Response('Precondition Failed', { status: 412 });
      }
      await this.drive.deleteFile(existingDest, dest.drivePath);
    }

    await this.drive.copyResource({
      source,
      destPath: dest.drivePath,
      destParent,
      destName,
      shallowFolder,
    });

    return new Response(null, { status: existingDest ? 204 : 201 });
  }

  private async handleProppatch(resolved: ResolvedWebDavPath): Promise<Response> {
    const metadata = await this.drive.getMetadata(resolved.drivePath);
    if (!metadata) {
      return new Response('Not Found', { status: 404 });
    }

    return new Response(buildProppatchXml(resolved.requestPath), {
      status: 207,
      headers: { 'Content-Type': 'application/xml; charset=utf-8' },
    });
  }

  private handleLock(request: Request, _resolved: ResolvedWebDavPath): Response {
    // Ephemeral advisory lock response for macOS Finder / Windows WebDAV compatibility
    const token = `opaquelocktoken:${crypto.randomUUID()}`;
    const depth = request.headers.get('Depth')?.trim() || 'infinity';
    const timeout = request.headers.get('Timeout')?.trim() || 'Second-3600';

    return new Response(buildLockXml(token, depth, timeout), {
      status: 200,
      headers: {
        'Content-Type': 'application/xml; charset=utf-8',
        'Lock-Token': `<${token}>`,
      },
    });
  }

  private handleUnlock(): Response {
    return new Response(null, { status: 204 });
  }
}
