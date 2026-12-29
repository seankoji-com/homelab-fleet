// What a route has really heard decides what it hears next: through quiet hours, failures, restarts and outages
// of several machines. And account email through a pretend mail server on loopback.
import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { monday } from "../saas/quiet.mjs";
import { smtp, smtpSettings } from "../saas/mail.mjs";
import { linux, mac } from "./fake-github.mjs";
import {
  browser,
  cancel,
  certificate,
  closeAll,
  heard,
  hours,
  inbox,
  job,
  keep,
  local,
  mailServer,
  password,
  run,
  runner,
  scene,
  scratch,
  start,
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
const last = (s) => heard(s.box, "/a").at(-1);
const names = ["amd", "nuc", "nvidia", "pi"],
  rack = (state, busy = false) =>
    names.map((n) =>
      runner(
        n,
        [...linux, n],
        typeof state === "string" ? state : state[n] || "online",
        busy,
      ),
    ),
  one = (n, at) => job("acme/app", "On " + n, [...linux, n], at);

test("a job that gives up during quiet hours is reported in the morning, and the next one stuck the same way is not silent", async () => {
  for (const [labels, fleet, title, why] of [
    [
      cuda,
      [runner("tower", linux)],
      "No runner has cuda",
      /No runner has cuda, and that has not changed/,
    ],
    [
      gpu,
      [runner("tower", linux), runner("gpu-box", gpu, "offline")],
      "gpu-box is offline and is the only match",
      /gpu-box is still offline/,
    ],
  ]) {
    const s = await scene("Night Shift", "acme"),
      night = job("acme/app", "Nightly train", labels, s.now());
    await s.send.acme(fleet.map((r) => ({ ...r, status: "online" })));
    await hours(s, 1, 480, { hold: "all" });
    await s.play(120, "acme", fleet, [night], 4);
    cancel(night, s.now());
    await s.play(2, "acme", fleet, [night]);
    await s.play(352, "acme", fleet, [], 4);
    assert.deepEqual(s.said(), [], "nothing during quiet hours");
    await s.play(8, "acme", fleet);
    assert.deepEqual(s.said(), ["ended: Nightly train ended without running"]);
    assert.match(last(s).text, why);
    // The morning's job hits the same cause. A few minutes is ordinary. A quarter of an hour is a stuck job.
    const release = job("acme/app", "Release", labels, s.now());
    await s.play(14, "acme", fleet, [release]);
    assert.equal(s.said().length, 1);
    await s.play(2, "acme", fleet, [release]);
    assert.deepEqual(s.said().slice(1), [
      "reminder: Stuck on this again: " + title,
    ]);
    assert.match(last(s).text, /nothing was waiting on it\. Release/);
    // It gives up as well, and more follow. Each one that waits a quarter of an hour may be said, after a
    // pause that grows: half an hour, then two hours.
    for (let i = 0; i < 4; i++) {
      const j = i ? job("acme/app", "Again " + i, labels, s.now()) : release;
      await s.play(20, "acme", fleet, [j]);
      cancel(j, s.now());
      await s.play(12, "acme", fleet, [j]);
    }
    assert.deepEqual(s.said().slice(2), [
      "ended: Release ended without running",
      "reminder: Stuck on this again: " + title,
      "ended: Again 1 ended without running",
    ]);
  }
});

test("what was fixed during quiet hours is left out, and the rest arrives as one message with every cause", async () => {
  const s = await scene("Morning Post", "acme"),
    fleet = (state, ...labels) => [
      runner("tower", [...linux, ...labels]),
      runner("gpu-box", gpu, state),
    ],
    [fixed, gone, stuck] = [
      job("acme/app", "Fixed", cuda, s.now()),
      job("acme/app", "Gave up", gpu, s.now()),
      job("acme/app", "Waiting", [...linux, "tpu"], s.now()),
    ];
  await s.send.acme(fleet("online"));
  await hours(s, 1, 240, { hold: "all" });
  await s.play(30, "acme", fleet("offline"), [fixed, gone, stuck]);
  start(fixed, "tower", s.now());
  cancel(gone, s.now());
  await s.play(4, "acme", fleet("offline", "cuda"), [fixed, gone, stuck]);
  await s.play(208, "acme", fleet("offline", "cuda"), [stuck], 4);
  assert.deepEqual(s.said(), ["opened: 1 problem needs you, and 1 update"]);
  const m = last(s);
  assert.match(m.text, /No runner has tpu\n1 job waiting, oldest 4h/);
  assert.match(
    m.text,
    /Gave up ended without running\ngpu-box is still offline/,
  );
  assert.doesNotMatch(m.text, /cuda|Fixed/);
  assert.deepEqual(
    m.incidents.map((x) => x.event),
    ["opened", "ended"],
  );
  // Each cause keeps its own page, and says how it was delivered.
  for (const x of m.incidents) {
    const page = (await s.user.get(new URL(x.url).pathname)).text;
    assert.match(
      page,
      /sent to Signed webhook, in one message with 1 other alert/,
    );
  }
  await s.play(20, "acme", fleet("offline", "cuda"), [stuck]);
  assert.equal(s.said().length, 1, "once");
});

test("a retry that comes up during quiet hours waits for the end", async () => {
  const s = await scene("Late Retry", "acme"),
    tower = [runner("tower", linux)],
    j = job("acme/app", "Train", cuda, s.now());
  s.box.answer = 503;
  await s.play(1, "acme", tower, [j]);
  assert.equal(s.said().length, 1);
  await hours(s, 1, 120, { hold: "all" });
  s.box.answer = 200;
  await s.play(100, "acme", tower, [j], 4);
  assert.equal(s.said().length, 1, "no message at night");
  await s.play(24, "acme", tower, [j], 4);
  assert.deepEqual(s.said(), [
    "opened: No runner has cuda",
    "opened: No runner has cuda",
  ]);
  const [a, b] = heard(s.box, "/a").slice(-2);
  assert.equal(a.id, b.id, "the same message, not a second one");
});

test("an alert that never arrived is not counted as heard", async () => {
  const s = await scene("Bad Route", "acme"),
    tower = [runner("tower", linux)],
    j = job("acme/app", "Train", cuda, s.now());
  // Refused for good. The problem goes on, but it is not sent again on every reading.
  s.box.answer = 404;
  await s.play(60, "acme", tower, [j], 2);
  assert.equal(s.said().length, 1);
  const id = s.open()[0].id;
  assert.match(
    (await s.user.get("/alerts/" + id)).text,
    /not delivered to Signed webhook: The address answered 404.*says it again/,
  );
  // The address is repaired and a test gets through, so Relay sends what was missed.
  s.box.answer = 200;
  await s.user.post(
    "/channels/" + s.relay.db.get("SELECT id FROM channels").id + "/test",
  );
  await s.play(1, "acme", tower, [j]);
  assert.deepEqual(s.said().slice(1), ["opened: No runner has cuda"]);

  // Every try fails over seven hours. The next job stuck the same way is news, not a silent addition.
  const r = await scene("Dead Route", "birch"),
    k = job("birch/app", "Train", cuda, r.now());
  r.box.answer = 503;
  await r.play(480, "birch", tower, [k], 4);
  const tries = r.said().length;
  assert.equal(tries, 11);
  await r.play(120, "birch", tower, [k], 4);
  assert.equal(r.said().length, tries);
  cancel(k, r.now());
  await r.play(12, "birch", tower, [k]);
  r.box.answer = 200;
  await r.play(2, "birch", tower, [job("birch/app", "Release", cuda, r.now())]);
  assert.deepEqual(r.said().slice(tries), ["opened: No runner has cuda"]);
  assert.match(last(r).text, /1 job waiting, oldest 1m/);
});

test("when a route works again, an alert waiting for a later try goes at once", async () => {
  const s = await scene("Blip", "acme"),
    tower = [runner("tower", linux)],
    j = job("acme/app", "Train", cuda, s.now()),
    k = job("acme/app", "Other", [...linux, "tpu"], s.now() + 60 * MIN);
  s.box.answer = 503;
  await s.play(45, "acme", tower, [j]);
  const tries = s.said().length;
  s.box.answer = 200;
  await s.play(5, "acme", tower, [j]);
  assert.equal(s.said().length, tries, "the next try is up to an hour away");
  // Something else gets through first.
  await s.play(2, "acme", tower, [j, k]);
  assert.deepEqual(s.said().slice(tries), [
    "opened: No runner has tpu",
    "opened: No runner has cuda",
  ]);
  const ids = heard(s.box, "/a")
    .filter((x) => x.title === "No runner has cuda")
    .map((x) => x.id);
  assert.equal(new Set(ids).size, 1, "every try is the same message");
  await s.play(70, "acme", tower, [j, k], 2);
  assert.equal(s.said().length, tries + 2);
});

test("a problem whose alert never arrived does not announce its recovery", async () => {
  const s = await scene("Unheard", "acme"),
    j = job("acme/app", "Train", cuda, s.now());
  s.box.answer = 404;
  await s.play(2, "acme", [runner("tower", linux)], [j]);
  s.box.answer = 200;
  start(j, "tower", s.now());
  await s.play(3, "acme", [runner("tower", cuda)], [j]);
  assert.deepEqual(s.said(), ["opened: No runner has cuda"]);
  assert.equal(s.last().outcome, "recovered");
});

test("a route added later hears about problems that are still open, and only those", async () => {
  const s = await scene("Second Phone", "acme"),
    tower = [runner("tower", linux)],
    j = job("acme/app", "Train", cuda, s.now()),
    k = job("acme/app", "Old", [...linux, "tpu"], s.now());
  await s.play(2, "acme", tower, [j, k]);
  start(k, "tower", s.now());
  await s.play(2, "acme", tower, [j, k]);
  await s.user.post("/channels", { kind: "json", url: s.box.url + "/late" });
  await s.play(3, "acme", tower, [j]);
  assert.deepEqual(
    heard(s.box, "/late")
      .filter((x) => x.incident)
      .map((x) => x.title),
    ["No runner has cuda"],
  );
  assert.equal(s.said().length, 3, "the first route is not told twice");
});

test("a second runner or repository that stops taking jobs is reported, and the first stays in view", async () => {
  const s = await scene("Two Holds", "me"),
    fleet = [
      runner("pi", linux, "online", false, "me/app"),
      runner("nuc", mac, "online", false, "me/site"),
      runner("rock", gpu, "online", false, "me/blog"),
    ];
  await s.play(6, "me", fleet);
  const a = job("me/app", "Deploy", linux, s.now());
  await s.play(30, "me", fleet, [a]);
  assert.deepEqual(s.said(), ["opened: pi is idle but has not taken this job"]);
  const b = job("me/site", "Release", mac, s.now());
  await s.play(5, "me", fleet, [a, b]);
  assert.deepEqual(s.said().slice(1), [
    "changed: Still a problem: nuc and pi are idle but have not taken 2 jobs",
  ]);
  const { text } = last(s);
  assert.match(text, /It now includes nuc and me\/site\./);
  assert.match(text, /pi, free for .* has not taken Deploy \(me\/app\)/);
  assert.match(text, /nuc, free for .* has not taken Release \(me\/site\)/);
  assert.match(text, /nuc for me\/site and pi for me\/app/);
  // A third soon after waits a little, so that a wide hold at GitHub is not a message per repository.
  const c = job("me/blog", "Post", gpu, s.now());
  await s.play(5, "me", fleet, [a, b, c]);
  assert.equal(s.said().length, 2);
  await s.play(16, "me", fleet, [a, b, c]);
  assert.deepEqual(s.said().slice(2), [
    "changed: Still a problem: nuc, pi and rock are idle but have not taken 3 jobs",
  ]);
  // The first one starts. What is left is already known.
  start(a, "pi", s.now());
  await s.play(5, "me", fleet, [a, b, c]);
  assert.equal(s.said().length, 3);
  assert.match(s.open()[0].title, /^nuc and rock are idle/);
});

test("a held job that is matched to another idle runner is not a second problem", async () => {
  const s = await scene("Same Hold", "acme"),
    held = job("acme/app", "Deploy", linux, s.now()),
    fleet = (a, b) => [
      runner("one", linux, "online", a),
      runner("two", linux, "online", b),
    ];
  await s.play(10, "acme", fleet(false, true), [held]);
  for (let i = 0; i < 4; i++) {
    await s.play(6, "acme", fleet(true, false), [held]);
    await s.play(6, "acme", fleet(false, true), [held]);
  }
  // The other one works, so the job is in line and is reported once it has waited 15 minutes.
  assert.deepEqual(s.said(), [
    "opened: two is idle but has not taken this job",
  ]);
  await s.play(5, "acme", fleet(false, false), [held]);
  assert.equal(s.open().length, 1);
  // A different job, on the other runner, is.
  await s.play(8, "acme", fleet(false, false), [
    held,
    job("acme/app", "Docs", linux, s.now()),
  ]);
  assert.match(last(s).text, /It now includes one\./);
  assert.match(s.open()[0].title, /^one and two are idle but have not taken 2/);
});

test("the page follows the cause with the next reading, and the route hears that only the queue is left", async () => {
  const s = await scene("Label Added", "acme"),
    train = job("acme/app", "Train", cuda, s.now()),
    busy = [runner("tower", cuda, "online", true)];
  await s.user.post("/rules", {
    longWait: 60,
    stall: 120,
    silence: 10,
    offline: "all",
  });
  await s.play(3, "acme", [runner("tower", linux)], [train]);
  await s.play(1, "acme", busy, [train]);
  assert.match(
    await s.page(),
    /Nothing needs you now\. .*tower can run Train now\. 1 job is still in line\. “No runner has cuda ?” is fixed/,
  );
  assert.equal((await s.user.json("/fleet")).open, 0);
  assert.equal(s.said().length, 1);
  await s.play(3, "acme", busy, [train]);
  assert.deepEqual(s.said().slice(1), [
    "eased: tower can run Train now. 1 job is still in line.",
  ]);
  assert.match(last(s).text, /tower is busy/);
  await s.play(30, "acme", busy, [train]);
  start(train, "tower", s.now());
  await s.play(1, "acme", busy, [train]);
  assert.deepEqual(s.said().slice(2), [
    "resolved: Recovered: Train has started",
  ]);
  // Closed, it is remembered by its cause and not by the wait at the end.
  assert.equal(s.last().title, "No runner has `cuda`");

  // An idle runner that takes other work proves only that it is listening, so nothing is called fixed.
  const t = await scene("Took Another", "birch"),
    build = job("birch/app", "Build", linux, t.now() + 6 * MIN);
  await t.play(6, "birch", [runner("solo", linux)]);
  await t.play(5, "birch", [runner("solo", linux)], [build]);
  await t.play(5, "birch", [runner("solo", linux, "online", true)], [build]);
  const page = await t.page();
  assert.match(page, /solo is busy\. 1 job is still in line/);
  assert.doesNotMatch(page, /solo is idle|” is fixed|Fixed \d/);
  assert.equal(t.said().length, 1);
  await t.play(8, "birch", [runner("solo", linux, "online", true)], [build]);
  assert.deepEqual(t.said().slice(1), [
    "changed: Still a problem: 1 job waiting over 15 minutes",
  ]);
});

test("waking a machine is answered with what it did and what is left, and a relapse is news", async () => {
  const s = await scene("Woken", "acme"),
    fleet = (state, busy) => [
      runner("tower", linux),
      runner("gpu-box", gpu, state, busy),
    ],
    jobs = [1, 2, 3, 4].map((n) => job("acme/app", "GPU " + n, gpu, s.now()));
  await s.send.acme(fleet("online"));
  await s.play(40, "acme", fleet("offline"), jobs, 2);
  start(jobs[0], "gpu-box", s.now());
  await s.play(4, "acme", fleet("online", true), jobs);
  assert.deepEqual(s.said(), [
    "opened: gpu-box is offline and is the only match",
    "eased: gpu-box is back and working. 3 jobs are still in line.",
  ]);
  assert.match(last(s).text, /Oldest is GPU 2, 4\dm/);
  await s.user.post("/channels", { kind: "ntfy", url: s.box.url + "/phone" });
  // It goes down again with the queue still there.
  cancel(jobs[0], s.now());
  await s.play(4, "acme", fleet("offline"), jobs);
  assert.deepEqual(s.said().slice(2), [
    "changed: Not fixed after all: gpu-box is offline and is the only match",
  ]);
  // It keeps bouncing. Each fix has to last longer before it is worth a message.
  for (let i = 0; i < 6; i++) {
    await s.play(8, "acme", fleet("online", true), jobs);
    await s.play(8, "acme", fleet("offline"), jobs);
  }
  assert.equal(s.said().length, 3);
  // Back for good. The rest drains.
  start(jobs[1], "gpu-box", s.now());
  await s.play(40, "acme", fleet("online", true), jobs, 2);
  assert.deepEqual(s.said().slice(3), [
    "eased: gpu-box is back and working. 2 jobs are still in line.",
  ]);
  const priority = s.box.got.filter((x) => x.path === "/phone").at(-1)
    .headers.priority;
  assert.equal(priority, "default", "good news does not ring like an alarm");
  for (const j of jobs.slice(1)) {
    start(j, "gpu-box", s.now());
    await s.play(2, "acme", fleet("online", true), jobs);
  }
  assert.match(s.said().at(-1), /^resolved: Recovered: .* started$/);
  assert.equal(s.said().length, 5);
});

test("machines that go down together are one message with every name, and so is their return", async () => {
  const s = await scene("One Socket", "acme"),
    jobs = names.map((n) => one(n, s.now()));
  await s.play(3, "acme", rack("online"));
  await s.play(12, "acme", rack("offline"), jobs);
  assert.deepEqual(s.said(), ["opened: amd, nuc, nvidia and pi are offline"]);
  const m = last(s);
  assert.match(m.text, /^4 jobs waiting, oldest \d+m/);
  assert.match(m.text, /within 5 minutes of each other\. Relay can’t see why/);
  for (const n of names)
    assert.match(
      m.text,
      new RegExp(n + ": On " + n + " \\(acme/app\\) is waiting"),
    );
  assert.doesNotMatch(JSON.stringify(m), /power cut|outage/i);
  // Four causes, each with its own alert, fix and links to the others.
  assert.equal(m.incidents.length, 4);
  assert.equal(s.open().length, 4);
  const page = (await s.user.get(new URL(m.incidents[1].url).pathname)).text;
  assert.match(page, /nuc is offline and is the only match/);
  assert.match(
    page,
    /Came up at the same time[^]*amd is offline[^]*pi is offline/,
  );
  assert.match(
    await s.page(),
    /4 problems open\. .*4 alerts that came up together/,
  );
  // Two come back at once, one a little later. The fourth needs a visit.
  const back = (list) =>
    rack(
      Object.fromEntries(
        names.map((n) => [n, list.includes(n) ? "online" : "offline"]),
      ),
    );
  start(jobs[0], "amd", s.now());
  start(jobs[1], "nuc", s.now());
  await s.play(4, "acme", back(["amd", "nuc"]), jobs);
  assert.equal(s.said().length, 1, "it waits a few minutes for the others");
  start(jobs[2], "nvidia", s.now());
  await s.play(10, "acme", back(["amd", "nuc", "nvidia"]), jobs);
  assert.deepEqual(s.said().slice(1), [
    "resolved: Recovered: amd, nuc and nvidia are back online",
  ]);
  assert.match(last(s).text, /3 jobs have started\.\nStill offline: pi\./);
  start(jobs[3], "pi", s.now());
  await s.play(4, "acme", back(names), jobs);
  assert.deepEqual(s.said().slice(2), [
    "resolved: Recovered: pi is back online",
  ]);
});

test("one machine back with a queue is reported within minutes while the others stay down", async () => {
  const s = await scene("Half Back", "acme"),
    jobs = [...names, "amd", "amd"].map((n) => one(n, s.now())),
    state = { nuc: "offline", nvidia: "offline", pi: "offline" },
    half = rack(state).map((r) => ({ ...r, busy: r.name === "amd" }));
  await s.play(3, "acme", rack("online"));
  await s.play(5, "acme", rack("offline"), jobs);
  start(jobs[0], "amd", s.now());
  await s.play(14, "acme", half, jobs);
  assert.deepEqual(s.said().slice(1), [
    "eased: amd is back and working. 2 jobs are still in line.",
  ]);
  assert.match(last(s).text, /Still offline: nuc, nvidia and pi\./);
});

test("good news that stops being true while it waits is withdrawn", async () => {
  const s = await scene("False Dawn", "acme"),
    jobs = names.map((n) => one(n, s.now())),
    back = (list) =>
      rack(
        Object.fromEntries(
          names.map((n) => [n, list.includes(n) ? "online" : "offline"]),
        ),
      );
  await s.play(3, "acme", rack("online"));
  await s.play(5, "acme", rack("offline"), jobs);
  // amd comes back and its job ends, but the message waits for the others. Then amd drops again.
  start(jobs[0], "amd", s.now());
  await s.play(3, "acme", back(["amd"]), jobs);
  Object.assign(jobs[0], {
    status: "completed",
    result: "success",
    end: s.now(),
  });
  await s.play(20, "acme", rack("offline"), jobs);
  assert.equal(s.said().length, 1, "it is off, as the last message says");
  const amd = s.relay.db.get(
    "SELECT id FROM incidents WHERE outcome = 'recovered'",
  );
  assert.match(
    (await s.user.get("/alerts/" + amd.id)).text,
    /Recovery not sent to Signed webhook: It went offline again first/,
  );
});

test("the first stuck job of an outage is never held up, and later ones share a follow-up", async () => {
  const s = await scene("Staggered", "acme"),
    [a, n, p] = names.map((x) => one(x, s.now()));
  await s.play(3, "acme", rack("online"));
  await s.play(3, "acme", rack("offline"), [a]);
  assert.deepEqual(s.said(), ["opened: amd is offline and is the only match"]);
  assert.match(
    last(s).text,
    /Also offline since about the same time: nuc, nvidia and pi\./,
  );
  await s.play(2, "acme", rack("offline"), [a, n]);
  await s.play(4, "acme", rack("offline"), [a, n, p]);
  assert.equal(s.said().length, 1, "those machines were named minutes ago");
  await s.play(5, "acme", rack("offline"), [a, n, p]);
  assert.deepEqual(s.said().slice(1), ["opened: nuc and nvidia are offline"]);
  // A machine that went at another time is its own event, and is reported at once.
  const other = await scene("Apart", "birch"),
    fleet = (x, y) => [
      runner("amd", [...linux, "amd"], x),
      runner("nuc", [...linux, "nuc"], y),
    ],
    jobs = ["amd", "nuc"].map((x) =>
      job("birch/app", "On " + x, [...linux, x], other.now()),
    );
  await other.play(2, "birch", fleet("online", "online"));
  await other.play(8, "birch", fleet("offline", "online"), [jobs[0]]);
  await other.play(3, "birch", fleet("offline", "offline"), jobs);
  assert.deepEqual(other.said(), [
    "opened: amd is offline and is the only match",
    "opened: nuc is offline and is the only match",
  ]);
});

test("one household’s outage never appears in another’s message", async () => {
  const s = await scene("Acorn", "acme"),
    { user, send } = await s.house("Birch", "birch");
  await user.post("/channels", { kind: "json", url: s.box.url + "/b" });
  const two = (own, state) => [runner(own, [...linux, own], state)];
  await s.send.acme(two("acorn-pc", "online"));
  await send.birch(two("birch-pc", "online"));
  const a = job("acme/app", "A", [...linux, "acorn-pc"], s.now()),
    b = job("birch/app", "B", [...linux, "birch-pc"], s.now());
  for (let i = 0; i < 4; i++) {
    s.skip(MIN);
    await s.send.acme(two("acorn-pc", "offline"), [a]);
    await send.birch(two("birch-pc", "offline"), [b]);
  }
  const mine = JSON.stringify(heard(s.box, "/a")),
    theirs = JSON.stringify(heard(s.box, "/b"));
  assert.match(mine, /acorn-pc is offline/);
  assert.match(theirs, /birch-pc is offline/);
  assert.doesNotMatch(mine, /birch/i);
  assert.doesNotMatch(theirs, /acorn/i);
  assert.equal(
    s.relay.db.get("SELECT count(*) n FROM incidents WHERE bundle IS NOT NULL")
      .n,
    0,
  );
});

test("held and grouped messages survive a restart, even one that outlasts quiet hours", async () => {
  const path = join(dir, "held.sqlite");
  let s = await scene("Restarted", { path }, "acme");
  const jobs = names.map((n) => one(n, s.now()));
  await s.play(3, "acme", rack("online"));
  await hours(s, 1, 60, { hold: "all" });
  await s.play(12, "acme", rack("offline"), jobs);
  assert.equal(s.said().length, 0);
  const box = s.box,
    at = s.now();
  await s.relay.close();
  // Off for three hours. The collector has not reported yet when Relay starts.
  const t = await local({ path });
  t.skip(at - Date.now() + 3 * HOUR);
  await t.relay.tick();
  await t.relay.tick();
  const said = () =>
    heard(box, "/a")
      .filter((x) => x.incident)
      .map((x) => x.event + ": " + x.title);
  // The outage is three hours old by now, and the message says so.
  assert.equal(said().length, 2);
  assert.match(
    said()[0],
    /^opened: As of \d\d:\d\d UTC(?: on .+)?: amd, nuc, nvidia and pi are offline$/,
  );
  assert.equal(said()[1], "opened: No updates from closet");
  assert.equal(
    t.relay.db.get("SELECT count(*) n FROM deliveries WHERE next IS NOT NULL")
      .n,
    0,
  );
});

test("a message on its way out is never rewritten", async () => {
  const s = await scene("In Flight", "acme"),
    train = job("acme/app", "Train", cuda, s.now()),
    got = [];
  let answer;
  const slow = createServer(async (req, res) => {
    let body = "";
    for await (const d of req) body += d;
    got.push(JSON.parse(body));
    if (got.length === 2) await new Promise((ok) => (answer = ok));
    res.end();
  });
  await new Promise((ok) => slow.listen(0, "127.0.0.1", ok));
  keep(() => (slow.closeAllConnections(), new Promise((ok) => slow.close(ok))));
  await s.user.post("/channels", {
    kind: "json",
    url: "http://127.0.0.1:" + slow.address().port,
  });
  s.skip(MIN);
  const first = s.send.acme([runner("tower", linux)], [train]);
  await until(() => answer);
  // Relay learns that the job has started while the alert is still being delivered.
  s.skip(MIN);
  start(train, "tower", s.now());
  const second = s.send.acme([runner("tower", cuda)], [train]);
  await until(() => s.open().length === 0);
  answer();
  await Promise.all([first, second]);
  await s.relay.tick();
  assert.deepEqual(
    got.slice(1).map((x) => x.title),
    ["No runner has cuda", "Recovered: Train has started"],
  );
});

test("the weekly summary waits for quiet hours to end in both modes", async () => {
  for (const hold of ["all", "sleep"]) {
    const s = await scene("Weekly " + hold, "acme"),
      week = () => heard(s.box, "/a").filter((x) => x.event === "weekly");
    await s.send.acme([runner("tower", linux)]);
    await s.user.post("/quiet", {
      on: "1",
      from: "23:00",
      to: "11:00",
      zone: "UTC",
      hold,
      weekly: "1",
      ...Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => ["day" + d, "1"])),
    });
    const at = monday("UTC", s.now()).at + 7 * DAY;
    s.skip(at + 5 * MIN - s.now());
    await s.relay.tick();
    s.skip(2 * HOUR);
    await s.relay.tick();
    assert.equal(week().length, 0, hold);
    s.skip(HOUR);
    await s.relay.tick();
    s.skip(HOUR);
    await s.relay.tick();
    assert.equal(week().length, 1, hold);
  }
});

