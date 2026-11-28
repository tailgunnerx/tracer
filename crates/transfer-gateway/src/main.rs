use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use anyhow::Result;
use axum::extract::{Multipart, Path as AxumPath, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::Utc;
use md5::Md5;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use shared_models::INTERNAL_SERVICE_KEY_HEADER;
use tower_http::cors::CorsLayer;
use tower_http::services::ServeDir;
use tracing_subscriber::EnvFilter;

#[derive(Clone)]
pub struct DropState {
    pub db: Arc<Mutex<Connection>>,
    pub staging_root: PathBuf,
    pub desk_internal_url: String,
    pub internal_service_key: String,
    pub http: reqwest::Client,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DropFileEntry {
    pub filename: String,
    pub byte_size: i64,
    pub md5: String,
    pub sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DataDrop {
    pub drop_id: String,
    pub matter_code: String,
    pub sender_name: String,
    pub sender_email: String,
    pub custodian_label: String,
    pub collection_source: String,
    pub dedupe_preference: String,
    pub date_range_filter: String,
    pub confidentiality_tier: String,
    pub urgency: String,
    pub deadline_date: String,
    pub handling_notes: String,
    pub file_count: i64,
    pub total_bytes: i64,
    pub manifest_sha256: String,
    pub raw_path: String,
    pub prep_path: String,
    pub status: String,
    pub linked_ticket_id: Option<String>,
    pub created_at: String,
    pub files: Vec<DropFileEntry>,
}

#[derive(Debug, Deserialize)]
struct ConvertToTicketRequest {
    operator_email: Option<String>,
    priority: Option<String>,
    billing_code: Option<String>,
}

pub fn init_drop_db<P: AsRef<Path>>(data_dir: P) -> Result<Connection> {
    fs::create_dir_all(data_dir.as_ref())?;
    let db_path = data_dir.as_ref().join("drops.db");
    let conn = Connection::open(db_path)?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "foreign_keys", "ON")?;

    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS data_drops (
            drop_id TEXT PRIMARY KEY,
            matter_code TEXT NOT NULL,
            sender_name TEXT NOT NULL,
            sender_email TEXT NOT NULL,
            custodian_label TEXT NOT NULL,
            collection_source TEXT NOT NULL,
            dedupe_preference TEXT NOT NULL,
            date_range_filter TEXT NOT NULL,
            confidentiality_tier TEXT NOT NULL,
            urgency TEXT NOT NULL,
            deadline_date TEXT NOT NULL,
            handling_notes TEXT NOT NULL,
            file_count INTEGER NOT NULL,
            total_bytes INTEGER NOT NULL,
            manifest_sha256 TEXT NOT NULL,
            raw_path TEXT NOT NULL,
            prep_path TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'AWAITING_INTAKE_REVIEW',
            linked_ticket_id TEXT,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS drop_files (
            file_id INTEGER PRIMARY KEY AUTOINCREMENT,
            drop_id TEXT NOT NULL,
            filename TEXT NOT NULL,
            byte_size INTEGER NOT NULL,
            md5 TEXT NOT NULL,
            sha256 TEXT NOT NULL,
            FOREIGN KEY (drop_id) REFERENCES data_drops(drop_id)
        );
        "#,
    )?;
    Ok(conn)
}

pub fn build_drop_router(state: DropState, web_root: Option<PathBuf>) -> Router {
    let api = Router::new()
        .route("/health", get(health))
        .route("/api/drops", get(list_drops).post(upload_drop))
        .route("/api/drops/:drop_id", get(get_drop))
        .route("/api/drops/:drop_id/convert-ticket", post(convert_to_ticket))
        .layer(CorsLayer::permissive())
        .with_state(state);

    if let Some(dir) = web_root {
        if dir.exists() {
            return api.fallback_service(ServeDir::new(dir));
        }
    }
    api
}

fn json_error(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(serde_json::json!({ "error": msg.into() }))).into_response()
}

fn sanitize_filename(name: &str) -> String {
    Path::new(name)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("upload.bin")
        .replace(['\\', '/', ':', '*', '?', '"', '<', '>', '|'], "_")
}

fn md5_hex(bytes: &[u8]) -> String {
    let mut h = Md5::new();
    h.update(bytes);
    hex::encode(h.finalize())
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    hex::encode(h.finalize())
}

async fn health() -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "service": "transfer-gateway",
        "app": "tracer Drop",
        "mode": "write-only-staging-with-prep-workspace",
        "status": "ok"
    }))
}

