// Each line speaks for itself, a job that gives up is no start, names are sent only by choice, and news arrives.
import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { diagnose } from "../lib/diagnosis.js";
import { snapshot } from "../collector/model.mjs";
import { linux } from "./fake-github.mjs";
import {
  api,
  cancel,
  closeAll,
  heard,
  job,
  local,
  ran,
  runner,
  scene,
  start,
} from "./saas-kit.mjs";

const MIN = 60000,
  HOUR = 60 * MIN,
  DAY = 24 * HOUR,
  gpu = [...linux, "gpu"],
  mac = ["self-hosted", "macOS", "ARM64"],
  both = ["workflow", "branch"];
afterEach(closeAll);
after(closeAll);
const finish = (j, at) =>
    Object.assign(j, { status: "completed", result: "success", end: at }),
  busy = (name, labels = linux) => runner(name, labels, "online", true),
  text = (r) =>
    r.text.replace(/<head[^]*?<\/head>|<[^>]+>/g, " ").replace(/\s+/g, " "),
  look = async (s) => {
    const d = await s.user.json("/fleet");
    return diagnose(d, d.observed, d.limit, d.stall);
  },
  line = (x, name) =>
    [...x.lines.values()].find((l) => l.key.endsWith(":" + name)),
  limits = (s) =>
    JSON.parse(s.relay.db.get("SELECT settings FROM workspaces").settings)
      .lines || {},
  news = (s, event) => heard(s.box, "/a").filter((x) => x.event === event);

// `every` minutes a push cancels the jobs of the one before it. `each` runs once a minute, after the reading.
async function pushes(s, minutes, every, running, n = 2, each = () => {}) {
  let wait = [],
    gone = [];
  for (let m = 0; m < minutes; m++) {
    if (m % every === 0) {
      gone = wait.filter((j) => !j.start).map((j) => cancel(j, s.now()));
      wait = Array.from({ length: n }, (_, i) =>
        job("acme/app", "Build " + i, linux, s.now()),
      );
    }
    await s.play(1, "acme", [busy("solo")], [...running, ...gone, ...wait]);
    await each(m + 1, wait);
  }
  return wait;
}

test("a quick line beside a growing one is not called growing, and the headline counts only the slow one", async () => {
  const s = await scene("Beside", "acme"),
    fleet = [busy("tower"), busy("gpu-box", gpu)],
    hung = start(job("acme/ml", "Hung", gpu, s.now()), "gpu-box", s.now()),
    jobs = [hung],
    plain = [1, 2].map((n) => job("acme/app", "Quick " + n, linux, s.now()));
  jobs.push(...plain);
  let on;
  for (let m = 0; m < 24; m++) {
    if (m % 2 === 0) {
      if (on) finish(on, s.now());
      on = start(plain.shift(), "tower", s.now());
      plain.push(job("acme/app", "Quick", linux, s.now()));
      jobs.push(plain.at(-1));
    }
    if (m % 4 === 0) jobs.push(job("acme/ml", "Train", gpu, s.now()));
    await s.play(1, "acme", fleet, jobs);
    const x = await look(s);
    assert.ok(["new", "moving"].includes(line(x, "linux + x64").state));
    assert.equal(line(x, "linux + x64").behind, false);
  }
  const x = await look(s);
  assert.equal(line(x, "gpu + linux + x64").state, "still");
  assert.equal(x.verdict, "6 of 8 are falling behind.");
  // Its own jobs still count: when more join than start, it does grow.
  for (let m = 0; m < 12; m++) {
    jobs.push(job("acme/app", "More", linux, s.now()));
    await s.play(1, "acme", fleet, jobs);
  }
  assert.ok(line(await look(s), "linux + x64").behind);
});

