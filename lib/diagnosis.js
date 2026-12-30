// Queue diagnosis shared by the live view and the SaaS incident engine.
// live.html carries a generated copy. After editing this file run: npm run sync
// Text uses `backticks` for labels and commands. Callers escape before showing it as HTML.
export const count = (n, one, many = one + "s") =>
  n + " " + (n === 1 ? one : many);
export function duration(ms) {
  if (ms == null || !Number.isFinite(ms)) return "—";
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return s + "s";
  if (s < 3600) return Math.floor(s / 60) + "m " + (s % 60) + "s";
  if (s < 86400)
    return Math.floor(s / 3600) + "h " + Math.floor((s % 3600) / 60) + "m";
  return Math.floor(s / 86400) + "d " + Math.floor((s % 86400) / 3600) + "h";
}
// For ages that are read at a glance: whole minutes, and never more than has really passed.
export const briefly = (ms) =>
  ms < 60000 ? "under a minute" : duration(ms).replace(/ \d+s$/, "");
// Estimates come from past runs, so they are rounded up and never shown to the second.
export function roughly(ms) {
  const m = Math.ceil(ms / 60000);
  if (m <= 1) return "a minute";
  if (m < 10) return m + " minutes";
  if (m <= 90) return Math.ceil(m / 5) * 5 + " minutes";
  return Math.ceil(m / 30) / 2 + " hours";
}
const ordinal = (n) =>
  n +
  (n % 100 > 10 && n % 100 < 14
    ? "th"
    : ["th", "st", "nd", "rd"][n % 10] || "th");
export const listed = (names, max = 3) => {
  const head = names.slice(0, max),
    more = names.length - head.length;
  if (more) head.push(more + " more");
  return head.length < 2
    ? head.join("")
    : head.slice(0, -1).join(", ") + " and " + head.at(-1);
};
export const online = (r) => r.status === "online";
// A name is only unique within one account and repository, so a name alone never identifies a runner.
export const runnerKey = (r) =>
  [r.source, r.repo, r.name].filter(Boolean).join("|");
export const called = (r, all) =>
  all.some((x) => x.name === r.name && runnerKey(x) !== runnerKey(r))
    ? r.name + " (" + (r.repo || r.source) + ")"
    : r.name;
const has = (r, label) =>
  r.labels.some((x) => x.toLowerCase() === label.toLowerCase());
// A repository runner serves only its own repository; an organisation runner serves its owner.
export const reaches = (j, r) =>
  (!r.repo || r.repo === j.repo) && (!r.source || r.source === j.source);
export const fit = (j, r) => reaches(j, r) && j.labels.every((l) => has(r, l));
// A runner the household keeps for certain work is only expected to take jobs from repositories it has worked for,
// unless nothing else could ever run the job. So keeping one hides nothing that only it can fix.
const expected = (j, r) => !r.kept || r.serves.includes(j.repo);
export const takes = (j, r, all) =>
  fit(j, r) &&
  (expected(j, r) ||
    !all.some((x) => x !== r && !spent(x) && fit(j, x) && expected(j, x)));
// A runner that was created for one job. Once it is busy it takes no other, and once it is offline it stays away.
const spent = (r) => !!r.oneoff && (r.busy || !online(r));
// The registration that ran a job. If two could have, only GitHub's own runner number can settle it.
export function hostOf(j, runners) {
  if (!j.runner) return undefined;
  const found = runners.filter((r) => r.name === j.runner && reaches(j, r));
  return found.length < 2
    ? found[0]
    : found.find((r) => r.host && r.host === j.host);
}
export const poolOf = (j) =>
  [
    ...new Set(
      j.labels
        .map((l) => l.toLowerCase())
        .filter((l) => l !== "self-hosted")
        .sort(),
    ),
  ].join(" + ") || "any self-hosted";
// The line a job waits in: its account and the labels it asks for.
export const lineKey = (j) => (j.source || "") + ":" + poolOf(j);
// How many jobs wait in the same line, counted once per reading.
const counted = new WeakMap();
function inSameLine(j, queued) {
  if (!counted.has(queued)) {
    const n = {};
    for (const o of queued) n[lineKey(o)] = (n[lineKey(o)] || 0) + 1;
    counted.set(queued, n);
  }
  return counted.get(queued)[lineKey(j)];
}
// How long a wait has to be before it counts as long. One line can have its own.
export const limitOf = (j, d, limit) => d.limits?.[lineKey(j)] ?? limit;
// Every GitHub runner has self-hosted, so naming it only hides the label that matters.
export const quoted = (labels) => {
  const own = labels.filter((l) => l.toLowerCase() !== "self-hosted");
  return listed(
    (own.length ? own : labels).map((l) => "`" + l + "`"),
    6,
  );
};

// The labels that set a line apart. Platform labels say little, unless there is nothing else.
export const platforms = ["linux", "macos", "windows", "x64", "arm64", "arm"];
const special = (labels) => {
  const own = labels.filter(
    (l) => !["self-hosted", ...platforms].includes(l.toLowerCase()),
  );
  return own.length ? own : labels;
};

// Oldest first, one job per runner, even when label pools overlap.
export function assign(jobs, runners, all = runners) {
  const held = new Map();
  const take = (j, seen) => {
    for (const r of runners) {
      if (seen.has(r) || !takes(j, r, all)) continue;
      seen.add(r);
      if (!held.has(r) || take(held.get(r), seen)) {
        held.set(r, j);
        return true;
      }
    }
    return false;
  };
  for (const j of jobs) take(j, new Set());
  return held;
}
export function restart(r) {
  return has(r, "macos")
    ? "./svc.sh start"
    : has(r, "windows")
      ? 'Start-Service "actions.runner.*"'
      : "sudo ./svc.sh start";
}
export const grace = 180000;
// Since when somebody has asked for this without a break. If each push cancels the job before it, a runner that takes
// nothing has passed over all of them, and not only the newest.
const askedAt = (j) => Math.min(j.created, j.asked ?? Infinity);
// What can hold a job back from an idle runner. Runner groups exist only for runners shared by an organisation.
const access = (r) =>
  r.repo
    ? "check that its service is still listening for " +
      r.repo +
      " (its log is in the runner’s `_diag` folder)"
    : "check in GitHub that the runner group allows this repository";
