import { db } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";
import { computeAdminHash } from "@/lib/audit/admin-chain";
import { chainKey, lockChain } from "@/lib/audit/chain-key";
import { auditJson, auditText } from "@/lib/audit/clean-text";
import { currentTenantId } from "@/lib/tenant/context";
import { kickLogForwarding } from "@/lib/logforward/pump";

export interface AdminActor { id: string; email: string | null }

// Records a security-critical admin mutation into the tamper-evident admin
// chain. Best-effort: a failure to write the audit row is logged but never
// thrown, so it can never break the action. A missed row is a coverage gap,
// not a chain break — the surviving rows still verify against each other.
// Returns whether the row was written: an action that must not happen
// unrecorded (showing a saved password) writes first and stops on false.
//
// The append is serialized on the tenant's admin-chain lock (lockChain) so
// concurrent admin actions never race the chain head.
export async function recordAdminAction(raw: {
  actor: AdminActor;
  action: string;
  targetType?: string;
  targetId?: string;
  summary: string;
  metadata?: Record<string, unknown>;
  clientIp?: string | null;
}): Promise<boolean> {
  try {
    const input = auditJson({ ...raw, metadata: undefined });
    const actorId = auditText(raw.actor.id);
    const timestamp = new Date();
    // As it will be stored: what the hash covers is what a reader gets back.
    const metadata = raw.metadata ? (auditJson(JSON.parse(JSON.stringify(raw.metadata))) as Record<string, unknown>) : null;
    await db.$transaction(async (tx) => {
      await lockChain(tx, "admin");
      const head = await tx.auditChainState.upsert({
        where: chainKey("admin"),
        create: { tenantId: currentTenantId(), scope: "admin" },
        update: {},
        select: { lastSeq: true, lastHash: true },
      });
      const seq = head.lastSeq + BigInt(1);
      const prevHash = head.lastHash;
      const hash = computeAdminHash(prevHash, {
        seq,
        timestamp,
        actorId,
        actorEmail: input.actor.email,
        action: input.action,
        targetType: input.targetType ?? null,
        targetId: input.targetId ?? null,
        summary: input.summary,
        metadata,
        clientIp: input.clientIp ?? null,
      });
      await tx.adminAuditEvent.create({
        data: {
          timestamp,
          actorId,
          actorEmail: input.actor.email,
          action: input.action,
          targetType: input.targetType ?? null,
          targetId: input.targetId ?? null,
          summary: input.summary,
          metadata: metadata ? (metadata as Prisma.InputJsonValue) : undefined,
          clientIp: input.clientIp ?? null,
          seq,
          prevHash,
          hash,
        },
      });
      await tx.auditChainState.update({ where: chainKey("admin"), data: { lastSeq: seq, lastHash: hash } });
    });
    kickLogForwarding();
    return true;
  } catch (e) {
    console.error("recordAdminAction failed:", raw.action, e);
    return false;
  }
}
