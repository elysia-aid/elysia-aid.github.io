import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkPythPriceBounds,
  encodePythPriceFeedMessage,
  parsePythAccumulatorUpdate,
  parsePythMerkleRoot,
  parsePythPriceFeedMessage,
  parsePythVaa,
  pythHexToBytes,
  pythScaledToDecimal,
  pythTrustProblems,
  pythVaaDigest,
  recoverPythSigner,
  verifyPythMerkleProof,
  verifyPythPriceUpdate,
  wormholeQuorum,
  type PythTrust,
} from "../src/pyth.js";
import { ARB_POLICY } from "../src/arb-policy.js";
import { isOracleFeedRef, parsePythFeedRef, pythFeedRef } from "../src/oracle-feed.js";
import { ArbLeg } from "../src/arb-params.js";
import { normalParams } from "./arb-fixtures.js";
import { BTC_FEED, ETH_FEED, T0, TEST_EMITTER, buildUpdate, createTestPythSigners, priceMessage } from "./pyth-fixtures.js";

/**
 * Pyth 공개 소스의 고정 바이트(pyth-crosschain, pythnet/pythnet_sdk/src/wire.rs, test_accumulator_fixture).
 * 정적 시험 벡터일 뿐이고 어떤 엔드포인트도 부르지 않는다. 형식(PNAU·VAA·AUWV·Merkle·PriceFeedMessage) 파서와 Keccak160 Merkle 검증이
 * 실제 바이트와 맞는지 확인한다. 서명자 주소 세트는 이 빌드에 없으므로 서명 대조 대신 "서명자 복원이 되고 서로 다르다"까지만 본다.
 */
const WIRE_RS_FIXTURE =
  "504e41550100000003b801000000040d0039e043cb20b7fa5bc764e470b91e7f5f21658cdb76d27d83a592bcee4e756c9c43522b152b2a40c7f05d165d67e4916ad62386ba902d7e88753ca1168873d2600102dd5fcf0c759235eb74f188b5631e6e090e66620d764db504c8ca7cfd3740a668345f71052f48f5604badb6dfd0a5a3ece87e70fad9cb29919683d32e811d0deb010392ec1f1d4e0dcdc8acc8bef450e14b93daf133018bf3789bb1baedd008e1e6bc53f9cb0d83544da4ddff2ed1bd8c7b3dfb6e96ea40f9fb6d9c6c881caf40ed7901040801d6dcbc18f7706370cc511328777f7b61688368c299fdd4abe38860572281461b54cc6b124b8bdaeed12637b4832e46eede678b3dc835eae1149a9ff04ef000067db45bbd2584875d8989563debaf5146382764fee5b872f02e2facd637e68e274403499bfd5891fdc55e0277577bda68693e3c714e2c735f4fb2023dd5c5f19900087a494a169ede6ab8b67a639a2eefeabdbaa43f36319961ae5f683244a4913dfc03959824f8213ea8a9fb47b59d47524c8ba9e853fb3198f0c3302bf60075dde3010aa1c9e7fb618fc05077f9efc29d35e19c01ea4d18816440c8a2d3c1aad1b70bec3a10d35cc23931920e4b7adcfd698ab7a892cc9de1cd9ac11d7af120b92fbd78010b32548b109e22f5b9c8efdd896c5d31094d526b0f083b76022587f55211557e0323f02959b0f03370a6a76aca522aceef623b5767dbfa38a4135c5815687043d0010ca0aaf29729f468deda49cb972d1205f4c87c2b0ea46ca2b3c93f70698ff4d70469a188c3c6a0bc884c1b60d3d3d0e849e0adbfa849442e44a20042851bb52c75000dcf7faa0c86813ebe002e41956d8f5b809f61e2a4bc6a6633f482b51ee0d32ae62bc2330155ef00abcfeea44527be8312da5d50a8b7235f4edf15f796d5518ec3010fcf77947c5119fac256ae85c209672f158563d312a6bb74b613aaa94bab9846c9528f8f13f8621024e3d12b93538856c06d16512095a47ae26e63954446ac68330110bbb705d5357a1d78b26446a5de6501da28e7c19fb43ef9f56d43f341c72c362e577c61cdbe8d83fc38fd31874e86ebc9d6f1dee1fbba87ac49aa8c55bf4d95660011785631988bc90b35d3c45229030b46c1ac5181637102e5c2a46cdb25be0f5fa5267ccb390ee44235c91aaf1a0e5f442167a0f710c4d9830c48ae8c9558ae96550167edb5da00000000001ae101faedac5851e32b9b23b5f9411a8c2bac4aae3ed4dd7b811dd1a72ea4aa71000000000759b33f014155575600000000000c66fad50000271030c91600a5e258569a690c96d59f013978c7897601005500879551021853eec7a7dc827578e8e69da7e4fa8148339aa0d3d5296405be4b1a00000000393d2ba80000000000a82f9afffffff80000000067edb5da0000000067edb5da000000003cf06b08000000000024b7510cf5d9c5eb9e3032d750d0b65dedd7527449e4187c6ea25cb08d65341198760d09b01db92364e60efa1758472f0130bc041ad1f711e373a6ffa23d69abff34d6b927acd5e1617cac4fba36bfc75da71daf9cd01698dfb623063e58bb20ff0c9d1752460efb4c6f961e46a35bf9540e01e6e46cd2090072d4702124d804626184e94101a115dbec3aeaf2dfa3156eb709e8787574ef406356389da2f3b5874d0bd02092f94a8ede60d38cb26904cf10bd74511a706062466dc91ad4608249999aafde5222b68cc38ebc1f80eb83916a29a95284a5680579734f02f962129aa35778e71b1fe834141cafa3a2dca40f25fed9";

