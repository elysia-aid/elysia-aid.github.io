import type { AuthenticationResponseBody, RegistrationResponseBody } from "@elysia-aid/shared";
import { b64u, randomBytes, unb64u } from "./b64.js";
import { t } from "./i18n/index.js";

/**
 * 패스키 + PRF (스파이크 spike/passkey-vault/index.html에서 이식).
 * - 서버 모드: 서버 계정 패스키 하나로 계정 인증과 금고 PRF를 같이 쓴다(rpId는 서버 옵션의 값, 예: elysia.land).
 *   PRF 출력은 이 기기에만 남고, 서버로 보내는 응답에는 넣지 않는다.
 * - 데모 모드(서버 없음): registerPasskey가 현재 도메인 rpId로 금고 전용 패스키를 만든다.
 */

export class PrfUnsupportedError extends Error {
  constructor() {
    super(t("onb.err.prfUnsupported"));
    this.name = "PrfUnsupportedError";
  }
}

type PrfExt = { prf?: { enabled?: boolean; results?: { first?: BufferSource } } };

function prfFirst(cred: PublicKeyCredential): ArrayBuffer | null {
  const ext = cred.getClientExtensionResults() as PrfExt;
  const first = ext.prf?.results?.first;
  if (!first) return null;
  return first instanceof ArrayBuffer ? first : (ArrayBuffer.isView(first) ? (first.buffer.slice(first.byteOffset, first.byteOffset + first.byteLength) as ArrayBuffer) : null);
}

export interface Registration {
  credentialId: string;
  prfOutput: ArrayBuffer;
  prfVia: "create" | "get";
  /** 패스키 rpId. 없으면 현재 도메인(데모 모드·이전 금고). */
  rpId?: string;
}

