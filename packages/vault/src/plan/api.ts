import { ARB_PLAN_PATHS, ArbPlanDraft, ArbPlanStatus, type ArbPlanEndChoice, type Sealed } from "@elysia-aid/shared";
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
  decline(planId: string): Promise<void>;
  /** enclave 요청 중계(boot_info·attest·revoke). 응답은 enclave wire 응답 그대로 */
  enclave(req: unknown): Promise<unknown>;
  /** 봉인 묶음을 enclave open으로 보낸다(BAS가 서명 가격을 붙인다). 응답은 enclave wire 응답 그대로 */
  open(planId: string, sealed: Sealed): Promise<unknown>;
  status(runId: string): Promise<ArbPlanStatus>;
  end(runId: string, choice: ArbPlanEndChoice): Promise<void>;
  /** 수수료 SOL 반환 요청(금고가 생체 인증 뒤 만든 MAC). 응답은 enclave wire 응답 그대로 */
  feeReturn(runId: string, body: { venue: string; market: string } & EnclaveFeeReturnAuth): Promise<unknown>;
}

const Drafts = z.strictObject({ plans: z.array(z.unknown()).max(20) });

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
    return Drafts.parse(await this.call("GET", ARB_PLAN_PATHS.drafts)).plans;
  }
  async decline(planId: string) {
    ArbPlanDraft.shape.plan_id.parse(planId);
    await this.call("POST", ARB_PLAN_PATHS.decline(planId), { plan_id: planId });
  }
  async enclave(req: unknown) {
    return this.call("POST", ARB_PLAN_PATHS.enclave, req);
  }
  async open(planId: string, sealed: Sealed) {
    return this.call("POST", ARB_PLAN_PATHS.open(planId), { sealed });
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
}
