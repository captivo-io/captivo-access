import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { SupportMenuItem } from "./support-menu-item";
import { supportUrl } from "@/lib/products/platform-consoles";

const read = (...p: string[]) => readFileSync(path.join(__dirname, ...p), "utf-8");
const SAAS = { CAPTIVO_DEPLOYMENT: "saas", CAPTIVO_ID_ISSUER: "https://id.example.test", CAPTIVO_ID_CLIENT_ID: "c", CAPTIVO_ID_CLIENT_SECRET: "s" };

describe("Support in the account menu", () => {
  it("links to Captivo ID's support desk with Access preselected, in the same tab", () => {
    const html = renderToStaticMarkup(<SupportMenuItem href={supportUrl(SAAS, "ACCESS")} />);
    expect(html).toContain('href="https://id.example.test/account/support?product=ACCESS"');
    expect(html).toContain('role="menuitem"');
    expect(html).toContain("Support");
    expect(html).not.toContain("target=");
  });

  it("renders nothing where Captivo ID is not configured (self-hosted)", () => {
    expect(renderToStaticMarkup(<SupportMenuItem href={supportUrl({}, "ACCESS")} />)).toBe("");
    expect(renderToStaticMarkup(<SupportMenuItem href={supportUrl({ ...SAAS, CAPTIVO_DEPLOYMENT: undefined }, "ACCESS")} />)).toBe("");
  });

  it("is wired into the sidebar's account menu and given only to console roles", () => {
    expect(read("sidebar.tsx")).toContain("<SupportMenuItem href={supportUrl} />");
    expect(read("shell.tsx")).toContain("supportUrl={props.supportUrl}");
    expect(read("..", "layout.tsx")).toMatch(/supportUrl=\{isConsoleUser\(user\.role\) \? supportUrl\(process\.env, "ACCESS"\) : null\}/);
  });
});
