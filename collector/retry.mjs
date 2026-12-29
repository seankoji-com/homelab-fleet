export function failure(error, prior = {}, now = Date.now()) {
  const text =
    String(error.stderr || "") +
    "\n" +
    String(error.stdout || "").split(/\r?\n\r?\n/)[0];
  const status =
    error.status || Number(text.match(/HTTP(?:\/[0-9.]+)? (\d{3})/i)?.[1]);
  const attempts = Math.min(6, (prior?.attempts || 0) + 1);
  const retry = text.match(/^retry-after:\s*([^\r\n]+)/im)?.[1]?.trim();
  const reset = Number(text.match(/^x-ratelimit-reset:\s*(\d+)/im)?.[1]);
  if (
    status === 401 ||
    /\b401\b|invalid api key|invalid credential/i.test(text) ||
    /bad credentials|invalid_grant|oauth.*revoked|unauthorized/i.test(text)
  )
    return { blocked: true, reason: "authentication" };
  if (
    /spend cap|insufficient_quota|billing limit|quota exceeded|exceeded.*quota/i.test(
      text,
    )
  )
    return { blocked: true, reason: "quota" };
  const limited = status === 429 || /rate limit/i.test(text) || !!retry;
  const until = Math.max(
    now + Math.min(1800000, 75000 * 2 ** (attempts - 1)),
    retry
      ? Number.isFinite(+retry)
        ? now + 1000 * Number(retry)
        : Date.parse(retry) || 0
      : 0,
    limited && reset ? reset * 1000 : 0,
  );
  return {
    attempts,
    until,
    reason: limited
      ? "rate limit"
      : status === 403
        ? "permission"
        : "temporary failure",
  };
}
export function insightFailure(error, prior) {
  if (/\b403\b|forbidden/i.test(error.stderr || ""))
    return { blocked: true, reason: "permission" };
  return failure(error, prior);
}
export function paused(old, verified = false, now = Date.now()) {
  return old?.blocked ? !verified : (old?.until || 0) > now;
}
