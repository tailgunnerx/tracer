mod explorer;

use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use anyhow::Result;
use axum::extract::{ConnectInfo, Multipart, Path as AxumPath, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::Utc;
use md5::Md5;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use shared_models::{
    sign_jwt, verify_jwt, Claims, GatewayKind, INTERNAL_SERVICE_KEY_HEADER,
};
use tower_http::cors::CorsLayer;
use tower_http::services::ServeDir;
use tracing_subscriber::EnvFilter;

/// Anonymous uploads per client IP per hour (`TRACER_DROP_UPLOADS_PER_HOUR`, default 20).
static UPLOAD_LIMITER: std::sync::LazyLock<shared_models::SlidingWindowLimiter> =
    std::sync::LazyLock::new(|| {
        let per_hour = std::env::var("TRACER_DROP_UPLOADS_PER_HOUR")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(20);
        shared_models::SlidingWindowLimiter::new(per_hour, std::time::Duration::from_secs(3600))
    });

/// Failed staff sign-ins per client IP per 15 minutes.
static LOGIN_FAILURES: std::sync::LazyLock<shared_models::SlidingWindowLimiter> =
    std::sync::LazyLock::new(|| {
        shared_models::SlidingWindowLimiter::new(10, std::time::Duration::from_secs(900))
    });

fn request_ip(peer: Option<ConnectInfo<SocketAddr>>, headers: &HeaderMap) -> String {
    shared_models::client_ip(
        peer.map(|ConnectInfo(a)| a.ip()),
        headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()),
    )
}

#[derive(Clone)]
pub struct DropState {
    pub db: Arc<Mutex<Connection>>,
    pub staging_root: PathBuf,
    pub desk_internal_url: String,
    pub jwt_secret: String,
    pub internal_service_key: String,
    pub http: reqwest::Client,
    /// Whether Desk reports demo mode; see `spawn_demo_mode_watch`.
    pub demo_active: Arc<std::sync::atomic::AtomicBool>,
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
    pub hsm_key_ref: String,
    pub source_timezone: String,
    pub target_timezone: String,
    pub denist_enabled: bool,
    pub ocr_enabled: bool,
    pub date_filter_scope: String,
    pub drop_intent: String,
    pub subpoena_ref: String,
    pub expected_item_count: i64,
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
struct LoginRequest {
    email: String,
    password: String,
}

#[derive(Debug, Deserialize)]
struct ConvertToTicketRequest {
    title: Option<String>,
    instructions: Option<String>,
    due_date: Option<String>,
    assignee_email: Option<String>,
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
            hsm_key_ref TEXT NOT NULL DEFAULT '',
            source_timezone TEXT NOT NULL DEFAULT 'UTC',
            target_timezone TEXT NOT NULL DEFAULT 'UTC',
            denist_enabled INTEGER NOT NULL DEFAULT 1,
            ocr_enabled INTEGER NOT NULL DEFAULT 1,
            date_filter_scope TEXT NOT NULL DEFAULT 'Family-Inclusive',
            drop_intent TEXT NOT NULL DEFAULT 'Initial Custodian Load',
            subpoena_ref TEXT NOT NULL DEFAULT '',
            expected_item_count INTEGER NOT NULL DEFAULT 0,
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
    explorer::init_tables(&conn)?;

    let migrations = [
        "ALTER TABLE data_drops ADD COLUMN hsm_key_ref TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE data_drops ADD COLUMN source_timezone TEXT NOT NULL DEFAULT 'UTC'",
        "ALTER TABLE data_drops ADD COLUMN target_timezone TEXT NOT NULL DEFAULT 'UTC'",
        "ALTER TABLE data_drops ADD COLUMN denist_enabled INTEGER NOT NULL DEFAULT 1",
        "ALTER TABLE data_drops ADD COLUMN ocr_enabled INTEGER NOT NULL DEFAULT 1",
        "ALTER TABLE data_drops ADD COLUMN date_filter_scope TEXT NOT NULL DEFAULT 'Family-Inclusive'",
        "ALTER TABLE data_drops ADD COLUMN drop_intent TEXT NOT NULL DEFAULT 'Initial Custodian Load'",
        "ALTER TABLE data_drops ADD COLUMN subpoena_ref TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE data_drops ADD COLUMN expected_item_count INTEGER NOT NULL DEFAULT 0",
    ];
    for sql in migrations {
        let _ = conn.execute(sql, []);
    }

