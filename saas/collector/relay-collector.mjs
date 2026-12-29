#!/usr/bin/env node
// Relay collector. One file, no dependencies, Node 22 or later.
//
// What it does: reads GitHub Actions runs, jobs and runners with your token, using GET requests only,
// and sends job names, repositories, run numbers, labels, runner names, step names, results and times to Relay.
// Workflow and branch names are sent only if you say so, when you pair or later with `names on`.
// What it never sends: your GitHub token, code, logs, secrets or workflow files.
import {
  closeSync,
  chmodSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir, hostname, platform } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";

const dir = resolve(process.env.RELAY_HOME || join(homedir(), ".relay"));
const files = {
  config: join(dir, "config.json"),
  state: join(dir, "state.json"),
  token: join(dir, "github-token"),
  lock: join(dir, "lock"),
};
const DAY = 86400000,
  FRESH = 180000;
const say = (...a) =>
  console.log(new Date().toISOString().slice(0, 19) + "Z", ...a);

function save(path, value) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(
    path + ".tmp",
    typeof value === "string" ? value : JSON.stringify(value),
    { mode: 0o600 },
  );
  chmodSync(path + ".tmp", 0o600);
  renameSync(path + ".tmp", path);
}
const load = (path) =>
  existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;

function readToken(config) {
  if (config.token === "env") return (process.env.GITHUB_TOKEN || "").trim();
  if (config.token === "gh")
    try {
      return execFileSync("gh", ["auth", "token"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 10000,
      }).trim();
    } catch {
      return "";
    }
  const path = config.token || files.token;
  return existsSync(path) ? readFileSync(path, "utf8").trim() : "";
}

class Stop extends Error {
  constructor(code, message, until = 0) {
    super(message);
    this.code = code;
    this.until = until;
  }
}

// One request at a time, with ETags. GitHub does not count unchanged answers against the hourly limit.
export function github(api, token, cache = new Map()) {
  const g = {
    calls: 0,
    budget: Infinity,
    remaining: null,
    reset: 0,
    limit: 0,
    async get(route) {
      if (++g.calls > g.budget)
        throw new Stop("budget", "Out of requests for this round");
      const old = cache.get(route);
      const res = await fetch(api + "/" + route, {
        redirect: "error",
        signal: AbortSignal.timeout(20000),
        headers: {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "relay-collector",
          Authorization: "Bearer " + token,
          ...(old && { "If-None-Match": old.etag }),
        },
      });
      const n = (name) => Number(res.headers.get(name));
      if (res.headers.has("x-ratelimit-remaining")) {
        g.remaining = n("x-ratelimit-remaining");
        g.limit = n("x-ratelimit-limit");
        g.reset = n("x-ratelimit-reset") * 1000;
      }
      if (res.status === 304 && old) {
        g.calls--;
        cache.delete(route);
        cache.set(route, old);
        return old.data;
      }
      if (res.ok) {
        const data = await res.json(),
          etag = res.headers.get("etag");
        if (etag) {
          cache.delete(route);
          cache.set(route, { etag, data });
          if (cache.size > 400) cache.delete(cache.keys().next().value);
        }
        return data;
      }
      await res.body?.cancel();
      if (res.status === 401)
        throw new Stop(
          "token",
          "GitHub rejected the token. It may have expired or been revoked.",
        );
      const wait = n("retry-after");
      if (
        res.status === 429 ||
        (res.status === 403 && (wait || g.remaining === 0))
      )
        throw new Stop(
          "rate",
          "GitHub’s request limit was reached. Collection resumes on its own.",
          Date.now() +
            Math.max(
              60000,
              wait * 1000 || (g.remaining === 0 ? g.reset - Date.now() : 0),
            ),
        );
      throw Object.assign(Error("GitHub answered " + res.status), {
        status: res.status,
      });
    },
  };
  return g;
}

async function pages(g, route, key, max = 10) {
  const out = [];
  for (let page = 1; page <= max; page++) {
    const data = await g.get(
        route + (route.includes("?") ? "&" : "?") + "per_page=100&page=" + page,
      ),
      rows = key ? data[key] : data;
    out.push(...rows);
    if (rows.length < 100) break;
  }
  return out;
}

