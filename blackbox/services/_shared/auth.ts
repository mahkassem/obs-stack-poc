// Tiny dependency-free JWT (HS256) helpers + Express-compatible middleware.
// This file is shared verbatim by every service (copied into each image).
// ponytail: symmetric HS256 shared secret; swap for JWKS if services diverge.
import crypto from "node:crypto";
import { tagUser } from "./otel";

const JWT_SECRET = process.env.JWT_SECRET || "dev-jwt-secret";

export interface AuthUser {
  id: number;
  email: string;
}

// Structural subset of Express's Request/Response/NextFunction so this file
// compiles without depending on express or @types/express.
export interface Req {
  headers: Record<string, string | string[] | undefined>;
}
export interface Res {
  status(code: number): { json(body: unknown): unknown };
}
export type Next = () => void;

const b64u = (buf: Buffer) => buf.toString("base64url");
const hmac = (data: string) =>
  crypto.createHmac("sha256", JWT_SECRET).update(data).digest();

export function signToken(user: AuthUser, ttlSeconds = 24 * 60 * 60): string {
  const header = b64u(Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const payload = b64u(
    Buffer.from(
      JSON.stringify({
        sub: String(user.id),
        email: user.email,
        exp: Math.floor(Date.now() / 1000) + ttlSeconds,
      })
    )
  );
  const data = `${header}.${payload}`;
  return `${data}.${b64u(hmac(data))}`;
}

export function verifyToken(token: string): AuthUser {
  const [h, p, s] = token.split(".");
  if (!h || !p || !s) throw new Error("malformed token");
  const expected = hmac(`${h}.${p}`);
  const given = Buffer.from(s, "base64url");
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
    throw new Error("bad signature");
  }
  const payload = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
  if (typeof payload.exp === "number" && payload.exp < Date.now() / 1000) {
    throw new Error("token expired");
  }
  return { id: Number(payload.sub), email: String(payload.email) };
}

export function bearerToken(req: Req): string {
  const header = req.headers.authorization;
  const value = Array.isArray(header) ? header[0] : header || "";
  return value.startsWith("Bearer ") ? value.slice(7) : "";
}

export function requireAuth(req: Req, res: Res, next: Next): void {
  const token = bearerToken(req);
  if (!token) {
    res.status(401).json({ error: "missing bearer token" });
    return;
  }
  try {
    const user = verifyToken(token);
    (req as Req & { user: AuthUser }).user = user;
    tagUser(user.id);
    next();
  } catch {
    res.status(401).json({ error: "invalid token" });
  }
}

export function authedUser(req: Req): AuthUser {
  return (req as Req & { user: AuthUser }).user;
}

// ponytail: shared internal token guards service-to-service calls; mTLS if this grows.
export function requireInternal(req: Req, res: Res, next: Next): void {
  const expected = process.env.INTERNAL_TOKEN || "dev-internal-token";
  if (req.headers["x-internal-token"] !== expected) {
    res.status(403).json({ error: "internal only" });
    return;
  }
  next();
}