    Ok(conn)
}

/// Page files (html, js, css) must be re-checked with the server on every load.
/// Without this a browser can keep showing an older copy of the page after a deploy
/// (the files carry no cache headers and the page asks for them with a fixed version tag).
/// The files still send Last-Modified, so an unchanged file is answered with a short 304.
async fn revalidate_static_files(mut res: axum::response::Response) -> axum::response::Response {
    res.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-cache"),
    );
    res
}

pub fn build_drop_router(state: DropState, web_root: Option<PathBuf>) -> Router {
    let api = Router::new()
        .route("/health", get(health))
        .route("/api/auth/login", post(staff_login))
        .route("/api/setup/status", get(setup_status))
        .route("/api/drops", get(list_drops).post(upload_drop))
        .route("/api/drops/:drop_id", get(get_drop))
        .route("/api/drops/:drop_id/convert-ticket", post(convert_to_ticket))
        .route("/api/explorer/status", get(explorer::status))
        .route("/api/explorer/list", get(explorer::list))
        .route("/api/explorer/mkdir", post(explorer::mkdir))
        .route("/api/explorer/move", post(explorer::move_node))
        .route("/api/explorer/reset", post(explorer::reset))
        .route("/api/explorer/zip", get(explorer::zip_contents))
        .route("/api/explorer/extract", post(explorer::extract))
        .route("/api/explorer/preview", get(explorer::preview))
        .route("/api/explorer/image", get(explorer::image))
        .layer(axum::extract::DefaultBodyLimit::max(256 * 1024 * 1024))
        .layer(cors_from_env())
        .with_state(state);

    if let Some(dir) = web_root {
        if dir.exists() {
            let static_files = Router::new()
                .fallback_service(ServeDir::new(dir))
                .layer(axum::middleware::map_response(revalidate_static_files));
            return api.fallback_service(static_files);
        }
    }
    api
}

/// The web apps call their own gateway (same origin), so no CORS headers are sent by default.
/// Set `TRACER_CORS_ORIGINS` (comma-separated origins) only if another site must call this API.
fn cors_from_env() -> CorsLayer {
    let origins: Vec<axum::http::HeaderValue> = std::env::var("TRACER_CORS_ORIGINS")
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|o| !o.is_empty())
        .filter_map(|o| o.parse().ok())
        .collect();
    if origins.is_empty() {
        return CorsLayer::new();
    }
    CorsLayer::new()
        .allow_origin(origins)
        .allow_methods(tower_http::cors::Any)
        .allow_headers(tower_http::cors::Any)
}

fn json_error(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(serde_json::json!({ "error": msg.into() }))).into_response()
}


/// Asks Desk for the setup state every few seconds so sessions opened with demo accounts stop
/// working soon after an administrator turns demo mode off. Until Desk answers, demo sessions are
/// refused.
fn spawn_demo_mode_watch(http: reqwest::Client, desk_url: String, demo_active: Arc<std::sync::atomic::AtomicBool>) {
    tokio::spawn(async move {
        let url = format!("{}/api/setup/status", desk_url.trim_end_matches('/'));
        loop {
            if let Ok(resp) = http.get(&url).timeout(std::time::Duration::from_secs(5)).send().await {
                if let Ok(status) = resp.json::<shared_models::SetupStatus>().await {
                    demo_active.store(
                        status.state == shared_models::SetupState::Demo,
                        std::sync::atomic::Ordering::Relaxed,
                    );
                }
            }
            tokio::time::sleep(std::time::Duration::from_secs(10)).await;
        }
    });
}

/// `GET /api/setup/status`, answered by Desk, so this app's login page knows whether to show the
/// demo accounts. Reports `pending` when Desk cannot be reached.
async fn setup_status_proxy(http: &reqwest::Client, desk_url: &str) -> Response {
    let url = format!("{}/api/setup/status", desk_url.trim_end_matches('/'));
    let status = match http.get(&url).timeout(std::time::Duration::from_secs(5)).send().await {
        Ok(resp) => resp.json::<shared_models::SetupStatus>().await.ok(),
        Err(_) => None,
    };
    Json(status.unwrap_or_else(|| shared_models::SetupStatus::for_state(shared_models::SetupState::Pending)))
        .into_response()
}

