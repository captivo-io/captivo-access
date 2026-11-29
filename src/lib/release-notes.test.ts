import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// captivo.io's changelog page reads public/changelog.json (scripts/build-changelog.mjs),
// so a release without its notes file, or a file in the wrong shape, must fail here.
describe("release notes", () => {
  it("build into changelog.json, newest first, with the current VERSION in it", () => {
    execFileSync("node", ["scripts/build-changelog.mjs"], { stdio: "pipe" });
    const j = JSON.parse(readFileSync("public/changelog.json", "utf8")) as { schema: number; releases: { version: string; date: string; body: string }[] };
    expect(j.schema).toBe(1);
    const version = readFileSync("VERSION", "utf8").trim();
    expect(j.releases[0].version).toBe(version);
    for (const r of j.releases) {
      expect(r.date, r.version).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(r.body.length, r.version).toBeGreaterThan(0);
    }
  });
});
