// What Relay promises in a message, it keeps. Lines that stop behind a fix, idle runners that take nothing, messages
// that arrive late, one collector with several accounts, and the page that says what each route hears next.
import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { diagnose } from "../lib/diagnosis.js";
import { parse, record } from "../saas/observations.mjs";
import { linux } from "./fake-github.mjs";
import {
  cancel,
  closeAll,
  heard,
  hours,
  job,
  keep,
  local,
  runner,
  scene,
  scratch,
  start,
} from "./saas-kit.mjs";

const MIN = 60000,
  HOUR = 60 * MIN,
  DAY = 24 * HOUR,
  gpu = [...linux, "gpu"],
  cuda = [...linux, "cuda"];
const { dir, clean } = scratch();
after(clean);
afterEach(closeAll);
const last = (s) => heard(s.box, "/a").at(-1);
const finish = (j, at) =>
  Object.assign(j, { status: "completed", result: "success", end: at });
const box = (state, busy) => [
  runner("tower", linux),
  runner("gpu-box", gpu, state, busy),
];
const three = (s, name = "GPU ") =>
  [1, 2, 3].map((n) => job("acme/app", name + n, gpu, s.now()));
const page = async (s, id = s.open()[0].id) =>
  (await s.user.get("/alerts/" + id)).text
    .replace(/<head[^]*?<\/head>|<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
// Minutes from the start of `work` until the route has heard `n` more messages.
async function until(s, n, most, step) {
  const from = s.now(),
    had = s.said().length;
  while (s.said().length < had + n) {
    if (s.now() - from > most * MIN)
      throw Error("Nothing said in " + most + " minutes: " + s.said());
    await step();
  }
  return Math.round((s.now() - from) / MIN);
}

test("a line that stops after “back and working” is reported, whether or not Relay can see why", async () => {
  // Busy with work from a repository that is not watched.
  const s = await scene("Unseen Work", "acme"),
    jobs = three(s);
  await s.play(4, "acme", box("online"));
  await s.play(20, "acme", box("offline"), jobs, 2);
  await s.play(4, "acme", box("online", true), jobs);
  assert.deepEqual(s.said(), [
    "opened: gpu-box is offline and is the only match",
    "eased: gpu-box is back and working. 3 jobs are still in line.",
  ]);
  assert.match(last(s).text, /gpu-box is busy with a job that Relay can’t see/);
  assert.match(last(s).text, /or if none of them does for an hour\./);
  assert.doesNotMatch(last(s).text, /Nothing is broken/);
  const took = await until(s, 1, 90, () =>
    s.play(1, "acme", box("online", true), jobs),
  );
  assert.ok(took >= 55 && took <= 62, "an hour after the fix, not " + took);
  assert.deepEqual(s.said().slice(2), [
    "changed: gpu-box is back, but 3 jobs have been stuck in line for over an hour",
  ]);
  assert.match(last(s).text, /The line behind it has stopped moving/);
  assert.match(last(s).text, /On gpu-box, check what it is running/);
  assert.match(
    await s.page(),
    /1 problem open\. It needs you\. Not moving gpu-box is back, but 3 jobs/,
  );
  // Said once. A day later it is a reminder like any other.
  await s.play(12 * 60, "acme", box("online", true), jobs, 4);
  assert.equal(s.said().length, 3);

  // Busy with the first of them. The message names it.
  const r = await scene("Seen Work", "birch"),
    [first, ...rest] = [1, 2, 3].map((n) =>
      job("birch/app", "GPU " + n, gpu, r.now()),
    );
  await r.send.birch(box("online"));
  await r.play(20, "birch", box("offline"), [first, ...rest], 2);
  start(first, "gpu-box", r.now());
  await r.play(64, "birch", box("online", true), [first, ...rest]);
  assert.match(r.said().at(-1), /but 2 jobs have been stuck in line/);
  assert.match(last(r).text, /gpu-box is running GPU 1, for 1h \dm so far/);
  assert.match(last(r).text, /Open GPU 1 in GitHub/);
  // It moves again, and the last one starting is the end of it.
  finish(first, r.now());
  start(rest[0], "gpu-box", r.now());
  await r.play(3, "birch", box("online", true), [first, ...rest]);
  assert.match(await r.page(), /Nothing needs you now/);
  finish(rest[0], r.now());
  start(rest[1], "gpu-box", r.now());
  await r.play(3, "birch", box("online", true), [first, ...rest]);
  assert.match(r.said().at(-1), /^resolved: Recovered: /);
  assert.equal(r.open().length, 0);
});

test("a bounce that nobody heard of does not put off the promised word about a stopped line", async () => {
  for (const how of ["route down", "quiet hours"]) {
    const s = await scene("Unheard Bounce " + how, "acme"),
      jobs = three(s);
    await s.send.acme(box("online"));
    await s.play(6, "acme", box("offline"), jobs);
    await s.play(4, "acme", box("online", true), jobs);
    assert.match(last(s).text, /or if none of them does for an hour/);
    const told = s.now(),
      heard = s.said().length;
    if (how === "route down") s.box.answer = 503;
    else await hours(s, 1, 40, { hold: "all" });
    // Down for a while and back, half an hour later. The route still believes that the machine is back.
    await s.play(20, "acme", box("offline"), jobs);
    await s.play(18, "acme", box("online", true), jobs);
    const tries = s.said().length;
    s.box.answer = 200;
    if (how === "quiet hours") assert.equal(tries, heard);
    while (s.said().length === tries && s.now() - told < 3 * HOUR)
      await s.play(1, "acme", box("online", true), jobs);
    const took = (s.now() - told) / MIN;
    assert.ok(took <= 62, how + ": promised within an hour, took " + took);
    assert.match(s.said().at(-1), /3 jobs have been stuck in line for over/);
    // It stays a problem on the page until one of them starts.
    await s.play(5, "acme", box("online", true), jobs);
    assert.match(await s.page(), /1 problem open\. .*Not moving/);
    start(jobs[0], "gpu-box", s.now());
    await s.play(1, "acme", box("online", true), jobs);
    assert.match(await s.page(), /Nothing needs you now/);
    assert.equal(s.said().length, tries + 1);
  }
});

test("a slow but moving line is not called stopped, and jobs of an hour and more do not bring a message each", async () => {
  for (const [long, most] of [
    [50, 3],
    [75, 6],
  ]) {
    const s = await scene("Slow Line " + long, "acme"),
      jobs = Array.from({ length: 7 }, (_, n) =>
        job("acme/app", "GPU " + n, gpu, s.now()),
      );
    await s.send.acme(box("online"));
    await s.play(20, "acme", box("offline"), jobs, 2);
    for (const j of jobs) {
      start(j, "gpu-box", s.now());
      await s.play(long, "acme", box("online", true), jobs, 2);
      finish(j, s.now());
    }
    await s.play(4, "acme", box("online"), jobs);
    if (long < 60)
      assert.ok(!s.said().some((x) => /stuck in line/.test(x)), s.said());
    assert.ok(s.said().length <= most, s.said().join("\n"));
    assert.match(s.said().at(-1), /^resolved: Recovered/);
  }
});

test("the next job on a cause that went quiet is reported, and a longer pause is announced and kept, even over a restart", async () => {
  const path = join(dir, "promise.sqlite"),
    s = await scene("Promise", { path }, "acme"),
    up = [runner("tower", linux)];
  await s.send.acme(up);
  const push = async (n) => {
    const j = job("acme/app", n, cuda, s.now());
    await s.play(20, "acme", up, [j]);
    cancel(j, s.now());
    await s.play(15, "acme", up, [j]);
  };
  await push("One");
  await push("Two");
  assert.match(last(s).text, /over 15 minutes, Relay tells you\.$/);
  // The third used to wait almost six hours for a word.
  const j = job("acme/app", "Three", cuda, s.now());
  assert.equal(await until(s, 1, 30, () => s.play(1, "acme", up, [j])), 15);
  assert.match(s.said().at(-1), /^reminder: Stuck on this again/);
  cancel(j, s.now());
  await s.play(12, "acme", up, [j]);
  assert.match(s.said().at(-1), /^ended: Three ended without running/);
  // By now it has come back twice, so the next pause is two hours, and the message says until when.
  const [, hhmm] =
      /Relay tells you, but not before (\d\d:\d\d) UTC(?: on .+?)?\. It leaves longer gaps/.exec(
        last(s).text,
      ),
    at = new Date(s.now());
  at.setUTCHours(...hhmm.split(":").map(Number), 0, 0);
  if (at < s.now()) at.setUTCDate(at.getUTCDate() + 1);
  assert.match(await page(s), /not before \w+ \d+|not before \d{4}-/);
  const { box: inbox } = s,
    said = () => heard(inbox, "/a").filter((x) => x.incident),
    had = said().length,
    clock = s.now();
  await s.relay.close();
  const t = await local({ path });
  t.skip(clock - t.now());
  const c = t.relay.db.get("SELECT * FROM collectors"),
    four = job("acme/app", "Four", cuda, t.now());
  while (said().length === had && t.now() < +at + HOUR) {
    t.skip(MIN);
    record(
      t.relay.db,
      { ...c, observed: null },
      parse({
        v: 1,
        sent: t.now(),
        observed: t.now(),
        runners: up,
        jobs: [{ ...four, seen: t.now() }],
        coverage: { fresh: 1, total: 1, errors: 0, pending: 0 },
      }),
      t.now(),
    );
    await t.relay.tick();
  }
  assert.match(said().at(-1).title, /^Stuck on this again/);
  const late = (t.now() - at) / MIN;
  assert.ok(late >= 0 && late <= 2, "promised " + hhmm + ", off by " + late);
});

test("the promise after a quiet spell follows the household’s own limit, and says when quiet hours delay it", async () => {
  const s = await scene("Long Limit", "acme"),
    busy = [runner("solo", linux, "online", true)],
    j = job("acme/app", "Build", linux, s.now());
  await s.user.post("/rules", {
    longWait: 40,
    stall: 120,
    silence: 10,
    offline: "all",
  });
  await s.user.post("/quiet", {
    on: "1",
    from: new Date(s.now() + 12 * HOUR).toISOString().slice(11, 16),
    to: new Date(s.now() + 13 * HOUR).toISOString().slice(11, 16),
    zone: "UTC",
    hold: "all",
    ...Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => ["day" + d, "1"])),
  });
  await s.play(42, "acme", busy, [j]);
  cancel(j, s.now());
  await s.play(12, "acme", busy, [j]);
  assert.match(
    last(s).text,
    /for over 40 minutes, Relay tells you\. In quiet hours that waits until they end\./,
  );
});

