import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { middleware } from "@/middleware";
import { needsSameOrigin } from "./machine-paths";

const API = path.resolve(__dirname, "../../app/api");
const WRITES = /export (?:const|async function|function) (POST|PUT|PATCH|DELETE)\b/g;

const routes = (readdirSync(API, { recursive: true }) as string[])
  .filter((f) => path.basename(f) === "route.ts")
  .map((f) => {
    const src = readFileSync(path.join(API, f), "utf8");
    return {
      path: `/api/${path.dirname(f)}`.replace(/\[[^\]]+\]/g, "x1"),
      methods: [...src.matchAll(WRITES)].map((m) => m[1]),
      src,
    };
  });
const writes = routes.flatMap((r) => r.methods.map((method) => ({ path: r.path, method })));

const send = (method: string, pathname: string, headers: Record<string, string>) =>
  middleware(new NextRequest(`http://access-manager:3100${pathname}`, { method, headers: { "x-forwarded-host": "manager.access.example.com", cookie: "ca_session=t", ...headers } }));

beforeEach(() => {
  vi.stubEnv("MULTI_TENANT", "");
  vi.stubEnv("MANAGER_PUBLIC_URL", "https://manager.access.example.com");
});
afterEach(() => vi.unstubAllEnvs());

describe("the same-origin rule over every API route", () => {
  it("finds the routes", () => expect(writes.length).toBeGreaterThan(120));

  it("refuses every console write that a sibling host's page sends", () => {
    const passed = writes.filter((w) => needsSameOrigin(w.path)).filter(
      (w) =>
        send(w.method, w.path, { "sec-fetch-site": "same-site", origin: "https://wiki.access.example.com", "content-type": "text/plain" }).status !== 403 ||
        send(w.method, w.path, { origin: "https://wiki.access.example.com" }).status !== 403,
    );
    expect(passed).toEqual([]);
  });

  it("lets the console's own pages write, with and without Sec-Fetch-Site", () => {
    const refused = writes.filter(
      (w) => send(w.method, w.path, { "sec-fetch-site": "same-origin" }).status === 403 || send(w.method, w.path, { origin: "https://manager.access.example.com" }).status === 403,
    );
    expect(refused).toEqual([]);
  });

  it("lets machine callers through without an Origin", () => {
    const machine = writes.filter((w) => !needsSameOrigin(w.path));
    expect(machine.filter((w) => send(w.method, w.path, {}).status === 403)).toEqual([]);
    for (const p of ["/api/internal/session/resolve", "/api/cron/site-health", "/api/connector/enroll", "/api/agent/mcp", "/api/agent/v1/access", "/api/mobile/auth/exchange", "/api/mobile/push/register", "/api/center/membership", "/api/auth/oidc/backchannel"]) {
      expect(machine.map((m) => m.path)).toContain(p);
    }
  });

  it("exempts only writes that never act with a console cookie", () => {
    const cookied = routes.filter((r) => !needsSameOrigin(r.path) && r.methods.length > 0 && /getCurrentUser|next\/headers|req\.cookies/.test(r.src));
    expect(cookied.map((r) => r.path)).toEqual([]);
  });

  it("leaves reads and sign-in redirects alone", () => {
    for (const p of ["/api/auth/oidc/callback", "/api/auth/oidc/start", "/api/health", "/login", "/api/admin/sites"]) {
      expect(send("GET", p, { "sec-fetch-site": "cross-site" }).status).not.toBe(403);
    }
  });

  it("holds between two Cloud workspaces", () => {
    vi.stubEnv("MULTI_TENANT", "1");
    vi.stubEnv("CONSOLE_DOMAIN", "cloud.example.com");
    vi.stubEnv("MANAGER_PUBLIC_URL", "https://platform.cloud.example.com");
    const h = { "x-forwarded-host": "acme.cloud.example.com" };
    expect(send("POST", "/api/admin/invites", { ...h, origin: "https://acme.cloud.example.com" }).status).not.toBe(403);
    for (const o of ["https://other.cloud.example.com", "https://wiki.acme.cloud.example.com", "https://platform.cloud.example.com"]) {
      expect(send("POST", "/api/admin/invites", { ...h, origin: o }).status).toBe(403);
    }
  });
});
