// Drives every household flow in a real browser: real server, real collector, synthetic GitHub.
// Usage: npm run saas:ui -- OUTPUT_DIR [new|rack|house|trust|normal|cause]
// Set RELAY_PLAYWRIGHT and RELAY_CHROMIUM if Playwright is installed somewhere else.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createRelay } from "../saas/server.mjs";
import { parse, record } from "../saas/observations.mjs";
import { fakeGitHub, linux, mac } from "./fake-github.mjs";
import {
  api,
  browser as plain,
  closeAll,
  inbox,
  keep,
  machine,
  password,
  run,
  scratch,
  until,
} from "./saas-kit.mjs";

const out = resolve(process.argv[2] || ".saas/ui"),
  parts = ["new", "rack", "house", "trust", "normal", "cause"],
  part = process.argv[3];
// Each part has its own server, clock and browser, so they run side by side.
if (!part) {
  const runs = parts.map((name) =>
    run(["tests/saas-ui.mjs", out, name], process.env),
  );
  const codes = await Promise.all(runs.map((r) => r.done));
  for (const [i, r] of runs.entries())
    console.log("== " + parts[i] + "\n" + r.out);
  process.exit(codes.every((c) => c === 0) ? 0 : 1);
}
assert.ok(parts.includes(part), "The parts are " + parts.join(", "));

const { chromium } = await import(
  process.env.RELAY_PLAYWRIGHT ||
    "playwright-core"
);
const executablePath =
  process.env.RELAY_CHROMIUM;
mkdirSync(out, { recursive: true });
const MIN = 60000,
  DAY = 86400000,
  gpu = [...linux, "gpu"];

// On a phone the longer parts of Trends start folded.
const unfold = async (p) => {
  await p
    .locator("#days .fold")
    .evaluateAll((all) => all.forEach((e) => (e.open = true)));
};
let ahead = -13 * DAY;
const now = () => Date.now() + ahead;
const { dir, clean } = scratch();
// Account email stops here.
const mail = [];
const relay = createRelay({
  mail: async (to, message) =>
    mail.push({ to, text: message.replace(/=\n/g, "").replace(/=3D/g, "=") }),
  path: dir + "/ui.sqlite",
  signup: "open",
  billing: "test",
  allowPrivateWebhooks: true,
  every: 0,
  clock: now,
});
const base = await relay.listen();
keep(relay.close);
const box = await inbox();

// An established household: two weeks of five-minute readings, sent through the same code as real uploads.
const acorn = await plain(base).join("Acorn House");
await acorn.post("/recovery", { tail: acorn.recovery.slice(-4) });
const pairing = await api(base, "pair", {
  code: await acorn.code("acorn"),
  source: "acorn",
  machine: "closet",
});
const tower = {
    name: "attic-tower",
    repo: "",
    labels: linux,
    status: "online",
    busy: false,
  },
  closet = {
    name: "closet-mini",
    repo: "",
    labels: gpu,
    status: "online",
    busy: false,
  },
  studio = {
    name: "studio-macbook",
    repo: "",
    labels: mac,
    status: "online",
    busy: false,
  };
let id = 5000;
const job = (repo, name, labels, x = {}) => ({
  id: ++id,
  repo: "acorn/" + repo,
  name,
  run: id * 7,
  labels,
  runner: "",
  status: "queued",
  result: null,
  created: now(),
  start: null,
  end: null,
  step: "",
  seen: now(),
  ...x,
});
const ended = (repo, name, labels, runner, wait, run, result = "success") => {
  const end = now() - 1000;
  return job(repo, name, labels, {
    runner,
    status: "completed",
    result,
    created: end - run - wait,
    start: end - run,
    end,
  });
};
const cover = { fresh: 6, total: 6, errors: 0, pending: 0, backfill: 0 };
const reading = (runners, jobs, coverage = cover) => ({
  v: 1,
  sent: now(),
  observed: now(),
  runners,
  jobs: jobs.map((j) => ({ ...j, seen: now() })),
  gone: [],
  coverage,
  problem: null,
});
const store = (body) => {
  const c = relay.db.get(
    "SELECT * FROM collectors WHERE revoked IS NULL AND source = 'acorn'",
  );
  record(relay.db, c, parse(body), now());
};
const send = async (...args) => {
  const r = await api(base, "observe", reading(...args), pairing.token);
  assert.equal(r.status, 200, JSON.stringify(r));
  await relay.tick();
};
if (part === "house") {
  // Older runs, read once by the collector's backfill, so the longer ranges have something to show.
  store(
    reading(
      [tower, closet],
      Array.from({ length: 280 }, (_, i) => {
        const end = now() - DAY - i * 6 * 3600000,
          wait = (4 + (i % 11) + (i > 150 ? 14 : 0)) * MIN;
        return job("orchard", "Build container", linux, {
          runner: "attic-tower",
          status: "completed",
          result: i % 17 ? "success" : "failure",
          created: end - 10 * MIN - wait,
          start: end - 10 * MIN,
          end,
        });
      }),
    ),
  );
  const steps = (13 * DAY) / (4.5 * MIN) - 30;
  // One transaction, because thousands of separate disk commits would take most of the run.
  relay.db.tx(() => {
    for (let i = 0; i < steps; i++) {
      ahead += 4.5 * MIN;
      const day = (i * 4.5 * MIN) / DAY,
        second = day > 6,
        asleep = second && Math.floor(day) !== 8 && day % 1 < 0.25,
        done = [];
      if (i % 20 === 7)
        done.push(
          ended(
            "orchard",
            "Build container",
            linux,
            "attic-tower",
            (second ? 6 : 3) * MIN + (i % 9) * 40000,
            9 * MIN + (i % 5) * 30000,
            i % 160 === 7 ? "failure" : "success",
          ),
        );
      if (i % 45 === 11 && !asleep)
        done.push(
          ended(
            "orchard",
            "GPU tests",
            gpu,
            "closet-mini",
            second ? (70 + (i % 7) * 25) * MIN : 9 * MIN,
            22 * MIN,
            i % 135 === 11 ? "failure" : "success",
          ),
        );
      // Nobody has this label, so these run out of time or patience.
      if (second && i % 640 === 9)
        done.push(
          job("bramble", "Train model", [...linux, "cuda"], {
            status: "completed",
            result: "cancelled",
            created: now() - DAY,
            end: now() - 1000,
          }),
        );
      if (i % 70 === 3)
        done.push(
          ended(
            "bramble",
            "Release iOS",
            mac,
            "studio-macbook",
            40000,
            14 * MIN,
          ),
        );
      const fleet = [
        { ...tower, busy: i % 3 !== 0 },
        { ...closet, status: asleep ? "offline" : "online" },
      ];
      if (day > 4) fleet.push(studio);
      store(reading(fleet, done));
    }
  });
}

const errors = [];
const b = await chromium.launch({ executablePath });
keep(() => b.close());
const report = [];
const note = (...a) => (report.push(a.join(" ")), console.log(...a));

async function visit(width) {
  const context = await b.newContext({
    viewport: { width, height: width === 390 ? 844 : 900 },
    reducedMotion: "reduce",
    permissions: ["clipboard-read", "clipboard-write"],
  });
  const p = await context.newPage();
  p.setDefaultTimeout(20000);
  p.on("pageerror", (e) => errors.push(width + " " + e.message));
  p.on(
    "console",
    (m) =>
      m.type() === "error" &&
      !/40[0-9]|status of/.test(m.text()) &&
      errors.push(width + " " + m.text()),
  );
  await p.route("**/*", (r) =>
    r.request().url().startsWith(base) ? r.continue() : r.abort(),
  );
  p.shot = async (name, full = true) => {
    await p.waitForTimeout(150);
    for (const w of width === 390 ? [320, 390] : [width]) {
      await p.setViewportSize({ width: w, height: width === 390 ? 844 : 900 });
      const over = await p.evaluate(
        () => document.documentElement.scrollWidth - innerWidth,
      );
      assert.ok(over <= 0, `${name} overflows by ${over}px at ${w}`);
    }
    await p.waitForTimeout(60);
    await p.screenshot({ path: `${out}/${width}-${name}.png`, fullPage: full });
    const small = await p.evaluate(() =>
      [
        ...document.querySelectorAll(
          "button, nav a, a.button, a.quiet, summary, input:not([type=hidden], [type=radio])",
        ),
      ]
        .filter((e) => e.offsetParent && e.getBoundingClientRect().height < 24)
        .map((e) => e.textContent.trim().slice(0, 30)),
    );
    assert.deepEqual(small, [], name + " has targets under 24px");
  };
  p.key = () =>
    p.evaluate(
      () =>
        document.activeElement.dataset.key ||
        document.activeElement.id ||
        document.activeElement.textContent.trim().slice(0, 40),
    );
  return p;
}
const widths = [1440, 390];

