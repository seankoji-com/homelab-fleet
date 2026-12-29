// The precise cause and what to do about it: a missing machine is named before an old experiment, a longer wait is
// learned only while the house still has what it had, and an all-clear covers no more than was looked at.
import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { diagnose } from "../lib/diagnosis.js";
import { blank, cycle, github } from "../saas/collector/relay-collector.mjs";
import { fakeGitHub, linux } from "./fake-github.mjs";
import {
  cancel,
  closeAll,
  heard,
  inbox,
  job,
  keep,
  ran,
  runner,
  scene,
  start,
} from "./saas-kit.mjs";

const MIN = 60000,
  HOUR = 60 * MIN,
  DAY = 24 * HOUR,
  gpu = [...linux, "gpu"],
  arc = [...linux, "arc"],
  mac = ["self-hosted", "macOS", "ARM64"];
afterEach(closeAll);
after(closeAll);
const last = (s) => heard(s.box, "/a").at(-1);
const finish = (j, at) =>
  Object.assign(j, { status: "completed", result: "success", end: at });
const text = (r) =>
  r.text.replace(/<head[^]*?<\/head>|<[^>]+>/g, " ").replace(/\s+/g, " ");
const page = async (s, id = s.open()[0].id) =>
  text(await s.user.get("/alerts/" + id));
const pod = (name, labels, state = "online", busy = true) => ({
  ...runner(name, labels, state, busy),
  ephemeral: true,
});
const many = (s, n, labels = linux, name = "Job ") =>
  Array.from({ length: n }, (_, i) =>
    job("acme/app", name + i, labels, s.now()),
  );
// What the Queue page says. It runs this function on this feed.
const look = async (s) => {
  const d = await s.user.json("/fleet");
  return diagnose(d, d.observed, d.limit, d.stall);
};
const lines = (s) =>
  JSON.parse(s.relay.db.get("SELECT settings FROM workspaces").settings)
    .lines || {};

test("a machine that is off is the cause, however often a one-job runner was once tried", async () => {
  for (const [trials, work] of [
    [1, 0],
    [1, 12],
    [3, 0],
    [8, 12],
  ]) {
    const s = await scene("Tried " + trials + " " + work, "acme"),
      up = [runner("tower", linux), runner("mini", mac)],
      off = [runner("tower", linux, "offline"), runner("mini", mac)];
    await s.play(2, "acme", up);
    for (let k = 0; k < trials; k++) {
      const j = job("acme/app", "Build", linux, s.now());
      start(j, "box-" + k, s.now());
      await s.play(3, "acme", [...up, pod("box-" + k, linux)], [j]);
      finish(j, s.now());
      await s.play(3, "acme", up, [j]);
    }
    s.skip(8 * DAY);
    for (let k = 0; k < work; k++)
      await s.play(1, "acme", up, [
        ran("acme/app", "Build", linux, "tower", s.now(), 5000, 5000),
      ]);
    await s.play(3, "acme", up);
    const j = job("acme/app", "Deploy", linux, s.now());
    await s.play(1, "acme", off, [j]);
    const x = (await look(s)).causes.get(j.id);
    assert.equal(x.title, "tower is offline and is the only match");
    assert.equal(x.command, "sudo ./svc.sh start");
    await s.play(3, "acme", off, [j]);
    assert.deepEqual(s.said(), [
      "opened: tower is offline and is the only match",
    ]);
    // The same if somebody removed it, which has a different fix.
    await s.play(3, "acme", [runner("mini", mac)], [j]);
    assert.match(s.said().at(-1), /tower is no longer registered/);
    assert.match(last(s).text, /Register tower again/);
  }
  // With nothing waiting and no machine left, the old trial is no reason to expect a runner either.
  const s = await scene("All Gone", "acme"),
    up = [runner("tower", linux)];
  await s.play(3, "acme", [...up, pod("box-0", linux), pod("box-1", linux)]);
  s.skip(3 * DAY);
  await s.play(70, "acme", up, [], 4);
  await s.play(2, "acme", []);
  assert.equal((await look(s)).verdict, "No runners are registered.");
});

