import { z } from "zod";
import { AccountBrief } from "./account.js";
import { ApprovalId, ExchangeApprovalRequest } from "./approval.js";
import { AddressBookEntry, VaultPolicy } from "./vault-policy.js";

/**
 * 금고 ↔ 서버 API 계약. M3 서버가 구현하고, 금고(HttpVaultApi)가 호출한다.
 * 인증: `Authorization: Bearer <기기 토큰>` (등록 시 발급, M3). 서명 제출은 그 approval의 소유자 기기만 가능.
 */

export const VAULT_API = {
  pending: "/vault/approvals/pending",
  submit: (id: string) => `/vault/approvals/${encodeURIComponent(id)}/submit`,
  reject: (id: string) => `/vault/approvals/${encodeURIComponent(id)}/reject`,
  pushSubscription: "/vault/push-subscription",
  /** 서버 VAPID 공개키(applicationServerKey). 기기 토큰 인증 */
  pushKey: "/vault/push-key",
  /** 조회 키(D7, 읽기 전용): PUT 등록(서버가 권한 탐침), GET 상태, DELETE 삭제 */
  readKey: "/vault/read-key",
  /** 인증 없음. 1회용 페어링 코드로 기기 토큰을 받는다. */
  pair: "/vault/pair",
  /**
   * 인증 없음. 금고 안에서 계정 가입·로그인(패스키 1개로 계정 + 금고 PRF).
   * options가 flow_id와 WebAuthn 옵션을 주고, verify가 그 flow_id(1회용, 3분)로 검증한 뒤 기기 토큰(PairResponse)을 준다.
   */
  accountRegisterOptions: "/vault/account/register/options",
  accountRegisterVerify: "/vault/account/register/verify",
  accountLoginOptions: "/vault/account/login/options",
  accountLoginVerify: "/vault/account/login/verify",
  /**
   * 인증 없음. 로그인 verify가 409(LoginReplaceRequired)를 돌려준 뒤, 사용자가 "이 기기로 바꾸기"를 고르면
   * 그 confirm_id(1회용, 3분)로 기기 토큰을 받는다. 이때 기존 금고 기기 연결이 끊긴다(사용자당 1대).
   */
  accountLoginReplace: "/vault/account/login/replace",
  /**
   * 인증 없음(금고 origin만). AI 플러그인 연결(OAuth) 동의를 금고 안에서 한다(#93: 금고가 GitHub Pages면 aid 웹은 패스키 rpId 밖).
   * options(연결 요청 id → 요청 정보 + 패스키 옵션) → verify(이 연결용 패스키 로그인 → 어느 계정인지 + confirm_id) → decide(허용·거부 → 돌아갈 주소).
   * 금고 기기 토큰은 쓰지 않는다(PC 브라우저처럼 금고를 연결하지 않은 곳에서도 동의할 수 있어야 한다). flow·confirm_id는 1회용, 3분.
   */
  oauthConsentOptions: "/vault/oauth/consent/options",
  oauthConsentVerify: "/vault/oauth/consent/verify",
  oauthConsentDecide: "/vault/oauth/consent/decide",
  /**
   * 기기 토큰 인증. 연결된 AI 클라이언트 목록(#95). aid 웹 `/account`를 쓸 수 없는 구성(금고가 GitHub Pages)에서도
   * 사용자가 잘못 허용한 AI 연결을 직접 끊을 수 있게 한다.
   */
  aiClients: "/vault/ai-clients",
  /**
   * 기기 토큰 인증 + 패스키. 연결 끊기(#95): options(끊을 클라이언트 → flow_id + 패스키 옵션) → verify(같은 계정의 패스키 서명 → 끊기).
   * 기기 토큰만으로는 끊을 수 없다(지문·얼굴 인증 뒤에만). flow는 1회용, 3분.
   */
  aiClientRevokeOptions: "/vault/ai-clients/revoke/options",
  aiClientRevokeVerify: "/vault/ai-clients/revoke/verify",
  addressBook: "/vault/address-book",
  onboarding: "/vault/onboarding",
  /** 기기 토큰 인증. 계정 이름 변경(동의 화면·금고·AI 응답에 보이는 이름). 응답에 새 패스키 표시 이름을 준다 */
  accountName: "/vault/account-name",
  /** 인증 없음. 서버 환경(모의 거래소 여부). 금고가 가입 전에도 모의 안내를 보여 주려고 쓴다. */
  info: "/vault/info",
  /**
   * 인증 없음. 서버 모드(real = 실제 모드 AID_MODE=production, test = 개발·테스트 모드). 금고 맨 위 배지를 정한다(#124).
   * info와 따로 둔다: 이전 금고는 info 응답을 엄격하게 검사해서 필드를 더하면 모의 거래소 표시가 깨진다.
   */
  infoMode: "/vault/info/mode",
  /** 모의 거래소 전용. 금고가 만든 더미 실행 키를 모의 거래소 계정으로 등록한다(실제 MEXC 모드에서는 404). */
  mockAccount: "/vault/mock-account",
  mockKeyRemove: "/vault/mock-account/remove-key",
  /**
   * 키 권한 탐침 전달(#44, 설계 v2 D39). 금고가 기능표 목록대로 만들고 서명한 탐침 묶음(KeyProbeBody)을 서버가 검사한 뒤 그대로 전송하고,
   * 거래소의 상태 코드·본문을 해석 없이 돌려준다(KeyProbeResponse). 서명 재사용 실측 전이라 가상거래소 모드에서만 열린다(그 밖에는 404).
   */
  keyProbe: "/vault/key-probe",
  /**
   * 금고 한도 공유(D16, 선택). 사용자가 AI에게 한도를 물으면 서버가 요청을 만들고, 금고가 지문으로 열어 보낼지 고른다.
   * 서버는 값을 저장하지 않고 AI에게 한 번 전달한 뒤 지운다. 값은 안내용이고 집행은 금고가 한다.
   */
  limitRequests: "/vault/limit-requests",
  limitRequestShare: (id: string) => `/vault/limit-requests/${encodeURIComponent(id)}/share`,
  limitRequestReject: (id: string) => `/vault/limit-requests/${encodeURIComponent(id)}/reject`,
  /**
   * 기기 토큰 인증. 계정 설정(비밀 아님): GET 지금 값, PUT 바꾸기(VaultPreferencesUpdate). 지금은 기본 보관 방식 하나다
   * (docs/broker-link-contract.md §4). 생체 인증은 요구하지 않는다: 계획마다 금고 승인 화면이 보관 방식을 보여 주고 사람이 승인한다
   */
  preferences: "/vault/preferences",
} as const;

