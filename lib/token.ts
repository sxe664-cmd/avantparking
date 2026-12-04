import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { AppError } from "./server/errors";

function signature(permitId: string): string {
  const secret = process.env.PERMIT_LINK_SECRET;
  if (!secret) throw new AppError("configuration_error", "PERMIT_LINK_SECRET is required.");
  return createHmac("sha256", secret).update(permitId).digest("base64url");
}

export function createPermitToken(permitId: string): string {
  return `${permitId}.${signature(permitId)}`;
}

export function verifyPermitToken(token: string): string | null {
  const parts = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.([\w-]{43})$/i.exec(token);
  if (!parts) return null;
  const [, permitId, signed] = parts;
  return timingSafeEqual(Buffer.from(signed), Buffer.from(signature(permitId))) ? permitId : null;
}
