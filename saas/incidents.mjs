// One incident per problem, from first sign to a truthful end.
//
//   open ──cause gone──▶ settling ──▶ closed: recovered
//    │ ▲                     └─comes back─▶ open
//    │ └──the next job gets stuck the same way
//    ├──its jobs ended, cause remains──▶ idle ──▶ closed: quiet
//    ├──the same jobs wait for a new reason──▶ still open, under the new reason
//    ├──cause fixed, jobs in line behind others──▶ "line": still open, says so, and needs nobody
//    │        └──none of them starts for an hour──▶ "stuck": needs somebody again
//    └──runner removed, collector disconnected or rule switched off──▶ closed, and never called recovered
//
// "Not mentioned" is not "recovered". Without a fresh reading of the subject, an incident stays as it is.
import { randomUUID } from "node:crypto";
import {
  count,
  diagnose,
  briefly,
  duration,
  fit,
  hostOf,
  limitOf,
  lineKey,
  listed,
  online,
  platforms,
  poolOf,
  quoted,
  refusal,
  restart,
  roughly,
  called,
  departed,
  runnerKey,
} from "../lib/diagnosis.js";
import { FRESH, job as asJob, snapshot } from "./observations.mjs";
import { dispatch } from "./notify.mjs";
import { outage } from "./messages.mjs";
import { quietDefaults, quietUntil, resting } from "./quiet.mjs";

const MINUTE = 60000,
  HOUR = 60 * MINUTE,
  DAY = 24 * HOUR,
  BLIP = 2 * MINUTE,
  // Registrations with one name count as one outage only if they were seen going offline this close together.
  TOGETHER = 5 * MINUTE,
  // How long a line may stand still behind a fixed problem before that is a problem of its own.
  STANDING = HOUR,
  // How long nothing may be waiting before Relay says that the jobs ended without running.
  LULL = 10 * MINUTE,
  // How long an unfixed problem stays open with nothing waiting on it. A repeat within that time is not news.
  KEEP = { wait: 6 * HOUR, undispatched: 6 * HOUR },
  // A problem that keeps coming back has to stay away for longer before it counts as recovered.
  AGAIN = 6 * HOUR,
  STEADY = [0, HOUR, 6 * HOUR];
export const defaults = {
  longWait: 15,
  stall: 120,
  silence: 10,
  // blocking: only when a job needs it. all: also when nothing is online. any: every runner.
  offline: "all",
  offlineAfter: 10,
  weekly: false,
  // Lines with a normal wait of their own, by account and labels: how long, who said so and when.
  lines: {},
};
export const settings = (db, ws) => {
  const own = JSON.parse(
    db.get("SELECT settings FROM workspaces WHERE id = ?", ws).settings,
  );
  return { ...defaults, ...own, quiet: { ...quietDefaults, ...own.quiet } };
};
// What a household treats as a long wait on each line that has its own limit. One that Relay worked out never undercuts
// the general limit.
export const limits = (s) =>
  Object.fromEntries(
    Object.entries(s.lines)
      .filter(([, x]) => x.minutes)
      .map(([k, x]) => [
        k,
        (x.by === "relay" ? Math.max(x.minutes, s.longWait) : x.minutes) *
          MINUTE,
      ]),
  );
const lined = (s, j) => limitOf(j, { limits: limits(s) }, s.longWait * MINUTE);
// The lines that a long-wait alert speaks for. It is more than one if the same runners hold them all up.
const linesOf = (i) => i.s.lines || [i.s.source + ":" + i.s.pool];
// The jobs an alert is about, as a line. Older alerts did not keep their labels.
const lineOf = (i) => ({
  source: i.s.source,
  labels: i.s.wants[0]?.labels || [],
  repo: i.s.wants[0]?.repo,
});
// Beside runners that work, an idle one is reported once a job has waited this long.
const beside = (ms) => Math.min(ms, HOUR);
const about = ["silent", "access"];
// While jobs are only in line, the alert still remembers what it was opened for.
const cause = (i) => i.s.origin?.kind || i.kind;
const near = (a, b) =>
  (a || []).some((x) => (b || []).some((y) => Math.abs(x - y) <= TOGETHER));

const wants = (jobs) => [
  ...new Map(
    jobs.map((j) => [
      [j.source, j.repo, poolOf(j)].join("\n"),
      { labels: j.labels, repo: j.repo, source: j.source || "" },
    ]),
  ).values(),
];
const subject = (jobs) => ({
  jobs: jobs.slice(0, 200).map((j) => j.id),
  job: jobs[0].id,
  name: jobs[0].name,
  repo: jobs[0].repo,
  source: jobs[0].source || "",
  wants: wants(jobs).slice(0, 50),
});
const waiting = (n, oldest) =>
  count(n, "job") + " waiting, oldest " + duration(oldest) + ". ";
const platform = (r) =>
  r.labels
    .map((l) => l.toLowerCase())
    .filter((l) => platforms.includes(l))
    .sort()
    .join();
// Two lines can be long at once, so a title says which one it means, by the labels that set it apart. If another
// account has a line with the same labels, only the account does.
const lineName = (j, several, twin) => {
  const own = j.labels.filter((l) => l.toLowerCase() !== "self-hosted"),
    special = own.filter((l) => !platforms.includes(l.toLowerCase())),
    named = special.length ? special : several ? own : [];
  return named.length
    ? " for " +
        listed(
          named.map((l) => "`" + l + "`"),
          4,
        ) +
        (twin && j.source ? " in " + j.source : "")
    : "";
};
// A shared name proves nothing. A shared name, the same platform and an outage seen to start at the same
// moment is one event, whether that is one machine or two on one plug.
const together = (a, b) =>
  a.name.toLowerCase() === b.name.toLowerCase() &&
  platform(a) === platform(b) &&
  a.since > a.first &&
  b.since > b.first &&
  Math.abs(a.since - b.since) <= TOGETHER;

const span = (ms) => (ms === HOUR ? "an hour" : roughly(ms));

// Whether this runner has been seen at work since then. Jobs starting elsewhere prove nothing about it.
function worked(db, ws, key, since, d) {
  const r = d.runners.find((x) => runnerKey(x) === key);
  return (
    !!r &&
    (r.busy ||
      !!db.get(
        `SELECT 1 FROM spans WHERE workspace = ? AND source = ? AND repo = ? AND name = ? AND state = 'busy' AND "to" > ? LIMIT 1`,
        ws,
        r.source,
        r.repo,
        r.name,
        since,
      ) ||
      db
        .all(
          "SELECT * FROM jobs WHERE workspace = ? AND source = ? AND runner = ? AND start > ? LIMIT 50",
          ws,
          r.source,
          r.name,
          since,
        )
        .some((j) => hostOf(asJob(j), d.runners) === r))
  );
}
// When the runners in an alert were first seen to pass jobs over. The alert itself may be older and have begun as
// something else, and work done before that says nothing about now.
const holding = (i) => i.s.holding ?? i.opened;
// Runners an alert says are not taking jobs, and that have still not been seen to take one.
const unproven = (db, ws, i, d) =>
  Object.entries(i.s.deaf || {}).filter(
    ([key]) => !kept(d, key) && !worked(db, ws, key, holding(i), d),
  );
const kept = (d, key) => d.runners.some((r) => r.kept && runnerKey(r) === key);

