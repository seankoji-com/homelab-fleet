// History for a chosen period: outcomes, waits, bottleneck labels, downtime and what happened after a change.
//
// A wait counts on the day it ended: when the job started, when it ended without ever starting,
// or, if it is still waiting, at the last reading that saw it. Results count on the day the job finished.
import {
  called,
  count,
  duration,
  fit,
  hostOf,
  lineKey,
  listed,
  poolOf,
  runnerKey,
} from "../lib/diagnosis.js";
import { FRESH, job, percentile } from "./observations.mjs";
const DAY = 86400000,
  WEEK = 7 * DAY,
  HOUR = 3600000,
  // Waits shorter than this are ordinary, even for a job that was cancelled.
  SHORT = 120000,
  ENOUGH = 5;
export const ranges = [7, 30, 90];
const failed = (j) => ["failure", "timed_out"].includes(j.result);
const settled = (j) => j.start ?? j.end ?? j.seen;
const waited = (j) => Math.max(0, settled(j) - j.created);
const sum = (list) => list.reduce((a, b) => a + b, 0);

export function stats(rows, from, to) {
  const inside = (t) => t != null && t > from && t <= to,
    waits = rows.filter((j) => inside(settled(j))),
    started = waits.filter((j) => j.start != null),
    never = waits.filter((j) => j.start == null && j.end != null),
    waiting = waits.filter((j) => j.start == null && j.end == null),
    done = rows.filter((j) => j.start != null && inside(j.end)),
    wait = started.map(waited);
  return {
    n: done.length,
    failed: done.filter(failed).length,
    cancelled: done.filter((j) => j.result === "cancelled").length,
    started: started.length,
    never: never.length,
    waiting: waiting.length,
    waited: sum(waits.map(waited)),
    // The part of the total spent by jobs that had not started.
    unstarted: sum([...never, ...waiting].map(waited)),
    longest: Math.max(0, ...never.map(waited)),
    pending: Math.max(0, ...waiting.map(waited)),
    wait: percentile([...wait], 0.5),
    wait95: percentile([...wait], 0.95),
    runtime: percentile(
      done.map((j) => j.end - j.start),
      0.5,
    ),
  };
}
const any = (s) => s.n + s.started + s.never + s.waiting > 0;

// How far the numbers can be trusted as a picture of now: the age of the last reading and what it left out.
function reading(db, ws, now) {
  const list = db.all(
      "SELECT source, observed, coverage FROM collectors WHERE workspace = ? AND revoked IS NULL",
      ws,
    ),
    seen = list.filter((c) => c.observed),
    fresh = new Map(
      seen
        .filter((c) => now - c.observed <= FRESH)
        .map((c) => [c.source, c.observed]),
    );
  return {
    fresh,
    at: db.get("SELECT max(observed) t FROM collectors WHERE workspace = ?", ws)
      .t,
    connected: list.length > 0,
    stale: !fresh.size,
    partial:
      fresh.size < list.length ||
      seen.some((c) => {
        const x = JSON.parse(c.coverage);
        return x.errors || x.pending || !x.runners;
      }),
    silent: list.filter((c) => !fresh.has(c.source)).map((c) => c.source),
  };
}

