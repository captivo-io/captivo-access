import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ConsolesSwitcher } from "./consoles-switcher";

describe("ConsolesSwitcher", () => {
  it("renders a closed disclosure with four links, Access marked current", () => {
    const html = renderToStaticMarkup(<ConsolesSwitcher idBase="https://id.example.test" />);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-label="Platform consoles"');
    expect(html).toMatch(/<div[^>]*class="sb-pop pc-consoles-panel"[^>]*hidden=""/);
    const hrefs = [...html.matchAll(/<a [^>]*href="([^"]+)"/g)].map((m) => m[1]);
    expect(hrefs).toEqual([
      "https://id.example.test/platform/go/id",
      "https://id.example.test/platform/go/portal",
      "/platform",
      "https://id.example.test/platform/go/trust",
    ]);
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    expect(html).toMatch(/<a [^>]*href="\/platform"[^>]*aria-current="page"|<a [^>]*aria-current="page"[^>]*href="\/platform"/);
  });

  it("renders nothing without a Captivo ID base", () => {
    expect(renderToStaticMarkup(<ConsolesSwitcher idBase={null} />)).toBe("");
  });
});