// Everything wrong right now, keyed by cause so the same problem never opens twice.
export function conditions(db, ws, now, open = []) {
  const s = settings(db, ws),
    found = new Map(),
    add = (key, x) =>
      found.set(key, { key, command: "", subject: {}, facts: [x.kind], ...x });
  const collectors = db.all(
    "SELECT * FROM collectors WHERE workspace = ? AND revoked IS NULL",
    ws,
  );
  for (const c of collectors) {
    const last = c.contact ?? c.created,
      quiet = now - last,
      // One machine can collect several accounts, a minute or so apart. When it stops, they all stop.
      along = collectors.some(
        (o) =>
          o !== c &&
          o.observed &&
          o.machine === c.machine &&
          now - o.contact > s.silence * MINUTE &&
          Math.abs(o.contact - last) <= TOGETHER,
      );
    if (
      c.observed &&
      (quiet > s.silence * MINUTE || (along && quiet > FRESH))
    ) {
      // The machine that runs the collector may be meant to sleep too.
      if (!resting(s.quiet, now, s.silence * MINUTE))
        add("silent:" + c.source, {
          kind: "silent",
          title:
            "No updates from " +
            c.machine +
            (collectors.length > 1 ? " for " + c.source : ""),
          why:
            "Relay last heard from it " +
            duration(quiet) +
            " ago, so the queue for " +
            c.source +
            " is unknown. Other alerts for it are paused.",
          todo: "Check that the machine is awake and online, then restart the collector:",
          command: "node relay-collector.mjs run",
          subject: {
            source: c.source,
            machine: c.machine,
            heard: last,
            names: [c.source],
          },
        });
    } else if (c.problem) {
      const p = JSON.parse(c.problem);
      if (p.code === "clock") continue;
      // These usually pass on their own. Only a lasting gap is worth a message.
      if (
        ["rate", "network"].includes(p.code) &&
        now - (c.observed ?? c.created) <= s.silence * MINUTE
      )
        continue;
      add("access:" + c.source, {
        kind: "access",
        title: "The collector can’t read " + c.source,
        why: p.message,
        todo: "Fix this on " + c.machine + ". Check it with:",
        command: "node relay-collector.mjs check",
        subject: { source: c.source },
      });
    }
  }
  const d = snapshot(db, ws, now);
  if (!d.observed || now - d.observed > s.silence * MINUTE)
    return { found, s, d: null };
  d.limits = limits(s);
  const at = d.observed,
    most = (j) => lined(s, j),
    diag = diagnose(d, at, s.longWait * MINUTE, s.stall * MINUTE),
    off = new Map(
      d.runners
        .filter((r) => r.status === "offline")
        .map((r) => [runnerKey(r), r]),
    ),
    outages = [],
    held = new Map(),
    slow = new Map(),
    gone = new Map(),
    into = (map, key, a) => (map.get(key) || map.set(key, []).get(key)).push(a);
  for (const a of diag.actions) {
    const x = {
      kind: a.kind,
      title: a.title,
      why: waiting(a.jobs.length, a.oldest) + a.why,
      todo: a.todo,
      command: a.command || "",
      subject: subject(a.jobs),
      facts: [a.group],
    };
    const source = a.jobs[0].source || "";
    if (a.deaf?.length) {
      // With nothing else to run them, jobs that an idle runner passes over are a problem at once. Beside runners that
      // work they are only in line, so they wait as long as any other before anybody hears of it. Once they have, the
      // alert stays while jobs pass that runner by.
      const old = idleAlert(open, source);
      if (
        a.blocked ||
        a.jobs.some(
          (j) =>
            at - Math.min(j.created, j.asked ?? Infinity) > beside(most(j)),
        ) ||
        (old && (!old.idle || at - old.idle < LULL))
      )
        into(held, "undispatched:" + source, a);
    } else if (a.kind === "lost")
      outages.push({ sets: [a.runners], lost: [a] });
    else if (a.kind === "offline") {
      const since = Math.max(...a.runners.map((k) => off.get(k)?.since ?? at)),
        // Runners made for one job have done this since the machine went off. The page names the machine at once, but
        // the message waits as long as one of them usually may take.
        soon =
          a.jobs.every((j) => j.helped && at - j.created < 5 * MINUTE) &&
          !open.some(
            (i) =>
              !i.clearing && i.s.members.some((k) => a.runners.includes(k)),
          );
      if (at - since >= BLIP && !soon)
        outages.push({ sets: [a.runners], need: [a] });
    } else if (a.kind === "slow")
      into(slow, "slow:" + source + ":" + a.jobs[0].run, a);
    else if (a.kind === "unmatched") {
      // "No runners are registered" already covers every label.
      if (open.some((i) => i.kind === "none" && i.s.source === source))
        continue;
      if (!a.lost) add(a.group, x);
      else if (a.oldest >= BLIP)
        into(gone, "gone:" + source + ":" + a.lost.name, a);
    }
  }
  for (const [key, list] of slow) {
    const jobs = list.flatMap((a) => a.jobs);
    // The alert about the jobs waiting behind it has named it from the start, and asked for the same thing to be checked.
    if (
      !open.some((i) => i.key === key) &&
      jobs.every((j) =>
        open.some(
          (i) =>
            i.kind === "wait" &&
            !i.muted &&
            !i.s.hushed &&
            i.s.holders?.includes(j.id),
        ),
      )
    )
      continue;
    add(key, {
      kind: "slow",
      title:
        jobs.length === 1
          ? list[0].title
          : jobs.length +
            " jobs in one run are taking far longer than usual, including " +
            jobs[0].name,
      why: list[0].why,
      todo: list[0].todo,
      subject: subject(jobs),
    });
  }
  // One hold at GitHub usually affects several repositories at once, so this is one alert. Each runner and
  // repository in it is news once, or a second machine that stops listening would hide behind the first.
  for (const [key, list] of held) {
    const old = idleAlert(open, key.slice("undispatched:".length));
    add(
      key,
      heldBack(
        list,
        diag,
        at,
        old,
        (k) => (old ? worked(db, ws, k, holding(old), d) : false),
        (k) => kept(d, k),
      ),
    );
  }
  for (const [key, list] of gone) {
    const jobs = list.flatMap((a) => a.jobs);
    add(key, {
      kind: "unmatched",
      title:
        list.length === 1
          ? list[0].title
          : list[0].lost.name +
            " is no longer registered in " +
            listed(list.map((a) => a.lost.repo || a.lost.source)),
      why:
        waiting(jobs.length, Math.max(...list.map((a) => a.oldest))) +
        list[0].why,
      todo: list[0].todo,
      subject: subject(jobs),
      facts: [key],
    });
  }
  // Long waits are grouped by labels, because the set of busy runners changes from minute to minute.
  const pools = new Map(),
    lane = (j) => "wait:" + lineKey(j);
  for (const j of d.queued) {
    const x = diag.causes.get(j.id);
    // Beside an idle runner that takes nothing, the line is part of that problem.
    if (
      x.kind === "busy" &&
      !x.deaf.length &&
      (at - j.created > most(j) || diag.lines.get(lineKey(j)).overdue)
    )
      into(pools, lane(j), [j, x]);
  }
  // Whether a line gets longer. The page and the messages say so in the same words.
  const flow = (j) => {
    const rows = db
        .all(
          `SELECT labels, created, start, "end" FROM jobs WHERE workspace = ? AND source = ? AND created > ?`,
          ws,
          j.source || "",
          at - 3 * DAY,
        )
        .filter((x) => poolOf(asJob(x)) === poolOf(j)),
      came = rows.filter((x) => x.created > at - HOUR && x.created <= at),
      went = rows.filter((x) => x.start > at - HOUR && x.start <= at),
      // Left without starting. That makes the line shorter, but it is not work done.
      gave = rows.filter(
        (x) => x.start == null && x.end > at - HOUR && x.end <= at,
      );
    return {
      grows: came.length > went.length + gave.length,
      stands: !went.length,
      text:
        " In the last hour " +
        came.length +
        " joined this line" +
        (gave.length ? ", " : " and ") +
        went.length +
        " started" +
        (gave.length ? " and " + gave.length + " gave up waiting" : "") +
        ".",
    };
  };
  // One alert for several lines behind the same runners. It names the runners, because those are what the lines share.
  const jointly = (keys, set, shared) => {
    const parts = keys.map((k) => pools.get(k)),
      all = parts.flat().sort(([a], [b]) => a.created - b.created),
      lines = parts.map(([[j]]) => diag.lines.get(lineKey(j))),
      // The line it was opened for decides what is long, as it did then.
      [[[j, x]]] = parts,
      moves = diag.lines.get(lineKey(j)),
      runners = d.runners.filter((r) => set.has(runnerKey(r))),
      names = listed(
        runners.map((r) => called(r, d.runners)),
        4,
      ),
      one = runners.length === 1,
      held = lines.every((l) => l.held),
      stalled = lines.some((l) => l.overdue),
      stood = Math.max(...lines.map((l) => l.stood)),
      gave = lines.reduce((n, l) => n + (l.stale ? l.gave : 0), 0),
      size = lines.reduce((n, l) => n + l.jobs.length, 0),
      minutes = Math.round(most(j) / MINUTE) + " minutes",
      [first] = all[0];
    return {
      kind: "wait",
      title: held
        ? "Nothing new has started on " + names + " for over " + minutes
        : count(all.length, "job") +
          " for " +
          names +
          " waiting over " +
          minutes,
      why:
        "Jobs" +
        parts.map(([[j]]) => lineName(j, true, shared(j))).join(", and jobs") +
        ", wait for " +
        (one ? "the same runner. " : "the same runners. ") +
        (moves.holding && !x.made ? moves.holding + " " : "") +
        (gave ? count(gave, "earlier job") + " gave up while waiting. " : "") +
        "Oldest now is " +
        first.name +
        ", " +
        duration(at - first.created) +
        " so far. " +
        size +
        " jobs are waiting in all. " +
        (moves.holding && !x.made ? "" : x.title + ". ") +
        x.why,
      todo:
        held && !x.made && !x.spare
          ? "Check what " +
            names +
            (one ? " is" : " are") +
            " running. If it has stopped, cancel it in GitHub or restart that runner’s service. If it is just long, " +
            (x.command
              ? x.todo[0].toLowerCase() + x.todo.slice(1)
              : "add another runner that can take these jobs.")
          : x.todo,
      command: x.command || "",
      subject: {
        ...subject(all.map(([j]) => j)),
        pool: poolOf(j),
        left: x.left || [],
        twin: shared(j),
        lines: keys.map(named),
        holders: moves.holders,
        stalled: stalled ? at - stood : undefined,
      },
      size,
      paced: true,
      // What is learned from it is learned for the line it goes by, from the jobs of that line.
      calm: !x.command && !x.made && !stalled,
      peak: stalled ? stood : at - j.created,
      stood,
      label: " for " + names,
    };
  };
  // The earliest "it is back, and Relay tells you if nothing starts" that is still the last word on some route.
  const promised = (id) => {
    const last = new Map(
      db
        .all(
          "SELECT d.channel, d.delivered, k.event FROM covers k JOIN deliveries d ON d.id = k.delivery WHERE k.incident = ? AND d.delivered IS NOT NULL ORDER BY d.delivered, d.rowid",
          id,
        )
        .map((r) => [r.channel, r]),
    );
    return Math.min(
      ...[...last.values()]
        .filter((r) => r.event === "eased")
        .map((r) => r.delivered),
    );
  };
  for (const x of inLine(open, d, diag, s, at, held, promised)) {
    add(x.key, x);
    // What the backlog of a fixed problem still waits for has been said once.
    for (const key of x.pools)
      if (!open.some((i) => i.key === key)) pools.delete(key);
  }
  // Lines behind runners that are all held by the same jobs have one cause and one thing to check, so they share an alert.
  // Once they do they keep it, or the backlog would be reported again when the runners are free.
  const groups = [],
    named = (key) => key.slice("wait:".length);
  for (const [key, list] of pools) {
    const g = {
        keys: [key],
        runners: new Set(list.flatMap(([, x]) => x.runners)),
        held: diag.lines.get(named(key)).held,
      },
      kin = groups.filter(
        (o) =>
          [...o.runners].some((r) => g.runners.has(r)) &&
          ((o.held && g.held) ||
            open.some(
              (i) =>
                i.kind === "wait" &&
                [key, ...o.keys].every((k) => linesOf(i).includes(named(k))),
            )),
      );
    for (const o of kin) {
      g.keys.unshift(...o.keys);
      o.runners.forEach((r) => g.runners.add(r));
      g.held &&= o.held;
      groups.splice(groups.indexOf(o), 1);
    }
    groups.push(g);
  }
  const several =
    new Set([
      ...pools.keys(),
      ...open.filter((i) => i.kind === "wait").map((i) => i.key),
    ]).size > 1;
  // The same labels in two accounts are two lines, and without the account their alerts would look the same.
  const known = new Set([
      ...pools.keys(),
      ...[...diag.lines.keys()].map((k) => "wait:" + k),
      ...open.filter((i) => i.kind === "wait").map((i) => i.key),
    ]),
    shared = (j) =>
      [...known].some((k) => k !== lane(j) && k.endsWith(":" + poolOf(j)));
  for (const g of groups) {
    // An alert that is open for one of these lines carries on, also while only another one of its lines waits. So does one
    // about the very jobs that hold these runners now, or lines that take turns would each report them.
    const own = g.keys.map(named),
      holders = diag.lines.get(own[0]).holders,
      kept = [
        (i) => g.keys.includes(i.key),
        (i) => linesOf(i).some((l) => own.includes(l)),
        (i) =>
          g.held &&
          i.s.holders?.length &&
          i.s.holders.every((id) => holders.includes(id)),
      ]
        .map((test) => open.find((i) => i.kind === "wait" && test(i)))
        .find(Boolean),
      key = kept?.key || g.keys[0];
    if (g.keys.length > 1) {
      // Its own line first, so the words do not change places from one reading to the next.
      g.keys.sort((a, b) => (b === key) - (a === key));
      add(key, jointly(g.keys, g.runners, shared));
      continue;
    }
    const list = pools.get(g.keys[0]),
      [j, x] = list[0],
      twin = shared(j),
      repos = new Set(list.map(([j]) => j.repo)).size,
      size = d.queued.filter((o) => own.includes(lineKey(o))).length,
      moves = diag.lines.get(lineKey(j)),
      // A reading that left jobs out can't say what joined or started.
      // Every job here gave up before its time, for example because a newer push cancelled it. None of them waited for
      // long, and still nothing starts.
      stalled = moves.overdue,
      waited = stalled ? moves.stood : at - j.created,
      pace =
        waited >= HOUR && (size > 1 || stalled) && !d.incomplete
          ? flow(j)
          : null,
      stood =
        (moves.sure
          ? "Nothing in this line has started for "
          : "Relay has seen nothing in this line start for ") +
        briefly(moves.stood) +
        ". ";
    add(key, {
      kind: "wait",
      title: stalled
        ? (moves.sure ? "Nothing" : "No job") +
          lineName(j, several || twin, twin) +
          (moves.sure
            ? " has started for over "
            : " was seen to start for over ") +
          Math.round(most(j) / MINUTE) +
          " minutes"
        : count(list.length, "job") +
          lineName(j, several || twin, twin) +
          " waiting over " +
          Math.round(most(j) / MINUTE) +
          " minutes",
      why:
        (stalled
          ? stood +
            (moves.gave
              ? count(moves.gave, "earlier job") +
                " gave up while waiting" +
                (moves.paused
                  ? ", and nobody waited for part of that time. "
                  : ". ")
              : "") +
            "Oldest now is "
          : "Oldest is ") +
        j.name +
        ", " +
        duration(at - j.created) +
        " so far. " +
        (pace || stalled
          ? ""
          : moves.moved && !moves.still
            ? moves.ahead
              ? "The last job its runners took was an older one, " +
                briefly(moves.stood) +
                " ago. "
              : "The last start in this line was " +
                briefly(moves.stood) +
                " ago. "
            : stood) +
        (moves.passed
          ? "Its runners took " +
            count(moves.passed, "newer job") +
            " with other labels first. "
          : "") +
        (size > list.length ? size + " jobs are in this line. " : "") +
        (repos > 1 ? "They are in " + repos + " repositories. " : "") +
        (moves.holding && !x.made ? moves.holding : x.title + ".") +
        " " +
        x.why +
        (pace ? pace.text : ""),
      todo:
        (pace?.stands || stalled) && !x.made && !x.spare
          ? // A line in which nothing starts is stuck behind something, and more hardware would only hide that.
            (stalled ? "" : "Nothing in this line has started for an hour. ") +
            "Check what " +
            listed(
              x.runners.map((k) =>
                called(
                  d.runners.find((r) => runnerKey(r) === k),
                  d.runners,
                ),
              ),
              4,
            ) +
            (x.runners.length === 1 ? " is" : " are") +
            " running. If it has stopped, cancel it in GitHub or restart that runner’s service. If it is just long, " +
            (x.command
              ? x.todo[0].toLowerCase() + x.todo.slice(1)
              : "add another runner with " + quoted(j.labels) + ".")
          : pace?.grows && !x.command && !x.made && !x.spare
            ? "More jobs join this line than leave it. Add another runner with " +
              quoted(j.labels) +
              ", or cancel runs you no longer need."
            : x.todo,
      command: x.command || "",
      subject: {
        ...subject(list.map(([j]) => j)),
        pool: poolOf(j),
        left: x.left || [],
        twin,
        lines: own,
        holders: moves.holders,
        // Since when nothing has started, if no job was there for all of that time.
        stalled: stalled ? at - moves.stood : undefined,
      },
      size,
      paced: true,
      // Nothing was wrong with the runners that are left, so this may be an ordinary busy moment. A line that only gets
      // shorter because its jobs give up is not one.
      calm: !x.command && !x.made && !stalled && key === g.keys[0],
      peak: waited,
      stood: moves.stood,
      label: lineName(j, true, twin),
    });
  }

  // With every runner of an account offline, the next job is stuck whatever it needs. A blocked job says so itself.
  const blocked = (source) =>
    outages.some((o) =>
      o.sets.flat().some((k) => off.get(k)?.source === source),
    );
  const calm = resting(s.quiet, at, s.offlineAfter * MINUTE),
    dark = [];
  if (s.offline !== "blocking" && !calm)
    for (const source of new Set(d.runners.map((r) => r.source))) {
      const all = d.runners.filter((r) => r.source === source && !r.oneoff);
      if (
        !all.length ||
        all.some((r) => r.status !== "offline") ||
        blocked(source)
      )
        continue;
      const since = Math.max(...all.map((r) => r.since));
      if (at - since >= s.offlineAfter * MINUTE)
        dark.push({ sets: [all.map(runnerKey)], dark: { source, all, since } });
    }
  outages.push(...dark);
  if (s.offline === "any" && !calm)
    for (const [key, r] of off)
      if (
        !r.oneoff &&
        at - r.since >= s.offlineAfter * MINUTE &&
        !outages.some((o) => o.sets.flat().includes(key))
      )
        outages.push({ sets: [[key]], down: r });

  // Fold outages that share a runner, belong to one event, or already belong to one open incident.
  for (const o of outages)
    o.members = new Set(
      o.sets
        .flat()
        .flatMap((k) => [
          k,
          ...(off.has(k)
            ? [...off]
                .filter(([, r]) => together(r, off.get(k)))
                .map(([k]) => k)
            : []),
        ]),
    );
  const ties = [
    ...outages.map((o) => o.members),
    ...open
      .filter((i) => outage(cause(i)))
      .map((i) => new Set(i.s.members.filter((k) => off.has(k)))),
  ];
  const events = [];
  for (const o of outages) {
    const linked = ties.filter((t) => [...t].some((k) => o.members.has(k))),
      reach = new Set(linked.flatMap((t) => [...t])),
      same = events.filter((e) => [...e.reach].some((k) => reach.has(k)));
    const e = { list: [o], reach };
    for (const x of same) {
      e.list.unshift(...x.list);
      x.reach.forEach((k) => e.reach.add(k));
      events.splice(events.indexOf(x), 1);
    }
    events.push(e);
  }
  for (const { list } of events) {
    const x = describe(list, d, off, at);
    add(x.key, x);
  }
  d.lines = diag.lines;
  return { found, s, d };
}