test("where runners really are created for the work, a machine that is off is only the second thing to try", async () => {
  const s = await scene("Autoscaled", "acme"),
    old = [runner("tower", linux, "offline"), runner("mini", mac)];
  await s.play(2, "acme", [runner("tower", linux), runner("mini", mac)]);
  await s.play(2, "acme", old);
  // Each job gets its runner after two minutes, long after `tower` was given up.
  for (let k = 0; k < 6; k++) {
    const j = job("acme/app", "Build " + k, linux, s.now());
    await s.play(2, "acme", old, [j]);
    start(j, "arc-" + k, s.now());
    await s.play(4, "acme", [...old, pod("arc-" + k, linux)], [j]);
    finish(j, s.now());
    await s.play(20, "acme", old, [j], 4);
  }
  // The first could not be told from an ordinary outage. The other five are normal.
  assert.ok(s.said().length <= 2, s.said().join("\n"));
  const before = s.said().length,
    j = job("acme/app", "Stuck", linux, s.now());
  await s.play(3, "acme", old, [j]);
  let x = (await look(s)).causes.get(j.id);
  assert.equal(x.kind, "starting");
  assert.match(x.why, /tower has the labels too, but is offline\./);
  await s.play(5, "acme", old, [j]);
  assert.deepEqual(s.said().slice(before), [
    "opened: No runner with Linux and X64 has started",
  ]);
  assert.match(last(s).text, /Check whatever creates them/);
  assert.match(
    last(s).text,
    /Or start tower, which can run this now: sudo \.\/svc\.sh start/,
  );
});

test("one old trial with nothing else to run the job is called that, and not a system that creates runners", async () => {
  const s = await scene("Only Trial", "acme"),
    up = [runner("mini", mac)],
    first = job("acme/app", "Build", linux, s.now());
  start(first, "box-0", s.now());
  await s.play(3, "acme", [...up, pod("box-0", linux)], [first]);
  finish(first, s.now());
  await s.play(3, "acme", up, [first]);
  s.skip(12 * DAY);
  const j = job("acme/app", "Build", linux, s.now());
  await s.play(12, "acme", up, [j]);
  assert.deepEqual(s.said(), [
    "opened: No runner with Linux and X64 has started",
  ]);
  assert.match(
    last(s).text,
    /The last runner with Linux and X64 was box-0, 12d \dh ago\. It was created for one job\./,
  );
  assert.match(
    last(s).text,
    /If that was a trial, register a runner with Linux and X64/,
  );
  assert.doesNotMatch(last(s).text, /are created when a job needs one/);
});

test("queueing at the maximum is not start time, and a full house says so at once", async () => {
  const s = await scene("Maximum", "acme"),
    base = [runner("tower", linux)],
    jobs = [],
    live = new Map();
  let n = 0;
  const tick = async (max) => {
    for (const [name, j] of live)
      if (s.now() - j.start >= 12 * MIN) {
        finish(j, s.now());
        live.delete(name);
      }
    for (const j of jobs)
      if (
        j.status === "queued" &&
        live.size < max &&
        s.now() - j.created >= 90000
      ) {
        const name = "arc-" + ++n;
        live.set(name, start(j, name, s.now()));
      }
    await s.play(
      2,
      "acme",
      [...base, ...[...live.keys()].map((x) => pod(x, arc))],
      jobs.filter((j) => !j.end || j.end > s.now() - 30 * MIN),
      2,
    );
  };
  for (let day = 0; day < 3; day++) {
    jobs.push(...many(s, 8, arc, "Shard "));
    for (let m = 0; m < 80; m += 2) {
      await tick(2);
      if (day === 2 && m === 4) {
        const x = await look(s);
        assert.doesNotMatch(x.verdict, /Waiting for a runner to be created/);
        assert.match(
          x.actions[0].title,
          /^arc-\d+ and arc-\d+ are busy, and no new one has started$/,
        );
        assert.match(
          x.actions[0].why,
          /usually start within [234] minutes\. .*not seen more than 2 at once/,
        );
      }
    }
    s.skip(DAY - 80 * MIN);
    await s.play(1, "acme", base);
  }
  // The scaler breaks. Quick starts mean a quick report, five minutes and not sixteen.
  const before = s.said().length;
  jobs.push(job("acme/app", "Lone", arc, s.now()));
  for (let m = 0; m < 6; m += 2) await tick(0);
  assert.equal((await look(s)).state, "blocked");
  assert.deepEqual(s.said().slice(before), [
    "opened: No runner with arc has started",
  ]);
  assert.match(last(s).text, /usually start within [234] minutes/);
});

