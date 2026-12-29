// Private delivery to a route the customer owns: ntfy, Discord, Slack or a signed webhook.
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { lookup } from "node:dns";
import { request as http } from "node:http";
import { request as https } from "node:https";
import { BlockList, isIP } from "node:net";
import { listed } from "../lib/diagnosis.js";
import { compose, dated, outage, part } from "./messages.mjs";

const MINUTE = 60000,
  HOUR = 60 * MINUTE,
  DAY = 24 * HOUR,
  // Never more than an hour apart: somebody's runner is stuck.
  backoff = [0.5, 2, 10, 30, 60, 60, 60, 60, 60, 60].map((m) => m * MINUTE);
export const kinds = {
  ntfy: "ntfy topic",
  discord: "Discord webhook",
  slack: "Slack webhook",
  json: "Signed webhook",
};

const reserved = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
])
  reserved.addSubnet(net, bits, "ipv4");
const global6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6");
const tunnel6 = new BlockList();
for (const [net, bits] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
])
  tunnel6.addSubnet(net, bits, "ipv6");
export function publicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !reserved.check(address, "ipv4");
  return (
    family === 6 &&
    global6.check(address, "ipv6") &&
    !tunnel6.check(address, "ipv6")
  );
}

export function validate(kind, url, allowPrivate) {
  if (!Object.hasOwn(kinds, kind))
    throw Error("Choose where alerts should go.");
  let u;
  try {
    u = new URL(url);
  } catch {
    throw Error("That is not a full web address.");
  }
  if (url.length > 1000 || u.username || u.password)
    throw Error("Use an address without a username or password in it.");
  if (u.protocol !== "https:" && !(allowPrivate && u.protocol === "http:"))
    throw Error("Use an address that starts with https://.");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (!allowPrivate && isIP(host) && !publicAddress(host))
    throw Error(
      "Relay can’t reach home or private network addresses from here.",
    );
  if (kind === "ntfy" && !/^\/[\w-]{1,64}$/.test(u.pathname))
    throw Error(
      "An ntfy address ends in one topic name, like https://ntfy.sh/my-topic.",
    );
  return u.href;
}

// The address is checked on the connection itself, so DNS cannot change between check and use.
function post(url, headers, body, allowPrivate) {
  return new Promise((resolve, reject) => {
    const u = new URL(url),
      guard = (host, options, done) =>
        lookup(host, { ...options, all: true }, (e, found) => {
          if (e) return done(e);
          const list = allowPrivate
            ? found
            : found.filter((x) => publicAddress(x.address));
          if (!list.length) return done(Error("private address refused"));
          return options.all
            ? done(null, list)
            : done(null, list[0].address, list[0].family);
        });
    const host = u.hostname.replace(/^\[|\]$/g, "");
    if (!allowPrivate && isIP(host) && !publicAddress(host))
      return reject(Error("private address refused"));
    const r = (u.protocol === "https:" ? https : http)(
      u,
      {
        method: "POST",
        headers: {
          ...headers,
          "Content-Length": Buffer.byteLength(body),
          "User-Agent": "Relay",
        },
        lookup: guard,
        signal: AbortSignal.timeout(8000),
      },
      (res) => {
        res.resume();
        resolve({
          status: res.statusCode,
          retry: Number(res.headers["retry-after"]) || 0,
        });
      },
    );
    r.on("error", reject);
    r.end(body);
  });
}

// How long a follow-up about something already reported may wait, so that several arrive as one.
const GATHER = 10 * MINUTE,
  // A fix has to last before Relay says so, and longer each time it did not.
  HELD = [2 * MINUTE, 30 * MINUTE, 360 * MINUTE],
  // The same cause coming back after a lull is worth a message each time, with a longer pause after each one.
  // The count starts again after a day without any.
  GAPS = [30 * MINUTE, 2 * HOUR, 4 * HOUR, 6 * HOUR],
  // A line that keeps moving is worth another word when its oldest wait passes one of these. The daily reminder takes
  // over after that.
  STEPS = [1, 3, 6, 12, 24].map((n) => n * HOUR);
const step = (ms, limit) =>
    STEPS.filter((s) => s > limit * 1.5 && ms >= s).length,
  // Twice as many jobs, and at least ten more, is a different problem from the one that was reported.
  swollen = (n) => Math.max(2 * n, n + 10);

