// Account email, written and sent by Nodemailer. Off unless the operator sets a mail server.
// Local mode and the tests write messages to a folder or an array instead, and never send them.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { createTransport } from "nodemailer";

// Content is always our own text, never a file or an address to fetch.
const safe = { disableFileAccess: true, disableUrlAccess: true };
const compose = createTransport(
  { streamTransport: true, buffer: true, newline: "unix" },
  {
    from: { name: "Relay", address: "relay@localhost.invalid" },
    ...safe,
  },
);
let n = 0;
// Only this account can read the folder, because the messages carry reset links.
export const folder = (dir) => async (to, message) => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, Date.now() + "-" + ++n + ".eml");
  writeFileSync(file, message, { mode: 0o600, flag: "wx" });
  console.log("Wrote a test email to " + file);
};

const loopback = (host) =>
  host === "localhost" ||
  host === "::1" ||
  (isIP(host) === 4 && /^127\./.test(host));
const address = /^[^\s@<>",;:()\\]+@[^\s@<>",;:()\\]+\.[^\s@<>",;:()\\]+$/;

// Reads the operator's mail settings. Half a configuration is an error, not a guess.
export function smtpSettings(env) {
  const set = Object.keys(env).filter(
    (k) => k.startsWith("RELAY_SMTP_") && env[k],
  );
  if (!env.RELAY_SMTP_HOST) {
    if (set.length || env.RELAY_MAIL_FROM)
      throw Error(
        "Set RELAY_SMTP_HOST as well, or remove the other mail settings.",
      );
    return null;
  }
  const host = env.RELAY_SMTP_HOST,
    security = env.RELAY_SMTP_SECURITY || "starttls",
    port = Number(env.RELAY_SMTP_PORT || (security === "tls" ? 465 : 587)),
    user = env.RELAY_SMTP_USER || "",
    pass = env.RELAY_SMTP_PASSWORD_FILE
      ? readFileSync(env.RELAY_SMTP_PASSWORD_FILE, "utf8").trim()
      : env.RELAY_SMTP_PASSWORD || "";
  if (!["starttls", "tls", "none"].includes(security))
    throw Error("RELAY_SMTP_SECURITY must be starttls, tls or none.");
  if (security === "none" && !loopback(host))
    throw Error(
      "RELAY_SMTP_SECURITY=none is only allowed for a mail server on this machine. Reset links must not cross a network unencrypted.",
    );
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw Error("RELAY_SMTP_PORT is not a port number.");
  if (!user !== !pass)
    throw Error("Set both RELAY_SMTP_USER and a password, or neither.");
  if (!address.test(env.RELAY_MAIL_FROM || ""))
    throw Error("Set RELAY_MAIL_FROM to the address Relay sends from.");
  return { host, port, security, user, pass, from: env.RELAY_MAIL_FROM };
}

// A real mail server. Encryption is required, so a server that stops offering it gets nothing.
export function smtp({ host, port, security, user, pass, from, ca }) {
  const transport = createTransport(
    {
      host,
      port,
      secure: security === "tls",
      requireTLS: security === "starttls",
      ignoreTLS: security === "none",
      ...(user && { auth: { user, pass } }),
      tls: { minVersion: "TLSv1.2", ...(ca && { ca }) },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 20000,
      ...safe,
    },
    { from: { name: "Relay", address: from }, ...safe },
  );
  let refused = 0;
  const guard = async (work) => {
    // A rejected password is not tried again straight away. Mail servers lock accounts for that.
    if (Date.now() - refused < 600000)
      throw Object.assign(Error("paused"), { code: "EAUTH" });
    try {
      return await work();
    } catch (e) {
      if (e.code === "EAUTH") refused = Date.now();
      throw e;
    }
  };
  return {
    send: (message) => guard(() => transport.sendMail(message)),
    check: () => guard(() => transport.verify()),
  };
}

// Mail server errors can quote addresses and message text, so only the kind of failure is ever logged.
export const reason = (e) =>
  [e.code || e.name, e.responseCode].filter(Boolean).join(" ");
// Worth another try: the connection failed or the server said "not now". Refusals are final.
const passing = (e) =>
  e.responseCode
    ? e.responseCode >= 400 && e.responseCode < 500 && e.code !== "EAUTH"
    : ["ECONNECTION", "ETIMEDOUT", "ESOCKET", "EDNS"].includes(e.code);

// `out` is either a function that receives finished messages, or a server from smtp().
export function mailer(out, pauses = [2000, 15000, 60000]) {
  if (!out) return null;
  const once = async (to, subject, lines) => {
    const message = {
      to: { name: "", address: to },
      subject,
      text: lines.join("\n\n") + "\n",
      // Stops holiday replies, and says that no person wrote this.
      headers: { "Auto-Submitted": "auto-generated" },
    };
    if (out.send) return out.send(message);
    const { message: raw } = await compose.sendMail(message);
    await out(to, raw.toString());
  };
  const send = async (list, ...args) => {
    for (let i = 0; ; i++)
      try {
        await once(...args);
        return true;
      } catch (e) {
        if (i < list.length && passing(e)) {
          await new Promise((ok) => setTimeout(ok, list[i]).unref());
          continue;
        }
        console.error("Email failed:", reason(e));
        return false;
      }
  };
  // Answers never wait for the mail, so their timing cannot show whether an account exists.
  const later = (...args) => setImmediate(() => send(pauses, ...args));
  return {
    // The person asking is signed in and waiting for the code, so this one does report whether it left.
    prove: (to, code, household) =>
      send([], to, "Your Relay code", [
        "Type this code in Relay, under Settings, Account, to use this address to recover " +
          household +
          ":",
        code,
        "It works for 15 minutes. If you did not ask for it, ignore this message. Nobody can use your address without the code.",
      ]),
    reset: ({ address, email, token }, base) =>
      later(address, "Set a new Relay password", [
        "Someone asked to set a new password for the Relay account " +
          email +
          ". If it was you, open this link within 30 minutes:",
        base + "/reset?token=" + token,
        "It works once. Setting a new password signs out every browser. If it was not you, ignore this message and nothing changes.",
      ]),
    changed: (address, email, what) =>
      later(address, "Your Relay account changed", [
        what + " for the Relay account " + email + ".",
        "If this was not you, sign in and change your password, or use your recovery code.",
      ]),
  };
}
