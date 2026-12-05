use serde_json::Value;
use std::{path::Path, process::Command};

/// Read one committed review from its owning editor profile, including when
/// the editor is closed. Neither binary needs to enumerate unrelated reviews.
pub fn read(storage: &Path, id: &str) -> Result<Value, String> {
    let output = Command::new("sqlite3")
        .args(["-readonly", "-batch", "-bail", "-cmd", ".timeout 5000"])
        .arg(storage.join("reviews.sqlite3"))
        .arg(format!(
            "SELECT body FROM reviews WHERE id='{}';",
            id.replace('\'', "''")
        ))
        .output()
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().into());
    }
    if output.stdout.is_empty() {
        return Err("Review missing from its editor profile".into());
    }
    serde_json::from_slice(&output.stdout).map_err(|e| e.to_string())
}
