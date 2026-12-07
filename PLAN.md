# TestEd: Practice-Testing App Plan

Status: **Phases 1–3 built** (Phase 3 on 2026-11-25). See §9 for what's next.

A local web app for practice testing, built on four evidence-based learning principles. It replaces the one-off PDF exams made by the `psych-practice-exam` skill with a question bank that keeps growing, scheduled review, and short feedback after each question.

---

## 1. Goals

| Principle | How the app applies it |
|---|---|
| **Practice testing** | Every session is retrieval practice. Nothing in the app is passive re-reading. |
| **Spaced retrieval** | FSRS scheduling per concept. Exam-date mode makes sure each concept gets a review shortly before the exam. |
| **Elaboration** | Typed prompts (explain it, ask why, connect to another concept, give your own example) appear after misses and unsure answers, and sometimes at random. |
| **Deep processing** | Questions favour applied scenarios, study variables and links between concepts. Distractors come from neighbouring concepts, so a shallow guess doesn't pay off. |
| *Interleaving* (added) | Daily review mixes lectures and topics instead of grouping them. |
| *Hypercorrection* (added) | Answers that were wrong but marked sure get top priority and a retest later in the same session. |
| *Feedback on each wrong option* (added) | Each wrong option has its own explanation, so feedback addresses the specific mistake. |

Problems this fixes:
- PDF questions couldn't be reused one at a time.
- Feedback at the end of a test was overwhelming.

---

## 2. Decisions so far

| # | Decision |
|---|---|
| D1 | **Local only, on the Mac.** No hosting, no accounts, no syncing. |
| D2 | **Typed answers are self-graded** against a model answer and key points. All typed answers are saved. At the end of a session the app exports them as Markdown to paste into the Claude app for a separate review. |
| D3 | **Mostly multiple choice, with some typed recall mixed in.** The default is about 80/20, adjustable per course. |
| D4 | **Feedback after each question** in practice sessions. **Feedback at the end** in mock exams, shown as a structured summary. |
| D5 | **Works for any course.** Question formats are pluggable. Current courses use only multiple choice on their exams. Future courses may need other formats. |
| D6 | Interleaving, confident-wrong priority, and per-option explanations are all **in scope**. |
| D7 | **Storage is split:** question content is JSON files written by Claude and readable by you. Study history and scheduling are kept in **SQLite**, written by the app and queried by Claude. |
| D8 | **Content mix is set per exam.** Each exam says which kinds of content are tested and what share of questions each gets. For example, PSYCH 257 tests lectures only (100%), and PSYCH 253 is 85% lectures and 15% readings. Content that isn't tested can still be marked **supporting**: it adds depth and connections but is never the only basis for a correct answer. See §5.1. |
| D9 | **You choose the session size when starting a session**, from Phase 1. The default is 20. |
| D10 | **A timer appears in mock exams only.** |
| D11 | **The project is a git repository.** `data/` and `exports/` are ignored. |
| D12 | **Content arrives a bit at a time.** An exam's material is released lecture by lecture, so seeding is **incremental**. New units can be added to an exam at any time, a unit can be seeded more than once as its content grows, and re-seeding never duplicates or resets existing concepts. See §4.3. |
| D13 | **Notes are optional.** Copying slides into notes is being dropped as redundant, and typed recall in the app takes its place for deep processing. To keep what the professor stresses or says only in class, there's an optional, informal `emphasis.md` per course that Claude reads when seeding. See §4.3. |

---

## 3. Architecture

```
┌────────────────────────┐     writes      ┌──────────────────────────────┐
│ Claude (Claude Code)   │ ──────────────▶ │ courses/<id>/questions/*.json│
│ revised question skill │                 └──────────────┬───────────────┘
└──────────┬─────────────┘                                │ import (validated)
           │ npm run report (weak concepts, flags, …)     ▼
           │                               ┌──────────────────────────────┐
           └─────────────────────────────▶ │ data/tester.db (SQLite)      │
                                           │ history, scheduling, flags   │
                                           └──────────────┬───────────────┘
                                                          │
                                           ┌──────────────▼───────────────┐
                                           │ Local server (Node + TS)     │
                                           │ scheduler, session builder   │
                                           └──────────────┬───────────────┘
                                                          │ HTTP (localhost)
                                           ┌──────────────▼───────────────┐
                                           │ Web UI (React + Vite)        │
                                           └──────────────────────────────┘
```

### Tech stack

- **Server:** Node, TypeScript, Hono (a small HTTP framework)
- **Database:** SQLite via Node's built-in `node:sqlite` (Node 24), so there's no native module to compile
- **Scheduling:** `ts-fsrs`
- **Validation:** `zod`, for the question files and API payloads
- **Frontend:** React, TypeScript, Vite
- **Question text:** a limited Markdown subset (bold, italics, line breaks), not reportlab HTML
- **Startup:** one command, `npm start`, opens at `http://localhost:<port>`

### Folder layout

```
Tester/            (project folder; the app is called TestEd)
  PLAN.md
  package.json
  server/          API, scheduler, session builder, importer
  web/             React UI
  formats/         one module per question format (schema, renderer, grading, rating map)
  scripts/         CLI: validate, import, report, export
  courses/
    <course-id>/
      course.json          course details, materials path, exam definitions
      emphasis.md          optional: what the professor stressed, or said only in class
      questions/*.json     question batches (written by Claude)
  data/tester.db           study history (git-ignored)
  exports/<course-id>/     typed-answer exports for Claude review
  skill/                   revised question-writing skill
```