/**
 * 기본 보관 방식(거래소 간 자동 아비트리지, docs/broker-link-contract.md §4): ask = 매번 묻기(기본), vault = 폰에만 두기, broker = 키 맡기기.
 * plan_cex_arb에서 사용자가 보관 방식을 말하지 않았을 때만 쓴다. 그 방식을 지금 쓸 수 없으면 쓸 수 있는 쪽을 쓰거나(하나뿐일 때) 묻는다(둘 다 될 때)
 */
export const DEFAULT_CUSTODY = ["ask", "vault", "broker"] as const;
export const DefaultCustody = z.enum(DEFAULT_CUSTODY);
export type DefaultCustody = z.infer<typeof DefaultCustody>;

/** GET·PUT /vault/preferences 응답 */
export const VaultPreferences = z.strictObject({ default_custody: DefaultCustody });
export type VaultPreferences = z.infer<typeof VaultPreferences>;
/** PUT /vault/preferences 본문 */
export const VaultPreferencesUpdate = z.strictObject({ default_custody: DefaultCustody });
export type VaultPreferencesUpdate = z.infer<typeof VaultPreferencesUpdate>;

/**
 * 페어링 코드: 사람이 입력하는 8자리(헷갈리는 0·O·1·I 제외) 또는 리디렉트로 전달하는 43자 토큰.
 * 둘 다 1회용, 10분. 서버는 해시만 저장한다.
 */