// Jobs arrive every four minutes and take ten. `deaf` is online and idle, and never takes one.
async function pool(s, minutes, repos, { deaf = true, jobs = [], busy = {} }) {
  for (let m = 0; m < minutes; m++) {
    if (m % 4 === 0)
      jobs.push(
        job(
          "acme/r" + (jobs.length % repos),
          "J" + jobs.length,
          linux,
          s.now(),
        ),
      );
    for (const h of deaf ? ["one", "two"] : ["one", "two", "deaf"]) {
      if (busy[h] && s.now() - busy[h].start > 9 * MIN) {
        finish(busy[h], s.now());
        busy[h] = null;
      }
      const next = !busy[h] && jobs.find((x) => x.status === "queued");
      if (next) busy[h] = start(next, h, s.now());
    }
    await s.play(
      1,
      "acme",
      ["one", "two", "deaf"].map((n) => runner(n, linux, "online", !!busy[n])),
      jobs.filter((j) => !j.end || j.end > s.now() - 5 * MIN),
    );
  }
  return { jobs, busy };
}

test("one idle runner that takes nothing is one alert, however many jobs and repositories pass it", async () => {
  for (const repos of [1, 7]) {
    const s = await scene("Deaf " + repos, "acme"),
      state = await pool(s, 240, repos, {});
    assert.deepEqual(
      s.said().map((x) => x.replace(/\d+ jobs?/, "N jobs")),
      ["opened: deaf is idle but has not taken N jobs"],
    );
    // The long line beside it is the same problem, with one set of instructions.
    assert.match(last(s).text, /one and two can still take it when free/);
    assert.match(
      last(s).text,
      /On deaf, check that its service is still listening .*If it is, check in GitHub that its runner group allows acme\/r/,
    );
    assert.doesNotMatch(last(s).text, /another runner/);
    const kinds = s.open().map((i) => i.kind);
    assert.deepEqual(kinds, ["undispatched"]);
    // It takes one at last, and then the line drains. That is when it is over.
    const n = s.said().length;
    await pool(s, 200, repos, { ...state, deaf: false });
    const after = s.said().slice(n);
    assert.equal(after.length, 1, after.join("\n"));
    assert.match(
      after.at(-1),
      /Jobs for Linux and X64 are starting in good time again/,
    );
  }
});