Lecture slides and notes stay where they already are, for example `~/Documents/Waterloo/PSYCH 257/Test 3/Lectures/`. `course.json` stores the course folder path, and each unit's file path is relative to it, so materials split into per-test folders (`Test 1/`, `Test 2/`, …) work without changes.

---

## 4. Data model

### 4.1 Question files (JSON, written by Claude)

**`courses/<id>/course.json`**
```json
{
  "id": "psych-257",
  "name": "PSYCH 257 – Psychopathology",
  "materialsPath": "~/Documents/Waterloo/PSYCH 257",
  "units": [
    { "id": "L12", "kind": "lecture", "number": 12, "title": "Sleep-Wake Disorders", "source": "Test 3/Lectures/12. Sleep-Wake Disorders.pdf", "status": "complete" },
    { "id": "L15", "kind": "lecture", "number": 15, "title": "Substance-Related and Addictive Disorders", "source": "Test 3/Lectures/15. Substance-Related and Addictive Disorders.pdf", "status": "complete" },
    { "id": "L16", "kind": "lecture", "number": 16, "title": "ADHD and Behaviour Disorders", "status": "planned" },
    { "id": "R01", "kind": "reading", "number": 1, "title": "Substance-Related and Addictive Disorders", "source": "Test 3/Readings/1. Substance-Related ….pdf", "status": "complete" },
    { "id": "R02", "kind": "reading", "number": 2, "title": "ADHD and Behaviour Disorders in Children", "source": "Test 3/Readings/2. ADHD ….pdf", "status": "complete" }
  ],
  "exams": [
    {
      "id": "test-3",
      "name": "Test 3",
      "date": "2026-12-07",
      "units": ["L12", "L13", "L14", "L15", "L16", "R01", "R02"],
      "contentMix": { "lecture": 1.0 },
      "supporting": ["reading"],
      "unitWeights": {},
      "format": { "questions": 40, "formats": { "mcq": 1.0 }, "fiveOptionShare": 0.15 }
    }
  ],
  "defaults": { "recallShare": 0.2, "sessionSize": 20, "newConceptsPerDay": 8 }
}
```

PSYCH 253 would use `"contentMix": { "lecture": 0.85, "reading": 0.15 }` with no `supporting`. A unit's `source` can also be a web page URL (e.g. a Noba module); then there's no file fingerprint to track changes. Unit `status` is `planned` (expected but not released yet, so it has no source file), `partial` (some content released or seeded so far), or `complete`. See §4.3. Unit `kind` is open-ended, so future courses can add `textbook`, `lab`, `tutorial` and so on. See §5.1 for how the mix is applied.

**`courses/<id>/questions/<batch>.json`**
```json
{
  "batch": "2026-11-23-L01-L05-round1",
  "concepts": [
    {
      "id": "L09.low-balling",
      "unit": "L09",
      "name": "Low-balling",
      "summary": "Get agreement to a deal, then make its terms worse.",
      "related": ["L09.foot-in-the-door", "L09.door-in-the-face"]
    }
  ],
  "questions": [
    {
      "id": "L09.low-balling.q1",
      "concept": "L09.low-balling",
      "format": "mcq",
      "angle": "applied",
      "stem": "A dealer agrees to sell Priya a car for $18,000, then says the manager won't approve it and the price is $19,500. Priya still buys it. This is:",
      "options": [
        { "id": "lb", "text": "Low-balling" },
        { "id": "fitd", "text": "Foot-in-the-door" },
        { "id": "ditf", "text": "Door-in-the-face" },
        { "id": "tnai", "text": "That's-not-all" }
      ],
      "answer": "lb",
      "why": "Agreement came first, then the terms got worse; the earlier commitment keeps her in.",
      "optionWhy": {
        "fitd": "Foot-in-the-door is a small request followed by a larger, different one, not the same deal getting worse.",
        "ditf": "Door-in-the-face starts with a large request that gets refused. Nothing was refused here.",
        "tnai": "That's-not-all makes the deal better before you answer. Here it got worse."
      },
      "hook": "Low-ball = the price goes UP after you've said yes.",
      "sources": [
        { "unit": "L09", "ref": "slide 19", "role": "primary" },
        { "unit": "R03", "ref": "section \"Commitment\"", "role": "supporting" }
      ]
    },
    {
      "id": "L09.low-balling.r1",
      "concept": "L09.low-balling",
      "format": "recall",
      "angle": "explain",
      "prompt": "Explain why low-balling works, as if to a first-year student.",
      "modelAnswer": "Once people commit to a decision they justify it to themselves …",
      "keyPoints": ["initial commitment", "terms change after agreement", "consistency / self-justification"],
      "sources": [{ "unit": "L09", "ref": "slides 18–19", "role": "primary" }]
    }
  ]
}
```

**Sources:** each question has exactly one **primary** source. Its unit decides which content bucket the question counts toward (lecture, reading, …). It can also have **supporting** sources, which are cited in feedback ("Reading 1 adds …") and used for connections, but never needed to get the answer right. Each concept belongs to the unit of its main source.

