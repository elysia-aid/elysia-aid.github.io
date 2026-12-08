import { PHANTOM_RELAY_API, PhantomRelayTakeResponse, type PhantomRedirectParams } from "@elysia-aid/shared";
// 이 파일의 지역 변수 t(기기 토큰)와 겹치지 않게 tr로 들여온다
import { t as tr } from "../i18n/index.js";

/**
 * Phantom 응답 중계 서버 API(이슈 #104). 계약과 이유는 shared/src/phantom-relay-api.ts.
 * - register·take: 금고(홈 화면 앱)가 기기 토큰으로 부른다.
 * - deposit: Phantom이 Safari로 연 금고 페이지가 토큰 없이 부른다. 암호문을 풀지 않고 그대로 넘긴다.
 */
export interface PhantomRelayApi {
  register(requestId: string): Promise<void>;
  take(requestId: string): Promise<PhantomRelayTakeResponse>;
}

/** 중계 서버 오류. status로 "요청 없음(404)"을 구분한다(#119: 기다림 화면이 확인을 멈출지 정한다) */
export class PhantomRelayError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function errorOf(res: Response): Promise<Error> {
  const j = (await res.json().catch(() => null)) as { error?: unknown } | null;
  // j.error는 서버가 준 문구다(그대로 보인다)
  return new PhantomRelayError(res.status, j && typeof j.error === "string" ? j.error.slice(0, 200) : tr("phx.err.server", { status: res.status }));
}

export class HttpPhantomRelayApi implements PhantomRelayApi {
  constructor(
    private readonly origin: string,
    private readonly token: () => string | null,
    private readonly fetchImpl: typeof fetch = (...a) => fetch(...a),
  ) {}

  private async post(path: string, body?: unknown): Promise<Response> {
    const t = this.token();
    if (!t) throw new Error(tr("phx.err.notDevice"));
    const res = await this.fetchImpl(this.origin + path, {
      method: "POST",
      headers: { Authorization: `Bearer ${t}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
    });
    if (!res.ok) throw await errorOf(res);
    return res;
  }

  async register(request_id: string): Promise<void> {
    await this.post(PHANTOM_RELAY_API.register, { request_id });
  }

  async take(requestId: string): Promise<PhantomRelayTakeResponse> {
    return PhantomRelayTakeResponse.parse(await (await this.post(PHANTOM_RELAY_API.take(requestId))).json());
  }
}

/** Safari 페이지: 응답을 풀지 않고 서버에 맡긴다(토큰 없음) */
export async function depositPhantomResponse(origin: string, requestId: string, params: PhantomRedirectParams, fetchImpl: typeof fetch = (...a) => fetch(...a)): Promise<void> {
  const res = await fetchImpl(origin + PHANTOM_RELAY_API.deposit(requestId), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ params }),
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
  });
  if (!res.ok) throw await errorOf(res);
}
