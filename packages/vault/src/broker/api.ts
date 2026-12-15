import {
  BROKER_VAULT_API,
  BrokerInfoResponse,
  BrokerLinkView,
  BrokerPendingResponse,
  BrokerPlanStatusView,
  VAULT_API,
  VaultPreferences,
  VaultPreferencesUpdate,
  type DefaultCustody,
  type AidBrokerPlanRequest,
  type AidBrokerStopRequest,
  type AidLinkRequest,
  type AidUnlinkRequest,
  type BrokerPlanApproval,
} from "@elysia-aid/shared";
import { t as tr } from "../i18n/index.js";

/**
 * 브로커 보관 방식 서버 API(docs/broker-link-contract.md §3·§4). 기기 토큰으로 부르고 응답은 모두 shared 스키마로 검사한다.
 * 금고가 서명에 쓰는 서버 값은 승인 요청의 params·link_id·approval_id와 계정 ID뿐이다(서명할 메시지는 금고가 직접 만든다, 규칙 3).
 */
export interface BrokerApi {
  /** 이 서버에 브로커 경로가 없으면(이전 서버) null */
  info(): Promise<BrokerInfoResponse | null>;
  link(body: AidLinkRequest): Promise<BrokerLinkView>;
  unlink(body: AidUnlinkRequest): Promise<void>;
  pending(): Promise<BrokerPlanApproval[]>;
  approve(approvalId: string, body: AidBrokerPlanRequest): Promise<BrokerPlanStatusView>;
  reject(approvalId: string): Promise<BrokerPlanStatusView>;
  plan(approvalId: string): Promise<BrokerPlanStatusView>;
  /** 지금 청산하고 멈추기(금고가 서명한 aid-broker-stop) */
  stop(approvalId: string, body: AidBrokerStopRequest): Promise<BrokerPlanStatusView>;
}

/**
 * 기본 보관 방식(계정 설정, 비밀 아님, docs/broker-link-contract.md §4): 매번 묻기·폰에만 두기·키 맡기기.
 * 설정 화면(ui/settings.ts custodyDefaultCard)이 쓴다. info는 키 맡기기가 이 서버에서 켜져 있는지 보려고 쓴다
 */
export interface CustodyPrefsApi {
  info(): Promise<BrokerInfoResponse | null>;
  /** 이 서버에 경로가 없으면(이전 서버) null */
  defaultCustody(): Promise<DefaultCustody | null>;
  setDefaultCustody(v: DefaultCustody): Promise<DefaultCustody>;
}

export class BrokerApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "BrokerApiError";
  }
}

export class HttpBrokerApi implements BrokerApi, CustodyPrefsApi {
  constructor(
    private readonly origin: string,
    private readonly token: () => string | null,
    private readonly fetchImpl: typeof fetch = (...a) => fetch(...a),
  ) {}

  private async call(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<unknown> {
    const t = this.token();
    if (!t) throw new Error(tr("brk.err.notDevice"));
    const res = await this.fetchImpl(this.origin + path, {
      method,
      headers: { Authorization: `Bearer ${t}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
    });
    if (res.status === 204) return null;
    if (!res.ok) {
      const j = (await res.json().catch(() => null)) as { error?: unknown } | null;
      // j.error는 서버가 준 문구다(그대로 보인다, textContent)
      throw new BrokerApiError(res.status, j && typeof j.error === "string" ? j.error.slice(0, 200) : tr("brk.err.server", { status: res.status }));
    }
    return res.json();
  }

  async info() {
    try {
      return BrokerInfoResponse.parse(await this.call("GET", BROKER_VAULT_API.info));
    } catch (e) {
      if (e instanceof BrokerApiError && e.status === 404) return null;
      throw e;
    }
  }
  async link(body: AidLinkRequest) {
    return BrokerLinkView.parse(await this.call("POST", BROKER_VAULT_API.link, body));
  }
  async unlink(body: AidUnlinkRequest) {
    await this.call("POST", BROKER_VAULT_API.unlink, body);
  }
  async pending() {
    return BrokerPendingResponse.parse(await this.call("GET", BROKER_VAULT_API.pending)).approvals;
  }
  async approve(approvalId: string, body: AidBrokerPlanRequest) {
    return BrokerPlanStatusView.parse(await this.call("POST", BROKER_VAULT_API.approve(approvalId), body));
  }
  async reject(approvalId: string) {
    return BrokerPlanStatusView.parse(await this.call("POST", BROKER_VAULT_API.reject(approvalId), {}));
  }
  async plan(approvalId: string) {
    return BrokerPlanStatusView.parse(await this.call("GET", BROKER_VAULT_API.plan(approvalId)));
  }
  async stop(approvalId: string, body: AidBrokerStopRequest) {
    return BrokerPlanStatusView.parse(await this.call("POST", BROKER_VAULT_API.stop(approvalId), body));
  }
  async defaultCustody() {
    try {
      return VaultPreferences.parse(await this.call("GET", VAULT_API.preferences)).default_custody;
    } catch (e) {
      if (e instanceof BrokerApiError && e.status === 404) return null;
      throw e;
    }
  }
  async setDefaultCustody(v: DefaultCustody) {
    return VaultPreferences.parse(await this.call("PUT", VAULT_API.preferences, VaultPreferencesUpdate.parse({ default_custody: v }))).default_custody;
  }
}

/** 대기 목록 출처: 서버에서 꺼져 있거나 경로가 없으면 빈 목록(info 실패는 실패로 센다) */
export function brokerPendingSource(api: Pick<BrokerApi, "info" | "pending">): () => Promise<BrokerPlanApproval[]> {
  return async () => ((await api.info())?.enabled ? api.pending() : []);
}