// How to get an idle runner to take jobs again. A service that stopped listening is the likelier fault, so it is first.
const wake = (r, name) =>
  "On " +
  name +
  ", check that its service is still listening" +
  (r.repo ? " for " + r.repo : "") +
  " (its log is in the runner’s `_diag` folder). " +
  (r.repo
    ? "Then check in GitHub for a required approval or a concurrency limit."
    : "If it is, check in GitHub that its runner group allows this repository, then approvals and concurrency limits.");
export const refusal = (names, jobs, max = 4) =>
  listed(names, max) +
  (names.length === 1 ? " is idle but has" : " are idle but have") +
  " not taken " +
  (jobs === 1 ? "this job" : jobs + " jobs");
// The private view has readings a minute or so apart and no start times. This is how long they have shown a runner.
function watched(r, d, at) {
  const [worked, readings] = d.totals?.[runnerKey(r)] || [0, 0],
    times = (d.samples || []).map((s) => s[0]);
  return {
    worked,
    readings,
    ms: readings
      ? Math.max(
          times.length ? at - (times.at(-readings) ?? times[0]) : 0,
          readings * 60000,
        )
      : 0,
  };
}
// Half a day of readings. Fewer of them say nothing about "the last day".
export const HALFDAY = 576;
// How long this runner has been free while the job waited, once that is long enough to mean something.
// Without a start time, a quarter of an hour of readings can still show that a runner was never busy.
function passedOver(j, r, d, at) {
  if (r.since) {
    const free = at - Math.max(r.since, askedAt(j));
    return free > grace ? { free } : null;
  }
  const { worked, readings, ms } = watched(r, d, at);
  return at - j.created > grace && !worked && ms >= 900000
    ? { free: null, readings }
    : null;
}
// Runners that sit idle while a job they could run waits. They are not spare capacity, and nothing is
// gained by adding more runners beside them.
const notTaking = (d, at) =>
  new Set(
    d.runners.filter(
      (r) =>
        online(r) &&
        !r.busy &&
        d.queued.some((j) => takes(j, r, d.runners) && passedOver(j, r, d, at)),
    ),
  );

// Runners that shared this line until they left it within the last week, newest first. Ones that others have replaced
// are not missed.
export function departed(j, d) {
  const left = (d.left || [])
      .filter(
        (r) =>
          fit(j, r) &&
          !d.runners.some((x) => runnerKey(x) === runnerKey(r) && fit(j, x)),
      )
      .sort((a, b) => b.at - a.at),
    // A replacement came later than the one that left, and at most a day before it went.
    since = Math.max(
      Math.min(...left.map((r) => r.at)) - 86400000,
      Math.min(...left.map((r) => r.first)),
    ),
    joined = d.runners.filter(
      (r) => !r.oneoff && r.first > since && takes(j, r, d.runners),
    ).length;
  return left.slice(0, Math.max(0, left.length - joined));
}
const farewell = (left, at) =>
  left
    .slice(0, 3)
    .map(
      (r) =>
        " " +
        r.name +
        " could run this too, until " +
        (r.relabelled ? "its labels changed " : "it was removed from GitHub ") +
        briefly(at - r.at) +
        " ago.",
    )
    .join("");

