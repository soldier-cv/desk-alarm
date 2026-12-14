use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::Path;
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_fs::{FsExt, OpenOptions};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const TABLES: [&str; 4] = ["pursuits", "steps", "followups", "nudges"];
const MAX_BACKUP_BYTES: usize = 16 * 1024 * 1024;

fn open(app: &AppHandle) -> Result<Connection> {
    let dir = app.path().app_data_dir()?;
    std::fs::create_dir_all(&dir)?;
    let db = Connection::open(dir.join("local.sqlite3"))?;
    db.busy_timeout(Duration::from_secs(5))?;
    let _ = db.pragma_update(None, "journal_mode", "WAL");
    init(&db)?;
    Ok(db)
}
fn init(db: &Connection) -> Result<()> {
    db.execute_batch("BEGIN IMMEDIATE;")?;
    let res = (|| -> Result<()> {
        match db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))? {
            0 => db.execute_batch(
                "CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, data TEXT NOT NULL);
                 CREATE TABLE IF NOT EXISTS pursuits(id TEXT PRIMARY KEY, data TEXT NOT NULL);
                 CREATE TABLE IF NOT EXISTS steps(id TEXT PRIMARY KEY, data TEXT NOT NULL);
                 CREATE TABLE IF NOT EXISTS followups(id TEXT PRIMARY KEY, data TEXT NOT NULL);
                 CREATE TABLE IF NOT EXISTS nudges(id TEXT PRIMARY KEY, data TEXT NOT NULL);
                 PRAGMA user_version=1;",
            )?,
            1 => (),
            _ => return Err("本地数据库版本过高，请升级客户端".into()),
        }
        Ok(())
    })();
    match res {
        Ok(()) => {
            db.execute_batch("COMMIT;")?;
            Ok(())
        }
        Err(e) => {
            let _ = db.execute_batch("ROLLBACK;");
            Err(e)
        }
    }
}
fn load(db: &mut Connection) -> Result<Value> {
    let tx = db.transaction()?;
    let Some((revision, data)) = tx
        .query_row("SELECT revision,data FROM settings WHERE id=1", [], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        })
        .optional()?
    else {
        return Ok(Value::Null);
    };
    let mut state = json!({"revision":revision,"meta":serde_json::from_str::<Value>(&data)?});
    for table in TABLES {
        let mut stmt = tx.prepare(&format!("SELECT data FROM {table} ORDER BY rowid"))?;
        let mut rows = Vec::new();
        for row in stmt.query_map([], |r| r.get::<_, String>(0))? {
            rows.push(serde_json::from_str::<Value>(&row?)?);
        }
        state[table] = Value::Array(rows);
    }
    Ok(state)
}
fn save(db: &mut Connection, state: Value) -> Result<()> {
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let rev: i64 = tx
        .query_row("SELECT revision FROM settings WHERE id=1", [], |r| r.get(0))
        .optional()?
        .unwrap_or(0);
    if state["revision"].as_i64() != Some(rev) {
        return Err("本地数据已变更，请重新打开应用".into());
    }
    tx.execute(
        "INSERT OR REPLACE INTO settings VALUES(1,?,?)",
        params![rev + 1, state["meta"].to_string()],
    )?;
    for table in TABLES {
        let rows = state[table].as_array().ok_or("本地数据格式错误")?;
        // 只改动有变化的行，避免每次提醒重写全部历史。
        tx.execute(&format!("DELETE FROM {table} WHERE id NOT IN (SELECT CAST(value->>'id' AS TEXT) FROM json_each(?))"), [state[table].to_string()])?;
        let mut stmt = tx.prepare(&format!("INSERT INTO {table} VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data WHERE data<>excluded.data"))?;
        for row in rows {
            let id = match &row["id"] {
                Value::String(s) => s.clone(),
                Value::Number(n) => n.to_string(),
                _ => return Err("缺少记录 ID".into()),
            };
            stmt.execute(params![id, row.to_string()])?;
        }
    }
    tx.commit()?;
    Ok(())
}
#[tauri::command]
pub async fn local_load(app: AppHandle) -> std::result::Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        open(&app)
            .and_then(|mut db| load(&mut db))
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn local_save(app: AppHandle, state: Value) -> std::result::Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        open(&app)
            .and_then(|mut db| save(&mut db, state))
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
fn check_backup_size(len: usize) -> std::result::Result<(), String> {
    if len > MAX_BACKUP_BYTES {
        return Err("备份超过 16 MiB，无法导入或导出，原数据未更改".into());
    }
    Ok(())
}

