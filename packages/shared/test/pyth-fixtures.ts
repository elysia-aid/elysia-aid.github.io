import { secp256k1 } from "@noble/curves/secp256k1";
import {
  buildPythMerkleTree,
  encodePythAccumulatorUpdate,
  encodePythMerkleRootPayload,
  encodePythPriceFeedMessage,
  encodePythVaa,
  encodePythVaaBody,
  pythSignerAddress,
  pythVaaDigest,
  type PythPriceFeedMessage,
  type PythTrust,
  type PythVaaSignature,
} from "../src/pyth.js";

/**
 * 테스트 Pyth 서명자(가상, localnet 상당). 키는 테스트 실행 메모리에만 있고 출력하지 않는다.
 * 실제 Pyth 라우터·Wormhole 가디언 키가 아니다.
 */
export const TEST_EMITTER_CHAIN = 26;
export const TEST_EMITTER = "e1".repeat(32);
export const BTC_FEED = "11".repeat(32);
export const ETH_FEED = "22".repeat(32);
/** 2026-12-06T00:00:00Z */
export const T0 = 1796515200;

export interface TestPythSigners {
  trust: PythTrust;
  /** 서명자 세트 번호 */
  index: number;
  sign(body: Uint8Array, signers?: readonly number[]): PythVaaSignature[];
}

export function createTestPythSigners(n = 5, threshold = 3, index = 0): TestPythSigners {
  const keys = Array.from({ length: n }, () => secp256k1.utils.randomPrivateKey());
  const addresses = keys.map((k) => pythSignerAddress(secp256k1.getPublicKey(k, false)));
  return {
    index,
    trust: { signerSets: [{ index, addresses, threshold }], dataSources: [{ chain: TEST_EMITTER_CHAIN, emitter: TEST_EMITTER }] },
    sign(body, signers = keys.map((_, i) => i)) {
      const digest = pythVaaDigest(body);
      return signers.map((i) => {
        const s = secp256k1.sign(digest, keys[i]!);
        return { index: i, rs: s.toCompactRawBytes(), v: s.recovery! };
      });
    },
  };
}

export function priceMessage(over: Partial<PythPriceFeedMessage> = {}): PythPriceFeedMessage {
  return {
    feedId: BTC_FEED,
    price: 10_000_000_000_000n, // 100000 × 10^8
    conf: 2_000_000_000n, // 20 (0.02%)
    exponent: -8,
    publishTime: BigInt(T0),
    prevPublishTime: BigInt(T0 - 1),
    emaPrice: 10_000_000_000_000n,
    emaConf: 2_000_000_000n,
    ...over,
  };
}

export interface BuildOptions {
  messages?: PythPriceFeedMessage[];
  rawMessages?: Uint8Array[];
  signers?: readonly number[];
  signerSetIndex?: number;
  emitterChain?: number;
  emitter?: string;
  slot?: bigint;
  /** 서명한 뒤 본문을 바꾼다(위조 시험) */
  tamperBody?: (body: Uint8Array) => Uint8Array;
  /** 증명을 바꾼다 */
  tamperProof?: (proofs: Uint8Array[][]) => Uint8Array[][];
  /** 서명 목록을 바꾼다 */
  tamperSigs?: (sigs: PythVaaSignature[]) => PythVaaSignature[];
}

export function buildUpdate(s: TestPythSigners, o: BuildOptions = {}): Uint8Array {
  const msgs = o.rawMessages ?? (o.messages ?? [priceMessage()]).map(encodePythPriceFeedMessage);
  const tree = buildPythMerkleTree(msgs);
  const payload = encodePythMerkleRootPayload({ slot: o.slot ?? 123n, ringSize: 10_000, root: tree.root });
  const body = encodePythVaaBody({
    timestamp: T0,
    nonce: 0,
    emitterChain: o.emitterChain ?? TEST_EMITTER_CHAIN,
    emitterAddress: o.emitter ?? TEST_EMITTER,
    sequence: 1n,
    consistencyLevel: 1,
    payload,
  });
  let sigs = s.sign(body, o.signers);
  if (o.tamperSigs) sigs = o.tamperSigs(sigs);
  const signedBody = o.tamperBody ? o.tamperBody(body) : body;
  const vaa = encodePythVaa(o.signerSetIndex ?? s.index, sigs, signedBody);
  const proofs = o.tamperProof ? o.tamperProof(tree.proofs) : tree.proofs;
  return encodePythAccumulatorUpdate(
    vaa,
    msgs.map((m, i) => ({ message: m, proof: proofs[i]! })),
  );
}