test("a partial reading that leaves out the rest of a long line does not end it", async () => {
  const s = await scene("Half A Line", "acme"),
    busy = [runner("solo", linux, "online", true)],
    a = job("acme/app", "First", linux, s.now()),
    b = job("acme/web", "Second", linux, s.now() + 2 * MIN),
    missing = {
      coverage: { fresh: 1, total: 2, errors: 1, pending: 0, backfill: 0 },
    };
  await s.play(2, "acme", busy, [a]);
  await s.play(10, "acme", busy, [a, b]);
  // The second repository can't be read for a while. The first job reaches the limit and then starts.
  for (let i = 0; i < 8; i++) {
    s.skip(MIN);
    if (i === 6) start(a, "solo", s.now());
    await s.send.acme(busy, [a], missing);
  }
  await s.play(4, "acme", busy, [a, b]);
  assert.deepEqual(s.said(), ["opened: 1 job waiting over 15 minutes"]);
  start(b, "solo", s.now());
  await s.play(2, "acme", busy, [a, b]);
  assert.equal(s.said().length, 2);
  assert.match(s.said()[1], /^resolved: Recovered/);
});

test("a held-back job that starts elsewhere does not clear the runner that passed it over", async () => {
  const s = await scene("Elsewhere", "acme"),
    fleet = (one, deaf = "online") => [
      runner("deaf", linux, deaf),
      runner("one", linux, "online", one),
    ],
    j = job("acme/app", "Build", linux, s.now());
  await s.play(5, "acme", fleet(true));
  j.created = s.now();
  // The other runner works, so the job is only in line until it has waited too long.
  await s.play(14, "acme", fleet(true), [j]);
  assert.deepEqual(s.said(), []);
  await s.play(3, "acme", fleet(true), [j]);
  assert.deepEqual(s.said(), [
    "opened: deaf is idle but has not taken this job",
  ]);
  start(j, "one", s.now());
  await s.play(12, "acme", fleet(true), [j]);
  assert.deepEqual(s.said().slice(1), [
    "ended: Build has started on one, but deaf still has not taken a job",
  ]);
  assert.match(last(s).text, /deaf is idle and has not been seen to take/);
  assert.match(await s.page(), /Nothing needs you now\. .*Not fixed, but no/);
  // Something else running does not prove anything about it. A job of its own does.
  finish(j, s.now());
  const k = start(job("acme/web", "Docs", linux, s.now()), "deaf", s.now());
  await s.play(1, "acme", fleet(false), [j, k]);
  assert.deepEqual(s.said().slice(2), [
    "resolved: Recovered: deaf is taking jobs again",
  ]);

  // Taken off GitHub instead, it is gone and not fixed.
  const r = await scene("Removed", "birch"),
    b = job("birch/app", "Build", linux, r.now());
  await r.play(5, "birch", fleet(true));
  b.created = r.now();
  await r.play(17, "birch", fleet(true), [b]);
  start(b, "one", r.now());
  await r.play(2, "birch", fleet(true).slice(1), [b]);
  assert.deepEqual(r.said().slice(1), ["ended: deaf is no longer registered"]);
});

test("a promise already made comes before the spacing of messages about a wide hold", async () => {
  const s = await scene("Promise First", "acme"),
    fleet = (deaf = false) => [
      runner("deaf", linux, "online", deaf),
      runner("one", linux, "online", true),
    ],
    j = job("acme/app", "Build", linux, s.now() + 5 * MIN),
    late = job("acme/web", "Docs", linux, s.now() + 5 * MIN);
  await s.play(5, "acme", fleet());
  await s.play(17, "acme", fleet(), [j]);
  // It takes a job at last, but not the held one, so from here on the repository is what it refuses.
  const other = start(job("acme/lib", "Lib", linux, s.now()), "deaf", s.now());
  await s.play(1, "acme", fleet(true), [j, other]);
  finish(other, s.now());
  await s.play(5, "acme", fleet(), [j, other]);
  cancel(j, s.now());
  await s.play(12, "acme", fleet(), [j]);
  assert.match(s.said().at(-1), /^ended: /);
  assert.match(last(s).text, /for over 15 minutes, Relay tells you\.$/);
  const n = s.said().length;
  // Another repository's job has been waiting out of sight for longer than that.
  await s.play(1, "acme", fleet(), [late]);
  assert.equal(s.said().length, n + 1, "not ten minutes later");
  assert.match(s.said().at(-1), /deaf is idle but has not taken this job$/);
  assert.match(last(s).text, /Relay last said that nothing was waiting on it/);
});

