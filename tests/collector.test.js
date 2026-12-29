import test from "node:test";
import assert from "node:assert/strict";
import { scan } from "../collector/scan.mjs";
import { snapshot } from "../collector/model.mjs";
import { failure, paused, insightFailure } from "../collector/retry.mjs";
const initial = () => ({
  jobs: {},
  checked: {},
  runs: {},
  repos: ["test"],
  samples: [],
  errors: 0,
});
const row = (id, attempt = 1) => ({
  id,
  run_attempt: attempt,
  status: "queued",
});
const job = (id, run) => ({
  id,
  run_id: run,
  name: "CI",
  status: "queued",
  labels: ["self-hosted"],
  created_at: new Date().toISOString(),
});
const answer = (...jobs) => ({ total_count: jobs.length, jobs });
test("busy repo resumes over multiple budgets without a false empty queue", async () => {
  const state = initial(),
    workflow_runs = Array.from({ length: 30 }, (_, i) => row(i + 1));
  let calls = 0;
  for (let turn = 0; turn < 3; turn++) {
    let left = 11;
    const done = await scan(
      state,
      "test",
      async (path) => {
        assert.ok(--left >= 0);
        if (path.includes("runs?")) return { workflow_runs };
        const id = Number(path.split("/")[5]);
        calls++;
        return answer(job(id, id));
      },
      () => left,
    );
    assert.equal(done, turn === 2);
    const d = snapshot(state, [], Date.now());
    assert.equal(d.queued.length, (turn + 1) * 10);
    assert.equal(d.incomplete, turn !== 2);
  }
  assert.equal(calls, 30);
  const stale = snapshot(state, [], Date.now() + 181000);
  assert.equal(stale.incomplete, true);
  assert.equal(stale.queued.length, 0);
});
test("superseded and deleted attempts retire without inventing cancellations", async () => {
  const state = initial();
  const read = async (path) =>
    path.includes("runs?")
      ? { workflow_runs: [row(42, 2)] }
      : answer(job(222, 42));
  state.jobs[111] = {
    id: 111,
    repo: "test",
    run: 42,
    status: "queued",
    labels: ["self-hosted"],
  };
  assert.ok(await scan(state, "test", read, () => 6));
  assert.deepEqual(Object.keys(state.jobs), ["222"]);
  const missing = async (path) => {
    if (path.includes("runs?")) return { workflow_runs: [row(43)] };
    if (path.endsWith("/42"))
      throw Object.assign(Error("absent"), { status: 404 });
    return answer(job(333, 43));
  };
  assert.ok(await scan(state, "test", missing, () => 6));
  assert.deepEqual(Object.keys(state.jobs), ["333"]);
  assert.equal(snapshot(state, [], Date.now()).events.cancellations, 0);
});
test("retry policy honours temporary limits and requires confirmed recovery for authentication", () => {
  for (const error of [
    Error("inventory changed"),
    { killed: true },
    { status: 503 },
    { status: 403 },
  ]) {
    const a = failure(error, {}, 0);
    assert.ok(paused(a, false, 100));
    assert.ok(!paused(a, false, 75001));
  }
  const a = failure(
    { stderr: "HTTP 429", stdout: "Retry-After: 240\r\n" },
    {},
    0,
  );
  assert.equal(a.until, 240000);
  assert.ok(paused(a, true, 120000));
  const b = failure({ status: 401 });
  assert.ok(paused(b));
  assert.ok(!paused(b, true));
});
test("failed attempts do not erase known jobs and are marked incomplete", async () => {
  const state = initial();
  state.jobs[8] = {
    id: 8,
    repo: "test",
    run: 3,
    status: "queued",
    labels: ["self-hosted"],
    created: Date.now(),
    seen: Date.now(),
  };
  const bad = async (path) =>
    path.includes("runs?")
      ? { workflow_runs: [row(3)] }
      : { jobs: [], total_count: 30 };
  assert.equal(await scan(state, "test", bad, () => 5), false);
  const d = snapshot(state, [], Date.now());
  assert.equal(d.queued.length, 1);
  assert.ok(d.incomplete);
});

test("Qwen recovery distinguishes rejection from a transient first failure", () => {
  assert.equal(insightFailure({ stderr: "403 Forbidden" }, null).blocked, true);
  assert.equal(
    insightFailure({ stderr: "quota exceeded" }, null).blocked,
    true,
  );
  assert.equal(insightFailure({ stderr: "503" }, null).attempts, 1);
});
