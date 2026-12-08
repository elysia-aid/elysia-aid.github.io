import {
  AccountOptionsResponse,
  LoginReplaceRequired,
  OAuthConsentDecideResponse,
  OAuthConsentOptionsResponse,
  OAuthConsentVerifyResponse,
  PairResponse,
  safeOAuthRedirect,
  VAULT_API,
  type OAuthConsentDecideRequest,
  type OAuthConsentOptionsRequest,
  type OAuthConsentVerifyRequest,
  type AccountLoginReplaceRequest,
  type AccountLoginVerifyRequest,
  type VaultDeviceBrief,
  type AccountRegisterOptionsRequest,
  type AccountRegisterVerifyRequest,
} from "@elysia-aid/shared";
import { deviceName, HttpVaultApi } from "./api.js";
import { createAccountPasskey, loginAccountPasskey, type CreationOptionsJSON, type Registration, type RequestOptionsJSON } from "./passkey.js";
import { loadDevice, type DeviceLink } from "./store.js";
import { t } from "./i18n/index.js";

/**
 * 금고 안에서 계정 가입·로그인(서버 계정 패스키 1개로 계정 + 금고 PRF).
 * 서버: options → flow_id + WebAuthn 옵션, verify → 기기 토큰. 쿠키를 쓰지 않는다.
 * PRF 출력은 이 기기에만 남는다(서버로 보내는 응답에는 prf.enabled만 들어간다).
 */

export interface AccountResult {
  link: DeviceLink;
  /** prfSalt를 줬을 때만. 금고 봉투 암호화에 쓴다. */
  registration: Registration | null;
}

/** accept: 오류로 보지 않고 본문을 그대로 돌려줄 상태 코드(예: 로그인 409 기기 교체 확인) */
async function post(origin: string, path: string, body: unknown, fetchFn: typeof fetch, accept: number[] = []): Promise<unknown> {
  const res = await fetchFn(origin + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
  });
  if (res.status === 429) throw new Error(t("onb.err.tooMany"));
  if (!res.ok && !accept.includes(res.status)) {
    const msg = ((await res.json().catch(() => null)) as { error?: unknown } | null)?.error;
    // 서버가 준 한국어 오류 문장은 번역하지 않고 그대로 보인다(#134: 서버 문구는 범위 밖)
    throw new Error(typeof msg === "string" && /[가-힣]/.test(msg) ? `${msg}.` : t("onb.err.server", { status: res.status }));
  }
  return res.json();
}

const toLink = (origin: string, r: unknown): DeviceLink => {
  const p = PairResponse.parse(r);
  return { serverOrigin: origin, token: p.device_token, userHint: p.user_hint, pairedAt: new Date().toISOString() };
};

export async function signupInVault(
  origin: string,
  input: { invite: string; name?: string },
  prfSalt: Uint8Array<ArrayBuffer> | null,
  fetchFn: typeof fetch = fetch,
): Promise<AccountResult> {
  const req: AccountRegisterOptionsRequest = { invite: input.invite.trim(), ...(input.name?.trim() ? { name: input.name.trim().slice(0, 40) } : {}) };
  const o = AccountOptionsResponse.parse(await post(origin, VAULT_API.accountRegisterOptions, req, fetchFn));
  const { registration, response } = await createAccountPasskey(o.options as unknown as CreationOptionsJSON, prfSalt);
  const verify: AccountRegisterVerifyRequest = { flow_id: o.flow_id, response, device_name: deviceName() };
  return { link: toLink(origin, await post(origin, VAULT_API.accountRegisterVerify, verify, fetchFn)), registration };
}

/**
 * 이 계정에 이미 연결된 금고 기기가 있을 때 바꿀지 묻는다. true면 이 기기로 바꾸고(기존 기기 연결이 끊김), false면 로그인을 멈춘다.
 * 패스키 인증은 이미 끝났으므로 다시 지문을 요구하지 않는다.
 */
export type ConfirmReplace = (existing: VaultDeviceBrief) => Promise<boolean>;