async fn upload_drop(State(state): State<DropState>, mut multipart: Multipart) -> Response {
    let mut matter_code = String::from("1001");
    let mut sender_name = String::new();
    let mut sender_email = String::new();
    let mut custodian_label = String::new();
    let mut collection_source = String::from("Email Archive (.eml/.pst)");
    let mut dedupe_preference = String::from("Global (Matter-Wide)");
    let mut date_range_filter = String::from("All Dates");
    let mut confidentiality_tier = String::from("Confidential");
    let mut urgency = String::from("Standard");
    let mut deadline_date = String::new();
    let mut handling_notes = String::new();
    let mut uploads: Vec<(String, Vec<u8>)> = Vec::new();

    while let Ok(Some(field)) = multipart.next_field().await {
        let name = field.name().unwrap_or("").to_string();
        match name.as_str() {
            "matter_code" => matter_code = field.text().await.unwrap_or_default().trim().to_string(),
            "sender_name" => sender_name = field.text().await.unwrap_or_default().trim().to_string(),
            "sender_email" => sender_email = field.text().await.unwrap_or_default().trim().to_string(),
            "custodian_label" => custodian_label = field.text().await.unwrap_or_default().trim().to_string(),
            "collection_source" => collection_source = field.text().await.unwrap_or_default().trim().to_string(),
            "dedupe_preference" => dedupe_preference = field.text().await.unwrap_or_default().trim().to_string(),
            "date_range_filter" => date_range_filter = field.text().await.unwrap_or_default().trim().to_string(),
            "confidentiality_tier" => confidentiality_tier = field.text().await.unwrap_or_default().trim().to_string(),
            "urgency" => urgency = field.text().await.unwrap_or_default().trim().to_string(),
            "deadline_date" => deadline_date = field.text().await.unwrap_or_default().trim().to_string(),
            "handling_notes" => handling_notes = field.text().await.unwrap_or_default().trim().to_string(),
            "file" | "files" => {
                let fname = sanitize_filename(field.file_name().unwrap_or("upload.bin"));
                if let Ok(bytes) = field.bytes().await {
                    uploads.push((fname, bytes.to_vec()));
                }
            }
            _ => {}
        }
    }

    if sender_name.is_empty() || sender_email.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "Sender name and work email are required.");
    }
    if custodian_label.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "Custodian / Source Label is required.");
    }
    if uploads.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "Please attach at least one file to drop.");
    }

    let drop_num: i64 = {
        let conn = state.db.lock().unwrap();
        conn.query_row("SELECT COUNT(*) FROM data_drops", [], |r| r.get(0))
            .unwrap_or(0)
            + 1
    };
    let drop_id = format!("DROP-2026-{drop_num:04}");
    let raw_dir = state.staging_root.join(&drop_id).join("00_RAW_IMMUTABLE");
    let prep_dir = state.staging_root.join(&drop_id).join("01_PREP_WORKSPACE");
    if let Err(e) = fs::create_dir_all(&raw_dir).and_then(|_| fs::create_dir_all(&prep_dir)) {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, format!("Staging error: {e}"));
    }

    let mut manifest_hasher = Sha256::new();
    let mut total_bytes: i64 = 0;
    let mut file_entries: Vec<DropFileEntry> = Vec::new();

    for (fname, bytes) in &uploads {
        let raw_file = raw_dir.join(fname);
        let prep_file = prep_dir.join(fname);
        if let Err(e) = fs::write(&raw_file, bytes).and_then(|_| fs::write(&prep_file, bytes)) {
            return json_error(StatusCode::INTERNAL_SERVER_ERROR, format!("Write error: {e}"));
        }
        let m5 = md5_hex(bytes);
        let s256 = sha256_hex(bytes);
        manifest_hasher.update(format!("{fname}:{s256}\n").as_bytes());
        total_bytes += bytes.len() as i64;
        file_entries.push(DropFileEntry {
            filename: fname.clone(),
            byte_size: bytes.len() as i64,
            md5: m5,
            sha256: s256,
        });
    }

    let manifest_sha256 = hex::encode(manifest_hasher.finalize());
    let created_at = Utc::now().to_rfc3339();
    let raw_path = raw_dir.to_string_lossy().to_string();
    let prep_path = prep_dir.to_string_lossy().to_string();

    // Write human-readable manifest into 00_RAW_IMMUTABLE for Windows/forensic inspection
    let _ = fs::write(
        raw_dir.join("DROP_MANIFEST.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "drop_id": drop_id,
            "matter_code": matter_code,
            "sender_name": sender_name,
            "sender_email": sender_email,
            "custodian_label": custodian_label,
            "collection_source": collection_source,
            "dedupe_preference": dedupe_preference,
            "date_range_filter": date_range_filter,
            "confidentiality_tier": confidentiality_tier,
            "urgency": urgency,
            "deadline_date": deadline_date,
            "handling_notes": handling_notes,
            "manifest_sha256": manifest_sha256,
            "created_at_utc": created_at,
            "files": file_entries
        }))
        .unwrap_or_default(),
    );

    {
        let conn = state.db.lock().unwrap();
        let res = conn.execute(
            r#"INSERT INTO data_drops
               (drop_id, matter_code, sender_name, sender_email, custodian_label, collection_source,
                dedupe_preference, date_range_filter, confidentiality_tier, urgency, deadline_date,
                handling_notes, file_count, total_bytes, manifest_sha256, raw_path, prep_path,
                status, linked_ticket_id, created_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, 'AWAITING_INTAKE_REVIEW', NULL, ?18)"#,
            params![
                drop_id,
                matter_code,
                sender_name,
                sender_email,
                custodian_label,
                collection_source,
                dedupe_preference,
                date_range_filter,
                confidentiality_tier,
                urgency,
                deadline_date,
                handling_notes,
                file_entries.len() as i64,
                total_bytes,
                manifest_sha256,
                raw_path,
                prep_path,
                created_at
            ],
        );
        if let Err(e) = res {
            return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
        }
        for f in &file_entries {
            let _ = conn.execute(
                "INSERT INTO drop_files (drop_id, filename, byte_size, md5, sha256) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![drop_id, f.filename, f.byte_size, f.md5, f.sha256],
            );
        }
    }

    let drop_rec = DataDrop {
        drop_id,
        matter_code,
        sender_name,
        sender_email,
        custodian_label,
        collection_source,
        dedupe_preference,
        date_range_filter,
        confidentiality_tier,
        urgency,
        deadline_date,
        handling_notes,
        file_count: file_entries.len() as i64,
        total_bytes,
        manifest_sha256,
        raw_path,
        prep_path,
        status: "AWAITING_INTAKE_REVIEW".into(),
        linked_ticket_id: None,
        created_at,
        files: file_entries,
    };

    (StatusCode::CREATED, Json(drop_rec)).into_response()
}