// A new household, from the front door to its first reading, with the real collector.
const now2 = Date.now;
ahead = 0;
if (part === "new") {
  let turn = 0;
  for (const width of widths) {
    const p = await visit(width),
      owner = "garage" + ++turn,
      hub = await fakeGitHub({ owner, token: "synthetic-token" });
    keep(hub.close);
    const at = now2();
    hub.runner("garage-pc", linux, "busy");
    hub.runner("shelf-pi", ["self-hosted", "Linux", "ARM64"]);
    hub.job("kiln", "Build", linux, {
      created: at - 9 * MIN,
      start: at - 8 * MIN,
      runner: "garage-pc",
      step: "Compile",
    });
    hub.job("kiln", "Package", linux, { created: at - 6 * MIN });
    hub.job("kiln", "Lint", linux, {
      created: at - 60 * MIN,
      start: at - 59 * MIN,
      end: at - 55 * MIN,
      runner: "garage-pc",
    });
    await p.goto(base);
    await p.waitForFunction(() => typeof drawMachine === "function");
    await p.shot("01-landing");
    await p.getByRole("link", { name: "Start 14-day trial" }).click();
    await p.getByLabel("Household name").fill("Garage Lab");
    await p.getByLabel("Email").fill(owner + "@example.test");
    await p.getByLabel("Password").fill(password);
    await p.shot("02-sign-up");
    await p.keyboard.press("Enter");
    await p.getByRole("heading", { name: "Save your recovery code" }).waitFor();
    await p.shot("03-recovery-code");
    const code = await p.locator(".command code").textContent(),
      waiting = p.waitForEvent("download");
    await p.getByRole("link", { name: "Download as a text file" }).click();
    const file = await waiting;
    assert.equal(file.suggestedFilename(), "relay-recovery-code.txt");
    assert.ok(readFileSync(await file.path(), "utf8").includes(code));
    const tail = p.getByLabel("Last 4 characters of the code"),
      confirm = p.getByRole("button", { name: "Confirm and continue" });
    await tail.fill("0000");
    await confirm.click();
    await p.getByRole("alert").waitFor();
    await p.shot("03-recovery-mismatch");
    await tail.fill(code.slice(-4));
    await confirm.click();
    await p.getByText("Recovery code confirmed.").waitFor();
    await p.getByLabel("GitHub account or organisation").fill(owner);
    await p.getByRole("button", { name: "Create pairing code" }).click();
    await p.shot("04-connect");
    const command = await p.locator(".command code").first().textContent();
    const m = machine(dir, owner, hub.token),
      paired = m.pair(base, hub, /--code (\S+)/.exec(command)[1]);
    assert.equal(await paired.done, 0, paired.out);
    await p.getByText("Paired. Waiting for the first reading").waitFor();
    const once = m.command("run", "--once");
    assert.equal(await once.done, 0, once.out);
    await p.getByRole("link", { name: "Open your queue" }).waitFor();
    await p.shot("05-connected");
    await p.getByRole("link", { name: "Open your queue" }).click();
    await p.locator("#queue .row").first().waitFor();
    note(
      width,
      "NEW HOUSEHOLD:",
      (await p.locator("#summary h1").innerText()).replace(/\s+/g, " "),
    );
    await p.shot("06-first-queue");

    // Add a recovery address, prove it, sign out, and get back in without the code.
    await p.goto(base + "/settings");
    await p.getByText("Add a recovery email").click();
    const adding = p.locator('form[action="/mailbox"]');
    await adding
      .getByLabel("Recovery email")
      .fill(owner + "-keys@example.test");
    await adding.getByLabel("Current password").fill(password);
    await adding.getByRole("button", { name: "Send a code" }).click();
    const sent = p.getByLabel("Code sent to " + owner + "-keys@example.test");
    await sent.waitFor();
    await p.shot("08-recovery-email");
    const written = async (pattern) =>
      pattern.exec(
        await until(() => mail.findLast((m) => pattern.test(m.text))?.text),
      )[1];
    await sent.fill(await written(/^([0-9A-Z]{4}-[0-9A-Z]{4})$/m));
    await p.keyboard.press("Enter");
    await p.getByText("You can now recover this account by email.").waitFor();
    await p.getByRole("button", { name: "Sign out" }).click();
    await p.goto(base + "/signin");
    await p.getByRole("link", { name: "Forgot your password?" }).click();
    await p.shot("08-recover");
    await p.getByLabel("Email you sign in with").fill(owner + "@example.test");
    await p.keyboard.press("Enter");
    await p
      .getByRole("heading", { name: "Check your recovery email" })
      .waitFor();
    await p.shot("08-link-sent");
    const link = await written(/(\/reset\?token=\S+)/);
    await p.goto(base + link);
    await p.getByLabel("New password").fill("a new long password");
    await p.shot("08-new-password");
    await p.keyboard.press("Enter");
    await p.getByRole("heading", { name: "Save your recovery code" }).waitFor();
    await p.goto(base + link);
    await p
      .getByRole("heading", { name: "That link no longer works" })
      .waitFor();
    await p.context().close();
  }
}

if (part === "rack") {
  ahead = 0;
  // A full rack: ten runners, 24 waiting, seven running, and one machine registered to three repositories.
  const rackUser = await plain(base).join("Full Rack With A Rather Long Name");
  await rackUser.post("/recovery", { tail: rackUser.recovery.slice(-4) });
  const rackToken = (
    await api(base, "pair", {
      code: await rackUser.code("rack"),
      source: "rack",
      machine: "rack-host",
    })
  ).token;
  const rackFleet = [
    ...Array.from({ length: 7 }, (_, i) => ({
      name:
        ["garage-workstation-threadripper-linux-", "shelf-mini-"][i % 2] +
        (i + 1),
      repo: "",
      labels: linux,
      status: i === 5 ? "offline" : "online",
      busy: i !== 5,
    })),
    ...["app", "site", "blog"].map((repo) => ({
      name: "studio-macbook",
      repo: "rack/" + repo,
      labels: mac,
      status: repo === "blog" ? "offline" : "online",
      busy: repo === "app",
    })),
  ];
  const rackJobs = (at) => [
    ...Array.from({ length: 24 }, (_, i) => ({
      ...job("x", "", i % 6 === 5 ? [...linux, "gpu-" + i] : linux, {
        created: at - (90 - i * 3) * MIN,
      }),
      repo: "rack/a-monorepo-with-a-long-name-" + (i % 5),
      name: `build / integration-tests (ubuntu, node 24, shard ${i + 1} of 24)`,
    })),
    ...rackFleet
      .filter((r) => r.busy)
      .map((r, i) => ({
        ...job("x", "Long build " + (i + 1), r.labels, {
          created: at - 40 * MIN,
          start: at - 35 * MIN,
          runner: r.name,
          status: "in_progress",
          step: "Compile",
        }),
        repo: r.repo || "rack/a-monorepo-with-a-long-name-1",
      })),
    ...Array.from({ length: 20 }, (_, i) => ({
      ...job("x", "Lint " + (i + 1), linux, {
        created: at - (120 + i) * MIN,
        start: at - (118 + i) * MIN,
        end: at - (115 + i) * MIN,
        runner: rackFleet[i % 5].name,
        status: "completed",
        result: i % 7 ? "success" : "failure",
      }),
      repo: "rack/a-monorepo-with-a-long-name-2",
    })),
  ];
  const rackSend = async (runners, jobs) => {
    const r = await api(base, "observe", reading(runners, jobs), rackToken);
    assert.equal(r.status, 200, JSON.stringify(r));
  };
  await rackSend(rackFleet, rackJobs(now()));
  const rackPages = [];
  for (const width of widths) {
    const p = await visit(width);
    rackPages.push([width, p]);
    await p.goto(base + "/signin");
    await p.getByLabel("Email").fill(rackUser.email);
    await p.getByLabel("Password").fill(password);
    await p.keyboard.press("Enter");
    await p.locator("#queue .row").first().waitFor();
    await p.shot("40-rack-first-view", false);
    await p.shot("40-rack");
    note(
      width,
      "FULL RACK: page",
      await p.evaluate(() => document.documentElement.scrollHeight),
      "px, first runner at",
      await p
        .locator(".machine")
        .first()
        .evaluate((e) => Math.round(e.getBoundingClientRect().top + scrollY)),
      "px,",
      (await p.locator("#actions h2").allInnerTexts()).join(" | "),
    );
    assert.match(
      await p.locator("#actions .act").first().innerText(),
      /20 jobs, oldest/,
      "the backlog comes before single jobs",
    );
    assert.ok(
      (await p
        .locator(".machine .pair em")
        .evaluateAll((all) =>
          Math.max(...all.map((e) => e.getBoundingClientRect().height)),
        )) < 24,
      "a status never wraps",
    );
    // On a phone the two oldest come first, and the causes follow right after them.
    const first = width === 390 ? 2 : 8;
    assert.equal(await p.locator("#queue .row").count(), first);
    const all = p.getByRole("button", { name: "Show all 24 waiting jobs" });
    await all.focus();
    await p.keyboard.press("Enter");
    assert.equal(await p.locator("#queue .row").count(), 24);
    // Reading goes on with the first job that was hidden. The way back is at the end of the list.
    assert.equal(
      await p.key(),
      await p.locator("#queue .row").nth(first).getAttribute("data-key"),
    );
    await p
      .getByRole("button", { name: "Show the first " + first })
      .press("Enter");
    assert.equal(await p.key(), "more-queue");
    assert.equal(await p.locator("#queue .row").count(), first);
    await p.locator("#filter").fill("shard 2");
    assert.match(await p.locator("#waiting").innerText(), /6 of 24/);
    if (width === 390)
      await p
        .getByRole("button", { name: "Show all 6 waiting jobs" })
        .press("Enter");
    assert.equal(await p.locator("#queue .row").count(), 6);
    await p.locator("#filter").fill("");
    if (width === 390) {
      await p.getByRole("button", { name: "Runners 10" }).click();
      const y = (await p.locator("#runners").boundingBox()).y;
      assert.ok(y >= 0 && y < 300, "one tap reaches the runners");
      assert.equal(await p.key(), "runners");
      await p.shot("41-rack-runners", false);
    }
    // Only the registration that runs the job says so.
    const macs = p.locator(".machine", { hasText: "studio-macbook" });
    assert.deepEqual(
      (await macs.allInnerTexts()).map((x) =>
        /(Busy|Idle|Offline)[^]*(rack\/\w+)/.exec(x).slice(1).join(" "),
      ),
      ["Busy rack/app", "Offline rack/blog", "Idle rack/site"],
    );
    await p.locator("#queue .row").nth(7).click();
    assert.match(
      await p.locator("#detail").innerText(),
      /in line by age, of 20 waiting[^]*can’t say when this one starts/,
    );
    await p.shot("42-rack-job");
    await p.keyboard.press("Escape");
  }
  // The focused job finishes. Focus stays in the queue instead of falling back to the top of the page.
  {
    const [, p] = rackPages[0];
    await p.locator("#queue .row").first().focus();
    ahead += MIN;
    await rackSend(rackFleet, []);
    relay.db.run(
      "DELETE FROM jobs WHERE repo LIKE 'rack/%' AND \"end\" IS NULL",
    );
    await p.evaluate(() => refresh());
    await p.waitForFunction(() => data.queued.length === 0);
    assert.equal(await p.key(), "waiting");
  }
  // Nothing is waiting in any of these, and none of them is all well.
  for (const [name, runners, said] of [
    [
      "43-one-gap",
      [
        { ...tower, name: "shelf-1" },
        { ...closet, status: "offline" },
      ],
      /Nothing waiting\. closet-mini is offline\./,
    ],
    [
      "44-none-online",
      rackFleet.map((r) => ({ ...r, status: "offline", busy: false })),
      /No runner is online\./,
    ],
    ["45-none-registered", [], /No runners are registered\./],
  ]) {
    ahead += MIN;
    await rackSend(runners, []);
    for (const [width, p] of rackPages) {
      await p.goto(base + "/");
      await p.waitForFunction(() => data?.observed);
      const text = (await p.locator("#summary").innerText()).replace(
        /\s+/g,
        " ",
      );
      assert.match(text, said);
      assert.doesNotMatch(text, /Keeping up/);
      await p.shot(name, false);
      note(width, name + ":", text);
    }
  }
  for (const [, p] of rackPages) await p.context().close();

  // Four machines go down together, one comes back with a queue behind it, and quiet hours hold the rest.
  const shed = await plain(base).join("Garden Shed"),
    shedNames = ["amd-box", "garage-nuc", "nvidia-box", "shelf-pi"];
  await shed.post("/recovery", { tail: shed.recovery.slice(-4) });
  await shed.post("/channels", { kind: "json", url: box.url + "/shed" });
  const shedToken = (
      await api(base, "pair", {
        code: await shed.code("shed"),
        source: "shed",
        machine: "shed-host",
      })
    ).token,
    shedFleet = (on, busy = "") =>
      shedNames.map((name) => ({
        name,
        repo: "",
        labels: [...linux, name],
        status: on.includes(name) ? "online" : "offline",
        busy: busy === name,
      })),
    shedSend = async (minutes, runners, jobs) => {
      for (let i = 0; i < minutes; i++) {
        ahead += MIN;
        const r = await api(base, "observe", reading(runners, jobs), shedToken);
        assert.equal(r.status, 200, JSON.stringify(r));
        await relay.tick();
      }
    },
    shedSaid = () =>
      box.got
        .filter((x) => x.path === "/shed" && x.json().incident)
        .map((x) => x.json().event + ": " + x.json().title);
  await shedSend(3, shedFleet(shedNames), []);
  const stuck = [...shedNames, "amd-box", "amd-box"].map((name, i) => ({
    ...job("x", "Build " + (i + 1), [...linux, name]),
    repo: "shed/garden",
  }));
  await shedSend(6, shedFleet([]), stuck);
  await until(() => shedSaid().length === 1);
  assert.deepEqual(shedSaid(), [
    "opened: amd-box, garage-nuc, nvidia-box and shelf-pi are offline",
  ]);
  const shedPages = [];
  for (const width of widths) {
    const p = await visit(width);
    shedPages.push([width, p]);
    await p.goto(base + "/signin");
    await p.getByLabel("Email").fill(shed.email);
    await p.getByLabel("Password").fill(password);
    await p.keyboard.press("Enter");
    await p.locator("#summary h1").waitFor();
    await p.shot("50-together-queue", false);
    await p.goto(base + "/alerts");
    assert.equal(await p.locator(".bundle a.incident").count(), 4);
    await p.shot("50-together-alerts");
    // Each cause is one Enter away, and links to the others.
    await p.locator("a.incident", { hasText: "nvidia-box" }).focus();
    await p.keyboard.press("Enter");
    await p
      .getByRole("heading", { name: "Came up at the same time" })
      .waitFor();
    assert.equal(await p.locator("a.incident").count(), 3);
    assert.match(
      await p.locator(".timeline").innerText(),
      /in one message with 3 other alerts/,
    );
    await p.shot("51-one-of-four");
  }
  Object.assign(stuck[0], {
    status: "in_progress",
    runner: "amd-box",
    start: now(),
  });
  await shedSend(13, shedFleet(["amd-box"], "amd-box"), stuck);
  await until(() => shedSaid().length === 2);
  note("OUTAGE AND RETURN:", shedSaid().join(" | "));
  assert.match(shedSaid()[1], /^eased: amd-box is back and working\. 2 jobs/);
  for (const [width, p] of shedPages) {
    await p.goto(base + "/alerts");
    const text = (await p.locator("main").innerText()).replace(/\s+/g, " ");
    assert.match(text, /3 problems open\. They need you\./);
    assert.match(text, /Still watching .* amd-box is back and working/);
    note(width, "BACKLOG:", text.slice(0, 700));
    await p.shot("52-back-with-a-queue");
    await p.locator("a.incident", { hasText: "back and working" }).click();
    // Three machines are still off, so this page must not sound like an all-clear.
    await p.getByText("3 other problems are open.").waitFor();
    assert.equal(await p.getByText("Nothing else looks broken").count(), 0);
    await p.shot("53-in-line");
    await p.goto(base + "/settings");
    await p.getByRole("link", { name: "Quiet hours", exact: true }).click();
    const y = (await p.locator("#quiet").boundingBox()).y;
    assert.ok(y > -20 && y < 200, "one tap reaches quiet hours");
    await p.context().close();
  }
}

