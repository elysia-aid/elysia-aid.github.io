import { MOCK_KEY_PERMISSIONS, type MockKeyPermission } from "@elysia-aid/shared";
import { h } from "../dom.js";

/** 가상거래소 테스트 키 권한 이름(화면 표시) */
export const MOCK_PERMISSION_LABEL: Record<MockKeyPermission, string> = {
  read: "조회 (잔고·기록 보기)",
  trade: "거래 (주문)",
  withdraw: "출금",
};

export interface MockPermissionPicker {
  el: HTMLElement;
  /** 고른 권한. 하나도 고르지 않았으면 null */
  read(): MockKeyPermission[] | null;
}

/**
 * 가상거래소(테스트) 테스트 키의 권한 고르기(#41).
 * 끈 권한의 요청은 가상거래소가 실제 거래소처럼 권한 오류로 거부한다. 키 3개 분리(D18)·합친 키(D38) 시험용이다.
 * defaults: 처음에 켜 둘 권한(없으면 모든 권한, 기존 동작). onChange: 고른 권한이 바뀔 때(구성 C·D 안내 등, #45).
 */
export function mockPermissionPicker(opts: { defaults?: readonly MockKeyPermission[]; summary?: string; onChange?: (picked: MockKeyPermission[]) => void } = {}): MockPermissionPicker {
  const on = (p: MockKeyPermission) => (opts.defaults ? opts.defaults.includes(p) : true);
  const boxes = MOCK_KEY_PERMISSIONS.map((p) => [p, h("input", { type: "checkbox", checked: on(p), name: `mock-perm-${p}`, id: `mock-perm-${p}` })] as const);
  const picked = () => boxes.filter(([, box]) => box.checked).map(([p]) => p);
  for (const [, box] of boxes) box.addEventListener("change", () => opts.onChange?.(picked()));
  const el = h(
    "details",
    { class: "other mock-perms" },
    h("summary", {}, opts.summary ?? "키 권한 고르기 (선택, 기본: 모든 권한)"),
    h("p", { class: "muted small" }, "실제 거래소처럼 이 테스트 키에 줄 권한을 고릅니다. 끈 권한의 요청(예: 출금을 끄면 출금)은 가상거래소가 권한 오류로 거부합니다."),
    ...boxes.map(([p, box]) => h("label", { class: "check" }, box, MOCK_PERMISSION_LABEL[p])),
  );
  return {
    el,
    read() {
      const p = picked();
      return p.length ? p : null;
    },
  };
}
