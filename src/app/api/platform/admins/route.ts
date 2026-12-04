import { NextResponse } from "next/server";
import { jsonBody, platformRoute } from "@/lib/platform/route";
import { invitePlatformAdmin } from "@/lib/platform/admins";
import { recordPlatformAction } from "@/lib/platform/audit";

export const dynamic = "force-dynamic";

// Invite a platform operator. The link is shown once, to the inviting operator.
export const POST = platformRoute(async ({ req, actor, ip }) => {
  const b = await jsonBody(req);
  const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
  const r = await invitePlatformAdmin({ email, name: typeof b.name === "string" ? b.name : undefined });
  await recordPlatformAction({ actor, action: "platform.admin.invite", targetType: "invite", targetId: r.id, clientIp: ip, summary: `Invited platform operator ${email}`, metadata: { email } });
  return NextResponse.json({ ok: true, ...r, expiresAt: r.expiresAt.toISOString() });
});