**Multiple-choice details**
- **Ask about the content directly.** Stems, statements and options never say "according to the lecture", "on the slide" or similar. Explanations may still cite where something comes from. The validator warns about this wording.
- **Never refer to options by letter or ID** in `why`, `optionWhy`, `hook` or the stem ("C reduces …"). Letters are shuffled each time a question is shown, so explanations describe the option's content instead. Combination options are the only place letters appear, and those are filled in automatically. The validator warns when explanation text looks like it names a letter.
- **Combination options** refer to other options by ID: `{ "id": "ac", "combo": ["a", "c"], "mode": "only" }`, `{ "id": "all", "combo": "all" }`, and "none of the above" works the same way. Their wording ("A and C only") is generated after shuffling, so the letters always match what's on screen. Combination options always stay at the end.
- **Roman-numeral statements:** `"statements": ["…", "…", "…"]`, with options like `{ "id": "x", "statements": [0, 2] }`, shown as "I and III only". Statements stay in a fixed order. Options are shuffled.
- **NOT/FALSE questions:** `"polarity": "not"` makes the stem render with an emphasised **NOT**.
- **Angle** labels a question's version type: `applied`, `definition`, `study-variables`, `study-stats`, `which-section`, `not-false`, `compare`, `requirement-vs-helpful`. The scheduler uses it to rotate between angles.

**Format registry (D5):** each format in `formats/` defines its JSON schema, its UI renderer, how it's graded (automatically or self-graded), and how a result maps to an FSRS rating. The first version ships with `mcq` and `recall`. Later candidates are `truefalse`, `fill-blank`, `matching`, `ordering`, `numeric` and `short-answer`. Adding one shouldn't require changes to the scheduler or database.

### 4.2 SQLite (`data/tester.db`)

Question content is imported from JSON, and the JSON stays the source of truth for content. Everything else lives only in the database.

```sql
courses     (id PK, name, materials_path, config_json, updated_at)
units       (id, course_id, kind, number, title, source,
             status: planned|partial|complete)                            PK(course_id, id)
seedings    (id PK, course_id, unit_id, batch, source_hash,  -- one row per seeding pass
             coverage,             -- e.g. "slides 1–32", "section 1–3"
             seeded_at)
exams       (id, course_id, name, date, units_json, content_mix_json,
             supporting_json, unit_weights_json, format_json)            PK(course_id, id)
concepts    (id, course_id, unit_id, name, summary, related_json,
             status: active|retired)                                     PK(course_id, id)
questions   (id, course_id, concept_id, format, angle, payload_json,
             primary_unit_id,      -- decides the content bucket
             sources_json,
             content_hash, batch, status: active|flagged|retired,
             created_at, updated_at)                                     PK(course_id, id)

review_state(course_id, concept_id, -- FSRS card state, one per concept
             due, stability, difficulty, elapsed_days, scheduled_days,
             reps, lapses, state, last_review,
             priority_boost)       -- set by a confidently wrong answer, cleared by a confident right one
                                                                         PK(course_id, concept_id)
sessions    (id PK, course_id, exam_id, kind: daily|focused|mock|new,
             size, settings_json, started_at, ended_at)
attempts    (id PK, session_id, course_id, question_id, concept_id, format,
             presented_json,       -- the option order actually shown, for audit and review
             response_json,        -- the chosen option ID, or the typed text
             correct,              -- 1/0 for auto-graded; null until self-graded
             self_grade,           -- recall: got_it | partial | missed
             confidence,           -- sure | unsure
             rating,               -- FSRS rating given: again|hard|good|easy
             response_ms, answered_at)
flags       (id PK, question_id, attempt_id, reason: wrong_key|ambiguous|
             typo|length_tell|other, note, created_at, resolved_at)
imports     (batch, course_id, file, imported_at, question_count)
```

- **Typed answers** are the `attempts` rows where `format = 'recall'`. No separate table is needed.
- **Re-importing** a batch updates questions whose `content_hash` changed and keeps their history. A question that is removed from a file is retired, not deleted.
- **Retiring a concept** removes it from scheduling. A retired concept never affects your history or what Claude reads in reports.

### 4.3 Incremental seeding and emphasis

Content for an exam is released over time, so the bank is never assumed to be complete.

**Adding content over time**
- **New lecture:** add the unit to `course.json`, or change a `planned` unit to `partial`/`complete` and give it a source file. Then ask Claude to seed that unit.
- **Re-seeding a unit:** for example, after the slides are updated or a lecture continues into the next class. Claude first runs `npm run report -- <course> --unit <id>` to see the concepts and questions that already exist and what was covered before (`seedings.coverage`). It then writes a **new batch** that only:
  - adds concepts for new content,
  - adds versions to existing concepts where the new content deepens them,
  - fixes questions whose source changed.
  Existing concept and question IDs never change, so your history and scheduling carry over.
- **Changed slides:** `seedings.source_hash` records each source file's fingerprint when it was seeded. The report marks any unit whose file has changed since, so it's clear what needs re-seeding.
- **Supporting content waits for its lecture.** A supporting reading with no tested lecture yet, like Reading 2 before the ADHD lecture, is held. When that lecture is seeded, the reading is attached as supporting material for the new concepts.

