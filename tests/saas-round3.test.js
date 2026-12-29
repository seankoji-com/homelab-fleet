// Alerts that end honestly, stay quiet when nothing is new, and arrive at least once. Trends and recovery by email.
import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { diagnose } from "../lib/diagnosis.js";
import { monday, quietUntil } from "../saas/quiet.mjs";
import { linux, mac } from "./fake-github.mjs";
import {
  api,
  browser,
  closeAll,
  cancel,
  heard,
  hours,
  inbox,
  job,
  keep,
  local,
  never,
  password,
  ran,
  runner,
  scene,
  scratch,
  serve,
  start,
  stored,
  until,
} from "./saas-kit.mjs";

const MIN = 60000,
  HOUR = 60 * MIN,
  DAY = 24 * HOUR,
  gpu = [...linux, "gpu"],
  cuda = [...linux, "cuda"];
const { dir, clean } = scratch();
after(clean);
afterEach(closeAll);

test("a job that still waits is never called recovered, and a new cause updates the same alert", async () => {
  const s = await scene("Idle Blink", "acme"),
    build = job("acme/app", "Build", linux, s.now());
  await s.play(18, "acme", [runner("solo", linux, "online", true)], [build]);
  assert.deepEqual(s.said(), ["opened: 1 job waiting over 15 minutes"]);
  const [{ id }] = s.open();
  // Idle for a moment, but the job is still there.
  await s.play(2, "acme", [runner("solo", linux)], [build]);
  assert.equal(s.said().length, 1);
  await s.play(4, "acme", [runner("solo", linux)], [build]);
  assert.deepEqual(s.said().slice(1), [
    "changed: Still a problem: solo is idle but has not taken this job",
  ]);
  assert.match(
    heard(s.box, "/a").at(-1).text,
    /as “1 job waiting over 15 minutes”\. The cause has changed/,
  );
  // The runner dies. Same job, third cause, one alert throughout.
  await s.play(5, "acme", [runner("solo", linux, "offline")], [build]);
  assert.deepEqual(s.said().slice(2), [
    "changed: Still a problem: solo is offline and is the only match",
  ]);
  // Going back to a cause already reported is not news.
  await s.play(6, "acme", [runner("solo", linux)], [build]);
  assert.equal(s.said().length, 3);
  assert.deepEqual(
    s.open().map((i) => i.id),
    [id],
  );
  start(build, "solo", s.now());
  await s.play(3, "acme", [runner("solo", linux, "online", true)], [build]);
  assert.deepEqual(s.said().slice(3), [
    "resolved: Recovered: Build has started",
  ]);
  assert.equal(s.last().outcome, "recovered");
});

test("cancelled jobs end quietly while the cause remains, and recovery waits for the real fix", async () => {
  const s = await scene("False Recovery", "acme"),
    tower = runner("tower", linux),
    down = [tower, runner("gpu-box", gpu, "offline")],
    a = job("acme/app", "GPU tests", gpu, s.now()),
    b = job("acme/app", "Train", cuda, s.now());
  await s.play(5, "acme", down, [a, b]);
  assert.deepEqual(s.said().sort(), [
    "opened: No runner has cuda",
    "opened: gpu-box is offline and is the only match",
  ]);
  cancel(a, s.now());
  cancel(b, s.now());
  await s.play(5, "acme", down, [a, b]);
  assert.equal(s.said().length, 2, "nothing to say yet");
  assert.match(await s.page(), /Nothing needs you now\. .*Still watching/);
  await s.play(8, "acme", down);
  assert.deepEqual(s.said().slice(2).sort(), [
    "ended: GPU tests ended without running",
    "ended: Train ended without running",
  ]);
  const why = heard(s.box, "/a")
    .map((x) => x.text)
    .join();
  assert.match(why, /gpu-box is still offline\./);
  assert.match(why, /No runner has cuda, and that has not changed/);
  assert.ok(!s.said().some((x) => /Recovered/.test(x)));
  // The machine really comes back, and the label really arrives.
  await s.play(4, "acme", [runner("tower", cuda), runner("gpu-box", gpu)]);
  assert.deepEqual(s.said().slice(4).sort(), [
    "resolved: Recovered: gpu-box is back online",
    "resolved: Recovered: tower can now run these jobs",
  ]);
});

test("a runner dropped from GitHub is reported as gone, never as recovered", async () => {
  const s = await scene("Dropped", "acme"),
    only = (state) => [runner("only-box", linux, state)];
  await s.send.acme(only("online"));
  await s.play(14, "acme", only("offline"));
  await s.play(5, "acme", []);
  assert.deepEqual(s.said(), [
    "opened: only-box is offline and is your only runner",
    "changed: Still a problem: No runners are registered for acme",
  ]);
  assert.match(await s.page(), /1 problem open/);
  // A job now waits for the same reason, which is not a second problem.
  const stuck = job("acme/app", "Build", linux, s.now());
  await s.play(3, "acme", [], [stuck]);
  assert.equal(s.said().length, 2);
  await s.play(4, "acme", only("online"), [start(stuck, "only-box", s.now())]);
  assert.deepEqual(s.said().slice(2), [
    "resolved: Recovered: only-box is registered and online",
  ]);

  // With other runners left, the alert closes and says why.
  const r = await scene("One Of Two", "birch"),
    tower = runner("tower", linux);
  await r.send.birch([tower, runner("gpu-box", gpu)]);
  const j = job("birch/app", "GPU tests", gpu, r.now());
  await r.play(4, "birch", [tower, runner("gpu-box", gpu, "offline")], [j]);
  cancel(j, r.now());
  await r.play(2, "birch", [tower], [j]);
  assert.deepEqual(r.said(), [
    "opened: gpu-box is offline and is the only match",
    "ended: gpu-box is no longer registered",
  ]);
  assert.equal(r.last().outcome, "removed");
  assert.match(await r.page(), /Runner removed after/);
});

