// The private view, the hardware gallery and the replay in a real browser, with made-up data only.
// Usage: node tests/display.mjs OUTPUT_DIR. It never reads the private collector history in .state.
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import assert from "node:assert/strict";
import { snapshot } from "../collector/model.mjs";
const { chromium } = await import(
  process.env.RELAY_PLAYWRIGHT ||
    "playwright-core"
);
const out = resolve(process.argv[2] || ".saas/display");
mkdirSync(out, { recursive: true });
const now = Date.now(),
  labels = ["self-hosted", "Linux", "X64", "has-docker", "host-maclab-linux"],
  names = ["mint-linux-one", "optiplex-linux-one", "bosgame-linux-one"],
  fleet = names.map((name, i) => ({
    name,
    busy: i < 2,
    status: "online",
    labels,
  }));
// Enough jobs to pass the point where the list starts short, and a history long enough for Trends.
const LONG = 23,
  job = (id, more) => ({
    id,
    name: "Synthetic job " + id,
    repo: "orchard",
    run: id * 10,
    labels,
    runner: "",
    status: "queued",
    start: null,
    created: now - id * 60000,
    seen: now,
    ...more,
  });
const jobs = [
  ...Array.from({ length: LONG }, (_, i) => job(i + 1)),
  ...names.slice(0, 2).map((runner, i) =>
    job(100 + i, {
      runner,
      status: "in_progress",
      created: now - 900000,
      start: now - 600000,
    }),
  ),
];
const data = snapshot(
  {
    jobs,
    checked: { orchard: now },
    repos: ["orchard"],
    samples: Array.from({ length: 40 }, (_, i) => [
      now - (39 - i) * 80000,
      Math.min(LONG, i),
      2,
      3,
      names.map((name, k) => [name, k < 2]),
    ]),
  },
  fleet,
  now,
);
assert.equal(data.queued.length, LONG);
// The states where the page could sound surer than its data. `feed` is what the collector would have sent.
const at = Date.UTC(2026, 11, 30, 3, 0),
  waits = (id, minutes, more) =>
    job(id, { created: at - minutes * 60000, seen: at, ...more }),
  readings = (n) =>
    Array.from({ length: n }, (_, i) => [
      at - (n - 1 - i) * 75000,
      1,
      0,
      3,
      names.map((name) => [name, false]),
    ]),
  feed = (list, fleet, samples, more = {}) => ({
    ...snapshot(
      { jobs: list, checked: { orchard: at }, repos: ["orchard"], samples },
      fleet,
      at,
    ),
    ...more,
  }),
  free = fleet.map((r) => ({ ...r, busy: false })),
  only = ["arm", "gpu", "win"].map((l, i) =>
    waits(30 + i, 190 - i * 40, { labels: ["self-hosted", l] }),
  ),
  honest = {
    // 14 of 40 repositories in the last three minutes, and nothing failed. That is how rotation normally looks.
    "rotating-quiet": [
      feed([], free, readings(700), { coverage: 14, total: 40 }),
      /^None seen waiting\. 14 of 40 repositories checked\./,
      /None seen in the 14 repositories just checked\. The other 26 are read in turn\./,
      /Keeping up|Nothing waiting|No job is waiting/,
    ],
    "rotating-moving": [
      feed(
        [waits(1, 1)],
        fleet.map((r) => ({ ...r, busy: true })),
        readings(700),
        {
          coverage: 14,
          total: 40,
        },
      ),
      /^At least 1 waiting, oldest 1m .*None seen falling behind\. 14 of 40/,
      /The others are read in turn, so a job there may not show yet/,
      /not falling behind/,
    ],
    // What was seen to be broken stays as plain as before.
    "rotating-stuck": [
      feed(only, free, readings(700), { coverage: 14, total: 40 }),
      /^At least 3 waiting, oldest 3h 10m\. None can start\./,
      /No runner has arm/,
      /checked\. The other/,
    ],
    "rotating-offline": [
      feed(
        [],
        free.map((r) => ({ ...r, status: "offline" })),
        readings(700).slice(0, -3),
        {
          coverage: 14,
          total: 40,
        },
      ),
      /^None seen waiting\. No runner is online\./,
      /The next job will wait/,
      /Keeping up/,
    ],
    "cycling": [
      feed(
        [],
        ["bosgame-linux-alpha", "imac-linux-alpha", "imac-linux-beta",
          "maclab-macos-alpha", "optiplex-linux-alpha"].map((name, i) => ({
          name, status: i === 1 || i === 2 ? "offline" : "online", busy: false,
          labels: i === 3 ? ["macOS", "ARM64", "host-maclab", "xcode"]
            : i === 1 || i === 2 ? ["Linux", "X64", "host-imac", "imac-wsl"]
            : [...labels, name.split("-")[0]],
        })),
        Array.from({ length: 600 }, (_, i) => [
          at - (600 - i) * 75000, 0, 0, 5,
          [
            ["bosgame-linux-alpha", i % 3 === 0],
            ["imac-linux-alpha", i % 4 === 0],
            ["imac-linux-beta", i % 5 === 0],
            ["maclab-macos-alpha", i % 10 === 0],
            ["optiplex-linux-alpha", i % 8 === 0],
          ],
        ]),
      ),
      /^Nothing waiting\. Keeping up\./,
      /3 idle, 2 cycling/,
      /offline|host-imac|imac-wsl|No waiting matches|svc\.sh/i,
    ],
    "cycling-queue": [
      feed([waits(1, 1)], [{ ...free[0], name: "mint-linux", status: "offline" }],
        [[at - 75000, 0, 0, 1, [["mint-linux", true]]]]),
      /^1 waiting, oldest .*Waiting for a runner to reconnect/,
      /host-maclab-linux/,
      /svc\.sh|No runner is online/,
    ],
    "partial-behind": [
      feed(
        [waits(1, 40), waits(2, 30)],
        fleet.map((r) => ({ ...r, busy: true })),
        readings(700),
        { incomplete: true },
      ),
      /^At least 2 waiting, oldest 40m .*Not keeping up\./,
      /More jobs may be waiting/,
      /The check is incomplete/,
    ],
    "all-checked": [
      feed([], free, readings(700)),
      /^Nothing waiting\. Keeping up\./,
      /No job is waiting for a runner\..*Busy 0% · last 24h/,
      /None seen/,
    ],
    // Three readings are about four minutes, which is neither a day nor proof that a runner sits idle.
    "thin-history": [
      feed([waits(1, 26)], free, readings(3)),
      /^1 waiting, oldest 26m .*A matching runner looks free\./,
      /looks free, but this has not started.*Busy 0% of 3 readings so far/,
      /last day|last 24h|can’t start/,
    ],
    "other-states": [
      feed([], free, readings(700), { other: 3 }),
      /^Nothing waiting\. Keeping up\./,
      /3 more jobs are in another GitHub state, such as waiting for approval/,
      /None seen/,
    ],
  };
