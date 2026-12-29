import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { send } from "./send.mjs";
import { failure, paused } from "./retry.mjs";
import { scan } from "./scan.mjs";
import { snapshot } from "./model.mjs";
const run = promisify(execFile),
  org = "example-org";
const path = ".state/history.json";
const state = existsSync(path)
  ? JSON.parse(readFileSync(path))
  : { samples: [], jobs: {}, checked: {}, cursor: 0, runs: {}, repos: [] };
const now = Date.now();
const save = () => {
  writeFileSync(path + ".tmp", JSON.stringify(state), { mode: 0o600 });
  renameSync(path + ".tmp", path);
};
const cli = async (file, args, timeout = 15000) =>
  (await run(file, args, { timeout, maxBuffer: 16000000 })).stdout;
let budget = 27;
async function gh(route) {
  if (state.stop || paused(state.retry) || --budget < 0)
    throw Error("poll limit");
  try {
    const raw = await cli("gh", ["api", "--include", route]);
    return JSON.parse(raw.replace(/^HTTP[^]*?\r?\n\r?\n/, ""));
  } catch (e) {
    const retry = failure(e, state.retry);
    const status = Number((e.stderr || "").match(/HTTP (\d{3})/)?.[1]);
    if (retry.blocked || retry.reason === "rate limit") {
      state.retry = retry;
      if (retry.blocked) state.stop = true;
      throw Object.assign(Error(retry.reason), { status, stop: true });
    }
    throw Object.assign(Error("read"), { status });
  }
}
async function fleet() {
  let rows = [];
  for (let page = 1; page <= 10; page++) {
    const data = JSON.parse(
      await cli(homedir() + "/.cache/zsh-macos-docker-fleety/fleety", [
        "fleet-api",
        "GET",
        "orgs/" + org + "/actions/runners?per_page=100&page=" + page,
      ]),
    );
    rows.push(
      ...data.runners.map((r) => ({
        name: r.name,
        status: r.status,
        busy: r.busy,
        labels: r.labels.map((l) => l.name),
      })),
    );
    if (rows.length === data.total_count) return rows;
    if (data.runners.length < 100) break;
  }
  throw Error("inventory changed");
}
async function poll() {
  if (state.retry?.blocked && process.argv.includes("--verified-recovery")) {
    delete state.retry;
    state.stop = false;
  }
  if (paused(state.retry)) return;
  if (state.stop) throw Error("paused");
  state.errors = 0;
  const rate = await gh("rate_limit");
  if (rate.resources.core.remaining < 650) throw Error("reserve");
  if (!state.discovered || now - state.discovered >= 120000) {
    const list = await gh(
      "orgs/" + org + "/repos?per_page=100&sort=pushed&type=all",
    );
    state.repos = list
      .filter((r) => !r.archived && !r.disabled)
      .map((r) => r.name);
    state.discovered = now;
  }
  const active = Object.values(state.jobs)
    .filter((j) => !j.end && j.status !== "completed")
    .map((j) => j.repo);
  const important = [
    ...new Set([...Object.keys(state.pending || {}), ...active]),
  ];
  const pivot = important.length ? (state.turn || 0) % important.length : 0;
  state.turn = pivot + 1;
  const scanSet = new Set([
    ...important.slice(pivot),
    ...important.slice(0, pivot),
    ...state.repos.slice(0, 4),
  ]);
  for (let i = 0; i < 10; i++)
    scanSet.add(state.repos[state.cursor++ % state.repos.length]);
  const pending = [...scanSet].filter(Boolean);

  state.repoRetry ??= {};

  async function worker() {
    while (
      pending.length &&
      budget > 0 &&
      !state.stop &&
      !paused(state.retry)
    ) {
      if (budget <= 3 && !important.includes(pending[0])) break;
      const repo = pending.shift();
      if (paused(state.repoRetry[repo])) {
        state.errors++;
        continue;
      }
      try {
        if (!(await scan(state, repo, gh, () => budget, now))) state.errors++;
        delete state.repoRetry[repo];
      } catch (e) {
        if (e.status === 403)
          state.repoRetry[repo] = failure(e, state.repoRetry[repo]);
        state.errors++;
      }
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  if (state.stop || paused(state.retry)) {
    save();
    return;
  }
  state.errors += pending.filter((repo) => important.includes(repo)).length;
  for (const [k, j] of Object.entries(state.jobs))
    if ((j.end || j.created) < now - 14 * 86400000) delete state.jobs[k];
  for (const [k, v] of Object.entries(state.runs))
    if (Date.parse(v) < now - 86400000) delete state.runs[k];
  let runners;
  try {
    runners = await fleet();
  } catch (e) {
    state.retry = failure(e, state.retry);
    state.stop = !!state.retry.blocked;
    save();
    console.error("Runner inventory:", state.retry.reason);
    process.exitCode = 1;
    return;
  }
  delete state.retry;
  const data = snapshot(state, runners, Date.now());
  state.samples.push([
    data.observed,
    data.incomplete ? null : data.queued.length,
    runners.filter((r) => r.busy).length,
    runners.length,
    runners.filter((r) => r.status === "online").map((r) => [r.name, r.busy]),
  ]);
  state.samples = state.samples.filter((s) => s[0] > now - 86400000);
  data.samples.push(state.samples.at(-1).slice(0, 4));
  const stats = {
    jobsWaiting: data.queued.length,
    incomplete: data.incomplete,
    busy: runners.filter((r) => r.busy).length,
    online: runners.filter((r) => r.status === "online").length,
    ...data.events,
    reposFresh: data.coverage,
    reposTotal: data.total,
  };
  const topic = JSON.stringify(stats);
  const ai = existsSync(".state/ai.json")
    ? JSON.parse(readFileSync(".state/ai.json"))
    : null;
  if (!data.incomplete && ai?.text && now - ai.time < 900000) {
    data.insight = ai.text;
    data.insightTime = ai.observed;
    data.insightCurrent = ai.topic === topic;
  }
  state.stats = data.incomplete ? null : stats;
  save();
  await send(data);
  console.log(
    new Date().toISOString(),
    JSON.stringify(stats),
    "errors",
    data.sourceErrors,
    "qwen",
    !!data.insight,
  );
}
poll().catch((e) => {
  if (!paused(state.retry) && !state.stop) {
    state.retry = failure(e, state.retry);
    state.stop = !!state.retry.blocked;
  }
  save();
  console.error(
    "Collector stopped:",
    state.stop
      ? "GitHub access requires attention"
      : e.message.startsWith("Snapshot write")
        ? e.message
        : "source or transport unavailable",
  );
  process.exitCode = 1;
});