// The alert that already speaks for idle runners of an account, if there is one.
const idleAlert = (open, source) => {
  const all = open.filter((i) => i.s.slots && i.s.source === source);
  return all.find((i) => i.kind === "undispatched") || all[0];
};
// Jobs that idle runners have not taken, by the runner each one was matched to, and the jobs in line behind them.
// `old` is the alert that already covers them, if any, `proven` says whether a runner has been seen at work since the
// hold began, and `aside` whether the household keeps it idle.
function heldBack(list, diag, at, old, proven, aside) {
  const jobs = list
      .flatMap((a) => a.jobs)
      .sort((a, b) => a.created - b.created),
    of = (j) => {
      const x = diag.causes.get(j.id);
      return {
        ...x,
        slot: x.slot || x.deaf[0],
        slotName: x.slotName || x.names[0],
      };
    },
    passed = jobs.filter((j) => diag.causes.get(j.id).kind === "undispatched"),
    // For a moment the oldest job can seem to have somewhere to go. The rest of the line still stands.
    known = passed.length ? passed : jobs.slice(0, 1),
    line = list.some((a) => !a.blocked),
    before = old?.s.slots || {},
    by = new Map(),
    slots = {},
    labels = {};
  for (const j of known) {
    const x = of(j);
    (by.get(x.slot) || by.set(x.slot, []).get(x.slot)).push([j, x]);
  }
  // Which idle runner a job is matched to can change while nothing else does. That is not a second runner failing,
  // so a job keeps the runner it was first reported with, and a new job stands for one not named yet.
  const taken = new Set(
    known.flatMap((j) => (before[j.id] ? [before[j.id][0]] : [])),
  );
  for (const j of known) {
    const x = of(j),
      spare = [...by].find(([k]) => !taken.has(k))?.[1][0][1];
    slots[j.id] =
      before[j.id] ||
      (taken.has(x.slot) && spare
        ? [spare.slot, spare.slotName]
        : [x.slot, x.slotName]);
    taken.add(slots[j.id][0]);
  }
  // A runner stays under suspicion until it is seen to take a job, even while nothing waits on it.
  const deaf = Object.fromEntries(
    Object.entries({
      ...old?.s.deaf,
      ...Object.fromEntries(Object.values(slots)),
    }).filter(([k]) => !aside(k) && !proven(k)),
  );
  for (const [key, name] of Object.values(slots))
    labels["runner:" + key] = name;
  const held = [...by.values()].sort(([[, a]], [[, b]]) =>
      a.slotName.localeCompare(b.slotName, "en", { numeric: true }),
    ),
    names = held.map((l) => l[0][1].slotName),
    [first] = held[0],
    repos = [...new Set(jobs.map((j) => j.repo))],
    own = known.every((j) => of(j).own),
    behind = jobs.length - known.length,
    also = Object.values(deaf).filter((n) => !names.includes(n));
  // Once a runner is known not to take jobs, more repositories waiting on it are the same problem. If it does work
  // and still passes a repository over, the repository is the problem, because a runner group refuses one at a time.
  const facts = Object.keys(labels);
  for (const j of known) {
    labels["repo:" + j.repo] = j.repo;
    if (!deaf[slots[j.id][0]]) facts.push("repo:" + j.repo);
  }
  const base = {
    kind: "undispatched",
    subject: {
      ...subject(jobs),
      slots,
      names,
      deaf,
      // Kept idle on purpose, but passing over work that it has done before.
      reserved: line
        ? Object.fromEntries(Object.values(slots).filter(([k]) => aside(k)))
        : {},
      line,
      holding: old ? holding(old) : at,
    },
    facts: ["hold", ...new Set(facts)],
    // Named in the message all the same, so they are not news later. That includes the long line beside it.
    known: [...repos.map((r) => "repo:" + r), ...(line ? ["wait"] : [])],
    labels,
    size: jobs.length,
    paced: line,
  };
  const tail = also.length
      ? " " +
        listed(also) +
        (also.length === 1 ? " has" : " have") +
        " not been seen to take a job either since this was reported."
      : "",
    // Only a runner that a whole organisation shares can be kept from some of its repositories.
    // One that is kept idle already is not asked about again. What may have changed is which work it is kept for.
    open = held
      .filter((l) => !aside(l[0][1].slot))
      .map((l) => l[0][1].slotName),
    meant =
      !line || own
        ? ""
        : open.length
          ? " If " +
            listed(open, 4) +
            (open.length === 1 ? " is" : " are") +
            " meant to stay idle, say so on this alert’s page."
          : " If " +
            listed(names, 4) +
            (names.length === 1 ? " is" : " are") +
            " no longer meant to run work from " +
            listed(repos, 4) +
            ", say so on this alert’s page.";
  if (held.length === 1) {
    const a = list.find((a) => a.jobs.includes(first[0])),
      advice = a.todo.replace("this repository", listed(repos, 6));
    return {
      ...base,
      title:
        jobs.length === 1 && passed.length
          ? first[1].title
          : refusal(names, jobs.length),
      why: waiting(jobs.length, at - jobs[0].created) + first[1].why + tail,
      // The command, if any, belongs right after the advice.
      todo: a.command ? meant.trim() + (meant && " ") + advice : advice + meant,
      command: a.command || "",
    };
  }
  return {
    ...base,
    title: refusal(names, jobs.length),
    why:
      waiting(jobs.length, at - jobs[0].created) +
      held
        .slice(0, 6)
        .map(
          ([[j, x], ...more]) =>
            x.slotName +
            (x.free == null ? "" : ", free for " + duration(x.free) + ",") +
            " has not taken " +
            j.name +
            " (" +
            j.repo +
            ")" +
            (more.length ? " or " + count(more.length, "other job") : "") +
            ". ",
        )
        .join("") +
      (held.length > 6
        ? held.length - 6 + " more runners are the same. "
        : "") +
      (behind
        ? count(behind, "more job") +
          (behind === 1 ? " is" : " are") +
          " in line behind them. "
        : "") +
      "The runners may have stopped listening, or GitHub may be holding the jobs back." +
      tail,
    todo:
      (own
        ? "On each machine, check that its service is still listening: " +
          listed(
            held.map(([[j, x]]) => x.slotName + " for " + j.repo),
            6,
          ) +
          ". Its log is in the runner’s `_diag` folder. Then check in GitHub for a required approval or a concurrency limit."
        : "On each machine, check that its service is still listening (its log is in the runner’s `_diag` folder). If it is, check in GitHub that the runner group allows " +
          listed(repos, 6) +
          ", then approvals and concurrency limits.") + meant,
  };
}

