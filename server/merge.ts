// Merge another copy of the database (e.g. from a second computer) into this one, so study history
// from both ends up in one place. Course content comes from the course files, so this side's
// questions win; the other side only adds content this side lacks. Study history (sessions,
// answers, flags, your memory hooks, goals, completed exams) is unioned without duplicates, renumbered in time
// order, and the spaced-repetition schedule is rebuilt from the combined answers.
// Merging the same file twice changes nothing the second time.
import { transaction, type DB } from "./db.ts";
import { rebuildReviewState } from "./scheduler.ts";

type Row = Record<string, any>;

export interface MergeResult {
  sessionsAdded: number;
  sessionsShared: number;
  attemptsAdded: number;
  flagsAdded: number;
  hooksAdded: number;
  hooksUpdated: number;
  goalsUpdated: number;
  studyLogged: number;
  resultsUpdated: number;
  contentAdded: Record<string, number>;
  orphanAttempts: number; // answers to questions neither side has (kept, but they can't be scheduled)
  reviewsReplayed: Record<string, number>;
}

const CONTENT_TABLES = ["courses", "units", "exams", "concepts", "questions", "imports"] as const;

const sessionKey = (s: Row) => `${s.course_id}|${s.exam_id}|${s.kind}|${s.started_at}`;
const attemptKey = (a: Row) => `${a.course_id}|${a.question_id}|${a.answered_at}|${a.is_retest}|${a.purpose ?? ""}`;
const flagKey = (f: Row) => `${f.course_id}|${f.question_id}|${f.reason}|${f.created_at}`;

function columns(db: DB, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
}