test("pushes that cancel each other look like one long wait, and are reported at the limit", async () => {
  for (const [every, n] of [
    [5, 2],
    [8, 1],
    [14, 2],
    [20, 3],
  ]) {
    const s = await scene("Pushes " + every, "acme"),
      hung = start(job("acme/app", "Hung", linux, s.now()), "solo", s.now());
    let stood = 0,
      first = 0;
    await pushes(s, 70, every, [hung], n, async (m) => {
      const x = await look(s),
        l = line(x, "linux + x64");
      assert.ok(l.stood >= stood, "the wait never gets shorter");
      stood = l.stood;
      if (m > 11) assert.doesNotMatch(x.verdict, /not falling behind/);
      if (m > 16) assert.equal(x.verdict, "Not keeping up.");
      if (m > 4)
        assert.match(
          x.pace,
          new RegExp(
            "^Nothing started for " +
              (m < 60 ? m + "m" : "1h " + (m - 60) + "m") +
              "\\.$",
          ),
        );
      if (!first && s.said().length) first = m;
    });
    assert.ok(
      first >= 15 && first <= 17,
      every + ": first message at " + first,
    );
    // An hour is worth another word. A push every few minutes is not.
    assert.deepEqual(
      heard(s.box, "/a")
        .filter((x) => x.incident)
        .map((x) => x.event),
      ["opened", "worse"],
    );
    const [opened, worse] = heard(s.box, "/a").filter((x) => x.incident);
    if (every < 15) {
      assert.equal(opened.title, "Nothing has started for over 15 minutes");
      assert.match(
        opened.text,
        /^Nothing in this line has started for 1[56]m\. \d+ earlier jobs? gave up while waiting\. Oldest now is Build 0, /,
      );
      assert.match(opened.text, /Check what solo is running\./);
    }
    assert.match(
      worse.title,
      /^Waiting longer: \d jobs? waiting for Linux and X64, none started for 1h 0m$/,
    );
  }
});

test("a stalled line ends when a job starts, not when one more push gives up, and is never learned as normal", async () => {
  const s = await scene("Stall Ends", "acme"),
    hung = start(job("acme/app", "Hung", linux, s.now()), "solo", s.now());
  const wait = await pushes(s, 32, 5, [hung]);
  const [i] = s.open();
  assert.equal(s.open().length, 1);
  // Nobody waits for a few minutes, and then the next push comes.
  wait.forEach((j) => cancel(j, s.now()));
  await s.play(3, "acme", [busy("solo")], [hung, ...wait]);
  const next = [1, 2].map((n) => job("acme/app", "Next " + n, linux, s.now()));
  await s.play(3, "acme", [busy("solo")], [hung, ...wait, ...next]);
  assert.equal(s.open()[0].id, i.id, "the same alert");
  assert.equal(news(s, "resolved").length, 0);
  assert.equal(line(await look(s), "linux + x64").overdue, true);
  // The runner takes one of them. The other one is only in line now.
  finish(hung, s.now());
  start(next[0], "solo", s.now());
  await s.play(3, "acme", [busy("solo")], [hung, ...next]);
  assert.equal(news(s, "resolved").length, 0, "one of its jobs still waits");
  assert.ok(s.open()[0].clearing);
  finish(next[0], s.now());
  start(next[1], "solo", s.now());
  await s.play(1, "acme", [busy("solo")], [hung, ...next]);
  assert.equal(s.open().length, 0);
  assert.match(
    news(s, "resolved")[0].title,
    /^Recovered: Jobs for Linux and X64 are starting in good time again$/,
  );
  assert.equal(
    JSON.parse(s.last().subject).calm,
    false,
    "and no step towards a longer limit",
  );
});

