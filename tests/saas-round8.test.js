// Whether each waiting line moves, news that is still true when it arrives, and names that leave a machine only by choice.
import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { diagnose, lineKey } from "../lib/diagnosis.js";
import { snapshot } from "../collector/model.mjs";
import {
  blank,
  chosen,
  cycle,
  github,
  payload,
} from "../saas/collector/relay-collector.mjs";
import { fakeGitHub, linux } from "./fake-github.mjs";
import {
  browser,
  cancel,
  closeAll,
  heard,
  hours,
  job,
  keep,
  local,
  machine,
  password,
  runner,
  scene,
  scratch,
  start,
} from "./saas-kit.mjs";

const MIN = 60000,
  HOUR = 60 * MIN,
  DAY = 24 * HOUR,
  gpu = [...linux, "gpu"],
  mac = ["self-hosted", "macOS", "ARM64"];
afterEach(closeAll);
after(closeAll);
const last = (s) => heard(s.box, "/a").at(-1);
const finish = (j, at) =>
  Object.assign(j, { status: "completed", result: "success", end: at });
const text = (r) =>
  r.text.replace(/<head[^]*?<\/head>|<[^>]+>/g, " ").replace(/\s+/g, " ");
const look = async (s) => {
  const d = await s.user.json("/fleet");
  return diagnose(d, d.observed, d.limit, d.stall);
};
const lines = (s) =>
  JSON.parse(s.relay.db.get("SELECT settings FROM workspaces").settings)
    .lines || {};
const solo = (busy = true) => [runner("solo", linux, "online", busy)];
// What the private view shows for the same jobs. Its collector sends no list of starts.
const own = (jobs, runners, now, limit) =>
  diagnose(
    snapshot(
      {
        jobs: jobs.map((j) => ({ ...j, seen: now })),
        checked: { "acme/app": now },
        repos: ["acme/app"],
        samples: [],
      },
      runners,
      now,
    ),
    now,
    limit,
  );
// `n` jobs of nine minutes, one after another. The last one waits for 18.
async function burst(s, n = 3, during) {
  const jobs = Array.from({ length: n }, (_, i) =>
    job("acme/app", "Shard " + i, linux, s.now()),
  );
  for (const j of jobs) {
    start(j, "solo", s.now());
    await s.play(9, "acme", solo(), jobs, 3);
    await during?.();
    finish(j, s.now());
  }
  await s.play(3, "acme", solo(false), jobs);
}
const nextDay = async (s, began, day) => {
  s.skip(began + day * DAY - s.now());
  await s.play(1, "acme", solo(false));
};

test("while nothing starts the headline never gets calmer, in either view and at any limit", async () => {
  for (const limit of [15, 45]) {
    const s = await scene("Aging " + limit, "acme");
    await s.play(3, "acme", solo(false));
    await s.user.post("/rules", {
      longWait: String(limit),
      stall: "120",
      silence: "10",
      offline: "all",
    });
    const jobs = Array.from({ length: 5 }, (_, i) =>
      job("acme/app", "Job " + i, linux, s.now()),
    );
    start(jobs[0], "solo", s.now());
    for (let m = 1; m <= limit + 5; m++) {
      await s.play(1, "acme", solo(), jobs);
      const views = [await look(s), own(jobs, solo(), s.now(), limit * MIN)];
      for (const x of views) {
        if (m < 3) continue;
        // Four jobs behind one runner outlast the limit at this pace, sooner if it is short. Before that it is no alarm,
        // and no promise either.
        const by = limit === 45 ? 11 : 4;
        assert.ok(
          x.verdict === "Not keeping up." ||
            (m <= by && x.verdict === "Runners busy."),
          limit + ", minute " + m + ": " + x.verdict,
        );
        if (m > 3)
          assert.match(
            x.pace,
            new RegExp("^Nothing started for (" + m + "|" + (m - 1) + ")m\\.$"),
          );
      }
    }
    // One start is real progress, and it is said as that.
    finish(jobs[0], s.now());
    start(jobs[1], "solo", s.now());
    await s.play(1, "acme", solo(), jobs);
    const x = await look(s);
    assert.equal(x.pace, "Last start 1m ago.");
    assert.equal([...x.lines.values()][0].state, "moving");
  }
});

