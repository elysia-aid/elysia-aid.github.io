import { DEAD } from "./fixtures.js";

/**
 * 테스트 벡터. 기대 hex는 이전 로컬 구현의 MEXC 서명 함수(signQuery)로 같은 입력을 서명해 만들었고,
 * signer.test.ts가 WebCrypto와 node:crypto HMAC-SHA256으로 다시 확인한다. 모두 더미 값이다.
 */
export const VECTORS: { name: string; secret: string; params: Record<string, string>; recvWindow: number; timestamp: number; query: string; hex: string }[] = [
  {
    name: "withdraw (spike vector)",
    secret: "dummy-secret-not-a-real-key",
    params: { coin: "USDT", netWork: "ETH", address: DEAD, amount: "10", withdrawOrderId: "spike-0001" },
    recvWindow: 5000,
    timestamp: 1700000000000,
    query: `coin=USDT&netWork=ETH&address=${DEAD}&amount=10&withdrawOrderId=spike-0001&recvWindow=5000&timestamp=1700000000000`,
    hex: "dd3693763bb30b8740df94d3f3b52604ff52f96cd625e3840ba1ddb772b21966",
  },
  {
    name: "spot order",
    secret: "dummy-secret-not-a-real-key",
    params: { symbol: "ELUSDT", side: "BUY", type: "MARKET", quoteOrderQty: "25.5", newClientOrderId: "aid-apv_01TEST" },
    recvWindow: 30000,
    timestamp: 1762941600000,
    query: "symbol=ELUSDT&side=BUY&type=MARKET&quoteOrderQty=25.5&newClientOrderId=aid-apv_01TEST&recvWindow=30000&timestamp=1762941600000",
    hex: "19ea21cd151a9dbd0f328bc1bc39d26a2706588bf933121c9dd0122639969d1c",
  },
  {
    name: "URL encoding + non-ASCII secret",
    secret: "더미-시크릿 ✓",
    params: { coin: "EL", netWork: "ETH", address: DEAD, amount: "0.00000001", withdrawOrderId: "a b+c/한=&" },
    recvWindow: 30000,
    timestamp: 1762941600123,
    query: `coin=EL&netWork=ETH&address=${DEAD}&amount=0.00000001&withdrawOrderId=a+b%2Bc%2F%ED%95%9C%3D%26&recvWindow=30000&timestamp=1762941600123`,
    hex: "d5d811849b6493b1f8a14de2c2ad7bea92b881bd2c32cf7850b39a45f23600a0",
  },
];
