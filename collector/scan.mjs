import { fromJob } from "./model.mjs";
const active = (j) => !j.end && j.status !== "completed";

// Keep the worklist across polls. A new run must not jump ahead of unfinished work.
export async function scan(state, repo, read, remaining, now = Date.now()) {
  const base = "repos/example-org/" + repo + "/actions/runs";
  const tracked = () =>
    Object.values(state.jobs).filter((j) => j.repo === repo && active(j));
  const page = await read(base + "?per_page=30");
  const latest = new Map(page.workflow_runs.map((r) => [r.id, r]));
  const queue = (state.pending ??= {});
  const completed = ((state.scanned ??= {})[repo] ??= {});
  const todo = (queue[repo] = [
    ...new Set([
      ...(queue[repo] || []),
      ...tracked().map((j) => j.run),
      ...page.workflow_runs
        .filter((r) => r.status !== "completed")
        .map((r) => r.id),
    ]),
  ].filter(
    (id) =>
      !completed[id] ||
      completed[id].at <= now - 180000 ||
      (latest.has(id) &&
        completed[id].version !==
          JSON.stringify([latest.get(id).run_attempt, latest.get(id).status])),
  ));
  const prior = new Set(todo);
  const retire = (id, keep = new Set()) => {
    for (const job of tracked())
      if (job.run === id && !keep.has(job.id)) delete state.jobs[job.id];
  };
  async function collect(id) {
    const r = latest.get(id) || (await read(base + "/" + id));
    const data = await read(
      base + "/" + id + "/attempts/" + r.run_attempt + "/jobs?per_page=100",
    );
    if (!Array.isArray(data.jobs) || data.total_count !== data.jobs.length)
      throw Error("partial attempt");
    // Do not invent a completion or pickup for an absent or superseded job.
    retire(id, new Set(data.jobs.map((j) => j.id)));
    for (const j of data.jobs) {
      if (r.status === "completed" && j.status !== "completed") {
        delete state.jobs[j.id];
        continue;
      }
      state.jobs[j.id] = {
        ...fromJob(repo, j),
        attempt: r.run_attempt,
        seen: Date.now(),
      };
    }
    if (r.status === "completed") state.runs[id] = r.updated_at;
  }
  let failed = false;
  for (const id of prior) {
    if (remaining() < (latest.has(id) ? 1 : 2)) break;
    try {
      await collect(id);
      const r = latest.get(id);
      completed[id] = {
        at: Date.now(),
        version: JSON.stringify([r?.run_attempt, r?.status]),
      };
      todo.shift();
    } catch (e) {
      if (e.status === 404) {
        retire(id);
        todo.shift();
        continue;
      }
      if (e.message === "poll limit" || e.stop) break;
      failed = true;
      todo.push(todo.shift());
    }
  }
  if (todo.length || failed) return false;
  delete queue[repo];
  delete state.scanned[repo];
  state.checked[repo] = Date.now();
  const fill = page.workflow_runs
    .filter(
      (r) =>
        r.status === "completed" &&
        !prior.has(r.id) &&
        Date.parse(r.updated_at) > now - 3600000 &&
        state.runs[r.id] !== r.updated_at,
    )
    .slice(0, 2);
  for (const r of fill) {
    if (remaining() < 8) break;
    try {
      await collect(r.id);
    } catch (e) {
      if (e.status !== 404) state.errors++;
    }
  }
  return true;
}
