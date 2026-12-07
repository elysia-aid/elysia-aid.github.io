import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { MexcSigner } from "../src/signer.js";
import { buildQuery } from "../src/query.js";
import { VECTORS } from "./vectors.js";


for (const v of VECTORS) {
  test(`vector: ${v.name} — buildQuery matches legacy query`, () => {
    assert.equal(buildQuery(v.params, { timestamp: v.timestamp, recvWindow: v.recvWindow }), v.query);
  });

  test(`vector: ${v.name} — MexcSigner (WebCrypto) == legacy signQuery hex == node:crypto`, async () => {
    const signer = await MexcSigner.fromSecret(v.secret);
    const hex = await signer.sign(v.query);
    assert.equal(hex, v.hex);
    assert.equal(createHmac("sha256", v.secret).update(v.query).digest("hex"), v.hex);
  });
}

test("MexcSigner.fromKey: same signature from a stored non-extractable key; refuses extractable or wrong keys", async () => {
  const enc = new TextEncoder();
  const v = VECTORS[0]!;
  const subtle = globalThis.crypto.subtle;
  const key = await subtle.importKey("raw", enc.encode(v.secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  assert.equal(await MexcSigner.fromKey(key).sign(v.query), v.hex);
  const extractable = await subtle.importKey("raw", enc.encode(v.secret), { name: "HMAC", hash: "SHA-256" }, true, ["sign"]);
  assert.throws(() => MexcSigner.fromKey(extractable), /non-extractable/);
  const sha512 = await subtle.importKey("raw", enc.encode(v.secret), { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
  assert.throws(() => MexcSigner.fromKey(sha512), /HMAC-SHA256/);
  const aes = await subtle.importKey("raw", new Uint8Array(32), "AES-GCM", false, ["encrypt"]);
  assert.throws(() => MexcSigner.fromKey(aes), /HMAC-SHA256/);
});

test("MexcSigner: rejects empty secret, does not serialize key material", async () => {
  await assert.rejects(() => MexcSigner.fromSecret(""), /empty secret/);
  const signer = await MexcSigner.fromSecret("dummy-secret-not-a-real-key");
  assert.equal(JSON.stringify(signer), '{"exchange":"mexc"}');
});
