import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { request } from "node:http";
import { readFileSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createRelay } from "../saas/server.mjs";
import { publicAddress, validate } from "../saas/notify.mjs";
import { addMonth } from "../saas/billing.mjs";
import { diagnose, duration } from "../lib/diagnosis.js";
import { synced } from "../lib/sync.mjs";
import { fakeGitHub as openGitHub, linux, mac } from "./fake-github.mjs";
import {
  api,
  browser,
  closeAll,
  inbox,
  keep,
  machine,
  password,
  scratch,
  serve,
  stored,
  until,
} from "./saas-kit.mjs";

const MIN = 60000,
  DAY = 86400000;
const { dir, clean } = scratch();
after(clean);
afterEach(closeAll);

const fakeGitHub = async (options) => {
  const hub = await openGitHub(options);
  keep(hub.close);
  return hub;
};
// An in-process server with a clock the test can move.
async function local(options = {}) {
  let ahead = 0;
  const relay = createRelay({
    signup: "open",
    billing: "test",
    allowPrivateWebhooks: true,
    every: 0,
    clock: () => Date.now() + ahead,
    ...options,
  });
  const base = await relay.listen();
  keep(relay.close);
  return {
    relay,
    base,
    now: () => Date.now() + ahead,
    skip: (ms) => (ahead += ms),
    async paired(user, owner = "acme") {
      const { token } = await api(base, "pair", {
        code: await user.code(owner),
        source: owner,
        machine: "closet",
      });
      return token;
    },
  };
}
const runner = (name, labels, status = "online", busy = false) => ({
  name,
  repo: "",
  labels,
  status,
  busy,
});
const queued = (id, name, labels, created, more = {}) => ({
  id,
  repo: "acme/orchard",
  name,
  run: id * 10,
  labels,
  runner: "",
  status: "queued",
  result: null,
  created,
  start: null,
  end: null,
  step: "",
  seen: created,
  ...more,
});
const reading = (at, runners, jobs, more = {}) => ({
  v: 1,
  sent: at,
  observed: at,
  runners,
  jobs: jobs.map((j) => ({ ...j, seen: at })),
  gone: [],
  coverage: { fresh: 1, total: 1, errors: 0, pending: 0, backfill: 0 },
  problem: null,
  ...more,
});

test("the page carries the current diagnosis code", () => {
  const { page, next } = synced();
  assert.equal(page, next, "Run npm run sync");
});

test("each waiting job gets its real cause and next step", () => {
  const now = Date.now(),
    old = now - 25 * 3600000;
  const d = {
    runners: [
      { ...runner("tower", linux, "online", true), since: old },
      { ...runner("closet", [...linux, "gpu"], "offline"), since: old },
      { ...runner("laptop", mac), since: old },
    ],
    queued: [
      queued(1, "GPU", [...linux, "gpu"], old),
      queued(2, "Release", mac, now - 20 * MIN),
      queued(3, "Build", linux, now - 5 * MIN),
      queued(4, "Train", [...linux, "cuda"], now - 1000),
    ],
    running: [],
    events: { arrivals: 1, starts: 1, cancellations: 0 },
  };
  const { causes, state, verdict, oldest, actions } = diagnose(d, now);
  assert.deepEqual(
    [1, 2, 3, 4].map((id) => causes.get(id).kind),
    ["offline", "undispatched", "busy", "unmatched"],
  );
  assert.match(causes.get(1).title, /closet is offline and is the only match/);
  assert.equal(causes.get(1).command, "sudo ./svc.sh start");
  assert.match(causes.get(4).title, /No runner has `cuda`/);
  assert.match(causes.get(3).why, /closet also matches but is offline/);
  // Balanced flow must not hide a day-old blocked job.
  assert.equal(state, "blocked");
  assert.match(verdict, /3 can’t start/);
  assert.equal(duration(oldest), "1d 1h");
  assert.equal(actions[0].kind, "offline");
});

test("a runner registered to one repository does not match jobs elsewhere", () => {
  const now = Date.now();
  const d = {
    runners: [{ ...runner("pi", linux), repo: "acme/other" }],
    queued: [queued(1, "Build", linux, now)],
    running: [],
    events: { arrivals: 0, starts: 0, cancellations: 0 },
  };
  const x = diagnose(d, now).causes.get(1);
  assert.equal(x.kind, "unmatched");
  assert.match(x.title, /No runner serves acme\/orchard/);
});

test("sign-up is closed and billing is off unless switched on", async () => {
  const relay = createRelay({ every: 0 }),
    base = await relay.listen(),
    b = browser(base);
  keep(relay.close);
  assert.equal(
    (await b.post("/signup", { name: "A", email: "a@example.test", password }))
      .status,
    403,
  );
  assert.match((await b.get("/signup")).text, /Sign-up is closed/);
});

