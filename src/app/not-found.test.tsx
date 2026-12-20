import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ConsoleStatus } from "@/components/console-status";

const read = (f: string) => readFileSync(path.join(__dirname, f), "utf-8");

describe("root not-found page", () => {
  it("uses the console's own frame, in English, with a way back and the documentation", () => {
    const src = read("not-found.tsx");
    expect(src).toContain("<AuthShell>");
    expect(src).toContain("<h1>Page not found</h1>");
    expect(src).toMatch(/<Link className="btn primary" href="\/">/);
    expect(src).toContain("href={ACCESS_DOCS_URL}");
    expect(src).toContain(">Documentation</a>");
  });
});

describe("console status body (not found / error inside a shell)", () => {
  it("not found: heading, one sentence, the home link as primary, Documentation as secondary", () => {
    const html = renderToStaticMarkup(<ConsoleStatus title="Page not found" text="Nothing here." homeHref="/platform" homeLabel="Back" docsUrl="https://docs.example.test" />);
    expect(html).toContain(">Page not found</h1>");
    expect(html).toContain("<p>Nothing here.</p>");
    expect(html).toMatch(/<a class="btn primary" href="\/platform">Back<\/a>/);
    expect(html).toMatch(/<a class="btn ghost" href="https:\/\/docs.example.test" target="_blank" rel="noopener noreferrer">Documentation<\/a>/);
    expect(html).not.toContain("Try again");
  });

  it("error: Try again is the primary action and the home link follows", () => {
    const html = renderToStaticMarkup(<ConsoleStatus title="Something went wrong" text="x" homeHref="/" homeLabel="Back to the console" docsUrl="https://d" onRetry={() => {}} />);
    expect(html).toMatch(/<button type="button" class="btn primary">Try again<\/button><a class="btn" href="\/">Back to the console<\/a>/);
  });
});

describe("not-found and error pages per route group", () => {
  const groups: Array<[string, string, string]> = [
    ["(app)/error.tsx", 'homeHref="/"', "ACCESS_DOCS_URL"],
    ["(portal)/error.tsx", 'homeHref="/access"', "ACCESS_DOCS_URL"],
    ["(platform)/error.tsx", 'homeHref="/platform"', "PLATFORM_DOCS_URL"],
  ];
  it.each(groups)("%s is a client error boundary with Try again, the way back and no error text", (file, home, docs) => {
    const src = read(file);
    expect(src.startsWith('"use client";')).toBe(true);
    expect(src).toContain('title="Something went wrong"');
    expect(src).toContain("onRetry={reset}");
    expect(src).toContain(home);
    expect(src).toContain(`docsUrl={${docs}}`);
    expect(src).not.toMatch(/error\.(message|stack)/);
  });

  it("the console and platform not-found pages sit inside their shells", () => {
    expect(read("(app)/not-found.tsx")).toContain('title="Page not found"');
    const pf = read("(platform)/platform/not-found.tsx");
    expect(pf).toContain('title="Page not found"');
    expect(pf).toContain('homeHref="/platform"');
  });

  it("unknown addresses under /admin, /settings and /platform reach those pages through a catch-all", () => {
    for (const dir of ["(app)/admin", "(app)/settings", "(platform)/platform"]) {
      const f = `${dir}/[...missing]/page.tsx`;
      expect(existsSync(path.join(__dirname, f)), f).toBe(true);
      expect(read(f)).toMatch(/notFound\(\);/);
    }
  });

  it("global-error brings its own document, Try again and no error text", () => {
    const src = read("global-error.tsx");
    expect(src.startsWith('"use client";')).toBe(true);
    expect(src).toContain("<html");
    expect(src).toContain("<h1>Something went wrong</h1>");
    expect(src).toContain("onClick={() => reset()}");
    expect(src).not.toMatch(/error\.(message|stack)/);
  });
});
