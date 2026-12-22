import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST as consoleOriginRoute } from "@/app/api/internal/console-origin/route";
import { reservedHost } from "@/lib/domain/reserved-host";
import { middleware } from "@/middleware";
import { consoleOfViewer, viewerOrigin } from "./viewer-host";

const on = (host: string) => new Headers({ host });
const frameSrc = async (url: string) =>
  middleware(new NextRequest(url, { headers: { host: new URL(url).host } })).headers.get("content-security-policy")?.match(/frame-src ([^;]*)/)?.[1];
const ask = async (host: string) =>
  (await consoleOriginRoute(new NextRequest("http://access-manager:3100/api/internal/console-origin", { method: "POST", headers: { "x-dataplane-secret": "s3cret" }, body: JSON.stringify({ host }) }))).json();

beforeEach(() => vi.stubEnv("DATAPLANE_SECRET", "s3cret"));
afterEach(() => vi.unstubAllEnvs());

function selfHosted(setting?: string) {
  vi.stubEnv("MULTI_TENANT", "");
  vi.stubEnv("ACCESS_DOMAIN", "access.example.com");
  vi.stubEnv("MANAGER_PUBLIC_URL", "https://manager.access.example.com:8443");
  vi.stubEnv("ISOLATED_VIEWER_HOST", setting);
}
function cloud(setting?: string) {
  vi.stubEnv("MULTI_TENANT", "true");
  vi.stubEnv("CONSOLE_DOMAIN", "cloud.example.com");
  vi.stubEnv("ACCESS_DOMAIN", "sites.example.net");
  vi.stubEnv("MANAGER_PUBLIC_URL", "https://platform.example.com");
  vi.stubEnv("ISOLATED_VIEWER_HOST", setting);
}

describe("the isolated browser's own host", () => {
  it("is off unless it is turned on", async () => {
    for (const v of [undefined, "", "0", "off"]) {
      selfHosted(v);
      expect(viewerOrigin(on("manager.access.example.com:8443"))).toBeNull();
      expect(consoleOfViewer("view.access.example.com")).toBeNull();
      expect(await frameSrc("https://manager.access.example.com:8443/access")).toBe("'self'");
      expect(await ask("view.access.example.com")).toEqual({ origin: "https://manager.access.example.com:8443" });
    }
  });
  it("self-hosted: view. under the access domain, with the console's scheme and port", async () => {
    selfHosted("1");
    expect(viewerOrigin(on("manager.access.example.com:8443"))).toBe("https://view.access.example.com:8443");
    expect(consoleOfViewer("view.access.example.com")).toBe("https://manager.access.example.com:8443");
    for (const h of ["access.example.com", "wiki.access.example.com", "view.wiki.access.example.com", "view.example.com", "view."]) expect(consoleOfViewer(h), h).toBeNull();
    expect(await frameSrc("https://manager.access.example.com:8443/access")).toBe("'self' https://view.access.example.com:8443");
    expect((await ask("view.access.example.com")).viewerOf).toBe("https://manager.access.example.com:8443");
    expect((await ask("wiki.access.example.com")).viewerOf).toBeUndefined();
  });
  it("Cloud: one for each workspace, which only its own console may frame", async () => {
    cloud("1");
    expect(viewerOrigin(on("acme.cloud.example.com"))).toBe("https://view.acme.cloud.example.com");
    expect(viewerOrigin(on("platform.example.com"))).toBeNull();
    expect(consoleOfViewer("view.acme.cloud.example.com")).toBe("https://acme.cloud.example.com");
    // A workspace named "view" is a console, not a viewer.
    expect(consoleOfViewer("view.cloud.example.com")).toBeNull();
    expect(consoleOfViewer("view.sites.example.net")).toBeNull();
    expect(await ask("view.acme.cloud.example.com")).toEqual({ origin: "", viewerOf: "https://acme.cloud.example.com", viewerElsewhere: true });
  });
  it("is then the only host the page is served on", async () => {
    selfHosted("1");
    for (const h of ["manager.access.example.com", "wiki.access.example.com"]) expect((await ask(h)).viewerElsewhere, h).toBe(true);
    cloud("1");
    for (const h of ["acme.cloud.example.com", "wiki.acme.cloud.example.com"]) expect((await ask(h)).viewerElsewhere, h).toBe(true);
    expect((await ask("platform.example.com")).viewerElsewhere).toBeUndefined();
    cloud();
    expect(await ask("acme.cloud.example.com")).toEqual({ origin: "https://acme.cloud.example.com" });
  });
  it("needs the console's configured address", () => {
    selfHosted("1");
    vi.stubEnv("MANAGER_PUBLIC_URL", "");
    expect(viewerOrigin(on("manager.access.example.com"))).toBeNull();
    expect(consoleOfViewer("view.access.example.com")).toBeNull();
  });
  it("is no resource's address; one that has the name keeps it until the setting is on", () => {
    selfHosted();
    expect(reservedHost("view.access.example.com", false)).toBe(true);
    expect(reservedHost("view.access.example.com", true)).toBe(true);
    expect(reservedHost("view.access.example.com", false, "view.access.example.com")).toBe(false);
    expect(reservedHost("view.access.example.com", false, "wiki.access.example.com")).toBe(true);
    expect(reservedHost("viewer.access.example.com", false)).toBe(false);
    selfHosted("1");
    expect(reservedHost("view.access.example.com", false, "view.access.example.com")).toBe(true);
    cloud();
    expect(reservedHost("view.acme.cloud.example.com", false)).toBe(true);
    expect(reservedHost("view.customer.com", true)).toBe(false);
  });
});
