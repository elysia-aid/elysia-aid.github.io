import {
  ARB_PLAN_PATHS,
  ArbFeeSolPrepareResponse,
  ArbFeeSolReturnPrepareResponse,
  ArbFeeSolReturnSubmitRequest,
  ArbFeeSolSubmitRequest,
  ArbPlanDraft,
  ArbPlanOpenRequest,
  ArbPlanStatus,
  CEX_PROBE_PATH,
  CexProbeBody,
  PhoenixSendResponse,
  type ArbMandate,
  type ArbPlanEndChoice,
  type Sealed,
} from "@elysia-aid/shared";
import type { EnclaveFeeReturnAuth } from "@elysia-aid/shared/enclave";
import { z } from "zod";
import { t as tr } from "../i18n/index.js";

/**
 * 자동 아비트리지 계획 API(이슈 #131). 서버·BAS 쪽 경로는 자동 실행 E7에서 만든다(지금 서버에는 없다).
 * 금고는 응답을 shared 스키마로 검사하고, enclave 응답(open·revoke·영수증)은 금고가 직접 검증한다.
 * BAS는 봉인 묶음·철회 요청을 enclave에 그대로 전달할 뿐 본문을 읽거나 바꾸지 못한다.
 */
export interface ArbPlanApi {
  /** 승인을 기다리는 계획 초안. 모양 검사는 화면이 buildPlanScope로 한다(틀린 초안도 막힌 이유와 함께 보인다) */
  drafts(): Promise<unknown[]>;
  /**
   * 초안 + BAS 출구 IP(사용자가 CEX 키를 묶을 IP, 탐침 판정에 쓴다). 서버 값이라 꾸밀 수 있다: 화면에 그대로 보이고, 사용자가 거래소에서
   * 그 IP로 묶는다. 없으면 CEX 키 다리를 열지 않는다(시험용 가짜는 없어도 된다)
   */
  planList?(): Promise<{ plans: unknown[]; bas_egress_ips: string[] }>;
  /**
   * CEX 키 D39 탐침 전달(POST /vault/arb-plans/probe): 금고가 만들어 서명한 요청을 서버가 BAS로 넘기고, BAS가 출구 IP에서 보낸 응답(상태·본문)을
   * 요청 순서대로 그대로 돌려준다. 응답 모양 검사·판정은 금고가 한다(plan/cex-keys.ts). 없으면 탐침이 결론 없음 = 봉인하지 않는다
   */
  probe?(body: CexProbeBody): Promise<unknown>;
  decline(planId: string): Promise<void>;
  /** enclave 요청 중계(boot_info·attest·revoke). 응답은 enclave wire 응답 그대로 */
  enclave(req: unknown): Promise<unknown>;
  /**
   * 봉인 묶음을 enclave open으로 보낸다(BAS가 서명 가격을 붙인다). 응답은 enclave wire 응답 그대로.
   * mandate는 봉인한 위임장 평문(키·비밀 없음)이다: BAS가 enclave의 mandate_sha256과 같은지 보고 그 위임장으로만 실행한다(docs/cex-live-contract.md §5)
   */
  open(planId: string, sealed: Sealed, mandate?: ArbMandate): Promise<unknown>;
  status(runId: string): Promise<ArbPlanStatus>;
  end(runId: string, choice: ArbPlanEndChoice): Promise<void>;
  /** 수수료 SOL 반환 요청(금고가 생체 인증 뒤 만든 MAC). 응답은 enclave wire 응답 그대로 */
  feeReturn(runId: string, body: { venue: string; market: string } & EnclaveFeeReturnAuth): Promise<unknown>;
  /** 열기 실패 실행의 "열리지 않았음 확인"(생체 인증 뒤). 서버는 이 확인이 있어야 그 실행의 활성 자리를 푼다 */
  notOpened(planId: string, body: { run_id: string; at_ms: number }): Promise<void>;
  /** 수수료 SOL 보내기 blockhash(#180). 시험용 가짜는 없어도 된다(그러면 메인넷 보내기가 열리지 않는다) */
  feeSolPrepare?(): Promise<ArbFeeSolPrepareResponse>;
  /** Phantom이 서명하고 금고가 대조한 이체(메인 지갑 → 실행 키, 검증된 Lighthouse 추가만 허용) 전송 */
  feeSolSubmit?(body: ArbFeeSolSubmitRequest): Promise<PhoenixSendResponse>;
  /** 지난 실행·전송 실패 실행의 실행 키 잔고와 blockhash(#180) */
  feeSolReturnPrepare?(runId: string, executionKey: string): Promise<ArbFeeSolReturnPrepareResponse>;
  /** 금고가 실행 키로 서명한 반환 이체(실행 키 → 메인 지갑) 전송 */
  feeSolReturnSubmit?(runId: string, body: ArbFeeSolReturnSubmitRequest): Promise<PhoenixSendResponse>;
}

