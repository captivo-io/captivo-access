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
vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: async () => new Headers({ host: "acme.example.test" }) }));

import { destroySession, revokeSession } from "./session";
import { sha256 } from "./tokens";

// Ending a sign-in ends the tickets issued from it (an SSH command, an .rdp
// file) and the sessions they started, at once (lib/gateway/ticket-revoke.ts).
describe("ending a sign-in revokes its tickets", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionDeleteMany.mockResolvedValue({ count: 1 });
    sessionDelete.mockResolvedValue({ tokenHash: "h-2" });
  });

  it("signing out names the sign-in, so another browser's commands keep working", async () => {
    sessionFindMany.mockResolvedValue([{ id: "sess-1" }]);
    await destroySession("web-token");
    expect(sessionFindMany).toHaveBeenCalledWith({ where: { tokenHash: sha256("web-token") }, select: { id: true } });
    expect(sessionDeleteMany).toHaveBeenCalledWith({ where: { tokenHash: sha256("web-token") } });
    // Named by row id for its tickets, and by token hash for the remote
    // desktops opened in the browser with it.
    expect(revokeTickets).toHaveBeenCalledWith({ signInIds: ["sess-1"], tokenHashes: [sha256("web-token")] }, "signed_out");
  });

  it("a token that is not this workspace's names nothing", async () => {
    sessionFindMany.mockResolvedValue([]);
    await destroySession("other-token");
    expect(revokeTickets).not.toHaveBeenCalled();
  });

  it("an admin ending a sign-in says so", async () => {
    await revokeSession("sess-2");
    expect(sessionDelete).toHaveBeenCalledWith({ where: { id: "sess-2" }, select: { tokenHash: true } });
    expect(revokeTickets).toHaveBeenCalledWith({ signInIds: ["sess-2"], tokenHashes: ["h-2"] }, "session_ended");
  });
});