test("signed-out visitors, other sites and forged forms get nothing", async () => {
  const { relay, base } = await local(),
    out = browser(base);
  for (const path of ["/fleet", "/history"])
    assert.equal((await out.get(path)).status, 401);
  for (const path of [
    "/alerts",
    "/settings",
    "/plan",
    "/connect",
    "/export",
    "/checkout",
    "/test-controls",
  ]) {
    const r = await out.get(path);
    assert.equal(r.status, 303);
    assert.equal(r.to, "/signin");
  }
  assert.match((await out.get("/")).text, /Start 14-day trial/);
  assert.equal((await out.post("/plan/cancel")).to, "/signin");
  assert.equal((await api(base, "observe", {})).status, 401);
  assert.equal((await api(base, "observe", {}, "x".repeat(43))).status, 401);

  const a = await browser(base).join("Acme House");
  assert.equal(
    (await a.post("/plan/cancel", {}, { origin: "https://evil.example" }))
      .status,
    403,
  );
  assert.equal(
    (await a.post("/plan/cancel", {}, { "sec-fetch-site": "cross-site" }))
      .status,
    403,
  );
  assert.equal((await a.post("/plan/cancel", { csrf: "wrong" })).status, 403);
  const status = await new Promise((ok) =>
    request(base, { headers: { host: "evil.example" } }, (r) =>
      ok(r.resume().statusCode),
    ).end(),
  );
  assert.equal(status, 421, "another host name cannot be pointed at Relay");
  assert.equal(
    (
      await browser(base).post("/signin", {
        email: a.email,
        password: "not the password",
      })
    ).status,
    401,
  );
  const cookie = a.cookie();
  await a.post("/signout");
  const replay = await fetch(base + "/fleet", { headers: { cookie } });
  assert.equal(replay.status, 401, "a signed-out session cannot be reused");
});

test("a recovery code works once and signs out other browsers", async () => {
  const { relay, base } = await local(),
    a = await browser(base).join("Acme House"),
    other = browser(base),
    next = "another long password";
  const r = await other.post("/recover", {
    email: a.email,
    recovery: a.recovery.toLowerCase(),
    password: next,
  });
  assert.equal(r.status, 200);
  assert.equal((await a.get("/fleet")).status, 401);
  assert.equal(
    (
      await browser(base).post("/recover", {
        email: a.email,
        recovery: a.recovery,
        password,
      })
    ).status,
    401,
  );
  assert.equal(
    (await browser(base).post("/signin", { email: a.email, password: next }))
      .to,
    "/",
  );
});

