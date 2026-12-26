import { NextRequest, NextResponse } from "next/server";
import { readHistory } from "@/lib/vault/history";
import { getCurrentUser } from "@/lib/current-user";
import { can } from "@/lib/auth/roles";
import { db } from "@/lib/db";
import { Prisma } from "@/generated/prisma/client";
import { recordAdminAction } from "@/lib/audit/admin";
import { clientIp } from "@/lib/request-ip";
import { withTenantRoute } from "@/lib/tenant/request";
import { SLOW_SCOPE_BUDGET_MS } from "@/lib/tenant/scope";
import { isSealedValue, isVaultKemKey, isVaultPublicKey } from "@/lib/vault/seal";
import { AFTER_REVEAL_ROTATES_MS, callConnector, canRotate, directoriesForRotation, directoryForCredential, holders, nextScheduled, isDbMethod, rotationMethod } from "@/lib/vault/rotation";
import { kickRotation } from "@/lib/vault/rotation-pass";
import { rotationStatus } from "@/lib/vault/rotation-status";
import { sealsOf } from "@/lib/vault/store";
import { resolvedRevealRequiresReason } from "@/lib/settings/platform";
import { endCheckout } from "@/lib/vault/checkout";
import { compareSemver } from "@/lib/updates/semver";
import { providerLabel, SSH_CA_MIN_CONNECTOR, VAULT_PROVIDER_MIN_CONNECTOR, VAULT_PROVIDER_MIN_CONNECTOR_MORE } from "@/lib/vault/providers";

