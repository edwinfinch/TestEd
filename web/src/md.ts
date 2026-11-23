// Renders the small Markdown subset used in question text: **bold**, *italic*, line breaks.
// Everything is HTML-escaped first, so question files can't inject markup.
const escape = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function md(s: string): { __html: string } {
  const html = escape(s)
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*(?!\s)(.+?)\*(?!\*)/g, "$1<em>$2</em>")
    .replace(/\n/g, "<br/>");
  return { __html: html };
}
