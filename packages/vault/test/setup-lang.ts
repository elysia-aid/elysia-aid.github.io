import { beforeEach } from "vitest";
import { useLangForTest } from "../src/i18n/index.js";

// 기존 테스트는 한국어 문구로 화면을 확인한다(#134 전부터). 그래서 테스트는 파일마다 한국어로 시작하고,
// 영어(실제 기본값)는 test/i18n.test.ts처럼 테스트 안에서 useLangForTest("en")으로 바꿔 확인한다.
beforeEach(() => useLangForTest("ko"));
