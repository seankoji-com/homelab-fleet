// Turns collector uploads into durable workspace history, and history into the live snapshot.
import { randomUUID } from "node:crypto";
import {
  fit,
  hostOf,
  lineKey,
  online,
  poolOf,
  runnerKey,
  takes,
} from "../lib/diagnosis.js";

export const FRESH = 180000;
const GAP = 300000;
const HOUR = 3600000;
const DAY = 86400000;
// More starts than this say no more about whether a line moves.
const BEGUN = 200;

// A job that gives up often has a successor: a new push cancels the one before it. If that one follows within this time,
// their line has been waiting all along.
const FOLLOWS = 300000;

// Names that a household has to choose to send. Without that choice they are not kept, whatever a collector sends.
const OPTIONAL = ["workflow", "branch"];

export class Refused extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const bad = (what) => new Refused(400, "invalid", "Invalid " + what);

// Uploads come from machines we do not control. Everything is bounded and typed before storage.
export function parse(body) {
  const text = (v, max, what) => {
    if (
      typeof v !== "string" ||
      v.length > max ||
      /[\u0000-\u001f\u007f]/.test(v)
    )
      throw bad(what);
    return v;
  };
  const int = (v, what) => {
    if (!Number.isSafeInteger(v) || v < 0) throw bad(what);
    return v;
  };
  const maybe = (v, what) => (v == null ? null : int(v, what));
  const labels = (v) => {
    if (!Array.isArray(v) || v.length > 50) throw bad("labels");
    return v.map((l) => text(l, 256, "label"));
  };
  const repo = (v) => {
    text(v, 200, "repository");
    if (!/^[\w-][\w.-]*\/(?!\.{1,2}$)[\w.-]+$/.test(v)) throw bad("repository");
    return v;
  };
  const list = (v, max, what) => {
    if (!Array.isArray(v) || v.length > max) throw bad(what);
    return v;
  };
  if (!body || typeof body !== "object" || body.v !== 1) throw bad("version");
  const problem = body.problem
    ? {
        code: text(body.problem.code, 40, "problem"),
        message: text(body.problem.message, 300, "problem"),
      }
    : null;
  const sent = int(body.sent, "time");
  if (body.observed == null) return { sent, observed: null, problem };
  const c = body.coverage || {},
    // Which optional names this collector was told to send. Older ones do not say, and that is not a yes.
    chosen = Array.isArray(body.names)
      ? OPTIONAL.filter((n) => body.names.includes(n))
      : null,
    named = (n, v, max) => (chosen?.includes(n) ? text(v || "", max, n) : "");
  return {
    sent,
    problem,
    observed: int(body.observed, "time"),
    coverage: {
      fresh: int(c.fresh, "coverage"),
      total: int(c.total, "coverage"),
      errors: int(c.errors, "coverage"),
      pending: int(c.pending, "coverage"),
      backfill: int(c.backfill ?? 0, "coverage"),
    },
    runners:
      body.runners == null
        ? null
        : list(body.runners, 1000, "runners").map((r) => ({
            name: text(r.name, 200, "runner"),
            repo: r.repo ? repo(r.repo) : "",
            labels: labels(r.labels),
            state:
              r.status === "online" ? (r.busy ? "busy" : "idle") : "offline",
            ephemeral: !!r.ephemeral,
            host: maybe(r.host, "runner number"),
          })),
    jobs: list(body.jobs, 1000, "jobs").map((j) => ({
      id: int(j.id, "job"),
      repo: repo(j.repo),
      name: text(j.name, 300, "job name"),
      run: int(j.run, "run"),
      labels: labels(j.labels),
      runner: text(j.runner || "", 200, "runner"),
      status: text(j.status, 30, "status"),
      result: j.result == null ? null : text(j.result, 30, "result"),
      created: int(j.created, "created"),
      start: maybe(j.start, "start"),
      end: maybe(j.end, "end"),
      step: text(j.step || "", 300, "step"),
      seen: int(j.seen, "seen"),
      host: maybe(j.host, "runner number"),
      // Collectors from before these were read do not send them.
      number: maybe(j.number, "run number"),
      workflow: named("workflow", j.workflow, 200),
      branch: named("branch", j.branch, 255),
    })),
    gone: list(body.gone || [], 1000, "gone").map((id) => int(id, "gone")),
    names: chosen,
  };
}