// Alerts whose cause has gone while their jobs still wait, like any other job, for a runner to be free.
// The page changes with the same reading. It is not "recovered" until the last of those jobs has started.
function inLine(open, d, diag, s, at, held, promised) {
  const out = [],
    queue = new Map(d.queued.map((j) => [j.id, j])),
    seen = new Set([...d.running, ...d.recent].map((j) => j.id));
  for (const i of open) {
    const was = cause(i);
    if (
      !["offline", "unmatched", "undispatched"].includes(was) ||
      // Another job of this account is held back right now, and that is the news.
      (was === "undispatched" && held.has("undispatched:" + i.s.source))
    )
      continue;
    const left = i.s.jobs
        .map((id) => queue.get(id))
        .filter(Boolean)
        .sort((a, b) => a.created - b.created),
      kinds = left.map((j) => diag.causes.get(j.id));
    if (
      !left.length ||
      kinds.some((x) => !["busy", "ready"].includes(x.kind)) ||
      // Still in line behind an idle runner that takes nothing.
      (was === "undispatched" && kinds.some((x) => x.deaf?.length)) ||
      // A job that this reading does not mention may still be stuck the old way.
      (d.incomplete && i.s.jobs.some((id) => !queue.has(id) && !seen.has(id)))
    )
      continue;
    const [first] = left,
      [x] = kinds,
      allow = Math.max(lined(s, first), STANDING),
      busy = left.filter((j, n) => kinds[n].kind === "busy"),
      since = (i.s.origin && i.s.since) || at,
      pools = [
        ...new Set(
          busy.map((j) => "wait:" + (j.source || "") + ":" + poolOf(j)),
        ),
      ],
      // When one of these very jobs last started. Others starting says nothing about them.
      started = Math.max(
        i.s.started || 0,
        ...[...d.running, ...d.recent]
          .filter((j) => i.s.jobs.includes(j.id))
          .map((j) => Math.min(j.start || 0, at)),
      ),
      // The hour runs from the fix. If the machine bounced since a route was last told that it is back, and that
      // route never heard of the bounce, it runs from what the route was told.
      moved = Math.max(
        Math.min(i.kind === "stuck" ? i.s.moved : since, promised(i.id)),
        started,
      ),
      still = was !== "undispatched" && busy.length > 0 && at - moved > allow;
    // A long wait that Relay cannot call fixed is a problem in its own right.
    if (
      was === "undispatched" &&
      busy.some((j) => at - j.created > lined(s, j))
    )
      continue;
    const up = d.runners.filter((r) => online(r) && fit(first, r)),
      able = up.find((r) => r.busy) || up[0],
      names = listed(i.s.names || [], 4),
      many = (i.s.names || []).length > 1,
      back =
        was === "offline" &&
        i.s.sets.every((set) =>
          set.some((k) =>
            d.runners.some((r) => runnerKey(r) === k && online(r)),
          ),
        ),
      working =
        back &&
        d.runners.some((r) => r.busy && i.s.members.includes(runnerKey(r))),
      these = left.length === 1 ? first.name : "these jobs",
      resumed = still ? undefined : i.kind === "stuck" ? at : i.s.resumed,
      // What the runner is doing instead, which may be work in a repository that nobody checks for Relay.
      job = able.busy && d.running.find((j) => hostOf(j, d.runners) === able),
      doing = !able.busy
        ? ""
        : job
          ? called(able, d.runners) +
            " is running " +
            job.name +
            ", for " +
            duration(at - job.start) +
            " so far" +
            (job.p95
              ? ". 19 of 20 past runs finished within " + duration(job.p95)
              : "") +
            "."
          : called(able, d.runners) +
            " is busy with a job that Relay can’t see. It may belong to a repository that is not being checked.",
      rest = busy.length
        ? count(left.length, "job") +
          (left.length === 1 ? " is" : " are") +
          " still in line."
        : (left.length === 1 ? first.name : left.length + " jobs") +
          " should start shortly.",
      fixed = "“" + (i.s.origin || i).title + "” is fixed. ",
      carry = {
        ...i.s,
        job: first.id,
        name: first.name,
        since,
        moved,
        started,
        resumed,
        back: since,
        queued: i.s.queued || busy.length > 0,
        origin: i.s.origin || {
          kind: i.kind,
          key: i.key,
          title: i.title,
          why: i.why,
          todo: i.todo,
          command: i.command,
        },
        returned: undefined,
      };
    if (still) {
      out.push({
        key: "stuck:" + i.id,
        kind: "stuck",
        line: i,
        pools,
        title:
          (back
            ? names + (many ? " are" : " is") + " back"
            : called(able, d.runners) + " can run " + these) +
          ", but " +
          (left.length === 1
            ? first.name + " has"
            : left.length + " jobs have") +
          " been stuck in line for over " +
          span(allow),
        why:
          fixed +
          waiting(left.length, at - first.created) +
          (left.length === 1 ? "It has" : "None of them has") +
          " started for " +
          duration(at - moved) +
          ". " +
          (doing || x.title + ". " + x.why),
        todo: job
          ? "Open " +
            job.name +
            " in GitHub. If its output has stopped, cancel it. If it is still working, the line moves when it ends."
          : "On " +
            called(able, d.runners) +
            ", check what it is running. If that has stopped, cancel the job in GitHub or restart the runner’s service.",
        command: "",
        facts: ["stall"],
        subject: carry,
      });
      continue;
    }
    out.push({
      key: "line:" + i.id,
      kind: "line",
      line: i,
      pools: was === "undispatched" ? [] : pools,
      title:
        (back
          ? names +
            (many ? " are" : " is") +
            " back" +
            (working ? " and working" : "")
          : was === "undispatched"
            ? x.title
            : called(able, d.runners) + " can run " + these + " now") +
        ". " +
        rest,
      why:
        (was === "undispatched" ? "" : fixed) +
        "Oldest is " +
        first.name +
        ", " +
        duration(at - first.created) +
        " so far. " +
        (busy.length
          ? (able.busy && !job && was !== "undispatched"
              ? doing
              : x.title + ".") +
            " " +
            x.why
          : "") +
        (was === "offline" && !back
          ? " " + names + (many ? " are" : " is") + " still offline."
          : ""),
      todo:
        was === "undispatched"
          ? "If it still waits once " +
            called(able, d.runners) +
            " is free, check in GitHub for a required approval or a concurrency limit."
          : // What else is wrong is added once everything has been looked at.
            "Relay tells you when " +
            (left.length === 1 ? "it has" : "the last of them has") +
            " started, or if " +
            (left.length === 1 ? "it does not" : "none of them does") +
            " for " +
            span(allow) +
            ".",
      command: "",
      facts: ["line"],
      subject: carry,
      fixed: was !== "undispatched",
      busy: busy.length > 0,
      turned: back,
      stall: moved + allow,
    });
  }
  return out;
}

// One outage in words, however many registrations and jobs it covers.
function describe(list, d, off, at) {
  const sets = [
      ...new Map(
        list.flatMap((o) => o.sets).map((s) => [s.join(), s]),
      ).values(),
    ],
    need = list.flatMap((o) => o.need || []),
    lost = list.flatMap((o) => o.lost || []),
    members = [...new Set(list.flatMap((o) => [...o.members]))],
    direct = [...new Set(sets.flat())],
    rows = direct.map((k) => off.get(k)).filter(Boolean),
    jobs = need.flatMap((a) => a.jobs).sort((a, b) => a.created - b.created),
    cut = lost.flatMap((a) => a.jobs),
    kind = need.length
      ? "offline"
      : lost.length
        ? "lost"
        : list[0].dark
          ? "dark"
          : "down";
  const sources = [
      ...new Set(members.map((k) => off.get(k)?.source).filter(Boolean)),
    ],
    first = rows[0],
    plain = [...new Set(rows.map((r) => r.name))],
    // Only going offline while Relay watched says when it happened.
    falls = [
      ...new Set(
        members
          .map((k) => off.get(k))
          .filter((r) => r && r.since > r.first)
          .map((r) => r.since),
      ),
    ].slice(0, 50),
    base = {
      kind,
      key: kind + ":" + [...direct].sort().join(),
      // A runner already named as offline is not news again. A job that needs it is, if no job did before.
      facts: [
        ...members.map((k) => "off:" + k),
        ...(kind === "down" ? [] : ["need"]),
      ],
      subject: {
        ...(jobs.length || cut.length
          ? subject(jobs.length ? jobs : cut)
          : { jobs: [], wants: [], repo: first?.repo, source: sources[0] }),
        jobs: jobs.slice(0, 200).map((j) => j.id),
        lost: cut.map((j) => j.id),
        sets,
        members,
        sources,
        falls,
        // Other machines that went at about the same time. They may be part of it, or not.
        spare: [...off]
          .filter(
            ([k, r]) =>
              !r.oneoff &&
              !members.includes(k) &&
              r.since > r.first &&
              near(falls, [r.since]),
          )
          .map(([k]) => k)
          .slice(0, 50),
        // One machine under several registrations needs one name. Different machines need telling apart.
        names:
          plain.length === 1 && rows.length > 1
            ? plain
            : rows.map((r) => called(r, d.runners)),
      },
    };
  const homes = (keys) =>
      listed(
        keys
          .map((k) => off.get(k))
          .filter(Boolean)
          .map((r) => r.repo || r.source)
          .sort(),
      ),
    spare = members.filter((k) => !direct.includes(k)),
    also = spare.length
      ? " It went offline for " + homes(spare) + " at the same time."
      : "",
    running = cut.length
      ? " " +
        listed(cut.map((j) => j.name)) +
        (cut.length === 1 ? " was" : " were") +
        " running on it, and GitHub still lists " +
        (cut.length === 1 ? "it" : "them") +
        " as running."
      : "";
  if (need.length + lost.length === 1) {
    const [a] = [...need, ...lost];
    return {
      ...base,
      title: a.title,
      why: (need.length ? waiting(jobs.length, a.oldest) : "") + a.why + also,
      todo: a.todo,
      command: a.command,
    };
  }
  if (need.length + lost.length) {
    const { names } = base.subject,
      one = plain.length === 1,
      everything = rows.length > 1 && d.runners.every((r) => !online(r));
    return {
      ...base,
      title: one
        ? names[0] +
          " is offline" +
          (rows.length > 1 ? " in " + homes(direct) : "")
        : everything && rows.length === d.runners.length
          ? "All " + rows.length + " runners are offline"
          : listed(names) + " are offline",
      why:
        (jobs.length
          ? waiting(jobs.length, at - jobs[0].created) +
            "Nothing else can run " +
            (jobs.length === 1 ? "it" : "them") +
            "."
          : "") +
        running +
        (one && rows.length > 1
          ? " These " +
            rows.length +
            " registrations went offline together, so this is probably one machine."
          : "") +
        also,
      todo: one
        ? rows.length > 1
          ? "Wake it, then start the service in each runner’s folder:"
          : "Wake it, then start its service from the runner folder:"
        : "Wake them, then start each service from its runner folder:",
      command: restart(first),
    };
  }
  if (kind === "dark") {
    const { source, all, since } = list[0].dark,
      one = all.length === 1,
      several = new Set(d.runners.map((r) => r.source)).size > 1;
    return {
      ...base,
      key: "dark:" + source,
      title: one
        ? called(all[0], d.runners) + " is offline and is your only runner"
        : "All " +
          all.length +
          " runners are offline" +
          (several ? " for " + source : ""),
      why:
        (one ? "Offline" : "None has been online") +
        " for " +
        duration(at - since) +
        ". The next job will be stuck, whatever it needs.",
      todo: one
        ? "Wake the machine and start its service from the runner folder:"
        : "Check power and network first. Then wake a machine and start its service from the runner folder:",
      command: restart(all[0]),
    };
  }
  return {
    ...base,
    title:
      rows.length === 1
        ? called(first, d.runners) + " is offline"
        : first.name + " is offline in " + homes(direct),
    why:
      "Offline for " +
      duration(at - first.since) +
      ". No job is blocked by it yet." +
      also,
    todo: "If that is not planned, wake the machine and start its service from the runner folder:",
    command: restart(first),
  };
}

