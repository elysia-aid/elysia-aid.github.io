import { COMPUTE_BUDGET_PROGRAM_ID, base58Encode, bytesEqual, emptySignature, parseLegacyMessage, parseTransaction, serializeTransaction, verifyPacificaSignature, verifySolanaSignature } from "@elysia-aid/shared";

/**
 * 메인 솔라나 지갑 서명 인터페이스(#84, #100). 연결 방식(Wallet Standard 확장, Phantom 딥링크 #104 등)은 이 인터페이스만 구현한다.
 *
 * ## 구현하는 쪽이 지킬 것
 * - `address`: 연결한 계정의 base58 공개키. 금고는 이 주소로 돌려받은 서명을 다시 검증하므로, 다른 계정의 주소를 넣으면 서명이 쓰이지 않을 뿐이다.
 * - `signMessage(bytes)`: 받은 바이트 **그대로**에 서명하고 `{ signedMessage, signature(64바이트) }`를 돌려준다. 접두어를 붙이거나 바꾸면 거부된다.
 * - `signTransaction(tx)`(선택): 직렬화된 legacy 트랜잭션(서명 칸은 모두 0)을 받아, 지갑 계정 칸에 서명한 직렬화 트랜잭션을 돌려준다.
 *   메시지(명령·계정·blockhash)를 한 바이트도 바꾸면 안 된다(우선 수수료 명령 추가 등은 거부된다). 지원하지 않으면 이 함수를 두지 않는다.
 * - 개인키·시드는 금고에 들어오지 않는다(규칙 5). 지갑 이름은 표시용이며 믿지 않는다.
 * - 돌려준 값은 **검증 전**이다. 금고는 signMainWalletMessage / signMainWalletTransaction(또는 아래 두 단계 함수)으로만 쓴다.
 *
 * ## 페이지를 떠났다 돌아오는 연결(딥링크 등)
 * Promise가 페이지 이동을 넘지 못하는 방식은 두 단계 함수를 쓴다:
 *   1. `walletTransactionRequest(message, address)` → 지갑에 보낼 서명 칸이 빈 트랜잭션 바이트
 *   2. (지갑 앱에서 서명하고 돌아온 뒤) `walletTransactionSignature(message, address, signedTx)` → 검증한 64바이트 서명
 * 1과 2의 `message`는 금고가 스스로 다시 만든 같은 바이트여야 한다(돌아온 응답에 들어 있는 메시지를 믿지 않는다).
 * signMainWalletTransaction은 이 두 단계를 한 번에 하는 것과 같다.
 */

/** 연결된 메인 지갑 계정 */
export interface MainWallet {
  /** 지갑 이름(표시용, 믿지 않는 값) */
  readonly walletName: string;
  /** 계정 주소(base58) */
  readonly address: string;
  /** 바이트 그대로에 서명. 돌려받은 값은 검증 전이다(signMainWalletMessage가 검증한다) */
  signMessage(message: Uint8Array): Promise<{ signedMessage: Uint8Array; signature: Uint8Array }>;
  /** 직렬화된 legacy 트랜잭션에 서명(선택). 돌려받은 값은 검증 전이다(walletTransactionSignature가 검증한다) */
  signTransaction?(transaction: Uint8Array): Promise<Uint8Array>;
  /**
   * 지갑이 서명하고 직접 체인에 보낸다(선택, Wallet Standard solana:signAndSendTransaction). 돌려주는 값은 트랜잭션 서명(64바이트).
   * 지갑이 보호용 명령(Phantom의 Lighthouse 등)을 덧붙여 보내므로 금고가 바이트를 대조할 수 없다(실거래 시험 2026-12-07).
   * 그래서 메인 지갑 하나만 서명하는 위임 설정·해지에만 쓰고, 결과는 체인 탐침(R1)으로 확인한다. 주문에는 쓰지 않는다.
   */
  signAndSendTransaction?(transaction: Uint8Array): Promise<Uint8Array>;
}

/** 지갑 연결 수단 하나. phantom-deeplink는 #104에서 구현한다 */
export interface MainWalletConnector {
  readonly kind: "wallet-standard" | "phantom-deeplink";
  readonly name: string;
  connect(): Promise<MainWallet>;
}

/**
 * 메인 지갑으로 문자열(UTF-8)에 서명하고, 금고가 결과를 검증한다(규칙 3: 금고가 만든 바이트에만 서명).
 * - 지갑이 돌려준 signedMessage는 보낸 바이트와 정확히 같아야 한다(접두어를 붙이거나 바꾼 메시지는 받지 않는다).
 * - 서명은 계정 공개키로 Ed25519 검증한다. 돌려주는 값은 base58 서명이다.
 */