// Why one waiting job has not started, and what would change that.
export function explain(j, d, at, slots, deaf = notTaking(d, at)) {
  const wait = at - j.created,
    matches = d.runners.filter((r) => takes(j, r, d.runners) && !spent(r)),
    // Idle, with the right labels, and kept for something else.
    aside = d.runners.filter(
      (r) =>
        r.kept && online(r) && !r.busy && fit(j, r) && !takes(j, r, d.runners),
    ),
    kept = aside.length
      ? " " +
        listed(aside.map((r) => r.name)) +
        (aside.length === 1 ? " has" : " have") +
        " the labels too, but you keep " +
        (aside.length === 1 ? "it" : "them") +
        " for other work."
      : "",
    // Runners like this are created when a job asks for them, so having none is normal for a while.
    made = (d.demand || []).find((p) => fit(j, p)),
    up = matches.filter(online),
    idle = up.filter((r) => !r.busy),
    down = matches.filter((r) => !online(r) && !r.cycling),
    known = [...d.runners, ...(d.gone || [])],
    name = (list) => listed(list.map((r) => called(r, known))),
    near = d.runners.filter((r) => reaches(j, r) && !r.oneoff),
    // Where a problem applies: one repository if its runners are registered there, otherwise the account.
    scope = near.some((r) => r.repo) ? j.repo : j.source || "";
  // One machine that registers again under its own name after each job can still simply be off. So can an ordinary
  // runner that does this work: having once tried a runner made for one job does not explain why nothing starts now.
  if (made && !up.length && !j.own && !down.some((r) => r.ephemeral))
    return onDemand();
  if (!matches.length) {
    const absent = j.labels.filter((l) => !near.some((r) => has(r, l))),
      // Another repository's runner has the label, so "no runner has it" would be wrong.
      apart = d.runners.some(
        (r) => !reaches(j, r) && absent.some((l) => has(r, l)),
      ),
      lost = (d.gone || []).find((r) => fit(j, r)),
      elsewhere = d.runners.find(
        (r) => !reaches(j, r) && j.labels.every((l) => has(r, l)),
      );
    const best = near
      .map((r) => [r, j.labels.filter((l) => !has(r, l))])
      .sort((a, b) => a[1].length - b[1].length)[0];
    const base = { kind: "unmatched", blocked: true, wait, scope, runners: [] };
    if (lost)
      return {
        ...base,
        lost,
        group: "gone:" + runnerKey(lost),
        title: called(lost, known) + " is no longer registered",
        why:
          "It was the runner for " +
          quoted(j.labels) +
          ". GitHub stopped listing it, so nothing can take this job.",
        todo:
          "Register " +
          lost.name +
          " again, or move the job to labels a current runner has.",
      };
    if (elsewhere)
      return {
        ...base,
        group: "scope:" + j.repo,
        title: "No runner serves " + j.repo,
        why:
          elsewhere.name +
          " has the right labels but is registered to " +
          (elsewhere.repo || elsewhere.source) +
          " only.",
        todo:
          "Register a runner for " +
          j.repo +
          ". The same machine can serve both: give each registration its own folder." +
          (d.runners.some((r) => !r.repo && r.source === j.source)
            ? " Or put these labels on an organisation runner."
            : ""),
      };
    // It had the labels until somebody changed them, so that is the likelier fix.
    const changed = departed(j, d).find((r) => r.relabelled);
    if (absent.length)
      return {
        ...base,
        group:
          "label:" +
          (apart ? j.repo : j.source || "") +
          ":" +
          [...absent]
            .map((l) => l.toLowerCase())
            .sort()
            .join(),
        title:
          "No runner " +
          (apart ? "for " + j.repo + " " : "") +
          "has " +
          quoted(absent),
        why: changed
          ? changed.name +
            " had every label this job asks for until its labels changed " +
            duration(at - changed.at) +
            " ago."
          : best
            ? "This job will wait until one does. Closest is " +
              called(best[0], known) +
              ", which has everything else" +
              (best[1].length > absent.length
                ? " except " +
                  quoted(best[1].filter((l) => !absent.includes(l)))
                : "") +
              "."
            : "No runners are registered for it.",
        todo: changed
          ? "Give " +
            changed.name +
            (absent.length === 1 ? " its label " : " its labels ") +
            quoted(absent) +
            " again, or change `runs-on`."
          : best
            ? "Add " +
              quoted(absent) +
              " to a runner that can do this work, or remove it from `runs-on`."
            : "Register a runner with " + quoted(j.labels) + ".",
      };
    return {
      ...base,
      group: "combo:" + scope + ":" + poolOf(j),
      title: "No single runner has " + quoted(j.labels),
      why:
        "Each label exists, but on different runners. " +
        (best
          ? called(best[0], known) +
            " is closest and lacks " +
            quoted(best[1]) +
            "."
          : ""),
      todo: "Put the labels on one runner, or split the job.",
    };
  }
  if (!up.length && matches.some((r) => r.cycling))
    return {
      kind: "cycling",
      blocked: false,
      wait,
      scope,
      runners: matches.map(runnerKey),
      group: "cycling:" + matches.map(runnerKey).sort().join(),
      title: "Waiting for a runner to reconnect",
      why: down.length
        ? name(down) + (down.length === 1 ? " is" : " are") +
          " offline. Another match was online within the last three minutes."
        : "All matches were online within the last three minutes.",
      todo: "Relay will check again on the next reading.",
    };
  if (!up.length)
    return {
      kind: "offline",
      blocked: true,
      wait,
      scope,
      runners: down.map(runnerKey),
      group: "offline:" + down.map(runnerKey).sort().join(),
      title:
        name(down) +
        (down.length === 1
          ? " is offline and is the only match"
          : " are offline. Nothing else matches"),
      why: "Only " + name(down) + " can run " + quoted(j.labels) + "." + kept,
      todo:
        "Wake " +
        (down.length === 1 ? "the machine" : "one of them") +
        ", then start its service from the runner folder:",
      command: restart(down[0]),
    };
  const stuck = idle.filter((r) => deaf.has(r)),
    // Runners that are working, or have been free too briefly to say.
    able = up.filter((r) => !deaf.has(r)),
    slot = [...slots].find(([, x]) => x === j)?.[0],
    // Behind older jobs that the same idle runners have not taken, this one waits for the same reason.
    behind = !slot && idle.length > 0 && !able.length,
    host =
      slot ||
      (behind && (stuck.find((r) => passedOver(j, r, d, at)) || stuck[0]));
  if (host) {
    const hostName = called(host, known),
      passed = passedOver(j, host, d, at),
      others = stuck.filter((r) => r !== host && passedOver(j, r, d, at));
    if (passed) {
      const all = behind ? [host, ...others] : [host],
        names = all.map((r) => called(r, known)),
        queue = able.length ? inLine() : null;
      return {
        kind: "undispatched",
        // With a working runner beside it the job is only in line. The idle runner is still a problem.
        blocked: !queue,
        ...(queue && { queue }),
        wait,
        scope,
        runners: idle.map(runnerKey),
        // The one runner this job was matched to, so several held jobs can each name their own.
        slot: runnerKey(host),
        slotName: hostName,
        names,
        deaf: [host, ...others].map(runnerKey),
        own: !!host.repo,
        free: passed.free,
        group: "undispatched:" + runnerKey(host),
        title: refusal(names, 1),
        why:
          "The labels match and " +
          hostName +
          (passed.free == null
            ? " was not busy in any reading " +
              (passed.readings >= HALFDAY
                ? "from the last day. "
                : "so far, " + passed.readings + " in all. ")
            : " has been free for " + duration(passed.free) + ". ") +
          "The runner may have stopped listening, or GitHub may be holding the job back." +
          (others.length
            ? " " +
              name(others) +
              (others.length === 1 ? " has" : " have") +
              " not taken it either."
            : "") +
          (queue
            ? " " + name(able) + " can still take it when free. " + queue.pace
            : "") +
          (host.kept
            ? " You keep " +
              hostName +
              " for certain jobs, " +
              (host.serves.includes(j.repo)
                ? "and it has run work from " + j.repo + " before."
                : "but nothing else can run this one.")
            : kept),
        todo:
          wake(host, hostName) +
          (down.length ? " Then bring " + name(down) + " back:" : ""),
        command: down.length ? restart(down[0]) : "",
      };
    }
    const soon = host.since || wait <= grace;
    return {
      kind: "ready",
      blocked: false,
      wait,
      scope,
      runners: idle.map(runnerKey),
      group: "ready:" + runnerKey(host),
      // Nothing shows how long it has been free, only that the job has waited longer than a free runner needs.
      unsure: !soon,
      title: soon
        ? hostName + " is idle and can take this"
        : hostName + " looks free, but this has not started",
      why: !soon
        ? "It has already waited " +
          duration(wait) +
          ", and Relay can’t tell how long " +
          hostName +
          " has been free."
        : deaf.has(host)
          ? hostName +
            " has not taken an older job, so this one may be held back too."
          : "It should start shortly. If it does not, " + access(host) + ".",
      todo: soon ? "" : wake(host, hostName),
    };
  }
  return inLine();

  // No runner is registered for this job, because one is created for it. That is only a problem once it takes too long.
  function onDemand() {
    const { usual, last, most } = made,
      working = d.runners.filter((r) => r.oneoff && r.busy && fit(j, r)),
      // As many as Relay has ever seen at once, so the next one probably has to wait for one of them to finish.
      full = working.length > 0 && working.length >= most,
      patience = full
        ? usual == null
          ? 300000
          : Math.max(120000, usual * 1.5)
        : usual == null
          ? 600000
          : Math.min(900000, Math.max(300000, usual * 2)),
      named = quoted(special(j.labels)),
      // One such runner, or none for a week, may have been a trial. It is no proof that another is on its way.
      rare = !made.series || at - last.at > 604800000,
      created = rare
        ? "The last runner with " +
          named +
          " was " +
          last.name +
          ", " +
          duration(at - last.at) +
          " ago. It was created for one job."
        : "Runners with " +
          named +
          " are created when a job needs one" +
          (usual == null
            ? "."
            : ", and usually start within " + roughly(usual) + "."),
      also = down.length
        ? " " +
          name(down) +
          (down.length === 1 ? " has" : " have") +
          " the labels too, but " +
          (down.length === 1 ? "is" : "are") +
          " offline."
        : "",
      base = { wait, scope, runners: working.map(runnerKey), made };
    if (at - askedAt(j) <= patience)
      return {
        ...base,
        kind: "starting",
        blocked: false,
        group: "starting:" + scope + ":" + poolOf(j),
        title: rare
          ? "A runner may be created for this"
          : "A runner should be created for this",
        why: created + also,
        todo: "",
      };
    if (working.length)
      return {
        ...base,
        kind: "busy",
        blocked: false,
        deaf: [],
        pool: "these runners",
        group: "busy:" + scope + ":" + poolOf(j),
        title:
          (working.length > 2
            ? working.length + " runners are"
            : name(working) + (working.length === 1 ? " is" : " are")) +
          " busy, and no new one has started",
        why:
          created +
          " Each takes one job. " +
          (full
            ? "Relay has not seen more than " + most + " at once, so whatever"
            : "Whatever") +
          " creates them may be at its maximum." +
          also,
        todo:
          "Wait, or raise the maximum number of runners where they are created." +
          (down.length ? " Starting " + name(down) + " would help too:" : ""),
        command: down.length ? restart(down[0]) : "",
      };
    return {
      ...base,
      kind: "unmatched",
      blocked: true,
      group: "demand:" + scope + ":" + poolOf(j),
      title: "No runner with " + named + " has started",
      why:
        created +
        " None has started for this job." +
        (rare
          ? ""
          : " The last one was " +
            last.name +
            ", " +
            duration(at - last.at) +
            " ago.") +
        also,
      todo:
        (rare ? "If runners are still created for this, check" : "Check") +
        " whatever creates them: that it is running, can still sign in to GitHub and is not at its maximum." +
        (down.length
          ? " Or start " + name(down) + ", which can run this now:"
          : rare
            ? " If that was a trial, register a runner with " +
              quoted(j.labels) +
              " or change `runs-on`."
            : ""),
      command: down.length ? restart(down[0]) : "",
    };
  }

  // Waiting for a slot. More capacity is only worth suggesting when no matching runner sits idle.
  function inLine() {
    const ahead = up
        .map((r) => d.running.find((x) => hostOf(x, d.runners) === r))
        .filter((x) => x?.p95)
        .map((x) => x.p95 - (at - x.start)),
      next = ahead.filter((ms) => ms > 0).sort((a, b) => a - b)[0],
      busy = up.filter((r) => r.busy),
      left = departed(j, d),
      full = (list) =>
        list.length > 2
          ? list.length + " matching runners are busy"
          : name(list) + (list.length === 1 ? " is busy" : " are both busy"),
      // Every idle match has been passing jobs over, so the line moves only as fast as the others.
      short = stuck.length > 0 && stuck.length === idle.length,
      is = stuck.length === 1 ? " is" : " are",
      pace = next
        ? "The next slot usually opens within " + roughly(next) + "."
        : ahead.length
          ? "The job ahead has already run past its usual time."
          : "There is not enough history to say when a slot opens.";
    return {
      kind: "busy",
      blocked: false,
      // Idle matches that take nothing. They are the thing to fix, whatever else the line waits for.
      deaf: stuck.map(runnerKey),
      names: stuck.map((r) => called(r, known)),
      pace,
      // Someone is free, so neither the busy ones nor more hardware is the answer yet.
      spare: idle.length > 0 && !short,
      // Runners that left this line lately. The wait may be the price of that, and not how the line usually is.
      left: left.map((r) => r.name),
      wait,
      scope,
      runners: up.map(runnerKey),
      pool: up.length > 1 ? "these runners" : name(up),
      group: "busy:" + up.map(runnerKey).sort().join(),
      title: short
        ? (busy.length ? full(busy) + ", and " : "") +
          name(stuck) +
          is +
          " not taking jobs"
        : idle.length
          ? "More jobs than free runners"
          : (up.length > 2 ? "All " : "") + full(up),
      why:
        (idle.length && !short
          ? "Older jobs match the idle " +
            (idle.length === 1 ? "runner" : "runners") +
            " too, and may take " +
            (idle.length === 1 ? "it" : "them") +
            " first."
          : pace) +
        kept +
        (down.length
          ? " " +
            name(down) +
            " also " +
            (down.length === 1 ? "matches but is" : "match but are") +
            " offline."
          : "") +
        farewell(left, at),
      todo: stuck.length
        ? "Get " +
          name(stuck) +
          " taking jobs again before you add a runner. " +
          wake(stuck[0], called(stuck[0], known)) +
          (down.length ? " Then bring " + name(down) + " back:" : "")
        : down.length
          ? "Bring " + name(down) + " back to clear this faster:"
          : idle.length
            ? "Nothing to add yet. An idle runner should take an older job within a few minutes."
            : left.length
              ? restore()
              : more(),
      command: down.length ? restart(down[0]) : "",
    };
    function restore() {
      const [relabelled, removed] = [true, false].map((x) =>
        left.filter((r) => !!r.relabelled === x),
      );
      return (
        [
          removed.length && "Register " + listed(removed.map((r) => r.name)),
          relabelled.length &&
            (removed.length ? "give " : "Give ") +
              listed(relabelled.map((r) => r.name)) +
              " the labels " +
              quoted(j.labels),
        ]
          .filter(Boolean)
          .join(" and ") +
        " again, or add another runner with " +
        quoted(j.labels) +
        "."
      );
    }
    // More hardware helps runners that are always busy. It does little for a burst on runners that mostly idle.
    function more() {
      const day = up.map(
          (r) => (r.first && d.totals?.[runnerKey(r)]) || [0, 0],
        ),
        sum = (i) => day.reduce((n, t) => n + t[i], 0),
        load = day.every((t) => t[1] >= 21600000)
          ? Math.round((100 * sum(0)) / sum(1))
          : null,
        // A long line or a long wait is no passing burst, however quiet the day was before it.
        small = wait < 1800000 && inSameLine(j, d.queued) <= 4 * up.length,
        these = up.length === 1 ? name(up) + " was" : "These runners were",
        another = "another runner with " + quoted(j.labels);
      return load != null && load < 30 && small
        ? these +
            " busy only " +
            load +
            "% of the last day, so this looks like a burst. Wait for it to clear, or spread the jobs out. A" +
            another.slice(1) +
            " would only shorten bursts."
        : load >= 60
          ? these +
            " busy " +
            load +
            "% of the last day. Add " +
            another +
            ", or run fewer jobs."
          : "Wait, or add " + another + ".";
    }
  }
}

