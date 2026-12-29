// When Relay speaks: again when a queue really gets worse, not at all for what is normal in this house, and never with
// an all-clear that does not hold.
import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { diagnose } from "../lib/diagnosis.js";
import { parse, record } from "../saas/observations.mjs";
import { linux } from "./fake-github.mjs";
import {
  cancel,
  closeAll,
  heard,
  hours,
  inbox,
  job,
  local,
  ran,
  runner,
  scene,
  scratch,
  start,
} from "./saas-kit.mjs";

const MIN = 60000,
  HOUR = 60 * MIN,
  DAY = 24 * HOUR,
  gpu = [...linux, "gpu"],
  cuda = [...linux, "cuda"],
  arc = [...linux, "arc"];
const { dir, clean } = scratch();
after(clean);
afterEach(closeAll);
const last = (s) => heard(s.box, "/a").at(-1);
const finish = (j, at) =>
  Object.assign(j, { status: "completed", result: "success", end: at });
const text = (r) =>
  r.text.replace(/<head[^]*?<\/head>|<[^>]+>/g, " ").replace(/\s+/g, " ");
const page = async (s, id = s.open()[0].id) =>
  text(await s.user.get("/alerts/" + id));
const many = (s, n, labels = linux, name = "Job ") =>
  Array.from({ length: n }, (_, i) =>
    job("acme/app", name + i, labels, s.now()),
  );
const solo = (busy = true) => [runner("solo", linux, "online", busy)];
const partial = {
  coverage: { fresh: 1, total: 2, errors: 1, pending: 0, backfill: 0 },
};
// A fresh reading stored without a collector's upload, for a server that has just been restarted.
async function read(t, runners, jobs) {
  t.skip(MIN);
  record(
    t.relay.db,
    { ...t.relay.db.get("SELECT * FROM collectors"), observed: null },
    parse({
      v: 1,
      sent: t.now(),
      observed: t.now(),
      runners,
      jobs: jobs.map((j) => ({ ...j, seen: t.now() })),
      coverage: { fresh: 1, total: 1, errors: 0, pending: 0 },
    }),
    t.now(),
  );
  await t.relay.tick();
}

test("a line that keeps growing is reported again, with its numbers, in growing gaps and only to its own household", async () => {
  const s = await scene("Growing", "acme"),
    other = await inbox(),
    { user, send } = await s.house("Next Door", "birch");
  await user.post("/channels", { kind: "json", url: other.url + "/b" });
  await user.post("/checkout", { card: "works" });
  const jobs = [];
  for (let m = 0; m < 10 * 60; m += 2) {
    if (m % 10 === 0)
      jobs.push(job("acme/app", "J" + jobs.length, linux, s.now()));
    await s.play(2, "acme", solo(), jobs, 2);
    await send.birch(solo());
  }
  const said = heard(s.box, "/a").filter((x) => x.incident),
    at = said.map((x) =>
      Math.round((Date.parse(x.asOf) - jobs[0].created) / MIN),
    );
  assert.deepEqual(
    said.map((x) => x.event),
    ["opened", "worse", "worse", "worse"],
  );
  assert.ok(at[1] >= 58 && at[1] <= 62, "after an hour, not " + at[1]);
  assert.ok(at[2] - at[1] >= 120 && at[3] - at[2] >= 240, at.join());
  assert.match(
    said[1].title,
    /^Getting worse: 6 jobs waiting for Linux and X64, oldest 1h 0m$/,
  );
  assert.match(
    said[1].text,
    /^You last heard about this 44m 0s ago, with 2 jobs waiting, the oldest for 16m/,
  );
  assert.match(said[1].text, /[56] joined this line and 0 started/);
  // Nothing has started at all, so the busy runner comes before new hardware.
  assert.match(
    said[1].text,
    /Nothing in this line has started for an hour\. Check what solo is running\. .*If it is just long, add another runner/,
  );
  assert.match(
    said[3].title,
    /^Getting worse: \d\d jobs waiting .*oldest [67]h/,
  );
  assert.match(
    await page(s),
    /it has got worse since.*you hear at|or it gets worse: the oldest job has waited/,
  );
  assert.equal(heard(other, "/b").filter((x) => x.incident).length, 0);
  // It drains, and that is one message like any other.
  for (const j of jobs) finish(start(j, "solo", s.now()), s.now());
  await s.play(2, "acme", solo(false), jobs);
  assert.match(s.said().at(-1), /^resolved: Recovered: /);
  assert.equal(s.said().length, 5);
});