**How the app handles content that isn't all there yet**
- **Scheduling:** concepts added late enter as new. Exam-date mode compresses their reviews into the time left, so a lecture seeded five days before the exam still gets several spaced reviews.
- **Dashboard:** each exam shows **content coverage**: "4 of 5 lectures seeded · L16 planned", plus any unit whose source changed. Readiness is labelled "based on seeded content" until every unit in the exam is `complete`.
- **Content mix:** shares are worked out from the units that are available now, and rebalance automatically as units are added.

**Emphasis file (`courses/<id>/emphasis.md`)**
Informal bullet points, added whenever something comes up:

```markdown
## L15 Substance-Related
- Prof said twice: know the difference between tolerance and withdrawal.
- Not on slides: example about caffeine withdrawal headaches — "this could be a question".
## General
- Prof says DSM criteria counts ("at least 2 of 11") are fair game.
```

Claude reads this file when seeding and topping up. Items in it get weighted more heavily, and content that appears only there is treated as testable (with the source given as "Class, <date>"). This replaces the useful part of the old Notes folder, the content you couldn't get from the slides, without copying out the slides.

---

## 5. Scheduling

### 5.1 Content mix (per exam)

Each exam has three settings:
- **`contentMix`:** the share of questions from each kind of content that is **tested**, for example `{ "lecture": 0.85, "reading": 0.15 }`. The shares must add up to 1, and the validator checks this.
- **`supporting`:** kinds of content (or specific unit IDs) that are studied but **not tested**, for example readings in PSYCH 257.
- **`unitWeights`** (optional): weights for individual units within a kind. By default, each unit within a kind gets questions in proportion to how many active concepts it has, which roughly tracks how much content it covers.

Where the mix is applied:

| Place | Behaviour |
|---|---|
| **Seeding and top-ups** (Claude) | The bank is written to match the mix. For a lectures-only exam, reading content goes into lecture concepts as supporting sources, explanations and "connect" prompts, not into separate reading questions. The report shows the bank's actual split next to the target. |
| **Mock exam** | Exact quotas: 40 questions at 85/15 gives 34 lecture and 6 reading questions. Rounding goes to the largest remainders. Supporting content is never the primary source. |
| **Daily, focused and new-material sessions** | Concepts that are due are never dropped to fit the mix. The remaining slots, new concepts, and the extra reviews before an exam are filled to match the mix. If more concepts are due than fit in the session, they are chosen in proportion to the mix. |
| **Exam-date readiness** | Predicted exam-day recall is averaged using the mix, so a weak reading counts for 15% of the score in PSYCH 253 and 0% in PSYCH 257. |
| **Dashboard** | Readiness is shown by content kind and by unit. |

Sessions are scoped to an **exam**, chosen at the start, so the right mix and units always apply. A course can have several exams with different mixes, for example a cumulative final.

### 5.2 Rating map

| Result | FSRS rating | Extra |
|---|---|---|
| MCQ wrong, **sure** | Again | `priority_boost` set; retest later in the same session with a different version |
| MCQ wrong, unsure | Again | Retest later in the same session |
| MCQ right, unsure | Hard | Elaboration prompt is likely to follow |
| MCQ right, sure | Good | — |
| Recall: missed | Again | — |
| Recall: partial | Hard | — |
| Recall: got it | Good | — |

- **Scheduled per concept, not per question.** A concept holds one FSRS card. Each time it's due, the scheduler picks a version, preferring:
  1. an angle not seen recently,
  2. the version shown the fewest times,
  3. never the same version twice in a row.
- **Memorisation guard.** When every active version of a concept has been seen at least 3 times, the concept is marked **"needs new versions"**. It appears in the report for Claude to top up.
- **Exam-date mode.** For each upcoming exam, the scheduler estimates how likely you are to recall each concept on exam day (FSRS gives this as "retrievability"). Any concept below the target (default 0.90) gets an extra review placed before the exam date, and intervals are capped so nothing becomes due after the exam with no review in between. In the last few days before an exam, daily sessions focus on the concepts at most risk.

### 5.3 As built (Phase 2)

