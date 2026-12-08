// 봉인·묶음 형식 이름(이슈 #172 사용자 결정 2026-12-08 2: "fake-enclave" → "enclave")
import { test } from "node:test";
import assert from "node:assert/strict";
import { BUNDLE_FORMAT, SEAL_FORMAT, SEAL_HKDF_INFO, Sealed, SealedBundle, generateSealKeyPair, openSeal, sealForEnclave } from "../src/enclave-bundle.js";

const subtle = globalThis.crypto.subtle;
const BOOT = "0123456789abcdef0123456789abcdef";
const enc = new TextEncoder();
const hex = (b: ArrayBuffer | Uint8Array) => Buffer.from(b instanceof Uint8Array ? b : new Uint8Array(b)).toString("hex");

test("enclave 봉인 형식: 이름이 enclave이고 fake-enclave가 남아 있지 않다", () => {
  assert.equal(SEAL_FORMAT, "elysia-aid.enclave-seal");
  assert.equal(BUNDLE_FORMAT, "elysia-aid.enclave-bundle");
  assert.equal(SEAL_HKDF_INFO, "elysia-aid enclave seal v1");
  for (const s of [SEAL_FORMAT, BUNDLE_FORMAT, SEAL_HKDF_INFO]) assert.equal(s.includes("fake"), false);
});

test("enclave 봉인 형식: 새 이름으로 봉인하고 열며, 예전 이름의 봉인·묶음은 형식에서 거부한다", async () => {
  const { keyPair, publicJwk } = await generateSealKeyPair();
  const sealed = await sealForEnclave(publicJwk, BOOT, enc.encode("hello"));
  assert.equal(sealed.format, SEAL_FORMAT);
  assert.deepEqual(new TextDecoder().decode((await openSeal(sealed, BOOT, keyPair.privateKey))!), "hello");

  assert.equal(Sealed.safeParse({ ...sealed, format: "elysia-aid.fake-enclave-seal" }).success, false);
  const oldBundle = SealedBundle.safeParse({ format: "elysia-aid.fake-enclave-bundle" });
  assert.equal(oldBundle.success, false);
  assert.ok(oldBundle.error!.issues.some((i) => i.path[0] === "format"), "형식 이름에서 거부");
});

/** 금고 쪽 봉인을 HKDF info만 바꿔 손으로 만든다 */
async function sealWithInfo(publicJwk: JsonWebKey, info: string): Promise<Sealed> {
  const ECDH = { name: "ECDH", namedCurve: "P-256" } as const;
  const pub = await subtle.importKey("jwk", publicJwk, ECDH, false, []);
  const eph = (await subtle.generateKey(ECDH, true, ["deriveBits"])) as CryptoKeyPair;
  const shared = await subtle.deriveBits({ name: "ECDH", public: pub }, eph.privateKey, 256);
  const ikm = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  const key = await subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: Buffer.from(BOOT, "hex"), info: enc.encode(info) }, ikm, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(BOOT) }, key, enc.encode("hello"));
  const { x, y } = await subtle.exportKey("jwk", eph.publicKey);
  return Sealed.parse({ format: SEAL_FORMAT, version: 1, boot_id: BOOT, epk: { kty: "EC", crv: "P-256", x, y }, iv: hex(iv), ct: hex(ct) });
}

test("enclave 봉인 형식: HKDF info가 새 값이어야 열린다(예전 fake-enclave info로 만든 봉인은 열리지 않는다)", async () => {
  const { keyPair, publicJwk } = await generateSealKeyPair();
  const good = await sealWithInfo(publicJwk, SEAL_HKDF_INFO);
  assert.ok(await openSeal(good, BOOT, keyPair.privateKey), "손으로 만든 봉인이 새 info로는 열린다(도출 방식이 같음)");
  const old = await sealWithInfo(publicJwk, "elysia-aid fake-enclave seal v1");
  assert.equal(await openSeal(old, BOOT, keyPair.privateKey), null);
});
