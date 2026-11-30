import { describe, expect, it } from "vitest";
import { isReplayFontUrl, rewriteCssFonts, rewriteReplayFonts } from "./replay-assets";

const HOST = "proxmox.acme.cloud.captivo.io";

describe("replay fonts", () => {
  it("recognises only https font files on the recording's host", () => {
    expect(isReplayFontUrl(`https://${HOST}/pve2/fa/fonts/fontawesome-webfont.woff2?v=4.7.0`, HOST)).toBe(true);
    expect(isReplayFontUrl(`https://${HOST.toUpperCase()}/a/b.TTF`, HOST)).toBe(true);
    expect(isReplayFontUrl(`https://${HOST}/styles.css`, HOST)).toBe(false);
    expect(isReplayFontUrl(`https://evil.example/x.woff2`, HOST)).toBe(false);
    expect(isReplayFontUrl(`http://${HOST}/x.woff2`, HOST)).toBe(false);
    expect(isReplayFontUrl(`https://${HOST}:8443/x.woff2`, HOST)).toBe(false);
    expect(isReplayFontUrl(`/relative/x.woff2`, HOST)).toBe(false);
  });

  it("rewrites font urls in CSS and leaves the rest", () => {
    const css = `@font-face{src:url("https://${HOST}/f.woff2?v=1") format("woff2"),url(https://${HOST}/f.ttf)}.a{background:url('https://${HOST}/bg.png')}`;
    const out = rewriteCssFonts(css, HOST, "rec1");
    expect(out).toContain(`url("/api/admin/recordings/rec1/asset?u=${encodeURIComponent(`https://${HOST}/f.woff2?v=1`)}")`);
    expect(out).toContain(`url(/api/admin/recordings/rec1/asset?u=${encodeURIComponent(`https://${HOST}/f.ttf`)})`);
    expect(out).toContain(`url('https://${HOST}/bg.png')`);
  });

  it("walks rrweb events", () => {
    const events = [
      { type: 2, data: { node: { childNodes: [{ attributes: { _cssText: `x{src:url(https://${HOST}/a.woff)}`, href: `https://${HOST}/a.woff` } }] } } },
      { type: 3, data: { source: 8, adds: [{ rule: `@font-face{src:url(https://${HOST}/b.woff2)}` }] } },
    ];
    const out = rewriteReplayFonts(events, HOST, "r");
    const s = JSON.stringify(out);
    expect(s).toContain("/api/admin/recordings/r/asset?u=");
    expect(s).not.toContain(`url(https://${HOST}/a.woff)`);
    // a bare href is not CSS and stays as it is
    expect((out[0] as typeof events[0]).data.node!.childNodes[0].attributes.href).toBe(`https://${HOST}/a.woff`);
  });
});
