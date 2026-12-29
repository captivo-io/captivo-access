// The device's own keyboard writes into a hidden text field. Phones do not
// report what they type as key presses reliably (Android sends none), so the
// field's text before and after each change is compared instead: what went away
// becomes Backspace, what is new is typed.
import { KEY } from "./keysyms";

// Filler that is always in the field: with an empty one there is nothing to
// delete, and Backspace would not be reported.
export const FILLER = "\u200b\u200b\u200b\u200b";

export interface TextChange { backspaces: number; text: string }

export function textChange(prev: string, next: string): TextChange {
  const a = Array.from(prev), b = Array.from(next);
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const gone = a.slice(i);
  const typed = gone.filter((c) => c !== "\u200b").length;
  return {
    // Deleting filler is one Backspace, however much of it a word-delete took.
    backspaces: typed || (gone.length > 0 ? 1 : 0),
    text: b.slice(i).filter((c) => c !== "\u200b").join(""),
  };
}

// iPhones turn straight quotes into curly ones as they are typed, which breaks
// commands and scripts.
const PLAIN: Record<string, string> = { "\u201c": '"', "\u201d": '"', "\u201e": '"', "\u2018": "'", "\u2019": "'", "\u00a0": " " };

export function textKeysym(ch: string): number {
  if (ch === "\n" || ch === "\r") return KEY.enter;
  if (ch === "\t") return KEY.tab;
  const cp = (PLAIN[ch] ?? ch).codePointAt(0)!;
  return cp <= 0xff ? cp : 0x01000000 | cp;
}

/** Keys the field itself reports as text; every other key is sent as a key. */
export function isFieldKey(e: Pick<KeyboardEvent, "key" | "keyCode" | "isComposing" | "ctrlKey" | "altKey" | "metaKey">): boolean {
  if (e.isComposing || e.keyCode === 229) return true;
  if (e.ctrlKey || e.altKey || e.metaKey) return false;
  return ["Enter", "Backspace", "Unidentified", "Process", "Dead"].includes(e.key) || Array.from(e.key).length === 1;
}