// How far a problem has grown beyond what this route last heard about it, when it may say so, and what would be next.
function growth(x, firm, now) {
  const from =
      firm.findLastIndex((r) => ["ended", "eased"].includes(r.event)) + 1,
    told = firm.slice(from),
    last = told.at(-1),
    limit = x.patience,
    wait = Math.max(
      0,
      ...told.map((r) =>
        r.part.oldest
          ? r.part.at - Math.min(r.part.oldest, r.part.stands ?? Infinity)
          : 0,
      ),
    ),
    size = Math.max(0, ...told.map((r) => r.part.size ?? r.part.jobs ?? 0)),
    worse =
      x.about.size >= swollen(size) ||
      (!!x.paced && step(x.waited, limit) > step(wait, limit)),
    before = told.filter((r) => r.event === "worse" && r.tried > now - DAY),
    // The next mark, for the page.
    mark =
      x.paced &&
      STEPS.find((s) => s > limit * 1.5 && s > Math.max(wait, x.waited));
  return {
    worse,
    due: last
      ? last.tried + GAPS[Math.min(before.length, GAPS.length - 1)]
      : now,
    next:
      (mark
        ? (x.about.stands
            ? "nothing has started for "
            : "the oldest job has waited ") +
          span(mark) +
          ", or "
        : "") +
      swollen(Math.max(size, 1)) +
      " jobs are waiting",
    // More jobs than it last said, or the same ones for longer.
    more: x.about.size > size,
    was: last && {
      ago: now - last.tried,
      size: last.part.size ?? last.part.jobs,
      wait: last.part.oldest && last.part.at - last.part.oldest,
    },
  };
}
const span = (ms) => (ms === HOUR ? "an hour" : ms / HOUR + " hours");

// Why a message that had been tried, or was waiting, was given up on purpose. It counts neither as heard nor as lost.
export const REPLACED = "A newer message took its place";
const GONE = {
  muted: "Muted",
  watched: "No longer watched",
  untrue: "No longer true",
  night: "Over before quiet hours ended",
  over: "Over before it was sent",
  again: "It went offline again first",
};
const DOUBT = ", though it may have arrived";
const doubtful = (error) => !!error?.endsWith(DOUBT);
export const withdrawn = (error) =>
  [REPLACED, ...Object.values(GONE)].includes(error?.replace(DOUBT, ""));
// These mean that nothing arrived. After anything else, such as a timeout, it may have.
const refused = (error) =>
  /^The address answered|^Relay can’t reach|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH/.test(
    error,
  );
const good = (event) => ["resolved", "eased"].includes(event);
const calls = (event) => !good(event) && event !== "ended";
const facts = (r) => [...new Set(r.facts)].sort().join("\n");
const alike = (a, b) => a.event === b.event && facts(a) === facts(b);

const drop = (db, r, why) =>
  db.run(
    "UPDATE deliveries SET next = NULL, error = ? WHERE id = ?",
    why + (r.tried && !refused(r.error) ? DOUBT : ""),
    r.id,
  );