/** 실패 메시지용(bigint 포함) */
const show = (x: unknown) => JSON.stringify(x, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));

const LIMITS ={ maxAgeSec: ARB_POLICY.oracleMaxAgeSec, maxConfidenceBps: ARB_POLICY.oracleMaxConfidenceBps };

test("공개 고정 바이트(wire.rs): PNAU·VAA·AUWV·PriceFeedMessage를 읽고 Merkle 증명이 서명된 루트와 맞는다", () => {
  const upd = parsePythAccumulatorUpdate(pythHexToBytes(WIRE_RS_FIXTURE));
  assert.equal(upd.majorVersion, 1);
  assert.equal(upd.minorVersion, 0);
  assert.equal(upd.vaa.length, 952);
  const vaa = parsePythVaa(upd.vaa);
  assert.equal(vaa.signerSetIndex, 4);
  assert.equal(vaa.signatures.length, 13);
  assert.equal(vaa.signatures.length, wormholeQuorum(19));
  const root = parsePythMerkleRoot(vaa.payload);
  assert.equal(root.root.length, 20);
  assert.ok(upd.updates.length >= 1);
  for (const u of upd.updates) {
    assert.ok(verifyPythMerkleProof(u.message, u.proof, root.root), "merkle proof against the signed root");
    const m = parsePythPriceFeedMessage(u.message);
    assert.equal(m.feedId.length, 64);
    assert.ok(m.price > 0n);
  }
  // 서명: 13개 모두 복원되고 서로 다른 서명자다(가디언 세트 4 주소는 이 빌드에 없어 대조하지 않는다)
  const digest = pythVaaDigest(vaa.body);
  const signers = vaa.signatures.map((s) => recoverPythSigner(digest, s));
  assert.ok(signers.every((a) => a !== null && /^[0-9a-f]{40}$/.test(a)));
  assert.equal(new Set(signers).size, 13);
  // 같은 바이트로 신뢰 설정을 만들면 검증을 통과한다(서명 대조 경로가 실제 바이트에서 돈다)
  const first = parsePythPriceFeedMessage(upd.updates[0]!.message);
  const addresses = Array.from({ length: 19 }, (_, i) => {
    const k = vaa.signatures.findIndex((s) => s.index === i);
    return k >= 0 ? signers[k]! : (i + 1).toString(16).padStart(40, "f");
  });
  const trust: PythTrust = { signerSets: [{ index: 4, addresses, threshold: 13 }], dataSources: [{ chain: vaa.emitterChain, emitter: vaa.emitterAddress }] };
  const r = verifyPythPriceUpdate(pythHexToBytes(WIRE_RS_FIXTURE), trust, first.feedId);
  assert.ok(r.ok, show(r));
  // 서명자 하나만 바꿔 끼우면 거부
  const wrong = [...addresses];
  wrong[vaa.signatures[0]!.index] = "ab".repeat(20);
  const r2 = verifyPythPriceUpdate(pythHexToBytes(WIRE_RS_FIXTURE), { ...trust, signerSets: [{ index: 4, addresses: wrong, threshold: 13 }] }, first.feedId);
  assert.equal(r2.ok, false);
  assert.equal(!r2.ok && r2.code, "signature");
});