if (part === "trust") {
  // One runner sits idle and takes nothing, a line stops behind a machine that came back, and the collector goes dark.
  ahead = 0;
  const loft = await plain(base).join("Loft Lab");
  await loft.post("/recovery", { tail: loft.recovery.slice(-4) });
  await loft.post("/channels", { kind: "json", url: box.url + "/loft" });
  await loft.post("/channels", { kind: "ntfy", url: box.url + "/loft-phone" });
  const tokens = {};
  for (const source of ["loft", "club"])
    tokens[source] = (
      await api(base, "pair", {
        code: await loft.code(source),
        source,
        machine: "loft-pi",
      })
    ).token;
  const loftSend = async (minutes, runners, jobs) => {
      for (let i = 0; i < minutes; i++) {
        ahead += MIN;
        for (const [source, list, queue] of [
          ["loft", runners, jobs],
          ["club", [{ ...tower, name: "club-mini" }], []],
        ]) {
          const r = await api(
            base,
            "observe",
            reading(list, queue),
            tokens[source],
          );
          assert.equal(r.status, 200, JSON.stringify(r));
        }
        await relay.tick();
      }
    },
    said = () =>
      box.got
        .filter((x) => x.path === "/loft" && x.json().incident)
        .map((x) => x.json().event + ": " + x.json().title),
    fleet = (gpuState, busy = true) => [
      { ...tower, name: "attic-mini" },
      { ...tower, name: "bench-tower", busy },
      { ...tower, name: "desk-tower", busy },
      { ...closet, status: gpuState, busy: gpuState === "online" },
    ],
    loftJob = (name, labels, repo = "site") => ({
      ...job("x", name, labels),
      repo: "loft/" + repo,
    }),
    loftPages = [];
  await loftSend(6, fleet("online", true), []);
  for (const width of widths) {
    const p = await visit(width);
    loftPages.push([width, p]);
    await p.goto(base + "/signin");
    await p.getByLabel("Email").fill(loft.email);
    await p.getByLabel("Password").fill(password);
    await p.keyboard.press("Enter");
    await p.locator("#summary h1").waitFor();
  }
  const words = async (p, where = "main") =>
    (await p.locator(where).innerText()).replace(/\s+/g, " ");

  const line = ["Build", "Lint", "Docs", "Package"].map((n, i) =>
    loftJob(n, linux, ["site", "shop"][i % 2]),
  );
  await loftSend(18, fleet("online"), line);
  assert.deepEqual(said(), [
    "opened: attic-mini is idle but has not taken 4 jobs",
  ]);
  for (const [width, p] of loftPages) {
    await p.goto(base + "/");
    await p.waitForFunction(() => data?.queued.length === 4);
    const text = await words(p, "body");
    assert.match(text, /4 waiting, .* Not keeping up\./);
    assert.match(text, /attic-mini is idle but has not taken 4 jobs/);
    assert.equal(await p.locator("#actions .act").count(), 1, "one card");
    assert.match(
      text,
      /3 matching runners are busy, and attic-mini is not taking jobs/,
    );
    assert.doesNotMatch(text, /add another runner/);
    assert.match(text, /attic-mini Idle.* Has not taken 4 jobs/);
    note(width, "PASSED OVER:", text.slice(0, 900));
    await p.shot("60-passed-over-first-view", false);
    await p.shot("60-passed-over");
    await p.goto(base + "/alerts");
    await p.shot("61-one-cause");
    await p.locator("a.incident", { hasText: "Held back" }).focus();
    await p.keyboard.press("Enter");
    await p.getByRole("heading", { name: "What you hear, and when" }).waitFor();
    assert.equal(await p.locator(".outlook li").count(), 1, "said once");
    assert.match(
      await words(p, ".outlook"),
      /Signed webhook and ntfy topic You have been told\. .* there is a reminder at /,
    );
    await p.shot("62-what-you-hear");
  }

  // The pool drains, and a line behind the GPU machine stops an hour after it came back.
  line.forEach((j, i) =>
    Object.assign(j, {
      status: "completed",
      result: "success",
      runner: i ? "bench-tower" : "attic-mini",
      start: now(),
      end: now() + MIN,
    }),
  );
  const training = [1, 2, 3].map((n) => loftJob("Train " + n, gpu, "models"));
  await loftSend(5, fleet("offline", false), [...line, ...training]);
  await loftSend(4, fleet("online", false), training);
  for (const [, p] of loftPages) {
    await p.goto(base + "/alerts");
    await p.locator("a.incident", { hasText: "back and working" }).click();
    assert.match(
      await words(p, ".outlook"),
      /If none of them starts, Relay tells you just after/,
    );
    await p.shot("63-back-with-a-promise");
  }
  await loftSend(60, fleet("online", false), training);
  assert.match(
    said().at(-1),
    /^changed: closet-mini is back, but 3 jobs have been stuck in line for over an hour$/,
  );
  for (const [width, p] of loftPages) {
    await p.goto(base + "/alerts");
    note(width, "STOPPED LINE:", (await words(p)).slice(0, 500));
    await p.shot("64-stopped-line-alerts");
    await p.locator("a.incident", { hasText: "stuck in line" }).click();
    await p.shot("65-stopped-line");
  }

  // The machine that collects both accounts loses power.
  const n = said().length;
  for (let i = 0; i < 13; i++) {
    ahead += MIN;
    await relay.tick();
  }
  assert.deepEqual(said().slice(n), ["opened: No updates from loft-pi"]);
  for (const [, p] of loftPages) {
    await p.goto(base + "/alerts");
    assert.equal(await p.locator(".bundle a.incident").count(), 2);
    await p.shot("66-one-collector-two-accounts");
    await p.context().close();
  }
  note("LOFT HEARD:", said().join(" | "));
}