// What has become of an incident that no longer shows up as a live condition.
function verdict(db, ws, i, d, s, now, claimed, covered, cut) {
  const hold = { state: "hold" },
    // Nothing was seen that speaks for or against it.
    blind = { state: "hold", blind: true },
    { source } = i.s;
  if (about.includes(i.kind)) {
    const c = db.get(
      "SELECT * FROM collectors WHERE workspace = ? AND source = ? AND revoked IS NULL",
      ws,
      source,
    );
    // A machine that has only just been paired has proved nothing yet.
    if (!(c.observed > i.opened)) return hold;
    if (i.kind === "silent")
      return now - c.contact < 5 * MINUTE
        ? {
            state: "recovered",
            title:
              c.machine +
              " is sending updates again" +
              (db.get(
                "SELECT count(*) n FROM collectors WHERE workspace = ? AND revoked IS NULL",
                ws,
              ).n > 1
                ? " for " + source
                : ""),
            silent: c.machine,
          }
        : hold;
    return !c.problem || JSON.parse(c.problem).code === "clock"
      ? {
          state: "recovered",
          title: "The collector can read " + source + " again",
        }
      : hold;
  }
  if (!d || i.s.sources.every((x) => d.silent.includes(x))) return blind;
  const meant = Object.entries(i.s.deaf || {}).filter(([k]) => kept(d, k));
  if (
    i.kind === "undispatched" &&
    meant.length &&
    !unproven(db, ws, i, d).length
  )
    return {
      state: "rules",
      text:
        "You said that " +
        listed(meant.map(([, n]) => n)) +
        (meant.length === 1 ? " is" : " are") +
        " meant to stay idle.",
    };
  const visible = new Set([...d.queued, ...d.running].map((j) => j.id)),
    look = (id) => {
      const j = db.get(
        "SELECT * FROM jobs WHERE workspace = ? AND id = ?",
        ws,
        id,
      );
      if (!j) return { now: "dropped" };
      const at =
        j.end != null
          ? j.start != null
            ? "ran"
            : "dropped"
          : !visible.has(id)
            ? "unknown"
            : j.start != null
              ? "running"
              : "queued";
      return { ...j, now: at };
    };
  const jobs = i.s.jobs.map(look),
    lost = (i.s.lost || []).map(look),
    is = (list, ...states) => list.filter((j) => states.includes(j.now)),
    named = (list) =>
      list.length === 1 ? list[0].name || "The job" : list.length + " jobs";
  if (i.kind === "slow") {
    if (is(jobs, "unknown").length) return blind;
    if (is(jobs, "running").some((j) => cut.has(j.id)))
      return {
        state: "moved",
        text: "Its runner went offline, and that has its own alert.",
      };
    if (is(jobs, "running", "queued").length)
      return {
        state: "rules",
        text: "It is within its usual time, now that Relay has more history or the limit has changed.",
      };
    const bad = jobs.filter((j) => j.result !== "success");
    return bad.length
      ? {
          state: "ended",
          title: named(bad) + " " + ending(bad[0].result),
          text: "It never got back to its usual time.",
        }
      : { state: "recovered", title: named(jobs) + " finished" };
  }
  // One line, one alert. The jobs it was opened for have moved on, but others in the same line are nearly as late.
  // A partial reading that leaves some of them out does not make the line shorter.
  const unseen =
      i.kind === "wait" && d.incomplete
        ? db
            .all(
              `SELECT * FROM jobs WHERE workspace = ? AND source = ? AND "end" IS NULL AND status = 'queued' AND runner = '' AND seen > ?`,
              ws,
              source,
              d.observed - HOUR,
            )
            .map(asJob)
            .filter((j) => !visible.has(j.id))
        : [],
    crowded =
      i.kind === "wait" &&
      !!i.s.pool &&
      [...d.queued, ...unseen].some(
        (j) =>
          !claimed.has(j.id) &&
          linesOf(i).includes(lineKey(j)) &&
          d.observed - j.created > lined(s, j) / 2,
      );
  // The same jobs, now explained by another open incident.
  const left = i.s.jobs.filter((id) => !claimed.has(id)),
    // Runners this alert is about that nobody has seen take a job yet. Where the jobs went does not change that.
    deaf = i.kind === "undispatched" ? unproven(db, ws, i, d) : [];
  if (
    (left.length < i.s.jobs.length &&
      !crowded &&
      !deaf.length &&
      !is(left.map(look), "queued", "unknown").length) ||
    (outage(i.kind) &&
      i.s.members.length > 0 &&
      i.s.members.every((k) => covered.has(k)))
  )
    return {
      state: "moved",
      text: "The same jobs are now part of another alert.",
    };
  if (is(jobs, "unknown").length || is(lost, "unknown").length) return blind;
  const up = new Set(d.runners.filter(online).map(runnerKey)),
    // The runners are back but a job still waits. That is not recovery, only the start of the settling time.
    // "All runners are offline" ends with any runner, including one registered since.
    other =
      i.kind === "dark" &&
      d.runners.find((r) => online(r) && i.s.sources.includes(r.source)),
    back =
      outage(i.kind) &&
      (!!other ||
        (i.s.sets.length > 0 &&
          i.s.sets.every((set) => set.some((k) => up.has(k))))),
    stuck = is(jobs, "queued");
  // The runner that passed them over is gone, so the jobs that still wait are not waiting on it.
  if (stuck.length && deaf.length && deaf.every(([k]) => !up.has(k))) {
    const names = listed(deaf.map(([, n]) => n)),
      gone = deaf.every(([k]) => !d.runners.some((r) => runnerKey(r) === k));
    return {
      state: gone ? "removed" : "idle",
      title:
        names +
        (gone
          ? (deaf.length === 1 ? " is" : " are") + " no longer registered"
          : " went offline without taking a job"),
      text:
        named(stuck) +
        (stuck.length === 1 ? " is" : " are") +
        " still in line for other runners.",
    };
  }
  if (stuck.length && i.kind === "wait" && i.s.stalled) {
    // The jobs in it are young. What was wrong is that nothing started, so that is what has to change.
    const lines = linesOf(i),
      left = lines.map((k) => d.lines.get(k)).filter((l) => l?.open.length);
    // A start is the turn, but it is not over while one of these jobs still waits.
    if (lines.some((k) => d.waits?.[k]?.start > i.s.stalled))
      return {
        state: "settling",
        text: "Jobs in this line are starting again.",
      };
    return left.length &&
      left.every((l) => !l.overdue && l.waited <= lined(s, l.jobs[0]))
      ? { state: "rules", text: "Your new limit allows this wait." }
      : { state: "hold" };
  }
  if (stuck.length)
    return i.kind === "wait" &&
      stuck.every((j) => d.observed - j.created <= lined(s, asJob(j)))
      ? { state: "rules", text: "Your new limit allows this wait." }
      : { state: "hold", back };
  if (crowded)
    return {
      state: "settling",
      text: "Other jobs in this line have waited nearly as long.",
    };
  const began = is(jobs, "ran", "running"),
    // Another job that asked for the same thing has started since, so the way is clear.
    clear = i.s.wants.some((w) =>
      db.get(
        "SELECT 1 FROM jobs WHERE workspace = ? AND source = ? AND repo = ? AND labels = ? AND start > ? LIMIT 1",
        ws,
        w.source,
        w.repo,
        JSON.stringify(w.labels),
        i.opened,
      ),
    ),
    // Two alerts can end in one minute, so several jobs are named by their label, as in the title that opened it.
    kinds = [
      ...new Set(i.s.wants.map((w) => lineName(w, !!i.s.twin, i.s.twin))),
    ],
    ran = began.length
      ? named(began) +
        (began.length === 1
          ? " has started"
          : (kinds.length === 1 ? kinds[0] : "") + " have started")
      : "Jobs like this are starting again";
  const over = jobs.length + lost.length > 0;

  if (outage(i.kind)) {
    if (!i.s.sets.length)
      return {
        state: "rules",
        text: "An older Relay opened this without saying which runner it was about.",
      };
    const known = new Map(
        db
          .all("SELECT * FROM runners WHERE workspace = ?", ws)
          .map((r) => [runnerKey(r), r]),
      ),
      live = new Map(d.runners.map((r) => [runnerKey(r), r])),
      watched = new Set(
        db
          .all(
            "SELECT source FROM collectors WHERE workspace = ? AND revoked IS NULL",
            ws,
          )
          .map((c) => c.source),
      ),
      state = (k) => {
        const r = known.get(k);
        return !r || r.gone || !watched.has(r.source)
          ? "removed"
          : live.get(k)?.status || "unknown";
      },
      sets = i.s.sets.map((set) => set.map(state)),
      upSets = sets.filter((x) => x.includes("online")),
      away = sets.filter((x) => x.every((y) => y === "removed")),
      names = listed(i.s.names),
      many = i.s.names.length > 1;
    if (back) {
      const still = i.s.members.filter((k) => state(k) === "offline"),
        ended = lost.filter((j) => j.now === "ran" && j.result !== "success"),
        dropped = is(jobs, "dropped"),
        gone = [
          dropped.length && named(dropped) + " ended without running.",
          ended.length && named(ended) + " " + ending(ended[0].result) + ".",
        ]
          .filter(Boolean)
          .join(" "),
        near = (i.s.spare || []).filter((k) => state(k) === "offline"),
        own = !(other && !i.s.members.includes(runnerKey(other)));
      return {
        state: "recovered",
        names: own && !(sets.length === 1 && sets[0].length > 1) && i.s.names,
        ran: began.length ? ran : "",
        started: began.length,
        still: [...still, ...near].map((k) => called(live.get(k), d.runners)),
        lost: gone,
        title:
          other && !i.s.members.includes(runnerKey(other))
            ? called(other, d.runners) + " is online"
            : sets.length === 1 && sets[0].length > 1
              ? "A runner is back online"
              : names + (many ? " are" : " is") + " back online",
        text: [began.length && ran + ".", gone].filter(Boolean).join(" "),
      };
    }
    if (began.length || (i.s.jobs.length && clear))
      return {
        state: "recovered",
        title: ran,
        text:
          "Another runner is doing this work. " +
          names +
          (many ? " are" : " is") +
          " still offline.",
      };
    if (away.length + upSets.length === sets.length) {
      if (i.s.members.every((k) => known.get(k)?.ephemeral))
        return {
          state: "removed",
          title: names + (many ? " are" : " is") + " gone",
          text:
            (many ? "They were each" : "It was") +
            " created for one job, so that is expected. " +
            (lost.length
              ? "Check in GitHub whether " + named(lost) + " has to be re-run."
              : ""),
        };
      const rest = d.runners.filter((r) => i.s.sources.includes(r.source));
      return rest.length
        ? {
            state: "removed",
            title: names + (many ? " are" : " is") + " no longer registered",
            text:
              (many ? "They were" : "It was") +
              " offline when GitHub stopped listing " +
              (many ? "them" : "it") +
              ". Jobs that need " +
              (many ? "them" : "it") +
              " will wait until a runner with the same labels is registered.",
          }
        : { state: "none", names, many };
    }
    if (
      !over &&
      ((i.kind === "dark" && s.offline === "blocking") ||
        (i.kind === "down" && s.offline !== "any"))
    )
      return { state: "rules", text: "Your alert rules no longer cover this." };
    const cut = is(lost, "ran", "dropped");
    return over
      ? {
          state: "idle",
          dropped: cut.length ? 0 : jobs.length,
          title: cut.length
            ? named(cut) + " " + ending(cut[0].result)
            : named(jobs) + " ended without running",
          text: names + (many ? " are" : " is") + " still offline.",
        }
      : hold;
  }
  if (i.kind === "none") {
    const back = d.runners.find((r) => r.source === source && online(r));
    return back
      ? { state: "recovered", title: back.name + " is registered and online" }
      : now - i.opened > DAY && now - (i.reminded ?? i.opened) > DAY
        ? {
            state: "removed",
            quiet: true,
            text: "No runner has been registered since.",
          }
        : hold;
  }
  if (Object.keys(i.s.deaf || {}).length && i.kind === "undispatched") {
    const all = Object.values(i.s.deaf);
    if (!deaf.length)
      return {
        state: "recovered",
        // It only counts as the fix if one of them ran the job. If it ran elsewhere, that was not news about them.
        title: began.some((j) => all.includes(j.runner))
          ? ran
          : listed(all) +
            (all.length === 1 ? " is" : " are") +
            " taking jobs again",
      };
    const live = new Map(d.runners.map((r) => [runnerKey(r), r])),
      left = deaf.filter(([k]) => live.has(k)),
      say = (left.length ? left : deaf).map(([, n]) => n),
      one = say.length === 1,
      on = [...new Set(began.map((j) => j.runner).filter(Boolean))],
      where = on.length ? " on " + listed(on) : "",
      went = began.length
        ? named(began) +
          (began.length === 1 ? " has" : " have") +
          " started" +
          where
        : named(jobs) + " ended without running";
    if (!left.length)
      return {
        state: "removed",
        title: listed(say) + (one ? " is" : " are") + " no longer registered",
        text: went + ".",
      };
    const down = left.every(([k]) => !online(live.get(k)));
    return {
      state: "idle",
      title: began.length
        ? went +
          ", but " +
          listed(say) +
          " still " +
          (one ? "has" : "have") +
          " not taken a job"
        : went,
      text:
        listed(say) +
        (one ? " is" : " are") +
        (down ? " offline now" : " idle") +
        " and " +
        (one ? "has" : "have") +
        " not been seen to take a job since this was reported. " +
        i.todo,
    };
  }
  // The jobs it was opened for started a while ago. What is new is that nobody behind them waits long any more.
  if (i.kind === "wait" && i.s.crowded && began.length)
    return {
      state: "recovered",
      title:
        "Jobs" +
        lineName(i.s.wants[0], true, i.s.twin) +
        " are starting in good time again",
    };
  // Other jobs start all the time on a busy pool, which says nothing about the ones that waited.
  // Where each one gave up in turn, any start in that line is the end of it.
  if (began.length || (clear && (i.kind !== "wait" || i.s.stalled)))
    return { state: "recovered", title: ran };
  if (i.kind === "unmatched") {
    const able = (test) =>
        i.s.wants.map((w) => d.runners.find((r) => test(r) && fit(w, r))),
      ready = able(online),
      asleep = able(() => true);
    if (ready.length && ready.every(Boolean))
      return {
        state: "recovered",
        title: called(ready[0], d.runners) + " can now run these jobs",
      };
    // The label exists now, on a machine that cannot use it. The next job would still wait.
    if (asleep.length && asleep.every(Boolean))
      return {
        state: "idle",
        title: named(jobs) + " ended without running",
        text:
          called(
            asleep.find((r) => !online(r)),
            d.runners,
          ) + " could run this work now, but it is offline.",
      };
  }
  return {
    state: "idle",
    title: named(jobs) + " ended without running",
    text:
      i.kind === "unmatched"
        ? i.title + ", and that has not changed."
        : i.kind === "wait"
          ? "The wait was longer than your limit, and no runner took " +
            (jobs.length > 1 ? "them." : "it.")
          : "Relay did not see what held " +
            (jobs.length > 1 ? "them" : "it") +
            " back.",
  };
}
const ending = (result) =>
  ({
    success: "finished",
    failure: "failed",
    timed_out: "timed out",
    cancelled: "was cancelled",
  })[result] || "ended";

