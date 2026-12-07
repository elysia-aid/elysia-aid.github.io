import { COMPUTE_BUDGET_PROGRAM_ID, encodeCompactU16, findProgramAddress, parseLegacyMessage, pubkeyBytes, SYSTEM_PROGRAM_ID, bytesEqual, type ParsedMessage, type SolanaInstruction, type AccountMeta } from "./solana-tx.js";

/**
 * 지갑이 덧붙인 보호 명령만 허용하는 규칙(이슈 #117, 사용자 결정 2026-12-07: Phoenix 주문 수수료는 메인 지갑이 낸다).
 *
 * Phantom은 `signTransaction`만 요청받아도 Lighthouse 보호 명령(Assert류 등)을 덧붙여 서명한다(실측: 명령 3 → 5).
 * 그래서 금고가 만든 메시지 M과 지갑이 서명한 메시지 M'의 바이트가 다르다. 금고(지갑 서명 확인)와 서버(재검증)는
 * **이 함수 하나로** M'가 M에서 "검증된 추가"만으로 나왔는지 본다. 하나라도 어긋나면 거부하고 무엇이 다른지 돌려준다.
 *
 * 규칙:
 * 1. 수수료 지불자, 서명자 수·목록(순서 포함), 읽기 전용 서명자 수, 최근 블록해시가 M과 같다.
 * 2. M의 모든 계정이 M'에 같은 권한(서명·쓰기)으로 있다. 그래서 위임 키는 M에서처럼 읽기 전용이고 새 서명자는 생기지 않는다.
 *    덧붙인 명령은 수수료 지불자가 아닌 서명자(위임 키)를 어떤 자리로도 참조하지 못한다(서명 권한이 그 프로그램에 넘어가지 않게).
 * 3. M의 명령이 M'에 같은 순서·같은 내용(프로그램, 계정 주소 순서, 데이터)으로 모두 있다. 그 사이·앞뒤에 끼울 수 있는 것은 Lighthouse 명령뿐이다.
 * 4. 추가된 Lighthouse 명령은 소스의 종류(판별자 0~17, MemoryWrite·MemoryClose 포함)이고, 계정 수가 소스와 같다(사용자 결정 2026-12-07 정정:
 *    일치 확인에서 Lighthouse 명령은 빼고 본다). MemoryWrite/MemoryClose의 payer는 수수료 지불자(메인 지갑)이고,
 *    memory 계정은 M에 없던 payer의 메모리 PDA다(Phoenix 계정 등 M의 계정을 쓰는 자리에 넣지 못하게).
 * 5. 새로 생긴 계정은 추가된 명령이 참조하는 것뿐이다. 새 계정 중 쓰기 가능한 것은 MemoryWrite/MemoryClose의 memory 자리뿐이다.
 * 6. 추가 명령은 최대 LIGHTHOUSE_MAX_ADDED개, 서명까지 붙인 트랜잭션은 1232바이트 안이다.
 *
 * 근거(소스만 읽음, 런타임 의존성 아님): Lighthouse 공개 저장소 Jac0xb/lighthouse 태그 v3.0.0(커밋 9590da87a77f0f32091b6e5bf10d257d2f1d236f)의
 * programs/lighthouse/src/instruction.rs. 같은 파일이 태그 v2.0.0과 main에서도 같다(2026-12-07 확인). `LighthouseInstruction`은
 * 명시 판별자가 없는 Borsh enum이라 판별자는 선언 순서(0부터)의 1바이트다. 배포된 프로그램이 이 소스와 같은지는 체인에서 확인하지 않았다(사람이 확인).
 * MemoryWrite는 payer가 메모리 PDA(["memory", payer, memory_id])의 rent를 내고, MemoryClose는 그 rent를 payer에게 돌려준다(processor/memory_*.rs).
 * 이 rent는 메인 지갑이 맡겼다 돌려받는 소액이라 상한을 두지 않는다(사용자 결정 2026-12-07).
 */

export const LIGHTHOUSE_PROGRAM_ID = "L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95";
export const LIGHTHOUSE_SOURCE = "Jac0xb/lighthouse v3.0.0 (9590da87a77f0f32091b6e5bf10d257d2f1d236f) programs/lighthouse/src/instruction.rs — v2.0.0·main과 같음(2026-12-07 확인)";
/** 한 트랜잭션에 덧붙일 수 있는 Lighthouse 명령 수 상한 */
// 실측(2026-12-08, Android Phantom 주문): 8개. 개수보다 트랜잭션 크기(1232바이트)가 실제 상한이라 넉넉히 둔다
export const LIGHTHOUSE_MAX_ADDED = 24;
/** Solana 트랜잭션 최대 크기(서명 포함) */
export const SOLANA_MAX_TX_BYTES = 1232;

