import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

export interface OwnerTokenPayload {
  role: "owner";
  groupId?: string;
  iat: number;
  exp: number;
}

export function hashPin(pin: string, salt?: string): { salt: string; hash: string } {
  const s = salt || randomBytes(16).toString("hex");
  const derived = scryptSync(String(pin), s, 32).toString("hex");
  return { salt: s, hash: derived };
}

export function verifyPin(pin: string, salt: string, expectedHash: string): boolean {
  if (!pin || !salt || !expectedHash) return false;
  const candidate = scryptSync(String(pin), salt, 32);
  const target = Buffer.from(expectedHash, "hex");
  if (candidate.length !== target.length) return false;
  return timingSafeEqual(candidate, target);
}

export function createOwnerToken(secret: string, groupId = "default"): string {
  const now = Date.now();
  const payload: OwnerTokenPayload = {
    role: "owner",
    groupId,
    iat: now,
    exp: now + 30 * 24 * 60 * 60 * 1000,
  };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${sig}`;
}

export function verifyOwnerToken(req: Request, secret: string, expectedGroupId = "default"): boolean {
  const auth = req.headers.get("authorization") || req.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) return false;
  const token = auth.slice(7).trim();
  const parts = token.split(".");
  if (parts.length !== 2) return false;
  const [body, sig] = parts;
  if (!body || !sig) return false;

  const expectedSig = createHmac("sha256", secret).update(body).digest();
  let providedSig: Buffer;
  try {
    providedSig = Buffer.from(sig, "base64url");
  } catch {
    return false;
  }
  if (expectedSig.length !== providedSig.length) return false;
  if (!timingSafeEqual(expectedSig, providedSig)) return false;

  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as OwnerTokenPayload;
    if (payload.role !== "owner") return false;
    if ((payload.groupId || "default") !== expectedGroupId) return false;
    if (typeof payload.exp !== "number" || Date.now() > payload.exp) return false;
    return true;
  } catch {
    return false;
  }
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}