/** BAS 출구 IP(IPv4 점 표기 또는 IPv6). 화면에 보이고 탐침 판정의 IP 대조에 쓴다 */
const EgressIp = z.union([z.ipv4(), z.ipv6()]);
const Drafts = z.strictObject({ plans: z.array(z.unknown()).max(20), bas_egress_ips: z.array(EgressIp).max(16).optional() });

export class HttpArbPlanApi implements ArbPlanApi {
  constructor(
    private readonly origin: string,
    private readonly token: () => string | null,
    private readonly fetchImpl: typeof fetch = (...a) => fetch(...a),
  ) {}

  private async call(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
    const t = this.token();
    if (!t) throw new Error(tr("plan.err.notDevice"));
    const res = await this.fetchImpl(this.origin + path, {
      method,
      headers: { Authorization: `Bearer ${t}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
    });
    if (res.status === 204) return null;
    if (!res.ok) {
      const j = (await res.json().catch(() => null)) as { error?: unknown } | null;
      throw new Error(j && typeof j.error === "string" ? j.error.slice(0, 200) : tr("plan.err.server", { status: res.status }));
    }
    return res.json();
  }

  async drafts() {
    return (await this.planList()).plans;
  }
  async planList() {
    const d = Drafts.parse(await this.call("GET", ARB_PLAN_PATHS.drafts));
    return { plans: d.plans, bas_egress_ips: d.bas_egress_ips ?? [] };
  }
  async probe(body: CexProbeBody) {
    return this.call("POST", CEX_PROBE_PATH, CexProbeBody.parse(body));
  }
  async decline(planId: string) {
    ArbPlanDraft.shape.plan_id.parse(planId);
    await this.call("POST", ARB_PLAN_PATHS.decline(planId), { plan_id: planId });
  }
  async enclave(req: unknown) {
    return this.call("POST", ARB_PLAN_PATHS.enclave, req);
  }
  async open(planId: string, sealed: Sealed, mandate?: ArbMandate) {
    return this.call("POST", ARB_PLAN_PATHS.open(planId), ArbPlanOpenRequest.parse({ sealed, ...(mandate !== undefined ? { mandate } : {}) }));
  }
  async status(runId: string) {
    return ArbPlanStatus.parse(await this.call("GET", ARB_PLAN_PATHS.status(runId)));
  }
  async end(runId: string, choice: ArbPlanEndChoice) {
    await this.call("POST", ARB_PLAN_PATHS.end(runId), { choice });
  }
  async feeReturn(runId: string, body: { venue: string; market: string } & EnclaveFeeReturnAuth) {
    return this.call("POST", ARB_PLAN_PATHS.feeReturn(runId), body);
  }
  async notOpened(planId: string, body: { run_id: string; at_ms: number }) {
    await this.call("POST", ARB_PLAN_PATHS.notOpened(planId), { run_id: body.run_id, at_ms: body.at_ms });
  }
  async feeSolPrepare() {
    return ArbFeeSolPrepareResponse.parse(await this.call("POST", ARB_PLAN_PATHS.feeSolPrepare));
  }
  async feeSolSubmit(body: ArbFeeSolSubmitRequest) {
    return PhoenixSendResponse.parse(await this.call("POST", ARB_PLAN_PATHS.feeSolSubmit, ArbFeeSolSubmitRequest.parse(body)));
  }
  async feeSolReturnPrepare(runId: string, executionKey: string) {
    return ArbFeeSolReturnPrepareResponse.parse(await this.call("POST", ARB_PLAN_PATHS.feeSolReturnPrepare(runId), { execution_key: executionKey }));
  }
  async feeSolReturnSubmit(runId: string, body: ArbFeeSolReturnSubmitRequest) {
    return PhoenixSendResponse.parse(await this.call("POST", ARB_PLAN_PATHS.feeSolReturnSubmit(runId), ArbFeeSolReturnSubmitRequest.parse(body)));
  }
}