test("work done before a runner stopped taking jobs does not count as proof that it takes them", async () => {
  const s = await scene("Worked Before", "acme"),
    fleet = (deaf, busy) =>
      [
        runner("deaf", linux, deaf, busy),
        runner("one", linux, "online", true),
      ].slice(0, busy == null ? 1 : 2),
    jobs = [0, 1, 2, 3].map((n) =>
      job("acme/r" + n, "Job " + n, linux, s.now()),
    );
  // The alert begins as an outage. The machine comes back, works for a while, and then takes nothing more.
  await s.play(2, "acme", fleet("online"), []);
  await s.play(4, "acme", fleet("offline"), jobs);
  start(jobs[0], "deaf", s.now());
  await s.play(8, "acme", fleet("online", true), jobs);
  finish(jobs[0], s.now());
  await s.play(5, "acme", fleet("online", false), jobs);
  const n = s.said().length;
  assert.ok(
    s
      .said()
      .slice(-2)
      .some((x) => /deaf is idle but has not taken 3 jobs$/.test(x)),
    s.said().join("; "),
  );
  // The oldest job starts elsewhere, so other repositories are next in line for it. That is the same problem.
  for (const j of jobs.slice(1, 3)) {
    start(j, "one", s.now());
    await s.play(25, "acme", fleet("online", false), jobs);
  }
  assert.deepEqual(
    s
      .said()
      .slice(n)
      // That the oldest has waited an hour is said, but not as another problem.
      .filter((x) => /deaf/.test(x) && !/^worse: /.test(x)),
    [],
  );
});

test("another machine’s trouble never takes over an alert, and one that comes back is not announced twice", async () => {
  const s = await scene("Apart", "acme"),
    fleet = (one, busy = true) => [
      runner("deaf", linux),
      runner("one", linux, one, busy),
    ],
    j = job("acme/app", "Build", linux, s.now());
  await s.play(5, "acme", fleet("online"));
  j.created = s.now();
  await s.play(17, "acme", fleet("online"), [j]);
  // The job starts on the other runner, which then goes offline with it.
  start(j, "one", s.now());
  await s.play(4, "acme", fleet("offline", false), [j]);
  assert.deepEqual(s.said(), [
    "opened: deaf is idle but has not taken this job",
    "opened: one went offline while running Build",
  ]);
  assert.deepEqual(
    s
      .open()
      .map((i) => i.kind)
      .sort(),
    ["lost", "undispatched"],
  );

  // An idle runner that takes nothing drops out for a few minutes while the line beside it grows long.
  const t = await scene("Idle Dropout", "cedar"),
    pair = (deaf) => [
      runner("deaf", linux, deaf),
      runner("one", linux, "online", true),
    ];
  await t.play(5, "cedar", pair("online"));
  const wait = [1, 2].map((n) => job("cedar/app", "Job " + n, linux, t.now()));
  await t.play(17, "cedar", pair("online"), wait);
  await t.play(5, "cedar", pair("offline"), wait);
  // While it is away only the long line is left, and that has been said.
  assert.match(await page(t), /2 jobs waiting over 15 minutes .*also matches/);
  await t.play(9, "cedar", pair("online"), wait);
  assert.deepEqual(t.said(), ["opened: deaf is idle but has not taken 2 jobs"]);
  assert.equal(t.open().length, 1);

  // It comes back, and for a few minutes only the oldest job seems to have somewhere to go. The line behind it is
  // still the same long line.
  const u = await scene("Idle Return", "dogwood");
  await u.play(5, "dogwood", pair("online"));
  const line = [0, 3, 4].map((n, i) =>
    job("dogwood/app", "Job " + i, linux, u.now() + n * MIN),
  );
  await u.play(3, "dogwood", pair("online"), line.slice(0, 1));
  await u.play(2, "dogwood", pair("online"), line);
  await u.play(11, "dogwood", pair("offline"), line);
  assert.deepEqual(u.said(), ["opened: 1 job waiting over 15 minutes"]);
  await u.play(9, "dogwood", pair("online"), line);
  assert.deepEqual(u.said().slice(1), [
    "changed: Still a problem: deaf is idle but has not taken 3 jobs",
  ]);
  assert.equal(u.open().length, 1);

  // A slow job whose runner drops out for a while is one slow job.
  const r = await scene("Slow Twice", "birch"),
    long = job("birch/app", "Train", linux, r.now()),
    solo = (state) => [
      runner("solo", linux, state, state === "online"),
      runner("mini", gpu),
    ];
  await r.send.birch(solo("online"));
  start(long, "solo", r.now());
  await r.play(124, "birch", solo("online"), [long], 2);
  await r.play(6, "birch", solo("offline"), [long]);
  await r.play(6, "birch", solo("online"), [long]);
  assert.deepEqual(r.said(), [
    "opened: Train is running far longer than usual",
    "opened: solo went offline while running Train",
    "resolved: Recovered: solo is back online",
  ]);
});

