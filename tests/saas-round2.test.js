// Regression tests for reports and alerts that were once wrong while looking right.
import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { diagnose, roughly } from "../lib/diagnosis.js";
import { fakeGitHub, linux, mac } from "./fake-github.mjs";
import {
  browser,
  closeAll,
  heard,
  inbox,
  job,
  keep,
  local,
  machine,
  never,
  password,
  ran,
  runner,
  scratch,
} from "./saas-kit.mjs";

const MIN = 60000,
  HOUR = 60 * MIN,
  DAY = 24 * HOUR,
  gpu = [...linux, "gpu"],
  cuda = [...linux, "cuda"];
const { dir, clean } = scratch();
after(clean);
afterEach(closeAll);

const quiet = { arrivals: 0, starts: 0, cancellations: 0 };
const view = (runners, queued = [], more = {}) => ({
  runners,
  queued,
  running: [],
  events: quiet,
  ...more,
});
// A sign-in lasts 30 days, so a test that jumps further has to sign in again.
const again = async (user) =>
  assert.equal(
    (await user.post("/signin", { email: user.email, password })).to,
    "/",
  );

test("an empty queue is only good news when the next job has somewhere to run", () => {
  const now = Date.now(),
    say = (...runners) => {
      const { state, verdict, hint } = diagnose(view(runners), now);
      return [state, verdict, hint];
    };
  assert.deepEqual(say().slice(0, 2), ["none", "No runners are registered."]);
  assert.deepEqual(
    say(runner("a", linux, "offline"), runner("b", mac, "offline")).slice(0, 2),
    ["dark", "No runner is online."],
  );
  // One label has no cover although another runner is up.
  const [state, verdict, hint] = say(
    runner("tower", linux),
    runner("closet", gpu, "offline"),
  );
  assert.equal(state, "exposed");
  assert.equal(verdict, "closet is offline.");
  assert.match(hint, /need `gpu` would wait until closet is back/);
  assert.equal(
    say(runner("tower", gpu), runner("closet", linux, "offline"))[0],
    "clear",
    "an offline runner whose work another can do is not a gap",
  );
  assert.equal(
    say(
      runner("pc", linux, "online", false, "me/app"),
      runner("pc", linux, "offline", false, "me/blog"),
    )[1],
    "pc (me/blog) is offline.",
    "cover does not cross repositories",
  );
  assert.equal(say(runner("tower", linux, "online", true))[0], "full");
  assert.deepEqual(say(runner("tower", linux)), ["clear", "Keeping up.", ""]);
  assert.equal(
    diagnose(view([runner("x", linux, "unknown")]), now).state,
    "dark",
    "an unknown runner is not capacity",
  );
});

test("jobs behind the first get a place in line, not the first job's estimate", () => {
  const now = Date.now(),
    line = Array.from({ length: 5 }, (_, i) =>
      job("acme/app", "Job " + i, linux, now - (12 - i) * MIN),
    ),
    d = view([runner("solo", linux, "online", true)], line, {
      running: [
        job("acme/app", "Build", linux, now - 27 * MIN, {
          runner: "solo",
          start: now - 25 * MIN,
          p95: 30 * MIN - 1000,
        }),
      ],
    });
  const { causes, actions } = diagnose(d, now),
    fifth = causes.get(line[4].id);
  assert.equal(fifth.rank, "5th of 5");
  assert.match(fifth.why, /^The next slot usually opens within 5 minutes\./);
  assert.match(fifth.place, /5th in line by age, of 5 waiting for solo/);
  assert.match(fifth.place, /can’t say when this one starts/);
  assert.doesNotMatch(
    [...causes.values()].map((x) => x.why + x.place).join(),
    /\d+s\b/,
    "an estimate is never given to the second",
  );
  assert.equal(actions[0].jobs.length, 5);
  assert.deepEqual([30000, 4.2 * MIN, 22 * MIN, 100 * MIN].map(roughly), [
    "a minute",
    "5 minutes",
    "25 minutes",
    "2 hours",
  ]);
  // A free runner is matched to the oldest. The rest still count that job as ahead of them.
  const mixed = diagnose(
    view([runner("a", linux), runner("b", linux, "online", true)], line),
    now,
  ).causes;
  assert.equal(mixed.get(line[0].id).kind, "ready");
  assert.equal(mixed.get(line[1].id).rank, "2nd of 5");
  // Overlapping pools are rivals. Separate ones are not.
  const more = diagnose(
    view(
      [runner("a", linux, "online", true), runner("m", mac, "online", true)],
      [...line, job("acme/app", "iOS", mac, now)],
    ),
    now,
  ).causes;
  assert.equal([...more.values()].at(-1).rank, undefined);
  assert.equal(more.get(line[4].id).rank, "5th of 5");
});

