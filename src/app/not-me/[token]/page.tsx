import { AuthShell } from "@/components/auth-shell";
import { BrandMark } from "@/components/brand";
import { readNotMe } from "@/lib/access/not-me";
import { withRequestTenant } from "@/lib/tenant/request";
import { NotMeForm } from "./not-me-form";

export const dynamic = "force-dynamic";
export const metadata = { title: "Was this you?", robots: { index: false }, referrer: "no-referrer" as const };

async function NotMePageImpl({ params }: { params: Promise<{ token: string }> }) {
  const n = await readNotMe((await params).token);
  return (
    <AuthShell>
      <BrandMark size={38} className="auth-mark" />
      {!n ? (
        <>
          <h1>This link no longer works</h1>
          <p>It expired, or it is not complete. If you did not make the connection, tell your administrator.</p>
        </>
      ) : n.done ? (
        <>
          <h1>Already reported</h1>
          <p>Your administrators know that this connection was not you, and your sessions were ended.</p>
        </>
      ) : (
        <>
          <h1>Was this you?</h1>
          <p>{n.user.email} connected to <strong>{n.site}</strong>{n.ip ? <> from <strong>{n.ip}</strong></> : null}, {n.when}.</p>
          <NotMeForm token={(await params).token} />
        </>
      )}
    </AuthShell>
  );
}

export default async function NotMePage(...args: Parameters<typeof NotMePageImpl>) {
  return withRequestTenant(() => NotMePageImpl(...args));
}
