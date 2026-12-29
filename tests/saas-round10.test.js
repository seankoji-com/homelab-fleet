// One hung job is found across pauses and blamed only for its own line, one cause is one alert, a yes counts for one
// account, and accounts stay apart in Trends.
import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { diagnose } from "../lib/diagnosis.js";
import { snapshot } from "../collector/model.mjs";
import { linux } from "./fake-github.mjs";
import {
  api,
  cancel,
  closeAll,
  heard,
  job,
  never,
  ran,
  runner,
  scene,
  start,
} from "./saas-kit.mjs";

const MIN = 60000,
  HOUR = 60 * MIN,
  gpu = [...linux, "gpu"],
  cuda = [...linux, "cuda"];
afterEach(closeAll);
after(closeAll);
const finish = (j, at) =>
    Object.assign(j, { status: "completed", result: "success", end: at }),
  busy = (name, labels = linux, repo = "") =>
    runner(name, labels, "online", true, repo),
  text = (r) =>
    r.text.replace(/<head[^]*?<\/head>|<[^>]+>/g, " ").replace(/\s+/g, " "),
  look = async (s) => {
    const d = await s.user.json("/fleet");
    return diagnose(d, d.observed, d.limit, d.stall);
  },
  line = (x, name = "linux + x64") =>
    [...x.lines.values()].find((l) => l.key.endsWith(":" + name)),
  opened = (s) => s.said().filter((x) => x.startsWith("opened"));

// Each push waits, is cancelled, and the next one follows after a pause. `each` runs once a minute, after the reading.
async function pushes(s, minutes, waits, pause, on, options = {}) {
  const { fleet = [busy("solo")], each = () => {}, ...more } = options,
    { labels = linux, repo = "acme/app" } = more;
  let wait = [],
    gone = [];
  for (let m = 0; m < minutes; m++) {
    const phase = m % (waits + pause);
    if (phase === 0) wait = [job(repo, "Build", labels, s.now())];
    if (phase === waits) {
      gone = wait.map((j) => cancel(j, s.now()));
      wait = [];
    }
    await s.play(1, "acme", fleet, [...on, ...gone, ...wait]);
    if ((await each(m + 1, wait)) === false) break;
  }
  return { wait, gone };
}
const first = async (s, minutes, waits, pause, on, options) => {
  let at = null;
  await pushes(s, minutes, waits, pause, on, {
    ...options,
    each: (m) => {
      if (s.said().length) at = m;
      return at == null;
    },
  });
  return at;
};

test("one hung job is reported however long the pauses between cancelled pushes are", async () => {
  // The waits have to add up to the limit. Where each is short, three of them in over an hour are enough.
  for (const [waits, pause, by] of [
    [8, 6, 22],
    [10, 8, 24],
    [14, 12, 28],
    [5, 20, 77],
    [2, 25, 83],
  ]) {
    const s = await scene("Pause " + pause, "acme"),
      hung = start(job("acme/app", "Hung", linux, s.now()), "solo", s.now()),
      at = await first(s, 118, waits, pause, [hung]);
    assert.ok(at && at <= by, `${waits}/${pause}: first message at ${at}`);
    assert.deepEqual(s.said(), [
      "opened: Nothing has started for over 15 minutes",
    ]);
    const [{ text }] = heard(s.box, "/a").filter((x) => x.incident);
    assert.match(text, /gave up while waiting, and nobody waited for part/);
    assert.match(text, /solo has been on Hung for /);
    assert.match(text, /Check what solo is running\./);
    const x = await look(s);
    assert.equal(x.verdict, "Not keeping up.");
    assert.match(x.pace, /^Nothing started for /);
  }
});

test("a pause does not end the alert, repeat it or bring a second one about the same job, and a start does end it", async () => {
  const s = await scene("Pauses", "acme"),
    hung = start(job("acme/app", "Hung", linux, s.now()), "solo", s.now());
  await pushes(s, 200, 14, 12, [hung]);
  // Past two hours the job itself is far too long. That is what the alert has been about from the start.
  assert.deepEqual(
    s.said().map((x) => x.split(":")[0]),
    ["opened", "worse", "worse"],
  );
  assert.equal(s.open().length, 1);
  assert.equal(s.open()[0].repeats, 0);
  finish(hung, s.now());
  const next = job("acme/app", "Next", linux, s.now());
  await s.play(1, "acme", [busy("solo")], [hung, start(next, "solo", s.now())]);
  assert.match(s.said().at(-1), /^resolved: Recovered: /);
  assert.equal(s.open().length, 0);
});

