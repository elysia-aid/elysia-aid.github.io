import { sha256 } from "@noble/hashes/sha256";
import { z } from "zod";
import { bytesToHex } from "./bytes.js";

/**
 * 금고가 봉인 전에 대조하는 enclave 허용 측정값 목록 형식(이슈 #155, 자동 실행 E3, 규칙 1 예외 1).
 *
 * - 목록 자체는 `packages/shared/enclave-allowlist.json`(정적 JSON, 공개본에 그대로 나감)이다. 이 폴더(`src/`)는 enclave 이미지에
 *   들어가 PCR로 측정되므로 목록 파일을 여기에 두지 않는다(목록을 고칠 때마다 PCR이 바뀌지 않게).
 *   금고는 `@elysia-aid/shared/enclave-allowlist.json`을 가져와 `parseEnclaveAllowlist`로 읽는다(E4).
 * - 항목은 **real 빌드만** 받는다. 공개 라벨 테스트 오라클을 쓰는 test 빌드(`packages/enclave/src/build-config.ts`)의 PCR은
 *   누구나 가격에 서명할 수 있으므로 형식에서 거부한다(E2 운영 리뷰).
 * - 디버그 모드 PCR(0으로만 된 값)은 형식에서 거부한다.
 * - 대조는 PCR0·PCR1·PCR2 세 값의 **정확한 일치**만이다(대소문자 바꾸기·앞뒤 공백 정리 같은 정규화를 하지 않는다).
 * - `version`은 목록이 바뀔 때마다 1씩 올린다. 금고는 승인 기록에 버전과 내용 요약값(`allowlistDigest`)을 함께 남기고,
 *   둘 중 하나라도 다르면 다시 승인을 요구한다(`allowlistChangedSince`). 버전을 올리지 않고 항목만 바꿔도 재승인이 걸린다.
 *   `changes`가 공개 변경 이력이다(버전마다 한 줄).
 *
 * 이 파일은 측정값을 대조할 뿐이다. 증명 문서의 서명·AWS Nitro 인증서 사슬 검증은 E4 몫이고, 그것 없이 이 대조만으로 봉인하면 안 된다.
 */

export const ENCLAVE_ALLOWLIST_FORMAT = "elysia-aid.enclave-allowlist";

const ZERO_PCR = "0".repeat(96);
/** SHA-384 hex 소문자 96자, 디버그 모드 값(0만) 거부 */
const AllowedPcr = z
  .string()
  .regex(/^[0-9a-f]{96}$/, "PCR must be 96 lowercase hex characters (SHA-384)")
  .refine((v) => v !== ZERO_PCR, "debug-mode PCR (all zero) is never allowed");

/**
 * 개발 인스턴스에서 측정한 **real이 아닌 빌드**의 PCR0(이미지 해시) 거부 목록(이슈 #156, E3 운영 리뷰 조건 1).
 * `build: "real"`은 사람이 적는 값이라 형식만으로는 시험용 빌드를 막지 못한다. 그래서 측정한 시험용 빌드의 PCR0을 여기에 고정해
 * 목록 형식에서 거부한다. PCR1(커널)·PCR2(앱)는 빌드끼리 같을 수 있어 PCR0으로만 막는다.
 * 새 시험용 빌드를 측정하면 여기에 더한다(빼지 않는다). 이 파일은 enclave 이미지에 들어가므로 바꾸면 PCR이 바뀐다.
 */
export const KNOWN_NON_REAL_PCR0: readonly { pcr0: string; note: string }[] = Object.freeze([
  { pcr0: "5023b8bd23b9c989fde3c76afd183e72775f4eb6aab66043def407d3697a38aa9cd89ec3f68d4438244fe48d5749ae11", note: "E1 skeleton build (commit 82993cb, #136 fixture), signing disabled" },
  { pcr0: "7f2617b56b68bae42a44d03b0aa1c4c916cb7a7b3a5f5af6ecbbab0c9c413bceefcfe7f05c5ce2cf56b7adc4bdfeb996", note: "E1 skeleton build measured in #136 and reproduced in #155" },
  { pcr0: "d2854fd2893c3f1ed06cbc889ed056338837055160796e67f9211e48c4633b1845ee3591d4e2e0ff431e2bd78506f487", note: "E4 test build (commit 4487dea, public-label test oracle, mode test) measured in #172" },
  { pcr0: "22f6972ef419e45270f3b5aa5f853bf90a493de193c547a9b2f9853d887882e6f6e9825cda5be0624018b09c8835e7a4", note: "test build (commit 8c8607f, public-label test oracle, mode test) measured in #172 follow-up" },
  { pcr0: "30f176963559e325756af945eb4321407a708fc7530441355807358104426723e15d046f4f0a8f420b5542bf55391d02", note: "test build (commit 91729c1, public-label test oracle, mock venues only, mode test) measured in #164" },
]);