export function history(db, ws, now, range = 7) {
  const size = range * DAY,
    from = now - size,
    earlier = from - size,
    last = reading(db, ws, now),
    // Relay keeps 90 days, so the longest range is compared within itself: its newer half with its older half.
    span = range === 90 ? 45 * DAY : size,
    split1 = now - span,
    split0 = split1 - span;
  const rows = db
    .all(
      `SELECT * FROM jobs WHERE workspace = ? AND ("end" > ? OR "end" IS NULL)`,
      ws,
      now - 90 * DAY,
    )
    .map(job)
    // An assigned job that has not begun is neither waiting for a runner nor finished.
    .filter(
      (j) =>
        j.start != null ||
        j.end != null ||
        (!j.runner && j.status === "queued"),
    );
  const since = rows.length
    ? rows.reduce((t, j) => Math.min(t, settled(j)), now)
    : null;
  // Comparing with a period Relay mostly did not see would invent a trend.
  const enough = since != null && since <= split0 + span / 4,
    // The newer side needs readings too. Three silent days out of seven are not a quiet week.
    current = last.at != null && last.at >= now - span / 4,
    comparable = enough && current,
    whole = range !== 90;
  const step = range === 90 ? WEEK : DAY,
    bars = range === 7 ? 14 : Math.ceil(size / step);
  const days = Array.from({ length: bars }, (_, i) => {
    const until = now - i * step,
      start = range === 7 ? until - step : Math.max(from, until - step);
    return { from: start, until, ...stats(rows, start, until) };
  });
  const recent = rows.filter((j) => settled(j) > from || j.end > from);
  const split = (key, label = key, more = () => ({})) => {
    const groups = new Map(),
      old = new Map(),
      into = (map, j) =>
        (map.get(key(j)) || map.set(key(j), []).get(key(j))).push(j);
    for (const j of recent) into(groups, j);
    if (comparable) for (const j of rows) into(old, j);
    return [...groups]
      .map(([name, list]) => ({
        name,
        label: label(list[0]),
        ...more(list[0]),
        samples: [
          ...new Map(
            list.map((j) => [
              j.source + "\n" + j.repo,
              { labels: j.labels, repo: j.repo, source: j.source },
            ]),
          ).values(),
        ],
        ...stats(list, from, now),
        before:
          comparable && whole
            ? stats(old.get(name) || [], earlier, from)
            : null,
        compare: comparable
          ? {
              now: stats(old.get(name) || [], split1, now),
              before: stats(old.get(name) || [], split0, split1),
            }
          : null,
      }))
      .filter(any)
      .sort((a, b) => b.waited - a.waited || b.n - a.n)
      .slice(0, 100);
  };
  // Two accounts can ask for the same labels, and no runner serves both.
  const pools = split(
      lineKey,
      (j) => j.labels.filter((l) => l.toLowerCase() !== "self-hosted"),
      (j) => ({ name: poolOf(j), source: j.source || "" }),
    ),
    repos = split((j) => j.repo);
  const uptime = (a, b) =>
    new Map(
      db
        .all(
          `SELECT source, repo, name, sum(CASE WHEN state = 'offline' THEN min("to", ?) - max("from", ?) ELSE 0 END) down,
             sum(CASE WHEN state = 'busy' THEN min("to", ?) - max("from", ?) ELSE 0 END) busy,
             sum(min("to", ?) - max("from", ?)) observed,
             sum(state = 'offline' AND "to" - "from" > 120000) outages
           FROM spans WHERE workspace = ? AND "to" > ? AND "from" < ? GROUP BY source, repo, name`,
          b,
          a,
          b,
          a,
          b,
          a,
          ws,
          a,
          b,
        )
        .map((x) => [runnerKey(x), x]),
    );
  const up = uptime(from, now),
    past = comparable ? uptime(split0, split1) : new Map(),
    late = comparable && !whole ? uptime(split1, now) : up;
  // Removed runners stay in the periods they worked in. Ones that lasted under an hour are left out.
  const registered = db
    .all(
      "SELECT * FROM runners WHERE workspace = ? AND (gone IS NULL OR (gone > ? AND seen - first > ?))",
      ws,
      from,
      HOUR,
    )
    .map((r) => ({ ...r, labels: JSON.parse(r.labels) }));
  const jobsOf = new Map();
  let unplaced = 0;
  for (const j of rows) {
    if (j.start == null || !(j.end > from)) continue;
    const r = hostOf(j, registered);
    if (r) (jobsOf.get(r) || jobsOf.set(r, []).get(r)).push(j);
    else if (j.runner) unplaced++;
  }
  const runners = registered
    .map((r) => {
      const u = up.get(runnerKey(r)) || {
          down: 0,
          busy: 0,
          observed: 0,
          outages: 0,
        },
        mine = jobsOf.get(r) || [];
      return {
        name: r.name,
        title: called(r, registered),
        repo: r.repo,
        source: r.source,
        labels: r.labels,
        gone: r.gone,
        jobs: mine.length,
        failed: mine.filter(failed).length,
        down: u.down,
        busy: u.busy,
        observed: u.observed,
        outages: u.outages,
        before: past.get(runnerKey(r))?.down ?? null,
        recent: late.get(runnerKey(r))?.down ?? null,
      };
    })
    .sort(
      (a, b) =>
        !!a.gone - !!b.gone ||
        a.name.localeCompare(b.name, "en", { numeric: true }) ||
        (a.repo + a.source).localeCompare(b.repo + b.source),
    );
  const changes = db
    .all(
      "SELECT * FROM changes WHERE workspace = ? AND at > ? ORDER BY at DESC LIMIT 20",
      ws,
      now - 90 * DAY,
    )
    .map((c) => {
      const s = JSON.parse(c.subject),
        relevant = s.labels
          ? rows.filter((j) =>
              fit(j, { labels: s.labels, repo: s.repo, source: s.source }),
            )
          : rows;
      const old = stats(relevant, c.at - WEEK, c.at),
        after = stats(relevant, c.at, Math.min(now, c.at + WEEK)),
        seen = (x) => x.started + x.never;
      return {
        id: c.id,
        at: c.at,
        kind: c.kind,
        title: c.title,
        before: old,
        after,
        enough: seen(old) >= ENOUGH && seen(after) >= ENOUGH,
      };
    });
  const totals = stats(rows, from, now),
    // Waiting is a claim about this moment, so it needs a reading of that job from the last few minutes.
    live = rows.filter(
      (j) =>
        j.start == null &&
        j.end == null &&
        settled(j) > from &&
        j.seen >= (last.fresh.get(j.source) ?? Infinity) - FRESH,
    ).length;
  const period = {
    days: range,
    from,
    now: { ...totals, live },
    before: comparable && whole ? stats(rows, earlier, from) : null,
    compare: comparable
      ? {
          days: span / DAY,
          now: whole ? totals : stats(rows, split1, now),
          before: stats(rows, split0, split1),
        }
      : null,
    // Why there is no comparison: too little history, or too few recent readings.
    gap: comparable ? "" : enough ? "readings" : "history",
  };
  return {
    now,
    ranges,
    period,
    days,
    pools,
    repos,
    runners,
    unplaced,
    changes,
    since,
    reading: { ...last, fresh: undefined },
    finding: finding(
      period,
      pools,
      runners.filter((r) => !r.gone),
      last,
      now,
    ),
  };
}

