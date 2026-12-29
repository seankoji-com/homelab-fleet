import { readFileSync } from "node:fs";
import { getCache } from "@vercel/functions";
import { owner, signed } from "../lib/security.js";
const key = "relay-v1";
export default async function relay(req, res) {
  res.setHeader("Cache-Control", "private, no-store, max-age=0");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  );
  const deny = () => res.status(403).end();
  if (req.method === "POST") {
    if (!signed(req.body, req.headers["x-relay-signature"])) return deny();
    const cache = getCache();
    const previous = await cache.get(key);
    if (req.body.confirm) {
      const ok =
        previous?.observed === req.body.confirm &&
        ["live", "replay", "hardware"].every((n) =>
          readFileSync(process.cwd() + "/lib/" + n + ".html", "utf8").includes(
            "<script>",
          ),
        );
      return res.status(ok ? 204 : 503).end();
    }
    if (previous?.at >= req.body.at) return res.status(409).end();
    await cache.set(key, req.body, { ttl: 3600 });
    const saved = await cache.get(key);
    return res.status(saved?.at === req.body.at ? 204 : 503).end();
  }
  if (req.method !== "GET" || !(await owner(req.headers))) return deny();
  const page = req.query.page;
  if (page === "fleet" || req.url.split("?")[0] === "/fleet")
    return res.json((await getCache().get(key)) || { at: null });
  const replay = page === "replay" || req.url.split("?")[0] === "/replay";
  const html = readFileSync(
    process.cwd() + (replay ? "/lib/replay.html" : "/lib/live.html"),
    "utf8",
  );
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  return res.end(
    html
      .replace(
        "<!-- config -->",
        () => '<script>window.RELAY = { org: "example-org" };</script>',
      )
      .replace("<!-- hardware -->", () =>
        readFileSync(process.cwd() + "/lib/hardware.html", "utf8"),
      ),
  );
}