test("a line that starts jobs between cancelled pushes is healthy, and so is one behind a job with a usual time", async () => {
  // Eight-minute jobs on one runner. Pushes every five minutes cancel whatever still waits.
  const s = await scene("Busy Pushes", "acme");
  let on = null,
    wait = [],
    left = [];
  for (let m = 0; m < 90; m++) {
    if (m % 5 === 0) {
      left.push(...wait.map((j) => cancel(j, s.now())));
      wait = [job("acme/app", "Build", linux, s.now())];
    }
    if (on && s.now() - on.start >= 8 * MIN)
      on = void left.push(finish(on, s.now()));
    if (!on && wait.length) on = start(wait.shift(), "solo", s.now());
    await s.play(
      1,
      "acme",
      [runner("solo", linux, "online", !!on)],
      [...left.slice(-8), ...(on ? [on] : []), ...wait],
    );
    assert.equal((await look(s)).behind, false, "minute " + m);
  }
  assert.deepEqual(s.said(), []);

  // A 25-minute job is longer than the limit, but it always takes that long.
  const t = await scene("Known Long", "acme"),
    past = Array.from({ length: 25 }, (_, i) =>
      ran(
        "acme/app",
        "Suite",
        linux,
        "solo",
        t.now() - (i + 2) * HOUR,
        0,
        25 * MIN,
      ),
    );
  await t.play(1, "acme", [runner("solo", linux)], past);
  const suite = start(
    job("acme/app", "Suite", linux, t.now()),
    "solo",
    t.now(),
  );
  await pushes(t, 23, 5, [suite], 1);
  assert.equal((await look(t)).verdict, "Runners busy.");
  assert.deepEqual(t.said(), []);
  // Once it is past that, it is an alarm like any other.
  await pushes(t, 10, 5, [suite], 1);
  assert.equal((await look(t)).verdict, "Not keeping up.");
  assert.equal(t.said().length, 1);
});

test("the private view does not call cancelled pushes progress either, and says what holds the runner", () => {
  const t0 = Date.UTC(2026, 11, 30),
    long = (m) => (m < 60 ? m + "m" : "1h " + (m - 60) + "m"),
    hung = start(job("app", "Hung", linux, t0), "solo", t0),
    jobs = [hung],
    samples = [];
  let wait = [];
  for (let m = 0; m <= 90; m++) {
    const now = t0 + m * MIN;
    if (m % 6 === 0) {
      wait.forEach((j) => cancel(j, now));
      wait = [1, 2].map((n) => job("app", "P" + n, linux, now));
      jobs.push(...wait);
    }
    samples.push([now, 2, 1, 1, [["solo", true]]]);
    const x = diagnose(
      snapshot(
        {
          jobs: jobs.map((j) => ({ ...j, seen: now })),
          checked: { app: now },
          repos: ["app"],
          samples,
        },
        [busy("solo")],
        now,
      ),
      now,
      45 * MIN,
    );
    const [l] = x.lines.values();
    // It is not told who waited before or what for, so it passes no judgement and says what became of nobody. That the
    // runner has been on one job all along is certain, and is what somebody has to look at.
    if (m > 45) {
      assert.equal(x.verdict, "Runners busy.", "minute " + m);
      assert.ok(
        x.pace.endsWith("solo has been on Hung for " + long(m) + "."),
        x.pace,
      );
    }
    assert.equal(l.note, "");
  }
});

test("a runner that takes nothing is found although each push is cancelled, and one that was free without work is not blamed", async () => {
  const s = await scene("Deaf", "acme"),
    idle = [runner("solo", linux)];
  await s.play(10, "acme", idle);
  let wait = [],
    gone = [];
  for (let m = 0; m < 8; m++) {
    if (m % 2 === 0) {
      gone = wait.map((j) => cancel(j, s.now()));
      wait = [job("acme/app", "Build", linux, s.now())];
    }
    await s.play(1, "acme", idle, [...gone, ...wait]);
  }
  assert.equal(s.said().length, 1);
  assert.match(s.said()[0], /^opened: solo is idle but has not taken/);

  // A job cancelled within seconds, a quiet spell, and a new job. The runner was free because there was no work.
  const t = await scene("Quiet", "acme"),
    old = cancel(job("acme/app", "Oops", linux, t.now()), t.now() + 5000);
  await t.play(4, "acme", idle, [old]);
  const fresh = job("acme/app", "Build", linux, t.now());
  await t.play(1, "acme", idle, [old, fresh]);
  assert.equal((await look(t)).causes.get(fresh.id).kind, "ready");
  assert.equal((await look(t)).verdict, "A runner is free.");
});