test("one job that waits for hours is mentioned at 1, 3 and 6 hours, and a day without change is a plain reminder", async () => {
  const s = await scene("Waiting Longer", "acme"),
    [j] = many(s, 1);
  await s.play(36 * 60, "acme", solo(), [j], 4);
  assert.deepEqual(
    s.said().map((x) => x.replace(/(\dh|\d\d?h) \d+m/, "$1")),
    [
      "opened: 1 job waiting over 15 minutes",
      ...["1h", "3h", "7h", "13h"].map(
        (h) =>
          "worse: Waiting longer: 1 job waiting for Linux and X64, oldest " + h,
      ),
      "worse: Waiting longer: 1 job waiting for Linux and X64, oldest 1d 0h",
    ].slice(0, s.said().length),
  );
  assert.ok(s.said().length >= 5 && s.said().length <= 6);
});

test("jobs that pile up on a broken runner are reported by number, not by the clock", async () => {
  const s = await scene("Pile Up", "acme"),
    down = [runner("tower", linux), runner("gpu-box", gpu, "offline")],
    jobs = many(s, 2, gpu);
  await s.send.acme([runner("tower", linux), runner("gpu-box", gpu)]);
  await s.play(8 * 60, "acme", down, jobs, 4);
  assert.deepEqual(s.said(), [
    "opened: gpu-box is offline and is the only match",
  ]);
  jobs.push(...many(s, 10, gpu, "More "));
  await s.play(8, "acme", down, jobs, 4);
  assert.deepEqual(s.said().slice(1), [
    "worse: Getting worse: 12 jobs waiting, oldest 8h 4m. gpu-box is offline and is the only match",
  ]);
  assert.match(last(s).text, /sudo \.\/svc\.sh start/);
  // A few more are the same news.
  jobs.push(...many(s, 5, gpu, "Late "));
  await s.play(300, "acme", down, jobs, 4);
  assert.equal(s.said().length, 2);
});

test("quiet hours, a dead route, missing readings and a restart neither lose the word about a growing line nor repeat it", async () => {
  // Held for quiet hours: one message at the end, with the numbers of that moment.
  const s = await scene("Night Growth", "acme"),
    jobs = many(s, 1);
  await s.play(20, "acme", solo(), jobs);
  assert.equal(s.said().length, 1);
  await hours(s, 1, 180, { hold: "all" });
  jobs.push(...many(s, 14, linux, "Night "));
  await s.play(170, "acme", solo(), jobs, 2);
  assert.equal(s.said().length, 1);
  assert.match(await page(s), /Held for quiet hours/);
  await s.play(14, "acme", solo(), jobs, 2);
  assert.equal(s.said().length, 2);
  assert.match(last(s).title, /^Getting worse: 15 jobs waiting .*oldest 3h/);

  // Over before quiet hours end: it is not sent at all.
  const n = await scene("Night Over", "acme"),
    [k] = many(n, 1);
  await n.play(20, "acme", solo(), [k]);
  await hours(n, 1, 120, { hold: "all" });
  await n.play(60, "acme", solo(), [k], 2);
  start(k, "solo", n.now());
  await n.play(80, "acme", solo(), [k], 2);
  assert.deepEqual(n.said().slice(1), [
    "resolved: Recovered: Job 0 has started",
  ]);

  // The route fails: the same message is kept current and arrives once.
  const r = await scene("Dead Route", "acme"),
    [a] = many(r, 1);
  await r.play(20, "acme", solo(), [a]);
  r.box.answer = 503;
  await r.play(100, "acme", solo(), [a]);
  const tries = heard(r.box, "/a").filter((x) => x.event === "worse");
  assert.ok(tries.length > 1);
  assert.equal(new Set(tries.map((x) => x.id)).size, 1);
  r.box.answer = 200;
  await r.play(62, "acme", solo(), [a]);
  const arrived = heard(r.box, "/a").filter((x) => x.event === "worse");
  assert.equal(new Set(arrived.map((x) => x.id)).size, 1);
  assert.match(arrived.at(-1).title, /oldest 2h/, "current when it arrives");

  // Readings that leave out most of the line, or none at all, are no evidence of anything.
  const p = await scene("Half Seen", "acme"),
    line = many(p, 3);
  await p.play(20, "acme", solo(), line);
  for (let i = 0; i < 60; i++) {
    p.skip(4 * MIN);
    await p.relay.tick();
  }
  assert.ok(!p.said().some((x) => /worse/.test(x)), p.said().join());
  await p.send.acme(solo(), line.slice(0, 1), partial);
  await p.play(3, "acme", solo(), line);
  const worse = p.said().filter((x) => /^worse/.test(x));
  assert.equal(worse.length, 1);

  // A restart in between remembers what each route was told.
  const path = join(dir, "growing.sqlite"),
    g = await scene("Restarted", { path }, "acme"),
    [b] = many(g, 1);
  await g.play(70, "acme", solo(), [b]);
  const had = heard(g.box, "/a").filter((x) => x.incident).length,
    clock = g.now();
  assert.equal(had, 2);
  await g.relay.close();
  const t = await local({ path });
  t.skip(clock - t.now());
  for (let i = 0; i < 90; i++) await read(t, solo(), [b]);
  const said = () => heard(g.box, "/a").filter((x) => x.incident);
  assert.equal(said().length, had);
  for (let i = 0; i < 40; i++) await read(t, solo(), [b]);
  assert.deepEqual(
    said()
      .slice(had)
      .map((x) => x.event),
    ["worse"],
  );
});

