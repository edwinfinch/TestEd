import { useEffect, useState } from "react";
import { Home } from "./Home.tsx";
import { MockExam } from "./Mock.tsx";
import { ProgressView } from "./Progress.tsx";
import { Session } from "./Session.tsx";
import { SummaryView } from "./Summary.tsx";

// Routes live in the URL hash so a refresh resumes where you were:
//   #/                home
//   #/session/12          answering session 12
//   #/session/12/review   session 12, looking back at the last answered question
//   #/summary/12          results for session 12
//   #/progress/c/e        progress for exam e of course c
//   #/mock/12             mock exam 12 (paper, then marked results)
type Route =
  | { view: "home" }
  | { view: "session"; id: number; review: boolean }
  | { view: "summary"; id: number }
  | { view: "progress"; course: string; exam: string }
  | { view: "mock"; id: number };

function parse(hash: string): Route {
  const p = hash.match(/^#\/progress\/([^/]+)\/([^/]+)/);
  if (p) return { view: "progress", course: decodeURIComponent(p[1]), exam: decodeURIComponent(p[2]) };
  const mk = hash.match(/^#\/mock\/(\d+)/);
  if (mk) return { view: "mock", id: Number(mk[1]) };
  const m = hash.match(/^#\/(session|summary)\/(\d+)(\/review)?/);
  if (!m) return { view: "home" };
  return m[1] === "session" ? { view: "session", id: Number(m[2]), review: !!m[3] } : { view: "summary", id: Number(m[2]) };
}

export function go(path: string) {
  window.location.hash = path;
}

export function App() {
  const [route, setRoute] = useState<Route>(() => parse(window.location.hash));
  useEffect(() => {
    const on = () => setRoute(parse(window.location.hash));
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);

  return (
    <div className="shell">
      <header className="topbar">
        <a className="brand" href="#/">
          <span className="brand-mark" aria-hidden>✓</span>
          <span>
            Test<span className="brand-ed">Ed</span>
          </span>
        </a>
        {!["localhost", "127.0.0.1"].includes(window.location.hostname) && (
          <a className="signout small muted" href="/logout">
            Sign out
          </a>
        )}
      </header>
      <main>
        {route.view === "home" && <Home />}
        {route.view === "session" && <Session key={`${route.id}-${route.review}`} sessionId={route.id} startInReview={route.review} />}
        {route.view === "summary" && <SummaryView key={route.id} sessionId={route.id} />}
        {route.view === "mock" && <MockExam key={route.id} sessionId={route.id} />}
        {route.view === "progress" && <ProgressView key={`${route.course}/${route.exam}`} courseId={route.course} examId={route.exam} />}
      </main>
    </div>
  );
}