// `n` jobs of `each` minutes, one after another, on one runner. Then the rest of the day.
async function burst(
  s,
  n,
  { fleet = [], rest = 8 * HOUR, each = 9, labels = linux } = {},
) {
  const jobs = many(s, n, labels, "Shard ");
  for (const j of jobs) {
    start(j, "solo", s.now());
    await s.play(
      each,
      "acme",
      [runner("solo", labels, "online", true), ...fleet],
      jobs,
      3,
    );
    finish(j, s.now());
  }
  await s.play(3, "acme", [runner("solo", labels), ...fleet], jobs);
  const at = s.now();
  // Readings go on, or the collector would be the news.
  s.skip(rest);
  await s.play(1, "acme", [runner("solo", labels), ...fleet]);
  return at;
}
const opened = (s, n = 0) =>
  s
    .said()
    .slice(n)
    .filter((x) => /^opened/.test(x)).length;
const KEY = "acme:linux + x64";

test("a house that grows teaches Relay again, up to an hour, and hears that the line got slower", async () => {
  const s = await scene("Growing House", "acme");
  await s.play(2, "acme", [runner("solo", linux)]);
  // Three in one day are not yet a habit. The fourth, on the next day, is.
  for (let i = 0; i < 3; i++) await burst(s, 3);
  assert.deepEqual(lines(s), {});
  assert.match(
    last(s).text,
    /3 times in a week .*Until it is clear whether that is usual here, you hear about it at most once a day/,
  );
  await burst(s, 3);
  assert.equal(lines(s)[KEY].minutes, 25);
  assert.match(last(s).text, /treats up to 25 minutes as normal/);
  const quiet = s.said().length;
  for (let i = 0; i < 3; i++) await burst(s, 3);
  assert.equal(s.said().length, quiet);
  // A bigger matrix: 27 minutes and not 18.
  for (let i = 0; i < 4; i++) await burst(s, 4);
  assert.equal(opened(s, quiet), 4);
  assert.match(
    heard(s.box, "/a").findLast((x) => x.event === "opened").text,
    /Relay had learned that 25 minutes is normal for this line\. You can change that on this alert’s page\./,
  );
  assert.equal(lines(s)[KEY].minutes, 35);
  assert.match(
    last(s).text,
    /gone over 25 minutes 4 times .*treats up to 35 minutes as normal .*That was 25 minutes, so this line is getting slower\. .*another runner would help/,
  );
  assert.equal(
    (await s.user.json("/history?days=7")).changes[0].title,
    "Relay learned that waits of up to 35 minutes are normal for Linux and X64, was 25",
  );
  const again = s.said().length;
  for (let i = 0; i < 4; i++) await burst(s, 4);
  assert.equal(s.said().length, again);
  // An hour is the end of it, whatever the house does.
  for (let i = 0; i < 6; i++) await burst(s, 7);
  assert.equal(lines(s)[KEY].minutes, 35);
});

test("a limit the household set is never moved, and the message says where to change it", async () => {
  const s = await scene("Own Limit", "acme"),
    [j] = many(s, 1);
  await s.play(17, "acme", [runner("solo", linux, "online", true)], [j]);
  await s.user.post("/alerts/" + s.open()[0].id + "/normal", {
    minutes: "20",
  });
  finish(start(j, "solo", s.now()), s.now());
  await s.play(2, "acme", [runner("solo", linux)], [j]);
  const n = s.said().length;
  for (let i = 0; i < 6; i++) await burst(s, 4);
  assert.equal(lines(s)[KEY].minutes, 20);
  assert.equal(opened(s, n), 6, "their limit, their messages");
  const said = heard(s.box, "/a").filter((x) => x.event === "opened");
  assert.match(
    said.at(-1).text,
    /has cleared by itself 5 times this week\. If a wait like this is fine, set a longer limit on this alert’s page/,
  );
});