test("any runner coming online ends an all-offline alert, and a job that needs one already reported says so", async () => {
  const s = await scene("Replacement", "acme"),
    old = runner("old", linux, "offline");
  await s.send.acme([runner("old", linux)]);
  await s.play(14, "acme", [old]);
  await s.play(4, "acme", [old, runner("new", linux)]);
  assert.deepEqual(s.said(), [
    "opened: old is offline and is your only runner",
    "resolved: Recovered: new is online",
  ]);
  assert.match(heard(s.box, "/a").at(-1).text, /Still offline: old\./);
  assert.match(s.last().ending, /^new is online\./, "names keep their case");

  const r = await scene("Every Runner", "birch"),
    tower = runner("tower", linux),
    down = runner("gpu-box", gpu, "offline");
  await r.user.post("/rules", {
    longWait: 15,
    stall: 120,
    silence: 10,
    offline: "any",
  });
  await r.send.birch([tower, runner("gpu-box", gpu)]);
  await r.play(12, "birch", [tower, down]);
  const j = job("birch/app", "GPU tests", gpu, r.now());
  await r.play(3, "birch", [tower, down], [j]);
  assert.deepEqual(r.said(), [
    "opened: gpu-box is offline",
    "changed: Still a problem: gpu-box is offline and is the only match",
  ]);
  assert.match(heard(r.box, "/a").at(-1).text, /affects more than it did then/);
});

test("a label that only a sleeping machine has is not a fix", async () => {
  const s = await scene("Asleep", "acme"),
    j = job("acme/app", "Train", cuda, s.now());
  await s.play(2, "acme", [runner("tower", linux)], [j]);
  cancel(j, s.now());
  await s.play(1, "acme", [runner("tower", linux)], [j]);
  await s.play(12, "acme", [
    runner("tower", linux),
    runner("big", cuda, "offline"),
  ]);
  assert.deepEqual(s.said(), [
    "opened: No runner has cuda",
    "ended: Train ended without running",
  ]);
  assert.match(
    heard(s.box, "/a").at(-1).text,
    /big could run.* but it is offline/,
  );
  await s.play(1, "acme", [runner("tower", linux), runner("big", cuda)]);
  assert.deepEqual(s.said().slice(2), [
    "resolved: Recovered: big can now run these jobs",
  ]);
});

test("one outage across two accounts is one alert, and disconnecting one account does not end the other", async () => {
  const s = await scene("Both Accounts", "me", "work"),
    jobs = [
      job("me/app", "App", linux, s.now()),
      job("work/api", "API", linux, s.now()),
    ],
    // The jobs arrive once the machine is down.
    both = async (minutes, state, list) => {
      for (let i = 0; i < minutes; i++) {
        s.skip(MIN);
        await s.send.me(
          [runner("pc", linux, state, false, "me/app")],
          list.slice(0, 1),
        );
        await s.send.work([runner("pc", linux, state)], list.slice(1));
      }
    };
  await both(3, "online", []);
  await both(5, "offline", jobs);
  assert.deepEqual(s.said(), ["opened: pc is offline in me/app and work"]);
  const { id } = s.relay.db.get(
    "SELECT id FROM collectors WHERE source = 'work'",
  );
  await s.user.post("/collectors/" + id + "/revoke");
  assert.equal(s.open().length, 1);
  await s.play(
    2,
    "me",
    [runner("pc", linux, "offline", false, "me/app")],
    [jobs[0]],
  );
  start(jobs[0], "pc", s.now());
  await s.play(
    4,
    "me",
    [runner("pc", linux, "online", true, "me/app")],
    [jobs[0]],
  );
  assert.deepEqual(s.said().slice(1), [
    "resolved: Recovered: pc is back online",
  ]);
});

