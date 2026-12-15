declare const __BUILD_COMMIT__: string;
/** 비어 있으면 데모 모드 */
declare const __SERVER_ORIGIN__: string;
/** Pacifica 테스트넷 agent 키 화면을 넣은 빌드인지(VITE_PACIFICA_TESTNET=1, #84). production 빌드는 false */
declare const __PACIFICA_TESTNET__: boolean;
/** 로컬 리허설 금고(vite --mode rehearsal, 개발 서버)만: 로컬 시험 루트와 리허설 허용 목록. 그 밖은 null(docs/cex-rehearsal.md) */
declare const __REHEARSAL__: { trust_root_b64: string; allowlist: unknown } | null;
