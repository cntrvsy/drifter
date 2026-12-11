import { Context, MiddlewareHandler } from 'hono';
import { DrifterEnv } from './types';

export const SESSION_COOKIE_NAME = 'drifter_session';
export const SESSION_TTL_SECONDS = 86_400; // 24 hours

export async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [digestA, digestB] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(a)),
    crypto.subtle.digest('SHA-256', encoder.encode(b)),
  ]);

  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (a: ArrayBuffer | ArrayBufferView, b: ArrayBuffer | ArrayBufferView) => boolean;
  };

  if (typeof subtle.timingSafeEqual === 'function') {
    return subtle.timingSafeEqual(digestA, digestB);
  }

  const viewA = new Uint8Array(digestA);
  const viewB = new Uint8Array(digestB);
  let diff = 0;
  for (let i = 0; i < viewA.length; i++) {
    diff |= viewA[i] ^ viewB[i];
  }
  return diff === 0;
}

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function signPayload(payload: string, secret: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(`drifter-session:${payload}`));
  return toHex(sig);
}

export async function createSessionToken(
  secret: string,
  nowMs: number = Date.now()
): Promise<string> {
  const expSec = Math.floor(nowMs / 1000) + SESSION_TTL_SECONDS;
  const payload = String(expSec);
  const signature = await signPayload(payload, secret);
  return `${payload}.${signature}`;
}

export async function verifySessionToken(
  token: string,
  secret: string,
  nowMs: number = Date.now()
): Promise<boolean> {
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [expStr, providedSig] = parts;
  if (!/^\d+$/.test(expStr) || !providedSig) return false;

  const expSec = Number.parseInt(expStr, 10);
  if (!Number.isFinite(expSec) || expSec <= Math.floor(nowMs / 1000)) {
    return false;
  }

  const expectedSig = await signPayload(expStr, secret);
  return timingSafeEqualStrings(providedSig, expectedSig);
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = part.slice(0, eqIdx).trim();
    const value = part.slice(eqIdx + 1).trim();
    if (name) {
      try {
        result[name] = decodeURIComponent(value);
      } catch {
        result[name] = value;
      }
    }
  }
  return result;
}

export async function isAuthenticatedRequest(
  c: Context<{ Bindings: DrifterEnv }>
): Promise<'ok' | 'unconfigured' | 'unauthorized'> {
  const secret = c.env.DRIFTER_ADMIN_SECRET;
  if (!secret || !secret.trim()) {
    return 'unconfigured';
  }

  const authHeader = c.req.header('Authorization') ?? '';
  if (authHeader.startsWith('Bearer ')) {
    const providedToken = authHeader.slice('Bearer '.length);
    if (await timingSafeEqualStrings(providedToken, secret)) {
      return 'ok';
    }
  }

  const cookies = parseCookies(c.req.header('Cookie'));
  const sessionToken = cookies[SESSION_COOKIE_NAME];
  if (sessionToken && (await verifySessionToken(sessionToken, secret))) {
    return 'ok';
  }

  return 'unauthorized';
}

export const requireAdminAuth: MiddlewareHandler<{ Bindings: DrifterEnv }> = async (c, next) => {
  const status = await isAuthenticatedRequest(c);
  if (status === 'unconfigured') {
    c.header('Cache-Control', 'no-store');
    return c.json(
      {
        success: false,
        error: 'Admin endpoint disabled: DRIFTER_ADMIN_SECRET is not configured.',
      },
      503
    );
  }

  if (status === 'unauthorized') {
    c.header('Cache-Control', 'no-store');
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }

  await next();
  c.header('Cache-Control', 'no-store');
};
