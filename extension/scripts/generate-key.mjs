// Generates the private signing key for a fixed Chrome extension ID and prints
// the matching base64 public key to paste into src/manifest.json as "key".
// The private key (key.pem) is gitignored — never commit it.
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});

writeFileSync(
  resolve(root, "key.pem"),
  privateKey.export({ type: "pkcs8", format: "pem" }),
  { mode: 0o600 },
);

const publicKeyBase64 = publicKey
  .export({ type: "spki", format: "der" })
  .toString("base64");

console.log(publicKeyBase64);