test("an alert that an older Relay dropped at night is announced after the upgrade, and nothing else is repeated", async () => {
  const path = join(dir, "v3.sqlite"),
    tower = [runner("tower", linux), runner("pi", mac)];
  const s = await scene("Upgraded", { path }, "acme"),
    [known, dropped, held] = [
      job("acme/app", "Known", cuda, s.now()),
      job("acme/app", "Dropped", [...linux, "tpu"], s.now()),
      job("acme/app", "Held", mac, s.now()),
    ];
  await s.play(6, "acme", tower, [known, dropped, held]);
  assert.equal(s.said().length, 3);
  const { box, user } = s,
    token = s.send.acme,
    at = s.now();
  await s.relay.close();
  // Back to the previous schema, with the state that version left behind: told, but never sent.
  const db = new DatabaseSync(path);
  db.exec(`UPDATE deliveries SET delivered = NULL, attempts = 0, held = 1, error = 'Over before quiet hours ended' WHERE body LIKE '%tpu%';
    UPDATE incidents SET told = '["undispatched"]', key = 'undispatched:acme' WHERE kind = 'undispatched';
    ALTER TABLE incidents DROP COLUMN outlook; ALTER TABLE runners DROP COLUMN ephemeral; ALTER TABLE runners DROP COLUMN kept; ALTER TABLE jobs DROP COLUMN number; ALTER TABLE jobs DROP COLUMN workflow; ALTER TABLE jobs DROP COLUMN branch; DROP TABLE covers; DROP INDEX incidents_bundle; ALTER TABLE incidents DROP COLUMN bundle;
    ALTER TABLE deliveries DROP COLUMN tried; ALTER TABLE channels DROP COLUMN rest; PRAGMA user_version = 3`);
  db.close();
  const t = await local({ path }),
    port = new URL(t.base).port;
  t.skip(at - Date.now());
  user.base = t.base;
  const c = t.relay.db.get("SELECT * FROM collectors"),
    { parse, record } = await import("../saas/observations.mjs"),
    said = () =>
      heard(box, "/a")
        .filter((x) => x.incident)
        .map((x) => x.title);
  assert.ok(token && port);
  for (let i = 0; i < 3; i++) {
    t.skip(MIN);
    record(
      t.relay.db,
      { ...c, observed: null },
      parse({
        v: 1,
        sent: t.now(),
        observed: t.now(),
        runners: tower,
        jobs: [known, dropped, held].map((j) => ({ ...j, seen: t.now() })),
        coverage: { fresh: 1, total: 1, errors: 0, pending: 0 },
      }),
      t.now(),
    );
    await t.relay.tick();
  }
  assert.deepEqual(said().slice(3), ["No runner has tpu"]);
});

