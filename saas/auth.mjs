// Accounts, sessions, pairing codes and collector tokens. Only hashes of secrets are stored.
import {
  createHash,
  randomBytes,
  randomInt,
  randomUUID,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import { promisify } from "node:util";
const derive = promisify(scrypt),
  cost = { N: 32768, r: 8, p: 3, maxmem: 128 * 1024 * 1024 };
const DAY = 86400000;
export const digest = (s) => createHash("sha256").update(s).digest("base64url");
export const token = () => randomBytes(32).toString("base64url");
// No 0/O, 1/I/L or U, so a code can be read from one screen and typed on another.
const alphabet = "23456789ABCDEFGHJKMNPQRSTVWXYZ";
const code = (groups) =>
  Array.from({ length: groups }, () =>
    Array.from({ length: 4 }, () => alphabet[randomInt(alphabet.length)]).join(
      "",
    ),
  ).join("-");
export const tidy = (s) =>
  String(s)
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, "");

async function hash(password) {
  const salt = randomBytes(16),
    key = await derive(password.normalize("NFKC"), salt, 32, cost);
  return salt.toString("base64url") + "." + key.toString("base64url");
}
async function matches(password, stored) {
  const [salt, key] = stored.split(".").map((x) => Buffer.from(x, "base64url"));
  return timingSafeEqual(
    await derive(password.normalize("NFKC"), salt, 32, cost),
    key,
  );
}
const decoy = await hash(token());