/** 측정한 시험용 빌드의 PCR0인지 */
export function isKnownNonRealPcr0(pcr0: string): boolean {
  return KNOWN_NON_REAL_PCR0.some((k) => k.pcr0 === pcr0);
}

export const EnclaveAllowlistEntry = z.strictObject({
  /** 빌드한 커밋 */
  commit: z.string().regex(/^[0-9a-f]{40}$/),
  /** 빌드 종류. test 빌드(공개 라벨 테스트 오라클)는 목록에 넣을 수 없다 */
  build: z.literal("real", { error: "only real-mode builds may be listed (test builds use a public test oracle)" }),
  /** 측정한 시험용 빌드의 PCR0(KNOWN_NON_REAL_PCR0)은 build 값과 상관없이 거부한다 */
  pcr0: AllowedPcr.refine((v) => !isKnownNonRealPcr0(v), "this PCR0 is a measured non-real (test) build"),
  pcr1: AllowedPcr,
  pcr2: AllowedPcr,
  /** 빌드 원본 `git archive` tar의 SHA-256(scripts/enclave-build.sh의 source.sha256). 같은 커밋으로 다시 만들어 대조한다 */
  source_tar_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** 목록에 넣은 일시(UTC, ISO 8601) */
  added_at: z.iso.datetime(),
  /** 넣은 사유(공개 문장) */
  reason: z.string().trim().min(1).max(300),
});
export type EnclaveAllowlistEntry = z.infer<typeof EnclaveAllowlistEntry>;

export const EnclaveAllowlistChange = z.strictObject({
  version: z.number().int().min(1),
  date: z.iso.datetime(),
  summary: z.string().trim().min(1).max(300),
});
export type EnclaveAllowlistChange = z.infer<typeof EnclaveAllowlistChange>;

export const EnclaveAllowlist = z
  .strictObject({
    format: z.literal(ENCLAVE_ALLOWLIST_FORMAT),
    /** 목록 버전. 바뀔 때마다 1씩 올린다 */
    version: z.number().int().min(1).max(1_000_000),
    entries: z.array(EnclaveAllowlistEntry).max(32),
    /** 변경 이력. 버전 1부터 지금 버전까지 빠짐없이 한 줄씩 */
    changes: z.array(EnclaveAllowlistChange).min(1).max(1_000),
  })
  .superRefine((list, ctx) => {
    const seen = new Set<string>();
    list.entries.forEach((e, i) => {
      const key = `${e.pcr0}:${e.pcr1}:${e.pcr2}`;
      if (seen.has(key)) ctx.addIssue({ code: "custom", path: ["entries", i], message: "duplicate PCR0/1/2 entry" });
      seen.add(key);
    });
    list.changes.forEach((c, i) => {
      if (c.version !== i + 1) ctx.addIssue({ code: "custom", path: ["changes", i, "version"], message: "change history must list versions 1..n in order" });
    });
    if (list.changes.length !== list.version) ctx.addIssue({ code: "custom", path: ["changes"], message: "change history must end at the list version" });
  });
export type EnclaveAllowlist = z.infer<typeof EnclaveAllowlist>;

/** 목록 JSON을 형식대로 읽는다. 형식이 틀리면 예외(금고는 이때 봉인하지 않는다) */
export function parseEnclaveAllowlist(raw: unknown): EnclaveAllowlist {
  return EnclaveAllowlist.parse(raw);
}

export interface EnclavePcrs {
  pcr0: string;
  pcr1: string;
  pcr2: string;
}

