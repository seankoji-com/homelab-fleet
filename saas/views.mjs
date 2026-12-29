// Server-rendered pages. Every form works without JavaScript.
import { count, duration, listed, roughly } from "../lib/diagnosis.js";
import { plan } from "./billing.mjs";
import { kinds, REPLACED, withdrawn } from "./notify.mjs";
import { ended } from "./incidents.mjs";
import { quietUntil } from "./quiet.mjs";
import { day as plainDay } from "./notices.mjs";

const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
class Raw {
  constructor(s) {
    this.s = s;
  }
}
export const raw = (s) => new Raw(s);
const text = (v) =>
  v instanceof Raw
    ? v.s
    : Array.isArray(v)
      ? v.map(text).join("")
      : v == null || v === false
        ? ""
        : esc(v);
export const h = (parts, ...values) =>
  raw(
    parts.reduce(
      (out, p, i) => out + p + (i < values.length ? text(values[i]) : ""),
      "",
    ),
  );
const ticks = (s) => raw(esc(s).replace(/`([^`]+)`/g, "<code>$1</code>"));
export const when = (t, short) =>
  t
    ? h`<time datetime="${new Date(t).toISOString()}" data-style="${short ? "day" : "full"}">${new Date(
        t,
      )
        .toISOString()
        .slice(0, short ? 10 : 16)
        .replace("T", " ")}${short ? "" : " UTC"}</time>`
    : "never";
const command = (s, label = "Copy") =>
  h`<div class="command"><pre tabindex="0"><code>${s}</code></pre><button type="button" class="quiet" data-copy hidden>${label}</button></div>`;
const logo = raw(
  '<svg viewBox="0 0 32 32" fill="none" stroke="#68e8dc" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="m4 14 11-7 13 8-6 4-8-5"/><path d="m4 20 5-3 8 5 5-3" opacity=".75"/><path d="m9 23.5 6 3.5 5-3" opacity=".5"/></svg>',
);

export const links = (open) => [
  ["/", "Queue"],
  ["/#trends", "Trends"],
  ["/alerts", "Alerts", open],
  ["/settings", "Settings"],
];

export function notice(sub, now, me) {
  if (!sub) return null;
  const left = Math.max(1, Math.ceil((sub.until - now) / 86400000));
  if (sub.status === "trial" && left <= 3)
    return {
      tone: "gold",
      text:
        "Your trial ends in " +
        count(left, "day") +
        ". Subscribe to keep collecting.",
      href: "/plan",
      action: "See plan",
    };
  if (sub.status === "past_due")
    return {
      tone: "coral",
      text:
        "Your last payment was declined. Relay keeps working until " +
        plainDay(sub.until + plan.grace * 86400000) +
        ".",
      href: "/plan",
      action: "Fix payment",
    };
  if (sub.status === "ended")
    return {
      tone: "coral",
      text: sub.erase
        ? "Your subscription has ended, so collection and alerts are off. History is kept until " +
          plainDay(sub.erase) +
          "."
        : "Your subscription has ended and its history has been erased.",
      href: "/plan",
      action: "Restart",
    };
  if (me && !me.saved)
    return {
      tone: "gold",
      text: "Recovery code not confirmed.",
      href: "/recovery",
      action: "Save it now",
    };
  return null;
}

export function layout(ctx, title, body, current = "") {
  const { me, open, sub, test, flash } = ctx,
    note = me && notice(sub, ctx.billingNow, me);
  return h`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · Relay</title><link rel="stylesheet" href="/style.css"><script src="/app.js" defer></script></head>
<body><a class="skip" href="#main">Skip to content</a>
<header><a class="brand" href="/">${logo}<span>Relay</span></a>${me && h`<span class="note">${me.name}</span>`}
<nav aria-label="Main">${
    me
      ? links(open).map(
          ([href, label, n]) =>
            h`<a href="${href}" ${href === current ? raw('aria-current="page"') : ""}>${label}${n ? h` <b class="badge">${n}<span class="sr"> open</span></b>` : ""}</a>`,
        )
      : h`<a href="/signin">Sign in</a><a class="button" href="/signup">Start free trial</a>`
  }</nav></header>
${note && h`<p class="banner ${note.tone}" role="status">${note.text} <a href="${note.href}">${note.action}</a></p>`}
${flash && h`<p class="banner ${flash.bad ? "coral" : "teal"}" role="${flash.bad ? "alert" : "status"}">${flash.text}</p>`}
<main id="main">${body}</main>
<footer>${test ? h`<span class="testmark">Test billing. No real payments.</span> ${me && h`<a href="/test-controls">Test controls</a>`}` : ""}${me && h`<form method="post" action="/signout">${ctx.csrf}<button class="link">Sign out</button></form>`}</footer>
</body></html>`.s;
}

const field = (label, name, attrs = "", hint = "") =>
  h`<label class="field"><span>${label}</span><input name="${name}" ${raw(attrs)}${hint && raw(' aria-describedby="hint-' + name + '"')}>${hint && h`<small id="hint-${name}">${hint}</small>`}</label>`;
const problem = (error) =>
  error && h`<p class="error" role="alert">${error}</p>`;

// Said the same way wherever somebody decides about it.
const SENT =
  "Repository, job, step and runner names, run numbers, labels, results and times.";
export const landing = (ctx) =>
  layout(
    ctx,
    "Know why your runners are stuck",
    h`<section class="hero"><div><h1>Know why your build is stuck <span class="gold">before you go looking.</span></h1>
<p class="lead">Relay watches the GitHub Actions runners you host at home. It shows which jobs are waiting, names what is holding them up, and messages you with the fix.</p>
<p class="cta"><a class="button big" href="/signup">Start 14-day trial</a> <span>${plan.price} a month per household after that. Any number of runners.</span></p></div>
<figure class="art"><div class="fleet"><canvas data-machine="tower-glass" data-state="busy"></canvas><canvas data-machine="laptop-13" data-state="idle"></canvas><canvas data-machine="mini" data-state="offline" data-waiting="3"></canvas></div>
<div class="sample"><small>Example alert</small><b>garage-mini is offline and is the only match</b><p>3 jobs waiting, oldest 18m 4s. Only garage-mini can run <code>gpu</code>.</p><p class="teal">Wake the machine, then run <code>sudo ./svc.sh start</code></p></div></figure></section>
<section class="three"><div><h2>One reason per job</h2><p>A label nobody has, a machine that is asleep, a busy pool, or GitHub holding the job back. Each one needs a different fix, so Relay says which it is.</p></div>
<div><h2>Alerts you can believe</h2><p>One alert per problem, however many pushes or repositories hit it, and another word if the queue really gets worse. “Recovered” means Relay saw it fixed. A cancelled job or a removed runner is reported as exactly that. Send alerts to ntfy, Discord, Slack or your own webhook, and set quiet hours for machines that sleep.</p></div>
<div><h2>History you can act on</h2><p>See which labels cost the most waiting, how long each machine was down, which jobs never ran, and what changed after you added a runner. History goes back 90 days.</p></div></section>
<section class="split"><div><h2>Why not GitHub’s runner page?</h2><p>It is free and shows which runners are online now. It does not say why a job is waiting, message you, or keep a history. If you only look now and then, you may not need Relay.</p></div>
<div><h2>What leaves your machine</h2><p>${SENT} Workflow and branch names go too, but only if you say so. Your GitHub token stays on your machine. Relay never receives code, logs or secrets.</p></div></section>`,
  );

export const signup = (ctx, v = {}, error) =>
  layout(
    ctx,
    "Start your trial",
    h`<form class="card narrow" method="post" action="/signup"><h1>Start your trial</h1><p>14 days, no card. ${plan.price} a month per household if you stay.</p>${problem(error)}
