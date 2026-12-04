import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/platform/sql", () => ({ adminEvents: vi.fn(), accessEvents: vi.fn() }));

import { parseActivityFilter, activityQuery, activityCsv, adminRow, queryActivity, CSV_MAX_ROWS } from "./activity";
import { adminEvents } from "@/lib/platform/sql";
import { csvEscape } from "@/lib/audit/query";

describe("parseActivityFilter", () => {
  it("defaults to admin actions, all tenants, 50 rows", () => {
    expect(parseActivityFilter(new URLSearchParams())).toEqual({ kind: "admin", tenant: null, q: "", rows: 50 });
  });
  it("keeps kind, tenant, search and an allowed row count", () => {
    expect(parseActivityFilter(new URLSearchParams("kind=access&tenant=t-1&q=%20grant%20&rows=250"))).toEqual({ kind: "access", tenant: "t-1", q: "grant", rows: 250 });
  });
  it("never lets the URL ask for an unbounded or odd row count", () => {
    for (const rows of ["500", "1000000", "-1", "abc", "75"]) expect(parseActivityFilter(new URLSearchParams({ rows })).rows).toBe(50);
  });
  it("drops a tenant value that is not an id and clips the search", () => {
    expect(parseActivityFilter({ tenant: "x' OR 1=1" }).tenant).toBeNull();
    expect(parseActivityFilter({ q: "a".repeat(500) }).q).toHaveLength(120);
    expect(parseActivityFilter({ q: "a\u0000b" }).q).toBe("ab");
  });
  it("round-trips through the query string, defaults left out", () => {
    const f = parseActivityFilter(new URLSearchParams("kind=access&tenant=t-1&q=x&rows=100"));
    expect(parseActivityFilter(new URLSearchParams(activityQuery(f).slice(1)))).toEqual(f);
    expect(activityQuery(parseActivityFilter(new URLSearchParams()))).toBe("");
  });
});

describe("activityCsv", () => {
  it("guards every cell against formula injection", () => {
    const row = adminRow({ tenantId: "t", slug: "acme", tenantName: "=Acme", id: "1", timestamp: new Date("2026-12-04T10:00:00Z"), actorEmail: "@evil", action: "auth.sign_in", targetType: null, targetId: null, summary: '=HYPERLINK("http://x")' });
    const csv = activityCsv("admin", [row], csvEscape);
    const line = csv.split("\r\n")[1];
    expect(line).toContain("'=Acme");
    expect(line).toContain("'@evil");
    expect(line).toContain(`"'=HYPERLINK(""http://x"")"`);
    expect(csv.split("\r\n")[0]).toBe("time,tenant,slug,actor,action,summary");
  });
});

describe("queryActivity", () => {
  it("clamps the CSV read and passes the search through", async () => {
    (adminEvents as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    await queryActivity({ kind: "admin", tenant: null, q: "grant", rows: 50 }, 1_000_000);
    expect(adminEvents).toHaveBeenCalledWith(CSV_MAX_ROWS, null, "grant");
  });
});
