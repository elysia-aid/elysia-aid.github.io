import { base58Encode } from "@elysia-aid/shared";
import type { MainWallet, MainWalletConnector } from "./main-wallet.js";
import { t } from "../i18n/index.js";

export type { MainWallet, MainWalletConnector } from "./main-wallet.js";

/**
 * 사용자 메인 솔라나 지갑 연결(이슈 #84, 사용자 결정 2026-12-06 1번: 이번에는 Wallet Standard만).
 *
 * - 메인 지갑 개인키는 금고에 두지 않는다(규칙 5). 금고는 지갑에 "이 바이트에 서명해 달라"고 요청만 한다.
 * - 외부 스크립트·라이브러리 없이 Wallet Standard 이벤트 규약만 구현한다(규칙 7, CSP 유지).
 *   https://github.com/wallet-standard/wallet-standard (app-ready / register-wallet 이벤트, standard:connect, solana:signMessage)
 * - 연결 방식은 MainWalletConnector 인터페이스(main-wallet.ts, 계약 문서 포함)로 나눈다. 폰 지갑 앱 연결(Phantom 딥링크)은
 *   #104에서 같은 인터페이스를 구현한다: 화면·흐름을 바꾸지 않고 붙일 수 있다.
 * - 지갑 객체는 확장 프로그램이 넣은 값이라 믿지 않는다: 모양을 검사하고, 지갑 이름은 textContent로만 보여 주고, 아이콘은 그리지 않는다.
 *   지갑이 돌려준 서명은 금고가 계정 공개키로 다시 검증한다(main-wallet.ts).
 */

// ── Wallet Standard 규약(필요한 부분만) ─────────────────────────────

interface StdAccount {
  address: string;
  publicKey: Uint8Array;
  chains?: readonly string[];
  features?: readonly string[];
}
interface StdWallet {
  name: string;
  features: Record<string, unknown>;
  accounts?: readonly StdAccount[];
}
interface ConnectFeature {
  connect(input?: { silent?: boolean }): Promise<{ accounts: readonly StdAccount[] }>;
}
interface SignMessageFeature {
  signMessage(...inputs: { account: StdAccount; message: Uint8Array }[]): Promise<readonly { signedMessage: Uint8Array; signature: Uint8Array }[]>;
}

const APP_READY = "wallet-standard:app-ready";
const REGISTER_WALLET = "wallet-standard:register-wallet";
const CONNECT = "standard:connect";
const SIGN_MESSAGE = "solana:signMessage";
const SIGN_TRANSACTION = "solana:signTransaction";
const SIGN_AND_SEND = "solana:signAndSendTransaction";
const SOLANA_MAINNET = "solana:mainnet";

interface SignTransactionFeature {
  signTransaction(...inputs: { account: StdAccount; transaction: Uint8Array; chain?: string }[]): Promise<readonly { signedTransaction: Uint8Array }[]>;
}

interface SignAndSendFeature {
  signAndSendTransaction(...inputs: { account: StdAccount; transaction: Uint8Array; chain: string }[]): Promise<readonly { signature: Uint8Array }[]>;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object";
}

/** 메시지 서명이 되는 솔라나 지갑인지(모양 검사) */
function usableWallet(w: unknown): w is StdWallet {
  if (!isObj(w) || typeof w.name !== "string" || !isObj(w.features)) return false;
  const c = (w.features as Record<string, unknown>)[CONNECT];
  const s = (w.features as Record<string, unknown>)[SIGN_MESSAGE];
  return isObj(c) && typeof c.connect === "function" && isObj(s) && typeof s.signMessage === "function";
}

function usableAccount(a: unknown): a is StdAccount {
  if (!isObj(a) || typeof a.address !== "string" || !(a.publicKey instanceof Uint8Array) || a.publicKey.length !== 32) return false;
  // 주소가 공개키의 base58과 같아야 한다(지갑이 다른 계정의 주소를 붙여 보내지 않게)
  if (base58Encode(a.publicKey) !== a.address) return false;
  // 계정이 기능 목록을 밝히면 메시지 서명이 들어 있어야 한다
  return a.features === undefined || (Array.isArray(a.features) && a.features.includes(SIGN_MESSAGE));
}

/** 지갑 이름: 표시용으로 길이·제어 문자를 줄인다 */
function displayName(name: string): string {
  const cleaned = name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 40);
  return cleaned || t("phx.ws.unnamed");
}

