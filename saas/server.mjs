// Relay for households. Separate from the private owner view in api/: different storage, sign-in and process.
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { open } from "./db.mjs";
import { auth, limiter, tidy } from "./auth.mjs";
import { addMonth, billing, plan } from "./billing.mjs";
import {
  FRESH,
  Refused,
  clearNames,
  keptNames,
  parse,
  record,
  snapshot,
} from "./observations.mjs";
import { history, ranges } from "./history.mjs";
import {
  defaults,
  evaluate,
  limits,
  noteChange,
  pressing,
  setLine,
  settings,
} from "./incidents.mjs";
import { fit, listed } from "../lib/diagnosis.js";
import { deliver, kinds, reschedule, secret, validate } from "./notify.mjs";
import { summarise, tell } from "./notices.mjs";
import { folder, mailer, reason, smtp, smtpSettings } from "./mail.mjs";
import { minutes, quietUntil, zoned } from "./quiet.mjs";
import * as view from "./views.mjs";

const here = dirname(fileURLToPath(import.meta.url)),
  read = (p) => readFileSync(resolve(here, p), "utf8");
const DAY = 86400000;

// The owner's machine names stay in the private view. Households choose pictures instead.
const live = read("../lib/live.html"),
  hardware = read("../lib/hardware.html").replace(
    /\/\/ <private-names>[^]*?\/\/ <\/private-names>/,
    "const privateMachines = {};",
  );
const between = (s, a, b) => s.slice(s.indexOf(a) + a.length, s.indexOf(b));
const art =
  between(live, "// <scene>", "// </scene>") +
  [...hardware.matchAll(/<script>([^]*?)<\/script>/g)]
    .map((m) => m[1])
    .join("\n");
const assets = {
  "/style.css": ["text/css", read("style.css")],
  "/app.js": ["text/javascript", read("app.js")],
  "/art.js": ["text/javascript", art],
  "/collector.mjs": ["text/javascript", read("collector/relay-collector.mjs")],
};
const json = (o) => JSON.stringify(o).replaceAll("<", "\\u003c");

