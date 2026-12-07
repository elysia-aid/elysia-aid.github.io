import { copyButton, errorText, h, mount } from "../dom.js";
import { isStandalone } from "../passkey.js";
import { clearDiag, runRecheck, runStoreTest, summaryLine, type CheckResult } from "../diag-key.js";

/**
 * #/diag-key: iOS 사전 확인 화면(로그인·금고 없이 열림). 실제 키·서버를 쓰지 않는다.
 * 순서: ① 저장 테스트 → 앱 완전 종료 후 다시 열어 ② 다시 확인 → 재부팅 후·1~3일 뒤 ② 반복.
 */
export async function renderDiagKey(app: HTMLElement): Promise<void> {
  let persisted = "unknown";
  try {
    persisted = String(await navigator.storage.persisted());
  } catch {
    /* 없음 */
  }
  const env = { standalone: isStandalone(), persisted, ua: navigator.userAgent, build: __BUILD_COMMIT__ };

  const out = h("div", { role: "status" });
  const show = (title: string, results: CheckResult[]) => {
    const line = summaryLine(results, env);
    const allOk = results.length > 0 && results.every((r) => r.ok);
    out.replaceChildren(
      h("h2", {}, title),
      h("p", { class: allOk ? "ok" : "bad" }, allOk ? "모두 통과" : "실패 항목이 있습니다"),
      h("ul", {}, ...results.map((r) => h("li", { class: r.ok ? "ok" : "bad" }, `${r.ok ? "OK" : "FAIL"} ${r.name}: ${r.detail}`))),
      h("p", { class: "small mono" }, line),
      copyButton(line, "결과 복사"),
    );
  };
  const act = (title: string, fn: () => Promise<CheckResult[]>) => async () => {
    out.replaceChildren(h("p", { class: "muted" }, "확인 중…"));
    try {
      show(title, await fn());
    } catch (e) {
      out.replaceChildren(h("p", { class: "bad" }, errorText(e)));
    }
  };

  mount(
    app,
    h("header", { class: "top" }, h("h1", {}, "키 저장 진단")),
    h(
      "section",
      { class: "card" },
      h("p", {}, "이 기기에서 금고 실행 키를 안전하게 보관할 수 있는지 확인합니다. 진짜 키는 쓰지 않고, 금고와 서버에도 영향이 없습니다."),
      h("dl", { class: "kv" },
        h("dt", {}, "실행 위치"), h("dd", {}, env.standalone ? "홈 화면 앱" : "브라우저 탭"),
        h("dt", {}, "저장소 유지(persisted)"), h("dd", {}, persisted),
        h("dt", {}, "빌드"), h("dd", { class: "mono" }, env.build)),
      h("ol", {},
        h("li", {}, "① 저장 테스트를 누릅니다."),
        h("li", {}, "앱(또는 Safari)을 완전히 종료한 뒤 다시 열고 ② 다시 확인을 누릅니다."),
        h("li", {}, "폰 재부팅 후, 그리고 1~3일 뒤에 ② 다시 확인을 반복합니다."),
        h("li", {}, "매번 \"결과 복사\"로 한 줄을 보내 주세요. Safari 탭과 홈 화면 앱은 저장소가 따로라 각각 해 주세요.")),
      h("button", { onclick: act("① 저장 테스트", runStoreTest) }, "① 저장 테스트"),
      " ",
      h("button", { class: "secondary", onclick: act("② 다시 확인", runRecheck) }, "② 다시 확인"),
      " ",
      h("button", {
        class: "link",
        onclick: async () => {
          await clearDiag();
          out.replaceChildren(h("p", { class: "muted" }, "진단 키를 지웠습니다."));
        },
      }, "진단 키 지우기"),
    ),
    h("section", { class: "card" }, out),
  );
}
