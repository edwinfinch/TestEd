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

After a session or mock exam, TestEd offers a two-minute break (a countdown and a bell) before showing your results; the break counts as study time. Timed sessions can be paused. Time spent studying outside TestEd (slides, textbook) can be logged on the progress page.

The progress page's **Coverage** section shows which slides, pages or sections have questions, and lists the gaps to skim yourself or ask Claude to cover.

## Completed exams and Estimated effort

When an exam (test) is over, **Mark it complete** on the home screen, with your grade or with the grade pending until it's released. You can also enter how many questions it had and how many you were unsure of: with your mock exams' accuracy when sure and when unsure, that gives a predicted grade while the real one is pending, and History and Statistics later compares it with your real grade. It moves to **History and Statistics** (in the header) and takes no more sessions; nothing is deleted, and its questions stay available to any later test that covers the same lectures. Once you have a graded exam, every upcoming exam with a grade goal shows its **Estimated effort**: about how many more hours of study the goal needs, with a likely range and how confident it is. It learns from your completed exams: how your grades compared with what TestEd showed going in, and how your readiness grew with hours studied. History and Statistics shows the details, and lets you leave out an exam you mostly prepared for outside TestEd.

## Spaced review

Each concept has an FSRS memory card. Daily review asks what's due, then new concepts, then whatever is at risk before the exam. The progress page (**View progress** on the home screen) shows predicted exam-day recall per lecture.

To try the schedule on a different day without waiting:

```bash
TESTED_NOW=2026-12-01T09:00 npm start
```

## Studying on two computers

Your study history lives in `data/tester.db`. If you studied on two computers without syncing, copy the other computer's `data/tester.db` (and `tester.db-wal` if there is one) over, quit the app, and run:

```
npm run merge-db -- <path to the other tester.db> --dry-run   # see what would change
npm run merge-db -- <path to the other tester.db>
```

Sessions, answers, flags, memory hooks, grade goals, logged study time and completed exams from both copies are combined without duplicates, and the review schedule is rebuilt from all answers in time order. This copy is backed up to `data/backups/` first, and merging the same file twice changes nothing. Course content comes from this computer's `courses/` files. Afterwards, copy the merged `data/tester.db` and `courses/` back to the other computer before studying there again.

## Running on a server

TestEd can run on a small Linux server (Node 24 with PM2, behind nginx) so every computer and phone uses one copy of your study history. On the server it requires a password. Course PDFs stay on your Mac; deploys send the question banks plus each source's fingerprint and page count.

Put the server details in `.deploy.json` (kept out of Git):

```json
{ "host": "user@server", "port": 22, "identity": "~/.ssh/key", "dir": "/var/www/practice",
  "dataDir": "/home/user/practice-data", "nodeBin": "/home/user/.nvm/versions/node/v24.x/bin",
  "appPort": 4317, "url": "https://practice.example.com" }
```

```bash
npm run deploy -- --upload-db     # first time: app, courses and this Mac's database
npm run remote -- set-password    # choose the sign-in password (typed on the server)
npm run deploy                    # ship main's code and your current courses/
npm run deploy -- --ref v0.4.0    # roll back to an earlier tag
npm run remote -- report psych-257
npm run remote -- logs
npm run backup                    # copy a snapshot of the server's database to data/backups/server/
```

A deploy always ships a clean export of `main`, type-checked and tested first, so branches and uncommitted edits never go live; question banks come from your `courses/` folder, so seeding can be deployed from any branch. Each deploy snapshots the server's database first (`backups/predeploy-*.db`, last 5 kept), and the home screen footer shows which version is running.

The database, password hash and nightly backups (14 kept) live in `dataDir`, which deploys never touch. `deploy/nginx-site.conf` is the nginx site; install it once with sudo and run `certbot --nginx -d <domain>` for HTTPS. To fold in history from another copy of the database: `npm run remote -- merge-db <file>`.

## Development

Each new version: a branch → `npm run dev:live` to try it → tests → merge into `main` and tag → `npm run deploy`.

```bash
npm run dev:live   # fresh snapshot of the server's data, then the dev servers on a scratch copy of it
npm run dev        # API on :4317 with reload, UI on :5173 with hot reload (data/tester.db)
npm test           # core tests
npm run typecheck
```

When the app is deployed, `data/tester.db` on your Mac is not your study history; `npm start` and `npm run dev` say so. Nothing done under `dev:live` reaches the server.