test("alerts opened by an older Relay are not announced again, and still end honestly", async () => {
  const s = await scene("Upgrade", "acme"),
    fleet = (state) => [
      runner("tower", linux),
      runner("gpu-box", gpu, state),
      runner("mac", mac, state),
    ],
    j = job("acme/app", "GPU tests", gpu, s.now());
  await s.send.acme(fleet("online"));
  await s.play(4, "acme", fleet("offline"), [j]);
  assert.equal(s.said().length, 1);
  s.relay.db.run(
    "UPDATE incidents SET told = '[]', subject = ?",
    JSON.stringify({
      jobs: [j.id],
      job: j.id,
      name: j.name,
      repo: j.repo,
      source: "acme",
      runners: ["acme|gpu-box"],
    }),
  );
  s.relay.db.run(
    "INSERT INTO incidents (id, workspace, key, kind, title, why, todo, subject, opened, updated) SELECT 'old-lost', workspace, 'lost:9', 'lost', 'mac went offline while running iOS', '', '', '{\"jobs\":[9],\"source\":\"acme\"}', opened, updated FROM incidents LIMIT 1",
  );
  await s.play(2, "acme", fleet("offline"), [j]);
  assert.equal(s.said().length, 1);
  start(j, "gpu-box", s.now());
  await s.play(4, "acme", fleet("online"), [j]);
  assert.deepEqual(s.said().slice(1), [
    "resolved: Recovered: gpu-box is back online",
  ]);
  assert.equal(s.open().length, 0);
});

test("disconnecting a collector closes its alerts as no longer watched, without a message", async () => {
  for (const accounts of [["one"], ["one", "two"]]) {
    const s = await scene("Disconnect " + accounts.length, ...accounts);
    for (let i = 0; i < 14; i++) {
      s.skip(MIN);
      for (const x of accounts)
        await s.send[x]([
          runner("box-" + x, linux, x === "one" ? "offline" : "online"),
        ]);
    }
    assert.equal(s.said().length, 1);
    const { id } = s.relay.db.get(
      "SELECT id FROM collectors WHERE source = 'one'",
    );
    await s.user.post("/collectors/" + id + "/revoke");
    assert.equal(s.open().length, 0);
    assert.equal(s.last().outcome, "unwatched");
    assert.match(await s.page(), /Nothing needs you.*No longer watched after/);
    if (accounts[1]) await s.send.two([runner("box-two", linux)]);
    await s.relay.tick();
    assert.equal(s.said().length, 1, "neither recovered nor still a problem");
  }
});

test("pairing a replacement machine is not evidence that anything recovered", async () => {
  const s = await scene("Swap", "acme");
  await s.play(1, "acme", [runner("tower", linux)]);
  s.skip(15 * MIN);
  await s.relay.tick();
  assert.deepEqual(s.said(), ["opened: No updates from closet"]);
  const pair = await api(s.base, "pair", {
    code: await s.user.code("acme"),
    source: "acme",
    machine: "attic",
  });
  await s.relay.tick();
  assert.equal(s.said().length, 1, "the new machine has not reported yet");
  s.skip(MIN);
  const at = s.now();
  await api(
    s.base,
    "observe",
    {
      v: 1,
      sent: at,
      observed: at,
      runners: [runner("tower", linux)],
      jobs: [],
      coverage: { fresh: 1, total: 1, errors: 0, pending: 0 },
    },
    pair.token,
  );
  await s.relay.tick();
  assert.deepEqual(s.said().slice(1), [
    "resolved: Recovered: attic is sending updates again",
  ]);
});

test("repeated pushes of a job nobody can run stay one alert", async () => {
  const s = await scene("Pusher", "acme"),
    fleet = [runner("tower", linux)];
  for (let push = 0; push < 5; push++) {
    const j = job("acme/app", "GPU tests", cuda, s.now());
    await s.play(4, "acme", fleet, [j]);
    cancel(j, s.now());
    await s.play(1, "acme", fleet, [j]);
    await s.play(30, "acme", fleet);
  }
  assert.deepEqual(s.said(), [
    "opened: No runner has cuda",
    "ended: GPU tests ended without running",
  ]);
  assert.equal(s.open()[0].repeats, 4);
  // A day without the label being asked for closes it. The next time is news again.
  s.skip(DAY);
  await s.play(1, "acme", fleet);
  assert.equal(s.last().outcome, "quiet");
  assert.match(await s.page(), /Not fixed\. Quiet after/);
  assert.equal(s.said().length, 2);
  await s.play(1, "acme", fleet, [job("acme/app", "GPU tests", cuda, s.now())]);
  assert.equal(s.said().length, 3);
});

test("a queue that backs up on every push does not send a pair of messages each time", async () => {
  const s = await scene("Matrix", "acme"),
    busy = [runner("solo", linux, "online", true)];
  for (let push = 0; push < 8; push++) {
    const j = job("acme/app", "Shard", linux, s.now());
    await s.play(18, "acme", busy, [j]);
    start(j, "solo", s.now());
    await s.play(20, "acme", busy, [j]);
    Object.assign(j, { status: "completed", result: "success", end: s.now() });
    await s.play(2, "acme", busy, [j]);
  }
  assert.deepEqual(s.said(), [
    "opened: 1 job waiting over 15 minutes",
    "resolved: Recovered: Shard has started",
    "opened: 1 job waiting over 15 minutes",
  ]);
  assert.match(await s.page(), /Still watching/);
  await s.play(70, "acme", busy);
  assert.deepEqual(s.said().slice(3), [
    "resolved: Recovered: Shard has started",
  ]);
});