test("a held-back job is never promised a start, with or without a start time for the runner", () => {
  const now = Date.now(),
    waiting = job("orchard", "iOS", mac, now - 9 * MIN),
    look = (more, extra = {}) =>
      diagnose(
        view([{ ...runner("lap", mac), ...extra }], [waiting], more),
        now,
      ).causes.get(waiting.id);
  // The private view has no start time, only busy and online counts for the day.
  const unused = look({ totals: { lap: [0, 40] } });
  assert.equal(unused.kind, "undispatched");
  assert.match(unused.why, /not busy in any reading .* may be holding/);
  const worked = look({ totals: { lap: [12, 40] } });
  assert.equal(worked.kind, "ready");
  assert.doesNotMatch(worked.why, /start shortly/);
  assert.match(worked.why, /can’t tell how long lap has been free/);
  assert.match(look({}, { since: now - 5000 }).why, /start shortly/);
  assert.equal(look({}, { since: now - HOUR }).kind, "undispatched");
});

test("the largest cost comes first, and one stuck label does not bury a backlog", () => {
  const now = Date.now(),
    jobs = [
      ...Array.from({ length: 14 }, (_, i) =>
        job("acme/app", "Test " + i, linux, now - (90 - i) * MIN),
      ),
      job("acme/app", "Odd 1", [...linux, "gpu-1"], now - 40 * MIN),
      job("acme/app", "Odd 2", [...linux, "gpu-2"], now - 5 * MIN),
    ].sort((a, b) => a.created - b.created);
  const order = diagnose(
    view([runner("tower", linux, "online", true)], jobs),
    now,
  ).actions.map((a) => [a.kind, a.jobs.length]);
  assert.deepEqual(order, [
    ["busy", 14],
    ["unmatched", 1],
    ["unmatched", 1],
  ]);
});