const mailbox = "keys@example.test";
test("recovery email goes through the operator’s mail server, encrypted and signed in, and only to a proven address", async () => {
  const tls = certificate(dir),
    box = await mailServer({ tls, user: "relay", pass: "synthetic" }),
    out = smtp({
      host: "127.0.0.1",
      port: box.port,
      security: "starttls",
      user: "relay",
      pass: "synthetic",
      from: "relay@example.test",
      ca: tls.cert,
    });
  await out.check();
  assert.equal(box.got.length, 0, "checking sends nothing");
  const { base } = await local({ mail: out }),
    user = await browser(base).join("Mail House"),
    other = await browser(base).join("Other House"),
    guest = browser(base),
    text = (n) => box.got[n].text.replace(/=\n/g, "").replace(/=3D/g, "=");
  // Nobody has proven anything yet, so nothing is sent for either account.
  await guest.post("/recover/email", { email: user.email });
  await user.post("/mailbox", { mailbox, current: password });
  assert.match((await user.get("/settings")).text, /We sent a code to keys@/);
  assert.equal(box.got.length, 1);
  assert.deepEqual([box.got[0].to, box.got[0].safe], [mailbox, true]);
  assert.match(text(0), /^From: Relay <relay@example\.test>$/m);
  assert.match(text(0), /^Auto-Submitted: auto-generated$/m);
  const code = /^([0-9A-Z]{4}-[0-9A-Z]{4})$/m.exec(text(0))[1];
  await other.post("/mailbox/confirm", { code });
  await guest.post("/recover/email", { email: other.email });
  await user.post("/mailbox/confirm", { code });
  await guest.post("/recover/email", { email: user.email });
  await until(() => box.got.length === 2);
  const link = /(\/reset\?token=[\w-]{43})/.exec(text(1))[1];
  assert.match((await guest.get(link)).text, /For mailhouse@example\.test/);
  assert.equal(
    (
      await guest.post("/reset", {
        token: link.split("=")[1],
        password: "a brand new password",
      })
    ).status,
    200,
  );
  assert.equal((await user.get("/fleet")).status, 401);
  assert.equal((await other.get("/fleet")).status, 200, "accounts stay apart");
  await until(() => box.got.length === 3);
  assert.equal(box.plain, 0, "nothing crossed unencrypted");
  // The recovery code still works beside it.
  assert.equal(
    (
      await browser(base).post("/recover", {
        email: other.email,
        recovery: other.recovery,
        password,
      })
    ).status,
    200,
  );
});