test("a single job behind a long one is not an alarm, and is not called fine either", () => {
  const now = Date.now(),
    say = (m) => {
      const jobs = [
        start(
          job("acme/app", "Long", linux, now - m * MIN),
          "solo",
          now - m * MIN,
        ),
        job("acme/app", "Next", linux, now - m * MIN),
      ];
      return own(jobs, solo(), now, 45 * MIN);
    };
  assert.equal(say(2).verdict, "Runners busy, not falling behind.");
  assert.equal(say(8).verdict, "Runners busy, not falling behind.");
  assert.equal(say(8).pace, "Nothing started for 8m.");
  assert.equal(say(20).verdict, "Runners busy.");
  assert.equal(say(20).behind, false);
  assert.equal(say(46).verdict, "Not keeping up.");
});

test("each line has its own state: moving, growing, still, not seen and stuck are different things", () => {
  const now = Date.now(),
    at = (m) => now - m * MIN,
    busy = (name, labels) => runner(name, labels, "online", true),
    ran = (name, labels, on, created, from, to) =>
      finish(
        start(job("acme/app", name, labels, at(created)), on, at(from)),
        at(to),
      ),
    run = (name, labels, on, created, from) =>
      start(job("acme/app", name, labels, at(created)), on, at(from)),
    wait = (name, labels, created) =>
      job("acme/app", name, labels, at(created));
  const arm = ["self-hosted", "Linux", "ARM64"],
    win = ["self-hosted", "Windows"],
    fleet = [
      busy("tower", linux),
      busy("mini", mac),
      busy("pi", arm),
      busy("pc", win),
    ],
    jobs = [
      // Two were ahead of these two, and both have started since. As many wait as before.
      ran("a", linux, "tower", 14, 9, 4),
      run("b", linux, "tower", 13, 4),
      wait("c", linux, 12),
      wait("d", linux, 5),
      // One started and five more came.
      run("e", mac, "mini", 14, 6),
      ...[13, 9, 8, 7, 5].map((m) => wait("f" + m, mac, m)),
      // On the same job since before these came.
      run("g", arm, "pi", 30, 29),
      wait("h", arm, 12),
      wait("i", arm, 12),
      // Relay does not see what this one is running.
      wait("j", win, 14),
      wait("k", win, 13),
      wait("l", [...linux, "cuda"], 6),
    ],
    x = own(jobs, fleet, now, 45 * MIN),
    states = Object.fromEntries(
      [...x.lines.values()].map((l) => [
        l.key.slice(1),
        [l.state, l.tone, l.text],
      ]),
    );
  assert.deepEqual(states, {
    "linux + x64": ["moving", "teal", "Moving, last start 4m ago"],
    "arm64 + macos": ["growing", "coral", "Growing, last start 6m ago"],
    "arm64 + linux": ["still", "coral", "Nothing started for 12m"],
    windows: ["still", "coral", "No start seen for 14m"],
    "cuda + linux + x64": ["blocked", "coral", "Can’t start"],
  });
  assert.equal(x.verdict, "1 can’t start, 9 are falling behind.");
  // With several lines the headline does not speak for one of them.
  assert.equal(x.pace, "");
  // Without the stuck one it still counts only the lines that are behind.
  assert.equal(
    own(jobs.slice(0, -1), fleet, now, 45 * MIN).verdict,
    "9 of 11 are falling behind.",
  );
  assert.equal(
    own(jobs.slice(0, 4), fleet, now, 45 * MIN).verdict,
    "Runners busy, not falling behind.",
  );
});