test("mute takes effect on the page at once, silences growth and withdraws what was on its way", async () => {
  const s = await scene("Mute Now", "acme"),
    [j] = many(s, 1);
  await s.play(20, "acme", solo(), [j]);
  const [{ id }] = s.open();
  assert.match(await page(s), /You have been told\. .*reminder at/);
  await s.user.post("/alerts/" + id + "/mute");
  const muted = await page(s);
  assert.match(muted, /Muted, so nothing is sent unless the cause changes/);
  assert.doesNotMatch(muted, /reminder at/);
  assert.match(muted, /no word if it gets worse, unless the cause changes/);
  await s.play(26 * 60, "acme", solo(), [j], 4);
  assert.equal(s.said().length, 1);
  // Unmuted, the page says straight away what comes next, and that is the news it missed.
  await s.user.post("/alerts/" + id + "/unmute");
  assert.doesNotMatch(await page(s), /Muted, so nothing/);
  await s.play(1, "acme", solo(), [j]);
  assert.match(s.said().at(-1), /^worse: Waiting longer: .*oldest 1d/);
  assert.equal(s.said().length, 2);

  const r = await scene("Mute Retry", "acme");
  r.box.answer = 503;
  await r.play(20, "acme", solo(), many(r, 1));
  await r.user.post("/alerts/" + r.open()[0].id + "/mute");
  const tries = r.said().length;
  r.box.answer = 200;
  await r.play(90, "acme", solo(), [], 2);
  assert.equal(r.said().length, tries);
  // Another household can neither mute it nor call it normal.
  const { user } = await s.house("Stranger", "cedar");
  for (const what of ["mute", "normal", "idle"])
    assert.equal(
      (await user.post("/alerts/" + id + "/" + what, { minutes: 60 })).status,
      404,
    );
});

