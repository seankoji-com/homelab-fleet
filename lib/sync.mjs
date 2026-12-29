// Copies lib/diagnosis.js into lib/live.html, so the private page stays one self-contained file.
import { readFileSync, writeFileSync } from "node:fs";
const at = (name) => new URL(name, import.meta.url);
export function synced() {
  const page = readFileSync(at("live.html"), "utf8"),
    code = readFileSync(at("diagnosis.js"), "utf8")
      .replaceAll("export ", "")
      .replace(/^(?=.)/gm, "    ");
  const start = page.indexOf("\n", page.indexOf("// <diagnosis>")) + 1,
    end = page.indexOf("    // </diagnosis>");
  return { page, next: page.slice(0, start) + code + page.slice(end) };
}
if (process.argv[1] === at("sync.mjs").pathname) {
  const { page, next } = synced();
  if (page !== next) writeFileSync(at("live.html"), next);
  console.log(page === next ? "Already in step." : "Updated lib/live.html.");
}