${field("Household name", "name", 'required maxlength="60" autocomplete="organization" value="' + esc(v.name) + '"', "Shown at the top of your dashboard.")}
${field("Email", "email", 'type="email" required autocomplete="username" value="' + esc(v.email) + '"')}
${field("Password", "password", 'type="password" required minlength="12" autocomplete="new-password"', "At least 12 characters.")}
<button class="button big">Create household</button><p class="note">Already have one? <a href="/signin">Sign in</a></p></form>`,
  );
export const closed = (ctx) =>
  layout(
    ctx,
    "Sign-up is closed",
    h`<div class="card narrow"><h1>Sign-up is closed</h1><p>This server is not taking new households at the moment. Existing households can still <a href="/signin">sign in</a>.</p></div>`,
  );
export const signin = (ctx, v = {}, error) =>
  layout(
    ctx,
    "Sign in",
    h`<form class="card narrow" method="post" action="/signin"><h1>Sign in</h1>${problem(error)}
${field("Email", "email", 'type="email" required autocomplete="username" value="' + esc(v.email) + '"')}
${field("Password", "password", 'type="password" required autocomplete="current-password"')}
<button class="button big">Sign in</button><p class="note"><a href="/recover">Forgot your password?</a></p></form>`,
  );
export const recover = (ctx, v = {}, error, byMail) =>
  layout(
    ctx,
    "Recover your account",
    h`<form class="card narrow" method="post" action="/recover"><h1>Set a new password</h1><p>Use the recovery code you saved when you signed up. It works once, and you will get a new one.</p>${!byMail && problem(error)}
${field("Email", "email", 'type="email" required autocomplete="username" value="' + esc(v.email) + '"')}
${field("Recovery code", "recovery", 'required autocomplete="off" spellcheck="false"')}
${field("New password", "password", 'type="password" required minlength="12" autocomplete="new-password"', "At least 12 characters.")}
<button class="button big">Set password</button><p class="note">Lost the code? If you are still signed in on another browser, make a new one there in Settings, under Account.${!ctx.mail && " Otherwise Relay can’t restore access."}</p></form>
${
  ctx.mail &&
  h`<form class="card narrow" method="post" action="/recover/email"><h2>Use your recovery email</h2><p>This works if you added and confirmed one in Settings.</p>${byMail && problem(error)}
${field("Email you sign in with", "email", 'type="email" required autocomplete="username" value="' + esc(v.email) + '"')}
<button class="quiet">Send me a link</button></form>`
}`,
  );
export const mailed = (ctx) =>
  layout(
    ctx,
    "Check your email",
    h`<div class="card narrow"><h1>Check your recovery email</h1><p>If that account has a confirmed recovery email, a link is on its way. It works once, for 30 minutes.</p><p>Nothing arrived? The account may not have one. Use your <a href="/recover">recovery code</a> instead.</p></div>`,
  );
export const reset = (ctx, { token, email }, error) =>
  layout(
    ctx,
    "Set a new password",
    h`<form class="card narrow" method="post" action="/reset"><h1>Set a new password</h1><p>For ${email || "your account"}. This signs out every browser and gives you a new recovery code.</p>${problem(error)}<input type="hidden" name="token" value="${token}">
${field("New password", "password", 'type="password" required minlength="12" autocomplete="new-password"', "At least 12 characters.")}
<button class="button big">Set password</button></form>`,
  );
export const expired = (ctx) =>
  layout(
    ctx,
    "Link expired",
    h`<div class="card narrow"><h1>That link no longer works</h1><p>Links work once, for 30 minutes, and only the newest one counts. Your password has not changed.</p><p><a class="button" href="/recover">Ask for a new link</a></p></div>`,
  );
export const recovery = (ctx, { code, next, email, base }, error) =>
  layout(
    ctx,
    "Save your recovery code",
    h`<form class="card narrow" method="post" action="/recovery">${ctx.csrf}<h1>Save your recovery code</h1><p>${ctx.mail ? "This gets you back in if you forget your password. You can also add a recovery email later, in Settings." : "This is the only way back in if you forget your password. This server does not send email."}</p>${command(code)}
<p><a class="quiet" download="relay-recovery-code.txt" href="data:text/plain;charset=utf-8,${encodeURIComponent(
      "Relay recovery code\n\nAccount: " +
        email +
        "\nCode: " +
        code +
        "\n\nTo use it, open " +
        base +
        "/recover\nIt works once. Keep it somewhere other than this computer.\n",
    )}">Download as a text file</a></p>
<p class="note">Keep it in a password manager or on paper. You can reopen this page for one hour.</p>${problem(error)}
${field("Last 4 characters of the code", "tail", 'required maxlength="29" autocomplete="off" autocapitalize="characters" spellcheck="false"', "Read them from the copy you saved, to check it is right.")}
<button class="button big">Confirm and continue</button><p class="note"><a href="${next}">Do this later</a></p></form>`,
  );
export const failure = (ctx, title, message) =>
  layout(
    ctx,
    title,
    h`<div class="card narrow"><h1>${title}</h1><p>${message}</p><p><a href="/">Go to Relay</a></p></div>`,
  );

// The commands that pair a machine. What they say about names is what the box above them says.
export const pairing = ({
  base,
  owner,
  code,
  names,
}) => `mkdir -p ~/relay && cd ~/relay
curl -fsS ${base}/collector.mjs -o relay-collector.mjs
node relay-collector.mjs pair --server ${base} --owner ${owner} --code ${code} --names ${names ? "on" : "off"}`;
export const connect = (ctx, { code, owner, names, base, collectors }) =>
  layout(
    ctx,
    "Connect your runners",
    h`<h1>Connect your runners</h1><p class="lead">A small script on one of your machines reads GitHub and sends Relay what it sees.</p>
