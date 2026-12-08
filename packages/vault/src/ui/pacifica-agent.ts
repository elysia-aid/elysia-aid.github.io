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
import { fmtDateTime, t, type MsgKey } from "../i18n/index.js";

/**
 * 화면 #/pacifica-agent: Pacifica 거래 전용 키(agent 키, 테스트넷) — 이슈 #84.
 * ① 메인 솔라나 지갑 연결(Wallet Standard) ② agent 키 만들기·지우기 ③ 등록·해지 요청(메인 지갑 서명) ④ 등록 확인·탐침과 판정(지금은 언제나 막음).
 * 개발·테스트 모드에서만 연다(pacificaAgentAvailable). 서버·지갑이 준 글자는 textContent로만 넣는다(dom.ts).
 * agent 키를 만들고·바꾸고·지우고, agent 키로 서명하는 동작은 이 금고의 패스키(지문·얼굴) 인증 뒤에만 한다.
 */

const short = (s: string) => (s.length > 16 ? `${s.slice(0, 6)}…${s.slice(-6)}` : s);

/** 탐침 단계 이름(화면용). 그리는 순간의 언어로 만든다 */
const STEP_KEYS: Record<string, MsgKey> = {
  agent_bound: "set.pac.step.agent_bound",
  withdraw: "set.pac.step.withdraw",
  transfer_self: "set.pac.step.transfer_self",
  transfer_arbitrary: "set.pac.step.transfer_arbitrary",
};
const stepLabel = (step: string): string => {
  const k = STEP_KEYS[step];
  return k ? t(k) : step;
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
    mount(root, h("section", { class: "card" }, h("p", { class: "bad" }, t("set.pac.devOnly")), h("button", { onclick: () => go("#/") }, t("common.home"))));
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
      // 지갑 이름·주소는 지갑이 준 값(표시만)
      walletArea.replaceChildren(h("p", {}, t("set.pac.connected"), h("span", { class: "mono" }, short(wallet.address)), ` (${wallet.walletName})`));
      return;
    }
    walletArea.replaceChildren(
      connectors.length === 0
        ? h("p", { class: "muted small" }, t("set.pac.noWallet"))
        : h("div", {}, ...connectors.map((c) =>
            h("button", {
              class: "secondary",
              onclick: guarded(async () => {
                wallet = await c.connect();
                out.textContent = "";
                drawWallet(connectors);
                drawKey();
              }),
            }, t("set.pac.connect", { name: c.name })))),
    );
  };

  const create = guarded(async () => {
    if (!wallet) return;
    if (!(await ed25519Supported())) throw new Error(t("set.pac.noEd25519"));
    await authorize();
    const k = await newPacificaAgentKey(wallet.address);
    await savePacificaAgentKey(k);
    key = k;
    out.textContent = t("set.pac.created");
    probeArea.replaceChildren();
    drawKey();
  });

  /** 지우기·덮어쓰기 전 확인: 이미 등록했다면 메인 지갑으로 해지해야 한다는 것과 지금 키의 공개키를 보여 준다 */
  const confirmReplace = (old: StoredPacificaAgentKey, label: string, action: () => Promise<void>) =>
    keyArea.replaceChildren(
      h("p", { class: "warn" }, t("set.pac.replaceWarn")),
      h("p", { class: "mono small" }, old.publicKey),
      h("button", { class: "danger", onclick: guarded(action) }, label),
      h("button", { class: "secondary", onclick: drawKey }, t("common.cancel")),
    );

  const drawKey = () => {
    const rows: Node[] = [];
    if (key) {
      const current = key;
      rows.push(h("dl", { class: "kv" },
        h("dt", {}, t("set.pac.pubkey")), h("dd", { class: "mono" }, current.publicKey),
        h("dt", {}, t("set.pac.account")), h("dd", { class: "mono" }, current.account),
        h("dt", {}, t("set.pac.createdAt")), h("dd", {}, fmtDateTime(current.created_at))));
      if (wallet && wallet.address !== current.account) rows.push(h("p", { class: "warn" }, t("set.pac.walletMismatch")));
      rows.push(h("p", { class: "muted small" }, t("set.pac.keyNote")));
      rows.push(h("button", {
        class: "danger",
        onclick: () => confirmReplace(current, t("set.pac.confirmDelete"), async () => {
          await authorize();
          await deletePacificaAgentKey();
          key = null;
          out.textContent = t("set.pac.deleted");
          probeArea.replaceChildren();
          drawKey();
        }),
      }, t("set.pac.deleteBtn")));
    }
    if (wallet && (!key || key.account !== wallet.address)) {
      const old = key;
      rows.push(h("button", { onclick: old ? () => confirmReplace(old, t("set.pac.replace"), create) : create }, old ? t("set.pac.newForWallet") : t("set.pac.create")));
    }
    if (!key && !wallet) rows.push(h("p", { class: "muted small" }, t("set.pac.connectFirst")));
    keyArea.replaceChildren(...rows);
    drawManage();
  };

  /** ③ 등록·해지: 금고가 만든 메시지를 해석해 보여 주고, 확인하면 메인 지갑에 서명을 요청한다 */
  const drawManage = () => {
    if (!key || !wallet) {
      manageArea.replaceChildren(h("p", { class: "muted small" }, t("set.pac.manageHint")));
      return;
    }
    if (wallet.address !== key.account) {
      manageArea.replaceChildren(h("p", { class: "warn" }, t("set.pac.manageMismatch")));
      return;
    }
    const start = (kind: PacificaAgentManageKind) => guarded(async () => {
      if (!key || !wallet) return;
      await authorize();
      const d = describeAgentManage(prepareAgentManage(kind, key, wallet));
      manageArea.replaceChildren(
        h("p", {}, t("set.pac.signAsk", { label: d.label })),
        h("dl", { class: "kv" }, ...d.lines.flatMap(([k, v]) => [h("dt", {}, k), h("dd", { class: "mono" }, v)])),
        h("button", {
          onclick: guarded(async () => {
            if (!key || !wallet) return;
            // 해석을 읽는 동안 유효 시간(30초)이 지나지 않게 서명 직전 시각으로 다시 만든다. 화면에 보인 값(종류·계정·agent 공개키)은 같다
            const run = await signAgentManage(prepareAgentManage(kind, key, wallet), wallet, null);
            manageArea.replaceChildren(
              h("p", { class: "ok" }, t("set.pac.signed", { label: d.label })),
              h("p", { class: "muted small" }, run.delivery === "not_sent" ? t("set.pac.notSent") : t("set.pac.delivery", { result: run.delivery })),
              h("button", { class: "secondary", onclick: drawManage }, t("set.pac.back")),
            );
          }),
        }, t("set.pac.signWallet")),
        h("button", { class: "secondary", onclick: drawManage }, t("common.cancel")),
      );
    });
    manageArea.replaceChildren(
      h("button", { class: "secondary", onclick: start("bind") }, t("set.pac.bindReq")),
      h("button", { class: "secondary", onclick: start("revoke") }, t("set.pac.revokeReq")),
    );
  };

  const drawProbe = (run: AgentProbeRun) => {
    probeArea.replaceChildren(
      h("p", { class: run.verdict.verdict === "open" ? "ok" : "bad" }, run.verdict.verdict === "open" ? t("set.pac.verdictOpen") : t("set.pac.verdictBlocked")),
      // 판정 이유는 shared(judgeAgentProbe)가 만든 문구다(이 금고 사전 밖)
      h("ul", {}, ...run.verdict.reasons.map((r) => h("li", { class: "small" }, r))),
      h("details", { class: "other" },
        h("summary", {}, t("set.pac.showProbes")),
        h("ul", {}, ...run.requests.map((r) => h("li", { class: "small" }, `${stepLabel(r.step)}: `, h("span", { class: "mono" }, JSON.stringify(parsePacificaMessage(r.message).data)))))),
    );
  };

  const discovery = discoverWalletStandard(win, (cs) => drawWallet(cs));
  // 다른 화면으로 가면 지갑 찾기를 멈춘다
  win.addEventListener("hashchange", () => discovery.stop(), { once: true });
  drawWallet(discovery.connectors());
  drawKey();

  mount(
    root,
    h("header", { class: "top" }, h("h1", {}, t("set.pac.title")), h("button", { class: "link", onclick: () => go("#/settings") }, t("set.title"))),
    h("section", { class: "card" },
      h("p", { class: "warn" }, t("set.pac.testnetOnly")),
      h("p", { class: "muted small" }, t("set.pac.walletNote"))),
    h("section", { class: "card" }, h("h2", {}, t("set.pac.s1")), walletArea),
    h("section", { class: "card" }, h("h2", {}, t("set.pac.s2")), keyArea),
    h("section", { class: "card" },
      h("h2", {}, t("set.pac.s3")),
      h("p", { class: "muted small" }, t("set.pac.s3desc")),
      h("p", { class: "warn" }, t("set.pac.s3warn")),
      manageArea),
    h("section", { class: "card" },
      h("h2", {}, t("set.pac.s4")),
      h("p", { class: "muted small" }, t("set.pac.s4desc")),
      h("button", {
        class: "secondary",
        onclick: guarded(async () => {
          if (!key) throw new Error(t("set.pac.needKey"));
          await authorize();
          drawProbe(await runAgentProbe(key, null));
        }),
      }, t("set.pac.probe")),
      probeArea),
    out,
  );
}