export const PairCode = z.union([z.string().regex(/^[A-HJ-NP-Z2-9]{8}$/), z.string().regex(/^[A-Za-z0-9_-]{43}$/)]);

export function normalizePairCode(input: string): string {
  const t = input.trim();
  return t.length === 43 ? t : t.replace(/[\s-]/g, "").toUpperCase();
}

export const PairRequest = z.strictObject({
  code: PairCode,
  device_name: z.string().min(1).max(64),
});
export type PairRequest = z.infer<typeof PairRequest>;

export const PairResponse = z.strictObject({
  device_token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  user_hint: z.string().max(64),
});
export type PairResponse = z.infer<typeof PairResponse>;

/** 초대 코드: 10자(사람 입력, 하이픈·공백·대소문자 허용). 서버가 정규화한다. */
export const InviteCode = z.string().trim().min(10).max(16).regex(/^[A-Za-z0-9\s-]+$/);

/** 금고 계정 흐름 id(서버 메모리, 1회용, 3분) */
export const AccountFlowId = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const AccountRegisterOptionsRequest = z.strictObject({
  invite: InviteCode,
  name: z.string().trim().max(40).optional(),
});
export type AccountRegisterOptionsRequest = z.infer<typeof AccountRegisterOptionsRequest>;

export const AccountLoginOptionsRequest = z.strictObject({});
export type AccountLoginOptionsRequest = z.infer<typeof AccountLoginOptionsRequest>;

/**
 * options 응답. options는 @simplewebauthn이 만든 WebAuthn JSON 옵션이다(PublicKeyCredentialCreation/RequestOptionsJSON).
 * 금고는 challenge·rp.id만 확인하고 나머지는 브라우저가 검사한다.
 */
export const AccountOptionsResponse = z.strictObject({
  flow_id: AccountFlowId,
  options: z.looseObject({ challenge: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/) }),
});
export type AccountOptionsResponse = z.infer<typeof AccountOptionsResponse>;

const B64u = z.string().regex(/^[A-Za-z0-9_-]*$/).max(16_384);

/**
 * 금고가 서버로 보내는 WebAuthn 응답(JSON 직렬화).
 * PRF 출력은 기기 밖으로 나가면 안 된다. clientExtensionResults.prf에는 enabled만 허용하고 results가 있으면 거부한다.
 */
const ClientExtensionResults = z.looseObject({
  prf: z.strictObject({ enabled: z.boolean().optional() }).optional(),
});

export const RegistrationResponseBody = z.strictObject({
  id: B64u.min(1),
  rawId: B64u.min(1),
  type: z.literal("public-key"),
  authenticatorAttachment: z.enum(["platform", "cross-platform"]).optional(),
  clientExtensionResults: ClientExtensionResults,
  response: z.strictObject({
    clientDataJSON: B64u,
    attestationObject: B64u,
    authenticatorData: B64u.optional(),
    transports: z.array(z.string().max(32)).max(8).optional(),
    publicKeyAlgorithm: z.number().int().optional(),
    publicKey: B64u.optional(),
  }),
});
export type RegistrationResponseBody = z.infer<typeof RegistrationResponseBody>;

export const AuthenticationResponseBody = z.strictObject({
  id: B64u.min(1),
  rawId: B64u.min(1),
  type: z.literal("public-key"),
  authenticatorAttachment: z.enum(["platform", "cross-platform"]).optional(),
  clientExtensionResults: ClientExtensionResults,
  response: z.strictObject({
    clientDataJSON: B64u,
    authenticatorData: B64u,
    signature: B64u,
    userHandle: B64u.optional(),
  }),
});
export type AuthenticationResponseBody = z.infer<typeof AuthenticationResponseBody>;

export const AccountRegisterVerifyRequest = z.strictObject({
  flow_id: AccountFlowId,
  response: RegistrationResponseBody,
  device_name: z.string().min(1).max(64),
});
export type AccountRegisterVerifyRequest = z.infer<typeof AccountRegisterVerifyRequest>;

