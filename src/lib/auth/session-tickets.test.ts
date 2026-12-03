import { beforeEach, describe, expect, it, vi } from "vitest";

const sessionFindMany = vi.fn();
const sessionDeleteMany = vi.fn();
const sessionDelete = vi.fn();
vi.mock("@/lib/db", () => ({
  db: {
    session: {
      findMany: (...a: unknown[]) => sessionFindMany(...a),
      deleteMany: (...a: unknown[]) => sessionDeleteMany(...a),
      delete: (...a: unknown[]) => sessionDelete(...a),
    },
  },
}));
const revokeTickets = vi.fn();
vi.mock("@/lib/gateway/ticket-revoke", () => ({ revokeTickets: (...a: unknown[]) => revokeTickets(...a) }));
vi.mock("@/lib/auth/captivo-id-client", () => ({ reportLastProduct: vi.fn() }));
vi.mock("@/lib/audit/admin", () => ({ recordAdminAction: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn() }));

import { destroySession, revokeSession } from "./session";
import { sha256 } from "./tokens";

// Ending a sign-in ends the tickets issued from it (an SSH command, an .rdp
// file) and the sessions they started, at once (lib/gateway/ticket-revoke.ts).
describe("ending a sign-in revokes its tickets", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionDeleteMany.mockResolvedValue({ count: 1 });
    sessionDelete.mockResolvedValue({});
  });

  it("signing out names the sign-in, so another browser's commands keep working", async () => {
    sessionFindMany.mockResolvedValue([{ id: "sess-1" }]);
    await destroySession("web-token");
    expect(sessionFindMany).toHaveBeenCalledWith({ where: { tokenHash: sha256("web-token") }, select: { id: true } });
    expect(sessionDeleteMany).toHaveBeenCalledWith({ where: { tokenHash: sha256("web-token") } });
    expect(revokeTickets).toHaveBeenCalledWith({ signInIds: ["sess-1"] }, "signed_out");
  });

  it("an admin ending a sign-in says so", async () => {
    await revokeSession("sess-2");
    expect(sessionDelete).toHaveBeenCalledWith({ where: { id: "sess-2" } });
    expect(revokeTickets).toHaveBeenCalledWith({ signInIds: ["sess-2"] }, "session_ended");
  });
});