test("a start counts for a line only if it was ahead of it, and partial readings only say what was not seen", () => {
  const now = Date.now(),
    at = (m) => now - m * MIN,
    big = [runner("big", gpu, "online", true)],
    // Newer gpu jobs keep going first on the one machine that also serves the plain line.
    ran = finish(start(job("acme/app", "G1", gpu, at(9)), "big", at(8)), at(3)),
    runs = start(job("acme/app", "G2", gpu, at(5)), "big", at(3)),
    waits = [12, 11].map((m) => job("acme/app", "P" + m, linux, at(m)));
  let x = own([ran, runs, ...waits], big, now, 45 * MIN);
  assert.equal([...x.lines.values()][0].text, "Nothing started for 12m");
  assert.equal(x.verdict, "Not keeping up.");
  // The same if they had been ahead of it: then the line does move.
  ran.created = runs.created = at(20);
  x = own([ran, runs, ...waits], big, now, 45 * MIN);
  assert.equal([...x.lines.values()][0].text, "Older jobs go first, 3m ago");
  assert.equal(x.verdict, "Runners busy, not falling behind.");
  // One runner whose job started before all of this cannot have started another, whatever else was not read.
  const d = {
    ...snapshot(
      {
        jobs: [
          start(job("acme/app", "Long", linux, at(30)), "solo", at(29)),
          ...waits,
        ].map((j) => ({ ...j, seen: now })),
        checked: { "acme/app": now },
        repos: ["acme/app"],
        samples: [],
      },
      solo(),
      now,
    ),
    incomplete: true,
  };
  assert.equal(diagnose(d, now, 45 * MIN).pace, "Nothing started for 12m.");
  d.runners = [...solo(), runner("two", linux, "online", true)];
  assert.equal(diagnose(d, now, 45 * MIN).pace, "No start seen for 12m.");
  // And a cut-off list of finished jobs says nothing about what came before it.
  d.incomplete = false;
  d.runners = solo();
  d.running[0].start = at(5);
  d.running[0].labels = mac;
  d.running[0].created = at(6);
  assert.equal(diagnose(d, now, 45 * MIN).pace, "Nothing started for 12m.");
  d.recent = Array.from({ length: 60 }, () =>
    finish(start(job("acme/app", "M", mac, at(4)), "mini", at(3)), at(2)),
  );
  assert.equal(diagnose(d, now, 45 * MIN).pace, "No start seen for 12m.");
});

test("a job still within its usual time does not stop a line that has moved", () => {
  const now = Date.now(),
    at = (m) => now - m * MIN,
    view = (p95) => {
      const d = snapshot(
        {
          jobs: [
            start(job("acme/app", "Long", linux, at(40)), "solo", at(14)),
            job("acme/app", "A", linux, at(20)),
          ].map((j) => ({ ...j, seen: now })),
          checked: { "acme/app": now },
          repos: ["acme/app"],
          samples: [],
        },
        solo(),
        now,
      );
      d.running[0].p95 = p95;
      return [...diagnose(d, now, 45 * MIN).lines.values()][0];
    };
  assert.equal(view(20 * MIN).text, "Moving slowly, last start 14m ago");
  assert.equal(view(12 * MIN).text, "Nothing started for 14m");
  assert.equal(view(null).text, "Nothing started for 14m");
});