test("two households run the real collector end to end and never see each other", async () => {
  const server = await serve({ RELAY_DB: join(dir, "two.sqlite") });
  const now = Date.now();
  const acme = await fakeGitHub({
      owner: "acme-home",
      token: "github_pat_acme_secret",
    }),
    birch = await fakeGitHub({
      owner: "birch",
      kind: "User",
      token: "github_pat_birch_secret",
    });
  acme.runner("tower", linux, "busy");
  acme.runner("closet", [...linux, "gpu"], "offline");
  acme.job("orchard", "Acme build", linux, {
    created: now - 9 * MIN,
    start: now - 8 * MIN,
    runner: "tower",
    step: "Compile",
  });
  acme.job("orchard", "Acme train", [...linux, "gpu"], {
    created: now - 7 * MIN,
  });
  acme.job("orchard", "Acme odd", [...linux, "cuda"], {
    created: now - 6 * MIN,
  });
  acme.job("orchard", "Hosted lint", ["ubuntu-latest"], { created: now - MIN });
  acme.job("orchard", "Acme test", linux, {
    created: now - 90 * MIN,
    start: now - 80 * MIN,
    end: now - 70 * MIN,
    runner: "tower",
    result: "failure",
  });
  birch.runner("pi", ["self-hosted", "Linux", "ARM64"], "idle", "birch/garden");
  birch.job("garden", "Birch docs", ["self-hosted", "ARM64"], {
    created: now - 2000,
  });

  const a = await browser(server.base).join("Acme House"),
    b = await browser(server.base).join("Birch House"),
    ma = machine(dir, "acme", acme.token),
    mb = machine(dir, "birch", birch.token);
  assert.equal(
    (await a.get("/")).to,
    "/connect",
    "a new household starts at the guided setup",
  );
  const code = await a.code("acme-home");
  const pa = ma.pair(server.base, acme, code);
  assert.equal(await pa.done, 0, pa.out);
  const again = machine(dir, "again", acme.token).pair(server.base, acme, code);
  assert.equal(await again.done, 1);
  assert.match(again.out, /wrong, already used or expired/);
  assert.equal(
    await mb.pair(server.base, birch, await b.code("birch")).done,
    0,
  );
  for (const m of [ma, mb]) {
    const r = m.command("run", "--once");
    assert.equal(await r.done, 0, r.out);
    assert.match(r.out, /Sent/);
  }
  const da = await a.json("/fleet"),
    db = await b.json("/fleet");
  assert.deepEqual(
    da.queued.map((j) => j.name),
    ["Acme train", "Acme odd"],
  );
  assert.deepEqual(
    da.running.map((j) => j.step),
    ["Compile"],
  );
  assert.deepEqual(
    da.recent.map((j) => j.result),
    ["failure"],
    "a job that finished before pairing is filled in",
  );
  assert.deepEqual(da.runners.map((r) => r.name).sort(), ["closet", "tower"]);
  assert.deepEqual(
    db.queued.map((j) => j.name),
    ["Birch docs"],
  );
  assert.deepEqual(
    db.runners.map((r) => [r.name, r.repo]),
    [["pi", "birch/garden"]],
  );
  assert.doesNotMatch(JSON.stringify(da), /birch/i);
  assert.doesNotMatch(JSON.stringify(db), /acme/i);
  assert.equal(da.incomplete, false);

  // Every household page and object refuses the other household, even with the exact identifier.
  await a.post("/channels", { kind: "json", url: "http://127.0.0.1:9/" });
  const settings = (await a.get("/settings")).text,
    alerts = (await a.get("/alerts")).text;
  const targets = [
    [
      "/collectors/" + /collectors\/([\w-]{36})/.exec(settings)[1] + "/revoke",
      "post",
    ],
    [
      "/channels/" + /channels\/([\w-]{36})/.exec(settings)[1] + "/remove",
      "post",
    ],
    [
      "/channels/" + /channels\/([\w-]{36})/.exec(settings)[1] + "/test",
      "post",
    ],
    ["/alerts/" + /alerts\/([\w-]{36})/.exec(alerts)[1], "get"],
    ["/alerts/" + /alerts\/([\w-]{36})/.exec(alerts)[1] + "/mute", "post"],
  ];
  for (const [path, how] of targets)
    assert.equal((await b[how](path)).status, 404, path);
  assert.doesNotMatch((await b.get("/export")).text, /acme/i);
  assert.match((await a.get("/export")).text, /Acme train/);

  // GitHub only ever sees reads. Relay never sees the token.
  assert.ok(acme.requests.every((r) => r.method === "GET"));
  assert.ok(acme.requests.every((r) => r.auth === "Bearer " + acme.token));
  assert.doesNotMatch(
    readFileSync(join(dir, "two.sqlite")).toString("latin1"),
    /github_pat_/,
  );
  assert.doesNotMatch(
    readFileSync(join(dir, "two.sqlite-wal")).toString("latin1"),
    /github_pat_/,
  );
  assert.equal(statSync(join(dir, "two.sqlite")).mode & 0o077, 0);
  assert.equal(statSync(join(ma.home, "config.json")).mode & 0o077, 0);

  // Disconnecting takes effect on the next request and leaves the other household alone.
  await a.post(targets[0][0]);
  const cut = ma.command("run");
  assert.equal(await cut.done, 0);
  assert.match(cut.out, /no longer connected/);
  assert.equal(await mb.command("run", "--once").done, 0);
  assert.equal((await a.json("/fleet")).at, null);
  assert.ok(
    (await a.json("/history")).period.now.n >= 1,
    "history outlives the connection",
  );
});

test("a killed server restarts with sessions, history and open alerts, and the collector carries on", async () => {
  const path = join(dir, "restart.sqlite"),
    hub = await fakeGitHub({ owner: "acme", token: "t1" }),
    box = await inbox();
  let server = await serve({ RELAY_DB: path });
  const port = new URL(server.base).port,
    a = await browser(server.base).join("Acme House");
  hub.runner("tower", linux, "busy");
  const live = hub.job("orchard", "Build", linux, {
    created: Date.now() - 5000,
    start: Date.now() - 4000,
    runner: "tower",
  });
  const train = hub.job("orchard", "Train", [...linux, "cuda"], {
    created: Date.now() - 3000,
  });
  const m = machine(dir, "restart", hub.token);
  await a.post("/channels", { kind: "json", url: box.url });
  assert.equal(box.got[0].json().event, "test");
  assert.equal(await m.pair(server.base, hub, await a.code("acme")).done, 0);
  const collector = m.command("run");
  await until(() => box.got.some((x) => x.json().event === "opened"));
  assert.match(box.got.at(-1).json().title, /No runner has cuda/);
  // The alert has arrived, but only its record makes it done. Killing sooner is a different case, with its own test.
  await until(
    () =>
      stored(path, "SELECT delivered FROM deliveries WHERE event = 'opened'")
        ?.delivered,
  );

  await server.stop("SIGKILL");
  // Work finishes while Relay is down.
  live.end = Date.now();
  await collector.until(/could not be reached/);
  server = await serve({ RELAY_DB: path, PORT: port });
  await until(async () =>
    (await a.json("/fleet")).recent?.some((j) => j.name === "Build"),
  );
  const d = await a.json("/fleet");
  assert.deepEqual(
    d.queued.map((j) => j.name),
    ["Train"],
  );
  assert.equal(
    box.got.filter((x) => x.json().event === "opened").length,
    1,
    "the same problem is not sent twice",
  );

  train.start = Date.now();
  train.runner = "tower";
  await until(() => box.got.some((x) => x.json().event === "resolved"));
  assert.equal(box.got.filter((x) => x.json().event === "resolved").length, 1);

  // The collector itself can be killed and restarted without losing its place.
  await collector.stop("SIGKILL");
  const back = m.command("run");
  await back.until(/Sent/);
  await back.stop();
  assert.ok(
    hub.unchanged > 0,
    "unchanged GitHub answers are not downloaded again",
  );
});