test("one machine registered to three repositories is one alert, and its history stays separate", async () => {
  const s = await scene("One Machine", "me"),
    repos = ["me/app", "me/site", "me/blog"],
    fleet = (...states) =>
      repos.map((repo, i) =>
        runner("garage-pc", linux, states[i] || states[0], false, repo),
      ),
    jobs = repos.map((repo) => job(repo, "Build", linux, s.now()));
  await s.play(5, "me", fleet("online"));
  await s.play(15, "me", fleet("offline"), jobs);
  assert.deepEqual(s.said(), [
    "opened: garage-pc is offline in me/app, me/blog and me/site",
  ]);
  assert.match(heard(s.box, "/a").at(-1).text, /3 jobs waiting.*one machine/s);
  // Two services come back. The third is still a problem, so nothing has recovered.
  start(jobs[0], "garage-pc", s.now());
  start(jobs[1], "garage-pc", s.now());
  await s.play(5, "me", fleet("online", "online", "offline"), jobs);
  assert.equal(s.said().length, 1);
  assert.match(s.open()[0].title, /garage-pc \(me\/blog\) is offline/);
  start(jobs[2], "garage-pc", s.now());
  await s.play(3, "me", fleet("online"), jobs);
  assert.deepEqual(s.said().slice(1), [
    "resolved: Recovered: garage-pc (me/blog) is back online",
  ]);
  const down = Object.fromEntries(
    (await s.user.json("/history")).runners.map((r) => [
      r.repo,
      Math.round(r.down / MIN),
    ]),
  );
  assert.deepEqual(down, { "me/app": 15, "me/site": 15, "me/blog": 20 });
});

test("a shared name alone never joins two machines", async () => {
  const s = await scene("Twins", "me"),
    fleet = (a, b) => [
      runner("runner", linux, a, false, "me/app"),
      runner("runner", linux, b, false, "me/site"),
    ],
    jobs = ["me/app", "me/site"].map((repo) =>
      job(repo, "Build", linux, s.now()),
    );
  await s.play(2, "me", fleet("online", "online"));
  await s.play(10, "me", fleet("offline", "online"), [jobs[0]]);
  await s.play(5, "me", fleet("offline", "offline"), jobs);
  const two = [
    "opened: runner (me/app) is offline and is the only match",
    "opened: runner (me/site) is offline and is the only match",
  ];
  assert.deepEqual(s.said(), two);
  // Nor does a first reading, where nobody saw them go offline.
  const r = await scene("Unseen Twins", "me"),
    late = jobs.map((j) => ({ ...j, id: j.id + 5000, created: r.now() }));
  await r.play(5, "me", fleet("offline", "offline"), late);
  const apart = (x) =>
    x
      .open()
      .map((i) => "opened: " + i.title)
      .sort();
  assert.deepEqual(apart(r), two, "two alerts, reported in one message");
  assert.deepEqual(r.said(), [
    "opened: runner (me/app) and runner (me/site) are offline",
  ]);
  assert.doesNotMatch(
    heard(r.box, "/a").at(-1).text,
    /within 5 minutes/,
    "nobody saw when they went",
  );
  // Different platforms are different machines, even in the same minute.
  const p = await scene("Two Platforms", "me"),
    pair = (state) => [
      runner("runner", linux, state, false, "me/app"),
      runner("runner", mac, state, false, "me/site"),
    ];
  await p.play(2, "me", pair("online"));
  await p.play(
    4,
    "me",
    pair("offline"),
    [linux, mac].map((l, i) =>
      job(["me/app", "me/site"][i], "Build", l, p.now()),
    ),
  );
  assert.deepEqual(apart(p), two);
  assert.equal(p.said().length, 1);
});

test("a flapping machine has to stay up longer before each new recovery", async () => {
  const s = await scene("Flap", "acme"),
    box = (state) => [runner("solo", linux, state)];
  await s.send.acme(box("online"));
  for (let i = 0; i < 8; i++) {
    await s.play(12, "acme", box("offline"));
    await s.play(12, "acme", box("online"));
  }
  assert.deepEqual(
    s.said().map((x) => x.split(":")[0]),
    ["opened", "resolved", "opened"],
  );
  await s.play(60, "acme", box("online"));
  assert.equal(s.said().length, 4);
  assert.match(s.said().at(-1), /Recovered: solo is back online/);
});

test("quiet hours follow the wall clock, the chosen days and clock changes", () => {
  const q = {
      on: true,
      from: "23:00",
      to: "07:00",
      zone: "Australia/Sydney",
      days: [0, 1, 2, 3, 4, 5, 6],
    },
    at = (s) => Date.parse(s),
    end = (q, s) => {
      const t = quietUntil(q, at(s));
      return t && new Date(t).toISOString();
    };
  assert.equal(end(q, "2026-12-29T22:59:59+11:00"), null);
  assert.equal(end(q, "2026-12-29T23:00:00+11:00"), "2026-12-29T20:00:00.000Z");
  assert.equal(end(q, "2026-12-30T06:59:59+11:00"), "2026-12-29T20:00:00.000Z");
  assert.equal(end(q, "2026-12-30T07:00:00+11:00"), null);
  // Clocks go back on 4 April 2027 and forward on 3 October 2027. The end stays at 07:00 there.
  assert.equal(end(q, "2027-04-03T23:30:00+11:00"), "2027-04-03T21:00:00.000Z");
  assert.equal(end(q, "2027-10-02T23:30:00+10:00"), "2027-10-02T20:00:00.000Z");
  // A night belongs to the day it starts on. 1 January 2027 is a Friday.
  const friday = { ...q, days: [5] };
  assert.ok(end(friday, "2027-01-02T03:00:00+11:00"));
  assert.equal(end(friday, "2027-01-01T03:00:00+11:00"), null);
  assert.equal(end({ ...q, on: false }, "2026-12-29T23:30:00+11:00"), null);
  assert.ok(
    end({ ...q, from: "09:00", to: "17:00" }, "2026-12-29T12:00:00+11:00"),
  );
  assert.deepEqual(
    monday("Australia/Sydney", at("2026-12-29T12:00:00+11:00")),
    {
      at: at("2026-12-28T08:00:00+11:00"),
      date: "2026-12-28",
    },
  );
});