test("a hung job is still reported by itself when nobody waits, or when the alert about the line was muted", async () => {
  const s = await scene("Alone", "acme"),
    hung = start(job("acme/app", "Hung", linux, s.now()), "solo", s.now());
  await s.play(122, "acme", [busy("solo")], [hung], 2);
  assert.deepEqual(s.said(), ["opened: Hung is running far longer than usual"]);
  const t = await scene("Muted", "acme"),
    other = start(job("acme/app", "Hung", linux, t.now()), "solo", t.now());
  await pushes(t, 40, 8, 6, [other]);
  await t.user.post("/alerts/" + t.open()[0].id + "/mute");
  await pushes(t, 84, 8, 6, [other]);
  assert.equal(
    t.said().at(-1),
    "opened: Hung is running far longer than usual",
  );
});

test("waits that had another reason are never added to a healthy line", async () => {
  const healthy = async (name, make) => {
    const s = await scene(name, "acme"),
      { fleet, before, after = fleet } = make(s);
    // Three jobs give up one after another, each after ten minutes.
    const { gone } = await pushes(s, 36, 10, 2, before.on, {
      fleet,
      ...before,
    });
    const build = before.next?.(s) || before.on[0],
      plain = job("acme/app", "Lint", linux, s.now());
    for (let m = 0; m < 10; m++) {
      await s.play(1, "acme", after, [build, ...gone, plain]);
      const x = await look(s),
        l = line(x);
      assert.equal(l.behind, false, name + ", minute " + m + ": " + l.text);
      assert.ok(l.stood <= 11 * MIN, name + " takes over no earlier wait");
      assert.doesNotMatch(JSON.stringify(x.actions), /restart that runner/);
    }
    return s;
  };
  // No runner had the label they asked for.
  await healthy("Label", (s) => ({
    fleet: [busy("solo")],
    before: {
      on: [start(job("acme/app", "Long", linux, s.now()), "solo", s.now())],
      labels: cuda,
    },
  }));
  // The same labels, but on the runner of another repository, which was off.
  await healthy("Repository", (s) => ({
    fleet: [
      busy("solo", linux, "acme/app"),
      runner("web", linux, "offline", false, "acme/web"),
    ],
    before: {
      on: [start(job("acme/app", "Long", linux, s.now()), "solo", s.now())],
      repo: "acme/web",
    },
  }));
  // The only runner was off. It is back and has just begun.
  await healthy("Outage", () => ({
    fleet: [runner("solo", linux, "offline")],
    after: [busy("solo")],
    before: {
      on: [],
      next: (s) =>
        start(job("acme/app", "Long", linux, s.now()), "solo", s.now()),
    },
  }));
});

test("waits before the line last moved are not added up, wherever that job ran", async () => {
  const s = await scene("Pods Too", "acme"),
    solo = busy("solo"),
    pod = (name) => ({ ...busy(name), ephemeral: true }),
    done = [];
  for (const name of ["pod-1", "pod-2"]) {
    const j = start(job("acme/app", "Build", linux, s.now()), name, s.now());
    await s.play(2, "acme", [runner("solo", linux), pod(name)], [j]);
    done.push(finish(j, s.now()));
  }
  const hung = start(job("acme/app", "Hung", linux, s.now()), "solo", s.now());
  // Ten minutes, a start on a runner made for it, and ten more.
  await pushes(s, 16, 10, 6, [hung, ...done]);
  const lucky = start(
    job("acme/app", "Build", linux, s.now()),
    "pod-3",
    s.now(),
  );
  await s.play(2, "acme", [solo, pod("pod-3")], [hung, lucky]);
  finish(lucky, s.now());
  await s.play(2, "acme", [solo], [hung, lucky]);
  await pushes(s, 10, 10, 6, [hung, lucky]);
  assert.equal(line(await look(s)).overdue, false);
  assert.deepEqual(s.said(), []);
  await pushes(s, 14, 10, 6, [hung, lucky]);
  assert.equal(opened(s).length, 1, "from there on it does add up");
});

test("a job within what its earlier runs took is no reason for alarm, and one beyond that is", async () => {
  const s = await scene("Few Runs", "acme"),
    past = [22, 28, 25].map((m, i) =>
      ran(
        "acme/app",
        "Suite",
        linux,
        "solo",
        s.now() - (i + 1) * HOUR,
        0,
        m * MIN,
      ),
    ),
    // One that was given up after hours says nothing about how long it should take.
    bad = ran(
      "acme/app",
      "Suite",
      linux,
      "solo",
      s.now() - 9 * HOUR,
      0,
      5 * HOUR,
      "cancelled",
    );
  await s.play(1, "acme", [runner("solo", linux)], [...past, bad]);
  const suite = start(
    job("acme/app", "Suite", linux, s.now()),
    "solo",
    s.now(),
  );
  await pushes(s, 27, 8, 1, [suite]);
  assert.equal((await look(s)).behind, false);
  assert.deepEqual(s.said(), []);
  await pushes(s, 6, 8, 1, [suite]);
  assert.equal(opened(s).length, 1);
});

