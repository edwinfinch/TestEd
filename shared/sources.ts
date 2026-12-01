// When TestEd runs on a server, the lecture PDFs and readings stay on your Mac. Deploying writes
// courses/<id>/.sources.json with each unit's source fingerprint and page count, so the server
// can still spot changed slides and count pages for the coverage check without the files.
import fs from "node:fs";
import path from "node:path";

export const MANIFEST_FILE = ".sources.json";

export interface SourceInfo {
  sha: string;
  pages: number | null;
}

export function readManifest(courseDir: string): Record<string, SourceInfo> {
  try {
    return JSON.parse(fs.readFileSync(path.join(courseDir, MANIFEST_FILE), "utf8"));
  } catch {
    return {};
  }
}
