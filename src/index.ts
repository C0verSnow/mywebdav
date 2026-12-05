import { parseBasicAuth, unauthorizedResponse, verifyCredentials } from './auth.ts';
import { createMemoryCacheStore, MetadataCache } from './cache.ts';
import { getMissingDriveCredentials, resolveConfig } from './config.ts';
import { getErrorStatus, HttpError } from './errors.ts';
import { GDriveClient, TokenManager, type FetchFn } from './gdrive.ts';
import { resolveWebDavPath } from './path.ts';
import type { Env, ExecutionContextLike } from './types.ts';
import { WebDavHandler } from './webdav.ts';

export interface WorkerRuntimeDeps {
  fetchFn?: FetchFn;
  memoryStore?: ReturnType<typeof createMemoryCacheStore>;
  tokenManager?: TokenManager;
}

const defaultMemoryStore = createMemoryCacheStore();
const defaultTokenManager = new TokenManager();

export function createWorkerHandler(deps: WorkerRuntimeDeps = {}) {
  const fetchFn = deps.fetchFn ?? ((input, init) => fetch(input, init));
  const memoryStore = deps.memoryStore ?? defaultMemoryStore;
  const tokenManager = deps.tokenManager ?? defaultTokenManager;

  return {
    async fetch(
      request: Request,
      env: Env,
      ctx?: ExecutionContextLike
    ): Promise<Response> {
      try {
        const url = new URL(request.url);
        const { pathname } = url;

        if (pathname === '/robots.txt') {
          return new Response('User-agent: *\nDisallow: /\n', {
            status: 200,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          });
        }
        if (pathname === '/favicon.ico') {
          return new Response(null, { status: 204 });
        }

        // Resolve config BEFORE path routing so env.PATH works on the very first request
        const config = resolveConfig(env);

        // Enforce basePath prefix when mounted under a subdirectory (e.g. PATH="/dav/")
        if (config.basePath !== '/') {
          const baseWithoutTrailing = config.basePath.slice(0, -1);
          if (pathname === baseWithoutTrailing) {
            const redirectUrl = new URL(request.url);
            redirectUrl.pathname = config.basePath;
            return Response.redirect(redirectUrl.toString(), 301);
          }
        }

        const resolved = resolveWebDavPath(request.url, config.basePath);
        if (resolved.outsideBasePath) {
          return new Response('Not Found', { status: 404 });
        }

        // Fail closed when USERS is missing or invalid
        if (Object.keys(config.users).length === 0) {
          return new Response('Server not configured: set the USERS environment variable', {
            status: 500,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          });
        }

        const creds = parseBasicAuth(request.headers.get('Authorization'));
        if (!(await verifyCredentials(config.users, creds))) {
          return unauthorizedResponse(config.name);
        }

        // Fail closed when Google Drive OAuth credentials are missing
        const missing = getMissingDriveCredentials(config);
        if (missing.length > 0) {
          return new Response(
            `Server not configured: missing ${missing.join(', ')}`,
            {
              status: 500,
              headers: { 'Content-Type': 'text/plain; charset=utf-8' },
            }
          );
        }

        const cache = new MetadataCache(config.rootId, memoryStore, env?.KV, ctx);
        const drive = new GDriveClient(config, cache, tokenManager, fetchFn);
        const webdav = new WebDavHandler(config, drive);

        return await webdav.handle(request, resolved);
      } catch (error: unknown) {
        const status = getErrorStatus(error);
        const message =
          error instanceof HttpError
            ? error.message
            : error instanceof Error
              ? error.message
              : 'Internal Server Error';
        const headers = new Headers(error instanceof HttpError ? error.headers : undefined);
        headers.set('Content-Type', 'text/plain; charset=utf-8');
        return new Response(message, { status, headers });
      }
    },
  };
}

export default createWorkerHandler();