test("Trends counts jobs that never started or are still waiting, and does not guess why", async () => {
  const t = await local(),
    { user, send } = await t.house("Ghost House", "ghost");
  const history = (days = 7) => user.json("/history?days=" + days);
  const done = Array.from({ length: 12 }, (_, i) =>
    ran("ghost/app", "Lint", linux, "tower", t.now() - i * MIN, 5000, MIN),
  );
  await send.ghost([runner("tower", linux)], done);
  let h = await history();
  assert.match(h.finding.title, /Runners kept up/);
  assert.equal(h.period.now.waited, 60000);

  // A push that supersedes a queued job within seconds is ordinary, but is still counted.
  t.skip(MIN);
  await send.ghost(
    [runner("tower", linux)],
    [never("ghost/app", "Lint", linux, t.now(), 4000)],
  );
  h = await history();
  assert.equal(h.period.now.never, 1);
  assert.match(h.finding.title, /Jobs that started did so quickly/);
  assert.match(h.finding.text, /1 job ended before starting, after 4s/);

  t.skip(MIN);
  await send.ghost(
    [runner("tower", linux)],
    Array.from({ length: 12 }, () =>
      never("ghost/app", "Train", cuda, t.now(), 24 * HOUR),
    ),
  );
  h = await history();
  assert.match(h.finding.title, /13 jobs never started this week/);
  assert.match(
    h.finding.text,
    /up to 1d 0h, mostly for .*`cuda`, then ended without running/,
  );
  assert.match(h.finding.todo, /No registered runner has `cuda`/);
  assert.doesNotMatch(JSON.stringify(h.finding), /because|kept up/i);
  assert.equal(h.period.now.wait95, 5000, "the pace is of jobs that started");
  assert.equal(h.period.now.unstarted, 12 * DAY + 4000);
  assert.equal(h.period.now.waited, 12 * DAY + 4000 + 60000);
  assert.deepEqual(
    [h.pools[0].name, h.pools[0].never, h.pools[0].n],
    ["cuda + linux + x64", 12, 0],
  );
  assert.equal(h.repos[0].never, 13);
  assert.equal(
    h.days.reduce((n, x) => n + x.never, 0),
    13,
  );
  const f = await user.json("/fleet");
  assert.equal(f.recent.filter((j) => !j.start).length, 13);

  // A job still waiting counts its time so far, up to the last reading that saw it and no further.
  const stuck = job("ghost/app", "Big train", cuda, t.now() - 2 * DAY);
  t.skip(MIN);
  await send.ghost([runner("tower", linux)], [stuck]);
  const seen = (await history()).period.now;
  assert.equal(seen.waiting, 1);
  assert.ok(Math.abs(seen.pending - 2 * DAY - MIN) < 5000);
  t.skip(5 * HOUR);
  assert.equal((await history()).period.now.pending, seen.pending);
  // Once it runs, the whole wait moves to the started jobs and is not counted twice.
  await send.ghost(
    [runner("tower", cuda, "online", true)],
    [{ ...stuck, status: "in_progress", runner: "tower", start: t.now() }],
  );
  const after = (await history()).period.now;
  assert.equal(after.waiting, 0);
  assert.equal(after.started, seen.started + 1);
  assert.equal(after.unstarted, 12 * DAY + 4000);
  assert.ok(after.waited > seen.waited);
});

test("a change is judged by jobs that never ran as well as by waits", async () => {
  const t = await local(),
    { user, send } = await t.house("Acme House", "acme");
  t.skip(-3 * DAY);
  await send.acme(
    [runner("tower", linux)],
    Array.from({ length: 6 }, (_, i) =>
      never("acme/app", "Train", cuda, t.now() - i * MIN, DAY),
    ),
  );
  t.skip(MIN);
  await send.acme([runner("tower", cuda)], []);
  t.skip(2 * DAY);
  await send.acme(
    [runner("tower", cuda)],
    Array.from({ length: 6 }, (_, i) =>
      ran("acme/app", "Train", cuda, "tower", t.now() - i * MIN, 5000, MIN),
    ),
  );
  const c = (await user.json("/history")).changes[0];
  assert.equal(c.title, "tower gained cuda");
  assert.ok(c.enough);
  assert.deepEqual([c.before.never, c.before.started], [6, 0]);
  assert.deepEqual([c.after.never, c.after.started], [0, 6]);
});