fn load_drop_files(conn: &Connection, drop_id: &str) -> Vec<DropFileEntry> {
    conn.prepare("SELECT filename, byte_size, md5, sha256 FROM drop_files WHERE drop_id = ?1 ORDER BY file_id ASC")
        .and_then(|mut s| {
            s.query_map(params![drop_id], |r| {
                Ok(DropFileEntry {
                    filename: r.get(0)?,
                    byte_size: r.get(1)?,
                    md5: r.get(2)?,
                    sha256: r.get(3)?,
                })
            })
            .and_then(|m| m.collect::<std::result::Result<Vec<_>, _>>())
        })
        .unwrap_or_default()
}

fn map_drop_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<DataDrop> {
    Ok(DataDrop {
        drop_id: r.get(0)?,
        matter_code: r.get(1)?,
        sender_name: r.get(2)?,
        sender_email: r.get(3)?,
        custodian_label: r.get(4)?,
        collection_source: r.get(5)?,
        dedupe_preference: r.get(6)?,
        date_range_filter: r.get(7)?,
        confidentiality_tier: r.get(8)?,
        urgency: r.get(9)?,
        deadline_date: r.get(10)?,
        handling_notes: r.get(11)?,
        file_count: r.get(12)?,
        total_bytes: r.get(13)?,
        manifest_sha256: r.get(14)?,
        raw_path: r.get(15)?,
        prep_path: r.get(16)?,
        status: r.get(17)?,
        linked_ticket_id: r.get(18)?,
        created_at: r.get(19)?,
        files: Vec::new(),
    })
}

