import { z } from "zod";

/**
 * 계정 식별 표시. 폰 금고, 연결 동의 화면(PC), AI 응답이 같은 형식으로 보여 줘
 * 사용자가 "지금 어느 계정인지" 눈으로 맞춰 볼 수 있게 한다. 비밀 값이 아니다(user_id 일부).
 */
export function accountCode(userId: string): string {
  return userId.replace(/^usr_/, "").slice(0, 4).toUpperCase();
}

export const AccountBrief = z.strictObject({
  name: z.string().max(40).nullable(),
  code: z.string().regex(/^[A-Z0-9]{1,8}$/),
  /** 이 계정에 연결된 폰 금고 기기. 없으면 null */
  vault_device: z.strictObject({ name: z.string().max(64).nullable(), created_at: z.string() }).nullable(),
});
export type AccountBrief = z.infer<typeof AccountBrief>;

/** "테스터 · 계정 PDAS" */
export function accountLabel(a: Pick<AccountBrief, "name" | "code">): string {
  return `${a.name ?? "이름 없는 계정"} · 계정 ${a.code}`;
}