// Jobs behind an idle runner that takes nothing are one problem, whatever labels they ask for. Runners that share a job
// share a card, so nobody gets two sets of instructions for one machine.
function gather(causes) {
  const held = causes.filter((x) => x.deaf?.length),
    sets = [];
  for (const { deaf } of held) {
    const all = new Set(deaf);
    for (const s of sets.filter((s) => deaf.some((k) => s.has(k)))) {
      s.forEach((k) => all.add(k));
      sets.splice(sets.indexOf(s), 1);
    }
    sets.push(all);
  }
  for (const x of held)
    x.group =
      "undispatched:" + [...sets.find((s) => s.has(x.deaf[0]))].sort()[0];
}

// Age order among jobs that want the same runners. GitHub does not promise to follow it, so this is never a start time.
function rankInLine(causes) {
  // Jobs that match the same runners share a pool, so a long queue is counted by pool and not job by job.
  const pools = new Map();
  // A job that an idle runner passed over is still in line for the runners that work.
  const open = causes.filter(
    (x) => ["busy", "ready"].includes(x.kind) || x.queue,
  );
  for (const x of open) {
    const { runners } = x.queue || x,
      id = [...runners].sort().join("\n");
    if (!pools.has(id))
      pools.set(id, { runners: new Set(runners), all: 0, older: 0 });
    x.line = pools.get(id);
    x.line.all++;
  }
  for (const p of pools.values())
    p.rivals = [...pools.values()].filter((o) =>
      [...o.runners].some((r) => p.runners.has(r)),
    );
  for (const x of open) {
    const total = x.line.rivals.reduce((n, p) => n + p.all, 0),
      n = x.line.rivals.reduce((n, p) => n + p.older, 0) + 1;
    x.line.older++;
    delete x.line;
    if (x.kind === "ready" || total < 2) continue;
    x.rank = ordinal(n) + " of " + total;
    x.place =
      ordinal(n) +
      " in line by age, of " +
      total +
      " waiting for " +
      (x.queue || x).pool +
      ". GitHub may give the next slot to any of them, so Relay can’t say when this one starts.";
  }
}