// Workflow and branch names that Relay still has, by account. Turning them off clears them, but a machine that was
// disconnected before that can no longer be asked.
export const keptNames = (db, ws) =>
  db.all(
    `SELECT source, count(*) n FROM jobs WHERE workspace = ? AND (workflow <> '' OR branch <> '') GROUP BY source ORDER BY source`,
    ws,
  );
export const clearNames = (db, ws, source) =>
  db.run(
    `UPDATE jobs SET workflow = '', branch = '' WHERE workspace = ? AND source = ? AND (workflow <> '' OR branch <> '')`,
    ws,
    source,
  ).changes;

export function record(db, collector, body, now) {
  const ws = collector.workspace,
    source = collector.source;
  // Use the server's clock. A household machine with a wrong clock still lands in the right place.
  const drift = now - body.sent,
    shift = Math.abs(drift) > 5000 ? drift : 0,
    skewed = Math.abs(drift) > 120000;
  return db.tx(() => {
    const problem =
      body.problem ||
      (skewed
        ? {
            code: "clock",
            message: "This machine’s clock is off. Relay is correcting for it.",
          }
        : null);
    if (body.observed == null) {
      db.run(
        "UPDATE collectors SET contact = ?, problem = ? WHERE id = ?",
        now,
        problem && JSON.stringify(problem),
        collector.id,
      );
      return { recheck: [] };
    }
    const at = Math.min(now, body.observed + shift);
    if (collector.observed && at <= collector.observed)
      throw new Refused(
        409,
        "replayed",
        "An equal or newer observation is already stored",
      );
    const first = !collector.observed,
      before = JSON.parse(collector.coverage || "{}").names;
    // Choosing not to send a name any more is also a reason not to keep it.
    if (body.names)
      for (const n of OPTIONAL)
        if (!body.names.includes(n) && (!before || before.includes(n)))
          db.run(
            `UPDATE jobs SET ${n} = '' WHERE workspace = ? AND source = ? AND ${n} <> ''`,
            ws,
            source,
          );
    for (const j of body.jobs)
      db.run(
        `INSERT INTO jobs (workspace, id, source, repo, name, run, labels, runner, status, result, created, start, "end", step, seen, host, number, workflow, branch)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT (workspace, id) DO UPDATE SET runner = excluded.runner, status = excluded.status, result = excluded.result,
           start = excluded.start, "end" = excluded."end", step = excluded.step, seen = excluded.seen, labels = excluded.labels, host = excluded.host,
           number = coalesce(excluded.number, number), workflow = coalesce(nullif(excluded.workflow, ''), workflow), branch = coalesce(nullif(excluded.branch, ''), branch)
         WHERE jobs."end" IS NULL OR excluded."end" IS NOT NULL`,
        ws,
        j.id,
        source,
        j.repo,
        j.name,
        j.run,
        JSON.stringify(j.labels),
        j.runner,
        j.status,
        j.result,
        j.created,
        j.start,
        j.end,
        j.step,
        Math.min(now, j.seen + shift),
        j.host,
        j.number,
        j.workflow,
        j.branch,
      );
    for (const id of body.gone)
      db.run(
        `DELETE FROM jobs WHERE workspace = ? AND source = ? AND id = ? AND "end" IS NULL`,
        ws,
        source,
        id,
      );
    if (body.runners) inventory(db, ws, source, body.runners, at, first);
    const { fresh, total, errors, pending } = body.coverage;
    const complete = body.runners && !errors && !pending && fresh > 0;
    const queued = db.get(
      `SELECT count(*) n FROM jobs WHERE workspace = ? AND source = ? AND status = 'queued' AND runner = '' AND "end" IS NULL AND seen >= ?`,
      ws,
      source,
      at - FRESH,
    ).n;
    if (body.runners)
      db.run(
        "INSERT OR REPLACE INTO samples (workspace, source, at, queued, busy, total) VALUES (?,?,?,?,?,?)",
        ws,
        source,
        at,
        complete ? queued : null,
        body.runners.filter((r) => r.state === "busy").length,
        body.runners.length,
      );
    db.run(
      "UPDATE collectors SET contact = ?, observed = ?, problem = ?, coverage = ? WHERE id = ?",
      now,
      at,
      problem && JSON.stringify(problem),
      JSON.stringify({
        fresh,
        total,
        errors,
        pending,
        backfill: body.coverage.backfill,
        runners: !!body.runners,
        ...(body.names && { names: body.names }),
      }),
      collector.id,
    );
    // Ask again about jobs we still think are active but were not mentioned, so an outage cannot leave ghosts.
    const recheck = db
      .all(
        `SELECT repo, run, json_group_array(id) ids FROM jobs WHERE workspace = ? AND source = ? AND "end" IS NULL AND status <> 'completed' AND seen < ?
         GROUP BY repo, run LIMIT 50`,
        ws,
        source,
        at - 60000,
      )
      .map((x) => ({ repo: x.repo, run: x.run, ids: JSON.parse(x.ids) }));
    return { recheck };
  });
}

