import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { HelpMenu } from "./help-menu";
import { supportUrl } from "@/lib/products/platform-consoles";

const SAAS = { CAPTIVO_DEPLOYMENT: "saas", CAPTIVO_ID_ISSUER: "https://id.example.test", CAPTIVO_ID_CLIENT_ID: "c", CAPTIVO_ID_CLIENT_SECRET: "s" };
const DOCS = "https://captivo.io/en/docs#access";

describe("HelpMenu", () => {
  it("is a closed disclosure: a button with aria-expanded controlling a hidden list", () => {
    const html = renderToStaticMarkup(<HelpMenu docsUrl={DOCS} />);
    const btn = html.match(/<button[^>]*>/)?.[0] ?? "";
    expect(btn).toContain('aria-expanded="false"');
    expect(btn).toContain('aria-label="Help"');
    const controls = btn.match(/aria-controls="([^"]+)"/)?.[1];
    expect(controls).toBeTruthy();
    expect(html).toMatch(new RegExp(`<div[^>]*id="${controls}"[^>]*hidden=""`));
  });

  it("lists Documentation (new tab) and Open a support request (same tab) to Captivo ID's form", () => {
    const html = renderToStaticMarkup(<HelpMenu docsUrl={DOCS} supportUrl={supportUrl(SAAS, "ACCESS")} />);
    const links = [...html.matchAll(/<a ([^>]*)>([^]*?)<\/a>/g)].map((m) => ({ attrs: m[1], text: m[2].replace(/<[^>]+>/g, "") }));
    expect(links).toHaveLength(2);
    expect(links[0].attrs).toContain(`href="${DOCS}"`);
    expect(links[0].attrs).toContain('target="_blank"');
    expect(links[0].attrs).toContain('rel="noopener noreferrer"');
    expect(links[0].text).toContain("Documentation");
    expect(links[1].attrs).toContain('href="https://id.example.test/account/support/new?product=ACCESS"');
    expect(links[1].attrs).not.toContain("target=");
    expect(links[1].text).toBe(" Open a support request");
  });

  it("has only Documentation where there is no support desk (self-hosted, platform console)", () => {
    for (const url of [null, supportUrl({}, "ACCESS"), supportUrl({ ...SAAS, CAPTIVO_DEPLOYMENT: undefined }, "ACCESS")]) {
      const html = renderToStaticMarkup(<HelpMenu docsUrl={DOCS} supportUrl={url} />);
      expect(html.match(/<a /g)).toHaveLength(1);
      expect(html).not.toContain("support request");
    }
  });
});
