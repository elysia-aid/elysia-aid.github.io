import {
  ARB_PAIR_VAULT_API,
  ArbGapResponse,
  ArbPairCleanupResponse,
  ArbPairPendingResponse,
  ArbPairSendResponse,
  ArbPairStatusResponse,
  PhoenixOrderContextResponse,
  type ArbPairRejectRequest,
  type ArbPairVenue,
} from "@elysia-aid/shared";
import { t as tr } from "../i18n/index.js";

/**
 * Pacifica ↔ Phoenix 수동 아비트리지 서버 API(#153). 기기 토큰으로 부르고, 응답은 모두 shared 스키마로 검사한다.
 * 서버가 주는 값 중 금고가 서명에 쓰는 것은 Phoenix 체인 값(blockhash·슬롯, 서버가 기록해 재검증 기준이 된다)뿐이다.
 */
export interface ArbPairApi {
  pending(): Promise<ArbPairPendingResponse["pairs"]>;
  context(id: string): Promise<PhoenixOrderContextResponse>;
  submit(id: string, body: { pacifica: Record<string, unknown>; phoenix: string }): Promise<ArbPairSendResponse>;
  reject(id: string, body: ArbPairRejectRequest): Promise<void>;
  cleanup(id: string, venue: ArbPairVenue): Promise<ArbPairCleanupResponse>;
  status(id: string): Promise<ArbPairStatusResponse>;
}

export class HttpArbPairApi implements ArbPairApi {
  constructor(
    private readonly origin: string,
    private readonly token: () => string | null,
    private readonly fetchImpl: typeof fetch = (...a) => fetch(...a),
  ) {}

  private async call(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
    const t = this.token();
    if (!t) throw new Error(tr("arbp.err.notDevice"));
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
      throw new Error(j && typeof j.error === "string" ? j.error.slice(0, 200) : tr("arbp.err.server", { status: res.status }));
    }
    return res.json();
  }

  async pending() {
    return ArbPairPendingResponse.parse(await this.call("GET", ARB_PAIR_VAULT_API.pending)).pairs;
  }
  async context(id: string) {
    return PhoenixOrderContextResponse.parse(await this.call("POST", ARB_PAIR_VAULT_API.context(id)));
  }
  async submit(id: string, body: { pacifica: Record<string, unknown>; phoenix: string }) {
    return ArbPairSendResponse.parse(await this.call("POST", ARB_PAIR_VAULT_API.submit(id), { arb_id: id, ...body }));
  }
  async reject(id: string, body: ArbPairRejectRequest) {
    await this.call("POST", ARB_PAIR_VAULT_API.reject(id), body);
  }
  async cleanup(id: string, venue: ArbPairVenue) {
    return ArbPairCleanupResponse.parse(await this.call("POST", ARB_PAIR_VAULT_API.cleanup(id), { venue }));
  }
  async status(id: string) {
    return ArbPairStatusResponse.parse(await this.call("GET", ARB_PAIR_VAULT_API.status(id)));
  }
  /** 홈 갭 카드 시세(공개 조회, 참고용). 서명에 쓰지 않는다 */
  async gap() {
    return ArbGapResponse.parse(await this.call("GET", ARB_PAIR_VAULT_API.gap));
  }
}
