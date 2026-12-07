import { AddressBookEntry, type MockWithdrawAddress } from "@elysia-aid/shared";

/** 주소록 네트워크 입력 후보(업비트 출금 API의 net_type 표기) */
export const UPBIT_NET_TYPES = ["ETH", "BTC", "TRX", "XRP", "SOL"] as const;

/** net_type별 테스트 지갑으로 받을 수 있는 자산(가상 업비트 출금 허용 주소 등록용). 없으면 net_type과 같은 이름의 자산 하나 */
const NET_CURRENCIES: Record<string, string[]> = { ETH: ["ETH", "USDT"], BTC: ["BTC"], TRX: ["TRX", "USDT"] };

/**
 * 업비트 지갑 입력 검사. 업비트 승인 params와 같은 문자 규칙을 쓴다(UpbitWithdrawParams):
 * 여기서 받아 둔 주소가 나중에 승인 스키마에서 거부되면 그 지갑으로는 출금할 수 없기 때문이다.
 */
export function parseUpbitWallet(input: { label: string; netWork: string; address: string; memo: string }): { ok: true; entry: AddressBookEntry } | { ok: false; error: string } {
  const label = input.label.trim();
  const netWork = input.netWork.trim().toUpperCase();
  const address = input.address.trim();
  const memo = input.memo.trim();
  if (!label || !netWork || !address) return { ok: false, error: "라벨·네트워크·주소를 모두 입력하세요." };
  if (!/^[A-Z0-9_-]{1,32}$/.test(netWork)) return { ok: false, error: "네트워크는 net_type 표기(예: ETH, BTC, TRX)로 입력하세요." };
  if (!/^[A-Za-z0-9:._-]{1,128}$/.test(address)) return { ok: false, error: "주소에 쓸 수 없는 문자가 있습니다(영숫자와 : . _ - 만)." };
  if (/^0x/i.test(address) && !/^0x[0-9a-fA-F]{40}$/.test(address)) return { ok: false, error: "EVM 주소는 0x + 16진수 40자리입니다." };
  if (memo && !/^[A-Za-z0-9._-]{1,128}$/.test(memo)) return { ok: false, error: "메모·태그에 쓸 수 없는 문자가 있습니다(영숫자와 . _ - 만)." };
  const parsed = AddressBookEntry.safeParse({ label, netWork, address, ...(memo ? { secondary_address: memo } : {}), exchange: "upbit" });
  if (!parsed.success) return { ok: false, error: "라벨은 64자, 주소는 128자 이하로 입력하세요." };
  return { ok: true, entry: parsed.data };
}

/** 가상 업비트 계정의 출금 허용 주소로 등록할 값(테스트 지갑 하나 → 그 네트워크로 받을 수 있는 자산들) */
export function upbitTestWithdrawAddresses(e: AddressBookEntry): MockWithdrawAddress[] {
  return (NET_CURRENCIES[e.netWork] ?? [e.netWork]).map((currency) => ({
    currency,
    net_type: e.netWork,
    address: e.address,
    ...(e.secondary_address ? { secondary_address: e.secondary_address } : {}),
  }));
}
