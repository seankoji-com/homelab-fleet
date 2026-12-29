// Subscription lifecycle. The only payment provider here is a simulated one, and it is named as such everywhere.
//
//   trial ──subscribe──▶ active ──renewal declined──▶ past_due ──7 days──▶ ended ──30 days──▶ data erased
//     └──14 days──▶ ended    └──cancel──▶ active until the period ends ──▶ ended ──subscribe──▶ active
//
// Data is never erased without a warning at least 7 days earlier, even if the server was off.
import { randomUUID } from "node:crypto";
const DAY = 86400000;
export const plan = {
  cents: 500,
  price: "US$5",
  trial: 14,
  grace: 7,
  keep: 30,
  history: 90,
  warn: 3,
  notice: 7,
};

export function addMonth(t) {
  const d = new Date(t),
    day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + 1);
  d.setUTCDate(
    Math.min(
      day,
      new Date(
        Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0),
      ).getUTCDate(),
    ),
  );
  return d.getTime();
}

export function billing(db, mode) {
  const row = (ws) =>
    db.get("SELECT * FROM subscriptions WHERE workspace = ?", ws);
  const save = (s) =>
    db.run(
      "UPDATE subscriptions SET status = ?, until = ?, cancelling = ?, retry = ?, erase = ?, card = ?, warned = ? WHERE workspace = ?",
      s.status,
      s.until,
      s.cancelling,
      s.retry,
      s.erase,
      s.card,
      s.warned,
      s.workspace,
    );
  // One charge per period and attempt. The primary key makes a repeat after a crash impossible.
  const charge = (s, at, note) => {
    const ok = s.card === "works";
    const tries = db.get(
      "SELECT count(*) n FROM payments WHERE workspace = ? AND period = ?",
      s.workspace,
      s.until,
    ).n;
    db.run(
      "INSERT INTO payments (id, workspace, at, cents, ok, note, period) VALUES (?,?,?,?,?,?,?)",
      s.workspace + ":" + s.until + ":" + tries,
      s.workspace,
      at,
      plan.cents,
      ok ? 1 : 0,
      note,
      s.until,
    );
    return ok;
  };
  const erase = (s, now) => {
    for (const table of [
      "jobs",
      "spans",
      "samples",
      "incidents",
      "changes",
      "runners",
      "deliveries",
      "channels",
      "collectors",
      "pair_codes",
    ])
      db.run("DELETE FROM " + table + " WHERE workspace = ?", s.workspace);
    db.run("UPDATE workspaces SET purged = ? WHERE id = ?", now, s.workspace);
  };
  const self = {
    mode,
    start(ws, now) {
      db.run(
        "INSERT INTO subscriptions (workspace, status, until) VALUES (?,?,?)",
        ws,
        mode === "test" ? "trial" : "unbilled",
        mode === "test" ? now + plan.trial * DAY : 0,
      );
    },
    now: (ws, now) => now + (row(ws)?.shift || 0),
    // Applies every transition that has come due, in order, however long the server was off.
    advance(ws, real) {
      return db.tx(() => {
        const s = row(ws);
        if (!s || s.status === "unbilled") return s;
        const now = real + s.shift,
          was = JSON.stringify(s);
        for (let guard = 0; guard < 240; guard++) {
          if (s.status === "trial" && now >= s.until) end(s, s.until);
          else if (s.status === "active" && now >= s.until) {
            if (s.cancelling) end(s, s.until);
            else if (charge(s, s.until, "Renewal")) s.until = addMonth(s.until);
            else {
              s.status = "past_due";
              s.retry = s.until + 2 * DAY;
            }
          } else if (
            s.status === "past_due" &&
            s.retry != null &&
            now >= s.retry &&
            s.retry < s.until + plan.grace * DAY
          ) {
            const at = s.retry;
            if (charge(s, at, "Renewal retry")) {
              s.status = "active";
              s.until = addMonth(s.until);
              s.retry = null;
            } else s.retry = at + 2 * DAY;
          } else if (
            s.status === "past_due" &&
            now >= s.until + plan.grace * DAY
          )
            end(s, s.until + plan.grace * DAY);
          else if (
            s.status === "ended" &&
            s.erase != null &&
            s.warned == null &&
            now >= s.erase - plan.notice * DAY
          ) {
            s.erase = Math.max(s.erase, now + plan.notice * DAY);
            s.warned = now;
          } else if (
            s.status === "ended" &&
            s.erase != null &&
            now >= s.erase
          ) {
            erase(s, real);
            s.erase = null;
          } else break;
        }
        if (JSON.stringify(s) !== was) save(s);
        return row(ws);
      });
      function end(s, at) {
        Object.assign(s, {
          status: "ended",
          until: at,
          cancelling: 0,
          retry: null,
          erase: at + plan.keep * DAY,
          warned: null,
        });
      }
    },
    entitled: (s) =>
      ["trial", "active", "past_due", "unbilled"].includes(s?.status),
    subscribe(ws, card, real) {
      if (mode !== "test")
        throw Error("Subscriptions are not available on this server.");
      return db.tx(() => {
        const s = self.advance(ws, real),
          now = real + s.shift;
        if (s.status === "active") return { ok: true, already: true };
        s.card = card === "works" ? "works" : "declines";
        const before = s.until;
        // Trial days already promised are kept. A late payment covers the period it was late for.
        if (s.status === "ended") s.until = now;
        const ok = charge(s, now, "Subscription");
        if (ok)
          Object.assign(s, {
            status: "active",
            until: addMonth(s.until),
            cancelling: 0,
            retry: null,
            erase: null,
            warned: null,
          });
        else s.until = before;
        if (ok) db.run("UPDATE workspaces SET purged = NULL WHERE id = ?", ws);
        save(s);
        return { ok };
      });
    },
    cancel(ws, real) {
      return db.tx(() => {
        const s = self.advance(ws, real);
        if (s.status === "active") s.cancelling = 1;
        // Nothing has been paid for the late period, so there is no remaining time to honour.
        else if (s.status === "past_due")
          Object.assign(s, {
            status: "ended",
            until: real + s.shift,
            retry: null,
            erase: real + s.shift + plan.keep * DAY,
            warned: null,
          });
        else return s;
        save(s);
        return row(ws);
      });
    },
    resume(ws, real) {
      return db.tx(() => {
        const s = self.advance(ws, real);
        if (s.status === "active") s.cancelling = 0;
        save(s);
        return row(ws);
      });
    },
    // Test controls only.
    setCard(ws, card) {
      db.run(
        "UPDATE subscriptions SET card = ? WHERE workspace = ?",
        card === "works" ? "works" : "declines",
        ws,
      );
    },
    skip(ws, days, real) {
      db.run(
        "UPDATE subscriptions SET shift = shift + ? WHERE workspace = ?",
        days * DAY,
        ws,
      );
      return self.advance(ws, real);
    },
    payments: (ws) =>
      db.all(
        "SELECT * FROM payments WHERE workspace = ? ORDER BY at DESC, rowid DESC LIMIT 50",
        ws,
      ),
  };
  return self;
}
export const newId = randomUUID;
