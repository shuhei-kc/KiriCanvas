// 検討の状態 (src/ui/engine.ts) を偽エンジン (TypeScript 版) で確かめる。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import { Session, session, ui } from "../src/ui/session";
import { type EngineProfile, emptyProfile } from "../src/core/engine/settings";
import { FAKE_INFO, FakeEngineBackend } from "../src/platform/engineFake";
import { POSITION_DEBOUNCE_MS, currentKey, engineController, engineScoresByUsi, engineUi, sessions, toEngineView } from "../src/ui/engine";
import { sampleBook } from "./sampleBook";

const START = "lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b -";

async function flush(ms = 0): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await nextTick();
}

function profile(id: string, label: string, extra: Partial<EngineProfile> = {}): EngineProfile {
  return { ...emptyProfile(id), label, path: "/fake/engine", name: "Fake", declared: FAKE_INFO.options, multipv: 2, values: { Threads: "2" }, ...extra };
}

const starts = (fake: FakeEngineBackend) => fake.received.filter((l) => l === "start /fake/engine").length;
const gos = (fake: FakeEngineBackend) => fake.received.filter((l) => l === "go infinite").length;

describe("検討の状態", () => {
  let fake: FakeEngineBackend;
  beforeEach(async () => {
    vi.useFakeTimers();
    session.value = new Session(sampleBook(), "sample.sbk");
    ui.revision++;
    fake = new FakeEngineBackend({ intervalMs: 50 });
    await engineController.setBackend(fake);
    engineUi.settings = { profiles: [profile("e1", "主")], research: ["e1"] };
    engineUi.open = true;
    engineUi.message = "";
    engineUi.following = false;
  });
  afterEach(async () => {
    await engineController.quit();
    vi.useRealTimers();
  });

  it("開始すると起動し、readyok の後にいまの局面を考え、先手から見た値を出す", async () => {
    expect(currentKey.value).toBe(START);
    await engineController.start();
    expect(sessions.length).toBe(1);
    expect(sessions[0].status).toBe("starting");
    expect(fake.received[0]).toBe("start /fake/engine");
    // 変えた値 → USI_Ponder → MultiPV → OwnBook
    expect(fake.received.slice(1, 5)).toEqual(["setoption name Threads value 2", "setoption name USI_Ponder value false", "setoption name MultiPV value 2", "setoption name USI_OwnBook value false"]);
    await flush(1);
    expect(sessions[0].name).toBe("FakeEngine 1.0");
    expect(sessions[0].status).toBe("searching");
    expect(gos(fake)).toBe(1);
    await flush(60);
    const v = sessions[0].view!;
    expect(v.key).toBe(START);
    expect(v.lines.length).toBe(2);
    // 先手番: 手番側の値 = 先手から見た値。並べ替えの値も同じ
    expect(v.lines[0].score!.text).toBe("11");
    expect(v.lines[0].score!.moverValue).toBe(11);
    expect(v.lines[0].label).toMatch(/^▲/);
    expect(engineScoresByUsi.value.get(v.lines[0].usi)?.depth).toBe(1);
  });

  it("局面が変わったら 100 ms まとめてから新しい局面を頼み、前の局面の結果は残して新しい結果で置き換える", async () => {
    await engineController.start();
    await flush(60);
    expect(sessions[0].view?.key).toBe(START);
    // 矢印キーを押し続けたように続けて進む
    session.value.right();
    session.value.right();
    await nextTick();
    const key2 = currentKey.value;
    expect(key2).not.toBe(START);
    const n = gos(fake);
    await flush(POSITION_DEBOUNCE_MS - 10);
    expect(gos(fake)).toBe(n);
    // 新しい結果が来るまでは前の結果 (key が違う) が残る
    expect(sessions[0].view?.key).toBe(START);
    await flush(20);
    expect(gos(fake)).toBe(n + 1);
    const positions = fake.received.filter((l) => l.startsWith("position"));
    expect(positions[positions.length - 1]).toMatch(/^position lnsgkgsnl.* 1 moves \S+ \S+$/);
    await flush(60);
    const v = sessions[0].view!;
    expect(v.key).toBe(key2);
    expect(v.search).toBe(2);
    expect(key2.split(" ")[1]).toBe("b");
    expect(v.lines[0].score!.text).toBe("11");
    // 後手番の局面: 手番側 (後手) の値 11 は、先手から見ると -11
    session.value.right();
    await nextTick();
    await flush(POSITION_DEBOUNCE_MS + 60);
    const w = sessions[0].view!;
    expect(w.key.split(" ")[1]).toBe("w");
    expect(w.lines[0].score!.text).toBe("-11");
    expect(w.lines[0].score!.moverValue).toBe(11);
    expect(engineScoresByUsi.value.size).toBe(2);
  });

  it("停止すると結果は残り、局面を変えても頼まない。もう一度開始すると起動し直さずに続きを考える", async () => {
    await engineController.start();
    await flush(60);
    await engineController.stop();
    expect(engineUi.following).toBe(false);
    expect(sessions[0].status).toBe("stopped");
    expect(sessions[0].view?.final).toBe(true);
    expect(sessions[0].view?.stopReason).toBe("requested");
    const n = fake.received.length;
    session.value.right();
    await nextTick();
    await flush(POSITION_DEBOUNCE_MS + 10);
    expect(fake.received.length).toBe(n);
    await engineController.start();
    await flush(10);
    expect(starts(fake)).toBe(1);
    expect(sessions[0].status).toBe("searching");
  });

  it("MultiPV を変えると止めて送り、同じ局面を考え直す (登録にも残る)", async () => {
    await engineController.start();
    await flush(60);
    await engineController.setMultiPv("e1", 3);
    expect(engineUi.settings.profiles[0].multipv).toBe(3);
    expect(fake.received).toContain("setoption name MultiPV value 3");
    await flush(60);
    expect(sessions[0].view?.lines.length).toBe(3);
    expect(starts(fake)).toBe(1);
  });

  it("1 局面あたりの時間が来たら止まり、局面が変わればまた考える", async () => {
    engineUi.settings = { profiles: [profile("e1", "主", { maxSeconds: 0.12 })], research: ["e1"] };
    await engineController.start();
    await flush(200);
    expect(sessions[0].view?.final).toBe(true);
    expect(sessions[0].view?.stopReason).toBe("timeLimit");
    expect(sessions[0].status).toBe("stopped");
    expect(engineUi.following).toBe(true);
    session.value.right();
    await nextTick();
    await flush(POSITION_DEBOUNCE_MS + 60);
    expect(sessions[0].status).toBe("searching");
    expect(sessions[0].view?.final).toBe(false);
  });

  it("異常終了は台に出し、全部落ちたら追いかけるのをやめる。閉じれば終える", async () => {
    await engineController.setBackend((fake = new FakeEngineBackend({ crashOnGo: true })));
    await engineController.start();
    await flush(1);
    expect(sessions[0].status).toBe("error");
    expect(engineUi.following).toBe(false);
    expect(sessions[0].message).toContain("終了コード 3");
    expect(sessions[0].message).toContain("eval file");
    await engineController.quit();
    expect(sessions.length).toBe(0);
  });

  it("複数のエンジン: 登録の順に並び、全部が同じ局面を考え、主エンジンの値を候補手の表に使う", async () => {
    engineUi.settings = { profiles: [profile("e1", "A"), profile("e2", "B", { multipv: 1 }), profile("e3", "C")], research: ["e2", "e1"] };
    await engineController.start();
    expect(sessions.map((s) => s.label)).toEqual(["B", "A"]);
    expect(fake.running).toBe(2);
    await flush(60);
    expect(sessions.every((s) => s.status === "searching")).toBe(true);
    expect(sessions[0].view?.lines.length).toBe(1);
    expect(sessions[1].view?.lines.length).toBe(2);
    expect(engineScoresByUsi.value.size).toBe(1);
    // 台を外す・足す: 外した台だけ終え、足した台だけ起動する
    await engineController.setResearch(["e1", "e3"]);
    expect(sessions.map((s) => s.label)).toEqual(["A", "C"]);
    expect(fake.received.filter((l) => l === "quit").length).toBe(1);
    expect(starts(fake)).toBe(3);
    await flush(60);
    expect(sessions[1].status).toBe("searching");
    expect(engineScoresByUsi.value.size).toBe(2);
    // 局面が変わると全部に頼む
    const n = gos(fake);
    session.value.right();
    await nextTick();
    await flush(POSITION_DEBOUNCE_MS + 10);
    expect(gos(fake)).toBe(n + 2);
    // 停止は全部
    await engineController.stop();
    expect(fake.received.filter((l) => l === "stop").length).toBe(2);
    expect(sessions.every((s) => s.status === "stopped")).toBe(true);
  });

  it("登録を変えると、設定の変わった台だけ起動し直し、前の起動の出来事は捨てる", async () => {
    engineUi.settings = { profiles: [profile("e1", "A"), profile("e2", "B")], research: ["e1", "e2"] };
    await engineController.start();
    await flush(60);
    const first = sessions[0].view!;
    const idA = sessions[0].id;
    await engineController.applySettings({ profiles: [profile("e1", "A2", { values: { Threads: "4" } }), profile("e2", "B")], research: ["e1", "e2"] });
    expect(starts(fake)).toBe(3);
    expect(fake.received.filter((l) => l === "quit").length).toBe(1);
    expect(sessions[0].label).toBe("A2");
    expect(sessions[0].id).not.toBe(idA);
    expect(sessions[0].status).toBe("starting");
    expect(sessions[1].status).toBe("searching");
    await flush(60);
    expect(sessions[0].view?.search).toBe(1);
    expect(sessions[0].view).not.toBe(first);
    expect(fake.receivedBy(sessions[0].id)).toContain("setoption name Threads value 4");
  });

  it("指せない読み筋はそこで切る", () => {
    const v = toEngineView({
      search: 1,
      key: START,
      final: false,
      stopReason: null,
      elapsedMs: 0,
      depth: 3,
      nodes: 10,
      nps: 1,
      hashfull: 0,
      lines: [{ multipv: 1, depth: 3, seldepth: 4, score: { kind: "cp", value: 5 }, bound: "lower", nodes: 1, time: 1, pv: ["7g7f", "3c3d", "3c3d"] }],
    });
    expect(v.lines[0].pvLabels).toEqual(["▲７六歩", "△３四歩"]);
    expect(v.lines[0].cut).toBe(true);
    expect(v.lines[0].score!.text).toBe("5↑");
  });
});