export const AccountLoginVerifyRequest = z.strictObject({
  flow_id: AccountFlowId,
  response: AuthenticationResponseBody,
  device_name: z.string().min(1).max(64),
});
export type AccountLoginVerifyRequest = z.infer<typeof AccountLoginVerifyRequest>;

/** 연결된 금고 기기의 공개 정보(이름·연결 시각). 기기를 바꾸기 전 사용자에게 보여 준다 */
export const VaultDeviceBrief = z.strictObject({ name: z.string().max(64).nullable(), created_at: z.string() });
export type VaultDeviceBrief = z.infer<typeof VaultDeviceBrief>;

/**
 * 로그인 verify의 409 응답: 이 계정에 이미 연결된 금고 기기가 있어 바로 바꾸지 않았다.
 * 패스키 확인은 끝났으므로, 금고는 다시 인증하지 않고 confirm_id로 accountLoginReplace를 부른다.
 */
export const LoginReplaceRequired = z.strictObject({
  error: z.literal("device_exists"),
  existing_device: VaultDeviceBrief,
  confirm_id: AccountFlowId,
});
export type LoginReplaceRequired = z.infer<typeof LoginReplaceRequired>;

export const AccountLoginReplaceRequest = z.strictObject({
  confirm_id: AccountFlowId,
  device_name: z.string().min(1).max(64),
});
export type AccountLoginReplaceRequest = z.infer<typeof AccountLoginReplaceRequest>;

/** OAuth 연결 요청 id(서버가 authorize에서 만든 무작위 43자, 10분). 금고 주소 `#/consent/<id>`로 전달된다 */
export const OAuthRequestId = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** 동의 화면에 보이는 연결 요청 정보. 이름은 AI 앱이 등록한 값이라 그대로 믿지 않고 돌아갈 곳(호스트)을 함께 보여 준다 */
export const OAuthClientBrief = z.strictObject({
  name: z.string().min(1).max(200),
  redirect_host: z.string().min(1).max(260),
});
export type OAuthClientBrief = z.infer<typeof OAuthClientBrief>;

export const OAuthConsentOptionsRequest = z.strictObject({ req: OAuthRequestId });
export type OAuthConsentOptionsRequest = z.infer<typeof OAuthConsentOptionsRequest>;

export const OAuthConsentOptionsResponse = z.strictObject({
  flow_id: AccountFlowId,
  options: AccountOptionsResponse.shape.options,
  client: OAuthClientBrief,
});
export type OAuthConsentOptionsResponse = z.infer<typeof OAuthConsentOptionsResponse>;

export const OAuthConsentVerifyRequest = z.strictObject({
  flow_id: AccountFlowId,
  response: AuthenticationResponseBody,
});
export type OAuthConsentVerifyRequest = z.infer<typeof OAuthConsentVerifyRequest>;

/** 패스키 로그인 결과: 어느 계정으로 연결하는지 보여 주고 허용·거부를 받는다(다른 계정으로 조용히 연결되지 않게) */
export const OAuthConsentVerifyResponse = z.strictObject({
  confirm_id: AccountFlowId,
  client: OAuthClientBrief,
  account: AccountBrief,
});
export type OAuthConsentVerifyResponse = z.infer<typeof OAuthConsentVerifyResponse>;

export const OAuthConsentDecideRequest = z.strictObject({
  confirm_id: AccountFlowId,
  allow: z.boolean(),
});
export type OAuthConsentDecideRequest = z.infer<typeof OAuthConsentDecideRequest>;

export const OAuthConsentDecideResponse = z.strictObject({ redirect: z.string().min(1).max(4096) });
export type OAuthConsentDecideResponse = z.infer<typeof OAuthConsentDecideResponse>;

/** OAuth 클라이언트 id(동적 등록 때 서버가 만든 값, 공개 값이다) */
export const OAuthClientId = z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/);

