import type { LimitShareBody, VaultPolicy } from "@elysia-aid/shared";
import { chip } from "./space.js";
import { h, mount, errorText } from "../dom.js";
import type { VaultRecord } from "../envelope.js";
import type { VaultApi } from "../api.js";
import { viewWithPasskey } from "../session.js";
import { fmtDateTime, t } from "../i18n/index.js";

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
  const openBtn = h("button", { id: "limits-open" }, t("apv.limits.open"));
  const rejectBtn = h("button", { id: "limits-reject", class: "secondary" }, t("apv.btn.reject"));
  const done = (msg: HTMLElement) => out.replaceChildren(msg, h("button", { class: "secondary", onclick: () => go("#/") }, t("apv.nav.backToList")));

  rejectBtn.addEventListener("click", async () => {
    rejectBtn.disabled = true;
    openBtn.disabled = true;
    try {
      await api.rejectLimits(id);
      done(h("p", { class: "ok" }, t("apv.limits.rejected")));
    } catch (e) {
      rejectBtn.disabled = false;
      openBtn.disabled = false;
      out.replaceChildren(h("p", { class: "bad" }, errorText(e)));
    }
  });

  openBtn.addEventListener("click", async () => {
    openBtn.disabled = true;
    out.replaceChildren(h("p", { class: "muted" }, t("apv.limits.authPrompt")));
    try {
      // 한도만 읽는다(서명기 불필요): 거래소 키 없는 금고(#128)도 한도를 보낼 수 있다
      const opened = await viewWithPasskey(record);
      const body = limitShareBody(opened.policy);
      const limits = Object.entries(body.policy.limits);
      const daily = dailyLimitEntries(body.policy) ?? [];
      const send = h("button", { id: "limits-send" }, t("apv.limits.send"));
      send.addEventListener("click", async () => {
        send.disabled = true;
        rejectBtn.disabled = true;
        try {
          await api.shareLimits(id, body);
          done(h("p", { class: "ok" }, t("apv.limits.sent", { time: fmtDateTime(body.checked_at) })));
        } catch (e) {
          send.disabled = false;
          rejectBtn.disabled = false;
          out.append(h("p", { class: "bad" }, errorText(e)));
        }
      });
      out.replaceChildren(
        h("h3", {}, t("apv.limits.valuesTitle")),
        h("dl", { class: "kv" },
          ...limits.flatMap(([asset, max]) => [h("dt", {}, t("apv.limits.perRequest", { asset })), h("dd", {}, `${max} ${asset}`)]),
          ...daily.flatMap(([asset, max]) => [h("dt", {}, t("apv.limits.daily", { asset })), h("dd", {}, `${max} ${asset}`)]),
          h("dt", {}, t("apv.limits.symbols")), h("dd", {}, body.policy.symbols.map((s) => s.symbol).join(", ") || t("apv.common.none")),
          h("dt", {}, t("apv.limits.checkedAt")), h("dd", {}, fmtDateTime(body.checked_at))),
        h("p", { class: "muted small" }, daily.length ? t("apv.limits.notSentDaily") : t("apv.limits.notSent")),
        send,
      );
    } catch (e) {
      openBtn.disabled = false;
      out.replaceChildren(h("p", { class: "bad" }, errorText(e)));
    }
  });

  mount(
    root,
    h("header", { class: "top" }, h("h1", {}, t("apv.limits.title")), h("button", { class: "link", onclick: () => go("#/") }, t("apv.limits.back"))),
    h(
      "section",
      { class: "card" },
      h("p", {}, t("apv.limits.intro")),
      h("div", { class: "chips" }, chip("phone", t("apv.limits.chipPhone")), " ", chip("cloud", t("apv.limits.chipCloud"))),
      h("ul", { class: "small" },
        h("li", {}, t("apv.limits.sends")),
        h("li", {}, t("apv.limits.notSends")),
        h("li", {}, t("apv.limits.finalCheck")),
        h("li", {}, t("apv.limits.declineNote"))),
      openBtn,
      rejectBtn,
      out,
    ),
  );
}