const minFor = (source: string | null) => source === "sshca" ? SSH_CA_MIN_CONNECTOR : source === "hashicorp" || source === "cyberark" ? VAULT_PROVIDER_MIN_CONNECTOR : VAULT_PROVIDER_MIN_CONNECTOR_MORE;

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const LINUX_USER = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}\$?$/;
/** A Windows reconcile account: Administrator, .\Administrator or DOMAIN\name (NetBIOS or DNS domain). */
const WINDOWS_USER = /^(?:(?:\.|[A-Za-z0-9][A-Za-z0-9.-]{0,63})\\)?[^\s"\\/[\]:;|=,+*?<>@]{1,20}$/;
/** A database account's name: it only signs in, it is never put in a statement. */
const DB_USER = /^[^\s'"\\]{1,63}$/;

type Admin = NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>;

async function admin(): Promise<{ error: NextResponse } | { user: Admin }> {
  const u = await getCurrentUser();
  if (!u) return { error: NextResponse.json({ error: "unauthorized" }, { status: 401 }) };
  if (!can(u.role, "configure")) return { error: NextResponse.json({ error: "forbidden" }, { status: 403 }) };
  return { user: u };
}

export const GET = withTenantRoute(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const a = await admin();
  if ("error" in a) return a.error;
  const s = await rotationStatus((await params).id);
  if (!s) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json(s);
});

// The rotation settings: triggers, the reconcile account (Linux, Windows, a
// database), and for RDP whether the account is the server's own or the domain's.
export const PUT = withTenantRoute(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const a = await admin();
  if ("error" in a) return a.error;
  const { id } = await params;
  const s = await rotationStatus(id);
  if (!s) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const afterSession = b.afterSession === true;
  const everyDays = b.everyDays == null ? null : Number(b.everyDays);
  if (everyDays !== null && (!Number.isInteger(everyDays) || everyDays < 1 || everyDays > 365)) return NextResponse.json({ error: "invalid_interval" }, { status: 400 });
  const verifyDaily = b.verifyDaily === true;
  const on = afterSession || everyDays !== null;
  // RDP domain account: the directory it is rotated in. undefined keeps, null
  // goes back to working it out, an id must be one of this tenant's directories.
  let directory: Record<string, unknown> = {};
  if (b.directoryId !== undefined) {
    if (!s.windowsAccount) return NextResponse.json({ error: "account_rdp_only" }, { status: 400 });
    if (b.directoryId !== null && (typeof b.directoryId !== "string" || !s.directories.some((d) => d.id === b.directoryId))) return NextResponse.json({ error: "directory_not_found" }, { status: 400 });
    directory = { directoryId: b.directoryId };
  }
  const recheck = b.account !== undefined || b.directoryId !== undefined;
  if ((on || verifyDaily) && s.unsupported && !recheck) return NextResponse.json({ error: "rotation_unsupported", detail: s.unsupported }, { status: 400 });
  if (on && s.native) return NextResponse.json({ error: "rotation_with_native" }, { status: 400 });

  // RDP: undefined keeps, null goes back to reading it from the user name.
  let account: Record<string, unknown> = {};
  if (b.account !== undefined) {
    if (!s.windowsAccount) return NextResponse.json({ error: "account_rdp_only" }, { status: 400 });
    if (b.account !== null && b.account !== "local" && b.account !== "domain") return NextResponse.json({ error: "invalid_account" }, { status: 400 });
    account = { rotationAccount: b.account };
  }
  if (recheck) {
    const c = await db.vaultCredential.findUnique({
      where: { siteId: id },
      select: {
        protocol: true, secretKind: true, username: true, guacParams: true, rotationAccount: true, directoryId: true,
        site: { select: { connector: { select: { id: true, name: true, status: true, version: true, vaultPublicKey: true } }, connectorGroup: { select: { members: { select: { connector: { select: { id: true, name: true, status: true, version: true, vaultPublicKey: true } } } } } } } },
      },
    });
    const dirs = await directoriesForRotation();
    const next = c ? { ...c, ...(b.account !== undefined ? { rotationAccount: b.account as string | null } : {}), ...(b.directoryId !== undefined ? { directoryId: b.directoryId as string | null } : {}) } : null;
    const m = next ? rotationMethod(next, directoryForCredential(next, holders(next).map((h) => h.id), dirs), { directories: dirs.length > 0 }) : null;
    if (m && "unsupported" in m) {
      if (on || verifyDaily) return NextResponse.json({ error: "rotation_unsupported", detail: m.unsupported }, { status: 400 });
    } else if (m) s.method = m.method;
  }

  // undefined: keep; null: remove; object: replace (sealed in the browser).
  let reconcile: Record<string, unknown> = {};
  if (b.reconcile === null) reconcile = { reconcileUsername: null, reconcileKind: null, reconcileSeals: Prisma.DbNull };
  else if (b.reconcile && typeof b.reconcile === "object") {
    const db = isDbMethod(s.method);
    const win = s.method === "windows";
    if (s.method !== "linux" && !win && !db) return NextResponse.json({ error: "reconcile_linux_only" }, { status: 400 });
    const r = b.reconcile as Record<string, unknown>;
    const username = typeof r.username === "string" ? r.username.trim() : "";
    const kind = r.kind === "KEY" && s.method === "linux" ? "KEY" : "PASSWORD";
    if (!(db ? DB_USER : win ? WINDOWS_USER : LINUX_USER).test(username)) return NextResponse.json({ error: "invalid_reconcile_user" }, { status: 400 });
    const keys = new Set(s.keys.map((k) => k.key));
    const seals: Record<string, string> = {};
    for (const [k, v] of Object.entries((r.seals ?? {}) as Record<string, unknown>)) {
      if (!keys.has(k)) continue; // not a connector of this resource
      if (!isSealedValue(v)) return NextResponse.json({ error: "invalid_sealed_secret" }, { status: 400 });
      seals[k] = v;
    }
    if (Object.keys(seals).length === 0) return NextResponse.json({ error: "vault_key_changed" }, { status: 409 });
    reconcile = { reconcileUsername: username, reconcileKind: kind, reconcileSeals: seals as Prisma.InputJsonValue };
  }

  const cur = await db.vaultCredential.findUnique({ where: { siteId: id }, select: { rotatedAt: true, rotateDueAt: true, rotateEveryDays: true, rotateAfterSession: true } });
  const now = new Date();
  // The schedule sets the next date; switching everything off clears it.
  const dueAt = !on ? null : everyDays !== cur?.rotateEveryDays || !cur?.rotateDueAt ? nextScheduled({ rotateEveryDays: everyDays, rotatedAt: cur?.rotatedAt ?? null }, now) : cur.rotateDueAt;
  await db.vaultCredential.update({
    where: { siteId: id },
    data: { rotateAfterSession: afterSession, rotateEveryDays: everyDays, rotateVerifyDaily: verifyDaily, rotateDueAt: dueAt, ...reconcile, ...account, ...directory },
  });
  const parts = [afterSession && "after each session", everyDays && `every ${everyDays} day${everyDays === 1 ? "" : "s"}`].filter(Boolean).join(" and ");
  const site = await db.site.findUnique({ where: { id }, select: { name: true } });
  await recordAdminAction({
    actor: { id: a.user.id, email: a.user.email },
    action: "resource.rotation_update", targetType: "resource", targetId: id,
    summary: `${on ? `Set "${site?.name}" to rotate its password ${parts}` : `Turned password rotation off for "${site?.name}"`}${verifyDaily ? ", checked daily" : ""}${b.reconcile === null ? "; removed the reconcile account" : b.reconcile ? `; reconcile account ${String((b.reconcile as Record<string, unknown>).username)}` : ""}`,
    metadata: { afterSession, everyDays, verifyDaily, ...(b.account !== undefined ? { account: b.account } : {}), ...(b.directoryId !== undefined ? { directoryId: b.directoryId } : {}) },
    clientIp: clientIp(req.headers) ?? null,
  });
  return NextResponse.json({ ok: true });
});

