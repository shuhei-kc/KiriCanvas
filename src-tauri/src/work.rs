//! 作業フォルダ。画面から受け取るのは作業フォルダの中の相対パスだけで、外には出られない。
//!
//! - 定跡 (.sbk) の一覧: 下のフォルダも見る (隠しフォルダと settings/ は見ない)
//! - 設定: settings/kiricanvas.json (無ければ既定値。中身は画面側で読む)
//! - 書き出し: 書き出し先のフォルダに .db / .ybb を書く

use std::path::{Component, Path, PathBuf};

/// 覚えている作業フォルダ (アプリの設定フォルダの work-folders.json)
#[derive(serde::Serialize, serde::Deserialize, Default, Debug, Clone, PartialEq)]
pub struct Folders {
    /// いまの作業フォルダ (外したら None)
    #[serde(default)]
    pub current: Option<String>,
    /// 前に選んだフォルダ (新しい順)
    #[serde(default)]
    pub recent: Vec<String>,
}

#[derive(serde::Serialize, Debug, PartialEq)]
pub struct Recent {
    pub path: String,
    pub name: String,
}

#[derive(serde::Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FoldersView {
    pub current: Option<String>,
    pub name: Option<String>,
    /// いまの作業フォルダが見つからない (外付けのディスクを外したなど)。覚えたままにしておく
    pub missing: bool,
    pub recent: Vec<Recent>,
}

const RECENT_MAX: usize = 8;
pub const SETTINGS_DIR: &str = "settings";
pub const SETTINGS_FILE: &str = "kiricanvas.json";
/// 定跡を探す深さ (作業フォルダの直下が 1)
const LIST_DEPTH: usize = 4;
const LIST_MAX: usize = 5000;

fn name_of(path: &str) -> String {
    Path::new(path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| path.to_string())
}

pub fn view_of(f: &Folders) -> FoldersView {
    FoldersView {
        current: f.current.clone(),
        name: f.current.as_deref().map(name_of),
        missing: f.current.as_deref().is_some_and(|p| !Path::new(p).is_dir()),
        recent: f.recent.iter().map(|p| Recent { path: p.clone(), name: name_of(p) }).collect(),
    }
}

/// いまの作業フォルダにして、前に選んだものの先頭に置く
pub fn remember(f: &mut Folders, path: &str) {
    f.current = Some(path.to_string());
    f.recent.retain(|p| p != path);
    f.recent.insert(0, path.to_string());
    f.recent.truncate(RECENT_MAX);
}

/// 作業フォルダの中の相対パス ("書き出し" / "相掛かり/a.sbk") を本当のパスに。外へ出るものは断る
pub fn resolve_in(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let mut out = root.to_path_buf();
    for c in Path::new(rel).components() {
        match c {
            Component::Normal(n) => out.push(n),
            Component::CurDir => {}
            _ => return Err("作業フォルダの外は扱えません".into()),
        }
    }
    Ok(out)
}

pub fn settings_path(root: &Path) -> PathBuf {
    root.join(SETTINGS_DIR).join(SETTINGS_FILE)
}

#[derive(serde::Serialize, Debug, PartialEq)]
pub struct BookEntry {
    /// 作業フォルダからの相対パス ("/" 区切り)
    pub rel: String,
    /// 本当のパス (開いているタブと突き合わせる)
    pub path: String,
    pub size: u64,
}

fn hidden(name: &str) -> bool {
    name.starts_with('.')
}

/// 作業フォルダの中の定跡 (.sbk)。相対パスの順
pub fn list_books(root: &Path) -> Result<Vec<BookEntry>, String> {
    let mut out = Vec::new();
    let mut stack: Vec<(PathBuf, String, usize)> = vec![(root.to_path_buf(), String::new(), 1)];
    while let Some((dir, prefix, depth)) = stack.pop() {
        let entries = match std::fs::read_dir(&dir) {
            Ok(e) => e,
            // 作業フォルダそのものが読めないときだけ失敗にする (下のフォルダは飛ばす)
            Err(e) if depth == 1 => return Err(format!("作業フォルダを読めませんでした: {e}")),
            Err(_) => continue,
        };
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if hidden(&name) {
                continue;
            }
            let rel = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
            let Ok(kind) = e.file_type() else { continue };
            // シンボリックリンクは辿る (定跡を別の場所に置いて載せる使い方のため)
            let meta = if kind.is_symlink() { std::fs::metadata(e.path()).ok() } else { e.metadata().ok() };
            let Some(meta) = meta else { continue };
            if meta.is_dir() {
                if depth < LIST_DEPTH && !(depth == 1 && name == SETTINGS_DIR) {
                    stack.push((e.path(), rel, depth + 1));
                }
            } else if meta.is_file() && Path::new(&name).extension().and_then(|x| x.to_str()).is_some_and(|x| x.eq_ignore_ascii_case("sbk")) {
                out.push(BookEntry { rel, path: e.path().to_string_lossy().into_owned(), size: meta.len() });
                if out.len() >= LIST_MAX {
                    break;
                }
            }
        }
    }
    out.sort_by(|a, b| a.rel.cmp(&b.rel));
    Ok(out)
}

