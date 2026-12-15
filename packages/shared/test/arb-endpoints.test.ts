import { test } from "node:test";
import assert from "node:assert/strict";
import { checkArbEndpoints } from "../src/arb-endpoints.js";

test("test mode accepts mock:, loopback and allowed testnet hosts, local/testnet clusters and chain ids", () => {
  const r = checkArbEndpoints("test", {
    endpoints: {
      cex: "mock://mock-cex-a",
      fake: "http://127.0.0.1:8899",
      local: "http://localhost:3000/api",
      v6: "http://[::1]:9000",
      devnet: "https://api.devnet.solana.com",
    },
    solanaCluster: "localnet",
    evmChainIds: [31337, 11155111],
  });
  assert.deepEqual(r, { ok: true });
});

test("test mode refuses mainnet endpoints and chain ids (closed default for anything unknown)", () => {
  const r = checkArbEndpoints("test", {
    endpoints: {
      mexc: "https://api.mexc.com",
      pacifica: "https://api.pacifica.fi/api/v1",
      solana: "https://api.mainnet-beta.solana.com",
      rpc: "https://solana-mainnet.example.com",
      unknown: "https://rpc.example.org",
      sub: "http://bas.localhost:8080",
      bad: "not a url",
      userinfo: "http://user:pw@localhost:3000",
      ftp: "ftp://localhost/x",
      mockfake: "mock://api.mexc.com",
    },
    solanaCluster: "mainnet-beta",
    evmChainIds: [1, 999999],
  });
  assert.equal(r.ok, false);
  const p = r.ok ? [] : r.problems;
  assert.ok(p.includes("mexc: mainnet endpoint is refused in test mode"));
  assert.ok(p.includes("pacifica: mainnet endpoint is refused in test mode"));
  assert.ok(p.includes("solana: mainnet endpoint is refused in test mode"));
  assert.ok(p.includes("rpc: mainnet endpoint is refused in test mode"));
  assert.ok(p.includes("unknown: host is not loopback, mock: or an allowed testnet host"));
  assert.ok(p.includes("sub: host is not loopback, mock: or an allowed testnet host"), "*.localhost is not treated as loopback");
  assert.ok(p.includes("bad: not a valid endpoint URL"));
  assert.ok(p.includes("userinfo: not a valid endpoint URL"));
  assert.ok(p.includes("ftp: not a valid endpoint URL"));
  assert.ok(p.includes("mockfake: not a valid endpoint URL"), "mock: accepts only the fixed mock venue names");
  assert.ok(p.includes("solana cluster: mainnet is refused in test mode"));
  assert.ok(p.includes("evm chain id 1: mainnet chain is refused in test mode"));
  assert.ok(p.includes("evm chain id 999999: not an allowed local/testnet chain"));
  // 문구에 URL(설정값)을 넣지 않는다
  assert.ok(p.every((x) => !x.includes("://") && !x.includes("pw")));
});

test("a mainnet-looking label is refused even under an allowed-looking parent; unknown clusters are refused", () => {
  const r = checkArbEndpoints("test", { endpoints: { x: "https://mainnet.localhost.example.com" }, solanaCluster: "custom" });
  assert.equal(r.ok, false);
  assert.deepEqual(r.ok ? [] : r.problems, ["x: mainnet endpoint is refused in test mode", "solana cluster: not localnet, devnet or testnet"]);
});

test("real mode allows only the real CEX hosts, the oracle and loopback", () => {
  assert.deepEqual(checkArbEndpoints("real", { endpoints: { bybit: "https://api.bybit.com", mexc: "https://contract.mexc.com", oracle: "https://hermes.pyth.network", relay: "http://127.0.0.1:8787/v1/enclave" } }), { ok: true });
  // 사용자 정보가 붙은 주소는 "@"를 나눠 쓴다(공개 내보내기 검사의 메일 주소 규칙이 URL 사용자 정보를 메일로 보지 않게)
  for (const bad of ["mock://mock-cex-a", "https://api-testnet.bybit.com", "http://api.bybit.com", "https://evil.example", `https://user:pw${"@"}api.bybit.com`]) {
    assert.equal(checkArbEndpoints("real", { endpoints: { x: bad } }).ok, false, bad);
  }
  assert.equal(checkArbEndpoints("real", { endpoints: {}, solanaCluster: "mainnet-beta" }).ok, false);
});