/**
 * 허용하는 Lighthouse 명령(소스의 명령 전부, 판별자 0~17): 판별자 → 이름과 계정 수(소스의 #[account] 개수).
 * 사용자 결정(2026-12-07 정정): 일치 확인에서 Lighthouse 명령은 빼고 본다. MemoryWrite·MemoryClose도 받는다(기록 공간 rent는 메인 지갑이
 * 맡겼다 돌려받는 소액이라 상한을 두지 않는다). 대신 아래 checkWalletAdditions의 최소 안전장치는 그대로다
 */
export const LIGHTHOUSE_ALLOWED_INSTRUCTIONS: Readonly<Record<number, { name: string; accounts: number }>> = Object.freeze({
  0: { name: "MemoryWrite", accounts: 5 },
  1: { name: "MemoryClose", accounts: 3 },
  2: { name: "AssertAccountData", accounts: 1 },
  3: { name: "AssertAccountDataMulti", accounts: 1 },
  4: { name: "AssertAccountDelta", accounts: 2 },
  5: { name: "AssertAccountInfo", accounts: 1 },
  6: { name: "AssertAccountInfoMulti", accounts: 1 },
  7: { name: "AssertMintAccount", accounts: 1 },
  8: { name: "AssertMintAccountMulti", accounts: 1 },
  9: { name: "AssertTokenAccount", accounts: 1 },
  10: { name: "AssertTokenAccountMulti", accounts: 1 },
  11: { name: "AssertStakeAccount", accounts: 1 },
  12: { name: "AssertStakeAccountMulti", accounts: 1 },
  13: { name: "AssertUpgradeableLoaderAccount", accounts: 1 },
  14: { name: "AssertUpgradeableLoaderAccountMulti", accounts: 1 },
  15: { name: "AssertSysvarClock", accounts: 0 },
  16: { name: "AssertMerkleTreeAccount", accounts: 3 },
  17: { name: "AssertBubblegumTreeConfigAccount", accounts: 1 },
});

const MEMORY_WRITE = 0;
const MEMORY_CLOSE = 1;

/**
 * Lighthouse 메모리 계정: PDA ["memory", payer, [memory_id]] (validation/memory.rs get_seeds). MemoryWrite·MemoryClose 데이터는
 * 판별자 다음이 memory_id(u8), memory_bump(u8) 순서다(instruction.rs). 정규 bump(findProgramAddress)와 같을 때만 받는다(리뷰 3회차)
 */
export function lighthouseMemoryAddress(payer: string, memoryId: number): { address: string; bump: number } {
  return findProgramAddress(["memory", pubkeyBytes(payer), Uint8Array.of(memoryId)], LIGHTHOUSE_PROGRAM_ID);
}

function isMemoryPda(memory: string, payer: string, data: Uint8Array): boolean {
  if (data.length < 3) return false;
  const pda = lighthouseMemoryAddress(payer, data[1]!);
  return pda.address === memory && pda.bump === data[2];
}

/** header로 계산한 계정별 권한 */
export function messageAccountFlags(p: ParsedMessage): Map<string, { signer: boolean; writable: boolean }> {
  const out = new Map<string, { signer: boolean; writable: boolean }>();
  const n = p.accountKeys.length;
  p.accountKeys.forEach((k, i) => {
    const signer = i < p.numSigners;
    const writable = signer ? i < p.numSigners - p.numReadonlySigned : i < n - p.numReadonlyUnsigned;
    out.set(k, { signer, writable });
  });
  return out;
}

/** 레거시 메시지를 수수료 지불자·명령(계정 권한 포함)·블록해시로 되돌린다(compileLegacyMessage의 반대) */
export function decompileLegacyMessage(msg: Uint8Array): { feePayer: string; instructions: SolanaInstruction[]; recentBlockhash: string } {
  const p = parseLegacyMessage(msg);
  const flags = messageAccountFlags(p);
  const meta = (i: number): AccountMeta => {
    const pubkey = p.accountKeys[i]!;
    const f = flags.get(pubkey)!;
    return { pubkey, isSigner: f.signer, isWritable: f.writable };
  };
  return {
    feePayer: p.accountKeys[0]!,
    recentBlockhash: p.recentBlockhash,
    instructions: p.instructions.map((ix) => ({ programId: ix.programId, accounts: ix.accounts.map(meta), data: ix.data })),
  };
}

export type WalletAdditionsResult = { ok: true; added: number; addedNames: string[] } | { ok: false; problems: string[] };