const time = (x) => (x ? Date.parse(x) : null);
const clean = (s, max) =>
  String(s ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .slice(0, max);
export function fromJob(repo, j, now, run) {
  const running = j.status === "in_progress",
    done = j.status === "completed";
  return {
    id: j.id,
    repo,
    name: clean(j.name, 300),
    run: j.run_id,
    // How GitHub names the run, so that two pushes with the same job names can be told apart.
    number: run?.run_number ?? null,
    workflow: clean(run?.name || j.workflow_name, 200),
    branch: clean(run?.head_branch || j.head_branch, 255),
    labels: (j.labels || []).slice(0, 50).map((l) => clean(l, 256)),
    runner: clean(j.runner_name, 200),
    host: j.runner_id || null,
    status: j.status,
    result: j.conclusion ?? null,
    created: time(j.created_at),
    start: running || (done && j.runner_name) ? time(j.started_at) : null,
    end: time(j.completed_at),
    step: clean(j.steps?.find((s) => s.status === "in_progress")?.name, 300),
    seen: now,
  };
}

export const blank = () => ({
  jobs: {},
  unsent: {},
  gone: [],
  checked: {},
  runs: {},
  repos: [],
  listed: 0,
  cursor: 0,
  labels: [],
  hosts: [],
  recheck: [],
  todo: {},
});

// Self-hosted jobs only: the self-hosted label, or a label set that one of these runners is known to use.
export function ours(state, labels) {
  const known = new Set(state.labels),
    l = labels.map((x) => x.toLowerCase());
  return (
    l.includes("self-hosted") || (l.length > 0 && l.every((x) => known.has(x)))
  );
}
const active = (j) => !j.end && j.status !== "completed";

async function inventory(g, state, config) {
  const row = (repo) => (r) => ({
    name: clean(r.name, 200),
    host: r.id || null,
    repo,
    status: r.status === "online" ? "online" : "offline",
    busy: !!r.busy,
    ephemeral: !!r.ephemeral,
    labels: r.labels.map((l) => clean(l.name, 256)),
  });
  let runners = [];
  if (config.kind === "org" && !config.repos.length)
    runners = (
      await pages(g, "orgs/" + config.owner + "/actions/runners", "runners")
    ).map(row(""));
  else {
    // Personal accounts have no shared runners, so each repository is asked. Ones with runners are asked every time.
    const due = state.repos.filter(
      (r) =>
        state.hosts.includes(r) || !(state.asked?.[r] > Date.now() - 600000),
    );
    state.asked ??= {};
    state.inventory ??= {};
    for (const repo of due) {
      const list = (
        await pages(g, "repos/" + repo + "/actions/runners", "runners")
      ).map(row(repo));
      state.asked[repo] = Date.now();
      state.inventory[repo] = list;
      state.hosts = state.hosts
        .filter((r) => r !== repo)
        .concat(list.length ? repo : []);
    }
    for (const repo of Object.keys(state.inventory))
      if (!state.repos.includes(repo)) delete state.inventory[repo];
    runners = Object.values(state.inventory).flat();
    if (config.kind === "org") {
      // A repository list was given, but the organisation's shared runners can still take its jobs.
      runners.push(
        ...(
          await pages(g, "orgs/" + config.owner + "/actions/runners", "runners")
        ).map(row("")),
      );
    }
  }
  const lower = runners.flatMap((r) => r.labels.map((l) => l.toLowerCase()));
  state.labels = [...new Set([...state.labels, ...lower])].slice(-500);
  return runners;
}

async function discover(g, config) {
  if (config.repos.length) return config.repos;
  const rows =
    config.kind === "org"
      ? await pages(
          g,
          "orgs/" + config.owner + "/repos?type=all&sort=pushed",
          null,
          5,
        )
      : await pages(g, "user/repos?affiliation=owner&sort=pushed", null, 5);
  return rows
    .filter(
      (r) =>
        !r.archived &&
        !r.disabled &&
        r.owner.login.toLowerCase() === config.owner.toLowerCase(),
    )
    .map((r) => r.full_name);
}

async function scan(g, state, repo, now) {
  const root = "repos/" + repo + "/actions/runs",
    known = new Set();
  let page;
  try {
    page = (await g.get(root + "?per_page=100")).workflow_runs;
  } catch (e) {
    // Actions can be switched off for a repository. That is an answer, not a failure.
    if (e.status !== 404) throw e;
    page = [];
  }
  const latest = new Map(page.map((r) => [r.id, r]));
  // Very old runs can still be waiting beyond the first page. Look for them now and then.
  if (page.length === 100 && !(state.deep?.[repo] > now - 900000)) {
    for (const s of ["queued", "in_progress"])
      for (const r of (await g.get(root + "?per_page=100&status=" + s))
        .workflow_runs)
        latest.set(r.id, r);
    (state.deep ??= {})[repo] = now;
  }
  const tracked = Object.values(state.jobs).filter(
    (j) => j.repo === repo && active(j),
  );
  const collect = async (id) => {
    let jobs;
    try {
      jobs = await pages(g, root + "/" + id + "/jobs?filter=latest", "jobs", 5);
    } catch (e) {
      if (e.status !== 404) throw e;
      jobs = [];
    }
    const present = new Set(jobs.map((j) => j.id));
    // A re-run replaces its jobs. The old ones did not finish or get cancelled, so they are withdrawn.
    const expected = [
      ...tracked.filter((j) => j.run === id).map((j) => j.id),
      ...state.recheck
        .filter((x) => x.repo === repo && x.run === id)
        .flatMap((x) => x.ids),
    ];
    for (const old of new Set(expected))
      if (!present.has(old)) {
        delete state.jobs[old];
        state.gone.push(old);
      }
    const run = latest.get(id);
    for (const raw of jobs) {
      const j = fromJob(repo, raw, Date.now(), run);
      if (!j.created || j.result === "skipped" || !ours(state, j.labels))
        continue;
      if (run?.status === "completed" && active(j)) {
        delete state.jobs[j.id];
        state.gone.push(j.id);
      } else if (active(j)) state.jobs[j.id] = j;
      else {
        delete state.jobs[j.id];
        state.unsent[j.id] = j;
      }
    }
    known.add(id);
    if (run?.status === "completed") state.runs[id] = run.updated_at;
  };
  const urgent = new Set([
    ...state.recheck.filter((x) => x.repo === repo).map((x) => x.run),
    ...(state.todo[repo] || []),
    ...tracked.map((j) => j.run),
    ...[...latest.values()]
      .filter((r) => r.status !== "completed")
      .map((r) => r.id),
    ...page
      .filter(
        (r) =>
          r.status === "completed" &&
          time(r.updated_at) > now - 1800000 &&
          state.runs[r.id] !== r.updated_at,
      )
      .map((r) => r.id),
  ]);
  state.todo[repo] = [...urgent];
  for (const id of urgent) {
    await collect(id);
    state.todo[repo] = state.todo[repo].filter((x) => x !== id);
  }
  delete state.todo[repo];
  state.recheck = state.recheck.filter((x) => x.repo !== repo);
  state.checked[repo] = Date.now();
  return page
    .filter(
      (r) =>
        r.status === "completed" &&
        !known.has(r.id) &&
        time(r.updated_at) > now - 14 * DAY &&
        state.runs[r.id] !== r.updated_at,
    )
    .map((r) => () => collect(r.id));
}

// One round: discover, read runners, check repositories, then fill in older history with what is left.
export async function cycle(g, state, config, now = Date.now()) {
  state.errors = 0;
  let problem = null,
    runners = null;
  g.calls = 0;
  const spare =
      g.remaining == null ? 60 : g.remaining - Math.max(100, g.limit * 0.1),
    rounds = Math.max(1, (g.reset - now) / 60000);
  if (spare <= 0 && g.reset > now)
    throw new Stop(
      "rate",
      "GitHub’s request limit is nearly used up. Collection resumes on its own.",
      g.reset,
    );
  g.budget = Math.max(
    20,
    Math.min(200, Math.floor(g.reset > now ? spare / rounds : 60)),
  );
  if (now - state.listed > 600000 || !state.repos.length) {
    state.repos = await discover(g, config);
    state.listed = now;
  }
  try {
    runners = await inventory(g, state, config);
  } catch (e) {
    if (e instanceof Stop && e.code !== "budget") throw e;
    if (e.status === 403 || e.status === 404)
      problem = {
        code: "runners",
        message:
          config.kind === "org"
            ? "The token can’t list runners. Give it the organisation permission Self-hosted runners, read-only."
            : "The token can’t list runners. Give it the repository permission Administration, read-only.",
      };
    else state.errors++;
  }
  const important = [
    ...new Set([
      ...Object.keys(state.todo),
      ...state.recheck.map((x) => x.repo),
      ...Object.values(state.jobs)
        .filter(active)
        .map((j) => j.repo),
      ...state.repos.slice(0, 5),
    ]),
  ];
  const rest = state.repos.filter((r) => !important.includes(r)),
    turn = rest.length ? state.cursor % rest.length : 0,
    order = [...important, ...rest.slice(turn), ...rest.slice(0, turn)].slice(
      0,
      45,
    ),
    older = [];
  let forbidden = 0,
    spent = false;
  for (const repo of order) {
    try {
      older.push(...(await scan(g, state, repo, now)));
      if (!important.includes(repo)) state.cursor++;
    } catch (e) {
      if (e instanceof Stop && e.code !== "budget") throw e;
      if (e instanceof Stop) {
        spent = true;
        break;
      }
      if (e.status === 403) forbidden++;
      state.errors++;
    }
  }
  if (forbidden && !problem)
    problem = {
      code: "actions",
      message:
        "The token can’t read Actions in " +
        forbidden +
        (forbidden === 1 ? " repository" : " repositories") +
        ". Give it the repository permission Actions, read-only.",
    };
  let left = older.length;
  if (!spent)
    for (const fill of older) {
      if (g.calls > g.budget - 5) break;
      try {
        await fill();
        left--;
      } catch (e) {
        if (e instanceof Stop) break;
      }
    }
  for (const [id, at] of Object.entries(state.runs))
    if (time(at) < now - 15 * DAY) delete state.runs[id];
  for (const r of Object.keys(state.checked))
    if (!state.repos.includes(r)) delete state.checked[r];
  const keep = Object.values(state.unsent);
  if (keep.length > 5000)
    for (const j of keep
      .sort((a, b) => a.end - b.end)
      .slice(0, keep.length - 5000))
      delete state.unsent[j.id];
  const observed = Date.now();
  return {
    observed,
    runners,
    problem,
    coverage: {
      fresh: Object.values(state.checked).filter((t) => t > observed - FRESH)
        .length,
      total: state.repos.length,
      errors: state.errors,
      pending: Object.values(state.todo).flat().length,
      backfill: left,
    },
  };
}

// Workflow and branch names are the household's choice. A config from before there was one says nothing, which means no.
const choices = {
  on: ["workflow", "branch"],
  off: [],
  workflow: ["workflow"],
  branch: ["branch"],
};
export function chosen(word) {
  if (!Object.hasOwn(choices, word))
    throw Error("Use: names on, names off, names workflow or names branch.");
  return choices[word];
}
const told = (names) =>
  names.length
    ? "Sends " +
      names.join(" and ") +
      " names. To stop: node relay-collector.mjs names off"
    : "Does not send workflow or branch names. Relay shows them to tell jobs with the same name apart. To send them: node relay-collector.mjs names on";
// Finished jobs stay on disk until Relay confirms them, so an outage loses nothing.
export function payload(state, round, names = []) {
  const finished = Object.values(state.unsent).slice(0, 500),
    allowed = (j) => ({
      ...j,
      workflow: names.includes("workflow") ? j.workflow : "",
      branch: names.includes("branch") ? j.branch : "",
    });
  return {
    finished,
    body: {
      v: 1,
      ...round,
      jobs: [
        ...Object.values(state.jobs).filter(active).slice(0, 500),
        ...finished,
      ].map(allowed),
      names,
      gone: state.gone.slice(0, 1000),
    },
  };
}
async function call(config, path, body) {
  const res = await fetch(config.server + "/api/collector/" + path, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(20000),
    headers: {
      "Content-Type": "application/json",
      ...(config.secret && { Authorization: "Bearer " + config.secret }),
    },
    body: JSON.stringify({ ...body, sent: Date.now() }),
  });
  return { status: res.status, ...(await res.json().catch(() => ({}))) };
}