test("a machine that sleeps in quiet hours is not an alert, and a stuck job still is", async () => {
  const s = await scene("Sleeper", "acme"),
    lap = (state) => [runner("laptop", mac, state)];
  await s.send.acme(lap("online"));
  await hours(s, 1, 480);
  for (let night = 0; night < 3; night++) {
    await s.play(476, "acme", lap("offline"), [], 4);
    await s.play(11, "acme", lap("offline"));
    await s.play(953, "acme", lap("online"), [], 4);
  }
  assert.deepEqual(s.said(), []);
  // It does not wake up one morning. That is reported once its usual ten minutes are over.
  await s.play(476, "acme", lap("offline"), [], 4);
  await s.play(12, "acme", lap("offline"));
  assert.deepEqual(s.said(), []);
  await s.play(5, "acme", lap("offline"));
  assert.deepEqual(s.said(), [
    "opened: laptop is offline and is your only runner",
  ]);
  await s.play(947, "acme", lap("online"), [], 4);
  // A job that needs it at night is worth a message in this mode.
  await s.play(30, "acme", lap("offline"), [
    job("acme/ios", "Release", mac, s.now()),
  ]);
  assert.deepEqual(s.said().slice(2), [
    "opened: laptop is offline and is the only match",
  ]);
});

test("held alerts go out at the end of quiet hours only if they still matter", async () => {
  const s = await scene("Do Not Disturb", "acme"),
    tower = [runner("tower", linux)],
    all = () => s.said().length;
  await s.send.acme(tower);
  await hours(s, 1, 120, { hold: "all" });
  const brief = job("acme/app", "Brief", cuda, s.now()),
    lasting = job("acme/app", "Lasting", [...linux, "tpu"], s.now());
  await s.play(20, "acme", tower, [brief, lasting]);
  assert.equal(all(), 0);
  assert.match(await s.page(), /2 problems open/);
  const [{ id }] = s.open();
  assert.match(
    (await s.user.get("/alerts/" + id)).text,
    /held for quiet hours/,
  );
  await s.play(4, "acme", tower, [start(brief, "tower", s.now()), lasting]);
  await s.play(94, "acme", tower, [lasting]);
  assert.equal(all(), 0);
  await s.play(3, "acme", tower, [lasting]);
  assert.deepEqual(s.said(), ["opened: No runner has tpu"]);
  assert.match(
    heard(s.box, "/a").at(-1).text,
    /oldest 1h 5\dm/,
    "it describes the morning, not the moment it was held",
  );
  // Turning quiet hours off releases what they held.
  await hours(s, 1, 120, { hold: "all" });
  await s.play(1, "acme", tower, [
    lasting,
    job("acme/app", "New", gpu, s.now()),
  ]);
  assert.equal(all(), 1);
  await hours(s, 1, 120, { on: "" });
  await until(() => all() === 2);
  // Nonsense is refused and changes nothing.
  await hours(s, 1, 120, { zone: "Mars/Olympus" });
  assert.match((await s.user.get("/settings")).text, /Choose your time zone/);
  assert.equal(
    (await s.user.post("/quiet", { on: "1", from: "9", to: "10" })).to,
    "/settings#quiet",
  );
  assert.match((await s.user.get("/settings")).text, /Enter both times/);
});

test("Relay suggests quiet hours when a machine goes off at the same time on three days", async () => {
  const s = await scene("Habit", "acme"),
    lap = (state) => [runner("laptop", mac, state)];
  await s.send.acme(lap("online"));
  for (let night = 0; night < 3; night++) {
    await s.play(12, "acme", lap("offline"));
    s.skip(7 * HOUR);
    await s.play(3, "acme", lap("online"));
    s.skip(DAY - 7 * HOUR - 15 * MIN);
  }
  const opened = heard(s.box, "/a").filter((x) => x.event === "opened");
  assert.equal(opened.length, 3);
  assert.doesNotMatch(opened[1].text, /quiet hours/);
  assert.match(opened[2].text, /on 3 days\. .* set quiet hours in Settings/);
});