test("one start is one message, even if it ends two alerts", async () => {
  const s = await scene("Double End", "acme"),
    fleet = (deaf) => [
      runner("deaf", linux, "online", deaf),
      runner("one", linux, "online", true),
    ];
  await s.play(5, "acme", fleet(false));
  const jobs = [1, 2].map((n) => job("acme/app", "Build " + n, linux, s.now()));
  await s.play(17, "acme", fleet(false), jobs);
  assert.equal(s.said().length, 1);
  // Both start on the runner that had been passing them over.
  start(jobs[0], "deaf", s.now());
  start(jobs[1], "deaf", s.now());
  await s.play(1, "acme", fleet(true), jobs);
  assert.deepEqual(s.said().slice(1), [
    "resolved: Recovered: 2 jobs have started",
  ]);

  // Two alerts about one job, whose ends came at different times, but a dead route kept both.
  const late = await scene("Late Double", "elm"),
    k = job("elm/app", "Shared", gpu, late.now()),
    gap = [runner("tower", linux)];
  await late.play(20, "elm", box("online", true), [k]);
  assert.match(late.said().at(-1), /1 job for gpu waiting over 15 minutes/);
  late.box.answer = 503;
  start(k, "gpu-box", late.now());
  await late.play(2, "elm", box("online", true), [k]);
  const [row] = late.relay.db.all(
    "SELECT d.*, k.facts, k.part FROM deliveries d JOIN covers k ON k.delivery = d.id WHERE d.event = 'resolved'",
  );
  // A second alert about the same job, which ended an hour earlier on the same route.
  const { db } = late.relay,
    copy = (id) => ({ ...JSON.parse(row.part), id, end: undefined });
  db.run(
    "INSERT INTO incidents (id, workspace, key, kind, title, why, todo, opened, updated, resolved, outcome) SELECT 'twin', workspace, 'twin', 'offline', 'gpu-box is offline', '', '', opened, updated, resolved, outcome FROM incidents LIMIT 1",
  );
  db.run(
    "INSERT INTO deliveries (id, workspace, channel, incident, event, body, created, attempts, next, tried, error) SELECT 'twin', workspace, channel, 'twin', event, body, created - 3600000, 3, next, tried, error FROM deliveries WHERE id = ?",
    row.id,
  );
  db.run(
    "INSERT INTO covers (delivery, incident, event, facts, part) VALUES ('twin', 'twin', 'resolved', ?, ?)",
    row.facts,
    JSON.stringify(copy("twin")),
  );
  const tries = late.said().length;
  late.box.answer = 200;
  await late.play(70, "elm", gap, [k], 4);
  assert.deepEqual(late.said().slice(tries), [
    "resolved: Recovered: Shared has started",
  ]);
  assert.equal(last(late).incidents.length, 2);

  assert.match(last(late).text, /^This ends 2 alerts: “.+” and “.+”\./);

  // The same when they give up instead: the cause is not fixed, and that is said once too.
  const r = await scene("Double Loss", "birch");
  await r.play(5, "birch", fleet(false));
  const lost = [1, 2].map((n) => job("birch/app", "Test " + n, linux, r.now()));
  await r.play(17, "birch", fleet(false), lost);
  lost.forEach((j) => cancel(j, r.now()));
  await r.play(13, "birch", fleet(false), lost);
  assert.equal(r.said().length, 2, r.said().join("\n"));
  assert.match(last(r).title, /ended without running$/);
  assert.match(last(r).text, /deaf is idle and has not been seen to take/);
  // Behind two alerts, it names both and promises once. A pause that one of them announced counts for the message.
  const { compose, part } = await import("../saas/messages.mjs"),
    end = (id, title, pause) =>
      part(
        "ended",
        { id, kind: "wait", title, why: "", todo: "", opened: r.now() - HOUR },
        {
          said: { title: "Test ended without running", text: title + "." },
          end: "one",
          at: r.now(),
          patience: 15 * MIN,
          pause,
        },
        r.now(),
      ),
    m = compose(
      [end("a", "Line A", 0), end("b", "Line B", r.now() + 2 * HOUR)],
      "",
      r.now(),
    );
  assert.match(m.text, /^It was behind 2 alerts: “Line A” and “Line B”\./);
  assert.equal(m.text.split("Relay tells you").length, 2);
  assert.match(m.text, /but not before \d\d:\d\d UTC/);
});

test("jobs behind held-back ones get the same cause, and nobody is told to add a runner beside idle ones", () => {
  const now = Date.now(),
    look = (runners, jobs, more = {}) =>
      diagnose(
        {
          runners,
          queued: jobs,
          running: [],
          recent: [],
          events: { arrivals: 0, starts: 0, cancellations: 0 },
          ...more,
        },
        now,
      ),
    free = (name, minutes, busy = false) => ({
      ...runner(name, linux, "online", busy),
      since: now - minutes * MIN,
    }),
    waits = (n, minutes, repo = (i) => "acme/r" + i) =>
      Array.from({ length: n }, (_, i) =>
        job(repo(i), "J" + i, linux, now - minutes * MIN + i),
      );
  // Every matching runner idles: they are all blocked, for one reason.
  const wide = look([free("one", 200), free("two", 200)], waits(8, 180));
  assert.equal(wide.blocked, 8);
  assert.equal(wide.verdict, "None can start.");
  assert.equal(wide.actions.length, 1);
  assert.equal(
    wide.actions[0].title,
    "one and two are idle but have not taken 8 jobs",
  );
  assert.match(
    wide.actions[0].todo,
    /allows acme\/r0, acme\/r1, .* and 2 more/,
  );
  assert.doesNotMatch(JSON.stringify([...wide.causes.values()]), /add another/);
  // A job that has only just arrived may still be taken.
  const fresh = look(
    [free("one", 200)],
    [...waits(1, 60), job("acme/new", "New", linux, now - 20000)],
  );
  const newest = [...fresh.causes.values()].at(-1);
  assert.equal(newest.kind, "ready");
  assert.match(
    newest.why,
    /has not taken an older job, so this one may be held/,
  );
  // Beside runners that work, the jobs are in line, and the idle one is the thing to fix.
  const part = look(
    [free("deaf", 90), free("one", 5, true), free("two", 5, true)],
    waits(4, 30),
  );
  assert.equal(part.blocked, 0, "they can start when a runner is free");
  assert.equal(part.state, "behind");
  const [held, ...rest] = [...part.causes.values()];
  assert.equal(held.kind, "undispatched");
  assert.match(held.why, /one and two can still take it when free/);
  assert.equal(held.rank, "1st of 4");
  for (const x of rest) {
    assert.equal(
      x.title,
      "one and two are both busy, and deaf is not taking jobs",
    );
    assert.match(x.todo, /^Get deaf taking jobs again before you add a runner/);
  }
  // A runner that has only just become free is spare capacity as well.
  const soon = look([free("one", 1), free("two", 5, true)], waits(3, 30));
  assert.match([...soon.causes.values()].at(-1).todo, /^Nothing to add yet/);
  // With no idle runner at all, adding one is fair advice.
  const full = look([free("one", 5, true)], waits(2, 30));
  assert.match([...full.causes.values()][0].todo, /add another runner/);
  // Without start times, as in the private view, a whole day of idle readings says the same.
  const bare = [
    { ...runner("one", linux), since: undefined },
    { ...runner("two", linux, "online", true), since: undefined },
  ];
  const day = look(bare, waits(3, 30), {
    totals: { one: [0, 40], two: [30, 40] },
  });
  assert.match([...day.causes.values()].at(-1).title, /one is not taking jobs/);
});