// What one route should hear about one alert now, given what it has actually heard. `say` is a message part and
// `keep` leaves a waiting message as it is. `why`, `what` and `next` tell the household the reason, and what happens
// at that time. The page and the messages promise only what is decided here.
function decide(x, all, waiting, mates, route, now, holds) {
  const { i, state } = x;
  if (i.muted)
    return {
      why: "Muted, so nothing is sent unless the cause changes.",
      gone: GONE.muted,
    };
  if (state === "void") return { gone: GONE.watched };
  if (state === "hush")
    return {
      why: "The runner took other work, so the job may only be in line. If it is still held back after that, or waits past your limit, Relay tells you.",
      gone: GONE.untrue,
    };
  // A message that says something is wrong, and that nobody has received, must not arrive once it looks fixed. How the
  // alert ended goes out instead when that is certain. See `deliver` for the other half of this.
  const stale = !!waiting?.tried && calls(waiting.event);
  if (state === "hold" && x.blind && i.clearing && stale)
    return {
      keep: true,
      back: true,
      why: "It looked fixed at the last reading, and there has been none since. The alert that was not delivered stays back, because it may no longer be true.",
    };
  if (state === "hold")
    return {
      keep: true,
      why: x.blind
        ? "There is no fresh reading of this, so Relay can’t say whether it has changed."
        : "The last reading does not settle whether this is fixed, so there is nothing new to say.",
    };
  // One that was withdrawn, or is still waiting, was never tried and does not count.
  const rows = all.filter(
      (r) =>
        r.tried != null &&
        (!withdrawn(r.error) ||
          (doubtful(r.error) && (good(r.event) || r.event === "ended"))),
    ),
    // Still being retried. It is brought up to date instead of arriving late, unless it is good news that may have
    // arrived after all: then the next message has to allow for that.
    late = rows.filter((r) => r.delivered == null && r.next != null && r.error),
    maybe = rows.filter(
      (r) =>
        doubtful(r.error) ||
        (late.includes(r) &&
          (good(r.event) || r.event === "ended") &&
          !refused(r.error)),
    ),
    firm = rows.filter(
      (r) =>
        r.delivered != null ||
        (r.next != null && !r.error) ||
        maybe.includes(r),
    ),
    // It left, but every try failed.
    failed = rows.filter(
      (r) => r.delivered == null && r.next == null && !maybe.includes(r),
    ),
    // Alerts from before Relay kept this record were announced already.
    before = i.told.flatMap((f) =>
      f.startsWith("heard:") ? [f.slice(6)] : [],
    ),
    last = firm.at(-1),
    turn = firm.findLastIndex((r) => r.event === "eased"),
    // Being told that something is fixed ends what was heard before it.
    heard = new Set([
      ...firm
        .slice(
          turn >= 0 && turn < firm.length - 1 ? turn + 1 : Math.max(turn, 0),
        )
        .flatMap((r) => r.facts),
      ...(turn < 0 ? before : []),
    ]),
    silent = !firm.length && !before.length,
    lost = failed.at(-1),
    // After a lost message, try again when the route works, when a new job gets stuck, or after a day.
    may =
      !lost ||
      rows.indexOf(last) > rows.indexOf(lost) ||
      route.delivered > lost.tried ||
      i.s.returned > lost.tried ||
      now - lost.tried >= DAY,
    // Follow-ups on a cause that keeps going quiet and coming back.
    again = rows.filter((r) => r.part.again && r.tried > now - DAY),
    after = again.length
      ? again.at(-1).tried + GAPS[Math.min(again.length, GAPS.length) - 1]
      : 0,
    // A pause binds only if the message that promised to speak up also said until when it would not. Messages from
    // before Relay kept that said so whenever the pause would outlast the usual wait.
    pause =
      last?.event !== "ended"
        ? 0
        : (last.part.pause ??
          (last.part.after > last.tried + last.part.patience
            ? last.part.after
            : 0)),
    worse = growth(x, firm, now),
    // Nothing got through while it was open, so its ending has to say what it was.
    unheard = silent && late.length ? { missed: x.about.first || i.title } : {},
    say = (event, more = {}, facts = x.facts, due = now) => ({
      say: {
        part: part(event, i, { ...x.about, ...more }, now),
        facts: [...facts, ...(x.extra || [])],
        due,
      },
      ...(due > now
        ? {
            why: "Related news may follow, so this waits a few minutes to go out with it.",
            what: "It goes out by",
            next: due,
          }
        : told[event]),
    });
  const minutes = Math.round((x.patience || 0) / MINUTE) + " minutes",
    told = {
      eased:
        x.stall > now
          ? {
              why: "You heard that it is fixed, with jobs still in line. The next message comes when they have started.",
              what: "If none of them starts, Relay tells you just after",
              next: x.stall,
            }
          : // The time passed while there were no readings, and a runner is free only now.
            {
              why: "You heard that it is fixed, with jobs still in line. A runner is free for them now. If they do not start in the next few minutes, Relay tells you.",
            },
      ended: {
        why:
          "You heard that no job is waiting on it now, and that it is not fixed. If another job waits on it for over " +
          minutes +
          ", Relay tells you.",
        ...((last?.event === "ended" ? pause : after) > now + x.patience && {
          what: "It has come back several times, so not before",
          next: last?.event === "ended" ? pause : after,
        }),
      },
      ...Object.fromEntries(
        ["opened", "changed", "worse", "reminder"].map((e) => [
          e,
          {
            why:
              "You have been told. You hear again when it is fixed, the cause changes" +
              (x.about.size ? " or it gets worse: " + worse.next : "") +
              ".",
            ...(!x.once && {
              what: "Otherwise there is a reminder at",
              next: now + DAY,
            }),
          },
        ]),
      ),
    },
    unsent = {
      why: "The last message could not be delivered. Relay says it again when this route works or another job gets stuck.",
      what: "Otherwise it tries again at",
      next: lost && lost.tried + DAY,
      gone: GONE.untrue,
    };
  if (state === "settling")
    return {
      // What has not left yet would now say that something is wrong. If it is after all, it is written again.
      keep: !(silent && !late.length),
      gone: GONE.untrue,
      back: stale,
      why: silent
        ? late.length
          ? "It looks fixed, so the alert that was not delivered stays back. Once Relay is sure, it says what you missed."
          : "It looks fixed, and this route never heard of it, so there is nothing to say."
        : "It looks fixed. Relay makes sure that it lasts before it says so. " +
          (x.note || ""),
      ...(!silent &&
        x.when && { what: "If it does, you hear at", next: x.when }),
    };
  if (state === "open") {
    if (!may) return unsent;
    // The same line does this often and clears by itself, which this route has heard within the day.
    if (silent && !late.length && x.echoed)
      return {
        why: "This line often goes over its limit and clears by itself, so Relay messages you about it at most once a day. You hear at once if nothing starts for longer than usual, many more jobs join or a runner stops.",
        what: "If it has not cleared, you hear at",
        next: Math.min(x.echoed + DAY, now + x.usual - x.waited),
        gone: GONE.untrue,
      };
    if (silent) {
      // An earlier message already named these machines, so further stuck jobs can share one follow-up.
      const named = mates.findLast((r) =>
        x.facts
          .filter((f) => f.startsWith("off:"))
          .every((f) => r.facts.includes(f)),
      );
      return say(
        "opened",
        {},
        x.facts,
        named && outage(i.kind) ? Math.max(now, named.tried + GATHER) : now,
      );
    }
    const news = x.facts.filter((f) => !heard.has(f)),
      // The last word was that a job waiting this long would be reported. That comes before any spacing.
      promised =
        last?.event === "ended" && x.waited >= x.patience && now >= pause;
    if (news.length) {
      const wider = i.kind === "undispatched" && heard.has("hold"),
        added = [...news, ...(x.extra || []).filter((f) => !heard.has(f))]
          .map((f) => x.labels?.[f])
          .filter(Boolean);
      return say(
        "changed",
        {
          was: (firm[0]?.part.title || i.title).replaceAll("`", ""),
          again: promised,
          relapsed: turn >= 0 && !wider,
          wider,
          how:
            i.kind === "stuck"
              ? "The line behind it has stopped moving."
              : wider
                ? "It now includes " + listed([...new Set(added)], 6) + "."
                : turn >= 0
                  ? "It looked fixed for a while."
                  : outage(last?.part.kind) && outage(i.kind)
                    ? "It now affects more than it did then."
                    : "The cause has changed.",
        },
        x.facts,
        // More of the same can wait a little, and longer each time, so a wide hold is not a message per repository.
        wider && !promised
          ? Math.max(
              now,
              last.tried +
                GATHER *
                  2 ** Math.min(5, firm.filter((r) => r.part.wider).length),
            )
          : now,
      );
    }
    if (last?.event === "ended") {
      if (promised) return say("reminder", { again: true });
      return {
        why: "You heard that this had gone quiet. A new job is waiting on it now, which can still sort itself out.",
        what: "If it does not, Relay tells you at",
        next: Math.max(now + x.patience - x.waited, pause),
        gone: GONE.untrue,
      };
    }
    if (!x.once && worse.worse) {
      if (now >= worse.due)
        return say("worse", { grown: worse.more, before: worse.was });
      return {
        why: "You have been told, and it has got worse since. Relay leaves longer gaps between messages about one problem.",
        what: "If it is still worse then, you hear at",
        next: worse.due,
        gone: GONE.untrue,
      };
    }
    const due =
      (rows.length ? rows.at(-1).tried : (i.reminded ?? i.opened)) + DAY;
    return x.once
      ? { ...told.opened, gone: GONE.untrue }
      : now >= due
        ? say("reminder")
        : { ...told.opened, next: due, gone: GONE.untrue };
  }
  if (state === "eased") {
    if (last?.event === "eased") return { ...told.eased, gone: GONE.untrue };
    if (silent && !late.length && x.waited < x.patience)
      return {
        why: "It was fixed before there was anything to say here. If the line stops moving, Relay tells you.",
        gone: GONE.untrue,
      };
    if (!may) return unsent;
    // What is still being retried says that it is broken, so do not wait for this one to prove itself.
    if (silent && late.length)
      return say("eased", { ...unheard, holds }, ["line"]);
    const due =
      x.since +
      HELD[
        Math.min(
          firm.filter((r) => r.event === "eased").length,
          HELD.length - 1,
        )
      ];
    return x.busy && now >= due
      ? say("eased", { holds }, ["line"])
      : {
          keep: true,
          why: "It looks fixed, with jobs still in line. Relay makes sure that it lasts before it says so.",
          ...(x.busy && { what: "If it does, you hear at", next: due }),
        };
  }
  if (state === "ended") {
    if (last?.event === "ended") return { ...told.ended, gone: GONE.untrue };
    if (!may) return unsent;
    // Nothing was ever going to be said on this route, or nobody has read the alert yet and it is already out of date.
    if (silent && !waiting && !failed.length)
      return {
        why: "It went quiet before there was anything to say here.",
        gone: GONE.over,
      };
    if (!x.settled && !(silent && waiting))
      return {
        keep: true,
        why: "No job is waiting on it now, but it is not fixed. Another job often follows, so Relay waits before it says so.",
        what: "If none does, you hear at",
        next: x.settles,
      };
    return say(
      "ended",
      {
        ...unheard,
        ...(x.about.watching && {
          patience: x.patience,
          pause: after > now + x.patience ? after : 0,
          holds,
        }),
      },
      [...x.facts, "ended"],
    );
  }
  // Recovered. A route that never heard of the problem does not need the good news.
  if (silent && !late.length)
    return { gone: waiting?.held ? GONE.night : GONE.over };
  return say("resolved", last?.event === "eased" ? { said: x.after } : unheard);
}

