import { MOCK_KEY_PERMISSIONS, type MockKeyPermission } from "@elysia-aid/shared";
import { h } from "../dom.js";
import { lazyText } from "../key-guide.js";
import { t } from "../i18n/index.js";

/** 가상거래소 테스트 키 권한 이름(화면 표시). 읽을 때 지금 언어(#134) */
export const MOCK_PERMISSION_LABEL: Readonly<Record<MockKeyPermission, string>> = lazyText({
  read: "onb.mockPerm.read",
  trade: "onb.mockPerm.trade",
  withdraw: "onb.mockPerm.withdraw",
});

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
    h("summary", {}, opts.summary ?? t("onb.mockPerm.summary")),
    h("p", { class: "muted small" }, t("onb.mockPerm.help")),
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