test("runners created per job are waited for, and reported only when they do not come", async () => {
  const s = await scene("On Demand", "acme"),
    base = [runner("tower", linux)],
    pod = (n, state = "online", busy = true) => ({
      ...runner("arc-" + n, arc, state, busy),
      ephemeral: true,
    }),
    round = async (n, lag) => {
      const j = job("acme/app", "Build " + n, arc, s.now());
      await s.play(lag, "acme", base, [j]);
      start(j, "arc-" + n, s.now());
      await s.play(4, "acme", [...base, pod(n)], [j]);
      finish(j, s.now());
      await s.play(20, "acme", base, [j], 4);
    };
  // Nothing says that the first one is on its way. After that Relay knows.
  await round(0, 3);
  assert.equal(s.said().length, 2);
  for (let n = 1; n < 6; n++) await round(n, 3);
  assert.equal(s.said().length, 2, s.said().join("\n"));
  const waiting = job("acme/app", "Build 6", arc, s.now());
  await s.play(2, "acme", base, [waiting]);
  const d = await s.user.json("/fleet"),
    look = () => diagnose(d, d.observed, d.limit).causes.get(waiting.id);
  assert.equal(look().kind, "starting");
  assert.equal(look().blocked, false);
  assert.match(
    look().why,
    /created when a job needs one, and usually start within [34] minutes/,
  );
  // The setup that creates them breaks.
  await s.play(9, "acme", base, [waiting]);
  assert.deepEqual(s.said().slice(2), [
    "opened: No runner with arc has started",
  ]);
  assert.match(last(s).text, /The last one was arc-5, .* ago/);
  assert.match(last(s).text, /can still sign in to GitHub/);
  assert.doesNotMatch(last(s).text, /Register arc|Add arc/);

  // At its maximum, the rest are in line. A dead one is not a machine to wake, and its removal is expected.
  const r = await scene("At Maximum", "acme");
  for (const n of [0, 1]) await r.play(3, "acme", [...base, pod(n)]);
  const jobs = many(r, 3, arc);
  start(jobs[0], "arc-1", r.now());
  await r.play(20, "acme", [...base, pod(1)], jobs);
  assert.deepEqual(r.said(), [
    "opened: 2 jobs for arc waiting over 15 minutes",
  ]);
  assert.match(last(r).text, /arc-1 is busy, and no new one has started/);
  assert.match(last(r).text, /raise the maximum number of runners/);
  await r.play(
    4,
    "acme",
    [...base, pod(1, "offline", false)],
    jobs.slice(0, 1),
  );
  assert.match(last(r).text, /created for one job, so it won’t come back/);
  assert.doesNotMatch(last(r).text, /Wake arc|svc\.sh/);
  await r.play(2, "acme", base, [cancel(jobs[0], r.now())]);
  assert.ok(!r.said().some((x) => /All .* offline|No runners/.test(x)));
});

test("pods that live between two readings count as created on demand, and one re-registering machine does not", async () => {
  const s = await scene("Unlisted Pods", "acme"),
    base = [runner("tower", linux)];
  // Never in a list of runners, and an older collector did not mark them.
  await s.send.acme(
    base,
    [1, 2, 3].map((n) =>
      ran("acme/app", "Lint", arc, "pod-" + n, s.now() - n * HOUR, 90000, MIN),
    ),
  );
  const j = job("acme/app", "Lint", arc, s.now());
  await s.play(4, "acme", base, [j]);
  assert.deepEqual(s.said(), []);
  await s.play(3, "acme", base, [j]);
  assert.deepEqual(s.said(), ["opened: No runner with arc has started"]);
  // Three machines that were replaced are not that: each did plenty of work.
  const r = await scene("Replaced", "acme");
  await r.send.acme(
    base,
    Array.from({ length: 12 }, (_, n) =>
      ran(
        "acme/app",
        "Lint",
        arc,
        "box-" + (n % 3),
        r.now() - n * HOUR,
        MIN,
        MIN,
      ),
    ),
  );
  await r.play(2, "acme", base, [job("acme/app", "Lint", arc, r.now())]);
  assert.deepEqual(r.said(), ["opened: No runner has arc"]);

  // One machine that registers again under its own name after each job can simply be switched off.
  const t = await scene("One Machine", "acme"),
    own = (state) => [{ ...runner("box", arc, state), ephemeral: true }];
  await t.play(3, "acme", own("online"));
  await t.play(5, "acme", own("offline"), [
    job("acme/app", "Lint", arc, t.now()),
  ]);
  assert.deepEqual(t.said(), ["opened: box is offline and is the only match"]);

  // With nothing but created runners, an empty list is no emergency.
  const u = await scene("Only Pods", "acme");
  for (const n of [1, 2])
    await u.play(3, "acme", [
      { ...runner("p" + n, arc, "online", true), ephemeral: true },
    ]);
  await u.play(20, "acme", []);
  assert.deepEqual(u.said(), []);
  const d = await u.user.json("/fleet");
  assert.match(diagnose(d, d.observed).verdict, /No runner is needed now/);
});

