mod agent;
mod draft;
mod git;
mod host;
mod review_record;
mod store;

use serde_json::{json, Value};
use std::{
    env, fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{SystemTime, UNIX_EPOCH},
};
type R<T> = Result<T, String>;

fn field<'a>(p: &'a Value, key: &str) -> R<&'a str> {
    p[key].as_str().ok_or_else(|| format!("Missing {key}"))
}
fn string(bytes: Vec<u8>) -> R<String> {
    String::from_utf8(bytes).map_err(|_| "This operation requires UTF-8 text".into())
}
fn run(mut cmd: Command, input: &[u8]) -> R<Vec<u8>> {
    let name = cmd.get_program().to_string_lossy().into_owned();
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("{name}: {e}"))?;
    let mut stdin = child.stdin.take().unwrap();
    let (out, written) = std::thread::scope(|s| {
        let writer = s.spawn(move || stdin.write_all(input));
        (child.wait_with_output(), writer.join().unwrap())
    });
    let out = out.map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(format!(
            "{name}: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    written.map_err(|e| e.to_string())?;
    Ok(out.stdout)
}
fn unique() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    format!(
        "{:x}-{:x}-{:x}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos(),
        std::process::id(),
        SEQUENCE.fetch_add(1, Ordering::Relaxed)
    )
}
fn dispatch(m: &str, p: &Value, dir: &Path) -> R<Value> {
    match m {
        "review" => review_record::read(dir, field(p, "id")?),
        "reviews" | "save" => store::call(m, p, dir),
        "snapshot" | "blob" | "patch" | "apply" | "commit" | "localRepo" | "filePatch" => {
            git::call(m, p, dir)
        }
        "draft" => draft::call(p, dir),
        "agent" => agent::call(p, dir),
        "hostInfo"
        | "import"
        | "publish"
        | "githubDraftStart"
        | "githubDraft"
        | "githubDraftStatus"
        | "githubDraftProgress"
        | "companion" => host::call(m, p, dir),
        _ => Err("Unknown RPC method".into()),
    }
}
fn main() {
    let result = (|| -> R<Value> {
        let dir = PathBuf::from(env::args_os().nth(1).ok_or("Missing storage directory")?);
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let mut buf = String::new();
        std::io::stdin()
            .read_to_string(&mut buf)
            .map_err(|e| e.to_string())?;
        let req: Value = serde_json::from_str(&buf).map_err(|e| e.to_string())?;
        if req["jsonrpc"] != "2.0" || req["version"] != 1 {
            return Err("Incompatible protocol".into());
        }
        let response = match dispatch(field(&req, "method")?, &req["params"], &dir) {
            Ok(v) => json!({"result":v}),
            Err(msg) => json!({"error":{"code":-32000,"message":msg}}),
        };
        let mut response = response;
        response["id"] = req["id"].clone();
        response["jsonrpc"] = json!("2.0");
        Ok(response)
    })();
    println!(
        "{}",
        result.unwrap_or_else(
            |e| json!({"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":e}})
        )
    );
}