test("runners that are created for each job are missed although pushes cancel each other", async () => {
  const s = await scene("Pods", "acme"),
    pod = (name) => ({ ...busy(name), ephemeral: true });
  for (let k = 0; k < 3; k++) {
    const j = job("acme/app", "Build", linux, s.now());
    await s.play(1, "acme", [], [j]);
    start(j, "pod-" + k, s.now());
    await s.play(3, "acme", [pod("pod-" + k)], [j]);
    finish(j, s.now());
    await s.play(2, "acme", [], [j]);
  }
  let wait = [],
    gone = [];
  for (let m = 0; m < 20; m++) {
    if (m % 4 === 0) {
      gone = wait.map((j) => cancel(j, s.now()));
      wait = [job("acme/app", "Build", linux, s.now())];
    }
    await s.play(1, "acme", [], [...gone, ...wait]);
  }
  assert.ok(
    s.said().some((x) => /^opened: No runner with .* has started/.test(x)),
  );
});

test("an ordinary push on a healthy runner with a known usual time is no alarm before its first job ends", async () => {
  const s = await scene("Matrix", "acme");
  await s.user.post("/rules", {
    longWait: "45",
    stall: "120",
    silence: "10",
    offline: "all",
  });
  const names = ["A", "B", "C", "D"],
    past = names.flatMap((n) =>
      Array.from({ length: 22 }, (_, i) =>
        ran(
          "acme/app",
          n,
          linux,
          "solo",
          s.now() - (i + 2) * HOUR,
          0,
          14 * MIN,
        ),
      ),
    );
  await s.play(1, "acme", [runner("solo", linux)], past);
  const jobs = names.map((n) => job("acme/app", n, linux, s.now()));
  for (const j of jobs) {
    start(j, "solo", s.now());
    for (let m = 1; m < 14; m++) {
      await s.play(1, "acme", [busy("solo")], jobs);
      const x = await look(s);
      assert.equal(x.behind, false, j.name + " minute " + m + ": " + x.verdict);
      // Nothing started for over ten minutes is said as it is, without a promise.
      if (m > 10 && j !== jobs.at(-1)) assert.equal(x.verdict, "Runners busy.");
    }
    await s.play(1, "acme", [busy("solo")], jobs);
    finish(j, s.now());
  }
  assert.deepEqual(s.said(), []);
  // The same push behind a job that has run past its usual time is an alarm.
  const late = names.map((n) => job("acme/app", n, linux, s.now()));
  start(late[0], "solo", s.now());
  await s.play(16, "acme", [busy("solo")], late);
  assert.equal((await look(s)).verdict, "Not keeping up.");
});

test("jobs that one reading leaves out do not make a wait look shorter, and are not claimed as certain", async () => {
  const s = await scene("Partial", "acme"),
    fleet = [busy("solo"), busy("two")],
    old = job("acme/slow", "Old", linux, s.now()),
    some = (jobs) =>
      s.send.acme(fleet, jobs, {
        coverage: { fresh: 1, total: 2, errors: 1, pending: 0, backfill: 0 },
      });
  await s.play(12, "acme", fleet, [old]);
  const young = job("acme/app", "Young", linux, s.now());
  for (let m = 0; m < 5; m++) {
    s.skip(MIN);
    await some([young]);
  }
  const l = line(await look(s), "linux + x64");
  assert.equal(l.jobs.length, 1, "only one is in this reading");
  assert.match(l.text, /^No start seen for 17m$/);
  // The old one may have started where nobody looks. That is shown, and nobody is woken for it.
  assert.equal(l.overdue, false);
  assert.deepEqual(s.said(), []);
  // A household that has only just been connected knows of nothing before that.
  const t = await scene("Fresh", "acme"),
    first = job("acme/app", "First", linux, t.now() - 3 * MIN);
  await t.play(1, "acme", [busy("solo")], [first]);
  const x = await look(t);
  assert.equal(line(x, "linux + x64").text, "No start seen for 4m");
  assert.equal(x.behind, false);
});

