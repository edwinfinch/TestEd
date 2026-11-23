import { useEffect, useState } from "react";
import { Home } from "./Home.tsx";
import { Session } from "./Session.tsx";
import { SummaryView } from "./Summary.tsx";

// Routes live in the URL hash so a refresh resumes where you were:
//   #/                home
//   #/session/12          answering session 12
//   #/session/12/review   session 12, looking back at the last answered question
//   #/summary/12          results for session 12
type Route = { view: "home" } | { view: "session"; id: number; review: boolean } | { view: "summary"; id: number };

function parse(hash: string): Route {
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
      </header>
      <main>
        {route.view === "home" && <Home />}
        {route.view === "session" && <Session key={`${route.id}-${route.review}`} sessionId={route.id} startInReview={route.review} />}
        {route.view === "summary" && <SummaryView key={route.id} sessionId={route.id} />}
      </main>
    </div>
  );
}
