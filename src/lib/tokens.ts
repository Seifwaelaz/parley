import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { Author } from "../db/mongo.js";

/**
 * Guest identity without accounts or a sessions table: the server signs
 * `{id, name, color}` with HMAC-SHA256. Clients can read their token but can't
 * forge or alter one, so a guest can't post as someone else.
 * (Same idea as a JWT, minus the algorithm-negotiation footguns.)
 */
const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const COLORS = [
  "#6366f1",
  "#0ea5e9",
  "#10b981",
  "#f59e0b",
  "#ef4444",
  "#ec4899",
  "#8b5cf6",
  "#14b8a6",
];

type Payload = Author & { exp: number };

const b64 = (s: string) => Buffer.from(s).toString("base64url");
const sign = (data: string, secret: string) =>
  createHmac("sha256", secret).update(data).digest("base64url");

export function issueGuestToken(name: string, secret: string): { guest: Author; token: string } {
  const guest: Author = {
    id: randomBytes(9).toString("base64url"),
    name,
    color: COLORS[randomInt(COLORS.length)]!,
  };
  const body = b64(JSON.stringify({ ...guest, exp: Date.now() + TOKEN_TTL_MS } satisfies Payload));
  return { guest, token: `${body}.${sign(body, secret)}` };
}

export function verifyGuestToken(token: unknown, secret: string): Author | null {
  if (typeof token !== "string") return null;
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const expected = Buffer.from(sign(body, secret));
  const actual = Buffer.from(sig);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString()) as Payload;
    if (typeof p.exp !== "number" || p.exp < Date.now()) return null;
    return { id: p.id, name: p.name, color: p.color };
  } catch {
    return null;
  }
}

const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
export function generateSlug(length = 8): string {
  let s = "";
  for (let i = 0; i < length; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return s;
}

export const generateOwnerKey = () => randomBytes(24).toString("base64url");
export const hashKey = (key: string) => createHash("sha256").update(key).digest("hex");

export function keyMatches(key: string | undefined, hash: string): boolean {
  if (!key) return false;
  const a = Buffer.from(hashKey(key), "hex");
  const b = Buffer.from(hash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}
