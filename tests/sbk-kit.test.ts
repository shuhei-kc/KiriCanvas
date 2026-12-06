import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { make, verify } from "../tools/sbk-kit";
import { SAMPLE_SBK, readIfExists } from "./helpers";

describe("互換性確認キット", () => {
  const dir = mkdtempSync(join(tmpdir(), "kiricanvas-kit-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it.runIf(readIfExists(SAMPLE_SBK))("確認用ファイルを作り、作ったファイル自身は期待値と一致する", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    make(SAMPLE_SBK, dir);
    const files = readdirSync(dir).filter((f) => f.endsWith(".sbk"));
    expect(files.sort()).toEqual([
      "00_identity.sbk",
      "01_zero_keys.sbk",
      "02_edited.sbk",
      "03_edited_zero_keys.sbk",
      "04_second_root.sbk",
      "05_kiricanvas_fields.sbk",
    ]);
    for (const f of files) expect(verify(join(dir, "manifest.json"), join(dir, f))).toBe(0);
    // 編集前のファイルを編集後の期待値と照合すると NG になる
    copyFileSync(join(dir, "00_identity.sbk"), join(dir, "02_edited.wrong.sbk"));
    expect(verify(join(dir, "manifest.json"), join(dir, "02_edited.wrong.sbk"))).toBe(1);
    log.mockRestore();
  });
});