test("a runner kept idle on purpose is one tap, survives, shows, can be undone and hides nothing real", async () => {
  const s = await scene("Reserved", "acme"),
    // `tower` works. `release` takes only what its group allows.
    fleet = (tower = true, release = false) => [
      runner("release", linux, "online", release),
      runner("tower", linux, "online", tower),
    ],
    old = ran("acme/release", "Ship", linux, "release", s.now(), MIN, MIN),
    [j] = many(s, 1);
  await s.play(4, "acme", fleet(), [old]);
  j.created = s.now();
  // Beside a runner that works it is no alert until the job has waited too long. The page has it at once.
  await s.play(14, "acme", fleet(), [j]);
  assert.deepEqual(s.said(), []);
  let d = await s.user.json("/fleet");
  assert.match(
    diagnose(d, d.observed, d.limit).actions[0].title,
    /release is idle but has not taken this job/,
  );
  await s.play(3, "acme", fleet(), [j]);
  assert.deepEqual(s.said(), [
    "opened: release is idle but has not taken this job",
  ]);
  assert.match(last(s).text, /meant to stay idle, say so on this alert’s page/);
  const [{ id }] = s.open();
  assert.match(await page(s), /Is release meant to stay idle\?/);
  await s.user.post("/alerts/" + id + "/idle");
  assert.match(
    await page(s, id),
    /release is meant to stay idle\. You can change that in Settings/,
  );
  // The long wait stays. It is about the busy runner now, and has been said.
  await s.play(2, "acme", fleet(), [j]);
  assert.match(s.open()[0].title, /1 job waiting over 15 minutes/);
  assert.match(
    await page(s),
    /release has the labels too, but you keep it for other work/,
  );
  assert.equal(s.said().length, 1);
  start(j, "tower", s.now());
  await s.play(3, "acme", fleet(), [j]);
  assert.equal(s.said().length, 2);
  // The same on the next days brings nothing.
  for (let day = 0; day < 3; day++) {
    s.skip(DAY - 20 * MIN);
    const k = job("acme/app", "Daily", linux, s.now());
    await s.play(12, "acme", fleet(), [k]);
    await s.play(2, "acme", fleet(), [start(k, "tower", s.now())]);
  }
  assert.ok(
    !s
      .said()
      .slice(2)
      .some((x) => /release/.test(x)),
    s.said().join(),
  );
  assert.match(
    await s.page(),
    /Normal here, so not reported: release sitting idle\. Change/,
  );
  const { changes } = await s.user.json("/history?days=7");
  assert.equal(changes[0].title, "release is meant to stay idle");

  // It stops taking work that it has always done: that is a real fault, and nothing hides it.
  const ship = job("acme/release", "Ship", linux, s.now()),
    before = s.said().length;
  await s.play(17, "acme", fleet(), [ship]);
  assert.match(
    s.said().slice(before).join(),
    /release is idle but has not taken this job/,
  );
  cancel(ship, s.now());
  await s.play(1, "acme", fleet(), [ship]);
  // Nothing else could run this one, so it is reported after three minutes like any other.
  const only = s.said().length,
    alone = [runner("release", linux), runner("mac", ["self-hosted", "macOS"])],
    stuck = job("acme/other", "Alone", linux, s.now());
  await s.play(5, "acme", alone, [stuck]);
  d = await s.user.json("/fleet");
  const cause = diagnose(d, d.observed, d.limit).causes.get(stuck.id);
  assert.equal(cause.blocked, true);
  assert.match(
    cause.why,
    /You keep release for certain jobs, but nothing else can run/,
  );
  assert.ok(s.said().length >= only);
  assert.ok(s.open().some((i) => /release is idle/.test(i.title) && !i.idle));

  // Undone in Settings. The form says that it has boxes, so an unticked one counts.
  await s.user.post("/runners", {
    idle: "1",
    k0: JSON.stringify(["acme", "", "release"]),
    m0: "",
  });
  assert.equal(
    s.relay.db.get("SELECT kept FROM runners WHERE name = 'release'").kept,
    null,
  );
  // Saving only a picture, as an older page would, changes nothing else.
  await s.user.post("/runners/idle", {
    key: JSON.stringify(["acme", "", "release"]),
    on: "1",
  });
  await s.user.post("/runners", {
    k0: JSON.stringify(["acme", "", "release"]),
    m0: "mini",
  });
  assert.ok(
    s.relay.db.get("SELECT kept FROM runners WHERE name = 'release'").kept,
  );
  // Another household cannot touch it.
  const { user } = await s.house("Elsewhere", "birch"),
    r = await user.post(
      "/runners/idle",
      { key: JSON.stringify(["acme", "", "release"]), on: "" },
      { accept: "application/json" },
    );
  assert.deepEqual(JSON.parse(r.text), { ok: false });
});

