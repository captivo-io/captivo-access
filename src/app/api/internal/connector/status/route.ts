import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqualStr } from "@/lib/secure-compare";
import { db } from "@/lib/db";
import { resolvedConnectorLogLevel, resolvedRecordingRetentionDays } from "@/lib/settings/platform";
import { pendingErasuresByConnector } from "@/lib/recording/erasure";
import { currentTenantId } from "@/lib/tenant/context";
import { requireDataplaneSecret, resolveTenantByConnector, withTenantFrom } from "@/lib/tenant/internal";
import { isVaultKemKey, isVaultPublicKey } from "@/lib/vault/seal";
import { scheduleVaultUpgrade } from "@/lib/vault/upgrade";
import { isSshCaKey } from "@/lib/vault/ssh-ca";
import { sealLegacyCredentials } from "@/lib/vault/store";
import { recordConnectorEvent } from "@/lib/connector/history";

function dataplaneAuthorized(req: NextRequest): boolean {
  const s = process.env.DATAPLANE_SECRET;
  return !!s && timingSafeEqualStr(req.headers.get("x-dataplane-secret"), s);
}

async function tenantFromReq(req: NextRequest): Promise<string | null> {
  const body = (await req.clone().json().catch(() => ({}))) as Record<string, unknown>;
  return resolveTenantByConnector(typeof body.connectorId === "string" ? body.connectorId : "");
}

async function handler(req: NextRequest) {
  if (!dataplaneAuthorized(req)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const connectorId = typeof body.connectorId === "string" ? body.connectorId : "";
  const status = body.status === "ONLINE" || body.status === "OFFLINE" ? body.status : null;
  if (!connectorId || !status) return NextResponse.json({ error: "invalid_body" }, { status: 400 });
  // The data-plane reports a dropped tunnel without a version. An empty one is
  // "not said", never a version: stored, it blanked the card and turned the
  // next update's event into "Updated 2.35.1 → ".
  const version = typeof body.version === "string" && body.version.trim() ? body.version.trim() : null;
  // Never resurrect a REVOKED connector: the data-plane's automatic ONLINE/OFFLINE
  // reports must not overwrite an admin revocation (otherwise an OFFLINE report on
  // session teardown would clear REVOKED and let the connector re-authenticate).
  // updateMany with a status guard also no-ops safely if the connector was deleted.
  const before = await db.connector.findUnique({ where: { id: connectorId }, select: { status: true, version: true, vaultPublicKey: true, vaultKemKey: true } });
  await db.connector.updateMany({
    where: { id: connectorId, status: { not: "REVOKED" } },
    data: {
      status,
      lastSeenAt: new Date(),
      ...(typeof body.remoteAddr === "string" ? { remoteAddr: body.remoteAddr } : {}),
      ...(version ? { version } : {}),
      // The connector's vault key: a changed one means its /data was lost, and
      // secrets sealed to the old key need entering again (shown on the resource).
      ...(isVaultPublicKey(body.vaultPublicKey) ? { vaultPublicKey: body.vaultPublicKey } : {}),
      // Its ML-KEM-768 key (2.97.0+): secrets are then sealed to both (cv2).
      // Reported with every connect; a connect without one (an older or
      // rolled-back connector) clears it, so that connector gets cv1 seals it
      // can open.
      ...(status === "ONLINE" && isVaultPublicKey(body.vaultPublicKey) ? { vaultKemKey: isVaultKemKey(body.vaultKemKey) ? body.vaultKemKey : null } : {}),
      // The SSH certificate authority servers are told to trust: one ssh-ed25519 line, checked by the data plane too.
      ...(isSshCaKey(body.sshCaPublicKey) ? { sshCaPublicKey: body.sshCaPublicKey } : {}),
      // What the connector says it runs as; none means the Docker image. A drop says nothing.
      ...(status === "ONLINE" ? { platform: body.platform === "windows" || body.platform === "linux" ? body.platform : null } : {}),
    },
  });
  // The card's event history: the tunnel coming and going, and new versions.
  if (before && before.status !== "REVOKED") {
    if (status === "ONLINE" && before.status !== "ONLINE") {
      await recordConnectorEvent(connectorId, "ok", before.status === "PENDING" ? "Paired and connected" : "Tunnel opened");
    } else if (status === "OFFLINE" && before.status === "ONLINE") {
      await recordConnectorEvent(connectorId, "bad", "Tunnel dropped");
    }
    if (version && before.version && version !== before.version) {
      await recordConnectorEvent(connectorId, "info", `Updated ${before.version} → ${version}`);
    }
    // The same X25519 key with another ML-KEM key: /data/vault-mlkem.key was
    // lost or not restored with vault.key. Secrets already sealed cv2 to the
    // old pair cannot open any more; say so where the admin looks.
    if (status === "ONLINE" && before.vaultKemKey && isVaultKemKey(body.vaultKemKey) && body.vaultKemKey !== before.vaultKemKey && body.vaultPublicKey === before.vaultPublicKey) {
      await recordConnectorEvent(connectorId, "bad", "Its post-quantum vault key (vault-mlkem.key) changed: restore it from the backup made with vault.key, or enter the saved passwords again");
    }
  }
  // Seal what the cloud still holds in a form it can open, now that this
  // connector can open seals. Never blocks the connector coming online.
  if (status === "ONLINE" && isVaultPublicKey(body.vaultPublicKey)) {
    await sealLegacyCredentials({ connectorId }).catch((e) => console.error("vault: sealing legacy secrets failed", e));
    // Move this connector's stored cv1 seals to the hybrid cv2 format, once its
    // tunnel is up. In the background: never blocks the connector coming online.
    if (isVaultKemKey(body.vaultKemKey)) scheduleVaultUpgrade(connectorId);
  }
  const c = await db.connector.findUnique({ where: { id: connectorId }, select: { egressPolicy: true, logLevel: true } });
  // Carry the recording policy on connect too, so a reconnecting connector resumes
  // its retention sweep and learns any erasures it still owes — previously the
  // on-connect push omitted these, so deletions only ever reached a connector via
  // a later egress/log-level change.
  return NextResponse.json({
    ok: true,
    egressPolicy: c?.egressPolicy ?? "",
    logLevel: await resolvedConnectorLogLevel(c?.logLevel ?? null),
    tenantId: currentTenantId(),
    recordingRetentionDays: await resolvedRecordingRetentionDays(),
    purgeRecordingKeys: (await pendingErasuresByConnector()).get(connectorId) ?? [],
  });
}

export const POST = requireDataplaneSecret(withTenantFrom(tenantFromReq)(handler));
