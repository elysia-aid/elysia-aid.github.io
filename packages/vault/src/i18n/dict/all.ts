import { common } from "./common.js";
import { onboarding } from "./onboarding.js";
import { home } from "./home.js";
import { approvals } from "./approvals.js";
import { phoenix } from "./phoenix.js";
import { settings } from "./settings.js";
import { hub } from "./hub.js";
import { order } from "./order.js";
import { pacifica } from "./pacifica.js";
import { arbPair } from "./arb-pair.js";
import { plan } from "./plan.js";
import { broker } from "./broker.js";

/** 화면·용도별 사전. 키 앞머리(예: "onb.", "home.")가 겹치지 않게 파일마다 다른 앞머리를 쓴다 */
export const DICTS = [common, onboarding, home, approvals, phoenix, settings, hub, order, pacifica, arbPair, plan, broker] as const;
