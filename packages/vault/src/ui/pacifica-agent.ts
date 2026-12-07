import { parsePacificaMessage } from "@elysia-aid/shared";
import { h, mount, errorText } from "../dom.js";
import type { VaultRecord } from "../envelope.js";
import { unb64u } from "../b64.js";
import { evaluatePrf } from "../passkey.js";
import { checkPrimaryKey } from "../session.js";
import { discoverWalletStandard, type MainWallet, type MainWalletConnector } from "../solana/wallet-standard.js";
import { ed25519Supported, newPacificaAgentKey } from "../pacifica/agent-key.js";
import { describeAgentManage, pacificaAgentAvailable, prepareAgentManage, runAgentProbe, signAgentManage, type AgentProbeRun } from "../pacifica/agent-flow.js";
import type { PacificaAgentManageKind } from "@elysia-aid/shared";
import { deletePacificaAgentKey, loadPacificaAgentKey, savePacificaAgentKey, type StoredPacificaAgentKey } from "../store.js";

/**
 * 화면 #/pacifica-agent: Pacifica 거래 전용 키(agent 키, 테스트넷) — 이슈 #84.
 * ① 메인 솔라나 지갑 연결(Wallet Standard) ② agent 키 만들기·지우기 ③ 등록·해지 요청(메인 지갑 서명) ④ 등록 확인·탐침과 판정(지금은 언제나 막음).
 * 개발·테스트 모드에서만 연다(pacificaAgentAvailable). 서버·지갑이 준 글자는 textContent로만 넣는다(dom.ts).
 * agent 키를 만들고·바꾸고·지우고, agent 키로 서명하는 동작은 이 금고의 패스키(지문·얼굴) 인증 뒤에만 한다.
 */

const short = (s: string) => (s.length > 16 ? `${s.slice(0, 6)}…${s.slice(-6)}` : s);

/** 탐침 단계 이름(화면용) */
const STEP_LABEL: Record<string, string> = {
  agent_bound: "등록 확인(없는 주문 취소)",
  withdraw: "출금(금액 0)",
  transfer_self: "하위 계정 이동: 계정 자신(금액 0)",
  transfer_arbitrary: "하위 계정 이동: 임의 계정(금액 0)",
};

/** 이 금고의 패스키 인증: PRF로 금고를 열 수 있는지(주 키 확인)까지 본다. 실패하면 예외 */
export function vaultPasskeyCheck(record: VaultRecord): () => Promise<void> {
  return async () => {
    const prf = await evaluatePrf(record.credential_id, unb64u(record.prf_salt), record.meta.rp_id);
    await checkPrimaryKey(record, prf);
  };
}

export interface PacificaAgentScreenOptions {
  win?: Window;
  /** 생체 인증(테스트에서 바꾼다). 기본은 이 금고의 패스키 */
  authorize?: () => Promise<void>;
}

