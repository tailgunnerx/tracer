//! Files attached to a job's workflow stages (Intake, Ingest, QC).
//!
//! The database keeps only each attachment's metadata. File contents live on
//! disk beside the database in `attachments/`, named by their SHA-256, so:
//! - the database stays small, and its daily backups stay small with it;
//! - the same file attached twice is stored once;
//! - every download is checked against the fingerprint recorded at upload.
use super::*;
use axum::body::Bytes;
use axum::extract::Query;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

/// Largest single attachment.
pub(super) const LIMIT: usize = 25 * 1024 * 1024;
/// Total attachments kept on one job, across all of its stages.
const JOB_LIMIT: i64 = 100 * 1024 * 1024;

pub(super) const SCHEMA: &str = r#"
    CREATE TABLE IF NOT EXISTS ticket_attachments (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id TEXT NOT NULL, phase TEXT NOT NULL,
        name TEXT NOT NULL, bytes INTEGER NOT NULL, sha256 TEXT NOT NULL,
        author_email TEXT NOT NULL, author_name TEXT NOT NULL, created_at TEXT NOT NULL,
        removed_at TEXT, removed_by TEXT
    );
    CREATE INDEX IF NOT EXISTS ticket_attachments_live
        ON ticket_attachments(ticket_id) WHERE removed_at IS NULL;
"#;

type Res<T> = std::result::Result<T, Response>;

fn fail(e: impl std::fmt::Display) -> Response {
    tracing::error!("Attachments: {e}");
    json_error(StatusCode::INTERNAL_SERVER_ERROR, "Unable to access attachments.")
}
fn denied() -> Response {
    json_error(StatusCode::FORBIDDEN, "Attachment access denied.")
}
fn reply(status: StatusCode, v: serde_json::Value) -> Response {
    (status, [(header::CACHE_CONTROL, "private, no-store")], Json(v)).into_response()
}
fn phase_label(phase: &str) -> Option<&'static str> {
    PHASES.iter().find(|(key, _)| *key == phase).map(|(_, label)| *label)
}
fn size_label(bytes: i64) -> String {
    match bytes {
        b if b >= 1024 * 1024 => format!("{:.1} MB", b as f64 / 1048576.0),
        b if b >= 1024 => format!("{} KB", b / 1024),
        b => format!("{b} bytes"),
    }
}
fn store_dir(db: &Connection) -> Res<PathBuf> {
    let db_path = db.path().filter(|p| !p.is_empty()).ok_or_else(|| fail("database has no file path"))?;
    Ok(Path::new(db_path).parent().unwrap_or(Path::new(".")).join("attachments"))
}
fn ticket_exists(db: &Connection, ticket_id: &str) -> Res<()> {
    let found: bool = db
        .query_row("SELECT EXISTS(SELECT 1 FROM tickets WHERE ticket_id=?1)", [ticket_id], |r| r.get(0))
        .map_err(fail)?;
    if found { Ok(()) } else { Err(json_error(StatusCode::NOT_FOUND, "Job not found.")) }
}
fn job_total(db: &Connection, ticket_id: &str) -> Res<i64> {
    db.query_row(
        "SELECT COALESCE(SUM(bytes),0) FROM ticket_attachments WHERE ticket_id=?1 AND removed_at IS NULL",
        [ticket_id],
        |r| r.get(0),
    )
    .map_err(fail)
}
fn over_limit() -> Response {
    json_error(
        StatusCode::PAYLOAD_TOO_LARGE,
        "This job has reached its 100 MB attachment limit. Remove a file or store large files in Files.",
    )
}
/// Writes a history line on the job, the same way property edits are recorded.
fn record(db: &Connection, ticket_id: &str, c: &Claims, now: &str, line: String) -> Res<()> {
    db.execute(
        "INSERT INTO ticket_comments(ticket_id,author_email,author_name,body,created_at) VALUES(?1,?2,?3,?4,?5)",
        params![ticket_id, c.email, c.display_name, line, now],
    )
    .map_err(fail)?;
    Ok(())
}