test("테스트 서명자 3/5: 통과하면 피드 참조·10진 가격·시각을 돌려준다", () => {
  const s = createTestPythSigners();
  const r = verifyPythPriceUpdate(buildUpdate(s, { signers: [0, 2, 4] }), s.trust, BTC_FEED);
  assert.ok(r.ok, show(r));
  assert.equal(r.value.feed_id, `pyth:${BTC_FEED}`);
  assert.equal(r.value.price, "100000");
  assert.equal(r.value.conf, "20");
  assert.equal(r.value.publish_time_s, T0);
  assert.equal(r.value.signatures, 3);
  // "pyth:<hex>" 형식으로 피드를 줘도 같다
  assert.ok(verifyPythPriceUpdate(buildUpdate(s), s.trust, `pyth:${BTC_FEED}`).ok);
});

test("기준 서명 수 미달·같은 서명자 두 번·순서 뒤바뀜·세트 밖 번호는 거부", () => {
  const s = createTestPythSigners();
  const quorum = verifyPythPriceUpdate(buildUpdate(s, { signers: [0, 1] }), s.trust, BTC_FEED);
  assert.equal(!quorum.ok && quorum.code, "quorum");
  const dup = verifyPythPriceUpdate(buildUpdate(s, { signers: [0, 1, 1] }), s.trust, BTC_FEED);
  assert.equal(!dup.ok && dup.code, "signature");
  const order = verifyPythPriceUpdate(buildUpdate(s, { signers: [2, 1, 0] }), s.trust, BTC_FEED);
  assert.equal(!order.ok && order.code, "signature");
  const outside = verifyPythPriceUpdate(
    buildUpdate(s, { tamperSigs: (sigs) => [...sigs.slice(0, 4), { ...sigs[4]!, index: 9 }] }),
    s.trust,
    BTC_FEED,
  );
  assert.equal(!outside.ok && outside.code, "signature");
});

test("서명 하나라도 틀리면 거부(남은 서명이 기준 수를 넘어도), v는 0·1만", () => {
  const s = createTestPythSigners();
  const flip = verifyPythPriceUpdate(
    buildUpdate(s, {
      tamperSigs: (sigs) => sigs.map((x, i) => (i === 4 ? { ...x, rs: Uint8Array.from(x.rs, (b, j) => (j === 10 ? b ^ 1 : b)) } : x)),
    }),
    s.trust,
    BTC_FEED,
  );
  assert.equal(!flip.ok && flip.code, "signature");
  const v = verifyPythPriceUpdate(buildUpdate(s, { tamperSigs: (sigs) => sigs.map((x) => ({ ...x, v: x.v + 27 })) }), s.trust, BTC_FEED);
  assert.equal(!v.ok && v.code, "signature");
});

test("다른 서명자 세트(밖의 키 5개)로 서명한 갱신은 거부", () => {
  const s = createTestPythSigners();
  const outsider = createTestPythSigners();
  const r = verifyPythPriceUpdate(buildUpdate(outsider), s.trust, BTC_FEED);
  assert.equal(!r.ok && r.code, "signature");
  const idx = verifyPythPriceUpdate(buildUpdate(s, { signerSetIndex: 7 }), s.trust, BTC_FEED);
  assert.equal(!idx.ok && idx.code, "unknown_signer_set");
});

test("서명 뒤 본문(가격 루트·보낸 쪽) 변조, 등록 안 된 보낸 쪽은 거부", () => {
  const s = createTestPythSigners();
  const body = verifyPythPriceUpdate(
    buildUpdate(s, { tamperBody: (b) => Uint8Array.from(b, (x, i) => (i === b.length - 1 ? x ^ 1 : x)) }),
    s.trust,
    BTC_FEED,
  );
  assert.equal(!body.ok && body.code, "signature");
  const em = verifyPythPriceUpdate(buildUpdate(s, { emitter: "e2".repeat(32) }), s.trust, BTC_FEED);
  assert.equal(!em.ok && em.code, "data_source");
  const chain = verifyPythPriceUpdate(buildUpdate(s, { emitterChain: 1 }), s.trust, BTC_FEED);
  assert.equal(!chain.ok && chain.code, "data_source");
});