test("the collector reports a rejected token, stops using it, and resumes when it is replaced", async () => {
  const { relay, base } = await local(),
    hub = await fakeGitHub({ owner: "acme", token: "good" }),
    a = await browser(base).join("Acme House"),
    m = machine(dir, "token", "good");
  hub.runner("tower", linux);
  hub.job("orchard", "Build", linux, {});
  assert.equal(await m.pair(base, hub, await a.code("acme")).done, 0);
  const c = m.command("run");
  await c.until(/Sent/);
  hub.token = "rotated";
  await c.until(/GitHub rejected the token/);
  const used = hub.requests.length;
  await new Promise((ok) => setTimeout(ok, 700));
  assert.ok(hub.requests.length <= used + 1, "a rejected token is not retried");
  await until(async () =>
    /can’t read acme/.test((await a.get("/alerts")).text),
  );
  writeFileSync(m.file, "rotated");
  await until(async () =>
    /Nothing needs you/.test((await a.get("/alerts")).text),
  );
  await c.stop();

  hub.deny.add("/actions/runners");
  const check = m.command("check");
  assert.equal(await check.done, 1);
  assert.match(check.out, /organisation permission Self-hosted runners/);
  hub.deny.clear();
  const gone = m.command("disconnect");
  assert.equal(await gone.done, 0);
  assert.match((await a.get("/settings")).text, /No machine is connected/);
});

test("re-runs, deleted runs and ghosts never linger in the queue", async () => {
  const { relay, base } = await local(),
    hub = await fakeGitHub({ owner: "acme", token: "t" }),
    a = await browser(base).join("Acme House"),
    m = machine(dir, "rerun", "t");
  hub.runner("tower", linux, "busy");
  const first = hub.job("orchard", "Build", linux, {}),
    doomed = hub.job("orchard", "Doomed", linux, {});
  assert.equal(await m.pair(base, hub, await a.code("acme")).done, 0);
  await m.command("run", "--once").done;
  assert.equal((await a.json("/fleet")).queued.length, 2);
  // A re-run replaces the job. The other run is deleted, and the collector loses its memory.
  first.run.jobs = [];
  hub.job("orchard", "Build again", linux, { run: first.run });
  hub.repos.get("orchard").delete(doomed.run.id);
  writeFileSync(join(m.home, "state.json"), "{}");
  relay.db.run("UPDATE jobs SET seen = seen - 120000");
  await m.command("run", "--once").done;
  await m.command("run", "--once").done;
  assert.deepEqual(
    (await a.json("/fleet")).queued.map((j) => j.name),
    ["Build again"],
  );
});