async function run(config, once) {
  if (!lock())
    throw Error("Another collector is already running from " + dir + ".");
  const state = { ...blank(), ...load(files.state) };
  let cache = new Map(),
    g,
    print = "",
    blocked = null,
    misses = 0,
    stopping = false,
    wake = () => {};
  for (const s of ["SIGINT", "SIGTERM"])
    process.once(s, () => {
      stopping = true;
      wake();
      setTimeout(() => process.exit(0), 5000).unref();
    });
  const every = Number(process.env.RELAY_INTERVAL_MS) || 60000;
  say("Watching " + config.owner + ". Press Ctrl+C to stop.");
  say(told(config.names || []));
  while (!stopping) {
    let wait = every;
    const token = readToken(config),
      mark = createHash("sha256").update(token).digest("hex");
    if (mark !== print) {
      print = mark;
      cache = new Map();
      g = github(config.api, token, cache);
      blocked = null;
    }
    let round = null,
      problem = null;
    // A rejected token is not tried again until it is replaced.
    if (blocked?.code === "token" || blocked?.until > Date.now())
      problem = blocked;
    else
      try {
        if (!token)
          throw new Stop("token", "No GitHub token was found on this machine.");
        blocked = null;
        round = await cycle(g, state, config);
      } catch (e) {
        if (e instanceof Stop) problem = blocked = e;
        else say("GitHub could not be reached:", e.cause?.code || e.message);
      }
    save(files.state, state);
    const { finished, body } = round
      ? // Read each time, so that a new choice counts from the next round.
        payload(state, round, load(files.config)?.names || [])
      : { finished: [], body: { v: 1, observed: null, problem: null } };
    if (problem) {
      body.problem = { code: problem.code, message: problem.message };
      say(problem.message);
    } else if (!round)
      body.problem = {
        code: "network",
        message: "This machine can’t reach GitHub.",
      };
    try {
      const r = await call(config, "observe", body);
      if (r.status === 200) {
        misses = 0;
        for (const j of finished) delete state.unsent[j.id];
        if (round) {
          state.gone.splice(0, body.gone.length);
          state.recheck = r.recheck.filter(
            (x) =>
              /^[\w.-]+\/[\w.-]+$/.test(x.repo) &&
              Number.isSafeInteger(x.run) &&
              Array.isArray(x.ids),
          );
          const jobs = body.jobs.length - finished.length;
          say(
            `Sent ${jobs} active and ${finished.length} finished. ${body.coverage.fresh} of ${body.coverage.total} repositories checked.${body.coverage.backfill ? " " + body.coverage.backfill + " older runs still to read." : ""}`,
          );
          if (body.problem) say(body.problem.message);
          if (Object.keys(state.unsent).length) wait = Math.min(wait, 3000);
        }
        save(files.state, state);
      } else if (r.status === 401) {
        say(r.message || "This machine is no longer connected to Relay.");
        break;
      } else if (r.status === 402) {
        say(r.message);
        wait = Math.max(every, 600000);
      } else if (r.status === 409) say("Relay already has a newer reading.");
      else {
        say(
          "Relay answered " +
            r.status +
            (r.message ? ": " + r.message : "") +
            ". Trying again.",
        );
        wait = Math.min(300000, every * 2 ** Math.min(4, misses++));
      }
    } catch (e) {
      say(
        "Relay could not be reached. Finished jobs are kept here and sent later.",
        e.cause?.code || e.name,
      );
      wait = Math.min(300000, every * 2 ** Math.min(3, misses++));
    }
    if (once) break;
    if (!stopping)
      await new Promise((done) => {
        const t = setTimeout(done, wait);
        wake = () => (clearTimeout(t), done());
      });
  }
  save(files.state, state);
  rmSync(files.lock, { force: true });
}

