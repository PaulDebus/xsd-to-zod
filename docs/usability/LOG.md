# Usability review log

One entry per review, newest first. Record the generator version, the commit
reviewed, the fixtures exercised, the friction found, and links to filed
issues. "No findings" is a valid entry.

The process lives in `.agents/skills/usability-review/SKILL.md`. `npm run
usability` regenerates the fixtures and typechecks the consumer snippets; the
judgement part is the review itself.

## Template

```md
## YYYY-MM-DD — <short title>

- Generator: xsd-to-zod@<version>
- Commit: <sha>
- Fixtures: simple, inherited-choices
- Findings:
  - ...
- Issues: <full URLs>
- Verdict: release-blocking | paper cuts | no findings
```

## 2026-12-19 — choice discoverability and complex simpleContent xsi:type

- Generator: xsd-to-zod@1.0.1
- Commit: 01e631c (origin/main)
- Fixtures: simple, inherited-choices
- Findings:
  - Easy: synthetic choice fields now carry a `/** One of: … */` comment
    naming the branch element tags (default and `--standalone` output), so
    `choice2` / `choice3` no longer need an XSD lookup. `#354` fix verified.
  - Easy: every repeated choice collapses through extension (`choice` on
    `Base`, `choice2` on `Node`, `choice3` on `Group`), matching the ISO 23387
    probe. `Base` changed from parallel optionals to a collapsed `choice`
    since the baseline — the shape-stability contract covers the fixture.
  - Easy: constraint datatypes, attributes, value wrappers, date strings, and
    imports typecheck with no casts; parse → serialize → re-parse round-trips
    through the domain-model adapter.
  - Awkward: a simple-typed slot instantiated with a complex simpleContent
    `xsi:type` still parses as the scalar (`Note: "note"`). `lang` rides a
    runtime side channel keyed by the parsed object: re-serializing the same
    object keeps `xsi:type` and the attribute, but a rebuilt DTO (domain model
    or JSON round-trip) drops them. Neither README nor the generated comment
    says so. `#366`.
  - Paper cut: modules with a complex type derived from `xs:string` start with
    an undocumented lowercase helper, `const stringComplexXsiTypes: QName[] =
    [...]`, while other hoisted helpers are PascalCase. Appears in unrelated
    goldens too. `#367`.
  - Awkward, already tracked: `choice` / `choice2` / `choice3` stay positional
    and consumer code indexes them directly; semantic renames are `#365`,
    generated factories are `#304`.
- Issues:
  - https://github.com/PaulDebus/xsd-to-zod/issues/366
  - https://github.com/PaulDebus/xsd-to-zod/issues/367
- Verdict: paper cuts; no release blockers.

## 2026-11-18 — baseline

- Generator: xsd-to-zod@1.0.1
- Commit: initial usability-review scaffold
- Fixtures: simple, inherited-choices
- Findings:
  - The inherited-choice fixture reproduces the hybrid repeated-choice shape
    observed in the ISO 23387 probe: base choices stay flat while extension
    choices become `choice` / `choice2`.
  - Synthetic choice field names carry no branch information.
  - Structured dates add authoring friction; string mode is simpler for an
    editor.
  - A complex simpleContent `xsi:type` on a simple-typed slot loses its
    attributes on round-trip.
- Issues:
  - https://github.com/PaulDebus/xsd-to-zod/issues/353
  - https://github.com/PaulDebus/xsd-to-zod/issues/354
  - https://github.com/PaulDebus/xsd-to-zod/issues/355
  - https://github.com/PaulDebus/xsd-to-zod/issues/356
  - https://github.com/PaulDebus/xsd-to-zod/issues/357
- Verdict: paper cuts plus one shape-stability issue; the next review should
  check whether #353 changed the fixture shape.
