import { afterEach, describe, expect, it, vi } from "vitest";
import { consoleOrigin } from "./console-origin";

const h = (host: string, extra: Record<string, string> = {}) => new Headers({ host: "manager:3100", "x-forwarded-host": host, ...extra });

afterEach(() => vi.unstubAllEnvs());

describe("consoleOrigin, self-hosted", () => {
  it("is MANAGER_PUBLIC_URL's origin, whatever host the request names", () => {
    vi.stubEnv("MULTI_TENANT", "");
    vi.stubEnv("MANAGER_PUBLIC_URL", "https://manager.access.example.com/");
    expect(consoleOrigin(h("manager.access.example.com"))).toBe("https://manager.access.example.com");
    // Behind the operator's own proxy that does not pass the host on.
    expect(consoleOrigin(new Headers({ host: "access-manager:3100" }))).toBe("https://manager.access.example.com");
    expect(consoleOrigin(h("wiki.access.example.com"))).toBe("https://manager.access.example.com");
  });

  it("keeps a configured port and path-prefixed address", () => {
    vi.stubEnv("MANAGER_PUBLIC_URL", "https://access.example.com:8443/console");
    expect(consoleOrigin(h("access.example.com:8443"))).toBe("https://access.example.com:8443");
  });

  it("falls back to the request's address in development, where none is configured", () => {
    vi.stubEnv("MANAGER_PUBLIC_URL", "");
    expect(consoleOrigin(new Headers({ host: "localhost:3100" }))).toBe("http://localhost:3100");
    expect(consoleOrigin(new Headers())).toBeNull();
  });
});

describe("consoleOrigin, Cloud", () => {
  const cloud = () => {
    vi.stubEnv("MULTI_TENANT", "1");
    vi.stubEnv("CONSOLE_DOMAIN", "cloud.example.com");
    vi.stubEnv("ACCESS_DOMAIN", "cloud.example.com");
    vi.stubEnv("MANAGER_PUBLIC_URL", "https://platform.cloud.example.com");
  };

  it("is the workspace's or the platform console's own origin", () => {
    cloud();
    expect(consoleOrigin(h("acme.cloud.example.com"))).toBe("https://acme.cloud.example.com");
    expect(consoleOrigin(h("platform.cloud.example.com"))).toBe("https://platform.cloud.example.com");
  });

  it("is null on a host that is not a console: an app's, a reserved name, a foreign domain", () => {
    cloud();
    for (const host of ["wiki.acme.cloud.example.com", "connect.cloud.example.com", "cloud.example.com", "wiki.customer.test"]) {
      expect(consoleOrigin(h(host))).toBeNull();
    }
  });

  it("answers for MANAGER_PUBLIC_URL's host outside the console domain", () => {
    cloud();
    vi.stubEnv("MANAGER_PUBLIC_URL", "https://access.example.org");
    expect(consoleOrigin(h("access.example.org"))).toBe("https://access.example.org");
  });
});
