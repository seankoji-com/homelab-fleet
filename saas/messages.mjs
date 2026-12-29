// What an alert message says. Each alert contributes one part, and one message can carry several parts:
// machines that went offline together, or everything that quiet hours held back.
import { count, duration, listed } from "../lib/diagnosis.js";

const plain = (s) => (s || "").replaceAll("`", "");
const uniq = (list) => [...new Set(list)];
const good = (p) => ["resolved", "eased"].includes(p.event);
const urgent = (p) =>
  ["opened", "changed", "worse", "reminder"].includes(p.event);
const are = (names, max) =>
  listed(names, max) + (names.length === 1 ? " is" : " are");
// The most pressing thing a message carries decides how it is announced.
const rank = [
  "opened",
  "changed",
  "worse",
  "reminder",
  "ended",
  "eased",
  "resolved",
];
const LATE = 5 * 60000;
const formats = new Map();
// A moment on the household's own clock. The date appears once it is not today any more.
export function clock(t, now, zone) {
  const key = zone || "UTC",
    part = (options) => {
      const id = key + JSON.stringify(options);
      if (!formats.has(id))
        formats.set(
          id,
          new Intl.DateTimeFormat("en-AU", { timeZone: key, ...options }),
        );
      return formats.get(id);
    },
    date = part({ day: "numeric", month: "short" }),
    time = part({
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZoneName: "short",
    }).format(t);
  return date.format(t) === date.format(now)
    ? time
    : time + " on " + date.format(t);
}
const later = (p) =>
  p.holds ? " In quiet hours that waits until they end." : "";
// Said by every message about a problem that has gone quiet. `pause` is set only if Relay will really wait longer.
const promise = (p, now, zone, them = "it") =>
  "If another job waits on " +
  them +
  " for over " +
  Math.round((p.patience || 900000) / 60000) +
  " minutes, Relay tells you" +
  (p.pause
    ? ", but not before " +
      clock(p.pause, now, zone) +
      ". It leaves longer gaps while this keeps coming back"
    : "") +
  "." +
  later(p);
// A route that never got the alert should not get only its ending.
const missed = (p, now, zone) =>
  p.missed
    ? "This route was not answering while it was open, so you may have missed it: “" +
      plain(p.missed) +
      "”, from " +
      clock(p.opened, now, zone) +
      " to " +
      clock(p.at, now, zone) +
      "."
    : "";
export const outage = (kind) =>
  ["offline", "lost", "dark", "down"].includes(kind);

// `heading` and `text` are fixed when the part is written, because they describe that moment.
export function part(event, i, more, now) {
  const lasted = duration(now - i.opened),
    said = more.said || {},
    p = {
      id: i.id,
      event,
      kind: i.kind,
      // A line that has stopped is its own news, whatever it was that began it. So is a job that ran elsewhere
      // while the machine is still away. One queue that grows is its own news too.
      bundle:
        (i.kind !== "stuck" &&
          event !== "worse" &&
          (event !== "resolved" || more.returned) &&
          (outage(more.cause || i.kind) || i.kind === "silent") &&
          i.bundle) ||
        null,
      opened: i.opened,
      lasted,
      title: i.title,
      why: i.why,
      todo: i.todo,
      command: i.command || "",
      ...more,
    };
  // Only a problem seen to be fixed is called recovered. See the outcomes in incidents.mjs.
  p.heading = plain(
    {
      resolved: () => "Recovered: " + said.title,
      ended: () => said.title,
      eased: () => i.title,
      changed: () =>
        (i.kind === "stuck"
          ? ""
          : more.relapsed
            ? "Not fixed after all: "
            : "Still a problem: ") + i.title,
      // The numbers come first, because they are the news and may be all that a lock screen shows.
      worse: () =>
        (more.grown ? "Getting worse: " : "Waiting longer: ") +
        count(more.size, "job") +
        " waiting" +
        (more.line || "") +
        // Where jobs keep giving up, the oldest one is never old.
        (more.stands
          ? ", none started for " + duration(more.at - more.stands)
          : ", oldest " + duration(more.at - more.oldest)) +
        (i.kind === "wait" ? "" : ". " + i.title),
      reminder: () =>
        (more.again
          ? "Stuck on this again: "
          : "Still open after " + lasted + ": ") + i.title,
    }[event]?.() ?? i.title,
  );
  p.text = plain(
    (["resolved", "ended"].includes(event)
      ? [said.text]
      : [
          event === "changed" &&
            "First reported " +
              lasted +
              " ago as “" +
              more.was +
              "”. " +
              more.how,
          event === "worse" &&
            more.before &&
            "You last heard about this " +
              duration(more.before.ago) +
              " ago" +
              (more.before.size
                ? ", with " +
                  count(more.before.size, "job") +
                  " waiting" +
                  (more.before.wait
                    ? ", the oldest for " + duration(more.before.wait)
                    : "")
                : "") +
              ".",
          more.again &&
            "Relay last said that nothing was waiting on it. " +
              more.sample +
              " is now.",
          i.why,
          i.todo + (i.command ? " " + i.command : ""),
        ]
    )
      .filter(Boolean)
      .join("\n"),
  );
  return p;
}

