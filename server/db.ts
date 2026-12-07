// SQLite via Node's built-in node:sqlite (no native build step).
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { clock } from "./clock.ts";

export type DB = DatabaseSync;

export const ROOT = path.resolve(import.meta.dirname, "..");
export const COURSES_DIR = process.env.TESTER_COURSES ? path.resolve(process.env.TESTER_COURSES) : path.join(ROOT, "courses");
// On a server, TESTER_DB points at a data folder outside the app folder, so deploys never touch it.
export const DEFAULT_DB_PATH = process.env.TESTER_DB ? path.resolve(process.env.TESTER_DB) : path.join(ROOT, "data", "tester.db");

// Append-only list of migrations. Never edit one that has shipped; add a new one.
const MIGRATIONS: string[] = [
  `
  CREATE TABLE courses (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, materials_path TEXT,
    config_json TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE units (
    course_id TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, number REAL,
    title TEXT NOT NULL, source TEXT, status TEXT NOT NULL,
    PRIMARY KEY (course_id, id)
  );
  CREATE TABLE exams (
    course_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, date TEXT NOT NULL,
    units_json TEXT NOT NULL, content_mix_json TEXT NOT NULL, supporting_json TEXT NOT NULL,
    unit_weights_json TEXT NOT NULL, format_json TEXT,
    PRIMARY KEY (course_id, id)
  );
  CREATE TABLE concepts (
    course_id TEXT NOT NULL, id TEXT NOT NULL, unit_id TEXT NOT NULL, name TEXT NOT NULL,
    summary TEXT, related_json TEXT NOT NULL, status TEXT NOT NULL, batch TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY (course_id, id)
  );
  CREATE TABLE questions (
    course_id TEXT NOT NULL, id TEXT NOT NULL, concept_id TEXT NOT NULL, format TEXT NOT NULL,
    angle TEXT, payload_json TEXT NOT NULL, primary_unit_id TEXT NOT NULL, sources_json TEXT NOT NULL,
    content_hash TEXT NOT NULL, batch TEXT NOT NULL,
    status TEXT NOT NULL,            -- active | flagged | retired
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY (course_id, id)
  );
  CREATE TABLE seedings (
    id INTEGER PRIMARY KEY, course_id TEXT NOT NULL, unit_id TEXT NOT NULL, batch TEXT NOT NULL,
    source_hash TEXT, coverage TEXT, seeded_at TEXT NOT NULL,
    UNIQUE (course_id, unit_id, batch)
  );
  CREATE TABLE sessions (
    id INTEGER PRIMARY KEY, course_id TEXT NOT NULL, exam_id TEXT NOT NULL, kind TEXT NOT NULL,
    size INTEGER NOT NULL, settings_json TEXT NOT NULL,
    queue_json TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL, ended_at TEXT
  );
  CREATE TABLE attempts (
    id INTEGER PRIMARY KEY, session_id INTEGER NOT NULL, course_id TEXT NOT NULL,
    question_id TEXT NOT NULL, concept_id TEXT NOT NULL, format TEXT NOT NULL,
    is_retest INTEGER NOT NULL DEFAULT 0,
    presented_json TEXT NOT NULL, response_json TEXT NOT NULL,
    correct INTEGER, self_grade TEXT, confidence TEXT, rating TEXT,
    response_ms INTEGER, answered_at TEXT NOT NULL
  );
  CREATE INDEX attempts_by_concept ON attempts (course_id, concept_id, answered_at);
  CREATE INDEX attempts_by_session ON attempts (session_id);
  CREATE TABLE flags (
    id INTEGER PRIMARY KEY, course_id TEXT NOT NULL, question_id TEXT NOT NULL, attempt_id INTEGER,
    reason TEXT NOT NULL, note TEXT, created_at TEXT NOT NULL, resolved_at TEXT
  );
  CREATE TABLE imports (
    course_id TEXT NOT NULL, batch TEXT NOT NULL, file TEXT NOT NULL,
    question_count INTEGER NOT NULL, imported_at TEXT NOT NULL,
    PRIMARY KEY (course_id, batch)
  );
  `,
  // Phase 2: one FSRS memory card per concept. card_json is the full ts-fsrs card; the other
  // columns copy what queries need. Everything here can be rebuilt by replaying attempts.
  `
  CREATE TABLE review_state (
    course_id TEXT NOT NULL, concept_id TEXT NOT NULL,
    card_json TEXT NOT NULL, due TEXT NOT NULL, stability REAL NOT NULL, difficulty REAL NOT NULL,
    state INTEGER NOT NULL, reps INTEGER NOT NULL, lapses INTEGER NOT NULL, last_review TEXT,
    priority_boost INTEGER NOT NULL DEFAULT 0,  -- set by a confident miss, cleared by a confident hit
    PRIMARY KEY (course_id, concept_id)
  );
  CREATE INDEX review_state_due ON review_state (course_id, due);
  `,
  // Phase 3: why an attempt happened. NULL = scheduled question; 'elaboration' = typed prompt added after a miss/unsure.
  `
  ALTER TABLE attempts ADD COLUMN purpose TEXT;
  `,
  // v0.2: what each seeding pass listed (sections) and skipped on purpose, for the coverage check;
  // your own memory hooks, for a whole concept (question_id NULL) or one question.
  `
  ALTER TABLE seedings ADD COLUMN detail_json TEXT;
  CREATE TABLE my_hooks (
    id INTEGER PRIMARY KEY, course_id TEXT NOT NULL, concept_id TEXT NOT NULL, question_id TEXT,
    text TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX my_hooks_scope ON my_hooks (course_id, concept_id, IFNULL(question_id, ''));
  `,
  // v0.3: the grade you're aiming for on each exam (a fraction, 0–1).
  `
  CREATE TABLE exam_goals (
    course_id TEXT NOT NULL, exam_id TEXT NOT NULL, goal REAL NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY (course_id, exam_id)
  );
  `,
  // v0.7: study time spent outside TestEd (reviewing slides, re-reading chapters…), logged by hand.
  `
  CREATE TABLE study_log (
    id INTEGER PRIMARY KEY, course_id TEXT NOT NULL, exam_id TEXT NOT NULL,
    at TEXT NOT NULL, minutes INTEGER NOT NULL, note TEXT, created_at TEXT NOT NULL
  );
  CREATE INDEX study_log_by_exam ON study_log (course_id, exam_id, at);
  `,
  // v0.7: exams (tests) you've sat. Marking one complete closes only that exam; its questions stay in
  // the course for later exams that cover the same units. snapshot_json freezes what TestEd showed
  // going into it, for the Estimated effort model. grade is a fraction (0–1), NULL while pending.
  `
  CREATE TABLE exam_results (
    course_id TEXT NOT NULL, exam_id TEXT NOT NULL, completed_at TEXT NOT NULL,
    grade REAL, graded_at TEXT, include_in_estimates INTEGER NOT NULL DEFAULT 1,
    snapshot_json TEXT NOT NULL, snapshot_version INTEGER NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY (course_id, exam_id)
  );
  `,
  // v0.8: how many questions the real exam had and how many you were unsure of, known before the grade.
  `
  ALTER TABLE exam_results ADD COLUMN exam_questions INTEGER;
  ALTER TABLE exam_results ADD COLUMN exam_unsure INTEGER;
  `,
];

export function openDb(file = DEFAULT_DB_PATH): DB {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  for (let v = version; v < MIGRATIONS.length; v++) {
    transaction(db, () => {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    });
  }
  return db;
}

export function transaction<T>(db: DB, fn: () => T): T {
  db.exec("BEGIN");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export const now = () => clock().toISOString();