test("a wide hold is one message, and two long lines have titles that tell them apart", async () => {
  const s = await scene("Wide", "acme"),
    up = [runner("one", linux), runner("two", linux)];
  await s.play(6, "acme", up);
  const jobs = Array.from({ length: 8 }, (_, i) =>
    job("acme/r" + i, "J" + i, linux, s.now()),
  );
  await s.play(180, "acme", up, jobs, 2);
  assert.deepEqual(s.said(), [
    "opened: one and two are idle but have not taken 8 jobs",
  ]);
  const fleet = await s.user.json("/fleet");
  assert.equal(fleet.queued.length, 8);

  const r = await scene("Two Lines", "birch"),
    busy = ["gpu", "arm-big"].map((l) =>
      runner("on-" + l, [...linux, l], "online", true),
    );
  await r.play(
    17,
    "birch",
    busy,
    ["gpu", "arm-big"].map((l) =>
      job("birch/app", "On " + l, [...linux, l], r.now()),
    ),
  );
  assert.deepEqual(r.said().sort(), [
    "opened: 1 job for arm-big waiting over 15 minutes",
    "opened: 1 job for gpu waiting over 15 minutes",
  ]);

  // And so do two that end in the same minute.
  const t = await scene("Two Ends", "cedar"),
    pairs = ["gpu", "arm-big"].flatMap((l) =>
      [1, 2].map((n) =>
        job("cedar/app", l + " " + n, [...linux, l], t.now(), {
          runner: "",
        }),
      ),
    );
  await t.play(17, "cedar", busy, pairs);
  for (const j of pairs) start(j, "on-" + j.labels.at(-1), t.now());
  await t.play(1, "cedar", busy, pairs);
  assert.deepEqual(t.said().slice(2).sort(), [
    "resolved: Recovered: 2 jobs for arm-big have started",
    "resolved: Recovered: 2 jobs for gpu have started",
  ]);
});

test("a message held while the collector slept says when it was true", async () => {
  const s = await scene("Sleepy", "acme"),
    up = [runner("tower", linux)];
  await s.send.acme(up);
  await hours(s, 1, 480, { hold: "all" });
  await s.play(10, "acme", up, [job("acme/app", "Nightly", cuda, s.now())]);
  const seen = new Date(s.now()).toISOString();
  for (let i = 0; i < 484; i += 4) {
    s.skip(4 * MIN);
    await s.relay.tick();
  }
  const m = heard(s.box, "/a").find((x) => x.event === "opened");
  assert.match(
    m.title,
    new RegExp("^As of " + seen.slice(11, 16) + " UTC.*: No runner has cuda$"),
  );
  assert.match(m.text, /^Relay last saw this at .*, 7h \d+m ago\. .*may have/);
  assert.equal(m.asOf.slice(0, 16), seen.slice(0, 16));

  // With readings coming in, the same message is current and says nothing of the kind.
  const r = await scene("Awake", "birch");
  await r.send.birch(up);
  await hours(r, 1, 120, { hold: "all" });
  await r.play(124, "birch", up, [job("birch/app", "Nightly", cuda, r.now())]);
  assert.equal(last(r).title, "No runner has cuda");
  assert.match(
    last(r).text,
    /^1 job waiting, oldest 1h 5\dm|^1 job waiting, oldest 2h/,
  );
  assert.doesNotMatch(last(r).text, /last saw this/);
});

test("a message is dated on the household’s own clock, and one that outlives the plan is dated too", async () => {
  const s = await scene("Zone", "acme"),
    up = [runner("tower", linux)];
  await s.send.acme(up);
  await s.user.post("/quiet", {
    from: "23:00",
    to: "07:00",
    zone: "Australia/Sydney",
  });
  s.box.answer = 503;
  await s.play(2, "acme", up, [job("acme/app", "Train", cuda, s.now())]);
  // The plan ends with the alert still on its way. Nothing refreshes it any more.
  s.relay.db.run("UPDATE subscriptions SET status = 'ended', erase = NULL");
  s.skip(3 * HOUR);
  s.box.answer = 200;
  await s.relay.tick();
  const m = heard(s.box, "/a").findLast((x) => x.incident);
  assert.match(m.title, /^As of \d\d:\d\d UTC.*: No runner has cuda$/);

  const { clock } = await import("../saas/messages.mjs"),
    at = Date.parse("2026-12-28T20:05:00Z");
  assert.equal(clock(at, at + HOUR, "Australia/Sydney"), "07:05 AEDT");
  assert.match(
    clock(at, at + DAY, "Australia/Sydney"),
    /^07:05 AEDT on 29 Dec/,
  );
  assert.equal(clock(at, at + HOUR, ""), "20:05 UTC");
});

test("a route that was down hears the outcome once, and never an alert that is over", async () => {
  const s = await scene("Late Pair", "acme"),
    up = [runner("tower", linux)],
    fast = [runner("tower", cuda, "online", true)],
    j = job("acme/app", "Train", cuda, s.now());
  s.box.answer = 503;
  await s.play(25, "acme", up, [j]);
  const first = last(s);
  start(j, "tower", s.now());
  await s.play(20, "acme", fast, [j]);
  const n = s.said().length;
  s.box.answer = 200;
  await s.play(60, "acme", fast, [j]);
  assert.deepEqual(s.said().slice(n), [
    "resolved: Recovered: Train has started",
  ]);
  assert.match(
    last(s).text,
    /not answering while it was open, .*“No runner has cuda”, from \d\d:\d\d UTC.* to \d\d:\d\d UTC/,
  );
  assert.match(last(s).text, /This was at \d\d:\d\d UTC.*, \d+m \d+s ago\./);
  assert.notEqual(last(s).id, first.id);

  // Still broken, but for another reason: one alert, about what is wrong now.
  const r = await scene("Moved On", "birch"),
    k = job("birch/app", "Train", cuda, r.now()),
    fleet = (l, st) => [runner("tower", linux), runner("gpu-box", l, st)];
  await r.send.birch(fleet(gpu, "online"));
  r.box.answer = 503;
  await r.play(30, "birch", fleet(gpu, "online"), [k]);
  const ids = new Set(heard(r.box, "/a").map((x) => x.id));
  await r.play(120, "birch", fleet(cuda, "offline"), [k], 2);
  const m = r.said().length;
  r.box.answer = 200;
  await r.play(70, "birch", fleet(cuda, "offline"), [k], 2);
  assert.deepEqual(r.said().slice(m), [
    "opened: gpu-box is offline and is the only match",
  ]);
  assert.match(last(r).text, /1 job waiting, oldest [23]h/, "current details");
  assert.ok(!ids.has(last(r).id), "a new cause is never dropped as a repeat");
  assert.match(
    await page(r),
    /Alert not delivered to Signed webhook\. A newer message took its place/,
  );
});