test("a busy neighbour cannot push a line’s last start out of sight", async () => {
  const t = await local(),
    a = await t.house("Neighbour", "acme"),
    fleet = [busy("solo"), busy("mini", mac)],
    t0 = t.now(),
    first = finish(
      start(job("acme/app", "A", linux, t0 - 60 * MIN), "solo", t0 - 50 * MIN),
      t0 - 12 * MIN,
    ),
    now = start(
      job("acme/app", "B", linux, t0 - 58 * MIN),
      "solo",
      t0 - 11 * MIN,
    ),
    waits = [57, 56].map((m) => job("acme/app", "W" + m, linux, t0 - m * MIN)),
    short = Array.from({ length: 260 }, (_, i) =>
      finish(
        start(
          job("acme/app", "Lint " + i, mac, t0 - 9 * MIN),
          "mini",
          t0 - 8 * MIN,
        ),
        t0 - MIN,
      ),
    );
  await a.send.acme(fleet, [first, now, ...waits, ...short]);
  const d = await a.user.json("/fleet"),
    l = line(diagnose(d, d.observed, d.limit), "linux + x64");
  assert.ok(d.cut);
  assert.equal(Math.round(l.stood / MIN), 11);
});

test("two accounts with the same labels have alerts that can be told apart", async () => {
  const s = await scene("Accounts", "acme", "birch"),
    jobs = {
      acme: [1, 2].map((n) => job("acme/app", "A" + n, linux, s.now())),
      birch: [1, 2].map((n) => job("birch/web", "B" + n, linux, s.now())),
    };
  start(jobs.acme[0], "tower", s.now());
  start(jobs.birch[0], "shed", s.now());
  for (let m = 0; m < 17; m++) {
    await s.play(1, "acme", [busy("tower")], jobs.acme);
    await s.send.birch([busy("shed")], jobs.birch);
  }
  const titles = s
    .open()
    .map((i) => i.title)
    .sort();
  assert.deepEqual(titles, [
    "1 job for `Linux` and `X64` in acme waiting over 15 minutes",
    "1 job for `Linux` and `X64` in birch waiting over 15 minutes",
  ]);
  // Work in one account says nothing about the other.
  finish(jobs.acme[0], s.now());
  start(jobs.acme[1], "tower", s.now());
  await s.play(1, "acme", [busy("tower")], jobs.acme);
  await s.send.birch([busy("shed")], jobs.birch);
  const x = await look(s);
  assert.equal([...x.lines.keys()].join(), "birch:linux + x64");
  assert.match(x.pace, /^Nothing started for 1[78]m\.$/);
  assert.equal(s.open().length, 1);
});