test("a server killed between sending and recording sends the same message again, with the same ID", async () => {
  const path = join(dir, "crash.sqlite"),
    got = [];
  let server;
  const sink = createServer(async (req, res) => {
    let body = "";
    for await (const d of req) body += d;
    got.push({ path: req.url, headers: req.headers, body });
    // Both routes have the alert, and neither has been answered, so nothing can be recorded yet.
    if (got.length === 4) return server.child.kill("SIGKILL");
    if (got.length === 3) return;
    res.end();
  });
  await new Promise((ok) => sink.listen(0, "127.0.0.1", ok));
  keep(() => (sink.closeAllConnections(), new Promise((ok) => sink.close(ok))));
  const url = "http://127.0.0.1:" + sink.address().port;
  server = await serve({ RELAY_DB: path });
  const user = await browser(server.base).join("Crash House"),
    { token } = await api(server.base, "pair", {
      code: await user.code("acme"),
      source: "acme",
      machine: "closet",
    });
  await user.post("/channels", { kind: "json", url: url + "/hook" });
  await user.post("/channels", { kind: "ntfy", url: url + "/topic" });
  assert.equal(got.length, 2, "one test message each");
  const at = Date.now();
  await api(
    server.base,
    "observe",
    {
      v: 1,
      sent: at,
      observed: at,
      runners: [runner("tower", linux)],
      jobs: [job("acme/app", "Train", cuda, at - 5000)],
      coverage: { fresh: 1, total: 1, errors: 0, pending: 0 },
    },
    token,
  ).catch(() => {});
  await server.done;
  const open = () =>
    stored(
      path,
      "SELECT count(*) n, sum(delivered IS NULL) waiting FROM deliveries WHERE event = 'opened'",
    );
  assert.deepEqual({ ...open() }, { n: 2, waiting: 2 });
  server = await serve({ RELAY_DB: path });
  await until(() => open().waiting === 0, 20000);
  const by = (p) => got.filter((x) => x.path === p).slice(1),
    [first, again, extra] = by("/hook"),
    [one, two] = by("/topic");
  assert.equal(extra, undefined);
  assert.equal(
    first.headers["x-relay-delivery"],
    again.headers["x-relay-delivery"],
  );
  assert.equal(JSON.parse(first.body).id, JSON.parse(again.body).id);
  assert.equal(one.headers["x-sequence-id"], two.headers["x-sequence-id"]);
});

test("a recovery replaces an alert that is still being retried, and says what it was", async () => {
  const s = await scene("Order", "acme"),
    train = job("acme/app", "Train", cuda, s.now());
  s.box.answer = 503;
  await s.play(1, "acme", [runner("tower", linux)], [train]);
  start(train, "tower", s.now());
  s.skip(1000);
  await s.send.acme([runner("tower", linux)], [train]);
  assert.deepEqual(s.said(), ["opened: No runner has cuda"]);
  s.box.answer = 200;
  s.skip(MIN);
  await s.relay.tick();
  await s.relay.tick();
  assert.deepEqual(s.said(), [
    "opened: No runner has cuda",
    "resolved: Recovered: Train has started",
  ]);
  const [alert, end] = heard(s.box, "/a").filter((x) => x.incident);
  assert.notEqual(alert.id, end.id, "nobody drops it as a repeat");
  assert.match(end.text, /may have missed it: “No runner has cuda”, from /);
  assert.match(
    (await s.user.get("/alerts/" + end.incident.id)).text,
    /Alert not delivered to Signed webhook\. A newer message took its place/,
  );
});

test("Trends says what was true at the last reading, and gives no advice on old data", async () => {
  const s = await scene("Quiet Collector", "acme"),
    solo = [runner("solo", linux, "online", true)],
    history = (days = 7) => s.user.json("/history?days=" + days);
  for (let i = 0; i < 6; i++)
    await s.play(1, "acme", solo, [
      ran("acme/app", "Lint", linux, "solo", s.now(), 5000, MIN),
    ]);
  const stuck = [1, 2, 3].map((n) =>
    job("acme/app", "Build " + n, linux, s.now()),
  );
  await s.play(10, "acme", solo, stuck);
  let h = await history();
  assert.match(h.finding.text, /3 jobs are still waiting/);
  assert.ok(h.finding.todo);
  assert.deepEqual([h.period.now.waiting, h.period.now.live], [3, 3]);
  assert.equal(h.reading.stale, false);
  s.skip(3 * DAY);
  await s.relay.tick();
  h = await history();
  assert.equal(h.reading.stale, true);
  assert.match(
    h.finding.text,
    /3 jobs were waiting when last checked, 3d 0h ago/,
  );
  assert.doesNotMatch(h.finding.text, /still waiting/);
  assert.equal(h.finding.todo, "");
  assert.equal(h.period.now.live, 0);
  // One of two accounts silent: only what was just read is called current.
  const p = await scene("Half Silent", "one", "two");
  await p.send.one(solo, [job("one/app", "A", linux, p.now() - HOUR)]);
  p.skip(20 * MIN);
  await p.send.two(solo, [job("two/app", "B", linux, p.now() - HOUR)]);
  h = await p.user.json("/history");
  assert.deepEqual([h.period.now.waiting, h.period.now.live], [2, 1]);
  assert.match(h.finding.text, /2 jobs were waiting when last checked/);
  assert.deepEqual(
    [h.reading.stale, h.reading.partial, h.reading.silent],
    [false, true, ["one"]],
  );
});