export async function renderPacificaAgent(root: HTMLElement, go: (r: string) => void, record: VaultRecord, opts: PacificaAgentScreenOptions = {}): Promise<void> {
  if (!pacificaAgentAvailable()) {
    mount(root, h("section", { class: "card" }, h("p", { class: "bad" }, "이 화면은 개발·테스트 모드에서만 열립니다."), h("button", { onclick: () => go("#/") }, "홈")));
    return;
  }
  const win = opts.win ?? window;
  const authorize = opts.authorize ?? vaultPasskeyCheck(record);
  let wallet: MainWallet | null = null;
  let key: StoredPacificaAgentKey | null = await loadPacificaAgentKey();
  const walletArea = h("div", {});
  const keyArea = h("div", {});
  const manageArea = h("div", {});
  const probeArea = h("div", {});
  const out = h("p", { class: "small", role: "status" });

  const fail = (e: unknown) => (out.textContent = errorText(e));
  /** 버튼 동작: 오류는 화면에 보여 준다(처리되지 않은 거부를 남기지 않음) */
  const guarded = (fn: () => Promise<void>) => async () => {
    try {
      await fn();
    } catch (e) {
      fail(e);
    }
  };

  const drawWallet = (connectors: MainWalletConnector[]) => {
    if (wallet) {
      walletArea.replaceChildren(h("p", {}, "연결됨: ", h("span", { class: "mono" }, short(wallet.address)), ` (${wallet.walletName})`));
      return;
    }
    walletArea.replaceChildren(
      connectors.length === 0
        ? h("p", { class: "muted small" }, "이 브라우저에서 솔라나 지갑을 찾지 못했습니다. 지갑 확장 프로그램이 있는 브라우저에서 여세요. 폰 지갑 앱 연결은 아직 지원하지 않습니다.")
        : h("div", {}, ...connectors.map((c) =>
            h("button", {
              class: "secondary",
              onclick: guarded(async () => {
                wallet = await c.connect();
                out.textContent = "";
                drawWallet(connectors);
                drawKey();
              }),
            }, `${c.name} 연결`))),
    );
  };

  const create = guarded(async () => {
    if (!wallet) return;
    if (!(await ed25519Supported())) throw new Error("이 브라우저는 Ed25519 키를 만들 수 없습니다. agent 키를 만들지 않습니다.");
    await authorize();
    const k = await newPacificaAgentKey(wallet.address);
    await savePacificaAgentKey(k);
    key = k;
    out.textContent = "agent 키를 만들었습니다.";
    probeArea.replaceChildren();
    drawKey();
  });

  /** 지우기·덮어쓰기 전 확인: 이미 등록했다면 메인 지갑으로 해지해야 한다는 것과 지금 키의 공개키를 보여 준다 */
  const confirmReplace = (old: StoredPacificaAgentKey, label: string, action: () => Promise<void>) =>
    keyArea.replaceChildren(
      h("p", { class: "warn" }, "지금 agent 키를 이 기기에서 지웁니다. 이미 거래소에 등록했다면 메인 지갑으로 해지해야 그 키의 권한이 사라집니다. 해지할 공개키를 적어 두세요:"),
      h("p", { class: "mono small" }, old.publicKey),
      h("button", { class: "danger", onclick: guarded(action) }, label),
      h("button", { class: "secondary", onclick: drawKey }, "취소"),
    );

  const drawKey = () => {
    const rows: Node[] = [];
    if (key) {
      const current = key;
      rows.push(h("dl", { class: "kv" },
        h("dt", {}, "agent 공개키"), h("dd", { class: "mono" }, current.publicKey),
        h("dt", {}, "등록할 계정"), h("dd", { class: "mono" }, current.account),
        h("dt", {}, "만든 시각"), h("dd", {}, new Date(current.created_at).toLocaleString())));
      if (wallet && wallet.address !== current.account) rows.push(h("p", { class: "warn" }, "연결한 지갑이 이 키를 등록하려던 계정과 다릅니다. 이 지갑용 키를 새로 만드세요."));
      rows.push(h("p", { class: "muted small" }, "개인키는 이 기기에서 꺼낼 수 없게 보관합니다(서명만 가능). 테스트넷에서만 쓰고 버리는 키입니다: enclave에 넘길 수 없으므로 실제 위임에는 새 키를 만듭니다."));
      rows.push(h("button", {
        class: "danger",
        onclick: () => confirmReplace(current, "정말 지우기", async () => {
          await authorize();
          await deletePacificaAgentKey();
          key = null;
          out.textContent = "agent 키를 지웠습니다.";
          probeArea.replaceChildren();
          drawKey();
        }),
      }, "이 기기에서 키 지우기"));
    }
    if (wallet && (!key || key.account !== wallet.address)) {
      const old = key;
      rows.push(h("button", { onclick: old ? () => confirmReplace(old, "지우고 새로 만들기", create) : create }, old ? "이 지갑용 새 agent 키 만들기" : "agent 키 만들기"));
    }
    if (!key && !wallet) rows.push(h("p", { class: "muted small" }, "먼저 메인 지갑을 연결하세요."));
    keyArea.replaceChildren(...rows);
    drawManage();
  };

  /** ③ 등록·해지: 금고가 만든 메시지를 해석해 보여 주고, 확인하면 메인 지갑에 서명을 요청한다 */
  const drawManage = () => {
    if (!key || !wallet) {
      manageArea.replaceChildren(h("p", { class: "muted small" }, "메인 지갑을 연결하고 agent 키를 만들면 등록·해지 요청을 만들 수 있습니다."));
      return;
    }
    if (wallet.address !== key.account) {
      manageArea.replaceChildren(h("p", { class: "warn" }, "연결한 지갑이 이 agent 키의 계정과 달라 등록·해지 요청을 만들지 않습니다."));
      return;
    }
    const start = (kind: PacificaAgentManageKind) => guarded(async () => {
      if (!key || !wallet) return;
      await authorize();
      const d = describeAgentManage(prepareAgentManage(kind, key, wallet));
      manageArea.replaceChildren(
        h("p", {}, `${d.label}: 지갑에 아래 내용의 서명을 요청합니다. 지갑 화면의 글도 같은지 확인하세요.`),
        h("dl", { class: "kv" }, ...d.lines.flatMap(([k, v]) => [h("dt", {}, k), h("dd", { class: "mono" }, v)])),
        h("button", {
          onclick: guarded(async () => {
            if (!key || !wallet) return;
            // 해석을 읽는 동안 유효 시간(30초)이 지나지 않게 서명 직전 시각으로 다시 만든다. 화면에 보인 값(종류·계정·agent 공개키)은 같다
            const run = await signAgentManage(prepareAgentManage(kind, key, wallet), wallet, null);
            manageArea.replaceChildren(
              h("p", { class: "ok" }, `${d.label} 요청에 메인 지갑 서명을 받았습니다.`),
              h("p", { class: "muted small" }, run.delivery === "not_sent" ? "거래소로 보내는 경로는 아직 없습니다(후속 이슈). 이 요청은 보내지 않았습니다." : `전달 결과: ${run.delivery}`),
              h("button", { class: "secondary", onclick: drawManage }, "돌아가기"),
            );
          }),
        }, "지갑으로 서명"),
        h("button", { class: "secondary", onclick: drawManage }, "취소"),
      );
    });
    manageArea.replaceChildren(
      h("button", { class: "secondary", onclick: start("bind") }, "등록 요청 만들기"),
      h("button", { class: "secondary", onclick: start("revoke") }, "해지 요청 만들기"),
    );
  };

  const drawProbe = (run: AgentProbeRun) => {
    probeArea.replaceChildren(
      h("p", { class: run.verdict.verdict === "open" ? "ok" : "bad" }, run.verdict.verdict === "open" ? "판정: 열 수 있음" : "판정: 막음"),
      h("ul", {}, ...run.verdict.reasons.map((r) => h("li", { class: "small" }, r))),
      h("details", { class: "other" },
        h("summary", {}, "agent 키로 서명한 탐침 요청 보기"),
        h("ul", {}, ...run.requests.map((r) => h("li", { class: "small" }, `${STEP_LABEL[r.step] ?? r.step}: `, h("span", { class: "mono" }, JSON.stringify(parsePacificaMessage(r.message).data)))))),
    );
  };

  const discovery = discoverWalletStandard(win, (cs) => drawWallet(cs));
  // 다른 화면으로 가면 지갑 찾기를 멈춘다
  win.addEventListener("hashchange", () => discovery.stop(), { once: true });
  drawWallet(discovery.connectors());
  drawKey();

  mount(
    root,
    h("header", { class: "top" }, h("h1", {}, "Pacifica 거래 전용 키"), h("button", { class: "link", onclick: () => go("#/settings") }, "설정")),
    h("section", { class: "card" },
      h("p", { class: "warn" }, "개발·테스트 모드 전용입니다(Pacifica 테스트넷). 메인넷 계정에는 등록하지 않습니다."),
      h("p", { class: "muted small" }, "메인 지갑 개인키는 금고에 들어오지 않습니다. 금고는 지갑에 서명만 요청합니다. agent 키는 출금·이체 권한이 없다는 것이 확인되기 전에는 쓰지 않습니다.")),
    h("section", { class: "card" }, h("h2", {}, "① 메인 솔라나 지갑"), walletArea),
    h("section", { class: "card" }, h("h2", {}, "② agent 키"), keyArea),
    h("section", { class: "card" },
      h("h2", {}, "③ 등록·해지"),
      h("p", { class: "muted small" }, "agent 키를 메인 지갑 계정에 등록하거나 해지하는 요청을 금고가 만들고, 메인 지갑이 서명합니다. 등록한 뒤에 권한 탐침을 합니다."),
      h("p", { class: "warn" }, "메인넷 자산이 없는 테스트넷 전용 새 지갑만 쓰세요. Pacifica 서명에는 네트워크 구분 값이 없어, 같은 지갑의 등록·해지 서명은 유효 시간(30초) 동안 메인넷에서도 유효하고 다시 쓰일 수 있습니다."),
      manageArea),
    h("section", { class: "card" },
      h("h2", {}, "④ 권한 탐침"),
      h("p", { class: "muted small" }, "agent 키로 돈이 움직이지 않는 출금·하위 계정 이동 요청(금액 0)을 금고가 직접 만들어 서명하고, 응답으로 열 수 있는지 판정합니다. 권한 오류 코드가 확인되기 전에는 언제나 막습니다."),
      h("button", {
        class: "secondary",
        onclick: guarded(async () => {
          if (!key) throw new Error("먼저 agent 키를 만드세요.");
          await authorize();
          drawProbe(await runAgentProbe(key, null));
        }),
      }, "탐침 만들고 판정"),
      probeArea),
    out,
  );
}