/// フォルダの中のファイルの名前 (フォルダが無ければ空)
pub fn file_names(dir: &Path) -> Result<Vec<String>, String> {
    match std::fs::read_dir(dir) {
        Ok(entries) => {
            let mut names: Vec<String> = entries.flatten().filter(|e| e.path().is_file()).map(|e| e.file_name().to_string_lossy().into_owned()).collect();
            names.sort();
            Ok(names)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(format!("書き出し先を読めませんでした: {e}")),
    }
}

/// 書き出すファイルのパス。名前はフォルダを含まない .db / .ybb だけ
pub fn export_target(dir: &Path, name: &str) -> Result<PathBuf, String> {
    let ext = Path::new(name).extension().and_then(|x| x.to_str()).map(|x| x.to_ascii_lowercase());
    if name.contains(['/', '\\']) || hidden(name) || !matches!(ext.as_deref(), Some("db" | "ybb")) {
        return Err(format!("書き出せない名前です: {name}"));
    }
    Ok(dir.join(name))
}

/// 一時ファイルに書いてから置き換える (途中で失敗しても元のファイルを壊さない)
pub fn write_atomic(path: &Path, data: &[u8]) -> Result<(), String> {
    let mut tmp_name = path.file_name().ok_or("保存先がありません")?.to_os_string();
    tmp_name.push(".kiricanvas-tmp");
    let tmp = path.with_file_name(tmp_name);
    std::fs::write(&tmp, data).map_err(|e| format!("保存できませんでした: {e}"))?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("保存できませんでした: {e}")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stays_inside_the_folder() {
        let root = Path::new("/work");
        assert_eq!(resolve_in(root, "書き出し").unwrap(), PathBuf::from("/work/書き出し"));
        assert_eq!(resolve_in(root, "相掛かり/a.sbk").unwrap(), PathBuf::from("/work/相掛かり/a.sbk"));
        assert_eq!(resolve_in(root, "./a.sbk").unwrap(), PathBuf::from("/work/a.sbk"));
        assert_eq!(resolve_in(root, "").unwrap(), PathBuf::from("/work"));
        assert!(resolve_in(root, "../a.sbk").is_err());
        assert!(resolve_in(root, "a/../../b").is_err());
        assert!(resolve_in(root, "/etc/passwd").is_err());
    }

    #[test]
    fn remembers_recent_folders() {
        let mut f = Folders::default();
        remember(&mut f, "/a");
        remember(&mut f, "/b");
        remember(&mut f, "/a");
        assert_eq!(f.current.as_deref(), Some("/a"));
        assert_eq!(f.recent, vec!["/a", "/b"]);
        for i in 0..20 {
            remember(&mut f, &format!("/x{i}"));
        }
        assert_eq!(f.recent.len(), RECENT_MAX);
        assert_eq!(f.recent[0], "/x19");
        // 覚えたものは読み直せる
        let back: Folders = serde_json::from_str(&serde_json::to_string(&f).unwrap()).unwrap();
        assert_eq!(back, f);
        let empty: Folders = serde_json::from_str("{}").unwrap();
        assert_eq!(empty, Folders::default());
    }

    #[test]
    fn missing_folder_is_kept() {
        let f = Folders { current: Some("/no/such/folder".into()), recent: vec!["/no/such/folder".into()] };
        let v = view_of(&f);
        assert!(v.missing);
        assert_eq!(v.name.as_deref(), Some("folder"));
    }

    #[test]
    fn lists_books_in_subfolders() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::write(root.join("100_b_角換わり.sbk"), b"x").unwrap();
        std::fs::write(root.join("memo.txt"), b"x").unwrap();
        std::fs::create_dir_all(root.join("相掛かり")).unwrap();
        std::fs::write(root.join("相掛かり/200_w_相掛かり.SBK"), b"xy").unwrap();
        std::fs::create_dir_all(root.join("settings")).unwrap();
        std::fs::write(root.join("settings/old.sbk"), b"x").unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join(".git/a.sbk"), b"x").unwrap();
        std::fs::write(root.join(".hidden.sbk"), b"x").unwrap();
        let books = list_books(root).unwrap();
        let rels: Vec<&str> = books.iter().map(|b| b.rel.as_str()).collect();
        assert_eq!(rels, vec!["100_b_角換わり.sbk", "相掛かり/200_w_相掛かり.SBK"]);
        assert_eq!(books[1].size, 2);
        assert!(list_books(&root.join("none")).is_err());
    }

    #[test]
    fn export_names_are_plain_db_or_ybb() {
        let d = Path::new("/work/書き出し");
        assert_eq!(export_target(d, "100_b_角換わり.db").unwrap(), d.join("100_b_角換わり.db"));
        assert!(export_target(d, "a.YBB").is_ok());
        assert!(export_target(d, "a.sbk").is_err());
        assert!(export_target(d, "../a.db").is_err());
        assert!(export_target(d, "x/a.db").is_err());
        assert!(export_target(d, "x\\a.db").is_err());
        assert!(export_target(d, ".db").is_err());
    }

    #[test]
    fn writes_atomically_and_lists_names() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.db");
        write_atomic(&p, b"one").unwrap();
        write_atomic(&p, b"two").unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), b"two");
        // .sbk と .db を同じ名前で書いても一時ファイルがぶつからない
        write_atomic(&dir.path().join("a.sbk"), b"three").unwrap();
        assert_eq!(file_names(dir.path()).unwrap(), vec!["a.db", "a.sbk"]);
        assert_eq!(file_names(&dir.path().join("none")).unwrap(), Vec::<String>::new());
    }
}
