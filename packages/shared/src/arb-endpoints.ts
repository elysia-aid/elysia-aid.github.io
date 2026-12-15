import type { ArbMode } from "./arb-policy.js";

/**
 * 조건부 실행의 빌드(배포)별 엔드포인트 검사(절대 규칙 11, design-arb-cex "구조 개정 후 순서",
 * design-arb-solana S15: test 배포에 메인넷 엔드포인트를 설정하면 서버·실행 서버·enclave가 시작을 거부한다).
 * 브라우저에서도 돈다(URL만 쓴다).
 *
 * 개발·테스트 모드는 허용 목록 방식(닫힌 기본값)이다: 아래에 없는 호스트·체인은 메인넷인지 몰라도 거부한다.
 * - 엔드포인트: mock: 스킴(프로세스 안 가상 거래소), 루프백(정확히 localhost·127.0.0.1·::1), 테스트넷 허용 호스트만
 * - Solana 클러스터: localnet·devnet·testnet만
 * - EVM 체인 ID: 로컬·테스트넷 허용 목록만
 * 실제 모드(production) 엔드포인트 표는 이 빌드에 없다(개발 에이전트는 메인넷을 부르지 않는다). 실제 모드는 거부한다.
 */

/**
 * 테스트넷 허용 호스트. 늘리려면 그 호스트가 메인넷이 아님을 확인하고 사람이 리뷰한다.
 * - test-api.pacifica.fi, test-ws.pacifica.fi: Pacifica 공개 문서(rest-api, websocket)와 공식 SDK common/constants.py의 테스트넷 주소(이슈 #83)
 */
export const ARB_TEST_ALLOWED_HOSTS: readonly string[] = Object.freeze(["api.devnet.solana.com", "api.testnet.solana.com", "test-api.pacifica.fi", "test-ws.pacifica.fi", "api-testnet.bybit.com"]);

/**
 * 실제 모드(production) 허용 호스트(docs/cex-live-contract.md). 실제 CEX 다리(Bybit·MEXC 선물)와 서명 오라클(Pyth Hermes)만.
 * 늘리려면 그 호스트가 다리·오라클에 꼭 필요한지 확인하고 사람이 리뷰한다. 루프백(enclave 중계)은 따로 받는다.
 */
export const ARB_REAL_ALLOWED_HOSTS: readonly string[] = Object.freeze(["api.bybit.com", "contract.mexc.com", "hermes.pyth.network"]);

/** mock: 스킴에서 받는 가상 거래소 이름(프로세스 안 장부) */
export const ARB_MOCK_HOSTS: readonly string[] = Object.freeze(["mock-cex-a", "mock-cex-b", "pacifica", "solana-localnet", "test-oracle"]);

/** 알려진 메인넷 호스트(거부 사유를 분명히 하려는 목록. 허용 판정은 허용 목록이 한다) */
export const ARB_KNOWN_MAINNET_HOSTS: readonly string[] = Object.freeze([
  "api.mexc.com",
  "contract.mexc.com",
  "futures.mexc.com",
  "api.pacifica.fi",
  "app.pacifica.fi",
  "api.mainnet-beta.solana.com",
  "hermes.pyth.network",
  "api.bybit.com",
  "api.bytick.com",
]);

export const ARB_TEST_SOLANA_CLUSTERS: readonly string[] = Object.freeze(["localnet", "devnet", "testnet"]);

/** 로컬(31337 anvil/hardhat, 1337)·테스트넷(Sepolia, Holesky, Base Sepolia, Arbitrum Sepolia) */
export const ARB_TEST_EVM_CHAIN_IDS: readonly number[] = Object.freeze([31337, 1337, 11155111, 17000, 84532, 421614]);

/** 알려진 메인넷 체인 ID(거부 사유 표시용) */
export const ARB_KNOWN_MAINNET_EVM_CHAIN_IDS: readonly number[] = Object.freeze([1, 10, 56, 100, 137, 250, 324, 1101, 5000, 8453, 42161, 43114, 59144, 534352]);

export interface ArbEndpointConfig {
  /** 이름 → URL(거래소 API, RPC, 오라클 등) */
  endpoints: Readonly<Record<string, string>>;
  /** Solana 클러스터 이름. 쓰지 않으면 null·생략 */
  solanaCluster?: string | null;
  /** EVM 체인 ID. 쓰지 않으면 빈 배열·생략 */
  evmChainIds?: readonly number[];
}