function lock() {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (let i = 0; i < 2; i++)
    try {
      const f = openSync(files.lock, "wx", 0o600);
      writeSync(f, String(process.pid));
      closeSync(f);
      return true;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const pid = Number(readFileSync(files.lock, "utf8"));
      try {
        if (pid !== process.pid) process.kill(pid, 0);
        if (pid !== process.pid) return false;
      } catch (e) {
        if (e.code === "EPERM") return false;
      }
      rmSync(files.lock, { force: true });
    }
  return false;
}

async function ask(question, hidden) {
  if (!process.stdin.isTTY)
    throw Error(
      "Missing: " + question.trim() + " Pass it as an option instead.",
    );
  const out = hidden
    ? new Writable({ write: (_, __, done) => done() })
    : process.stdout;
  if (hidden) process.stdout.write(question);
  const r = createInterface({
    input: process.stdin,
    output: out,
    terminal: true,
  });
  const a = await r.question(hidden ? "" : question);
  r.close();
  if (hidden) process.stdout.write("\n");
  return a.trim();
}

// Reads one page of each thing the collector needs and says plainly what is missing.
async function check(config, token) {
  const g = github(config.api, token),
    results = [];
  const probe = async (what, need, route) => {
    try {
      const data = await g.get(route);
      results.push([true, what]);
      return data;
    } catch (e) {
      if (e instanceof Stop) throw e;
      if (!e.status) throw e;
      results.push([false, what + ". " + need]);
    }
  };
  const repos = await discover(g, config).catch((e) => {
    if (e instanceof Stop || !e.status) throw e;
    return [];
  });
  results.push([
    repos.length > 0,
    repos.length
      ? "Can see " +
        repos.length +
        (repos.length === 1 ? " repository" : " repositories")
      : "Can’t see any repositories for " +
        config.owner +
        ". Select them when you create the token",
  ]);
  if (repos.length)
    await probe(
      "Can read Actions runs",
      "Give the token the repository permission Actions, read-only",
      "repos/" + repos[0] + "/actions/runs?per_page=1",
    );
  const shared = config.kind === "org";
  if (shared || repos.length) {
    const seen = await probe(
      "Can list runners",
      shared
        ? "Give the token the organisation permission Self-hosted runners, read-only"
        : "Give the token the repository permission Administration, read-only",
      (shared ? "orgs/" + config.owner : "repos/" + repos[0]) +
        "/actions/runners?per_page=100",
    );
    if (seen && shared)
      results.push([
        true,
        "Found " +
          seen.total_count +
          (seen.total_count === 1 ? " runner" : " runners"),
      ]);
  }
  for (const [ok, line] of results)
    console.log((ok ? "  ok    " : "  fix   ") + line);
  return results.every(([ok]) => ok);
}

