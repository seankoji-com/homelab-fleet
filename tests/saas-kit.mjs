// Shared helpers for the household service tests. Synthetic data and loopback only.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer as listen } from "node:net";
import { TLSSocket } from "node:tls";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createRelay } from "../saas/server.mjs";

export const root = fileURLToPath(new URL("..", import.meta.url));
export const password = "a long test password";
export function scratch() {
  const dir = join(root, ".saas", "test-" + randomUUID().slice(0, 8));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { dir, clean: () => rmSync(dir, { recursive: true, force: true }) };
}

// A browser without JavaScript: cookies, same-origin forms and hidden fields.
export function browser(base) {
  let cookie = "";
  const self = {
    base,
    async get(path, headers = {}) {
      const r = await fetch(self.base + path, {
        redirect: "manual",
        headers: { cookie, ...headers },
      });
      return self.read(r);
    },
    async read(r) {
      const set = r.headers.getSetCookie?.()[0];
      if (set) cookie = set.split(";")[0];
      return {
        status: r.status,
        to: r.headers.get("location"),
        headers: r.headers,
        text: await r.text(),
      };
    },
    async follow(path) {
      let r = await self.get(path);
      for (let i = 0; i < 4 && r.to; i++)
        r = await self.get(r.to.split("#")[0]);
      return r;
    },
    async post(path, fields = {}, headers = {}) {
      const page = await self.get("/settings"),
        csrf = /name="csrf" value="([^"]+)"/.exec(page.text)?.[1] || "";
      const r = await fetch(self.base + path, {
        method: "POST",
        redirect: "manual",
        headers: { cookie, origin: self.base, ...headers },
        body: new URLSearchParams({ csrf, ...fields }),
      });
      return self.read(r);
    },
    async json(path) {
      return JSON.parse((await self.get(path)).text);
    },
    async join(
      name,
      email = name.toLowerCase().replace(/\W/g, "") + "@example.test",
    ) {
      const r = await self.post("/signup", { name, email, password });
      if (r.status !== 200) throw Error("sign-up failed: " + r.text);
      self.recovery = /<code>([0-9A-Z-]{29})<\/code>/.exec(r.text)[1];
      self.email = email;
      return self;
    },
    async code(owner) {
      await self.post("/connect", { owner });
      return /--code ([0-9A-Z-]{19})/.exec(
        (await self.get("/connect")).text,
      )[1];
    },
    cookie: () => cookie,
  };
  return self;
}

export async function api(base, path, body, token) {
  const r = await fetch(base + "/api/collector/" + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token && { authorization: "Bearer " + token }),
    },
    body: JSON.stringify(body),
  });
  return { status: r.status, ...(await r.json()) };
}

