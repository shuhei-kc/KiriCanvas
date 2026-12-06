import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { unzipFirst } from "../src/platform/zip";

/** Python の zipfile で作った zip (無圧縮と deflate の 2 つ) */
function pythonZip(method: "ZIP_STORED" | "ZIP_DEFLATED"): Uint8Array {
  const dir = mkdtempSync(join(tmpdir(), "kiricanvas-zip-"));
  try {
    const path = join(dir, "a.zip");
    const python = process.platform === "win32" ? "python" : "python3";
    const script = [
      "import sys, zipfile",
      `with zipfile.ZipFile(sys.argv[1], "w", zipfile.${method}) as z:`,
      '    z.writestr("説明.txt", "x")',
      '    z.writestr("中/定跡.sbk", bytes([1, 2, 3, 250, 0, 9] * 50))',
    ].join("\n");
    execFileSync(python, ["-I", "-X", "utf8", "-c", script, path]);
    return new Uint8Array(readFileSync(path));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("zip", () => {
  for (const method of ["ZIP_STORED", "ZIP_DEFLATED"] as const) {
    it(`条件に合う最初のファイルを取り出す (${method})`, async () => {
      const got = await unzipFirst(pythonZip(method), (n) => /\.sbk$/i.test(n));
      expect(got?.name).toBe("中/定跡.sbk");
      expect(Array.from(got!.data)).toEqual(Array.from({ length: 50 }, () => [1, 2, 3, 250, 0, 9]).flat());
    });
  }

  it("無ければ null", async () => {
    expect(await unzipFirst(pythonZip("ZIP_STORED"), (n) => n.endsWith(".sfen"))).toBeNull();
    expect(await unzipFirst(new Uint8Array(10), () => true)).toBeNull();
  });
});