function inventory(db, ws, source, runners, at, first) {
  const known = new Map(
    db
      .all(
        "SELECT * FROM runners WHERE workspace = ? AND source = ?",
        ws,
        source,
      )
      .map((r) => [r.repo + "\n" + r.name, r]),
  );
  const change = (kind, title, subject) =>
    db.run(
      "INSERT INTO changes (id, workspace, at, kind, title, subject) VALUES (?,?,?,?,?,?)",
      randomUUID(),
      ws,
      at,
      kind,
      title,
      JSON.stringify(subject),
    );
  const span = (r, state) =>
    db.run(
      `INSERT INTO spans (workspace, source, repo, name, state, "from", "to") VALUES (?,?,?,?,?,?,?)`,
      ws,
      source,
      r.repo,
      r.name,
      state,
      at,
      at,
    );
  for (const r of runners) {
    const key = r.repo + "\n" + r.name,
      old = known.get(key),
      labels = JSON.stringify(r.labels);
    known.delete(key);
    const subject = { runner: r.name, labels: r.labels, repo: r.repo, source };
    if (!old || old.gone) {
      db.run(
        `INSERT INTO runners (workspace, source, repo, name, labels, state, since, first, seen, host, ephemeral) VALUES (?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT DO UPDATE SET labels = excluded.labels, state = excluded.state, since = excluded.since, seen = excluded.seen, host = excluded.host, ephemeral = excluded.ephemeral, gone = NULL`,
        ws,
        source,
        r.repo,
        r.name,
        labels,
        r.state,
        at,
        at,
        at,
        r.host,
        Number(r.ephemeral),
      );
      span(r, r.state);
      if (!first && !r.ephemeral) change("joined", r.name + " joined", subject);
      continue;
    }
    const steady = old.state === r.state && at - old.seen <= GAP;
    // A gap in collection is not evidence either way, so it never counts as uptime or downtime.
    if (at - old.seen <= GAP)
      db.run(
        `UPDATE spans SET "to" = ? WHERE rowid = (SELECT max(rowid) FROM spans WHERE workspace = ? AND source = ? AND repo = ? AND name = ?)`,
        at,
        ws,
        source,
        r.repo,
        r.name,
      );
    if (!steady) span(r, r.state);
    db.run(
      "UPDATE runners SET labels = ?, state = ?, since = ?, seen = ?, host = ?, ephemeral = ? WHERE workspace = ? AND source = ? AND repo = ? AND name = ?",
      labels,
      r.state,
      old.state === r.state ? old.since : at,
      at,
      r.host,
      Number(r.ephemeral),
      ws,
      source,
      r.repo,
      r.name,
    );
    const before = JSON.parse(old.labels);
    const added = r.labels.filter((l) => !before.includes(l)),
      removed = before.filter((l) => !r.labels.includes(l));
    if (added.length || removed.length)
      change(
        "labels",
        r.name +
          (added.length ? " gained " + added.join(", ") : "") +
          (added.length && removed.length ? " and" : "") +
          (removed.length ? " lost " + removed.join(", ") : ""),
        // `labels` finds the jobs that the change may have touched. `before` is what it really had.
        { ...subject, labels: [...new Set([...r.labels, ...removed])], before },
      );
  }
  for (const r of known.values()) {
    if (r.gone) continue;
    db.run(
      "UPDATE runners SET gone = ? WHERE workspace = ? AND source = ? AND repo = ? AND name = ?",
      at,
      ws,
      source,
      r.repo,
      r.name,
    );
    if (!r.ephemeral && r.seen - r.first > HOUR)
      change("left", r.name + " was removed from GitHub", {
        runner: r.name,
        labels: JSON.parse(r.labels),
        repo: r.repo,
        source,
      });
  }
}