<ol class="steps">
<li><h2>Create a read-only GitHub token</h2><p>In GitHub, open <a target="_blank" rel="noreferrer" href="https://github.com/settings/personal-access-tokens/new">new fine-grained token<span class="sr"> (opens in a new tab)</span></a>. Choose the account or organisation that owns your runners, select the repositories to watch, and set:</p>
<table class="plain"><tr><th scope="col">Runners belong to</th><th scope="col">Permissions, all read-only</th></tr><tr><td>An organisation</td><td>Repository <b>Actions</b>, organisation <b>Self-hosted runners</b></td></tr><tr><td>Your own account</td><td>Repository <b>Actions</b> and <b>Administration</b></td></tr></table>
<p class="note">Keep the token for the next step. It stays on your machine and is never sent to Relay. If your organisation also has runners registered to single repositories, grant <b>Administration</b> too and add <code>--repos name,name</code> to the pair command.</p></li>
<li><h2>Pair a machine that stays on</h2><p>It needs Node 22 or later. It can be one of your runners.</p>
<div class="sends"><p><b>What it sends to Relay:</b> ${SENT}</p><p><b>What it never sends:</b> your GitHub token, code, logs or secrets.</p></div>
<div class="pairing" data-for="${names ? "on" : "off"}"><input type="checkbox" id="names" name="names" value="1" form="pair" autocomplete="off" ${names ? raw("checked") : ""}><label for="names">Also send workflow and branch names. They tell apart jobs with the same name. A branch can be named after something you have not announced. This is off for each account unless you tick it, and you can change it later.</label><form method="post" action="/connect" class="inline" id="pair">${ctx.csrf}<input type="hidden" name="for" value="${owner}">${field("GitHub account or organisation", "owner", 'required pattern="[A-Za-z0-9][A-Za-z0-9\\-]{0,38}" autocomplete="off" spellcheck="false" value="' + esc(owner) + '"')}<button class="${code ? "quiet" : "button"}">${code ? "New code" : "Create pairing code"}</button></form>
${
  code &&
  h`<div class="paired"><p class="choice" role="status">${choice(names, owner)}</p>${command(pairing({ base, owner, code, names }))}</div><p class="changed gold">You changed what is sent, so the command for the other choice is gone. Press “New code” to get the right one.</p><p class="note">The code works once, for 15 minutes, for this household only. The script asks for your GitHub token and checks it before using the code.</p>`
}</div></li>
<li><h2>Start it, and keep it running</h2>${command("node relay-collector.mjs run")}<p>Once you see data below, press Ctrl+C and set it to start with the machine:</p>${command("node relay-collector.mjs service")}<p class="note">This writes a systemd, launchd or Task Scheduler entry and prints the command that turns it on.</p></li>
</ol>
<section aria-label="Connection status"><div id="status" role="status" data-poll="/connect/status">${status(ctx, collectors)}</div></section>`,
  );
export const status = (ctx, collectors) => {
  const stage = (done, title, detail) =>
    h`<li class="${done ? "done" : ""}"><b>${title}</b><span class="sr">${done ? " done" : " waiting"}</span>${detail && h`<small>${detail}</small>`}</li>`;
  const c = collectors.at(-1),
    p = c?.problem && JSON.parse(c.problem),
    cover = c && JSON.parse(c.coverage);
  return h`<div class="card"><h2>${c?.observed ? "Connected" : c ? "Paired. Waiting for the first reading" : "Waiting for your machine"}</h2>
<ul class="checks">${stage(!!c, "Machine paired", c && c.machine + " for " + c.source)}
${stage(!!c?.observed && !p, "GitHub readable", p ? p.message : c?.observed ? count(cover.fresh, "repository", "repositories") + " checked" : "")}
${stage(!!c?.observed, "First reading received", c?.observed ? duration(ctx.now - c.contact) + " ago" : "")}</ul>
${p && h`<p class="error" role="alert">${p.message} On ${c.machine}, run <code>node relay-collector.mjs check</code>.</p>`}
${c?.observed && h`<p><a class="button big" href="/">Open your queue</a> <a href="/settings#alerts">Then choose where alerts go</a></p>`}</div>`;
};

const names = {
  unmatched: "No match",
  offline: "Offline",
  undispatched: "Held back",
  wait: "Long wait",
  slow: "Stalled",
  lost: "Runner lost",
  silent: "Silent collector",
  access: "GitHub access",
  down: "Offline",
  dark: "All offline",
  none: "No runners",
  line: "In line",
  stuck: "Not moving",
};
// How each alert really ended. Only the first one is good news.
const outcomes = {
  recovered: "Recovered after ",
  ended: "Ended after ",
  quiet: "Not fixed. Quiet after ",
  removed: "Runner removed after ",
  unwatched: "No longer watched after ",
  moved: "Joined another alert after ",
  rules: "Closed by your rules after ",
};
const origin = (i) => JSON.parse(i.subject).origin;
const state = (i, now) =>
  i.kind === "line" && !i.resolved && !i.clearing && !i.idle
    ? (origin(i).kind === "undispatched" ? "In line for " : "Fixed ") +
      duration(now - JSON.parse(i.subject).since) +
      (origin(i).kind === "undispatched" ? "" : " ago")
    : i.resolved
      ? (outcomes[i.outcome] || "Cleared after ") + ended(i, now)
      : i.clearing
        ? "Clear for " + duration(now - i.clearing)
        : i.idle
          ? "Quiet for " + duration(now - i.idle)
          : "Open " + ended(i, now);
const line = (i, now) =>
  h`<li><a class="incident ${i.resolved || i.clearing || i.idle || i.kind === "line" ? "past" : ""} ${i.outcome === "recovered" || (i.kind === "line" && origin(i).kind !== "undispatched") ? "good" : ""}" href="/alerts/${i.id}"><span class="tag">${names[i.kind]}</span><span><b>${ticks(i.title)}</b><small>${i.resolved ? ticks(i.ending || i.why) : i.clearing ? "It looks fixed. Relay is making sure before it says so." : i.idle ? "Not fixed, but no job is waiting on it now." : ticks(i.why)}</small></span><em>${state(i, now)}${i.muted && !i.resolved ? " · muted" : ""}</em></a></li>`;
// Machines that went offline together sit under one heading, each with its own row and page.
const rows = (list, now) => {
  const groups = new Map();
  for (const i of list) {
    const key = i.bundle || i.id;
    (groups.get(key) || groups.set(key, []).get(key)).push(i);
  }
  return h`<ul class="list">${[...groups.values()].map((g) =>
    g.length > 1
      ? h`<li class="bundle"><p><b>${g.length} alerts that came up together.</b> Relay reports them in one message.</p><ul>${g.map((i) => line(i, now))}</ul></li>`
      : line(g[0], now),
  )}</ul>`;
};
// A line as people see it: the labels, and the account only where it helps.
export const lineName = (key, several) => {
  const n = key.indexOf(":");
  return key.slice(n + 1) + (several ? " (" + key.slice(0, n) + ")" : "");
};
const accounts = (prefs) =>
  new Set(Object.keys(prefs.lines).map((k) => k.split(":")[0])).size > 1;
// What has been set aside as normal, shown where somebody would ask why there was no alert.
const normal = (prefs, idle) => {
  const lines = Object.entries(prefs.lines).filter(([, x]) => x.minutes);
  return (
    (lines.length > 0 || idle.length > 0) &&
    h`<p class="note">Normal here, so not reported: ${[
      ...lines.map(
        ([k, x]) =>
          h`waits of up to ${x.minutes} minutes for <b>${lineName(k, accounts(prefs))}</b>${x.by === "relay" && " (learned)"}`,
      ),
      ...idle.map((name) => h`<b>${name}</b> sitting idle`),
    ].map(
      (x, i, all) => h`${i > 0 && (i === all.length - 1 ? " and " : ", ")}${x}`,
    )}. <a href="/settings#${lines.length ? "normal" : "runners"}">Change</a></p>`
  );
};
export const alerts = (
  ctx,
  { open: all, past, channels, prefs, idle = [], cover },
) => {
  const off = ctx.sub?.status === "ended",
    // Repositories that were not read just now can hold a job that nobody has seen yet.
    part = !off && cover && (cover.failed || cover.fresh < cover.total),
    open = off ? all : all.filter((i) => i.now),
    watching = off ? [] : all.filter((i) => !i.now);
  return layout(
    ctx,
    "Alerts",
    h`<h1>${
      ctx.sub?.status === "ended"
        ? h`<span class="coral">Alerts are off.</span>`
        : open.length
          ? h`${count(open.length, "problem")} open. <span class="coral">${open.length === 1 ? "It needs" : "They need"} you.</span>`
          : h`<span class="${part ? "gold" : "teal"}">${part ? "Nothing seen that needs you" : "Nothing needs you"}${watching.length > 0 && " now"}.</span>`
    }</h1>${part && h`<p class="note">${cover.fresh} of ${count(cover.total, "repository", "repositories")} checked in the last 3 minutes. ${cover.failed ? "The last check was not complete, so something may be missing here." : inTurn(cover.fresh, cover.total)}</p>`}${ctx.sub?.status === "ended" && open.length > 0 && h`<p class="lead">These were open when your plan ended. Relay is no longer checking them.</p>`}
