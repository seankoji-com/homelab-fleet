import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { SignJWT, generateKeyPair } from "jose";
import { owner, signed, issuer, audience } from "../lib/security.js";
import { snapshot, fromJob } from "../collector/model.mjs";
import handler from "../api/relay.js";
import { diagnose } from "../lib/diagnosis.js";

test("private runner cycles never count as capacity or hide a lost job", () => {
  const now = 10000000, name = "imac-linux-alpha", labels = ["self-hosted", "host-imac"];
  const job = { id: 1, name: "build", repo: "app", labels, created: now - 60000, status: "queued" };
  const read = (age, jobs = [], status = "offline") => snapshot({
    jobs, repos: ["app"], checked: { app: now },
    samples: age ? [[now - age, 0, 0, 1, [[name, true]]]] : [],
  }, [{ name, labels, status, busy: false }], now);
  assert.equal(diagnose(read(75000), now).state, "cycling");
  const waiting = diagnose(read(179999, [job]), now);
  assert.equal(waiting.state, "cycling");
  assert.equal(waiting.actions[0].blocked, false);
  assert.equal(waiting.actions[0].command, undefined);
  const mixed = read(75000, [job]);
  mixed.runners.push({ name: "imac-linux-beta", labels, status: "offline" });
  const action = diagnose(mixed, now).actions[0];
  assert.equal(action.kind, "cycling");
  assert.match(action.why, /beta is offline/);
  assert.equal(action.command, undefined);
  mixed.queued = [];
  const empty = diagnose(mixed, now);
  assert.equal(empty.state, "cycling");
  assert.match(empty.hint, /1 other runner is offline/);
  assert.equal(empty.command, "");
  assert.equal(diagnose(read(180000, [job]), now).actions[0].kind, "offline");
  assert.equal(diagnose(read(null), now).state, "dark");
  assert.equal(diagnose(read(75000, [], "online"), now).state, "clear");
  const lost = read(75000, [{ ...job, runner: name, start: now - 30000, status: "in_progress" }]);
  assert.equal(lost.runners[0].cycling, undefined);
  assert.equal(diagnose(lost, now).actions[0].kind, "lost");
  const stale = read(75000, [{ ...lost.running[0], seen: now - 181000 }]);
  assert.equal(stale.running.length, 0);
  assert.equal(stale.incomplete, true);
  assert.equal(stale.runners[0].cycling, undefined);
});
test("requires owner, app, signed access token, canonical host, exact audience, issuer and expiry", async () => {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const headers = { host: "relay.example.invalid" };
  const token = (extra) =>
    new SignJWT({
      email: "owner@example.invalid",
      type: "app",
      sub: "account",
      iss: issuer,
      aud: audience,
      exp: Math.floor(Date.now() / 1000) + 120,
      ...extra,
    })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuedAt()
      .sign(privateKey);
  for (const bad of [
    { email: "other@example.org" },
    { type: "org" },
    { aud: "other" },
    { iss: "https://example.org" },
    { exp: 100 },
  ]) {
    headers["cf-access-jwt-assertion"] = await token(bad);
    assert.equal(await owner(headers, publicKey), false);
  }
  headers["cf-access-jwt-assertion"] = await token({});
  assert.ok(await owner(headers, publicKey));
  assert.equal(
    await owner({ ...headers, host: "relay.vercel.app" }, publicKey),
    false,
  );
  assert.equal(
    await owner(headers, (await generateKeyPair("RS256")).publicKey),
    false,
  );
});
test("every unsigned read or write fails closed", async () => {
  for (let method of ["GET", "POST", "HEAD", "PUT"])
    for (let page of ["replay", "fleet", ""]) {
      const res = {
        setHeader() {},
        status(n) {
          this.code = n;
          return this;
        },
        end() {},
      };
      await handler(
        {
          method,
          query: { page },
          headers: {
            host: "relay.example.invalid",
            "cf-access-authenticated-user-email": "owner@example.invalid",
          },
        },
        res,
      );
      assert.equal(res.code, 403);
    }
});
test("signed publisher data binds timestamp and payload", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const a = { at: Date.now(), n: 5 };
  const signature = (x) =>
    sign(null, Buffer.from(JSON.stringify(x)), privateKey).toString(
      "base64url",
    );
  assert.ok(signed(a, signature(a), publicKey));
  assert.ok(!signed({ ...a, n: 6 }, signature(a), publicKey));
  const old = { at: a.at - 120000 };
  assert.ok(!signed(old, signature(old), publicKey));
});
test("queue counts only unassigned self-hosted jobs with fresh coverage", () => {
  const now = Date.now(),
    labels = ["self-hosted"],
    base = { status: "queued", created_at: new Date(now - 45000), labels };
  const jobs = [
    base,
    { ...base, labels: ["ubuntu-latest"] },
    { ...base, status: "waiting" },
    { ...base, runner_name: "assigned" },
    {
      ...base,
      status: "completed",
      conclusion: "cancelled",
      completed_at: new Date(now - 10),
    },
    {
      ...base,
      status: "in_progress",
      runner_name: "busy",
      started_at: new Date(now - 3000),
    },
  ].map((j, id) => fromJob("repo", { ...j, id }));
  const state = { jobs, checked: { repo: now }, repos: ["repo"], samples: [] };
  const result = snapshot(state, [], now);
  assert.deepEqual(
    result.queued.map((j) => j.id),
    [0],
  );
  assert.equal(result.running.length, 1);
  assert.equal(result.events.starts, 1);
  assert.equal(result.events.cancellations, 1);
  assert.equal(snapshot(state, [], now + 190000).queued.length, 0);
});
