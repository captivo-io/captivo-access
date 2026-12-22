import { afterEach, describe, expect, it, vi } from "vitest";
import { reservedHost } from "./reserved-host";
import { validateSiteInput } from "@/lib/site/validate";

afterEach(() => vi.unstubAllEnvs());

function cloud() {
  vi.stubEnv("MULTI_TENANT", "true");
  vi.stubEnv("CONSOLE_DOMAIN", "cloud.example.com");
  vi.stubEnv("ACCESS_DOMAIN", "sites.example.net");
  vi.stubEnv("MANAGER_PUBLIC_URL", "https://platform.example.com");
}

describe("reservedHost", () => {
  it("Cloud: a domain of one's own is never one of the installation's", () => {
    cloud();
    for (const h of ["cloud.example.com", "acme.cloud.example.com", "wiki.acme.cloud.example.com", "Other.Cloud.Example.com", "x.sites.example.net", "platform.example.com", "a.platform.example.com"])
      expect(reservedHost(h, true), h).toBe(true);
    for (const h of ["portal.acme.com", "mycloud.example.com", "cloud.example.com.acme.org"]) expect(reservedHost(h, true), h).toBe(false);
    expect(reservedHost("wiki.acme.cloud.example.com", false)).toBe(false); // the managed address
  });
  it("self-hosted: only the console's own address", () => {
    vi.stubEnv("MULTI_TENANT", "");
    vi.stubEnv("ACCESS_DOMAIN", "access.example.com");
    vi.stubEnv("MANAGER_PUBLIC_URL", "https://manager.access.example.com:8443");
    expect(reservedHost("manager.access.example.com", true)).toBe(true);
    expect(reservedHost("manager.access.example.com", false)).toBe(true);
    expect(reservedHost("wiki.access.example.com", true)).toBe(false);
  });
  it("is what a resource's address is checked with", () => {
    cloud();
    const opts = { nativeGateway: true, requireSecret: true, recordingEnabled: true, isolationEnabled: true, hostSuffix: ".acme.cloud.example.com", reservedHost };
    const input = (hostname: string, customDomain: boolean) => validateSiteInput({ accessMode: "TRANSPARENT", connectorId: "c", name: "n", customDomain, hostname, upstreamUrl: "http://10.0.0.5:80" }, opts);
    expect(input("beta.cloud.example.com", true)).toEqual({ ok: false, error: "reserved_hostname" });
    expect(input("portal.acme.com", true)).toMatchObject({ ok: true, hostname: "portal.acme.com" });
    expect(input("wiki", false)).toMatchObject({ ok: true, hostname: "wiki.acme.cloud.example.com" });
  });
});
