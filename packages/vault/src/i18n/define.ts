/** 사전 파일 하나: ko와 en의 키가 같아야 한다(타입으로 막고, test/i18n.test.ts가 다시 확인한다) */
export function defineDict<K extends string>(d: { ko: Record<K, string>; en: NoInfer<Record<K, string>> }): { ko: Record<K, string>; en: Record<K, string> } {
  return d;
}
