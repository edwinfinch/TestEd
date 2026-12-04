import { useEffect, useRef, useState } from "react";
import { api } from "./api.ts";

// A quiet two-minute break between finishing and seeing your results. Resting without new input
// right after studying helps what you just practised consolidate, so the results wait behind it.

const BREAK_MS = 2 * 60_000;

// A session that just finished leaves this flag for the results page, so the offer shows once,
// right after you finish, and not when you open old results later.
const offerKey = (id: number) => `tested.break.${id}`;
export function offerBreak(sessionId: number) {
  try {
    sessionStorage.setItem(offerKey(sessionId), "1");
  } catch {
    /* storage can be unavailable */
  }
}
export function breakOffered(sessionId: number): boolean {
  try {
    return sessionStorage.getItem(offerKey(sessionId)) === "1";
  } catch {
    return false;
  }
}
export function clearBreakOffer(sessionId: number) {
  try {
    sessionStorage.removeItem(offerKey(sessionId));
  } catch {
    /* ignore */
  }
}

/**
 * One strike of a singing bowl, synthesised: a few inharmonic partials (bowl modes are roughly
 * 1 : 2.7 : 5.2 : 8.5), each a slightly detuned pair so it slowly beats, with long decays and a soft
 * mallet tap. Scheduled on the audio clock, so it rings on time even if the tab is in the background.
 */
function scheduleBell(ctx: AudioContext, at: number) {
  const out = ctx.createGain();
  out.gain.value = 0.32;
  out.connect(ctx.destination);
  const f0 = 262;
  const partials: [ratio: number, amp: number, decay: number][] = [
    [1, 1, 18],
    [2.71, 0.55, 11],
    [5.18, 0.22, 6],
    [8.47, 0.09, 3.5],
  ];
  for (const [ratio, amp, decay] of partials) {
    for (const beat of [-0.45, 0.45]) {
      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.value = f0 * ratio + beat * ratio;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, at);
      g.gain.exponentialRampToValueAtTime(amp / 2, at + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, at + decay);
      osc.connect(g).connect(out);
      osc.start(at);
      osc.stop(at + decay + 0.05);
    }
  }
  // The mallet: a very short, muffled noise burst.
  const len = Math.floor(ctx.sampleRate * 0.05);
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / len) ** 3;
  const tap = ctx.createBufferSource();
  tap.buffer = buf;
  const lp = ctx.createBiquadFilter();
  lp.type = "lowpass";
  lp.frequency.value = 900;
  const tg = ctx.createGain();
  tg.gain.value = 0.25;
  tap.connect(lp).connect(tg).connect(out);
  tap.start(at);
}

const clock = (ms: number) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/**
 * Shown in place of the results right after a session or mock exam: offers the break, runs the
 * countdown, rings the bell at the end, then hands over to the results (onDone).
 */
export function BreakGate({ sessionId, what, onDone }: { sessionId: number; what: "session" | "mock exam"; onDone: () => void }) {
  const [phase, setPhase] = useState<"offer" | "break" | "over">("offer");
  const [endsAt, setEndsAt] = useState(0);
  const [nowMs, setNowMs] = useState(Date.now());
  const audio = useRef<AudioContext | null>(null);
  // The break counts as study time: record how long it lasted, once, when it ends.
  const recorded = useRef(false);
  const record = (ms: number) => {
    if (recorded.current || ms < 1000) return;
    recorded.current = true;
    api.recordBreak(sessionId, ms).catch(() => {});
  };
  useEffect(() => {
    if (phase === "over") record(BREAK_MS);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);
  const primary = useRef<HTMLButtonElement>(null);

  useEffect(() => primary.current?.focus({ preventScroll: true }), [phase]);
  useEffect(() => () => void audio.current?.close().catch(() => {}), []);
  useEffect(() => {
    if (phase !== "break") return;
    const t = window.setInterval(() => {
      const n = Date.now();
      setNowMs(n);
      if (n >= endsAt) setPhase("over");
    }, 250);
    return () => window.clearInterval(t);
  }, [phase, endsAt]);

  const start = () => {
    // The audio context has to start from this click, or the browser won't let it play later.
    try {
      const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new Ctx();
      void ctx.resume();
      scheduleBell(ctx, ctx.currentTime + BREAK_MS / 1000);
      audio.current = ctx;
    } catch {
      /* no audio: the countdown still works */
    }
    setEndsAt(Date.now() + BREAK_MS);
    setNowMs(Date.now());
    setPhase("break");
  };

  const finish = () => {
    // Ending early stops the bell; after it has rung, let it fade out on its own.
    if (phase === "break") {
      void audio.current?.close().catch(() => {});
      record(BREAK_MS - Math.max(0, endsAt - Date.now())); // ended early: the part you took
    }
    onDone();
  };

  return (
    <div className="page break-page">
      {phase === "offer" && (
        <div className="break-card">
          <h1>{what === "session" ? "Session done" : "Paper handed in"}</h1>
          <p>
            Take a two-minute break before you look at your results? Resting quietly right after studying, without taking in anything new, helps
            what you just practised stick.
          </p>
          <div className="break-actions">
            <button ref={primary} className="primary big" onClick={start}>
              Take a 2-minute break
            </button>
            <button className="linkish" onClick={finish}>
              Skip to results
            </button>
          </div>
        </div>
      )}
      {phase === "break" && (
        <div className="break-card resting" aria-live="off">
          <div className="break-clock" role="timer" aria-label={`${clock(endsAt - nowMs)} left`}>
            {clock(endsAt - nowMs)}
          </div>
          <p className="muted">Close your eyes. Breathe slowly, with long out-breaths, and let your mind rest. A bell will ring when it's time.</p>
          <button className="linkish small" onClick={finish}>
            End break early
          </button>
        </div>
      )}
      {phase === "over" && (
        <div className="break-card">
          <h1>Break's over</h1>
          <div className="break-actions">
            <button ref={primary} className="primary big" onClick={finish}>
              Show results
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