test("a mail server that refuses, drops encryption or rejects the password gets no secret and leaves no false promise", async (t) => {
  const logged = [];
  t.mock.method(console, "error", (...a) => logged.push(a.join(" ")));
  const tls = certificate(dir),
    box = await mailServer({ tls, user: "relay", pass: "synthetic" }),
    server = (more) =>
      smtp({
        host: "127.0.0.1",
        port: box.port,
        security: "starttls",
        user: "relay",
        pass: "synthetic",
        from: "relay@example.test",
        ca: tls.cert,
        ...more,
      }),
    attempt = async (more) => {
      const { base } = await local({ mail: server(more) }),
        user = await browser(base).join("House " + logged.length);
      await user.post("/mailbox", { mailbox, current: password });
      const page = (await user.get("/settings")).text;
      assert.match(page, /could not be sent, so there is no code/);
      assert.doesNotMatch(page, /Code sent to/);
      return user;
    };
  // Encryption is stripped on the way: no sign-in and no message.
  box.offer = false;
  await attempt();
  assert.deepEqual([box.logins, box.plain, box.got.length], [0, 0, 0]);
  box.offer = true;
  // A certificate nobody vouches for is refused as well.
  await attempt({ ca: undefined });
  assert.deepEqual([box.logins, box.got.length], [0, 0]);
  // A wrong password is tried once, then left alone.
  const wrong = await attempt({ pass: "wrong" });
  await wrong.post("/mailbox", { mailbox, current: password });
  assert.equal(box.logins, 1);
  box.answer = "550 5.7.1 Refused keys@example.test";
  await attempt();
  assert.equal(box.got.length, 0);
  assert.equal(logged.length, 5);
  assert.doesNotMatch(
    logged.join("\n"),
    /keys@|synthetic|wrong|[0-9A-Z]{4}-[0-9A-Z]{4}/,
    "logs name the kind of failure only",
  );
});

