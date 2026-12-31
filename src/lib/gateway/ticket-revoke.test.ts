import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { revokeTickets } from "./ticket-revoke";

describe("revokeTickets", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("DATAPLANE_SECRET", "dp-secret");
    vi.stubEnv("DATAPLANE_URL", "http://dp.test:3102");
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("tells the data plane over the internal channel, with the shared secret", async () => {
    await revokeTickets({ signInIds: ["sess-1"] }, "signed_out");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://dp.test:3102/tickets/revoke");
    expect(init.method).toBe("POST");
    expect(init.headers["x-dataplane-secret"]).toBe("dp-secret");
    expect(JSON.parse(init.body)).toEqual({ userIds: [], signInIds: ["sess-1"], tenantId: "", reason: "signed_out" });
  });

  it("names a deleted resource, so its live sessions end", async () => {
    await revokeTickets({ siteIds: ["site-1"] }, "resource_removed");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ userIds: [], signInIds: [], siteIds: ["site-1"], tenantId: "", reason: "resource_removed" });
  });

  it("names a console sign-in by its token hash too, so its browser sessions end at once", async () => {
    await revokeTickets({ signInIds: ["sess-1"], tokenHashes: ["ab12"] }, "signed_out");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ userIds: [], signInIds: ["sess-1"], tokenHashes: ["ab12"], tenantId: "", reason: "signed_out" });
  });

  it("names users or a whole workspace", async () => {
    await revokeTickets({ userIds: ["u1"] }, "user_disabled");
    await revokeTickets({ tenantId: "t1" }, "session_ended");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ userIds: ["u1"], reason: "user_disabled" });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toMatchObject({ tenantId: "t1", reason: "session_ended" });
  });

  it("sends nothing when nothing is named, or without a secret", async () => {
    await revokeTickets({ signInIds: [], userIds: [""] }, "signed_out");
    vi.stubEnv("DATAPLANE_SECRET", "");
    await revokeTickets({ userIds: ["u1"] }, "signed_out");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("never fails a sign-out when the data plane is away", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    fetchMock.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    await expect(revokeTickets({ userIds: ["u1"] }, "signed_out")).resolves.toBeUndefined();
    fetchMock.mockResolvedValueOnce(new Response("", { status: 403 }));
    await expect(revokeTickets({ userIds: ["u1"] }, "signed_out")).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});