${!channels && h`<div class="card callout"><p><b>These alerts only show here.</b> Add ntfy, Discord, Slack or a webhook to hear about them when Relay is closed.</p><a class="button" href="/settings#alerts">Add a route</a></div>`}
${open.length ? rows(open, ctx.now) : !watching.length && h`<p class="lead">Relay opens an alert when no runner has a job’s labels, a needed runner or every runner is offline, a job stalls or waits too long, or the collector goes quiet.</p>`}
${watching.length > 0 && h`<h2 class="${open.length ? "sep" : ""}">Still watching</h2><p class="note">Nothing to do here now. Either no job is waiting on the cause, or it is fixed and Relay is making sure or waiting for the last jobs to start. If one gets in the way again, it returns to the top.</p>${rows(watching, ctx.now)}`}
${normal(prefs, idle)}
<h2 class="sep">Last 30 days</h2>${past.length ? rows(past, ctx.now) : h`<p class="note">No past alerts.</p>`}`,
    "/alerts",
  );
};
// The collector always reads repositories with active jobs and the ones pushed to last. The others wait their turn.
export const inTurn = (fresh, total) =>
  "The others are read in turn" +
  (fresh ? ", each about every " + roughly((180000 * total) / fresh) : "") +
  ", so a new job there can take that long to show.";
const events = {
  worse: "“Getting worse”",
  opened: "Alert",
  resolved: "Recovery",
  reminder: "Reminder",
  changed: "New cause",
  ended: "Update",
  eased: "Progress",
};
const sent = (d, now) => {
  const to = kinds[d.kind],
    more =
      d.others > 0 && ", in one message with " + count(d.others, "other alert");
  if (d.delivered) return h`${"sent to " + to}${more}`;
  if (d.next && d.held > now)
    return h`held for quiet hours until ${when(d.next)}`;
  if (d.next && !d.tried && d.next > now)
    return h`goes to ${to} at ${when(d.next)}, so that related news arrives together`;
  if (d.error?.startsWith(REPLACED))
    return h`not delivered to ${to}. ${d.error}`;
  if (d.tried)
    return h`<span class="coral">${d.next ? "not delivered yet" : "not delivered"} to ${to}${d.error && ": " + d.error}</span>${!d.next && !withdrawn(d.error) && " Relay says it again when this route works or a job gets stuck again, and otherwise after a day."}`;
  return d.next ? h`is on its way to ${to}` : h`not sent to ${to}: ${d.error}`;
};
// Why each route was or was not told, and when it hears next. Worked out where that is decided, in notify.mjs.
const outlook = (ctx, i, deliveries, routes) => {
  if (i.resolved || ctx.sub?.status === "ended") return "";
  const plan = JSON.parse(i.outlook),
    // Routes that hear the same share a line.
    said = new Map();
  for (const r of routes) {
    const x = plan[r.id] || {},
      d = deliveries.findLast((d) => d.channel === r.id && d.next),
      line =
        d?.held > ctx.now
          ? h`Held for quiet hours, with current details when it goes. It goes out at ${when(d.next)}.`
          : d?.error && !x.back
            ? h`<span class="coral">Not delivered yet: ${d.error}.</span> Relay keeps the message current and tries again at ${when(d.next)}.`
            : x.why
              ? h`${x.why}${x.what && x.next && h` ${x.what} ${when(x.next)}.`}`
              : h`Nothing has been decided yet. Relay looks again within a minute.`;
    if (said.has(line.s)) said.get(line.s).names.push(kinds[r.kind]);
    else said.set(line.s, { names: [kinds[r.kind]], line });
  }
  return h`<h2>What you hear, and when</h2>${
    routes.length
      ? h`<ul class="outlook">${[...said].map(([, { names, line }]) => h`<li><b>${listed(names, 10)}</b> ${line}</li>`)}</ul>`
      : h`<p>You have no alert route, so this shows only here. <a href="/settings#alerts">Add a route</a></p>`
  }`;
};
// Messages send the reader to the alert's page. On that page the same words have to say where to look.
const HERE = "on this alert’s page";
const here = (s) => s.replaceAll(HERE, "below");
// Two answers that stop the next alert like this one, not only this one.
const usual = (ctx, i, s, prefs) => {
  const idle = Object.entries(s.deaf || {})
    .filter(([key]) => key.split("|").length === 2)
    .map(([, name]) => name);
  if (i.kind === "undispatched" && s.line && !i.resolved && idle.length)
    return h`<form class="card callout" method="post" action="/alerts/${i.id}/idle">${ctx.csrf}<p><b>${idle.length === 1 ? `Is ${idle[0]} meant to stay idle?` : `Are ${listed(idle)} meant to stay idle?`}</b> Say so if ${idle.length === 1 ? "it is" : "they are"} kept for other repositories. Relay still tells you if ${idle.length === 1 ? "it stops" : "they stop"} taking work ${idle.length === 1 ? "it has" : "they have"} done before, or if nothing else can run a job.</p><button class="quiet">Yes, that’s intended</button></form>`;
  const kept = Object.values(s.reserved || {});
  if (i.kind === "undispatched" && s.line && !i.resolved && kept.length)
    return h`<form class="card callout" method="post" action="/alerts/${i.id}/idle">${ctx.csrf}<input type="hidden" name="again" value="1"><p><b>Does ${listed(kept)} still run work from ${listed([...new Set(s.wants.map((w) => w.repo))])}?</b> You keep ${kept.length === 1 ? "it" : "them"} for certain jobs, and Relay counted this work among them because ${kept.length === 1 ? "it has" : "they have"} run it before. If that has changed, Relay leaves it to your other runners.</p><button class="quiet">Not any more</button></form>`;
  const set = prefs.lines[s.source + ":" + s.pool];
  // Nobody means to wait for hours, so it is not offered then.
  // Unless the advice above it says that this is the place to do it.
  if (
    i.kind !== "wait" ||
    !s.pool ||
    (!set && s.peak > 7200000 && (i.resolved || !i.todo.includes(HERE)))
  )
    return "";
  const // Room above the longest wait of this alert, in steps of five minutes.
    room = Math.min(
      1440,
      Math.ceil(
        (Math.max(s.peak || 0, prefs.longWait * 60000) * 1.2) / 300000,
      ) * 5,
    );
  return h`<form class="card callout" method="post" action="/alerts/${i.id}/normal">${ctx.csrf}<p><b>Is a wait like this normal for ${s.pool}?</b> ${set?.minutes ? h`Relay treats up to ${set.minutes} minutes as normal for it${set.by === "relay" ? ", learned from alerts that cleared by themselves" : ""}.` : h`The general limit is ${prefs.longWait} minutes.`} Other labels keep theirs.${s.left?.length > 0 && !i.resolved && h` ${listed(s.left)} left this line within the last week, so the wait may be longer than it used to be.`}</p><span class="pair"><label class="field short"><span>Fine up to (minutes)</span><input name="minutes" type="number" min="2" max="1440" required value="${set?.minutes || room}"></label><button class="quiet">Save as normal</button></span></form>`;
};
export const incident = (
  ctx,
  i,
  deliveries,
  related = [],
  routes = [],
  prefs = { lines: {} },
) => {
  const s = JSON.parse(i.subject),
    inLine = i.kind === "line" && !i.resolved && !i.idle && !i.clearing,
    // In the order things happened, which is not the order they were saved in.
    steps = [
      [i.opened, h`Opened${s.origin && h`: ${ticks(s.origin.title)}`}`],
      ...(s.origin
        ? [
            [
              s.since,
              s.origin.kind === "undispatched"
                ? "The runner took other work"
                : "Fixed. Jobs still in line",
            ],
            ...(s.started > s.since
              ? [[s.started, "A job in that line last started"]]
              : []),
          ]
        : []),
      ...deliveries.map((d) => [
        d.delivered || d.tried || d.created,
        h`${events[d.event]} ${sent(d, ctx.now)}`,
      ]),
      ...(i.resolved
        ? [
            [
              i.resolved,
              i.outcome === "recovered" || !i.outcome ? "Cleared" : "Closed",
            ],
          ]
        : []),
    ].sort((a, b) => a[0] - b[0]);
  return layout(
    ctx,
    i.title.replaceAll("`", ""),
    h`<p><a href="/alerts">← Alerts</a></p><p class="tag ${inLine && "calm"}">${names[i.kind]}</p><h1>${ticks(i.title)}</h1>
<p class="lead ${i.outcome === "recovered" || i.clearing || inLine ? "teal" : i.resolved || i.idle ? "" : "coral"}">${state(i, ctx.now)}.${i.repeats > 0 && " It has come back " + count(i.repeats, "time") + "."}</p>
${!i.resolved && i.idle && h`<p>No job is waiting on this now, but Relay has not seen it fixed.</p>`}${!i.resolved && i.clearing && h`<p>It looks fixed. Relay is making sure before it says so.</p>`}
${!i.resolved && s.habit > 0 && h`<div class="card callout"><p><b>Is this machine meant to be off at this time?</b> Quiet hours stop these alerts and keep the ones about stuck jobs.</p><a class="button" href="/settings#quiet">Set quiet hours</a></div>`}
<div class="card"><h2>${i.resolved ? "What happened" : i.idle || i.clearing ? "When it was last a problem" : "What is happening"}</h2><p>${ticks(i.why)}</p>${i.resolved && i.ending && h`<p><b>${ticks(i.ending)}</b></p>`}${!i.resolved && h`<h2>What to do</h2><p>${ticks(here(i.todo))}</p>${i.command && command(i.command)}`}
${s.job && !i.resolved && !i.idle && h`<p><a href="/#job-${s.job}">Show ${s.name || "the job"} in the queue</a></p>`}</div>
${related.length > 0 && h`<h2>Came up at the same time</h2><p class="note">Relay can’t see whether they share a cause, so each keeps its own alert.</p><ul class="list">${related.map((r) => line(r, ctx.now))}</ul>`}
${outlook(ctx, i, deliveries, routes)}
${usual(ctx, i, s, prefs)}
<h2>Timeline</h2><ul class="timeline">${steps.map(([t, what]) => h`<li>${when(t)} ${what}</li>`)}</ul>
${!i.resolved && h`<form method="post" action="/alerts/${i.id}/${i.muted ? "unmute" : "mute"}">${ctx.csrf}<button class="quiet">${i.muted ? "Unmute" : "Mute this alert"}</button> <span class="note">${i.muted ? "No reminders or updates, and no word if it gets worse, unless the cause changes." : "Stops reminders and updates for this alert, even if it gets worse. Relay still tells you if the cause changes. The next alert like it is not muted."}</span></form>`}`,
    "/alerts",
  );
};

