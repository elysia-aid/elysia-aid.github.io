import type { LimitShareBody, VaultPolicy } from "@elysia-aid/shared";
import { chip } from "./space.js";
import { h, mount, errorText } from "../dom.js";
import type { VaultRecord } from "../envelope.js";
import type { VaultApi } from "../api.js";
import { viewWithPasskey } from "../session.js";

/**
 * 금고 한도 공유(D16, 선택). AI가 사용자 요청으로 "금고 한도를 알려 달라"고 했을 때.
 * 지문으로 금고를 열어 보낼 값(자산별 1회 한도, 하루 한도(설정한 경우), 허용 심볼)을 보여 주고, 사용자가 고르면 그 값만 보낸다.
 * 실행 키·주소록·하루 사용량은 보내지 않는다. 서버는 값을 저장하지 않고 AI에게 한 번 전달한다.
 */

/** 하루 한도(D26)가 하나라도 있으면 그 항목, 없으면 null. 빈 객체도 "없음"으로 본다 */
export function dailyLimitEntries(policy: VaultPolicy): [string, string][] | null {
  const entries = Object.entries(policy.daily_limits ?? {});
  return entries.length ? entries : null;
}

/** 홈 한도 요약 한 줄("20000 EL, 500 USDT"). 하루 한도가 없으면 null(표시하지 않음) */
export function dailyLimitSummary(policy: VaultPolicy): string | null {
  return dailyLimitEntries(policy)?.map(([a, n]) => `${n} ${a}`).join(", ") ?? null;
}

/**
 * 보낼 본문: 금고 정책만 + 읽은 시각. 테스트에서 실행 키·주소록이 섞이지 않는지 확인한다.
 * 하루 한도가 없는 금고는 daily_limits를 넣지 않는다(이전 금고와 같은 본문).
 */
export function limitShareBody(policy: VaultPolicy, now = Date.now()): LimitShareBody {
  const daily = dailyLimitEntries(policy);
  return {
    policy: {
      limits: { ...policy.limits },
      symbols: policy.symbols.map((s) => ({ symbol: s.symbol, base: s.base, quote: s.quote })),
      ...(daily ? { daily_limits: Object.fromEntries(daily) } : {}),
    },
    checked_at: new Date(now).toISOString(),
  };
}

export function renderLimitShare(root: HTMLElement, id: string, record: VaultRecord, api: VaultApi, go: (r: string) => void): void {
  const out = h("div", {});
  const openBtn = h("button", { id: "limits-open" }, "지문으로 열고 보낼 값 보기");
  const rejectBtn = h("button", { id: "limits-reject", class: "secondary" }, "거절");
  const done = (msg: HTMLElement) => out.replaceChildren(msg, h("button", { class: "secondary", onclick: () => go("#/") }, "목록으로"));

  rejectBtn.addEventListener("click", async () => {
    rejectBtn.disabled = true;
    openBtn.disabled = true;
    try {
      await api.rejectLimits(id);
      done(h("p", { class: "ok" }, "거절했습니다. AI는 한도를 받지 않습니다."));
    } catch (e) {
      rejectBtn.disabled = false;
      openBtn.disabled = false;
      out.replaceChildren(h("p", { class: "bad" }, errorText(e)));
    }
  });

  openBtn.addEventListener("click", async () => {
    openBtn.disabled = true;
    out.replaceChildren(h("p", { class: "muted" }, "기기의 지문·얼굴 인증 화면을 따라 주세요."));
    try {
      // 한도만 읽는다(서명기 불필요): 거래소 키 없는 금고(#128)도 한도를 보낼 수 있다
      const opened = await viewWithPasskey(record);
      const body = limitShareBody(opened.policy);
      const limits = Object.entries(body.policy.limits);
      const daily = dailyLimitEntries(body.policy) ?? [];
      const send = h("button", { id: "limits-send" }, "AI에게 보내기");
      send.addEventListener("click", async () => {
        send.disabled = true;
        rejectBtn.disabled = true;
        try {
          await api.shareLimits(id, body);
          done(h("p", { class: "ok" }, `보냈습니다(${new Date(body.checked_at).toLocaleString()} 기준). 금고에서 한도를 바꾸면 AI에게 "한도 다시 가져와"라고 말해 주세요.`));
        } catch (e) {
          send.disabled = false;
          rejectBtn.disabled = false;
          out.append(h("p", { class: "bad" }, errorText(e)));
        }
      });
      out.replaceChildren(
        h("h3", {}, "보낼 값"),
        h("dl", { class: "kv" },
          ...limits.flatMap(([asset, max]) => [h("dt", {}, `${asset} 1회 한도`), h("dd", {}, `${max} ${asset}`)]),
          ...daily.flatMap(([asset, max]) => [h("dt", {}, `${asset} 하루 한도 (최근 24시간)`), h("dd", {}, `${max} ${asset}`)]),
          h("dt", {}, "허용 심볼"), h("dd", {}, body.policy.symbols.map((s) => s.symbol).join(", ") || "없음"),
          h("dt", {}, "기준 시각"), h("dd", {}, new Date(body.checked_at).toLocaleString())),
        h("p", { class: "muted small" }, daily.length ? "실행 키, 주소록, 하루 사용량은 보내지 않습니다. 남은 하루 한도는 이 금고만 압니다." : "실행 키와 주소록은 보내지 않습니다."),
        send,
      );
    } catch (e) {
      openBtn.disabled = false;
      out.replaceChildren(h("p", { class: "bad" }, errorText(e)));
    }
  });

  mount(
    root,
    h("header", { class: "top" }, h("h1", {}, "금고 한도 공유"), h("button", { class: "link", onclick: () => go("#/") }, "돌아가기")),
    h(
      "section",
      { class: "card" },
      h("p", {}, "AI가 이 금고의 한도를 알려 달라고 요청했습니다. 보내면 AI가 이 대화에서 주문 전에 한도를 넘는지 미리 알려 줄 수 있습니다."),
      h("div", { class: "chips" }, chip("phone", "원본은 이 폰"), " ", chip("cloud", "AI에게 한 번 전달 · 서버에 저장 안 함")),
      h("ul", { class: "small" },
        h("li", {}, "보내는 것: 자산별 1회 한도, 하루 한도(설정한 경우), 허용 심볼, 기준 시각."),
        h("li", {}, "보내지 않는 것: 실행 키, 주소록, 하루 사용량."),
        h("li", {}, "최종 검사는 계속 이 금고가 합니다. 나중에 한도를 바꾸면 AI는 모르니 다시 보내 주세요."),
        h("li", {}, "AI에게 알리고 싶지 않으면 거절하세요. 거절해도 주문은 지금처럼 금고가 막습니다.")),
      openBtn,
      rejectBtn,
      out,
    ),
  );
}
