import { describe, expect, it } from "vitest";
import { FILLER, isFieldKey, textChange, textKeysym } from "./soft-text";

describe("text from the device keyboard", () => {
  it("types what is new and deletes what is gone", () => {
    expect(textChange(FILLER, FILLER + "ls")).toEqual({ backspaces: 0, text: "ls" });
    expect(textChange(FILLER + "teh", FILLER + "the ")).toEqual({ backspaces: 2, text: "he " });
    expect(textChange(FILLER + "a", FILLER + "a")).toEqual({ backspaces: 0, text: "" });
  });
  it("one Backspace for the filler, even when a whole word of it went", () => {
    expect(textChange(FILLER, FILLER.slice(1))).toEqual({ backspaces: 1, text: "" });
    expect(textChange(FILLER, "")).toEqual({ backspaces: 1, text: "" });
  });
  it("counts an emoji as one character", () => {
    expect(textChange(FILLER + "😀", FILLER)).toEqual({ backspaces: 1, text: "" });
  });
  it("maps characters to keysyms", () => {
    expect(textKeysym("a")).toBe(0x61);
    expect(textKeysym("ü")).toBe(0xfc);
    expect(textKeysym("ş")).toBe(0x0100015f);
    expect(textKeysym("\n")).toBe(0xff0d);
    expect(textKeysym("\u201c")).toBe(0x22);
    expect(textKeysym("\u2019")).toBe(0x27);
  });
  it("leaves shortcuts and special keys to the session", () => {
    const e = (key: string, o = {}) => ({ key, keyCode: 0, isComposing: false, ctrlKey: false, altKey: false, metaKey: false, ...o });
    expect(isFieldKey(e("a"))).toBe(true);
    expect(isFieldKey(e("Enter"))).toBe(true);
    expect(isFieldKey(e("Unidentified", { keyCode: 229 }))).toBe(true);
    expect(isFieldKey(e("c", { ctrlKey: true }))).toBe(false);
    expect(isFieldKey(e("ArrowUp"))).toBe(false);
    expect(isFieldKey(e("Tab"))).toBe(false);
  });
});