// An empty queue is only good news if the next job has somewhere to run.
function readiness(d) {
  const lasting = d.runners.filter((r) => !r.oneoff),
    up = lasting.filter(online),
    down = lasting.filter((r) => r.status === "offline" && !r.cycling),
    name = (r) => called(r, d.runners);
  // One trial, or one from before the last machine was removed, does not mean that a runner will come.
  if (
    !lasting.length &&
    d.demand?.some(
      (p) => p.series && !(d.gone || []).some((r) => r.gone > p.last.at),
    )
  )
    return {
      state: "clear",
      verdict: "No runner is needed now.",
      hint: "Runners here are created when a job asks for one, so having none in between is normal.",
    };
  if (!d.runners.length)
    return {
      state: "none",
      verdict: "No runners are registered.",
      hint: "Relay can’t see a self-hosted runner here, so a job that asks for one would wait.",
    };
  if (!up.length && lasting.some((r) => r.cycling))
    return {
      state: "cycling",
      verdict: "Waiting for runners to reconnect.",
      hint: down.length
        ? count(down.length, "other runner") + (down.length === 1 ? " is" : " are") +
          " offline. No runner can take a job yet."
        : "No runner can take a job yet. Relay checks again on the next reading.",
    };
  if (!up.length)
    return {
      state: "dark",
      verdict: "No runner is online.",
      hint: down.length
        ? "The next job will wait until " +
          (down.length > 1 ? "a matching runner" : name(down[0])) +
          " is back."
        : "",
      command: down.length === 1 ? restart(down[0]) : "",
    };
  const covers = (o, r) =>
    !o.kept &&
    (!o.repo || o.repo === r.repo) &&
    (o.source || "") === (r.source || "") &&
    r.labels.every((l) => has(o, l));
  const gaps = down.filter((r) => !up.some((o) => covers(o, r)));
  if (gaps.length) {
    const r = gaps[0],
      near = up.filter(
        (o) =>
          (o.source || "") === (r.source || "") &&
          (!o.repo || o.repo === r.repo),
      ),
      only = r.labels.filter((l) => !near.some((o) => has(o, l)));
    return {
      state: "exposed",
      verdict:
        listed(gaps.map(name), 2) +
        (gaps.length > 1 ? " are" : " is") +
        " offline.",
      hint:
        "Jobs " +
        (r.repo && !near.length
          ? "in " + r.repo
          : "that need " + quoted(only.length ? only : r.labels)) +
        " would wait until " +
        name(r) +
        " is back.",
      command: restart(r),
    };
  }
  const open = up.filter((r) => !r.kept),
    spare = up.filter((r) => r.kept && !r.busy);
  if ((open.length ? open : up).every((r) => r.busy))
    return {
      state: "full",
      verdict: spare.length
        ? "Every runner open to all jobs is busy."
        : "Every online runner is busy.",
      hint:
        "The next job will wait for a slot." +
        (spare.length
          ? " " +
            listed(spare.map(name)) +
            (spare.length === 1 ? " is" : " are") +
            " idle, but you keep " +
            (spare.length === 1 ? "it" : "them") +
            " for certain jobs."
          : ""),
    };
  return { state: "clear", verdict: "Keeping up.", hint: "" };
}