test("alerts: one per cause, frozen by partial or silent data, recovered on evidence", async () => {
  const box = await inbox(),
    t = await local(),
    a = await browser(t.base).join("Acme House"),
    token = await t.paired(a);
  await a.post("/channels", { kind: "json", url: box.url });
  const secret =
    /<summary>Signing secret<\/summary><div class="command"><pre tabindex="0"><code>([^<]+)/.exec(
      (await a.get("/settings")).text,
    )[1];
  const send = async (runners, jobs, more) => {
    const r = await api(
      t.base,
      "observe",
      reading(t.now(), runners, jobs, more),
      token,
    );
    assert.equal(r.status, 200, JSON.stringify(r));
    await t.relay.tick();
  };
  const events = () =>
    box.got
      .map((x) => x.json())
      .filter((x) => x.event !== "test")
      .map((x) => [x.event, x.incident.kind]);
  const start = t.now(),
    gpu = queued(1, "Train", [...linux, "gpu"], start),
    build = queued(2, "Build", linux, start);
  const up = [
      runner("tower", linux, "online", true),
      runner("closet", [...linux, "gpu"]),
    ],
    down = [up[0], runner("closet", [...linux, "gpu"], "offline")];

  await send(up, [build]);
  t.skip(MIN);
  await send(down, [gpu, build]);
  assert.deepEqual(events(), [], "a two-minute blip is not a problem yet");
  t.skip(3 * MIN);
  await send(down, [gpu, build]);
  assert.deepEqual(events(), [["opened", "offline"]]);
  const got = box.got.at(-1),
    stamp = got.headers["x-relay-timestamp"];
  assert.equal(
    got.headers["x-relay-signature"],
    "sha256=" +
      createHmac("sha256", secret)
        .update(stamp + "." + got.body)
        .digest("hex"),
  );
  for (let i = 0; i < 5; i++) {
    t.skip(MIN);
    await send(down, [gpu, build]);
  }
  assert.equal(events().length, 1, "still one message");

  // A partial reading that does not mention the job proves nothing.
  t.skip(4 * MIN);
  await send(down, [], {
    coverage: { fresh: 0, total: 1, errors: 1, pending: 0, backfill: 0 },
  });
  assert.equal(events().length, 1);
  assert.match((await a.get("/alerts")).text, /1 problem open/);
  assert.equal((await a.json("/fleet")).incomplete, true);

  // The runner returns. Recovery waits two minutes in case it flaps.
  t.skip(MIN);
  await send(up, [gpu, build]);
  assert.equal(events().length, 1);
  t.skip(MIN);
  await send(up, [
    { ...gpu, status: "in_progress", runner: "closet", start: t.now() },
    build,
  ]);
  t.skip(90000);
  await send(up, [
    { ...gpu, status: "in_progress", runner: "closet", start: t.now() },
    build,
  ]);
  assert.deepEqual(
    events().slice(1),
    [["resolved", "offline"]].concat(events().slice(2)),
  );

  // A long wait on a busy pool.
  t.skip(10 * MIN);
  const full = up.map((r) => ({ ...r, busy: true }));
  await send(full, [build]);
  assert.deepEqual(events().at(-1), ["opened", "wait"]);

  // Silence raises its own alert and freezes the rest.
  t.skip(11 * MIN);
  await t.relay.tick();
  await t.relay.tick();
  assert.deepEqual(events().at(-1), ["opened", "silent"]);
  const n = events().length;
  t.skip(5 * MIN);
  await t.relay.tick();
  assert.equal(events().length, n);
  await send(up, [
    {
      ...build,
      status: "completed",
      result: "success",
      runner: "tower",
      start: t.now() - MIN,
      end: t.now(),
    },
  ]);
  assert.deepEqual(events().slice(n).sort(), [
    ["resolved", "silent"],
    ["resolved", "wait"],
  ]);

  // A label nobody has is reported at once. Muting stops everything after that.
  await (t.skip(MIN),
  send(up, [queued(3, "Odd", [...linux, "cuda"], t.now())]));
  assert.deepEqual(events().at(-1), ["opened", "unmatched"]);
  const id = /href="\/alerts\/([\w-]{36})"/.exec(
    (await a.get("/alerts")).text,
  )[1];
  assert.match(
    (await a.get("/alerts/" + id)).text,
    /Alert sent to Signed webhook/,
  );
  await a.post("/alerts/" + id + "/mute");
  const quiet = events().length;
  t.skip(MIN);
  await send(up, []);
  t.skip(4 * MIN);
  await send(up, [], { gone: [3] });
  assert.equal(events().length, quiet);
  assert.match((await a.get("/alerts")).text, /Nothing needs you/);
});

test("a stalled job is told apart from a lost runner", async () => {
  const t = await local(),
    a = await browser(t.base).join("Acme House"),
    token = await t.paired(a),
    now = t.now();
  const done = Array.from({ length: 25 }, (_, i) =>
    queued(100 + i, "Build", linux, now - DAY - i * MIN, {
      status: "completed",
      result: "success",
      runner: "tower",
      start: now - DAY - i * MIN,
      end: now - DAY - i * MIN + 10 * MIN,
    }),
  );
  const slow = queued(1, "Build", linux, now - 40 * MIN, {
      status: "in_progress",
      runner: "tower",
      start: now - 39 * MIN,
      step: "Compile",
    }),
    lost = queued(2, "Deploy", linux, now - 5 * MIN, {
      status: "in_progress",
      runner: "closet",
      start: now - 4 * MIN,
    });
  await api(
    t.base,
    "observe",
    reading(
      now,
      [
        runner("tower", linux, "online", true),
        runner("closet", linux, "offline"),
      ],
      [...done, slow, lost],
    ),
    token,
  );
  const page = (await a.get("/alerts")).text;
  assert.match(page, /Build is running far longer than usual/);
  assert.match(page, /19 of 20 past runs finished within 10m 0s/);
  assert.match(page, /closet went offline while running Deploy/);
});

test("delivery retries what may pass, stops on refusals and says so", async () => {
  const box = await inbox(),
    t = await local(),
    a = await browser(t.base).join("Acme House"),
    token = await t.paired(a);
  await a.post("/channels", { kind: "ntfy", url: box.url + "/home-topic" });
  assert.match(
    (await a.get("/settings")).text,
    /Test delivered to your ntfy topic/,
  );
  assert.equal(box.got[0].path, "/home-topic");
  box.answer = 503;
  await api(
    t.base,
    "observe",
    reading(
      t.now(),
      [runner("tower", linux)],
      [queued(1, "Odd", [...linux, "cuda"], t.now())],
    ),
    token,
  );
  await until(() => box.got.length === 2);
  await until(async () => /answered 503/.test((await a.get("/settings")).text));
  await t.relay.tick();
  assert.equal(box.got.length, 2, "it waits before trying again");
  box.answer = 200;
  t.skip(MIN);
  await t.relay.tick();
  assert.equal(box.got.length, 3);
  assert.equal(
    Buffer.from(
      /\?B\?(.+)\?=/.exec(box.got[2].headers.title)[1],
      "base64",
    ).toString(),
    "No runner has cuda",
  );
  box.answer = 404;
  await a.post(
    "/channels/" +
      /channels\/([\w-]{36})/.exec((await a.get("/settings")).text)[1] +
      "/test",
  );
  assert.match(
    (await a.get("/settings")).text,
    /failed\. The address answered 404/,
  );
});