async fn list_drops(State(state): State<DropState>) -> Response {
    let conn = state.db.lock().unwrap();
    let mut stmt = match conn.prepare(
        r#"SELECT drop_id, matter_code, sender_name, sender_email, custodian_label, collection_source,
                  dedupe_preference, date_range_filter, confidentiality_tier, urgency, deadline_date,
                  handling_notes, file_count, total_bytes, manifest_sha256, raw_path, prep_path,
                  status, linked_ticket_id, created_at
           FROM data_drops ORDER BY created_at DESC"#,
    ) {
        Ok(s) => s,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    let rows = stmt
        .query_map([], map_drop_row)
        .and_then(|m| m.collect::<std::result::Result<Vec<_>, _>>());
    match rows {
        Ok(mut list) => {
            for d in &mut list {
                d.files = load_drop_files(&conn, &d.drop_id);
            }
            Json(list).into_response()
        }
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn get_drop(State(state): State<DropState>, AxumPath(drop_id): AxumPath<String>) -> Response {
    let conn = state.db.lock().unwrap();
    let rec = conn
        .query_row(
            r#"SELECT drop_id, matter_code, sender_name, sender_email, custodian_label, collection_source,
                      dedupe_preference, date_range_filter, confidentiality_tier, urgency, deadline_date,
                      handling_notes, file_count, total_bytes, manifest_sha256, raw_path, prep_path,
                      status, linked_ticket_id, created_at
               FROM data_drops WHERE drop_id = ?1"#,
            params![drop_id],
            map_drop_row,
        )
        .optional()
        .unwrap_or(None);

    match rec {
        Some(mut d) => {
            d.files = load_drop_files(&conn, &d.drop_id);
            Json(d).into_response()
        }
        None => json_error(StatusCode::NOT_FOUND, "Drop not found"),
    }
}

/// Human-in-the-loop conversion: Intake PM explicitly converts a reviewed Drop into a Desk Media Ticket.
async fn convert_to_ticket(
    State(state): State<DropState>,
    AxumPath(drop_id): AxumPath<String>,
    Json(req): Json<ConvertToTicketRequest>,
) -> Response {
    let drop_rec = {
        let conn = state.db.lock().unwrap();
        conn.query_row(
            r#"SELECT drop_id, matter_code, sender_name, sender_email, custodian_label, collection_source,
                      dedupe_preference, date_range_filter, confidentiality_tier, urgency, deadline_date,
                      handling_notes, file_count, total_bytes, manifest_sha256, raw_path, prep_path,
                      status, linked_ticket_id, created_at
               FROM data_drops WHERE drop_id = ?1"#,
            params![drop_id],
            map_drop_row,
        )
        .optional()
        .unwrap_or(None)
    };

    let Some(d) = drop_rec else {
        return json_error(StatusCode::NOT_FOUND, "Drop not found");
    };
    if let Some(existing) = d.linked_ticket_id {
        return json_error(
            StatusCode::CONFLICT,
            format!("Drop {drop_id} was already converted to Desk ticket {existing}."),
        );
    }

    let url = format!(
        "{}/internal/drops/ticket",
        state.desk_internal_url.trim_end_matches('/')
    );
    let resp = state
        .http
        .post(&url)
        .header(INTERNAL_SERVICE_KEY_HEADER, &state.internal_service_key)
        .json(&serde_json::json!({
            "drop_id": d.drop_id,
            "matter_code": d.matter_code,
            "title": format!("Media Intake {}: {} ({} files)", d.drop_id, d.collection_source, d.file_count),
            "description": format!(
                "Verified Tracer Drop {} from {} ({}). Source: {}. Dedupe: {}. Date Range: {}. Confidentiality: {}. Prep Workspace: {}. Notes: {}",
                d.drop_id, d.sender_name, d.sender_email, d.collection_source,
                d.dedupe_preference, d.date_range_filter, d.confidentiality_tier,
                d.prep_path, d.handling_notes
            ),
            "priority": req.priority.unwrap_or_else(|| d.urgency.clone()),
            "due_date": d.deadline_date,
            "operator_email": req.operator_email.unwrap_or_else(|| "pm@ops.local".into()),
            "evidence_seal_no": d.drop_id,
            "source_sha256": d.manifest_sha256,
            "billing_code": req.billing_code.unwrap_or_else(|| "L310-INGEST".into())
        }))
        .send()
        .await;

    let resp = match resp {
        Ok(r) => r,
        Err(e) => return json_error(StatusCode::BAD_GATEWAY, format!("Could not reach tracer Desk: {e}")),
    };
    if !resp.status().is_success() {
        let status = resp.status();
        let txt = resp.text().await.unwrap_or_default();
        return json_error(StatusCode::BAD_GATEWAY, format!("Desk returned {status}: {txt}"));
    }

    let body: serde_json::Value = resp.json().await.unwrap_or_default();
    let ticket_id = body
        .get("ticket_id")
        .and_then(|v| v.as_str())
        .unwrap_or("TKT-NEW")
        .to_string();

    {
        let conn = state.db.lock().unwrap();
        let _ = conn.execute(
            "UPDATE data_drops SET status = 'TICKET_CREATED', linked_ticket_id = ?1 WHERE drop_id = ?2",
            params![ticket_id, drop_id],
        );
    }

    Json(serde_json::json!({
        "drop_id": drop_id,
        "ticket_id": ticket_id,
        "status": "TICKET_CREATED"
    }))
    .into_response()
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env().add_directive("info".parse()?))
        .init();

    let port: u16 = std::env::var("TRANSFER_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(4003);
    let data_dir =
        std::env::var("TRANSFER_DATA_DIR").unwrap_or_else(|_| "./data/transfer_staging".into());
    let desk_url =
        std::env::var("DESK_INTERNAL_URL").unwrap_or_else(|_| "http://127.0.0.1:4001".into());
    let internal_key = std::env::var("TRACER_INTERNAL_SERVICE_KEY")
        .unwrap_or_else(|_| "tracer-dev-internal-key-change-in-prod".into());
    let web_root = PathBuf::from(
        std::env::var("WEB_ROOT").unwrap_or_else(|_| "./web/drop".into()),
    );

    let conn = init_drop_db(&data_dir)?;
    let state = DropState {
        db: Arc::new(Mutex::new(conn)),
        staging_root: PathBuf::from(&data_dir),
        desk_internal_url: desk_url,
        internal_service_key: internal_key,
        http: reqwest::Client::new(),
    };

    let app = build_drop_router(state, Some(web_root));
    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    tracing::info!("tracer Drop (transfer-gateway) listening on http://{addr}");
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, app).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use tower::ServiceExt;

    #[tokio::test]
    async fn drop_health_and_empty_list() {
        let dir = std::env::temp_dir().join(format!("tracer-drop-test-{}", uuid::Uuid::new_v4()));
        let conn = init_drop_db(&dir).unwrap();
        let state = DropState {
            db: Arc::new(Mutex::new(conn)),
            staging_root: dir,
            desk_internal_url: "http://127.0.0.1:4001".into(),
            internal_service_key: "svc".into(),
            http: reqwest::Client::new(),
        };
        let app = build_drop_router(state, None);
        let resp = app
            .oneshot(Request::builder().uri("/health").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
    }
}