export const job = (x) => ({
  ...x,
  workspace: undefined,
  labels: JSON.parse(x.labels),
});
export const percentile = (values, p) =>
  values.length
    ? values.sort((a, b) => a - b)[
        Math.max(0, Math.ceil(values.length * p) - 1)
      ]
    : null;

// Runners that are created for a job and removed after it: which labels they serve, how long one usually takes to
// start, and the last one seen. GitHub marks them as ephemeral. Some live for less than the time between two readings,
// so three jobs in a row on runners that were never listed for long say the same.
function onDemand(db, ws, now) {
  const marked = db
      .all(
        `SELECT source, repo, labels, name, max(seen) at, count(*) names FROM runners WHERE workspace = ? AND ephemeral = 1 GROUP BY source, repo, labels`,
        ws,
      )
      .map((r) => ({ ...r, labels: JSON.parse(r.labels) })),
    ran = db
      .all(
        `SELECT source, repo, labels, runner, created, start, "end" FROM jobs j WHERE workspace = ? AND created > ? AND start IS NOT NULL AND runner <> ''
           AND NOT EXISTS (SELECT 1 FROM runners r WHERE r.workspace = j.workspace AND r.source = j.source AND r.name = j.runner
             AND r.ephemeral = 0 AND (r.gone IS NULL OR r.seen - r.first > ?))
         ORDER BY created DESC LIMIT 300`,
        ws,
        now - 30 * DAY,
        HOUR,
      )
      .map((j) => ({ ...j, labels: JSON.parse(j.labels) })),
    // How long creating one takes, from jobs that did not have to queue for it. If another job on such a runner ended
    // while this one waited, it may only have been waiting for that place.
    usual = (jobs) => {
      const ends = jobs.flatMap((j) => j.end ?? []).sort((a, b) => a - b),
        waits = [];
      let n = 0;
      for (const j of [...jobs].sort((a, b) => a.created - b.created)) {
        while (ends[n] <= j.created) n++;
        if (!(ends[n] <= j.start)) waits.push(Math.max(0, j.start - j.created));
      }
      return waits.length < 3 ? null : percentile(waits, 0.8);
    },
    // The most that ever ran at the same time.
    most = (jobs) => {
      let n = 0,
        top = 0;
      for (const [, x] of jobs
        .flatMap((j) => [[j.start, 1], ...(j.end ? [[j.end, -1]] : [])])
        .sort((a, b) => a[0] - b[0] || a[1] - b[1]))
        top = Math.max(top, (n += x));
      return top;
    },
    lines = new Map();
  for (const j of ran) {
    if (marked.some((p) => fit(j, p))) continue;
    const key = j.source + "\n" + poolOf(j);
    (lines.get(key) || lines.set(key, []).get(key)).push(j);
  }
  return [
    ...marked.map((p) => {
      const jobs = ran.filter((j) => fit(j, p));
      return {
        source: p.source,
        repo: p.repo,
        labels: p.labels,
        // One name that registers again after each job is one machine, not a series of new ones.
        series: p.names > 1,
        usual: usual(jobs),
        most: most(jobs),
        last: { name: p.name, at: p.at },
      };
    }),
    ...[...lines.values()]
      .filter((jobs) => {
        const names = new Set(jobs.map((j) => j.runner)).size;
        return names >= 3 && jobs.length <= names * 1.5;
      })
      .map((jobs) => ({
        source: jobs[0].source,
        repo: "",
        labels: jobs[0].labels,
        series: true,
        usual: usual(jobs),
        most: most(jobs),
        last: { name: jobs[0].runner, at: jobs[0].start },
      })),
  ];
}

// Whether an ordinary runner that is away does this kind of work, although runners are, or were, also created for it.
// Created ones do it if three have started such jobs since that runner went away, or if they ran at least five of the
// last ten and one of them within a week. One or two may be somebody clearing urgent work by hand, and then the missing
// machine is still the reason that nothing starts.
function owned(db, ws, j, rows, now) {
  const away = rows.filter(
    (r) =>
      !r.ephemeral &&
      (r.gone ? r.gone > now - 7 * DAY : r.status === "offline") &&
      fit(j, r),
  );
  if (!away.length) return null;
  const lasting = new Set(
      rows
        .filter((r) => !r.ephemeral && (!r.gone || r.seen - r.first > HOUR))
        .map((r) => r.source + "\n" + r.name),
    ),
    ran = db
      .all(
        "SELECT source, repo, labels, runner, start FROM jobs WHERE workspace = ? AND source = ? AND labels = ? AND created > ? AND start IS NOT NULL AND runner <> '' ORDER BY created DESC LIMIT 60",
        ws,
        j.source,
        JSON.stringify(j.labels),
        now - 30 * DAY,
      )
      .map((x) => ({ ...x, labels: j.labels }))
      .filter((x) => away.some((r) => fit(x, r)))
      .slice(0, 10),
    made = ran.filter((x) => !lasting.has(x.source + "\n" + x.runner)),
    last = Math.max(0, ...made.map((x) => x.start)),
    since = Math.max(...away.map((r) => r.gone || r.since)),
    stand = new Set(made.filter((x) => x.start > since).map((x) => x.runner));
  return stand.size >= 3 || (made.length >= 5 && last > now - 7 * DAY)
    ? null
    : // Something did step in. It may again, so nobody has to be woken in the first minutes.
      { helped: stand.size > 0 };
}