async function pair(options) {
  const server = new URL(options.server || (await ask("Relay address: "))),
    loopback = ["127.0.0.1", "localhost", "[::1]"].includes(server.hostname);
  if (server.protocol !== "https:" && !loopback)
    throw Error("Relay must be reached over https.");
  const owner =
    options.owner || (await ask("GitHub account or organisation: "));
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(owner))
    throw Error("Use the account or organisation name only.");
  const config = {
    server: server.origin,
    owner,
    api: (options["github-api"] || "https://api.github.com").replace(/\/$/, ""),
    repos: (options.repos || "")
      .split(",")
      .map((r) => r.trim())
      .filter(Boolean)
      .map((r) => (r.includes("/") ? r : owner + "/" + r)),
    token: options["use-gh"]
      ? "gh"
      : options["use-env"]
        ? "env"
        : options["token-file"]
          ? resolve(options["token-file"])
          : "",
    names: chosen(options.names || "off"),
  };
  let token = readToken(config);
  if (!token && !config.token)
    token = await ask("GitHub token (hidden, stays on this machine): ", true);
  if (!token) throw Error("No GitHub token was found.");
  console.log("Checking GitHub access");
  const account = await github(config.api, token).get("users/" + owner);
  config.kind = account.type === "Organization" ? "org" : "user";
  config.owner = account.login;
  if (!(await check(config, token)))
    throw Error(
      "Fix the items above, then run this again. Your pairing code has not been used.",
    );
  if (!config.token) save(files.token, token + "\n");
  const code = options.code || (await ask("Pairing code from Relay: "));
  const r = await call(config, "pair", {
    code,
    source: config.owner,
    machine: hostname().split(".")[0],
  });
  if (r.status !== 200) throw Error(r.message || "Relay answered " + r.status);
  const old = load(files.config);
  if (old && (old.owner !== config.owner || old.server !== config.server))
    rmSync(files.state, { force: true });
  save(files.config, { ...config, secret: r.token });
  console.log(
    "\nPaired. Your GitHub token stays in this machine’s own files.\n" +
      told(config.names) +
      "\nStart it with: node relay-collector.mjs run",
  );
}

