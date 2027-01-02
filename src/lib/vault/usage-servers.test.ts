import { describe, expect, it } from "vitest";
import { accountDomain, otherServers, usageReader, WHY_NO_ACCOUNT, WHY_NO_CONNECTOR, type UsageSite } from "./usage-servers";

const conn = (id: string, over = {}) => ({ id, status: "ONLINE", version: "2.117.2", vaultPublicKey: `key-${id}`, ...over });
const site = (id: string, host: string, over: Partial<UsageSite> & { admin?: boolean } = {}): UsageSite => {
  const { admin = true, ...rest } = over;
  return { id, name: id, connectorId: "c1", connectorGroupId: null, connector: conn("c1"), connectorGroup: null,
    vaultCredential: { targetHost: host, reconcileUsername: admin ? "Administrator" : null, reconcileSeals: admin ? { "key-c1": "cv1:x" } : null }, ...rest };
};

describe("usageReader", () => {
  it("takes the first online, new enough connector that holds the account", () => {
    expect(usageReader(site("a", "10.0.0.1"))).toEqual({ connectorId: "c1", sealed: "cv1:x" });
    expect(usageReader(site("a", "10.0.0.1", { admin: false }))).toEqual({ why: WHY_NO_ACCOUNT });
    expect(usageReader(site("a", "10.0.0.1", { connector: conn("c1", { version: "2.115.0" }) }))).toEqual({ why: WHY_NO_CONNECTOR });
    expect(usageReader(site("a", "10.0.0.1", { connectorGroupId: "g", connectorGroup: { members: [{ connector: conn("c2") }, { connector: conn("c1") }] } }))).toEqual({ connectorId: "c1", sealed: "cv1:x" });
  });
});

describe("otherServers", () => {
  const own = site("own", "FS01");
  it("lists each server once, by the resource that can be read, and never the resource's own server", () => {
    const r = otherServers(own, [own, site("same-box", "fs01"), site("b-no", "10.0.0.2", { admin: false }), site("b-yes", "10.0.0.2"), site("c", "10.0.0.3", { admin: false }), site("a", "10.0.0.4")]);
    expect(r).toEqual([
      { siteId: "a", name: "a", host: "10.0.0.4", why: null },
      { siteId: "b-yes", name: "b-yes", host: "10.0.0.2", why: null },
      { siteId: "c", name: "c", host: "10.0.0.3", why: WHY_NO_ACCOUNT },
    ]);
  });
  it("takes the same address behind another connector for another server", () => {
    expect(otherServers(own, [site("other-office", "FS01", { connectorId: "c9", connector: conn("c9") })])).toHaveLength(1);
  });
});

describe("accountDomain", () => {
  const dir = { id: "d1", domain: "corp.example", netbiosName: "CORP", connectorIds: ["c1"] } as never;
  it("says which domain to look in, and nothing for a local account", () => {
    expect(accountDomain({ username: "CORP\\svc" }, ["c1"], [])).toBe("corp");
    expect(accountDomain({ username: "svc@corp.example" }, ["c1"], [])).toBe("corp.example");
    expect(accountDomain({ username: "svc", guacParams: { domain: "CORP" } }, ["c1"], [])).toBe("CORP");
    expect(accountDomain({ username: "svc" }, ["c1"], [dir])).toBeNull();
    expect(accountDomain({ username: ".\\svc" }, ["c1"], [dir])).toBeNull();
  });
  it("a bare name said to be a domain account gets its directory's domain, or is refused", () => {
    expect(accountDomain({ username: "svc", rotationAccount: "domain" }, ["c1"], [dir])).toBe("CORP");
    expect(accountDomain({ username: "svc", rotationAccount: "domain" }, ["c1"], [])).toBeNull();
    expect(accountDomain({ username: ".\\svc", rotationAccount: "domain" }, ["c1"], [dir])).toBeNull();
  });
});
