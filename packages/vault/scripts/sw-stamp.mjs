// sw.js에 빌드 commit 새기기(#124 새 버전 안내). vite.config.ts가 빌드 결과에 쓰고, sw-stamp.test.mjs가 확인한다.
// 새 배포마다 sw.js 내용이 달라져야 브라우저가 새 서비스 워커를 설치한다. 같은 commit이면 같은 내용이다(재현 빌드).

export const SW_BUILD_PLACEHOLDER = "__VAULT_BUILD__";

/** text의 표시(정확히 한 번)를 commit(짧은 SHA, -dirty, unknown)으로 바꾼다 */
export function stampServiceWorker(text, commit) {
  if (text.split(SW_BUILD_PLACEHOLDER).length !== 2) throw new Error(`sw.js에 ${SW_BUILD_PLACEHOLDER}가 정확히 한 번 있어야 합니다`);
  if (!/^[0-9a-z-]{1,60}$/.test(commit)) throw new Error(`build commit 형식이 아닙니다: ${commit}`);
  return text.replace(SW_BUILD_PLACEHOLDER, commit);
}
