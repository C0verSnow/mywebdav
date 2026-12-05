import { encodeHrefPath } from './path.ts';
import type { WebDavEntry } from './types.ts';

export function escapeXml(value: unknown): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const SUPPORTED_LOCK_XML =
  '<D:supportedlock>' +
  '<D:lockentry>' +
  '<D:lockscope><D:exclusive/></D:lockscope>' +
  '<D:locktype><D:write/></D:locktype>' +
  '</D:lockentry>' +
  '</D:supportedlock>';

export function buildPropfindXml(entries: WebDavEntry[]): string {
  const responses = entries.map((entry) => {
    const cleanEtag = escapeXml(entry.etag.replace(/"/g, ''));
    const resourceType = entry.isDir
      ? '<D:resourcetype><D:collection/></D:resourcetype>'
      : '<D:resourcetype/>';

    // RFC 4918: omit getcontentlength and getcontenttype on collections
    const fileProps = entry.isDir
      ? ''
      : `<D:getcontentlength>${Math.max(0, Math.floor(entry.size))}</D:getcontentlength>` +
        `<D:getcontenttype>${escapeXml(entry.mimeType || 'application/octet-stream')}</D:getcontenttype>`;

    const creationDate = entry.createdTime
      ? `<D:creationdate>${escapeXml(entry.createdTime)}</D:creationdate>`
      : '';

    let quotaXml = '';
    if (entry.quota) {
      if (Number.isFinite(entry.quota.used)) {
        quotaXml += `<D:quota-used-bytes>${Math.max(0, Math.floor(entry.quota.used))}</D:quota-used-bytes>`;
      }
      if (entry.quota.available !== undefined && Number.isFinite(entry.quota.available)) {
        quotaXml += `<D:quota-available-bytes>${Math.max(0, Math.floor(entry.quota.available))}</D:quota-available-bytes>`;
      }
    }

    return (
      '<D:response>' +
      `<D:href>${escapeXml(entry.hrefPath)}</D:href>` +
      '<D:propstat>' +
      '<D:prop>' +
      resourceType +
      `<D:displayname>${escapeXml(entry.displayName)}</D:displayname>` +
      fileProps +
      `<D:getetag>"${cleanEtag}"</D:getetag>` +
      `<D:getlastmodified>${escapeXml(entry.lastModified)}</D:getlastmodified>` +
      creationDate +
      quotaXml +
      SUPPORTED_LOCK_XML +
      '</D:prop>' +
      '<D:status>HTTP/1.1 200 OK</D:status>' +
      '</D:propstat>' +
      '</D:response>'
    );
  });

  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    `<D:multistatus xmlns:D="DAV:">${responses.join('')}</D:multistatus>`
  );
}

export function buildProppatchXml(decodedRequestPath: string): string {
  const href = encodeHrefPath(decodedRequestPath);
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<D:multistatus xmlns:D="DAV:">' +
    '<D:response>' +
    `<D:href>${escapeXml(href)}</D:href>` +
    '<D:propstat>' +
    '<D:prop/>' +
    '<D:status>HTTP/1.1 200 OK</D:status>' +
    '</D:propstat>' +
    '</D:response>' +
    '</D:multistatus>'
  );
}

export function buildLockXml(token: string, depth = 'infinity', timeout = 'Second-3600'): string {
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<D:prop xmlns:D="DAV:">' +
    '<D:lockdiscovery>' +
    '<D:activelock>' +
    '<D:locktype><D:write/></D:locktype>' +
    '<D:lockscope><D:exclusive/></D:lockscope>' +
    `<D:depth>${escapeXml(depth)}</D:depth>` +
    `<D:timeout>${escapeXml(timeout)}</D:timeout>` +
    `<D:locktoken><D:href>${escapeXml(token)}</D:href></D:locktoken>` +
    '</D:activelock>' +
    '</D:lockdiscovery>' +
    '</D:prop>'
  );
}