if (part === "normal") {
  // What is normal in one house: a runner kept idle on purpose, runners created per job, and a line that really grows.
  ahead = 0;
  const barn = await plain(base).join("Barn Lab");
  await barn.post("/recovery", { tail: barn.recovery.slice(-4) });
  await barn.post("/channels", { kind: "json", url: box.url + "/barn" });
  const token = (
      await api(base, "pair", {
        code: await barn.code("barn"),
        source: "barn",
        machine: "barn-pi",
      })
    ).token,
    arc = [...linux, "arc"],
    barnSend = async (minutes, runners, jobs = [], by = 1) => {
      for (let i = 0; i < minutes; i += by) {
        ahead += by * MIN;
        const r = await api(base, "observe", reading(runners, jobs), token);
        assert.equal(r.status, 200, JSON.stringify(r));
        await relay.tick();
      }
    },
    said = () =>
      box.got
        .filter((x) => x.path === "/barn" && x.json().incident)
        .map((x) => x.json().event + ": " + x.json().title),
    fleet = (busy = true, ...more) => [
      { ...tower, name: "bench-tower", busy },
      { ...tower, name: "release-box" },
      ...more,
    ],
    pod = (n) => ({
      name: "arc-" + n,
      repo: "",
      labels: arc,
      status: "online",
      busy: true,
      ephemeral: true,
    }),
    barnJob = (name, labels = linux, repo = "site") => ({
      ...job("x", name, labels),
      repo: "barn/" + repo,
    }),
    pages = [],
    words = async (p, where = "main") =>
      (await p.locator(where).innerText()).replace(/\s+/g, " ");
  await barnSend(5, fleet());
  for (const width of widths) {
    const p = await visit(width);
    pages.push([width, p]);
    await p.goto(base + "/signin");
    await p.getByLabel("Email").fill(barn.email);
    await p.getByLabel("Password").fill(password);
    await p.keyboard.press("Enter");
    await p.locator("#summary h1").waitFor();
  }
  const line = ["Build", "Lint", "Docs"].map((n) => barnJob(n));
  await barnSend(5, fleet(), line);
  assert.deepEqual(said(), [], "in line for five minutes is no alert");
  for (const [width, p] of pages) {
    await p.goto(base + "/");
    await p.waitForFunction(() => data?.queued.length === 3);
    assert.match(
      await words(p, "#actions"),
      /release-box is idle but has not taken 3 jobs/,
    );
    await p.shot("70-idle-beside-working", false);
    // By keyboard, from the card. The card goes, the machine says why, and focus lands on it.
    const tap = p.getByRole("button", { name: "It’s meant to stay idle" });
    await tap.focus();
    await p.keyboard.press("Enter");
    await p.waitForFunction(
      () => !document.querySelector("#actions [data-idle]"),
    );
    const card = p.locator(".machine", { hasText: "release-box" });
    assert.match(await card.innerText(), /Kept idle for certain jobs/);
    await p.waitForFunction(() =>
      /release-box/.test(document.activeElement.textContent),
    );
    assert.doesNotMatch(await words(p, "#actions"), /release-box is idle/);
    await p.shot("71-kept-idle");
    await p.keyboard.press("Enter");
    await p.getByText("You said that this runner is meant to stay").waitFor();
    await p.shot("72-kept-idle-runner");
    if (width === 1440) {
      // Undone from the same place.
      await p.getByRole("button", { name: "It should take any job" }).click();
      await tap.waitFor();
    }
    note(width, "KEPT IDLE:", await words(p, "#summary"));
  }

  // The line grows for hours. The first message was about one or two jobs.
  const jobs = [...line];
  for (let i = 0; i < 40; i++) {
    jobs.push(barnJob("Shard " + (i + 1)));
    await barnSend(9, fleet(), jobs, 3);
  }
  const news = said();
  note("GROWING LINE HEARD:", news.join(" | "));
  assert.match(news[0], /^opened: \d+ jobs? waiting over 15 minutes$/);
  assert.equal(news.length, 3, news.join());
  assert.ok(
    news.slice(1).every((x) => /^worse: Getting worse: \d+ jobs/.test(x)),
  );
  for (const [width, p] of pages) {
    await p.goto(base + "/");
    await p.waitForFunction(() => data?.queued.length === 43);
    await p.shot("73-growing-queue", false);
    await p.goto(base + "/alerts");
    await p.shot("73-growing-alerts");
    await p.locator("a.incident", { hasText: "waiting over" }).click();
    const text = await words(p);
    assert.match(text, /“Getting worse” sent to Signed webhook/);
    assert.match(text, /it gets worse|it has got worse since/);
    assert.match(text, /joined this line and 0 started/);
    note(width, "GROWING ALERT:", text.slice(0, 900));
    await p.shot("74-growing-alert");
    // Mute, and the page agrees with the button at once.
    await p.getByRole("button", { name: "Mute this alert" }).focus();
    await p.keyboard.press("Enter");
    await p.getByRole("button", { name: "Unmute" }).waitFor();
    assert.match(await words(p, ".outlook"), /Muted, so nothing is sent/);
    assert.doesNotMatch(await words(p, ".outlook"), /reminder at/);
    await p.shot("75-muted-at-once");
    await p.getByRole("button", { name: "Unmute" }).click();
    await p.getByRole("button", { name: "Mute this alert" }).waitFor();
    assert.doesNotMatch(await words(p, ".outlook"), /Muted/);
  }
  jobs.forEach((j) =>
    Object.assign(j, {
      status: "completed",
      result: "success",
      runner: "bench-tower",
      start: now(),
      end: now(),
    }),
  );
  await barnSend(2, fleet(false), jobs);

  // One wait, called normal on its own page. The number is suggested.
  const slow = barnJob("Nightly");
  await barnSend(17, fleet(), [slow]);
  for (const [width, p] of pages) {
    await p.goto(base + "/alerts");
    const open = p.locator("a.incident", { hasText: "waiting over" }).first();
    await open.click();
    const field = p.getByLabel("Fine up to (minutes)");
    assert.ok(Number(await field.inputValue()) >= 20);
    await p.shot("76-is-this-normal");
    await field.fill(width === 390 ? "40" : "30");
    await p.keyboard.press("Enter");
    await p.getByText("Saved. Relay now treats up to").waitFor();
    await p.shot("77-called-normal");
    await p.goto(base + "/alerts");
    assert.match(
      await words(p),
      /Normal here, so not reported: waits of up to \d0 minutes for linux \+ x64 and release-box sitting idle/,
    );
    await p.shot("78-normal-here");
    await p.getByRole("link", { name: "Change", exact: true }).click();
    const y = (await p.locator("#normal").boundingBox()).y;
    assert.ok(y > -20 && y < 300, "the link reaches the setting, at " + y);
    await p.shot("79-normal-settings");
    assert.ok(
      await p
        .getByRole("checkbox", { name: /Meant to stay idle: release-box/ })
        .isChecked(),
    );
    await p.goto(base + "/#trends");
    await p.waitForFunction(() => past?.changes.length > 0);
    await unfold(p);
    assert.match(await words(p, "#days"), /release-box is meant to stay idle/);
  }
  Object.assign(slow, {
    status: "completed",
    result: "success",
    runner: "bench-tower",
    start: now(),
    end: now(),
  });

  // Runners created for one job each. Waiting for one is normal for a few minutes, and a fault after that.
  await barnSend(1, fleet(false), [slow]);
  for (const n of [1, 2, 3]) {
    const j = barnJob("Deploy " + n, arc);
    await barnSend(2, fleet(false), [j]);
    Object.assign(j, {
      status: "in_progress",
      runner: "arc-" + n,
      start: now(),
    });
    await barnSend(2, fleet(false, pod(n)), [j]);
    if (n === 3)
      for (const [, p] of pages) {
        await p.goto(base + "/");
        await p.waitForFunction(() => data?.runners.length === 3);
        await p.shot("80-created-runner");
      }
    Object.assign(j, { status: "completed", result: "success", end: now() });
    await barnSend(2, fleet(false), [j]);
  }
  const heardBefore = said().length,
    late = barnJob("Deploy 4", arc);
  await barnSend(2, fleet(false), [late]);
  for (const [width, p] of pages) {
    await p.goto(base + "/");
    await p.waitForFunction(() => data?.queued.length === 1);
    const text = await words(p, "#view");
    assert.match(text, /Waiting for a runner to be created\./);
    assert.match(text, /usually start within/);
    note(width, "ON DEMAND:", text.slice(0, 400));
    await p.shot("81-being-created", false);
  }
  assert.equal(said().length, heardBefore);
  await barnSend(6, fleet(false), [late]);
  assert.deepEqual(said().slice(heardBefore), [
    "opened: No runner with arc has started",
  ]);
  for (const [, p] of pages) {
    await p.goto(base + "/");
    await p.waitForFunction(() => data?.queued.length === 1);
    assert.match(await words(p, "#summary"), /It can’t start\./);
    await p.shot("82-not-created", false);
    await p.context().close();
  }
}

