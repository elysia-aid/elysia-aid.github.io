import {
  PHOENIX_HANDOFF_API,
  PHOENIX_VAULT_API,
  PhoenixBalanceResponse,
  PhoenixDelegatePrepareResponse,
  PhoenixHandoffPrepareResponse,
  PhoenixHandoffOptionsResponse,
  PhoenixHandoffResponse,
  PhoenixHandoffVerifyRequest,
  PhoenixHandoffView,
  PhoenixInfoResponse,
  PhoenixOrderContextResponse,
  PhoenixPendingResponse,
  PhoenixProbeResponse,
  PhoenixSendResponse,
  PhoenixSolReturnPrepareResponse,
  type PhoenixSolReturnSubmitRequest,
  type PhoenixDelegatePrepareRequest,
  type PhoenixRejectRequest,
} from "@elysia-aid/shared";
// 이 파일의 지역 변수 t(기기 토큰)와 겹치지 않게 tr로 들여온다
import { t as tr } from "../i18n/index.js";

/**
 * Phoenix 수동 주문 서버 API(#100). 다른 금고 API와 같이 기기 토큰으로 부른다. 응답은 모두 shared 스키마로 검사한다.
 * 서버가 주는 값 중 금고가 서명에 쓰는 것은 blockhash·슬롯뿐이다(나머지는 금고가 스스로 만든다).
 */
export interface PhoenixApi {
  info(): Promise<PhoenixInfoResponse>;
  probe(authority: string, traderPdaIndex: number): Promise<PhoenixProbeResponse>;
  delegatePrepare(req: PhoenixDelegatePrepareRequest): Promise<PhoenixDelegatePrepareResponse>;
  delegateSubmit(flowId: string, transaction: string): Promise<PhoenixSendResponse>;
  /** PC에서 위임하기 1단계: 위임 내용을 묶은 패스키 challenge를 받는다 */
  delegateHandoffOptions(req: PhoenixDelegatePrepareRequest): Promise<PhoenixHandoffOptionsResponse>;
  /** 2단계: 패스키 assertion을 보내 1회용 코드를 받는다(서버가 검증한 뒤에만) */
  delegateHandoff(req: PhoenixHandoffVerifyRequest): Promise<PhoenixHandoffResponse>;
  pending(): Promise<PhoenixPendingResponse["approvals"]>;
  /** 홈 잔고(#143, 표시용). 서버가 위임 기록의 지갑으로 공개 조회한다. 시험용 가짜는 없어도 된다(홈이 "잔고 없음"으로 그린다) */
  balance?(): Promise<PhoenixBalanceResponse>;
  context(id: string): Promise<PhoenixOrderContextResponse>;
  submit(id: string, transaction: string): Promise<PhoenixSendResponse>;
  reject(id: string, body: PhoenixRejectRequest): Promise<void>;
  /** 위임 키에 남은 수수료 SOL 돌려받기(#170). 시험용 가짜는 없어도 된다(화면이 칸을 그리지 않는다) */
  solReturnPrepare?(): Promise<PhoenixSolReturnPrepareResponse>;
  solReturnSubmit?(body: PhoenixSolReturnSubmitRequest): Promise<PhoenixSendResponse>;
}

export class HttpPhoenixApi implements PhoenixApi {
  constructor(
    private readonly origin: string,
    private readonly token: () => string | null,
    private readonly fetchImpl: typeof fetch = (...a) => fetch(...a),
  ) {}