export const models = [
  ["", "Choose for me"],
  ["tower-glass", "Tower, glass side"],
  ["sff", "Small desktop"],
  ["mini", "Mini PC"],
  ["laptop-13", "Laptop, 13 inch"],
  ["laptop-16", "Laptop, 16 inch"],
  ["desktop", "All-in-one"],
];
export const choice = (names, owner) =>
  names
    ? "This command turns on sending workflow and branch names for " +
      owner +
      "."
    : "This command does not send workflow or branch names for " + owner + ".";
// `n` is how many jobs still have names that were stored before Relay asked.
const sends = (names, n) =>
  names == null
    ? n
      ? "An older collector. Relay drops the workflow and branch names it sends now, because nobody chose to send them. " +
        count(n, "job") +
        (n === 1 ? " still has" : " still have") +
        " names from before. You can clear them below."
      : "An older collector. Relay keeps no workflow or branch names from it, because nobody chose to send them."
    : names.length
      ? "Sends " + names.join(" and ") + " names, as you chose"
      : "Does not send workflow or branch names";
// What leaves the household's machine, how to change it, and what an update would and would not add.
const choose = (base, collectors, stored) => {
  const older = collectors.filter((c) => c.observed && c.names == null),
    old = older.length > 0,
    left = older.some((c) => stored.some((x) => x.source === c.source));
  return h`<details ${old && raw("open")}><summary>What is sent, and how to change it</summary><p>${SENT} Never your GitHub token, code, logs or secrets.</p>
<p>Workflow and branch names are your choice. They tell apart jobs with the same name. On the collector’s machine, in its folder, run one of these. It counts from the next reading, and turning names off also clears the ones Relay has stored.</p>${command("node relay-collector.mjs names on")}${command("node relay-collector.mjs names off")}
${old && h`<p><b>An older collector is connected.</b> It keeps working. It may still send workflow and branch names, and Relay drops them on arrival.${left && " The ones stored before that stay until you clear them."} To choose, download the new one over it and restart it. The new one adds run numbers, and sends no workflow or branch names until you turn them on.</p>${command(`curl -fsS ${base}/collector.mjs -o relay-collector.mjs`)}`}</details>`;
};
// Names that are still stored, also from a machine that is gone and can no longer be told to stop.
const kept = (ctx, rows, collectors) =>
  rows.length > 0 &&
  h`<h3 id="names">Stored workflow and branch names</h3><ul class="rows">${rows.map(
    ({ source, n }) => {
      const mine = collectors.filter((c) => c.source === source),
        on = mine.some((c) => c.names?.length);
      return h`<li><span><b>${source}</b><small>On ${count(n, "job")}. ${
        on
          ? "Its collector still sends them, so turn that off first or they come back."
          : !mine.length
            ? "Its collector is disconnected."
            : mine.some((c) => c.names == null)
              ? "Stored before Relay asked. They stay until you clear them, and no new ones are added."
              : "Its collector does not send them any more."
      }</small></span><form method="post" action="/names/clear">${ctx.csrf}<input type="hidden" name="source" value="${source}"><button class="quiet" data-confirm="Clear them?">Clear names<span class="sr"> from ${source}</span></button></form></li>`;
    },
  )}</ul><p class="note">This removes the names from every stored job, and from the download. Jobs, times and results stay.</p>`;
