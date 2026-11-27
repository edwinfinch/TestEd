import { useEffect, useRef, useState } from "react";
import { api, type MyHook } from "./api.ts";

const SCOPE_LABEL = { concept: "Every version of this concept", question: "Just this question" } as const;

/** Your own memory hooks for this question's concept (or this question alone), with an editor. */
export function MyHooks({ courseId, questionId }: { courseId: string; questionId: string }) {
  const [hooks, setHooks] = useState<MyHook[] | null>(null);
  const [editing, setEditing] = useState<{ scope: MyHook["scope"]; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    api.hooks(courseId, questionId).then(setHooks).catch(() => setHooks([]));
  }, [courseId, questionId]);
  useEffect(() => {
    if (editing) ref.current?.focus();
  }, [editing?.scope]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async () => {
    if (!editing) return;
    try {
      setHooks(await api.saveHook({ courseId, questionId, ...editing }));
      setEditing(null);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  if (!hooks) return null;
  const has = (s: MyHook["scope"]) => hooks.some((h) => h.scope === s);

  return (
    <div className="fb-block my-hooks">
      {hooks.map((h) =>
        editing?.scope === h.scope ? null : (
          <div key={h.id} className="my-hook">
            <h3>
              Your memory hook <span className="muted small">· {h.scope === "concept" ? "this concept" : "this question"}</span>
            </h3>
            <p className="typed">{h.text}</p>
            <button className="linkish small" onClick={() => setEditing({ scope: h.scope, text: h.text })}>
              Edit
            </button>
          </div>
        ),
      )}
      {editing ? (
        <div className="hook-editor">
          <h3>Your memory hook</h3>
          <textarea
            ref={ref}
            className="recall-input hook-input"
            rows={3}
            placeholder="A cue, image, rhyme or link to something you already know…"
            value={editing.text}
            onChange={(e) => setEditing({ ...editing, text: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                save();
              } else if (e.key === "Escape") setEditing(null);
            }}
          />
          <div className="hook-row">
            {(["concept", "question"] as const).map((s) => (
              <label key={s} className="small">
                <input
                  type="radio"
                  name={`hook-scope-${questionId}`}
                  checked={editing.scope === s}
                  onChange={() => setEditing({ scope: s, text: hooks.find((h) => h.scope === s)?.text ?? editing.text })}
                />{" "}
                {SCOPE_LABEL[s]}
              </label>
            ))}
            <span className="push-right" />
            <button className="linkish small" onClick={() => setEditing(null)}>
              Cancel
            </button>
            <button className="chip" onClick={save}>
              {editing.text.trim() ? "Save" : "Delete"} <kbd>⌘↵</kbd>
            </button>
          </div>
          {error && <p className="error small">{error}</p>}
        </div>
      ) : (
        !(has("concept") && has("question")) && (
          <button className="linkish small" onClick={() => setEditing({ scope: has("concept") ? "question" : "concept", text: "" })}>
            ✎ Write {hooks.length ? "another" : "your own"} memory hook
          </button>
        )
      )}
    </div>
  );
}
