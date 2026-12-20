# Release notes

One file per release, `X.Y.Z.md`. The console serves them as `/changelog.json`
(built by `scripts/build-changelog.mjs`) for captivo.io's changelog
(`/surum-notlari`, `/en/changelog`), and the GitHub release body is the same file. The same convention holds in Captivo ID and Captivo Trust, so the
four products' changes read alike on captivo.io.

## Format

```markdown
<!-- date: YYYY-MM-DD -->
Optional lead: one or two sentences on what the release is about. No bullets.

### New

- **Short lead.** What is there now that was not before: a page, setting, feature, endpoint.

### Improved

- Better behaviour of something that already existed: wording, layout, speed,
  security hardening, dependency and image updates.

### Fixed

- Something that was broken and now works.

### Notes

- Not a change: "Connector X.Y.Z is required" or "No connector update is needed",
  upgrade steps, plan availability.

## Türkçe

Optional lead, in Turkish.

### Yeni

- ...

### İyileştirme

- ...

### Düzeltme

- ...

### Notlar

- ...
```

- First line `<!-- date: YYYY-MM-DD -->` (UTC day), English first, then `## Türkçe`.
- Every section is optional, but at least one of New / Improved / Fixed is there.
  Order is always New, Improved, Fixed, Notes; headings exactly as above (`###`).
- Under a section only bullets (`- `); a long bullet continues on lines indented
  two spaces. No nested bullets, no paragraphs, no other headings.
- Both halves have the same sections with the same number of bullets: bullet N of a
  section is the same change in both languages.
- One kind per bullet: a new setting and a bug fix are two bullets.
- captivo.io prints each section with Captivo Portal's labels (New / Improvements /
  Fixes, Yeni / İyileştirme / Düzeltme) and the Notes after them.

`src/lib/release-notes.test.ts` fails for a note dated 2026-11-15 or later that is
not in this format. Older notes are untyped and are shown as written.
