"""KiriCanvas のローカル前例 DB 読み取りを、KC2 (Python) と突き合わせるための期待値を作る。

    python3 tools/kc2_expect.py <KC2 のフォルダ> <DB> <出力 .json> [局面の数]

DB の対局から局面を無作為に選び、KC2 の kifudb.query で候補手・前例一覧 (新しい順・続き・古い順)・棋譜・
対局ページの URL を求めて JSON に書く。出力には局面と対局者名などが入るので、リポジトリに置かないこと。
作った JSON で、デスクトップ版 (Rust) と画面側 (TS) の読み取りを突き合わせる (中身は出力しない):

    KIRICANVAS_KC2_DB=<DB> KIRICANVAS_KC2_EXPECT=<出力 .json> cargo test --manifest-path src-tauri/Cargo.toml --test kc2_crosscheck -- --nocapture
    KIRICANVAS_KC2_EXPECT=<出力 .json> npm test -- tests/kc2.test.ts
"""
import array
import json
import random
import sys

kc2, db, out = sys.argv[1], sys.argv[2], sys.argv[3]
n = int(sys.argv[4]) if len(sys.argv) > 4 else 150
sys.path.insert(0, kc2)
from kifudb.board import HIRATE_BOARD_SFEN, Position, apply_move16, usi_to_move16  # noqa: E402
from kifudb.query import PrecedentReader, game_url  # noqa: E402

random.seed(7)
r = PrecedentReader(db)
c = r.conn
maxid = c.execute("SELECT MAX(game_id) FROM games").fetchone()[0]
cases, urls = [], []
tries = 0
while len(cases) < n and tries < n * 20:
    tries += 1
    gid = random.randint(1, maxid)
    row = c.execute("SELECT initial_sfen, moves, ply_count FROM games WHERE game_id=?", (gid,)).fetchone()
    if not row: continue
    moves = array.array("H"); moves.frombytes(row[1])
    if not len(moves): continue
    # 序盤ほど前例が多いので、手数は小さめに偏らせる
    ply = min(len(moves), int(random.random() ** 2 * min(len(moves), 80)))
    pos = Position(); pos.set_sfen(row[0] or f"{HIRATE_BOARD_SFEN} b -")
    for m in moves[:ply]: apply_move16(pos, m)
    sfen = pos.sfen_key_string()
    cands, _, total = r.lookup(sfen, max_precedents=0)
    page = r.precedents_page(sfen, limit=30)
    page2 = r.precedents_page(sfen, limit=30, before=(page[-1].sort_key, page[-1].game_id, page[-1].ply)) if len(page) == 30 else []
    old = c.execute("SELECT pg.game_id, pg.ply FROM position_games pg WHERE pg.position_key=? ORDER BY pg.sort_key, pg.game_id, pg.ply LIMIT 30", (pos.position_key(),)).fetchall()
    cases.append({
        "sfen": sfen,
        "candidates": [[usi_to_move16(x.usi) if x.usi != "(end)" else 0, x.game_count, x.black_wins, x.white_wins, x.draws] for x in cands],
        "newest": [[p.game_id, p.ply, p.sort_key] for p in page],
        "newest2": [[p.game_id, p.ply, p.sort_key] for p in page2],
        "oldest": [list(x) for x in old],
        "game": [gid, list(moves)],
    })
    for p in page[:5]:
        urls.append([p.source, p.event, p.started_at, p.ply, p.url])
# 出典ごとの URL (大会の規則を網羅するため、出典・接頭辞ごとに数件)
for src in ("floodgate", "wcsc", "denryusen", "other", "sfen"):
    for gid, ev, st in c.execute("SELECT game_id, event, started_at FROM games WHERE source=? AND game_id % 97 = 0 LIMIT 300", (src,)):
        for ply in (0, 31):
            urls.append([src, ev, st or "", ply, game_url(src, ev, st or "", ply)])
json.dump({"cases": cases, "urls": urls}, open(out, "w"))
print(len(cases), len(urls))