  private async call(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
    const t = this.token();
    if (!t) throw new Error(tr("phx.err.notDevice"));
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
      const msg = j && typeof j.error === "string" ? j.error.slice(0, 200) : tr("phx.err.server", { status: res.status });
      throw new Error(msg);
    }
    return res.json();
  }

  async info() {
    return PhoenixInfoResponse.parse(await this.call("GET", PHOENIX_VAULT_API.info));
  }
  async probe(authority: string, trader_pda_index: number) {
    return PhoenixProbeResponse.parse(await this.call("POST", PHOENIX_VAULT_API.probe, { authority, trader_pda_index }));
  }
  async delegatePrepare(req: PhoenixDelegatePrepareRequest) {
    return PhoenixDelegatePrepareResponse.parse(await this.call("POST", PHOENIX_VAULT_API.delegatePrepare, req));
  }
  async delegateSubmit(flow_id: string, transaction: string) {
    return PhoenixSendResponse.parse(await this.call("POST", PHOENIX_VAULT_API.delegateSubmit, { flow_id, transaction }));
  }
  async delegateHandoffOptions(req: PhoenixDelegatePrepareRequest) {
    return PhoenixHandoffOptionsResponse.parse(await this.call("POST", PHOENIX_VAULT_API.delegateHandoffOptions, req));
  }
  async delegateHandoff(req: PhoenixHandoffVerifyRequest) {
    return PhoenixHandoffResponse.parse(await this.call("POST", PHOENIX_VAULT_API.delegateHandoff, PhoenixHandoffVerifyRequest.parse(req)));
  }
  async pending() {
    return PhoenixPendingResponse.parse(await this.call("GET", PHOENIX_VAULT_API.pending)).approvals;
  }
  async balance() {
    return PhoenixBalanceResponse.parse(await this.call("GET", PHOENIX_VAULT_API.balance));
  }
  async context(id: string) {
    return PhoenixOrderContextResponse.parse(await this.call("POST", PHOENIX_VAULT_API.context(id)));
  }
  async submit(id: string, transaction: string) {
    return PhoenixSendResponse.parse(await this.call("POST", PHOENIX_VAULT_API.submit(id), { approval_id: id, transaction }));
  }
  async reject(id: string, body: PhoenixRejectRequest) {
    await this.call("POST", PHOENIX_VAULT_API.reject(id), body);
  }
  async solReturnPrepare() {
    return PhoenixSolReturnPrepareResponse.parse(await this.call("POST", PHOENIX_VAULT_API.solReturnPrepare));
  }
  async solReturnSubmit(body: PhoenixSolReturnSubmitRequest) {
    return PhoenixSendResponse.parse(await this.call("POST", PHOENIX_VAULT_API.solReturnSubmit, body));
  }
}

/** PC 위임 화면 API(기기 토큰 없음, 1회용 코드). 서버가 주는 값 중 서명에 쓰는 것은 blockhash뿐이다 */
export interface PhoenixHandoffApi {
  view(code: string): Promise<PhoenixHandoffView>;
  prepare(code: string): Promise<PhoenixHandoffPrepareResponse>;
  submit(code: string, transaction: string): Promise<PhoenixSendResponse>;
  /** 지갑이 직접 보낸 위임 트랜잭션 서명만 알린다 */
  reported(code: string, txSignature: string): Promise<PhoenixSendResponse>;
}

export class HttpPhoenixHandoffApi implements PhoenixHandoffApi {
  constructor(
    private readonly origin: string,
    private readonly fetchImpl: typeof fetch = (...a) => fetch(...a),
  ) {}

  private async call(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
    const res = await this.fetchImpl(this.origin + path, {
      method,
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
    });
    if (!res.ok) {
      const j = (await res.json().catch(() => null)) as { error?: unknown } | null;
      // j.error는 서버가 준 문구다(그대로 보인다)
      throw new Error(j && typeof j.error === "string" ? j.error.slice(0, 200) : tr("phx.err.server", { status: res.status }));
    }
    return res.json();
  }

  async view(code: string) {
    return PhoenixHandoffView.parse(await this.call("GET", PHOENIX_HANDOFF_API.view(code)));
  }
  async prepare(code: string) {
    return PhoenixHandoffPrepareResponse.parse(await this.call("POST", PHOENIX_HANDOFF_API.prepare(code)));
  }
  async submit(code: string, transaction: string) {
    return PhoenixSendResponse.parse(await this.call("POST", PHOENIX_HANDOFF_API.submit(code), { transaction }));
  }

  async reported(code: string, txSignature: string) {
    return PhoenixSendResponse.parse(await this.call("POST", PHOENIX_HANDOFF_API.reported(code), { tx_signature: txSignature }));
  }
}