test("the household feed knows more starts than its list of finished jobs, and only its own", async () => {
  const t = await local(),
    a = await t.house("Busy House", "acme"),
    b = await t.house("Quiet House", "birch"),
    pool = (busy) => [
      runner("solo", linux, "online", true),
      runner("mini", mac, "online", busy),
    ];
  const first = job("acme/app", "Slow", linux, t.now()),
    waits = [1, 2].map((n) => job("acme/app", "W" + n, linux, t.now() + n));
  start(first, "solo", t.now());
  for (let m = 0; m < 4; m++) {
    t.skip(MIN);
    await a.send.acme(pool(true), [first, ...waits]);
  }
  finish(first, t.now());
  start(waits[0], "solo", t.now());
  const begun = t.now();
  // Then 70 short jobs on the other machine push that start out of the last 60.
  t.skip(5 * MIN);
  const short = Array.from({ length: 70 }, (_, i) =>
    finish(
      start(
        job("acme/app", "Lint " + i, mac, t.now() - 3 * MIN),
        "mini",
        t.now() - 2 * MIN,
      ),
      t.now() - MIN,
    ),
  );
  finish(waits[0], begun + MIN);
  await a.send.acme(pool(false), [first, ...waits, ...short]);
  await b.send.birch(
    [runner("birch-secret", linux, "online", true)],
    [job("birch/app", "Hidden", linux, t.now() - 5 * MIN)],
  );
  const d = await a.user.json("/fleet");
  assert.ok(!d.recent.some((j) => j.name === "W1"));
  assert.ok(d.begun.length > 60 && !d.cut);
  const x = diagnose(d, d.now, d.limit);
  assert.match([...x.lines.values()][0].text, /^Moving, last start 5m ago$/);
  assert.doesNotMatch(JSON.stringify(d), /birch/);
  const other = await b.user.json("/fleet");
  assert.doesNotMatch(JSON.stringify(other), /acme/);
  assert.deepEqual(other.begun, []);
});

test("an alert that nobody received stays back while it looks fixed, and its ending arrives instead", async () => {
  const s = await scene("Stale", "acme"),
    fleet = (state, busy = false) => [
      runner("tower", linux),
      runner("gpu-box", gpu, state, busy),
    ];
  await s.play(5, "acme", fleet("online"));
  // It went off once already today, so Relay takes an hour to believe in a recovery.
  const early = job("acme/ml", "Early", gpu, s.now());
  await s.play(15, "acme", fleet("offline"), [early]);
  start(early, "gpu-box", s.now());
  await s.play(6, "acme", fleet("online", true), [early]);
  finish(early, s.now());
  await s.play(60, "acme", fleet("online"), [early], 2);
  const n = s.said().length;
  s.box.answer = 503;
  const j = job("acme/ml", "Train", gpu, s.now());
  await s.play(15, "acme", fleet("offline"), [j]);
  start(j, "gpu-box", s.now());
  await s.play(12, "acme", fleet("online", true), [j]);
  const [alert] = s.open();
  assert.ok(alert.clearing, "it looks fixed");
  const page = async () => text(await s.user.get("/alerts/" + alert.id));
  assert.match(
    await page(),
    /the alert that was not delivered stays back\. Once Relay is sure, it says what you missed/,
  );
  assert.doesNotMatch(await page(), /tries again at/);
  const tried = s.box.got.length;
  // The collector stops and the route works again. Everything Relay knows says that this one is over.
  for (let m = 0; m < 9; m++) {
    s.skip(MIN);
    await s.relay.tick();
  }
  s.box.answer = 200;
  for (let m = 0; m < 40; m++) {
    s.skip(MIN);
    await s.relay.tick();
  }
  const after = () =>
    s.box.got
      .slice(tried)
      .map((x) => x.json())
      .map((x) => x.event + ": " + x.title);
  assert.deepEqual(after(), ["opened: No updates from closet"]);
  assert.match(
    await page(),
    /It looked fixed at the last reading, and there has been none since/,
  );
  // A restart changes nothing, because all of this is in the database.
  await s.play(1, "acme", fleet("online"), [finish(j, s.now())]);
  await s.play(70, "acme", fleet("online"), [j], 2);
  assert.deepEqual(after().slice(1).sort(), [
    "resolved: Recovered: closet is sending updates again",
    "resolved: Recovered: gpu-box is back online",
  ]);
  assert.match(
    heard(s.box, "/a").findLast((x) => /gpu-box/.test(x.title)).text,
    /you may have missed it: “gpu-box is offline and is the only match”/,
  );
  assert.equal(s.said().length > n, true);
});