// Incidents written by an older Relay have a simpler subject.
const load = (row) => {
  const s = JSON.parse(row.subject),
    runners = s.runners || [];
  return {
    ...row,
    told: JSON.parse(row.told),
    s: {
      ...s,
      jobs: s.jobs || [],
      wants: s.wants || [],
      sets: s.sets || (runners.length ? [runners] : []),
      members: s.members || runners,
      sources: s.sources || [s.source],
      names: s.names || [...new Set(runners.map((k) => k.split("|").at(-1)))],
    },
  };
};

export function evaluate(db, ws, now, base) {
  return db.tx(() => {
    const open = db
        .all(
          "SELECT * FROM incidents WHERE workspace = ? AND resolved IS NULL ORDER BY opened, rowid",
          ws,
        )
        .map(load),
      done = new Set(),
      set = (i, fields) => {
        const keys = Object.keys(fields);
        db.run(
          "UPDATE incidents SET " +
            keys.map((k) => k + " = ?").join(", ") +
            " WHERE id = ?",
          ...Object.values(fields),
          i.id,
        );
      },
      // Once nothing is in line any more, the alert is about its first cause again.
      plainly = (i) => {
        if (!i.s.origin) return {};
        const { key, ...rest } = i.s.origin,
          taken = db.get(
            "SELECT 1 FROM incidents WHERE workspace = ? AND key = ? AND resolved IS NULL AND id <> ?",
            ws,
            key,
            i.id,
          );
        return {
          ...rest,
          ...(!taken && { key }),
          subject: JSON.stringify({ ...i.s, origin: undefined }),
        };
      },
      close = (i, outcome, text, at = now) => {
        done.add(i);
        set(i, {
          ...plainly(i),
          resolved: at,
          updated: now,
          outcome,
          ending: text || "",
        });
      };
    // Nobody is looking any more, which is neither good news nor an open problem.
    const watched = new Set(
      db
        .all(
          "SELECT source FROM collectors WHERE workspace = ? AND revoked IS NULL",
          ws,
        )
        .map((c) => c.source),
    );
    for (const i of open) {
      // An alert can span two accounts. The disconnected one no longer has a say in how it ends.
      const mine = (k) => watched.has(k.split("|")[0]);
      i.s.members = i.s.members.filter(mine);
      if (i.s.sources.length > 1)
        i.s.sets = i.s.sets.filter((s) => s.some(mine));
      if (!i.s.sources.some((x) => watched.has(x)))
        close(
          i,
          "unwatched",
          "The collector for " +
            listed(i.s.sources) +
            " was disconnected, so Relay stopped checking. It was not seen to recover.",
        );
    }
    const { found, s, d } = conditions(
        db,
        ws,
        now,
        open.filter((i) => !done.has(i)),
      ),
      until = s.quiet.hold === "all" ? quietUntil(s.quiet, now) : null,
      queue = new Map((d?.queued || []).map((j) => [j.id, j])),
      off = (keys) =>
        keys
          .map((k) => d?.runners.find((r) => runnerKey(r) === k))
          .filter((r) => r?.status === "offline")
          .map((r) => called(r, d.runners)),
      // What the routes may need to hear, worked out per route in notify.mjs.
      list = [],
      hear = (i, state, more = {}, extra = {}) => {
        const stuck = (i.s.jobs || [])
            .map((id) => queue.get(id))
            .filter(Boolean)
            .sort((a, b) => a.created - b.created),
          silent = i.kind === "silent",
          spare = off(i.s.spare || []);
        list.push({
          i,
          state,
          facts: i.s.facts || [],
          waited: stuck.length
            ? d.observed - Math.min(stuck[0].created, i.s.stalled ?? Infinity)
            : 0,
          // A new job on a cause that had gone quiet is news after this long.
          patience: Math.max(
            15 * MINUTE,
            cause(i) === "wait"
              ? lined(s, lineOf(i))
              : i.s.line
                ? beside(lined(s, lineOf(i)))
                : 0,
          ),
          ...more,
          about: {
            // When this was true, which is not always when it is sent.
            at: about.includes(i.kind) ? now : (d?.observed ?? now),
            machine: i.s.machine,
            cause: cause(i),
            names: outage(cause(i)) || silent ? i.s.names : undefined,
            jobs: stuck.length,
            oldest: stuck[0]?.created,
            stands: stuck.length ? i.s.stalled : undefined,
            sample: stuck[0] && stuck[0].name + " (" + stuck[0].repo + ")",
            // How many jobs are in it, late or not. What a route was told is compared with this to see if it got worse.
            size: more.size ?? stuck.length,
            line: more.label,
            spare: outage(i.kind) ? spare : [],
            fell: i.s.falls?.length ? Math.min(...i.s.falls) : null,
            ...extra,
          },
          // Naming something in a message counts as having mentioned it, even before a job needs it.
          extra: outage(i.kind)
            ? (i.s.spare || []).slice(0, 50).map((k) => "off:" + k)
            : more.known || [],
        });
      };
    for (const i of done) hear(i, "void");

    // Which open incident, if any, each condition carries on: the same cause, the same machine, then the same jobs.
    const pairs = new Map(),
      free = () =>
        open.filter((i) => !done.has(i) && ![...pairs.values()].includes(i)),
      join = (test) => {
        for (const x of found.values()) {
          const old = !pairs.has(x) && free().find((i) => test(x, i));
          if (old) pairs.set(x, old);
        }
      };
    join(
      (x, i) =>
        i === x.line ||
        i.key === x.key ||
        (x.kind === "undispatched" &&
          cause(i) === "undispatched" &&
          i.s.source === x.subject.source),
    );
    join(
      (x, i) =>
        outage(x.kind) &&
        (outage(cause(i))
          ? x.subject.members.some((k) => i.s.members.includes(k))
          : i.kind === "none" && x.subject.sources.includes(i.s.source)),
    );
    // An idle runner that was away for a while, which left only a long line, is the same one when it returns.
    join(
      (x, i) =>
        x.kind === "undispatched" &&
        i.kind === "wait" &&
        i === idleAlert(open, x.subject.source),
    );
    join(
      (x, i) =>
        // Only jobs that wait. One that ran and then lost its runner has a new problem, not the old one.
        (x.subject.jobs || []).some((id) => i.s.jobs.includes(id)) ||
        (about.includes(x.kind) &&
          about.includes(i.kind) &&
          x.subject.source === i.s.source),
    );
    // How often this has recovered lately, only to come back.
    const comebacks = (key) =>
        db.get(
          "SELECT count(*) n FROM incidents WHERE workspace = ? AND key = ? AND outcome = 'recovered' AND resolved > ?",
          ws,
          key,
          now - AGAIN,
        ).n,
      steady = (key) => STEADY[Math.min(comebacks(key), STEADY.length - 1)];
    // An alert that became part of another one carries on if it stands alone again. Opening a new one would
    // repeat everything the routes have heard.
    const resumed = (x) => {
      const row = db.get(
        "SELECT * FROM incidents WHERE workspace = ? AND key = ? AND outcome = 'moved' AND resolved > ? ORDER BY resolved DESC LIMIT 1",
        ws,
        x.key,
        now - AGAIN,
      );
      if (!row) return;
      const i = load(row),
        ids = (s) => [...(s.jobs || []), ...(s.lost || [])],
        same =
          ids(x.subject).some((id) => ids(i.s).includes(id)) ||
          (outage(x.kind) &&
            d.runners.some(
              (r) =>
                x.subject.members.includes(runnerKey(r)) &&
                r.since < row.resolved,
            ));
      if (!same) return;
      const again = { resolved: null, outcome: null, ending: "" };
      set(i, again);
      return Object.assign(i, again);
    };
    const fallen = [];
    // Free every key first, so that two incidents can trade causes without colliding.
    for (const [x, i] of pairs)
      if (i.key !== x.key) set(i, { key: "moving:" + i.id });
    const settled = s;
    for (const x of found.values()) {
      const old = pairs.get(x) || resumed(x),
        habit = old ? old.s.habit : nightly(db, ws, x, now),
        line = x.kind === "line";
      if (habit && !line) {
        x.subject.habit = habit;
        x.why +=
          " This has started at about this time on " +
          habit +
          " days. If it is meant to be off then, set quiet hours in Settings.";
      }
      if (line && x.fixed && steady(x.subject.origin.key))
        x.todo +=
          " This has come back before, so it has to stay fixed for " +
          span(steady(x.subject.origin.key)) +
          " before Relay calls it recovered.";
      if (!line) x.subject.facts = x.facts;
      if (x.kind === "wait") {
        const s = old?.s || {};
        // An idle runner this alert began with is not forgotten while it is out of sight.
        if (s.slots)
          for (const k of ["slots", "deaf", "holding"]) x.subject[k] = s[k];
        // What held the runners when it was opened, and every line it has spoken for since.
        if (old) x.subject.holders = s.holders;
        if (s.lines)
          x.subject.lines = [...new Set([...s.lines, ...x.subject.lines])];
        x.subject.peak = Math.max(s.peak || 0, x.peak);
        x.subject.size = Math.max(s.size || 0, x.size);
        x.subject.stood = Math.max(s.stood || 0, x.stood);
        x.subject.calm =
          x.calm &&
          !s.slots &&
          s.calm !== false &&
          x.key === "wait:" + x.subject.source + ":" + x.subject.pool;
        if (x.subject.calm) {
          const again = habits(db, ws, settled, x.subject, x.key, now, d);
          x.todo += again.hint;
          // Only more of the same is kept quiet. A queue or a wait well beyond what this line is used to is news at
          // once, and so is one in which nothing starts for longer than it ever did: that is how a hung runner looks.
          x.usual = Math.min(HOUR, again.minutes * MINUTE);
          x.echo =
            again.known &&
            x.size < 2 * again.size + 10 &&
            x.peak < x.usual &&
            !(again.stood != null && x.stood > again.stood * 1.5);
          x.subject.hushed = x.echo;
        }
      }
      x.subject.returned = old?.idle ? now : old?.s.returned;
      const fields = {
        key: x.key,
        kind: x.kind,
        title: x.title,
        why: x.why,
        todo: x.todo,
        command: x.command || "",
        subject: JSON.stringify(x.subject),
        updated: now,
      };
      let i;
      if (!old) {
        const row = {
          id: randomUUID(),
          workspace: ws,
          ...fields,
          opened: now,
          told: JSON.stringify([...x.facts, ...(x.known || [])]),
        };
        db.run(
          "INSERT INTO incidents (" +
            Object.keys(row).join(", ") +
            ") VALUES (" +
            Object.keys(row).map(() => "?") +
            ")",
          ...Object.values(row),
        );
        i = {
          ...row,
          muted: null,
          bundle: null,
          told: JSON.parse(row.told),
          s: x.subject,
        };
      } else {
        // `told` is every cause this alert has had, which is what muting covers. What a route has heard is kept
        // with its messages. An older Relay kept neither, or named held-back jobs only by kind, and has already
        // announced what it opened.
        const adopt =
            !line &&
            (!old.told.length ||
              (x.kind === "undispatched" &&
                old.told.includes("undispatched") &&
                !old.told.includes("hold"))),
          news = !line && !adopt && x.facts.some((f) => !old.told.includes(f)),
          more = {
            clearing: null,
            idle: null,
            // A pause between two pushes is not the problem coming back. It never went.
            repeats:
              old.repeats +
              (old.idle && !(old.s.stalled && x.subject.stalled) ? 1 : 0),
            // Muting covers the problem as it was. A new cause is worth hearing about once.
            muted: news ? null : old.muted,
          },
          told = line
            ? old.told
            : [
                ...new Set([
                  ...old.told,
                  ...x.facts,
                  ...(x.known || []),
                  ...(adopt ? x.facts.map((f) => "heard:" + f) : []),
                ]),
              ];
        set(old, { ...fields, ...more, told: JSON.stringify(told) });
        i = { ...old, ...fields, ...more, told, s: x.subject };
      }
      if (x.kind === "silent") {
        // Accounts that one machine stopped reporting at the same moment are one event.
        const mate = [...fallen, ...open].find(
          (o) =>
            o.id !== i.id &&
            !done.has(o) &&
            o.kind === "silent" &&
            o.s.machine === i.s.machine &&
            Math.abs(o.s.heard - i.s.heard) <= TOGETHER,
        );
        if (mate) {
          const bundle = i.bundle || mate.bundle || randomUUID();
          for (const o of [i, mate])
            if (!o.bundle) set(o, { bundle: (o.bundle = bundle) });
        }
        fallen.push(i);
      }
      if (outage(x.kind)) {
        // Outages that began together, or came up in one reading, are reported together.
        const mate =
          fallen.find(
            (o) =>
              outage(o.kind) &&
              (near(o.s.falls, i.s.falls) || (!old && o.fresh)),
          ) ||
          open.find(
            (o) =>
              o !== old &&
              !done.has(o) &&
              outage(cause(o)) &&
              near(o.s.falls, i.s.falls),
          );
        if (mate) {
          const bundle = i.bundle || mate.bundle || randomUUID();
          for (const o of [i, mate])
            if (!o.bundle) set(o, { bundle: (o.bundle = bundle) });
        }
        fallen.push(Object.assign(i, { fresh: !old }));
      }
      if (line)
        // A held-back job that is now merely in line may still be held back, so that is never called fixed.
        hear(
          i,
          x.fixed ? "eased" : "hush",
          {
            since: Math.max(x.subject.since, x.subject.resumed || 0),
            busy: x.busy,
            stall: x.stall,
          },
          { returned: x.turned, keys: x.turned ? i.s.members : [] },
        );
      else
        hear(
          i,
          "open",
          {
            labels: x.labels,
            known: x.known,
            size: x.size,
            paced: x.paced,
            label: x.label,
            echo: x.echo,
            usual: x.usual,
          },
          i.s.origin ? { first: i.s.origin.title } : {},
        );
    }

    const claimed = new Set(
        [...found.values()].flatMap((x) => x.subject.jobs || []),
      ),
      cut = new Set([...found.values()].flatMap((x) => x.subject.lost || [])),
      // Machines that another alert speaks for by now.
      covered = new Set(
        [...found.values()]
          .filter((x) => outage(x.kind))
          .flatMap((x) => x.subject.members),
      );
    for (const i of free()) {
      const first = { ...i, ...i.s.origin },
        v = verdict(db, ws, first, d, s, now, claimed, covered, cut);
      if (v.state === "hold") {
        // Without a reading of it, not even "it looked fixed" has changed.
        if (!v.blind && (i.clearing || i.idle))
          set(i, { clearing: null, idle: null });
        if (!v.blind && !i.s.origin && !!i.s.back !== !!v.back)
          set(i, {
            subject: JSON.stringify({ ...i.s, back: v.back ? now : undefined }),
          });
        if (i.kind === "none" && d) hear(i, "open", { once: true });
        else hear(i, "hold", { blind: v.blind });
      } else if (v.state === "settling") {
        if (!i.clearing)
          set(i, {
            clearing: now,
            idle: null,
            subject: JSON.stringify({ ...i.s, crowded: true }),
          });
        hear(i, "settling", { note: v.text });
      } else if (v.state === "recovered") {
        // Give a flapping machine two minutes to settle before calling it recovered, and a repeat offender longer.
        const settle = Math.max(
            outage(first.kind) ? BLIP : 0,
            steady(first.key),
          ),
          since = i.clearing ?? i.s.back ?? now;
        if (now - since < settle) {
          if (!i.clearing)
            set(i, { clearing: since, idle: null, ...plainly(i) });
          hear(i, "settling", { when: since + settle });
          continue;
        }
        // Jobs that had to queue after the fix were a problem until the last of them started.
        const over = i.s.queued ? now : since,
          lasted = "Open for " + duration(over - i.opened) + ".";
        close(
          i,
          "recovered",
          [
            v.title + ".",
            v.text,
            v.still?.length && "Still offline: " + listed(v.still, 10) + ".",
          ]
            .filter(Boolean)
            .join(" "),
          over,
        );
        const learned = learn(db, ws, s, first, now, d),
          normal = learned.text || "",
          said = {
            title: v.title,
            text: [lasted, v.text, normal].filter(Boolean).join(" "),
          };
        hear(
          first,
          "resolved",
          {
            after: v.ran
              ? {
                  title: v.ran,
                  text: lasted + " Nothing from this alert is waiting now.",
                }
              : said,
          },
          {
            said,
            names: v.names || (v.silent ? [first.s.source] : undefined),
            returned: !!v.names || !!v.silent,
            machine: v.silent,
            keys: v.names ? first.s.members : v.silent ? [first.key] : [],
            started: v.started,
            still: v.still,
            lost: v.lost,
          },
        );
      } else if (v.state === "idle") {
        const since = i.idle ?? now,
          // While the job that holds the runners is still there, the next push will wait for it as well.
          lull =
            first.s.stalled &&
            first.s.holders?.some((id) => d.running.some((j) => j.id === id))
              ? HOUR
              : LULL;
        if (!i.idle) set(i, { idle: now, clearing: null, ...plainly(i) });
        if (now - since >= (KEEP[first.kind] ?? DAY))
          close(
            i,
            "quiet",
            v.title + ". " + v.text + " No job has waited on this since.",
          );
        else
          hear(
            first,
            "ended",
            { settled: now - since >= lull, settles: since + lull },
            {
              dropped: v.dropped,
              // The cause is still watched. How soon Relay speaks up next depends on the route, so notify.mjs adds that.
              watching: true,
              said: {
                title: v.title,
                text: v.text + " Nothing is waiting on it now.",
              },
            },
          );
      } else if (v.state === "none") {
        const x = {
            kind: "none",
            title:
              "No runners are registered" +
              (i.s.source ? " for " + i.s.source : ""),
            why:
              "GitHub no longer lists " +
              v.names +
              ", which " +
              (v.many ? "were" : "was") +
              " offline. Every job that asks for a self-hosted runner will wait.",
            todo: "Register a runner. If you meant to remove it, mute this alert or disconnect the collector.",
            command: "",
          },
          subject = { ...i.s, origin: undefined, facts: ["none"] };
        set(i, {
          ...x,
          subject: JSON.stringify(subject),
          updated: now,
          clearing: null,
          idle: null,
          reminded: now,
          told: JSON.stringify([...i.told, "none"]),
        });
        hear({ ...i, ...x, s: subject }, "open", { once: true });
      } else {
        close(
          i,
          v.state,
          [v.title && v.title + ".", v.text].filter(Boolean).join(" "),
        );
        if (v.title) hear(first, "ended", { settled: true }, { said: v });
        else hear(first, "void");
      }
    }
    // "Nothing else looks broken" is a claim about the whole house, so it is made last, and only if it holds.
    for (const x of list.filter((x) => x.state === "eased")) {
      const others = db.get(
          "SELECT count(*) n FROM incidents WHERE workspace = ? AND id <> ? AND " +
            pressing,
          ws,
          x.i.id,
        ).n,
        sure =
          !d.incomplete &&
          !d.silent.length &&
          d.coverage >= d.total &&
          d.runners.every((r) => online(r) || r.oneoff);
      const todo =
        (others
          ? "Nothing to do for this one, but " +
            count(others, "other problem") +
            (others === 1 ? " is" : " are") +
            " open. "
          : sure
            ? "Nothing else looks broken. "
            : "Nothing to do for this one. ") + x.i.todo;
      set(x.i, { todo });
      x.i = { ...x.i, todo };
    }
    // One job starting, or giving up, can end several alerts at once. That is one piece of news.
    for (const state of ["resolved", "ended"]) {
      const ends = list.filter((x) => x.state === state);
      for (const x of ends) {
        const twin = ends.find(
          (o) => o === x || o.i.s.jobs.some((id) => x.i.s.jobs.includes(id)),
        );
        x.about.end = twin.about.end || state + twin.i.id;
      }
    }
    const away = new Set([
      ...(d?.runners || [])
        .filter((r) => r.status === "offline")
        .map(runnerKey),
      ...[...found.keys()].filter((k) => k.startsWith("silent:")),
    ]);
    dispatch(db, ws, list, now, base, {
      until,
      away,
      zone: s.quiet.zone,
      holds: s.quiet.on && s.quiet.hold === "all",
    });
    announce(db, ws, now, base, until);
  });
}

