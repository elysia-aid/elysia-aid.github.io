import type { Opened } from "../src/session.js";

/** 테스트 전용: 열린 금고의 주 키. 서명 경로(sign.ts)는 주 키가 아니라 요청 종류로 키를 고른다 */
export function primaryKey<O extends Opened>(o: O): O["keys"][number] {
  const k = (o.keys as readonly O["keys"][number][]).find((x) => x.primary);
  if (!k) throw new Error("no primary key");
  return k;
}