/**
 * 증명 문서의 PCR0/1/2와 세 값이 모두 정확히 같은 항목을 찾는다. 목록 형식이 틀리거나 없으면 null(막는 쪽).
 * 증명 문서 서명 검증(E4)을 통과한 PCR만 넣는다.
 * **봉인 판단에 쓰지 않는다**: 재승인을 확인하지 않는다. 금고의 봉인 판단은 `canSealTo`만 쓴다(승인 화면에 항목을 보여 줄 때 등).
 */
export function findAllowedMeasurement(list: unknown, pcrs: EnclavePcrs): EnclaveAllowlistEntry | null {
  const parsed = EnclaveAllowlist.safeParse(list);
  if (!parsed.success) return null;
  const { pcr0, pcr1, pcr2 } = pcrs;
  if (typeof pcr0 !== "string" || typeof pcr1 !== "string" || typeof pcr2 !== "string") return null;
  return parsed.data.entries.find((e) => e.pcr0 === pcr0 && e.pcr1 === pcr1 && e.pcr2 === pcr2) ?? null;
}

/**
 * PCR0/1/2가 허용 목록의 한 항목과 정확히 같을 때만 true.
 * **봉인 판단에 쓰지 않는다**: 재승인을 확인하지 않는다. 금고의 봉인 판단은 `canSealTo`만 쓴다(표시·시험용).
 */
export function isAllowedMeasurement(list: unknown, pcrs: EnclavePcrs): boolean {
  return findAllowedMeasurement(list, pcrs) !== null;
}

/**
 * 목록 내용 요약값: 형식·버전·항목 전체(필드 순서 고정)의 SHA-256 hex. 변경 이력 문구는 넣지 않는다.
 * 버전 번호를 올리지 않고 항목만 바꿔도 요약값이 바뀌므로, 금고는 승인 기록에 버전과 함께 이 값을 남긴다.
 */
export function allowlistDigest(list: EnclaveAllowlist): string {
  const canonical = JSON.stringify([
    list.format,
    list.version,
    list.entries.map((e) => [e.commit, e.build, e.pcr0, e.pcr1, e.pcr2, e.source_tar_sha256, e.added_at, e.reason]),
  ]);
  return bytesToHex(sha256(new TextEncoder().encode(canonical)));
}

/** 사용자가 금고에서 승인한 목록(버전과 내용 요약값) */
export interface ApprovedAllowlist {
  version: number;
  digest: string;
}

/**
 * 사용자가 금고에서 승인한 목록 뒤로 목록이 바뀌었는지. true면 금고는 새 목록으로 다시 승인받기 전까지 봉인하지 않는다.
 * 버전이 다르거나(올라가도 내려가도) 내용 요약값이 다르면 바뀐 것이다. 승인 기록이 없거나(null) 값이 이상해도 바뀐 것으로 본다(막는 쪽).
 */
export function allowlistChangedSince(list: EnclaveAllowlist, approved: ApprovedAllowlist | null): boolean {
  if (approved === null || typeof approved !== "object") return true;
  const { version, digest } = approved;
  if (!Number.isSafeInteger(version) || version < 1 || typeof digest !== "string") return true;
  return list.version !== version || allowlistDigest(list) !== digest;
}

/**
 * 금고가 봉인 직전에 부를 한 가지 관문: 목록 형식, 재승인(승인한 목록과 같은지), PCR 정확 일치를 모두 통과해야 true.
 * 목록이 바뀌었으면 PCR이 맞아도 false다(규칙 1 예외 1). 증명 문서 서명·인증서 사슬 검증(E4 `verifyEnclaveAttestation`)을 통과한 PCR만 넣는다.
 * 버전이 내려간 목록(되돌리기)은 금고가 승인 단계에서 거부한다(E4 결정: 금고가 승인한 가장 높은 버전보다 낮은 목록은 재승인도 받지 않는다,
 * packages/vault/src/enclave/allowlist-approval.ts). 그래서 승인 기록은 내려간 버전을 가리킬 수 없다.
 */
export function canSealTo(list: unknown, approved: ApprovedAllowlist | null, pcrs: EnclavePcrs): boolean {
  const parsed = EnclaveAllowlist.safeParse(list);
  if (!parsed.success) return false;
  if (allowlistChangedSince(parsed.data, approved)) return false;
  return findAllowedMeasurement(parsed.data, pcrs) !== null;
}
