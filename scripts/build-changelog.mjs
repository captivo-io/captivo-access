// Builds public/changelog.json from release-notes/*.md (see src/lib/changelog/notes.ts).
// Runs before `next build`; a note that cannot be read fails the build, so a broken
// file never ships as a silently shorter changelog.
//
// Each release carries its markdown `body` (English, then `## Türkçe`) and, when the
// note is written in New / Improved / Fixed sections (release-notes/README.md),
// `typed`: the same changes as items per language, so captivo.io labels them like
// Captivo Portal's. A language without sections is null; an older note has no `typed`.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseSections, splitLocales } from "./release-note-sections.mjs";

const DATE = /^<!--\s*date:\s*(\d{4}-\d{2}-\d{2})\s*-->\s*\n?/;
const dir = "release-notes";
const releases = [];
for (const f of readdirSync(dir)) {
  if (!f.endsWith(".md") || f === "README.md") continue;
  const version = f.slice(0, -3);
  const text = readFileSync(join(dir, f), "utf8");
  const m = text.match(DATE);
  if (!/^\d+\.\d+\.\d+$/.test(version) || !m) {
    console.error(`release-notes/${f}: expected <version>.md starting with <!-- date: YYYY-MM-DD -->`);
    process.exit(1);
  }
  const body = text.slice(m[0].length).trim();
  const release = { version, date: m[1], body };
  const { en, tr } = splitLocales(body);
  const typed = { en: parseSections(en), tr: tr === null ? null : parseSections(tr) };
  if (typed.en || typed.tr) release.typed = typed;
  releases.push(release);
}
const key = (v) => v.split(".").map(Number);
releases.sort((a, b) => {
  const [x, y] = [key(a.version), key(b.version)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return y[i] - x[i];
  return 0;
});
const version = readFileSync("VERSION", "utf8").trim();
if (!releases.some((r) => r.version === version)) {
  console.error(`release-notes/${version}.md is missing: write the notes for the release in VERSION`);
  process.exit(1);
}
writeFileSync("public/changelog.json", JSON.stringify({ schema: 1, releases }));
console.log(`changelog.json: ${releases.length} releases`);