if (part === "house") {
  // The established household on a bad evening.
  ahead = 0;
  const t = now(),
    live = [
      job("orchard", "Build container", linux, {
        created: t - 14 * MIN,
        start: t - 8 * MIN,
        runner: "attic-tower",
        status: "in_progress",
        step: "docker build",
      }),
      job("orchard", "GPU tests", gpu, { created: t - 95 * MIN }),
      job("orchard", "GPU nightly", gpu, { created: t - 41 * MIN }),
      job("orchard", "Publish image", linux, { created: t - 12 * MIN }),
      job("bramble", "Integration", linux, { created: t - 6 * MIN }),
      job("bramble", "Train model", [...linux, "cuda"], {
        created: t - 4 * MIN,
      }),
      job("bramble", "Release iOS", mac, { created: t - 20000 }),
    ];
  const bad = [
    { ...tower, busy: true },
    { ...closet, status: "offline" },
    studio,
  ];
  await acorn.post("/channels", {
    kind: "ntfy",
    url: box.url + "/acorn-private-topic",
  });
  await acorn.post("/channels", { kind: "json", url: box.url + "/hook" });
  for (let i = 28; i > 0; i--) {
    ahead = -i * 2 * MIN;
    await send(
      bad,
      live
        .filter((j) => j.created <= now())
        .map((j) =>
          j.start > now()
            ? { ...j, start: null, runner: "", status: "queued" }
            : j,
        ),
    );
  }
  ahead = 0;
  await send(bad, live);
  // ntfy carries the title in an encoded header. Read it the way a phone would.
  const phoned = () =>
    box.got
      .filter((x) => x.path === "/acorn-private-topic")
      .map((x) =>
        Buffer.from(
          /^=\?UTF-8\?B\?(.+)\?=$/.exec(x.headers.title)[1],
          "base64",
        ).toString(),
      );
  await until(() =>
    phoned().includes("closet-mini is offline and is the only match"),
  );
  assert.deepEqual(
    phoned(),
    box.got.filter((x) => x.path === "/hook").map((x) => x.json().title),
    "both routes heard the same things, once each",
  );
  note(
    "ALERTS DELIVERED:",
    box.got
      .filter((x) => x.path === "/hook")
      .map((x) => x.json().event + ": " + x.json().title)
      .join(" | "),
  );

  for (const width of widths) {
    // The clock moves during each pass, so each one starts from a new reading.
    ahead += 1000;
    await send(bad, live);
    const p = await visit(width);
    await p.goto(base + "/signin");
    await p.getByLabel("Email").fill(acorn.email);
    await p.getByLabel("Password").fill("not my password");
    await p.keyboard.press("Enter");
    await p.getByRole("alert").waitFor();
    await p.shot("07-sign-in-refused");
    await p.getByLabel("Password").fill(password);
    await p.keyboard.press("Enter");
    await p.locator("#queue .row").first().waitFor();
    await p.shot("10-queue-first-view", false);
    await p.shot("10-queue");
    note(
      width,
      "SUMMARY:",
      (await p.locator("#summary").innerText()).replace(/\s+/g, " "),
    );
    note(
      width,
      "ACTIONS:",
      (await p.locator("#actions").innerText()).replace(/\s+/g, " "),
    );

    // Keyboard: open the detail, reach it, close it both ways, and never lose focus or the page position.
    const row = p.locator("#queue .row").nth(1),
      key = await row.getAttribute("data-key");
    await row.focus();
    await p.keyboard.press("Enter");
    assert.equal(await p.key(), key);
    await p.locator("#detail article").waitFor();
    const [r, d] = [
      await row.boundingBox(),
      await p.locator("#detail").boundingBox(),
    ];
    assert.ok(
      d.y - (r.y + r.height) < 20 && d.y > r.y,
      "detail opens directly under its row",
    );
    await p.shot("11-job");
    await p.keyboard.press("Tab");
    assert.equal(await p.key(), "close");
    await p.keyboard.press("Enter");
    assert.equal(await p.key(), key, "Close returns focus");
    await p.keyboard.press("Enter");
    await p.keyboard.press("Escape");
    assert.equal(await p.key(), key, "Escape returns focus");
    assert.equal(await p.locator("#detail").innerHTML(), "");
    await p.keyboard.press("v");
    assert.match(await p.key(), /^job-/);
    await p.keyboard.press("Escape");

    // A refresh with new ages must not move focus, drop selected text or rebuild what is on screen.
    const again = async () => {
      ahead += 21000;
      await p.evaluate(() => refresh());
      await p.waitForTimeout(60);
    };
    await row.click();
    await p.getByRole("link", { name: /Open in GitHub/ }).focus();
    await p.evaluate(() => (window.before = document.activeElement));
    const age = await row.locator("em").innerText();
    await again();
    await again();
    await again();
    assert.notEqual(await row.locator("em").innerText(), age, "ages moved on");
    assert.ok(
      await p.evaluate(
        () => before === document.activeElement && before.isConnected,
      ),
      "a link in the detail keeps focus",
    );
    await p.keyboard.press("Escape");
    const picked = await p.evaluate(() => {
      const act = document.querySelector("#actions .act"),
        range = document.createRange();
      range.setStart(act.querySelector("h2").firstChild, 0);
      range.setEnd(act.querySelector("code").firstChild, 4);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      return String(getSelection());
    });
    await again();
    assert.equal(
      (await p.evaluate(() => String(getSelection()))).slice(0, 20),
      picked.slice(0, 20),
      "selected text survives",
    );
    const copy = p.locator("#actions [data-copy]").first();
    await copy.click();
    assert.equal(
      await p.evaluate(() => navigator.clipboard.readText()),
      "sudo ./svc.sh start",
    );
    assert.equal(await p.locator("#said").innerText(), "Copied");

    const card = p.locator(".machine", { hasText: "closet-mini" });
    await card.scrollIntoViewIfNeeded();
    const before = await card.boundingBox();
    await card.click();
    const after = await card.boundingBox();
    const box2 = await p.locator("#detail").boundingBox();
    assert.ok(box2.y > after.y, "runner detail opens below its card");
    assert.ok(
      after.y + after.height > 0 && after.y < 900,
      "the chosen card stays in view",
    );
    note(width, "runner card moved", Math.round(after.y - before.y), "px");
    await p.shot("12-runner");
    await p.keyboard.press("Escape");
    await p.locator("#filter").fill("cuda");
    assert.equal(await p.locator("#queue .row").count(), 1);
    await p.locator("#filter").fill("");

    await p.locator("#trends").click();
    await p.locator(".find").waitFor();
    const folds = p.locator("#days .fold > summary");
    assert.equal(await folds.count(), width === 390 ? 4 : 0);
    if (width === 390) {
      // Folded, the page is less than half of what it was, and each fold says what it found.
      const tall = await p.evaluate(
        () => document.documentElement.scrollHeight,
      );
      note(width, "trends folded", tall, "px");
      assert.ok(tall < 2000, tall + " px");
      const said = (await folds.allInnerTexts()).map((t) =>
        t.replace(/\s+/g, " ").trim(),
      );
      assert.match(said[0], /by label .*waited \d+[dhm].*, the most of \d/);
      assert.match(said[1], /By repository acorn\/\w+ waited \d/);
      assert.match(said[2], /Runners, last 7 days closet-mini was offline for/);
      assert.match(said[3], /Did it help\? Latest: /);
      await p.shot("13-trends-folded");
      // One opened by hand stays open when new numbers arrive.
      await folds.nth(2).focus();
      await p.keyboard.press("Enter");
      await p.evaluate(() => loadHistory());
      await p.waitForTimeout(200);
      assert.equal(await p.locator("#days .fold[open]").count(), 1);
      assert.equal(await p.key(), "fold-runners");
      await unfold(p);
    }
    await p.locator('#days summary[data-key="table"]').click();
    assert.equal(
      await p.locator("#days table").first().locator("tr").count(),
      15,
    );
    await p.locator("#days svg g[data-tip]").nth(10).focus();
    assert.notEqual(await p.locator("#days .tip").first().innerText(), "");
    await p.keyboard.press("ArrowRight");
    assert.equal(
      await p.evaluate(
        () =>
          document.activeElement.nextElementSibling.nextElementSibling.dataset
            .tip != null,
      ),
      true,
      "arrow keys move along the bars",
    );
    await p.shot("13-trends");
    // Every column can be read without scrolling a table sideways.
    const clipped = () =>
      p
        .locator("#days .scroll")
        .evaluateAll((all) =>
          all
            .filter((e) => e.scrollWidth > e.clientWidth)
            .map((e) => e.getAttribute("aria-label")),
        );
    assert.deepEqual(await clipped(), []);
    if (width === 390) {
      await p.setViewportSize({ width: 320, height: 844 });
      assert.deepEqual(await clipped(), []);
      await p.setViewportSize({ width, height: 844 });
      assert.equal(
        await p
          .locator("#days .stack td")
          .nth(1)
          .evaluate((e) => getComputedStyle(e, "::before").content),
        '"Total wait"',
      );
      // Every value of the wide table is still there.
      assert.match(
        (await p.locator("#days .tight").innerText()).replace(/\s+/g, " "),
        /\d+ failed.*never started.*half in \d.*usual run \d/,
      );
    } else
      assert.equal(
        await p.getByRole("columnheader", { name: "Usual run" }).count(),
        1,
      );
    // A half-written note survives a refresh and a change of period.
    await p.getByLabel("What did you change?").fill("Half a thought");
    for (const [days, rows] of [
      [30, 31],
      [90, 14],
    ]) {
      await p.getByRole("button", { name: days + " days" }).click();
      await p.waitForFunction((n) => past?.period.days === n, days);
      assert.equal(await p.key(), "range-" + days);
      assert.equal(
        await p.locator("#days table").first().locator("tr").count(),
        rows,
      );
      await p.shot("13-trends-" + days);
    }
    assert.equal(
      await p.getByLabel("What did you change?").inputValue(),
      "Half a thought",
    );
    await p.reload();
    await p.waitForFunction(() => past?.period.days === 90);
    await p.getByRole("button", { name: "7 days", exact: true }).click();
    await p.waitForFunction(() => past?.period.days === 7);
    note(
      width,
      "FINDING:",
      (await p.locator(".find").innerText()).replace(/\s+/g, " "),
    );
    await p.goto(base + "/alerts");
    await p.shot("14-alerts");
    await p.locator("a.incident").first().click();
    await p.shot("15-alert");
    await p.getByRole("link", { name: /in the queue/ }).click();
    await p.locator("#detail article").waitFor();
    // The menu stays where it is from page to page.
    const menu = async (path) => {
      await p.goto(base + path);
      return Math.round(
        (await p.getByRole("link", { name: "Settings" }).boundingBox()).x,
      );
    };
    const spots = [await menu("/"), await menu("/alerts"), await menu("/plan")];
    assert.ok(
      Math.max(...spots) - Math.min(...spots) <= 12,
      "the menu moves: " + spots,
    );
    await p.goto(base + "/settings");
    await p.shot("16-settings");
    const hours = p.locator("#quiet");
    await hours.getByLabel("Use quiet hours").check();
    assert.equal(
      await hours.getByLabel("Time zone").inputValue(),
      await p.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone),
      "the browser suggests its own zone",
    );
    await hours.getByRole("checkbox", { name: "Sat" }).uncheck();
    await hours.getByRole("button", { name: "Save" }).click();
    await p.getByText("Quiet hours are on.").waitFor();
    assert.equal(
      await hours.getByRole("checkbox", { name: "Sat" }).isChecked(),
      false,
    );
    await p.shot("16-quiet-hours");
    await hours.getByLabel("Use quiet hours").uncheck();
    await hours.getByRole("button", { name: "Save" }).click();
    await p.getByText("Quiet hours are off.").waitFor();
    await p.goto(base + "/plan");
    await p.shot("17-plan-trial");
    await p.context().close();
  }

  // Honest states: partial, out of date, then nothing waiting.
  const states = {
    "20-partial": () =>
      send(bad, live.slice(0, 4), {
        fresh: 4,
        total: 6,
        errors: 2,
        pending: 3,
        backfill: 0,
      }),
    "21-out-of-date": () => (ahead += 6 * MIN),
    "22-collector-silent": async () => (
      (ahead += 10 * MIN),
      await relay.tick()
    ),
    "23-clear": async () => {
      // Old data in Trends is described as old, with no advice.
      for (const [width, p] of pages) {
        await p.goto(base + "/#trends");
        await p.waitForFunction(() => past?.reading.stale);
        const text = (await p.locator("#days").innerText()).replace(
          /\s+/g,
          " ",
        );
        assert.match(text, /when last checked/);
        assert.doesNotMatch(text, /still waiting|waiting now/);
        assert.equal(await p.locator(".find .gold").count(), 0);
        await p.shot("22-trends-out-of-date", false);
        note(width, "OLD TRENDS:", text.slice(0, 420));
      }
      await send(
        [tower, closet, studio],
        live.map((j) => {
          const cuda = j.labels.includes("cuda"),
            runner = j.labels.includes("gpu")
              ? "closet-mini"
              : j.labels.includes("macOS")
                ? "studio-macbook"
                : "attic-tower";
          return {
            ...j,
            status: "completed",
            result: cuda ? "cancelled" : "success",
            runner: cuda ? "" : runner,
            start: cuda ? null : j.start || now() - 3 * MIN,
            end: now(),
          };
        }),
      );
    },
  };
  const sign = async (p) => {
    await p.goto(base + "/signin");
    await p.getByLabel("Email").fill(acorn.email);
    await p.getByLabel("Password").fill(password);
    await p.keyboard.press("Enter");
    await p.locator("#summary h1").waitFor();
  };
  const pages = [];
  for (const width of widths) {
    const p = await visit(width);
    await sign(p);
    pages.push([width, p]);
  }
  for (const [name, change] of Object.entries(states)) {
    await change();
    for (const [width, p] of pages) {
      await p.goto(base + "/");
      await p.waitForFunction(() => data?.observed);
      await p.shot(name);
      note(
        width,
        name + ":",
        (await p.locator("#summary").innerText()).replace(/\s+/g, " "),
      );
    }
  }

  // Cancelled while its label is still missing: watched, not recovered, and not shouting.
  for (const [width, p] of pages) {
    await p.goto(base + "/alerts");
    const text = (await p.locator("main").innerText()).replace(/\s+/g, " ");
    assert.match(text, /Nothing needs you now\. Still watching/);
    await p.shot("24-still-watching");
    note(width, "ALERTS:", text.slice(0, 400));
    await p.locator("a.incident", { hasText: "cuda" }).click();
    await p.getByText("Relay has not seen it fixed").waitFor();
    await p.shot("25-not-fixed");
  }

  // The subscription, by hand, at both widths in turn: subscribe, decline, recover, cancel, change of mind, end.
  const [, wide] = pages[0],
    [, phone] = pages[1];
  const go = (p, name) => p.getByRole("button", { name, exact: true }).click();
  await wide.goto(base + "/checkout");
  await wide.shot("30-checkout");
  await phone.goto(base + "/checkout");
  await phone.getByLabel("The payment is declined").check();
  await go(phone, "Subscribe with test card");
  await phone.getByRole("alert").waitFor();
  await phone.shot("31-declined");
  await go(wide, "Subscribe with test card");
  await wide.getByText("You’re subscribed.", { exact: true }).waitFor();
  await wide.shot("32-subscribed");
  await phone.goto(base + "/test-controls");
  await phone.shot("33-test-controls");
  await wide.goto(base + "/test-controls");
  await wide.shot("33-test-controls");
  await go(wide, "Is declined");
  await go(wide, "31 days");
  await go(wide, "1 day");
  await go(wide, "1 day");
  await phone.goto(base + "/plan");
  await phone.shot("34-payment-late");
  await phone.getByRole("link", { name: "Pay now" }).click();
  await go(phone, "Subscribe with test card");
  await go(phone, "Cancel plan");
  await phone.shot("35-cancelled");
  await go(phone, "Keep my plan");
  await go(phone, "Cancel plan");
  await go(wide, "31 days");
  for (const [, p] of pages) {
    await p.goto(base + "/plan");
    await p.shot("36-ended");
    await p.goto(base + "/");
    await p.waitForFunction(() => data?.observed);
    await p.shot("37-queue-after-end");
  }
  assert.equal(
    (await api(base, "observe", reading([tower], []), pairing.token)).status,
    402,
  );
  await wide.goto(base + "/checkout");
  await go(wide, "Subscribe with test card");
  await wide.shot("38-restarted");
  ahead += MIN;
  await send([tower, closet, studio], []);
  for (const [, p] of pages) await p.context().close();

  const news = box.got
    .filter((x) => x.path === "/hook" && x.json().event === "plan")
    .map((x) => x.json().title);
  note("PLAN NEWS DELIVERED:", news.join(" | "));
  for (const title of [
    /trial ends on/,
    /payment was declined/,
    /stopped watching/,
    /active again/,
  ])
    assert.ok(
      news.some((x) => title.test(x)),
      title + " in " + news,
    );
}