// Runners that served a line until this week: removed from GitHub, or given other labels. One that lasted under an
// hour, or had already been offline for a day, is not missed.
const leavers = (db, ws, rows, now) => [
  ...rows
    .filter(
      (r) =>
        r.gone > now - 7 * DAY &&
        !r.ephemeral &&
        r.seen - r.first > HOUR &&
        !(r.status === "offline" && r.gone - r.since > DAY),
    )
    .map((r) => ({
      name: r.name,
      repo: r.repo,
      source: r.source,
      labels: r.labels,
      first: r.first,
      at: r.gone,
    })),
  ...db
    .all(
      "SELECT at, subject FROM changes WHERE workspace = ? AND at > ? AND kind = 'labels'",
      ws,
      now - 7 * DAY,
    )
    .flatMap(({ at, subject }) => {
      const s = JSON.parse(subject),
        // Still registered, or it is on the list above.
        r = rows.find(
          (r) =>
            !r.gone && runnerKey(r) === runnerKey({ ...s, name: s.runner }),
        );
      if (!r) return [];
      return {
        name: s.runner,
        repo: s.repo,
        source: s.source,
        labels: s.before || s.labels,
        first: r.first,
        at,
        relabelled: true,
      };
    }),
];

// Repositories that a kept runner works for: any it has taken a job from since it was marked, or before that unless it
// was passing them over at the time.
function served(db, ws, r) {
  const { at, not } = JSON.parse(r.kept);
  return db
    .all(
      "SELECT repo, max(start) last FROM jobs WHERE workspace = ? AND source = ? AND runner = ? AND start IS NOT NULL GROUP BY repo",
      ws,
      r.source,
      r.name,
    )
    .filter((x) => x.last > at || !not.includes(x.repo))
    .map((x) => x.repo);
}