test("an undelivered alert still goes out if it turns out not to be fixed, and speaks only for what is still wrong", async () => {
  const s = await scene("Pair", "acme"),
    fleet = (a, b) => [
      runner("tower", linux),
      runner("gpu-a", gpu, a),
      runner("ssd-b", [...linux, "ssd"], b),
    ],
    jobs = [
      job("acme/ml", "Train", gpu, 0),
      job("acme/ml", "Index", [...linux, "ssd"], 0),
    ];
  await s.play(5, "acme", fleet("online", "online"));
  for (const j of jobs) j.created = s.now();
  s.box.answer = 503;
  await s.play(8, "acme", fleet("offline", "offline"), jobs);
  assert.match(s.box.got.at(-1).json().title, /gpu-a and ssd-b are offline/);
  // One of them comes back and takes its job, just before the route works again.
  start(jobs[0], "gpu-a", s.now());
  await s.play(1, "acme", fleet("online", "offline"), jobs);
  const tried = s.box.got.length;
  s.box.answer = 200;
  for (let m = 0; m < 45; m++)
    await s.play(1, "acme", fleet("online", "offline"), jobs);
  const news = s.box.got.slice(tried).map((x) => x.json()),
    good = news.filter((x) => /ssd-b/.test(x.title) && x.event === "opened");
  assert.equal(good.length, 1);
  for (const x of news)
    if (x.event === "opened") assert.doesNotMatch(x.title + x.text, /gpu-a/);
  // What was missed about the other one is said once it is certain, and as over.
  assert.deepEqual(
    news.filter((x) => /gpu-a/.test(x.title)).map((x) => x.event),
    ["resolved"],
  );
  assert.match(
    news.find((x) => x.event === "resolved").text,
    /you may have missed it/,
  );

  // The other way round: it looked fixed for a minute and was not.
  const r = await scene("Not Fixed", "acme"),
    one = (state) => [runner("tower", linux), runner("gpu-a", gpu, state)],
    j = job("acme/ml", "Train", gpu, r.now());
  await r.play(5, "acme", one("online"));
  j.created = r.now();
  r.box.answer = 503;
  await r.play(6, "acme", one("offline"), [j]);
  start(j, "gpu-a", r.now());
  await r.play(1, "acme", one("online"), [j]);
  finish(j, r.now());
  const k = job("acme/ml", "Again", gpu, r.now()),
    before = r.box.got.length;
  await r.play(3, "acme", one("offline"), [j, k]);
  r.box.answer = 200;
  await r.play(45, "acme", one("offline"), [j, k]);
  assert.ok(
    r.box.got
      .slice(before)
      .some((x) => /gpu-a is offline/.test(x.json().title)),
  );
});

