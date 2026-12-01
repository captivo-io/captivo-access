import { describe, it, expect, vi } from "vitest";
import { domainMatches, resolveUserDirectory, type DirLite, type Lookup } from "./resolve";

const dir = (id: string, over: Partial<DirLite> = {}): DirLite => ({ id, name: id, enabled: true, domain: `${id}.local`, upnSuffixes: [], emailDomains: [], priority: 100, ...over });
const ACME = dir("acme", { emailDomains: ["acme.com"] });
const CSS = dir("css", { domain: "css.lab" });
const FOUND: Lookup = { found: true, memberOf: ["CN=Admins,DC=x"] };
const ABSENT: Lookup = { found: false };
const DOWN: Lookup = { found: false, error: "connector offline" };

function answers(map: Record<string, Lookup>) {
  const asked: string[] = [];
  const fn = vi.fn(async (d: DirLite) => {
    asked.push(d.id);
    return map[d.id];
  });
  return { fn, asked };
}

describe("domainMatches", () => {
  it("matches email domains, UPN suffixes and the directory's own domain", () => {
    const dirs = [ACME, CSS, dir("lab", { upnSuffixes: ["lab.example"] })];
    expect(domainMatches("a@acme.com", dirs).map((d) => d.id)).toEqual(["acme"]);
    expect(domainMatches("a@CSS.LAB", dirs).map((d) => d.id)).toEqual(["css"]);
    expect(domainMatches("a@lab.example", dirs).map((d) => d.id)).toEqual(["lab"]);
    expect(domainMatches("a@other.com", dirs)).toEqual([]);
  });
});

describe("resolveUserDirectory", () => {
  it("asks only the directory a user is bound to when it knows them", async () => {
    const a = answers({ acme: FOUND, css: FOUND });
    const r = await resolveUserDirectory({ email: "j@x.com", directoryId: "acme" }, [ACME, CSS], a.fn);
    expect(r).toMatchObject({ kind: "found", directoryId: "acme", how: "bound" });
    expect(a.asked).toEqual(["acme"]);
  });

  it("goes to the directory that owns the email's domain first", async () => {
    const a = answers({ acme: FOUND, css: FOUND });
    const r = await resolveUserDirectory({ email: "j@acme.com", directoryId: null }, [CSS, ACME], a.fn);
    expect(r).toMatchObject({ kind: "found", directoryId: "acme", how: "domain" });
    expect(a.asked).toEqual(["acme"]);
  });

  it("probes every directory when nothing points at one, and takes the one that knows the user", async () => {
    const a = answers({ acme: ABSENT, css: FOUND });
    const r = await resolveUserDirectory({ email: "j@x.com", directoryId: null }, [ACME, CSS], a.fn);
    expect(r).toMatchObject({ kind: "found", directoryId: "css", how: "probe" });
  });

  it("refuses to choose when several directories know the user", async () => {
    const a = answers({ acme: FOUND, css: FOUND });
    expect(await resolveUserDirectory({ email: "j@x.com", directoryId: null }, [ACME, CSS], a.fn)).toEqual({ kind: "ambiguous", directoryIds: ["acme", "css"] });
  });

  it("reads absent only when every enabled directory answered absent", async () => {
    const a = answers({ acme: ABSENT, css: ABSENT });
    expect(await resolveUserDirectory({ email: "j@x.com", directoryId: null }, [ACME, CSS], a.fn)).toMatchObject({ kind: "absent", checked: ["acme", "css"] });
  });

  it("never reads a directory that could not be asked as absent", async () => {
    const a = answers({ acme: ABSENT, css: DOWN });
    const r = await resolveUserDirectory({ email: "j@x.com", directoryId: "acme" }, [ACME, CSS], a.fn);
    expect(r).toMatchObject({ kind: "unknown", errored: ["css"], absent: ["acme"] });
  });

  it("waits for the user's own directory when it is down, instead of moving them", async () => {
    const a = answers({ acme: DOWN, css: FOUND });
    const r = await resolveUserDirectory({ email: "j@x.com", directoryId: "acme" }, [ACME, CSS], a.fn);
    expect(r).toMatchObject({ kind: "unknown" });
    expect(a.asked).toEqual(["acme"]);
  });

  it("moves a user their directory no longer knows to the one that does", async () => {
    const a = answers({ acme: ABSENT, css: FOUND });
    expect(await resolveUserDirectory({ email: "j@x.com", directoryId: "acme" }, [ACME, CSS], a.fn)).toMatchObject({ kind: "found", directoryId: "css", how: "probe" });
  });

  it("does not take a single match while another directory could not be asked", async () => {
    const a = answers({ acme: FOUND, css: DOWN });
    expect(await resolveUserDirectory({ email: "j@x.com", directoryId: null }, [ACME, CSS], a.fn)).toMatchObject({ kind: "unknown", errored: ["css"] });
  });

  it("changes nothing for a user bound to a directory that is turned off", async () => {
    const a = answers({ css: ABSENT });
    expect(await resolveUserDirectory({ email: "j@x.com", directoryId: "acme" }, [{ ...ACME, enabled: false }, CSS], a.fn)).toMatchObject({ kind: "unknown" });
    expect(a.asked).toEqual([]);
  });

  it("does nothing without an enabled directory", async () => {
    const a = answers({});
    expect(await resolveUserDirectory({ email: "j@x.com", directoryId: null }, [{ ...ACME, enabled: false }], a.fn)).toEqual({ kind: "none" });
  });
});
