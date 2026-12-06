import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** 同梱の小さな .sbk (角換わりの小さな定跡、94 局面)。テストはこれだけで完結し、リポジトリの外のファイルに依らない。 */
export const SAMPLE_SBK = fileURLToPath(new URL("./fixtures/sample.sbk", import.meta.url));

/**
 * 非公開の大きな .sbk。リポジトリには置かず、環境変数でパスを渡したときだけ試す。
 * テストは件数などの中身を出力しない。
 */
export const PRIVATE_SBK = process.env.KIRICANVAS_PRIVATE_SBK ?? "";

export function readIfExists(path: string): Uint8Array | null {
  if (!path || !existsSync(path)) return null;
  return new Uint8Array(readFileSync(path));
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
