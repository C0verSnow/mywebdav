export const FOLDER_MIME = 'application/vnd.google-apps.folder';
export const GOOGLE_APPS_MIME_PREFIX = 'application/vnd.google-apps.';

export interface KVNamespaceLike {
  get<T = unknown>(key: string, options: { type: 'json' }): Promise<T | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

export interface Env {
  CLIENT_ID?: string;
  CLIENT_SECRET?: string;
  REFRESH_TOKEN?: string;
  USERS?: string | Record<string, string>;
  ROOT_ID?: string;
  PATH?: string;
  NAME?: string;
  KV?: KVNamespaceLike;
}

export interface RuntimeConfig {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  users: Record<string, string>;
  rootId: string;
  basePath: string;
  name: string;
}

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  size?: string | number;
  modifiedTime?: string;
  createdTime?: string;
  parents?: string[];
  md5Checksum?: string;
}

export interface DriveQuota {
  used: number;
  available?: number;
}

export interface WebDavEntry {
  hrefPath: string;
  displayName: string;
  isDir: boolean;
  size: number;
  mimeType: string;
  etag: string;
  lastModified: string;
  createdTime?: string;
  quota?: DriveQuota;
}

export interface ResolvedWebDavPath {
  /** Decoded request path including basePath prefix (e.g. "/dav/foo/bar.txt" or "/foo/bar.txt") */
  requestPath: string;
  /** Canonical path relative to ROOT_ID, without trailing slash except root "/" (e.g. "/" or "/foo/bar.txt") */
  drivePath: string;
  /** Individual decoded path segments under ROOT_ID */
  segments: string[];
  /** Whether the original request URL ended with "/" */
  trailingSlash: boolean;
  /** Whether this points to the mounted WebDAV root */
  isRoot: boolean;
  /** Whether the path is outside basePath */
  outsideBasePath: boolean;
}
