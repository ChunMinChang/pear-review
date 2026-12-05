use super::*;

fn literal(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}
pub fn check_version(dir: &Path, id: &str, expected: u64) -> R<()> {
    let mut cmd = Command::new("sqlite3");
    cmd.args(["-batch", "-bail", "-cmd", ".timeout 5000"])
        .arg(dir.join("reviews.sqlite3"))
        .arg(format!(
            "SELECT version FROM reviews WHERE id={};",
            literal(id)
        ));
    if string(run(cmd, &[])?)?.trim() != expected.to_string() {
        return Err("Review changed in another window. Reload the sidebar before retrying.".into());
    }
    Ok(())
}
pub fn call(method: &str, p: &Value, dir: &Path) -> R<Value> {
    let mut cmd = Command::new("sqlite3");
    cmd.args(["-batch", "-bail", "-cmd", ".timeout 5000"])
        .arg(dir.join("reviews.sqlite3"));
    let schema="CREATE TABLE IF NOT EXISTS reviews(id TEXT PRIMARY KEY, version INTEGER NOT NULL, body TEXT NOT NULL);";
    if method == "reviews" {
        let rows = string(run(
            cmd,
            format!("{schema}\nSELECT body FROM reviews ORDER BY rowid DESC;").as_bytes(),
        )?)?;
        return rows
            .lines()
            .map(|s| serde_json::from_str(s).map_err(|e| e.to_string()))
            .collect::<R<Vec<_>>>()
            .map(Value::Array);
    }
    let mut review = p["review"].clone();
    let version = review["version"].as_u64().unwrap_or(0);
    let id = literal(field(&review, "id")?);
    review["version"] = json!(version + 1);
    let body = literal(&review.to_string());
    let sql = if version == 0 {
        format!("INSERT OR IGNORE INTO reviews VALUES({id},1,{body});")
    } else {
        format!(
            "UPDATE reviews SET body={body},version=version+1 WHERE id={id} AND version={version};"
        )
    };
    let count = string(run(
        cmd,
        format!("{schema}\n{sql}\nSELECT changes();").as_bytes(),
    )?)?;
    if count.trim() != "1" {
        return Err("Review changed in another window. Reload the sidebar before retrying.".into());
    }
    Ok(review)
}