fn demo_session_ended(claims: &Claims, demo_active: &std::sync::atomic::AtomicBool) -> bool {
    !demo_active.load(std::sync::atomic::Ordering::Relaxed)
        && shared_models::demo_personas().iter().any(|p| p.email.eq_ignore_ascii_case(&claims.email))
}

async fn setup_status(State(state): State<DropState>) -> Response {
    setup_status_proxy(&state.http, &state.desk_internal_url).await
}

fn extract_staff_claims(headers: &HeaderMap, state: &DropState) -> Result<Claims, Response> {
    let auth = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .ok_or_else(|| json_error(StatusCode::UNAUTHORIZED, "Sign in with a Tracer Desk account to use tracer Drop."))?;
    let claims = verify_jwt(&state.jwt_secret, auth)
        .map_err(|_| json_error(StatusCode::UNAUTHORIZED, "Invalid or expired staff JWT"))?;
    if demo_session_ended(&claims, &state.demo_active) {
        return Err(json_error(
            StatusCode::UNAUTHORIZED,
            "Demo accounts are turned off on this server. Sign in with your own account.",
        ));
    }
    if !claims.has_desk_access() {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "Access denied: Staff ticketing access is required to manage Incoming Drops Queue.",
        ));
    }
    Ok(claims)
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
        "mode": "write-only-staging-with-auth-queue",
        "status": "ok"
    }))
}

