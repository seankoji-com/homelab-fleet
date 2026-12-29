// Quiet hours, in the household's own time zone. A period belongs to the day it starts on,
// so "Friday, 23:00 to 07:00" ends on Saturday morning.
const MINUTE = 60000;
export const quietDefaults = {
  on: false,
  from: "23:00",
  to: "07:00",
  zone: "",
  days: [0, 1, 2, 3, 4, 5, 6],
  // sleep: machines may be off. all: also hold every message until the period ends.
  hold: "sleep",
};
const formats = new Map();
function local(t, zone) {
  if (!formats.has(zone))
    formats.set(
      zone,
      new Intl.DateTimeFormat("en-US", {
        timeZone: zone || "UTC",
        weekday: "short",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }),
    );
  const p = Object.fromEntries(
    formats
      .get(zone)
      .formatToParts(t)
      .map((x) => [x.type, x.value]),
  );
  return {
    day: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday),
    min: Number(p.hour) * 60 + Number(p.minute),
  };
}
export const minutes = (s) => {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(s || "");
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
export const zoned = (zone) => {
  try {
    return !!new Intl.DateTimeFormat("en", { timeZone: zone });
  } catch {
    return false;
  }
};

// When the quiet period covering this moment ends, or null outside one.
export function quietUntil(q, t) {
  if (!q?.on) return null;
  const from = minutes(q.from),
    to = minutes(q.to),
    { day, min } = local(t, q.zone),
    since = (min - from + 1440) % 1440,
    long = (to - from + 1440) % 1440;
  if (since >= long) return null;
  if (!q.days.includes(since > min ? (day + 6) % 7 : day)) return null;
  // A clock change overnight must not move the end, so check it against the wall clock.
  const plain = Math.floor(t / MINUTE) * MINUTE + (long - since) * MINUTE,
    off = ((local(plain, q.zone).min - to + 2160) % 1440) - 720,
    end = plain - off * MINUTE;
  return local(end, q.zone).min === to ? end : plain;
}
// True during quiet hours and for `delay` afterwards, so a machine gets its usual time to wake.
export const resting = (q, t, delay = 0) =>
  quietUntil(q, t) != null || quietUntil(q, t - delay) != null;

// The most recent Monday at 08:00 there, and its date.
export function monday(zone, t) {
  const { day, min } = local(t, zone),
    since = (((day + 6) % 7) * 1440 + min - 480 + 10080) % 10080,
    at = Math.floor(t / MINUTE) * MINUTE - since * MINUTE;
  return {
    at,
    date: new Intl.DateTimeFormat("en-CA", { timeZone: zone || "UTC" }).format(
      at,
    ),
  };
}
