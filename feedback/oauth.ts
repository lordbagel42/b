// Sign in with Amp, ported from the Box template's oauth.ts: PKCE, a verified RS256 ID token, and
// sealed cookies. The app never calls the Amp API, so it keeps no access or refresh tokens.
import { createCipheriv, createDecipheriv, createHash, createPublicKey, randomBytes, verify } from "node:crypto";

export const ISSUER = "https://auth.ampcode.com";

export type Transaction = { state: string; nonce: string; verifier: string; returnTo: string; expiresAt: number };
export type Config = { clientID: string; clientSecret: string; redirectURI: string };

export function newTransaction(returnTo: string): Transaction {
  const random = () => randomBytes(32).toString("base64url");
  return { state: random(), nonce: random(), verifier: random(), returnTo, expiresAt: Date.now() + 10 * 60_000 };
}

export function authorizationURL(config: Config, tx: Transaction): string {
  const url = new URL(`${ISSUER}/oauth2/authorize`);
  url.search = new URLSearchParams({
    client_id: config.clientID,
    code_challenge: createHash("sha256").update(tx.verifier).digest("base64url"),
    code_challenge_method: "S256",
    nonce: tx.nonce,
    redirect_uri: config.redirectURI,
    resource: "https://ampcode.com/api/v2",
    response_type: "code",
    scope: "openid profile email",
    state: tx.state,
  }).toString();
  return url.toString();
}

/** Exchanges the code and returns the verified Amp user ID (the ID token's `sub`) and name. */
export async function signIn(config: Config, code: string, tx: Transaction): Promise<{ sub: string; name: string }> {
  const response = await fetch(`${ISSUER}/oauth2/token`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: config.clientID,
      client_secret: config.clientSecret,
      grant_type: "authorization_code",
      code,
      code_verifier: tx.verifier,
      redirect_uri: config.redirectURI,
      resource: "https://ampcode.com/api/v2",
    }),
  });
  const payload = (await response.json().catch(() => null)) as { id_token?: unknown } | null;
  if (!response.ok || typeof payload?.id_token !== "string") throw new Error(`Amp token exchange failed with HTTP ${response.status}`);
  const claims = await verifyIDToken(config, payload.id_token, tx.nonce);
  return { sub: claims.sub as string, name: typeof claims.name === "string" ? claims.name : (claims.sub as string) };
}

async function verifyIDToken(config: Config, token: string, nonce: string): Promise<Record<string, unknown>> {
  const [h, p, s] = token.split(".");
  if (!h || !p || !s) throw new Error("Malformed ID token");
  const header = JSON.parse(Buffer.from(h, "base64url").toString("utf8"));
  const claims = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
  if (header.alg !== "RS256" || typeof header.kid !== "string") throw new Error("Unexpected ID token header");
  const jwks = (await (await fetch(`${ISSUER}/oauth2/jwks`)).json()) as { keys?: Array<Record<string, unknown>> };
  const jwk = jwks.keys?.find((key) => key.kid === header.kid && key.kty === "RSA");
  if (!jwk) throw new Error("ID token signing key is unavailable");
  const key = createPublicKey({ key: jwk as never, format: "jwk" });
  if (!verify("RSA-SHA256", Buffer.from(`${h}.${p}`), key, Buffer.from(s, "base64url"))) throw new Error("Bad ID token signature");
  const audiences = typeof claims.aud === "string" ? [claims.aud] : Array.isArray(claims.aud) ? claims.aud : [];
  if (
    claims.iss !== ISSUER ||
    !audiences.includes(config.clientID) ||
    (claims.azp !== undefined && claims.azp !== config.clientID) ||
    typeof claims.exp !== "number" ||
    claims.exp * 1000 <= Date.now() ||
    typeof claims.sub !== "string" ||
    claims.nonce !== nonce
  )
    throw new Error("ID token claims are invalid");
  return claims;
}

const key = (secret: string) => createHash("sha256").update(secret).digest();

/** Encrypts and authenticates data before it goes into a cookie. */
export function seal(payload: object, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(secret), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

export function unseal<T>(value: string | undefined, secret: string): T | null {
  if (!value) return null;
  try {
    const data = Buffer.from(value, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", key(secret), data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8")) as T;
  } catch {
    return null;
  }
}
