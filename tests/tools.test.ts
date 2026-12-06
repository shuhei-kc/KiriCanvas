// 外部ツールの結果を知らせ欄の文にする (src/ui/tools.ts)。実行そのものは Rust 側のテスト (src-tauri/src/tools.rs)。
import { describe, expect, it } from "vitest";
import { describeResult } from "../src/ui/tools";

describe("describeResult", () => {
  it("成功なら標準出力の最初の行", () => {
    expect(describeResult("送る", { code: 0, timedOut: false, stdout: ["受理 job 12", "詳細"], stderr: [] })).toEqual({ message: "送る: 受理 job 12", kind: "info" });
  });
  it("出力が無ければ「終わりました」", () => {
    expect(describeResult("送る", { code: 0, timedOut: false, stdout: [], stderr: [] })).toEqual({ message: "送る: 終わりました", kind: "info" });
  });
  it("0 以外で終わったら失敗 (標準エラーの最初の行を添える)", () => {
    expect(describeResult("送る", { code: 2, timedOut: false, stdout: ["途中"], stderr: ["GUI が止まっています"] })).toEqual({
      message: "送る: 失敗しました (終了コード 2): GUI が止まっています",
      kind: "error",
    });
  });
  it("時間切れは失敗", () => {
    expect(describeResult("送る", { code: null, timedOut: true, stdout: [], stderr: [] })).toEqual({ message: "送る: 時間切れで止めました", kind: "error" });
  });
});
