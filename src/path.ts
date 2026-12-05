import { HttpError } from './errors.ts';
import type { ResolvedWebDavPath } from './types.ts';

/**
 * Extract the raw pathname from a URL string BEFORE percent-decoding or
 * dot-segment collapsing so we can explicitly detect and reject traversal
 * attempts (`..`, `%2e%2e`, `%2f`, `%5c`, null bytes).
 */
function extractRawPathname(urlStr: string): { origin: string | null; rawPathname: string } {
  // Absolute URL
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(urlStr)) {
    let parsed: URL;
    try {
      parsed = new URL(urlStr);
    } catch {
      throw new HttpError(400, 'Invalid URL');
    }
    // Extract raw path substring before query/hash directly from the input
    const afterScheme = urlStr.indexOf('://') + 3;
    const pathStart = urlStr.indexOf('/', afterScheme);
    let rawPathname = '/';
    if (pathStart !== -1) {
      const rest = urlStr.slice(pathStart);
      const cut = rest.search(/[?#]/);
      rawPathname = cut === -1 ? rest : rest.slice(0, cut);
    }
    return { origin: parsed.origin, rawPathname };
  }

  // Relative path (e.g. Destination: /foo/bar)
  if (!urlStr.startsWith('/')) {
    throw new HttpError(400, 'Invalid path');
  }
  const cut = urlStr.search(/[?#]/);
  const rawPathname = cut === -1 ? urlStr : urlStr.slice(0, cut);
  return { origin: null, rawPathname };
}

/**
 * Decode and validate a single raw URL path segment.
 * Rejects malformed percent-encoding, encoded slashes/backslashes,
 * null bytes, control chars, and dot-traversal segments.
 */
function decodeAndValidateSegment(rawSegment: string): string {
  // Reject encoded slash (%2f) or backslash (%5c) before decoding
  if (/%2f|%5c/i.test(rawSegment)) {
    throw new HttpError(400, 'Encoded path separator is not allowed');
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    throw new HttpError(400, 'Invalid percent-encoding in path');
  }

  if (decoded === '..' || decoded === '.') {
    throw new HttpError(403, 'Path traversal is forbidden');
  }

  if (decoded.includes('/') || decoded.includes('\\') || /[\x00-\x1f\x7f]/.test(decoded)) {
    throw new HttpError(400, 'Invalid character in path segment');
  }

  return decoded;
}

/**
 * Parse, validate, and map a request URL (or WebDAV Destination header)
 * into a canonical Drive path scoped under `basePath`.
 */
export function resolveWebDavPath(
  urlStr: string,
  basePath: string,
  expectedOrigin?: string
): ResolvedWebDavPath {
  const { origin, rawPathname } = extractRawPathname(urlStr);

  if (expectedOrigin && origin && origin !== expectedOrigin) {
    throw new HttpError(502, 'Cross-origin Destination is not supported');
  }

  if (rawPathname.includes('\\')) {
    throw new HttpError(400, 'Backslash is not allowed in path');
  }

  const trailingSlash = rawPathname.endsWith('/');
  const rawParts = rawPathname.split('/');
  const decodedParts: string[] = [];

  for (const rawPart of rawParts) {
    if (rawPart === '') continue;
    decodedParts.push(decodeAndValidateSegment(rawPart));
  }

  const normalizedRequestPath =
    decodedParts.length === 0
      ? '/'
      : `/${decodedParts.join('/')}${trailingSlash ? '/' : ''}`;

  const baseSegments = basePath.split('/').filter(Boolean);
  let outsideBasePath = false;

  if (baseSegments.length > 0) {
    if (decodedParts.length < baseSegments.length) {
      outsideBasePath = true;
    } else {
      for (let i = 0; i < baseSegments.length; i++) {
        if (decodedParts[i] !== baseSegments[i]) {
          outsideBasePath = true;
          break;
        }
      }
    }
  }

  const relativeSegments = outsideBasePath
    ? []
    : decodedParts.slice(baseSegments.length);

  const drivePath =
    relativeSegments.length === 0 ? '/' : `/${relativeSegments.join('/')}`;

  return {
    requestPath: normalizedRequestPath,
    drivePath,
    segments: relativeSegments,
    trailingSlash,
    isRoot: !outsideBasePath && relativeSegments.length === 0,
    outsideBasePath,
  };
}

/**
 * Split a canonical drivePath (e.g. "/a/b/file.txt") into parentPath and name.
 */
export function splitDrivePath(drivePath: string): { parentPath: string; name: string } {
  const clean = drivePath.length > 1 && drivePath.endsWith('/')
    ? drivePath.slice(0, -1)
    : drivePath;
  const lastSlash = clean.lastIndexOf('/');
  if (lastSlash <= 0) {
    return { parentPath: '/', name: clean.slice(1) };
  }
  return {
    parentPath: clean.slice(0, lastSlash),
    name: clean.slice(lastSlash + 1),
  };
}

/**
 * Join a base path and a child segment cleanly without collapsing/altering names.
 */
export function joinRequestPath(basePath: string, childName: string, isDir: boolean): string {
  const prefix = basePath.endsWith('/') ? basePath : `${basePath}/`;
  const encodedChild = encodeURIComponent(childName);
  const encodedPrefix = encodeHrefPath(prefix);
  return `${encodedPrefix}${encodedChild}${isDir ? '/' : ''}`;
}

/**
 * Percent-encode each segment of a decoded path while keeping `/` separators intact.
 */
export function encodeHrefPath(decodedPath: string): string {
  return decodedPath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

/**
 * Return true if `candidatePath` is inside `ancestorPath` (strict descendant).
 */
export function isDescendantPath(ancestorPath: string, candidatePath: string): boolean {
  if (ancestorPath === '/') return candidatePath !== '/';
  return candidatePath.startsWith(`${ancestorPath}/`);
}
