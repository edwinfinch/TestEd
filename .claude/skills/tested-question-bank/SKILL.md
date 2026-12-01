---
name: tested-question-bank
description: Write, top up, or fix questions in the TestEd practice-testing app (this repo). Use when the user adds or releases a lecture or reading and wants it seeded, asks for a top-up or new versions, asks to fix flagged questions, adds a new course or exam, or says content-mix / supporting / emphasis details have changed.
---

# TestEd question bank

TestEd keeps each course's questions as JSON in `courses/<course-id>/questions/*.json`, validated and imported into SQLite. Study history lives only in `data/tester.db` and is never edited by hand. Read `PLAN.md` §4 (file formats), §4.3 (incremental seeding) and §5.1 (content mix) before the first change in a session.

## Pick the workflow

| The user says… | Do |
|---|---|
| "Lecture N is out" / attaches a new PDF | **Seed** (below) |
| "Seed lecture N again" / slides changed (report shows "⚠ source changed") | **Re-seed** |
| "Top up", "I'm memorising these", before an exam | **Top up** |
| "Fix the flagged questions" | **Fix flags** |
| New course / exam / content split | **Course setup** |

Always finish with: `npm run validate -- <course>` → 0 errors, warnings fixed or explained → `npm run deploy` (copies `courses/` to the server in `.deploy.json` with `main`'s committed code and restarts it, which imports the banks; works from any branch) → tell the user what changed (they reload the page). Commit only when the user asks.

**The study history lives on the server**, not in this Mac's `data/tester.db` (that copy is stale). Run reports against it with `npm run remote -- report <course> …` wherever this skill says `npm run report`. If `.deploy.json` is missing, the user is running locally: use `npm run report` and `npm run import` instead.

## Course setup (`courses/<id>/course.json`)

- `units`: every lecture/reading with `kind`, `number`, `title`, `source` (path under `materialsPath`), `status` (`planned` until released, then `complete`, or `partial` while it's still being covered).
- `exams[]`: `date`, `units`, `contentMix` (shares of *tested* kinds; must sum to 1, e.g. `{ "lecture": 0.85, "reading": 0.15 }`), `supporting` (kinds or unit IDs studied but not tested, e.g. `["reading"]`), optional `unitWeights`, `format`.
- `defaults`: `sessionSize`, `newConceptsPerDay`, `recallShare` (share of typed recall in sessions, default 0.2).
- Optional `emphasis.md`: what the professor stressed or said only in class. Weight it in questions; content only there is testable (source `Class, <date>`).

## Seed a unit

1. Set the unit's `status` and `source` in `course.json`. Run `npm run remote -- report <course> --unit <id>` to see what already exists.
2. Read the PDF with the Read tool **without** `pages` (poppler isn't installed; `pages` fails). Slide images hold testable content (charts, tables, which heading a topic is under).
3. Write `questions/<YYYY-MM-DD>-<unit>.json`: `batch` = file name without `.json`, `seeding: [{ "unit", "coverage": "slides 1–N", "skipped": [{ "ref": "slide 1", "why": "title" }, …] }]` (list every slide or section you deliberately left without questions, such as title, agenda, video, references, so the app's coverage check doesn't flag them; for a section-based source such as a web reading, also add `"parts"`: every section heading in order), new `concepts`, and questions. For several units, delegate one agent per unit in parallel; each writes only its own file (brief them with the rules below and the L15 pilot file as the style model).
4. Concepts: `<unit>.<kebab-name>`, one-line `summary`, `related`. Cover every testable slide evenly (~15–28 per lecture); skip title/agenda/divider/video/resource slides.
5. Per concept: **2–4 multiple-choice versions** at different `angle`s and **1 typed-recall prompt** (2 for the most important or connected concepts).
6. Supporting units (e.g. readings in a lectures-only exam): never needed for an answer. Cite them as `"role": "supporting"` where they deepen a `why` or model answer. Hold a supporting reading back until its lecture is seeded.

**Re-seed:** never change existing IDs (history hangs off them). Write a new batch that only adds concepts for new content, adds versions, or edits questions whose source changed. Editing an existing question's JSON in place is fine; import updates it and keeps its history.

## Top up

Run `npm run remote -- report <course> [--exam <id>] [--since YYYY-MM-DD]` and write a new batch `questions/<date>-topup.json` (questions only; `concepts` only if new) that:
- adds new MCQ versions, at angles not yet used, for **needs new versions** concepts;
- adds versions from fresh angles for **confident misses**, **weakest by exam-day recall**, and **questions most often missed** (check those questions for ambiguity first; a question everyone misses may be the problem);
- fills **gaps in the bank** (concepts with < 2 MCQ versions or no recall prompt) and anything **released but not seeded**;
- adds typed-recall prompts (often `connect`) for concepts graded missed/partial.

## Fix flags

The report lists open flags with the student's note. Edit the question in place (same ID); re-importing marks its flags resolved and returns it to sessions. If the answer key was wrong, say so plainly to the user.

## Question formats (zod-strict; see `formats/mcq.ts`, `formats/recall.ts`)

Every question: `id`, `concept`, `format`, `angle`, `sources` (exactly one `"role": "primary"`; `ref` like `"slide 12"`).

**`mcq`**: `stem`, `options` (`{id,text}`; combinations `{id, combo: ["a","c"] | "all" | "none", mode?: "only"|"and"|"except"}`; Roman numerals `{id, statements: [0,2]}` with top-level `statements`), `answer`, `why` (1–2 sentences), `optionWhy` for **every** wrong plain/statement option, optional `hook`, `polarity: "not"` for NOT questions. Angles: applied, definition, criteria, compare, which-section, not-false, study-stats, study-variables, requirement-vs-helpful.

**`recall`**: `prompt` (answerable in 2–5 sentences), `modelAnswer` (2–5 plain sentences; for `example` prompts one sample example), `keyPoints` (2–5 short checklist items the self-grade is judged against), `connects` (concept IDs, required for `connect`). Angles, spread across a lecture: explain ~30%, why ~25%, connect ~20% (link across lectures when it's genuinely related), example ~15%, compare ~10%. These exist for deep processing: explain, reason why, connect, generate; not recite.

## Rules from the student's feedback (all formats)

1. **Ask about the content directly.** No "according to the lecture", "on the slide", "in class" in stems, prompts, statements or options. Explanations may cite sources.
2. **Options are shuffled:** never refer to an option by letter or ID in a stem, `why`, `optionWhy` or `hook`; never put "A", "B" inside option text. Combination labels are generated.
3. **Combination options are the answer in only about half** of the questions that offer one (validator warns if > 65%); ~15–20% of questions offer one. ~15% five-option questions; a few Roman-numeral and NOT questions per lecture.
4. **Even option lengths**: the correct option must not be the obvious longest (validator warns).
5. Prefer applied vignettes with a named person; distractors are real neighbouring terms, swapped definitions, reversed stats. No joke options, no ambiguous items, no researcher names unless the user says they're examinable.
6. **Verify every answer against the slide text or image.** When slides and a reading disagree, follow the slide and mention it in the explanation and to the user.

## Report back to the user

Concepts and question counts per unit, how many combination options are correct vs traps, anything estimated from an image, slide ambiguities or slide/reading disagreements, and the validator summary. Keep it short.