test("runners that share a name keep their own state, jobs, downtime and alerts", async () => {
  const t = await local(),
    box = await inbox(),
    { user, send } = await t.house("Personal", "me", "work");
  await user.post("/channels", { kind: "json", url: box.url + "/names" });
  const fleet = [
    runner("pc", linux, "online", true, "me/app"),
    runner("pc", linux, "online", false, "me/site"),
    runner("pc", linux, "offline", false, "me/blog"),
  ];
  for (let i = 0; i < 12; i++) {
    t.skip(4 * MIN);
    await send.me(fleet, [
      ran("me/app", "Build", linux, "pc", t.now(), 5000, MIN),
    ]);
    await send.work([runner("pc", linux)], []);
  }
  const f = await user.json("/fleet");
  assert.deepEqual(Object.keys(f.totals).sort(), [
    "me|me/app|pc",
    "me|me/site|pc",
    "work|pc",
  ]);
  assert.equal(f.totals["me|me/site|pc"][0], 0);
  const rows = (await user.json("/history")).runners;
  assert.deepEqual(
    rows.map((r) => [r.title, r.jobs, r.busy > 0, r.down > 0]),
    [
      ["pc (me/app)", 12, true, false],
      ["pc (me/blog)", 0, false, true],
      ["pc (me/site)", 0, false, false],
      ["pc (work)", 0, false, false],
    ],
  );
  assert.ok(
    Math.abs(rows.reduce((n, r) => n + r.down, 0) - 44 * MIN) < 5000,
    "one offline registration is counted once",
  );

  // Two accounts, each blocked by its own offline runner: two alerts, and each one clears alone.
  const a = job("me/blog", "Blog", linux, t.now()),
    b = job("work/api", "API", linux, t.now()),
    both = async (up) => {
      await send.me(fleet, [a]);
      // The job starts once its runner is back. Until then Relay must not call it recovered.
      if (up && !b.start)
        Object.assign(b, {
          status: "in_progress",
          runner: "pc",
          start: t.now(),
        });
      await send.work(
        [runner("pc", linux, up ? "online" : "offline", !!up)],
        [b],
      );
    };
  for (let i = 0; i < 4; i++) (t.skip(MIN), await both(false));
  const opened = heard(box, "/names").filter((x) => x.event === "opened");
  assert.deepEqual(opened.map((x) => x.title).sort(), [
    "pc (me/blog) is offline and is the only match",
    "pc (work) is offline and is the only match",
  ]);
  for (let i = 0; i < 4; i++) (t.skip(MIN), await both(true));
  assert.deepEqual(
    heard(box, "/names")
      .filter((x) => x.event === "resolved")
      .map((x) => x.title),
    ["Recovered: pc (work) is back online"],
  );

  // The "any runner" rule is scoped the same way.
  await user.post("/rules", {
    longWait: 15,
    stall: 120,
    silence: 10,
    offline: "any",
  });
  assert.match((await user.get("/alerts")).text, /pc \(me\/blog\) is offline/);
  assert.doesNotMatch(
    (await user.get("/alerts")).text,
    /pc \(me\/(app|site)\) is offline/,
  );
});

test("an organisation runner and a repository runner with one name are told apart by the real collector", async () => {
  const t = await local(),
    hub = await fakeGitHub({ owner: "acme", token: "t" }),
    user = await browser(t.base).join("Acme House"),
    m = machine(dir, "twins", "t");
  keep(hub.close);
  const shared = hub.runner("nuc", linux, "busy"),
    own = hub.runner("nuc", linux, "idle", "acme/orchard"),
    at = Date.now();
  hub.job("orchard", "On shared", linux, {
    created: at - 5 * MIN,
    start: at - 4 * MIN,
    end: at - 3 * MIN,
    runner: "nuc",
    host: shared.id,
  });
  for (const n of [1, 2])
    hub.job("orchard", "On own " + n, linux, {
      created: at - 9 * MIN,
      start: at - 8 * MIN,
      end: at - 7 * MIN,
      runner: "nuc",
      host: own.id,
    });
  const p = m.pair(t.base, hub, await user.code("acme"), "--repos", "orchard");
  assert.equal(await p.done, 0, p.out);
  const r = m.command("run", "--once");
  assert.equal(await r.done, 0, r.out);
  const h = await user.json("/history");
  assert.deepEqual(
    h.runners.map((x) => [x.title, x.jobs]),
    [
      ["nuc (acme)", 1],
      ["nuc (acme/orchard)", 2],
    ],
  );
  assert.equal(h.unplaced, 0);
  // Without GitHub's number, an ambiguous job is reported as such and never credited to both.
  t.relay.db.run("UPDATE jobs SET host = NULL");
  const vague = await user.json("/history");
  assert.deepEqual(
    vague.runners.map((x) => x.jobs),
    [0, 0],
  );
  assert.equal(vague.unplaced, 3);
});

