import {
  AddressBookSync,
  DeviceReplacedError,
  LimitRequestsResponse,
  LimitShareBody,
  type LimitRequest,
  clientOrderId,
  ApprovalRequest,
  normalizePairCode,
  OnboardingStatus,
  PairResponse,
  parseAndCompare,
  parseAndCompareUpbit,
  PendingResponse,
  UpbitApprovalRequest,
  UPBIT_MAX_APPROVAL_TTL_SEC,
  type ExchangeApprovalRequest,
  type ExchangeSubmission,
  type MockWithdrawAddress,
  PushKeyResponse,
  ReadKeyBody,
  ReadKeyResult,
  ReadKeyStatus,
  PushSubscriptionBody,
  RejectBody,
  SubmitResponse,
  VAULT_API,
  type AddressBookEntry,
  MockAccountBody,
  MockKeyRemoveBody,
  MOCK_NO_ACCOUNT,
  type MockKeyPermission,
  AccountNameResponse, AccountNameUpdate,
  KeyProbeBody,
  KeyProbeResponse,
  AiClientRevokeOptionsRequest,
  AiClientRevokeOptionsResponse,
  AiClientRevokeVerifyRequest,
  AiClientRevokeVerifyResponse,
  ConnectedAiClientsResponse,
  type ConnectedAiClient, } from "@elysia-aid/shared";
import { b64u, randomBytes } from "./b64.js";
import type { DeviceLink } from "./store.js";
import { fmtDateTime, t } from "./i18n/index.js";

/** 가상거래소 테스트 키 등록 선택값 */
export interface MockAccountOptions {
  /** 모의 업비트에서 테스트 지갑을 출금 허용 주소로 함께 등록한다(MEXC형 모의는 받지 않음, addKey와 함께 쓰지 않음) */
  withdrawAddresses?: MockWithdrawAddress[];
  /** 키 권한(조회 / 거래 / 출금). 없으면 모든 권한 */
  permissions?: MockKeyPermission[];
  /** true면 기존 가상 계정에 키를 하나 더 붙인다(같은 잔고) */
  addKey?: boolean;
}

/** 금고 ↔ 서버. 계약은 packages/shared/src/vault-api.ts */
export interface VaultApi {
  readonly mode: "demo" | "server";
  /** MEXC·업비트 승인 요청(exchange로 구분) */
  pending(): Promise<ExchangeApprovalRequest[]>;
  submit(s: ExchangeSubmission): Promise<SubmitResponse>;
  reject(approvalId: string, body: RejectBody): Promise<void>;
  pushSubscription(sub: PushSubscriptionBody): Promise<void>;
  /** 서버 VAPID 공개키(base64url). 데모 모드는 null */
  pushKey(): Promise<string | null>;
  /** 조회 키(D7, 읽기 전용). 금고는 저장하지 않고 서버로만 보낸다 */
  readKeyStatus(): Promise<ReadKeyStatus>;
  putReadKey(body: ReadKeyBody): Promise<ReadKeyResult>;
  deleteReadKey(): Promise<void>;
  /** 주소록 공개 사본을 서버에 보낸다(라벨·네트워크·주소). 원본은 금고 암호문 안에 있다. */
  syncAddressBook(entries: AddressBookEntry[]): Promise<void>;
  markWhitelistRegistered(): Promise<void>;
  /** 계정 이름 변경. 데모 모드는 서버가 없어 지원하지 않는다 */
  renameAccount(name: string): Promise<AccountNameResponse>;
  /** 금고 홈 준비 상태. 데모 모드는 null */
  onboardingStatus(): Promise<OnboardingStatus | null>;
  /**
   * 모의 거래소 전용: 이 기기에서 만든 더미 키를 모의 거래소 계정으로 등록한다(권한 선택, 키 추가는 opts).
   */
  registerMockAccount(accessKey: string, secret: string, opts?: MockAccountOptions): Promise<void>;
  /** 모의 거래소 전용(#45): 금고에서 교체·삭제한 연습용 키를 가상 계정에서도 지운다 */
  removeMockKey(accessKey: string): Promise<void>;
  /**
   * 키 권한 탐침 전달(#44). 금고가 만들고 서명한 묶음을 보내고 거래소 응답을 그대로 받는다(판정은 금고가 한다, 안내용).
   * 가상거래소 모드에서만 된다(그 밖에는 서버 404). 데모 모드는 지원하지 않는다.
   */
  keyProbe(b: KeyProbeBody): Promise<KeyProbeResponse>;
  /** 금고 한도 공유 요청(D16, AI가 사용자 요청으로 만든 것). 데모 모드는 빈 목록 */
  limitRequests(): Promise<LimitRequest[]>;
  /** 한도(금고 정책)만 보낸다. 실행 키·주소록은 넣지 않는다(LimitShareBody가 strict) */
  shareLimits(id: string, body: LimitShareBody): Promise<void>;
  rejectLimits(id: string): Promise<void>;
  /** 이 계정에 연결된 AI 클라이언트(#95). 데모 모드는 빈 목록 */
  aiClients(): Promise<ConnectedAiClient[]>;
  /** AI 연결 끊기 1단계: 패스키 옵션을 받는다. 끊기는 2단계(aiClientRevokeVerify)에서 패스키 서명을 서버가 확인한 뒤에만 된다 */
  aiClientRevokeOptions(clientId: string): Promise<AiClientRevokeOptionsResponse>;
  aiClientRevokeVerify(body: AiClientRevokeVerifyRequest): Promise<AiClientRevokeVerifyResponse>;
}