// A line that goes over its limit and clears by itself, with every runner that is left working, is probably ordinary for
// that house. Three times in a week, over most of a day at least, are enough to allow for it. That can happen again when
// the house grows, but never beyond an hour, never against a limit that the household set itself, and not in the week
// after a runner left the line, because then the wait is the price of that.
const ROUTINE = 3;
// `last` is when the newest of these alerts opened.
function habits(db, ws, s, subject, key, now, d, last = now) {
  const line = subject.source + ":" + subject.pool,
    set = s.lines[line],
    limit = lined(s, lineOf({ s: subject })),
    rows = db
      .all(
        "SELECT * FROM incidents WHERE workspace = ? AND key = ? AND resolved IS NOT NULL AND opened > ? ORDER BY resolved DESC, rowid DESC LIMIT 50",
        ws,
        key,
        Math.max(now - 7 * DAY, set?.at || 0),
      )
      .map(load),
    odd = rows.findIndex(
      (o) =>
        o.outcome !== "recovered" ||
        !o.s.calm ||
        o.told.some((f) => f.replace("heard:", "") !== "wait"),
    ),
    past = odd < 0 ? rows : rows.slice(0, odd),
    n = past.length,
    peak = Math.max(0, ...past.slice(0, ROUTINE).map((o) => o.s.peak)),
    minutes = Math.ceil((peak * 1.2) / (5 * MINUTE)) * 5,
    left = departed(lineOf({ s: subject }), d).map((r) => r.name),
    // Only Relay's own limit moves by itself, and an hour is as far as it goes.
    mine =
      (!set || (set.by === "relay" && set.minutes != null)) && limit < HOUR,
    long = minutes > 60,
    spread = n > 0 && last - past.at(-1).opened >= 20 * HOUR,
    enough = n >= ROUTINE;
  return {
    n,
    past,
    peak,
    minutes,
    limit,
    left,
    mine,
    long,
    set,
    size: Math.max(0, ...past.map((o) => o.s.size || 0)),
    // The longest that nothing started in one of them. Alerts from an older Relay did not keep this.
    stood:
      n && past.every((o) => o.s.stood != null)
        ? Math.max(...past.map((o) => o.s.stood))
        : null,
    learns:
      enough &&
      mine &&
      spread &&
      // A new limit is always announced, so an alert that was kept quiet cannot be the one that sets it.
      !subject.hushed &&
      !left.length &&
      !long &&
      minutes * MINUTE > limit,
    // Said often enough, and not about to be learned. From here on once a day will do.
    known: enough && mine && (left.length > 0 || long || !spread),
    hint: left.length
      ? " If it is meant to stay like this, say on this alert’s page what wait is normal now."
      : n > 1 && (!mine || long)
        ? " It has cleared by itself " +
          n +
          " times this week. If a wait like this is fine, set a longer limit on this alert’s page."
        : set?.by === "relay" && set.minutes
          ? " Relay had learned that " +
            set.minutes +
            " minutes is normal for this line. You can change that on this alert’s page."
          : "",
  };
}
// A limit is never raised in silence. Normally the message that the alert is over says so. A route that does not get that
// message, because the alert was muted, came and went in quiet hours or could not be delivered, gets this one instead. If
// that fails every try as well, it is sent again once the route works, or a day later, for two weeks.
const TELL = 14 * DAY;
function announce(db, ws, now, base, until) {
  const lines = settings(db, ws).lines,
    news = Object.entries(lines).filter(([, x]) => x.tell);
  // The household changed that limit, or Relay learned another one, so an older message would not be true any more.
  for (const r of db.all(
    "SELECT id, body FROM deliveries WHERE workspace = ? AND event = 'learned' AND next IS NOT NULL",
    ws,
  ))
    if (
      !Object.values(lines).some(
        (x) =>
          x.by === "relay" &&
          JSON.parse(r.body).title.includes(
            "up to " + x.minutes + " minutes as normal",
          ),
      )
    )
      db.run(
        "UPDATE deliveries SET next = NULL, error = 'No longer true' WHERE id = ?",
        r.id,
      );
  if (until)
    db.run(
      "UPDATE deliveries SET next = ?, held = ? WHERE workspace = ? AND event = 'learned' AND next < ? AND tried IS NOT NULL",
      until,
      until,
      ws,
      until,
    );
  for (const [key, x] of news) {
    const { id, name, often } = x.tell,
      i = db.get(
        "SELECT * FROM incidents WHERE workspace = ? AND id = ?",
        ws,
        id,
      );
    let open = false;
    // A route added later never had the old limit.
    if (i && now - x.at < TELL)
      for (const c of db.all(
        "SELECT id, delivered FROM channels WHERE workspace = ? AND created <= ?",
        ws,
        x.at,
      )) {
        const said = db
            .all(
              `SELECT body, next, tried, delivered FROM deliveries d WHERE channel = ? AND (incident = ? OR EXISTS (
                 SELECT 1 FROM covers k WHERE k.delivery = d.id AND k.incident = ? AND k.event = 'resolved'))`,
              c.id,
              "learned:" + id,
              id,
            )
            .filter((d) => {
              const { title, text } = JSON.parse(d.body);
              return (title + text).includes("up to " + x.minutes + " minutes");
            }),
          tried = Math.max(0, ...said.map((d) => d.tried || 0));
        if (said.some((d) => d.delivered != null)) continue;
        open = true;
        if (
          said.some((d) => d.next != null) ||
          (tried && !(c.delivered > tried) && now - tried < DAY)
        )
          continue;
        db.run(
          "INSERT INTO deliveries (id, workspace, channel, incident, event, body, created, next, held) VALUES (?,?,?,?,'learned',?,?,?,?)",
          randomUUID(),
          ws,
          c.id,
          "learned:" + id,
          JSON.stringify({
            event: "learned",
            title:
              "Relay now treats waits of up to " +
              x.minutes +
              " minutes as normal for " +
              name.replaceAll("`", ""),
            text:
              often +
              (i.muted ? "You had muted these alerts. " : "") +
              "Longer waits are still reported. You can change this in Settings, under Normal waits.",
            url: base + "/settings#normal",
            // The last of the alerts it was learned from.
            incident: {
              id,
              event: "learned",
              kind: i.kind,
              opened: new Date(i.opened).toISOString(),
              title: i.title.replaceAll("`", ""),
              url: base + "/alerts/" + id,
            },
          }),
          now,
          until ?? now,
          until,
        );
      }
    if (!open) setLine(db, ws, key, { ...x, tell: undefined });
  }
}
// Allows for a habit once it is one, and returns what to say about it.
function learn(db, ws, s, i, now, d) {
  if (i.kind !== "wait" || !i.s.pool || !d) return {};
  const h = habits(db, ws, s, i.s, i.key, now, d, i.opened),
    was = Math.round(h.limit / MINUTE),
    name = lineName(
      i.s.wants[0],
      true,
      new Set(d.runners.map((r) => r.source)).size > 1,
    ).slice(" for ".length),
    often =
      "This line has gone over " +
      was +
      " minutes " +
      h.n +
      " times in a week and cleared by itself each time, within " +
      roughly(h.peak) +
      ". ";
  if (!h.learns)
    // Said once, when it starts to hold.
    return {
      text:
        h.known && h.n === ROUTINE
          ? often +
            (h.left.length
              ? "Relay does not take that as normal, because " +
                listed(h.left) +
                " left this line within the last week. If it is meant to stay like this, say on this alert’s page what wait is normal now. Until then"
              : h.long
                ? "Relay never takes a wait of about an hour as normal by itself. If it is fine here, say so on this alert’s page. Until then"
                : "Until it is clear whether that is usual here,") +
            " you hear about it at most once a day, unless a job waits longer than that, nothing starts for longer than usual or many more jobs join."
          : "",
    };
  const key = i.s.source + ":" + i.s.pool;
  setLine(db, ws, key, {
    minutes: h.minutes,
    by: "relay",
    at: now,
    // Every route has to hear of it. `announce` takes this away once they have.
    tell: { id: i.id, name, often },
    ...(h.set && { was: h.set.minutes }),
  });
  noteChange(
    db,
    ws,
    now,
    "Relay learned that waits of up to " +
      h.minutes +
      " minutes are normal for " +
      name.replaceAll("`", "") +
      (h.set ? ", was " + h.set.minutes : ""),
  );
  return {
    text:
      often +
      "From now on Relay treats up to " +
      h.minutes +
      " minutes as normal for " +
      name +
      (h.set
        ? ". That was " +
          h.set.minutes +
          " minutes, so this line is getting slower. If you did not expect that, another runner would help"
        : "") +
      ". You can change the limit on this alert’s page.",
  };
}
// Settings a household can change from the page where the question comes up. Every change is dated in Trends.
export function setLine(db, ws, key, value) {
  const own = JSON.parse(
    db.get("SELECT settings FROM workspaces WHERE id = ?", ws).settings,
  );
  db.run(
    "UPDATE workspaces SET settings = ? WHERE id = ?",
    JSON.stringify({ ...own, lines: { ...own.lines, [key]: value } }),
    ws,
  );
}
export const noteChange = (db, ws, now, title) =>
  db.run(
    "INSERT INTO changes (id, workspace, at, kind, title) VALUES (?,?,?,'setting',?)",
    randomUUID(),
    ws,
    now,
    title,
  );

// A machine that goes offline at the same hour on several days is probably meant to.
function nightly(db, ws, x, now) {
  if (!["dark", "down"].includes(x.kind)) return 0;
  const days = new Set(
    db
      .all(
        "SELECT opened FROM incidents WHERE workspace = ? AND key = ? AND outcome = 'recovered' AND opened > ?",
        ws,
        x.key,
        now - 8 * DAY,
      )
      .filter(({ opened }) => {
        const off = (now - opened) % DAY;
        return (
          now - opened > DAY / 2 && Math.min(off, DAY - off) <= 90 * MINUTE
        );
      })
      .map(({ opened }) => Math.round((now - opened) / DAY)),
  ).size;
  return days >= 2 ? days + 1 : 0;
}

export const ended = (i, now) => duration((i.resolved ?? now) - i.opened);
// Needs a person now, as opposed to settling or waiting for the next job to hit it.
export const pressing =
  "resolved IS NULL AND idle IS NULL AND clearing IS NULL AND kind <> 'line'";
