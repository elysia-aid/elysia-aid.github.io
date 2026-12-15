/**
 * 조건부 실행(아비트리지, 사람 없이 도는 실행 — 절대 규칙 12)의 정책 값과 거래소별 기능표.
 * 서버·금고·(가짜) enclave가 같은 값을 쓴다. 브라우저에서도 돌아야 하므로 Node 전용 API를 쓰지 않는다.
 *
 * 근거: docs/design-arb-cex.md "정책 값 (확정, 공통 결정 B, 2026-12-05)", "새 한도 (조건부 실행)",
 *       docs/design-arb-solana.md "정책 값", "거래소별 손절 기능표 (공통 결정 F)", S17·S21.
 * 값을 올리려면 enclave 이미지 갱신(새 측정값)과 금고 재승인을 거친다. 여기 값을 바꾸는 PR은 사람이 리뷰한다.
 *
 * 단위
 * - 금액: USDC 10진수 문자열(arb-decimal.ts), 계산은 마이크로 USDC(10^-6) 정수.
 * - 비율: bp(1bp = 0.01%) 정수. 부동소수점을 쓰지 않는다.
 * - 시간: 초 정수.
 */

/** 표와 그 안의 객체·배열을 모두 고정한다(실행 중에 정책 값·기능표가 바뀌지 않게) */
function deepFreeze<T>(o: T): T {
  if (o !== null && typeof o === "object") {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

export interface ArbPolicy {
  /** 다리별 증거금 예산 상한(일반 한도, enclave 절대 상한), USDC */
  marginBudgetUsdcPerLeg: string;
  /** 작은 한도(손절을 따로 보내거나 거래소 손절 미지원 레그) = 일반 상한의 이 비율(bp). 한쪽 다리라도 해당하면 두 다리 모두 */
  smallLimitBps: number;
  /** 레버리지 상한(배, 격리 마진) */
  maxLeverage: number;
  /** 1회 주문 명목 상한 = 그 다리 명목 예산의 이 비율(bp) */
  maxOrderBpsOfNotional: number;
  /** 위임 기간(진입 시작 ~ 진입 만료) 최대 길이(초) */
  maxEntryWindowSec: number;
  /** 탈출 최종 만료 = 진입 만료 + 최대 이 시간(초) */
  maxExitGraceSec: number;
  /** 취소 최종 기한 = 탈출 최종 만료 + 이 시간(초). 고정값(위임장에 넣지 않고 여기서 계산) */
  cancelGraceSec: number;
  /** 가격 허용 폭 상한(오라클 대비, bp) */
  maxEntryPriceToleranceBps: number;
  maxExitPriceToleranceBps: number;
  /** 오라클 신선도(초)·신뢰 구간 상한(bp) */
  oracleMaxAgeSec: number;
  oracleMaxConfidenceBps: number;
  /** 최악 손실 계산의 "몇 초 가격 변동"(bp) */
  secondsMoveBps: number;
  /** 주문 서명 유효 시간(초): CEX recvWindow·Pacifica 서명 유효 시간 */
  orderSignatureValiditySec: number;
  /** 손절 가격 폭 상한(서명 시점 오라클 대비 불리한 방향, bp) */
  maxStopPriceBps: number;
  /** 손절 지정가 허용 폭 상한(트리거 대비, bp) */
  maxStopLimitToleranceBps: number;
  /** 손절 트리거 최소 거리(서명 시점 오라클에서, bp) */
  stopTriggerMinDistanceBps: number;
  /** 실행 손실 상한 = 두 다리 증거금 예산 합의 이 비율(bp). BAS 판단이고 강제 아님 */
  runLossLimitBpsOfMargins: number;
  /** 한쪽 다리 대기 상한(초). BAS 정리(강제 아님) */
  maxOneLegWaitSec: number;
  /** 재진입 횟수 상한 */
  maxReentries: number;
  /**
   * 진입 기간 상한(초): enclave는 그 실행의 첫 진입 서명 시각부터 이 기간 안에서만 진입에 서명한다(사용자 결정 2026-12-08 2차, #132).
   * 거래소 손절로 닫힌 뒤의 재진입을 막는다. 위임장 entry_window_s의 기본값이자 상한
   */
  maxEntryRoundWindowSec: number;
  /** 사용자당 활성 조건부 실행 수 */
  maxActiveRuns: number;
  /** 위임장 발급 시각·진입 시작 시각 대조의 허용 시계 오차(초). 사용자 결정 2026-12-06 */
  clockSkewSec: number;
}

/**
 * 확정 정책 값(공통 결정 B, 2026-12-05). 첫 실제 모드 기준.
 * 사용량 영수증 주기 값은 없다: 영수증은 진입 서명마다 서명 결과와 함께 받는다(사용자 결정 2026-12-06)
 */
export const ARB_POLICY: Readonly<ArbPolicy> = deepFreeze({
  marginBudgetUsdcPerLeg: "1000",
  smallLimitBps: 2000,
  maxLeverage: 3,
  maxOrderBpsOfNotional: 2500,
  maxEntryWindowSec: 7 * 24 * 3600,
  maxExitGraceSec: 24 * 3600,
  cancelGraceSec: 24 * 3600,
  maxEntryPriceToleranceBps: 30,
  maxExitPriceToleranceBps: 100,
  oracleMaxAgeSec: 30,
  oracleMaxConfidenceBps: 50,
  secondsMoveBps: 100,
  orderSignatureValiditySec: 5,
  maxStopPriceBps: 300,
  maxStopLimitToleranceBps: 100,
  stopTriggerMinDistanceBps: 100,
  runLossLimitBpsOfMargins: 1000,
  maxOneLegWaitSec: 30,
  maxReentries: 0,
  maxEntryRoundWindowSec: 300,
  maxActiveRuns: 1,
  clockSkewSec: 60,
} satisfies ArbPolicy);

/** 배포 모드(절대 규칙 11). production 배포만 real. 개발·테스트 모드는 가상 거래소·테스트넷만 */
export type ArbMode = "test" | "real";

export type ArbUnknown = "unknown";
export type ArbMaybe<T> = T | ArbUnknown;

/**
 * 조건부 실행 다리의 거래소. mock-* 는 개발·테스트 모드의 가상 거래소(EXCHANGE=mock 계열)이고,
 * 실제 거래소는 기능표가 확인되기 전까지 어느 모드에서도 열지 않는다(닫힌 기본값).
 * pacifica-testnet은 Pacifica 테스트넷(개발·테스트 모드 전용, 이슈 #83 사용자 결정 3)이다. 실측 전에는 기능표 값이 모두 미확인이라 열리지 않는다.
 * mock-phoenix는 가상 Phoenix(개발·테스트 모드 전용, 이슈 #157)다. 메인넷 phoenix 칸은 규칙 1 개정(사용자 결정) 전까지 닫혀 있다.
 */
export const ARB_VENUES = ["mock-cex-a", "mock-cex-b", "mock-dex", "mexc", "pacifica", "pacifica-testnet", "phoenix", "mock-phoenix", "bybit", "bybit-testnet"] as const;
export type ArbVenue = (typeof ARB_VENUES)[number];

/**
 * Phoenix 실행 키에 보내는 수수료 SOL의 상한(lamports). 위임장 phoenix_account.fee_sol_sent_lamports가 이보다 크면 승인하지 않는다(checkArbParams).
 * "소액 1회"(이슈 #157 E-2)를 수로 묶은 값: 0.05 SOL = 주문 우선 수수료 상한(0.00001 SOL) + 서명 수수료로 수천 건 분량.
 * 사용자가 정한 값이 아니라 막는 쪽 기본값으로 둔 것이다. 바꾸는 PR은 사람이 리뷰한다
 */
export const PHOENIX_FEE_SOL_MAX_LAMPORTS = 50_000_000n;

/** Phoenix 계열 다리: 위임장 다리에 phoenix_account(메인 지갑·수수료 지불자)가 있어야 하고, 서명은 Solana 트랜잭션 메시지다 */
export const PHOENIX_VENUES = ["phoenix", "mock-phoenix"] as const satisfies readonly ArbVenue[];
export function isPhoenixVenue(venue: string): venue is (typeof PHOENIX_VENUES)[number] {
  return (PHOENIX_VENUES as readonly string[]).includes(venue);
}

export type ArbInstrument = "perp" | "spot";

/** 다리의 손절 방식(design-arb-solana S21): attached = (가) 진입 주문에 붙인 손절, separate = (나) 따로 보내는 손절 */
export type StopMode = "attached" | "separate";

export interface ArbVenueCapabilities {
  venue: ArbVenue;
  kind: "mock" | "cex" | "account_dex" | "onchain_dex";
  /** 이 거래소 다리를 열 수 있는 배포 모드. 비어 있으면 어디서도 열지 않는다 */
  openIn: readonly ArbMode[];
  instruments: ArbMaybe<readonly ArbInstrument[]>;
  /**
   * (가) 진입 주문에 손절을 붙여 한 주문·한 서명으로 낼 수 있고, S21 조건 ①~④(따로 취소 불가, 개별 취소·일부 탈출로
   * 사라지거나 줄지 않음, 덮어써도 전체 포지션, 포지션 0이면 자동 소멸)를 테스트넷 실측으로 확인했으면 true.
   * 상품 팀 답만으로는 true로 바꾸지 않는다.
   */
  attachedStop: ArbMaybe<boolean>;
  /** (나) 거래소에 머무는 reduce-only 손절(트리거) 주문을 따로 보낼 수 있으면 true */
  separateStop: ArbMaybe<boolean>;
  /** 거래소가 주문 서명 시각을 자기 시계로 검사하며 허용하는 유효 시간(초) 범위. 정책 값(5초)이 이 안이어야 연다 */
  signatureValiditySec: ArbMaybe<{ min: number; max: number }>;
  /**
   * 선물 다리를 격리 마진으로 강제해 열 수 있으면 true. true가 아니면 선물 다리를 열지 않는다(레버리지 상한 "3배, 격리").
   * 교차 마진이면 손실이 계정 담보 전체까지 갈 수 있어 최악 손실(명목 전액 상한)이 성립하지 않는다.
   */
  isolatedMargin: ArbMaybe<boolean>;
  /**
   * 재전송 방어(사용자 결정 D4 2026-12-06): 거래소가 같은 서명 요청을 다시 받으면 거부하고, client_order_id를 유일하게
   * 강제하는지(이미 쓴 ID로 새 주문을 받지 않음). 따로 보내는 손절의 같은 ID 교체는 살아 있는 그 ID 손절에만 적용하고
   * 체결·취소된 ID의 교체는 거부하는지도 이 항목에 포함한다. true가 확인되기 전에는 그 거래소 다리를 열지 않는다.
   * enclave의 손절 예약(손절 ID마다 수량 한 번, 그 합)은 같은 ID 손절 중 하나만 체결된다는 이 조건에 기댄다.
   * 재봉인 뒤 같은 손절 ID 재서명(이슈 #81)도 이 조건에 기댄다: 같은 ID가 살아 있으면 교체, 끝났으면 거부, 거래소에 닿은 적
   * 없으면 새로 건다. 그래서 재서명은 감소 예산을 새로 잡지 않는다. 다른 거래소도 기능표에서 이 동작을 확인해야 true다.
   */
  replayProtection: ArbMaybe<boolean>;
  /** 최악 손실 계산에 쓰는 테이커 수수료(bp). 모르면 최악 손실을 계산하지 않는다(승인하지 않음) */
  takerFeeBps: ArbMaybe<number>;
  /**
   * 따로 보내는 손절(트리거 주문)에 주문 ID 칸이 없어 ID로 조회·취소·교체할 수 없는 거래소(MEXC planorder)면 true.
   * 공유 계정에서는 enclave가 어느 트리거 주문이 실행의 것인지 가려낼 수 없으므로 이 거래소 다리는 이 실행만 쓰는 전용 계정
   * (account_scope "dedicated")에서만 연다(checkArbParams dedicated_account_required, 사용자 결정 2026-12-14).
   * 전용 계정 다리는 탈출 뒤 그 계정·위임장 마켓의 트리거 주문을 모두 취소한다(enclave order.cancel_stops)
   */
  stopsWithoutClientId?: true;
  /** 값의 출처 */
  sources: readonly string[];
}

/** 조건부 실행 거래소별 기능표(design-v2 D35의 자리, 공통 결정 F). 확인하지 않은 값은 "unknown"(닫힌 기본값) */
export const ARB_VENUE_CAPABILITIES: Readonly<Record<ArbVenue, ArbVenueCapabilities>> = deepFreeze({
  "mock-cex-a": {
    venue: "mock-cex-a",
    kind: "mock",
    openIn: ["test"],
    instruments: ["perp"],
    attachedStop: true,
    separateStop: true,
    signatureValiditySec: { min: 1, max: 60 },
    isolatedMargin: true,
    replayProtection: true,
    takerFeeBps: 10,
    sources: ["가상 거래소 명세(이 표가 기준). 다음 이슈의 가상 거래소가 이 동작을 구현한다"],
  },
  "mock-cex-b": {
    venue: "mock-cex-b",
    kind: "mock",
    openIn: ["test"],
    instruments: ["perp"],
    attachedStop: true,
    separateStop: true,
    signatureValiditySec: { min: 1, max: 60 },
    isolatedMargin: true,
    replayProtection: true,
    takerFeeBps: 10,
    sources: ["가상 거래소 명세(이 표가 기준). 다음 이슈의 가상 거래소가 이 동작을 구현한다"],
  },
  "mock-dex": {
    venue: "mock-dex",
    kind: "mock",
    openIn: ["test"],
    instruments: ["perp"],
    // 손절을 따로 보내는 레그(작은 한도) 경로를 시험하기 위한 가상 거래소
    attachedStop: false,
    separateStop: true,
    signatureValiditySec: { min: 1, max: 60 },
    isolatedMargin: true,
    replayProtection: true,
    takerFeeBps: 10,
    sources: ["가상 거래소 명세(이 표가 기준). 손절을 따로 보내는 (나) 레그를 시험한다"],
  },
  // MEXC USDT 무기한 선물(contract API). 값은 공개 문서 기준이고(2026-12-14), 첫 실거래 전 사람이 소액으로 실측해 확인한다
  // (docs/cex-live-checklist.md). 열리는 곳은 실제 모드뿐이다(MEXC 선물은 테스트넷이 없다).
  mexc: {
    venue: "mexc",
    kind: "cex",
    openIn: ["real"],
    instruments: ["perp"],
    // 공유 계정 다리는 붙인 손절을 쓸 수 없다(shared_attached_stop) → (나) 따로 보내는 손절 + 작은 한도
    attachedStop: false,
    separateStop: true,
    signatureValiditySec: { min: 1, max: 60 },
    isolatedMargin: true,
    replayProtection: true,
    takerFeeBps: 2,
    stopsWithoutClientId: true,
    sources: [
      "문서 기준(contract API): 서명 = HMAC-SHA256(accessKey + Request-Time + 파라미터), Recv-Window 헤더로 유효 시간 지정(초, 최대 60)",
      "격리 마진: 주문마다 openType=1(격리)과 leverage를 넣는다(주문 필드라 enclave가 위임장 값으로 강제한다)",
      "손절: 따로 보내는 트리거 주문(planorder, 청산 방향만)으로 건다. 붙인 손절은 쓰지 않는다(공유 계정 규칙)",
      "전용 계정 필수(사용자 결정 2026-12-14): planorder에는 externalOid가 없어(문서 표·응답) 공유 계정에서 실행의 손절을 가려낼 수 없다. 이 실행만 쓰는 서브계정 다리만 열고, 탈출 뒤 planorder/cancel_all {symbol}로 위임장 마켓의 트리거 주문을 모두 취소한다",
      "재전송 방어: externalOid 중복 거부와 Recv-Window 만료 거부는 첫 실거래 전 실측으로 확인한다",
      "수수료: 테이커 0.02%(비VIP 기본, elysia-perps 스캐너 설정과 같다). 브로커 태그는 서명 밖 source 헤더(BAS가 붙인다)",
    ],
  },
  pacifica: {
    venue: "pacifica",
    kind: "account_dex",
    openIn: [],
    instruments: "unknown",
    attachedStop: "unknown",
    separateStop: "unknown",
    signatureValiditySec: "unknown",
    isolatedMargin: "unknown",
    replayProtection: "unknown",
    takerFeeBps: "unknown",
    sources: [
      "미확인: TP/SL 붙이기·reduce-only 트리거·같은 ID 대체는 [상품 팀 확인](design-arb-solana 거래소별 손절 기능표)",
      "서명 유효 시간 API 기본 5초·허용 1~60초는 문서 기준이고, 자기 시계로 강제하는지는 [상품 팀 확인](S16)",
      "미확인: 같은 서명 요청 재수신 거부·client_order_id 유일 강제(재전송 방어). 확인 전에는 열지 않는다(사용자 결정 D4 2026-12-06)",
      "미확인: 같은 client_order_id 손절 재서명이 살아 있으면 교체·끝났으면 거부·닿은 적 없으면 새로 걸리는지(재봉인 같은 ID 재서명, 이슈 #81). 이것도 확인돼야 replayProtection이 true다",
    ],
  },
  // Pacifica 테스트넷(이슈 #83 사용자 결정 3). 개발·테스트 모드에서만 열 수 있는 자리이고, 아래 값이 모두 미확인이라 지금은
  // checkArbParams가 거부한다(no_stop_mechanism, replay_protection_unconfirmed 등). 값은 사람이 돌린 테스트넷 실측
  // (packages/pacifica-testnet, 인계서 "사람이 할 실측 절차")의 결과로만 바꾼다. 실제 pacifica 칸은 바꾸지 않는다.
  "pacifica-testnet": {
    venue: "pacifica-testnet",
    kind: "account_dex",
    openIn: ["test"],
    instruments: "unknown",
    attachedStop: "unknown",
    separateStop: "unknown",
    signatureValiditySec: "unknown",
    isolatedMargin: "unknown",
    replayProtection: "unknown",
    takerFeeBps: "unknown",
    sources: [
      "문서로 확인(2026-12-06): 테스트넷 주소, 서명 메시지 형식, create_order의 take_profit·stop_loss 필드, create_stop_order의 reduce_only·client_order_id, DUPLICATE_CLIENT_ORDER_ID(36) 오류 코드",
      "실측 전 미확인: IOC 진입에 붙인 손절의 동작(S21 ①~④), 손절이 거래소에 머무는지, 같은 client_order_id 손절 교체, 같은 서명 재수신 거부, 미래 시각 거부, expiry_window 최댓값, 격리 마진, 수수료",
      "isolatedMargin을 true로 바꾸는 조건: Pacifica 레버리지·마진 방식은 주문이 아닌 계정 설정(update_leverage 등)이라 enclave 주문 서명이 위임장 레버리지를 강제하지 못한다. 금고가 계정 레버리지·격리 마진을 직접 서명해 설정하고 조회로 확인하는 단계가 생기기 전에는 바꾸지 않는다(규칙 12, 레버리지 상한 3배 격리)",
      "브로커 태그(규칙 8): Pacifica 주문의 빌더 코드 필드가 서명 대상인지·값은 미확인. 지금 주문 메시지에는 넣지 않는다(태그는 주문을 막지 않음)",
    ],
  },
  phoenix: {
    venue: "phoenix",
    kind: "onchain_dex",
    openIn: [],
    instruments: "unknown",
    attachedStop: "unknown",
    separateStop: "unknown",
    signatureValiditySec: "unknown",
    isolatedMargin: "unknown",
    replayProtection: "unknown",
    takerFeeBps: "unknown",
    sources: ["미확인: 운용 컨트랙트(외부 감사 전)·트리거 주문 유무 [상품 팀 확인](design-arb-solana S21)"],
  },
  // 가상 Phoenix(이슈 #157). 메인넷 phoenix 칸과 따로 둔다: 메인넷 칸은 규칙 1 개정(같은 지갑 계정 사이 담보 이동, P2-5) 전까지 닫혀 있다
  "mock-phoenix": {
    venue: "mock-phoenix",
    kind: "mock",
    openIn: ["test"],
    instruments: ["perp"],
    // 위임 키가 TP/SL을 취소할 수 있어 (가)의 조건 ①을 거래소 동작으로 충족하지 못한다 → (나) 따로 보내는 손절 + 작은 한도(사용자 결정 2026-12-08, #157)
    attachedStop: false,
    separateStop: true,
    signatureValiditySec: { min: 1, max: 60 },
    isolatedMargin: true,
    replayProtection: true,
    takerFeeBps: 10,
    sources: [
      "가상 거래소 명세(packages/shared/src/phoenix-mock.ts가 기준). 진입·탈출은 메인넷 Phoenix IOC 명령 바이트(phoenix.ts)를 가짜 프로그램 ID로 쓴다",
      "손절 방식 (나)·작은 한도: 사용자 결정 2026-12-08(#157 질문 3). 근거: docs/arb-solana-phoenix-delegate.md 2.1 11번(위임 키가 TP/SL 생성·취소 가능), P1",
      "isolatedMargin·takerFeeBps는 가상 값이다. 메인넷 Phoenix의 마진 방식·수수료는 메인넷 칸을 열 때 따로 확인한다",
    ],
  },
  // Bybit USDT 무기한 선물(v5, 통합계정). 값은 공개 문서 기준이고(2026-12-14), 테스트넷(bybit-testnet)에서 사람이 실측해
  // 확인한 뒤 첫 실거래를 한다(docs/cex-live-checklist.md).
  bybit: {
    venue: "bybit",
    kind: "cex",
    openIn: ["real"],
    instruments: ["perp"],
    attachedStop: false,
    separateStop: true,
    signatureValiditySec: { min: 1, max: 60 },
    isolatedMargin: true,
    replayProtection: true,
    takerFeeBps: 5.5,
    sources: [
      "문서 기준(v5): 서명 = HMAC-SHA256(timestamp + apiKey + recv_window + 본문), X-BAPI-RECV-WINDOW로 유효 시간 지정(ms)",
      "격리 마진: 통합계정의 마진 방식은 계정 설정이다. 금고가 봉인 전 탐침으로 ISOLATED_MARGIN을 확인한 계정만 받고, 레버리지는 enclave가 위임장 값으로 서명한 set-leverage로 진입 전에 맞춘다",
      "손절: 따로 보내는 조건부 주문(triggerPrice, reduceOnly, closeOnTrigger)으로 건다. 붙인 손절은 쓰지 않는다(공유 계정 규칙)",
      "재전송 방어: orderLinkId 중복 거부와 recv_window 만료 거부는 테스트넷 실측으로 확인한다",
      "수수료: 테이커 0.055%(비VIP 기본). 브로커 태그는 서명 밖 Referer 헤더(BAS가 붙인다)",
    ],
  },
  "bybit-testnet": {
    venue: "bybit-testnet",
    kind: "cex",
    openIn: ["test"],
    instruments: ["perp"],
    attachedStop: false,
    separateStop: true,
    signatureValiditySec: { min: 1, max: 60 },
    isolatedMargin: true,
    replayProtection: true,
    takerFeeBps: 5.5,
    sources: ["bybit 칸과 같은 값(테스트넷 api-testnet.bybit.com). 실측 결과로 두 칸을 함께 고친다"],
  },
} satisfies Record<ArbVenue, ArbVenueCapabilities>);

/** 클수록 느슨해지는 정책 값(상한) */
const UPPER_BOUND_KEYS = [
  "smallLimitBps",
  "maxLeverage",
  "maxOrderBpsOfNotional",
  "maxEntryWindowSec",
  "maxExitGraceSec",
  "cancelGraceSec",
  "maxEntryPriceToleranceBps",
  "maxExitPriceToleranceBps",
  "oracleMaxAgeSec",
  "oracleMaxConfidenceBps",
  "orderSignatureValiditySec",
  "maxStopPriceBps",
  "maxStopLimitToleranceBps",
  "runLossLimitBpsOfMargins",
  "maxOneLegWaitSec",
  "maxReentries",
  "maxEntryRoundWindowSec",
  "maxActiveRuns",
  "clockSkewSec",
] as const satisfies readonly (keyof ArbPolicy)[];
/** 작을수록 느슨해지는 정책 값(하한). secondsMoveBps가 작으면 최악 손실이 작게 보인다 */
const LOWER_BOUND_KEYS = ["stopTriggerMinDistanceBps", "secondsMoveBps"] as const satisfies readonly (keyof ArbPolicy)[];

/**
 * 넘겨받은 정책이 확정값(ARB_POLICY)보다 느슨한 항목. 비어 있어야 쓸 수 있다.
 * 정책을 더 엄격하게 하는 것(enclave 내장 값)은 허용하고, 완화는 enclave 이미지 갱신·금고 재승인으로만 한다(규칙 12).
 */
export function looserPolicyKeys(policy: Readonly<ArbPolicy>): (keyof ArbPolicy)[] {
  const out: (keyof ArbPolicy)[] = [];
  const num = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  for (const k of UPPER_BOUND_KEYS) if (!num(policy[k]) || policy[k] > ARB_POLICY[k]) out.push(k);
  for (const k of LOWER_BOUND_KEYS) if (!num(policy[k]) || policy[k] < ARB_POLICY[k]) out.push(k);
  const m = policy.marginBudgetUsdcPerLeg;
  // 정수 문자열만 받는다(확정값 "1000"). 소수·이상한 값은 느슨한 것으로 본다
  if (typeof m !== "string" || !/^(0|[1-9]\d{0,15})$/.test(m) || BigInt(m) > BigInt(ARB_POLICY.marginBudgetUsdcPerLeg)) out.push("marginBudgetUsdcPerLeg");
  return out;
}

export function arbVenueCapabilities(venue: ArbVenue): ArbVenueCapabilities {
  return ARB_VENUE_CAPABILITIES[venue];
}

/**
 * 기능표로 정한 다리의 손절 방식. (가)가 확인됐으면 attached, 아니면 (나)가 확인됐을 때 separate,
 * 둘 다 확인되지 않았으면 null(그 다리를 열지 않는다, S21). 위임장 값으로 고르지 않는다(S17).
 */
export function resolveStopMode(venue: ArbVenue): StopMode | null {
  const c = ARB_VENUE_CAPABILITIES[venue];
  if (c.attachedStop === true) return "attached";
  if (c.separateStop === true) return "separate";
  return null;
}
