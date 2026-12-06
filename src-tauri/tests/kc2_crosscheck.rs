//! 手元の KiriCompass DB で、KC2 (Python) の kifudb.query と同じ結果になるか確かめる。
//! DB と期待値 (tools/kc2_expect.py で作る JSON) のパスを環境変数で渡したときだけ動く。中身は出力しない (件数だけ)。
//!
//!   KIRICANVAS_KC2_DB=.../csa.db KIRICANVAS_KC2_EXPECT=.../expect.json cargo test --test kc2_crosscheck -- --nocapture

use kiricanvas_lib::kc2::{Db, FILTER_BUDGET};
use serde_json::Value;

#[test]
fn matches_kc2() {
    let (Ok(db), Ok(expect)) = (std::env::var("KIRICANVAS_KC2_DB"), std::env::var("KIRICANVAS_KC2_EXPECT")) else {
        eprintln!("KIRICANVAS_KC2_DB / KIRICANVAS_KC2_EXPECT が無いので飛ばす");
        return;
    };
    let mut db = Db::open(std::path::Path::new(&db)).unwrap();
    let v: Value = serde_json::from_str(&std::fs::read_to_string(expect).unwrap()).unwrap();
    let ids = |rows: &[kiricanvas_lib::kc2::PrecedentRow]| rows.iter().map(|r| (r.game_id, r.ply)).collect::<Vec<_>>();
    let pairs = |v: &Value| v.as_array().unwrap().iter().map(|x| (x[0].as_i64().unwrap(), x[1].as_i64().unwrap())).collect::<Vec<_>>();
    let (mut ok, mut ng) = (0, 0);
    let t = std::time::Instant::now();
    for c in v["cases"].as_array().unwrap() {
        let sfen = c["sfen"].as_str().unwrap();
        let cands: Vec<Vec<i64>> = db.candidates(sfen).unwrap().iter().map(|x| vec![x.mv, x.count, x.black_wins, x.white_wins, x.draws]).collect();
        let want: Vec<Vec<i64>> = c["candidates"].as_array().unwrap().iter().map(|x| x.as_array().unwrap().iter().map(|y| y.as_i64().unwrap()).collect()).collect();
        // 同数の候補の並びは SQLite 任せなので、並びは数の順だけ見る
        let mut a = cands.clone();
        let mut b = want.clone();
        a.sort();
        b.sort();
        let same_counts = cands.iter().map(|x| x[1]).collect::<Vec<_>>() == want.iter().map(|x| x[1]).collect::<Vec<_>>();
        let p = db.precedents(sfen, true, None, 30, None, FILTER_BUDGET, &|| false).unwrap();
        let newest_ok = ids(&p.rows) == pairs(&c["newest"]);
        let p2_ok = match p.rows.last() {
            Some(l) if p.rows.len() == 30 => ids(&db.precedents(sfen, true, Some((l.sort_key, l.game_id, l.ply)), 30, None, FILTER_BUDGET, &|| false).unwrap().rows) == pairs(&c["newest2"]),
            _ => c["newest2"].as_array().unwrap().is_empty(),
        };
        let old_ok = ids(&db.precedents(sfen, false, None, 30, None, FILTER_BUDGET, &|| false).unwrap().rows) == pairs(&c["oldest"]);
        let g = &c["game"];
        let game = db.game(g[0].as_i64().unwrap()).unwrap().unwrap();
        let game_ok = game.moves.iter().map(|&m| m as i64).collect::<Vec<_>>() == g[1].as_array().unwrap().iter().map(|x| x.as_i64().unwrap()).collect::<Vec<_>>();
        if a == b && same_counts && newest_ok && p2_ok && old_ok && game_ok {
            ok += 1;
        } else {
            ng += 1;
            eprintln!("不一致: 候補 {} / 並び {} / 新しい順 {} / 続き {} / 古い順 {} / 棋譜 {}", a == b, same_counts, newest_ok, p2_ok, old_ok, game_ok);
        }
    }
    eprintln!("一致 {ok} / 不一致 {ng} ({:.1} ms/局面)", t.elapsed().as_secs_f64() * 1000.0 / (ok + ng) as f64);
    assert_eq!(ng, 0);
}