/** 서버가 준 오류 본문({ error })에서 사용자에게 보일 문구를 고른다. 한국어 문구만 보여 주고 나머지는 상태 코드로 */
function serverError(out: unknown, fallback: string): Error | null {
  const e = out && typeof out === "object" && "error" in out ? (out as { error: unknown }).error : undefined;
  if (e === undefined) return null;
  return new Error(typeof e === "string" && /[가-힣]/.test(e) ? `${e}.` : fallback);
}

/** 기기 토큰이 폐기됨(다른 기기가 연결됨) 또는 없음 */
/** 키 추가(add_key)를 했는데 이 사용자의 가상 계정이 아직 없음(서버 409 + MOCK_NO_ACCOUNT) */
export class NoMockAccountError extends Error {
  constructor() {
    super(t("home.api.noMockAccount"));
    this.name = "NoMockAccountError";
  }
}

export class UnpairedError extends Error {
  /** replaced: 같은 계정이 다른 곳에서 로그인해 이 기기가 끊김 */
  constructor(
    message = t("home.api.unpaired"),
    readonly replaced = false,
  ) {
    super(message);
    this.name = "UnpairedError";
  }
}

/**
 * 401 본문으로 끊긴 이유를 사용자 말로 바꾼다. 같은 계정이 다른 곳에서 로그인·연결하면 서버가 device_replaced를 준다(4-1).
 */
export function unpairedFrom(body: unknown): UnpairedError {
  const r = DeviceReplacedError.safeParse(body);
  if (!r.success) return new UnpairedError(t("home.api.unpairedRevoked"));
  const when = fmtDateTime(r.data.replaced_at);
  // 기기 이름은 서버가 준 값(그대로 넣는다)
  const where = r.data.new_device ? t("home.api.elsewhereNamed", { name: r.data.new_device.name ?? t("home.link.unnamedDevice") }) : t("home.api.elsewhere");
  // 무엇을 누르면 되는지는 끊김 카드(ui/guide.ts replacedCard)가 이어서 안내한다
  return new UnpairedError(t("home.api.replaced", { when, where }), true);
}

export class HttpVaultApi implements VaultApi {
  readonly mode = "server" as const;
  constructor(
    private readonly origin: string,
    /** 기기 토큰(페어링으로 발급). 없으면 호출하지 않는다. */
    private readonly token: () => string | null,
  ) {}

