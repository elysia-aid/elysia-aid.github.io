import { h } from "../dom.js";
import { t } from "../i18n/index.js";
import { planBookBlocksDelete } from "../plan/state.js";
import { loadPlanBookRaw } from "../store.js";

/**
 * 살아 있을 수 있는 자동 실행이 있을 때 금고 재등록을 막는 안내(#131 운영 결정 A, 사용자 2026-12-09).
 * 판단은 금고 삭제와 같은 함수(planBookBlocksDelete)다. 저장 트랜잭션도 따로 다시 확인한다(store.ts replaceStore).
 * 패스키를 잃은 사람은 이 금고로 철회할 수 없으므로, 메인 지갑으로 거래소에서 키를 해지하는 길을 안내한다.
 */
export function planReplaceBlockedView(go: (r: string) => void): HTMLElement {
  return h(
    "div",
    { id: "rereg-plan-blocked" },
    h("p", { class: "warn" }, t("plan.guard.rereg")),
    h("button", { id: "rereg-to-plan", onclick: () => go("#/plan") }, t("plan.guard.toPlan")),
    h("p", { class: "muted small", id: "rereg-lost-passkey" }, t("plan.guard.lostPasskey")),
  );
}

/** 지금 금고 재등록을 막아야 하는지(이 기기 기록). 읽지 못하면 막는다(planBookBlocksDelete와 같은 막는 쪽) */
export async function replaceBlockedNow(load: () => Promise<unknown> = () => loadPlanBookRaw(), nowMs: number = Date.now()): Promise<boolean> {
  let raw: unknown;
  try {
    raw = await load();
  } catch {
    raw = {};
  }
  return planBookBlocksDelete(raw, Math.floor(nowMs / 1000));
}
