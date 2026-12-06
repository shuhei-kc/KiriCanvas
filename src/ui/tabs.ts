// 開いている定跡 (タブ)。session がいま選んでいるタブ。
// 棋譜は定跡に属さず、開始局面ごとに 1 つ。タブを移る・定跡を開く・タブを閉じるたびに、前のタブの棋譜を置いて
// 移った先の開始局面の棋譜を持ってくる (Session.takeRecordFrom)。
// 見えているノードのうち、ほかのタブの定跡にもある局面に印を付ける (hasPosition は索引を引くだけなので、見えている分にしか比例しない)。

import { shallowRef } from "vue";
import type { FileRef } from "../platform/files";
import { sameFile } from "../platform/workFolder";
import { evalImport } from "./referenceActions";
import { type Session, newSession, session, ui } from "./session";

export const tabs = shallowRef<Session[]>([session.value]);

const COLORS = ["#7fb6ff", "#8fdc9a", "#d5a6ff", "#6fd8d8", "#ffe08a", "#ff9fb0", "#b8c4ff", "#c8e27a"];
const colorOf = new WeakMap<Session, string>();
let nextColor = 0;

/** タブの色 (ノードの印と同じ色)。タブを閉じても、ほかのタブの色は変わらない */
export function tabColor(s: Session): string {
  let c = colorOf.get(s);
  if (!c) colorOf.set(s, (c = COLORS[nextColor++ % COLORS.length]));
  return c;
}

/** 開いたまま何も手を付けていない空のタブか (定跡を開いたら置き換える) */
function pristine(s: Session): boolean {
  return !s.file && !s.modified && !s.history.canUndo && s.book.stateCount === 1;
}

export function selectTab(s: Session): void {
  const from = session.value;
  if (s === from || !tabs.value.includes(s)) return;
  session.value = s;
  s.takeRecordFrom(from);
  ui.revision++;
}

/** タブを足して選ぶ。いまのタブが何もしていない空のタブなら置き換える。 */
export function addTab(s: Session): void {
  const now = session.value;
  if (pristine(now)) tabs.value = tabs.value.map((t) => (t === now ? s : t));
  else tabs.value = [...tabs.value, s];
  session.value = s;
  s.takeRecordFrom(now);
  ui.revision++;
}

export function closeTab(s: Session): void {
  const list = tabs.value;
  const i = list.indexOf(s);
  if (i < 0) return;
  if (evalImport.value?.session === s) evalImport.value.stop();
  const rest = list.filter((t) => t !== s);
  if (!rest.length) rest.push(newSession());
  tabs.value = rest;
  if (session.value === s) {
    const next = rest[Math.min(i, rest.length - 1)];
    session.value = next;
    next.takeRecordFrom(s);
  }
  ui.revision++;
}

/** タブを index 番目へ動かす (ドラッグでの並べ替え) */
export function moveTab(s: Session, index: number): void {
  const list = tabs.value;
  const from = list.indexOf(s);
  const to = Math.max(0, Math.min(list.length - 1, index));
  if (from < 0 || from === to) return;
  const next = list.filter((t) => t !== s);
  next.splice(to, 0, s);
  tabs.value = next;
  ui.revision++;
}

/** 保存していないタブがあるか */
export const anyModified = (): boolean => tabs.value.some((t) => t.modified);

/** 同じファイルを開いているタブ (デスクトップ版はパス、ブラウザ版はファイルのハンドルで突き合わせる) */
export async function findTab(ref: FileRef): Promise<Session | undefined> {
  if (ref.path) return tabs.value.find((t) => t.file?.path === ref.path);
  if (!ref.handle) return undefined;
  for (const t of tabs.value) if (t.file?.handle && (await sameFile(t.file.handle, ref.handle))) return t;
  return undefined;
}

/** その局面があるほかのタブ */
export function tabsWith(s: Session, state: number): Session[] {
  const list = tabs.value;
  if (list.length < 2) return [];
  const hashes = s.book.hashesOf(state);
  return list.filter((t) => t !== s && t.hasPosition(hashes));
}

/** その局面があるほかのタブ (タブの色と、そのタブの定跡で開始局面か) */
export interface SharedMark {
  color: string;
  /** そのタブの定跡の開始局面 (ルート) */
  root: boolean;
}

/** ツリーの印: その局面があるほかのタブの色。開始局面になっているタブは root */
export function sharedTabMarks(s: Session, state: number): SharedMark[] {
  const list = tabs.value;
  if (list.length < 2) return [];
  const hashes = s.book.hashesOf(state);
  const out: SharedMark[] = [];
  for (const t of list) {
    if (t === s) continue;
    const root = t.isRootPosition(hashes);
    if (root || t.hasPosition(hashes)) out.push({ color: tabColor(t), root });
  }
  return out;
}