  private async call(method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown, accept: number[] = []): Promise<unknown> {
    const token = this.token();
    if (!token) throw new UnpairedError();
    const res = await fetch(this.origin + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
    });
    if (res.status === 401) throw unpairedFrom(await res.json().catch(() => null));
    if (res.status === 429) throw new Error(t("home.api.tooMany"));
    if (!res.ok && !accept.includes(res.status)) throw new Error(t("home.api.serverError", { status: res.status }));
    return res.status === 204 ? null : res.json();
  }

  async pending() {
    return PendingResponse.parse(await this.call("GET", VAULT_API.pending)).approvals;
  }
  async submit(s: ExchangeSubmission) {
    return SubmitResponse.parse(await this.call("POST", VAULT_API.submit(s.approval_id), s));
  }
  async reject(id: string, body: RejectBody) {
    await this.call("POST", VAULT_API.reject(id), RejectBody.parse(body));
  }
  async pushSubscription(sub: PushSubscriptionBody) {
    await this.call("POST", VAULT_API.pushSubscription, PushSubscriptionBody.parse(sub));
  }
  async pushKey() {
    return PushKeyResponse.parse(await this.call("GET", VAULT_API.pushKey)).publicKey;
  }
  async readKeyStatus() {
    return ReadKeyStatus.parse(await this.call("GET", VAULT_API.readKey));
  }
  async putReadKey(body: ReadKeyBody) {
    // 422: 서버 권한 탐침이 거부함(사유 코드)
    return ReadKeyResult.parse(await this.call("PUT", VAULT_API.readKey, ReadKeyBody.parse(body), [422]));
  }
  async deleteReadKey() {
    await this.call("DELETE", VAULT_API.readKey);
  }
  async syncAddressBook(entries: AddressBookEntry[]) {
    await this.call("PUT", VAULT_API.addressBook, AddressBookSync.parse({ entries }));
  }
  async markWhitelistRegistered() {
    await this.call("POST", VAULT_API.onboarding, { whitelist_registered: true });
  }
  async renameAccount(name: string) {
    return AccountNameResponse.parse(await this.call("POST", VAULT_API.accountName, AccountNameUpdate.parse({ name })));
  }
  async onboardingStatus() {
    // ?ext=1: 새 표시용 필드(ai_client_names, server_limits)를 달라고 요청한다. 캐시된 이전 금고는 이 값을 붙이지 않으므로
    // 서버가 새 필드를 보내지 않고, strict 스키마 파싱(로그인 중 storedTokenActive 포함)이 깨지지 않는다.
    return OnboardingStatus.parse(await this.call("GET", `${VAULT_API.onboarding}?ext=1`));
  }
  async registerMockAccount(accessKey: string, secret: string, opts: MockAccountOptions = {}) {
    const body: MockAccountBody = {
      access_key: accessKey,
      secret,
      ...(opts.withdrawAddresses ? { withdraw_addresses: opts.withdrawAddresses } : {}),
      ...(opts.permissions ? { permissions: opts.permissions } : {}),
      ...(opts.addKey ? { add_key: true } : {}),
    };
    // 409는 본문으로 이유를 가린다: 가상 계정이 없을 때만 NoMockAccountError(호출자가 계정을 새로 만들지 정한다)
    const out = await this.call("POST", VAULT_API.mockAccount, MockAccountBody.parse(body), [409]);
    if (out === null) return;
    const reason = typeof out === "object" && "error" in out ? (out as { error: unknown }).error : undefined;
    if (reason === MOCK_NO_ACCOUNT) throw new NoMockAccountError();
    throw new Error(t("home.api.serverError", { status: 409 }));
  }
  async removeMockKey(accessKey: string) {
    await this.call("POST", VAULT_API.mockKeyRemove, MockKeyRemoveBody.parse({ access_key: accessKey }));
  }
  async keyProbe(b: KeyProbeBody) {
    return KeyProbeResponse.parse(await this.call("POST", VAULT_API.keyProbe, KeyProbeBody.parse(b)));
  }
  async limitRequests() {
    return LimitRequestsResponse.parse(await this.call("GET", VAULT_API.limitRequests)).requests;
  }
  async shareLimits(id: string, body: LimitShareBody) {
    await this.call("POST", VAULT_API.limitRequestShare(id), LimitShareBody.parse(body));
  }
  async rejectLimits(id: string) {
    await this.call("POST", VAULT_API.limitRequestReject(id), {});
  }
  async aiClients() {
    return ConnectedAiClientsResponse.parse(await this.call("GET", VAULT_API.aiClients)).clients;
  }
  async aiClientRevokeOptions(clientId: string) {
    // 404(이미 끊김)·400은 서버 문구를 그대로 보여 준다
    const out = await this.call("POST", VAULT_API.aiClientRevokeOptions, AiClientRevokeOptionsRequest.parse({ client_id: clientId }), [400, 404]);
    const err = serverError(out, t("home.api.revokeStartFailed"));
    if (err) throw err;
    return AiClientRevokeOptionsResponse.parse(out);
  }
  async aiClientRevokeVerify(body: AiClientRevokeVerifyRequest) {
    // 400(패스키 확인 실패·flow 만료), 403(다른 계정의 패스키)은 서버 문구를 그대로 보여 준다
    const out = await this.call("POST", VAULT_API.aiClientRevokeVerify, AiClientRevokeVerifyRequest.parse(body), [400, 403]);
    const err = serverError(out, t("home.api.revokeFailed"));
    if (err) throw err;
    return AiClientRevokeVerifyResponse.parse(out);
  }
}

