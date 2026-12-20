import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const src = readFileSync(path.join(__dirname, "not-found.tsx"), "utf-8");

describe("root not-found page", () => {
  it("uses the console's own frame, in English, with a way back", () => {
    expect(src).toContain("<AuthShell>");
    expect(src).toContain("<h1>Page not found</h1>");
    expect(src).toMatch(/<Link className="btn primary" href="\/">/);
  });
});
