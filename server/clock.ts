// One place to ask "what time is it?", so tests and demos can simulate days passing.
//   TESTED_NOW=2026-12-01T09:00  → the server starts as if it were that moment, and time runs on from there.
let offsetMs = 0;
if (process.env.TESTED_NOW) {
  const t = new Date(process.env.TESTED_NOW).getTime();
  if (!Number.isNaN(t)) offsetMs = t - Date.now();
}

export function clock(): Date {
  return new Date(Date.now() + offsetMs);
}

/** For tests: pin the clock to a moment (or pass null to return to real time). */
export function setClock(at: Date | string | null) {
  offsetMs = at == null ? 0 : new Date(at).getTime() - Date.now();
}

export function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

export function addDays(d: Date, n: number): Date {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
}

/** Local midnight at the start of an exam date written as YYYY-MM-DD. */
export function examDay(date: string): Date {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(y, m - 1, d);
}