/** 페어링: 1회용 코드 → 기기 토큰. 인증 없음. */
export async function pairDevice(origin: string, code: string, deviceName: string, fetchFn: typeof fetch = fetch): Promise<DeviceLink> {
  const res = await fetchFn(origin + VAULT_API.pair, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: normalizePairCode(code), device_name: deviceName.slice(0, 64) }),
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
  });
  if (res.status === 429) throw new Error(t("home.api.pairTooMany"));
  if (!res.ok) throw new Error(t("home.api.pairBad"));
  const r = PairResponse.parse(await res.json());
  return { serverOrigin: origin, token: r.device_token, userHint: r.user_hint, pairedAt: new Date().toISOString() };
}

export function deviceName(): string {
  const ua = navigator.userAgent;
  if (/Android/i.test(ua)) return "Android";
  if (/iPhone|iPad/i.test(ua)) return "iPhone";
  if (/Mac/i.test(ua)) return "Mac";
  if (/Windows/i.test(ua)) return "Windows";
  return "금고 기기";
}

/**
 * 데모 어댑터: 서버 없이 금고 흐름을 확인한다(M2). 요청은 이 기기에서 만들고,
 * 제출은 거래소로 보내지 않고 서버 재검증(MEXC parseAndCompare, 업비트 parseAndCompareUpbit)만 흉내 낸다.
 */
export interface DemoWithdrawInput {
  coin: string;
  netWork: string;
  to_label: string;
  address: string;
  amount: string;
}
export interface DemoSpotInput {
  symbol: string;
  side: "BUY" | "SELL";
  quoteOrderQty?: string;
  quantity?: string;
}

export interface DemoUpbitWithdrawInput {
  currency: string;
  net_type: string;
  to_label: string;
  address: string;
  secondary_address?: string;
  amount: string;
}
/** 업비트 시장가: 매수는 원화 총액(price), 매도는 코인 수량(volume) */
export type DemoUpbitOrderInput = { market: string; side: "bid"; price: string } | { market: string; side: "ask"; volume: string };

export interface DemoResult {
  submission: ExchangeSubmission;
  response: SubmitResponse;
}

const DEMO_KEY = "aid-vault-demo-pending";
const TTL_MS = 5 * 60_000;
/** 업비트 승인은 만료 상한이 짧다(JWT에 유효 시간이 없음, UPBIT_MAX_APPROVAL_TTL_SEC) */
const UPBIT_TTL_MS = UPBIT_MAX_APPROVAL_TTL_SEC * 1000;

export class DemoVaultApi implements VaultApi {
  readonly mode = "demo" as const;
  lastResult: DemoResult | null = null;
  private items: ExchangeApprovalRequest[] = [];

  constructor() {
    try {
      const raw = sessionStorage.getItem(DEMO_KEY);
      if (raw) this.items = PendingResponse.parse({ approvals: JSON.parse(raw) }).approvals;
    } catch {
      this.items = [];
    }
  }

  private save() {
    try {
      sessionStorage.setItem(DEMO_KEY, JSON.stringify(this.items));
    } catch {
      /* 저장 실패는 데모에서 무시 */
    }
  }

  private base(ttl = TTL_MS) {
    const id = `apv_demo${b64u(randomBytes(6)).replace(/[-_]/g, "x")}`;
    const now = Date.now();
    return { approval_id: id, exchange: "mexc" as const, created_at: new Date(now).toISOString(), expires_at: new Date(now + ttl).toISOString() };
  }

  createUpbitWithdraw(i: DemoUpbitWithdrawInput, intent?: string): UpbitApprovalRequest {
    const a = UpbitApprovalRequest.parse({
      ...this.base(UPBIT_TTL_MS),
      exchange: "upbit",
      kind: "withdraw",
      params: { ...i, transaction_type: "default" },
      display: { fee: t("home.api.demoFee"), first_time_address: false },
      intent_text: intent,
    });
    this.items.push(a);
    this.save();
    return a;
  }

  createUpbitOrder(i: DemoUpbitOrderInput, intent?: string): UpbitApprovalRequest {
    const b = this.base(UPBIT_TTL_MS);
    const a = UpbitApprovalRequest.parse({
      ...b,
      exchange: "upbit",
      kind: "spot_order",
      params: { ...i, ord_type: i.side === "bid" ? "price" : "market", identifier: clientOrderId(b.approval_id) },
      intent_text: intent,
    });
    this.items.push(a);
    this.save();
    return a;
  }

