// Tells the alert routes when Relay is about to stop watching, has stopped, or is back.
// Silence normally means all is well, so a lapsed plan must never be the reason for it.
import { randomUUID } from "node:crypto";
import { plan } from "./billing.mjs";
import { history } from "./history.mjs";
import { monday, quietUntil } from "./quiet.mjs";
const DAY = 86400000;
export const day = (t) =>
  new Date(t).toLocaleDateString("en-AU", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });

// Worked out from the subscription itself, so nothing is lost if the server or the collector was off.
export function due(s, at) {
  if (s?.status === "trial" && s.until - at <= plan.warn * DAY)
    return {
      kind: "trial-ending",
      period: s.until,
      title: "Your Relay trial ends on " + day(s.until),
      text: "Subscribe to keep collection and alerts on. Otherwise Relay stops watching your runners that day.",
    };
  if (s?.status === "past_due") {
    const stop = s.until + plan.grace * DAY;
    if (stop - at <= 2 * DAY)
      return {
        kind: "final",
        period: s.until,
        title: "Relay stops watching on " + day(stop),
        text: "The last payment is still declined. Pay before then to keep collection and alerts on.",
      };
    return {
      kind: "declined",
      period: s.until,
      title: "Your Relay payment was declined",
      text:
        "Relay keeps watching until " +
        day(stop) +
        " and tries the payment again every 2 days.",
    };
  }
  if (s?.status === "ended" && s.erase != null) {
    const off =
      "Relay is not watching your runners, so there will be no alerts even if something is stuck. ";
    if (s.erase - at <= plan.notice * DAY)
      return {
        kind: "erasing",
        period: s.erase,
        title: "Your Relay history will be erased on " + day(s.erase),
        text: off + "Download your history or restart the plan before then.",
      };
    return {
      kind: "ended",
      period: s.until,
      title: "Relay has stopped watching your runners",
      text:
        "Your plan ended on " +
        day(s.until) +
        ". " +
        off +
        "History is kept until " +
        day(s.erase) +
        ".",
    };
  }
  return null;
}
const lapsed = ["declined", "final", "ended", "erasing"];

// Monday's summary of the last seven days, for households that ask for one. Once per route and week,
// and never late: a summary that turns up on Wednesday is noise. It is not urgent, so it waits for quiet hours to end
// in both modes, and is worked out then.
export function summarise(db, ws, prefs, now, base) {
  if (!prefs.weekly) return;
  const { at, date } = monday(prefs.quiet.zone, now),
    from = quietUntil(prefs.quiet, at) ?? at;
  if (now < from || now - from > DAY / 2 || quietUntil(prefs.quiet, now))
    return;
  const key = "weekly:" + date,
    routes = db.all(
      `SELECT id FROM channels c WHERE workspace = ? AND created < ? AND NOT EXISTS
         (SELECT 1 FROM deliveries WHERE channel = c.id AND incident = ?)`,
      ws,
      at,
      key,
    );
  if (!routes.length) return;
  const h = history(db, ws, now, 7),
    s = h.period.now,
    plain = (x) => (x || "").replaceAll("`", "");
  for (const c of routes)
    db.run(
      "INSERT INTO deliveries (id, workspace, channel, incident, event, body, created, next) VALUES (?,?,?,?,'weekly',?,?,?)",
      randomUUID(),
      ws,
      c.id,
      key,
      JSON.stringify({
        event: "weekly",
        title: "Your week in Relay: " + plain(h.finding.title),
        text: [
          s.n + " jobs finished, " + s.never + " never started.",
          plain(h.finding.text),
          plain(h.finding.todo),
        ]
          .filter(Boolean)
          .join("\n"),
        url: base + "/#trends",
        incident: null,
      }),
      now,
      now,
    );
}

// Once per route and period, including routes added later. `at` is the billing date, `now` the real one.
export function tell(db, ws, s, at, now, base) {
  const notice = due(s, at);
  for (const c of db.all("SELECT id FROM channels WHERE workspace = ?", ws)) {
    const last =
      db.get(
        "SELECT incident FROM deliveries WHERE channel = ? AND event = 'plan' ORDER BY created DESC, rowid DESC LIMIT 1",
        c.id,
      )?.incident || "";
    const back = s?.status === "active" && lapsed.includes(last.split(":")[1]);
    const x =
      notice ||
      (back && {
        kind: "restored",
        period: s.until,
        title: "Your Relay plan is active again",
        text: "Collection and alerts are on. If your collector stays quiet, Relay will tell you.",
      });
    const key = x
      ? "plan:" + x.kind + ":" + x.period
      : s?.status === "active" && last.startsWith("plan:restored:")
        ? last
        : "";
    // A message still waiting for a retry is dropped once it is no longer true.
    db.run(
      "UPDATE deliveries SET next = NULL, error = 'Replaced by newer plan news' WHERE channel = ? AND event = 'plan' AND next IS NOT NULL AND incident <> ?",
      c.id,
      key,
    );
    if (!x) continue;
    db.run(
      `INSERT INTO deliveries (id, workspace, channel, incident, event, body, created, next)
       SELECT ?,?,?,?,'plan',?,?,? WHERE NOT EXISTS (SELECT 1 FROM deliveries WHERE channel = ? AND incident = ?)`,
      randomUUID(),
      ws,
      c.id,
      key,
      JSON.stringify({
        event: "plan",
        title: x.title,
        text: x.text,
        url: base + "/plan",
        incident: null,
        plan: { notice: x.kind, status: s.status },
      }),
      now,
      now,
      c.id,
      key,
    );
  }
}
