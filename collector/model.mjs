export const time = (x) => (x ? Date.parse(x) : null);
export const self = (j) =>
  j.labels.some((l) => l.toLowerCase() === "self-hosted");
export function fromJob(repo, j) {
  const running = j.status === "in_progress",
    done = j.status === "completed";
  return {
    id: j.id,
    repo,
    name: j.name,
    run: j.run_id,
    labels: j.labels || [],
    runner: j.runner_name || "",
    status: j.status,
    result: j.conclusion,
    created: time(j.created_at),
    start: running || (done && j.runner_name) ? time(j.started_at) : null,
    end: time(j.completed_at),
    step: j.steps?.find((s) => s.status === "in_progress")?.name || "",
  };
}
export function snapshot(state, runners, now) {
  const jobs = Object.values(state.jobs).filter(
    (j) => self(j) && j.result !== "skipped" && j.created,
  );
  const active = jobs.filter(
    (j) =>
      !j.end &&
      j.status !== "completed" &&
      (j.seen ?? state.checked[j.repo]) >= now - 180000,
  );
  const incomplete =
    !!state.errors ||
    !!Object.keys(state.pending || {}).length ||
    jobs.some((j) => !j.end && j.status !== "completed" && !active.includes(j));
  const queued = active
    .filter((j) => j.status === "queued" && !j.runner)
    .sort((a, b) => a.created - b.created);
  const running = active.filter((j) => j.status === "in_progress");
  // A stale job drops out of the live list before we know how it ended.
  const unfinished = new Set(
    jobs.filter((j) => !j.end && j.status !== "completed" && j.runner)
      .map((j) => j.runner),
  );
  const cutoff = now - 600000;
  const after = (t) => t > cutoff && t <= now;
  const events = {
    arrivals: jobs.filter((j) => after(j.created)).length,
    starts: jobs.filter((j) => after(j.start)).length,
    cancellations: jobs.filter(
      (j) => !j.start && j.result === "cancelled" && after(j.end),
    ).length,
    finished: jobs.filter((j) => j.start && after(j.end)).length,
  };
  const counts = state.samples.filter((s) => s[0] > now - 3600000);
  const recent = jobs
    .filter((j) => j.end && j.start)
    .sort((a, b) => b.end - a.end);
  const groups = new Map();
  for (const j of recent) {
    const k = j.repo + " / " + j.name,
      a = groups.get(k) || [];
    a.push(j.end - j.start);
    groups.set(k, a);
  }
  for (const j of running) {
    const a = groups.get(j.repo + " / " + j.name) || [];
    j.p95 =
      a.length >= 20
        ? a.sort((a, b) => a - b)[Math.ceil(a.length * 0.95) - 1]
        : null;
  }
  const days = Array.from({ length: 14 }, (_, i) => {
    const until = now - i * 86400000,
      from = until - 86400000;
    const rows = recent.filter((j) => j.end > from && j.end <= until);
    const median = (values) =>
      values.length
        ? values.sort((a, b) => a - b)[Math.floor(values.length / 2)]
        : null;
    return {
      from,
      until,
      n: rows.length,
      wait: median(rows.map((j) => j.start - j.created)),
      runtime: median(rows.map((j) => j.end - j.start)),
    };
  });
  const coverage = state.repos.filter(
    (r) => state.checked[r] >= now - 180000,
  ).length;
  const totals = {};
  // Private runners re-register under the same name. Count from the last
  // positive sighting so gaps in collection cannot prolong a cycle.
  const recentlyOnline = new Set();
  for (const [at, , , , slots] of state.samples) {
    for (const [name, busy] of slots) {
      if (at < now && now - at < 180000) recentlyOnline.add(name);
      const a = (totals[name] ??= [0, 0]);
      a[0] += Number(busy);
      a[1]++;
    }
  }
  return {
    observed: now,
    incomplete: incomplete || !coverage,
    runners: runners.map((r) =>
      r.status === "offline" &&
      recentlyOnline.has(r.name) &&
      !r.busy &&
      !unfinished.has(r.name)
        ? { ...r, cycling: true }
        : r,
    ),
    queued,
    running,
    other: active.length - queued.length - running.length,
    recent: recent.slice(0, 60),
    events,
    days,
    coverage,
    total: state.repos.length,
    totals,
    samples: counts.map((s) => s.slice(0, 4)),
    sourceErrors: state.errors,
  };
}
