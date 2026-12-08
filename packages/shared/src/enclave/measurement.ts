import { z } from "zod";

/**
 * enclave 빌드 측정값 기록 형식(이슈 #136). scripts/enclave-build.sh가 measurement.json으로 쓴다.
 * 측정값 공개 저장소·금고 허용 목록(E3)은 이 형식을 그대로 쓴다. PCR 값과 빌드 결과는 비밀이 아니다.
 * built_at·tools는 기록용이고 PCR 계산에 들어가지 않는다(같은 커밋이면 언제 빌드해도 PCR이 같아야 한다).
 */

export const ENCLAVE_MEASUREMENT_FORMAT = "elysia-aid.enclave-measurement";

const PCR = z.string().regex(/^[0-9a-f]{96}$/, "SHA-384 hex");
/** 다이제스트로 고정한 이미지 참조(예: node:22-bookworm-slim@sha256:…) */
const PINNED_IMAGE = z.string().regex(/^[a-z0-9][a-z0-9._/-]*(?::[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$/);

export const EnclaveMeasurement = z.strictObject({
  format: z.literal(ENCLAVE_MEASUREMENT_FORMAT),
  version: z.literal(1),
  /** 빌드한 커밋 */
  commit: z.string().regex(/^[0-9a-f]{40}$/),
  pcr0: PCR,
  pcr1: PCR,
  pcr2: PCR,
  /** EIF 파일 SHA-384(참고용) */
  eif_sha384: PCR,
  /** 빌드 일시(UTC, ISO 8601) */
  built_at: z.iso.datetime(),
  tools: z.strictObject({
    nitro_cli: z.string().min(1).max(64),
    docker: z.string().min(1).max(64),
    build_image: PINNED_IMAGE,
    runtime_image: PINNED_IMAGE,
  }),
});
export type EnclaveMeasurement = z.infer<typeof EnclaveMeasurement>;