const b = await chromium.launch({
  headless: true,
  executablePath:
    process.env.RELAY_CHROMIUM,
});
try {
  for (const width of [1440, 728, 390, 320]) {
    const p = await b.newPage({
      viewport: { width, height: 900 },
      reducedMotion: "reduce",
    });
    const errors = [];
    p.on("pageerror", (e) => errors.push(e.message));
    await p.route("**/*", (r) =>
      r.request().url() === "https://relay.example.invalid/"
        ? r.fulfill({
            contentType: "text/html",
            body: readFileSync("lib/live.html", "utf8")
              .replace(
                "<!-- config -->",
                '<script>window.RELAY = { org: "example-org" };</script>',
              )
              .replace("<!-- hardware -->", () =>
                readFileSync("lib/hardware.html", "utf8"),
              ),
          })
        : r.request().url() === "https://relay.example.invalid/fleet"
          ? r.fulfill({ json: data })
          : r.abort(),
    );
    p.setDefaultTimeout(5000);
    if (width === 1440 || width === 390) {
      // Opened from another time zone on purpose.
      const c = await b.newContext({
          viewport: { width, height: width === 390 ? 844 : 900 },
          reducedMotion: "reduce",
          timezoneId: "America/New_York",
          locale: "en-US",
        }),
        q = await c.newPage(),
        body = readFileSync("lib/live.html", "utf8")
          .replace(
            "<!-- config -->",
            '<script>window.RELAY = { org: "example-org" };</script>',
          )
          .replace("<!-- hardware -->", () =>
            readFileSync("lib/hardware.html", "utf8"),
          );
      let now;
      q.on("pageerror", (e) => errors.push(e.message));
      q.setDefaultTimeout(5000);
      await q.clock.setFixedTime(at + 4000);
      await q.route("**/*", (r) =>
        r.request().url().endsWith("/fleet")
          ? r.fulfill({ json: now })
          : r.request().url() === "https://relay.example.invalid/"
            ? r.fulfill({ contentType: "text/html", body })
            : r.abort(),
      );
      for (const [name, [d, headline, says, never]] of Object.entries(honest)) {
        now = d;
        await q.goto("https://relay.example.invalid/");
        await q.locator("#summary p").first().waitFor();
        await q.waitForTimeout(120);
        const words = (await q.locator("#view").innerText()).replace(
          /\s+/g,
          " ",
        );
        assert.match(words, headline, name);
        assert.match(words, says, name);
        assert.doesNotMatch(words, never, name);
        assert.equal(
          await q.evaluate(
            () => document.documentElement.scrollWidth - innerWidth,
          ),
          0,
        );
        await q.screenshot({
          path: out + "/honest-" + width + "-" + name + ".png",
        });
        if (name === "cycling-queue") {
          assert.equal(await q.locator(".act.haze-edge").count(), 1);
          assert.equal(await q.locator(".machine .pair b").innerText(), "mint-linux");
          assert.match(await q.locator(".machine").innerText(), /host-maclab-linux/);
        }
        if (name === "cycling") {
          const card = q.locator('[data-host="imac-linux-alpha"]');
          assert.equal(await card.locator(".pair b").innerText(), "Alpha");
          assert.equal(await card.locator(".relay-mark").count(), 2);
          await q.locator("#capacity").screenshot({ path: out + "/cards-" + width + ".png" });
          await card.click();
          const detail = await q.locator("#detail").innerText();
          assert.match(detail, /imac-linux-alpha/);
          assert.match(detail, /host-imac/);
          assert.doesNotMatch(detail, /svc\.sh/);
        }
        if (name === "rotating-stuck") {
          const y = await q
            .locator("#queue .row")
            .first()
            .evaluate((e) => Math.round(e.getBoundingClientRect().bottom));
          console.log(width, "first job ends at", y, "px");
          assert.ok(
            y < (width === 390 ? 844 : 900),
            "the queue starts on the first screen",
          );
          await q.keyboard.press("v");
          const job = (await q.locator("#detail").innerText()).replace(
            /\s+/g,
            " ",
          );
          assert.match(job, /Created 10:50 AEDT, waiting 3h 10m/);
          assert.match(job, /Approvals and earlier jobs can hold it back/);
          await q.screenshot({ path: out + "/honest-" + width + "-job.png" });
        }
      }
      await c.close();
    }
    await p.goto("https://relay.example.invalid/");
    await p.waitForTimeout(240);
    assert.deepEqual(errors, []);
    // A long queue opens with its oldest jobs. One press shows every one, and the count is always the full number.
    const rows = p.locator("#queue .row"),
      all = p.getByRole("button", {
        name: "Show all " + data.queued.length + " waiting jobs",
      });
    assert.match(
      await p.locator("#waiting").innerText(),
      new RegExp("· " + data.queued.length + "$"),
    );
    const short = await rows.count();
    assert.ok(short < data.queued.length);
    assert.match(
      await rows.first().innerText(),
      new RegExp("Synthetic job " + LONG + "\\b"),
    );
    await all.click();
    assert.equal(await rows.count(), data.queued.length);
    await p.getByRole("button", { name: "Show the first " + short }).click();
    assert.equal(await rows.count(), short);
    assert.equal(await p.locator(".machine").count(), fleet.length);
    const check = async () =>
      assert.equal(
        await p.evaluate(
          () => document.documentElement.scrollWidth - innerWidth,
        ),
        0,
      );
    await check();
    if (data.queued.length) {
      await p.locator("#queue .row").first().click();
      assert.ok(await p.locator("#detail a").isVisible());
      await check();
    }
    if (fleet.length) {
      await p.locator(".machine").first().click();
      await check();
    }
    await p.locator("#trends").click();
    assert.equal(await p.locator("#days tr").count(), 15);
    await check();
    await p.locator("#live").click();
    await p.keyboard.press("Escape");
    await p.evaluate(() => scrollTo(0, 0));
    await p.screenshot({ path: out + "/display-" + width + ".png" });
    assert.deepEqual(errors, []);
    const freshness = await p.evaluate(() => {
      Date.now = () => data.observed + 181000;
      document.dispatchEvent(new Event("visibilitychange"));
      return document.querySelector("#fresh").textContent;
    });
    assert.match(freshness, /Out of date/);
    assert.deepEqual(errors, []);
    console.log(width, "OK");
    await p.close();
  }
  const page = await b.newPage({
    viewport: { width: 1040, height: 190 },
    deviceScaleFactor: 1.5,
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const template = (name) =>
    readFileSync("lib/" + name + ".html", "utf8").replace(
      "<!-- hardware -->",
      () => readFileSync("lib/hardware.html", "utf8"),
    );
  await page.route("**/*", (r) => r.abort());
  await page.setContent(template("live"));
  const clipped = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    return ["tower", "tower-glass"].filter((model) => {
      drawMachine(canvas, model, "idle");
      const top = canvas.getContext("2d").getImageData(0, 0, canvas.width, 1);
      return top.data.some((value, i) => i % 4 === 3 && value > 0);
    });
  });
  assert.deepEqual(clipped, [], "tower avatars must clear the top edge");
  await page.evaluate(() => {
    document.head.append(...document.body.querySelectorAll("style"));
    document.body.innerHTML = "";
    document.body.style =
      "display:flex;justify-content:center;align-items:center;background:#09131f;height:190px;margin:0;gap:8px";
    for (let kind of ["imac", "optiplex", "mint", "bosgame", "maclab", "mbp"]) {
      const card = document.createElement("div");
      card.style =
        "text-align:center;font:12px system-ui;color:#cedde8;width:164px";
      const el = document.createElement("canvas");
      el.width = 280;
      el.height = 226;
      el.style = "width:140px;height:113px;display:block;margin:auto";
      card.append(el, hardware(kind));
      document.body.append(card);
      drawMachine(el, ownMachine(kind)[0], "busy", [], { name: kind, fill: 0.78 });
    }
  });
  assert.deepEqual(
    await page.evaluate(() =>
      ["maclab-macos-alpha", "mbp-linux-alpha"].map(hardware),
    ),
    ["13″ MacBook Pro · M1", "16″ MacBook Pro · M3"],
  );
  await page.screenshot({ path: out + "/machines.png" });
  await page.evaluate(() => {
    document.body.innerHTML = runnerTags(
      [
        "Linux",
        "macOS",
        "X64",
        "ARM64",
        "Windows",
        "has-docker",
        "has-webgl",
        "xcode-27",
        "ubuntu-24.04",
        "self-hosted",
        "host-mint",
      ],
      false,
    );
    document.body.style.height = "64px";
    document.querySelector(".relay-tags").style.gap = "17px";
  });
  assert.equal(await page.locator(".relay-mark").count(), 10);
  assert.equal(
    await page
      .getByRole("img", { name: "X64", exact: true })
      .getAttribute("title"),
    "X64",
  );
  assert.equal(await page.locator(".custom-tag").textContent(), "host-mint");
  assert.equal(
    (await page.locator(".relay-mark svg").first().boundingBox()).width,
    20,
  );
  await page.screenshot({
    path: out + "/marks.png",
    clip: { x: 220, y: 0, width: 600, height: 64 },
  });
  assert.equal(
    await page.evaluate(() => {
      const test = document.createElement("div");
      test.innerHTML = runnerTags(["<custom>", "x64", "MaCoS", "__proto__"]);
      return (
        test.querySelectorAll("svg").length === 2 &&
        !test.querySelector("custom")
      );
    }),
    true,
  );
  await page.close();
  const replay = await b.newPage();
  replay.on("pageerror", (e) => errors.push(e.message));
  await replay.setContent(template("replay"));
  await replay.waitForTimeout(550);
  assert.ok(await replay.locator(".gh .relay-mark").count());
  await replay.setViewportSize({ width: 320, height: 860 });
  await replay.locator("button.job").first().click({ timeout: 4000 });
  await replay.locator(".need .relay-mark").first().waitFor({ timeout: 3000 });
  assert.equal(
    await replay.evaluate(
      () => document.documentElement.scrollWidth - innerWidth,
    ),
    0,
  );
  assert.deepEqual(errors, []);
  console.log("Hardware gallery and replay OK");
} finally {
  await b.close();
}