pub(super) async fn list(
    State(state): State<DeskState>,
    headers: HeaderMap,
    AxumPath(ticket_id): AxumPath<String>,
) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    if !has_current_scope(&db, &c, Scope::TicketsRead) {
        return Err(denied());
    }
    let mut q = db
        .prepare(
            "SELECT id,phase,name,bytes,sha256,author_email,author_name,created_at FROM ticket_attachments
             WHERE ticket_id=?1 AND removed_at IS NULL ORDER BY id",
        )
        .map_err(fail)?;
    let rows = q
        .query_map([&ticket_id], |r| {
            Ok(json!({
                "id": r.get::<_, i64>(0)?, "phase": r.get::<_, String>(1)?, "name": r.get::<_, String>(2)?,
                "bytes": r.get::<_, i64>(3)?, "sha256": r.get::<_, String>(4)?,
                "author_email": r.get::<_, String>(5)?, "author_name": r.get::<_, String>(6)?,
                "created_at": r.get::<_, String>(7)?,
            }))
        })
        .map_err(fail)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(fail)?;
    Ok(reply(StatusCode::OK, json!(rows)))
}

#[derive(Deserialize)]
pub(super) struct Upload {
    phase: String,
    name: String,
}

pub(super) async fn upload(
    State(state): State<DeskState>,
    headers: HeaderMap,
    AxumPath(ticket_id): AxumPath<String>,
    Query(u): Query<Upload>,
    data: Bytes,
) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let name = u.name.trim().to_owned();
    if name.is_empty()
        || name.len() > 255
        || matches!(name.as_str(), "." | "..")
        || name.contains(['/', '\\'])
        || name.chars().any(char::is_control)
    {
        return Err(json_error(StatusCode::BAD_REQUEST, "Enter a valid file name."));
    }
    let Some(label) = phase_label(&u.phase) else {
        return Err(json_error(StatusCode::BAD_REQUEST, "Unknown job stage."));
    };
    if data.is_empty() {
        return Err(json_error(StatusCode::BAD_REQUEST, "This file is empty."));
    }
    let size = data.len() as i64;
    let dir = {
        let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
        if !has_current_scope(&db, &c, Scope::TicketsWrite) {
            return Err(json_error(StatusCode::FORBIDDEN, "Desk write access required to attach files."));
        }
        ticket_exists(&db, &ticket_id)?;
        if job_total(&db, &ticket_id)? + size > JOB_LIMIT {
            return Err(over_limit());
        }
        store_dir(&db)?
    };

    // Hash and store outside the database lock. Identical files share one stored copy.
    let sha256 = tokio::task::spawn_blocking(move || -> std::io::Result<String> {
        let sha256 = format!("{:x}", Sha256::digest(&data));
        std::fs::create_dir_all(&dir)?;
        let target = dir.join(&sha256);
        if !target.exists() {
            let part = dir.join(format!("{sha256}.{}.part", uuid::Uuid::new_v4()));
            std::fs::write(&part, &data)?;
            std::fs::rename(&part, &target)?;
        }
        Ok(sha256)
    })
    .await
    .map_err(fail)?
    .map_err(fail)?;

    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let tx = db.unchecked_transaction().map_err(fail)?;
    // Check again now that we hold the lock: another upload may have finished meanwhile.
    if job_total(&tx, &ticket_id)? + size > JOB_LIMIT {
        return Err(over_limit());
    }
    let now = Utc::now().to_rfc3339();
    tx.execute(
        "INSERT INTO ticket_attachments(ticket_id,phase,name,bytes,sha256,author_email,author_name,created_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
        params![ticket_id, u.phase, name, size, sha256, c.email, c.display_name, now],
    )
    .map_err(fail)?;
    let id = tx.last_insert_rowid();
    record(&tx, &ticket_id, &c, &now, format!("Attached {name} to {label} ({})", size_label(size)))?;
    tx.execute("UPDATE tickets SET updated_at=?1 WHERE ticket_id=?2", params![now, ticket_id]).map_err(fail)?;
    tx.commit().map_err(fail)?;
    notifications::changed(&db, &ticket_id, &c.email, &now, None);
    state.changes.send_modify(|v| *v += 1);
    Ok(reply(
        StatusCode::CREATED,
        json!({"id":id,"phase":u.phase,"name":name,"bytes":size,"sha256":sha256,
               "author_email":c.email,"author_name":c.display_name,"created_at":now}),
    ))
}

