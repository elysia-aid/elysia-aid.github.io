import {
  PACIFICA_VAULT_API,
  PacificaAccountResponse,
  PacificaAgentResponse,
  PacificaInfoResponse,
  PacificaPendingResponse,
  PacificaSendResponse,
  type PacificaAgentManageRequest,
  type PacificaRejectRequest,
} from "@elysia-aid/shared";
import { t as tr } from "../i18n/index.js";

/**
 * Pacifica 메인넷 소액 수동 거래 서버 API(#152). 기기 토큰으로 부르고, 응답은 모두 shared 스키마로 검사한다.
 * 서버가 주는 값 중 금고가 서명에 쓰는 것은 없다(승인 요청의 params는 금고가 검토한 뒤 스스로 메시지를 만든다. 시각은 금고 시계).
 */
export interface PacificaApi {
  info(): Promise<PacificaInfoResponse>;
  agent(req: PacificaAgentManageRequest): Promise<PacificaAgentResponse>;
  agentCheck(body: Record<string, unknown>): Promise<PacificaAgentResponse>;
  pending(): Promise<PacificaPendingResponse["approvals"]>;
  account(): Promise<PacificaAccountResponse>;
  submit(id: string, body: Record<string, unknown>): Promise<PacificaSendResponse>;
  reject(id: string, body: PacificaRejectRequest): Promise<void>;
}

export class HttpPacificaApi implements PacificaApi {
  constructor(
    private readonly origin: string,
    private readonly token: () => string | null,
    private readonly fetchImpl: typeof fetch = (...a) => fetch(...a),
  ) {}

  private async call(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
    const t = this.token();
    if (!t) throw new Error(tr("pact.err.notDevice"));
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
      // j.error는 서버가 준 문구다(그대로 보인다)
      throw new Error(j && typeof j.error === "string" ? j.error.slice(0, 200) : tr("pact.err.server", { status: res.status }));
    }
    return res.json();
  }

  async info() {
    return PacificaInfoResponse.parse(await this.call("GET", PACIFICA_VAULT_API.info));
  }
  async agent(req: PacificaAgentManageRequest) {
    return PacificaAgentResponse.parse(await this.call("POST", PACIFICA_VAULT_API.agent, req));
  }
  async agentCheck(body: Record<string, unknown>) {
    return PacificaAgentResponse.parse(await this.call("POST", PACIFICA_VAULT_API.agentCheck, { body }));
  }
  async pending() {
    return PacificaPendingResponse.parse(await this.call("GET", PACIFICA_VAULT_API.pending)).approvals;
  }
  async account() {
    return PacificaAccountResponse.parse(await this.call("GET", PACIFICA_VAULT_API.account));
  }
  async submit(id: string, body: Record<string, unknown>) {
    return PacificaSendResponse.parse(await this.call("POST", PACIFICA_VAULT_API.submit(id), { approval_id: id, body }));
  }
  async reject(id: string, body: PacificaRejectRequest) {
    await this.call("POST", PACIFICA_VAULT_API.reject(id), body);
  }
}