// 在同一目录写完并关闭后再替换，写入或改名失败都不动旧备份。
fn replace_backup(path: &Path, write: impl FnOnce(&mut File) -> io::Result<()>) -> io::Result<()> {
    use std::sync::atomic::{AtomicUsize, Ordering};
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let tmp = path.with_file_name(format!(
        ".deskalarm-{}-{}.tmp",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(&tmp)?;
    let written = write(&mut file).and_then(|_| file.sync_all());
    drop(file);
    let result = written.and_then(|_| fs::rename(&tmp, path));
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

// Android 的“新建文档”返回 content://，没有同目录改名权限。只写新空文档。
fn write_new_document(mut file: File, bytes: &[u8]) -> io::Result<()> {
    if file.metadata()?.len() != 0 {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "请另存为新文件，已有备份不会被覆盖",
        ));
    }
    file.write_all(bytes)?;
    file.sync_all()
}

#[tauri::command]
pub async fn local_backup(
    app: AppHandle,
    data: Option<String>,
) -> std::result::Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(text) = data {
            check_backup_size(text.len())?;
            let dialog = app.dialog().file().add_filter("DeskAlarm", &["json"]);
            let Some(path) = dialog
                .set_file_name("deskalarm-backup.json")
                .blocking_save_file()
            else {
                return Ok(None);
            };
            if let Ok(dest) = path.clone().into_path() {
                replace_backup(&dest, |f| f.write_all(text.as_bytes()))
            } else {
                let mut opts = OpenOptions::new();
                opts.read(true).write(true);
                app.fs()
                    .open(path, opts)
                    .and_then(|file| write_new_document(file, text.as_bytes()))
            }
            .map_err(|e| e.to_string())?;
            Ok(Some(String::new()))
        } else {
            // Android 部分 ROM 对 .json 的 MIME 识别为 application/octet-stream，不加扩展名过滤避免文件置灰不可选
            #[cfg(target_os = "android")]
            let dialog = app.dialog().file();
            #[cfg(not(target_os = "android"))]
            let dialog = app.dialog().file().add_filter("DeskAlarm", &["json"]);
            let Some(path) = dialog.blocking_pick_file() else {
                return Ok(None);
            };
            let mut opts = OpenOptions::new();
            opts.read(true);
            let file = app.fs().open(path, opts).map_err(|e| e.to_string())?;
            let mut buf = Vec::new();
            file.take((MAX_BACKUP_BYTES + 1) as u64)
                .read_to_end(&mut buf)
                .map_err(|e| e.to_string())?;
            check_backup_size(buf.len())?;
            String::from_utf8(buf)
                .map(Some)
                .map_err(|_| "备份文件不是有效的 UTF-8 文本".into())
        }
    })
    .await
    .map_err(|e| e.to_string())?
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn atomic_snapshot() {
        let mut db = Connection::open_in_memory().unwrap();
        init(&db).unwrap();
        assert!(load(&mut db).unwrap().is_null());
        let mut s = json!({"revision":0,"meta":{},"pursuits":[{"id":"x"}],"steps":[],"followups":[{"id":1}],"nudges":[]});
        save(&mut db, s.clone()).unwrap();
        assert!(save(&mut db, s.clone()).is_err());
        s["revision"] = json!(1);
        let mut bad = s.clone();
        bad["pursuits"] = json!([]);
        bad["nudges"] = json!([{}]);
        assert!(save(&mut db, bad).is_err());
        assert_eq!(load(&mut db).unwrap(), s);
        s["followups"] = json!([]);
        save(&mut db, s).unwrap();
        assert_eq!(load(&mut db).unwrap()["followups"], json!([]));
    }

    #[test]
    fn backup_size_counts_utf8_bytes() {
        let mut text = "a".repeat(MAX_BACKUP_BYTES - 3);
        text.push('中');
        assert!(check_backup_size(text.len()).is_ok());
        text.push('x');
        assert!(check_backup_size(text.len()).is_err());
    }

    #[test]
    fn backup_replacement_keeps_previous_on_failure() {
        let dir = std::env::temp_dir().join(format!("deskalarm-test-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let target = dir.join("备份.json");
        let open = || {
            fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(&target)
                .unwrap()
        };
        File::create(&target).unwrap();
        write_new_document(open(), b"previous").unwrap();
        assert!(write_new_document(open(), b"other").is_err());
        let result = replace_backup(&target, |file| {
            file.write_all(b"partial")?;
            Err(io::Error::other("simulated write failure"))
        });
        assert!(result.is_err());
        assert_eq!(fs::read(&target).unwrap(), b"previous");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        replace_backup(&target, |f| f.write_all(b"new")).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"new");
        fs::remove_file(target).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}