// "Rotate now", and "Reveal" (an admin sees the password once, with a reason).
export const POST = withTenantRoute(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const a = await admin();
  if ("error" in a) return a.error;
  const { id } = await params;
  const s = await rotationStatus(id);
  if (!s) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const actor = { id: a.user.id, email: a.user.email };

  if (b.action === "rotate") {
    if (s.unsupported) return NextResponse.json({ error: "rotation_unsupported", detail: s.unsupported }, { status: 400 });
    if (s.native) return NextResponse.json({ error: "rotation_with_native" }, { status: 400 });
    if (s.waiting) return NextResponse.json({ error: "rotation_waiting", detail: s.waiting }, { status: 409 });
    await db.vaultCredential.update({ where: { siteId: id }, data: { rotateDueAt: new Date() } });
    kickRotation(0, { siteId: id, force: true, actor });
    return NextResponse.json({ ok: true });
  }

  // The customer's own vault: ask the connector to fetch it once and say whether the vault answers.
  if (b.action === "check") {
    if (!s.vaultSource) return NextResponse.json({ error: "not_external" }, { status: 400 });
    if (s.waiting) return NextResponse.json({ error: "rotation_waiting", detail: s.waiting }, { status: 409 });
    const c = await db.vaultCredential.findUnique({ where: { siteId: id }, select: { secret: true, sealedTo: true, extraSeals: true } });
    const seals = c ? sealsOf(c) : {};
    const holders = await db.connector.findMany({ where: { id: { in: s.keys.map((k) => k.connectorId) } }, select: { id: true, name: true, status: true, version: true, vaultPublicKey: true }, orderBy: { id: "asc" } });
    const pick = holders.find((h) => h.status === "ONLINE" && h.vaultPublicKey && seals[h.vaultPublicKey] && compareSemver(h.version, minFor(s.vaultSource)) !== -1);
    if (!c || !pick) return NextResponse.json({ error: "rotation_waiting", detail: `Needs a connector on ${minFor(s.vaultSource)} or later that holds the reference and is online.` }, { status: 409 });
    const ans = await callConnector(pick.id, { op: "verify", method: "ref", host: s.target.host, port: String(s.target.port), username: s.target.username, current: seals[pick.vaultPublicKey!] });
    const ok = ans.outcome === "ok" && !ans.error;
    await recordAdminAction({
      actor, action: "resource.vault_check", targetType: "resource", targetId: id,
      summary: s.vaultSource === "sshca"
        ? `Checked the certificate sign-in of ${s.target.username}@${s.target.host}: ${ok ? "the server accepts the connector's certificate" : "failed"}`
        : `Checked the ${providerLabel(s.vaultSource) ?? "external vault"} credential of ${s.target.username}@${s.target.host}: ${ok ? "the vault hands it out" : "failed"}`,
      // What the vault answered, so a failed check can be read later (never a secret: connector/vaultprovider.go words it).
      metadata: { connectorId: pick.id, ok, ...(ok ? {} : { detail: String(ans.detail ?? ans.error ?? "The vault did not answer.").slice(0, 400) }) },
      clientIp: clientIp(req.headers) ?? null,
    });
    return NextResponse.json({ ok, detail: ok ? null : ans.detail ?? ans.error ?? "The vault did not answer." });
  }

  // End someone's check-out now: the password is changed (or the admins told).
  if (b.action === "end_checkout") {
    if (!s.checkout) return NextResponse.json({ error: "not_checked_out" }, { status: 409 });
    await endCheckout(s.checkout.id, "admin", actor);
    return NextResponse.json({ ok: true });
  }

  if (b.action === "reveal") {
    if (s.vaultSource) return NextResponse.json({ error: "reveal_external", detail: s.vaultSource === "sshca" ? "There is no password: sessions sign in with certificates the connector signs." : "This credential lives in your own vault; read it there." }, { status: 400 });
    const reason = typeof b.reason === "string" ? b.reason.trim() : "";
    // A reason is required unless the Policy page turned that off; the reveal is in the audit log either way.
    if (reason.length < 10 && (await resolvedRevealRequiresReason())) return NextResponse.json({ error: "reason_required" }, { status: 400 });
    if (!isVaultPublicKey(b.publicKey)) return NextResponse.json({ error: "invalid_key" }, { status: 400 });
    if (s.waiting) return NextResponse.json({ error: "rotation_waiting", detail: s.waiting }, { status: 409 });
    const c = await db.vaultCredential.findUnique({
      where: { siteId: id },
      select: { secret: true, sealedTo: true, extraSeals: true, history: true, site: { select: { name: true } } },
    });
    // `version` counts back through the earlier passwords (0 = the one before the current); absent = the current one.
    const earlier = b.version === undefined || b.version === null ? null : readHistory(c?.history)[Number(b.version)] ?? undefined;
    if (earlier === undefined) return NextResponse.json({ error: "version_not_found" }, { status: 404 });
    const shown = earlier ? earlier.target : s.target;
    const seals = earlier ? earlier.seals : c ? sealsOf(c) : {};
    const holders = await db.connector.findMany({ where: { id: { in: s.keys.map((k) => k.connectorId) } }, select: { id: true, name: true, status: true, version: true, vaultPublicKey: true }, orderBy: { id: "asc" } });
    const pick = holders.find((h) => canRotate(h, s.method) && h.vaultPublicKey && seals[h.vaultPublicKey]);
    if (!c || !pick) return NextResponse.json({ error: "rotation_waiting", detail: s.waiting ?? "No connector can open it now." }, { status: 409 });
    const ans = await callConnector(pick.id, {
      op: "reveal", method: s.method ?? "linux", host: shown.host, port: String(shown.port), username: shown.username,
      current: seals[pick.vaultPublicKey!], to: [b.publicKey],
      // A connector from 2.97.0 seals it to both browser keys (cv2); an older one ignores this (cv1).
      ...(isVaultKemKey(b.kemPublicKey) ? { toKem: { [b.publicKey as string]: b.kemPublicKey } } : {}),
    });
    const sealed = ans.seals?.[b.publicKey as string];
    if (ans.error || !isSealedValue(sealed)) return NextResponse.json({ error: "reveal_failed", detail: ans.error ?? "The connector's answer was unreadable." }, { status: 502 });
    // Looking at an earlier password changes nothing about the current one, so it does not bring the next rotation forward.
    const again = s.method && !earlier ? new Date(Date.now() + AFTER_REVEAL_ROTATES_MS) : null;
    if (again && s.on) await db.vaultCredential.update({ where: { siteId: id }, data: { rotateDueAt: again } });
    const recorded = await recordAdminAction({
      actor, action: "resource.password_reveal", targetType: "resource", targetId: id,
      summary: `Revealed ${earlier ? `an earlier password (${earlier.why} ${earlier.at.slice(0, 16).replace("T", " ")} UTC)` : "the saved password"} of ${shown.username}@${shown.host} on "${c.site.name}"${reason ? `: ${reason}` : " (no reason given)"}`.slice(0, 500),
      metadata: { connectorId: pick.id, reason: reason.slice(0, 500), version: earlier ? Number(b.version) : null, rotatesAt: again && s.on ? again.toISOString() : null },
      clientIp: clientIp(req.headers) ?? null,
    });
    // The log holds admins to account: no row, no password.
    if (!recorded) return NextResponse.json({ error: "audit_failed", detail: "The reveal could not be written to the audit log, so the password was not shown. Try again." }, { status: 503 });
    return NextResponse.json({ sealed, target: shown, rotatesAt: again && s.on ? again.toISOString() : null });
  }

  return NextResponse.json({ error: "unknown_action" }, { status: 400 });
}, { budgetMs: SLOW_SCOPE_BUDGET_MS });
