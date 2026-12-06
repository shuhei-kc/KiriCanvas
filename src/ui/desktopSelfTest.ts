// デスクトップ版の自己点検 (開発ビルドだけ。KIRICANVAS_SELFTEST=1 npm run desktop で動く)。
// 実際の窓の中で、前例・候補手の表示と「棋譜を開く」を動かし、見えたものを端末に書く。
// 窓を撮れない環境 (画面収録の許可が無いなど) でも、デスクトップ版の動きを確かめるため。

import { packSfen } from "../core/formats/packedSfen";
import { openReferenceBook } from "../core/formats/referenceBook";
import { HIRATE_SFEN } from "../core/shogi/board";
import { desktopReferenceFile, desktopWrite, invoke } from "../platform/desktop";
import { setReferenceBook } from "./references";
import { session } from "./session";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(f: () => boolean, ms = 8000): Promise<boolean> {
  for (let t = 0; t < ms; t += 50) {
    if (f()) return true;
    await wait(50);
  }
  return false;
}

function snapshot(): Record<string, unknown> {
  const pre = document.querySelector('section[aria-label="前例"]');
  const cand = document.querySelector('section[aria-label="候補手"]');
  const cells = (tr: Element | null | undefined) => (tr ? Array.from(tr.querySelectorAll("td")).map((td) => td.textContent?.trim()) : null);
  return {
    source: (pre?.querySelector('select[aria-label="前例の取り先"]') as HTMLSelectElement | null)?.selectedOptions[0]?.textContent?.trim(),
    precedentHeader: pre?.querySelector("header")?.textContent?.replace(/\s+/g, " ").trim(),
    precedentRows: pre?.querySelectorAll("tbody tr:not(.more):not(.empty)").length,
    firstPrecedent: cells(pre?.querySelector("tbody tr")),
    candidateHeader: cand?.querySelector("header")?.textContent?.replace(/\s+/g, " ").trim(),
    firstCandidate: cells(cand?.querySelector("tbody tr")),
  };
}

/** 開始局面だけの人工の .ybb (▲2六歩の評価値を変える) */
function smallYbb(score: number): Uint8Array {
  const packed = packSfen(HIRATE_SFEN);
  const bytes = new Uint8Array(32 + 44 + 6);
  bytes.set(new TextEncoder().encode("YANE-BINBOOK-V1\0"));
  const v = new DataView(bytes.buffer);
  v.setBigUint64(16, 1n, true);
  v.setBigUint64(24, 1n, true);
  bytes.set(packed, 32);
  v.setUint16(32 + 42, 1, true);
  const sq = (s: string) => (Number(s[0]) - 1) * 9 + s.charCodeAt(1) - 97;
  v.setUint16(76, (sq("2g") << 7) | sq("2f"), true);
  v.setInt16(78, score, true);
  v.setUint16(80, 20, true);
  return bytes;
}

/** 閲覧定跡のファイルを書き換える: 報告された手順 (書き換え → 読めない → 開き直す) をなぞる */
async function referenceRewrite(log: (step: string, data: unknown) => Promise<unknown>): Promise<void> {
  const path = await invoke<string>("selftest_temp_path");
  const state = () => {
    const cand = document.querySelector('section[aria-label="候補手"]');
    const rows = Array.from(cand?.querySelectorAll("tbody tr") ?? []);
    const row = rows.find((r) => r.textContent?.includes("２六歩"));
    return { score: row?.querySelectorAll("td")[1]?.textContent ?? null, unreadable: !!cand?.querySelector("header")?.textContent?.includes("読めません") };
  };
  const focus = async () => {
    window.dispatchEvent(new Event("focus"));
    await wait(600);
  };
  session.value.goToMoves([]);
  await wait(800);
  await desktopWrite(path, smallYbb(45));
  setReferenceBook(await openReferenceBook("kiricanvas-selftest.ybb", desktopReferenceFile(path)));
  await wait(600);
  await log("reference opened (45)", state());
  await desktopWrite(path, smallYbb(-123));
  await focus();
  await log("rewritten (-123)", state());
  await desktopWrite(path, smallYbb(7).slice(0, 40));
  await focus();
  await log("broken file", state());
  await desktopWrite(path, smallYbb(88));
  await focus();
  await log("written again (88)", state());
  await desktopWrite(path, smallYbb(7).slice(0, 40));
  await focus();
  await log("broken again", state());
  setReferenceBook(null);
  await desktopWrite(path, smallYbb(61));
  setReferenceBook(await openReferenceBook("kiricanvas-selftest.ybb", desktopReferenceFile(path)));
  await wait(600);
  await log("closed and reopened (61)", state());
  setReferenceBook(null);
}

export async function runDesktopSelfTest(): Promise<void> {
  if (!(await invoke<boolean>("selftest_enabled"))) return;
  const log = (step: string, data: unknown) => invoke("debug_log", { msg: `${step} ${JSON.stringify(data)}` });
  try {
    await until(() => !!document.querySelector('section[aria-label="前例"] tbody tr td'));
    await wait(500);
    const s = session.value;
    await log("book at start", { name: s.name, rootMoves: s.book.moveCount(s.root), states: s.book.stateCount, modified: s.modified });
    await log("start", snapshot());
    session.value.play("7g7f");
    await until(() => (document.querySelector('section[aria-label="候補手"] tbody tr td')?.textContent ?? "").startsWith("△"));
    await wait(500);
    await log("after 7g7f", snapshot());
    const row = document.querySelector('section[aria-label="前例"] tbody tr');
    row?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await until(() => session.value.record.length > 1);
    await log("open game", { recordLength: session.value.record.length, ply: session.value.record.ply, status: document.querySelector(".status .msg")?.textContent });
    await referenceRewrite(log);
  } catch (e) {
    await log("error", String(e));
  } finally {
    await invoke("debug_log", { msg: "selftest done" });
  }
}
