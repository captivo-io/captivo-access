import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/current-user";
import { can } from "@/lib/auth/roles";

type Admin = NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>;

/** The directory API is for admins who can configure; anyone else gets 401/403. */
export async function directoryAdmin(): Promise<{ admin: Admin; error?: undefined } | { error: NextResponse; admin?: undefined }> {
  const admin = await getCurrentUser();
  if (!admin) return { error: NextResponse.json({ error: "unauthorized" }, { status: 401 }) };
  if (!can(admin.role, "configure")) return { error: NextResponse.json({ error: "forbidden" }, { status: 403 }) };
  return { admin };
}
