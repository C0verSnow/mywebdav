import { encodeHrefPath } from './path.ts';
import { escapeXml } from './xml.ts';

export interface HtmlDirectoryItem {
  name: string;
  isDir: boolean;
  size: number;
  modifiedTime?: string;
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDate(iso?: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString().split('T')[0];
}

const FOLDER_ICON =
  '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">' +
  '<path fill="#58a6ff" d="M1.75 2.5A1.75 1.75 0 0 0 0 4.25v8.5C0 13.716.784 14.5 1.75 14.5h12.5A1.75 1.75 0 0 0 16 12.75v-6.5A1.75 1.75 0 0 0 14.25 4.5H7.5L6.1 2.9a1.25 1.25 0 0 0-.94-.4H1.75Z"/>' +
  '</svg>';

const FILE_ICON =
  '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">' +
  '<path fill="#8b949e" d="M3.75 1.5a.25.25 0 0 0-.25.25v12.5c0 .138.112.25.25.25h8.5a.25.25 0 0 0 .25-.25V6H9.75A1.75 1.75 0 0 1 8 4.25V1.5H3.75Zm5.75.56v2.19c0 .138.112.25.25.25h2.19L9.5 2.06Z"/>' +
  '</svg>';

export function renderDirectoryHtml(
  siteName: string,
  basePath: string,
  requestPath: string,
  isRoot: boolean,
  items: HtmlDirectoryItem[]
): string {
  const safeSiteName = escapeXml(siteName);
  const safeBaseHref = escapeXml(encodeHrefPath(basePath));
  const titleSuffix = isRoot ? '' : ` - ${escapeXml(requestPath)}`;

  const rows: string[] = [];
  if (!isRoot) {
    rows.push(`<a href="../"><div class="name">${FOLDER_ICON}<strong>../</strong></div></a>`);
  }

  for (const item of items) {
    const safeName = escapeXml(item.name);
    const href = encodeURIComponent(item.name) + (item.isDir ? '/' : '');
    const dateStr = formatDate(item.modifiedTime);
    const dateCell = dateStr ? `<div class="meta">${escapeXml(dateStr)}</div>` : '';
    if (item.isDir) {
      rows.push(
        `<a href="${escapeXml(href)}"><div class="name">${FOLDER_ICON}<strong>${safeName}/</strong></div>${dateCell}</a>`
      );
    } else {
      rows.push(
        `<a href="${escapeXml(href)}"><div class="name">${FILE_ICON}<span>${safeName}</span></div><div class="meta">${escapeXml(formatSize(item.size))}</div>${dateCell}</a>`
      );
    }
  }

  const content =
    rows.length > 0
      ? rows.join('')
      : '<div class="empty">Empty directory</div>';

  return (
    '<!DOCTYPE html><html lang="en"><head>' +
    '<meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<title>${safeSiteName}${titleSuffix}</title>` +
    '<style>' +
    '*{box-sizing:border-box}body{margin:0;padding:16px;font:15px/1.4 system-ui,-apple-system,sans-serif;background:#0d1117;color:#c9d1d9}' +
    'header,main{max-width:960px;margin:0 auto 12px;background:#161b22;border:1px solid #30363d;border-radius:6px}' +
    'header{padding:14px 16px;font-size:18px;font-weight:600}header a{color:#f0f6fc;text-decoration:none}' +
    'main a{display:flex;align-items:center;gap:12px;padding:11px 16px;color:inherit;text-decoration:none;border-bottom:1px solid #21262d}' +
    'main a:last-child{border-bottom:0}main a:hover{background:#1f242c;color:#58a6ff}' +
    '.name{flex:1;min-width:0;display:flex;align-items:center;gap:10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
    '.meta{color:#8b949e;font-size:13px;white-space:nowrap}.empty{padding:24px;text-align:center;color:#8b949e}' +
    '</style></head><body>' +
    `<header><a href="${safeBaseHref}">${safeSiteName}</a></header>` +
    `<main>${content}</main>` +
    '</body></html>'
  );
}