/**
 * 연결된 AI 클라이언트 1개(#95). 유효한(폐기되지 않고 만료 전인) 갱신 토큰이 있는 클라이언트만 들어간다.
 * name·redirect_hosts는 AI 앱이 등록 때 보낸 값이라 그대로 믿지 않는다: 금고는 textContent로만 보여 준다.
 * connected_at: 이 연결(지금 살아 있는 토큰 묶음)을 처음 허용한 시각. last_used_at: 그 토큰으로 MCP를 부르거나 토큰을 갱신한 마지막 시각
 * (MCP 호출은 토큰의 last_used_at을 1분 간격으로 기록하고, 갱신 시각은 새 토큰의 발급 시각(created_at)으로 반영된다).
 */
export const ConnectedAiClient = z.strictObject({
  client_id: OAuthClientId,
  name: z.string().min(1).max(80),
  redirect_hosts: z.array(z.string().min(1).max(260)).max(5),
  connected_at: z.string().max(40),
  last_used_at: z.string().max(40),
});
export type ConnectedAiClient = z.infer<typeof ConnectedAiClient>;

export const ConnectedAiClientsResponse = z.strictObject({ clients: z.array(ConnectedAiClient).max(50) });
export type ConnectedAiClientsResponse = z.infer<typeof ConnectedAiClientsResponse>;

export const AiClientRevokeOptionsRequest = z.strictObject({ client_id: OAuthClientId });
export type AiClientRevokeOptionsRequest = z.infer<typeof AiClientRevokeOptionsRequest>;

export const AiClientRevokeOptionsResponse = z.strictObject({
  flow_id: AccountFlowId,
  options: AccountOptionsResponse.shape.options,
  client: ConnectedAiClient,
});
export type AiClientRevokeOptionsResponse = z.infer<typeof AiClientRevokeOptionsResponse>;

export const AiClientRevokeVerifyRequest = z.strictObject({
  flow_id: AccountFlowId,
  response: AuthenticationResponseBody,
});
export type AiClientRevokeVerifyRequest = z.infer<typeof AiClientRevokeVerifyRequest>;

/** revoked_tokens: 이번에 무효로 만든 토큰(액세스·갱신) 수 */
export const AiClientRevokeVerifyResponse = z.strictObject({ revoked_tokens: z.number().int().min(0) });
export type AiClientRevokeVerifyResponse = z.infer<typeof AiClientRevokeVerifyResponse>;

/**
 * 동의 뒤 이동할 주소 검사(금고 쪽). 서버는 신뢰 경계 밖이므로, 서버가 준 주소라도 https 또는 루프백 http만 따라간다
 * (서버의 동적 등록 규칙과 같음). javascript:·data: 같은 주소로 금고 출처에서 이동하지 않는다.
 */
export function safeOAuthRedirect(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (u.username || u.password) return null;
    if (u.protocol === "https:") return u.href;
    if (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]")) return u.href;
    return null;
  } catch {
    return null;
  }
}

/**
 * 폐기된 기기 토큰으로 요청했을 때의 401 본문. 다른 곳에서 로그인(또는 페어링)해 이 기기 연결이 끊긴 경우다.
 * 새 기기의 이름·시각만 알려 준다(토큰 소유자 = 같은 계정의 예전 기기이므로 계정 밖 정보는 아니다).
 */
export const DeviceReplacedError = z.strictObject({
  error: z.literal("device_replaced"),
  replaced_at: z.string(),
  new_device: VaultDeviceBrief.nullable(),
});
export type DeviceReplacedError = z.infer<typeof DeviceReplacedError>;

/**
 * 주소록 공개 사본. 금고가 원본(암호문 안)이고, 서버는 라벨 → 주소 해석에만 쓴다(D9). 전체 교체.
 * 메모(secondary_address)·거래소(exchange)도 서버 저장소에 함께 둔다(서버는 그 거래소용 지갑으로만 출금 요청을 만든다).
 * 거래소별 지갑 1개 제한은 금고가 집행한다(업비트: 온보딩·봉투 저장·checkApproval). 서버 사본은 금고 주소록을 그대로 받는다.
 * 빈 목록은 "모두 지움"이다(#128: 금고 설정에서 주소를 모두 지우면 서버 사본도 비운다).
 */