test("news of a learned limit is sent again until it arrives, on each route, and not after it stopped being true", async () => {
  const solo = (on = true) => [runner("solo", linux, "online", on)],
    burst = async (s, during) => {
      const jobs = [1, 2, 3].map((n) =>
        job("acme/app", "S" + n, linux, s.now()),
      );
      for (const [i, j] of jobs.entries()) {
        start(j, "solo", s.now());
        await s.play(9, "acme", solo(), jobs, 3);
        during?.(i);
        finish(j, s.now());
      }
      await s.play(3, "acme", solo(false), jobs);
    },
    // Three ordinary bursts on three days. The route dies during the last one, until every try has failed.
    dead = async (name) => {
      const s = await scene(name, "acme");
      await s.play(2, "acme", solo(false));
      const began = s.now();
      for (let d = 0; d < 3; d++) {
        s.skip(began + d * DAY - s.now() + MIN);
        await burst(s, (i) => d === 2 && i === 1 && (s.box.answer = 500));
      }
      assert.equal(Object.values(limits(s))[0].minutes, 25);
      for (let i = 0; i < 40; i++) {
        s.skip(15 * MIN);
        await s.play(1, "acme", solo(false));
      }
      s.box.answer = 200;
      s.box.got.length = 0;
      return s;
    },
    hours = async (s, n) => {
      for (let i = 0; i < n; i++) {
        s.skip(59 * MIN);
        await s.play(1, "acme", solo(false));
      }
    };
  const s = await dead("Dead Route");
  await hours(s, 30);
  const [got, ...more] = news(s, "learned");
  assert.equal(more.length, 0);
  assert.equal(
    got.title,
    "Relay now treats waits of up to 25 minutes as normal for Linux and X64",
  );
  assert.equal(got.incident.event, "learned");
  assert.match(got.incident.url, /\/alerts\/[\w-]+$/);
  assert.equal(Object.values(limits(s))[0].tell, undefined);
  await hours(s, 60);
  assert.equal(news(s, "learned").length, 1, "once is enough");

  // Somebody repairs the route and sends a test. There is no need to wait for a day then.
  const t = await dead("Works Again");
  await t.play(2, "acme", solo(false));
  assert.equal(news(t, "learned").length, 0);
  await t.user.post(
    "/channels/" + t.relay.db.get("SELECT id FROM channels").id + "/test",
  );
  await t.play(3, "acme", solo(false));
  assert.equal(news(t, "learned").length, 1);

  // Round 8 wrote such a message without keeping that it still had to arrive. It is not lost with the upgrade.
  const r = await dead("Upgraded"),
    db = r.relay.db,
    old = Object.fromEntries(
      Object.entries(limits(r)).map(([k, { tell, ...x }]) => [k, x]),
    );
  db.run(
    "UPDATE workspaces SET settings = json_set(settings, '$.lines', json(?))",
    JSON.stringify(old),
  );
  const sent = db.get(
    "SELECT * FROM deliveries WHERE event = 'resolved' ORDER BY rowid DESC",
  );
  db.run(
    "INSERT INTO deliveries (id, workspace, channel, incident, event, body, created, next) VALUES ('old', ?, ?, 'learned:x', 'learned', ?, ?, ?)",
    sent.workspace,
    sent.channel,
    JSON.stringify({
      event: "learned",
      title:
        "Relay now treats waits of up to 25 minutes as normal for Linux and X64",
      text: "",
      url: "",
    }),
    r.now(),
    r.now() + 5 * MIN,
  );
  await r.play(10, "acme", solo(false));
  assert.equal(news(r, "learned").length, 1);

  // The household set its own limit before the news got out.
  const u = await dead("Own Limit"),
    [[key]] = Object.entries(limits(u));
  await u.user.post("/lines", { l0: key, v0: "10" });
  await hours(u, 40);
  assert.equal(news(u, "learned").length, 0);
});

test("workflow and branch names are off unless ticked, dropped without a choice, and a changed box voids the old command", async () => {
  const s = await scene("Choice", "acme"),
    page = async () => text(await s.user.get("/connect")),
    box = async () =>
      / name="names"[^>]* checked/.test((await s.user.get("/connect")).text);
  assert.equal(await box(), false);
  await s.user.post("/connect", { owner: "birch" });
  assert.equal(await box(), false);
  const command = /--code (\S+) --names (\w+)/,
    [, off, word] = command.exec(await page());
  assert.equal(word, "off");
  const change = async (names) =>
      JSON.parse(
        (await s.user.post("/connect/names", names ? { names } : {})).text,
      ),
    on = await change("1");
  assert.match(on.command, /--names on$/);
  assert.equal(await box(), true);
  assert.match(await page(), /--names on/);
  const back = await change();
  assert.match(back.command, /--names off$/);
  // Only the command that agrees with the box still pairs.
  const pair = (code) =>
    api(s.base, "pair", { code, source: "birch", machine: "m" });
  for (const old of [off, command.exec(on.command)[1]])
    assert.equal((await pair(old)).status, 403);
  s.skip(1000);
  assert.equal((await pair(command.exec(back.command)[1])).status, 200);
  // The machine is paired. The box can no longer change what it sends, and the page says what can.
  const late = await change("1");
  assert.equal(late.command, null);
  assert.match(
    late.note,
    /already used that code.*relay-collector\.mjs names on/,
  );

  const j = {
      ...job("acme/app", "Build", linux, s.now()),
      number: 7,
      workflow: "Secret flow",
      branch: "launch/secret",
    },
    kept = async () =>
      ["/export", "/fleet"].map(async (p) =>
        /Secret flow|launch\/secret/.test((await s.user.get(p)).text),
      ),
    send = async (more) => {
      s.skip(MIN);
      assert.equal((await s.send.acme([busy("solo")], [j], more)).status, 200);
      return (await Promise.all(await kept())).some(Boolean);
    };
  assert.equal(await send({}), false, "an older collector made no choice");
  assert.equal(await send({ names: [] }), false, "and one that said no, no");
  await send({ names: ["workflow"] });
  assert.doesNotMatch((await s.user.get("/export")).text, /launch\/secret/);
  assert.equal(await send({ names: both }), true);
});

