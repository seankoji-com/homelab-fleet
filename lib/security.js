import { createRemoteJWKSet, jwtVerify } from "jose";
import { createPublicKey, verify } from "node:crypto";
import publisher from "./publisher.js";
export const issuer = "https://example.cloudflareaccess.com";
export const audience =
  "replace-with-access-audience";
const jwks = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer));
const key = publisher ? createPublicKey({ key: publisher, format: "jwk" }) : null;
export async function owner(headers, keys = jwks) {
  const token = headers["cf-access-jwt-assertion"];
  if (
    headers.host !== "relay.example.invalid" ||
    typeof token !== "string" ||
    token.length > 16384
  )
    return false;
  try {
    const { payload } = await jwtVerify(token, keys, {
      issuer,
      audience,
      algorithms: ["RS256"],
      requiredClaims: ["exp", "sub", "iat"],
    });
    return (
      payload.type === "app" && payload.email === "owner@example.invalid"
    );
  } catch {
    return false;
  }
}
export function signed(body, sig, publicKey = key) {
  if (
    !publicKey ||
    !body ||
    !Number.isSafeInteger(body.at) ||
    Math.abs(Date.now() - body.at) > 90000 ||
    typeof sig !== "string"
  )
    return false;
  const raw = Buffer.from(JSON.stringify(body));
  return (
    raw.length < 850000 &&
    verify(null, raw, publicKey, Buffer.from(sig, "base64url"))
  );
}
