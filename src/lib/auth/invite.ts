import { db } from "@/lib/db";
import { generateToken, LEGACY_SCAN_MAX, sha256, TOKEN_LENGTH, verifyTokenHash } from "./tokens";
import { normalizeEmail } from "./email";
import { resolvedInviteTtlHours } from "@/lib/settings/platform";
import type { Role } from "@/generated/prisma/enums";

async function ttlMs() {
  return (await resolvedInviteTtlHours()) * 3600_000;
}

export async function createInvite(input: {
  email: string;
  name: string;
  role: Role;
  createdById?: string | null;
  phone?: string | null;
  company?: string | null;
  /** How long the link works; the policy's invite TTL when omitted. */
  ttlHours?: number;
}) {
  const token = generateToken();
  const inv = await db.invite.create({
    data: {
      email: normalizeEmail(input.email),
      name: input.name,
      role: input.role,
      phone: input.phone ?? null,
      company: input.company ?? null,
      // The token is 32 random bytes: a fast hash is enough and can be looked up.
      tokenHash: sha256(token),
      expiresAt: new Date(Date.now() + (input.ttlHours ? input.ttlHours * 3600_000 : await ttlMs())),
      createdById: input.createdById ?? null,
    },
  });
  return { id: inv.id, token };
}

export async function verifyInvite(token: string) {
  if (token.length !== TOKEN_LENGTH) return null;
  const open = { usedAt: null, expiresAt: { gt: new Date() } };
  const hit = await db.invite.findFirst({ where: { ...open, tokenHash: sha256(token) } });
  if (hit) return hit;
  // Invites from before 2.111.0 carry an argon2 hash, which cannot be looked up.
  const candidates = await db.invite.findMany({ where: { ...open, tokenHash: { startsWith: "$argon2" } }, take: LEGACY_SCAN_MAX });
  for (const inv of candidates) {
    if (await verifyTokenHash(token, inv.tokenHash)) return inv;
  }
  return null;
}
