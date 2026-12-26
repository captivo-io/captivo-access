import { describe, it, expect } from "vitest";
import { choiceOf, resolveTheme, themeOf } from "./theme-switcher";
import { THEME_SCRIPT } from "./theme-boot";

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

describe("without a choice the console follows the device", () => {
  it("maps an unset or unknown data-theme to light, and keeps an explicit one", () => {
    expect(themeOf(undefined)).toBe("light");
    expect(themeOf("")).toBe("light");
    expect(themeOf("dark")).toBe("dark");
    expect(themeOf("light")).toBe("light");
  });

  // Runs the before-paint script against a stand-in document.
  function boot(cookie: string, stored: string | null, deviceDark: boolean) {
    const document = { cookie, documentElement: { dataset: {} as Record<string, string> } };
    const localStorage = { getItem: () => stored };
    const device = { matches: deviceDark, turned: () => {}, addEventListener: (_: string, run: () => void) => { device.turned = run; } };
    new Function("document", "localStorage", "matchMedia", THEME_SCRIPT)(document, localStorage, () => device);
    return { theme: () => document.documentElement.dataset.theme, turn: (dark: boolean) => { device.matches = dark; device.turned(); } };
  }

  it("paints the device's theme when the person chose nothing, and follows it", () => {
    expect(boot("", null, false).theme()).toBe("light");
    expect(boot("other=1", "bogus", true).theme()).toBe("dark");
    expect(boot("captivo-theme=system", null, true).theme()).toBe("dark");
    const page = boot("", null, false);
    page.turn(true);
    expect(page.theme()).toBe("dark");
  });

  it("honours an explicit choice: the family cookie first, then the old setting", () => {
    expect(boot("a=1; captivo-theme=dark", null, false).theme()).toBe("dark");
    expect(boot("captivo-theme=light", "dark", true).theme()).toBe("light");
    expect(boot("", "dark", false).theme()).toBe("dark");
    const page = boot("captivo-theme=light", null, false);
    page.turn(true);
    expect(page.theme()).toBe("light");
  });

  it("knows what was picked", () => {
    expect(choiceOf("", null)).toBe("system");
    expect(choiceOf("a=1; captivo-theme=dark", null)).toBe("dark");
    expect(choiceOf("captivo-theme=system", "dark")).toBe("system");
    expect(choiceOf("", "light")).toBe("light");
  });
});
