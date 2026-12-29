// A synthetic GitHub on loopback. Tests and the UI exercise use it with the real collector.
import { createServer } from "node:http";
import { createHash } from "node:crypto";

export const linux = ["self-hosted", "Linux", "X64"],
  mac = ["self-hosted", "macOS", "ARM64"];

export async function fakeGitHub({ owner, kind = "Organization", token }) {
  const hub = {
    owner,
    token,
    runners: [],
    repos: new Map(),
    requests: [],
    unchanged: 0,
    deny: new Set(),
    down: false,
  };
  let next = 1000;
  const iso = (t) => (t == null ? null : new Date(t).toISOString());
  hub.runner = (name, labels, state = "idle", repo = "") => {
    const r = { id: ++next, name, labels, state, repo };
    hub.runners.push(r);
    return r;
  };
  hub.repo = (name) => {
    if (!hub.repos.has(name)) hub.repos.set(name, new Map());
    return hub.repos.get(name);
  };
  // state: queued, in_progress or completed
  hub.job = (
    repo,
    name,
    labels,
    { created, start, end, result, runner, host, step, run } = {},
  ) => {
    const id = ++next,
      runs = hub.repo(repo);
    const r = run ?? { id: ++next, attempt: 1, jobs: [] };
    runs.set(r.id, r);
    const j = {
      id,
      name,
      labels,
      created: created ?? Date.now(),
      start,
      end,
      result,
      runner,
      host,
      step,
      run: r,
    };
    r.jobs.push(j);
    return j;
  };
  const status = (j) =>
    j.end ? "completed" : j.start ? "in_progress" : "queued";
  const runOf = (r) => {
    const all = r.jobs.map(status),
      state = all.every((s) => s === "completed")
        ? "completed"
        : all.some((s) => s === "in_progress")
          ? "in_progress"
          : "queued";
    return {
      id: r.id,
      name: r.workflow ?? "CI",
      run_number: r.number ?? r.id - 1000,
      head_branch: r.branch ?? "main",
      run_attempt: r.attempt,
      status: state,
      updated_at: iso(
        Math.max(...r.jobs.map((j) => j.end || j.start || j.created)),
      ),
    };
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://x"),
      path = url.pathname,
      page = Number(url.searchParams.get("page") || 1),
      per = Number(url.searchParams.get("per_page") || 30);
    hub.requests.push({
      method: req.method,
      path: req.url,
      auth: req.headers.authorization,
    });
    const send = (code, data, headers = {}) => {
      const body = JSON.stringify(data),
        etag = '"' + createHash("sha1").update(body).digest("hex") + '"';
      if (code === 200 && req.headers["if-none-match"] === etag) {
        hub.unchanged++;
        res.writeHead(304, { etag });
        return res.end();
      }
      res.writeHead(code, {
        "content-type": "application/json",
        etag,
        "x-ratelimit-limit": 5000,
        "x-ratelimit-remaining": 4800,
        "x-ratelimit-reset": Math.floor(Date.now() / 1000) + 3000,
        ...headers,
      });
      res.end(body);
    };
    if (hub.down) return req.socket.destroy();
    if (req.headers.authorization !== "Bearer " + hub.token)
      return send(401, { message: "Bad credentials" });
    if (hub.limited)
      return send(429, {}, { "retry-after": String(hub.limited) });
    for (const d of hub.deny)
      if (path.includes(d))
        return send(403, { message: "Resource not accessible" });
    const slice = (list) => list.slice((page - 1) * per, page * per);
    if (path === "/users/" + owner)
      return send(200, { login: owner, type: kind });
    if (path === "/orgs/" + owner + "/repos" || path === "/user/repos")
      return send(
        200,
        slice(
          [...hub.repos.keys()].map((n) => ({
            full_name: owner + "/" + n,
            owner: { login: owner },
            archived: false,
            disabled: false,
          })),
        ),
      );
    const listRunners = (repo) => {
      const rows = hub.runners.filter((r) => r.repo === repo);
      return send(200, {
        total_count: rows.length,
        runners: slice(rows).map((r) => ({
          id: r.id,
          name: r.name,
          os: "linux",
          status: r.state === "offline" ? "offline" : "online",
          busy: r.state === "busy",
          labels: r.labels.map((name) => ({ name })),
        })),
      });
    };
    if (path === "/orgs/" + owner + "/actions/runners") return listRunners("");
    const m = new RegExp(
      "^/repos/" + owner + "/([^/]+)/actions/(runners|runs)(?:/(\\d+)/jobs)?$",
    ).exec(path);
    if (!m || !hub.repos.has(m[1])) return send(404, { message: "Not Found" });
    if (m[2] === "runners") return listRunners(owner + "/" + m[1]);
    const runs = hub.repos.get(m[1]);
    if (!m[3]) {
      let rows = [...runs.values()]
        .filter((r) => r.jobs.length)
        .map(runOf)
        .sort((a, b) => b.id - a.id);
      const want = url.searchParams.get("status");
      if (want) rows = rows.filter((r) => r.status === want);
      return send(200, {
        total_count: rows.length,
        workflow_runs: slice(rows),
      });
    }
    const r = runs.get(Number(m[3]));
    if (!r) return send(404, { message: "Not Found" });
    send(200, {
      total_count: r.jobs.length,
      jobs: slice(r.jobs).map((j) => ({
        id: j.id,
        run_id: r.id,
        name: j.name,
        labels: j.labels,
        status: status(j),
        conclusion: j.end ? j.result || "success" : null,
        created_at: iso(j.created),
        started_at: iso(j.start || j.created),
        completed_at: iso(j.end),
        runner_name: j.runner || null,
        runner_id:
          j.host ?? hub.runners.find((x) => x.name === j.runner)?.id ?? null,
        steps: j.step ? [{ name: j.step, status: "in_progress" }] : [],
      })),
    });
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  hub.url = "http://127.0.0.1:" + server.address().port;
  hub.close = () => (
    server.closeAllConnections(),
    new Promise((ok) => server.close(ok))
  );
  return hub;
}