function insertRow(db: DB, table: string, row: Row, cols: string[], verb = "INSERT") {
  return db.prepare(`${verb} INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => row[c] ?? null));
}

/** Merge `other` into `db`. Both must already be migrated (openDb does that). */
export function mergeDatabases(db: DB, other: DB, opts: { dryRun?: boolean } = {}): MergeResult {
  const result: MergeResult = {
    sessionsAdded: 0, sessionsShared: 0, attemptsAdded: 0, flagsAdded: 0, hooksAdded: 0, hooksUpdated: 0,
    goalsUpdated: 0, studyLogged: 0, resultsUpdated: 0, contentAdded: {}, orphanAttempts: 0, reviewsReplayed: {},
  };

  const run = () => {
    // 1. Content this side doesn't have (normally none: this side has the newer course files).
    for (const t of CONTENT_TABLES) {
      const cols = columns(db, t);
      let n = 0;
      for (const r of other.prepare(`SELECT * FROM ${t}`).all() as Row[]) n += Number(insertRow(db, t, r, cols, "INSERT OR IGNORE").changes);
      if (n) result.contentAdded[t] = n;
    }
    {
      const cols = columns(db, "seedings").filter((c) => c !== "id");
      let n = 0;
      for (const r of other.prepare("SELECT * FROM seedings").all() as Row[]) n += Number(insertRow(db, "seedings", r, cols, "INSERT OR IGNORE").changes);
      if (n) result.contentAdded.seedings = n;
    }

    // 2. Sessions: the same session on both sides (from before the copies split) is matched by when
    // it started; if it carried on differently on each side, the further-along copy wins.
    const mine = db.prepare("SELECT * FROM sessions").all() as Row[];
    const theirs = other.prepare("SELECT * FROM sessions").all() as Row[];
    const mineAttempts = db.prepare("SELECT * FROM attempts").all() as Row[];
    const theirAttempts = other.prepare("SELECT * FROM attempts").all() as Row[];
    const mineFlags = db.prepare("SELECT * FROM flags").all() as Row[];
    const theirFlags = other.prepare("SELECT * FROM flags").all() as Row[];

    const byKey = new Map<string, { row: Row; mineId?: number; theirId?: number }>();
    for (const s of mine) byKey.set(sessionKey(s), { row: s, mineId: s.id });
    for (const s of theirs) {
      const k = sessionKey(s);
      const hit = byKey.get(k);
      if (!hit) {
        byKey.set(k, { row: s, theirId: s.id });
        result.sessionsAdded++;
        continue;
      }
      hit.theirId = s.id;
      result.sessionsShared++;
      const further = (x: Row) => [x.ended_at ? 1 : 0, x.position] as const;
      const [ae, ap] = further(hit.row), [be, bp] = further(s);
      if (be > ae || (be === ae && bp > ap)) hit.row = { ...s };
    }

    // Renumber sessions in the order they started, so id order stays time order.
    const sessions = [...byKey.values()].sort((a, b) => a.row.started_at.localeCompare(b.row.started_at) || (a.mineId ?? 1e12) - (b.mineId ?? 1e12));
    const mineSession = new Map<number, number>();
    const theirSession = new Map<number, number>();
    const sessionOrder = new Map<number, number>();
    sessions.forEach((s, i) => {
      const id = i + 1;
      if (s.mineId != null) mineSession.set(s.mineId, id);
      if (s.theirId != null) theirSession.set(s.theirId, id);
      sessionOrder.set(id, i);
      s.row = { ...s.row, id };
    });

    // 3. Answers: union, de-duplicated, renumbered in time order (the schedule replays them by id).
    const attempts = new Map<string, { row: Row; mineId?: number; theirId?: number }>();
    for (const a of mineAttempts) {
      const row = { ...a, session_id: mineSession.get(a.session_id) ?? a.session_id };
      attempts.set(attemptKey(row) + `|${row.session_id}`, { row, mineId: a.id });
    }
    for (const a of theirAttempts) {
      const row = { ...a, session_id: theirSession.get(a.session_id) ?? a.session_id };
      const k = attemptKey(row) + `|${row.session_id}`;
      const hit = attempts.get(k);
      if (hit) hit.theirId = a.id;
      else {
        attempts.set(k, { row, theirId: a.id });
        result.attemptsAdded++;
      }
    }
    const ordered = [...attempts.values()].sort(
      (a, b) =>
        a.row.answered_at.localeCompare(b.row.answered_at) ||
        (sessionOrder.get(a.row.session_id) ?? 0) - (sessionOrder.get(b.row.session_id) ?? 0) ||
        (a.mineId ?? a.theirId ?? 0) - (b.mineId ?? b.theirId ?? 0),
    );
    const mineAttempt = new Map<number, number>();
    const theirAttempt = new Map<number, number>();
    ordered.forEach((a, i) => {
      const id = i + 1;
      if (a.mineId != null) mineAttempt.set(a.mineId, id);
      if (a.theirId != null) theirAttempt.set(a.theirId, id);
      a.row = { ...a.row, id };
    });

    // 4. Flags: union; an open "wrong answer key" or "ambiguous" flag holds its question back, as in the app.
    const flags = new Map<string, Row>();
    for (const f of mineFlags) flags.set(flagKey(f), { ...f, attempt_id: f.attempt_id == null ? null : (mineAttempt.get(f.attempt_id) ?? null) });
    for (const f of theirFlags) {
      const k = flagKey(f);
      const hit = flags.get(k);
      if (hit) {
        hit.resolved_at ??= f.resolved_at;
        continue;
      }
      flags.set(k, { ...f, attempt_id: f.attempt_id == null ? null : (theirAttempt.get(f.attempt_id) ?? null) });
      result.flagsAdded++;
    }

    // Write sessions, attempts and flags back.
    db.exec("DELETE FROM flags; DELETE FROM attempts; DELETE FROM sessions;");
    const sCols = columns(db, "sessions");
    for (const s of sessions) insertRow(db, "sessions", s.row, sCols);
    const aCols = columns(db, "attempts");
    for (const a of ordered) insertRow(db, "attempts", a.row, aCols);
    const fCols = columns(db, "flags").filter((c) => c !== "id");
    for (const f of [...flags.values()].sort((a, b) => a.created_at.localeCompare(b.created_at))) {
      insertRow(db, "flags", f, fCols);
      if (!f.resolved_at && (f.reason === "wrong_key" || f.reason === "ambiguous"))
        db.prepare("UPDATE questions SET status = 'flagged' WHERE course_id = ? AND id = ? AND status = 'active'").run(f.course_id, f.question_id);
    }

    result.orphanAttempts = Number(
      (db.prepare("SELECT COUNT(*) AS n FROM attempts a WHERE NOT EXISTS (SELECT 1 FROM questions q WHERE q.course_id = a.course_id AND q.id = a.question_id)").get() as { n: number }).n,
    );

    // 5. Your memory hooks and goals: the more recently edited one wins.
    const hCols = columns(db, "my_hooks").filter((c) => c !== "id");
    for (const h of other.prepare("SELECT * FROM my_hooks").all() as Row[]) {
      const cur = db
        .prepare("SELECT id, updated_at FROM my_hooks WHERE course_id = ? AND concept_id = ? AND IFNULL(question_id, '') = IFNULL(?, '')")
        .get(h.course_id, h.concept_id, h.question_id ?? null) as Row | undefined;
      if (!cur) {
        insertRow(db, "my_hooks", h, hCols);
        result.hooksAdded++;
      } else if (h.updated_at > cur.updated_at) {
        db.prepare("UPDATE my_hooks SET text = ?, updated_at = ? WHERE id = ?").run(h.text, h.updated_at, cur.id);
        result.hooksUpdated++;
      }
    }
    for (const g of other.prepare("SELECT * FROM exam_goals").all() as Row[]) {
      const cur = db.prepare("SELECT updated_at FROM exam_goals WHERE course_id = ? AND exam_id = ?").get(g.course_id, g.exam_id) as Row | undefined;
      if (!cur || g.updated_at > cur.updated_at) {
        insertRow(db, "exam_goals", g, columns(db, "exam_goals"), "INSERT OR REPLACE");
        result.goalsUpdated++;
      }
    }

    // Study time you logged by hand: added unless the same entry is already here.
    for (const l of other.prepare("SELECT * FROM study_log").all() as Row[]) {
      const dup = db.prepare("SELECT 1 FROM study_log WHERE course_id = ? AND exam_id = ? AND at = ? AND created_at = ?").get(l.course_id, l.exam_id, l.at, l.created_at);
      if (!dup) {
        insertRow(db, "study_log", l, columns(db, "study_log").filter((c) => c !== "id"));
        result.studyLogged++;
      }
    }

    // Completed exams (grade, include toggle): the more recently edited one wins.
    for (const r of other.prepare("SELECT * FROM exam_results").all() as Row[]) {
      const cur = db.prepare("SELECT updated_at FROM exam_results WHERE course_id = ? AND exam_id = ?").get(r.course_id, r.exam_id) as Row | undefined;
      if (!cur || r.updated_at > cur.updated_at) {
        insertRow(db, "exam_results", r, columns(db, "exam_results"), "INSERT OR REPLACE");
        result.resultsUpdated++;
      }
    }

    // 6. Rebuild every schedule from the combined answers, in time order.
    const courses = db.prepare("SELECT DISTINCT course_id AS id FROM attempts").all() as { id: string }[];
    for (const c of courses) result.reviewsReplayed[c.id] = rebuildReviewState(db, c.id);

    if (opts.dryRun) throw new DryRun();
  };

  try {
    transaction(db, run);
  } catch (e) {
    if (!(e instanceof DryRun)) throw e;
  }
  return result;
}

class DryRun extends Error {}