export function run(args, env = {}, onLine) {
  const child = spawn(process.execPath, args, {
    cwd: root,
    env: { PATH: process.env.PATH, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const p = { child, out: "" };
  const feed = (d) => {
    p.out += d;
    onLine?.(p.out);
  };
  child.stdout.setEncoding("utf8").on("data", feed);
  child.stderr.setEncoding("utf8").on("data", feed);
  p.done = new Promise((ok) => child.on("exit", (code) => ok(code)));
  p.until = async (pattern, ms = 15000) => {
    const end = Date.now() + ms;
    while (!pattern.test(p.out)) {
      if (Date.now() > end)
        throw Error("Timed out waiting for " + pattern + "\n" + p.out);
      await new Promise((ok) => setTimeout(ok, 25));
    }
    return pattern.exec(p.out);
  };
  p.stop = async (signal = "SIGTERM") => {
    if (child.exitCode == null && child.signalCode == null) child.kill(signal);
    await p.done;
  };
  keep(() => p.stop("SIGKILL"));
  return p;
}
const opened = [];
export const keep = (close) => opened.push(close);
export const closeAll = () =>
  Promise.allSettled(opened.splice(0).map((close) => close()));
export const script = "saas/collector/relay-collector.mjs";
export function machine(dir, name, token) {
  const home = join(dir, name),
    file = join(home, "github-token");
  mkdirSync(home, { recursive: true });
  writeFileSync(file, token, { mode: 0o600 });
  const env = { RELAY_HOME: home, HOME: home, RELAY_INTERVAL_MS: "150" };
  return {
    home,
    file,
    env,
    command: (...args) => run([script, ...args], env),
    pair: (server, hub, code, ...more) =>
      run(
        [
          script,
          "pair",
          "--server",
          server,
          "--owner",
          hub.owner,
          "--code",
          code,
          "--github-api",
          hub.url,
          "--token-file",
          file,
          ...more,
        ],
        env,
      ),
  };
}
export async function serve(env) {
  const p = run(["saas/server.mjs"], {
    RELAY_SIGNUP: "open",
    RELAY_BILLING: "test",
    RELAY_ALLOW_PRIVATE_WEBHOOKS: "1",
    PORT: "0",
    ...env,
  });
  const [, base] = await p.until(/running at (\S+)/);
  return Object.assign(p, { base });
}
// Receives alerts the way a customer's phone route or webhook would.
export async function inbox() {
  const box = { got: [], answer: 200 };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const d of req) body += d;
    box.got.push({
      path: req.url,
      headers: req.headers,
      body,
      json: () => JSON.parse(body),
    });
    res.writeHead(box.answer);
    res.end();
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  box.url = "http://127.0.0.1:" + server.address().port;
  box.close = () => (
    server.closeAllConnections(),
    new Promise((ok) => server.close(ok))
  );
  keep(box.close);
  return box;
}
export const until = async (test, ms = 10000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await test();
    if (value) return value;
    if (Date.now() > end) throw Error("Timed out: " + test);
    await new Promise((ok) => setTimeout(ok, 30));
  }
};

// What the server has written to disk, read from outside it. Waiting for this makes a kill land after the write.
export function stored(path, sql, ...args) {
  const db = new DatabaseSync(path, { readOnly: true, timeout: 2000 });
  try {
    return db.prepare(sql).get(...args);
  } finally {
    db.close();
  }
}

// A household on a server in this process, with a clock the test can move.
export async function local(options = {}) {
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
  const t = {
    relay,
    base,
    now: () => Date.now() + ahead,
    skip: (ms) => (ahead += ms),
    // A household with one collector per account, and a function that uploads a reading from each.
    async house(name, ...accounts) {
      const user = await browser(base).join(name),
        send = {};
      for (const source of accounts) {
        const { token } = await api(base, "pair", {
          code: await user.code(source),
          source,
          machine: "closet",
        });
        send[source] = async (runners, jobs = [], more = {}) => {
          const at = t.now(),
            r = await api(
              base,
              "observe",
              {
                v: 1,
                sent: at,
                observed: at,
                runners,
                jobs: jobs.map((j) => ({ ...j, seen: at })),
                gone: [],
                coverage: {
                  fresh: 1,
                  total: 1,
                  errors: 0,
                  pending: 0,
                  backfill: 0,
                },
                problem: null,
                ...more,
              },
              token,
            );
          await relay.tick();
          return r;
        };
      }
      return { user, send };
    },
  };
  return t;
}
export const runner = (
  name,
  labels,
  status = "online",
  busy = false,
  repo = "",
) => ({
  name,
  repo,
  labels,
  status,
  busy,
});
let next = 0;
export const job = (repo, name, labels, created, more = {}) => ({
  id: ++next,
  repo,
  name,
  run: next * 10,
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
export const ran = (
  repo,
  name,
  labels,
  on,
  end,
  wait,
  run,
  result = "success",
) =>
  job(repo, name, labels, end - run - wait, {
    runner: on,
    status: "completed",
    result,
    start: end - run,
    end,
  });
export const never = (repo, name, labels, end, wait) =>
  job(repo, name, labels, end - wait, {
    status: "completed",
    result: "cancelled",
    end,
  });
export const heard = (box, path) =>
  box.got.filter((x) => x.path === path).map((x) => x.json());

const MIN = 60000;
// One household with one route. `play` sends the same reading once a minute.
export async function scene(name, ...accounts) {
  const t = await local(
      typeof accounts[0] === "object" ? accounts.shift() : {},
    ),
    box = await inbox(),
    { user, send } = await t.house(name, ...accounts);
  await user.post("/channels", { kind: "json", url: box.url + "/a" });
  // Long scenarios outlive the trial.
  await user.post("/checkout", { card: "works" });
  const said = () =>
    heard(box, "/a")
      .filter((x) => x.incident)
      .map((x) => x.event + ": " + x.title);
  return {
    ...t,
    box,
    user,
    send,
    said,
    // Four-minute steps still count as unbroken collection, and keep long stretches cheap.
    async play(minutes, source, runners, jobs = [], step = 1) {
      for (let i = 0; i < minutes; i += step) {
        t.skip(Math.min(step, minutes - i) * MIN);
        const r = await send[source](runners, jobs);
        assert.equal(r.status, 200, JSON.stringify(r));
      }
    },
    page: async () =>
      (await user.get("/alerts")).text
        .replace(/<head[^]*?<\/head>|<[^>]+>/g, " ")
        .replace(/\s+/g, " "),
    open: () =>
      t.relay.db.all("SELECT * FROM incidents WHERE resolved IS NULL"),
    last: () =>
      t.relay.db.get("SELECT * FROM incidents ORDER BY resolved DESC LIMIT 1"),
  };
}
export const start = (j, on, at) =>
  Object.assign(j, { status: "in_progress", runner: on, start: at });
export const cancel = (j, at) =>
  Object.assign(j, { status: "completed", result: "cancelled", end: at });

// Quiet hours that began `ago` minutes back and last `long` minutes, on the test's own clock.
// It starts on a whole minute, so rounding never takes a bite out of a test's margin.
export const hours = (s, ago, long, more = {}) => {
  s.skip(MIN - (s.now() % MIN));
  const hhmm = (t) => new Date(t).toISOString().slice(11, 16),
    from = s.now() - ago * MIN;
  return s.user.post("/quiet", {
    on: "1",
    from: hhmm(from),
    to: hhmm(from + long * MIN),
    zone: "UTC",
    hold: "sleep",
    ...Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => ["day" + d, "1"])),
    ...more,
  });
};

// A certificate for 127.0.0.1 that exists only for this run.
export function certificate(dir) {
  const key = join(dir, "mail.key"),
    cert = join(dir, "mail.crt");
  execFileSync(
    "openssl",
    [
      ..."req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1".split(
        " ",
      ),
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: "ignore" },
  );
  return { key: readFileSync(key), cert: readFileSync(cert), file: cert };
}
// A pretend mail server on loopback. It speaks enough SMTP to receive a message, and keeps it in memory.
export async function mailServer({ tls, user = "", pass = "" } = {}) {
  const box = { got: [], logins: 0, plain: 0, answer: null, offer: true };
  const talk = (socket, safe) => {
    let data = null,
      left = "",
      to = "";
    const say = (s) => socket.write(s + "\r\n");
    socket.on("error", () => {});
    const feed = (chunk) => {
      left += chunk;
      for (let n; (n = left.indexOf("\r\n")) >= 0;) {
        const line = left.slice(0, n);
        left = left.slice(n + 2);
        if (data) {
          if (line !== ".") data.push(line.replace(/^\.\./, "."));
          else {
            box.got.push({ to, safe, text: data.join("\n") });
            data = null;
            say("250 2.0.0 Taken");
          }
          continue;
        }
        const word = line.slice(0, 4).toUpperCase();
        if (word === "EHLO") {
          say("250-loopback");
          if (tls && !safe && box.offer) say("250-STARTTLS");
          if (user) say("250-AUTH PLAIN");
          say("250 SMTPUTF8");
        } else if (line.toUpperCase() === "STARTTLS" && !box.offer) {
          say("502 5.5.1 Not here");
        } else if (line.toUpperCase() === "STARTTLS") {
          say("220 Go ahead");
          socket.off("data", feed);
          talk(
            new TLSSocket(socket, {
              isServer: true,
              key: tls.key,
              cert: tls.cert,
            }),
            true,
          );
          return;
        } else if (word === "AUTH") {
          box.logins++;
          const [, name, word2] = Buffer.from(
            line.split(" ")[2] || "",
            "base64",
          )
            .toString()
            .split("\0");
          say(
            name === user && word2 === pass
              ? "235 2.7.0 Welcome"
              : "535 5.7.8 No such sign-in for " + name,
          );
        } else if (word === "MAIL") {
          if (!safe) box.plain++;
          say(box.answer || "250 2.1.0 OK");
        } else if (word === "RCPT") {
          to = /<(.+)>/.exec(line)[1];
          say("250 2.1.5 OK");
        } else if (word === "DATA") {
          data = [];
          say("354 Go on");
        } else if (word === "QUIT") {
          say("221 Bye");
          socket.end();
        } else say("250 OK");
      }
    };
    socket.setEncoding("utf8").on("data", feed);
  };
  const open = new Set(),
    server = listen((socket) => {
      open.add(socket);
      socket.on("close", () => open.delete(socket));
      talk(socket, false);
      socket.write("220 loopback ESMTP\r\n");
    });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  box.port = server.address().port;
  keep(
    () => (
      open.forEach((s) => s.destroy()),
      new Promise((ok) => server.close(ok))
    ),
  );
  return box;
}