function service() {
  const script = fileURLToPath(import.meta.url),
    node = process.execPath,
    write = (path, body) => {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, body, { mode: 0o600 });
      console.log("Wrote " + path + "\n");
    };
  const config = need();
  if (config.token === "env")
    throw Error(
      "A service can’t see GITHUB_TOKEN from your shell. Pair again without --use-env.",
    );
  if (platform() === "darwin") {
    const x = (s) =>
        s.replace(
          /[&<>]/g,
          (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c],
        ),
      path = join(homedir(), "Library/LaunchAgents/relay-collector.plist");
    write(
      path,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>relay-collector</string>
<key>ProgramArguments</key><array><string>${x(node)}</string><string>${x(script)}</string><string>run</string></array>
<key>EnvironmentVariables</key><dict><key>RELAY_HOME</key><string>${x(dir)}</string><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string></dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>StandardOutPath</key><string>${x(join(dir, "collector.log"))}</string>
<key>StandardErrorPath</key><string>${x(join(dir, "collector.log"))}</string>
</dict></plist>
`,
    );
    console.log(`Turn it on:   launchctl bootstrap gui/$(id -u) ${path}
Restart it:   launchctl kickstart -k gui/$(id -u)/relay-collector
See the log:  tail -f ${join(dir, "collector.log")}
Turn it off:  launchctl bootout gui/$(id -u)/relay-collector

It runs while you are signed in to this Mac. A sleeping Mac stops collecting.`);
  } else if (platform() === "win32")
    console.log(`Turn it on, in PowerShell:
  schtasks /Create /TN RelayCollector /SC ONLOGON /TR "\\"${node}\\" \\"${script}\\" run"
Restart it:   schtasks /End /TN RelayCollector; schtasks /Run /TN RelayCollector
Turn it off:  schtasks /Delete /TN RelayCollector`);
  else {
    write(
      join(homedir(), ".config/systemd/user/relay-collector.service"),
      `[Unit]
Description=Relay collector
Wants=network-online.target
After=network-online.target

[Service]
ExecStart="${node}" "${script}" run
Environment="RELAY_HOME=${dir}"
Restart=on-failure
RestartSec=30
NoNewPrivileges=yes

[Install]
WantedBy=default.target
`,
    );
    console.log(`Turn it on:   systemctl --user daemon-reload && systemctl --user enable --now relay-collector
Keep it on after you sign out, and start it at boot:   sudo loginctl enable-linger $USER
Restart it:   systemctl --user restart relay-collector
See the log:  journalctl --user -u relay-collector -f
Turn it off:  systemctl --user disable --now relay-collector`);
  }
}
function need() {
  const config = load(files.config);
  if (!config)
    throw Error(
      "This machine is not paired yet. Create a pairing code in Relay, then run: node relay-collector.mjs pair",
    );
  return config;
}

const usage = `Relay collector

  pair         connect this machine (--server, --owner, --code; optional --repos a,b --names on --token-file PATH --use-gh)
  run          collect until stopped (add --once for a single round)
  names        choose what else is sent: names on, off, workflow or branch. Off also clears the ones Relay has stored
  check        test GitHub access without sending anything
  service      start automatically with this machine, and how to restart it
  disconnect   stop this machine sending, and delete its Relay and GitHub credentials

Files are kept in ${dir}. Set RELAY_HOME to use another folder, for example for a second GitHub account.`;

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const [command, ...rest] = process.argv.slice(2),
    options = {};
  for (let i = 0; i < rest.length; i++) {
    const name = rest[i].replace(/^--/, "");
    options[name] =
      rest[i + 1] && !rest[i + 1].startsWith("--") ? rest[++i] : true;
  }
  try {
    if (Number(process.versions.node.split(".")[0]) < 22)
      throw Error(
        "Relay needs Node 22 or later. This is " + process.version + ".",
      );
    if (command === "pair") await pair(options);
    else if (command === "run") await run(need(), options.once);
    else if (command === "names") {
      const config = need(),
        names = rest[0] ? chosen(rest[0]) : config.names || [];
      if (rest[0]) save(files.config, { ...config, names });
      console.log(told(names));
      if (rest[0])
        console.log(
          "A collector that is running does this from its next round. Relay then clears the stored names that are no longer sent.",
        );
    } else if (command === "service") service();
    else if (command === "check") {
      const config = need(),
        token = readToken(config);
      if (!token) throw Error("No GitHub token was found on this machine.");
      process.exitCode = (await check(config, token)) ? 0 : 1;
    } else if (command === "disconnect") {
      const r = await call(need(), "disconnect", {}).catch(() => ({}));
      for (const f of [files.config, files.state, files.token])
        rmSync(f, { force: true });
      console.log(
        r.status === 200 || r.status === 401
          ? "Disconnected. Credentials on this machine were deleted."
          : "Credentials here were deleted, but Relay could not be reached. Disconnect this machine in Settings too.",
      );
    } else {
      console.log(usage);
      if (command && command !== "help") process.exitCode = 1;
    }
  } catch (e) {
    console.error(
      e.cause?.code ? e.message + " (" + e.cause.code + ")" : e.message,
    );
    process.exitCode = 1;
  }
}