export const settings = (
  ctx,
  {
    base,
    collectors,
    kept: stored,
    channels,
    prefs,
    runners,
    sub,
    users,
    pending,
  },
) =>
  layout(
    ctx,
    "Settings",
    h`<h1>Settings</h1>
<nav class="jump" aria-label="On this page"><a href="#collectors">Collectors</a><a href="#alerts">Alerts</a><a href="#quiet">Quiet hours</a>${runners.length > 0 && h`<a href="#runners">Runners</a>`}<a href="#plan">Plan</a><a href="#account">Account</a></nav>
<section id="collectors" class="card"><div class="head"><h2>Collectors</h2><a class="quiet" href="/connect">Connect a machine</a></div>
${
  collectors.length
    ? h`<ul class="rows">${collectors.map((c) => {
        const p = c.problem && JSON.parse(c.problem);
        return h`<li><span><b>${c.source}</b><small>${c.machine} · ${c.contact ? "heard from " + duration(ctx.now - c.contact) + " ago" : "not started"}</small>${c.observed && h`<small>${sends(c.names, stored.find((x) => x.source === c.source)?.n)}</small>`}${p && h`<small class="coral">${p.message}</small>`}</span>
<form method="post" action="/collectors/${c.id}/revoke">${ctx.csrf}<button class="quiet" data-confirm="Disconnect?">Disconnect<span class="sr"> ${c.source}</span></button></form></li>`;
      })}</ul><p class="note">Disconnecting stops that machine from sending at once. Its history stays.</p>${choose(base, collectors, stored)}`
    : h`<p>No machine is connected.</p>`
}${kept(ctx, stored, collectors)}</section>
<section id="alerts" class="card"><h2>Where alerts go</h2>
${
  channels.length
    ? h`<ul class="rows">${channels.map(
        (
          c,
        ) => h`<li><span><b>${kinds[c.kind]}</b><small>${new URL(c.url).host} · address hidden</small>
<small class="${c.error ? "coral" : ""}">${c.error ? "Last try failed: " + c.error : c.delivered ? h`Last delivered ${when(c.delivered)}` : "Nothing sent yet"}</small>
${c.kind === "json" && h`<details><summary>Signing secret</summary>${command(c.secret)}<p class="note">Check <code>X-Relay-Signature</code> against the HMAC-SHA256 of the timestamp header, a full stop and the body.</p></details>`}</span>
<span class="pair"><form method="post" action="/channels/${c.id}/test">${ctx.csrf}<button class="quiet">Send a test</button></form><form method="post" action="/channels/${c.id}/remove">${ctx.csrf}<button class="quiet" data-confirm="Remove?">Remove</button></form></span></li>`,
      )}</ul>`
    : h`<p>Alerts show in Relay only. Add a route to get them on your phone or in chat.</p>`
}
<form method="post" action="/channels" class="inline">${ctx.csrf}<label class="field"><span>Send to</span><select name="kind">${Object.entries(kinds).map(([k, v]) => h`<option value="${k}">${v}</option>`)}</select></label>
${field("Address", "url", 'type="url" required maxlength="1000" autocomplete="off" spellcheck="false" placeholder="https://ntfy.sh/a-long-private-topic"')}<button class="button">Add and send a test</button></form>
<p class="note">Treat the address like a password. Anyone who knows a public ntfy topic can read it, so use a long random name. If Relay stops halfway through sending, it sends that message again. ntfy shows the repeat once, a webhook can drop it by its <code>id</code>, and Discord and Slack show it twice.</p>
<h3>When to alert</h3><form method="post" action="/rules" class="rules">${ctx.csrf}
${field("Job waiting longer than (minutes)", "longWait", 'type="number" min="2" max="1440" required value="' + prefs.longWait + '"')}
${field("Job running longer than, before there is history (minutes)", "stall", 'type="number" min="10" max="7200" required value="' + prefs.stall + '"', "With 20 past runs, Relay uses the job’s own usual time.")}
${field("Collector quiet longer than (minutes)", "silence", 'type="number" min="5" max="1440" required value="' + prefs.silence + '"')}
<fieldset><legend>Runner offline</legend><label><input type="radio" name="offline" value="blocking" ${prefs.offline === "blocking" ? raw("checked") : ""}> Only when a job needs it</label><label><input type="radio" name="offline" value="all" ${prefs.offline === "all" ? raw("checked") : ""}> Also when every runner has been offline for 10 minutes</label><label><input type="radio" name="offline" value="any" ${prefs.offline === "any" ? raw("checked") : ""}> Any runner, after 10 minutes</label></fieldset>
<button class="quiet">Save rules</button></form><p class="note">A label no runner has, or a needed runner that is offline, always alerts. Relay also uses these routes to warn you before your plan stops.</p>
${Object.keys(prefs.lines).length > 0 && lines(ctx, prefs)}</section>
${quiet(ctx, prefs)}
${
  runners.length > 0 &&
  h`<section id="runners" class="card"><h2>Runners</h2><p>The picture only changes how a machine looks. Tick “meant to stay idle” for one you keep for certain repositories, so that Relay does not expect it to take other work.</p><form method="post" action="/runners">${ctx.csrf}<input type="hidden" name="idle" value="1"><ul class="rows">${runners.map(
    (r, i) =>
      h`<li><label class="field across"><span><b>${r.name}</b>${r.repo && h`<small>${r.repo}</small>`}</span><select name="m${i}">${models.map(([k, v]) => h`<option value="${k}" ${k === r.model ? raw("selected") : ""}>${v}</option>`)}</select></label>${!r.repo && h`<label class="check"><input type="checkbox" name="i${i}" value="1" aria-label="Meant to stay idle: ${r.name}" ${r.kept ? raw("checked") : ""}> Meant to stay idle</label>`}<input type="hidden" name="k${i}" value="${JSON.stringify([r.source, r.repo, r.name])}"></li>`,
  )}</ul><button class="quiet">Save runners</button></form></section>`
}
<section id="plan" class="card"><div class="head"><h2>Plan</h2><a class="quiet" href="/plan">Manage plan</a></div><p>${summary(sub, ctx.billingNow)}</p></section>
<section id="account" class="card"><h2>Account</h2><p>Signed in as ${users}.</p>
<div class="pair"><a class="quiet" href="/export">Download all data</a></div>
<p class="${ctx.me.saved ? "" : "gold"}">${ctx.me.saved ? h`Recovery code confirmed ${when(ctx.me.saved, true)}.` : h`Recovery code not confirmed. <a href="/recovery">Show it again</a> if you just made it, or make a new one.`}</p>
<details><summary>Make a new recovery code</summary><form method="post" action="/recovery/new">${ctx.csrf}<p>The old code stops working straight away. Your password and other browsers stay as they are.</p>${field("Current password", "current", 'type="password" required autocomplete="current-password"')}<button class="quiet">Make a new code</button></form></details>
${ctx.mail && mailbox(ctx, pending)}
<details><summary>Change password</summary><form method="post" action="/password">${ctx.csrf}${field("Current password", "current", 'type="password" required autocomplete="current-password"')}${field("New password", "password", 'type="password" required minlength="12" autocomplete="new-password"', "Signs out your other browsers and gives you a new recovery code.")}<button class="quiet">Change password</button></form></details>
<details><summary>Delete this household</summary><form method="post" action="/delete">${ctx.csrf}<p>This stops the subscription, disconnects every collector and erases all history straight away. It can’t be undone.</p>${field("Current password", "current", 'type="password" required autocomplete="current-password"')}<button class="quiet danger">Delete household and data</button></form></details></section>`,
    "/settings",
  );

