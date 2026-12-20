import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ACCESS_DOCS_URL } from "@/lib/docs-url";

const read = (...p: string[]) => readFileSync(join(__dirname, ...p), "utf8");
const header = read("app-header.tsx");

describe("console header help menu", () => {
  it("documentation leads to the Access documentation on the public site", () => {
    const u = new URL(ACCESS_DOCS_URL);
    expect(u.origin).toBe("https://captivo.io");
    expect(u.pathname).toBe("/en/docs");
    expect(u.hash).toBe("#access");
  });

  it("is the shared help menu with the docs and the support request", () => {
    expect(header).toContain("<HelpMenu docsUrl={ACCESS_DOCS_URL} supportUrl={supportUrl} />");
  });

  it("is shown to every role: it is not behind a model flag", () => {
    // Introduced by its own comment after the flag-gated blocks, not inside one.
    expect(header).toMatch(/\{model\.showSearch && <LivePill \/>\}\s*\{\/\* Every signed-in user[^]*?\*\/\}\s*<HelpMenu /);
  });

  it("keeps the right-hand order every console shares: help, theme, notifications", () => {
    const help = header.indexOf("<HelpMenu ");
    const theme = header.indexOf("<ThemeSwitcher />");
    const bell = header.indexOf("<NotificationBell ");
    expect(help).toBeGreaterThan(-1);
    expect(theme).toBeGreaterThan(help);
    expect(bell).toBeGreaterThan(theme);
  });

  it("gets the support URL from the shell; the account menu no longer has a Support entry", () => {
    expect(read("shell.tsx")).toContain("supportUrl={props.supportUrl} />");
    expect(read("sidebar.tsx")).not.toMatch(/SupportMenuItem|supportUrl|> Support</);
    expect(read("..", "layout.tsx")).toMatch(/supportUrl=\{isConsoleUser\(user\.role\) \? supportUrl\(process\.env, "ACCESS"\) : null\}/);
    expect(read("..", "..", "(portal)", "layout.tsx")).toMatch(/supportUrl=\{isConsoleUser\(user\.role\) \? supportUrl\(process\.env, "ACCESS"\) : null\}/);
  });
});

describe("platform console header", () => {
  const topbar = read("..", "..", "(platform)", "_shell", "topbar.tsx");
  it("has the help menu (documentation only) in the same position: help, theme, alerts", () => {
    expect(topbar).toContain("<HelpMenu docsUrl={PLATFORM_DOCS_URL} />");
    const help = topbar.indexOf("<HelpMenu ");
    const theme = topbar.indexOf("<ThemeSwitcher />");
    const bell = topbar.indexOf('<PfIcon name="bell" />');
    expect(theme).toBeGreaterThan(help);
    expect(bell).toBeGreaterThan(theme);
  });
});