function connectorFor(w: StdWallet): MainWalletConnector {
  const name = displayName(w.name);
  return {
    kind: "wallet-standard",
    name,
    async connect(): Promise<MainWallet> {
      const res = await (w.features[CONNECT] as ConnectFeature).connect();
      const account = (isObj(res) && Array.isArray(res.accounts) ? res.accounts : []).find(usableAccount);
      if (!account) throw new Error(t("phx.ws.noAccount"));
      const address = account.address;
      const txFeature = (w.features as Record<string, unknown>)[SIGN_TRANSACTION];
      const canSignTx = isObj(txFeature) && typeof txFeature.signTransaction === "function" && (account.features === undefined || account.features.includes(SIGN_TRANSACTION));
      const sendFeature = (w.features as Record<string, unknown>)[SIGN_AND_SEND];
      const canSignAndSend = isObj(sendFeature) && typeof sendFeature.signAndSendTransaction === "function" && (account.features === undefined || account.features.includes(SIGN_AND_SEND));
      return {
        walletName: name,
        address,
        async signMessage(message: Uint8Array) {
          const out = await (w.features[SIGN_MESSAGE] as SignMessageFeature).signMessage({ account, message });
          const first = Array.isArray(out) ? out[0] : undefined;
          if (!isObj(first) || !(first.signedMessage instanceof Uint8Array) || !(first.signature instanceof Uint8Array)) throw new Error(t("phx.ws.badSignResponse"));
          return { signedMessage: first.signedMessage, signature: first.signature };
        },
        ...(canSignTx
          ? {
              async signTransaction(transaction: Uint8Array) {
                const out = await (txFeature as unknown as SignTransactionFeature).signTransaction({ account, transaction, chain: SOLANA_MAINNET });
                const first = Array.isArray(out) ? out[0] : undefined;
                if (!isObj(first) || !(first.signedTransaction instanceof Uint8Array)) throw new Error(t("phx.ws.badTxResponse"));
                return first.signedTransaction;
              },
            }
          : {}),
        ...(canSignAndSend
          ? {
              async signAndSendTransaction(transaction: Uint8Array) {
                const out = await (sendFeature as unknown as SignAndSendFeature).signAndSendTransaction({ account, transaction, chain: SOLANA_MAINNET });
                const first = Array.isArray(out) ? out[0] : undefined;
                if (!isObj(first) || !(first.signature instanceof Uint8Array) || first.signature.length !== 64) throw new Error(t("phx.ws.badSendResponse"));
                return first.signature;
              },
            }
          : {}),
      };
    },
  };
}

/**
 * Wallet Standard 지갑 찾기. 이 함수를 부른 뒤 등록하는 지갑(늦게 뜨는 확장)도 받는다.
 * 돌려준 stop()을 부르면 더 받지 않는다. 같은 지갑 객체는 한 번만 센다.
 */
export function discoverWalletStandard(win: Window, onChange: (connectors: MainWalletConnector[]) => void): { connectors(): MainWalletConnector[]; stop(): void } {
  const wallets: StdWallet[] = [];
  let list: MainWalletConnector[] = [];
  let stopped = false;
  const register = (...ws: unknown[]) => {
    if (!stopped) {
      let changed = false;
      for (const w of ws) {
        if (usableWallet(w) && !wallets.includes(w)) {
          wallets.push(w);
          changed = true;
        }
      }
      if (changed) {
        list = wallets.map(connectorFor);
        onChange(list);
      }
    }
    return () => {
      /* 등록 해제는 화면을 다시 열면 반영한다 */
    };
  };
  const api = Object.freeze({ register });
  const onRegister = (e: Event) => {
    const cb = (e as CustomEvent<unknown>).detail;
    if (typeof cb !== "function") return;
    try {
      cb(api);
    } catch {
      /* 지갑 쪽 오류는 무시한다(그 지갑만 목록에 없다) */
    }
  };
  win.addEventListener(REGISTER_WALLET, onRegister);
  // 이미 떠 있는 지갑에 앱이 준비됐다고 알린다(규약: detail = { register })
  try {
    win.dispatchEvent(new CustomEvent(APP_READY, { detail: api }));
  } catch {
    /* 무시 */
  }
  return {
    connectors: () => list,
    stop() {
      stopped = true;
      win.removeEventListener(REGISTER_WALLET, onRegister);
    },
  };
}

// 서명 검증은 연결 방식과 상관없이 main-wallet.ts에 있다(기존 import 경로 유지용 재내보내기)
export { signMainWalletMessage, signMainWalletTransaction, walletTransactionRequest, walletTransactionSignature } from "./main-wallet.js";
