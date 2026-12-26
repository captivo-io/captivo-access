import { beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { setupCode, setupCodeMatches } from "./setup-code";

describe("the set-up code", () => {
  beforeEach(() => vi.stubEnv("SESSION_SECRET", "a".repeat(64)));

  it("is made from the server's own secret and accepted however it is typed", () => {
    const code = setupCode();
    expect(code).toMatch(/^[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}$/);
    expect(setupCodeMatches(` ${code.toUpperCase().replace(/-/g, " ")} `)).toBe(true);
    for (const wrong of [undefined, null, "", "0000-0000-0000", code.slice(0, -1), [code]]) expect(setupCodeMatches(wrong)).toBe(false);
    vi.stubEnv("SESSION_SECRET", "b".repeat(64));
    expect(setupCodeMatches(code)).toBe(false);
  });

  it("is what setup.sh prints", () => {
    const sh = readFileSync("deploy/setup.sh", "utf8");
    const js = /node -e '([^']+)'/.exec(sh)![1];
    expect(execFileSync(process.execPath, ["-e", js], { env: { ...process.env, SESSION_SECRET: "a".repeat(64) }, encoding: "utf8" })).toBe(setupCode());
  });
});