// Brings every route up to date in one step, in the same transaction as the alerts themselves, so a crash loses
// neither. Messages that have not left yet are rewritten rather than added to. One that failed and waits for its next
// try is refreshed under the same ID while it says the same thing, and replaced under a new one when it does not.
// `until` holds them for quiet hours.
export function dispatch(
  db,
  ws,
  list,
  now,
  base,
  { until = null, away = new Set(), zone = "", holds = false } = {},
) {
  const read = (r) => ({
    ...r,
    facts: JSON.parse(r.facts),
    part: JSON.parse(r.part),
  });
  const columns =
    "SELECT k.incident, k.event, k.facts, k.part, d.id, d.created, d.next, d.held, d.tried, d.delivered, d.error FROM covers k JOIN deliveries d ON d.id = k.delivery";
  const outlook = new Map(list.map((x) => [x.i.id, {}]));
  for (const route of db.all(
    "SELECT * FROM channels WHERE workspace = ?",
    ws,
  )) {
    // Not sent yet, or refused and waiting for another try. One without an answer may be on its way right now.
    const old = db
        .all(
          columns +
            " WHERE d.channel = ? AND d.next IS NOT NULL AND (d.tried IS NULL OR d.error IS NOT NULL) ORDER BY d.rowid",
          route.id,
        )
        .map(read),
      // `by` is when good news that waits for company leaves at the latest. Bringing it up to date does not move that.
      pool = new Map(),
      gone = new Map(),
      back = new Set();
    for (const r of old) {
      const first = pool.get(r.incident);
      // The alert failed while its ending was being written. Only the ending goes, and says what it ended.
      if (
        first?.tried &&
        (good(r.event) || r.event === "ended") &&
        !r.part.missed &&
        !db.get(
          "SELECT 1 FROM covers k JOIN deliveries d ON d.id = k.delivery WHERE k.incident = ? AND d.channel = ? AND d.delivered IS NOT NULL",
          r.incident,
          route.id,
        )
      )
        r.part.missed = first.part.first || first.part.title;
      pool.set(r.incident, {
        ...r,
        due: r.next,
        by: good(r.event) && !r.tried ? r.next : null,
      });
    }
    for (const x of list) {
      const { i } = x,
        rows = db
          .all(
            columns +
              " WHERE k.incident = ? AND d.channel = ? ORDER BY d.rowid",
            i.id,
            route.id,
          )
          .map(read),
        mates =
          i.bundle && x.state === "open"
            ? db
                .all(
                  columns +
                    " JOIN incidents i ON i.id = k.incident WHERE i.bundle = ? AND i.id <> ? AND d.channel = ? AND d.tried > ? AND (d.delivered IS NOT NULL OR (d.next IS NOT NULL AND d.error IS NULL)) ORDER BY d.rowid",
                  i.bundle,
                  i.id,
                  route.id,
                  now - GATHER,
                )
                .map(read)
            : [],
        was = pool.get(i.id),
        echoed =
          x.echo &&
          db.get(
            "SELECT max(d.delivered) t FROM covers k JOIN deliveries d ON d.id = k.delivery JOIN incidents i ON i.id = k.incident WHERE i.workspace = ? AND i.key = ? AND i.id <> ? AND d.channel = ? AND k.event = 'opened' AND d.delivered > ?",
            ws,
            i.key,
            i.id,
            route.id,
            now - DAY,
          ).t,
        { say, keep, ...rest } = decide(
          { ...x, echoed },
          rows,
          was,
          mates,
          route,
          now,
          holds,
        );
      outlook.get(i.id)[route.id] = {
        why: rest.why,
        what: rest.what,
        next: rest.next ?? undefined,
        back: rest.back || undefined,
      };
      if (rest.back) back.add(i.id);
      if (keep) continue;
      if (!say) {
        if (was) {
          gone.set(was.id, rest.gone);
          pool.delete(i.id);
        }
        continue;
      }
      const next = {
        incident: i.id,
        event: say.part.event,
        facts: say.facts,
        part: say.part,
        held: was?.held ?? null,
        by: (good(say.part.event) && was?.by) || null,
      };
      pool.set(i.id, {
        ...next,
        // The same news keeps its place in the retries. Anything else is due on its own terms.
        due: was?.tried
          ? alike(was, next)
            ? was.due
            : say.due
          : Math.min(say.due, was?.due ?? Infinity),
      });
    }
    // Good news that waited and stopped being true. What the route last heard, that the machine is off, is right again.
    for (const [id, e] of pool)
      if (
        good(e.event) &&
        e.part.keys?.length &&
        e.part.keys.every((k) => away.has(k))
      ) {
        if (e.id || old.some((r) => r.incident === id))
          gone.set(e.id || old.find((r) => r.incident === id).id, GONE.again);
        pool.delete(id);
      }
    // One message can speak for several machines. What it says about one that looks fixed becomes a message of its own,
    // which stays back like any other of its kind and still counts as one that never arrived.
    for (const id of back) if (pool.has(id)) pool.get(id).apart = true;
    // A retry that comes up during quiet hours waits for the end too.
    if (until)
      db.run(
        "UPDATE deliveries SET next = ?, held = ? WHERE channel = ? AND next < ? AND tried IS NOT NULL AND id IN (SELECT delivery FROM covers)",
        until,
        until,
        route.id,
        until,
      );
    if (!pool.size && !gone.size) continue;
    // One message for one outage, one for whatever quiet hours held, and otherwise one per alert.
    const groups = new Map(),
      endings = new Map();
    for (const e of pool.values()) {
      if (until) e.held = e.due = until;
      // Endings that waited for the route until they say the same thing go as one, even if they came hours apart.
      if (["resolved", "ended"].includes(e.event) && !e.part.bundle) {
        const same = endings.get(e.event + e.part.heading);
        if (same) e.part.end = same;
        else
          endings.set(
            e.event + e.part.heading,
            (e.part.end ||= e.event + e.incident),
          );
      }
      const { bundle, event } = e.part,
        nice = good(event),
        key = e.apart
          ? "apart:" + e.incident
          : e.held
            ? "quiet"
            : bundle
              ? "bundle:" + bundle + nice
              : // One job can end two alerts at once, and that is one piece of news.
                ["resolved", "ended"].includes(event)
                ? "end:" + (e.part.end || e.incident)
                : e.incident;
      const g =
        groups.get(key) ||
        groups.set(key, { list: [], due: Infinity }).get(key);
      g.list.push(e);
      g.due = Math.min(g.due, e.due);
      g.held = e.held;
      if (bundle && nice) {
        g.still = db
          .all(
            "SELECT subject FROM incidents WHERE bundle = ? AND resolved IS NULL AND kind IN ('offline', 'lost', 'dark', 'down', 'silent')",
            bundle,
          )
          .flatMap((r) => JSON.parse(r.subject).names || []);
        g.wait = g.still.length > 0;
      }
    }
    const used = new Set();
    for (const g of groups.values()) {
      const ids = new Set(g.list.map((e) => e.incident)),
        // The same alerts as a message already waiting: update that one. One that has been tried may have been read,
        // so it is only brought up to date while it still says the same.
        same = old.find((r) => {
          const mine = old.filter((o) => o.id === r.id);
          return (
            !used.has(r.id) &&
            mine.length === ids.size &&
            mine.every((o) => ids.has(o.incident)) &&
            (!r.tried ||
              mine.every((o) =>
                alike(
                  o,
                  g.list.find((e) => e.incident === o.incident),
                ),
              ))
          );
        }),
        id = same?.id || randomUUID();
      // Good news about part of an outage waits a few minutes for the rest of it.
      if (g.wait != null && !g.held && !same?.tried)
        g.due = g.wait
          ? Math.min(...g.list.map((e) => e.by ?? now + GATHER))
          : now;
      const body = compose(
        g.list.map((e) => e.part),
        base,
        now,
        g.still,
        zone,
      );
      used.add(id);
      if (same) {
        db.run(
          "UPDATE deliveries SET event = ?, body = ?, next = ?, held = ?, incident = ? WHERE id = ?",
          body.event,
          JSON.stringify(body),
          g.due,
          g.held,
          body.incident.id,
          id,
        );
        db.run("DELETE FROM covers WHERE delivery = ?", id);
      } else
        db.run(
          "INSERT INTO deliveries (id, workspace, channel, incident, event, body, created, next, held, tried, error) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
          id,
          ws,
          route.id,
          body.incident.id,
          body.event,
          JSON.stringify(body),
          now,
          g.due,
          g.held,
          g.list[0].apart ? g.list[0].tried : null,
          g.list[0].apart ? g.list[0].error : null,
        );
      for (const e of g.list)
        db.run(
          "INSERT INTO covers (delivery, incident, event, facts, part) VALUES (?,?,?,?,?)",
          id,
          e.incident,
          e.event,
          JSON.stringify(e.facts),
          JSON.stringify(e.part),
        );
    }
    for (const id of new Set(old.map((r) => r.id)))
      if (!used.has(id)) {
        const mine = old.filter((r) => r.id === id);
        // Keep a trace of a message that was withdrawn or may have been read. One that was merged into another before
        // it was ever tried has its trace there.
        if (mine.every((r) => !pool.has(r.incident)))
          drop(db, mine[0], gone.get(id) || GONE.untrue);
        else if (mine[0].tried) drop(db, mine[0], REPLACED);
        else db.run("DELETE FROM deliveries WHERE id = ?", id);
      }
  }
  for (const [id, by] of outlook) {
    const text = JSON.stringify(by);
    db.run(
      "UPDATE incidents SET outlook = ? WHERE id = ? AND outlook <> ?",
      text,
      id,
      text,
    );
  }
}
export const reschedule = (db, ws, now, until) =>
  db.run(
    "UPDATE deliveries SET next = ? WHERE workspace = ? AND held IS NOT NULL AND next IS NOT NULL",
    until ?? now,
    ws,
  );