test("when every runner is offline one alert says so, before any job is stuck", async () => {
  const t = await local(),
    box = await inbox(),
    { user, send } = await t.house("Dark House", "acme");
  await user.post("/channels", { kind: "json", url: box.url + "/dark" });
  const events = () =>
    heard(box, "/dark")
      .filter((x) => x.incident)
      .map((x) => [x.event, x.incident.kind]);
  const down = [runner("one", linux, "offline"), runner("two", mac, "offline")];
  await send.acme([runner("one", linux), runner("two", mac)]);
  for (let i = 0; i < 12; i++) (t.skip(MIN), await send.acme(down));
  assert.deepEqual(events(), [["opened", "dark"]]);
  assert.match((await user.get("/alerts")).text, /All 2 runners are offline/);
  for (let i = 0; i < 4; i++)
    (t.skip(MIN), await send.acme([runner("one", linux), down[1]]));
  assert.deepEqual(events().at(-1), ["resolved", "dark"]);
  // Someone who shuts everything down at night can choose not to hear about it.
  await user.post("/rules", {
    longWait: 15,
    stall: 120,
    silence: 10,
    offline: "blocking",
  });
  for (let i = 0; i < 15; i++) (t.skip(MIN), await send.acme(down));
  assert.equal(events().length, 2);
});

test("plan news reaches the alert routes with collection stopped, once, and survives failures and restarts", async () => {
  const path = join(dir, "plan.sqlite"),
    box = await inbox();
  let t = await local({ path });
  const { user, send } = await t.house("Lapse House", "acme");
  await user.post("/channels", { kind: "json", url: box.url + "/plan" });
  const news = () =>
      heard(box, "/plan")
        .filter((x) => x.event === "plan")
        .map((x) => x.plan.notice),
    tick = async (ms = 0) => (t.skip(ms), await t.relay.tick());
  await send.acme([runner("tower", linux)]);
  await tick(10 * DAY);
  assert.deepEqual(news(), []);

  // The collector has long stopped. The route is down when the news is due, and the server restarts.
  box.answer = 503;
  await tick(DAY + HOUR);
  const tried = box.got.length;
  assert.equal(news().length, 1);
  await t.relay.close();
  const at = t.now();
  t = await local({ path });
  t.skip(at - Date.now());
  box.answer = 200;
  await tick();
  assert.equal(box.got.length, tried, "it waits before trying again");
  await tick(MIN);
  assert.deepEqual(news(), ["trial-ending", "trial-ending"]);
  const [first, second] = heard(box, "/plan").filter((x) => x.event === "plan");
  assert.equal(first.id, second.id, "a retry is the same message");
  await tick(MIN);
  assert.equal(news().length, 2);
  assert.match(second.title, /^Your Relay trial ends on \d+ \w+ \d{4}$/);

  await tick(3 * DAY);
  assert.deepEqual(news().slice(2), ["ended"]);
  assert.match(heard(box, "/plan").at(-1).text, /not watching your runners/);

  // A route added after the plan stopped is told as well.
  user.base = t.base;
  await user.post("/channels", { kind: "ntfy", url: box.url + "/late" });
  await tick();
  const late = box.got.filter((x) => x.path === "/late");
  assert.equal(late.length, 2, "the test and the news");
  assert.equal(late[1].headers.priority, "high");

  await tick(24 * DAY);
  assert.deepEqual(news().slice(3), ["erasing"]);
  await again(user);
  assert.match(
    (await user.get("/plan")).text,
    /history will be erased on[^<]*<span class="teal">Sent to Signed webhook/,
  );
  await user.post("/checkout", { card: "works" });
  await tick();
  assert.deepEqual(news().slice(4), ["restored"]);
  await tick(MIN);
  assert.equal(news().length, 5);
});

test("a declined payment warns twice, then says when watching stops", async () => {
  const t = await local(),
    box = await inbox(),
    { user } = await t.house("Late House", "acme");
  await user.post("/channels", { kind: "json", url: box.url + "/late" });
  const news = () =>
    heard(box, "/late")
      .filter((x) => x.event === "plan")
      .map((x) => x.plan.notice);
  await user.post("/checkout", { card: "works" });
  await user.post("/test-controls/card", { card: "declines" });
  const s = t.relay.db.get("SELECT until FROM subscriptions");
  t.skip(s.until - t.now() + HOUR);
  for (let i = 0; i < 8; i++) (await t.relay.tick(), t.skip(DAY));
  assert.deepEqual(news(), ["declined", "final", "ended"]);
  // Paying again closes the loop.
  await again(user);
  await user.post("/test-controls/card", { card: "works" });
  await user.post("/checkout", { card: "works" });
  await t.relay.tick();
  assert.equal(news().at(-1), "restored");
});