// A running job that has probably stopped making progress.
export function stalled(j, d, at, limit = 7200000) {
  const r = hostOf(j, d.runners),
    ran = at - j.start,
    name = r && called(r, d.runners);
  if (r && !online(r))
    return {
      kind: "lost",
      group: "lost:" + j.id,
      runners: [runnerKey(r)],
      cost: at - (r.since || j.start),
      title: name + " went offline while running " + j.name,
      why:
        "GitHub still lists the job as running on it." +
        (r.oneoff ? " It was created for one job, so it won’t come back." : ""),
      todo: r.oneoff
        ? "Cancel the job in GitHub and re-run it. If this repeats, check why these runners stop early."
        : "Wake " +
          name +
          ". If the job does not resume, cancel it in GitHub and re-run.",
      command: r.oneoff ? "" : restart(r),
    };
  if (j.p95 ? ran > j.p95 * 1.5 && ran - j.p95 > 300000 : ran > limit)
    return {
      kind: "slow",
      group: "slow:" + j.id,
      cost: ran - (j.p95 || limit),
      title: j.name + " is running far longer than usual",
      why:
        duration(ran) +
        " so far. " +
        (j.p95
          ? "19 of 20 past runs finished within " + duration(j.p95) + "."
          : "There is not enough history yet to know its usual time.") +
        (j.step ? " Current step: " + j.step + "." : "") +
        " It may still be working.",
      todo: "Open the log. If the output has stopped, cancel and re-run.",
    };
  return null;
}

// How each waiting line moves. A line is one account and one set of labels. What it says rests on jobs that were seen to
// start, and on nothing that merely gets older: until another one starts, a line can only look the same or worse.
//
// - A start counts for a line if the job was in it, or if it was ahead of it on the same runners.
// - A job that gives up is no start. If the next one is already waiting, or follows soon, the line has stood all along.
// - Whether a line grows is counted in that line alone, whatever the one beside it does.
const STANDS = 600000,
  // Jobs that arrive together. That one of them starts at once shows that a runner was free, not that the line moves.
  BATCH = 60000;
// - Jobs that gave up with pauses between them count together while one job holds each runner that could take them. The
//   private view is not told which jobs gave up or what they asked for, so there Relay only says what holds the runners.