test("a retry keeps its ID and its place while its details move on", async () => {
  const s = await scene("Same News", "acme"),
    up = [runner("tower", linux)],
    j = job("acme/app", "Train", cuda, s.now());
  s.box.answer = 503;
  await s.play(100, "acme", up, [j]);
  s.box.answer = 200;
  await s.play(70, "acme", up, [j]);
  const all = heard(s.box, "/a").filter((x) => x.incident);
  assert.equal(new Set(all.map((x) => x.id)).size, 1);
  assert.ok(all.length <= 8, "no more tries than the schedule allows");
  assert.match(all[0].text, /oldest 1m 0s/);
  assert.match(all.at(-1).text, /oldest 1h \d+m/);
  assert.doesNotMatch(all.at(-1).title, /As of/);
});

test("news held for quiet hours that then fails goes as soon as the route works again", async () => {
  const s = await scene("Held Late", "acme"),
    up = [runner("tower", linux)],
    j = job("acme/app", "Train", cuda, s.now());
  await s.send.acme(up);
  await hours(s, 1, 60, { hold: "all" });
  s.box.answer = 503;
  await s.play(110, "acme", up, [j]);
  const n = s.said().length;
  assert.ok(n > 1);
  s.box.answer = 200;
  await s.play(3, "acme", up, [
    j,
    job("acme/app", "Other", [...linux, "tpu"], s.now()),
  ]);
  assert.deepEqual(s.said().slice(n).sort(), [
    "opened: No runner has cuda",
    "opened: No runner has tpu",
  ]);
});

test("good news that may have arrived is taken back if it stops being true", async () => {
  const s = await scene("Half Heard", "acme"),
    jobs = three(s),
    got = [];
  let cut = false;
  const sink = createServer(async (req, res) => {
    let body = "";
    for await (const d of req) body += d;
    got.push(JSON.parse(body));
    // The message is read, but the connection drops before Relay learns of it.
    if (cut) req.socket.destroy();
    else res.end();
  });
  await new Promise((ok) => sink.listen(0, "127.0.0.1", ok));
  keep(() => (sink.closeAllConnections(), new Promise((ok) => sink.close(ok))));
  await s.user.post("/channels", {
    kind: "json",
    url: "http://127.0.0.1:" + sink.address().port,
  });
  await s.send.acme(box("online"));
  await s.play(20, "acme", box("offline"), jobs);
  cut = true;
  await s.play(3, "acme", box("online", true), jobs);
  assert.match(got.at(-1).title, /gpu-box is back and working/);
  cut = false;
  await s.play(6, "acme", box("offline"), jobs);
  assert.match(got.at(-1).title, /^Not fixed after all: gpu-box is offline/);
});

test("one collector that reads two accounts goes silent once and comes back once", async () => {
  const s = await scene("Dark House", "me", "club"),
    nuc = [runner("nuc", linux)],
    both = async (minutes) => {
      for (let i = 0; i < minutes; i++) {
        s.skip(MIN);
        await s.send.me(nuc);
        await s.send.club(nuc);
      }
    },
    dark = async (minutes) => {
      for (let i = 0; i < minutes; i++) {
        s.skip(MIN);
        await s.relay.tick();
      }
    };
  await s.send.me(nuc);
  // The second account reports a minute and a half later, and falls silent with the first.
  s.skip(1.5 * MIN);
  await s.send.club(nuc);
  await dark(25);
  assert.deepEqual(s.said(), ["opened: No updates from closet"]);
  assert.match(
    last(s).text,
    /reads 2 accounts for Relay, so the queues for club and me are unknown/,
  );
  assert.equal(last(s).incidents.length, 2);
  assert.match(
    await s.page(),
    /2 alerts that came up together.*No updates from closet for (club|me)/,
  );
  await both(3);
  assert.deepEqual(s.said().slice(1), [
    "resolved: Recovered: closet is sending updates again",
  ]);
  assert.match(last(s).text, /For club and me\./);
  // Only one account stops. That is a different problem, and the message names it.
  for (let i = 0; i < 14; i++) {
    s.skip(MIN);
    await s.send.me(nuc);
  }
  assert.deepEqual(s.said().slice(2), [
    "opened: No updates from closet for club",
  ]);

  // Both stop, and only one comes back. That waits a few minutes for the other, and then says which is missing.
  const r = await scene("Half Light", "me", "club");
  await r.send.me(nuc);
  await r.send.club(nuc);
  for (let i = 0; i < 14; i++) {
    r.skip(MIN);
    await r.relay.tick();
  }
  await r.play(8, "me", nuc);
  assert.equal(r.said().length, 1);
  await r.play(5, "me", nuc);
  assert.deepEqual(r.said().slice(1), [
    "resolved: Recovered: closet is sending updates again for me",
  ]);
  assert.match(last(r).text, /Still no updates for: club\./);
});