const stillOff = (names, silent) =>
  names.length
    ? (silent ? "Still no updates for: " : "Still offline: ") +
      listed(names, 10) +
      "."
    : "";
const alsoOff = (names) =>
  names.length
    ? "Also offline since about the same time: " + listed(names, 10) + "."
    : "";

function single(p, still, now, zone) {
  const left = good(p) ? uniq([...(p.still || []), ...still]) : [];
  return {
    title: p.heading,
    text: [
      p.text +
        (p.event === "ended" && p.patience
          ? " " + promise(p, now, zone)
          : p.event === "eased"
            ? later(p)
            : ""),
      missed(p, now, zone),
      stillOff(
        left.filter((n) => !(p.names || []).includes(n)),
        p.kind === "silent",
      ),
      ["opened", "changed"].includes(p.event) && alsoOff(p.spare || []),
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

// Several accounts that one collector machine reads. It stopped once, so it is said once.
function accounts(parts, still) {
  const names = uniq(parts.flatMap((p) => p.names || [])),
    { machine } = parts[0],
    left = uniq(still).filter((n) => !names.includes(n));
  if (!machine || parts.some((p) => p.machine !== machine)) return null;
  if (parts.every((p) => p.event === "resolved"))
    return {
      title: "Recovered: " + machine + " is sending updates again",
      text: [
        "For " +
          listed(names, 10) +
          ". It was silent for " +
          parts.map((p) => p.lasted).at(0) +
          " after the alert.",
        stillOff(left, true),
      ]
        .filter(Boolean)
        .join("\n"),
    };
  if (!parts.every(urgent)) return null;
  const first = parts.find((p) => p.event === lead(parts).event);
  return {
    title:
      (first.event === "reminder"
        ? "Still open after " + first.lasted + ": "
        : "") +
      "No updates from " +
      machine,
    text:
      "It reads " +
      parts.length +
      " accounts for Relay, so the queues for " +
      listed(names, 10) +
      " are unknown. Other alerts for them are paused.\n" +
      parts
        .slice(0, 10)
        .map(
          (p) =>
            plain(p.why).split(", so the queue for ")[0] +
            " for " +
            p.names[0] +
            ".",
        )
        .join("\n") +
      "\nCheck that the machine is awake and online, then restart the collector for each account: " +
      parts[0].command,
  };
}

// Several machines in one message. It says what Relay saw, which is when they went offline, and never why.
function machines(parts, still, now, zone) {
  if (parts.every((p) => p.kind === "silent")) return accounts(parts, still);
  const names = uniq(parts.flatMap((p) => p.names || [])),
    event = lead(parts).event,
    jobs = parts.reduce((n, p) => n + (p.jobs || 0), 0);
  if (parts.some((p) => !p.names?.length)) return null;
  if (parts.every(good)) {
    if (parts.some((p) => !p.returned)) return null;
    const line = parts.filter((p) => p.event === "eased"),
      queued = line.reduce((n, p) => n + p.jobs, 0),
      started = parts.reduce((n, p) => n + (p.started || 0), 0),
      left = uniq([...parts.flatMap((p) => p.still || []), ...still]).filter(
        (n) => !names.includes(n),
      );
    return {
      title:
        (line.length ? "" : "Recovered: ") + are(names, 4) + " back online",
      text: [
        started > 0 &&
          count(started, "job") +
            (started === 1 ? " has" : " have") +
            " started.",
        queued > 0 &&
          count(queued, "job") +
            (queued === 1 ? " is" : " are") +
            " still in line for " +
            listed(uniq(line.flatMap((p) => p.names)), 10) +
            ".",
        stillOff(left),
        // The parts say how each job ended. Only the ones that did not simply start are worth a line here.
        ...parts.map((p) => p.lost && plain(p.lost)),
        ...parts.map((p) => missed(p, now, zone)),
      ]
        .filter(Boolean)
        .join("\n"),
    };
  }
  if (parts.every((p) => p.event === "ended"))
    return parts.every((p) => p.dropped)
      ? {
          title:
            parts.reduce((n, p) => n + p.dropped, 0) +
            " jobs ended without running",
          text:
            are(names, 10) +
            " still offline. Nothing is waiting for them now. " +
            promise(
              parts.reduce((a, b) => ((b.pause || 0) > (a.pause || 0) ? b : a)),
              now,
              zone,
              "one of them",
            ),
        }
      : null;
  if (!parts.every(urgent)) return null;
  const falls = parts.map((p) => p.fell),
    together =
      falls.every(Boolean) && Math.max(...falls) - Math.min(...falls) <= 300000,
    commands = uniq(parts.map((p) => p.command).filter(Boolean)),
    spare = uniq(parts.flatMap((p) => p.spare || [])).filter(
      (n) => !names.includes(n),
    ),
    oldest = Math.min(...parts.map((p) => p.oldest ?? Infinity));
  return {
    title:
      (event === "reminder"
        ? "Still open after " +
          duration(now - Math.min(...parts.map((p) => p.opened))) +
          ": "
        : "") +
      (names.length > 4
        ? names.length + " runners are offline"
        : are(names, 4) + " offline"),
    text: [
      jobs > 0 &&
        count(jobs, "job") +
          " waiting, oldest " +
          duration(now - oldest) +
          ". Nothing else can run " +
          (jobs === 1 ? "it." : "them."),
      (together
        ? "They went offline within 5 minutes of each other. Relay can’t see why. "
        : "") + "If they share power or a network, check that first.",
      ...parts
        .slice(0, 10)
        .map(
          (p) =>
            listed(p.names, 10) +
            ": " +
            (p.jobs
              ? p.sample +
                (p.jobs > 1 ? " and " + (p.jobs - 1) + " more are" : " is") +
                " waiting."
              : plain(p.title) + "."),
        ),
      parts.length > 10 && parts.length - 10 + " more are in Relay.",
      alsoOff(spare),
      commands.length === 1
        ? "Then wake each machine and start its service from its runner folder: " +
          commands[0]
        : "Then wake each machine and start its service from its runner folder:",
      ...(commands.length > 1
        ? parts
            .filter((p) => p.command)
            .slice(0, 10)
            .map((p) => listed(p.names, 10) + ": " + p.command)
        : []),
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

// The same thing ended several alerts.
const together = (parts, now, zone) => ({
  title: [...parts].sort((a, b) => (b.started || 0) - (a.started || 0))[0]
    .heading,
  text: [
    (parts[0].event === "resolved" ? "This ends " : "It was behind ") +
      parts.length +
      " alerts: " +
      listed(
        parts.map((p) => "“" + plain(p.title) + "”"),
        6,
      ) +
      ".",
    // Recoveries differ in how long they were open, and one may say more. What is left unfixed differs for each.
    ...(parts[0].event === "resolved"
      ? [parts.map((p) => p.text).sort((a, b) => b.length - a.length)[0]]
      : uniq(parts.map((p) => p.text))),
    parts.some((p) => p.patience) &&
      promise(
        parts.reduce((a, b) => ((b.pause || 0) > (a.pause || 0) ? b : a)),
        now,
        zone,
        "one of them",
      ),
    ...parts.map((p) => missed(p, now, zone)),
  ]
    .filter(Boolean)
    .join("\n"),
});
const lead = (parts) =>
  [...parts].sort((a, b) => rank.indexOf(a.event) - rank.indexOf(b.event))[0];
function gather(parts, key) {
  const map = new Map();
  for (const p of parts)
    (map.get(key(p)) || map.set(key(p), []).get(key(p))).push(p);
  return [...map.values()];
}

// Older Relays did not keep when a message was true.
const seen = (p) => p.at ?? Infinity;
// Nothing leaves here sounding current when it is not. A finished event says when it was. A problem says when it
// was last seen, in the title too, because that may be all a lock screen shows.
export function dated(t, now, zone) {
  const age = now - t.at;
  if (!(age > LATE)) return t;
  const when = clock(t.at, now, zone),
    ago = duration(age) + " ago";
  return ["resolved", "ended"].includes(t.event)
    ? { ...t, text: t.text + "\nThis was at " + when + ", " + ago + "." }
    : {
        ...t,
        title: "As of " + when + ": " + t.title,
        text:
          "Relay last saw this at " +
          when +
          ", " +
          ago +
          ". It may have changed since.\n" +
          t.text,
      };
}

// The whole message. `still` lists machines from the same outage that are not back yet.
export function compose(list, base, now, still = [], zone = "") {
  const parts = [...list].sort(
    (a, b) =>
      a.opened - b.opened ||
      (a.names?.[0] || a.title).localeCompare(b.names?.[0] || b.title, "en", {
        numeric: true,
      }),
  );
  // Good and bad news about one outage stay apart, so neither hides the other.
  const topics = gather(parts, (p) =>
    p.bundle
      ? p.bundle + good(p)
      : ["resolved", "ended"].includes(p.event)
        ? "end:" + (p.end || p.id)
        : p.id,
  ).flatMap((list) => {
    const one =
      list.length > 1 &&
      (list[0].bundle
        ? machines(list, still, now, zone)
        : together(list, now, zone));
    return (
      one
        ? [{ ...one, event: lead(list).event, at: Math.min(...list.map(seen)) }]
        : list.map((p) => ({
            ...single(p, still, now, zone),
            event: p.event,
            at: seen(p),
          }))
    ).map((t) => dated(t, now, zone));
  });
  topics.sort((a, b) => rank.indexOf(a.event) - rank.indexOf(b.event));
  const first = lead(parts),
    needs = topics.filter(urgent).length,
    rest = topics.length - needs,
    about = ({ id, event, kind, opened, title, why, todo, command }) => ({
      id,
      event,
      kind,
      opened: new Date(opened).toISOString(),
      title: plain(title),
      why: plain(why),
      todo: plain(todo),
      command,
      url: base + "/alerts/" + id,
    });
  const at = Math.min(...topics.map((t) => t.at)),
    // With several topics each one is dated where it needs it. The title is, once all of them do.
    stale = topics.every(
      (t) => now - t.at > LATE && !["resolved", "ended"].includes(t.event),
    );
  return {
    event: first.event,
    ...(Number.isFinite(at) && { asOf: new Date(at).toISOString() }),
    ...(topics.length === 1
      ? { title: topics[0].title, text: topics[0].text }
      : {
          title:
            (stale ? "As of " + clock(at, now, zone) + ": " : "") +
            (needs
              ? count(needs, "problem") +
                (needs === 1 ? " needs you" : " need you") +
                (rest ? ", and " + count(rest, "update") : "")
              : count(rest, "update") + " from Relay"),
          text: [
            ...topics
              .slice(0, 8)
              .map(
                (t) =>
                  "• " +
                  t.title +
                  "\n" +
                  (t.text.length > 420 ? t.text.slice(0, 419) + "…" : t.text),
              ),
            topics.length > 8 && topics.length - 8 + " more are in Relay.",
          ]
            .filter(Boolean)
            .join("\n"),
        }),
    url: base + "/alerts" + (parts.length === 1 ? "/" + first.id : ""),
    incident: about(first),
    incidents: parts.map(about),
  };
}
