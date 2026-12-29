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
      c = el.getContext("2d");
      c.scale(2, 2);
      c.translate(76, 79);
      deck(86, 55);
      machineModel(kind, 7, -3, 76, { k: "busy", fill: 0.78 });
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