test("a line that newer jobs keep passing is reported, however ordinary those jobs are", async () => {
  for (const runs of [5, 25]) {
    const s = await scene("Passed " + runs, "acme"),
      past = Array.from({ length: runs }, (_, i) =>
        ran(
          "acme/ml",
          "Train",
          gpu,
          "box",
          s.now() - (i + 1) * HOUR,
          0,
          5 * MIN,
        ),
      );
    await s.play(1, "acme", [runner("box", gpu)], past);
    let on = null,
      wait = null;
    const old = [];
    for (let m = 0; m < 30; m++) {
      if (m % 4 === 0) {
        if (on) old.push(finish(on, s.now()));
        on = start(job("acme/ml", "Train", gpu, s.now()), "box", s.now());
      }
      if (m % 7 === 0) {
        if (wait) old.push(cancel(wait, s.now()));
        wait = job("acme/app", "Build", linux, s.now());
      }
      await s.play(1, "acme", [busy("box", gpu)], [...old.slice(-4), on, wait]);
    }
    assert.equal((await look(s)).verdict, "Not keeping up.");
    assert.deepEqual(s.said(), [
      "opened: Nothing has started for over 15 minutes",
    ]);
  }
});

test("an ordinary push is not called a backlog, and a line that would outlast the limit is", () => {
  const now = Date.now(),
    say = (n, minutes, runners = 1, limit = 15) => {
      const fleet = Array.from({ length: runners }, (_, i) => busy("r" + i)),
        at = now - minutes * MIN,
        jobs = [
          ...fleet.map((r) =>
            start(job("app", "On " + r.name, linux, at), r.name, at),
          ),
          ...Array.from({ length: n }, () => job("app", "Build", linux, at)),
        ];
      return diagnose(
        snapshot(
          {
            jobs: jobs.map((j) => ({ ...j, seen: now })),
            checked: { app: now },
            repos: ["app"],
            samples: [],
          },
          fleet,
          now,
        ),
        now,
        limit * MIN,
      );
    };
  assert.equal(say(3, 4).verdict, "Runners busy.", "no alarm, no promise");
  assert.equal(say(3, 4).pace, "Nothing started for 4m.");
  assert.equal(say(3, 6).verdict, "Not keeping up.");
  assert.equal(say(4, 9).verdict, "Not keeping up.");
  assert.equal(say(4, 9, 3).verdict, "Runners busy.");
  assert.equal(say(4, 11, 3).verdict, "Not keeping up.");
  assert.equal(say(4, 9, 1, 45).verdict, "Runners busy.");
  assert.equal(say(2, 2).verdict, "Runners busy, not falling behind.");
});

test("the private view names the job that holds a runner, and blames no line for waits it cannot place", () => {
  const t0 = Date.UTC(2026, 11, 30),
    view = (jobs, samples, now) =>
      diagnose(
        snapshot(
          {
            jobs: jobs.map((j) => ({ ...j, seen: now })),
            checked: { app: now },
            repos: ["app"],
            samples,
          },
          [busy("tower")],
          now,
        ),
        now,
      ),
    samples = Array.from({ length: 41 }, (_, m) => [t0 + m * MIN, 1, 1, 1, []]),
    long = start(job("app", "Long build", linux, t0), "tower", t0);
  // A job with a label that nobody has gave up in the same reading in which this one joined, or two minutes later.
  for (const joined of [40, 38]) {
    const x = view(
        [
          long,
          cancel(job("app", "Train", cuda, t0), t0 + 40 * MIN),
          job("app", "Lint", linux, t0 + joined * MIN),
        ],
        samples,
        t0 + 40 * MIN,
      ),
      [card] = x.actions;
    assert.equal(x.behind, false);
    assert.equal(x.verdict, "Runners busy.");
    assert.equal(x.pace, "tower has been on Long build for 40m.");
    assert.doesNotMatch(card.todo + card.why, /restart|Nothing started/);
  }
  // With a usual time there is nothing odd about it.
  long.p95 = null;
  const past = Array.from({ length: 4 }, (_, i) =>
    ran("app", "Long build", linux, "tower", t0 - (i + 1) * HOUR, 0, 50 * MIN),
  );
  assert.equal(
    view(
      [...past, long, job("app", "Lint", linux, t0 + 39 * MIN)],
      samples,
      t0 + 40 * MIN,
    ).verdict,
    "Runners busy, not falling behind.",
  );
  // What the waiting jobs show by themselves is still said.
  assert.equal(
    view(
      [long, ...[1, 2].map(() => job("app", "Lint", linux, t0 + 28 * MIN))],
      samples,
      t0 + 40 * MIN,
    ).verdict,
    "Not keeping up.",
  );
});

