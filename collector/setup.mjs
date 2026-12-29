import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
mkdirSync(".state", { mode: 0o700, recursive: true });
writeFileSync(
  ".state/publisher.pem",
  privateKey.export({ type: "pkcs8", format: "pem" }),
  { mode: 0o600, flag: "wx" },
);
writeFileSync(
  ".state/publisher.json",
  JSON.stringify(publicKey.export({ format: "jwk" })) + "\n",
  { flag: "wx" },
);
