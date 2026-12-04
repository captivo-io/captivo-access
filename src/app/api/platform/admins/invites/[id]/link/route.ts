import { NextResponse } from "next/server";
import { platformRoute } from "@/lib/platform/route";
import { reissuePlatformInvite } from "@/lib/platform/admins";
import { recordPlatformAction } from "@/lib/platform/audit";
import { PlatformError } from "@/lib/platform/tenants";

export const dynamic = "force-dynamic";

/**
 * A fresh link for an open operator invite. Invite tokens are stored hashed, so
 * the original link cannot be read back; the old invite is replaced and its link
 * stops working. The answer carries the new link once, for the clipboard.
 */
export const POST = platformRoute(async ({ actor, ip, params }) => {
  const id = params.id ?? "";
  try {
    const r = await reissuePlatformInvite(id);
    await recordPlatformAction({ actor, action: "platform.admin.invite_link", targetType: "invite", targetId: r.id, clientIp: ip, summary: `New platform operator invite link for ${r.email}`, metadata: { email: r.email, replaces: id } });
    return NextResponse.json({ ok: true, id: r.id, inviteUrl: r.inviteUrl });
  } catch (e) {
    if (e instanceof PlatformError && e.code === "already_used") return NextResponse.json({ error: "already_used" }, { status: 409 });
    throw e;
  }
});