// One plain statement of what cost the most time, and what to do about it. It reports what was seen:
// GitHub does not say why a job was cancelled, so neither does Relay.
function finding(
  { days, now: s, compare, gap: why },
  pools,
  runners,
  last,
  now,
) {
  const span = days === 7 ? "this week" : "in the last " + days + " days";
  if (!any(s))
    return {
      title: "No jobs " + span,
      text: "History fills in as jobs run.",
    };
  const top = pools[0],
    able = runners.filter((r) => top.samples.some((x) => fit(x, r))),
    down = [...able].sort((a, b) => b.down - a.down)[0],
    seen = sum(able.map((r) => r.observed - r.down)),
    load = seen ? Math.round((100 * sum(able.map((r) => r.busy))) / seen) : 0,
    share = s.waited ? Math.round((100 * top.waited) / s.waited) : 0,
    several = new Set(pools.map((x) => x.source)).size > 1,
    named = (x) =>
      (x.label.length
        ? x.label.map((l) => "`" + l + "`").join(" ")
        : "any self-hosted runner") + (several ? " in " + x.source : ""),
    label = named(top);
  // The labels behind most of the time lost by jobs that never ran. They need not be the busiest ones.
  const lost = pools
      .filter((x) => x.never)
      .sort((a, b) => b.unstarted - a.unstarted),
    // What nobody has today, which is the one part Relay can check.
    gap = (x) => {
      if (runners.some((r) => x.samples.some((j) => fit(j, r)))) return "";
      const missing = x.label.filter(
        (l) =>
          !runners.some(
            (r) =>
              r.source === x.source &&
              r.labels.some((y) => y.toLowerCase() === l.toLowerCase()),
          ),
      );
      return missing.length
        ? "No registered runner " +
            (several ? "in " + x.source + " " : "") +
            "has " +
            listed(missing.map((l) => "`" + l + "`")) +
            ". Add it to a runner that can do the work, or change `runs-on`. "
        : "No registered runner can take jobs asking for " +
            named(x) +
            ". Check labels and which repositories each runner serves. ";
    };
  const within = "19 in 20 of the jobs that started did so within ";
  const before = compare?.before,
    recent = compare?.now,
    part = days === 90,
    ratio =
      before?.wait95 && recent.wait95 != null
        ? recent.wait95 / before.wait95
        : null;
  const pace = !s.started
    ? "No job started. "
    : within +
      duration(s.wait95) +
      (!before || before.started < ENOUGH || ratio == null
        ? why === "readings"
          ? ". Too few recent readings to compare with the period before. "
          : ". There is not enough earlier history to compare. "
        : part
          ? ". The last 45 days were " +
            (ratio > 0.8 && ratio < 1.25
              ? "about the same as the 45 before. "
              : (ratio > 1 ? "slower" : "faster") +
                " than the 45 before: " +
                duration(recent.wait95) +
                " against " +
                duration(before.wait95) +
                ". ")
          : ratio > 0.8 && ratio < 1.25
            ? ", about the same as the period before. "
            : (ratio > 1 ? ", up from " : ", down from ") +
              duration(before.wait95) +
              ". ");
  const ended =
      (s.never > 1 ? "They waited up to " : "It waited ") +
      duration(s.longest) +
      (lost.length
        ? (lost.length > 1 ? ", mostly for " : " for ") + named(lost[0])
        : "") +
      ", then ended without running. ",
    stuck = s.pending >= SHORT,
    // Old readings support "was waiting", never "is".
    sure = s.live === s.waiting,
    waiting = stuck
      ? sure
        ? count(s.waiting, "job") +
          (s.waiting === 1 ? " is" : " are") +
          " still waiting, the oldest for " +
          duration(s.pending) +
          ". "
        : count(s.waiting, "job") +
          (s.waiting === 1 ? " was" : " were") +
          " waiting when last checked" +
          (last.stale && last.at
            ? ", " + duration(now - last.at) + " ago"
            : "") +
          ", the oldest for " +
          duration(s.pending) +
          " by then. "
      : "";
  const quick = s.started > 0 && s.wait95 < SHORT;
  if (quick && !stuck && !s.never)
    return { title: "Runners kept up " + span, text: pace.trim() };
  if (quick && !stuck && s.longest < SHORT)
    return {
      title: "Jobs that started did so quickly",
      text:
        pace +
        count(s.never, "job") +
        " ended before starting, after " +
        (s.never > 1 ? "at most " : "") +
        duration(s.longest) +
        ".",
    };
  const shared = able.some((r) => !r.repo);
  return {
    title:
      s.longest >= SHORT
        ? count(s.never, "job") + " never started " + span
        : "Most waiting was for " + label,
    text: (
      (s.longest >= SHORT ? ended : "") +
      waiting +
      (s.waited
        ? "Jobs asking for " +
          label +
          " waited " +
          duration(top.waited) +
          " in total, " +
          share +
          "% of all waiting. "
        : "") +
      pace +
      (down?.down > HOUR
        ? down.title + " was offline for " + duration(down.down) + "."
        : "")
    ).trim(),
    // Advice about machines that may have changed since is worse than none.
    todo: last.stale
      ? ""
      : (s.longest >= SHORT && lost.length && lost[0] !== top
          ? gap(lost[0])
          : "") +
        (!able.length
          ? gap(top)
          : down?.down > HOUR
            ? "Start with " +
              down.title +
              ": keep that machine awake before buying more hardware."
            : load >= 60
              ? "Runners for " +
                label +
                " were busy " +
                load +
                "% of the time they were online. Another one would help most."
              : "Runners for " +
                label +
                " were busy only " +
                load +
                "% of the time they were online. Check " +
                (shared ? "runner group access, " : "") +
                "approvals and concurrency limits, and whether jobs arrive in bursts, before adding hardware."),
  };
}
