import { describe, it, expect } from "vitest";
import { resolveTheme, themeOf } from "./theme-switcher";
import { DEFAULT_THEME, THEME_SCRIPT } from "./theme-boot";

describe("resolveTheme", () => {
  it("returns the explicit preference as-is", () => {
    expect(resolveTheme("light", true)).toBe("light");
    expect(resolveTheme("dark", false)).toBe("dark");
  });
  it("follows the OS for system", () => {
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
  });
});

describe("the default theme is light", () => {
  it("is light in the shared constant", () => {
    expect(DEFAULT_THEME).toBe("light");
  });

  it("maps an unset or unknown data-theme to light, and keeps an explicit one", () => {
    expect(themeOf(undefined)).toBe("light");
    expect(themeOf("")).toBe("light");
    expect(themeOf("dark")).toBe("dark");
    expect(themeOf("light")).toBe("light");
  });

  // Runs the before-paint script against a stand-in document.
  function boot(cookie: string, stored: string | null): string | undefined {
    const document = { cookie, documentElement: { dataset: {} as Record<string, string> } };
    const localStorage = { getItem: () => stored };
    new Function("document", "localStorage", THEME_SCRIPT)(document, localStorage);
    return document.documentElement.dataset.theme;
  }

  it("paints light when the person chose nothing", () => {
    expect(boot("", null)).toBe("light");
    expect(boot("other=1", "bogus")).toBe("light");
  });

  it("honours an explicit choice: the family cookie first, then the old setting", () => {
    expect(boot("a=1; captivo-theme=dark", null)).toBe("dark");
    expect(boot("captivo-theme=light", "dark")).toBe("light");
    expect(boot("", "dark")).toBe("dark");
  });
});
