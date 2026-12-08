import { copyButton, errorText, h, mount } from "../dom.js";
import { isStandalone } from "../passkey.js";
import { clearDiag, runRecheck, runStoreTest, summaryLine, type CheckResult } from "../diag-key.js";
import { t } from "../i18n/index.js";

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
      h("p", { class: allOk ? "ok" : "bad" }, allOk ? t("set.dk.allOk") : t("set.dk.someFail")),
      h("ul", {}, ...results.map((r) => h("li", { class: r.ok ? "ok" : "bad" }, `${r.ok ? "OK" : "FAIL"} ${r.name}: ${r.detail}`))),
      h("p", { class: "small mono" }, line),
      copyButton(line, t("set.dk.copy")),
    );
  };
  const act = (title: () => string, fn: () => Promise<CheckResult[]>) => async () => {
    out.replaceChildren(h("p", { class: "muted" }, t("set.dk.checking")));
    try {
      show(title(), await fn());
    } catch (e) {
      out.replaceChildren(h("p", { class: "bad" }, errorText(e)));
    }
  };

  mount(
    app,
    h("header", { class: "top" }, h("h1", {}, t("set.dk.title"))),
    h(
      "section",
      { class: "card" },
      h("p", {}, t("set.dk.intro")),
      h("dl", { class: "kv" },
        h("dt", {}, t("set.dk.runAt")), h("dd", {}, env.standalone ? t("set.diag.standalone") : t("set.dk.browserTab")),
        h("dt", {}, t("set.diag.persisted")), h("dd", {}, persisted),
        h("dt", {}, t("set.dk.build")), h("dd", { class: "mono" }, env.build)),
      h("ol", {},
        h("li", {}, t("set.dk.s1")),
        h("li", {}, t("set.dk.s2")),
        h("li", {}, t("set.dk.s3")),
        h("li", {}, t("set.dk.s4"))),
      h("button", { onclick: act(() => t("set.dk.storeTest"), runStoreTest) }, t("set.dk.storeTest")),
      " ",
      h("button", { class: "secondary", onclick: act(() => t("set.dk.recheck"), runRecheck) }, t("set.dk.recheck")),
      " ",
      h("button", {
        class: "link",
        onclick: async () => {
          await clearDiag();
          out.replaceChildren(h("p", { class: "muted" }, t("set.dk.cleared")));
        },
      }, t("set.dk.clear")),
    ),
    h("section", { class: "card" }, out),
  );
}