// Since when somebody has been waiting in each line without a break, and when a job of that line last started. A job that
// was cancelled while it waited is not a start, and the one that took its place did not make the wait begin again.
// `asked` says the same about one repository's jobs, and only if they followed each other without any gap.
//
// `held` is for pushes with longer pauses between them. While each runner of a line is on one and the same job, no other
// could have started there, so every job of that line that gave up meanwhile waited for the same reason. Only the time in
// which somebody waited is added up.
function standing(db, ws, queued, unseen, observed, runners, running) {
  if (!queued.length) return {};
  // A job says something about this line only if each runner that could take the ones waiting now could have taken it
  // too. One that no runner had the labels for, or that belonged to another repository's runner, waited for its own reason.
  const sets = new Map(),
    able = (j) => {
      const key = [j.source, j.repo, ...j.labels].join("\n");
      if (!sets.has(key))
        sets.set(
          key,
          new Set(runners.filter((r) => !r.oneoff && takes(j, r, runners))),
        );
      return sets.get(key);
    },
    ready = readySince(db, ws, runners, observed),
    on = new Map(running.map((j) => [hostOf(j, runners), j]));
  const labels = new Map(),
    read = (x) => {
      if (!labels.has(x.labels)) labels.set(x.labels, JSON.parse(x.labels));
      return { ...x, labels: labels.get(x.labels) };
    },
    left = [
      ...db
        .all(
          `SELECT source, repo, labels, created, "end" AS left, 1 AS gave FROM jobs
             WHERE workspace = ? AND "end" > ? AND "end" <= ? AND start IS NULL AND result IS NOT 'skipped' ORDER BY "end" DESC LIMIT 2000`,
          ws,
          observed - DAY,
          observed,
        )
        .map(read),
      // This reading does not mention them. As far as anybody knows they still wait.
      ...unseen.map((j) => ({ ...j, left: observed })),
    ].sort((a, b) => b.left - a.left),
    starts = db
      .all(
        "SELECT source, repo, labels, max(start) AS start FROM jobs WHERE workspace = ? AND created > ? AND start <= ? GROUP BY source, repo, labels",
        ws,
        observed - 3 * DAY,
        observed,
      )
      .map(read),
    own = (x) => lineKey(x) + "\n" + x.repo,
    group = (list, key) => Map.groupBy(list, key),
    last = (list) => Math.max(0, ...(list || []).map((x) => x.start)),
    chain = (list, since, gap) => {
      for (const x of list || []) {
        if (x.left < since - gap) break;
        since = Math.min(since, x.created);
      }
      return since;
    },
    out = {},
    byLine = [left, starts].map((list) => group(list, lineKey)),
    byRepo = [left.filter((x) => x.gave), starts].map((list) =>
      group(list, own),
    );
  for (const [key, jobs] of group(queued, lineKey)) {
    const own = jobs.map(able),
      both = new Set(own.flatMap((set) => [...set])),
      up = [...both].filter(online),
      gone = byLine[0]
        .get(key)
        ?.filter((x) =>
          own.some((set) => [...set].every((r) => able(x).has(r))),
        ),
      start = last(
        byLine[1]
          .get(key)
          ?.filter((x) => !both.size || [...able(x)].some((r) => both.has(r))),
      ),
      // Before any of these runners was there to take it, a job waited for a machine and not for its turn.
      from = Math.min(
        ...up.map((r) =>
          Math.min(ready.get(r) ?? 0, on.get(r)?.start ?? Infinity),
        ),
      ),
      since = Math.min(
        jobs[0].created,
        Math.max(chain(gone, jobs[0].created, FOLLOWS), up.length ? from : 0),
      ),
      held = holdup(
        up.map((r) => on.get(r)),
        gone?.filter((x) => x.gave) || [],
        jobs[0].created,
        observed,
        start,
      );
    out[key] = {
      since,
      ...(held && { held }),
      ...(start && { start }),
      // It rests on a job that may have started without anybody seeing it.
      ...(since <
        chain(
          gone?.filter((x) => x.gave),
          jobs[0].created,
          FOLLOWS,
        ) && { guess: true }),
      gave: (gone || []).filter(
        (x) => x.gave && x.left > Math.max(since, start),
      ).length,
      // Somebody waited for minutes and gave up, and nothing has started since, although there was a pause after it.
      lapsed: (gone || []).some(
        (x) => x.gave && x.left > start && x.left - x.created > FRESH,
      ),
    };
  }
  for (const [key, jobs] of group(queued, own)) {
    const since = Math.max(
      chain(byRepo[0].get(key), jobs[0].created, 0),
      last(byRepo[1].get(key)),
    );
    for (const j of jobs) if (since < j.created) j.asked = since;
  }
  return out;
}

// Since when these runners have been on the jobs they are on now, how long somebody waited for them in that time, and how
// many gave up. Nothing if one of them is free, or busy with something that Relay does not see.
function holdup(on, gone, joined, observed, start) {
  if (!on.length || !on.every(Boolean)) return;
  // The line itself may have moved since, on a runner that was made for one job.
  const began = Math.max(start, ...on.map((j) => j.start)),
    spells = gone.filter((x) => x.left > began);
  if (!spells.length) return;
  let since = observed,
    waited = 0,
    to = -Infinity;
  for (const [a, b] of [
    ...spells.map((x) => [Math.max(x.created, began), x.left]),
    [Math.max(joined, began), observed],
  ].sort((a, b) => a[0] - b[0])) {
    since = Math.min(since, a);
    waited += Math.max(0, b - Math.max(a, to));
    to = Math.max(to, b);
  }
  return {
    since,
    waited,
    gave: spells.length,
    // Jobs of one push give up together.
    times: new Set(spells.map((x) => Math.round(x.left / 60000))).size,
  };
}
// Since when each runner has been there for the work it can do now, if that began within the last day: it was registered,
// came back from an outage that lasted, or got other labels.
function readySince(db, ws, runners, observed) {
  const out = new Map(),
    by = new Map(runners.map((r) => [runnerKey(r), r])),
    note = (r, at) => r && out.set(r, Math.max(out.get(r) || 0, at));
  for (const s of db.all(
    `SELECT source, repo, name, max("to") AS at FROM spans WHERE workspace = ? AND state = 'offline' AND "to" > ? AND "to" - "from" > 120000 GROUP BY source, repo, name`,
    ws,
    observed - DAY,
  ))
    note(by.get(runnerKey(s)), s.at);
  for (const c of db.all(
    "SELECT at, subject FROM changes WHERE workspace = ? AND at > ? AND kind IN ('labels', 'joined')",
    ws,
    observed - DAY,
  )) {
    const s = JSON.parse(c.subject);
    note(by.get(runnerKey({ ...s, name: s.runner })), c.at);
  }
  return out;
}