test("a machine that kept calling during a lapse is not reported silent when the plan restarts", async () => {
  const t = await local(),
    { user, send } = await t.house("Back House", "acme");
  await send.acme([runner("tower", linux)]);
  t.skip(16 * DAY);
  assert.equal((await send.acme([runner("tower", linux)])).status, 402);
  t.skip(5 * MIN);
  await user.post("/checkout", { card: "works" });
  // Nor is it an all-clear: the last reading is older than the lapse.
  assert.match(
    (await user.get("/alerts")).text,
    /Nothing seen that needs you\..*0 of 1 repository checked/,
  );
});

test("history is never erased without a week's warning, even if the server was off", async () => {
  const t = await local(),
    box = await inbox(),
    { user, send } = await t.house("Away House", "acme");
  await user.post("/channels", { kind: "json", url: box.url + "/away" });
  await send.acme(
    [runner("tower", linux)],
    [ran("acme/app", "Build", linux, "tower", t.now(), 5000, MIN)],
  );
  t.skip(80 * DAY);
  await t.relay.tick();
  const jobs = () => t.relay.db.get("SELECT count(*) n FROM jobs").n;
  assert.equal(jobs(), 1);
  assert.deepEqual(
    heard(box, "/away")
      .filter((x) => x.event === "plan")
      .map((x) => x.plan.notice),
    ["erasing"],
    "only the news that is still true is sent",
  );
  t.skip(6 * DAY);
  await t.relay.tick();
  assert.equal(jobs(), 1);
  t.skip(DAY + HOUR);
  await t.relay.tick();
  assert.equal(jobs(), 0);
});

test("30 and 90 day ranges cover all kept history and say when there is less", async () => {
  const t = await local(),
    { user, send } = await t.house("Long House", "acme"),
    start = t.now();
  // Backfilled jobs reach back 85 days. One a day, slower in the older half.
  await send.acme(
    [runner("tower", linux)],
    Array.from({ length: 85 }, (_, i) =>
      ran(
        "acme/app",
        "Build",
        linux,
        "tower",
        start - i * DAY - HOUR,
        i > 42 ? HOUR : 5 * MIN,
        MIN,
      ),
    ),
  );
  const [week, month, quarter] = [
    await user.json("/history"),
    await user.json("/history?days=30"),
    await user.json("/history?days=90"),
  ];
  assert.deepEqual(
    [week, month, quarter].map((h) => [h.period.days, h.days.length]),
    [
      [7, 14],
      [30, 30],
      [90, 13],
    ],
  );
  assert.deepEqual(
    [week, month, quarter].map((h) => h.period.now.n),
    [7, 30, 85],
  );
  assert.equal(
    quarter.days.reduce((n, x) => n + x.n, 0),
    85,
    "the weekly bars add up to the period",
  );
  assert.equal(month.period.before.n, 30);
  assert.equal(quarter.period.before, null, "nothing older is kept to compare");
  assert.ok(quarter.since > quarter.period.from);
  assert.equal((await user.json("/history?days=5000")).period.days, 7);

  // Ten days of history cannot say how this month compares with the last.
  const { user: b, send: young } = await t.house("New House", "birch");
  await young.birch(
    [runner("pi", linux)],
    Array.from({ length: 10 }, (_, i) =>
      ran("birch/app", "Build", linux, "pi", start - i * DAY, 5000, MIN),
    ),
  );
  assert.equal((await b.json("/history?days=30")).period.before, null);
  assert.match(
    (await b.json("/history?days=30")).finding.text,
    /not enough earlier history/,
  );
});

