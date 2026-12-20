import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ConsoleFooter } from "./console-footer";

const read = (f: string) => readFileSync(path.join(__dirname, "..", f), "utf-8");

describe("console footer line", () => {
  it("reads © {this year} Captivo Technologies Ltd · Privacy · Terms, with the English pages", () => {
    const html = renderToStaticMarkup(<ConsoleFooter />);
    const text = html.replace(/<[^>]+>/g, "").replace(/<!-- -->/g, "");
    expect(text).toBe(`© ${new Date().getFullYear()} Captivo Technologies Ltd·Privacy·Terms`);
    expect(html).toContain('<footer class="console-foot">');
    expect(html).toContain('<a href="https://captivo.io/en/privacy" target="_blank" rel="noopener noreferrer">Privacy</a>');
    expect(html).toContain('<a href="https://captivo.io/en/terms" target="_blank" rel="noopener noreferrer">Terms</a>');
  });

  it("sits in the tenant console and own-access shell, the platform shell and the sign-in frame", () => {
    expect(read("app/(app)/_shell/shell.tsx")).toMatch(/<\/main>\s*<ConsoleFooter \/>/);
    expect(read("app/(platform)/_shell/platform-shell.tsx")).toMatch(/<\/main>\s*<ConsoleFooter \/>/);
    const auth = read("components/auth-shell.tsx");
    expect(auth).toContain('<ConsoleFooter className="authx-foot" />');
    expect(auth).not.toContain("captivo.io/en/privacy");
  });
});
