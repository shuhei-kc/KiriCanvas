//! エンジンのプロセス。
//!
//! - 作業フォルダ (cwd) はエンジンのあるフォルダ (評価関数を相対パスで読むエンジンが多い)
//! - Windows の .bat / .cmd は `cmd.exe /c` で起動する。Mac / Linux の .sh / .command はふつうの実行ファイルとして扱う
//! - 標準出力は 1 行ずつ。行末の `\r` を取る。UTF-8 で読めない所は置き換える (Shift_JIS は読まない)
//! - 標準エラーも読み続ける (読まないとパイプが詰まってエンジンが止まる)
//! - 強制終了は子プロセスごと (Unix はプロセスグループ、Windows は taskkill /T)

use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, ExitStatus, Stdio};
use std::sync::mpsc::Sender;
use std::time::{Duration, Instant};

/// 読み取りスレッドからの知らせ
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Raw {
    /// 標準出力の 1 行 (改行なし)
    Out(String),
    /// 標準エラーの 1 行
    Err(String),
    /// 標準出力が閉じた (エンジンが終わった)
    Eof,
    /// 標準エラーが閉じた (これより後に Err は来ない)
    ErrEof,
}

pub struct EngineProcess {
    child: Child,
    stdin: ChildStdin,
    pub pid: u32,
}

fn is_batch(path: &Path) -> bool {
    path.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("bat") || e.eq_ignore_ascii_case("cmd"))
}

/// 起動のしかた (テストできるように分ける): (プログラム, 引数, 作業フォルダ)
pub fn launch_plan(path: &Path, windows: bool) -> (PathBuf, Vec<String>, Option<PathBuf>) {
    let cwd = path.parent().filter(|p| !p.as_os_str().is_empty()).map(Path::to_path_buf);
    if windows && is_batch(path) {
        (PathBuf::from("cmd.exe"), vec!["/c".into(), path.to_string_lossy().into_owned()], cwd)
    } else {
        (path.to_path_buf(), Vec::new(), cwd)
    }
}

fn read_lines<R: Read>(reader: R, mut each: impl FnMut(String)) {
    let mut r = BufReader::new(reader);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        match r.read_until(b'\n', &mut buf) {
            Ok(0) | Err(_) => return,
            Ok(_) => {
                while matches!(buf.last(), Some(b'\n' | b'\r')) {
                    buf.pop();
                }
                each(String::from_utf8_lossy(&buf).into_owned());
            }
        }
    }
}

impl EngineProcess {
    /// 起動し、標準出力・標準エラーを読むスレッドを立てる。読んだ行は `wrap(Raw)` にして `tx` へ送る
    pub fn spawn<M: Send + 'static>(path: &Path, env: &[(String, String)], tx: Sender<M>, wrap: impl Fn(Raw) -> M + Send + Clone + 'static) -> Result<Self, String> {
        let (program, args, cwd) = launch_plan(path, cfg!(windows));
        let mut cmd = Command::new(&program);
        cmd.args(&args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        cmd.envs(env.iter().map(|(k, v)| (k, v)));
        if let Some(dir) = cwd {
            cmd.current_dir(dir);
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            // 自分のプロセスグループにする (強制終了を子プロセスごと行うため)
            cmd.process_group(0);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = cmd.spawn().map_err(|e| format!("エンジンを起動できませんでした ({}): {e}", path.display()))?;
        let stdin = child.stdin.take().ok_or("標準入力を開けませんでした")?;
        let stdout = child.stdout.take().ok_or("標準出力を開けませんでした")?;
        let stderr = child.stderr.take().ok_or("標準エラーを開けませんでした")?;
        let pid = child.id();
        {
            let tx = tx.clone();
            let wrap = wrap.clone();
            std::thread::Builder::new()
                .name(format!("usi-stdout-{pid}"))
                .spawn(move || {
                    read_lines(stdout, |line| {
                        let _ = tx.send(wrap(Raw::Out(line)));
                    });
                    let _ = tx.send(wrap(Raw::Eof));
                })
                .map_err(|e| e.to_string())?;
        }
        std::thread::Builder::new()
            .name(format!("usi-stderr-{pid}"))
            .spawn(move || {
                read_lines(stderr, |line| {
                    let _ = tx.send(wrap(Raw::Err(line)));
                });
                let _ = tx.send(wrap(Raw::ErrEof));
            })
            .map_err(|e| e.to_string())?;
        Ok(Self { child, stdin, pid })
    }

    /// 1 行送る (改行を付けて、すぐ流す)
    pub fn write_line(&mut self, line: &str) -> Result<(), String> {
        let fail = |e: std::io::Error| format!("エンジンに書き込めませんでした: {e}");
        self.stdin.write_all(line.as_bytes()).map_err(fail)?;
        self.stdin.write_all(b"\n").map_err(fail)?;
        self.stdin.flush().map_err(fail)
    }

    pub fn try_wait(&mut self) -> Option<ExitStatus> {
        self.child.try_wait().ok().flatten()
    }

    /// 終わるのを待つ (最大 timeout)
    pub fn wait_timeout(&mut self, timeout: Duration) -> Option<ExitStatus> {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(s) = self.try_wait() {
                return Some(s);
            }
            if Instant::now() >= deadline {
                return None;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// 子プロセスごと強制終了する (ラッパーが起動した ssh などを残さない)
    pub fn kill_tree(&mut self) {
        #[cfg(unix)]
        {
            // 自分のプロセスグループ (process_group(0) で pid = pgid)
            unsafe {
                libc::kill(-(self.pid as i32), libc::SIGKILL);
            }
        }
        #[cfg(windows)]
        {
            let _ = Command::new("taskkill").args(["/PID", &self.pid.to_string(), "/T", "/F"]).stdout(Stdio::null()).stderr(Stdio::null()).status();
        }
        let _ = self.child.kill();
        let _ = self.wait_timeout(Duration::from_secs(2));
    }
}

impl Drop for EngineProcess {
    fn drop(&mut self) {
        if self.try_wait().is_none() {
            self.kill_tree();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batch_files_go_through_cmd_on_windows() {
        let (p, a, cwd) = launch_plan(Path::new("C:\\engines\\yane\\run.bat"), true);
        assert_eq!(p, PathBuf::from("cmd.exe"));
        assert_eq!(a, vec!["/c", "C:\\engines\\yane\\run.bat"]);
        // Windows のパスの親は Windows でしか取れない (Unix では \ が区切りではない)
        assert_eq!(cwd.is_some(), cfg!(windows));
        let (p, a, cwd) = launch_plan(Path::new("/engines/yane/YaneuraOu"), false);
        assert_eq!(p, PathBuf::from("/engines/yane/YaneuraOu"));
        assert!(a.is_empty());
        assert_eq!(cwd, Some(PathBuf::from("/engines/yane")));
        // .sh / .command はふつうの実行ファイルとして扱う
        let (p, a, _) = launch_plan(Path::new("/engines/run.command"), false);
        assert_eq!(p, PathBuf::from("/engines/run.command"));
        assert!(a.is_empty());
        // Windows でも .exe はそのまま
        let (p, _, _) = launch_plan(Path::new("C:\\e\\a.exe"), true);
        assert_eq!(p, PathBuf::from("C:\\e\\a.exe"));
    }

    #[test]
    fn strips_cr_and_reads_lossy() {
        let data: &[u8] = b"usiok\r\nid name \xff\xfeX\nlast";
        let mut out = Vec::new();
        read_lines(data, |l| out.push(l));
        assert_eq!(out, vec!["usiok", "id name \u{fffd}\u{fffd}X", "last"]);
    }
}