const short = (k: string) => `${k.slice(0, 8)}…`;

/**
 * 금고가 만든 메시지 ours(M)와 지갑이 서명한 메시지 theirs(M')를 비교한다. 같으면 added 0으로 통과.
 * 실패하면 problems에 사람이 읽을 이유를 담는다(값은 공개 주소 앞부분·개수·명령 이름뿐).
 */
export function checkWalletAdditions(ours: Uint8Array, theirs: Uint8Array): WalletAdditionsResult {
  let a: ParsedMessage;
  let b: ParsedMessage;
  try {
    a = parseLegacyMessage(ours);
  } catch {
    return { ok: false, problems: ["금고 메시지를 읽을 수 없음"] };
  }
  try {
    b = parseLegacyMessage(theirs);
  } catch {
    return { ok: false, problems: ["버전 있는 트랜잭션 등 형식 바뀜"] };
  }
  if (bytesEqual(ours, theirs)) return { ok: true, added: 0, addedNames: [] };
  const problems: string[] = [];
  // 같은 계정 키가 두 번 나오면 권한 계산이 덮이므로 처음부터 거부한다(리뷰 3회차)
  if (new Set(b.accountKeys).size !== b.accountKeys.length) return { ok: false, problems: ["중복 계정 키"] };
  const feePayer = a.accountKeys[0]!;

  // 1. 수수료 지불자·서명자·블록해시
  if (b.accountKeys[0] !== feePayer) problems.push("수수료 지불자 바뀜");
  if (a.recentBlockhash !== b.recentBlockhash) problems.push("블록해시 바뀜");
  const signersA = a.accountKeys.slice(0, a.numSigners);
  const signersB = b.accountKeys.slice(0, b.numSigners);
  if (a.numSigners !== b.numSigners || a.numReadonlySigned !== b.numReadonlySigned || signersA.some((k, i) => signersB[i] !== k)) {
    problems.push(`서명자 바뀜(${a.numSigners} → ${b.numSigners}명)`);
  }

  // 2. M의 계정 권한 유지
  const fa = messageAccountFlags(a);
  const fb = messageAccountFlags(b);
  for (const [k, f] of fa) {
    const g = fb.get(k);
    if (!g) problems.push(`계정 빠짐(${short(k)})`);
    else if (g.signer !== f.signer || g.writable !== f.writable) problems.push(`계정 권한 바뀜(${short(k)})`);
  }
  if (a.instructions.some((ix) => ix.programId === LIGHTHOUSE_PROGRAM_ID)) problems.push("금고 메시지에 이미 Lighthouse 명령이 있음");

  // 3. M의 명령이 같은 순서·내용으로 모두 있고, 끼운 것은 Lighthouse뿐
  const keysOf = (p: ParsedMessage, idx: readonly number[]) => idx.map((i) => p.accountKeys[i]!);
  const sameIx = (x: ParsedMessage["instructions"][number], y: ParsedMessage["instructions"][number]) => {
    if (x.programId !== y.programId || x.accounts.length !== y.accounts.length || !bytesEqual(x.data, y.data)) return false;
    const kx = keysOf(a, x.accounts);
    const ky = keysOf(b, y.accounts);
    return kx.every((k, i) => ky[i] === k);
  };
  const programsA = new Set(a.instructions.map((ix) => ix.programId));
  let j = 0;
  const added: ParsedMessage["instructions"] = [];
  for (const ix of b.instructions) {
    const want = a.instructions[j];
    if (want && sameIx(want, ix)) {
      j++;
      continue;
    }
    if (ix.programId === LIGHTHOUSE_PROGRAM_ID) {
      added.push(ix);
      continue;
    }
    if (programsA.has(ix.programId)) problems.push(`명령 내용·순서 바뀜(${ix.programId === COMPUTE_BUDGET_PROGRAM_ID ? "ComputeBudget(우선 수수료)" : short(ix.programId)})`);
    else if (ix.programId === COMPUTE_BUDGET_PROGRAM_ID) problems.push("추가된 프로그램: ComputeBudget(우선 수수료)");
    else problems.push(`허용하지 않는 프로그램 추가: ${short(ix.programId)}`);
  }
  if (j < a.instructions.length) problems.push(`금고 명령 ${a.instructions.length - j}개가 빠지거나 바뀜`);

  // 4. 추가된 Lighthouse 명령의 종류·계정
  if (added.length > LIGHTHOUSE_MAX_ADDED) problems.push(`Lighthouse 명령이 너무 많음(${added.length}개, 상한 ${LIGHTHOUSE_MAX_ADDED})`);
  const keysA = new Set(a.accountKeys);
  const referenced = new Set<string>();
  const memorySlots = new Set<string>();
  const names: string[] = [];
  // M의 서명자 중 수수료 지불자(메인 지갑)가 아닌 것(주문이면 위임 키). Solana는 명령에 넘긴 서명 계정의 서명 권한을 그 프로그램(과 CPI)에 넘기므로,
  // 덧붙인 명령에는 이 계정을 어떤 자리로도 넣지 못하게 한다(리뷰 1회차: 배포된 Lighthouse가 소스와 다르면 위임 키 권한으로 Phoenix를 부를 수 있다).
  // 메인 지갑은 지갑 스스로 M'에 서명하므로 지갑이 권한을 넘기는 것과 같아 허용한다.
  const otherSigners = new Set(signersA.filter((k) => k !== feePayer));
  for (const ix of added) {
    const keys = keysOf(b, ix.accounts);
    keys.forEach((k) => referenced.add(k));
    referenced.add(ix.programId);
    for (const k of keys) if (otherSigners.has(k)) problems.push(`Lighthouse 명령이 수수료 지불자가 아닌 서명자(위임 키 등)를 참조함(${short(k)})`);
    const kind = ix.data.length ? LIGHTHOUSE_ALLOWED_INSTRUCTIONS[ix.data[0]!] : undefined;
    if (!kind) {
      // 첫 실거래에서 지갑이 무엇을 붙였는지 알 수 있게 판별자를 보여 준다(소스에 없는 종류)
      const label = ix.data.length ? `알 수 없음(${ix.data[0]})` : "빈 데이터";
      problems.push(`허용하지 않는 Lighthouse 명령 종류: ${label}`);
      continue;
    }
    names.push(kind.name);
    if (keys.length !== kind.accounts) {
      problems.push(`Lighthouse ${kind.name} 계정 수가 다름(${keys.length}, 소스 ${kind.accounts})`);
      continue;
    }
    if (ix.data[0] === MEMORY_WRITE) {
      // [lighthouse program, system program, payer, memory, source]
      if (keys[0] !== LIGHTHOUSE_PROGRAM_ID || keys[1] !== SYSTEM_PROGRAM_ID) problems.push("Lighthouse MemoryWrite 계정 자리가 소스와 다름");
      if (keys[2] !== feePayer) problems.push("Lighthouse MemoryWrite의 payer가 수수료 지불자가 아님");
      if (keysA.has(keys[3]!)) problems.push("Lighthouse MemoryWrite의 memory가 금고 메시지의 계정임");
      if (!isMemoryPda(keys[3]!, feePayer, ix.data)) problems.push("Lighthouse MemoryWrite의 memory가 메모리 PDA가 아님");
      memorySlots.add(keys[3]!);
    } else if (ix.data[0] === MEMORY_CLOSE) {
      // [lighthouse program, payer, memory]
      if (keys[0] !== LIGHTHOUSE_PROGRAM_ID) problems.push("Lighthouse MemoryClose 계정 자리가 소스와 다름");
      if (keys[1] !== feePayer) problems.push("Lighthouse MemoryClose의 payer가 수수료 지불자가 아님");
      if (keysA.has(keys[2]!)) problems.push("Lighthouse MemoryClose의 memory가 금고 메시지의 계정임");
      if (!isMemoryPda(keys[2]!, feePayer, ix.data)) problems.push("Lighthouse MemoryClose의 memory가 메모리 PDA가 아님");
      memorySlots.add(keys[2]!);
    }
  }

  // 5. 새 계정은 추가 명령이 참조하는 것뿐이고, 쓰기 가능한 새 계정은 memory 자리(payer 메모리 PDA)뿐
  for (const [k, g] of fb) {
    if (keysA.has(k)) continue;
    if (!referenced.has(k)) problems.push(`참조하지 않는 계정 추가(${short(k)})`);
    if (g.signer) problems.push(`새 서명자(${short(k)})`);
    if (g.writable && !memorySlots.has(k)) problems.push(`쓰기 가능한 새 계정(${short(k)})`);
  }

  // 6. 크기(서명까지 붙였을 때)
  const size = encodeCompactU16(b.numSigners).length + 64 * b.numSigners + theirs.length;
  if (size > SOLANA_MAX_TX_BYTES) problems.push(`트랜잭션 크기 ${size}바이트(상한 ${SOLANA_MAX_TX_BYTES})`);

  if (!problems.length) return { ok: true, added: added.length, addedNames: names };
  if (a.instructions.length !== b.instructions.length) problems.push(`명령 수 ${a.instructions.length} → ${b.instructions.length}`);
  return { ok: false, problems: [...new Set(problems)] };
}