export function createRelay({
  path = ":memory:",
  clock = Date.now,
  signup = "closed",
  billing: billingMode = "off",
  publicUrl = "",
  allowPrivateWebhooks = false,
  trustProxy = false,
  every = 15000,
  // Either a function that receives finished messages as (address, message), or a mail server from smtp().
  mail = null,
} = {}) {
  if (!["off", "test"].includes(billingMode))
    throw Error("RELAY_BILLING must be off or test.");
  const db = open(path),
    accounts = auth(db),
    bills = billing(db, billingMode),
    post = mailer(mail),
    allow = limiter(),
    codes = new Map(),
    // Recovery codes waiting to be confirmed. Only this process holds them, for up to an hour.
    unsaved = new Map(),
    flashes = new Map(),
    home = publicUrl ? new URL(publicUrl).origin : "";
  const secure = home.startsWith("https:"),
    cookieName = secure ? "__Host-relay" : "relay";
  let port = 0;
  const base = () => home || "http://127.0.0.1:" + port;

  function look(ws) {
    const now = clock(),
      sub = bills.advance(ws, now);
    tell(db, ws, sub, now + (sub?.shift || 0), now, base());
    if (!bills.entitled(sub)) return;
    evaluate(db, ws, now, base());
    summarise(db, ws, settings(db, ws), now, base());
  }
  let sending = null;
  const send = () =>
    (sending ??= deliver(db, clock(), allowPrivateWebhooks).finally(
      () => (sending = null),
    ));
  let pruned = 0;
  async function tick() {
    const now = clock();
    for (const { id } of db.all("SELECT id FROM workspaces"))
      try {
        look(id);
      } catch (e) {
        console.error("Workspace check failed:", e.message);
      }
    if (now - pruned > 3600000) {
      pruned = now;
      prune(now);
    }
    await send();
  }
  function prune(now) {
    const old = now - plan.history * DAY;
    for (const map of [codes, unsaved])
      for (const [k, v] of map) if (v.expires < now) map.delete(k);
    db.tx(() => {
      db.run(
        `DELETE FROM jobs WHERE "end" < ? OR ("end" IS NULL AND seen < ?)`,
        old,
        now - 14 * DAY,
      );
      db.run(`DELETE FROM spans WHERE "to" < ?`, old);
      db.run("DELETE FROM samples WHERE at < ?", now - 2 * DAY);
      db.run("DELETE FROM incidents WHERE resolved < ?", old);
      db.run("DELETE FROM deliveries WHERE created < ?", old);
      db.run("DELETE FROM changes WHERE at < ?", old);
      db.run("DELETE FROM runners WHERE gone < ?", old);
      db.run("DELETE FROM sessions WHERE expires < ?", now);
      db.run("DELETE FROM mail_codes WHERE expires < ?", now);
    });
  }

  async function handle(req, res) {
    const now = clock(),
      host = req.headers.host || "",
      origin = home || "http://" + host;
    const known = home
      ? host === new URL(home).host
      : host === "127.0.0.1:" + port || host === "localhost:" + port;
    const nonce = randomBytes(16).toString("base64");
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader(
      "Content-Security-Policy",
      `default-src 'none'; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
    );
    if (secure) res.setHeader("Strict-Transport-Security", "max-age=31536000");
    if (!known) return reply(421, "text/plain", "Unknown host");
    const url = new URL(req.url, origin),
      at = url.pathname,
      ip =
        (trustProxy &&
          req.headers["x-forwarded-for"]?.split(",").at(-1).trim()) ||
        req.socket.remoteAddress;
    function reply(status, type, body) {
      res.statusCode = status;
      res.setHeader("Content-Type", type + "; charset=utf-8");
      res.end(req.method === "HEAD" ? "" : body);
    }
    const page = (body, status = 200) => reply(status, "text/html", body),
      data = (body, status = 200) =>
        reply(status, "application/json", JSON.stringify(body)),
      go = (to) => {
        res.statusCode = 303;
        res.setHeader("Location", to);
        res.end();
      };
    const body = async (limit) => {
      const parts = [];
      let size = 0;
      for await (const p of req) {
        size += p.length;
        if (size > limit) throw new Refused(413, "large", "Too much data");
        parts.push(p);
      }
      return Buffer.concat(parts).toString("utf8");
    };

    if (at === "/healthz") return data({ ok: !!db.get("SELECT 1 AS ok") });
    if (req.method === "GET" && assets[at]) return reply(200, ...assets[at]);

    // Collector API. It has its own bearer token, never a browser session.
    if (at.startsWith("/api/collector/")) {
      if (req.method !== "POST") return data({ error: "method" }, 405);
      let input;
      const parsed = async (limit) => {
        try {
          return JSON.parse(await body(limit));
        } catch (e) {
          throw e instanceof Refused
            ? e
            : new Refused(400, "invalid", "Invalid JSON");
        }
      };
      if (at === "/api/collector/pair") {
        if (!allow("pair " + ip, 20, 600000, now))
          return data({ error: "slow-down" }, 429);
        input = await parsed(4096);
        const source = String(input.source || ""),
          machine = String(input.machine || "this machine")
            .replace(/[^\w .-]/g, "")
            .slice(0, 60);
        if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(source))
          throw new Refused(400, "invalid", "Invalid GitHub owner");
        const paired = accounts.pair(
          String(input.code || ""),
          { source: source.toLowerCase(), machine },
          now,
        );
        if (!paired)
          return data(
            {
              error: "code",
              message:
                "That code is wrong, already used or expired. Create a new one in Relay.",
            },
            403,
          );
        return data({ token: paired.token });
      }
      const value = /^Bearer ([\w-]{43})$/.exec(
          req.headers.authorization || "",
        )?.[1],
        collector = value && accounts.collector(value);
      if (!collector || collector.revoked)
        return data(
          {
            error: "revoked",
            message: "This machine is no longer connected to Relay.",
          },
          401,
        );
      if (at === "/api/collector/disconnect") {
        accounts.revoke(collector.workspace, collector.id, now);
        look(collector.workspace);
        return data({ ok: true });
      }
      if (at !== "/api/collector/observe")
        return data({ error: "missing" }, 404);
      if (!allow("observe " + collector.id, 30, 60000, now))
        return data({ error: "slow-down" }, 429);
      if (!bills.entitled(bills.advance(collector.workspace, now))) {
        // The machine is alive, so it must not look silent the moment the plan restarts.
        db.run(
          "UPDATE collectors SET contact = ? WHERE id = ?",
          now,
          collector.id,
        );
        return data(
          {
            error: "ended",
            message:
              "The Relay plan for this household has ended. Restart it to keep collecting.",
          },
          402,
        );
      }
      input = parse(await parsed(1500000));
      // Re-read after the body arrives: a revocation during the upload must win.
      const current = accounts.collector(value);
      if (!current || current.revoked)
        return data(
          {
            error: "revoked",
            message: "This machine is no longer connected to Relay.",
          },
          401,
        );
      const out = record(db, current, input, clock());
      evaluate(db, current.workspace, clock(), base());
      send().catch((e) => console.error("Delivery failed:", e.message));
      return data({ ok: true, ...out });
    }

    const cookie = (req.headers.cookie || "")
      .split(/; */)
      .find((c) => c.startsWith(cookieName + "="))
      ?.slice(cookieName.length + 1);
    const me = accounts.session(cookie, now),
      ws = me?.workspace;
    const setCookie = (value, age) =>
      res.setHeader(
        "Set-Cookie",
        `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? "; Secure" : ""}`,
      );
    const enter = (user) => {
      if (me) accounts.close(me.hash);
      const id = accounts.open(user, now);
      setCookie(id, 30 * 86400);
      return accounts.session(id, now);
    };
    const hidden = (csrf) =>
      view.raw(`<input type="hidden" name="csrf" value="${csrf}">`);
    // Shows a new recovery code until it is confirmed, so a reload or a closed tab does not lose it.
    const reveal = (session, code, next) => {
      // Only the newest code works, so an older one on another browser can no longer be confirmed.
      for (const [k, v] of unsaved)
        if (v.email === session.email) unsaved.delete(k);
      const held = { code, next, email: session.email, expires: now + 3600000 };
      unsaved.set(session.hash, held);
      return page(
        view.recovery(
          { ...ctx, me: null, csrf: hidden(session.csrf) },
          { ...held, base: origin },
        ),
      );
    };
    const sub = me && bills.advance(ws, now),
      openCount = () =>
        db.get(
          "SELECT count(*) n FROM incidents WHERE workspace = ? AND " +
            pressing,
          ws,
        ).n;
    const ctx = {
      me,
      now,
      sub,
      billingNow: now + (sub?.shift || 0),
      open: me ? openCount() : 0,
      test: billingMode === "test",
      mail: !!post,
      csrf: me && hidden(me.csrf),
    };
    const flash = (text, bad = false) => flashes.set(me.hash, { text, bad });
    if (
      me &&
      req.method === "GET" &&
      flashes.has(me.hash) &&
      !at.endsWith("/status") &&
      at !== "/fleet" &&
      at !== "/history"
    ) {
      ctx.flash = flashes.get(me.hash);
      flashes.delete(me.hash);
    }
    // Plan changes made by hand should reach the alert routes straight away, not at the next check.
    const refresh = () => {
      look(ws);
      send().catch((e) => console.error("Delivery failed:", e.message));
    };
    const missing = () =>
      page(
        view.failure(
          ctx,
          "Page not found",
          "That page does not exist, or belongs to another household.",
        ),
        404,
      );

    let form = {};
    if (req.method === "POST") {
      const site = req.headers["sec-fetch-site"];
      if (
        (site && site !== "same-origin") ||
        (!site && req.headers.origin !== origin) ||
        (req.headers.origin && req.headers.origin !== origin)
      )
        return page(
          view.failure(
            ctx,
            "Request refused",
            "That form was sent from another site.",
          ),
          403,
        );
      form = Object.fromEntries(new URLSearchParams(await body(65536)));
      const gate = [
        "/signup",
        "/signin",
        "/recover",
        "/recover/email",
        "/reset",
      ].includes(at);
      if (!gate && !me) return go("/signin");
      if (!gate && form.csrf !== me.csrf)
        return page(
          view.failure(
            ctx,
            "This page is out of date",
            "Go back, reload and try again.",
          ),
          403,
        );
    } else if (req.method !== "GET" && req.method !== "HEAD")
      return reply(405, "text/plain", "Method not allowed");

    const route = (req.method === "POST" ? "POST " : "GET ") + at;
    const email = String(form.email || "")
        .trim()
        .toLowerCase(),
      password = String(form.password || "");
    const slow = (what) =>
      !allow(what + " " + ip, 30, 900000, now) ||
      (email && !allow(what + " " + email, 10, 900000, now))
        ? "Too many tries. Wait 15 minutes and try again."
        : "";

    switch (route) {
      case "GET /signup":
        return me
          ? go("/")
          : page(signup === "open" ? view.signup(ctx) : view.closed(ctx));
      case "POST /signup": {
        if (signup !== "open") return page(view.closed(ctx), 403);
        const name = String(form.name || "")
          .replace(/[\u0000-\u001f\u007f]/g, "")
          .trim()
          .slice(0, 60);
        const error =
          slow("signup") ||
          (!name && "Enter a household name.") ||
          accounts.check(email, password);
        if (error) return page(view.signup(ctx, { email, name }, error), 400);
        const made = await accounts.signUp(
          { email, password, name },
          now,
          (id) => bills.start(id, now),
        );
        if (!made)
          return page(
            view.signup(
              ctx,
              { email, name },
              "That email already has a household. Sign in instead.",
            ),
            409,
          );
        return reveal(enter(made.user), made.recovery, "/connect");
      }
      case "GET /signin":
        return me ? go("/") : page(view.signin(ctx));
      case "POST /signin": {
        const limited = slow("signin"),
          user =
            !limited &&
            password.length <= 200 &&
            (await accounts.signIn(email, password));
        if (!user)
          return page(
            view.signin(
              ctx,
              { email },
              limited || "That email and password don’t match.",
            ),
            limited ? 429 : 401,
          );
        enter(user);
        return go("/");
      }
      case "GET /recover":
        return page(view.recover(ctx));
      case "POST /recover": {
        const limited = slow("recover"),
          error = limited || accounts.check(email, password),
          done =
            !error &&
            (await accounts.recover(
              email,
              String(form.recovery || "").slice(0, 100),
              password,
            ));
        if (!done)
          return page(
            view.recover(
              ctx,
              { email },
              error || "That email and recovery code don’t match.",
            ),
            limited ? 429 : 401,
          );
        return reveal(enter(done.user), done.recovery, "/");
      }
      case "POST /recover/email": {
        if (!post) return missing();
        const limited =
          slow("recover") ||
          (email && !allow("reset " + email, 3, 3600000, now)
            ? "Too many tries. Wait an hour and try again."
            : "");
        if (limited)
          return page(view.recover(ctx, { email }, limited, true), 429);
        const link = accounts.resetLink(email, now);
        if (link) post.reset(link, base());
        // The same answer whether or not there is an account, so this page cannot be used to look people up.
        return page(view.mailed(ctx));
      }
      case "GET /reset": {
        // Opening the link changes nothing, because mail scanners open links too. The same-origin referrer policy
        // set above keeps the link from other sites. A stricter one would make browsers hide the form's origin.
        const token = url.searchParams.get("token") || "",
          user = accounts.resetUser(token, now);
        return user
          ? page(view.reset(ctx, { token, email: user.email }))
          : page(view.expired(ctx), 400);
      }
      case "POST /reset": {
        const token = String(form.token || "").slice(0, 100),
          limited = slow("recover"),
          user = !limited && accounts.resetUser(token, now);
        if (!limited && !user) return page(view.expired(ctx), 400);
        const error = limited || accounts.checkPassword(password);
        if (error)
          return page(
            view.reset(ctx, { token, email: user ? user.email : "" }, error),
            limited ? 429 : 400,
          );
        const done = await accounts.useReset(token, password, now);
        if (!done) return page(view.expired(ctx), 400);
        post?.changed(
          done.mailbox,
          done.email,
          "A new password was set by email",
        );
        return reveal(enter(done.id), done.recovery, "/");
      }
      case "GET /":
        if (!me) return page(view.landing(ctx));
        if (
          !db.get(
            "SELECT 1 FROM collectors WHERE workspace = ? AND revoked IS NULL AND observed IS NOT NULL",
            ws,
          ) &&
          !db.get("SELECT 1 FROM jobs WHERE workspace = ? LIMIT 1", ws)
        )
          return go("/connect");
        return page(dashboard());
    }
    if (!me)
      return at === "/fleet" || at === "/history"
        ? data({ error: "signed-out" }, 401)
        : go("/signin");

    const collectors = () =>
        db.all(
          "SELECT * FROM collectors WHERE workspace = ? AND revoked IS NULL ORDER BY created",
          ws,
        ),
      entitled = bills.entitled(sub),
      prefs = settings(db, ws);
    // Says that a runner is meant to sit idle, or takes that back. What it passes over right now is what it is kept from.
    // `again`: it is kept already, and no longer for what it passes over now either.
    const keepIdle = ([source, repo, name], on, again = false) => {
      const r = db.get(
        "SELECT * FROM runners WHERE workspace = ? AND source = ? AND repo = ? AND name = ? AND gone IS NULL",
        ws,
        source,
        repo,
        name,
      );
      // Only a runner that several repositories share can be kept from some of them.
      if (!r || r.repo || (!!r.kept === on && !(on && again))) return false;
      const one = { ...r, labels: JSON.parse(r.labels) },
        d = snapshot(db, ws, now),
        serves = d.runners?.find(
          (x) => x.kept && !x.repo && x.source === source && x.name === name,
        )?.serves,
        passed = [
          ...new Set(
            (d.queued || []).filter((j) => fit(j, one)).map((j) => j.repo),
          ),
        ],
        dropped = passed.filter((x) => serves?.includes(x)),
        not = [...(r.kept && on ? JSON.parse(r.kept).not : []), ...passed];
      if (r.kept && on && !dropped.length) return false;
      db.run(
        "UPDATE runners SET kept = ? WHERE workspace = ? AND source = ? AND repo = ? AND name = ?",
        on ? JSON.stringify({ at: now, not: [...new Set(not)] }) : null,
        ws,
        source,
        repo,
        name,
      );
      noteChange(
        db,
        ws,
        now,
        name +
          (dropped.length && on
            ? " no longer runs work from " + listed(dropped, 6)
            : on
              ? " is meant to stay idle"
              : " should take any job again"),
      );
      return true;
    };
    const minutesOf = (v) =>
      /^\d{1,4}$/.test(v || "") && v >= 2 && v <= 1440 ? Number(v) : null;
    const lineChange = (key, minutes) => {
      setLine(db, ws, key, { minutes, by: "you", at: now });
      noteChange(
        db,
        ws,
        now,
        minutes
          ? "Waits of up to " +
              minutes +
              " minutes are normal for " +
              view.lineName(key)
          : view.lineName(key) + " follows the general waiting limit again",
      );
    };
    switch (route) {
      case "POST /signout":
        accounts.close(me.hash);
        setCookie("", 0);
        return go("/");
      case "GET /fleet":
        return data({
          ...snapshot(db, ws, now),
          now,
          limit: prefs.longWait * 60000,
          limits: limits(prefs),
          stall: prefs.stall * 60000,
          open: openCount(),
          paused: !entitled,
          connected: collectors().length,
          notice: view.notice(sub, ctx.billingNow, me),
        });
      case "GET /history":
        return data(
          history(
            db,
            ws,
            now,
            ranges.find((n) => String(n) === url.searchParams.get("days")),
          ),
        );
      case "GET /connect": {
        const list = collectors(),
          last = codes.get(me.hash),
          // Once a machine has used the code, the next visit is about another account. Nothing was chosen for that one.
          c = list.some((x) => x.created > last?.made) ? null : last;
        return page(
          view.connect(ctx, {
            base: origin,
            collectors: list,
            owner: c?.owner || "",
            names: !!c?.names,
            code: c && c.expires > now ? c.code : "",
          }),
        );
      }
      case "POST /connect": {
        const owner = String(form.owner || "").trim();
        if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(owner))
          flash(
            "Enter the GitHub account or organisation name only, without a link.",
            true,
          );
        else if (!entitled)
          flash("Restart your plan before connecting a machine.", true);
        else {
          // The box was ticked for the account that the page was about. That is no yes for a different one.
          const other =
            form.for && form.for.toLowerCase() !== owner.toLowerCase();
          if (other && form.names === "1")
            flash(
              "Workflow and branch names are off for " +
                owner +
                ". You chose them for " +
                form.for +
                " only. Tick the box if you want them here too.",
            );
          codes.set(me.hash, {
            owner,
            names: form.names === "1" && !other,
            code: accounts.pairCode(ws, now),
            made: now,
            expires: now + 900000,
          });
        }
        return go("/connect");
      }
      // The box changed while a command was on the page. The code in that command stops working, so a copy of it cannot
      // send what the box now says no to, and the page gets a new one.
      case "POST /connect/names": {
        const c = codes.get(me.hash);
        // Another tab has asked for a different account since. A choice made here is not about that one.
        if (
          !c ||
          !entitled ||
          (form.for && form.for.toLowerCase() !== c.owner.toLowerCase())
        )
          return data({ command: null });
        c.names = form.names === "1";
        const paired = collectors().find((x) => x.created > c.made);
        if (paired)
          return data({
            command: null,
            note:
              paired.machine +
              " has already used that code. To change what it sends, run this there: node relay-collector.mjs names " +
              (c.names ? "on" : "off"),
          });
        if (c.expires <= now) return data({ command: null });
        Object.assign(c, {
          code: accounts.pairCode(ws, now),
          made: now,
          expires: now + 900000,
        });
        return data({
          names: c.names,
          choice: view.choice(c.names, c.owner),
          command: view.pairing({ base: origin, ...c }),
        });
      }
      case "POST /names/clear": {
        const source = String(form.source || ""),
          n = clearNames(db, ws, source);
        flash(
          n
            ? "Cleared the workflow and branch names of " +
                n +
                (n === 1 ? " job" : " jobs") +
                " from " +
                source +
                "."
            : "There were no names left to clear.",
          !n,
        );
        return go("/settings#collectors");
      }
      case "GET /connect/status":
        return reply(200, "text/html", view.status(ctx, collectors()).s);
      case "GET /alerts":
        return page(
          view.alerts(ctx, {
            open: db.all(
              "SELECT *, (" +
                pressing +
                ") now FROM incidents WHERE workspace = ? AND resolved IS NULL ORDER BY opened",
              ws,
            ),
            past: db.all(
              "SELECT * FROM incidents WHERE workspace = ? AND resolved > ? ORDER BY resolved DESC LIMIT 100",
              ws,
              now - 30 * DAY,
            ),
            channels: db.get(
              "SELECT count(*) n FROM channels WHERE workspace = ?",
              ws,
            ).n,
            prefs,
            // An all-clear only covers what was looked at.
            cover: collectors()
              .filter((c) => c.observed)
              .map((c) => ({
                ...JSON.parse(c.coverage),
                old: now - c.observed > FRESH,
              }))
              .reduce(
                (a, c) => ({
                  fresh: a.fresh + (c.old ? 0 : c.fresh),
                  total: a.total + c.total,
                  failed: a.failed || c.old || !!c.errors || !!c.pending,
                }),
                { fresh: 0, total: 0, failed: false },
              ),
            idle: db
              .all(
                "SELECT name FROM runners WHERE workspace = ? AND kept IS NOT NULL AND gone IS NULL ORDER BY name",
                ws,
              )
              .map((r) => r.name),
          }),
        );
      case "GET /settings":
        return page(
          view.settings(ctx, {
            base: origin,
            collectors: collectors().map((c) => ({
              ...c,
              // Null from an older collector, which was never asked.
              names: JSON.parse(c.coverage).names ?? null,
            })),
            kept: keptNames(db, ws),
            channels: db.all(
              "SELECT * FROM channels WHERE workspace = ? ORDER BY created",
              ws,
            ),
            prefs,
            runners: db.all(
              "SELECT source, repo, name, model, kept FROM runners WHERE workspace = ? AND gone IS NULL AND ephemeral = 0 ORDER BY name",
              ws,
            ),
            sub,
            users: me.email,
            pending: post && accounts.pending(me.user, now),
          }),
        );
      case "POST /rules": {
        const n = (k, min, max) => {
          const v = Number(form[k]);
          return Number.isInteger(v) && v >= min && v <= max ? v : null;
        };
        const next = {
          ...prefs,
          longWait: n("longWait", 2, 1440),
          stall: n("stall", 10, 7200),
          silence: n("silence", 5, 1440),
          offline: ["any", "all", "blocking"].includes(form.offline)
            ? form.offline
            : defaults.offline,
          offlineAfter: defaults.offlineAfter,
        };
        if (Object.values(next).includes(null))
          flash(
            "Those times are outside the allowed range. Nothing was saved.",
            true,
          );
        else {
          db.run(
            "UPDATE workspaces SET settings = ? WHERE id = ?",
            JSON.stringify(next),
            ws,
          );
          if (next.longWait !== prefs.longWait)
            noteChange(
              db,
              ws,
              now,
              "Long waits are reported after " +
                next.longWait +
                " minutes, was " +
                prefs.longWait,
            );
          look(ws);
          flash("Alert rules saved.");
        }
        return go("/settings#alerts");
      }
      case "POST /quiet": {
        const days = [0, 1, 2, 3, 4, 5, 6].filter((d) => form["day" + d]),
          quiet = {
            on: form.on === "1",
            from: String(form.from || ""),
            to: String(form.to || ""),
            zone: String(form.zone || ""),
            days,
            hold: form.hold === "all" ? "all" : "sleep",
          },
          error =
            minutes(quiet.from) == null || minutes(quiet.to) == null
              ? "Enter both times, like 23:00 and 07:00."
              : quiet.from === quiet.to
                ? "Quiet hours can’t start and end at the same time."
                : !zoned(quiet.zone || " ")
                  ? "Choose your time zone."
                  : quiet.on && !days.length
                    ? "Choose at least one day."
                    : "";
        if (error) flash(error + " Nothing was saved.", true);
        else {
          db.run(
            "UPDATE workspaces SET settings = ? WHERE id = ?",
            JSON.stringify({
              ...prefs,
              quiet,
              weekly: form.weekly === "1",
            }),
            ws,
          );
          // Messages already held follow the new hours, or go now if there are none.
          reschedule(
            db,
            ws,
            now,
            quiet.hold === "all" ? quietUntil(quiet, now) : null,
          );
          refresh();
          flash(
            "Saved. " +
              (quiet.on ? "Quiet hours are on." : "Quiet hours are off.") +
              (form.weekly === "1" ? " Your summary comes on Mondays." : ""),
          );
        }
        return go("/settings#quiet");
      }
      case "POST /mailbox": {
        if (!post) return missing();
        const address = String(form.mailbox || "").trim(),
          error =
            slow("password " + me.user) ||
            (!allow("mailbox " + ws, 5, 3600000, now) &&
              "Too many codes. Wait an hour and try again.") ||
            (!/^[^\s@<>",;:()\\]+@[^\s@<>",;:()\\]+\.[^\s@<>",;:()\\]+$/.test(
              address,
            ) || address.length > 254
              ? "Enter one full email address."
              : "") ||
            (!(await accounts.confirm(
              me.user,
              String(form.current || "").slice(0, 200),
            )) &&
              "Your current password is not right. No email was sent.");
        if (error) flash(error, true);
        else {
          const value = await accounts.offerMailbox(me.user, address, now);
          if (await post.prove(address, value, me.name))
            flash("We sent a code to " + address + ". Type it below.");
          else {
            accounts.dropOffer(me.user);
            flash(
              "The email could not be sent, so there is no code to type. Nothing changed. Try again in a few minutes.",
              true,
            );
          }
        }
        return go("/settings#account");
      }
      case "POST /mailbox/confirm": {
        const done =
          post &&
          accounts.proveMailbox(
            me.user,
            String(form.code || "").slice(0, 40),
            now,
          );
        if (!done)
          flash(
            "That code is wrong or has expired. After five wrong tries you need a new one.",
            true,
          );
        else {
          if (done.old && done.old !== done.address)
            post.changed(
              done.old,
              me.email,
              "Recovery email was moved to another address",
            );
          flash("You can now recover this account by email.");
        }
        return go("/settings#account");
      }
      case "POST /mailbox/remove": {
        const error =
          slow("password " + me.user) ||
          (!(await accounts.confirm(
            me.user,
            String(form.current || "").slice(0, 200),
          )) &&
            "Your current password is not right. Nothing changed.");
        if (error) flash(error, true);
        else {
          const old = accounts.forgetMailbox(me.user);
          if (old)
            post?.changed(old, me.email, "Recovery by email was turned off");
          flash("Recovery by email is off.");
        }
        return go("/settings#account");
      }
      case "POST /channels":
        try {
          if (
            db.get("SELECT count(*) n FROM channels WHERE workspace = ?", ws)
              .n >= 5
          )
            throw Error("You can have up to 5 routes.");
          const href = validate(
              form.kind,
              String(form.url || "").trim(),
              allowPrivateWebhooks,
            ),
            id = crypto.randomUUID();
          db.run(
            "INSERT INTO channels (id, workspace, kind, url, secret, created) VALUES (?,?,?,?,?,?)",
            id,
            ws,
            form.kind,
            href,
            secret(),
            now,
          );
          await probe(id);
        } catch (e) {
          flash(e.message, true);
        }
        return go("/settings#alerts");
      case "POST /runners": {
        const allowed = new Set(view.models.map(([k]) => k)),
          moved = [];
        db.tx(() => {
          for (let i = 0; form["k" + i] && i < 1000; i++) {
            let key;
            try {
              key = JSON.parse(form["k" + i]);
            } catch {
              continue;
            }
            if (
              Array.isArray(key) &&
              key.length === 3 &&
              key.every((x) => typeof x === "string") &&
              allowed.has(form["m" + i])
            ) {
              // An unticked box sends nothing, so the form says that it had boxes.
              if (form.idle && keepIdle(key, form["i" + i] === "1"))
                moved.push(
                  key[2] +
                    (form["i" + i] === "1"
                      ? " is meant to stay idle"
                      : " should take any job again"),
                );
              db.run(
                "UPDATE runners SET model = ? WHERE workspace = ? AND source = ? AND repo = ? AND name = ?",
                form["m" + i],
                ws,
                ...key,
              );
            }
          }
        });
        if (moved.length) refresh();
        flash(["Runners saved", ...moved].join(". ") + ".");
        return go("/settings#runners");
      }
      // One tap from the queue, which reloads itself. Without JavaScript it lands in Settings.
      case "POST /runners/idle": {
        let key;
        try {
          key = JSON.parse(form.key);
        } catch {
          // An absent key fails the validation below.
        }
        const good =
            Array.isArray(key) &&
            key.length === 3 &&
            key.every((x) => typeof x === "string"),
          done = good && keepIdle(key, form.on === "1", form.again === "1");
        if (done) refresh();
        if (/json/.test(req.headers.accept || "")) return data({ ok: done });
        flash(done ? "Saved." : "Nothing changed.", !done);
        return go("/settings#runners");
      }
      case "POST /lines": {
        const lines = Object.entries(prefs.lines),
          next = lines.map(([key, x], i) => {
            const v = String(form["v" + i] ?? "").trim();
            return form["l" + i] === key
              ? [key, x, v ? minutesOf(v) : null, !v || minutesOf(v) != null]
              : [key, x, x.minutes, true];
          });
        if (next.some(([, , , fine]) => !fine))
          flash("Use whole minutes from 2 to 1440. Nothing was saved.", true);
        else {
          for (const [key, x, minutes] of next)
            if (minutes !== x.minutes) lineChange(key, minutes);
          refresh();
          flash("Normal waits saved.");
        }
        return go("/settings#normal");
      }
      case "POST /changes": {
        const title = String(form.title || "")
          .replace(/[\u0000-\u001f\u007f]/g, "")
          .trim()
          .slice(0, 120);
        if (title && allow("note " + ws, 30, 3600000, now))
          db.run(
            "INSERT INTO changes (id, workspace, at, kind, title) VALUES (?,?,?,'note',?)",
            crypto.randomUUID(),
            ws,
            now,
            title,
          );
        return go("/#trends");
      }
      case "GET /plan":
        return page(
          view.planPage(ctx, {
            sub,
            payments: bills.payments(ws),
            channels: db.get(
              "SELECT count(*) n FROM channels WHERE workspace = ?",
              ws,
            ).n,
            told: db.all(
              "SELECT d.*, c.kind FROM deliveries d JOIN channels c ON c.id = d.channel WHERE d.workspace = ? AND d.event = 'plan' ORDER BY d.created DESC, d.rowid DESC LIMIT 20",
              ws,
            ),
          }),
        );
      case "POST /plan/cancel":
        bills.cancel(ws, now);
        refresh();
        flash("Your plan is cancelled.");
        return go("/plan");
      case "POST /plan/resume":
        bills.resume(ws, now);
        flash("Your plan will carry on.");
        return go("/plan");
      case "GET /checkout":
        if (billingMode !== "test" || sub.status === "active")
          return go("/plan");
        return page(
          view.checkout({ ...ctx, firstEnd: addMonth(sub.until) }, sub),
        );
      case "POST /checkout": {
        if (billingMode !== "test") return go("/plan");
        if (!["works", "declines"].includes(form.card))
          return page(
            view.checkout(
              { ...ctx, firstEnd: addMonth(sub.until) },
              sub,
              "Choose what the test card does.",
            ),
            400,
          );
        const { ok } = bills.subscribe(ws, form.card, now);
        if (!ok)
          return page(
            view.checkout(
              { ...ctx, firstEnd: addMonth(sub.until) },
              sub,
              "The test payment was declined. Nothing changed. Try again with a card that works.",
            ),
            402,
          );
        refresh();
        flash("You’re subscribed. This was a test payment.");
        return go("/plan");
      }
      case "GET /test-controls":
        return billingMode === "test"
          ? page(view.controls(ctx, sub))
          : missing();
      case "POST /test-controls/skip":
        if (billingMode !== "test") return missing();
        if ([1, 7, 14, 31].includes(Number(form.days)))
          bills.skip(ws, Number(form.days), now);
        refresh();
        return go("/test-controls");
      case "POST /test-controls/card":
        if (billingMode !== "test") return missing();
        bills.setCard(ws, form.card);
        return go("/test-controls");
      case "GET /export":
        res.setHeader(
          "Content-Disposition",
          'attachment; filename="relay-export.json"',
        );
        return data(exported());
      case "POST /password": {
        const error =
          slow("password " + me.user) ||
          accounts.checkPassword(password) ||
          (!(await accounts.confirm(
            me.user,
            String(form.current || "").slice(0, 200),
          )) &&
            "Your current password is not right.");
        if (error) {
          flash(error, true);
          return go("/settings#account");
        }
        const code = await accounts.reset(me.user, password);
        return reveal(enter(me.user), code, "/settings#account");
      }
      case "GET /recovery": {
        const held = unsaved.get(me.hash);
        return held?.expires > now
          ? page(view.recovery({ ...ctx, me: null }, { ...held, base: origin }))
          : go("/settings#account");
      }
      case "POST /recovery": {
        const held = unsaved.get(me.hash);
        if (!(held?.expires > now)) {
          flash("That code is no longer shown. Make a new one below.", true);
          return go("/settings#account");
        }
        if (tidy(form.tail || "").slice(-4) !== held.code.slice(-4))
          return page(
            view.recovery(
              { ...ctx, me: null },
              { ...held, base: origin },
              "Those are not the last 4 characters. Check what you saved.",
            ),
            400,
          );
        accounts.saved(me.user, now);
        unsaved.delete(me.hash);
        flash("Recovery code confirmed.");
        return go(held.next);
      }
      case "POST /recovery/new": {
        const error =
          slow("password " + me.user) ||
          (!(await accounts.confirm(
            me.user,
            String(form.current || "").slice(0, 200),
          )) &&
            "Your current password is not right. Your old recovery code still works.");
        if (error) {
          flash(error, true);
          return go("/settings#account");
        }
        return reveal(me, await accounts.renew(me.user), "/settings#account");
      }
      case "POST /delete": {
        const error =
          slow("password " + me.user) ||
          (!(await accounts.confirm(
            me.user,
            String(form.current || "").slice(0, 200),
          )) &&
            "Your current password is not right. Nothing was deleted.");
        if (error) {
          flash(error, true);
          return go("/settings#account");
        }
        db.run("DELETE FROM workspaces WHERE id = ?", ws);
        setCookie("", 0);
        return page(
          view.failure(
            { ...ctx, me: null },
            "Household deleted",
            "The account, its history and its connections have been erased.",
          ),
        );
      }
    }
    const part =
      /^\/(alerts|channels|collectors)\/([\w-]{36})(?:\/(\w+))?$/.exec(at);
    if (part) {
      const [, kind, id, action] = part;
      if (kind === "alerts") {
        const i = db.get(
          "SELECT * FROM incidents WHERE workspace = ? AND id = ?",
          ws,
          id,
        );
        if (!i) return missing();
        if (route.startsWith("GET") && !action)
          return page(
            view.incident(
              ctx,
              i,
              db.all(
                `SELECT d.*, k.event, c.kind, (SELECT count(*) FROM covers o WHERE o.delivery = d.id) - 1 others
                 FROM covers k JOIN deliveries d ON d.id = k.delivery JOIN channels c ON c.id = d.channel
                 WHERE d.workspace = ? AND k.incident = ? ORDER BY coalesce(d.delivered, d.tried, d.created), d.rowid`,
                ws,
                id,
              ),
              i.bundle
                ? db.all(
                    "SELECT * FROM incidents WHERE workspace = ? AND bundle = ? AND id <> ? ORDER BY opened, rowid LIMIT 20",
                    ws,
                    i.bundle,
                    id,
                  )
                : [],
              db.all(
                "SELECT id, kind FROM channels WHERE workspace = ? ORDER BY created",
                ws,
              ),
              prefs,
            ),
          );
        if (route.startsWith("POST") && ["mute", "unmute"].includes(action)) {
          db.run(
            "UPDATE incidents SET muted = ? WHERE workspace = ? AND id = ?",
            action === "mute" ? now : null,
            ws,
            id,
          );
          // What the page promises next follows the button straight away, not the next reading.
          refresh();
          return go("/alerts/" + id);
        }
        const s = JSON.parse(i.subject);
        if (route.startsWith("POST") && action === "idle") {
          const again = form.again === "1",
            names = Object.entries((again ? s.reserved : s.deaf) || {})
              .filter(([key]) => {
                const [source, name, more] = key.split("|");
                return !more && keepIdle([source, "", name], true, again);
              })
              .map(([, name]) => name);
          if (names.length) refresh();
          flash(
            names.length && again
              ? "Saved. Relay no longer expects " +
                  listed(names, 6) +
                  " to take that work, unless nothing else can."
              : names.length
                ? listed(names, 6) +
                  (names.length === 1 ? " is" : " are") +
                  " meant to stay idle. You can change that in Settings, under Runners."
                : "Nothing changed. That runner is gone, or was marked already.",
            !names.length,
          );
          return go("/alerts/" + id);
        }
        if (route.startsWith("POST") && action === "normal" && s.pool) {
          const minutes = minutesOf(form.minutes);
          if (minutes == null)
            flash("Use whole minutes from 2 to 1440. Nothing was saved.", true);
          else {
            lineChange(s.source + ":" + s.pool, minutes);
            refresh();
            flash(
              "Saved. Relay now treats up to " +
                minutes +
                " minutes as normal for this line. You can change that in Settings, under Normal waits.",
            );
          }
          return go("/alerts/" + id);
        }
      } else if (route.startsWith("POST")) {
        const row = db.get(
          "SELECT * FROM " + kind + " WHERE workspace = ? AND id = ?",
          ws,
          id,
        );
        if (!row) return missing();
        if (kind === "collectors" && action === "revoke") {
          accounts.revoke(ws, id, now);
          look(ws);
          flash("Disconnected. That machine can no longer send to Relay.");
          return go("/settings");
        }
        if (kind === "channels" && action === "remove") {
          db.run("DELETE FROM channels WHERE workspace = ? AND id = ?", ws, id);
          flash("Route removed.");
          return go("/settings#alerts");
        }
        if (kind === "channels" && action === "test") {
          await probe(id);
          return go("/settings#alerts");
        }
      }
    }
    return missing();

    // Sends one real message and reports what the address actually answered.
    async function probe(channel) {
      if (!allow("test " + ws, 10, 600000, now))
        return flash("Too many tests. Wait 10 minutes.", true);
      const id = crypto.randomUUID();
      db.run(
        "INSERT INTO deliveries (id, workspace, channel, event, body, created, next) VALUES (?,?,?,'test',?,?,?)",
        id,
        ws,
        channel,
        JSON.stringify({
          event: "test",
          title: "Relay test for " + me.name,
          text: "Alerts for your runners will arrive here.",
          url: base() + "/alerts",
          incident: null,
        }),
        now,
        now,
      );
      await deliver(db, now, allowPrivateWebhooks, id);
      const d = db.get(
        "SELECT delivered, error FROM deliveries WHERE id = ?",
        id,
      );
      db.run("UPDATE deliveries SET next = NULL WHERE id = ?", id);
      const name =
        kinds[db.get("SELECT kind FROM channels WHERE id = ?", channel).kind];
      flash(
        d.delivered
          ? "Test delivered to your " + name + "."
          : "The test to your " + name + " failed. " + d.error + ".",
        !d.delivered,
      );
    }
    function exported() {
      const all = (table, fields) =>
        db.all(
          "SELECT " + fields + " FROM " + table + " WHERE workspace = ?",
          ws,
        );
      return {
        exported: new Date(now).toISOString(),
        household: me.name,
        email: me.email,
        jobs: all(
          "jobs",
          `id, source, repo, name, run, number, workflow, branch, labels, runner, status, result, created, start, "end"`,
        ).map((j) => ({ ...j, labels: JSON.parse(j.labels) })),
        runners: all(
          "runners",
          "source, repo, name, labels, state, first, seen, gone",
        ).map((r) => ({ ...r, labels: JSON.parse(r.labels) })),
        availability: all("spans", `source, repo, name, state, "from", "to"`),
        alerts: all(
          "incidents",
          "id, kind, title, why, todo, opened, resolved, outcome, ending",
        ),
        changes: all("changes", "at, kind, title"),
        payments: all("payments", "at, cents, ok, note"),
      };
    }
    function dashboard() {
      return live
        .replace(
          "<!-- config -->",
          () =>
            `<script>window.RELAY = ${json({
              name: me.name,
              nav: view.links(0),
              test: billingMode === "test",
              csrf: me.csrf,
            })}</script>`,
        )
        .replace("<!-- hardware -->", () => hardware)
        .replaceAll("<script>", `<script nonce="${nonce}">`);
    }
  }

  const server = createServer(
    { requestTimeout: 30000, maxHeaderSize: 16384 },
    (req, res) => {
      handle(req, res).catch((e) => {
        const refused = e instanceof Refused;
        if (!refused)
          console.error(
            "Request failed:",
            req.method,
            req.url.split("?")[0],
            e.stack,
          );
        if (res.headersSent) return res.destroy();
        res.statusCode = refused ? e.status : 500;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        if (refused && e.status === 413) res.setHeader("Connection", "close");
        res.end(
          JSON.stringify({
            error: refused ? e.code : "server",
            message: refused ? e.message : "Something went wrong. Try again.",
          }),
        );
      });
    },
  );
  let timer;
  return {
    db,
    tick,
    bills,
    accounts,
    async listen(want = 0, address = "127.0.0.1") {
      await new Promise((ok, no) =>
        server.once("error", no).listen(want, address, ok),
      );
      port = server.address().port;
      if (every) {
        const check = () =>
          tick().catch((e) => console.error("Tick failed:", e.message));
        timer = setInterval(check, every);
        // An alert cut off by a restart goes out now, not at the next check.
        check();
      }
      return base();
    },
    async close() {
      clearInterval(timer);
      server.closeAllConnections();
      await new Promise((ok) => server.close(ok));
      await sending?.catch(() => {});
      db.close();
    },
  };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const env = process.env,
    flag = (v) => process.argv.includes(v);
  const local = flag("--local"),
    path = resolve(env.RELAY_DB || ".saas/relay.sqlite"),
    address = env.RELAY_HOST || "127.0.0.1",
    publicUrl = env.RELAY_PUBLIC_URL || "";
  if (local && (publicUrl || address !== "127.0.0.1"))
    throw Error("--local only serves this machine.");
  if (address !== "127.0.0.1" && !publicUrl.startsWith("https://"))
    throw Error(
      "Set RELAY_PUBLIC_URL to an https address before listening beyond this machine.",
    );
  const mailTo = local ? null : smtpSettings(env),
    post = mailTo && smtp(mailTo);
  if (post && !publicUrl.startsWith("https://"))
    throw Error(
      "Set RELAY_PUBLIC_URL to an https address before turning on email. Reset links need it.",
    );
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const relay = createRelay({
    path,
    signup: local ? "open" : env.RELAY_SIGNUP || "closed",
    billing: local ? "test" : env.RELAY_BILLING || "off",
    publicUrl,
    allowPrivateWebhooks: local || env.RELAY_ALLOW_PRIVATE_WEBHOOKS === "1",
    trustProxy: env.RELAY_TRUST_PROXY === "1",
    // Local mode writes account email to a folder and never sends it, whatever else is set.
    mail: local ? folder(resolve(dirname(path), "mail")) : post,
  });
  const at = await relay.listen(Number(env.PORT ?? 4310), address);
  console.log("Relay is running at " + at);
  if (local)
    console.log(
      "Local test mode: sign-up is open and billing is simulated. Data: " +
        path +
        "\nAccount email is written to " +
        resolve(dirname(path), "mail") +
        " and never sent.",
    );
  // Signs in to the mail server without sending anything, so a wrong password shows up now and not in an emergency.
  if (post)
    post.check().then(
      () =>
        console.log(
          "Recovery email is on. The mail server accepted the sign-in.",
        ),
      (e) =>
        console.error(
          "Recovery email is on, but the mail server check failed: " +
            reason(e),
        ),
    );
  for (const signal of ["SIGINT", "SIGTERM"])
    process.once(signal, () => relay.close().then(() => process.exit(0)));
}