const lines = (ctx, prefs) =>
  h`<h3 id="normal">Normal waits</h3><p class="note">These lines have a limit of their own. Leave one empty to use the general limit.</p><form method="post" action="/lines" class="rules">${ctx.csrf}<ul class="rows">${Object.entries(
    prefs.lines,
  ).map(
    ([key, x], i) =>
      h`<li><label class="field across"><span><b>${lineName(key, accounts(prefs))}</b><small>${x.by === "relay" ? "Learned" : "Set by you"} ${when(x.at, true)}</small></span><input name="v${i}" type="number" min="2" max="1440" value="${x.minutes ?? ""}" placeholder="${prefs.longWait}" aria-label="Minutes for ${lineName(key, accounts(prefs))}"></label><input type="hidden" name="l${i}" value="${key}"></li>`,
  )}</ul><button class="quiet">Save normal waits</button></form>`;
const zones = ["UTC", ...Intl.supportedValuesOf("timeZone")];
const weekdays = [
  [1, "Mon"],
  [2, "Tue"],
  [3, "Wed"],
  [4, "Thu"],
  [5, "Fri"],
  [6, "Sat"],
  [0, "Sun"],
];
const quiet = (ctx, { quiet: q, weekly }) => {
  const until = quietUntil(q, ctx.now),
    tick = (on) => (on ? raw("checked") : "");
  return h`<section id="quiet" class="card"><h2>Quiet hours and weekly summary</h2><p>${
    until
      ? h`<span class="teal">Quiet now, until ${when(until)}.</span>`
      : q.on
        ? "On, from " + q.from + " to " + q.to + "."
        : "Off. Turn this on if your machines sleep at night."
  }</p>
<form method="post" action="/quiet" class="rules">${ctx.csrf}
<label class="check"><input type="checkbox" name="on" value="1" ${tick(q.on)}> Use quiet hours</label>
<div class="inline">${field("From", "from", 'type="time" required value="' + q.from + '"')}${field("To", "to", 'type="time" required value="' + q.to + '"')}</div>
<fieldset><legend>Starting on</legend><div class="week">${weekdays.map(([n, name]) => h`<label><input type="checkbox" name="day${n}" value="1" ${tick(q.days.includes(n))}> ${name}</label>`)}</div></fieldset>
<label class="field"><span>Time zone</span><select name="zone" ${!q.zone && raw("data-zone")}>${zones.map((z) => h`<option ${z === (q.zone || "UTC") ? raw("selected") : ""}>${z}</option>`)}</select></label>
<fieldset><legend>During quiet hours</legend><label><input type="radio" name="hold" value="sleep" ${tick(q.hold !== "all")}> Machines may be off. Still message me if a job is stuck</label><label><input type="radio" name="hold" value="all" ${tick(q.hold === "all")}> Machines may be off, and hold every alert until the end</label></fieldset>
<p class="note">A runner that is offline with no job waiting, or a quiet collector, is not reported until it has had its usual time to come back after quiet hours. Held alerts go out together at the end. One that was fixed by then is left out. If its jobs gave up but the cause is still there, you hear that. Everything still shows on the Alerts page. Plan messages are never held.</p>
<label class="check"><input type="checkbox" name="weekly" value="1" ${tick(weekly)}> Send a summary every Monday at 08:00: what cost the most waiting, and what to change. It waits for quiet hours to end</label>
<button class="quiet">Save</button></form></section>`;
};
const mailbox = (ctx, pending) => {
  const now = field(
    "Current password",
    "current",
    'type="password" required autocomplete="current-password"',
  );
  return h`<p>${ctx.me.mailbox ? h`Recovery email: <b>${ctx.me.mailbox}</b>, confirmed.` : "No recovery email. Your recovery code is the only way back in."}</p>
${pending && h`<form method="post" action="/mailbox/confirm" class="inline">${ctx.csrf}${field("Code sent to " + pending, "code", 'required maxlength="20" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false"')}<button class="button">Confirm address</button></form>`}
<details><summary>${ctx.me.mailbox ? "Change recovery email" : "Add a recovery email"}</summary><form method="post" action="/mailbox">${ctx.csrf}<p>Anyone who can read this mailbox can set a new password for your household, so choose one that only you use. It does nothing until you type the code sent to it.</p>${field("Recovery email", "mailbox", 'type="email" required maxlength="254" autocomplete="email"')}${now}<button class="quiet">Send a code</button></form></details>
${ctx.me.mailbox && h`<details><summary>Turn off recovery by email</summary><form method="post" action="/mailbox/remove">${ctx.csrf}${now}<button class="quiet">Turn off</button></form></details>`}`;
};