test("email is off by default, and half a mail configuration stops the server from starting", async () => {
  assert.equal(smtpSettings({}), null);
  const good = {
    RELAY_SMTP_HOST: "mail.example.test",
    RELAY_MAIL_FROM: "relay@example.test",
  };
  assert.deepEqual(
    [smtpSettings(good).security, smtpSettings(good).port],
    ["starttls", 587],
  );
  assert.equal(smtpSettings({ ...good, RELAY_SMTP_SECURITY: "tls" }).port, 465);
  for (const [env, why] of [
    [{ RELAY_SMTP_USER: "x" }, /RELAY_SMTP_HOST/],
    [{ RELAY_MAIL_FROM: "a@b.test" }, /RELAY_SMTP_HOST/],
    [{ ...good, RELAY_MAIL_FROM: "" }, /RELAY_MAIL_FROM/],
    [{ ...good, RELAY_SMTP_USER: "x" }, /password/],
    [
      { ...good, RELAY_SMTP_SECURITY: "none" },
      /only allowed for a mail server on this machine/,
    ],
    [
      {
        ...good,
        RELAY_SMTP_HOST: "127.example.test",
        RELAY_SMTP_SECURITY: "none",
      },
      /on this machine/,
    ],
    [{ ...good, RELAY_SMTP_PORT: "mail" }, /port number/],
  ])
    assert.throws(() => smtpSettings(env), why);
  const serve = (env, ...args) =>
    run(["saas/server.mjs", ...args], {
      PORT: "0",
      RELAY_DB: join(dir, "mail-" + Object.keys(env).length + ".sqlite"),
      ...env,
    });
  const bare = serve(good);
  assert.notEqual(await bare.done, 0);
  assert.match(bare.out, /RELAY_PUBLIC_URL to an https address/);
  // A real start with a mail server says whether the sign-in works, and never prints it.
  const box = await mailServer({ user: "relay", pass: "synthetic-secret" }),
    mail = {
      RELAY_SMTP_HOST: "127.0.0.1",
      RELAY_SMTP_PORT: String(box.port),
      RELAY_SMTP_SECURITY: "none",
      RELAY_SMTP_USER: "relay",
      RELAY_SMTP_PASSWORD: "synthetic-secret",
      RELAY_MAIL_FROM: "relay@example.test",
    },
    on = serve({ ...mail, RELAY_PUBLIC_URL: "https://relay.example.test" });
  await on.until(/The mail server accepted the sign-in/);
  assert.doesNotMatch(on.out, /synthetic-secret/);
  // Local mode writes to a folder whatever else is set.
  const near = serve({ ...mail, X: "1" }, "--local");
  await near.until(/never sent/);
  assert.doesNotMatch(near.out, /Recovery email is on/);
  assert.equal(box.got.length, 0);
});
