import { describe, expect, it } from "vitest";
import { acceptUsage, byAccount } from "./usage";

describe("acceptUsage", () => {
  it("keeps what the connector should send and drops the rest", () => {
    const r = acceptUsage({
      uses: [
        { kind: "service", name: "Backup", label: "Nightly backup", state: "running", account: "CORP\\svc", mine: true, path: "C:\\x.exe -p secret" },
        { kind: "iis_pool", name: "Shop", account: "CORP\\web", state: "exploded" },
        { kind: "constructor", name: "x", account: "y" },
        { kind: "task", name: "", account: "y" },
        { kind: "task", name: "\\T" },
        null, "x",
      ],
      unread: ["IIS: could not be read", 7, ""],
    });
    expect(r).toEqual({
      uses: [
        { kind: "service", name: "Backup", label: "Nightly backup", state: "running", account: "CORP\\svc", mine: true },
        { kind: "iis_pool", name: "Shop", label: "", state: null, account: "CORP\\web", mine: false },
      ],
      unread: ["IIS: could not be read"],
    });
  });
  it("reads an empty answer as nothing found", () => {
    expect(acceptUsage({})).toEqual({ uses: [], unread: [] });
  });
});

it("byAccount groups without minding case", () => {
  const u = (account: string, name: string) => ({ kind: "service" as const, name, label: "", state: null, account, mine: false });
  expect(byAccount([u("CORP\\a", "1"), u("CORP\\b", "2"), u("corp\\A", "3")]).map((g) => [g.account, g.uses.map((x) => x.name)])).toEqual([["CORP\\a", ["1", "3"]], ["CORP\\b", ["2"]]]);
});