test("Merkle: 여러 피드 중 원하는 피드를 고르고, 증명이 틀리거나 다른 메시지를 끼우면 거부", () => {
  const s = createTestPythSigners();
  const messages = [priceMessage(), priceMessage({ feedId: ETH_FEED, price: 400_000_000_000n, conf: 100_000_000n })];
  const eth = verifyPythPriceUpdate(buildUpdate(s, { messages }), s.trust, ETH_FEED);
  assert.ok(eth.ok, show(eth));
  assert.equal(eth.value.price, "4000");
  const badProof = verifyPythPriceUpdate(buildUpdate(s, { messages, tamperProof: (p) => [p[1]!, p[0]!] }), s.trust, BTC_FEED);
  assert.equal(!badProof.ok && badProof.code, "merkle_proof");
  // 서명된 트리에 없는 가격(가격만 바꾼 메시지)을 끼우면 증명이 맞지 않는다
  const upd = buildUpdate(s, { messages });
  const forged = Uint8Array.from(upd);
  const msg = encodePythPriceFeedMessage(messages[0]!);
  const at = findSub(forged, msg);
  assert.ok(at > 0);
  forged[at + 1 + 32 + 7] ^= 1; // price 마지막 바이트
  const r = verifyPythPriceUpdate(forged, s.trust, BTC_FEED);
  assert.equal(!r.ok && r.code, "merkle_proof");
  const missing = verifyPythPriceUpdate(upd, s.trust, "33".repeat(32));
  assert.equal(!missing.ok && missing.code, "feed_not_found");
  const dup = verifyPythPriceUpdate(buildUpdate(s, { messages: [priceMessage(), priceMessage({ price: 1n })] }), s.trust, BTC_FEED);
  assert.equal(!dup.ok && dup.code, "feed_duplicate");
});

test("가격 0·음수, 지수 범위 밖은 거부. 10진 변환", () => {
  const s = createTestPythSigners();
  for (const price of [0n, -5n]) {
    const r = verifyPythPriceUpdate(buildUpdate(s, { messages: [priceMessage({ price })] }), s.trust, BTC_FEED);
    assert.equal(!r.ok && r.code, "price_range");
  }
  const e = verifyPythPriceUpdate(buildUpdate(s, { messages: [priceMessage({ exponent: -19 })] }), s.trust, BTC_FEED);
  assert.equal(!e.ok && e.code, "price_range");
  assert.equal(pythScaledToDecimal(12345n, -2), "123.45");
  assert.equal(pythScaledToDecimal(12300n, -2), "123");
  assert.equal(pythScaledToDecimal(5n, -3), "0.005");
  assert.equal(pythScaledToDecimal(0n, -8), "0");
  assert.equal(pythScaledToDecimal(7n, 2), "700");
});

test("모양: 끝에 남는 바이트·잘린 입력·다른 major·다른 magic은 malformed, minor는 앞으로 호환", () => {
  const s = createTestPythSigners();
  const upd = buildUpdate(s);
  const extra = new Uint8Array(upd.length + 1);
  extra.set(upd);
  assert.equal((verifyPythPriceUpdate(extra, s.trust, BTC_FEED) as { code?: string }).code, "malformed");
  assert.equal((verifyPythPriceUpdate(upd.subarray(0, upd.length - 3), s.trust, BTC_FEED) as { code?: string }).code, "malformed");
  const major = Uint8Array.from(upd);
  major[4] = 2;
  assert.equal((verifyPythPriceUpdate(major, s.trust, BTC_FEED) as { code?: string }).code, "malformed");
  const magic = Uint8Array.from(upd);
  magic[0] = 0;
  assert.equal((verifyPythPriceUpdate(magic, s.trust, BTC_FEED) as { code?: string }).code, "malformed");
  const minor = Uint8Array.from(upd);
  minor[5] = 3;
  assert.ok(verifyPythPriceUpdate(minor, s.trust, BTC_FEED).ok);
  assert.equal((verifyPythPriceUpdate(upd, s.trust, "nothex") as { code?: string }).code, "malformed");
});

