import { describe, it, expect } from "vitest";
import { domainFromBaseDN, keepSealsFor, normalizeDomain, parseDirectoryInput, parseDomainList } from "./shape";

describe("directory domains", () => {
  it("reads the DNS domain from a base DN's DC= parts", () => {
    expect(domainFromBaseDN("dc=acme,dc=local")).toBe("acme.local");
    expect(domainFromBaseDN("OU=Staff, DC=CSS ,DC=Lab")).toBe("css.lab");
    expect(domainFromBaseDN("o=example")).toBe("");
  });
  it("normalizes typed domains and drops junk", () => {
    expect(normalizeDomain(" @Acme.Local. ")).toBe("acme.local");
    expect(normalizeDomain("not a domain")).toBe("");
    expect(parseDomainList("acme.com, ACME.com;corp.acme.com\nnot_a_domain!")).toEqual(["acme.com", "corp.acme.com"]);
  });
});

describe("parseDirectoryInput", () => {
  it("fills the domain from the base DN and the name from the domain", () => {
    const r = parseDirectoryInput({ baseDN: "DC=acme,DC=local", security: "LDAPS", connectorIds: ["c1", "c2", "c1"] });
    expect(r).toMatchObject({ ok: true, value: { domain: "acme.local", name: "acme.local", port: 636, userAttribute: "mail", connectorIds: ["c1", "c2"] } });
  });
  it("refuses a directory without a domain, a bad NetBIOS name or junk connectors", () => {
    expect(parseDirectoryInput({ baseDN: "o=x" })).toEqual({ ok: false, error: "domain_invalid" });
    expect(parseDirectoryInput({ domain: "acme.local", netbiosName: "WAY-TOO-LONG-NAME" })).toEqual({ ok: false, error: "netbios_invalid" });
    expect(parseDirectoryInput({ domain: "acme.local", connectorIds: [""] })).toEqual({ ok: false, error: "connectors_invalid" });
  });
  it("keeps the domain out of the extra UPN suffixes and drops TLS options on plain LDAP", () => {
    const r = parseDirectoryInput({ domain: "acme.local", upnSuffixes: "acme.local, acme.com", security: "PLAIN", insecureSkipVerify: true, caCertPem: "x" });
    expect(r).toMatchObject({ ok: true, value: { upnSuffixes: ["acme.com"], insecureSkipVerify: false, caCertPem: "", port: 389 } });
  });
});

describe("keepSealsFor", () => {
  it("keeps the reset account only for the bound connectors' keys", () => {
    expect(keepSealsFor({ KEY_HOME: "cv1:a", KEY_LAB: "cv1:b", KEY_CW: "cv1:c" }, ["KEY_HOME", "KEY_LAB"])).toEqual({ KEY_HOME: "cv1:a", KEY_LAB: "cv1:b" });
    expect(keepSealsFor({ KEY_CW: "cv1:c" }, [])).toEqual({});
    expect(keepSealsFor(null, ["KEY_HOME"])).toEqual({});
  });
});
