import { describe, expect, it } from "vitest";
import { buildQuery, MexcSigner } from "@elysia-aid/shared";
import { VECTORS } from "../../shared/test/vectors.js";

// M1 완료 기준의 나머지 절반: 같은 테스트 벡터가 실제 브라우저(Chromium WebCrypto)에서도 legacy signQuery()와 같은 hex를 낸다.
describe("shared signing vectors in Chromium", () => {
  it("runs in a real browser", () => {
    expect(typeof window).toBe("object");
    expect(navigator.userAgent).toMatch(/Chrome/);
  });
  for (const v of VECTORS) {
    it(v.name, async () => {
      expect(buildQuery(v.params, { timestamp: v.timestamp, recvWindow: v.recvWindow })).toBe(v.query);
      const signer = await MexcSigner.fromSecret(v.secret);
      expect(await signer.sign(v.query)).toBe(v.hex);
    });
  }
});
