import { insightFailure, paused } from "./retry.mjs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
const state = JSON.parse(readFileSync(".state/history.json"));
const file = ".state/ai.json";
const old = existsSync(file) ? JSON.parse(readFileSync(file)) : null;
const topic = JSON.stringify(state.stats);
if (
  !state.stats ||
  !topic ||
  Date.now() - state.samples.at(-1)[0] > 180000 ||
  paused(old, process.argv.includes("--verified-recovery")) ||
  (old?.topic === topic && Date.now() - old.time < 600000)
)
  process.exit();
const save = (x) => {
  writeFileSync(file + ".tmp", JSON.stringify(x), { mode: 0o600 });
  renameSync(file + ".tmp", file);
};
try {
  const pending = promisify(execFile)(
    "pi",
    [
      "--print",
      "--no-tools",
      "--no-extensions",
      "--no-mcp",
      "--no-skills",
      "--no-context-files",
      "--no-session",
      "--no-prompt-templates",
      "--model",
      "litellm-credit/qwen4-35b-a3b",
      "--thinking",
      "off",
      "--system-prompt",
      "Explain GitHub Actions statistics in two short plain-text sentences. Counts are a rolling ten-minute sample of recently polled repositories. Creation can precede queue eligibility. Give one concrete follow-up check. Never infer whole-fleet queue health.",
      topic,
    ],
    { timeout: 280000 },
  );
  // Pi consumes stdin before processing the command-line prompt when launched by launchd.
  pending.child.stdin.end();
  const result = await pending;
  const text = result.stdout.trim();
  if (!text || text.length > 1500) throw Error("empty or lengthy");
  save({ text, time: Date.now(), observed: state.samples.at(-1)[0], topic });
  console.log("Qwen4 analysis received", text.length);
} catch (e) {
  const next = insightFailure(e, old);
  save({ ...next, time: Date.now() });
  console.error(next.reason);
  process.exitCode = 1;
}
