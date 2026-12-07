import { afterEach, describe, expect, it, vi } from "vitest";
import { clearDiag, DIAG_VECTOR, runRecheck, runStoreTest, summaryLine } from "../src/diag-key.js";
import { VECTORS } from "../../shared/test/vectors.js";

describe("diag-key (iOS pre-check for B2 #2)", () => {
  afterEach(async () => {
    await clearDiag();
  });

  it("uses the same dummy vector as shared/test/vectors.ts", () => {
    const v = VECTORS[0]!;
    expect(DIAG_VECTOR).toEqual({ secret: v.secret, query: v.query, hex: v.hex });
  });

  it("store test passes all steps in Chromium", async () => {
    const r = await runStoreTest();
    expect(r.map((x) => x.name)).toEqual(["import", "store", "read", "sign", "export"]);
    expect(r.every((x) => x.ok)).toBe(true);
  });

  it("recheck reads the stored key and signs", async () => {
    await runStoreTest();
    const r = await runRecheck();
    expect(r.map((x) => [x.name, x.ok])).toEqual([["recheck-read", true], ["recheck-sign", true]]);
  });

  it("recheck fails clearly when nothing is stored", async () => {
    const r = await runRecheck();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ name: "recheck-read", ok: false, detail: "저장된 키 없음" });
  });

  it("does not touch the real vault DB", async () => {
    // 브라우저 전체 DB 목록은 같은 출처에서 병렬로 도는 다른 시험 파일이 연 aid-vault도 보여 순서에 따라 흔들린다.
    // 그래서 진단 기능이 실제로 열거나 지운 DB 이름을 직접 기록해 확인한다(aid-vault가 이미 있어도 잡아낸다).
    const touched: string[] = [];
    const open = vi.spyOn(indexedDB, "open").mockImplementation(function (this: IDBFactory, name: string, version?: number) {
      touched.push(name);
      return IDBFactory.prototype.open.call(this, name, version);
    } as IDBFactory["open"]);
    const del = vi.spyOn(indexedDB, "deleteDatabase").mockImplementation(function (this: IDBFactory, name: string) {
      touched.push(name);
      return IDBFactory.prototype.deleteDatabase.call(this, name);
    });
    try {
      await runStoreTest();
    } finally {
      open.mockRestore();
      del.mockRestore();
    }
    expect(touched).toContain("aid-diag");
    expect(touched.filter((n) => n !== "aid-diag")).toEqual([]);
    expect((await indexedDB.databases()).map((d) => d.name)).toContain("aid-diag");
  });

  it("summary line is one line with OK/FAIL per step", () => {
    const line = summaryLine(
      [{ name: "store", ok: true, detail: "x" }, { name: "read", ok: false, detail: "null" }],
      { standalone: true, persisted: "true", ua: "UA", build: "abc" },
      new Date("2026-11-23T00:00:00Z"),
    );
    expect(line).toBe("aid-diag-key | 2026-11-23T00:00:00.000Z | build=abc | home=true | persisted=true | store=OK read=FAIL(null) | UA");
    expect(line).not.toContain("\n");
  });
});
