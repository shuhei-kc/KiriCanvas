//! エンジンが出す行の読み取り。
//!
//! - 読めない項目は飛ばし、数として読めない値はその項目だけ捨てる (行ごと捨てない)
//! - `pv` と `string` は行の終わりまで
//! - `score cp 0` は「値が無い」ではなく 0 (ShogiHome の取りこぼしを真似しない)

use serde::Serialize;

/// 評価値。**探索している局面の手番側から見た値** のまま (先手から見た値に直すのは画面側)
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Score {
    Cp { value: i32 },
    /// 詰みまでの手数 (手番側が詰ますなら正)。手数が分からない `+` / `-` は `plies: None` と `win`
    Mate { plies: Option<i32>, win: bool },
}

/// `lowerbound` / `upperbound`: その値以上 / 以下としか分かっていない途中の値 (記録しない)
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Bound {
    Lower,
    Upper,
}

/// `info` 1 行の中身 (無い項目は None)
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub depth: Option<u32>,
    pub seldepth: Option<u32>,
    pub time: Option<u64>,
    pub nodes: Option<u64>,
    pub nps: Option<u64>,
    pub hashfull: Option<u32>,
    pub multipv: Option<u32>,
    pub score: Option<Score>,
    pub bound: Option<Bound>,
    pub currmove: Option<String>,
    /// 読み筋 (USI のまま。指せるかは画面側で確かめる)
    pub pv: Option<Vec<String>>,
    pub string: Option<String>,
}

impl Info {
    /// 読み筋の行か (pv がある)。無い行は nodes・nps などの状態だけを更新する
    pub fn has_pv(&self) -> bool {
        self.pv.as_ref().is_some_and(|p| !p.is_empty())
    }
}

fn parse_mate(s: &str) -> Option<Score> {
    match s {
        "+" | "+0" => Some(Score::Mate { plies: None, win: true }),
        "-" | "-0" => Some(Score::Mate { plies: None, win: false }),
        _ => {
            let n: i32 = s.parse().ok()?;
            // 0 は ShogiHome と同じく「勝ち」として読む (手番側が詰ました)
            Some(Score::Mate { plies: Some(n.abs()), win: n >= 0 })
        }
    }
}