export const AddressBookSync = z.strictObject({
  entries: z.array(AddressBookEntry).max(50),
});
export type AddressBookSync = z.infer<typeof AddressBookSync>;

/**
 * none = 거래소 설정 없음(#128, 새 서버의 기본), mexc = 실제 MEXC 어댑터.
 * mock(MEXC형 모의)·mock-upbit(업비트형 모의)는 제품 서버에서 뺐다(테스트 대역만). 금고 가입 개편 PR에서 금고 화면과 함께 정리한다.
 */
export const ExchangeKind = z.enum(["none", "mock", "mock-upbit", "mexc"]);
export type ExchangeKind = z.infer<typeof ExchangeKind>;

export const ServerInfo = z.strictObject({ exchange: ExchangeKind });
export type ServerInfo = z.infer<typeof ServerInfo>;
/** 서버 모드(VAULT_API.infoMode). 표시용이다: 금고는 이 값으로 서명·검사 판단을 바꾸지 않는다 */
export const ServerModeInfo = z.strictObject({ mode: z.enum(["real", "test"]) });
export type ServerModeInfo = z.infer<typeof ServerModeInfo>;

/** 모의 실행 키 접두어. 이 접두어가 없는 키는 서버가 받지 않는다(진짜 키가 서버로 가는 실수를 막는다, 규칙 1). */
export const MOCK_KEY_PREFIX = "mock-";

/**
 * 모의 업비트 출금 허용 주소(실제 업비트에서는 사용자가 업비트 웹에서 등록한다). 모의 업비트에서만 받고, MEXC형 모의에서는 거부한다.
 * 금고의 "가상거래소(테스트)로 시작하기"가 테스트 지갑 주소를 이 계정의 출금 허용 주소로 함께 등록한다.
 */
export const MockWithdrawAddress = z.strictObject({
  currency: z.string().regex(/^[A-Z0-9]{1,20}$/),
  net_type: z.string().regex(/^[A-Z0-9_-]{1,32}$/),
  address: z.string().regex(/^[A-Za-z0-9:._-]{1,128}$/),
  secondary_address: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/).optional(),
});
export type MockWithdrawAddress = z.infer<typeof MockWithdrawAddress>;

/**
 * 가상거래소 테스트 키의 권한(D18·D38 시험용). 조회 / 거래 / 출금, 조합 가능.
 * 권한을 주지 않은 요청은 가상거래소가 실제 거래소처럼 권한 오류로 거부한다.
 */
export const MOCK_KEY_PERMISSIONS = ["read", "trade", "withdraw"] as const;
export const MockKeyPermission = z.enum(MOCK_KEY_PERMISSIONS);
export type MockKeyPermission = z.infer<typeof MockKeyPermission>;
export const MockKeyPermissions = z
  .array(MockKeyPermission)
  .min(1)
  .max(MOCK_KEY_PERMISSIONS.length)
  .refine((a) => new Set(a).size === a.length, "duplicate permission");

/**
 * 권한 필드가 없는 키(기존 가상거래소 계정·키)만 모든 권한으로 본다.
 * 빈 배열은 권한 없음이다(파일이 손상돼도 권한이 넓어지지 않게, 실패 시 닫힘).
 */
export function mockKeyPermissions(p: readonly MockKeyPermission[] | undefined): MockKeyPermission[] {
  return p === undefined ? [...MOCK_KEY_PERMISSIONS] : MOCK_KEY_PERMISSIONS.filter((x) => p.includes(x));
}

export const MockAccountBody = z
  .strictObject({
    access_key: z.string().regex(/^mock-[A-Za-z0-9_-]{16,64}$/),
    secret: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/),
    withdraw_addresses: z.array(MockWithdrawAddress).max(10).optional(),
    /** 없으면 모든 권한(기존 금고와 호환) */
    permissions: MockKeyPermissions.optional(),
    /** true면 이 사용자의 기존 가상 계정에 키를 하나 더 붙인다(같은 잔고, 키 여러 개). 없으면 계정을 새로 만든다(기존 동작) */
    add_key: z.boolean().optional(),
  })
  .refine((b) => !(b.add_key && b.withdraw_addresses), "withdraw_addresses cannot be used with add_key");