test("a wait that began when a runner left is not called normal: the runner is named, and then it is said once a day", async () => {
  const s = await scene("Shrunk", "acme"),
    two = [runner("two", linux)];
  await s.play(70, "acme", [runner("solo", linux), ...two], [], 4);
  for (let i = 0; i < 3; i++) await burst(s, 3);
  const [first, second, third] = heard(s.box, "/a").filter(
    (x) => x.event === "opened",
  );
  for (const x of [first, second, third])
    assert.match(
      x.text,
      /two could run this too, until it was removed from GitHub \d+[hm].* ago\./,
    );
  assert.match(
    first.text,
    /Register two again, or add another runner with Linux and X64\. If it is meant to stay like this, say on this alert’s page/,
  );
  assert.doesNotMatch(first.text, /looks like a burst/);
  assert.match(
    last(s).text,
    /Relay does not take that as normal, because two left this line within the last week/,
  );
  // Three more days of it: once a day, still named, still not normal.
  const n = s.said().length;
  for (let i = 0; i < 9; i++) await burst(s, 3);
  assert.deepEqual(lines(s), {});
  assert.ok(opened(s, n) >= 2 && opened(s, n) <= 4, s.said().join("\n"));
  // The household says that this is how it stays.
  const jobs = many(s, 1);
  await s.play(17, "acme", [runner("solo", linux, "online", true)], jobs);
  assert.match(
    await page(s),
    /two left this line within the last week, so the wait may be longer/,
  );
  await s.user.post("/alerts/" + s.open()[0].id + "/normal", {
    minutes: "30",
  });
  assert.equal(lines(s)[KEY].by, "you");
});

test("a new limit is never set in silence, even if the reason for the silence ends while an alert is open", async () => {
  const s = await scene("Week Is Over", "acme"),
    solo = [runner("solo", linux, "online", true)];
  await s.play(70, "acme", [...solo, runner("two", linux)], [], 4);
  await s.play(1, "acme", solo);
  const left = s.now();
  s.skip(6 * DAY);
  for (let i = 0; i < 3; i++) await burst(s, 3, { rest: 7 * HOUR });
  // The fourth is held, because `two` left within the week. Three minutes later that is no longer so.
  const n = s.said().length,
    // The line moves: one of them started a few minutes ago.
    jobs = many(s, 2);
  s.skip(left + 7 * DAY - 8 * MIN - s.now());
  for (const j of jobs) j.created = s.now() - 11 * MIN;
  start(jobs[1], "solo", s.now() - 3 * MIN);
  await s.play(5, "acme", solo, jobs);
  assert.equal(s.open().length, 1);
  assert.equal(s.said().length, n, "held");
  // The reading that ends it is the first one after that week.
  finish(jobs[1], s.now());
  finish(start(jobs[0], "solo", s.now()), s.now());
  await s.play(4, "acme", [runner("solo", linux)], jobs, 4);
  assert.equal(s.open().length, 0);
  assert.deepEqual(lines(s), {});
  assert.equal(s.said().length, n);
  await burst(s, 3);
  assert.equal(s.said().length, n + 2);
  assert.equal(lines(s)[KEY].minutes, 25);
  assert.match(last(s).text, /treats up to 25 minutes as normal/);
});

test("a general limit of an hour or more is left alone", async () => {
  const s = await scene("Patient", "acme");
  await s.user.post("/rules", {
    longWait: 70,
    stall: 1000,
    silence: 10,
    offline: "all",
  });
  await s.play(2, "acme", [runner("solo", linux)]);
  for (let i = 0; i < 4; i++) await burst(s, 3, { each: 39, rest: 5 * HOUR });
  assert.equal(opened(s), 4);
  assert.doesNotMatch(last(s).text, /at most once a day|From now on/);
  assert.deepEqual(lines(s), {});
});

