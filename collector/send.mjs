import { readFileSync } from "node:fs";
import { sign } from "node:crypto";
export async function send(data) {
  const body = JSON.stringify({ ...data, at: Date.now() });
  const signature = sign(
    null,
    Buffer.from(body),
    readFileSync(".state/publisher.pem"),
  ).toString("base64url");
  const response = await fetch("https://relay-origin.example.invalid/api/relay", {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(18000),
    headers: {
      "Content-Type": "application/json",
      "X-Relay-Signature": signature,
    },
    body,
  });
  if (response.status !== 204)
    throw new Error("Snapshot write " + response.status);
}
