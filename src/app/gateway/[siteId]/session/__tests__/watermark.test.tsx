import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { SessionWatermark } from "../shell/watermark";

describe("SessionWatermark", () => {
  it("tiles the vendor's identity in grey over the session, never catching the pointer", () => {
    const html = renderToStaticMarkup(<SessionWatermark text={"vendor@acme.test<x>"} />);
    expect(html).toContain('data-testid="session-watermark"');
    expect(html).toContain("pointer-events:none");
    const img = decodeURIComponent(html);
    expect(img).toContain("vendor@acme.test");
    // The identity is escaped inside the SVG: no markup can come through it.
    expect(img).not.toContain("<x>");
    expect(img).toContain("#808080");
  });
  it("renders nothing when the resource has no watermark", () => {
    expect(renderToStaticMarkup(<SessionWatermark text={null} />)).toBe("");
  });
});

describe("watermark clock", () => {
  const at = new Date("2026-12-03T07:06:00Z");
  it("reads in the workspace's zone with its offset", async () => {
    const { stamp } = await import("../shell/watermark");
    expect(stamp("v@acme.test", at, "Europe/Istanbul")).toBe("v@acme.test  ·  2026-12-03 10:06 GMT+3");
  });
  it("is labelled UTC when the workspace has no zone", async () => {
    const { stamp } = await import("../shell/watermark");
    expect(stamp("v@acme.test", at, null)).toBe("v@acme.test  ·  2026-12-03 07:06 UTC");
  });
  it("draws the zone it is given", () => {
    const html = decodeURIComponent(renderToStaticMarkup(<SessionWatermark text="v@acme.test" zone="Asia/Kolkata" />));
    expect(html).toMatch(/GMT\+5:30/);
  });
});