test("losing a label counts as leaving, a replacement or a long dead machine does not", async () => {
  // Its labels were changed.
  const s = await scene("Relabelled", "acme");
  await s.play(70, "acme", [runner("solo", gpu), runner("two", gpu)], [], 4);
  await burst(s, 3, { labels: gpu, fleet: [runner("two", linux)] });
  assert.match(
    heard(s.box, "/a").find((x) => x.event === "opened").text,
    /two could run this too, until its labels changed \d+m ago\.\nGive two the labels .*gpu again/,
  );
  // And if it was the only one, the job names it.
  const o = await scene("Only One", "acme"),
    j = job("acme/app", "Train", gpu, o.now());
  await o.play(70, "acme", [runner("two", gpu)], [], 4);
  await o.play(3, "acme", [runner("two", linux)], [j]);
  const x = (await look(o)).causes.get(j.id);
  assert.equal(x.title, "No runner has `gpu`");
  assert.match(
    x.why,
    /^two had every label this job asks for until its labels changed 2m 0s ago\.$/,
  );
  assert.equal(x.todo, "Give two its label `gpu` again, or change `runs-on`.");

  // It never had both labels at once, so it is not said to have.
  const n = await scene("Swapped", "acme"),
    k = job("acme/app", "Both", [...gpu, "ssd"], n.now());
  await n.play(70, "acme", [runner("two", gpu)], [], 4);
  await n.play(3, "acme", [runner("two", [...linux, "ssd"])], [k]);
  assert.doesNotMatch((await look(n)).causes.get(k.id).why, /had every label/);

  // `two` was replaced by `three` on the same day, so nothing was lost.
  const r = await scene("Replaced", "acme"),
    three = [runner("three", linux, "online", true)];
  await r.play(
    70,
    "acme",
    [runner("solo", linux), runner("two", linux)],
    [],
    4,
  );
  await r.play(2, "acme", [runner("solo", linux), ...three]);
  for (let i = 0; i < 4; i++) await burst(r, 3, { fleet: three });
  assert.doesNotMatch(last(r).text, /two/);
  assert.equal(lines(r)[KEY]?.minutes, 25);

  // It had been dead for two days before somebody tidied it away.
  const t = await scene("Tidied", "acme"),
    dead = [runner("two", linux, "offline")];
  await t.play(
    70,
    "acme",
    [runner("solo", linux), runner("two", linux)],
    [],
    4,
  );
  for (let h = 0; h < 48; h += 4) {
    await t.play(1, "acme", [runner("solo", linux), ...dead]);
    t.skip(4 * HOUR);
  }
  for (let i = 0; i < 4; i++) await burst(t, 3);
  assert.equal(lines(t)[KEY]?.minutes, 25);
});

test("once a day never hides a line that really gets worse, a runner that hangs or one that stops", async () => {
  const s = await scene("Damped", "acme"),
    solo = (busy = true, state = "online") => [
      runner("solo", linux, state, busy),
    ];
  await s.play(2, "acme", solo(false));
  for (let i = 0; i < 3; i++) await burst(s, 3, { rest: 2 * HOUR });
  const n = s.said().length;
  assert.equal(n, 6);
  // The fourth that day is on the page, with the reason why nobody was told.
  let jobs = many(s, 3);
  start(jobs[0], "solo", s.now());
  await s.play(9, "acme", solo(), jobs);
  finish(jobs[0], s.now());
  start(jobs[1], "solo", s.now());
  await s.play(9, "acme", solo(), jobs);
  assert.equal(s.open().length, 1);
  assert.equal(s.said().length, n);
  assert.match(
    await page(s),
    /This line often goes over its limit and clears by itself, so Relay messages you about it at most once a day\. .*If it has not cleared, you hear at/,
  );
  // Then the second job hangs. Nothing in this line ever took more than nine minutes to follow, so Relay does not
  // wait for an hour.
  await s.play(7, "acme", solo(), jobs);
  assert.match(s.said().at(-1), /^opened: 1 job waiting over 15 minutes/);
  assert.equal(s.said().length, n + 1);
  assert.match(last(s).text, /Nothing in this line has started for 1[45]m\./);
  finish(jobs[1], s.now());
  finish(start(jobs[2], "solo", s.now()), s.now());
  await s.play(3, "acme", solo(false), jobs);

  // The next one has far more jobs than this line is used to.
  const r = await scene("Flooded", "acme");
  await r.play(2, "acme", solo(false));
  for (let i = 0; i < 3; i++) await burst(r, 3, { rest: 2 * HOUR });
  jobs = many(r, 30);
  await r.play(17, "acme", solo(), jobs);
  assert.match(r.said().at(-1), /^opened: 30 jobs waiting over 15 minutes/);

  // Or its runner stops.
  const t = await scene("Stopped", "acme");
  await t.play(2, "acme", solo(false));
  for (let i = 0; i < 3; i++) await burst(t, 3, { rest: 2 * HOUR });
  jobs = many(t, 3);
  start(jobs[0], "solo", t.now());
  await t.play(8, "acme", solo(), jobs);
  finish(jobs[0], t.now());
  start(jobs[1], "solo", t.now());
  await t.play(9, "acme", solo(), jobs);
  assert.equal(t.said().length, 6);
  finish(jobs[1], t.now());
  await t.play(4, "acme", solo(false, "offline"), jobs);
  assert.match(t.said().at(-1), /solo is offline and is the only match/);
});