- **Library:** `ts-fsrs` 6 with 90% target recall, fuzz on, maximum interval 365 days, and **no minute-level learning steps**. A miss is re-asked later in the same session as a "second look", and FSRS schedules in whole days from there (a miss is due the next day).
- **What counts as a review:** only the **first** answer to a concept in a session moves its schedule. Second looks and repeat versions in the same session are practice. Review state is fully derived from the attempt history, and is rebuilt from it on startup if missing (`rebuildReviewState`).
- **Recall probability** is computed directly from the FSRS-6 forgetting curve (`server/scheduler.ts`), since ts-fsrs 6 deprecated its helper.
- **Due** means due on or before today (whole days), so a morning session picks up everything due that day.
- **Exam-date cap:** if the next review would land on or after the day before the exam, it's moved to a random day in the final 4-day window (`capForExam`). Reviews made inside the window are scheduled normally.
- **Daily review order:** due reviews (confident misses first, then lowest recall) → today's new-concept allowance → concepts at risk by exam day (within 7 days of the exam) → more new concepts if there's room → extra practice on the weakest seen concepts. The new allowance is the larger of `newConceptsPerDay` (8) and the pace needed to have seen everything 4 days before the exam. Every stage is split across content kinds by the exam's mix, including the extra versions used when there are fewer concepts than slots.
- **Focused study:** chosen lectures (none = all): due → weakest → new. **New material:** unseen concepts only.
- **Session note:** each session opens with what it contains, e.g. "This session: 6 due for review · 10 new · 4 extra practice."
- **Progress page** (`#/progress/<course>/<exam>`): predicted exam-day recall (unseen concepts count as 0; each tested kind is weighted by its share of the exam's mix, so 15% readings count for 15%), due today and this week, unseen count, recall now and on exam day per lecture against the 90% line, weakest concepts ranked by exam-day recall, and concepts that need new versions (every version shown 3+ times). The home screen shows due today, unseen and exam-day recall on each exam card.
- **Simulating time:** `TESTED_NOW=2026-12-01T09:00 npm start` runs the app as if it were that moment. The tests use `setClock`.

---

## 6. Sessions

**Starting a session:** choose a course, then an exam, then a session type, then a **session size**. Sizes offered: 10, 20, 30 or 40, or type your own. The default comes from the course's `sessionSize`. Focused study also asks which units to include.

| Type | Content | Feedback |
|---|---|---|
| **Daily review** | Due concepts. Overdue and boosted concepts come first, then up to `newConceptsPerDay` new ones. **Interleaved**, so consecutive items avoid the same unit. About 20% typed recall. | After each question |
| **Focused study** | Units you choose. Due items first, then the weakest. | After each question |
| **New material** | Concepts never seen yet, from chosen units. | After each question |
| **Mock exam** | Follows an exam's `format` and unit weights. Prefers versions you haven't seen. Timed. | At the end (structured summary). Attempts still update scheduling. |

**Elaboration prompts in sessions:** after a miss or an unsure answer, a typed recall prompt for the same concept is added 3–6 items later, if the concept has one. Otherwise one appears at random about 20% of the time.

---

## 7. Feedback and screens

**Question screen**
- Options appear in a shuffled order. Keys `1–6` or `A–F` choose an option.
- A **Sure / Unsure** choice is required before submitting (keys `Q`/`W`).
- A NOT question shows a neutral "NOT question" badge, not a red one.
- **Looking back:** `⌘Z` shows the previous answered question exactly as you answered it, with its feedback (press again to go further back; also works from the results screen). `⌘⇧Z` or Enter returns to where you were. Looking back never changes an answer.
- A flag button is always available.
- Response time is recorded in the background. No timer is shown in practice sessions.

**Feedback after each question (practice)**
1. ✅/❌ verdict and the correct answer, shown in place on the options
2. **Why your choice was wrong** (from `optionWhy`), on a miss
3. **Why the correct answer is right** (`why`), one or two sentences
4. Expandable: the memory hook, the source citation, and the other options' explanations
5. `Enter` moves to the next question

**Typed recall screen**
- A prompt and a text box. After you submit, the model answer and key points appear as a checklist.
- You grade yourself: Got it / Partial / Missed. A Sure/Unsure rating is optional.

**End-of-session summary** (kept short on purpose)
- Score, time taken, and change since last time
- Missed concepts **grouped by concept**, with confident errors marked
- **Focus next:** at most 3 concepts
- **Export typed answers** button, which writes `exports/<course>/<date>-<session>.md` and copies it to the clipboard

**Mock exam results**
- The same summary, plus a list of questions you can open one at a time. Each one shows the same layered feedback as a practice session, so the results are never one wall of text.

**Home screen (built in Phase 1)**
- Each exam shows its most recent session's first-try score, with the change from the session before, so it's clear which exam needs attention.

**Dashboard**
- Courses, with items due today and this week
- Countdown to each exam, with the predicted share of concepts you'll recall on exam day
- Retention by unit, shown as a heatmap or bars
- Weakest concepts
- Open flags

### Typed-answer export format

```markdown
# Typed answers: PSYCH XXX: Daily review, 2026-11-23

Please review each answer against the model answer. For each, tell me what I got right,
what I missed or got wrong, and one way to make the explanation deeper or more connected.

## 1. L09 Low-balling: explain
**Prompt:** Explain why low-balling works, as if to a first-year student.
**My answer:** …
**Model answer:** …
**Key points:** initial commitment; terms change after agreement; consistency / self-justification
**My self-grade:** Partial
**Source:** Lecture 9 (Persuasion), slides 18–19
```

---

## 8. How Claude stays in the loop

Command-line scripts, which Claude runs and you can run too:

- `npm run validate -- <file>`: checks the JSON against its schema and that every reference points to something real. It also checks that each question has exactly one primary source, and that each exam's `contentMix` adds up to 1. It warns when a question's only primary source is a unit that is merely supporting in every exam that includes it. It also carries over the checks from `build_exam.py`: the correct answer is clearly the longest option, answer positions are balanced, the share of five-option questions, and how often "all of the above" is correct.
- `npm run import -- <course>`: validates the course's question files and loads them into SQLite.
- `npm run report -- <course> [--since <date>]`: a short text report for Claude, covering:
  - weakest concepts
  - confident errors
  - concepts that need new versions
  - units that haven't been tested
  - open flags and their notes
  - recall self-grades
  - the bank's content split compared with each exam's `contentMix`
  - content coverage: units that are planned, partial, not yet seeded, or whose source changed
  - with `--unit <id>`: that unit's existing concepts, their versions, and what earlier seedings covered
- `npm run export -- <session-id>`: re-exports the typed answers from a session.

**Revised skill** (`skill/`, adapted from `psych-practice-exam` rather than replacing it):
1. **Seed (repeatable for each unit):** run the unit report first, to see what already exists. Read the new or changed lecture slides, the readings, and `emphasis.md`. Use the exam's `contentMix` and `supporting` settings to decide what becomes questions and what becomes supporting depth. The old notes-based gap analysis is dropped (D13): all testable content is covered evenly, weighted toward emphasis items. Write new concepts with 2–4 versions each, at different angles, plus one or two typed recall prompts per important concept. Only add to or fix existing material; never duplicate it. Validate, then import, which records a `seedings` row.
2. **Top up:** run the report. Write new versions for weak concepts and for concepts flagged as memorised. Fix flagged questions. Add material that hasn't been tested yet. Validate, then import.
3. All the quality rules from the existing skill still apply: even option lengths, balanced answer letters, applied scenarios, combination answers and traps, NOT/FALSE questions, plausible distractors, no ambiguous items, every answer checked against its source, and no researcher names unless they're examinable.

---

## 9. Build phases

Each phase ends with something you can use.

**Phase 1: Minimum usable version** ✅ built 2026-11-23
- Project setup: git repository, server, web app and SQLite
- The `mcq` format, including combination and Roman-numeral options, with shuffling
- `course.json` and question-file schemas, including exams, `contentMix`, `supporting` and primary/supporting sources, plus `validate` and `import`
- Session setup: choose course, exam and **session size**
- A practice session: answer, confidence, layered feedback, flagging, summary
- Every attempt is saved
- Simple scheduling: anything due or missed comes first, with the remaining slots filled to match the mix
- **Pilot:** PSYCH 257 Test 3, using **Lecture 15 (Substance-Related and Addictive Disorders)** as the tested unit and **Reading 1** on the same topic as supporting material. This tests the lectures-only setup with a reading that overlaps closely.
- **Done when:** the pilot batch can be imported and studied at a size you choose, the feedback cites Reading 1 where it adds depth, and attempts show up in SQLite.

**Phase 2: Spaced retrieval** ✅ built 2026-11-23
- FSRS scheduling per concept and the rating map
- Version rotation and the memorisation guard
- Interleaved daily review, focused study and new-material sessions
- Exam-date mode
- Dashboard
- **Done when:** daily review shows the right concepts across several days, which we'll check with test data that simulates time passing.

**Phase 3: Elaboration and the Claude loop** ✅ built 2026-11-25
- The `recall` format, self-grading and elaboration prompts in sessions
- Typed-answer export
- The `report` script
- The revised skill, then seeding both current courses
- **Done when:** a full cycle works end to end: seed, study, report, top up, study.

As built:
- **Typed recall** (`formats/recall.ts`): `prompt`, `modelAnswer`, `keyPoints` (2–5), optional `connects`. In a session you type an answer, press ⌘↵ to see the model answer, tick the key points you covered, and grade yourself: 1 missed it · 2 partly · 3 got it. Self-grades map to FSRS as Again / Hard / Good. Recall prompts live in their own batch files (`…-recall.json`) that add questions to existing concepts.
- **Recall share:** daily and focused sessions swap `recallShare` (default 20%) of their questions for typed recall, only on concepts you've already seen and at most one per concept. New-material sessions stay multiple choice.
- **Elaboration prompts:** a multiple-choice miss or an Unsure answer queues that concept's typed prompt 2–4 questions later (a miss also still gets its multiple-choice second look). Capped at max(2, session size ÷ 5) per session. They're practice: recorded with `purpose = 'elaboration'` and don't move the schedule.
- **Scores:** the first-try score (summary and home screen) counts multiple choice only, like the real exam. Typed answers are summarised separately as got it / partly / missed.
- **Export:** "Export for Claude review" on the results screen copies the session's typed answers as Markdown and saves them to `exports/<course>/<date>-session-<id>.md`; `npm run export -- [session-id]` does the same.
- **Report:** `npm run report -- <course> [--exam id] [--unit id] [--since YYYY-MM-DD]` prints exam status, the bank by unit (concepts, MCQ, recall, seeded coverage, changed sources), confident misses, weakest by exam-day recall, concepts needing new versions, gaps (fewer than 2 MCQ versions or no recall prompt), typed answers graded missed/partial, most-missed questions, open flags, and per-concept detail for a unit.
- **Skill:** `.claude/skills/tested-question-bank/SKILL.md` (seed, re-seed, top up, fix flags, course setup) replaces `psych-practice-exam` for this app.

**Phase 4: Mock exams and polish**
- Mock exams with results at the end and the list of questions to open one at a time
- Keyboard-only flow, dark mode, and backup and restore for the database

**v0.2 (built 2026-11-27, ahead of Test 3):**
- Mock exam (`kind = 'mock'`): any length you type (default 50; 1–200), multiple choice only, split by `contentMix`, one least-seen version per concept (second versions only if the bank is short). An unfinished mock can be resumed or discarded (deleted; nothing was recorded). One scrollable page in the app's font (a Times-style serif until v0.5); answers kept in localStorage until handed in; optional countdown from `format.minutes`. Marked at the end with per-lecture scores, "not sure" calibration and the exam-day recall predicted at the start. Each concept's answer counts as its FSRS review (`attempts.purpose = 'mock'`). Mocks don't count as the home screen's "last session"; the last mock score is shown separately.
- Coverage check on the progress page: for each available unit, the slides/pages (PDF page count) or sections (from `seeding.parts`) and how many questions cite each; gaps listed. `seeding.skipped` marks parts left out on purpose. `seedings.detail_json` (migration 4) stores both.
- Your own memory hooks (`my_hooks`, migration 4): per concept (every version) or per question, shown in feedback and mock explanations.
- Cross out options: right-click, the ✕ button, or Shift + number/letter.
- Study time per exam: time to each answer within a session, gaps over 5 minutes counted as 5 (mock sittings up to 3 hours).
- Typed recall shows its key-point count as empty boxes before you answer.
- Course content (`courses/*`) is no longer tracked in Git.

**v0.3 (built 2026-11-28):**
- Grade goal per exam (`exam_goals`, migration 5), set on the home screen and shown against the latest mock (bar with a goal tick) and on the marked paper.
- A two-minute break offered after a session or mock exam, before the results: countdown, then a synthesised singing-bowl bell (Web Audio, scheduled on the audio clock so it rings on time in a background tab). Results stay hidden until you skip or finish.
- Mock length defaults to the length of your latest mock for that exam (`settings_json.requestedSize`), 50 before the first; the length field is behind "Set amount of questions".
- Crossed-out options are saved on hand-in (`settings_json.crossed`) and shown on the marked paper. Not-sure answers get an amber stripe and tag. Links to wrong and not-sure questions sit in the results box and in a floating summary (side rail on wide screens, top bar on narrow ones).
- The ✕ cross-out button shows the option's letter; keyboard shortcuts are folded behind "Show keyboard shortcuts"; more space above the typed-answer verdict.

**v0.4 (built 2026-12-01):**
- Runs on a server (`npm run deploy`): app and `courses/` copied over rsync, PM2 process, nginx + Let's Encrypt in front. The database, password hash and nightly backups (14 kept) live in a data folder deploys never touch. `.deploy.json` holds the server details and stays out of Git.
- Password sign-in when `TESTED_LOGIN=1`: scrypt hash in `auth.json` (`npm run set-password`, typed on the server), HMAC-signed cookie (180 days with "Remember this device", else 12 hours), 5 wrong guesses per address and 30 overall per 15 minutes, cross-site writes refused.
- `npm run remote -- report|import|set-password|merge-db|export|logs|status` runs commands against the server's database; `npm run backup` pulls a snapshot to `data/backups/server/`.
- Course PDFs stay on the Mac: deploys write `courses/<id>/.sources.json` (fingerprint and page count per source) so the server still spots changed slides and counts pages for the coverage check.
- `npm run merge-db` merges a second copy of the database: study history unioned without duplicates, renumbered in time order, schedule rebuilt by replaying answers.
- Coverage check counts every page or slide a source ref names ("p. 1; p. 18").

**v0.4.1 (2026-12-01), development flow:** `npm run deploy` ships a clean, tested export of `main` (or `--ref <tag>` to roll back) with the working `courses/`, snapshots the server database first (last 5 kept), and stamps `VERSION.json` (shown in the home footer). `npm run dev:live` runs the dev servers on a fresh snapshot of the server's data. Running locally against `data/tester.db` warns that it isn't the real history; the old local copy is retired to `data/backups/`.

**v0.5 (built 2026-12-01):**
- Timed study: session length by questions or by minutes (any session type). A timed session tops itself up 20 questions at a time (`TIMED_CHUNK`), preferring concepts and versions it hasn't shown, and ends when the time is up, after the question already on screen. Countdown and time bar in the session header; "Another session" repeats the same minutes.
- Progress page: every handed-in mock exam for the exam (date, score, change from the previous one, length, time taken from start to hand-in, not-sure count, link to the marked paper), with a score line and the grade goal once there are two.
- The recall bars in the by-lecture table are plain percentages now.
- The memory hook box is as tall as the typed-answer box.
- Roman-numeral questions have a checkbox beside each statement (I, II, III…) to mark the ones you think apply, in sessions and on mock papers (kept with the mock's in-progress answers in the browser; not marked or sent to the server).
- Timed study hides the countdown and its bar by default; "Show timer" brings them back (remembered per browser). "Time's up" always shows when it runs out.
- Marked mock papers open the explanation for every wrong, blank or not-sure question.
- Mock papers use the app's font instead of a Times-style serif.

**v0.6 (built 2026-12-03):**
- Home screen: beside "last session", the first-try score over the last 5 sessions, pooled (every question counts once), so a short session can't swing it.
- Progress page: study time per day as a bar chart (from your first study day, or the last 21 days), grouped into days in your own time zone from per-hour server totals; hover a bar for the exact time.
- Typed answers graded "missed" or "partly" are followed by a page asking you to write what you missed from memory, then showing the key points you didn't tick. Nothing on it is saved or scored.
- Deploy keeps each unit's source fingerprint and page count from the last deploy when the source file isn't on this computer.

**v0.7 (in progress, 2026-12-04):**
- Pause a timed session: the clock stops and the question is hidden; resuming pushes the end time back by the pause (`settings_json.pausedAt` / `pauses`). Paused time isn't study time; ending while paused closes the pause.
- Log study time outside TestEd per exam (`study_log`, migration 6): minutes, day, optional note. Shown on the progress page, merged by `merge-db`, and stacked on the per-day chart as its own series.
- The two-minute break after a session or mock counts as study time (`settings_json.break`, capped at 3 minutes; an early end counts the part taken).
- Mock history shows the share of not-sure answers beside the count, e.g. "5 (8.3%)".
- **Completed exams.** "Mark complete" on the home screen (a prompt once the exam date arrives; a link before it) records the exam in `exam_results` (migration 7) with its grade (a percentage) or "grade pending". A completed exam leaves the home screen's picker and takes no new sessions or mocks; nothing is deleted, and its questions stay in the course, so a later exam (test) that lists the same units reuses them as they are (cumulative tests). Grades can be entered or changed later; each exam has an "include in estimates" toggle. `merge-db` takes the more recently edited record.
- **Snapshot.** Completing an exam freezes what TestEd showed going in (`snapshot_json`): cutoff at the end of the exam date, or the moment it was marked complete if earlier; answers up to the cutoff are replayed into memory cards (`replayInto`, no database writes) to give exam-day recall, plus the last mock, the last-5-sessions average, hours (TestEd / breaks / logged), concept count, and a per-study-day timeline of hours so far and exam-day recall that evening. Concepts shared with earlier exams of the course are "carried over": each earlier exam's hours are spread evenly over its concepts, and the share landing on this exam's concepts is `priorHours`.
- **Estimated effort** (`server/estimate.ts`, shown on the home screen, the progress page with hours a day vs this week's average, and History and Statistics):
  1. Calibration: for graded, included exams, grade − predictor (exam-day recall, last mock, last-5 average). The mean is an offset; the SD (±8 points with one exam, floor 3) is the spread. Recall is used until 2 graded exams, then whichever predictor has the smallest mean absolute gap among those available for every graded exam. A course's own offset counts once it has 2 graded exams, weighted n/(n+2) toward the shared one.
  2. Learning curve: `recall = ceiling × (1 − e^(−hours per concept / pace))`, weighted least squares over every included completed exam's timeline (each exam weighted equally; x includes `priorHours`), by grid search.
  3. Estimate: predicted grade now = predictor + offset; in recall terms, now = predicted grade − recall offset and target = goal − recall offset; hours = (h(target) − h(now)) × concepts, with the range from now ± spread. "On track" when the predicted grade already meets the goal; "unlikely with more hours alone" when the target is at or above the ceiling. Confidence: low (1 graded exam), medium (2), good (3+).
- **History and Statistics** (`#/history`, linked in the header): totals, every completed exam with grade, what TestEd showed going in, hours and hours per concept, the include toggle, and how the estimate works (calibration table and the learning-curve chart).

**v0.8 (built 2026-12-07):**
- Marking an exam complete also takes how many questions it had (pre-filled from `format.questions`) and how many you were unsure of (`exam_results.exam_questions` / `exam_unsure`, migration 8); both are optional, can be entered before the grade, and can be edited later from the pending-grade banner or History and Statistics.
- The snapshot (version 2) keeps your mock answers for the exam before the cutoff, split by sure / unsure (`mockConfidence`; older snapshots work it out from the cutoff). Predicted grade from confidence = (sure questions × mock accuracy when sure + unsure questions × mock accuracy when unsure) ÷ questions, shown while the grade is pending and beside it after.
- History and Statistics: an Unsure column (exam vs mocks) and a Mock accuracy section comparing the confidence-based prediction with the real grade. Shown alongside Estimated effort, not used in it: the estimate learns only from real grades.

**Later, not planned yet:** more question formats, Claude grading typed answers through the API.

### Timeline for PSYCH 257 Test 3 (Dec 7, 2026; 14 days from Nov 23)

For the app to help with Test 3, the order of work is adjusted. Seeding moves earlier, and the formal skill can follow later.

1. **Phase 1** with the Lecture 15 pilot.
2. **Seed L12–L14** right away, using the same validate and import process. This doesn't need the formal skill yet. Start studying daily.
3. **Phase 2:** FSRS and exam-date mode, so reviews fit before Dec 7. Your attempts from step 2 carry over.
4. **Seed L16 (ADHD) with Reading 2** when the lecture is released.
5. The parts of Phase 3 that Test 3 can use: typed recall and export. The report script and formal skill come after Test 3 if time is short.

Mock exams were built early (v0.2): take one the morning of Test 3.

---

## 10. Open questions

Resolved:
- PSYCH 257 materials are linked (D8 pilot).
- Session size is chosen at the start (D9).
- The timer is for mock exams only (D10).
- The project uses git (D11).
- Test 3 is 40 multiple-choice questions on 2026-12-07.
- The ADHD lecture is still coming, and seeding is incremental (D12).
- Notes are dropped, replaced by `emphasis.md` (D13).

- [ ] **PSYCH 253:** add the course folder before it's seeded.
- [ ] The L16 unit number and title are a guess (`L16`, "ADHD and Behaviour Disorders"). Correct them when the lecture is released.