// One push of `n` jobs of nine minutes each on one runner.
async function burst(s, n, labels = linux, name = "solo", more = []) {
  const jobs = many(s, n, labels, "Shard ");
  for (const j of jobs) {
    start(j, name, s.now());
    await s.play(
      9,
      "acme",
      [runner(name, labels, "online", true), ...more],
      jobs,
      3,
    );
    finish(j, s.now());
  }
  await s.play(4, "acme", [runner(name, labels), ...more], jobs);
  s.skip(7 * HOUR);
  await s.play(1, "acme", [runner(name, labels), ...more]);
}
const lines = (s) =>
  JSON.parse(s.relay.db.get("SELECT settings FROM workspaces").settings)
    .lines || {};

test("busy moments that clear by themselves on more than one day teach Relay what is normal for that line, and it says so", async () => {
  const s = await scene("Ordinary", "acme");
  await s.play(2, "acme", solo(false));
  for (let i = 0; i < 4; i++) await burst(s, 3);
  assert.equal(s.said().length, 8, s.said().join("\n"));
  assert.match(
    last(s).text,
    /gone over 15 minutes 4 times in a week and cleared by itself .*Relay treats up to 25 minutes as normal for Linux and X64/,
  );
  for (let i = 0; i < 4; i++) await burst(s, 3);
  assert.equal(s.said().length, 8, "nothing more about what is normal");
  assert.match(
    await s.page(),
    /Normal here, so not reported: waits of up to 25 minutes for linux \+ x64 \(learned\)/,
  );
  assert.equal(
    (await s.user.json("/fleet")).limits["acme:linux + x64"],
    25 * MIN,
  );
  assert.match(
    (await s.user.json("/history?days=7")).changes[0].title,
    /Relay learned that waits of up to 25 minutes are normal/,
  );
  // Longer than that is still reported, under its own limit.
  const jobs = many(s, 2);
  await s.play(27, "acme", solo(), jobs);
  assert.deepEqual(s.said().slice(8), [
    "opened: 2 jobs waiting over 25 minutes",
  ]);
  jobs.forEach((j) => finish(start(j, "solo", s.now()), s.now()));
  await s.play(2, "acme", solo(false), jobs);
  // Another line keeps the general limit.
  await s.play(
    17,
    "acme",
    [...solo(false), runner("gpu-box", gpu, "online", true)],
    many(s, 1, gpu),
  );
  assert.match(
    s.said().at(-1),
    /^opened: 1 job for gpu waiting over 15 minutes/,
  );

  // The owner has the last word: empty means the general limit, and Relay does not learn it again.
  await s.user.post("/lines", { l0: "acme:linux + x64", v0: "soon" });
  assert.equal(lines(s)["acme:linux + x64"].minutes, 25, "not a number");
  await s.user.post("/lines", { l0: "acme:linux + x64", v0: "" });
  assert.deepEqual((await s.user.json("/fleet")).limits, {});
  const n = s.said().length;
  for (let i = 0; i < 4; i++) await burst(s, 3);
  assert.equal(
    s
      .said()
      .slice(n)
      .filter((x) => /over 15 minutes/.test(x)).length,
    4,
  );
  assert.equal(lines(s)["acme:linux + x64"].minutes, null);
});