export function auth(db) {
  const self = {
    check(email, password) {
      if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
        return "Enter a full email address.";
      return self.checkPassword(password);
    },
    checkPassword(password) {
      if (password.length < 12)
        return "Use at least 12 characters for the password.";
      if (password.length > 200)
        return "Use at most 200 characters for the password.";
      return "";
    },
    async signUp({ email, password, name }, now, begin) {
      const recovery = code(6),
        secrets = await Promise.all([hash(password), hash(tidy(recovery))]);
      return db.tx(() => {
        if (db.get("SELECT 1 FROM users WHERE email = ?", email)) return null;
        const ws = randomUUID(),
          user = randomUUID();
        db.run(
          "INSERT INTO workspaces (id, name, created) VALUES (?,?,?)",
          ws,
          name,
          now,
        );
        db.run(
          "INSERT INTO users (id, workspace, email, password, recovery, created) VALUES (?,?,?,?,?,?)",
          user,
          ws,
          email,
          ...secrets,
          now,
        );
        begin(ws);
        return { user, recovery };
      });
    },
    async signIn(email, password) {
      const u = db.get("SELECT * FROM users WHERE email = ?", email);
      // Unknown accounts cost the same time as known ones.
      return (await matches(password, u?.password || decoy)) && u ? u.id : null;
    },
    async confirm(user, password) {
      return matches(
        password,
        db.get("SELECT password FROM users WHERE id = ?", user).password,
      );
    },
    async recover(email, recovery, password) {
      const u = db.get("SELECT * FROM users WHERE email = ?", email);
      if (!(await matches(tidy(recovery), u?.recovery || decoy)) || !u)
        return null;
      return { user: u.id, recovery: await self.reset(u.id, password) };
    },
    // Changing the password signs out every other browser and replaces the recovery code.
    async reset(user, password) {
      const recovery = code(6),
        secrets = await Promise.all([hash(password), hash(tidy(recovery))]);
      db.tx(() => {
        db.run(
          "UPDATE users SET password = ?, recovery = ?, saved = NULL WHERE id = ?",
          ...secrets,
          user,
        );
        db.run("DELETE FROM sessions WHERE user = ?", user);
        db.run("DELETE FROM mail_codes WHERE user = ?", user);
      });
      return recovery;
    },
    // A new code for someone already signed in. The old one stops working at once.
    async renew(user) {
      const recovery = code(6);
      db.run(
        "UPDATE users SET recovery = ?, saved = NULL WHERE id = ?",
        await hash(tidy(recovery)),
        user,
      );
      return recovery;
    },
    // Recovery by email, for people who choose it. The address counts for nothing until its owner, signed in to
    // this account, types the code sent to it. A link in the message would let a mistyped address claim the account.
    async offerMailbox(user, address, now) {
      const value = code(2);
      db.run(
        "INSERT OR REPLACE INTO mail_codes (user, kind, hash, address, expires) VALUES (?,'prove',?,?,?)",
        user,
        digest(user + tidy(value)),
        address,
        now + 15 * 60000,
      );
      return value;
    },
    // The code never left, so there is nothing to wait for.
    dropOffer: (user) =>
      db.run("DELETE FROM mail_codes WHERE user = ? AND kind = 'prove'", user),
    pending: (user, now) =>
      db.get(
        "SELECT address FROM mail_codes WHERE user = ? AND kind = 'prove' AND expires > ? AND tries < 5",
        user,
        now,
      )?.address,
    proveMailbox(user, value, now) {
      return db.tx(() => {
        // Counting the try before looking at it keeps five guesses at five, even side by side.
        const row = db.get(
          "UPDATE mail_codes SET tries = tries + 1 WHERE user = ? AND kind = 'prove' AND expires > ? AND tries < 5 RETURNING *",
          user,
          now,
        );
        if (!row || row.hash !== digest(user + tidy(value))) return null;
        const old = db.get("SELECT mailbox FROM users WHERE id = ?", user);
        db.run("DELETE FROM mail_codes WHERE user = ?", user);
        db.run(
          "UPDATE users SET mailbox = ?, proven = ? WHERE id = ?",
          row.address,
          now,
          user,
        );
        return { address: row.address, old: old.mailbox };
      });
    },
    forgetMailbox(user) {
      return db.tx(() => {
        const old = db.get("SELECT mailbox FROM users WHERE id = ?", user);
        db.run("DELETE FROM mail_codes WHERE user = ?", user);
        db.run(
          "UPDATE users SET mailbox = NULL, proven = NULL WHERE id = ?",
          user,
        );
        return old.mailbox;
      });
    },
    // A new link replaces the last one. Only a proven address ever gets one.
    resetLink(email, now) {
      const u = db.get(
        "SELECT id, email, mailbox FROM users WHERE email = ? AND mailbox IS NOT NULL AND proven IS NOT NULL",
        email,
      );
      if (!u) return null;
      const value = token();
      db.run(
        "INSERT OR REPLACE INTO mail_codes (user, kind, hash, address, expires) VALUES (?,'reset',?,?,?)",
        u.id,
        digest(value),
        u.mailbox,
        now + 30 * 60000,
      );
      return { email: u.email, address: u.mailbox, token: value };
    },
    resetUser: (value, now) =>
      db.get(
        `SELECT u.id, u.email, u.mailbox FROM mail_codes m JOIN users u ON u.id = m.user
         WHERE m.hash = ? AND m.kind = 'reset' AND m.expires > ? AND m.address = u.mailbox`,
        digest(String(value)),
        now,
      ),
    // Deleting the row claims the link, so two tabs cannot both use it.
    async useReset(value, password, now) {
      const u = self.resetUser(value, now);
      if (
        !u ||
        !db.run("DELETE FROM mail_codes WHERE hash = ?", digest(String(value)))
          .changes
      )
        return null;
      return { ...u, recovery: await self.reset(u.id, password) };
    },
    saved: (user, now) =>
      db.run("UPDATE users SET saved = ? WHERE id = ?", now, user),
    open(user, now) {
      const id = token();
      db.run(
        "INSERT INTO sessions (hash, user, csrf, created, expires) VALUES (?,?,?,?,?)",
        digest(id),
        user,
        token(),
        now,
        now + 30 * DAY,
      );
      return id;
    },
    session(id, now) {
      if (!id) return null;
      return (
        db.get(
          `SELECT s.hash, s.csrf, u.id AS user, u.email, u.saved, u.mailbox, w.id AS workspace, w.name FROM sessions s
           JOIN users u ON u.id = s.user JOIN workspaces w ON w.id = u.workspace WHERE s.hash = ? AND s.expires > ?`,
          digest(id),
          now,
        ) || null
      );
    },
    close: (hash) => db.run("DELETE FROM sessions WHERE hash = ?", hash),

    pairCode(ws, now) {
      const value = code(4);
      db.tx(() => {
        db.run(
          "DELETE FROM pair_codes WHERE workspace = ? OR expires < ?",
          ws,
          now,
        );
        db.run(
          "INSERT INTO pair_codes (hash, workspace, created, expires) VALUES (?,?,?,?)",
          digest(tidy(value)),
          ws,
          now,
          now + 15 * 60000,
        );
      });
      return value;
    },
    // Single use: the UPDATE claims the code, so two machines racing cannot both pair.
    pair(value, { source, machine }, now) {
      return db.tx(() => {
        const hash = digest(tidy(value));
        const claimed = db.run(
          "UPDATE pair_codes SET used = ? WHERE hash = ? AND used IS NULL AND expires > ?",
          now,
          hash,
          now,
        );
        if (!claimed.changes) return null;
        const ws = db.get(
            "SELECT workspace FROM pair_codes WHERE hash = ?",
            hash,
          ).workspace,
          id = randomUUID(),
          value2 = token();
        // Pairing a second machine for the same GitHub owner replaces the first.
        db.run(
          "UPDATE collectors SET revoked = ? WHERE workspace = ? AND source = ? AND revoked IS NULL",
          now,
          ws,
          source,
        );
        db.run(
          "INSERT INTO collectors (id, workspace, source, machine, token, created, contact) VALUES (?,?,?,?,?,?,?)",
          id,
          ws,
          source,
          machine,
          digest(value2),
          now,
          now,
        );
        return { id, token: value2, workspace: ws };
      });
    },
    collector: (value) =>
      db.get("SELECT * FROM collectors WHERE token = ?", digest(value)),
    revoke: (ws, id, now) =>
      db.run(
        "UPDATE collectors SET revoked = ? WHERE workspace = ? AND id = ? AND revoked IS NULL",
        now,
        ws,
        id,
      ).changes > 0,
  };
  return self;
}

// Small in-memory limiter. A restart clears it, which is acceptable for slowing guesses against scrypt.
export function limiter() {
  const hits = new Map();
  return (key, max, window, now) => {
    if (hits.size > 10000)
      for (const [k, v] of hits) if (v.at(-1) < now - 3600000) hits.delete(k);
    const list = (hits.get(key) || []).filter((t) => t > now - window);
    if (list.length >= max) return false;
    list.push(now);
    hits.set(key, list);
    return true;
  };
}