pub(super) async fn read(
    State(state): State<DeskState>,
    headers: HeaderMap,
    AxumPath((ticket_id, id)): AxumPath<(String, i64)>,
) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let (path, sha256) = {
        let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
        if !has_current_scope(&db, &c, Scope::TicketsRead) {
            return Err(denied());
        }
        let sha256: String = db
            .query_row(
                "SELECT sha256 FROM ticket_attachments WHERE id=?1 AND ticket_id=?2 AND removed_at IS NULL",
                params![id, ticket_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(fail)?
            .ok_or_else(|| json_error(StatusCode::NOT_FOUND, "This attachment is no longer available."))?;
        (store_dir(&db)?.join(&sha256), sha256)
    };
    let body = tokio::task::spawn_blocking(move || std::fs::read(path))
        .await
        .map_err(fail)?
        .map_err(|e| {
            tracing::error!("Attachments: missing stored file {sha256}: {e}");
            json_error(StatusCode::NOT_FOUND, "The stored file is missing. Ask an administrator to restore it.")
        })?;
    if format!("{:x}", Sha256::digest(&body)) != sha256 {
        return Err(json_error(
            StatusCode::CONFLICT,
            "This file no longer matches the fingerprint recorded at upload, so it was not opened.",
        ));
    }
    Ok((
        [
            (header::CONTENT_TYPE, "application/octet-stream"),
            (header::CONTENT_DISPOSITION, "attachment"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (header::CACHE_CONTROL, "private, no-store"),
        ],
        body,
    )
        .into_response())
}

pub(super) async fn remove(
    State(state): State<DeskState>,
    headers: HeaderMap,
    AxumPath((ticket_id, id)): AxumPath<(String, i64)>,
) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    if !has_current_scope(&db, &c, Scope::TicketsWrite) {
        return Err(denied());
    }
    let (author, name, phase): (String, String, String) = db
        .query_row(
            "SELECT author_email,name,phase FROM ticket_attachments WHERE id=?1 AND ticket_id=?2 AND removed_at IS NULL",
            params![id, ticket_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(fail)?
        .ok_or_else(|| json_error(StatusCode::NOT_FOUND, "This attachment is no longer available."))?;
    if !author.eq_ignore_ascii_case(&c.email) && !has_current_scope(&db, &c, Scope::AdminAll) {
        return Err(json_error(StatusCode::FORBIDDEN, "Only the person who attached a file or an administrator can remove it."));
    }
    // The record is kept for the job's history; the file leaves the stage and stops counting toward the limit.
    let tx = db.unchecked_transaction().map_err(fail)?;
    let now = Utc::now().to_rfc3339();
    tx.execute(
        "UPDATE ticket_attachments SET removed_at=?1, removed_by=?2 WHERE id=?3 AND removed_at IS NULL",
        params![now, c.email, id],
    )
    .map_err(fail)?;
    let label = phase_label(&phase).unwrap_or("this job");
    record(&tx, &ticket_id, &c, &now, format!("Removed attachment {name} from {label}"))?;
    tx.commit().map_err(fail)?;
    state.changes.send_modify(|v| *v += 1);
    Ok(reply(StatusCode::OK, json!({"removed":true})))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn size_labels_read_naturally() {
        assert_eq!(size_label(512), "512 bytes");
        assert_eq!(size_label(4096), "4 KB");
        assert_eq!(size_label(3 * 1024 * 1024 + 300_000), "3.3 MB");
    }

    #[test]
    fn attachments_are_stored_beside_the_database() {
        let dir = std::env::temp_dir().join(format!("desk-attach-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = Connection::open(dir.join("tickets.db")).unwrap();
        db.execute_batch(SCHEMA).unwrap();
        assert_eq!(store_dir(&db).unwrap(), dir.join("attachments"));
        assert!(store_dir(&Connection::open_in_memory().unwrap()).is_err());
        drop(db);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn only_known_stages_accept_files() {
        assert_eq!(phase_label("cpuboss"), Some("Intake"));
        assert_eq!(phase_label("qa"), Some("QC"));
        assert_eq!(phase_label("billing"), None);
    }
}