const day = (t) => when(t, true);
export const summary = (s, now) => {
  const left = Math.max(0, Math.ceil((s.until - now) / 86400000));
  return {
    unbilled: "Billing is off on this server. Everything is included.",
    trial: h`Free trial, ${count(left, "day")} left. It ends ${day(s.until)}. No card is on file.`,
    active: s.cancelling
      ? h`Cancelled. Everything keeps working until ${day(s.until)}, then collection stops.`
      : h`Active. ${plan.price} renews on ${day(s.until)}.`,
    past_due: h`Payment declined. Relay tries again every 2 days and keeps working until ${day(s.until + plan.grace * 86400000)}.`,
    ended: s.erase
      ? h`Ended on ${day(s.until)}. Collection and alerts are off. History is kept until ${day(s.erase)}, then erased.`
      : h`Ended on ${day(s.until)}. History has been erased.`,
  }[s.status];
};
export const planPage = (ctx, { sub, payments, channels, told }) => {
  const post = (action, label, cls = "button") =>
    h`<form method="post" action="${action}">${ctx.csrf}<button class="${cls}">${label}</button></form>`;
  return layout(
    ctx,
    "Plan",
    h`<h1>${{ trial: "You’re on the free trial.", active: sub.cancelling ? "Your plan is ending." : "You’re subscribed.", past_due: "Your payment didn’t go through.", ended: "Your plan has ended.", unbilled: "Billing is off." }[sub.status]}</h1>
<div class="card"><p class="lead">${summary(sub, ctx.billingNow)}</p>
${
  sub.status === "unbilled"
    ? ""
    : h`<p><b>${plan.price} a month</b> covers one household, any number of runners and GitHub accounts, ${plan.history} days of history and all alerts.</p><div class="pair">${
        sub.status === "trial"
          ? h`<a class="button big" href="/checkout">Subscribe</a><span class="note">Trial days you have left are added to your first month.</span>`
          : sub.status === "active"
            ? sub.cancelling
              ? post("/plan/resume", "Keep my plan")
              : post("/plan/cancel", "Cancel plan", "quiet")
            : sub.status === "past_due"
              ? h`<a class="button big" href="/checkout">Pay now</a>${post("/plan/cancel", "Cancel plan", "quiet")}`
              : h`<a class="button big" href="/checkout">Restart plan</a>`
      }</div>`
}</div>
${
  sub.status !== "unbilled" &&
  h`<h2>If you cancel</h2><ul class="bullets"><li>Everything works until the end of the month you paid for. You can change your mind until then.</li><li>After that, collection and alerts stop, and Relay tells your alert routes so. You can still sign in, read your history and download it.</li><li>History is erased ${plan.keep} days later, after a warning ${plan.notice} days before. Restart before then and it carries on where it stopped.</li><li>Nothing is charged after you cancel.</li></ul>
<h2>Plan messages</h2><p>${channels ? h`Your alert ${channels === 1 ? "route hears" : "routes hear"} ${plan.warn} days before a trial ends, when a payment is declined, when Relay stops watching and ${plan.notice} days before history is erased.` : h`<span class="gold">You have no alert route, so plan news only shows in Relay.</span> <a href="/settings#alerts">Add a route</a> to hear before Relay stops watching.`}</p>${told.length > 0 && h`<ul class="timeline">${told.map((d) => h`<li>${when(d.delivered || d.created)} ${JSON.parse(d.body).title}. ${d.delivered ? h`<span class="teal">Sent to ${kinds[d.kind]}</span>` : h`<span class="coral">${d.next ? "Not delivered yet" : "Not delivered"} to ${kinds[d.kind]}${d.error && ": " + d.error}</span>`}</li>`)}</ul>`}
<h2>Payments</h2>${payments.length ? h`<table class="plain"><tr><th scope="col">Date</th><th scope="col">For</th><th scope="col">Amount</th><th scope="col">Result</th></tr>${payments.map((p) => h`<tr><td>${day(p.at)}</td><td>${p.note} <span class="testmark">Test</span></td><td>US$${(p.cents / 100).toFixed(2)}</td><td class="${p.ok ? "teal" : "coral"}">${p.ok ? "Paid" : "Declined"}</td></tr>`)}</table>` : h`<p class="note">No payments yet.</p>`}`
}`,
    "/settings",
  );
};
export const checkout = (ctx, sub, error) =>
  layout(
    ctx,
    "Test checkout",
    h`<form class="card narrow test" method="post" action="/checkout">${ctx.csrf}<p class="testmark">Test checkout. No card is asked for and no money moves.</p><h1>${plan.price} a month</h1>
<p>${sub.status === "trial" ? h`Charged today. Your first paid month ends ${day(ctx.firstEnd)}, which includes the trial days you have left.` : "Charged today, then every month until you cancel."}</p>${problem(error)}
<fieldset><legend>Choose what the test card does</legend><label><input type="radio" name="card" value="works" checked> The payment works</label><label><input type="radio" name="card" value="declines"> The payment is declined</label></fieldset>
<button class="button big">Subscribe with test card</button><p class="note"><a href="/plan">Back to plan</a></p></form>`,
    "/settings",
  );
export const controls = (ctx, sub) =>
  layout(
    ctx,
    "Test controls",
    h`<div class="test card"><p class="testmark">Test controls. They exist only when the server runs with test billing.</p><h1>Billing clock and test card</h1>
<p>These change the billing date and test card for this household only. They never touch jobs, runners or alerts.</p>
<p><b>Billing date:</b> ${when(ctx.billingNow)}<br><b>Plan:</b> ${sub.status}${sub.cancelling ? ", cancelling" : ""}<br><b>Test card:</b> ${sub.card || "none yet"}</p>
<form method="post" action="/test-controls/skip"><fieldset><legend>Move the billing date forward</legend>${ctx.csrf}<div class="pair">${[1, 7, 14, 31].map((d) => h`<button class="quiet" name="days" value="${d}">${count(d, "day")}</button>`)}</div></fieldset></form>
<form method="post" action="/test-controls/card"><fieldset><legend>At the next renewal, the test card</legend>${ctx.csrf}<div class="pair"><button class="quiet" name="card" value="works">Works</button><button class="quiet" name="card" value="declines">Is declined</button></div></fieldset></form><p><a href="/plan">See plan</a></p></div>`,
    "/settings",
  );