export async function registerPasskey(userLabel: string, prfSalt: Uint8Array<ArrayBuffer>): Promise<Registration> {
  if (!window.PublicKeyCredential) throw new PrfUnsupportedError();
  const cred = (await navigator.credentials.create({
    publicKey: {
      // 기기의 패스키 만들기 창에 보이는 이름(데모·전용 패스키)
      rp: { name: t("onb.passkey.rpName") },
      user: { id: randomBytes(16), name: userLabel, displayName: userLabel },
      challenge: randomBytes(32),
      pubKeyCredParams: [
        { type: "public-key", alg: -7 },
        { type: "public-key", alg: -257 },
      ],
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      timeout: 120_000,
      extensions: { prf: { eval: { first: prfSalt } } } as AuthenticationExtensionsClientInputs,
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error(t("onb.err.passkeyCreate"));
  const credentialId = b64u(cred.rawId);
  const ext = cred.getClientExtensionResults() as PrfExt;
  if (ext.prf?.enabled === false) throw new PrfUnsupportedError();

  const viaCreate = prfFirst(cred);
  if (viaCreate) return { credentialId, prfOutput: viaCreate, prfVia: "create" };
  // 일부 플랫폼은 create에서 PRF 결과를 주지 않는다 → 인증 한 번 더
  const prfOutput = await evaluatePrf(credentialId, prfSalt);
  return { credentialId, prfOutput, prfVia: "get" };
}

/** 서버가 준 등록 옵션(JSON). @simplewebauthn PublicKeyCredentialCreationOptionsJSON의 필요한 부분 */
export interface CreationOptionsJSON {
  rp: { id?: string; name: string };
  user: { id: string; name: string; displayName: string };
  challenge: string;
  pubKeyCredParams: PublicKeyCredentialParameters[];
  timeout?: number;
  excludeCredentials?: { id: string; type: "public-key"; transports?: string[] }[];
  authenticatorSelection?: AuthenticatorSelectionCriteria;
  attestation?: AttestationConveyancePreference;
  extensions?: Record<string, unknown>;
}

/** 서버가 준 인증 옵션(JSON). PublicKeyCredentialRequestOptionsJSON의 필요한 부분 */
export interface RequestOptionsJSON {
  challenge: string;
  rpId?: string;
  timeout?: number;
  allowCredentials?: { id: string; type: "public-key"; transports?: string[] }[];
  userVerification?: UserVerificationRequirement;
  extensions?: Record<string, unknown>;
}

/** prfSalt가 null이면 PRF를 요청하지 않는다(금고가 이미 있어 계정 연결만 할 때). */
const prfExt = (extensions: Record<string, unknown> | undefined, prfSalt: Uint8Array<ArrayBuffer> | null) =>
  (prfSalt ? { ...extensions, prf: { eval: { first: prfSalt } } } : { ...extensions }) as AuthenticationExtensionsClientInputs;

/** 서버 등록 옵션 → WebAuthn 입력. 사용자 확인은 항상 required, PRF 평가를 함께 요청한다. */
export function toCreationOptions(o: CreationOptionsJSON, prfSalt: Uint8Array<ArrayBuffer> | null): PublicKeyCredentialCreationOptions {
  return {
    rp: o.rp,
    user: { ...o.user, id: unb64u(o.user.id) },
    challenge: unb64u(o.challenge),
    pubKeyCredParams: o.pubKeyCredParams,
    timeout: o.timeout,
    excludeCredentials: (o.excludeCredentials ?? []).map((c) => ({ type: "public-key", id: unb64u(c.id), transports: c.transports as AuthenticatorTransport[] | undefined })),
    authenticatorSelection: { ...o.authenticatorSelection, residentKey: "required", userVerification: "required" },
    attestation: o.attestation,
    extensions: prfExt(o.extensions, prfSalt),
  };
}

export function toRequestOptions(o: RequestOptionsJSON, prfSalt: Uint8Array<ArrayBuffer> | null): PublicKeyCredentialRequestOptions {
  return {
    challenge: unb64u(o.challenge),
    rpId: o.rpId,
    timeout: o.timeout,
    allowCredentials: (o.allowCredentials ?? []).map((c) => ({ type: "public-key", id: unb64u(c.id), transports: c.transports as AuthenticatorTransport[] | undefined })),
    userVerification: "required",
    extensions: prfExt(o.extensions, prfSalt),
  };
}

const attachment = (cred: PublicKeyCredential): { authenticatorAttachment?: "platform" | "cross-platform" } => {
  const a = cred.authenticatorAttachment;
  return a === "platform" || a === "cross-platform" ? { authenticatorAttachment: a } : {};
};

/** PRF 사용 여부만 알린다. PRF 결과(results)는 절대 넣지 않는다. */
const safeExtensions = (cred: PublicKeyCredential) => {
  const enabled = (cred.getClientExtensionResults() as PrfExt).prf?.enabled;
  return enabled === undefined ? {} : { prf: { enabled } };
};

export function registrationResponseJson(cred: PublicKeyCredential): RegistrationResponseBody {
  const r = cred.response as AuthenticatorAttestationResponse;
  const transports = typeof r.getTransports === "function" ? r.getTransports() : undefined;
  return {
    id: cred.id,
    rawId: b64u(cred.rawId),
    type: "public-key",
    ...attachment(cred),
    clientExtensionResults: safeExtensions(cred),
    response: { clientDataJSON: b64u(r.clientDataJSON), attestationObject: b64u(r.attestationObject), ...(transports ? { transports } : {}) },
  };
}

export function authenticationResponseJson(cred: PublicKeyCredential): AuthenticationResponseBody {
  const r = cred.response as AuthenticatorAssertionResponse;
  return {
    id: cred.id,
    rawId: b64u(cred.rawId),
    type: "public-key",
    ...attachment(cred),
    clientExtensionResults: safeExtensions(cred),
    response: {
      clientDataJSON: b64u(r.clientDataJSON),
      authenticatorData: b64u(r.authenticatorData),
      signature: b64u(r.signature),
      ...(r.userHandle ? { userHandle: b64u(r.userHandle) } : {}),
    },
  };
}

/**
 * 서버 옵션으로 계정 패스키를 만들고 금고 PRF도 받는다.
 * create에서 PRF 결과를 주지 않는 기기는 인증을 한 번 더 한다(지문 2회).
 * prfSalt가 null이면 계정 패스키만 만든다(registration null).
 */
export async function createAccountPasskey(
  options: CreationOptionsJSON,
  prfSalt: Uint8Array<ArrayBuffer> | null,
): Promise<{ registration: Registration | null; response: RegistrationResponseBody }> {
  if (!window.PublicKeyCredential) throw new PrfUnsupportedError();
  const cred = (await navigator.credentials.create({ publicKey: toCreationOptions(options, prfSalt) })) as PublicKeyCredential | null;
  if (!cred) throw new Error(t("onb.err.passkeyCreate"));
  const response = registrationResponseJson(cred);
  if (!prfSalt) return { registration: null, response };
  const ext = cred.getClientExtensionResults() as PrfExt;
  if (ext.prf?.enabled === false) throw new PrfUnsupportedError();
  const credentialId = b64u(cred.rawId);
  const rpId = options.rp.id;
  const viaCreate = prfFirst(cred);
  if (viaCreate) return { registration: { credentialId, prfOutput: viaCreate, prfVia: "create", rpId }, response };
  const prfOutput = await evaluatePrf(credentialId, prfSalt, rpId);
  return { registration: { credentialId, prfOutput, prfVia: "get", rpId }, response };
}

/**
 * 기존 계정 패스키로 로그인하면서 같은 인증으로 금고 PRF(새 salt)를 받는다. 지문 1회.
 * PRF를 못 주는 기기면 PrfUnsupportedError(서버 로그인도 하지 않는다). prfSalt가 null이면 로그인만 한다.
 */
export async function loginAccountPasskey(
  options: RequestOptionsJSON,
  prfSalt: Uint8Array<ArrayBuffer> | null,
): Promise<{ registration: Registration | null; response: AuthenticationResponseBody }> {
  if (!window.PublicKeyCredential) throw new PrfUnsupportedError();
  const cred = (await navigator.credentials.get({ publicKey: toRequestOptions(options, prfSalt) })) as PublicKeyCredential | null;
  if (!cred) throw new Error(t("onb.err.auth"));
  const response = authenticationResponseJson(cred);
  if (!prfSalt) return { registration: null, response };
  const prfOutput = prfFirst(cred);
  if (!prfOutput) throw new PrfUnsupportedError();
  return { registration: { credentialId: b64u(cred.rawId), prfOutput, prfVia: "get", rpId: options.rpId }, response };
}

/** 금고를 열 때 PRF를 다시 계산한다. rpId는 패스키를 만든 rpId(없으면 현재 도메인). */
export async function evaluatePrf(credentialId: string, prfSalt: Uint8Array<ArrayBuffer>, rpId?: string): Promise<ArrayBuffer> {
  const cred = (await navigator.credentials.get({
    publicKey: {
      ...(rpId ? { rpId } : {}),
      challenge: randomBytes(32),
      allowCredentials: [{ type: "public-key", id: unb64u(credentialId) }],
      userVerification: "required",
      timeout: 120_000,
      extensions: { prf: { eval: { first: prfSalt } } } as AuthenticationExtensionsClientInputs,
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error(t("onb.err.auth"));
  const out = prfFirst(cred);
  if (!out) throw new PrfUnsupportedError();
  return out;
}

export function isStandalone(): boolean {
  return (navigator as Navigator & { standalone?: boolean }).standalone === true || matchMedia("(display-mode: standalone)").matches;
}

export async function prfCapability(): Promise<string> {
  try {
    const getCaps = (PublicKeyCredential as unknown as { getClientCapabilities?: () => Promise<Record<string, boolean>> }).getClientCapabilities;
    if (!getCaps) return t("onb.prfCap.noApi");
    const caps = await getCaps();
    return String(caps["extension:prf"] ?? t("onb.prfCap.unknown"));
  } catch {
    return t("onb.prfCap.unknown");
  }
}

/**
 * 이 금고 패스키의 user handle(WebAuthn user.id)을 얻는다. 생체 인증 1회.
 * 서버는 user handle을 저장하지 않으므로, 저장된 패스키 이름을 바꾸려면 인증 응답에서 받아야 한다.
 */
export async function assertUserHandle(credentialId: string, rpId?: string): Promise<string | null> {
  const cred = (await navigator.credentials.get({
    publicKey: {
      ...(rpId ? { rpId } : {}),
      challenge: randomBytes(32),
      allowCredentials: [{ type: "public-key", id: unb64u(credentialId) }],
      userVerification: "required",
      timeout: 120_000,
    },
  })) as PublicKeyCredential | null;
  const handle = (cred?.response as AuthenticatorAssertionResponse | undefined)?.userHandle;
  return handle && handle.byteLength > 0 ? b64u(handle) : null;
}

type SignalApi = { signalCurrentUserDetails?: (o: { rpId: string; userId: string; name: string; displayName: string }) => Promise<void> };

/**
 * 폰·비밀번호 관리자에 저장된 패스키 이름을 바꿔 달라고 알린다(WebAuthn Signal API).
 * 지원하지 않는 브라우저면 "unsupported". 결과를 확인할 방법은 없다(알림만 보낸다).
 */
export async function renameStoredPasskey(rpId: string, userId: string, name: string): Promise<"signalled" | "unsupported"> {
  const api = (globalThis.PublicKeyCredential as unknown as SignalApi | undefined)?.signalCurrentUserDetails;
  if (typeof api !== "function") return "unsupported";
  await api.call(PublicKeyCredential, { rpId, userId, name, displayName: name });
  return "signalled";
}