test("a recovery code is confirmed, can be downloaded, and can be replaced while signed in", async () => {
  const { base } = await local(),
    user = await browser(base).join("Acme House"),
    shown = (await user.get("/recovery")).text;
  assert.ok(shown.includes(user.recovery), "a reload does not lose the code");
  const file = decodeURIComponent(
    /href="data:text\/plain;charset=utf-8,([^"]+)"/.exec(shown)[1],
  );
  assert.ok(file.includes(user.recovery) && file.includes("/recover"));
  assert.match((await user.json("/fleet")).notice.text, /not confirmed/);
  const wrong = await user.post("/recovery", { tail: "0000" });
  assert.equal(wrong.status, 400);
  assert.match(wrong.text, /not the last 4 characters/);
  const right = await user.post("/recovery", {
    tail: user.recovery.slice(-4).toLowerCase(),
  });
  assert.equal(right.to, "/connect");
  assert.equal((await user.json("/fleet")).notice, null);
  assert.match((await user.get("/settings")).text, /Recovery code confirmed/);
  assert.equal((await user.get("/recovery")).to, "/settings#account");

  // Replacing it needs the password, keeps other browsers signed in and retires the old code.
  const other = browser(base);
  await other.post("/signin", { email: user.email, password });
  assert.equal(
    (await user.post("/recovery/new", { current: "wrong password" })).to,
    "/settings#account",
  );
  const made = await user.post("/recovery/new", { current: password }),
    code = /<code>([0-9A-Z-]{29})<\/code>/.exec(made.text)[1];
  assert.notEqual(code, user.recovery);
  assert.equal((await other.get("/fleet")).status, 200);
  assert.doesNotMatch((await other.get("/recovery")).text, new RegExp(code));
  // A code replaced from another browser can no longer be confirmed on the first.
  const newer = /<code>([0-9A-Z-]{29})<\/code>/.exec(
    (await other.post("/recovery/new", { current: password })).text,
  )[1];
  assert.equal(
    (await user.post("/recovery", { tail: code.slice(-4) })).to,
    "/settings#account",
  );
  assert.match((await user.get("/settings")).text, /code not confirmed/);
  const recover = (recovery) =>
    browser(base).post("/recover", { email: user.email, recovery, password });
  assert.equal((await recover(user.recovery)).status, 401);
  assert.equal((await recover(code)).status, 401);
  assert.equal((await recover(newer)).status, 200);
});

test("a database from the previous version opens with its history intact", async () => {
  const path = join(dir, "old.sqlite");
  let t = await local({ path });
  const { user, send } = await t.house("Old House", "acme");
  await send.acme(
    [runner("tower", linux)],
    [ran("acme/app", "Build", linux, "tower", t.now(), 5000, MIN)],
  );
  await t.relay.close();
  const db = new DatabaseSync(path);
  db.exec(`ALTER TABLE jobs DROP COLUMN host; ALTER TABLE runners DROP COLUMN host;
    ALTER TABLE users DROP COLUMN saved; ALTER TABLE subscriptions DROP COLUMN warned;
    DROP INDEX incidents_key; DROP INDEX deliveries_incident; DROP TABLE mail_codes;
    ALTER TABLE incidents DROP COLUMN idle; ALTER TABLE incidents DROP COLUMN repeats; ALTER TABLE incidents DROP COLUMN told;
    ALTER TABLE incidents DROP COLUMN outcome; ALTER TABLE incidents DROP COLUMN ending; ALTER TABLE deliveries DROP COLUMN held;
    ALTER TABLE users DROP COLUMN mailbox; ALTER TABLE users DROP COLUMN proven;
    ALTER TABLE incidents DROP COLUMN outlook; ALTER TABLE runners DROP COLUMN ephemeral; ALTER TABLE runners DROP COLUMN kept; ALTER TABLE jobs DROP COLUMN number; ALTER TABLE jobs DROP COLUMN workflow; ALTER TABLE jobs DROP COLUMN branch; DROP TABLE covers; DROP INDEX incidents_bundle; ALTER TABLE incidents DROP COLUMN bundle;
    ALTER TABLE deliveries DROP COLUMN tried; ALTER TABLE channels DROP COLUMN rest; PRAGMA user_version = 1`);
  db.close();
  t = await local({ path });
  user.base = t.base;
  await t.relay.tick();
  const h = await user.json("/history");
  assert.equal(h.period.now.n, 1);
  assert.equal(h.runners[0].jobs, 1);
});