test("silence settles nothing: an alert that looked fixed stays that way until the next reading", async () => {
  const s = await scene("Blind Spot", "acme"),
    jobs = three(s);
  await s.send.acme(box("online"));
  await s.play(6, "acme", box("offline"), jobs);
  jobs.forEach((j) => cancel(j, s.now()));
  await s.play(1, "acme", box("offline"), jobs);
  assert.match(await s.page(), /Nothing needs you now/);
  for (let i = 0; i < 9; i++) {
    s.skip(MIN);
    await s.relay.tick();
  }
  s.skip(4 * MIN);
  await s.relay.tick();
  assert.match(await s.page(), /1 problem open\. .*No updates from closet/);
  const gone = s.open().find((i) => i.kind === "offline");
  assert.ok(gone.idle, "nobody has said that a job waits on it again");
  assert.match(await page(s, gone.id), /There is no fresh reading of this/);

  // The same when only one of two accounts goes quiet, or some repositories could not be read. The machine has
  // bounced once already, so it has to stay up for an hour, and the blind spell falls inside that hour.
  for (const how of ["silent", "partial"]) {
    const r = await scene("Half Blind " + how, "me", "club"),
      mini = [runner("mini", linux)],
      all = [];
    for (let i = 0; i < 2; i++) {
      const j = job("me/app", "Build " + i, gpu, r.now());
      all.push(j);
      await r.play(1, "me", box("online"), all);
      await r.play(6, "me", box("offline"), all);
      start(j, "gpu-box", r.now());
      await r.play(3, "me", box("online", true), all);
      await r.send.club(mini);
    }
    const [{ id }] = r.open();
    assert.match(await page(r, id), /It looks fixed\. Relay makes sure/);
    for (let i = 0; i < 9; i++) {
      r.skip(MIN);
      if (how === "partial")
        await r.send.me(box("online", true), [], {
          coverage: { fresh: 1, total: 2, errors: 1, pending: 0, backfill: 0 },
        });
      await r.send.club(mini);
      // Until the last full reading is too old to speak for everything.
      assert.match(
        await r.page(),
        how === "partial" || i > 2
          ? /Nothing seen that needs you now/
          : /Nothing (seen that )?needs you now/,
        how + " " + i,
      );
    }
    assert.match(await page(r, id), /There is no fresh reading of this/, how);
  }
});

test("an alert’s page says why each route was told or not, and when it hears next", async () => {
  const s = await scene("Outlook", "acme"),
    up = [runner("tower", linux)],
    j = job("acme/app", "Train", cuda, s.now());
  await s.user.post("/channels", { kind: "ntfy", url: s.box.url + "/phone" });
  const day = (t) => new Date(t).toISOString().slice(0, 16).replace("T", " ");
  await s.play(2, "acme", up, [j]);
  const told = await page(s);
  assert.match(
    told,
    /What you hear, and when .*Signed webhook and ntfy topic You have been told/,
  );
  assert.match(
    told,
    new RegExp("there is a reminder at " + day(s.now() - MIN + DAY)),
  );
  // Quiet: it says what would make Relay speak up, and when that will be.
  cancel(j, s.now());
  await s.play(1, "acme", up, [j]);
  assert.match(
    await page(s),
    new RegExp("If none does, you hear at " + day(s.now() + 10 * MIN)),
  );
  await s.play(12, "acme", up, [j]);
  const k = job("acme/app", "Again", cuda, s.now());
  await s.play(3, "acme", up, [k]);
  assert.match(
    await page(s),
    new RegExp(
      "had gone quiet\\. .*If it does not, Relay tells you at " +
        day(k.created + 15 * MIN),
    ),
  );
  await s.play(12, "acme", up, [k]);
  assert.match(s.said().at(-1), /Stuck on this again/);
  // Muted, held and failing routes each say so.
  const [{ id }] = s.open();
  await s.user.post("/alerts/" + id + "/mute");
  await s.play(1, "acme", up, [k]);
  assert.match(await page(s), /Muted, so nothing is sent unless the cause/);
  await hours(s, 1, 60, { hold: "all" });
  const t = job("acme/app", "Night", [...linux, "tpu"], s.now());
  await s.play(2, "acme", up, [k, t]);
  const night = s.open().find((i) => /tpu/.test(i.title)).id;
  assert.match(await page(s, night), /Held for quiet hours, .*goes out at/);
  s.box.answer = 503;
  await s.play(60, "acme", up, [k, t]);
  assert.match(
    await page(s, night),
    /Not delivered yet: The address answered 503\. Relay keeps the message current and tries again at/,
  );
  for (const c of s.relay.db.all("SELECT id FROM channels"))
    await s.user.post("/channels/" + c.id + "/remove");
  assert.match(await page(s, night), /You have no alert route/);
});

test("alerts from the previous Relay carry on: a stopped line is reported and a held-back runner still has to prove itself", async () => {
  const s = await scene("Upgraded", "acme"),
    jobs = three(s);
  await s.send.acme(box("online"));
  await s.play(10, "acme", box("offline"), jobs);
  await s.play(4, "acme", box("online", true), jobs);
  assert.equal(s.said().length, 2);
  // Round 4 counted the good news as if it had warned about a long wait, and kept no record of the last start.
  s.relay.db.run(
    `UPDATE covers SET facts = '["line","wait"]' WHERE event = 'eased'`,
  );
  s.relay.db.run(
    "UPDATE incidents SET outlook = '{}', subject = json_remove(subject, '$.moved', '$.started', '$.resumed')",
  );
  await s.play(62, "acme", box("online", true), jobs);
  assert.match(s.said().at(-1), /3 jobs have been stuck in line/);

  const r = await scene("Old Hold", "birch"),
    fleet = [runner("deaf", linux), runner("one", linux, "online", true)],
    j = job("birch/app", "Build", linux, r.now() + 5 * MIN);
  await r.play(5, "birch", fleet);
  await r.play(17, "birch", fleet, [j]);
  r.relay.db.run(
    "UPDATE incidents SET outlook = '{}', subject = json_remove(subject, '$.deaf')",
  );
  await r.play(2, "birch", fleet, [j]);
  start(j, "one", r.now());
  await r.play(12, "birch", fleet, [j]);
  assert.deepEqual(r.said().slice(1), [
    "ended: Build has started on one, but deaf still has not taken a job",
  ]);
});