test("waits caused by a fault, or by an hour and more, are never learned as normal, and an owner can set any line", async () => {
  const s = await scene("Not Normal", "acme"),
    spare = [runner("second", linux, "offline")];
  await s.play(2, "acme", [...solo(false), runner("second", linux)]);
  for (let i = 0; i < 4; i++) await burst(s, 3, linux, "solo", spare);
  assert.deepEqual(lines(s), {}, "one of two runners was offline all week");
  const r = await scene("Too Long", "acme");
  await r.play(2, "acme", solo(false));
  for (let i = 0; i < 4; i++) await burst(r, 8);
  assert.deepEqual(lines(r), {});

  const t = await scene("By Hand", "acme"),
    [j] = many(t, 1);
  await t.play(17, "acme", solo(), [j]);
  const [{ id }] = t.open();
  assert.match(await page(t), /Is a wait like this normal for linux \+ x64\?/);
  await t.user.post("/alerts/" + id + "/normal", { minutes: "1" });
  assert.deepEqual(lines(t), {});
  await t.user.post("/alerts/" + id + "/normal", { minutes: "45" });
  assert.match(
    await page(t, id),
    /Relay now treats up to 45 minutes as normal/,
  );
  assert.equal(t.open().length, 0, "within the new limit, so closed at once");
  assert.equal(t.last().outcome, "rules");
  await t.play(20, "acme", solo(), [j]);
  assert.equal(t.said().length, 1);
  await t.play(12, "acme", solo(), [j]);
  assert.match(t.said().at(-1), /^opened: 1 job waiting over 45 minutes/);
  // Changing another setting keeps it.
  await t.user.post("/rules", {
    longWait: 20,
    stall: 120,
    silence: 10,
    offline: "all",
  });
  assert.equal(lines(t)["acme:linux + x64"].minutes, 45);
});

test("“nothing else looks broken” is said only when nothing else is", async () => {
  for (const [others, says] of [
    [[], /Nothing else looks broken\. Relay tells you when/],
    // Offline, but no job needs it yet.
    [
      [runner("nuc", mac, "offline")],
      /Nothing to do for this one\. Relay tells you when/,
    ],
  ]) {
    const s = await scene("All Clear " + others.length, "acme"),
      jobs = many(s, 2, gpu),
      fleet = (state, busy) => [
        runner("tower", linux),
        runner("gpu-box", gpu, state, busy),
        ...others,
      ];
    await s.send.acme(fleet("online"));
    await s.play(6, "acme", fleet("offline"), jobs);
    await s.play(4, "acme", fleet("online", true), jobs);
    assert.match(last(s).text, says);
  }
  const s = await scene("Not Clear", "acme"),
    fleet = (state, busy) => [
      runner("gpu-box", gpu, state, busy),
      runner("nuc", mac, "offline"),
    ],
    jobs = [...many(s, 2, gpu), ...many(s, 1, mac), ...many(s, 1, cuda)];
  await s.send.acme(fleet("online"));
  await s.play(6, "acme", fleet("offline"), jobs);
  await s.play(4, "acme", fleet("online", true), jobs);
  const m = heard(s.box, "/a").find((x) => /gpu-box is back/.test(x.title));
  assert.match(
    m.text,
    /Nothing to do for this one, but 2 other problems are open/,
  );
  assert.doesNotMatch(m.text, /Nothing else looks broken/);
  assert.match(
    await page(s, s.open().find((i) => i.kind === "line").id),
    /2 other problems are open/,
  );
});
const mac = ["self-hosted", "macOS", "ARM64"];

test("one idle runner is one card with one count and one set of checks, whatever labels wait behind it", () => {
  const now = Date.now(),
    since = now - 3 * HOUR,
    d = {
      runners: [
        { ...runner("deaf", gpu), since },
        { ...runner("one", linux, "online", true), since },
      ],
      queued: [
        ...[30, 28, 26].map((m) =>
          job("acme/app", "L" + m, linux, now - m * MIN),
        ),
        job("acme/web", "G", gpu, now - 25 * MIN),
      ],
      running: [],
      events: { arrivals: 0, starts: 0, cancellations: 0 },
    },
    x = diagnose(d, now);
  assert.equal(x.actions.length, 1);
  assert.equal(x.actions[0].title, "deaf is idle but has not taken 4 jobs");
  assert.equal(x.actions[0].jobs.length, 4);
  assert.equal(
    x.missed.get(d.runners[0]),
    4,
    "the machine says the same number",
  );
  assert.match(
    x.actions[0].todo,
    /^On deaf, check that its service is still listening .*If it is, check in GitHub that its runner group allows acme\/app and acme\/web/,
  );
  // The one that only `deaf` could run can't start. The others are in line.
  assert.equal(x.blocked, 1);
  for (const cause of x.causes.values())
    assert.match(cause.todo, /its service is still listening .*then approvals/);
});