test("신뢰 설정: 단일 서명자·기준 1·과반 미만·중복 주소·빈 보낸 쪽은 쓰지 않는다(공통 결정 E)", () => {
  const a = (n: number) => Array.from({ length: n }, (_, i) => (i + 1).toString(16).padStart(40, "0"));
  const ds = [{ chain: 26, emitter: TEST_EMITTER }];
  assert.deepEqual(pythTrustProblems({ signerSets: [{ index: 0, addresses: a(5), threshold: 3 }], dataSources: ds }), []);
  assert.deepEqual(pythTrustProblems({ signerSets: [{ index: 4, addresses: a(19), threshold: 13 }], dataSources: ds }), []);
  assert.ok(pythTrustProblems({ signerSets: [{ index: 0, addresses: a(1), threshold: 1 }], dataSources: ds }).length);
  assert.ok(pythTrustProblems({ signerSets: [{ index: 0, addresses: a(5), threshold: 1 }], dataSources: ds }).length);
  assert.ok(pythTrustProblems({ signerSets: [{ index: 0, addresses: a(5), threshold: 2 }], dataSources: ds }).length, "2/5 is not a majority");
  assert.ok(pythTrustProblems({ signerSets: [{ index: 0, addresses: a(3), threshold: 4 }], dataSources: ds }).length);
  assert.ok(pythTrustProblems({ signerSets: [{ index: 0, addresses: [...a(2), a(1)[0]!], threshold: 2 }], dataSources: ds }).length);
  assert.ok(pythTrustProblems({ signerSets: [{ index: 0, addresses: a(5), threshold: 3 }], dataSources: [] }).length);
  assert.ok(pythTrustProblems({ signerSets: [], dataSources: ds }).length);
  // 단일 서명자 세트로는 서명이 맞아도 검증하지 않는다
  const one = createTestPythSigners(1, 1);
  const r = verifyPythPriceUpdate(buildUpdate(one), one.trust, BTC_FEED);
  assert.equal(!r.ok && r.code, "trust_config");
});

test("신선도 30초(앞뒤)·신뢰 구간 0.5%(정책 값)", () => {
  const s = createTestPythSigners();
  const v = verifyPythPriceUpdate(buildUpdate(s), s.trust, BTC_FEED);
  assert.ok(v.ok);
  assert.deepEqual(checkPythPriceBounds(v.value, T0 + 30, LIMITS), { ok: true });
  assert.equal((checkPythPriceBounds(v.value, T0 + 31, LIMITS) as { code?: string }).code, "stale");
  assert.deepEqual(checkPythPriceBounds(v.value, T0 - 30, LIMITS), { ok: true });
  assert.equal((checkPythPriceBounds(v.value, T0 - 31, LIMITS) as { code?: string }).code, "future");
  const edge = verifyPythPriceUpdate(buildUpdate(s, { messages: [priceMessage({ conf: 50_000_000_000n })] }), s.trust, BTC_FEED); // 500 = 0.5%
  assert.ok(edge.ok);
  assert.deepEqual(checkPythPriceBounds(edge.value, T0, LIMITS), { ok: true });
  const wide = verifyPythPriceUpdate(buildUpdate(s, { messages: [priceMessage({ conf: 50_000_000_001n })] }), s.trust, BTC_FEED);
  assert.ok(wide.ok);
  assert.equal((checkPythPriceBounds(wide.value, T0, LIMITS) as { code?: string }).code, "confidence");
});

test("피드 참조 형식(마켓↔피드 대응표)", () => {
  assert.equal(pythFeedRef(`0x${BTC_FEED}`), `pyth:${BTC_FEED}`);
  assert.equal(parsePythFeedRef(`pyth:${BTC_FEED}`), BTC_FEED);
  assert.equal(parsePythFeedRef(`pyth:${"AB".repeat(32)}`), null);
  assert.equal(parsePythFeedRef("test:BTC-USD"), null);
  assert.ok(isOracleFeedRef("test:BTC-USD"));
  assert.ok(isOracleFeedRef(`pyth:${ETH_FEED}`));
  assert.ok(!isOracleFeedRef("pyth:abc"));
  assert.ok(!isOracleFeedRef("BTC-USD"));
  assert.throws(() => pythFeedRef("xyz"));
});

