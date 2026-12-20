// Typed release notes: the `### New` / `### Improved` / `### Fixed` / `### Notes`
// sections of a release note (in Turkish `### Yeni` / `### İyileştirme` /
// `### Düzeltme` / `### Notlar`), so captivo.io can label every change the way it
// labels Captivo Portal's. The convention is in release-notes/README.md; Captivo ID
// and Captivo Trust follow the same one.
//
// Two readers over one grammar: parseSections() is lenient (it feeds
// changelog.json and must not fail the build over a stray line; a note it cannot
// read as sections is served untyped), and
// sectionErrors() is strict (the test that keeps every note since TYPED_SINCE in
// the format).

/** @typedef {"new" | "improved" | "fixed"} NoteKind */
/** @typedef {{ type: NoteKind, text: string }} TypedItem */
/** @typedef {{ lead: string, items: TypedItem[], notes: string[] }} TypedNotes */

/** Notes dated on or after this day must be written in sections (release-notes/README.md). */
export const TYPED_SINCE = "2026-11-15";

/** @type {Record<"en" | "tr", Record<string, NoteKind | "notes">>} */
const NAMES = {
  en: { New: "new", Improved: "improved", Fixed: "fixed", Notes: "notes" },
  tr: { Yeni: "new", "İyileştirme": "improved", "Düzeltme": "fixed", Notlar: "notes" },
};
/** @type {Record<string, NoteKind | "notes">} */
const ANY_NAME = { ...NAMES.en, ...NAMES.tr };
const ORDER = ["new", "improved", "fixed", "notes"];

const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const BULLET = /^[-*]\s+(\S.*)$/;

/** @param {RegExpExecArray | null} h */
const isSection = (h) => !!h && h[1].length >= 2 && h[1].length <= 3 && Object.hasOwn(ANY_NAME, h[2]);

/**
 * True when the text is written in sections: at least one section heading and no
 * other heading (an older note with a "## New" area among others stays untyped).
 * @param {string} md
 */
export function isSectioned(md) {
  const headings = md.split("\n").map((line) => HEADING.exec(line.trim())).filter((h) => h !== null);
  return headings.length > 0 && headings.every((h) => isSection(h));
}

/**
 * The typed form of one language's note, or null when it has no sections (an older, untyped note).
 * @param {string} md
 * @returns {TypedNotes | null}
 */
export function parseSections(md) {
  if (!isSectioned(md)) return null;
  /** @type {string[]} */
  const lead = [];
  /** @type {Record<string, string[]>} */
  const buckets = { new: [], improved: [], fixed: [], notes: [] };
  /** @type {string | null} */
  let cur = null;
  /** @type {string[] | null} */
  let open = null; // the item still being continued
  const flush = () => {
    if (open && cur) {
      const text = open.join(" ").trim();
      if (text) buckets[cur].push(text);
    }
    open = null;
  };
  for (const raw of md.split("\n")) {
    const line = raw.trim();
    const h = HEADING.exec(line);
    if (h && isSection(h)) {
      flush();
      cur = ANY_NAME[h[2]];
      continue;
    }
    if (!cur) {
      lead.push(raw);
      continue;
    }
    if (!line) {
      flush();
      continue;
    }
    const b = BULLET.exec(line);
    if (b) {
      flush();
      open = [b[1]];
      continue;
    }
    if (open) open.push(line);
    else open = [line];
  }
  flush();
  /** @type {TypedItem[]} */
  const items = [];
  for (const type of /** @type {NoteKind[]} */ (["new", "improved", "fixed"])) for (const text of buckets[type]) items.push({ type, text });
  return { lead: lead.join("\n").trim(), items, notes: buckets.notes };
}

/**
 * What is wrong with one language's half against the convention: exact `###`
 * headings in that language, in order, each with at least one bullet, nothing but
 * bullets under them, no bullets above them, at least one change section.
 * The signature lets both halves be compared.
 * @param {string} md
 * @param {"en" | "tr"} locale
 * @returns {{ errors: string[], signature: string }}
 */
export function sectionErrors(md, locale) {
  const names = NAMES[locale];
  /** @type {string[]} */
  const errors = [];
  /** @type {{ kind: string, count: number }[]} */
  const seen = [];
  let open = false;
  for (const raw of md.split("\n")) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    const h = HEADING.exec(line);
    if (h) {
      const kind = Object.hasOwn(names, h[2]) ? names[h[2]] : undefined;
      if (!kind) errors.push(`unknown heading "${line}" (allowed: ${Object.keys(names).map((n) => `### ${n}`).join(", ")})`);
      else if (h[1] !== "###") errors.push(`"${line}" must be a level-3 heading`);
      else if (seen.some((s) => s.kind === kind)) errors.push(`section "${h[2]}" repeated`);
      else if (seen.length && ORDER.indexOf(kind) < ORDER.indexOf(seen[seen.length - 1].kind)) errors.push(`"${h[2]}" out of order (New, Improved, Fixed, Notes)`);
      else seen.push({ kind, count: 0 });
      open = false;
      continue;
    }
    const cur = seen[seen.length - 1];
    if (BULLET.test(line)) {
      if (!cur) errors.push(`bullet above the first section: "${line.slice(0, 60)}"`);
      else cur.count++;
      open = !!cur;
      continue;
    }
    if (!cur) continue; // lead paragraph
    if (/^\s+[-*]\s/.test(raw)) errors.push(`nested bullet: "${line.trim().slice(0, 60)}"`);
    else if (!(open && /^\s{2,}\S/.test(raw))) errors.push(`paragraph inside a section (bullets only): "${line.slice(0, 60)}"`);
  }
  if (seen.length === 0) errors.push("no sections (### New, ### Improved, ### Fixed)");
  else if (!seen.some((s) => s.kind !== "notes")) errors.push("only a Notes section: at least one of New, Improved, Fixed is needed");
  for (const s of seen) if (s.count === 0) errors.push(`section "${s.kind}" has no bullets`);
  return { errors, signature: seen.map((s) => `${s.kind}:${s.count}`).join(" ") };
}

const TR_HEADING = /^#{1,6}\s+Türkçe\s*$/;

/**
 * A note body split at its `## Türkçe` heading; without one the whole body is English and tr is null.
 * @param {string} body
 */
export function splitLocales(body) {
  const lines = body.split("\n");
  const at = lines.findIndex((line) => TR_HEADING.test(line.trim()));
  if (at === -1) return { en: body.trim(), tr: null };
  return { en: lines.slice(0, at).join("\n").trim(), tr: lines.slice(at + 1).join("\n").trim() };
}