test("a hosted server will not post into private networks", async () => {
  for (const x of [
    "127.0.0.1",
    "10.1.2.3",
    "192.168.1.4",
    "169.254.169.254",
    "100.64.0.1",
    "::1",
    "fd00::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    "2002:7f00:1::",
  ])
    assert.equal(publicAddress(x), false, x);
  assert.ok(publicAddress("1.1.1.1") && publicAddress("2606:4700::1111"));
  assert.throws(
    () => validate("json", "https://127.0.0.1/x", false),
    /private network/,
  );
  assert.throws(() => validate("json", "http://example.com/x", false), /https/);
  const t = await local({ allowPrivateWebhooks: false }),
    a = await browser(t.base).join("Acme House");
  // localhost only resolves to a private address, so the check has to happen on the connection.
  await a.post("/channels", { kind: "json", url: "https://localhost:9/" });
  assert.match(
    (await a.get("/settings")).text,
    /can’t reach home or private network addresses/,
  );
});

test("subscription: trial, decline, renewal, late payment, cancel, resume, end, restart and erasure", async () => {
  const t = await local(),
    a = await browser(t.base).join("Acme House"),
    token = await t.paired(a),
    plan = async () => (await a.get("/plan")).text,
    skip = async (...days) => {
      for (const d of days)
        assert.equal(
          (await a.post("/test-controls/skip", { days: d })).status,
          303,
        );
    };
  const send = () => (
    t.skip(1000),
    api(
      t.base,
      "observe",
      reading(
        t.now(),
        [runner("tower", linux)],
        [
          queued(1, "Build", linux, t.now(), {
            status: "completed",
            result: "success",
            runner: "tower",
            start: t.now(),
            end: t.now(),
          }),
        ],
      ),
      token,
    )
  );
  assert.match(await plan(), /Free trial, 14 days left/);
  assert.equal((await send()).status, 200);
  assert.equal((await a.post("/checkout", { card: "declines" })).status, 402);
  assert.match(await plan(), /Free trial/);
  assert.equal((await a.post("/checkout", { card: "works" })).to, "/plan");
  assert.match(await plan(), /Active\. US\$5 renews on/);
  await a.post("/checkout", { card: "works" });
  assert.equal(
    t.relay.bills
      .payments(t.relay.db.get("SELECT id FROM workspaces").id)
      .filter((p) => p.ok).length,
    1,
    "no double charge",
  );

  // Renewal, then a decline, a grace period that still collects, and recovery.
  await skip(31, 14);
  assert.match(await plan(), /Renewal/);
  await a.post("/test-controls/card", { card: "declines" });
  await skip(31);
  assert.match(await plan(), /Payment declined/);
  assert.equal((await send()).status, 200);
  await a.post("/checkout", { card: "works" });
  assert.match(await plan(), /Active/);

  // Cancelling keeps what was paid for, can be undone, then ends.
  await a.post("/plan/cancel");
  assert.match(await plan(), /Everything keeps working until/);
  assert.equal((await send()).status, 200);
  await a.post("/plan/resume");
  assert.match(await plan(), /Active/);
  await a.post("/plan/cancel");
  const paid = t.relay.db.get("SELECT count(*) n FROM payments WHERE ok = 1").n;
  await skip(31, 14);
  assert.match(await plan(), /Your plan has ended/);
  const refused = await send();
  assert.equal(refused.status, 402);
  assert.match(
    (await a.get("/export")).text,
    /Build/,
    "history stays readable",
  );
  assert.equal(
    t.relay.db.get("SELECT count(*) n FROM payments WHERE ok = 1").n,
    paid,
    "nothing is charged after cancelling",
  );

  // Restart within the 30 days, and the same collector and history carry on.
  await a.post("/checkout", { card: "works" });
  assert.equal((await send()).status, 200);
  assert.equal((await a.json("/history")).period.now.n, 1);

  // Let it lapse for good.
  await a.post("/plan/cancel");
  await skip(31, 31, 31);
  assert.match(await plan(), /History has been erased/);
  for (const table of [
    "jobs",
    "runners",
    "spans",
    "samples",
    "incidents",
    "collectors",
    "channels",
  ])
    assert.equal(t.relay.db.get("SELECT count(*) n FROM " + table).n, 0, table);
});

