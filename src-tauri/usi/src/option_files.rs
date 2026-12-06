//! エンジンのフォルダにある設定ファイルを探す (登録の画面に注釈として出す)。
//!
//! やねうら王は作業フォルダの `engine_options.txt` (と評価関数のフォルダの `eval_options.txt`) に書かれた値で、
//! GUI が送った setoption を **上書き** する。画面で設定しても効かないことがあるので、見つけたら中身と一緒に知らせる。
//! 1 行 1 つ、`名前 値` (やねうら王の形)。`setoption name 名前 value 値` / `option name 名前 value 値` の形も読む。
//! `#` / `//` から始まる行と空行は飛ばす。

use std::path::Path;

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OptionEntry {
    pub name: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OptionFile {
    /// エンジンのフォルダからの相対パス ("engine_options.txt" / "eval/eval_options.txt")
    pub file: String,
    pub entries: Vec<OptionEntry>,
}

/// 探す場所 (エンジンのフォルダからの相対パス)
pub const CANDIDATES: [&str; 3] = ["engine_options.txt", "eval_options.txt", "eval/eval_options.txt"];

pub fn parse_option_lines(text: &str) -> Vec<OptionEntry> {
    let mut out = Vec::new();
    for raw in text.lines() {
        let line = raw.trim().trim_start_matches('\u{feff}');
        if line.is_empty() || line.starts_with('#') || line.starts_with("//") {
            continue;
        }
        let words: Vec<&str> = line.split_whitespace().collect();
        let entry = match words.as_slice() {
            ["setoption" | "option", "name", name, "value", value @ ..] => Some((name.to_string(), value.join(" "))),
            ["setoption" | "option", "name", name] => Some((name.to_string(), String::new())),
            [name, value @ ..] if !value.is_empty() => Some((name.to_string(), value.join(" "))),
            _ => None,
        };
        if let Some((name, value)) = entry {
            out.push(OptionEntry { name, value });
        }
    }
    out
}

/// エンジンの実行ファイルのフォルダ (と eval/) にある設定ファイル。無ければ空
pub fn find_option_files(engine_path: &Path) -> Vec<OptionFile> {
    let Some(dir) = engine_path.parent() else { return Vec::new() };
    CANDIDATES
        .iter()
        .filter_map(|rel| {
            let text = std::fs::read_to_string(dir.join(rel)).ok()?;
            Some(OptionFile { file: rel.to_string(), entries: parse_option_lines(&text) })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_yaneuraou_style_and_setoption_style() {
        let e = parse_option_lines("# comment\nThreads 4\nUSI_Hash 1024\n\nsetoption name EvalDir value eval nnue\noption name BookFile value user_book1.db\n// skip\nBroken\n");
        let v: Vec<(&str, &str)> = e.iter().map(|x| (x.name.as_str(), x.value.as_str())).collect();
        assert_eq!(v, vec![("Threads", "4"), ("USI_Hash", "1024"), ("EvalDir", "eval nnue"), ("BookFile", "user_book1.db")]);
    }

    #[test]
    fn finds_files_next_to_the_engine() {
        let dir = tempfile::tempdir().unwrap();
        let engine = dir.path().join("YaneuraOu");
        std::fs::write(&engine, b"").unwrap();
        assert!(find_option_files(&engine).is_empty());
        std::fs::write(dir.path().join("engine_options.txt"), "Threads 8\n").unwrap();
        std::fs::create_dir(dir.path().join("eval")).unwrap();
        std::fs::write(dir.path().join("eval/eval_options.txt"), "FV_SCALE 24\n").unwrap();
        let f = find_option_files(&engine);
        assert_eq!(f.len(), 2);
        assert_eq!(f[0].file, "engine_options.txt");
        assert_eq!(f[0].entries[0], OptionEntry { name: "Threads".into(), value: "8".into() });
        assert_eq!(f[1].file, "eval/eval_options.txt");
    }
}
