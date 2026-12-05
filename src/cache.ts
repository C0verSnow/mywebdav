import type { ExecutionContextLike, KVNamespaceLike } from './types.ts';

interface MemoryCacheEntry {
  value: unknown;
  expiresAt: number;
}

const DEFAULT_META_TTL_MS = 300_000; // 5 minutes
const DEFAULT_LIST_TTL_MS = 30_000; // 30 seconds
const MAX_MEMORY_ENTRIES = 2_000;

/**
 * Isolate-local in-memory cache with optional Cloudflare KV backing.
 * Namespaced by `rootId` so changing `ROOT_ID` never leaks stale entries.
 */
export class MetadataCache {
  private readonly memory: Map<string, MemoryCacheEntry>;
  private readonly kv?: KVNamespaceLike;
  private readonly ctx?: ExecutionContextLike;
  private readonly namespace: string;

  constructor(
    rootId: string,
    memory: Map<string, MemoryCacheEntry>,
    kv?: KVNamespaceLike,
    ctx?: ExecutionContextLike
  ) {
    this.namespace = `root:${rootId}`;
    this.memory = memory;
    this.kv = kv;
    this.ctx = ctx;
  }

  private fullKey(kind: 'meta' | 'list', key: string): string {
    return `${this.namespace}:${kind}:${key}`;
  }

  private evictIfNeeded(): void {
    if (this.memory.size < MAX_MEMORY_ENTRIES) return;
    const now = Date.now();
    for (const [k, entry] of this.memory) {
      if (entry.expiresAt <= now) {
        this.memory.delete(k);
      }
    }
    if (this.memory.size >= MAX_MEMORY_ENTRIES) {
      // Drop oldest inserted entries (Map preserves insertion order)
      const excess = this.memory.size - Math.floor(MAX_MEMORY_ENTRIES * 0.75);
      let removed = 0;
      for (const k of this.memory.keys()) {
        this.memory.delete(k);
        removed++;
        if (removed >= excess) break;
      }
    }
  }

  async get<T>(kind: 'meta' | 'list', key: string): Promise<T | null> {
    const fk = this.fullKey(kind, key);
    const now = Date.now();
    const local = this.memory.get(fk);
    if (local) {
      if (local.expiresAt > now) {
        return local.value as T;
      }
      this.memory.delete(fk);
    }

    if (this.kv) {
      try {
        const remote = await this.kv.get<T>(fk, { type: 'json' });
        if (remote !== null && remote !== undefined) {
          const ttl = kind === 'list' ? DEFAULT_LIST_TTL_MS : DEFAULT_META_TTL_MS;
          this.evictIfNeeded();
          this.memory.set(fk, { value: remote, expiresAt: now + ttl });
          return remote;
        }
      } catch {
        // KV errors should not break WebDAV requests
      }
    }

    return null;
  }

  async set(kind: 'meta' | 'list', key: string, value: unknown, ttlMs?: number): Promise<void> {
    if (value === null || value === undefined) return;
    const ttl = ttlMs ?? (kind === 'list' ? DEFAULT_LIST_TTL_MS : DEFAULT_META_TTL_MS);
    const fk = this.fullKey(kind, key);
    this.evictIfNeeded();
    this.memory.set(fk, { value, expiresAt: Date.now() + ttl });

    if (this.kv) {
      const writePromise = this.kv
        .put(fk, JSON.stringify(value), {
          expirationTtl: Math.max(60, Math.floor(ttl / 1000)),
        })
        .catch(() => undefined);
      if (this.ctx) {
        this.ctx.waitUntil(writePromise);
      } else {
        await writePromise;
      }
    }
  }

  async delete(kind: 'meta' | 'list', key: string): Promise<void> {
    const fk = this.fullKey(kind, key);
    this.memory.delete(fk);

    if (this.kv) {
      const delPromise = this.kv.delete(fk).catch(() => undefined);
      if (this.ctx) {
        this.ctx.waitUntil(delPromise);
      } else {
        await delPromise;
      }
    }
  }

  /**
   * Invalidate a resource path, any cached descendant paths (important when
   * deleting or moving a folder), and the parent directory's child listing.
   */
  async invalidatePathTree(drivePath: string, parentId?: string | null): Promise<void> {
    const normalized =
      drivePath.length > 1 && drivePath.endsWith('/')
        ? drivePath.slice(0, -1)
        : drivePath;

    await this.delete('meta', normalized);

    // Clear all cached descendant metadata entries in memory
    const descendantPrefix = this.fullKey('meta', `${normalized === '/' ? '' : normalized}/`);
    const kvDeletes: Promise<void>[] = [];
    for (const key of Array.from(this.memory.keys())) {
      if (key.startsWith(descendantPrefix)) {
        this.memory.delete(key);
        if (this.kv) {
          kvDeletes.push(this.kv.delete(key).catch(() => undefined));
        }
      }
    }

    if (parentId) {
      await this.delete('list', parentId);
    }

    if (kvDeletes.length > 0) {
      const all = Promise.all(kvDeletes).then(() => undefined);
      if (this.ctx) {
        this.ctx.waitUntil(all);
      } else {
        await all;
      }
    }
  }
}

export function createMemoryCacheStore(): Map<string, MemoryCacheEntry> {
  return new Map<string, MemoryCacheEntry>();
}