test("위임장 oracle_feed_id도 같은 형식만 받는다: 형식이 틀린 pyth: 값·접두 없는 값은 위임장 단계에서 거부", () => {
  const leg = normalParams().legs[0];
  assert.ok(ArbLeg.safeParse({ ...leg, oracle_feed_id: `pyth:${"ab".repeat(32)}` }).success);
  assert.ok(ArbLeg.safeParse({ ...leg, oracle_feed_id: "test:BTC-USD" }).success);
  for (const bad of [`pyth:${"AB".repeat(32)}`, `pyth:0x${"ab".repeat(32)}`, `pyth:${"ab".repeat(31)}`, "BTC-USD", "pyth:", "test:"]) {
    assert.equal(ArbLeg.safeParse({ ...leg, oracle_feed_id: bad }).success, false, bad);
  }
});

test("증명이 맞지 않는 같은 피드 메시지를 끼워도 중복 거부를 유도하지 못한다(증명 맞는 메시지만 센다)", () => {
  const s = createTestPythSigners();
  const messages = [priceMessage(), priceMessage({ feedId: ETH_FEED })];
  // 둘째 메시지(ETH)를 같은 길이의 BTC 메시지(가격만 다름)로 바꾼다. 증명은 원래 ETH의 것이라 맞지 않는다
  const upd = buildUpdate(s, { messages });
  const forged = Uint8Array.from(upd);
  const eth = encodePythPriceFeedMessage(messages[1]!);
  const at = findSub(forged, eth);
  forged.set(encodePythPriceFeedMessage(priceMessage({ price: 1n })), at);
  const r = verifyPythPriceUpdate(forged, s.trust, BTC_FEED);
  assert.ok(r.ok, show(r));
  assert.equal(r.value.price, "100000");
});

function findSub(hay: Uint8Array, needle: Uint8Array): number {
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

test("실제 모드 Pyth Core 신뢰 설정(공식 거버넌스 제안 OP-PIP-132·133 주소, 세트 번호는 2026-12-14 Hermes 실측): 라우터 5곳 3/5, 서명자 세트 1, Pythnet 체인 26 출처 하나, 고정", async () => {
  const { PYTH_CORE_MAINNET_TRUST: t } = await import("../src/pyth.js");
  assert.deepEqual(pythTrustProblems(t), []);
  assert.equal(t.signerSets.length, 1);
  assert.equal(t.signerSets[0]!.index, 1);
  assert.equal(t.signerSets[0]!.threshold, 3);
  assert.deepEqual(
    [...t.signerSets[0]!.addresses],
    [
      "41534bb176e461a3fb30479400f210549ecce638",
      "6502987b62f21cab7eb5ccd8f0173084b60d5b41",
      "44a3e8f6a382412cf6bb90a3f8106e68977476c9",
      "d9d7d4529577864352c9a6539a48238fcd447052",
      "1663a5a822336ece48559b1dfb1e93a017a7dac3",
    ],
  );
  assert.deepEqual(t.dataSources, [{ chain: 26, emitter: "507974686e6574507974686e6574507974686e6574507974686e657450797468" }]);
  // emitter는 ASCII "PythnetPythnetPythnetPythnetPyth"
  assert.equal(Buffer.from(t.dataSources[0]!.emitter, "hex").toString("ascii"), "PythnetPythnetPythnetPythnetPyth");
  assert.ok(Object.isFrozen(t) && Object.isFrozen(t.signerSets) && Object.isFrozen(t.signerSets[0]!.addresses) && Object.isFrozen(t.dataSources));
  // 테스트 서명자로 만든 갱신(다른 서명자·다른 출처)은 이 설정으로 통과하지 않는다
  const s = createTestPythSigners(5, 3);
  // 같은 출처(체인 26·같은 emitter)·같은 세트 번호여도 서명자가 다르면 거부
  const upd = buildUpdate(s, { messages: [priceMessage()], emitterChain: 26, emitter: t.dataSources[0]!.emitter, signerSetIndex: t.signerSets[0]!.index });
  assert.equal((verifyPythPriceUpdate(upd, t, BTC_FEED) as { code?: string }).code, "signature");
});