async fn staff_login(
    State(state): State<DropState>,
    peer: Option<ConnectInfo<SocketAddr>>,
    headers: HeaderMap,
    Json(req): Json<LoginRequest>,
) -> Response {
    let ip = request_ip(peer, &headers);
    if LOGIN_FAILURES.is_limited(&ip) {
        return json_error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many failed sign-in attempts from this address. Try again in 15 minutes.",
        );
    }
    // Desk is the only place passwords are checked.
    let mut matched = None;
    let url = format!(
        "{}/internal/auth/verify",
        state.desk_internal_url.trim_end_matches('/')
    );
    if let Ok(resp) = state
        .http
        .post(&url)
        .header(INTERNAL_SERVICE_KEY_HEADER, &state.internal_service_key)
        .json(&serde_json::json!({ "email": req.email.trim(), "password": req.password }))
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(u) = resp.json::<shared_models::DemoUser>().await {
                matched = Some(u);
            }
        }
    }

    let Some(user) = matched else {
        LOGIN_FAILURES.record(&ip);
        return json_error(StatusCode::UNAUTHORIZED, "Invalid staff credentials");
    };
    if !user.scopes.iter().any(|s| s.is_ticketing_scope()) {
        return json_error(
            StatusCode::FORBIDDEN,
            "Account lacks Desk intake privileges to access Incoming Drops Queue.",
        );
    }
    match sign_jwt(
        &state.jwt_secret,
        &user.email,
        &user.display_name,
        &user.role,
        user.scopes.clone(),
        GatewayKind::Desk,
        12,
    ) {
        Ok(token) => Json(serde_json::json!({
            "token": token,
            "user": { "email": user.email, "display_name": user.display_name, "role": user.role }
        }))
        .into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn upload_drop(
    State(state): State<DropState>,
    peer: Option<ConnectInfo<SocketAddr>>,
    headers: HeaderMap,
    mut multipart: Multipart,
) -> Response {
    // Uploading needs the same sign-in as Tracer Desk: a valid token for an account with Desk access.
    if let Err(resp) = extract_staff_claims(&headers, &state) {
        return resp;
    }
    // Even signed-in senders are capped per client so one sender cannot fill the staging disk.
    let ip = request_ip(peer, &headers);
    if !UPLOAD_LIMITER.try_acquire(&ip) {
        return json_error(
            StatusCode::TOO_MANY_REQUESTS,
            "Upload limit reached for this address. Please try again later or contact your case team.",
        );
    }
    let mut matter_code = String::new();
    let mut sender_name = String::new();
    let mut sender_email = String::new();
    let mut custodian_label = String::new();
    let mut collection_source = String::from("Email Archive (.eml / .pst / .msg)");
    let mut dedupe_preference = String::from("Global (Matter-Wide SHA-256)");
    let mut date_range_filter = String::from("All Dates");
    let mut confidentiality_tier = String::from("Confidential");
    let mut urgency = String::from("Standard");
    let mut deadline_date = String::new();
    let mut handling_notes = String::new();
    let mut hsm_key_ref = String::new();
    let mut source_timezone = String::from("UTC");
    let mut target_timezone = String::from("UTC");
    let mut denist_enabled = true;
    let mut ocr_enabled = true;
    let mut date_filter_scope = String::from("Family-Inclusive");
    let mut drop_intent = String::from("Initial Custodian Load");
    let mut subpoena_ref = String::new();
    let mut expected_item_count: i64 = 0;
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
            "hsm_key_ref" => hsm_key_ref = field.text().await.unwrap_or_default().trim().to_string(),
            "source_timezone" => source_timezone = field.text().await.unwrap_or_default().trim().to_string(),
            "target_timezone" => target_timezone = field.text().await.unwrap_or_default().trim().to_string(),
            "denist_enabled" => {
                let v = field.text().await.unwrap_or_default().trim().to_lowercase();
                denist_enabled = v != "false" && v != "0";
            }
            "ocr_enabled" => {
                let v = field.text().await.unwrap_or_default().trim().to_lowercase();
                ocr_enabled = v != "false" && v != "0";
            }
            "date_filter_scope" => date_filter_scope = field.text().await.unwrap_or_default().trim().to_string(),
            "drop_intent" => drop_intent = field.text().await.unwrap_or_default().trim().to_string(),
            "subpoena_ref" => subpoena_ref = field.text().await.unwrap_or_default().trim().to_string(),
            "expected_item_count" => {
                expected_item_count = field.text().await.unwrap_or_default().trim().parse().unwrap_or(0);
            }
            "file" | "files" => {
                let fname = sanitize_filename(field.file_name().unwrap_or("upload.bin"));
                if let Ok(bytes) = field.bytes().await {
                    uploads.push((fname, bytes.to_vec()));
                }
            }
            _ => {}
        }
    }

    if matter_code.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "Target Matter ID is required.");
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
        let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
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

    let drop_rec = DataDrop {
        drop_id: drop_id.clone(),
        matter_code: matter_code.clone(),
        sender_name: sender_name.clone(),
        sender_email: sender_email.clone(),
        custodian_label: custodian_label.clone(),
        collection_source: collection_source.clone(),
        dedupe_preference: dedupe_preference.clone(),
        date_range_filter: date_range_filter.clone(),
        confidentiality_tier: confidentiality_tier.clone(),
        urgency: urgency.clone(),
        deadline_date: deadline_date.clone(),
        handling_notes: handling_notes.clone(),
        hsm_key_ref: hsm_key_ref.clone(),
        source_timezone: source_timezone.clone(),
        target_timezone: target_timezone.clone(),
        denist_enabled,
        ocr_enabled,
        date_filter_scope: date_filter_scope.clone(),
        drop_intent: drop_intent.clone(),
        subpoena_ref: subpoena_ref.clone(),
        expected_item_count,
        file_count: file_entries.len() as i64,
        total_bytes,
        manifest_sha256: manifest_sha256.clone(),
        raw_path: raw_path.clone(),
        prep_path: prep_path.clone(),
        status: "AWAITING_INTAKE_REVIEW".into(),
        linked_ticket_id: None,
        created_at: created_at.clone(),
        files: file_entries.clone(),
    };

    let _ = fs::write(
        raw_dir.join("DROP_MANIFEST.json"),
        serde_json::to_string_pretty(&drop_rec).unwrap_or_default(),
    );

    {
        let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
        let res = conn.execute(
            r#"INSERT INTO data_drops
               (drop_id, matter_code, sender_name, sender_email, custodian_label, collection_source,
                dedupe_preference, date_range_filter, confidentiality_tier, urgency, deadline_date,
                handling_notes, hsm_key_ref, source_timezone, target_timezone, denist_enabled,
                ocr_enabled, date_filter_scope, drop_intent, subpoena_ref, expected_item_count,
                file_count, total_bytes, manifest_sha256, raw_path, prep_path, status, linked_ticket_id, created_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21,
                       ?22, ?23, ?24, ?25, ?26, 'AWAITING_INTAKE_REVIEW', NULL, ?27)"#,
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
                hsm_key_ref,
                source_timezone,
                target_timezone,
                if denist_enabled { 1 } else { 0 },
                if ocr_enabled { 1 } else { 0 },
                date_filter_scope,
                drop_intent,
                subpoena_ref,
                expected_item_count,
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
        hsm_key_ref: r.get(12)?,
        source_timezone: r.get(13)?,
        target_timezone: r.get(14)?,
        denist_enabled: r.get::<_, i64>(15)? != 0,
        ocr_enabled: r.get::<_, i64>(16)? != 0,
        date_filter_scope: r.get(17)?,
        drop_intent: r.get(18)?,
        subpoena_ref: r.get(19)?,
        expected_item_count: r.get(20)?,
        file_count: r.get(21)?,
        total_bytes: r.get(22)?,
        manifest_sha256: r.get(23)?,
        raw_path: r.get(24)?,
        prep_path: r.get(25)?,
        status: r.get(26)?,
        linked_ticket_id: r.get(27)?,
        created_at: r.get(28)?,
        files: Vec::new(),
    })
}