/**
 * 이 브라우저 저장소에 든 기기 토큰이 지금도 이 서버의 활성 기기인가.
 * 그렇다면 로그인이 409로 "이미 연결된 기기"를 알려도 그 기기는 바로 이 저장소다(Android Chrome 탭과 홈 화면 앱은 저장소를 같이 쓴다).
 * 이때는 바꿔도 다른 앱이 끊기지 않으므로 묻지 않는다.
 */
export async function storedTokenActive(origin: string, load: () => Promise<DeviceLink | null> = loadDevice): Promise<boolean> {
  const d = await load().catch(() => null);
  if (!d || d.serverOrigin !== origin) return false;
  try {
    await new HttpVaultApi(origin, () => d.token).onboardingStatus();
    return true;
  } catch {
    return false;
  }
}

/** 사용자가 기기 교체를 취소함. 기존 금고 앱은 그대로 연결돼 있다 */
export class LoginCancelledError extends Error {
  constructor() {
    super(t("onb.err.loginCancelled"));
    this.name = "LoginCancelledError";
  }
}

/**
 * AI 플러그인 연결(OAuth) 동의를 금고 안에서(#93). 기기 토큰을 쓰지 않는다(금고를 연결하지 않은 PC 브라우저에서도 동의).
 * 1) 요청 정보 + 패스키 옵션 2) 이 연결용 패스키 로그인 → 어느 계정인지 3) 허용·거부 → 돌아갈 주소(검사 후에만 이동).
 */
export async function consentOptions(origin: string, req: string, fetchFn: typeof fetch = fetch): Promise<OAuthConsentOptionsResponse> {
  const body: OAuthConsentOptionsRequest = { req };
  return OAuthConsentOptionsResponse.parse(await post(origin, VAULT_API.oauthConsentOptions, body, fetchFn));
}

export async function consentLogin(origin: string, o: OAuthConsentOptionsResponse, fetchFn: typeof fetch = fetch): Promise<OAuthConsentVerifyResponse> {
  // PRF는 요청하지 않는다(금고를 여는 것이 아니라 계정 확인만 한다)
  const { response } = await loginAccountPasskey(o.options as unknown as RequestOptionsJSON, null);
  const body: OAuthConsentVerifyRequest = { flow_id: o.flow_id, response };
  return OAuthConsentVerifyResponse.parse(await post(origin, VAULT_API.oauthConsentVerify, body, fetchFn));
}

/** 서버가 준 돌아갈 주소가 https·루프백 http가 아니면 따라가지 않는다(서버는 신뢰 경계 밖) */
export async function consentDecide(origin: string, confirmId: string, allow: boolean, fetchFn: typeof fetch = fetch): Promise<string> {
  const body: OAuthConsentDecideRequest = { confirm_id: confirmId, allow };
  const r = OAuthConsentDecideResponse.parse(await post(origin, VAULT_API.oauthConsentDecide, body, fetchFn));
  const url = safeOAuthRedirect(r.redirect);
  if (!url) throw new Error(t("onb.err.unsafeRedirect"));
  return url;
}

export async function loginInVault(origin: string, prfSalt: Uint8Array<ArrayBuffer> | null, confirmReplace: ConfirmReplace, fetchFn: typeof fetch = fetch): Promise<AccountResult> {
  const o = AccountOptionsResponse.parse(await post(origin, VAULT_API.accountLoginOptions, {}, fetchFn));
  const { registration, response } = await loginAccountPasskey(o.options as unknown as RequestOptionsJSON, prfSalt);
  const verify: AccountLoginVerifyRequest = { flow_id: o.flow_id, response, device_name: deviceName() };
  const r = await post(origin, VAULT_API.accountLoginVerify, verify, fetchFn, [409]);
  const ask = LoginReplaceRequired.safeParse(r);
  if (ask.success) {
    if (!(await confirmReplace(ask.data.existing_device))) throw new LoginCancelledError();
    const rep: AccountLoginReplaceRequest = { confirm_id: ask.data.confirm_id, device_name: deviceName() };
    return { link: toLink(origin, await post(origin, VAULT_API.accountLoginReplace, rep, fetchFn)), registration };
  }
  return { link: toLink(origin, r), registration };
}