function render(channel, delivery, now) {
  const body = JSON.parse(delivery.body),
    // Normally every check brings a waiting message up to date. After a plan has ended nothing does.
    m =
      body.asOf &&
      !/^As of |^Relay last saw|This was at /m.test(
        body.title + "\n" + body.text,
      )
        ? {
            ...body,
            ...dated({ ...body, at: Date.parse(body.asOf) }, now),
            at: undefined,
          }
        : body;
  if (channel.kind === "ntfy")
    return [
      {
        "Content-Type": "text/plain; charset=utf-8",
        Title: "=?UTF-8?B?" + Buffer.from(m.title).toString("base64") + "?=",
        Priority:
          ["opened", "changed", "worse"].includes(m.event) ||
          (m.event === "plan" && m.plan.notice !== "restored")
            ? "high"
            : "default",
        Tags:
          m.event === "resolved" || m.plan?.notice === "restored"
            ? "white_check_mark"
            : m.event === "ended"
              ? "information_source"
              : m.event === "eased"
                ? "hourglass_flowing_sand"
                : m.event === "learned"
                  ? "information_source"
                  : m.event === "weekly"
                    ? "bar_chart"
                    : "warning",
        Click: m.url,
        // ntfy replaces a notification when the same sequence ID arrives again, so a repeat does not show twice.
        "X-Sequence-ID": delivery.id,
      },
      m.text,
    ];
  const line = [m.title, m.text, m.url].join("\n").slice(0, 1900),
    json = { "Content-Type": "application/json" };
  if (channel.kind === "discord")
    return [
      json,
      JSON.stringify({ content: line, allowed_mentions: { parse: [] } }),
    ];
  if (channel.kind === "slack")
    return [
      json,
      JSON.stringify({
        text: line
          .replaceAll("&", "&amp;")
          .replaceAll("<", "&lt;")
          .replaceAll(">", "&gt;"),
      }),
    ];
  const text = JSON.stringify({ id: delivery.id, ...m }),
    stamp = String(Math.floor(now / 1000));
  return [
    {
      ...json,
      "X-Relay-Delivery": delivery.id,
      "X-Relay-Timestamp": stamp,
      "X-Relay-Signature":
        "sha256=" +
        createHmac("sha256", channel.secret)
          .update(stamp + "." + text)
          .digest("hex"),
    },
    text,
  ];
}