const SELECT_DROPS_SQL: &str = r#"
    SELECT drop_id, matter_code, sender_name, sender_email, custodian_label, collection_source,
           dedupe_preference, date_range_filter, confidentiality_tier, urgency, deadline_date,
           handling_notes, hsm_key_ref, source_timezone, target_timezone, denist_enabled,
           ocr_enabled, date_filter_scope, drop_intent, subpoena_ref, expected_item_count,
           file_count, total_bytes, manifest_sha256, raw_path, prep_path, status, linked_ticket_id, created_at
    FROM data_drops
"#;

async fn list_drops(State(state): State<DropState>, headers: HeaderMap) -> Response {
    if let Err(resp) = extract_staff_claims(&headers, &state) {
        return resp;
    }
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let mut stmt = match conn.prepare(&format!("{SELECT_DROPS_SQL} ORDER BY created_at DESC")) {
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

async fn get_drop(
    State(state): State<DropState>,
    headers: HeaderMap,
    AxumPath(drop_id): AxumPath<String>,
) -> Response {
    if let Err(resp) = extract_staff_claims(&headers, &state) {
        return resp;
    }
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let rec = conn
        .query_row(
            &format!("{SELECT_DROPS_SQL} WHERE drop_id = ?1"),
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

async fn convert_to_ticket(
    State(state): State<DropState>,
    headers: HeaderMap,
    AxumPath(drop_id): AxumPath<String>,
    Json(req): Json<ConvertToTicketRequest>,
) -> Response {
    let claims = match extract_staff_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let drop_rec = {
        let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
        conn.query_row(
            &format!("{SELECT_DROPS_SQL} WHERE drop_id = ?1"),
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

    let instructions = req.instructions.unwrap_or_default();
    let title = req.title.filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| format!("{} · {} ({} files)", d.custodian_label, d.drop_intent, d.file_count));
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
            "title": title,
            "assignee_email": req.assignee_email,
            "prep_path": d.prep_path,
            "description": format!(
                "{}\n\nDrop {} · {} files · {} bytes ({} | Subpoena Ref: {}). Custodian/Source Code: {}. TZ: {} -> {}. De-NIST: {}, OCR: {}, Dedupe: {}, Date Range: {} ({}). Confidentiality: {}. Raw Vault: {}. Prep Workspace: {}. Notes: {}",
                instructions, d.drop_id, d.file_count, d.total_bytes, d.collection_source,
                if d.subpoena_ref.is_empty() { "N/A" } else { &d.subpoena_ref },
                d.custodian_label, d.source_timezone, d.target_timezone,
                d.denist_enabled, d.ocr_enabled, d.dedupe_preference,
                d.date_range_filter, d.date_filter_scope, d.confidentiality_tier,
                d.raw_path, d.prep_path, d.handling_notes
            ),
            "priority": req.priority.unwrap_or_else(|| d.urgency.clone()),
            "due_date": req.due_date.unwrap_or(d.deadline_date),
            "operator_email": claims.email,
            "evidence_seal_no": d.drop_id,
            "source_sha256": d.manifest_sha256,
            "billing_code": req.billing_code.unwrap_or_default()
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
    let Some(ticket_id) = body.get("ticket_id").and_then(|v| v.as_str()).filter(|v| !v.is_empty()) else {
        return json_error(StatusCode::BAD_GATEWAY, "Desk did not return a ticket number.");
    };

    {
        let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
        if !matches!(conn.execute(
            "UPDATE data_drops SET status = 'TICKET_CREATED', linked_ticket_id = ?1 WHERE drop_id = ?2",
            params![ticket_id, drop_id],
        ), Ok(1)) {
            return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Ticket created. Retry to finish linking the Drop.");
        }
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
    let jwt_secret = shared_models::secret_from_env(
        "TRACER_JWT_SECRET",
        "JWT_SECRET",
        "tracer-dev-jwt-secret-change-in-prod",
    )
    .map_err(anyhow::Error::msg)?;
    let internal_key = shared_models::secret_from_env(
        "TRACER_INTERNAL_SERVICE_KEY",
        "INTERNAL_SERVICE_KEY",
        "tracer-dev-internal-key-change-in-prod",
    )
    .map_err(anyhow::Error::msg)?;
    let web_root = PathBuf::from(
        std::env::var("WEB_ROOT").unwrap_or_else(|_| "./web/drop".into()),
    );

    let conn = init_drop_db(&data_dir)?;
    let state = DropState {
        db: Arc::new(Mutex::new(conn)),
        staging_root: PathBuf::from(&data_dir),
        desk_internal_url: desk_url,
        jwt_secret,
        internal_service_key: internal_key,
        http: reqwest::Client::new(),
        demo_active: Arc::new(std::sync::atomic::AtomicBool::new(false)),
    };
    spawn_demo_mode_watch(state.http.clone(), state.desk_internal_url.clone(), state.demo_active.clone());

    let app = build_drop_router(state, Some(web_root));
    let addr = shared_models::bind_addr_from_env(port);
    tracing::info!("tracer Drop (transfer-gateway) listening on http://{addr}");
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use tower::ServiceExt;

    #[tokio::test]
    async fn unauthenticated_queue_access_blocked_with_401() {
        let dir = std::env::temp_dir().join(format!("tracer-drop-test-{}", uuid::Uuid::new_v4()));
        let conn = init_drop_db(&dir).unwrap();
        let state = DropState {
            db: Arc::new(Mutex::new(conn)),
            staging_root: dir,
            desk_internal_url: "http://127.0.0.1:4001".into(),
            jwt_secret: "secret".into(),
            internal_service_key: "svc".into(),
            http: reqwest::Client::new(),
            demo_active: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        };
        let app = build_drop_router(state, None);
        let resp = app
            .oneshot(Request::builder().uri("/api/drops").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
    }

    fn test_state(dir: std::path::PathBuf) -> DropState {
        let conn = init_drop_db(&dir).unwrap();
        DropState {
            db: Arc::new(Mutex::new(conn)),
            staging_root: dir,
            desk_internal_url: "http://127.0.0.1:4001".into(),
            jwt_secret: "secret".into(),
            internal_service_key: "svc".into(),
            http: reqwest::Client::new(),
            demo_active: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        }
    }

    fn upload_request(token: Option<&str>) -> Request<Body> {
        let boundary = "XBOUNDARYX";
        let body = format!(
            "--{b}\r\nContent-Disposition: form-data; name=\"matter_code\"\r\n\r\n1007\r\n--{b}--\r\n",
            b = boundary
        );
        let mut req = Request::builder()
            .method("POST")
            .uri("/api/drops")
            .header("content-type", format!("multipart/form-data; boundary={boundary}"));
        if let Some(t) = token {
            req = req.header("authorization", format!("Bearer {t}"));
        }
        req.body(Body::from(body)).unwrap()
    }

    #[tokio::test]
    async fn uploads_need_a_desk_login() {
        let dir = std::env::temp_dir().join(format!("tracer-drop-upload-{}", uuid::Uuid::new_v4()));
        let app = build_drop_router(test_state(dir.clone()), None);

        // No token, or a bad one: rejected before anything is read or written.
        let resp = app.clone().oneshot(upload_request(None)).await.unwrap();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
        let resp = app.clone().oneshot(upload_request(Some("not-a-token"))).await.unwrap();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);

        // A token without Desk access is refused.
        let no_desk = sign_jwt("secret", "x@example.com", "X", "Guest", vec![], GatewayKind::Desk, 1).unwrap();
        let resp = app.clone().oneshot(upload_request(Some(&no_desk))).await.unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);

        // A Desk account gets past the login check (this request is then rejected only for missing fields).
        let staff = sign_jwt(
            "secret", "sam@example.com", "Sam", "Administrator",
            vec![shared_models::Scope::AdminAll], GatewayKind::Desk, 1,
        )
        .unwrap();
        let resp = app.oneshot(upload_request(Some(&staff))).await.unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        assert!(!dir.join("DROP-2026-0001").exists());
    }
}
