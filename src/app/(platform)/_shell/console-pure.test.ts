import { describe, it, expect } from "vitest";
import { slugFromName } from "./new-tenant-dialog";
import { jumpOptions } from "./topbar";
import { shortcutTenants, SHORTCUT_CAP, tenantDot } from "./sidebar";
import { monogramColor, initials } from "./ui";
import { filterTenants, type TenantRowJSON } from "../platform/tenants/tenants-table";
import { certTone } from "../platform/jobs/jobs-view";
import type { TenantLite } from "./client";

const lite = (i: number, p: Partial<TenantLite> = {}): TenantLite => ({ id: `id${i}`, slug: `t${i}`, name: `Tenant ${i}`, plan: "free", status: "ACTIVE", deleted: false, connectors: 0, connectorsOnline: 0, offline: 0, lastActivity: new Date(Date.UTC(2026, 11, 1, i)).toISOString(), ...p });

describe("New tenant slug", () => {
  it("follows the name: lower case, dashes, at most 32 characters", () => {
    expect(slugFromName("Lumen Hotels")).toBe("lumen-hotels");
    expect(slugFromName("  Café & Bar, İstanbul! ")).toBe("cafe-bar-istanbul");
    expect(slugFromName("x".repeat(40))).toHaveLength(32);
    expect(slugFromName("a".repeat(31) + " b")).toBe("a".repeat(31));
  });
});

describe("jump box", () => {
  it("lists pages, then matching tenants, at most eight", () => {
    const tenants = Array.from({ length: 20 }, (_, i) => lite(i));
    expect(jumpOptions("", tenants).every((o) => o.kind === "page")).toBe(true);
    const hits = jumpOptions("tenant", tenants);
    expect(hits.filter((o) => o.kind === "tenant")).toHaveLength(8);
    expect(jumpOptions("jobs", tenants)[0]).toMatchObject({ kind: "page", href: "/platform/jobs" });
    expect(jumpOptions("t3", tenants).find((o) => o.kind === "tenant")?.slug).toBe("t3");
  });
});

describe("sidebar tenants", () => {
  it("caps the shortcuts at the most recently active live tenants", () => {
    const tenants = [...Array.from({ length: 12 }, (_, i) => lite(i)), lite(99, { deleted: true })];
    const s = shortcutTenants(tenants);
    expect(s).toHaveLength(SHORTCUT_CAP);
    expect(s[0].id).toBe("id11");
    expect(s.some((t) => t.deleted)).toBe(false);
  });
  it("marks suspended or offline-connector tenants amber", () => {
    const now = Date.UTC(2026, 11, 1, 11, 30);
    expect(tenantDot(lite(1, { status: "SUSPENDED" }), now).tone).toBe("warn");
    expect(tenantDot(lite(1, { offline: 1 }), now).tone).toBe("warn");
    expect(tenantDot(lite(11), now)).toEqual({ tone: "ok", live: true });
  });
});

describe("tenants table filters", () => {
  const r = (p: Partial<TenantRowJSON>): TenantRowJSON => ({ id: "x", slug: "x", name: "X", status: "ACTIVE", plan: "free", deletedAt: null, createdAt: "", users: 0, admins: 0, sites: 0, connectors: 0, connectorsOnline: 0, requestsPending: 0, lastActivity: null, dns: null, cert: null, cronStale: false, problems: [], ...p });
  const rows = [r({ id: "a", name: "Alpha", slug: "alpha" }), r({ id: "s", status: "SUSPENDED" }), r({ id: "p", problems: ["1 connector offline"] }), r({ id: "d", deletedAt: "2026-11-20" })];
  it("All leaves deleted tenants out; Deleted shows only them", () => {
    expect(filterTenants(rows, "all", "").map((x) => x.id)).toEqual(["a", "s", "p"]);
    expect(filterTenants(rows, "deleted", "").map((x) => x.id)).toEqual(["d"]);
    expect(filterTenants(rows, "problems", "").map((x) => x.id)).toEqual(["p"]);
    expect(filterTenants(rows, "all", "alp").map((x) => x.id)).toEqual(["a"]);
  });
});

describe("certificate bar", () => {
  it("is amber under 30 days and red under 7", () => {
    expect(certTone(64)).toBe("ok");
    expect(certTone(29)).toBe("warn");
    expect(certTone(6)).toBe("bad");
    expect(certTone(null)).toBe("bad");
  });
});

describe("monograms", () => {
  it("pick one of seven colours, stably, and two initials", () => {
    expect(monogramColor("Serdar Kurt")).toBe(monogramColor("Serdar Kurt"));
    expect(monogramColor("Acme")).toMatch(/^var\(--mono-[1-7]\)$/);
    expect(initials("Captivo Demo")).toBe("CD");
    expect(initials("sty")).toBe("ST");
  });
});
