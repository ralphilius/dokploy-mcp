const KEY_CACHE_TTL_MS = 60 * 60 * 1000;
const KEY_REFRESH_MIN_INTERVAL_MS = 60 * 1000;
const CLOCK_SKEW_SECONDS = 60;
const CERTS_FETCH_TIMEOUT_MS = 10_000;

export interface AccessJwtSettings {
  teamDomain: string;
  audience: string;
}

export interface AccessJwtClaims {
  aud?: string | string[];
  exp?: number;
  nbf?: number;
  iss?: string;
  [claim: string]: unknown;
}

export class AccessJwtError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccessJwtError";
  }
}

interface CachedKeys {
  keys: Map<string, CryptoKey>;
  fetchedAt: number;
}

const keyCache = new Map<string, CachedKeys>();

export function normalizeTeamDomain(value: string): string {
  return value
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

function base64UrlDecode(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) {
    throw new AccessJwtError("Malformed token");
  }
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "="));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function decodeJson(segment: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(base64UrlDecode(segment)));
  } catch (error) {
    if (error instanceof AccessJwtError) throw error;
    throw new AccessJwtError("Malformed token");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AccessJwtError("Malformed token");
  }
  return parsed as Record<string, unknown>;
}

async function fetchKeys(teamDomain: string): Promise<CachedKeys> {
  const response = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`, {
    redirect: "manual",
    signal: AbortSignal.timeout(CERTS_FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new AccessJwtError(`Could not fetch Access signing keys (${response.status})`);
  }
  const body = (await response.json()) as { keys?: unknown };
  const keys = new Map<string, CryptoKey>();
  for (const jwk of Array.isArray(body.keys) ? body.keys : []) {
    const { kid, kty } = (jwk ?? {}) as { kid?: unknown; kty?: unknown };
    if (typeof kid !== "string" || kty !== "RSA") continue;
    keys.set(
      kid,
      await crypto.subtle.importKey(
        "jwk",
        jwk as JsonWebKey,
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      ),
    );
  }
  const cached = { keys, fetchedAt: Date.now() };
  keyCache.set(teamDomain, cached);
  return cached;
}

async function getSigningKey(teamDomain: string, kid: string): Promise<CryptoKey | undefined> {
  let cached = keyCache.get(teamDomain);
  if (!cached || Date.now() - cached.fetchedAt > KEY_CACHE_TTL_MS) {
    cached = await fetchKeys(teamDomain);
  } else if (!cached.keys.has(kid) && Date.now() - cached.fetchedAt > KEY_REFRESH_MIN_INTERVAL_MS) {
    cached = await fetchKeys(teamDomain);
  }
  return cached.keys.get(kid);
}

export async function verifyAccessJwt(
  token: string,
  settings: AccessJwtSettings,
  now: number = Date.now(),
): Promise<AccessJwtClaims> {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new AccessJwtError("Malformed token");
  }
  const [encodedHeader, encodedPayload, encodedSignature] = parts as [string, string, string];

  const header = decodeJson(encodedHeader);
  if (header.alg !== "RS256" || typeof header.kid !== "string") {
    throw new AccessJwtError("Unsupported token algorithm");
  }

  const teamDomain = normalizeTeamDomain(settings.teamDomain);
  const key = await getSigningKey(teamDomain, header.kid);
  if (!key) {
    throw new AccessJwtError("Unknown signing key");
  }

  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    base64UrlDecode(encodedSignature),
    new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`),
  );
  if (!valid) {
    throw new AccessJwtError("Invalid signature");
  }

  const claims = decodeJson(encodedPayload) as AccessJwtClaims;
  const nowSeconds = Math.floor(now / 1000);
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(settings.audience)) {
    throw new AccessJwtError("Audience mismatch");
  }
  if (
    typeof claims.exp !== "number" ||
    !Number.isFinite(claims.exp) ||
    claims.exp + CLOCK_SKEW_SECONDS <= nowSeconds
  ) {
    throw new AccessJwtError("Token expired");
  }
  if (
    claims.nbf !== undefined &&
    !(Number.isFinite(claims.nbf) && claims.nbf - CLOCK_SKEW_SECONDS <= nowSeconds)
  ) {
    throw new AccessJwtError("Token not yet valid");
  }
  if (claims.iss !== undefined && claims.iss !== `https://${teamDomain}`) {
    throw new AccessJwtError("Issuer mismatch");
  }
  return claims;
}