test("names from a disconnected machine can be cleared, for that account and that household only", async () => {
  const s = await scene("Leaver", "acme", "birch"),
    named = (source) => ({
      ...job(source + "/app", "Build", linux, s.now()),
      number: 7,
      workflow: "Flow",
      branch: source + "/secret",
    }),
    other = await s.house("Other", "other");
  s.skip(MIN);
  for (const [send, source] of [
    [s.send.acme, "acme"],
    [s.send.birch, "birch"],
    [other.send.other, "other"],
  ])
    await send([busy("solo")], [named(source)], { names: both });
  const id = s.relay.db.get(
    "SELECT id FROM collectors WHERE source = 'acme'",
  ).id;
  await s.user.post("/collectors/" + id + "/revoke");
  const page = async () => text(await s.user.get("/settings"));
  assert.match(
    await page(),
    /Stored workflow and branch names acme On 1 job\. Its collector is disconnected\..*birch On 1 job\. Its collector still sends them/,
  );
  await s.user.post("/names/clear", { source: "other" });
  assert.match(await page(), /There were no names left to clear/);
  await s.user.post("/names/clear", { source: "acme" });
  assert.match(
    await page(),
    /Cleared the workflow and branch names of 1 job from acme/,
  );
  const out = await s.user.json("/export"),
    of = (repo) => out.jobs.find((j) => j.repo === repo);
  assert.deepEqual(
    [of("acme/app").branch, of("acme/app").workflow, of("acme/app").number],
    ["", "", 7],
  );
  assert.equal(of("birch/app").branch, "birch/secret");
  assert.match((await other.user.get("/export")).text, /other\/secret/);
  // It takes a form of this household, not only an address.
  const r = await fetch(s.base + "/names/clear", {
    method: "POST",
    redirect: "manual",
    headers: { cookie: s.user.cookie(), origin: s.base },
    body: new URLSearchParams({ source: "birch" }),
  });
  assert.equal(r.status, 403);
  assert.match((await s.user.get("/export")).text, /birch\/secret/);
});

test("the README names every event that a webhook can get", () => {
  const read = (name) =>
      readFileSync(new URL("../" + name, import.meta.url), "utf8"),
    source = ["incidents", "messages", "notify", "notices", "server", "history"]
      .map((n) => read("saas/" + n + ".mjs"))
      .join("\n"),
    events = [
      ...new Set(
        [...source.matchAll(/\bevent: "([a-z]+)"/g)]
          .map((m) => m[1])
          .concat(
            // What `part` can say about an alert.
            "opened changed worse reminder ended eased resolved".split(" "),
          ),
      ),
    ],
    readme = read("README.md");
  assert.ok(events.includes("learned") && events.includes("plan"));
  for (const e of events) assert.ok(readme.includes("`" + e + "`"), e);
});
