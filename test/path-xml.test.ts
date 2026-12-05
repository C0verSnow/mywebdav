import { describe, expect, it } from 'vitest';
import { HttpError } from '../src/errors.ts';
import { renderDirectoryHtml } from '../src/html.ts';
import {
  encodeHrefPath,
  isDescendantPath,
  resolveWebDavPath,
  splitDrivePath,
} from '../src/path.ts';
import { buildLockXml, buildPropfindXml, escapeXml } from '../src/xml.ts';

describe('path resolution & traversal protection', () => {
  it('resolves root, nested, and UTF-8 paths under "/" and "/dav/"', () => {
    const root = resolveWebDavPath('https://dav.example.com/', '/');
    expect(root.isRoot).toBe(true);
    expect(root.drivePath).toBe('/');
    expect(root.outsideBasePath).toBe(false);

    const utf8 = resolveWebDavPath(
      'https://dav.example.com/dav/%E4%B8%AD%E6%96%87/Clash%20Mi%20%231.zip',
      '/dav/'
    );
    expect(utf8.outsideBasePath).toBe(false);
    expect(utf8.drivePath).toBe('/中文/Clash Mi #1.zip');
    expect(utf8.segments).toEqual(['中文', 'Clash Mi #1.zip']);

    const outside = resolveWebDavPath('https://dav.example.com/other/file.txt', '/dav/');
    expect(outside.outsideBasePath).toBe(true);
  });

  it('rejects raw and percent-encoded path traversal attempts', () => {
    for (const bad of [
      'https://dav.example.com/../secret',
      'https://dav.example.com/a/../../secret',
      'https://dav.example.com/%2e%2e/secret',
      'https://dav.example.com/a/%2E%2E/b',
      'https://dav.example.com/./a',
      'https://dav.example.com/%2e/a',
    ]) {
      expect(() => resolveWebDavPath(bad, '/')).toThrow(HttpError);
      try {
        resolveWebDavPath(bad, '/');
      } catch (e) {
        expect((e as HttpError).status).toBe(403);
      }
    }
  });

  it('rejects encoded slashes, backslashes, null bytes, and malformed encoding', () => {
    for (const bad of [
      'https://dav.example.com/a%2fb',
      'https://dav.example.com/a%5cb',
      'https://dav.example.com/a\\b',
      'https://dav.example.com/a%00b',
      'https://dav.example.com/%zz',
    ]) {
      expect(() => resolveWebDavPath(bad, '/')).toThrow(HttpError);
      try {
        resolveWebDavPath(bad, '/');
      } catch (e) {
        expect((e as HttpError).status).toBe(400);
      }
    }
  });

  it('rejects cross-origin Destination URLs with 502', () => {
    try {
      resolveWebDavPath('https://evil.example.com/file.txt', '/', 'https://dav.example.com');
      expect.unreachable('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(HttpError);
      expect((e as HttpError).status).toBe(502);
    }
  });

  it('splits drive paths and detects descendants accurately', () => {
    expect(splitDrivePath('/file.txt')).toEqual({ parentPath: '/', name: 'file.txt' });
    expect(splitDrivePath('/a/b/file.txt')).toEqual({ parentPath: '/a/b', name: 'file.txt' });
    expect(isDescendantPath('/a', '/a/b')).toBe(true);
    expect(isDescendantPath('/a', '/ab')).toBe(false);
    expect(isDescendantPath('/a', '/a')).toBe(false);
    expect(encodeHrefPath('/中文/a b#1&2.txt')).toBe('/%E4%B8%AD%E6%96%87/a%20b%231%262.txt');
  });
});

describe('XML and HTML generation', () => {
  it('escapes XML special characters and omits getcontentlength on folders', () => {
    expect(escapeXml(`<a & "b" 'c'>`)).toBe('&lt;a &amp; &quot;b&quot; &apos;c&apos;&gt;');

    const xml = buildPropfindXml([
      {
        hrefPath: '/',
        displayName: '',
        isDir: true,
        size: 0,
        mimeType: 'application/vnd.google-apps.folder',
        etag: 'root-0',
        lastModified: 'Thu, 01 Jan 1970 00:00:00 GMT',
        quota: { used: 1024 },
      },
      {
        hrefPath: '/a%20%26%20%3Cb%3E.txt',
        displayName: 'a & <b>.txt',
        isDir: false,
        size: 42,
        mimeType: 'text/plain',
        etag: 'file-1',
        lastModified: 'Fri, 02 Jan 1970 00:00:00 GMT',
      },
    ]);

    expect(xml).toContain('<D:resourcetype><D:collection/></D:resourcetype>');
    expect(xml).toContain('<D:quota-used-bytes>1024</D:quota-used-bytes>');
    expect(xml).not.toContain('quota-available-bytes');
    expect(xml).toContain('<D:displayname>a &amp; &lt;b&gt;.txt</D:displayname>');
    expect(xml).toContain('<D:getcontentlength>42</D:getcontentlength>');
    // Only one getcontentlength tag (for the file, not the folder)
    expect(xml.match(/<D:getcontentlength>/g)?.length).toBe(1);
  });

  it('builds valid LOCK XML with locktoken', () => {
    const xml = buildLockXml('opaquelocktoken:1234', '0', 'Second-600');
    expect(xml).toContain('<D:href>opaquelocktoken:1234</D:href>');
    expect(xml).toContain('<D:depth>0</D:depth>');
  });

  it('escapes HTML directory listings to prevent XSS and avoids external icon proxy', () => {
    const html = renderDirectoryHtml('<script>alert(1)</script>', '/', '/', true, [
      {
        name: '"><img src=x onerror=alert(1)>.txt',
        isDir: false,
        size: 128,
        modifiedTime: '2026-12-05T00:00:00Z',
      },
    ]);

    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('/_/');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });
});