test("nobody is asked what an idle runner is running, or to add one beside it", async () => {
  // Household 71330002 of a random run, in small: a line stood still for an hour, and then a second runner came back.
  const s = await scene("Just Back", "acme"),
    fleet = (state) => [
      runner("one", linux, "online", true),
      runner("two", linux, state),
    ],
    jobs = many(s, 4);
  await s.play(1, "acme", fleet("online"));
  await s.play(62, "acme", [runner("one", linux, "online", true)], jobs);
  jobs.push(...many(s, 2, linux, "Late "));
  await s.play(1, "acme", fleet("online"), jobs);
  const [i] = s.open();
  assert.match(i.why, /More jobs than free runners/);
  assert.doesNotMatch(
    i.todo,
    /two|add another|Add another|has started for an hour/,
  );
  assert.match(
    i.todo,
    /Nothing to add yet\. An idle runner should take an older job within a few minutes/,
  );
});

test("an all-clear covers only the repositories that were read", async () => {
  const s = await scene("Many Repositories", "acme"),
    up = [runner("tower", linux)],
    turn = {
      coverage: { fresh: 125, total: 200, errors: 0, pending: 0, backfill: 0 },
    };
  await s.send.acme(up, [], turn);
  let t = await s.page();
  assert.match(
    t,
    /Nothing seen that needs you\. 125 of 200 repositories checked in the last 3 minutes\. The others are read in turn, each about every 5 minutes, so a new job there can take that long to show\./,
  );
  await s.play(1, "acme", up);
  assert.match(await s.page(), /Nothing needs you\. (?!\d+ of)/);
  await s.send.acme(up, [], {
    coverage: { fresh: 1, total: 2, errors: 1, pending: 0, backfill: 0 },
  });
  s.skip(MIN);
  await s.send.acme(up, [], {
    coverage: { fresh: 1, total: 2, errors: 1, pending: 0, backfill: 0 },
  });
  assert.match(
    await s.page(),
    /Nothing seen that needs you\. 1 of 2 .*not complete/,
  );

  // The same claim in a message.
  const jobs = many(s, 2, gpu),
    fleet = (state, busy) => [...up, runner("gpu-box", gpu, state, busy)],
    play = async (n, runners) => {
      for (let i = 0; i < n; i++) {
        s.skip(MIN);
        await s.send.acme(runners, jobs, turn);
      }
    };
  await play(1, fleet("online"));
  await play(6, fleet("offline"));
  await play(4, fleet("online", true));
  assert.match(last(s).title, /gpu-box is back/);
  assert.match(last(s).text, /Nothing to do for this one\. Relay tells you/);
  assert.doesNotMatch(last(s).text, /Nothing else looks broken/);
});

test("the queue’s headline says how much was checked, in both views", () => {
  const now = Date.now(),
    say = (fresh, total, more = {}) =>
      diagnose(
        {
          runners: [runner("tower", linux)],
          queued: [],
          running: [],
          events: { arrivals: 0, starts: 0, cancellations: 0 },
          coverage: fresh,
          total,
          ...more,
        },
        now,
      ).verdict;
  assert.equal(say(200, 200), "Keeping up.");
  assert.equal(say(125, 200), "125 of 200 repositories checked.");
  const line = {
    runners: [runner("tower", linux, "online", true)],
    queued: [job("acme/app", "Build", linux, now - MIN)],
  };
  assert.equal(say(200, 200, line), "Runners busy, not falling behind.");
  assert.equal(
    say(125, 200, line),
    "None seen falling behind. 125 of 200 repositories checked.",
  );
  // What was seen to be wrong is said whatever else was not read.
  line.queued[0].created = now - 40 * MIN;
  assert.equal(say(125, 200, line), "Not keeping up.");
  assert.equal(
    say(125, 200, { runners: [runner("tower", linux, "offline")] }),
    "No runner is online.",
  );
});

