# TestEd

A local practice-testing app: a question bank that keeps growing, short feedback after each question, confidence ratings, and missed concepts that come back later in the session. See [PLAN.md](PLAN.md) for the full design.

## Run it

```bash
npm install      # first time only
npm start        # builds the UI and serves it at http://localhost:4317
```

Course files under `courses/` are loaded each time the server starts. After adding or changing question files, click **Reload question bank** on the home screen, or restart the server.

## Question bank

```bash
npm run validate -- psych-257   # check a course's files (schema, references, quality warnings)
npm run import -- psych-257     # load into data/tester.db without starting the server
npm run report -- psych-257     # bank + study report for planning a top-up (--exam, --unit, --since)
npm run export -- 12            # typed answers from session 12 as Markdown (no number: latest)
```

To add a lecture, top up, or fix flagged questions, ask Claude in this folder; the `tested-question-bank` skill in `.claude/skills/` describes how.

- `courses/<id>/course.json`: units (lectures, readings, …), exams, and each exam's `contentMix` and `supporting` settings
- `courses/<id>/questions/*.json`: question batches written by Claude
- `data/tester.db`: your study history

`courses/`, `data/` and `exports/` are not tracked in Git (the question banks are written from course materials), so back them up another way.

## Mock exams and coverage

**Mock exam** on the home screen gives a paper of any length (50 at first; after that, whatever you chose last time for that exam) in the exam's content mix, on one page, marked when you hand it in. An unfinished one can be resumed or discarded. Set a **grade goal** per exam to see your latest mock score against it. The marked paper keeps your cross-outs and highlights the answers you weren't sure of; a summary with links to wrong and not-sure questions follows you down the page.

After a session or mock exam, TestEd offers a two-minute break (a countdown and a bell) before showing your results.

The progress page's **Coverage** section shows which slides, pages or sections have questions, and lists the gaps to skim yourself or ask Claude to cover.

## Spaced review

Each concept has an FSRS memory card. Daily review asks what's due, then new concepts, then whatever is at risk before the exam. The progress page (**View progress** on the home screen) shows predicted exam-day recall per lecture.

To try the schedule on a different day without waiting:

```bash
TESTED_NOW=2026-12-01T09:00 npm start
```

## Development

```bash
npm run dev        # API on :4317 with reload, UI on :5173 with hot reload
npm test           # core tests
npm run typecheck
```
