// @vitest-environment jsdom
import { beforeEach, expect, it } from "vitest";
import { clampFont, readTerminalFont, saveTerminalFont } from "./terminal-font";

beforeEach(() => localStorage.clear());

it("keeps the chosen size within what is readable", () => {
  expect(readTerminalFont()).toBeNull();
  saveTerminalFont(18);
  expect(readTerminalFont()).toBe(18);
  localStorage.setItem("captivo.session.terminal-font", "900");
  expect(readTerminalFont()).toBe(32);
  localStorage.setItem("captivo.session.terminal-font", "x");
  expect(readTerminalFont()).toBeNull();
  expect(clampFont(2)).toBe(6);
});