export type MockAccountBody = z.infer<typeof MockAccountBody>;

/** add_key인데 이 사용자의 가상 계정이 없을 때 서버가 409 본문 error에 넣는 값. 금고는 이 값일 때만 계정을 새로 만든다(#45) */
export const MOCK_NO_ACCOUNT = "no mock account";

/** 모의 거래소 전용(#45): 금고에서 교체·삭제한 연습용 키를 가상 계정에서도 지운다. 조회 전용 키와 마지막 실행 키는 지우지 않는다 */
export const MockKeyRemoveBody = z.strictObject({ access_key: z.string().regex(/^mock-[A-Za-z0-9_-]{16,64}$/) });
export type MockKeyRemoveBody = z.infer<typeof MockKeyRemoveBody>;

/** GET onboarding: 금고 홈 준비 상태 체크리스트. MCP onboarding_status와 같은 기준이다. */
export const OnboardingStatus = z.strictObject({
  exchange: ExchangeKind,
  push_enabled: z.boolean(),
  address_book: z.number().int().min(0),
  read_key: z.boolean(),
  /** 조회 키가 필요한지(실제 MEXC, 모의 업비트: 출금 허용 주소 대조에 필요. MEXC형 모의 거래소는 불필요) */
  read_key_required: z.boolean(),
  /** 연결된 AI 클라이언트 수(유효한 OAuth 토큰 기준) */
  ai_clients: z.number().int().min(0),
  /**
   * 연결된 AI 클라이언트 이름(OAuth 클라이언트 등록 때 AI 앱이 보낸 client_name, 예: "Claude"). 표시용이다.
   * AI 앱이 정한 값이라 믿지 않는다: 금고는 textContent로만 보여 주고 판단에 쓰지 않는다. 이전 서버는 보내지 않는다.
   */
  ai_client_names: z.array(z.string().max(80)).max(20).optional(),
  /** 서버 한도(USD, AI가 요청할 수 있는 상한). 금고 한도와 별개이며 안내용이다. 이전 서버는 보내지 않는다 */
  server_limits: z.strictObject({ per_tx_usd: z.number().positive(), per_day_usd: z.number().positive() }).optional(),
  /** 출금 화이트리스트 대기 남은 시간(시간). null이면 등록 시각을 아직 기록하지 않음 */
  whitelist_wait_hours: z.number().int().min(0).nullable(),
  /** 이 기기가 연결된 계정(이름·계정 코드·금고 기기). 폰과 PC가 같은 계정인지 맞춰 보는 데 쓴다 */
  account: AccountBrief,
});
export type OnboardingStatus = z.infer<typeof OnboardingStatus>;

export const OnboardingUpdate = z.strictObject({
  whitelist_registered: z.literal(true),
});
export type OnboardingUpdate = z.infer<typeof OnboardingUpdate>;

/** GET pending. 동시 대기는 서버 정책상 1건이지만 계약은 여러 건을 허용한다. MEXC·업비트 승인 모두 들어간다(exchange로 구분). */
export const PendingResponse = z.strictObject({
  approvals: z.array(ExchangeApprovalRequest).max(20),
});
export type PendingResponse = z.infer<typeof PendingResponse>;

/** POST submit 응답. 서버 재검증(parseAndCompare) 실패도 여기서 돌려준다. */
export const SubmitResponse = z.strictObject({
  approval_id: ApprovalId,
  status: z.enum(["sent", "rejected_by_server", "exchange_error"]),
  detail: z.string().max(500).optional(),
});
export type SubmitResponse = z.infer<typeof SubmitResponse>;

export const RejectBody = z.strictObject({
  reason: z.enum(["user_declined", "policy_failed"]),
  detail: z.string().max(500).optional(),
});
export type RejectBody = z.infer<typeof RejectBody>;