test("a runner kept idle on purpose is described in one way, and can be let off work it used to do", async () => {
  const s = await scene("Kept", "acme"),
    fleet = (tower = true, vault = false) => [
      runner("tower", linux, "online", tower),
      runner("vault", linux, "online", vault),
    ],
    old = ran("acme/release", "Ship", linux, "vault", s.now(), MIN, MIN);
  await s.play(4, "acme", fleet(false), [old]);
  await s.user.post("/runners/idle", {
    key: JSON.stringify(["acme", "", "vault"]),
    on: "1",
  });
  const j = job("acme/release", "Ship", linux, s.now());
  await s.play(17, "acme", fleet(), [j]);
  assert.deepEqual(s.said(), [
    "opened: vault is idle but has not taken this job",
  ]);
  const m = last(s).text;
  assert.match(m, /tower can still take it when free/);
  assert.match(
    m,
    /You keep vault for certain jobs, and it has run work from acme\/release before\./,
  );
  assert.doesNotMatch(m, /nothing else can run this one/);
  assert.doesNotMatch(m, /meant to stay idle/);
  assert.match(
    m,
    /If vault is no longer meant to run work from acme\/release, say so on this alert’s page/,
  );
  const [{ id }] = s.open(),
    p = await page(s);
  assert.match(p, /Does vault still run work from acme\/release\?/);
  assert.doesNotMatch(p, /Is vault meant to stay idle/);
  // Saving the settings form while the job waits must not change what it is kept for.
  await s.user.post("/runners", {
    idle: "1",
    k0: JSON.stringify(["acme", "", "vault"]),
    m0: "",
    i0: "1",
  });
  assert.match(s.open()[0].title, /vault is idle/);
  await s.user.post("/alerts/" + id + "/idle", { again: "1" });
  await s.play(1, "acme", fleet(), [j]);
  assert.match(s.open()[0].title, /1 job waiting over 15 minutes/);
  assert.equal(
    (await s.user.json("/history?days=7")).changes[0].title,
    "vault no longer runs work from acme/release",
  );
  // It is still the answer if nothing else can run the job.
  finish(start(j, "tower", s.now()), s.now());
  await s.play(3, "acme", fleet(false), [j]);
  const k = job("acme/release", "Ship", linux, s.now());
  await s.play(5, "acme", [runner("vault", linux), runner("mini", mac)], [k]);
  assert.match(last(s).text, /for certain jobs, but nothing else can run this/);
});

test("the collector names each run, an older one still works, and what is known is not lost", async () => {
  const hub = await fakeGitHub({ owner: "acme", token: "t" });
  keep(hub.close);
  hub.runner("tower", linux, "busy");
  const at = Date.now();
  for (const [number, branch] of [
    [481, "main"],
    [482, "fix/login"],
  ]) {
    const j = hub.job("app", "test (20)", linux, { created: at - 5 * MIN });
    Object.assign(j.run, { number, branch, workflow: "CI" });
  }
  const round = await cycle(github(hub.url, "t"), blank(), {
    kind: "org",
    owner: "acme",
    repos: [],
  });
  assert.equal(round.coverage.fresh, 1);
  const state = blank();
  await cycle(github(hub.url, "t"), state, {
    kind: "org",
    owner: "acme",
    repos: [],
  });
  const sent = Object.values(state.jobs);
  assert.deepEqual(sent.map((j) => [j.number, j.workflow, j.branch]).sort(), [
    [481, "CI", "main"],
    [482, "CI", "fix/login"],
  ]);
  const s = await scene("Twins", "acme"),
    busy = [runner("tower", linux, "online", true)];
  // Names are only kept from a collector that was told to send them.
  const send = async (jobs, more = {}) => {
    s.skip(MIN);
    return s.send.acme(busy, jobs, more);
  };
  await send(sent, { names: ["workflow", "branch"] });
  const seen = async () =>
    (await s.user.json("/fleet")).queued
      .map((j) => [j.number, j.workflow, j.branch])
      .sort();
  assert.equal((await seen()).length, 2);
  // An older collector, or a round that did not see the run, does not say. What was known stays.
  const plain = sent.map(({ number, workflow, branch, ...j }) => j);
  await s.play(1, "acme", busy, plain);
  assert.deepEqual(await seen(), [
    [481, "CI", "main"],
    [482, "CI", "fix/login"],
  ]);
  assert.equal(
    (
      await send([{ ...sent[0], branch: "x".repeat(300) }], {
        names: ["branch"],
      })
    ).status,
    400,
  );
  const out = await s.user.json("/export");
  assert.equal(
    out.jobs.find((j) => j.id === sent[0].id).branch,
    sent[0].branch,
  );
  cancel(sent[0], s.now());
});