test("one hung runner behind two sets of labels is one alert, also if they take turns, and two runners are two", async () => {
  // `offset` is when the gpu line pushes, compared with the other.
  const play = async (name, offset, fleet, minutes, hold = ["box"]) => {
    const s = await scene(name, "acme"),
      on = hold.map((r) =>
        start(job("acme/app", "Hung", linux, s.now()), r, s.now()),
      ),
      flows = [
        ["Build", linux, 0],
        ["Train", hold.length > 1 ? ["self-hosted", "macOS"] : gpu, offset],
      ].map(([title, labels, from]) => ({ title, labels, from, wait: null }));
    let gone = [];
    for (let m = 0; m < minutes; m++) {
      for (const f of flows)
        if ((m - f.from) % 6 === 0 && m >= f.from) {
          if (f.wait) gone.push(cancel(f.wait, s.now()));
          f.wait = job("acme/app", f.title, f.labels, s.now());
        }
      await s.play(1, "acme", fleet, [
        ...on,
        ...gone.slice(-6),
        ...flows.flatMap((f) => f.wait || []),
      ]);
    }
    return { s, on, flows, gone };
  };
  for (const offset of [0, 3, 30]) {
    const { s, on, flows, gone } = await play(
      "Both " + offset,
      offset,
      [busy("box", gpu)],
      50,
    );
    assert.equal(opened(s).length, 1, s.said().join());
    assert.equal(s.open().length, 1);
    const page = text(await s.user.get("/alerts/" + s.open()[0].id));
    assert.match(page, /Nothing new has started on box for over 15 minutes/);
    assert.match(
      page,
      /Jobs for Linux and X64 , and jobs for gpu , wait for the same runner\. box has been on Hung for 50m\. 1\d earlier jobs gave up/,
    );
    const card = (await look(s)).actions[0];
    assert.equal(card.title, "box has been on Hung for 50m");
    assert.match(
      card.todo,
      /^Check what box is running\. .* add another runner that can take these jobs\.$/,
    );
    // The runner is free again. What is left is the end of this problem, and not a new one for each line.
    cancel(on[0], s.now());
    let running = null;
    for (const f of flows) {
      if (running) finish(running, s.now());
      running = start(f.wait, "box", s.now());
      await s.play(
        4,
        "acme",
        [busy("box", gpu)],
        [...on, ...gone.slice(-6), ...flows.map((f) => f.wait)],
      );
    }
    assert.equal(opened(s).length, 1);
    assert.equal(s.open().length, 0);
    assert.match(s.said().at(-1), /^resolved: Recovered: /);
  }
  const { s } = await play(
    "Own Runners",
    0,
    [busy("box"), busy("mac", ["self-hosted", "macOS"])],
    20,
    ["box", "mac"],
  );
  assert.equal(opened(s).length, 2, "two machines to look at");
});

test("two lines that share a moving runner keep their own alerts", async () => {
  const s = await scene("Moving", "acme"),
    waits = [
      ...[1, 2, 3].map((n) => job("acme/app", "Build " + n, linux, s.now())),
      ...[1, 2, 3].map((n) => job("acme/app", "Train " + n, gpu, s.now())),
    ],
    jobs = [...waits];
  let on = null;
  for (let m = 0; m < 20; m++) {
    if (m % 4 === 0) {
      if (on) finish(on, s.now());
      jobs.push(
        (on = start(job("acme/app", "Quick", linux, s.now()), "box", s.now())),
      );
    }
    await s.play(1, "acme", [busy("box", gpu)], jobs);
  }
  assert.equal(opened(s).length, 2);
});

