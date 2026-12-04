import { NextResponse } from "next/server";
import { CONFIRM_REQUIRED, confirmed, jsonBody, platformRoute } from "@/lib/platform/route";
import { revokePlatformInvite } from "@/lib/platform/admins";
import { recordPlatformAction } from "@/lib/platform/audit";
import { PlatformError } from "@/lib/platform/tenants";

export const dynamic = "force-dynamic";

// Revoke an open operator invite. Must be confirmed; an invite accepted meanwhile is left alone (409).
export const DELETE = platformRoute(async ({ req, actor, ip, params }) => {
  if (!confirmed(await jsonBody(req))) return CONFIRM_REQUIRED();
  const id = params.id ?? "";
  try {
    const { email } = await revokePlatformInvite(id);
    await recordPlatformAction({ actor, action: "platform.admin.invite_revoke", targetType: "invite", targetId: id, clientIp: ip, summary: `Revoked the platform operator invite for ${email}`, metadata: { email } });
    return NextResponse.json({ ok: true });
  } catch (e) {
    if (e instanceof PlatformError && e.code === "already_used") return NextResponse.json({ error: "already_used" }, { status: 409 });
    throw e;
  }
});