test("a learned limit is always announced once: in quiet hours, when muted, to every route, and across a restart", async () => {
  const s = await scene("Night Shift", "acme");
  await s.user.post("/channels", { kind: "json", url: s.box.url + "/b" });
  await s.play(2, "acme", solo(false));
  await hours(s, 5, 480, { hold: "all" });
  const began = s.now();
  for (let d = 0; d < 3; d++) {
    if (d) await nextDay(s, began, d);
    await burst(s);
  }
  assert.equal(Object.values(lines(s))[0].minutes, 25);
  assert.deepEqual(s.said(), [], "still held");
  const row = s.relay.db.get(
    "SELECT * FROM deliveries WHERE event = 'learned'",
  );
  assert.ok(
    row.held && row.next === row.held,
    "saved, and due when quiet hours end",
  );
  s.skip(9 * HOUR);
  await s.play(3, "acme", solo(false));
  for (const path of ["/a", "/b"]) {
    const got = heard(s.box, path).filter((x) => x.event === "learned");
    assert.equal(got.length, 1);
    assert.equal(
      got[0].title,
      "Relay now treats waits of up to 25 minutes as normal for Linux and X64",
    );
    assert.match(
      got[0].text,
      /gone over 15 minutes 3 times in a week.*in Settings, under Normal waits\./,
    );
    assert.match(got[0].url, /\/settings#normal$/);
  }
  await burst(s);
  assert.equal(
    heard(s.box, "/a").filter((x) => x.event === "learned").length,
    1,
  );

  const m = await scene("Muted Learner", "acme");
  await m.play(2, "acme", solo(false));
  const t0 = m.now();
  for (let d = 0; d < 3; d++) {
    if (d) await nextDay(m, t0, d);
    await burst(m, 3, async () => {
      for (const i of m.open()) await m.user.post("/alerts/" + i.id + "/mute");
    });
  }
  assert.equal(last(m).event, "learned");
  assert.match(last(m).text, /You had muted these alerts\./);

  // Where the usual message goes out, it says so itself and nothing is added.
  const o = await scene("Ordinary", "acme");
  await o.play(2, "acme", solo(false));
  const t1 = o.now();
  for (let d = 0; d < 3; d++) {
    if (d) await nextDay(o, t1, d);
    await burst(o);
  }
  assert.equal(
    heard(o.box, "/a").filter((x) => x.event === "learned").length,
    0,
  );
  assert.match(last(o).text, /treats up to 25 minutes as normal/);
});

test("a runner that hangs is reported on time, although the same line cleared by itself all day", async () => {
  const s = await scene("Hung", "acme");
  await s.play(2, "acme", solo(false));
  for (let k = 0; k < 3; k++) {
    await burst(s);
    s.skip(2 * HOUR);
    await s.play(1, "acme", solo(false));
  }
  const n = s.said().length,
    jobs = [1, 2, 3].map((k) => job("acme/app", "Late " + k, linux, s.now()));
  start(jobs[0], "solo", s.now());
  await s.play(14, "acme", solo(), jobs);
  assert.equal(s.said().length, n);
  await s.play(3, "acme", solo(), jobs);
  assert.deepEqual(s.said().slice(n), [
    "opened: 2 jobs waiting over 15 minutes",
  ]);
  assert.match(last(s).text, /Nothing in this line has started for 1[56]m\./);
});

test("one or two runners started by hand do not hide the machine that is off, and stand-ins do not wake anybody", async () => {
  const mini = runner("mini", mac),
    up = [runner("tower", linux), mini],
    off = [runner("tower", linux, "offline"), mini],
    box = (name) => ({
      ...runner(name, linux, "online", true),
      ephemeral: true,
    });
  for (const boxes of [1, 2]) {
    const s = await scene("By Hand " + boxes, "acme");
    await s.play(20, "acme", up, [], 4);
    await s.play(5, "acme", off);
    for (let k = 0; k < boxes; k++) {
      const j = job("acme/app", "Urgent " + k, linux, s.now());
      start(j, "box-" + k, s.now());
      await s.play(4, "acme", [...off, box("box-" + k)], [j]);
      finish(j, s.now());
      await s.play(3, "acme", off, [j]);
    }
    s.skip(DAY);
    await s.play(2, "acme", off);
    const n = s.said().length,
      j = job("acme/app", "Deploy", linux, s.now());
    await s.play(1, "acme", off, [j]);
    const x = (await look(s)).causes.get(j.id);
    assert.equal(x.title, "tower is offline and is the only match");
    assert.equal(x.command, "sudo ./svc.sh start");
    // Another box may be on its way, so the message leaves it five minutes.
    await s.play(3, "acme", off, [j]);
    assert.equal(s.said().length, n);
    await s.play(3, "acme", off, [j]);
    assert.deepEqual(s.said().slice(n), [
      "opened: tower is offline and is the only match",
    ]);
  }
});

test("an alert’s own page never sends the reader to “this alert’s page”, and has what it points to", async () => {
  const s = await scene("Shrunk", "acme");
  await s.play(70, "acme", [...solo(false), runner("two", linux)], [], 4);
  const jobs = [1, 2].map((n) => job("acme/app", "J" + n, linux, s.now()));
  start(jobs[0], "solo", s.now());
  await s.play(17, "acme", solo(), jobs);
  assert.match(
    last(s).text,
    /two could run this too, until it was removed from GitHub 1\dm ago\.\n.*say on this alert’s page what wait is normal now/,
  );
  const page = async () =>
    await s.user.get("/alerts/" + s.open().find((i) => i.kind === "wait").id);
  let p = await page();
  assert.match(
    text(p),
    /If it is meant to stay like this, say below what wait is normal now\./,
  );
  assert.doesNotMatch(text(p), /this alert’s page/);
  // Also after hours, when a longer limit is not offered without a reason.
  await s.play(150, "acme", solo(), jobs, 3);
  p = await page();
  assert.match(text(p), /say below/);
  assert.match(p.text, /action="\/alerts\/[^"]+\/normal"/);
});

test("workflow and branch names leave a machine only by choice, and turning them off clears what was kept", async () => {
  assert.deepEqual(chosen("on"), ["workflow", "branch"]);
  assert.throws(() => chosen("maybe"), /names on, names off/);
  const hub = await fakeGitHub({ owner: "acme", token: "t" });
  keep(hub.close);
  hub.runner("solo", linux, "busy");
  const g = hub.job("app", "build", linux, { created: Date.now() - 5 * MIN });
  Object.assign(g.run, { number: 12, branch: "launch/secret", workflow: "CI" });
  const state = blank(),
    round = await cycle(github(hub.url, "t"), state, {
      kind: "org",
      owner: "acme",
      repos: [],
    }),
    sent = (names) => payload(state, round, names).body;
  // Nothing said, as in a config from before there was a choice, means no.
  assert.doesNotMatch(JSON.stringify(sent()), /launch|"CI"/);
  assert.equal(sent().jobs[0].number, 12);
  assert.equal(sent(["workflow"]).jobs[0].workflow, "CI");
  assert.doesNotMatch(JSON.stringify(sent(["workflow"])), /launch/);

  const s = await scene("Chooser", "acme"),
    send = async (names, jobs = sent(names || ["workflow", "branch"]).jobs) => {
      s.skip(MIN);
      const r = await s.send.acme(solo(), jobs, names ? { names } : {});
      assert.equal(r.status, 200);
    },
    kept = async () => {
      const [j] = (await s.user.json("/export")).jobs;
      return [j.number, j.workflow, j.branch];
    },
    page = async () => text(await s.user.get("/settings"));
  await send(null);
  assert.match(
    await page(),
    /Relay keeps no workflow or branch names from it, because nobody chose to send them/,
  );
  assert.deepEqual(await kept(), [12, "", ""]);
  assert.match(
    await page(),
    /An older collector is connected\. It keeps working.*Relay drops them on arrival/,
  );
  await send(["workflow", "branch"]);
  assert.match(await page(), /Sends workflow and branch names, as you chose/);
  assert.doesNotMatch(await page(), /An older collector/);
  assert.deepEqual(await kept(), [12, "CI", "launch/secret"]);
  await send(["workflow"]);
  assert.deepEqual(await kept(), [12, "CI", ""]);
  await send([]);
  assert.deepEqual(await kept(), [12, "", ""]);
  assert.match(await page(), /Does not send workflow or branch names/);
  // Another household's names are not touched by that.
  const two = await s.house("Second", "other");
  await two.send.other(
    solo(),
    [
      {
        ...job("other/app", "x", linux, s.now()),
        workflow: "Theirs",
        branch: "b",
      },
    ],
    { names: ["workflow", "branch"] },
  );
  await send([]);
  assert.equal((await two.user.json("/export")).jobs[0].branch, "b");
  // The choice is offered where the machine is connected, and goes into the command.
  await s.user.post("/connect", { owner: "acme", names: "1" });
  assert.match(
    text(await s.user.get("/connect")),
    /What it sends to Relay:.*What it never sends:.*--names on/,
  );
  await s.user.post("/connect", { owner: "acme" });
  assert.match(text(await s.user.get("/connect")), /--names off/);
});

test("the real collector asks nothing it was not told, says what it sends, and takes a new choice while it runs", async () => {
  const { dir, clean } = scratch();
  try {
    const hub = await fakeGitHub({ owner: "acme", token: "t" });
    keep(hub.close);
    hub.runner("solo", linux, "busy");
    const g = hub.job("app", "build", linux, { created: Date.now() - 5 * MIN });
    Object.assign(g.run, {
      number: 7,
      branch: "launch/secret",
      workflow: "CI",
    });
    const t = await local(),
      a = await browser(t.base).join("Real"),
      m = machine(dir, "real", "t"),
      paired = m.pair(t.base, hub, await a.code("acme"));
    assert.equal(await paired.done, 0, paired.out);
    assert.match(
      paired.out,
      /Does not send workflow or branch names\..*names on/,
    );
    const collector = m.command("run");
    await collector.until(/Sent 1 active/);
    const seen = async () => (await a.json("/fleet")).queued[0]?.branch;
    assert.equal(await seen(), "");
    const on = m.command("names", "on");
    assert.equal(await on.done, 0);
    assert.match(on.out, /Sends workflow and branch names\./);
    for (let i = 0; i < 100 && (await seen()) !== "launch/secret"; i++)
      await new Promise((ok) => setTimeout(ok, 50));
    assert.equal(await seen(), "launch/secret");
    await collector.stop();
    const bad = m.command("names", "perhaps");
    assert.equal(await bad.done, 1);
    assert.match(bad.out, /Use: names on/);
    assert.deepEqual(
      JSON.parse(readFileSync(m.home + "/config.json", "utf8")).names,
      ["workflow", "branch"],
    );
  } finally {
    clean();
  }
});

test("a restart in the middle keeps lines, starts and a held announcement", async () => {
  const { dir, clean } = scratch();
  try {
    const path = dir + "/r.sqlite",
      a = await scene("Restart", { path }, "acme"),
      jobs = [1, 2, 3].map((n) => job("acme/app", "J" + n, linux, a.now()));
    start(jobs[0], "solo", a.now());
    await a.play(9, "acme", solo(), jobs);
    finish(jobs[0], a.now());
    start(jobs[1], "solo", a.now());
    await a.play(3, "acme", solo(), jobs);
    const was = await look(a);
    assert.equal(was.pace, "Last start 3m ago.");
    const email = a.user.email,
      ahead = a.now() - Date.now();
    await closeAll();
    const b = await local({ path, clock: () => Date.now() + ahead }),
      user = browser(b.base);
    await user.post("/signin", { email, password });
    const d = await user.json("/fleet");
    assert.equal(diagnose(d, d.observed, d.limit).pace, was.pace);
  } finally {
    await closeAll();
    clean();
  }
});

test("a cancelled job ahead is no start, and a line key is the same on both sides", () => {
  const now = Date.now(),
    jobs = [
      start(
        job("acme/app", "Long", linux, now - 30 * MIN),
        "solo",
        now - 29 * MIN,
      ),
      cancel(job("acme/app", "Gone", linux, now - 20 * MIN), now - 2 * MIN),
      ...[13, 12].map((m) => job("acme/app", "W" + m, linux, now - m * MIN)),
    ],
    x = own(jobs, solo(), now, 45 * MIN);
  assert.equal(x.pace, "Nothing started for 13m.");
  assert.equal([...x.lines.keys()][0], lineKey(jobs[2]));
});