/// `info ...` の行を読む。先頭の `info` は付いていても付いていなくてもよい
pub fn parse_info(line: &str) -> Info {
    let mut info = Info::default();
    let mut it = line.split_whitespace().peekable();
    if it.peek() == Some(&"info") {
        it.next();
    }
    while let Some(key) = it.next() {
        match key {
            "depth" => info.depth = it.next().and_then(|v| v.parse().ok()),
            "seldepth" => info.seldepth = it.next().and_then(|v| v.parse().ok()),
            "time" => info.time = it.next().and_then(|v| v.parse().ok()),
            "nodes" => info.nodes = it.next().and_then(|v| v.parse().ok()),
            "nps" => info.nps = it.next().and_then(|v| v.parse().ok()),
            "hashfull" => info.hashfull = it.next().and_then(|v| v.parse().ok()),
            "multipv" => info.multipv = it.next().and_then(|v| v.parse().ok()),
            "currmove" => info.currmove = it.next().map(str::to_string),
            "score" => match it.next() {
                Some("cp") => info.score = it.next().and_then(|v| v.parse().ok()).map(|value| Score::Cp { value }),
                Some("mate") => info.score = it.next().and_then(parse_mate),
                _ => {}
            },
            "lowerbound" => info.bound = Some(Bound::Lower),
            "upperbound" => info.bound = Some(Bound::Upper),
            "pv" => {
                info.pv = Some(it.by_ref().map(str::to_string).collect());
                break;
            }
            "string" => {
                info.string = Some(it.by_ref().collect::<Vec<_>>().join(" "));
                break;
            }
            // 知らない項目 (値を 1 つ取るものが多いが、取らないものもある)。値らしいものは次の鍵で読み直す
            _ => {}
        }
    }
    info
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum UsiOptionType {
    Check,
    Spin,
    Combo,
    Button,
    String,
    Filename,
}

/// エンジンが申告した設定 (`option name ... type ...`)
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsiOption {
    /// 申告した綴りのまま (大文字・小文字の違いはエンジンによる)
    pub name: String,
    #[serde(rename = "type")]
    pub kind: UsiOptionType,
    pub default: Option<String>,
    pub min: Option<i64>,
    pub max: Option<i64>,
    /// combo の選択肢
    pub vars: Vec<String>,
}

/// `option name <名前> type <型> [default <値>] [min <n>] [max <n>] [var <v>]...`。
/// 名前は `name` と `type` の間 (仕様では空白を含まないが、含むエンジンにも耐える)
pub fn parse_option(line: &str) -> Option<UsiOption> {
    let rest = line.strip_prefix("option")?.trim_start();
    let rest = rest.strip_prefix("name")?.trim_start();
    let type_at = rest.find(" type ")?;
    let name = rest[..type_at].trim().to_string();
    if name.is_empty() {
        return None;
    }
    let mut it = rest[type_at + " type ".len()..].split_whitespace();
    let kind = match it.next()? {
        "check" => UsiOptionType::Check,
        "spin" => UsiOptionType::Spin,
        "combo" => UsiOptionType::Combo,
        "button" => UsiOptionType::Button,
        "string" => UsiOptionType::String,
        "filename" => UsiOptionType::Filename,
        _ => return None,
    };
    let mut opt = UsiOption { name, kind, default: None, min: None, max: None, vars: Vec::new() };
    // default の値は空白を含みうる (string 型)。次の鍵 (min/max/var) が来るまでをつなぐ
    let mut default_words: Vec<&str> = Vec::new();
    let mut in_default = false;
    while let Some(w) = it.next() {
        match w {
            "default" => {
                in_default = true;
                default_words.clear();
            }
            "min" => {
                in_default = false;
                opt.min = it.next().and_then(|v| v.parse().ok());
            }
            "max" => {
                in_default = false;
                opt.max = it.next().and_then(|v| v.parse().ok());
            }
            "var" => {
                in_default = false;
                if let Some(v) = it.next() {
                    opt.vars.push(v.to_string());
                }
            }
            _ if in_default => default_words.push(w),
            _ => {}
        }
    }
    if matches!(opt.kind, UsiOptionType::Button) {
        opt.default = None;
    } else if !default_words.is_empty() || line.contains(" default") {
        let d = default_words.join(" ");
        // 空の文字列は <empty> と書かれる
        opt.default = Some(if d == "<empty>" { String::new() } else { d });
    }
    Some(opt)
}

/// `setoption` の行を組み立てる。空の文字列は `<empty>`、ボタンは値なし
pub fn setoption_line(name: &str, value: Option<&str>) -> String {
    match value {
        None => format!("setoption name {name}"),
        Some("") => format!("setoption name {name} value <empty>"),
        Some(v) => format!("setoption name {name} value {v}"),
    }
}

/// `bestmove <手> [ponder <手>]`。`resign` / `win` もそのまま返す
pub fn parse_bestmove(line: &str) -> Option<String> {
    let mut it = line.split_whitespace();
    if it.next()? != "bestmove" {
        return None;
    }
    it.next().map(str::to_string)
}

/// `id name <名前>` / `id author <作者>`
pub fn parse_id(line: &str) -> Option<(&'static str, String)> {
    let rest = line.strip_prefix("id ")?.trim_start();
    if let Some(v) = rest.strip_prefix("name ") {
        return Some(("name", v.trim().to_string()));
    }
    if let Some(v) = rest.strip_prefix("author ") {
        return Some(("author", v.trim().to_string()));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_full_info_line() {
        let i = parse_info("info depth 12 seldepth 20 multipv 2 score cp -35 lowerbound time 1234 nodes 5000000 nps 4000000 hashfull 120 pv 7g7f 3c3d 2g2f");
        assert_eq!(i.depth, Some(12));
        assert_eq!(i.seldepth, Some(20));
        assert_eq!(i.multipv, Some(2));
        assert_eq!(i.score, Some(Score::Cp { value: -35 }));
        assert_eq!(i.bound, Some(Bound::Lower));
        assert_eq!(i.time, Some(1234));
        assert_eq!(i.nodes, Some(5_000_000));
        assert_eq!(i.nps, Some(4_000_000));
        assert_eq!(i.hashfull, Some(120));
        assert_eq!(i.pv.as_deref(), Some(&["7g7f".to_string(), "3c3d".into(), "2g2f".into()][..]));
        assert!(i.has_pv());
    }

    #[test]
    fn score_cp_zero_is_a_value() {
        assert_eq!(parse_info("info depth 1 score cp 0 pv 7g7f").score, Some(Score::Cp { value: 0 }));
    }

    #[test]
    fn reads_mate_scores() {
        assert_eq!(parse_info("info score mate 5").score, Some(Score::Mate { plies: Some(5), win: true }));
        assert_eq!(parse_info("info score mate -3").score, Some(Score::Mate { plies: Some(3), win: false }));
        assert_eq!(parse_info("info score mate +").score, Some(Score::Mate { plies: None, win: true }));
        assert_eq!(parse_info("info score mate -").score, Some(Score::Mate { plies: None, win: false }));
        assert_eq!(parse_info("info score mate 0").score, Some(Score::Mate { plies: Some(0), win: true }));
    }

    #[test]
    fn broken_values_drop_only_that_item() {
        let i = parse_info("info depth x nodes 12 score cp abc pv 2g2f");
        assert_eq!(i.depth, None);
        assert_eq!(i.nodes, Some(12));
        assert_eq!(i.score, None);
        assert_eq!(i.pv.as_deref().map(|p| p.len()), Some(1));
    }

    #[test]
    fn string_runs_to_the_end() {
        let i = parse_info("info string Error: eval file not found pv ignored");
        assert_eq!(i.string.as_deref(), Some("Error: eval file not found pv ignored"));
        assert!(i.pv.is_none());
        assert!(!parse_info("info nodes 100 nps 2000 hashfull 3").has_pv());
    }

    #[test]
    fn reads_options() {
        let o = parse_option("option name Threads type spin default 4 min 1 max 512").unwrap();
        assert_eq!(o.name, "Threads");
        assert_eq!(o.kind, UsiOptionType::Spin);
        assert_eq!(o.default.as_deref(), Some("4"));
        assert_eq!((o.min, o.max), (Some(1), Some(512)));
        let o = parse_option("option name Style type combo default Normal var Solid var Normal var Risky").unwrap();
        assert_eq!(o.vars, vec!["Solid", "Normal", "Risky"]);
        let o = parse_option("option name ClearHash type button").unwrap();
        assert_eq!(o.kind, UsiOptionType::Button);
        assert_eq!(o.default, None);
        let o = parse_option("option name EvalDir type string default <empty>").unwrap();
        assert_eq!(o.default.as_deref(), Some(""));
        let o = parse_option("option name Book File type filename default my book.db").unwrap();
        assert_eq!(o.name, "Book File");
        assert_eq!(o.default.as_deref(), Some("my book.db"));
        assert!(parse_option("option name X type unknown").is_none());
        assert!(parse_option("info depth 1").is_none());
    }

    #[test]
    fn builds_setoption() {
        assert_eq!(setoption_line("Threads", Some("8")), "setoption name Threads value 8");
        assert_eq!(setoption_line("EvalDir", Some("")), "setoption name EvalDir value <empty>");
        assert_eq!(setoption_line("ClearHash", None), "setoption name ClearHash");
    }

    #[test]
    fn reads_bestmove_and_id() {
        assert_eq!(parse_bestmove("bestmove 7g7f ponder 3c3d").as_deref(), Some("7g7f"));
        assert_eq!(parse_bestmove("bestmove resign").as_deref(), Some("resign"));
        assert_eq!(parse_bestmove("info depth 1"), None);
        assert_eq!(parse_id("id name YaneuraOu NNUE 7.6.3"), Some(("name", "YaneuraOu NNUE 7.6.3".to_string())));
        assert_eq!(parse_id("id author yaneurao"), Some(("author", "yaneurao".to_string())));
        assert_eq!(parse_id("idle"), None);
    }
}