/** PushSubscription.toJSON() 형태 */
export const PushSubscriptionBody = z.strictObject({
  endpoint: z.url({ protocol: /^https$/ }),
  expirationTime: z.number().nullable().optional(),
  keys: z.strictObject({ p256dh: z.string().min(1).max(256), auth: z.string().min(1).max(64) }),
});
export type PushSubscriptionBody = z.infer<typeof PushSubscriptionBody>;

/** 한도 공유 요청 id: "lim_" + 영숫자 */
export const LimitRequestId = z.string().regex(/^lim_[A-Za-z0-9_-]{8,64}$/);

export const LimitRequest = z.strictObject({
  id: LimitRequestId,
  created_at: z.string(),
  expires_at: z.string(),
});
export type LimitRequest = z.infer<typeof LimitRequest>;

export const LimitRequestsResponse = z.strictObject({ requests: z.array(LimitRequest).max(5) });
export type LimitRequestsResponse = z.infer<typeof LimitRequestsResponse>;

/**
 * 금고가 보내는 한도(D16). 금고 정책(VaultPolicy: 자산별 1회 한도, 허용 심볼, 선택인 하루 한도 D26) 그대로이고,
 * 실행 키·주소록·하루 사용량은 넣지 않는다(strict). 하루 한도가 없는 금고는 daily_limits 없이 보낸다.
 * checked_at: 금고가 값을 읽은 시각. AI는 이 시각과 함께 보여 준다(지금은 다를 수 있음).
 */
export const LimitShareBody = z.strictObject({
  policy: VaultPolicy,
  checked_at: z.iso.datetime(),
});
export type LimitShareBody = z.infer<typeof LimitShareBody>;

/** VAPID 공개키: uncompressed P-256 점 65바이트의 base64url(87자) */
export const PushKeyResponse = z.strictObject({ publicKey: z.string().regex(/^[A-Za-z0-9_-]{87}$/) });
export type PushKeyResponse = z.infer<typeof PushKeyResponse>;

/**
 * 조회 키 등록. 금고는 이 값을 저장하지 않고 서버로만 보낸다(서버가 암호화 보관, D7).
 * IP 바인딩은 API로 확인할 수 없어 사용자 확인을 함께 받는다.
 */
export const ReadKeyBody = z.strictObject({
  access_key: z.string().min(8).max(128).regex(/^[A-Za-z0-9_-]+$/),
  secret: z.string().min(8).max(256),
  confirmed_read_only: z.literal(true),
  confirmed_ip_bound: z.literal(true),
});
export type ReadKeyBody = z.infer<typeof ReadKeyBody>;

export const ReadKeyRejectReason = z.enum(["invalid_key", "ip_not_allowed", "read_failed", "withdraw_read_failed", "has_trade_permission", "has_withdraw_permission", "probe_inconclusive"]);
export type ReadKeyRejectReason = z.infer<typeof ReadKeyRejectReason>;

export const ReadKeyStatus = z.strictObject({
  registered: z.boolean(),
  hint: z.string().optional(),
  verified_at: z.string().optional(),
});
export type ReadKeyStatus = z.infer<typeof ReadKeyStatus>;

export const ReadKeyResult = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), status: ReadKeyStatus }),
  z.strictObject({ ok: z.literal(false), reason: ReadKeyRejectReason }),
]);
export type ReadKeyResult = z.infer<typeof ReadKeyResult>;

/** POST accountName. 이름 1~40자 */
export const AccountNameUpdate = z.strictObject({ name: z.string().trim().min(1).max(40) });
export type AccountNameUpdate = z.infer<typeof AccountNameUpdate>;
/** passkey_name: 패스키 선택 창용 이름("이름 · 가입일"). 금고가 지원 브라우저에서 저장된 패스키 이름을 바꾸는 데 쓴다 */
export const AccountNameResponse = z.strictObject({ name: z.string().max(40), passkey_name: z.string().max(64) });
export type AccountNameResponse = z.infer<typeof AccountNameResponse>;
