import { describe, expect, it } from "vitest";
import { isReplayFontUrl, isReplayStyleUrl, replayAssetHref, rewriteCss, rewriteReplayAssets } from "./replay-assets";

const HOST = "proxmox.acme.cloud.captivo.io";
const ORIGIN = "https://acme.cloud.captivo.io";
const ctx = { host: HOST, id: "rec1", origin: ORIGIN };
const font = (u: string) => replayAssetHref(ORIGIN, "rec1", "font", u);
const style = (u: string) => replayAssetHref(ORIGIN, "rec1", "style", u);

describe("replay assets", () => {
  it("recognises only https files on the recording's host", () => {
    expect(isReplayFontUrl(`https://${HOST}/pve2/fa/fonts/fontawesome-webfont.woff2?v=4.7.0`, HOST)).toBe(true);
    expect(isReplayFontUrl(`https://${HOST.toUpperCase()}/a/b.TTF`, HOST)).toBe(true);
    expect(isReplayFontUrl(`https://${HOST}/styles.css`, HOST)).toBe(false);
    expect(isReplayFontUrl(`https://evil.example/x.woff2`, HOST)).toBe(false);
    expect(isReplayFontUrl(`http://${HOST}/x.woff2`, HOST)).toBe(false);
    expect(isReplayFontUrl(`https://${HOST}:8443/x.woff2`, HOST)).toBe(false);
    expect(isReplayFontUrl(`/relative/x.woff2`, HOST)).toBe(false);
    expect(isReplayStyleUrl(`https://${HOST}/PasswordVault/v10/styles.abc.css`, HOST)).toBe(true);
    expect(isReplayStyleUrl(`https://evil.example/a.css`, HOST)).toBe(false);
  });

  it("builds absolute console URLs, never relative ones", () => {
    expect(font(`https://${HOST}/f.woff2`)).toBe(`${ORIGIN}/api/admin/recordings/rec1/asset?k=font&u=${encodeURIComponent(`https://${HOST}/f.woff2`)}`);
  });

  it("rewrites font urls in CSS and leaves the rest", () => {
    const css = `@font-face{src:url("https://${HOST}/f.woff2?v=1") format("woff2"),url(https://${HOST}/f.ttf)}.a{background:url('https://${HOST}/bg.png')}`;
    const out = rewriteCss(css, ctx);
    expect(out).toContain(`url("${font(`https://${HOST}/f.woff2?v=1`)}")`);
    expect(out).toContain(`url(${font(`https://${HOST}/f.ttf`)})`);
    expect(out).toContain(`url('https://${HOST}/bg.png')`);
  });

  it("resolves a served stylesheet's relative urls against its own address", () => {
    const base = `https://${HOST}/PasswordVault/v10/styles.abc.css`;
    const css = `@font-face{src:url(OpenSans.woff2?v=1.1.0)}.l{background:url("img/logo.svg")}.d{background:url(data:image/png;base64,AA)}@import "theme.css";@import url(other.css);`;
    const out = rewriteCss(css, ctx, base);
    expect(out).toContain(`url(${font(`https://${HOST}/PasswordVault/v10/OpenSans.woff2?v=1.1.0`)})`);
    expect(out).toContain(`url("https://${HOST}/PasswordVault/v10/img/logo.svg")`);
    expect(out).toContain(`url(data:image/png;base64,AA)`);
    expect(out).toContain(`@import "${style(`https://${HOST}/PasswordVault/v10/theme.css`)}"`);
    expect(out).toContain(`@import url(${style(`https://${HOST}/PasswordVault/v10/other.css`)})`);
  });

  it("walks rrweb events and points un-inlined stylesheet links at the console", () => {
    const sheet = `https://${HOST}/PasswordVault/v10/styles.abc.css`;
    const events = [
      { type: 2, data: { node: { childNodes: [
        { tagName: "link", attributes: { rel: "stylesheet", _cssText: `x{src:url(https://${HOST}/a.woff)}`, href: `https://${HOST}/inlined.css` } },
        { tagName: "link", attributes: { rel: "stylesheet", href: sheet } },
        { tagName: "link", attributes: { rel: "icon", href: `https://${HOST}/favicon.ico` } },
        { tagName: "link", attributes: { rel: "stylesheet", href: "https://cdn.example/x.css" } },
      ] } } },
      { type: 3, data: { source: 8, adds: [{ rule: `@font-face{src:url(https://${HOST}/b.woff2)}` }] } },
      { type: 3, data: { source: 0, adds: [{ parentId: 1, node: { tagName: "LINK", attributes: { rel: "stylesheet", href: sheet } } }] } },
    ];
    const out = rewriteReplayAssets(events, ctx);
    const kids = (out[0] as typeof events[0]).data.node!.childNodes as { attributes: Record<string, string> }[];
    expect(kids[0].attributes._cssText).toContain(font(`https://${HOST}/a.woff`));
    expect(kids[0].attributes.href).toBe(`https://${HOST}/inlined.css`);
    expect(kids[1].attributes.href).toBe(style(sheet));
    expect(kids[2].attributes.href).toBe(`https://${HOST}/favicon.ico`);
    expect(kids[3].attributes.href).toBe("https://cdn.example/x.css");
    expect(JSON.stringify(out[1])).toContain(font(`https://${HOST}/b.woff2`).replace(/\//g, "/"));
    expect(JSON.stringify(out[2])).toContain(JSON.stringify(style(sheet)).slice(1, -1));
  });

  it("does nothing without a host or an origin", () => {
    const e = [{ a: `url(https://${HOST}/a.woff)` }];
    expect(rewriteReplayAssets(e, { ...ctx, host: "" })).toBe(e);
    expect(rewriteReplayAssets(e, { ...ctx, origin: "" })).toBe(e);
  });
});