export async function signMainWalletMessage(wallet: MainWallet, message: string): Promise<string> {
  const bytes = new TextEncoder().encode(message);
  const { signedMessage, signature } = await wallet.signMessage(bytes.slice());
  if (signedMessage.length !== bytes.length || signedMessage.some((b, i) => b !== bytes[i])) throw new Error("지갑이 다른 메시지에 서명했습니다. 이 서명은 쓰지 않습니다.");
  if (signature.length !== 64) throw new Error("지갑 서명 길이가 올바르지 않습니다.");
  const sig = base58Encode(signature);
  if (!(await verifyPacificaSignature(wallet.address, message, sig))) throw new Error("지갑 서명이 계정 공개키로 검증되지 않습니다. 이 서명은 쓰지 않습니다.");
  return sig;
}

/** 지갑 계정의 서명 칸 번호. 서명자가 아니면 예외 */
function walletSlot(message: Uint8Array, address: string): number {
  const parsed = parseLegacyMessage(message);
  const slot = parsed.accountKeys.slice(0, parsed.numSigners).indexOf(address);
  if (slot < 0) throw new Error("지갑 계정이 이 트랜잭션의 서명자가 아닙니다.");
  return slot;
}

/** 1단계: 지갑에 보낼 트랜잭션(서명 칸은 모두 비움. 금고 위임 키 서명은 지갑에 넘기지 않는다) */
export function walletTransactionRequest(message: Uint8Array, address: string): Uint8Array {
  walletSlot(message, address);
  const parsed = parseLegacyMessage(message);
  return serializeTransaction(Array.from({ length: parsed.numSigners }, emptySignature), message);
}

/**
 * 2단계: 지갑이 돌려준 트랜잭션에서 지갑 계정 칸의 서명만 꺼내 검증한다.
 * - 돌려받은 메시지가 금고가 만든 메시지와 바이트까지 같아야 한다.
 * - 서명은 계정 공개키로 검증한다. 다른 칸은 버린다(최종 트랜잭션은 금고가 조립한다).
 */
export async function walletTransactionSignature(message: Uint8Array, address: string, signedTransaction: Uint8Array): Promise<Uint8Array> {
  const slot = walletSlot(message, address);
  let back: ReturnType<typeof parseTransaction>;
  try {
    back = parseTransaction(signedTransaction);
  } catch {
    throw new Error("지갑이 돌려준 트랜잭션을 읽을 수 없습니다(버전 있는 트랜잭션 등). 이 서명은 쓰지 않습니다.");
  }
  if (!bytesEqual(back.message, message)) throw new Error(`지갑이 트랜잭션 내용을 바꿔 서명했습니다(${describeChange(message, back.message)}). 이 서명은 쓰지 않습니다.`);
  const sig = back.signatures[slot]!;
  if (!(await verifySolanaSignature(address, message, sig))) throw new Error("지갑 서명이 계정 공개키로 검증되지 않습니다. 이 서명은 쓰지 않습니다.");
  return sig;
}

/** 금고가 만든 트랜잭션 메시지에 메인 지갑 서명을 받는다(#100, 수수료 지불자·위임 설정). 두 단계 함수를 한 번에 한다 */
export async function signMainWalletTransaction(wallet: MainWallet, message: Uint8Array): Promise<Uint8Array> {
  if (!wallet.signTransaction) throw new Error("이 지갑은 트랜잭션 서명(solana:signTransaction)을 지원하지 않습니다.");
  const request = walletTransactionRequest(message, wallet.address);
  const signed = await wallet.signTransaction(request.slice());
  return walletTransactionSignature(message, wallet.address, signed);
}

/** 지갑이 무엇을 바꿨는지 사람이 알 수 있게 짧게 설명한다(값은 공개 프로그램 ID·개수뿐) */
export function describeChange(ours: Uint8Array, theirs: Uint8Array): string {
  try {
    const a = parseLegacyMessage(ours);
    const b = parseLegacyMessage(theirs);
    const parts: string[] = [];
    if (a.accountKeys[0] !== b.accountKeys[0]) parts.push("수수료 지불자 바뀜");
    if (a.recentBlockhash !== b.recentBlockhash) parts.push("블록해시 바뀜");
    if (a.instructions.length !== b.instructions.length) parts.push(`명령 수 ${a.instructions.length} → ${b.instructions.length}`);
    const count = (m: typeof a) => m.instructions.reduce((acc, ix) => acc.set(ix.programId, (acc.get(ix.programId) ?? 0) + 1), new Map<string, number>());
    const ca = count(a);
    const added = [...count(b)].filter(([p, n]) => n > (ca.get(p) ?? 0)).map(([p]) => (p === COMPUTE_BUDGET_PROGRAM_ID ? "ComputeBudget(우선 수수료)" : `${p.slice(0, 8)}…`));
    if (added.length) parts.push(`추가된 프로그램: ${added.join(", ")}`);
    return parts.length ? parts.join(", ") : "명령 내용 바뀜";
  } catch {
    return "버전 있는 트랜잭션 등 형식 바뀜";
  }
}