test("a burst on runners that mostly idle is called one, and a long line or a long wait is not", () => {
  const now = Date.now(),
    todo = (n, minutes, busy) =>
      diagnose(
        {
          runners: ["one", "two"].map((name) => ({
            ...runner(name, linux, "online", true),
            since: now - HOUR,
            first: now - DAY,
          })),
          queued: Array.from({ length: n }, (_, i) =>
            job("acme/app", "J" + i, linux, now - minutes * MIN + i),
          ),
          running: [],
          events: { arrivals: 0, starts: 0, cancellations: 0 },
          totals: {
            one: [busy, 100].map((x) => (x * DAY) / 100),
            two: [0, DAY],
          },
        },
        now,
      ).actions[0].todo;
  assert.match(
    todo(4, 16, 12),
    /busy only 6% of the last day, so this looks like a burst/,
  );
  assert.match(todo(12, 16, 12), /^Wait, or add another runner/);
  assert.match(todo(4, 44, 12), /^Wait, or add another runner/);
  assert.match(todo(4, 44, 100), /^Wait, or add another runner/);
});

test("a job that already waited out a quiet promise is reported at once, not after a pause nobody was told of", async () => {
  // Household 9410033 of the panel's random runs, in small.
  const s = await scene("Unannounced Pause", "acme"),
    up = [runner("tower", linux)],
    push = async (n, stay, rest) => {
      const j = job("acme/app", n, cuda, s.now());
      await s.play(stay, "acme", up, [j]);
      cancel(j, s.now());
      await s.play(rest, "acme", up, [j]);
    };
  await s.send.acme(up);
  await push("One", 5, 12);
  await push("Two", 22, 11);
  assert.match(s.said().at(-1), /^ended: /);
  assert.match(last(s).text, /for over 15 minutes, Relay tells you\.$/);
  const n = s.said().length,
    late = job("acme/app", "Unseen", cuda, s.now() - 25 * MIN);
  await s.play(1, "acme", up, [late]);
  assert.match(s.said().slice(n).join(), /^reminder: Stuck on this again/);
});

test("alerts opened by the previous Relay get worse, merge and stay muted without repeating themselves", async () => {
  const s = await scene("Upgrade", "acme"),
    [j] = many(s, 1);
  await s.play(20, "acme", solo(), [j]);
  // What round 5 left behind: no size, no line, no peak.
  s.relay.db.run(
    "UPDATE covers SET part = json_remove(part, '$.size', '$.line', '$.pause')",
  );
  s.relay.db.run(
    "UPDATE incidents SET subject = json_remove(subject, '$.peak', '$.calm')",
  );
  await s.play(20, "acme", solo(), [j]);
  assert.equal(s.said().length, 1);
  await s.play(24, "acme", solo(), [j]);
  assert.match(s.said().at(-1), /^worse: Waiting longer: 1 job waiting/);
});

test("the private view claims a day, an idle runner or an all-clear only from enough readings", () => {
  const now = Date.now(),
    waiting = job("orchard", "Build", linux, now - 26 * MIN),
    look = (readings, worked = 0) =>
      diagnose(
        {
          runners: [runner("lap", linux)],
          queued: [waiting],
          running: [],
          events: { arrivals: 0, starts: 0, cancellations: 0 },
          totals: { lap: [worked, readings] },
          samples: Array.from({ length: Math.min(readings, 30) }, (_, i, a) => [
            now - (Math.min(readings, 30) - 1 - i) * 2 * MIN,
            1,
            0,
            1,
          ]),
        },
        now,
      );
  const thin = look(3),
    cause = thin.causes.get(waiting.id);
  assert.equal(thin.blocked, 0, "six minutes prove nothing");
  assert.equal(thin.verdict, "A matching runner looks free.");
  assert.equal(cause.title, "lap looks free, but this has not started");
  assert.match(cause.why, /already waited 26m 0s, and Relay can’t tell/);
  assert.match(cause.todo, /check that its service is still listening/);
  // Half an hour of idle readings is evidence, but not of a day.
  const hour = look(20).causes.get(waiting.id);
  assert.equal(hour.kind, "undispatched");
  assert.equal(hour.blocked, true);
  assert.match(hour.why, /was not busy in any reading so far, 20 in all\./);
  assert.match(
    look(700).causes.get(waiting.id).why,
    /any reading from the last day/,
  );
  assert.equal(look(700, 9).causes.get(waiting.id).kind, "ready");
});