export type ArbEndpointCheck = { ok: true } | { ok: false; problems: string[] };

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function hostVerdict(raw: string): "ok" | "mainnet" | "unknown" | "invalid" {
  if (typeof raw !== "string") return "invalid";
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "invalid";
  }
  // mock:은 정해진 가상 거래소 이름만 받는다(mock://api.mexc.com 같은 헷갈리는 값을 막는다)
  if (u.protocol === "mock:") return ARB_MOCK_HOSTS.includes(u.hostname.toLowerCase()) ? "ok" : "invalid";
  if (!["http:", "https:", "ws:", "wss:"].includes(u.protocol)) return "invalid";
  // 사용자 정보가 붙은 URL은 받지 않는다(호스트를 헷갈리게 쓰는 것을 막는다)
  if (u.username || u.password) return "invalid";
  const h = u.hostname.toLowerCase();
  if (ARB_KNOWN_MAINNET_HOSTS.includes(h) || /(^|[.-])mainnet([.-]|$)/.test(h)) return "mainnet";
  // *.localhost는 받지 않는다: 시스템 리졸버·hosts 설정에 따라 밖으로 풀릴 수 있다(닫힌 기본값)
  if (LOOPBACK.has(h)) return "ok";
  if (ARB_TEST_ALLOWED_HOSTS.includes(h)) return "ok";
  return "unknown";
}

/** 배포 모드의 엔드포인트·체인 설정을 검사한다. 문제가 하나라도 있으면 시작하지 않는다 */
export function checkArbEndpoints(mode: ArbMode, c: ArbEndpointConfig): ArbEndpointCheck {
  if (mode === "real") return checkRealEndpoints(c);
  if (mode !== "test") return { ok: false, problems: ["unknown mode"] };
  const problems: string[] = [];
  const entries = Object.entries(c?.endpoints ?? {});
  for (const [name, url] of entries) {
    const v = hostVerdict(url);
    // 설정값(URL)은 문구에 넣지 않는다(쿼리·사용자 정보에 비밀이 섞일 수 있다). 이름과 판정만
    if (v === "mainnet") problems.push(`${name}: mainnet endpoint is refused in test mode`);
    else if (v === "unknown") problems.push(`${name}: host is not loopback, mock: or an allowed testnet host`);
    else if (v === "invalid") problems.push(`${name}: not a valid endpoint URL`);
  }
  const cluster = c?.solanaCluster;
  if (cluster !== undefined && cluster !== null && !ARB_TEST_SOLANA_CLUSTERS.includes(cluster)) {
    problems.push(cluster === "mainnet-beta" || cluster === "mainnet" ? "solana cluster: mainnet is refused in test mode" : "solana cluster: not localnet, devnet or testnet");
  }
  for (const id of c?.evmChainIds ?? []) {
    if (!Number.isSafeInteger(id)) problems.push("evm chain id: not an integer");
    else if (ARB_KNOWN_MAINNET_EVM_CHAIN_IDS.includes(id)) problems.push(`evm chain id ${id}: mainnet chain is refused in test mode`);
    else if (!ARB_TEST_EVM_CHAIN_IDS.includes(id)) problems.push(`evm chain id ${id}: not an allowed local/testnet chain`);
  }
  return problems.length ? { ok: false, problems } : { ok: true };
}

/**
 * 실제 모드 검사(docs/cex-live-contract.md): https의 ARB_REAL_ALLOWED_HOSTS와 루프백(http, enclave 중계)만 받는다.
 * mock:·테스트넷·그 밖의 호스트, Solana 클러스터·EVM 체인 설정은 이 빌드의 실제 모드에 없으므로 거부한다.
 */
function checkRealEndpoints(c: ArbEndpointConfig): ArbEndpointCheck {
  const problems: string[] = [];
  for (const [name, raw] of Object.entries(c?.endpoints ?? {})) {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      problems.push(`${name}: not a valid endpoint URL`);
      continue;
    }
    const h = u.hostname.toLowerCase();
    if (u.username || u.password) problems.push(`${name}: not a valid endpoint URL`);
    else if (LOOPBACK.has(h) && (u.protocol === "http:" || u.protocol === "https:")) continue;
    else if (u.protocol === "https:" && ARB_REAL_ALLOWED_HOSTS.includes(h)) continue;
    else problems.push(`${name}: host is not an allowed real-mode host`);
  }
  if (c?.solanaCluster !== undefined && c?.solanaCluster !== null) problems.push("solana cluster: not part of the real-mode CEX build");
  if ((c?.evmChainIds ?? []).length) problems.push("evm chain id: not part of the real-mode CEX build");
  return problems.length ? { ok: false, problems } : { ok: true };
}