test("90 days are compared half with half, and a silent collector is not a quiet week", async () => {
  const s = await scene("Long House", "acme"),
    from = s.now();
  await s.send.acme(
    [runner("tower", linux)],
    Array.from({ length: 89 }, (_, i) =>
      ran(
        "acme/app",
        "Build",
        linux,
        "tower",
        from - i * DAY - HOUR,
        i >= 45 ? HOUR : 5 * MIN,
        MIN,
      ),
    ),
  );
  let h = await s.user.json("/history?days=90");
  assert.equal(h.period.before, null, "nothing older than 90 days is kept");
  assert.deepEqual(
    [h.period.compare.days, h.period.compare.now.n, h.period.compare.before.n],
    [45, 45, 44],
  );
  assert.match(
    h.finding.text,
    /The last 45 days were faster than the 45 before: 5m 0s against 1h 0m/,
  );
  assert.equal(h.pools[0].compare.before.wait95, HOUR);
  assert.equal(h.period.gap, "");
  h = await s.user.json("/history?days=7");
  assert.equal(h.period.compare.before.n, 7);
  s.skip(3 * DAY);
  h = await s.user.json("/history?days=7");
  assert.equal(h.period.compare, null);
  assert.equal(h.period.gap, "readings");
  assert.match(h.finding.text, /Too few recent readings to compare/);
});

test("advice fits where the runner is registered", () => {
  const now = Date.now(),
    look = (repo, others = []) =>
      diagnose(
        {
          runners: [
            {
              ...runner("pc", linux, "online", false, repo),
              since: now - HOUR,
            },
            ...others,
          ],
          queued: [job("me/app", "Build", linux, now - 9 * MIN)],
          running: [],
          events: { arrivals: 0, starts: 0, cancellations: 0 },
        },
        now,
      ).actions[0];
  const own = look("me/app");
  assert.equal(own.kind, "undispatched");
  assert.doesNotMatch(own.why + own.todo, /runner group|is holding/);
  assert.match(own.todo, /still listening for me\/app/);
  assert.match(own.why, /may be holding the job back/);
  assert.match(look("").todo, /runner group allows this repository/);
  const elsewhere = look("me/site");
  assert.doesNotMatch(elsewhere.todo, /organisation/);
  assert.match(elsewhere.todo, /same machine can serve both/);
});

test("a weekly summary goes once per week to households that asked", async () => {
  const s = await scene("Weekly", "acme");
  await s.send.acme(
    [runner("tower", linux)],
    [never("acme/app", "Train", cuda, s.now(), 5 * HOUR)],
  );
  const { at } = monday("UTC", s.now()),
    week = () => heard(s.box, "/a").filter((x) => x.event === "weekly");
  s.skip(at + 7 * DAY - s.now() + 5 * MIN);
  await s.relay.tick();
  assert.equal(week().length, 0, "off unless chosen");
  await s.user.post("/quiet", {
    from: "23:00",
    to: "07:00",
    zone: "UTC",
    weekly: "1",
  });
  await until(() => week().length === 1);
  s.skip(HOUR);
  await s.relay.tick();
  s.skip(2 * DAY);
  await s.relay.tick();
  assert.equal(week().length, 1);
  assert.match(week()[0].title, /^Your week in Relay: /);
  assert.match(week()[0].text, /jobs finished, \d+ never started/);
});

// Local delivery only: messages land in an array, and nothing can send them further.
async function posted() {
  const mail = [],
    t = await local({
      mail: async (to, message) => mail.push({ to, message }),
    }),
    find = async (n, pattern) => {
      await until(() => mail.length >= n);
      return pattern.exec(
        mail[n - 1].message.replace(/=\n/g, "").replace(/=3D/g, "="),
      )[1];
    };
  return { ...t, mail, find };
}
const mailbox = "keys@example.test";
const codeIn = /^([0-9A-Z]{4}-[0-9A-Z]{4})$/m,
  linkIn = /(\/reset\?token=[\w-]{43})/;