// The longest a job may take before it is odd: its usual time, or with fewer runs the longest that went well.
function longest(j, d) {
  if (j.p95 || j.longest) return j.p95 || j.longest;
  const past = (d.recent || []).filter(
    (x) =>
      x.result === "success" &&
      x.start &&
      x.name === j.name &&
      x.repo === j.repo &&
      (x.source || "") === (j.source || ""),
  );
  return past.length < 3 ? null : Math.max(...past.map((x) => x.end - x.start));
}
// What keeps these runners busy, once it is known for all of them.
function holding(jobs, runners, at) {
  if (!jobs.length || !jobs.every(Boolean)) return "";
  const newest = Math.max(...jobs.map((j) => j.start));
  return jobs.length === 1
    ? called(hostOf(jobs[0], runners), runners) +
        " has been on " +
        jobs[0].name +
        " for " +
        briefly(at - jobs[0].start) +
        "."
    : listed(jobs.map((j) => called(hostOf(j, runners), runners))) +
        " have been on the same jobs for " +
        briefly(at - newest) +
        ".";
}
function movement(d, at, causes, most) {
  const known = d.begun || [...(d.running || []), ...(d.recent || [])],
    // Both lists are cut off at some length. Nothing can be said about what started before they begin.
    from =
      known.length && (d.begun ? d.cut : d.recent?.length >= 60)
        ? Math.min(
            ...(d.begun || d.recent).map((j) => j.end ?? j.start ?? Infinity),
          )
        : -Infinity,
    host = new Map(known.map((j) => [j, hostOf(j, d.runners)])),
    working = new Map((d.running || []).map((j) => [hostOf(j, d.runners), j])),
    byKey = new Map(d.runners.map((r) => [runnerKey(r), r])),
    rows = new Map(),
    lines = new Map();
  for (const j of d.queued) {
    const key = lineKey(j),
      x = causes.get(j.id);
    if (!lines.has(key))
      lines.set(key, { key, jobs: [], open: [], causes: [], keys: new Set() });
    const l = lines.get(key);
    l.jobs.push(j);
    l.causes.push(x);
    if (x.kind !== "busy" && !x.queue) continue;
    l.open.push(j);
    for (const k of (x.queue || x).runners) l.keys.add(k);
  }
  for (const j of known) {
    const key = lineKey(j);
    (rows.get(key) || rows.set(key, []).get(key)).push(j);
  }
  const latest = (list) =>
      list.reduce((t, j) => Math.max(t, j.start), -Infinity),
    begun = known.filter((j) => j.start && j.start <= at);
  for (const l of lines.values()) {
    if (!l.open.length) continue;
    const mine = (rows.get(l.key) || []).filter((j) => {
        const r = host.get(j);
        return !r || l.open.some((o) => reaches(o, r));
      }),
      wait = d.waits?.[l.key],
      joined = Math.min(...l.open.map((j) => j.created)),
      up = [...l.keys].map((k) => byKey.get(k)).filter((r) => r && online(r)),
      limit = most(l.open[0]),
      // The runners have been on the same jobs since before others gave up. Either those waits add up to a long one, or
      // several pushes gave up in turn over more than an hour, however short each of them waited.
      often =
        wait?.held?.times >= 3 &&
        at - wait.held.since > Math.max(3600000, limit),
      held =
        often || wait?.held?.waited > Math.min(STANDS, limit)
          ? wait.held
          : undefined,
      // Since when somebody has been in this line, although the jobs were not always the same.
      chain = Math.min(joined, wait?.since ?? Infinity),
      since = Math.min(chain, held?.since ?? Infinity),
      others = begun.filter(
        (j) =>
          lineKey(j) !== l.key &&
          host.get(j) &&
          l.keys.has(runnerKey(host.get(j))),
      ),
      own = Math.max(
        latest(mine.filter((j) => j.start && j.start <= at)),
        wait?.start ?? -Infinity,
      ),
      ahead = latest(others.filter((j) => j.created <= since)),
      start = Math.max(own, ahead),
      anchor = Math.max(start, since),
      n = l.open.length,
      // How long this line was at some moment.
      count = (t) =>
        l.open.filter((j) => j.created <= t).length +
        mine.filter((j) => j.created <= t && (j.start ?? j.end ?? at) > t)
          .length,
      // The most there were within a minute of the oldest one, and at two moments before the last start.
      then = Math.max(
        ...[...l.open, ...mine]
          .map((j) => j.created)
          .filter((t) => t >= joined && t <= joined + BATCH)
          .map(count),
        count(joined + BATCH),
      ),
      before = Math.max(count(anchor - STANDS), count(anchor - 2 * STANDS)),
      // Jobs that gave up lately are missing from the private view's lists, so there they are allowed for.
      unlisted = d.begun ? 0 : d.events?.cancellations || 0,
      // One of the runners is still on a job that these wait behind, and within the time it can take. One that began
      // later went past them, and excuses nothing.
      usual = up.some((r) => {
        const j = working.get(r),
          most = j?.start <= anchor && longest(j, d);
        return most && at - j.start <= most;
      }),
      on = up.map((r) => working.get(r)),
      hold = up.length && on.every(Boolean) ? latest(on) : Infinity,
      // How long the last of them would wait if the line went on at the pace seen so far. With no start at all, the
      // next one on each runner is taken to be due now.
      paced = (span, starts) =>
        (n * span) / Math.max(1, starts, up.length) > limit;
    l.stood = at - anchor;
    l.moved = start > since + BATCH;
    l.ahead = ahead > own && l.moved;
    // Newer jobs from other lines that these runners took first.
    l.passed = others.filter(
      (j) => j.created > since && j.start > anchor,
    ).length;
    l.stale = since < joined;
    l.gave = (held || wait)?.gave || 0;
    l.paused = !!held && held.since < chain;
    // More of them now than when the oldest one joined, and than before the last start.
    l.growing =
      n > 1 && at - joined > grace && n > then + unlisted && n > before;
    // A job that is still within its usual time is no reason to call the line behind it stopped.
    l.still = l.stood > STANDS && !(usual && !l.growing);
    // Every runner has been on a job that Relay can see for all that time, or everything was read.
    l.held = hold <= anchor;
    // The jobs that hold them, for an alert to tell one hung job from the next.
    l.holders = l.held ? on.map((j) => j.id) : [];
    l.sure =
      l.held ||
      (up.every((r) => !r.busy || working.has(r)) &&
        !d.incomplete &&
        !(d.coverage < d.total) &&
        !d.backfill &&
        anchor >= from);
    // Nothing started for longer than one job may wait, although no job was there for all of that time. Pauses in which
    // nobody waited do not count towards that.
    l.waited = Math.max(
      at - Math.max(start, chain),
      often ? at - held.since : held?.waited || 0,
    );
    l.overdue =
      l.stale && !usual && l.waited > limit && (l.sure || !wait?.guess);
    // A push that has only just arrived is no backlog. It is one if the line would outlast the limit at its pace.
    const early = !l.moved && !usual && n > 1 && at - since > grace;
    l.behind =
      l.overdue ||
      l.open.some((j) => at - j.created > most(j)) ||
      (l.growing &&
        (l.still ||
          paced(
            at - joined,
            begun.filter(
              (j) =>
                j.start > joined &&
                (lineKey(j) === l.key ||
                  (host.get(j) && l.keys.has(runnerKey(host.get(j))))),
            ).length,
          ))) ||
      (at - since > grace && l.still && (n > 1 || l.passed > 0)) ||
      (early && n > before && paced(l.stood, 0));
    // The runners have been busy with one job for longer than anybody here should wait, and nothing says that is usual.
    const stuck = !usual && at - hold > limit;
    l.holding = stuck ? holding(on, d.runners, at) : "";
    // Not an alarm, and no reason to say that all is well either.
    l.openEnded = stuck || early || l.growing;
    // Said beside the wait of the line only where that wait does not already say it.
    l.longer = !!l.holding && !l.behind && at - hold > l.stood + grace;
  }
  for (const l of lines.values()) Object.assign(l, pace(l));
  return lines;
}
// The same thing for a row, a headline and a card. `fact` is only what was seen, without a judgement. `note` is what
// else happened to this line, for places with room for it.
function pace(l) {
  const n = l.jobs.length,
    stuck = l.causes.filter((x) => x.blocked).length,
    say = (state, tone, text, fact = "") => ({
      state,
      tone,
      text,
      fact,
      note: [
        // Only where they were counted. The private view knows since when somebody waits, and not who that was.
        l.stale &&
          !l.moved &&
          l.gave > 0 &&
          count(l.gave, "earlier job") +
            " in this line gave up before starting.",
        l.passed > 0 &&
          "Its runners took " +
            count(l.passed, "newer job") +
            " with other labels first.",
      ]
        .filter(Boolean)
        .join(" "),
    });
  if (stuck)
    return say(
      "blocked",
      "coral",
      stuck === n ? "Can’t start" : stuck + " of " + n + " can’t start",
    );
  if (!l.open.length && l.causes.some((x) => x.kind === "cycling"))
    return say("cycling", "haze", "Waiting for reconnection");
  if (!l.open.length)
    return l.causes.some((x) => x.kind === "starting")
      ? say("starting", "gold", "Waiting for a new runner")
      : l.causes.some((x) => x.unsure)
        ? say("ready", "gold", "A runner looks free")
        : say("ready", "teal", "A runner is free");
  const bad = l.behind ? "coral" : "gold",
    ago = briefly(l.stood) + " ago";
  if (!l.moved && l.stood <= grace)
    return say("new", "haze", "Just joined", l.longer ? l.holding : "");
  if (l.still || !l.moved) {
    const text =
      (l.sure ? "Nothing started for " : "No start seen for ") +
      briefly(l.stood);
    return say(
      l.still ? "still" : "waiting",
      bad,
      text,
      text + "." + (l.longer ? " " + l.holding : ""),
    );
  }
  const fact = l.ahead
    ? "The last job its runners took was an older one, " + ago + "."
    : "Last start " + ago + ".";
  if (l.growing)
    return say(
      "growing",
      bad,
      l.ahead ? "Growing behind older jobs" : "Growing, last start " + ago,
      fact,
    );
  return say(
    "moving",
    l.behind ? "gold" : "teal",
    l.ahead
      ? "Older jobs go first, " + ago
      : (l.stood > STANDS
          ? "Moving slowly, last start "
          : "Moving, last start ") + ago,
    fact,
  );
}