test("a yes to names counts for one account, with and without scripts", async () => {
  const s = await scene("Consent", "acme"),
    page = async () => (await s.user.get("/connect")).text,
    ticked = (x) => / name="names"[^>]* checked/.test(x),
    word = (x) => /--owner (\S+) --code \S+ --names (\w+)/.exec(x)?.slice(1),
    code = (x) => /--code (\S+) --names/.exec(x)[1];
  // Chosen for one account, and changed to another before it was used. The page still had the tick.
  await s.user.post("/connect", { owner: "birch", names: "1", for: "" });
  let x = await page();
  assert.deepEqual(word(x), ["birch", "on"]);
  assert.match(x, /<input type="hidden" name="for" value="birch">/);
  await s.user.post("/connect", { owner: "cedar", names: "1", for: "birch" });
  x = await page();
  assert.deepEqual(word(x), ["cedar", "off"]);
  assert.equal(ticked(x), false);
  assert.match(
    text({ text: x }),
    /names are off for cedar\. You chose them for birch only\./,
  );
  // A tab that is still about the first account cannot say yes for this one.
  const tick = async (about) =>
    JSON.parse(
      (await s.user.post("/connect/names", { names: "1", for: about })).text,
    );
  assert.equal((await tick("birch")).command, null);
  assert.deepEqual(word(await page()), ["cedar", "off"]);
  assert.match((await tick("cedar")).command, /--owner cedar .* --names on$/);
  // Ticked again for this one, it holds, however the name is written.
  await s.user.post("/connect", { owner: "Cedar", names: "1", for: "cedar" });
  x = await page();
  assert.deepEqual(word(x), ["Cedar", "on"]);
  s.skip(1000);
  const pair = await api(s.base, "pair", {
    code: code(x),
    source: "cedar",
    machine: "shed",
  });
  assert.equal(pair.status, 200);
  // The machine is paired. The next visit starts from nothing.
  x = await page();
  assert.equal(ticked(x), false);
  assert.match(x, /name="for" value=""/);
  assert.match(x, /name="owner"[^>]* value=""/);
  await s.user.post("/connect", { owner: "dogwood", names: "1", for: "" });
  assert.deepEqual(word(await page()), ["dogwood", "on"], "a fresh yes counts");
});

test("Settings says what an older collector left behind, and what happens to what it sends now", async () => {
  const s = await scene("Legacy", "acme"),
    j = {
      ...job("acme/app", "Build", linux, s.now()),
      workflow: "CI",
      branch: "x",
    },
    settings = async () => text(await s.user.get("/settings"));
  await s.play(1, "acme", [busy("solo")], [j]);
  assert.match(
    await settings(),
    /An older collector\. Relay keeps no workflow or branch names from it/,
  );
  // Stored by a Relay that did not ask yet.
  s.relay.db.run("UPDATE jobs SET branch = 'launch/secret'");
  await s.play(1, "acme", [busy("solo")], [j]);
  const page = await settings();
  assert.doesNotMatch(page, /Relay keeps no workflow or branch names/);
  assert.match(
    page,
    /Relay drops the workflow and branch names it sends now, .* 1 job still has names from before\. You can clear them below\./,
  );
  assert.match(page, /The ones stored before that stay until you clear them\./);
  assert.match(page, /On 1 job\. Stored before Relay asked\./);
  await s.user.post("/names/clear", { source: "acme" });
  assert.match(await settings(), /Relay keeps no workflow or branch names/);
  assert.doesNotMatch((await s.user.get("/export")).text, /launch\/secret/);
});

test("Trends keeps two accounts with the same labels apart, and one account reads as before", async () => {
  const s = await scene("Trends", "acme", "birch"),
    at = s.now(),
    jobs = (source, wait, n) =>
      Array.from({ length: n }, (_, i) =>
        ran(
          source + "/app",
          "Build",
          linux,
          "r-" + source,
          at - (i + 1) * HOUR,
          wait * MIN,
          5 * MIN,
        ),
      );
  await s.play(1, "acme", [runner("r-acme", linux)], jobs("acme", 1, 6));
  await s.send.birch(
    [runner("r-birch", ["self-hosted", "macOS"])],
    [
      ...jobs("birch", 30, 6),
      never("birch/app", "Train", cuda, at - HOUR, 3 * HOUR),
    ],
  );
  const h = await s.user.json("/history?days=7"),
    of = (source) =>
      h.pools.find((x) => x.source === source && x.name === "linux + x64");
  assert.equal(h.pools.length, 3);
  assert.deepEqual([of("acme").n, of("acme").wait95], [6, MIN]);
  assert.deepEqual([of("birch").n, of("birch").wait95], [6, 30 * MIN]);
  assert.match(h.finding.text, / in birch waited 3h 0m in total/);
  // acme has an idle runner with these labels. That is no help for birch.
  assert.match(h.finding.todo, /No registered runner in birch has /);
  const t = await scene("One Account", "acme");
  await t.play(1, "acme", [runner("r-acme", linux)], jobs("acme", 30, 6));
  const one = await t.user.json("/history?days=7");
  assert.doesNotMatch(JSON.stringify(one.finding), / in acme/);
});
