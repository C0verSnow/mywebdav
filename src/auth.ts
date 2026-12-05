const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface BasicCredentials {
  user: string;
  pass: string;
}

/**
 * Parse an HTTP Basic Authorization header (RFC 7617).
 * - Case-insensitive scheme ("Basic", "basic")
 * - Supports UTF-8 usernames/passwords and passwords containing `:`
 * - Rejects malformed base64 and ASCII control characters without throwing
 */
export function parseBasicAuth(headerValue: string | null): BasicCredentials | null {
  if (!headerValue) return null;
  const match = headerValue.trim().match(/^([A-Za-z]+)\s+([^\s]+)$/);
  if (!match) return null;

  const [, scheme, encoded] = match;
  if (scheme.toLowerCase() !== 'basic') return null;

  let decoded: string;
  try {
    const binary = atob(encoded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    decoded = textDecoder.decode(bytes);
  } catch {
    return null;
  }

  // Reject ASCII control characters (0x00-0x1F, 0x7F)
  if (/[\x00-\x1f\x7f]/.test(decoded)) {
    return null;
  }

  const sepIndex = decoded.indexOf(':');
  if (sepIndex <= 0) return null;

  return {
    user: decoded.slice(0, sepIndex),
    pass: decoded.slice(sepIndex + 1),
  };
}

/**
 * Constant-time string comparison via SHA-256 digest comparison.
 *
 * Hashing both inputs to fixed 32-byte digests hides secret length and works
 * uniformly in both Cloudflare Workers and standard Node/Web Crypto runtimes.
 */
export async function timingSafeEqualString(a: string, b: string): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest('SHA-256', textEncoder.encode(a)),
    crypto.subtle.digest('SHA-256', textEncoder.encode(b)),
  ]);

  const bytesA = new Uint8Array(hashA);
  const bytesB = new Uint8Array(hashB);

  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (a: ArrayBufferView | ArrayBuffer, b: ArrayBufferView | ArrayBuffer) => boolean;
  };
  if (typeof subtle.timingSafeEqual === 'function') {
    return subtle.timingSafeEqual(bytesA, bytesB);
  }

  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
}

/**
 * Verify Basic Auth credentials against the configured user map.
 * Performs a dummy hash comparison when the username does not exist to avoid
 * leaking valid usernames via response timing.
 */
export async function verifyCredentials(
  users: Record<string, string>,
  creds: BasicCredentials | null
): Promise<boolean> {
  if (!creds) return false;
  const hasUser = Object.prototype.hasOwnProperty.call(users, creds.user);
  const expected = hasUser ? users[creds.user] : 'dummy-constant-time-placeholder';
  const passwordMatches = await timingSafeEqualString(expected, creds.pass);
  return hasUser && passwordMatches;
}

/**
 * Sanitize realm value for WWW-Authenticate header (prevent header injection).
 */
export function sanitizeRealm(name: string): string {
  return name.replace(/[\r\n]/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Build a standard 401 response that ALWAYS includes `WWW-Authenticate`
 * (RFC 7235 §3.1).
 */
export function unauthorizedResponse(realm: string, message = 'Unauthorized'): Response {
  return new Response(message, {
    status: 401,
    headers: {
      'WWW-Authenticate': `Basic realm="${sanitizeRealm(realm)}", charset="UTF-8"`,
      'Content-Type': 'text/plain; charset=utf-8',
    },
  });
}
