//! KiriCompass (KC2) の前例 DB を読み取り専用で引く。
//!
//! スキーマと問い合わせは KC2 (https://github.com/shuhei-kc/KiriCompass) の `kifudb/db.py`・`kifudb/query.py` に合わせる。
//! KC2 は書くだけ、KiriCanvas は読むだけ。
//!
//! - 局面キー = blake2b (8 バイト) で "盤面 手番 持駒" をハッシュし、little endian の符号付き 64 bit。
//! - 候補手: 2 局以上が通った局面は `position_stats`、1 局だけの局面は `position_games` をその場で集計。
//! - 前例一覧: `position_games` の主キー (position_key, sort_key, game_id, ply) を逆順 (新しい順) /
//!   順 (古い順) に走査するだけ。続きは最後の行の (sort_key, game_id, ply) から。
//! - 収録範囲: MIN と MAX は別々に聞く (1 つの問い合わせにすると索引の端だけ見る最適化が効かず全件を舐める)。
//! - 対局者名の絞り込み: 記法と当たり方は KC2 の `_name_query_condition` と同じ (`NameQuery`)。名前は `games` 側にあるので、
//!   同じ順に走査しながら行ごとに見る。前例の多い局面では時間がかかるので、`FILTER_BUDGET` で打ち切り、
//!   最後に見た行から続きを探せるようにする (当たりが 0 件のまま打ち切っても先へ進む)。

use blake2::digest::{Update, VariableOutput};
use blake2::Blake2bVar;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::Serialize;
use std::path::Path;
use std::time::{Duration, Instant};

/// 絞り込みで 1 ページを探す時間の上限 (超えたら、それまでの分と続きの位置を返す)
pub const FILTER_BUDGET: Duration = Duration::from_secs(2);

pub fn position_key(sfen_main: &str) -> i64 {
    let mut h = Blake2bVar::new(8).expect("blake2b 8 バイト");
    h.update(sfen_main.as_bytes());
    let mut out = [0u8; 8];
    h.finalize_variable(&mut out).expect("blake2b 8 バイト");
    i64::from_le_bytes(out)
}