  createWithdraw(i: DemoWithdrawInput, intent?: string): ApprovalRequest {
    const b = this.base();
    const a = ApprovalRequest.parse({
      ...b,
      kind: "withdraw",
      params: { ...i, withdrawOrderId: clientOrderId(b.approval_id) },
      display: { fee: t("home.api.demoFee"), first_time_address: false },
      intent_text: intent,
    });
    this.items.push(a);
    this.save();
    return a;
  }

  createSpot(i: DemoSpotInput, intent?: string): ApprovalRequest {
    const b = this.base();
    const a = ApprovalRequest.parse({
      ...b,
      kind: "spot_order",
      params: { ...i, type: "MARKET", newClientOrderId: clientOrderId(b.approval_id) },
      intent_text: intent,
    });
    this.items.push(a);
    this.save();
    return a;
  }

  async pending() {
    const now = Date.now();
    // 만료 후 1분이 지나면 목록에서 뺀다(만료 표시를 볼 시간은 둔다)
    this.items = this.items.filter((a) => Date.parse(a.expires_at) + 60_000 > now);
    this.save();
    return [...this.items];
  }

  async submit(s: ExchangeSubmission): Promise<SubmitResponse> {
    const a = this.items.find((x) => x.approval_id === s.approval_id);
    let response: SubmitResponse;
    if (!a) {
      response = { approval_id: s.approval_id, status: "rejected_by_server", detail: t("home.api.demoMissing") };
    } else {
      // 서버 재검증 흉내: 거래소별 재검증 함수를 그대로 쓴다(형식이 승인의 거래소와 다르면 거부)
      const r =
        a.exchange === "upbit"
          ? "authorization" in s
            ? await parseAndCompareUpbit(s.authorization, a, { accessKey: s.access_key, now: Date.now() })
            : { ok: false as const, reason: "submission_format" }
          : "query" in s
            ? parseAndCompare(s.query, a, { now: Date.now() })
            : { ok: false as const, reason: "submission_format" };
      response = r.ok
        ? { approval_id: s.approval_id, status: "sent", detail: t("home.api.demoPassed") }
        : { approval_id: s.approval_id, status: "rejected_by_server", detail: t("home.api.demoFailed", { reason: `${r.reason}${"key" in r && r.key ? ` (${r.key})` : ""}` }) };
      this.items = this.items.filter((x) => x.approval_id !== s.approval_id);
      this.save();
    }
    this.lastResult = { submission: s, response };
    return response;
  }

  async reject(id: string) {
    this.items = this.items.filter((x) => x.approval_id !== id);
    this.save();
  }

  async pushSubscription() {
    /* 데모: 서버가 없으므로 저장하지 않는다 */
  }
  async pushKey() {
    return null;
  }
  async readKeyStatus(): Promise<ReadKeyStatus> {
    return { registered: false };
  }
  async putReadKey(): Promise<ReadKeyResult> {
    return { ok: false, reason: "probe_inconclusive" };
  }
  async deleteReadKey() {
    /* 데모: 서버 없음 */
  }
  async syncAddressBook() {
    /* 데모: 서버 없음 */
  }
  async markWhitelistRegistered() {
    /* 데모: 서버 없음 */
  }
  async renameAccount(): Promise<AccountNameResponse> {
    throw new Error(t("home.api.demoNoAccount"));
  }
  async onboardingStatus() {
    return null;
  }
  async registerMockAccount() {
    /* 데모: 서버 없음 */
  }
  async removeMockKey() {
    /* 데모: 서버 없음 */
  }
  async keyProbe(): Promise<KeyProbeResponse> {
    throw new Error(t("home.api.demoNoProbe"));
  }
  async limitRequests(): Promise<LimitRequest[]> {
    return [];
  }
  async shareLimits() {
    /* 데모: 서버 없음 */
  }
  async rejectLimits() {
    /* 데모: 서버 없음 */
  }
  async aiClients(): Promise<ConnectedAiClient[]> {
    return [];
  }
  async aiClientRevokeOptions(): Promise<AiClientRevokeOptionsResponse> {
    throw new Error(t("home.api.demoNoAi"));
  }
  async aiClientRevokeVerify(): Promise<AiClientRevokeVerifyResponse> {
    throw new Error(t("home.api.demoNoAi"));
  }
}

export function createApi(device: () => DeviceLink | null): VaultApi {
  if (!__SERVER_ORIGIN__) return new DemoVaultApi();
  return new HttpVaultApi(__SERVER_ORIGIN__, () => device()?.token ?? null);
}

export const SERVER_MODE = (): boolean => !!__SERVER_ORIGIN__;