test("an unpaid plan ends after a week of retries, even if the server was off", async () => {
  const path = join(dir, "lapse.sqlite");
  let t = await local({ path });
  const a = await browser(t.base).join("Acme House");
  await a.post("/checkout", { card: "works" });
  await a.post("/test-controls/card", { card: "declines" });
  await t.relay.close();
  t = await local({ path });
  t.skip(60 * DAY);
  const ws = t.relay.db.get("SELECT id FROM workspaces").id,
    s = t.relay.bills.advance(ws, t.now());
  assert.equal(s.status, "ended");
  const tries = t.relay.bills.payments(ws);
  assert.equal(
    tries.filter((p) => !p.ok).length,
    4,
    "one renewal and three retries",
  );
  t.relay.bills.advance(ws, t.now());
  assert.equal(t.relay.bills.payments(ws).length, tries.length);
  await t.relay.close();
  assert.equal(
    new Date(addMonth(Date.UTC(2027, 0, 31))).toISOString().slice(0, 10),
    "2027-02-28",
  );
});

test("history shows the bottleneck, downtime and whether a change helped", async () => {
  const t = await local(),
    a = await browser(t.base).join("Acme House"),
    token = await t.paired(a);
  t.skip(-6 * DAY);
  let id = 1;
  const batch = (wait) =>
    Array.from({ length: 8 }, (_, i) => {
      const end = t.now() - (i + 1) * 3600000;
      return queued(id++, "Train", [...linux, "gpu"], end - 10 * MIN - wait, {
        status: "completed",
        result: i ? "success" : "failure",
        runner: "closet",
        start: end - 10 * MIN,
        end,
      });
    });
  const gpu = [...linux, "gpu"];
  let r = await api(
    t.base,
    "observe",
    reading(t.now(), [runner("closet", gpu)], batch(2 * 3600000)),
    token,
  );
  assert.equal(r.status, 200, JSON.stringify(r));
  t.skip(MIN);
  await api(
    t.base,
    "observe",
    reading(
      t.now(),
      [runner("closet", gpu, "offline"), runner("attic", gpu)],
      [],
    ),
    token,
  );
  for (let i = 0; i < 60; i++) {
    t.skip(2 * MIN);
    if (i % 20 === 19) t.relay.db.run("DELETE FROM samples");
    await api(
      t.base,
      "observe",
      reading(
        t.now(),
        [runner("closet", gpu, "offline"), runner("attic", gpu)],
        [],
      ),
      token,
    );
  }
  t.skip(2 * DAY);
  await api(
    t.base,
    "observe",
    reading(t.now(), [runner("closet", gpu), runner("attic", gpu)], batch(MIN)),
    token,
  );
  const h = await a.json("/history");
  assert.equal(h.pools[0].name, "gpu + linux + x64");
  assert.equal(h.period.now.failed, 2);
  const closet = h.runners.find((x) => x.name === "closet");
  assert.ok(
    Math.abs(closet.down - 2 * 3600000) < 5000,
    "the two-day gap without readings is not counted as downtime",
  );
  const joined = h.changes.find((c) => c.title === "attic joined");
  assert.ok(joined.enough);
  assert.ok(joined.before.wait95 > 60 * MIN && joined.after.wait95 <= 2 * MIN);
  assert.match(h.finding.title, /`gpu`/);
  await a.post("/changes", { title: "Moved nightly builds" });
  assert.equal(
    (await a.json("/history")).changes[0].title,
    "Moved nightly builds",
  );
});