// Same shape as the private snapshot, so both modes share one live view.
export function snapshot(db, ws, now) {
  const collectors = db.all(
    "SELECT * FROM collectors WHERE workspace = ? AND revoked IS NULL AND observed IS NOT NULL",
    ws,
  );
  if (!collectors.length) return { at: null };
  const observed = Math.max(...collectors.map((c) => c.observed)),
    current = new Map(
      collectors
        .filter((c) => c.observed >= observed - FRESH)
        .map((c) => [c.source, c]),
    ),
    coverage = collectors.map((c) => JSON.parse(c.coverage)),
    sum = (k) => coverage.reduce((n, c) => n + c[k], 0);
  const active = db
    .all(
      `SELECT * FROM jobs WHERE workspace = ? AND "end" IS NULL AND status <> 'completed'`,
      ws,
    )
    .map(job);
  const seen = active.filter(
      (j) =>
        current.has(j.source) &&
        j.seen >= current.get(j.source).observed - FRESH,
    ),
    queued = seen
      .filter((j) => j.status === "queued" && !j.runner)
      .sort((a, b) => a.created - b.created),
    running = seen.filter((j) => j.status === "in_progress" && j.start);
  for (const j of running) {
    const past = db.all(
        `SELECT "end" - start AS ms, result FROM jobs WHERE workspace = ? AND repo = ? AND name = ? AND start IS NOT NULL AND "end" > ?`,
        ws,
        j.repo,
        j.name,
        now - 30 * DAY,
      ),
      well = past.filter((x) => x.result === "success").map((x) => x.ms);
    j.p95 =
      past.length >= 20
        ? percentile(
            past.map((x) => x.ms),
            0.95,
          )
        : null;
    // Too few runs for a usual time. The longest that went well still says what this job can take.
    if (!j.p95 && well.length >= 3) j.longest = Math.max(...well);
  }
  const rows = db
    .all("SELECT * FROM runners WHERE workspace = ?", ws)
    .map((r) => ({
      name: r.name,
      repo: r.repo,
      source: r.source,
      model: r.model,
      labels: JSON.parse(r.labels),
      status: !current.has(r.source)
        ? "unknown"
        : r.state === "offline"
          ? "offline"
          : "online",
      busy: r.state === "busy",
      since: r.since,
      first: r.first,
      seen: r.seen,
      gone: r.gone,
      host: r.host,
      ...(r.ephemeral && { ephemeral: true }),
      ...(r.kept && { kept: true, serves: served(db, ws, r) }),
    }))
    // 2 before 10, and the same order every time.
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name, "en", { numeric: true }) ||
        (a.repo + a.source).localeCompare(b.repo + b.source),
    );
  const live = new Set(collectors.map((c) => c.source)),
    runners = rows.filter((r) => !r.gone && live.has(r.source)),
    // Only worth working out when a job waits, or when the list of runners depends on it.
    demand =
      queued.length || !runners.length || runners.some((r) => r.ephemeral)
        ? onDemand(db, ws, now).filter((p) => live.has(p.source))
        : [];
  for (const r of runners)
    if (
      r.ephemeral &&
      demand.some(
        (p) =>
          p.series &&
          p.source === r.source &&
          p.repo === r.repo &&
          p.labels.join() === r.labels.join(),
      )
    )
      r.oneoff = true;
  const asked = new Map();
  if (demand.length)
    for (const j of queued) {
      const key = [j.source, j.repo, ...j.labels].join("\n");
      if (!asked.has(key))
        asked.set(
          key,
          demand.some((p) => fit(j, p)) && owned(db, ws, j, rows, now),
        );
      if (asked.get(key)) Object.assign(j, { own: true, ...asked.get(key) });
    }
  const n = (text, ...args) => db.get(text, ws, ...args).n,
    from = observed - 600000;
  const totals = {};
  for (const s of db.all(
    `SELECT source, repo, name, state, sum("to" - max("from", ?)) ms FROM spans WHERE workspace = ? AND "to" > ? AND state <> 'offline' GROUP BY source, repo, name, state`,
    observed - DAY,
    ws,
    observed - DAY,
  )) {
    const t = (totals[runnerKey(s)] ??= [0, 0]);
    if (s.state === "busy") t[0] += s.ms;
    t[1] += s.ms;
  }
  const waits = standing(
    db,
    ws,
    queued,
    active.filter(
      (j) => j.status === "queued" && !j.runner && !seen.includes(j),
    ),
    observed,
    runners,
    running,
  );
  // What started, or gave up, since somebody began to wait: enough to say whether each line moves.
  const begun = queued.length
    ? db
        .all(
          `SELECT source, repo, labels, runner, host, created, start, "end" FROM jobs
             WHERE workspace = ? AND created > ? AND created <= ? AND coalesce(start, "end") > ? ORDER BY coalesce(start, "end") DESC LIMIT ?`,
          ws,
          observed - 14 * DAY,
          observed,
          Math.max(
            Math.min(
              ...Object.values(waits).map((w) =>
                Math.min(w.since, w.held?.since ?? Infinity),
              ),
            ) -
              2 * 600000,
            observed - DAY,
          ),
          BEGUN,
        )
        .map((j) => ({ ...j, labels: JSON.parse(j.labels) }))
    : [];
  const recent = db
    .all(
      `SELECT * FROM jobs WHERE workspace = ? AND "end" IS NOT NULL ORDER BY "end" DESC LIMIT 60`,
      ws,
    )
    .map(job);
  const samples = db.all(
    "SELECT at, queued, busy, total, source FROM samples WHERE workspace = ? AND at > ? ORDER BY at",
    ws,
    observed - 3600000,
  );
  return {
    observed,
    runners,
    queued,
    running,
    recent,
    begun,
    waits,
    cut: begun.length === BEGUN,
    gone: rows.filter((r) => r.gone && !r.ephemeral && r.gone > now - 7 * DAY),
    left: leavers(db, ws, rows, now).filter((r) => live.has(r.source)),
    demand,
    other: seen.length - queued.length - running.length,
    incomplete:
      seen.length < active.length ||
      current.size < collectors.length ||
      coverage.some((c) => c.errors || c.pending || !c.runners),
    // Whether the runner list itself is current, which an unfinished job check does not change.
    listed:
      current.size === collectors.length && coverage.every((c) => c.runners),
    sourceErrors: sum("errors"),
    coverage: sum("fresh"),
    total: sum("total"),
    backfill: sum("backfill"),
    silent: collectors
      .filter((c) => !current.has(c.source))
      .map((c) => c.source),
    problems: collectors
      .filter((c) => c.problem)
      .map((c) => JSON.parse(c.problem)),
    events: {
      arrivals: n(
        "SELECT count(*) n FROM jobs WHERE workspace = ? AND created > ? AND created <= ?",
        from,
        observed,
      ),
      starts: n(
        "SELECT count(*) n FROM jobs WHERE workspace = ? AND start > ? AND start <= ?",
        from,
        observed,
      ),
      cancellations: n(
        `SELECT count(*) n FROM jobs WHERE workspace = ? AND start IS NULL AND result = 'cancelled' AND "end" > ? AND "end" <= ?`,
        from,
        observed,
      ),
      finished: n(
        `SELECT count(*) n FROM jobs WHERE workspace = ? AND start IS NOT NULL AND "end" > ? AND "end" <= ?`,
        from,
        observed,
      ),
    },
    totals,
    samples: merge(samples, live),
  };
}

// Several GitHub accounts report at different moments. Carry each one's last value for up to three minutes.
function merge(samples, live) {
  const last = new Map(),
    out = [];
  for (const s of samples) {
    if (!live.has(s.source)) continue;
    last.set(s.source, s);
    const now = [...last.values()].filter((x) => s.at - x.at <= FRESH);
    if (now.length < live.size && live.size > 1) continue;
    out.push([
      s.at,
      now.some((x) => x.queued == null)
        ? null
        : now.reduce((n, x) => n + x.queued, 0),
      now.reduce((n, x) => n + x.busy, 0),
      now.reduce((n, x) => n + x.total, 0),
    ]);
  }
  return out;
}