// The whole queue in one verdict, with the next actions in order of consequence.
export function diagnose(d, at, limit = 900000, stallLimit) {
  const slots = assign(
      d.queued,
      d.runners.filter((r) => online(r) && !r.busy),
      d.runners,
    ),
    most = (j) => limitOf(j, d, limit),
    over = (j) => at - j.created > most(j),
    deaf = notTaking(d, at),
    causes = new Map(
      d.queued.map((j) => [j.id, explain(j, d, at, slots, deaf)]),
    ),
    groups = new Map();
  rankInLine([...causes.values()]);
  gather([...causes.values()]);
  const lines = movement(d, at, causes, most);
  const add = (x, j, oldest) => {
    const g = groups.get(x.group),
      cost = x.cost ?? oldest;
    if (g) {
      g.jobs.push(j);
      // The job that an idle runner passed over explains the card better than those in line behind it.
      if (g.kind === "busy" && x.kind === "undispatched")
        Object.assign(g, {
          ...x,
          names: g.names,
          jobs: g.jobs,
          cost: g.cost,
          blocked: g.blocked,
        });
      g.blocked ||= x.blocked;
      if (x.names) g.names = [...new Set([...g.names, ...x.names])];
      g.oldest = Math.max(g.oldest, oldest);
      g.cost += cost;
    } else groups.set(x.group, { ...x, jobs: [j], oldest, cost });
  };
  for (const j of d.queued) add(causes.get(j.id), j, at - j.created);
  for (const j of d.running) {
    const x = stalled(j, d, at, stallLimit);
    if (x) add(x, j, at - j.start);
  }
  // One card speaks for every job in it, so it names every runner and repository involved.
  for (const g of groups.values())
    if (g.kind === "undispatched" && g.jobs.length > 1) {
      g.title = refusal(g.names.sort(), g.jobs.length);
      g.todo = g.todo.replace(
        "this repository",
        listed([...new Set(g.jobs.map((j) => j.repo))], 6),
      );
      if (g.names.length > 1)
        g.todo = g.todo.replace(/^On .+?, check/, "On each machine, check");
    }
  for (const g of groups.values()) {
    g.late = g.jobs.some(over);
    const own = [...new Set(g.start ? [] : g.jobs.map(lineKey))].map((k) =>
      lines.get(k),
    );
    if (g.kind !== "busy" && !g.queue) continue;
    g.late ||= own.some((l) => l.behind);
    // Two lines on one card share their runners. What holds those is true of both, how each one moves is not.
    const [l] = own,
      held = own.every((l) => l.held) && !g.made && l.holding,
      // Where that is the trouble it is the headline of the card, because it is what somebody has to look at.
      lead = held && g.kind === "busy" && own.every((l) => l.behind);
    if (lead) g.title = held.slice(0, -1);
    g.moves = [
      ...(own.length === 1 ? [l.fact, l.note] : []),
      !lead && !(own.length === 1 && l.longer) && held,
    ]
      .filter(Boolean)
      .join(" ");
    // Waiting is no advice where each job has given up before its turn, and more hardware would only hide a stuck one.
    if (
      own.every((l) => l.overdue) &&
      g.kind === "busy" &&
      !g.command &&
      !g.made &&
      !g.spare
    )
      g.todo =
        "Check what " +
        listed(
          d.runners
            .filter((r) => g.runners.includes(runnerKey(r)))
            .map((r) => called(r, d.runners)),
          4,
        ) +
        (g.runners.length === 1 ? " is" : " are") +
        " running. If it has stopped, cancel it in GitHub or restart that runner’s service. If it is just long, " +
        (own.length > 1
          ? "add another runner that can take these jobs."
          : g.todo
              .replace(/^Wait, or /, "")
              .replace(/^./, (c) => c.toLowerCase()));
  }
  // Biggest cost first: job count times age. What never clears by itself counts five times a queue that is moving.
  const weight = { slow: 1, busy: 1, ready: 0.2, starting: 0.2, cycling: 0.2 },
    actions = [...groups.values()].sort(
      (a, b) => b.cost * (weight[b.kind] ?? 5) - a.cost * (weight[a.kind] ?? 5),
    );
  const all = [...causes.values()],
    blocked = all.filter((x) => x.blocked).length,
    queued = all.filter((x) => x.kind === "busy" || x.queue),
    e = d.events,
    late = [...lines.values()].reduce(
      (n, l) => n + (l.behind ? l.open.length : 0),
      0,
    ),
    behind = late > 0,
    // Nothing has started for a while, or not since the last job here gave up. That is no alarm yet, for example if the
    // running job usually takes that long, but it is no reason to say that all is well.
    still = [...lines.values()].some(
      (l) =>
        l.stood > STANDS ||
        l.openEnded ||
        (l.open.length > 0 && d.waits?.[l.key]?.lapsed),
    ),
    oldest = d.queued.length
      ? at - Math.min(...d.queued.map((j) => j.created))
      : 0;
  const flow =
    count(e.arrivals, "job") +
    " arrived and " +
    e.starts +
    " started in the last 10 minutes" +
    (e.cancellations
      ? ", " + e.cancellations + " cancelled before starting"
      : "") +
    ".";
  const idle = all.length ? null : readiness(d);
  const state = blocked
    ? "blocked"
    : behind
      ? "behind"
      : queued.length
        ? "busy"
        : all.some((x) => x.kind === "cycling")
          ? "cycling"
          : all.some((x) => x.kind === "starting")
            ? "starting"
            : all.length
              ? "ready"
              : idle.state;
  // Collectors read quiet repositories in turn. What was seen can prove trouble, but "all is well" needs all of them.
  const part = !d.incomplete && d.coverage > 0 && d.coverage < d.total,
    checked = d.coverage + " of " + d.total + " repositories checked.";
  const verdict =
    (part && state === "clear"
      ? checked
      : part && state === "busy"
        ? (still ? "Runners busy. " : "None seen falling behind. ") + checked
        : idle?.verdict) ||
    {
      blocked:
        (blocked < all.length
          ? blocked + " can’t start"
          : blocked === 1
            ? "It can’t start"
            : "None can start") +
        (behind
          ? ", " + late + (late === 1 ? " is" : " are") + " falling behind"
          : "") +
        ".",
      behind:
        late < queued.length
          ? late +
            " of " +
            queued.length +
            (late === 1 ? " is" : " are") +
            " falling behind."
          : "Not keeping up.",
      // With nothing starting there is no telling that it will not fall behind.
      busy: still ? "Runners busy." : "Runners busy, not falling behind.",
      cycling: "Waiting for a runner to reconnect.",
      starting: "Waiting for a runner to be created.",
      ready: all.some((x) => x.unsure)
        ? "A matching runner looks free."
        : "A runner is free.",
    }[state];
  return {
    state,
    verdict,
    hint: idle?.hint || "",
    command: idle?.command || "",
    flow,
    causes,
    // Runners that sit idle while jobs they could run wait, and how many jobs each of them has not taken.
    deaf,
    missed: new Map(
      [...deaf].map((r) => [
        r,
        Math.max(1, all.filter((x) => x.deaf?.includes(runnerKey(r))).length),
      ]),
    ),
    actions,
    blocked,
    behind,
    oldest,
    lines,
    // With one line its own words fit in the headline. More of them are listed below it.
    pace: lines.size === 1 ? [...lines.values()][0].fact : "",
  };
}