test("uploads are bounded, typed, ordered and corrected for a wrong clock", async () => {
  const t = await local(),
    a = await browser(t.base).join("Acme House"),
    token = await t.paired(a),
    now = t.now(),
    good = reading(now, [runner("tower", linux)], []);
  for (const bad of [
    { ...good, v: 2 },
    { ...good, jobs: [{ id: "1" }] },
    { ...good, jobs: [queued(1, "x\u0000", linux, now)] },
    { ...good, jobs: [queued(1, "x", linux, now, { repo: "../etc" })] },
    { ...good, runners: Array(1001).fill(runner("a", [])) },
  ])
    assert.equal((await api(t.base, "observe", bad, token)).status, 400);
  assert.equal((await api(t.base, "observe", good, token)).status, 200);
  assert.equal((await api(t.base, "observe", good, token)).status, 409);
  t.skip(MIN);
  const wrong = t.now() - 3 * 3600000;
  assert.equal(
    (
      await api(
        t.base,
        "observe",
        { ...good, sent: wrong, observed: wrong },
        token,
      )
    ).status,
    200,
  );
  const d = await a.json("/fleet");
  assert.ok(Math.abs(d.observed - t.now()) < 5000);
  assert.match(d.problems[0].message, /clock is off/);
  // A wrong clock is not an access problem, and does not keep one open.
  const denied = { code: "runners", message: "The token can’t list runners." };
  t.skip(MIN);
  await api(
    t.base,
    "observe",
    reading(t.now(), null, [], { problem: denied }),
    token,
  );
  assert.match((await a.get("/alerts")).text, /1 problem open/);
  t.skip(MIN);
  const late = t.now() - 3 * 3600000;
  await api(t.base, "observe", { ...good, sent: late, observed: late }, token);
  assert.match((await a.get("/alerts")).text, /Nothing needs you/);
  // Names are data, never markup.
  t.skip(MIN);
  await api(
    t.base,
    "observe",
    reading(
      t.now(),
      [runner("<img src=x>", linux)],
      [queued(5, "<script>alert(1)</script>", ["self-hosted", "<b>"], t.now())],
    ),
    token,
  );
  assert.doesNotMatch(
    (await a.get("/alerts")).text + (await a.get("/settings")).text,
    /<img src=x>|<script>alert|<b>&lt;b|`<b>/,
  );
});

test("deleting a household removes everything and disconnects its machine", async () => {
  const t = await local(),
    a = await browser(t.base).join("Acme House"),
    b = await browser(t.base).join("Birch House"),
    token = await t.paired(a);
  await api(
    t.base,
    "observe",
    reading(
      t.now(),
      [runner("tower", linux)],
      [queued(1, "Odd", ["self-hosted", "x"], t.now())],
    ),
    token,
  );
  assert.equal((await a.post("/delete", { current: "wrong" })).status, 303);
  assert.equal((await a.get("/fleet")).status, 200);
  assert.match(
    (await a.post("/delete", { current: password })).text,
    /Household deleted/,
  );
  for (const table of ["jobs", "runners", "incidents", "collectors"])
    assert.equal(t.relay.db.get("SELECT count(*) n FROM " + table).n, 0);
  assert.equal(t.relay.db.get("SELECT count(*) n FROM users").n, 1);
  assert.equal((await b.get("/fleet")).status, 200);
  t.skip(MIN);
  assert.equal(
    (await api(t.base, "observe", reading(t.now(), [], []), token)).status,
    401,
  );
});

test("nothing served to households carries the owner’s details", async () => {
  const t = await local(),
    a = await browser(t.base).join("Acme House"),
    token = await t.paired(a);
  await api(
    t.base,
    "observe",
    reading(t.now(), [runner("mint-one", linux)], []),
    token,
  );
  const paths = [
    "/",
    "/connect",
    "/alerts",
    "/settings",
    "/plan",
    "/checkout",
    "/test-controls",
    "/fleet",
    "/history",
    "/style.css",
    "/app.js",
    "/art.js",
    "/collector.mjs",
  ];
  for (const path of paths) {
    const r = await a.get(path);
    assert.equal(r.status, 200, path);
    assert.doesNotMatch(
      r.text,
      /owner@example|homelab-stack|fleety|fractal|effizen|optiplex 7000|cloudflareaccess|vercel|qwen4-|simulated replay<\/a>/i,
      path,
    );
  }
  assert.match((await a.get("/")).text, /const privateMachines = \{\};/);
  assert.match(
    (await a.get("/")).headers.get("content-security-policy"),
    /script-src 'self' 'nonce-/,
  );
  assert.equal((await a.get("/replay")).status, 404);
});

test("the service entry restarts the collector and holds no credentials", async () => {
  const { base } = await local(),
    hub = await fakeGitHub({ owner: "acme", token: "service-secret" }),
    a = await browser(base).join("Acme House"),
    m = machine(dir, "service", hub.token);
  hub.runner("tower", linux);
  hub.job("orchard", "Build", linux, {});
  const early = m.command("run");
  assert.equal(await early.done, 1);
  assert.match(early.out, /not paired yet/);
  assert.equal(await m.pair(base, hub, await a.code("acme")).done, 0);
  const s = m.command("service");
  assert.equal(await s.done, 0, s.out);
  if (process.platform === "win32") return;
  const file = readFileSync(/Wrote (\S+)/.exec(s.out)[1], "utf8");
  assert.ok(file.includes("relay-collector.mjs") && file.includes(m.home));
  assert.match(file, /KeepAlive|Restart=on-failure/);
  assert.doesNotMatch(file, /service-secret/);
  assert.match(s.out, /Restart it:/);
});

test("one household can watch two GitHub accounts without mixing their runners", async () => {
  const t = await local(),
    a = await browser(t.base).join("Acme House"),
    one = await t.paired(a, "acme"),
    two = await t.paired(a, "birch");
  await api(
    t.base,
    "observe",
    reading(t.now(), [runner("tower", linux)], []),
    one,
  );
  await api(
    t.base,
    "observe",
    reading(
      t.now(),
      [runner("pi", mac)],
      [queued(1, "Docs", linux, t.now(), { repo: "birch/garden" })],
    ),
    two,
  );
  const d = await a.json("/fleet");
  assert.deepEqual(d.runners.map((r) => r.source).sort(), ["acme", "birch"]);
  assert.match(
    (await a.get("/alerts")).text,
    /No runner serves birch\/garden/,
    "acme’s idle Linux runner cannot take birch’s job",
  );
  // Pairing the same account again replaces the old machine.
  await t.paired(a, "acme");
  t.skip(MIN);
  assert.equal(
    (await api(t.base, "observe", reading(t.now(), [], []), one)).status,
    401,
  );
});
