import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { PlatformConsolesSwitcher } from "./consoles-switcher";

const read = (f: string) => readFileSync(path.join(__dirname, f), "utf-8");

describe("PlatformConsolesSwitcher (the sidebar's Captivo Platform lockup)", () => {
  it("is the tenant switcher's button: the lockup with a chevron, a closed disclosure", () => {
    const html = renderToStaticMarkup(<PlatformConsolesSwitcher idBase="https://id.example.test" />);
    expect(html).toMatch(/<button[^>]*class="sb-product pc-switch-btn"[^>]*aria-expanded="false"/);
    expect(html).toContain(">Captivo<");
    expect(html).toContain(">Platform<");
    expect(html).toContain('class="sb-chev"');
    expect(html).toMatch(/<div[^>]*class="sb-pop sb-pop-consoles"[^>]*hidden=""/);
    expect(html).toContain(">Platform consoles<");
  });

  it("lists Portal, Access (current), Trust, ID, the others through Captivo ID", () => {
    const html = renderToStaticMarkup(<PlatformConsolesSwitcher idBase="https://id.example.test" />);
    const hrefs = [...html.matchAll(/<a [^>]*href="([^"]+)"/g)].map((m) => m[1]);
    expect(hrefs).toEqual([
      "https://id.example.test/platform/go/portal",
      "/platform",
      "https://id.example.test/platform/go/trust",
      "https://id.example.test/platform/go/id",
    ]);
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    expect(html).toMatch(/<a [^>]*href="\/platform"[^>]*aria-current="page"|<a [^>]*aria-current="page"[^>]*href="\/platform"/);
    expect(html).toContain(">Current<");
    expect(html).not.toContain('target="_blank"');
  });

  it("is a plain header without a Captivo ID base (self-hosted): no button, no list", () => {
    const html = renderToStaticMarkup(<PlatformConsolesSwitcher idBase={null} />);
    expect(html).toMatch(/^<div class="sb-product pc-product">/);
    expect(html).toContain(">Platform<");
    expect(html).not.toContain("<button");
    expect(html).not.toContain("<a ");
  });

  it("sits in the sidebar header and nowhere else", () => {
    expect(read("sidebar.tsx")).toContain("<PlatformConsolesSwitcher idBase={idBase} />");
    expect(read("platform-shell.tsx")).toContain("idBase={idBase} />");
    expect(read("topbar.tsx")).not.toMatch(/ConsolesSwitcher|Platform consoles/);
  });
});

describe("the consoles stay reachable below 1040px", () => {
  it("the page pills carry the other consoles, since the sidebar (and its lockup) is hidden there", () => {
    const sidebar = read("sidebar.tsx");
    const pills = sidebar.slice(sidebar.indexOf("export function PlatformPills"));
    expect(pills).toContain("platformConsoleItems(idBase).filter((it) => !it.current)");
    expect(pills).toContain('className="pc-pill pc-pill-console"');
    expect(pills).toContain("switchProductOnClick(e");
    expect(read("platform-shell.tsx")).toContain("<PlatformPills idBase={idBase} />");
    const css = readFileSync(path.join(__dirname, "../../styles/platform.css"), "utf-8");
    const narrow = css.slice(css.indexOf("@media (max-width:1039px)"));
    expect(narrow).toContain(".pc-pill-sep{");
  });
});
