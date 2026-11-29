import { describe, it, expect, vi } from "vitest";

const getDirectoryConfig = vi.fn();
vi.mock("@/lib/directory/config", () => ({ getDirectoryConfig, getDirectoryBindPassword: vi.fn() }));

describe("syncUserAtLogin", () => {
  it("never reconciles the Captivo Support account, which no directory knows", async () => {
    const { syncUserAtLogin } = await import("./sync");
    const { SUPPORT_USER_EMAIL } = await import("@/lib/support/session");
    const r = await syncUserAtLogin({ id: "u1", email: SUPPORT_USER_EMAIL, role: "ADMIN", directoryManaged: true });
    expect(r).toEqual({ deprovisioned: false });
    expect(getDirectoryConfig).not.toHaveBeenCalled();
  });
});