if (part === "cause") {
  // The precise cause: which run, which machine, how much was looked at, and what a runner is still kept for.
  ahead = 0;
  const words = async (p, where = "main") =>
      (await p.locator(where).innerText()).replace(/\s+/g, " "),
    arc = [...linux, "arc"],
    named = (name, labels = linux, x = {}) => ({
      name,
      repo: "",
      labels,
      status: "online",
      busy: false,
      ...x,
    }),
    on = (j, runner) =>
      Object.assign(j, { status: "in_progress", runner, start: now() }),
    off = (j) =>
      Object.assign(j, { status: "completed", result: "success", end: now() }),
    off2 = { status: "offline" };
  // Each state is a household of its own, seen at both widths.
  async function home(name, names = ["workflow", "branch"]) {
    const user = await plain(base).join(name),
      source = name.toLowerCase().replace(/\W/g, "");
    await user.post("/recovery", { tail: user.recovery.slice(-4) });
    await user.post("/channels", { kind: "json", url: box.url + "/" + source });
    const { token } = await api(base, "pair", {
      code: await user.code(source),
      source,
      machine: "closet",
    });
    return {
      user,
      job: (n, labels = linux, x = {}, repo = "app") => ({
        ...job("x", n, labels, x),
        repo: source + "/" + repo,
      }),
      async send(minutes, runners, jobs = [], by = 1, coverage = cover) {
        for (let i = 0; i < minutes; i += by) {
          ahead += by * MIN;
          const r = await api(
            base,
            "observe",
            { ...reading(runners, jobs, coverage), ...(names && { names }) },
            token,
          );
          assert.equal(r.status, 200, JSON.stringify(r));
          await relay.tick();
        }
      },
      // Another GitHub account in the same household, with a collector of its own.
      async add(source) {
        const { token } = await api(base, "pair", {
          code: await user.code(source),
          source,
          machine: "shed",
        });
        return async (runners, jobs) => {
          const r = await api(base, "observe", reading(runners, jobs), token);
          assert.equal(r.status, 200, JSON.stringify(r));
          await relay.tick();
        };
      },
      leave: () => api(base, "disconnect", {}, token),
      async see(look) {
        for (const width of widths) {
          const p = await visit(width);
          await p.goto(base + "/signin");
          await p.getByLabel("Email").fill(user.email);
          await p.getByLabel("Password").fill(password);
          await p.keyboard.press("Enter");
          await p.locator("#summary h1").waitFor();
          await look(p, width);
          await p.context().close();
        }
      },
    };
  }

  // More repositories than one round reads. Nothing was seen, which is not the same as nothing waiting.
  const wide = await home("Wide House"),
    some = { ...cover, fresh: 125, total: 200 };
  await wide.send(6, [named("tower"), named("nuc")], [], 2, some);
  await wide.see(async (p, width) => {
    const text = await words(p, "#view");
    assert.match(text, /None seen waiting\. 125 of 200 repositories checked\./);
    assert.doesNotMatch(text, /Keeping up|Nothing waiting|No job is waiting/);
    assert.match(
      text,
      /The others are read in turn, each about every 5 minutes, so a new job there can take that long to show/,
    );
    assert.match(
      text,
      /None seen in the 125 repositories just checked\. The other 75 are read in turn/,
    );
    assert.match(text, /Busy 0% of its \dm \d+s online in the last day/);
    assert.doesNotMatch(text, /% of the last day/);
    note(width, "ROTATING:", await words(p, "#summary"));
    await p.shot("90-part-checked");
    await p.goto(base + "/alerts");
    assert.match(await words(p), /Nothing seen that needs you\. 125 of 200/);
    assert.equal(text.match(/125 of 200/g).length, 2, "headline and status");
    await p.shot("91-part-checked-alerts");
  });

  // Two pushes with the same job names. One collector sends run numbers and an older one does not.
  const twin = await home("Twin House"),
    legs = [
      [481, "main"],
      [482, "fix/login-form"],
    ].flatMap(([number, branch], n) =>
      ["build", "test (20)", "test (22)"].map((name) =>
        twin.job(name, linux, {
          created: now() - (2 - n) * 1000,
          run: 9000000000 + number,
          number,
          branch,
          workflow: "CI",
        }),
      ),
    );
  on(legs[0], "tower");
  await twin.send(12, [named("tower", linux, { busy: true })], legs, 2);
  await twin.see(async (p, width) => {
    if (width === 390)
      await p.getByRole("button", { name: "Show all 5 waiting jobs" }).click();
    const rows = (await p.locator("#queue .row").allInnerTexts()).map((x) =>
      x.replace(/\s+/g, " "),
    );
    assert.ok(
      rows.some((x) => /test \(20\).*twinhouse\/app #481 on main/.test(x)),
    );
    assert.ok(
      rows.some((x) =>
        /test \(20\).*twinhouse\/app #482 on fix\/login-form/.test(x),
      ),
    );
    note(width, "TWINS:", rows.join(" || "));
    await p.locator("#filter").fill("#482");
    assert.equal(await p.locator("#queue .row").count(), 3);
    await p.locator("#queue .row", { hasText: "test (20)" }).focus();
    await p.keyboard.press("Enter");
    assert.match(
      await words(p, "#detail"),
      /Run #482 of CI, branch fix\/login-form/,
    );
    await p.shot("92-same-names");
  });
  const older = await home("Older House", null),
    plainLegs = [1, 2].map((n) =>
      older.job("test (20)", linux, { run: 9000000100 + n }),
    );
  await older.send(5, [named("tower", linux, { busy: true })], plainLegs);
  await older.see(async (p) => {
    const text = await words(p, "#queue");
    assert.match(text, /run …0101/);
    assert.match(text, /run …0102/);
    await p.locator("#queue .row").first().click();
    assert.match(await words(p, "#detail"), /Run 9000000101/);
    await p.shot("93-same-names-older-collector", false);
  });

  // One old trial of a one-job runner, and then the ordinary machine goes off.
  const tried = await home("Tried House"),
    trial = tried.job("Build"),
    mini = named("mac-mini", mac);
  on(trial, "box-0");
  await tried.send(
    4,
    [
      named("tower"),
      mini,
      named("box-0", linux, { busy: true, ephemeral: true }),
    ],
    [trial],
  );
  off(trial);
  await tried.send(4, [named("tower"), mini], [trial]);
  ahead += DAY;
  await tried.send(2, [named("tower"), mini]);
  await tried.send(
    12,
    [named("tower", linux, off2), mini],
    [tried.job("Deploy")],
    2,
  );
  await tried.see(async (p, width) => {
    const text = await words(p, "#view");
    assert.match(text, /tower is offline and is the only match/);
    assert.doesNotMatch(text, /creates them|created when a job/);
    note(width, "TRIED ONCE:", text.slice(0, 260));
    await p.shot("94-old-trial", false);
  });

  // Created runners at their maximum. Queueing for a place is not start time.
  const full = await home("Full House");
  for (let n = 0; n < 4; n++) {
    const j = full.job("Build", arc);
    await full.send(2, [named("tower")], [j]);
    on(j, "arc-" + n);
    const pods = [named("arc-" + n, arc, { busy: true, ephemeral: true })];
    await full.send(3, [named("tower"), ...pods], [j]);
    off(j);
    await full.send(2, [named("tower")], [j]);
  }
  const shards = [1, 2, 3, 4].map((n) => full.job("Shard " + n, arc));
  await full.send(1, [named("tower")], shards);
  on(shards[0], "arc-8");
  on(shards[1], "arc-9");
  await full.send(
    5,
    [
      named("tower"),
      ...["arc-8", "arc-9"].map((n) =>
        named(n, arc, { busy: true, ephemeral: true }),
      ),
    ],
    shards,
  );
  await full.see(async (p, width) => {
    const text = await words(p, "#view");
    assert.match(text, /arc-8 and arc-9 are busy, and no new one has started/);
    assert.match(text, /usually start within [23] minutes\./);
    assert.match(text, /not seen more than 2 at once/);
    assert.doesNotMatch(text, /Waiting for a runner to be created/);
    note(width, "AT MAXIMUM:", await words(p, "#actions"));
    await p.shot("95-at-maximum", false);
  });

  // Two runners shared the work until one was removed. The wait is the price of that.
  const less = await home("Less House"),
    two = [named("one", linux, { busy: true }), named("two")];
  await less.send(72, two, [], 4);
  const line = [1, 2, 3].map((n) => less.job("Shard " + n));
  on(line[0], "one");
  await less.send(18, two.slice(0, 1), line, 2);
  await less.see(async (p, width) => {
    assert.match(
      await words(p, "#actions"),
      /two could run this too, until it was removed from GitHub .* ago\. Register two again/,
    );
    await p.shot("96-runner-left", false);
    await p.goto(base + "/alerts");
    await p.locator("a.incident", { hasText: "waiting over" }).click();
    const text = await words(p);
    assert.match(text, /two left this line within the last week/);
    note(width, "RUNNER LEFT:", text.slice(0, 700));
    await p.shot("97-runner-left-alert");
  });

  // A runner kept idle for certain work, which it now passes over.
  const kept = await home("Kept House"),
    pair = (busy) => [named("tower", linux, { busy }), named("vault")],
    ship = kept.job("Ship", linux, {}, "release");
  on(ship, "vault");
  await kept.send(2, pair(false), [ship]);
  off(ship);
  await kept.send(2, pair(false), [ship]);
  await kept.user.post("/runners/idle", {
    key: JSON.stringify(["kepthouse", "", "vault"]),
    on: "1",
  });
  const again = kept.job("Ship", linux, {}, "release");
  await kept.send(17, pair(true), [again]);
  await kept.see(async (p, width) => {
    if (width === 1440) {
      const card = await words(p, "#actions");
      assert.match(card, /and it has run work from kepthouse\/release before/);
      assert.doesNotMatch(card, /nothing else can run|meant to stay idle/);
      await p.shot("98-kept-for-this", false);
      await p.goto(base + "/alerts");
      await p.locator("a.incident", { hasText: "vault is idle" }).click();
      const text = await words(p);
      assert.match(text, /Does vault still run work from kepthouse\/release\?/);
      assert.doesNotMatch(text, /Is vault meant to stay idle/);
      note(width, "KEPT FOR THIS:", text.slice(0, 900));
      await p.shot("99-kept-for-this-alert");
      return;
    }
    // One tap on the queue, by keyboard. The card is then about the busy runner.
    await p.shot("98-kept-for-this", false);
    await p
      .getByRole("button", { name: "No longer meant to run kepthouse/release" })
      .focus();
    await p.keyboard.press("Enter");
    await p.waitForFunction(
      () => !document.querySelector("#actions [data-idle]"),
    );
    assert.match(
      await words(p, "#actions"),
      /tower is busy .*vault has the labels too, but you keep it for other work/,
    );
    await p.shot("99-let-off", false);
  });

  // One runner on a job that does not end, and four behind it. The headline may only get worse until one starts.
  const still = await home("Standing House"),
    behind = ["Build", "Unit tests", "Lint", "Docs", "Package"].map((n) =>
      still.job(n),
    ),
    held = [named("tower", linux, { busy: true })];
  on(behind[0], "tower");
  await still.user.post("/rules", {
    longWait: "45",
    stall: "120",
    silence: "10",
    offline: "all",
  });
  let waited = 0;
  for (const [minute, headline] of [
    // Four jobs at this pace are still within 45 minutes, and nothing promises that they will be.
    [9, /^4 waiting, oldest 9m \d+s\. Runners busy\. Nothing started for 9m\./],
    [
      12,
      /^4 waiting, oldest 12m \d+s\. Not keeping up\. Nothing started for 12m/,
    ],
    [
      46,
      /^4 waiting, oldest 46m \d+s\. Not keeping up\. Nothing started for 46m/,
    ],
  ]) {
    await still.send(minute - waited, held, behind);
    waited = minute;
    await still.see(async (p, width) => {
      assert.match(await words(p, "#summary h1"), headline);
      assert.match(await words(p, "#actions"), /Nothing started for \d+m\./);
      assert.equal(await p.locator(".lane").count(), 0, "one line, one place");
      await p.shot("a0-nothing-started-" + minute, false);
      note(width, minute + "m:", await words(p, "#summary"));
    });
  }
  off(behind[0]);
  on(behind[1], "tower");
  await still.send(2, held, behind);
  await still.see(async (p) => {
    assert.match(
      await words(p, "#summary h1"),
      /^3 waiting, oldest 48m \d+s\. Not keeping up\. Last start 2m ago\./,
    );
    await p.shot("a1-late-but-moving", false);
  });

  // Four lines at once: one moves, one stands still, one waits behind work that Relay can't see and one can't start.
  const lanes = await home("Four Lines"),
    fleet = [
      named("tower", linux, { busy: true }),
      named("studio-mini", mac, { busy: true }),
      named("gpu-box", [...linux, "gpu"], { busy: true }),
    ],
    first = lanes.job("Build 1"),
    queue = [1, 2].map((n) => lanes.job("Build " + (n + 1))),
    app = ["Archive", "Notarise", "Upload"].map((n) => lanes.job(n, mac));
  on(first, "tower");
  on(app[0], "studio-mini");
  const others = [
    ...app,
    lanes.job("Train", [...linux, "gpu"]),
    lanes.job("Bench", [...linux, "cuda"]),
  ];
  await lanes.send(7, fleet, [first, ...queue, ...others]);
  off(first);
  on(queue[0], "tower");
  await lanes.send(5, fleet, [first, ...queue, ...others]);
  await lanes.see(async (p, width) => {
    const text = (await p.locator(".lane em").allInnerTexts()).join(" | ");
    assert.equal(
      text,
      "Moving, last start 5m ago | Nothing started for 12m | No start seen for 12m | Can’t start",
    );
    assert.match(
      await words(p, "#summary h1"),
      /^5 waiting, oldest 12m \d+s\. 1 can’t start, 2 are falling behind\./,
    );
    if (width === 390) {
      const box = await p.locator(".lane").last().boundingBox();
      assert.ok(box.y + box.height < 480, "every line is on the first screen");
      // So are the two oldest jobs, whole, and the start of the first cause.
      const row = await p.locator("#queue .row").nth(1).boundingBox(),
        card = await p.locator("#actions .act").first().boundingBox();
      assert.ok(row.y + row.height < 720, "two whole jobs at " + row.y);
      assert.ok(card.y > row.y && card.y < 780, "a cause at " + card.y);
      note(
        "FIRST SCREEN: second job ends at",
        row.y + row.height,
        "cause at",
        card.y,
      );
    } else
      assert.ok(
        (await p.locator("#actions .act").first().boundingBox()).y <
          (await p.locator("#queue .row").first().boundingBox()).y,
        "on a wide screen the causes stay on top",
      );
    // A narrow window puts them after the jobs, in the page as well as on the screen, and focus goes with them.
    const go = p.locator("#actions .go").first(),
      inQueue = () =>
        p.evaluate(() => !!document.querySelector("section > #next"));
    await go.focus();
    const spot = await p.key();
    for (const w of [width === 390 ? 1440 : 390, width]) {
      await p.setViewportSize({ width: w, height: 844 });
      await p.waitForFunction(
        (phone) => !!document.querySelector("section > #next") === phone,
        w === 390,
      );
      assert.equal(await p.key(), spot);
    }
    assert.equal(await inQueue(), width === 390);
    await p.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await p.evaluate(() => scrollTo(0, 0));
    await p.shot("a2-four-lines", false);
    note(width, "FOUR LINES:", await words(p, "#lines"));
    // Enter on a line opens its oldest job, and the detail says the same.
    await p.locator(".lane").nth(1).focus();
    await p.keyboard.press("Enter");
    assert.match(
      await words(p, "#detail"),
      /Notarise .*In this line: nothing started for 12m\./,
    );
    await p.keyboard.press("Escape");
  });

  // One push, two workflows, and GitHub counts the runs of each. Both `build` jobs are number 12 on main.
  const flows = await home("Two Workflows"),
    build = (workflow, number, branch = "main") =>
      flows.job("build", linux, { run: ++runs, workflow, number, branch });
  let runs = 7000;
  const deploy = flows.job("deploy", linux, {
      run: ++runs,
      number: 40,
      workflow: "Site",
      branch: "main",
    }),
    twins = [build("CI", 12), build("Release", 12), build("CI", 13, "patch-1")];
  on(deploy, "tower");
  await flows.send(4, held, [deploy, ...twins]);
  await flows.see(async (p, width) => {
    const rows = await words(p, "#queue");
    for (const want of [
      /app CI #12 on main/,
      /app Release #12 on main/,
      /app #13 on patch-1/,
    ])
      assert.match(rows, want);
    assert.match(
      await words(p, "#summary h1"),
      /^3 waiting, oldest 4m \d+s\. Runners busy\. Nothing started for 4m\./,
    );
    await p.shot("a3-two-workflows", false);
    note(width, "WORKFLOWS:", rows);
  });

  // What leaves the machine is shown, and chosen, where a household connects it and where it looks later. Names are off
  // until somebody ticks the box, and no command on the page ever disagrees with it.
  const plainHome = await home("Older Names", null);
  await plainHome.send(2, held, [
    plainHome.job("build", linux, { number: 3, workflow: "CI", branch: "x" }),
  ]);
  await plainHome.see(async (p) => {
    await p.goto(base + "/connect");
    assert.match(
      await words(p),
      /What it sends to Relay: Repository, job, .*What it never sends: your GitHub token.*Also send workflow and branch names/,
    );
    const names = p.getByRole("checkbox", { name: /workflow and branch/ }),
      code = p.locator(".paired code"),
      copied = async () => {
        await p.locator(".paired").getByRole("button").click();
        return p.evaluate(() => navigator.clipboard.readText());
      },
      agrees = async (word) => {
        await p.waitForFunction(
          (word) =>
            !document.querySelector(".asking") &&
            document
              .querySelector(".paired code")
              .textContent.endsWith("--names " + word),
          word,
        );
        held = await p.key();
        assert.ok(await code.isVisible());
        assert.match(await copied(), new RegExp("--names " + word + "$"));
        await names.focus();
        return /--code (\S+)/.exec(await code.innerText())[1];
      };
    let held;
    assert.ok(!(await names.isChecked()), "off until somebody chooses");
    await p.getByLabel("GitHub account or organisation").fill("acme");
    await p.keyboard.press("Enter");
    await p.getByText("The code works once").waitFor();
    const first = await agrees("off");
    await names.focus();
    await p.keyboard.press("Space");
    const second = await agrees("on");
    assert.notEqual(second, first, "the code in the other command is void");
    assert.match(
      await words(p, ".choice"),
      /turns on sending workflow and branch names for acme/,
    );
    assert.equal(held, "names", "focus stays on the box");
    // Several changes in a row, faster than the answers come.
    for (let i = 0; i < 3; i++) await p.keyboard.press("Space");
    await agrees("off");
    await p.keyboard.press("Space");
    await agrees("on");
    await p.reload();
    assert.ok(await names.isChecked(), "the choice is kept");
    await agrees("on");
    await names.uncheck();
    await agrees("off");
    await p.shot("a4-connect-choice");
    // The yes was for this account. Typing another one takes it back, and the command for the first one is gone.
    await names.check();
    await agrees("on");
    const owner = p.getByLabel("GitHub account or organisation");
    await owner.fill("birch");
    assert.ok(!(await names.isChecked()), "not chosen for birch");
    assert.ok(!(await code.isVisible()));
    await p.keyboard.press("Enter");
    await p.waitForFunction(() =>
      document
        .querySelector(".paired code")
        ?.textContent.endsWith("--names off"),
    );
    assert.match(await code.innerText(), /--owner birch /);
    await p.shot("a4-connect-other-account");
    await owner.fill("acme");
    await p.keyboard.press("Enter");
    await p.waitForFunction(() =>
      /--owner acme /.test(document.querySelector(".paired code")?.textContent),
    );
    // If the server cannot be asked, there is no command rather than the wrong one.
    await p.route("**/connect/names", (r) => r.fulfill({ status: 503 }));
    await names.check();
    await p.getByText("You changed what is sent").waitFor();
    assert.ok(!(await code.isVisible()));
    assert.equal(await code.textContent(), "");
    await p.shot("a4-connect-no-command", false);
    await p.unroute("**/connect/names");
    // Without scripts the page does the same by itself.
    const bare = await b.newContext({
        javaScriptEnabled: false,
        viewport: p.viewportSize(),
        storageState: await p.context().storageState(),
      }),
      q = await bare.newPage();
    await plainHome.user.post("/connect", { owner: "acme" });
    await q.goto(base + "/connect");
    await q.getByLabel("GitHub account or organisation").fill("acme");
    await q.keyboard.press("Enter");
    await q.getByText("The code works once").waitFor();
    assert.ok(await q.locator(".paired code").isVisible());
    await q.getByRole("checkbox", { name: /workflow and branch/ }).check();
    assert.ok(!(await q.locator(".paired code").isVisible()));
    assert.ok(await q.getByText("You changed what is sent").isVisible());
    await q.getByRole("button", { name: "New code" }).click();
    assert.match(await q.locator(".paired code").innerText(), /--names on$/);
    await bare.close();
    await p.goto(base + "/settings");
    assert.match(
      await words(p, "#collectors"),
      /An older collector\. Relay keeps no workflow or branch names from it.*An older collector is connected\. .*Relay drops them on arrival.*sends no workflow or branch names until you turn them on/,
    );
    await p.shot("a5-settings-what-is-sent", false);
    // What a Relay that did not ask yet had stored is still there, and the page says so in both places.
    relay.db.run(
      "UPDATE jobs SET branch = 'launch/secret' WHERE workspace = (SELECT id FROM workspaces WHERE name = 'Older Names')",
    );
    await p.reload();
    assert.match(
      await words(p, "#collectors"),
      /Relay drops the workflow and branch names it sends now.*1 job still has names from before\..*Stored before Relay asked\. They stay until you clear them/,
    );
    await p.shot("a5-settings-names-from-before", false);
    relay.db.run("UPDATE jobs SET branch = '' WHERE branch = 'launch/secret'");
  });

  // The machine is disconnected, and what it sent before is still there until somebody clears it.
  await flows.see(async (p, width) => {
    if (width === 390) await flows.leave();
    await p.goto(base + "/settings");
    const part = p.locator("#collectors"),
      clear = part.locator('form[action="/names/clear"] button');
    assert.match(
      await words(p, "#collectors"),
      width === 390
        ? /No machine is connected\. Stored workflow and branch names twoworkflows On 4 jobs\. Its collector is disconnected\./
        : /twoworkflows On 4 jobs\. Its collector still sends them, so turn that off first/,
    );
    await p.shot("a6-stored-names", false);
    if (width !== 390) return;
    await clear.focus();
    await p.keyboard.press("Enter");
    assert.match(await clear.innerText(), /Clear them\?/);
    await p.keyboard.press("Enter");
    await p
      .getByText("Cleared the workflow and branch names of 4 jobs")
      .waitFor();
    assert.equal(await clear.count(), 0);
    assert.doesNotMatch(
      (await flows.user.get("/export")).text,
      /patch-1|"Release"/,
    );
  });

  // Two accounts wait for the same labels, on machines of their own.
  const both = await home("Both Accounts"),
    birch = await both.add("birch-labs"),
    builds = [1, 2].map((n) => both.job("Build " + n)),
    web = [
      { ...both.job("Build"), repo: "birch-labs/web" },
      { ...both.job("Test"), repo: "birch-labs/web" },
    ];
  on(builds[0], "tower");
  on(web[0], "shed");
  for (let m = 0; m < 6; m++) {
    await both.send(1, held, builds);
    await birch([named("shed", linux, { busy: true })], web);
  }
  await both.see(async (p, width) => {
    const lanes = (await p.locator(".lane").allInnerTexts()).map((x) =>
      x.replace(/\s+/g, " "),
    );
    assert.equal(lanes.length, 2);
    assert.match(lanes.join(" | "), /bothaccounts .*birch-labs /);
    note(width, "TWO ACCOUNTS:", lanes.join(" | "));
    await p.shot("a7-two-accounts", false);
    await p.goto(base + "/#trends");
    await p.locator("#days .find").waitFor();
    await unfold(p);
    const rows = (
      await p.locator("#days table", { hasText: "Labels" }).first().innerText()
    ).replace(/\s+/g, " ");
    assert.match(rows, /bothaccounts/);
    assert.match(rows, /birch-labs/);
    note(width, "TRENDS, TWO ACCOUNTS:", rows);
    await p
      .locator("#days table", { hasText: "Labels" })
      .first()
      .scrollIntoViewIfNeeded();
    await p.shot("b0-trends-two-accounts", false);
  });

  // Twenty-four jobs wait. "Show all" goes on with the first one that was hidden, and does not skip to the last.
  const many = await home("Long List"),
    crowd = Array.from({ length: 25 }, (_, i) => many.job("Shard " + i));
  on(crowd[0], "tower");
  await many.send(5, held, crowd);
  await many.see(async (p, width) => {
    const all = p.getByRole("button", { name: "Show all 24 waiting jobs" }),
      shown = await p.locator("#queue .row").count(),
      seen = () =>
        p.evaluate(() =>
          [...document.querySelectorAll("#queue .row")].flatMap((e, i) => {
            const r = e.getBoundingClientRect();
            return r.top >= 0 && r.bottom <= innerHeight ? [i + 1] : [];
          }),
        );
    for (const how of ["click", "keys"]) {
      if (how === "click") await all.click();
      else {
        await all.focus();
        await p.keyboard.press("Enter");
      }
      assert.equal(await p.locator("#queue .row").count(), 24);
      const now = await seen();
      assert.ok(
        now.includes(shown + 1) && now[0] <= shown + 1,
        how + ": jobs " + now.join() + " are on the screen",
      );
      assert.equal(
        await p.evaluate(() =>
          [...document.querySelectorAll("#queue .row")].indexOf(
            document.activeElement,
          ),
        ),
        shown,
        "focus is on the first job that was hidden",
      );
      if (how === "click") await p.shot("b1-show-all", false);
      await p.keyboard.press("Tab");
      const less = p.getByRole("button", { name: "Show the first " + shown });
      await less.click();
      assert.equal(await p.locator("#queue .row").count(), shown);
      assert.equal(await p.key(), "more-queue");
    }
    note(width, "SHOW ALL: goes on at job", shown + 1);
  });

  // One job hangs. Two kinds of work wait for its runner, with pauses of seven minutes between the pushes.
  const paused = await home("Paused Pushes"),
    stuckJob = paused.job("Integration", [...linux, "gpu"]),
    gpuBox = [named("gpu-box", [...linux, "gpu"], { busy: true })];
  on(stuckJob, "gpu-box");
  let push = [],
    left = [];
  for (let m = 0; m < 40; m++) {
    if (m % 16 === 0)
      push = [paused.job("Build"), paused.job("Train", [...linux, "gpu"])];
    if (m % 16 === 9) {
      left = push.map((j) =>
        Object.assign(j, {
          status: "completed",
          result: "cancelled",
          end: now(),
        }),
      );
      push = [];
    }
    await paused.send(1, gpuBox, [stuckJob, ...left, ...push]);
  }
  await paused.see(async (p, width) => {
    assert.match(
      await words(p, "#summary h1"),
      /^2 waiting, oldest 8m \d+s\. Not keeping up\./,
    );
    assert.match(
      await words(p, "#actions"),
      /^gpu-box has been on Integration for (39|40)m 2 jobs, .*Check what gpu-box is running\..* add another runner that can take these jobs\./,
    );
    await p.shot("b2-paused-pushes", false);
    note(
      width,
      "PAUSED PUSHES:",
      await words(p, "#summary"),
      await words(p, "#lines"),
      await words(p, "#actions"),
    );
    await p.goto(base + "/alerts");
    assert.equal(await p.locator("a.incident").count(), 1, "one alert");
    await p.locator("a.incident").first().click();
    assert.match(
      await words(p),
      /Nothing new has started on gpu-box for over 15 minutes/,
    );
    await p.shot("b3-paused-pushes-alert");
  });

  // Nothing starts for half an hour, while each push cancels the one before it.
  const pushes = await home("Pushing House"),
    hung = pushes.job("Integration");
  on(hung, "tower");
  let gone = [],
    wait = [];
  for (let m = 0; m < 33; m++) {
    if (m % 8 === 0) {
      gone = wait.map((j) =>
        Object.assign(j, {
          status: "completed",
          result: "cancelled",
          end: now(),
        }),
      );
      wait = ["Build", "Test"].map((n) => pushes.job(n));
    }
    await pushes.send(1, held, [hung, ...gone, ...wait]);
  }
  await pushes.see(async (p, width) => {
    assert.match(
      await words(p, "#summary h1"),
      /^2 waiting, oldest 1m \d+s\. Not keeping up\. Nothing started for 3[23]m\./,
    );
    assert.match(
      await words(p, "#actions"),
      /8 earlier jobs in this line gave up before starting\..*Check what tower is running\./,
    );
    await p.shot("a8-cancelled-pushes", false);
    await p.goto(base + "/alerts");
    await p.locator("a.incident").first().click();
    const text = await words(p);
    assert.match(text, /Nothing has started for over 15 minutes/);
    assert.match(text, /8 earlier jobs gave up while waiting/);
    assert.match(text, /gets worse: nothing has started for an hour, or/);
    note(width, "CANCELLED PUSHES:", text.slice(0, 700));
    await p.shot("a9-cancelled-pushes-alert");
  });
}

assert.deepEqual(errors, []);
note(
  "No page errors, no horizontal overflow at 1440, 390 or 320, no targets under 24px.",
);
await closeAll();
clean();