test("recovery by email works only after the address is proven, once per link", async () => {
  const { base, mail, find, skip } = await posted(),
    user = await browser(base).join("Acme House"),
    out = browser(base),
    ask = (b = out) => b.post("/recover/email", { email: user.email }),
    quiet = () => new Promise((ok) => setTimeout(ok, 60));
  await ask();
  await quiet();
  assert.equal(mail.length, 0, "no address, no email");
  await user.post("/mailbox", { mailbox, current: "wrong password" });
  await quiet();
  assert.equal(mail.length, 0, "adding one needs the password");
  await user.post("/mailbox", { mailbox, current: password });
  const code = await find(1, codeIn);
  assert.equal(mail[0].to, mailbox);
  // Unproven: it cannot be used, however the code is mistyped.
  await ask();
  await quiet();
  assert.equal(mail.length, 1);
  await user.post("/mailbox/confirm", { code: "AAAA-AAAA" });
  assert.match((await user.get("/settings")).text, /wrong or has expired/);
  await user.post("/mailbox/confirm", { code: code.toLowerCase() });
  assert.match(
    (await user.get("/settings")).text,
    /keys@example\.test<\/b>, confirmed/,
  );

  // Three links an hour, counted whether or not one was sent.
  skip(HOUR);
  const known = await ask(),
    unknown = await out.post("/recover/email", {
      email: "nobody@example.test",
    });
  assert.equal(known.status, unknown.status);
  assert.equal(known.text, unknown.text, "the answer gives nothing away");
  const old = await find(2, linkIn);
  await ask();
  const link = await find(3, linkIn);
  assert.equal(mail.length, 3, "the unknown account got nothing");
  assert.equal((await out.get(old)).status, 400, "only the newest link works");
  const opened = await out.get(link);
  assert.equal(opened.status, 200);
  assert.equal(opened.headers.get("referrer-policy"), "same-origin");
  assert.equal((await out.get(link)).status, 200, "opening it uses nothing up");
  assert.equal((await user.get("/fleet")).status, 200);
  const token = link.split("=")[1],
    next = "a brand new password";
  assert.equal(
    (await out.post("/reset", { token, password: "short" })).status,
    400,
  );
  const both = await Promise.all(
    [out, browser(base)].map((b) =>
      b.post("/reset", { token, password: next }),
    ),
  );
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 400]);
  assert.equal((await user.get("/fleet")).status, 401, "old sessions end");
  assert.equal(
    (
      await browser(base).post("/recover", {
        email: user.email,
        recovery: user.recovery,
        password,
      })
    ).status,
    401,
    "and so does the old recovery code",
  );
  assert.equal(
    (await browser(base).post("/signin", { email: user.email, password: next }))
      .to,
    "/",
  );
  assert.match(await find(4, /(new password was set)/), /new password/);
  // Links expire after half an hour.
  assert.equal((await ask()).status, 200);
  assert.equal((await ask()).status, 429);
  const stale = await find(5, linkIn);
  skip(31 * MIN);
  assert.equal((await out.get(stale)).status, 400);
});

test("a recovery address never crosses accounts, and moving it warns the old one", async () => {
  const { base, mail, find, relay } = await posted(),
    a = await browser(base).join("Acme House"),
    b = await browser(base).join("Birch House");
  await a.post("/mailbox", { mailbox, current: password });
  const code = await find(1, codeIn);
  // The code belongs to the account that asked, so another household cannot claim with it.
  await b.post("/mailbox/confirm", { code });
  assert.equal(
    relay.db.get("SELECT count(*) n FROM users WHERE mailbox IS NOT NULL").n,
    0,
  );
  await b.post("/mailbox", {
    mailbox: "birch@example.test",
    current: password,
  });
  await b.post("/mailbox/confirm", { code });
  assert.equal(
    relay.db.get("SELECT count(*) n FROM users WHERE mailbox IS NOT NULL").n,
    0,
  );
  await a.post("/mailbox/confirm", { code });
  // One mailbox may serve two households. Each link opens only the account it was asked for.
  await b.post("/mailbox", { mailbox, current: password });
  await b.post("/mailbox/confirm", { code: await find(3, codeIn) });
  await browser(base).post("/recover/email", { email: b.email });
  const link = await find(4, linkIn);
  assert.match(
    (await browser(base).get(link)).text,
    /For birchhouse@example\.test/,
  );
  await browser(base).post("/reset", {
    token: link.split("=")[1],
    password: "birch has a new one",
  });
  assert.equal(
    (await a.get("/fleet")).status,
    200,
    "the other household is untouched",
  );
  assert.equal((await b.get("/fleet")).status, 401);

  // Five wrong guesses end a code, even if the sixth is right.
  await until(() => mail.length === 5);
  await a.post("/mailbox", { mailbox: "new@example.test", current: password });
  const moved = await find(6, codeIn);
  for (let i = 0; i < 5; i++)
    await a.post("/mailbox/confirm", { code: "AAAA-AAAA" });
  await a.post("/mailbox/confirm", { code: moved });
  assert.match(
    (await a.get("/settings")).text,
    /keys@example\.test<\/b>, confirmed/,
  );
  await a.post("/mailbox", { mailbox: "new@example.test", current: password });
  await a.post("/mailbox/confirm", { code: await find(7, codeIn) });
  await until(() => mail.length === 8);
  assert.equal(mail[7].to, mailbox);
  assert.match(mail[7].message, /moved to another address/);
  await a.post("/mailbox/remove", { current: password });
  await browser(base).post("/recover/email", { email: a.email });
  await until(() => mail.length === 9);
  assert.match(mail[8].message, /turned off/);
  // Secrets are stored only as hashes.
  assert.equal(relay.db.all("SELECT * FROM mail_codes").length, 0);
});

test("without a mail folder there is no recovery by email, and the pages say so", async () => {
  const { base } = await local(),
    user = await browser(base).join("Acme House");
  assert.equal(
    (await browser(base).post("/recover/email", { email: user.email })).status,
    404,
  );
  assert.equal(
    (await user.post("/mailbox", { mailbox, current: password })).status,
    404,
  );
  assert.match(
    (await browser(base).get("/recover")).text,
    /Relay can’t restore access/,
  );
  assert.doesNotMatch((await user.get("/settings")).text, /recovery email/i);
});
