import {
  agentManageMessage,
  agentManageRequest,
  buildAgentProbeRequests,
  judgeAgentProbe,
  type PacificaAgentManageKind,
  type PacificaAgentManageMessage,
  type PacificaAgentProbeStep,
  type PacificaAgentVerdict,
  type PacificaProbeResponse,
  type PacificaSignedRequest,
} from "@elysia-aid/shared";
import { signMainWalletMessage, type MainWallet } from "../solana/wallet-standard.js";
import { SERVER_MODE } from "../api.js";
import { serverTestMode } from "../server-env.js";
import type { StoredPacificaAgentKey } from "../store.js";
import { agentSigner } from "./agent-key.js";
import { t } from "../i18n/index.js";

/**
 * Pacifica agent 키 흐름(이슈 #84): 등록 → 등록 확인·탐침 → 판정 → (해지).
 * 금고는 서명한 요청을 만드는 데까지 한다. 거래소로 보내는 경로는 후속 이슈다(사용자 결정 2026-12-06 2번, 금고 CSP를 넓히지 않음).
 * 그래서 전달은 PacificaTransport 인터페이스로 받고, 지금 금고 화면에는 전달 수단이 없다(null). 테스트는 가상 Pacifica를 넣는다.
 */

/** 서명한 요청들을 거래소에 전달하고 응답을 돌려준다(후속 이슈에서 구현). 응답의 step은 요청의 step과 같아야 한다 */
export type PacificaTransport<S extends string = string> = (requests: readonly PacificaSignedRequest<S>[]) => Promise<{ step: S; status: number | null; body: unknown }[]>;

/**
 * 이 화면을 열 수 있는 모드인지: 개발·테스트 모드만(규칙 11). 두 조건을 모두 본다.
 * 1) 빌드에 켠 경우(__PACIFICA_TESTNET__, 배포 환경이 정함). 서버가 꾸밀 수 없는 조건이다(production 빌드는 꺼짐).
 * 2) 데모(서버 없음)이거나 서버가 개발·테스트 모드라고 알린 경우(#128: 예전에는 "모의 거래소 서버"로 봤다. 가상거래소가 없어져 서버 모드로 본다).
 *    서버 모드 정보를 못 받았으면 실제 모드로 보고 열지 않는다(막는 쪽 기본값).
 */
export function pacificaAgentAvailable(buildEnabled: boolean = __PACIFICA_TESTNET__, serverMode: boolean = SERVER_MODE(), testMode: boolean = serverTestMode()): boolean {
  return buildEnabled && (!serverMode || testMode);
}

// ── 등록·해지(메인 지갑 서명) ───────────────────────────────────────

/**
 * 등록·해지 메시지를 금고가 만든다. 연결한 지갑이 이 agent 키를 등록하려던 계정과 같아야 한다(다른 계정에 등록·해지하지 않게).
 * 돌려준 값을 화면에 해석해 보여 준 뒤(D22) signAgentManage로 지갑에 서명을 요청한다.
 */
export function prepareAgentManage(kind: PacificaAgentManageKind, k: StoredPacificaAgentKey, wallet: MainWallet, nowMs = Date.now()): PacificaAgentManageMessage {
  if (wallet.address !== k.account) throw new Error(t("set.pac.err.walletMismatch"));
  return agentManageMessage(kind, { account: k.account, agentWallet: k.publicKey, nowMs });
}

/** 화면에 보여 줄 해석(서명할 문자열에서 다시 읽은 값) */
export function describeAgentManage(m: PacificaAgentManageMessage): { label: string; lines: [string, string][] } {
  return {
    label: m.kind === "bind" ? t("set.pac.bindLabel") : t("set.pac.revokeLabel"),
    lines: [
      [t("set.pac.line.type"), m.type],
      [t("set.pac.line.account"), m.account],
      [t("set.pac.pubkey"), m.data.agent_wallet],
      [t("set.pac.line.expiry"), t("set.pac.line.expiryValue", { sec: m.header.expiryWindowMs / 1000 })],
      [t("set.pac.line.network"), t("set.pac.line.networkValue")],
    ],
  };
}

export interface AgentManageRun {
  request: PacificaSignedRequest<PacificaAgentManageKind>;
  /** not_sent: 전달 경로 없음. 그 밖은 전달한 경우의 응답 분류(판정 근거가 아니다, 안내용) */
  delivery: "not_sent" | "accepted" | "refused" | "failed";
  status: number | null;
}

/**
 * 메인 지갑에 서명을 요청하고(금고가 바이트와 서명을 검증), 본문을 만들고, 전달 수단이 있으면 보낸다.
 * 관리 서명 유효 시간(PACIFICA_ADMIN_EXPIRY_MS, 30초) 안에 지갑 확인·서명과 전달이 끝나야 거래소가 받는다.
 * 전달 수단을 붙일 때 필수 조건(후속 이슈): Pacifica 서명에는 네트워크 구분 값이 없어 이 서명이 유효 시간 동안 메인넷에서도 유효하므로,
 * 테스트넷 주소 하나로 고정하고 리다이렉트를 따라가지 않는다(redirect: "error"). 화면은 테스트넷 전용 지갑을 쓰라고 안내한다.
 */
export async function signAgentManage(m: PacificaAgentManageMessage, wallet: MainWallet, transport: PacificaTransport<PacificaAgentManageKind> | null): Promise<AgentManageRun> {
  if (wallet.address !== m.account) throw new Error(t("set.pac.err.requestMismatch"));
  const request = await agentManageRequest(m, await signMainWalletMessage(wallet, m.message));
  if (!transport) return { request, delivery: "not_sent", status: null };
  try {
    const res = (await transport([request])).find((r) => r.step === m.kind);
    if (!res || res.status === null) return { request, delivery: "failed", status: null };
    const body = res.body !== null && typeof res.body === "object" ? (res.body as Record<string, unknown>) : {};
    const ok = res.status >= 200 && res.status < 300 && body.success !== false && (body.error === undefined || body.error === null);
    return { request, delivery: ok ? "accepted" : "refused", status: res.status };
  } catch {
    return { request, delivery: "failed", status: null };
  }
}

export interface AgentProbeRun {
  requests: PacificaSignedRequest<PacificaAgentProbeStep>[];
  verdict: PacificaAgentVerdict;
}

/**
 * 탐침을 만들고(agent 키 서명), 전달 수단이 있으면 보내고, 판정한다. 판정은 언제나 금고 내장 표로 한다(지금은 비어 있어 언제나 막음).
 * 전달 수단이 없거나 전달이 실패하면 응답 없음으로 보고 막는다.
 */
export async function runAgentProbe(k: StoredPacificaAgentKey, transport: PacificaTransport<PacificaAgentProbeStep> | null, nowMs = Date.now()): Promise<AgentProbeRun> {
  const requests = await buildAgentProbeRequests({ account: k.account, agentWallet: k.publicKey, sign: agentSigner(k), nowMs });
  let responses: PacificaProbeResponse[] = [];
  let note: string | null = null;
  if (!transport) note = t("set.pac.err.noRoute");
  else {
    try {
      const steps = new Set<string>(requests.map((r) => r.step));
      responses = (await transport(requests)).filter((r): r is PacificaProbeResponse => steps.has(r.step));
    } catch {
      note = t("set.pac.err.sendFailed");
    }
  }
  const verdict = judgeAgentProbe(responses);
  if (note) verdict.reasons.unshift(note);
  return { requests, verdict };
}
