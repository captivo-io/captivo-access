import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseSections, sectionErrors, splitLocales, TYPED_SINCE } from "../../scripts/release-note-sections.mjs";

type Typed = { lead: string; items: { type: string; text: string }[]; notes: string[] } | null;
type Release = { version: string; date: string; body: string; typed?: { en: Typed; tr: Typed } };

const SECTIONED = [
  "Lead sentence.",
  "",
  "### New",
  "",
  "- **A resource.** It connects",
  "  over two lines.",
  "",
  "### Fixed",
  "",
  "- A bug.",
  "",
  "### Notes",
  "",
  "- No connector update is needed.",
  "",
  "## Türkçe",
  "",
  "### Yeni",
  "",
  "- **Bir kaynak.** Bağlanır.",
  "",
  "### Düzeltme",
  "",
  "- Bir hata.",
  "",
  "### Notlar",
  "",
  "- Connector güncellemesi gerekmez.",
].join("\n");

// captivo.io's changelog page reads public/changelog.json (scripts/build-changelog.mjs),
// so a release without its notes file, or a file in the wrong shape, must fail here.
describe("release notes", () => {
  it("build into changelog.json, newest first, with the current VERSION in it", () => {
    execFileSync("node", ["scripts/build-changelog.mjs"], { stdio: "pipe" });
    const j = JSON.parse(readFileSync("public/changelog.json", "utf8")) as { schema: number; releases: Release[] };
    expect(j.schema).toBe(1);
    const version = readFileSync("VERSION", "utf8").trim();
    expect(j.releases[0].version).toBe(version);
    for (const r of j.releases) {
      expect(r.date, r.version).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(r.body.length, r.version).toBeGreaterThan(0);
      // Every note since TYPED_SINCE is sectioned, so it carries its typed items in both languages.
      if (r.date >= TYPED_SINCE) {
        expect(r.typed?.en?.items.length, r.version).toBeGreaterThan(0);
        expect(r.typed?.tr?.items.length, r.version).toBe(r.typed?.en?.items.length);
      }
    }
  });

  it(`every note dated ${TYPED_SINCE} or later is written in New / Improved / Fixed sections, the same in both languages`, () => {
    const problems: string[] = [];
    for (const name of readdirSync("release-notes").filter((n) => /^\d+\.\d+\.\d+\.md$/.test(n))) {
      const src = readFileSync(`release-notes/${name}`, "utf8");
      const m = /^<!--\s*date:\s*(\d{4}-\d{2}-\d{2})\s*-->\s*\n?/.exec(src);
      if (!m || m[1] < TYPED_SINCE) continue;
      const { en, tr } = splitLocales(src.slice(m[0].length));
      if (tr === null) {
        problems.push(`${name}: no "## Türkçe" half`);
        continue;
      }
      const e = sectionErrors(en, "en");
      const t = sectionErrors(tr, "tr");
      for (const x of e.errors) problems.push(`${name} (English): ${x}`);
      for (const x of t.errors) problems.push(`${name} (Türkçe): ${x}`);
      if (!e.errors.length && !t.errors.length && e.signature !== t.signature) {
        problems.push(`${name}: English [${e.signature}] and Turkish [${t.signature}] are grouped differently`);
      }
    }
    expect(problems, "see release-notes/README.md").toEqual([]);
  });
});

describe("typed sections", () => {
  it("reads New / Improved / Fixed items and Notes per language", () => {
    const { en, tr } = splitLocales(SECTIONED);
    expect(parseSections(en)).toEqual({
      lead: "Lead sentence.",
      items: [
        { type: "new", text: "**A resource.** It connects over two lines." },
        { type: "fixed", text: "A bug." },
      ],
      notes: ["No connector update is needed."],
    });
    expect(parseSections(tr!)?.items.map((i) => i.type)).toEqual(["new", "fixed"]);
  });

  it("leaves an older, unsectioned note untyped", () => {
    expect(parseSections("## Fixes\n\n- a")).toBeNull();
    // An older note with a "## New" area among other headings is not mistaken for sections.
    expect(parseSections("## New\n\n- a\n\n## Improvements\n\n- b")).toBeNull();
  });

  it("orders items New, Improved, Fixed whatever order a lenient read meets them in", () => {
    expect(parseSections("### Fixed\n- f\n### New\n- n\n### Improved\n- i")?.items.map((i) => i.type)).toEqual(["new", "improved", "fixed"]);
  });

  it("the strict check accepts the convention and names what breaks it", () => {
    const { en, tr } = splitLocales(SECTIONED);
    expect(sectionErrors(en, "en")).toEqual({ errors: [], signature: "new:1 fixed:1 notes:1" });
    expect(sectionErrors(tr!, "tr").signature).toBe("new:1 fixed:1 notes:1");
    expect(sectionErrors("just prose", "en").errors[0]).toMatch(/no sections/);
    expect(sectionErrors("### Fixed\n- a\n### New\n- b", "en").errors[0]).toMatch(/out of order/);
    expect(sectionErrors("## New\n- a", "en").errors[0]).toMatch(/level-3/);
    expect(sectionErrors("### Yeni\n- a", "en").errors[0]).toMatch(/unknown heading/);
    expect(sectionErrors("- a\n### New\n- b", "en").errors[0]).toMatch(/above the first section/);
    expect(sectionErrors("### New\n- a\n  - nested", "en").errors[0]).toMatch(/nested/);
    expect(sectionErrors("### New\n\nprose", "en").errors[0]).toMatch(/paragraph inside/);
    expect(sectionErrors("### Notes\n- a", "en").errors[0]).toMatch(/only a Notes section/);
  });
});