// At least once. A message is marked delivered only after the address answered, so if Relay stops in between, it is
// sent again after the restart with the same delivery ID. Losing it instead would mean a stuck runner nobody hears about.
//
// Within one alert, messages keep their order: a recovery waits while the alert it belongs to is still being retried.
// A route that fails gets a pause, or the one it asked for, before anything else is sent to it.
export async function deliver(db, now, allowPrivate, only) {
  const due = only
    ? db.all("SELECT * FROM deliveries WHERE id = ? AND next IS NOT NULL", only)
    : db.all(
        `SELECT * FROM deliveries d WHERE next <= ?
           AND NOT EXISTS (SELECT 1 FROM channels c WHERE c.id = d.channel AND c.rest > ?)
           AND NOT EXISTS (
             SELECT 1 FROM covers k JOIN covers o ON o.incident = k.incident JOIN deliveries e ON e.id = o.delivery
             WHERE k.delivery = d.id AND e.channel = d.channel AND e.next > ? AND e.rowid < d.rowid)
           AND (d.tried IS NULL OR d.event NOT IN ('opened', 'changed', 'worse', 'reminder') OR EXISTS (
             SELECT 1 FROM covers k LEFT JOIN incidents i ON i.id = k.incident
             WHERE k.delivery = d.id AND (i.clearing IS NULL OR i.resolved IS NOT NULL)))
         ORDER BY created, rowid LIMIT 50`,
        now,
        now,
        now,
      );
  const routes = new Map();
  for (const x of due)
    (routes.get(x.channel) || routes.set(x.channel, []).get(x.channel)).push(x);
  await Promise.all(
    [...routes].map(async ([id, list]) => {
      const channel = db.get("SELECT * FROM channels WHERE id = ?", id);
      if (!channel) return;
      for (const { id } of list) {
        // Claim it, then read it. Until the address answers it may be arriving, so nobody may change what it says.
        const claimed = db.get(
          "UPDATE deliveries SET tried = ?, error = NULL WHERE id = ? AND next IS NOT NULL RETURNING *",
          now,
          id,
        );
        if (claimed && (await attempt(channel, claimed))) return;
      }
    }),
  );
  async function attempt(channel, x) {
    let error = "",
      asked = 0,
      // Refusing one message says nothing about the next. Not answering does.
      struggling = true,
      // Plan news matters for days, so after the usual tries it is offered once a day for a week.
      wait =
        backoff[x.attempts] ??
        (x.event === "plan" && x.attempts < backoff.length + 7
          ? DAY
          : undefined);
    try {
      const [headers, body] = render(channel, x, now);
      const { status, retry } = await post(
        channel.url,
        headers,
        body,
        allowPrivate,
      );
      if (status < 200 || status > 299) {
        error = "The address answered " + status;
        // Permanent refusals are not retried. Timeouts and rate limits are.
        if (status < 500 && status !== 408 && status !== 429)
          ((wait = null), (struggling = false));
        else if (retry) {
          asked = Math.min(retry * 1000, 6 * 60 * MINUTE);
          wait = Math.max(wait ?? 0, asked);
        }
      }
    } catch (e) {
      error =
        e.message === "private address refused"
          ? "Relay can’t reach home or private network addresses from here"
          : e.name === "TimeoutError" || e.name === "AbortError"
            ? "No answer within 8 seconds"
            : "Could not connect" + (e.code ? " (" + e.code + ")" : "");
    }
    db.tx(() => {
      db.run(
        "UPDATE deliveries SET attempts = attempts + 1, delivered = ?, next = ?, error = ? WHERE id = ?",
        error ? null : now,
        error && wait != null ? now + wait : null,
        error || null,
        x.id,
      );
      if (!error) {
        // The route had been failing and works again, so what is waiting for a later try need not wait.
        if (
          db.get("SELECT error FROM channels WHERE id = ?", channel.id)?.error
        )
          db.run(
            "UPDATE deliveries SET next = ? WHERE channel = ? AND next > ? AND tried IS NOT NULL AND (held IS NULL OR held <= ?)",
            now,
            channel.id,
            now,
            now,
          );
        db.run(
          "UPDATE channels SET delivered = ?, error = NULL, rest = NULL WHERE id = ?",
          now,
          channel.id,
        );
      } else
        db.run(
          "UPDATE channels SET error = ?, rest = ? WHERE id = ?",
          error,
          struggling ? now + (asked || backoff[0]) : null,
          channel.id,
        );
    });
    return !!error && struggling;
  }
  return due.length;
}
export const secret = () => randomBytes(24).toString("base64url");