/// "盤面 手番 持駒 [手数]" から手数を除く (KC2 normalize_sfen_main と同じ)
pub fn sfen_main(sfen: &str) -> String {
    let mut parts: Vec<&str> = sfen.split_whitespace().collect();
    if parts.first() == Some(&"position") {
        parts.remove(0);
    }
    if parts.first() == Some(&"sfen") {
        parts.remove(0);
    }
    if parts.is_empty() || parts == ["startpos"] {
        return "lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b -".to_string();
    }
    format!("{} {} {}", parts[0], parts.get(1).unwrap_or(&"b"), parts.get(2).unwrap_or(&"-"))
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    /// move16 (KC2 = cshogi 互換。0 = ここで終局)
    pub mv: i64,
    pub count: i64,
    pub black_wins: i64,
    pub white_wins: i64,
    pub draws: i64,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PrecedentRow {
    pub game_id: i64,
    pub event: String,
    pub source: String,
    pub started_at: String,
    pub black: String,
    pub white: String,
    pub next_move: i64,
    /// 0 = 引分 1 = 先手勝 2 = 後手勝 (null = 結果なし)
    pub result: Option<i64>,
    pub end_reason: String,
    pub ply: i64,
    pub ply_count: i64,
    pub sort_key: i64,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PrecedentPage {
    pub rows: Vec<PrecedentRow>,
    /// 最初のページだけ。総数は絞り込まないときだけ (絞り込んだ数は全部を見ないと分からない)
    pub total: Option<i64>,
    pub oldest: Option<String>,
    pub newest: Option<String>,
    /// 続きを探す位置 (最後に見た行の sort_key, game_id, ply)。無ければ終わり
    pub next: Option<(i64, i64, i64)>,
    /// 絞り込みで時間がかかり、途中で打ち切った
    pub truncated: bool,
}

// ---- 対局者名の検索式 (KC2 kifudb/query.py _name_query_condition と同じ) --------------------

#[derive(Debug, Clone, Copy, PartialEq)]
enum Side {
    Either,
    Black,
    White,
}

#[derive(Debug, PartialEq)]
struct NameTerm {
    negate: bool,
    side: Side,
    /// 英字は小文字にしておく (SQLite の LIKE と同じく、英字だけ大文字・小文字を区別しない)
    text: String,
}

/// 対局者名の検索式。スペース = かつ、大文字の OR または `|` = または (かつ が強い)、`-語` = 除く、
/// `b:語` = 先手だけ / `w:語` = 後手だけ (大文字も可。除くときは `-b:語`)。各語は名前への部分一致。
#[derive(Debug, PartialEq)]
pub struct NameQuery {
    groups: Vec<Vec<NameTerm>>,
}

impl NameQuery {
    /// 語が 1 つも無ければ None (絞り込まない)
    pub fn parse(q: &str) -> Option<NameQuery> {
        let mut groups: Vec<Vec<NameTerm>> = vec![Vec::new()];
        let spaced = q.replace('|', " OR ");
        for token in spaced.split_whitespace() {
            if token == "OR" {
                if !groups.last().unwrap().is_empty() {
                    groups.push(Vec::new());
                }
                continue;
            }
            // KC2 と同じく文字数で見る ("-" だけ、"b:" だけはただの文字列)
            let negate = token.starts_with('-') && token.chars().count() > 1;
            let body = if negate { &token[1..] } else { token };
            let mut cs = body.chars();
            let (first, second) = (cs.next(), cs.next());
            let side = match (first, second, cs.next().is_some()) {
                (Some('b' | 'B'), Some(':'), true) => Side::Black,
                (Some('w' | 'W'), Some(':'), true) => Side::White,
                _ => Side::Either,
            };
            let text = if side == Side::Either { body } else { &body[2..] };
            groups.last_mut().unwrap().push(NameTerm { negate, side, text: text.to_ascii_lowercase() });
        }
        groups.retain(|g| !g.is_empty());
        (!groups.is_empty()).then_some(NameQuery { groups })
    }

    pub fn matches(&self, black: &str, white: &str) -> bool {
        self.groups.iter().any(|g| {
            g.iter().all(|t| {
                let hit = match t.side {
                    Side::Black => contains_ci(black, &t.text),
                    Side::White => contains_ci(white, &t.text),
                    Side::Either => contains_ci(black, &t.text) || contains_ci(white, &t.text),
                };
                hit != t.negate
            })
        })
    }
}

/// 部分一致 (英字だけ大文字・小文字を区別しない。SQLite の LIKE '%語%' と同じ)。needle は小文字にしておく
fn contains_ci(hay: &str, needle: &str) -> bool {
    let (h, n) = (hay.as_bytes(), needle.as_bytes());
    n.is_empty() || h.windows(n.len()).any(|w| w.eq_ignore_ascii_case(n))
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Game {
    pub initial_sfen: Option<String>,
    pub moves: Vec<u16>,
}

pub struct Db {
    conn: Connection,
    coverage: Option<(String, String)>,
}

fn err(e: rusqlite::Error) -> String {
    format!("前例 DB を読めませんでした: {e}")
}

impl Db {
    /// 読み取り専用で開く (KC2 open_read_only と同じ設定)。前例 DB でなければ失敗する。
    pub fn open(path: &Path) -> Result<Db, String> {
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)
            .map_err(|e| format!("前例 DB を開けませんでした: {e}"))?;
        conn.busy_timeout(std::time::Duration::from_secs(5)).map_err(err)?;
        conn.execute_batch("PRAGMA cache_size=-65536; PRAGMA mmap_size=17179869184;").map_err(err)?;
        let tables: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('games','position_games','position_stats')",
                [],
                |r| r.get(0),
            )
            .map_err(|e| format!("前例 DB ではありません: {e}"))?;
        if tables != 3 {
            return Err("KiriCompass の前例 DB ではありません (games / position_games / position_stats が無い)".into());
        }
        Ok(Db { conn, coverage: None })
    }

    pub fn candidates(&self, sfen: &str) -> Result<Vec<Candidate>, String> {
        let key = position_key(&sfen_main(sfen));
        let map = |r: &rusqlite::Row| {
            Ok(Candidate { mv: r.get(0)?, count: r.get(1)?, black_wins: r.get(2)?, white_wins: r.get(3)?, draws: r.get(4)? })
        };
        let mut st = self
            .conn
            .prepare_cached(
                "SELECT next_move, game_count, black_wins, white_wins, draws FROM position_stats \
                 WHERE position_key = ? ORDER BY game_count DESC",
            )
            .map_err(err)?;
        let rows: Vec<Candidate> = st.query_map(params![key], map).map_err(err)?.collect::<Result<_, _>>().map_err(err)?;
        if !rows.is_empty() {
            return Ok(rows);
        }
        // 1 局しか通っていない局面は集計行を持たない。その場で数える (数行しかない)
        let mut st = self
            .conn
            .prepare_cached(
                "SELECT pg.next_move, COUNT(*), COALESCE(SUM(g.result IS 1), 0), COALESCE(SUM(g.result IS 2), 0), \
                 COALESCE(SUM(g.result IS 0), 0) FROM position_games pg JOIN games g USING (game_id) \
                 WHERE pg.position_key = ? GROUP BY pg.next_move ORDER BY COUNT(*) DESC",
            )
            .map_err(err)?;
        let rows = st.query_map(params![key], map).map_err(err)?.collect::<Result<_, _>>().map_err(err)?;
        Ok(rows)
    }

    fn total(&self, key: i64) -> Result<i64, String> {
        let sum: Option<i64> = self
            .conn
            .prepare_cached("SELECT SUM(game_count) FROM position_stats WHERE position_key = ?")
            .map_err(err)?
            .query_row(params![key], |r| r.get(0))
            .map_err(err)?;
        if let Some(n) = sum {
            return Ok(n);
        }
        self.conn
            .prepare_cached("SELECT COUNT(*) FROM position_games WHERE position_key = ?")
            .map_err(err)?
            .query_row(params![key], |r| r.get(0))
            .map_err(err)
    }

    fn coverage(&mut self) -> Result<(String, String), String> {
        if let Some(c) = &self.coverage {
            return Ok(c.clone());
        }
        let one = |sql: &str| -> Result<String, String> {
            let v: Option<String> = self.conn.query_row(sql, [], |r| r.get(0)).map_err(err)?;
            Ok(v.unwrap_or_default().chars().take(10).collect())
        };
        let c = (one("SELECT MIN(started_at) FROM games")?, one("SELECT MAX(started_at) FROM games")?);
        self.coverage = Some(c.clone());
        Ok(c)
    }

    /// 前例一覧を 1 ページ。after は前のページの next (最後に見た行の sort_key, game_id, ply)。
    /// names で絞り込むときは budget (ふつうは FILTER_BUDGET) で打ち切る。stop が true を返したら (新しい要求が来たら) 取り消す。
    #[allow(clippy::too_many_arguments)]
    pub fn precedents(
        &mut self,
        sfen: &str,
        newest: bool,
        after: Option<(i64, i64, i64)>,
        limit: i64,
        names: Option<&NameQuery>,
        budget: Duration,
        stop: &dyn Fn() -> bool,
    ) -> Result<PrecedentPage, String> {
        let key = position_key(&sfen_main(sfen));
        let (cmp, dir) = if newest { ("<", "DESC") } else { (">", "ASC") };
        let cond = if after.is_some() { format!("AND (pg.sort_key, pg.game_id, pg.ply) {cmp} (?2, ?3, ?4)") } else { String::new() };
        // 絞り込むときは LIMIT を付けずに同じ順で走査し、当たった行だけ取る
        let limit_sql = if names.is_some() { "" } else { "LIMIT ?5" };
        let sql = format!(
            "SELECT g.game_id, g.event, g.source, g.started_at, g.black_name, g.white_name, pg.next_move, \
             g.result, g.end_reason, pg.ply, g.ply_count, pg.sort_key \
             FROM position_games pg JOIN games g USING (game_id) \
             WHERE pg.position_key = ?1 {cond} \
             ORDER BY pg.sort_key {dir}, pg.game_id {dir}, pg.ply {dir} {limit_sql}"
        );
        let (a, b, c) = after.unwrap_or((0, 0, 0));
        let to_row = |r: &rusqlite::Row| -> rusqlite::Result<PrecedentRow> {
            Ok(PrecedentRow {
                game_id: r.get(0)?,
                event: r.get(1)?,
                source: r.get(2)?,
                started_at: r.get::<_, Option<String>>(3)?.unwrap_or_default(),
                black: r.get(4)?,
                white: r.get(5)?,
                next_move: r.get(6)?,
                result: r.get(7)?,
                end_reason: r.get(8)?,
                ply: r.get(9)?,
                ply_count: r.get(10)?,
                sort_key: r.get(11)?,
            })
        };
        let mut rows = Vec::new();
        let mut next = None;
        let mut truncated = false;
        {
            let mut st = self.conn.prepare_cached(&sql).map_err(err)?;
            match names {
                None => {
                    rows = st.query_map(params![key, a, b, c, limit], to_row).map_err(err)?.collect::<Result<Vec<_>, _>>().map_err(err)?;
                    if rows.len() as i64 == limit {
                        next = rows.last().map(|r| (r.sort_key, r.game_id, r.ply));
                    }
                }
                Some(q) => {
                    let deadline = Instant::now() + budget;
                    // 使う引数の数だけ渡す (最初のページは ?1 だけ)
                    let mut it = if after.is_some() { st.query(params![key, a, b, c]) } else { st.query(params![key]) }.map_err(err)?;
                    let mut seen = 0u32;
                    while let Some(r) = it.next().map_err(err)? {
                        let at = (r.get::<_, i64>(11).map_err(err)?, r.get::<_, i64>(0).map_err(err)?, r.get::<_, i64>(9).map_err(err)?);
                        let hit = {
                            let black = r.get_ref(4).map_err(err)?.as_str().unwrap_or("");
                            let white = r.get_ref(5).map_err(err)?.as_str().unwrap_or("");
                            q.matches(black, white)
                        };
                        if hit {
                            rows.push(to_row(r).map_err(err)?);
                            if rows.len() as i64 >= limit {
                                next = Some(at);
                                break;
                            }
                        }
                        seen += 1;
                        if seen % 256 == 0 {
                            if stop() {
                                return Err("前例の取得を取り消しました".into());
                            }
                            if Instant::now() >= deadline {
                                next = Some(at);
                                truncated = true;
                                break;
                            }
                        }
                    }
                }
            }
        }
        let mut page = PrecedentPage { rows, total: None, oldest: None, newest: None, next, truncated };
        if after.is_none() {
            if names.is_none() {
                page.total = Some(self.total(key)?);
            }
            let (o, n) = self.coverage()?;
            page.oldest = Some(o);
            page.newest = Some(n);
        }
        Ok(page)
    }

    pub fn game(&self, game_id: i64) -> Result<Option<Game>, String> {
        let row: Option<(Option<String>, Vec<u8>)> = self
            .conn
            .prepare_cached("SELECT initial_sfen, moves FROM games WHERE game_id = ?")
            .map_err(err)?
            .query_row(params![game_id], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()
            .map_err(err)?;
        Ok(row.map(|(initial_sfen, blob)| Game {
            initial_sfen,
            moves: blob.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect(),
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// KC2 db.py と同じスキーマの小さな DB
    fn fixture(dir: &Path) -> std::path::PathBuf {
        let path = dir.join("kc2.db");
        let c = Connection::open(&path).unwrap();
        c.execute_batch(
            "CREATE TABLE games (game_id INTEGER PRIMARY KEY, event TEXT NOT NULL UNIQUE, source TEXT NOT NULL, started_at TEXT, \
               black_name TEXT NOT NULL, white_name TEXT NOT NULL, result INTEGER, end_reason TEXT NOT NULL, ply_count INTEGER NOT NULL, \
               initial_sfen TEXT, moves BLOB NOT NULL);
             CREATE TABLE position_games (position_key INTEGER NOT NULL, sort_key INTEGER NOT NULL, game_id INTEGER NOT NULL, \
               ply INTEGER NOT NULL, next_move INTEGER NOT NULL, PRIMARY KEY (position_key, sort_key, game_id, ply)) WITHOUT ROWID;
             CREATE TABLE position_stats (position_key INTEGER NOT NULL, next_move INTEGER NOT NULL, game_count INTEGER NOT NULL, \
               black_wins INTEGER NOT NULL, white_wins INTEGER NOT NULL, draws INTEGER NOT NULL, PRIMARY KEY (position_key, next_move)) WITHOUT ROWID;
             PRAGMA journal_mode=WAL;",
        )
        .unwrap();
        let start = position_key("lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b -");
        let single = position_key("9/9/9/9/4k4/9/9/9/4K4 b -");
        // 7g7f = from 6*9+6=60, to 6*9+5=59 → 59 | 60<<7
        let m76 = 59 | (60 << 7);
        let m26 = (9 + 5) | ((9 + 6) << 7);
        for (id, t, res) in [(1, "2026-01-02 03:04:05", Some(1)), (2, "2026-01-03 00:00:00", Some(2)), (3, "2025-12-31 23:59:00", None)] {
            c.execute(
                "INSERT INTO games VALUES (?, ?, 'floodgate', ?, 'b', 'w', ?, 'toryo', 2, NULL, ?)",
                params![id, format!("wdoor+floodgate-300-10F+b+w+{id}"), t, res, [59u8, 30, 0, 0].to_vec()],
            )
            .unwrap();
        }
        for (gid, sk, mv) in [(1, 100, m76), (2, 200, m76), (3, 50, m26), (2, 200, 0)] {
            let ply = if mv == 0 { 2 } else { 0 };
            c.execute("INSERT INTO position_games VALUES (?, ?, ?, ?, ?)", params![start, sk, gid, ply, mv]).unwrap();
        }
        c.execute("INSERT INTO position_stats VALUES (?, ?, 2, 1, 1, 0)", params![start, m76]).unwrap();
        c.execute("INSERT INTO position_stats VALUES (?, ?, 1, 0, 0, 0)", params![start, m26]).unwrap();
        c.execute("INSERT INTO position_games VALUES (?, 300, 1, 5, ?)", params![single, m26]).unwrap();
        path
    }

    #[test]
    fn key_matches_kc2() {
        // KC2 kifudb.board.position_key_from_sfen で求めた値
        assert_eq!(position_key("lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b -"), KC2_START_KEY);
        assert_eq!(sfen_main("sfen lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b - 1"), "lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b -");
        assert_eq!(sfen_main("startpos"), "lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b -");
    }
    const KC2_START_KEY: i64 = include!("../tests/kc2_start_key.txt");

    #[test]
    fn candidates_and_pages() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Db::open(&fixture(dir.path())).unwrap();
        let start = "lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b - 1";
        let c = db.candidates(start).unwrap();
        assert_eq!(c.iter().map(|x| (x.mv, x.count)).collect::<Vec<_>>(), vec![(59 | (60 << 7), 2), ((9 + 5) | ((9 + 6) << 7), 1)]);
        // 集計行の無い局面はその場で数える (結果なしは勝敗に入れない)
        let s = db.candidates("9/9/9/9/4k4/9/9/9/4K4 b -").unwrap();
        assert_eq!(s, vec![Candidate { mv: (9 + 5) | ((9 + 6) << 7), count: 1, black_wins: 1, white_wins: 0, draws: 0 }]);

        let p = db.precedents(start, true, None, 2, None, FILTER_BUDGET, &|| false).unwrap();
        assert_eq!(p.rows.iter().map(|r| (r.game_id, r.ply)).collect::<Vec<_>>(), vec![(2, 2), (2, 0)]);
        assert_eq!(p.total, Some(3));
        assert_eq!(p.next, Some(last_key(&p)));
        assert_eq!((p.oldest.as_deref(), p.newest.as_deref()), (Some("2025-12-31"), Some("2026-01-03")));
        let p2 = db.precedents(start, true, p.next, 2, None, FILTER_BUDGET, &|| false).unwrap();
        assert_eq!(p2.rows.iter().map(|r| r.game_id).collect::<Vec<_>>(), vec![1, 3]);
        assert_eq!(p2.total, None);
        let old = db.precedents(start, false, None, 10, None, FILTER_BUDGET, &|| false).unwrap();
        assert_eq!(old.rows.iter().map(|r| (r.game_id, r.ply)).collect::<Vec<_>>(), vec![(3, 0), (1, 0), (2, 0), (2, 2)]);
        assert_eq!(old.rows[2].result, Some(2));
        assert_eq!(old.rows[0].result, None);
        assert_eq!(old.next, None);

        let g = db.game(1).unwrap().unwrap();
        assert_eq!((g.initial_sfen, g.moves), (None, vec![59 | (30 << 8), 0]));
        assert!(db.game(99).unwrap().is_none());
    }

    fn last_key(p: &PrecedentPage) -> (i64, i64, i64) {
        let r = p.rows.last().unwrap();
        (r.sort_key, r.game_id, r.ply)
    }

    const HIRATE: &str = "lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b -";

    /// 初期局面を通った対局 (先手, 後手)。sort_key は game_id と同じ
    fn named_fixture(dir: &Path, names: &[(&str, &str)]) -> std::path::PathBuf {
        let path = fixture(dir);
        let c = Connection::open(&path).unwrap();
        c.execute_batch("DELETE FROM games; DELETE FROM position_games; DELETE FROM position_stats;").unwrap();
        let start = position_key(HIRATE);
        for (i, (b, w)) in names.iter().enumerate() {
            let id = i as i64 + 1;
            c.execute(
                "INSERT INTO games VALUES (?, ?, 'floodgate', '2026-01-01 10:00:00', ?, ?, 1, 'toryo', 2, NULL, ?)",
                params![id, format!("e{id}"), b, w, vec![0u8, 0]],
            )
            .unwrap();
            c.execute("INSERT INTO position_games VALUES (?, ?, ?, 0, 1)", params![start, id, id]).unwrap();
        }
        path
    }

    fn names_of(db: &mut Db, q: &str) -> Vec<(String, String)> {
        let q = NameQuery::parse(q).unwrap();
        let p = db.precedents(HIRATE, false, None, 100, Some(&q), FILTER_BUDGET, &|| false).unwrap();
        assert_eq!((p.total, p.truncated, p.next), (None, false, None));
        p.rows.into_iter().map(|r| (r.black, r.white)).collect()
    }

    /// KC2 tests/test_name_query.py と同じ例で、同じものが当たる
    #[test]
    fn name_query_matches_kc2() {
        let games = [("Frieren_v1", "Sora_Ginko_x"), ("Sora_Ginko", "Frieren"), ("other", "Frieren"), ("SoraXGinko", "abc")];
        let dir = tempfile::tempdir().unwrap();
        let mut db = Db::open(&named_fixture(dir.path(), &games)).unwrap();
        let pick = |idx: &[usize]| idx.iter().map(|&i| (games[i].0.to_string(), games[i].1.to_string())).collect::<Vec<_>>();
        assert_eq!(names_of(&mut db, "Frieren"), pick(&[0, 1, 2]));
        assert_eq!(names_of(&mut db, "b:Frieren"), pick(&[0]));
        assert_eq!(names_of(&mut db, "w:Frieren"), pick(&[1, 2]));
        assert_eq!(names_of(&mut db, "b:Frieren w:Sora_Ginko"), pick(&[0]));
        assert_eq!(names_of(&mut db, "b:Frieren OR w:Frieren"), pick(&[0, 1, 2]));
        assert_eq!(names_of(&mut db, "b:Frieren|w:Frieren"), pick(&[0, 1, 2]));
        assert_eq!(names_of(&mut db, "Frieren -b:Frieren"), pick(&[1, 2]));
        assert_eq!(names_of(&mut db, "B:frieren"), pick(&[0]));
        // _ はワイルドカードにしない
        assert_eq!(names_of(&mut db, "Sora_Ginko"), pick(&[0, 1]));
        assert_eq!(names_of(&mut db, "w:Sora_Ginko"), pick(&[0]));
        // かつ が強い: (b:Sora かつ abc) または other
        assert_eq!(names_of(&mut db, "b:Sora abc OR other"), pick(&[2, 3]));
        assert_eq!(names_of(&mut db, "-Frieren"), pick(&[3]));
        // 空の OR は捨てる。語が無ければ絞り込まない
        assert_eq!(names_of(&mut db, "OR other OR"), pick(&[2]));
        assert!(NameQuery::parse("  OR | ").is_none());
        // b: だけ・- だけはただの文字列
        let q = NameQuery::parse("b:").unwrap();
        assert!(q.matches("xb:y", "") && q.matches("", "b:") && !q.matches("b", "w"));
        assert!(NameQuery::parse("-").unwrap().matches("a-b", ""));
        // 英字以外は大文字・小文字をそのまま比べる (SQLite の LIKE と同じ)
        assert!(NameQuery::parse("ÄBC").unwrap().matches("xÄbc", "") && !NameQuery::parse("äbc").unwrap().matches("Äbc", ""));
        assert!(NameQuery::parse("w:先手").unwrap().matches("", "あ先手い"));
    }

    #[test]
    fn filtered_scan_pages_stops_and_cancels() {
        // 600 局のうち当たるのは 2 局 (3 局目と 599 局目)
        let mut games = vec![("x", "y"); 600];
        games[2] = ("Frieren", "y");
        games[598] = ("y", "frieren2");
        let dir = tempfile::tempdir().unwrap();
        let mut db = Db::open(&named_fixture(dir.path(), &games)).unwrap();
        let q = NameQuery::parse("Frieren").unwrap();
        // 1 件ずつ: 続きは当たった行から
        let p = db.precedents(HIRATE, false, None, 1, Some(&q), FILTER_BUDGET, &|| false).unwrap();
        assert_eq!(p.rows.iter().map(|r| r.game_id).collect::<Vec<_>>(), vec![3]);
        assert_eq!((p.next, p.truncated), (Some((3, 3, 0)), false));
        assert!(p.oldest.is_some());
        let p2 = db.precedents(HIRATE, false, p.next, 1, Some(&q), FILTER_BUDGET, &|| false).unwrap();
        assert_eq!(p2.rows.iter().map(|r| r.game_id).collect::<Vec<_>>(), vec![599]);
        // 打ち切り: 当たりが無くても、見たところまで進む
        let t = db.precedents(HIRATE, false, Some((3, 3, 0)), 100, Some(&q), Duration::ZERO, &|| false).unwrap();
        assert!(t.truncated && t.rows.is_empty());
        let (sk, ..) = t.next.unwrap();
        assert!(sk > 3 && sk < 599);
        let rest = db.precedents(HIRATE, false, t.next, 100, Some(&q), FILTER_BUDGET, &|| false).unwrap();
        assert_eq!(rest.rows.iter().map(|r| r.game_id).collect::<Vec<_>>(), vec![599]);
        assert_eq!((rest.next, rest.truncated, rest.oldest), (None, false, None));
        // 新しい順も同じ
        let n = db.precedents(HIRATE, true, None, 100, Some(&q), FILTER_BUDGET, &|| false).unwrap();
        assert_eq!(n.rows.iter().map(|r| r.game_id).collect::<Vec<_>>(), vec![599, 3]);
        // 新しい要求が来たら取り消す
        assert!(db.precedents(HIRATE, false, None, 100, Some(&q), FILTER_BUDGET, &|| true).is_err());
    }

    #[test]
    fn rejects_other_files() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("x.db");
        Connection::open(&p).unwrap().execute_batch("CREATE TABLE t (a)").unwrap();
        assert!(Db::open(&p).is_err());
        assert!(Db::open(&dir.path().join("none.db")).is_err());
    }
}
