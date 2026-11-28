use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use anyhow::Result;
use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use shared_models::{
    demo_users, sign_jwt, verify_jwt, Claims, GatewayKind, OperationalReceiptPayload,
    TicketValidationResponse, INTERNAL_SERVICE_KEY_HEADER,
};
use tower_http::cors::CorsLayer;
use tower_http::services::ServeDir;
use tracing_subscriber::EnvFilter;

#[derive(Clone)]
pub struct DeskState {
    pub db: Arc<Mutex<Connection>>,
    pub jwt_secret: String,
    pub internal_service_key: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Matter {
    pub matter_code: String,
    pub name: String,
    pub client: String,
    pub status: String,
    pub created_at: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Ticket {
    pub ticket_id: String,
    pub matter_code: String,
    pub title: String,
    pub category: String,
    pub description: String,
    pub status: String,
    pub requester_email: String,
    pub assignee_email: String,
    pub receipt_count: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct TicketComment {
    pub comment_id: i64,
    pub ticket_id: String,
    pub author_email: String,
    pub author_name: String,
    pub body: String,
    pub created_at: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct StoredReceipt {
    pub receipt_id: String,
    pub kind: String,
    pub ticket_id: String,
    pub reference_ticket_id: Option<String>,
    pub reference_operation_id: Option<String>,
    pub matter_code: String,
    pub operator_email: String,
    pub status: String,
    pub documents_processed: i64,
    pub documents_deduplicated: i64,
    pub exceptions_quarantined: i64,
    pub fields_mutated: i64,
    pub started_at: String,
    pub completed_at: String,
    pub received_at: String,
}

#[derive(Debug, Deserialize)]
struct LoginRequest {
    email: String,
    password: String,
}

#[derive(Debug, Serialize)]
struct LoginResponse {
    token: String,
    user: UserView,
}

#[derive(Debug, Serialize)]
struct UserView {
    email: String,
    display_name: String,
    role: String,
    scopes: Vec<shared_models::Scope>,
}

#[derive(Debug, Deserialize)]
struct InternalSyncMatterRequest {
    matter_code: String,
    name: String,
    client: String,
    operator_email: String,
}

#[derive(Debug, Deserialize)]
struct CreateTicketRequest {
    matter_code: String,
    title: String,
    category: String,
    description: String,
    assignee_email: Option<String>,
}

#[derive(Debug, Deserialize)]
struct UpdateTicketRequest {
    status: String,
}

#[derive(Debug, Deserialize)]
struct CreateCommentRequest {
    body: String,
}

#[derive(Debug, Serialize)]
struct DirectoryEntry {
    email: String,
    display_name: String,
    role: String,
    desk_access: bool,
    discovery_access: bool,
}

pub fn init_desk_db<P: AsRef<Path>>(data_dir: P) -> Result<Connection> {
    std::fs::create_dir_all(data_dir.as_ref())?;
    let db_path = data_dir.as_ref().join("tickets.db");
    let conn = Connection::open(db_path)?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "foreign_keys", "ON")?;

    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS matters (
            matter_code TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            client TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'Active',
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS tickets (
            ticket_id TEXT PRIMARY KEY,
            matter_code TEXT NOT NULL,
            title TEXT NOT NULL,
            category TEXT NOT NULL,
            description TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'Open',
            requester_email TEXT NOT NULL,
            assignee_email TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (matter_code) REFERENCES matters(matter_code)
        );

        CREATE TABLE IF NOT EXISTS ticket_comments (
            comment_id INTEGER PRIMARY KEY AUTOINCREMENT,
            ticket_id TEXT NOT NULL,
            author_email TEXT NOT NULL,
            author_name TEXT NOT NULL,
            body TEXT NOT NULL,
            created_at TEXT NOT NULL,
            FOREIGN KEY (ticket_id) REFERENCES tickets(ticket_id)
        );

        CREATE TABLE IF NOT EXISTS operational_receipts (
            receipt_id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            ticket_id TEXT NOT NULL,
            reference_ticket_id TEXT,
            reference_operation_id TEXT,
            matter_code TEXT NOT NULL,
            operator_email TEXT NOT NULL,
            status TEXT NOT NULL,
            documents_processed INTEGER NOT NULL,
            documents_deduplicated INTEGER NOT NULL,
            exceptions_quarantined INTEGER NOT NULL,
            fields_mutated INTEGER NOT NULL,
            started_at TEXT NOT NULL,
            completed_at TEXT NOT NULL,
            received_at TEXT NOT NULL
        );
        "#,
    )?;

    let matter_count: i64 = conn.query_row("SELECT COUNT(*) FROM matters", [], |r| r.get(0))?;
    if matter_count == 0 {
        let now = Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO matters (matter_code, name, client, status, created_at) VALUES (?1, ?2, ?3, 'Active', ?4)",
            params!["MAT-2026-ALPHA", "Apex Logistics v. Meridian", "Apex Logistics Inc.", now],
        )?;
        conn.execute(
            "INSERT INTO matters (matter_code, name, client, status, created_at) VALUES (?1, ?2, ?3, 'Active', ?4)",
            params!["MAT-2026-SEC", "SEC Inquiry — Q3 Rev", "Meridian Holdings", now],
        )?;

        conn.execute(
            r#"INSERT INTO tickets
               (ticket_id, matter_code, title, category, description, status, requester_email, assignee_email, created_at, updated_at)
               VALUES (?1, ?2, ?3, ?4, ?5, 'Open', ?6, ?7, ?8, ?8)"#,
            params![
                "TKT-1001",
                "MAT-2026-ALPHA",
                "Ingest Custodian Drop #1 (Finance & Executives)",
                "Ingestion",
                "Load initial email and attachment collection for Q4 contract dispute. Quarantine corrupted files and log deduplication totals.",
                "pm@ops.local",
                "litsupport@tracerlegal.com",
                now
            ],
        )?;
        conn.execute(
            r#"INSERT INTO tickets
               (ticket_id, matter_code, title, category, description, status, requester_email, assignee_email, created_at, updated_at)
               VALUES (?1, ?2, ?3, ?4, ?5, 'Open', ?6, ?7, ?8, ?8)"#,
            params![
                "TKT-1002",
                "MAT-2026-ALPHA",
                "Apply Custodian & Confidentiality Metadata Overlay",
                "Metadata Overlay",
                "Apply updated privilege and custodian tags from counsel spreadsheet. Record exact old_value -> new_value diffs.",
                "pm@ops.local",
                "litsupport@tracerlegal.com",
                now
            ],
        )?;
        conn.execute(
            r#"INSERT INTO tickets
               (ticket_id, matter_code, title, category, description, status, requester_email, assignee_email, created_at, updated_at)
               VALUES (?1, ?2, ?3, ?4, ?5, 'Open', ?6, ?7, ?8, ?8)"#,
            params![
                "TKT-1003",
                "MAT-2026-ALPHA",
                "Metadata Remediation & Rollback (Standby)",
                "Rollback",
                "Authorized remediation ticket for deterministic 1-click rollback if any overlay batch requires reversal.",
                "admin@tracerlegal.com",
                "litsupport@tracerlegal.com",
                now
            ],
        )?;
    }

    Ok(conn)
}

pub fn build_desk_router(state: DeskState, web_root: Option<PathBuf>) -> Router {
    let api = Router::new()
        .route("/health", get(health))
        .route("/api/auth/login", post(login))
        .route("/api/auth/me", get(me))
        .route("/api/matters", get(list_matters))
        .route("/api/tickets", get(list_tickets).post(create_ticket))
        .route("/api/tickets/:ticket_id", patch(update_ticket))
        .route(
            "/api/tickets/:ticket_id/comments",
            get(list_comments).post(create_comment),
        )
        .route("/api/receipts", get(list_receipts))
        .route("/api/directory", get(list_directory))
        .route(
            "/internal/tickets/:ticket_id/validate",
            get(internal_validate_ticket),
        )
        .route("/internal/receipts", post(internal_ingest_receipt))
        .route("/internal/matters", post(internal_sync_matter))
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

fn extract_desk_claims(headers: &HeaderMap, secret: &str) -> Result<Claims, Response> {
    let auth = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .ok_or_else(|| json_error(StatusCode::UNAUTHORIZED, "Missing Bearer token"))?;

    let claims = verify_jwt(secret, auth)
        .map_err(|_| json_error(StatusCode::UNAUTHORIZED, "Invalid or expired JWT"))?;

    if !claims.has_desk_access() {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "Access denied: Discovery-only accounts cannot access tracer Desk.",
        ));
    }
    Ok(claims)
}

fn verify_internal_key(headers: &HeaderMap, expected: &str) -> Result<(), Response> {
    let provided = headers
        .get(INTERNAL_SERVICE_KEY_HEADER)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if provided != expected || expected.is_empty() {
        return Err(json_error(
            StatusCode::UNAUTHORIZED,
            "Invalid X-Internal-Service-Key",
        ));
    }
    Ok(())
}

async fn health() -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "service": "ticketing-gateway",
        "app": "tracer Desk",
        "isolation": "zero-evidence-access",
        "status": "ok"
    }))
}

async fn login(State(state): State<DeskState>, Json(req): Json<LoginRequest>) -> Response {
    let user = demo_users()
        .into_iter()
        .find(|u| u.email.eq_ignore_ascii_case(req.email.trim()) && u.password == req.password);

    let Some(user) = user else {
        return json_error(StatusCode::UNAUTHORIZED, "Invalid work email or password");
    };

    if !user.scopes.iter().any(|s| s.is_ticketing_scope()) {
        return json_error(
            StatusCode::FORBIDDEN,
            "Account is Discovery-only and blocked from tracer Desk (403 Forbidden).",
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
        Ok(token) => Json(LoginResponse {
            token,
            user: UserView {
                email: user.email,
                display_name: user.display_name,
                role: user.role,
                scopes: user.scopes,
            },
        })
        .into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn me(State(state): State<DeskState>, headers: HeaderMap) -> Response {
    match extract_desk_claims(&headers, &state.jwt_secret) {
        Ok(c) => Json(UserView {
            email: c.email,
            display_name: c.display_name,
            role: c.role,
            scopes: c.scopes,
        })
        .into_response(),
        Err(resp) => resp,
    }
}

async fn list_matters(State(state): State<DeskState>, headers: HeaderMap) -> Response {
    if let Err(resp) = extract_desk_claims(&headers, &state.jwt_secret) {
        return resp;
    }
    let conn = state.db.lock().unwrap();
    let mut stmt = match conn.prepare(
        "SELECT matter_code, name, client, status, created_at FROM matters ORDER BY created_at DESC",
    ) {
        Ok(s) => s,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    let rows = stmt
        .query_map([], |r| {
            Ok(Matter {
                matter_code: r.get(0)?,
                name: r.get(1)?,
                client: r.get(2)?,
                status: r.get(3)?,
                created_at: r.get(4)?,
            })
        })
        .and_then(|m| m.collect::<std::result::Result<Vec<_>, _>>());

    match rows {
        Ok(list) => Json(list).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn list_tickets(State(state): State<DeskState>, headers: HeaderMap) -> Response {
    if let Err(resp) = extract_desk_claims(&headers, &state.jwt_secret) {
        return resp;
    }
    let conn = state.db.lock().unwrap();
    let mut stmt = match conn.prepare(
        r#"SELECT t.ticket_id, t.matter_code, t.title, t.category, t.description, t.status,
                  t.requester_email, t.assignee_email,
                  (SELECT COUNT(*) FROM operational_receipts r
                   WHERE r.ticket_id = t.ticket_id OR r.reference_ticket_id = t.ticket_id) AS receipt_count,
                  t.created_at, t.updated_at
           FROM tickets t
           ORDER BY t.ticket_id ASC"#,
    ) {
        Ok(s) => s,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    let rows = stmt
        .query_map([], |r| {
            Ok(Ticket {
                ticket_id: r.get(0)?,
                matter_code: r.get(1)?,
                title: r.get(2)?,
                category: r.get(3)?,
                description: r.get(4)?,
                status: r.get(5)?,
                requester_email: r.get(6)?,
                assignee_email: r.get(7)?,
                receipt_count: r.get(8)?,
                created_at: r.get(9)?,
                updated_at: r.get(10)?,
            })
        })
        .and_then(|m| m.collect::<std::result::Result<Vec<_>, _>>());

    match rows {
        Ok(list) => Json(list).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn create_ticket(
    State(state): State<DeskState>,
    headers: HeaderMap,
    Json(req): Json<CreateTicketRequest>,
) -> Response {
    let claims = match extract_desk_claims(&headers, &state.jwt_secret) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let conn = state.db.lock().unwrap();
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM tickets", [], |r| r.get(0))
        .unwrap_or(0);
    let ticket_id = format!("TKT-{}", 1001 + count);
    let now = Utc::now().to_rfc3339();
    let assignee = req
        .assignee_email
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "litsupport@tracerlegal.com".into());

    let res = conn.execute(
        r#"INSERT INTO tickets
           (ticket_id, matter_code, title, category, description, status, requester_email, assignee_email, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, 'Open', ?6, ?7, ?8, ?8)"#,
        params![
            ticket_id,
            req.matter_code,
            req.title,
            req.category,
            req.description,
            claims.email,
            assignee,
            now
        ],
    );
    match res {
        Ok(_) => (
            StatusCode::CREATED,
            Json(Ticket {
                ticket_id,
                matter_code: req.matter_code,
                title: req.title,
                category: req.category,
                description: req.description,
                status: "Open".into(),
                requester_email: claims.email,
                assignee_email: assignee,
                receipt_count: 0,
                created_at: now.clone(),
                updated_at: now,
            }),
        )
            .into_response(),
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn update_ticket(
    State(state): State<DeskState>,
    headers: HeaderMap,
    AxumPath(ticket_id): AxumPath<String>,
    Json(req): Json<UpdateTicketRequest>,
) -> Response {
    if let Err(resp) = extract_desk_claims(&headers, &state.jwt_secret) {
        return resp;
    }
    let valid_status = matches!(req.status.as_str(), "Open" | "In Progress" | "Closed");
    if !valid_status {
        return json_error(StatusCode::BAD_REQUEST, "Invalid ticket status");
    }
    let conn = state.db.lock().unwrap();
    let now = Utc::now().to_rfc3339();
    match conn.execute(
        "UPDATE tickets SET status = ?1, updated_at = ?2 WHERE ticket_id = ?3",
        params![req.status, now, ticket_id],
    ) {
        Ok(0) => json_error(StatusCode::NOT_FOUND, "Ticket not found"),
        Ok(_) => Json(serde_json::json!({ "ticket_id": ticket_id, "status": req.status }))
            .into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn list_comments(
    State(state): State<DeskState>,
    headers: HeaderMap,
    AxumPath(ticket_id): AxumPath<String>,
) -> Response {
    if let Err(resp) = extract_desk_claims(&headers, &state.jwt_secret) {
        return resp;
    }
    let conn = state.db.lock().unwrap();
    let mut stmt = match conn.prepare(
        "SELECT comment_id, ticket_id, author_email, author_name, body, created_at FROM ticket_comments WHERE ticket_id = ?1 ORDER BY comment_id ASC",
    ) {
        Ok(s) => s,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    let rows = stmt
        .query_map(params![ticket_id], |r| {
            Ok(TicketComment {
                comment_id: r.get(0)?,
                ticket_id: r.get(1)?,
                author_email: r.get(2)?,
                author_name: r.get(3)?,
                body: r.get(4)?,
                created_at: r.get(5)?,
            })
        })
        .and_then(|m| m.collect::<std::result::Result<Vec<_>, _>>());

    match rows {
        Ok(list) => Json(list).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn create_comment(
    State(state): State<DeskState>,
    headers: HeaderMap,
    AxumPath(ticket_id): AxumPath<String>,
    Json(req): Json<CreateCommentRequest>,
) -> Response {
    let claims = match extract_desk_claims(&headers, &state.jwt_secret) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let conn = state.db.lock().unwrap();
    let now = Utc::now().to_rfc3339();
    match conn.execute(
        "INSERT INTO ticket_comments (ticket_id, author_email, author_name, body, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![ticket_id, claims.email, claims.display_name, req.body, now],
    ) {
        Ok(_) => {
            let id = conn.last_insert_rowid();
            (
                StatusCode::CREATED,
                Json(TicketComment {
                    comment_id: id,
                    ticket_id,
                    author_email: claims.email,
                    author_name: claims.display_name,
                    body: req.body,
                    created_at: now,
                }),
            )
                .into_response()
        }
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn list_receipts(State(state): State<DeskState>, headers: HeaderMap) -> Response {
    if let Err(resp) = extract_desk_claims(&headers, &state.jwt_secret) {
        return resp;
    }
    let conn = state.db.lock().unwrap();
    let mut stmt = match conn.prepare(
        r#"SELECT receipt_id, kind, ticket_id, reference_ticket_id, reference_operation_id,
                  matter_code, operator_email, status, documents_processed, documents_deduplicated,
                  exceptions_quarantined, fields_mutated, started_at, completed_at, received_at
           FROM operational_receipts ORDER BY received_at DESC"#,
    ) {
        Ok(s) => s,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    let rows = stmt
        .query_map([], |r| {
            Ok(StoredReceipt {
                receipt_id: r.get(0)?,
                kind: r.get(1)?,
                ticket_id: r.get(2)?,
                reference_ticket_id: r.get(3)?,
                reference_operation_id: r.get(4)?,
                matter_code: r.get(5)?,
                operator_email: r.get(6)?,
                status: r.get(7)?,
                documents_processed: r.get(8)?,
                documents_deduplicated: r.get(9)?,
                exceptions_quarantined: r.get(10)?,
                fields_mutated: r.get(11)?,
                started_at: r.get(12)?,
                completed_at: r.get(13)?,
                received_at: r.get(14)?,
            })
        })
        .and_then(|m| m.collect::<std::result::Result<Vec<_>, _>>());

    match rows {
        Ok(list) => Json(list).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn list_directory(State(state): State<DeskState>, headers: HeaderMap) -> Response {
    if let Err(resp) = extract_desk_claims(&headers, &state.jwt_secret) {
        return resp;
    }
    let entries: Vec<DirectoryEntry> = demo_users()
        .into_iter()
        .map(|u| DirectoryEntry {
            email: u.email,
            display_name: u.display_name,
            role: u.role,
            desk_access: u.scopes.iter().any(|s| s.is_ticketing_scope()),
            discovery_access: u.scopes.iter().any(|s| s.is_data_scope()),
        })
        .collect();
    Json(entries).into_response()
}

async fn internal_sync_matter(
    State(state): State<DeskState>,
    headers: HeaderMap,
    Json(req): Json<InternalSyncMatterRequest>,
) -> Response {
    if let Err(resp) = verify_internal_key(&headers, &state.internal_service_key) {
        return resp;
    }
    let conn = state.db.lock().unwrap();
    let now = Utc::now().to_rfc3339();
    let _ = conn.execute(
        "INSERT OR IGNORE INTO matters (matter_code, name, client, status, created_at) VALUES (?1, ?2, ?3, 'Active', ?4)",
        params![req.matter_code, req.name, req.client, now],
    );
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM tickets", [], |r| r.get(0))
        .unwrap_or(0);
    let ticket_id = format!("TKT-{}", 1001 + count);
    let _ = conn.execute(
        r#"INSERT INTO tickets
           (ticket_id, matter_code, title, category, description, status, requester_email, assignee_email, created_at, updated_at)
           VALUES (?1, ?2, ?3, 'Ingestion', ?4, 'Open', ?5, ?5, ?6, ?6)"#,
        params![
            ticket_id,
            req.matter_code,
            format!("Initial Evidence Ingestion — {}", req.name),
            format!("Auto-authorized initial ingestion ticket for Matter #{} ({}).", req.matter_code, req.name),
            req.operator_email,
            now
        ],
    );
    (
        StatusCode::CREATED,
        Json(serde_json::json!({ "matter_code": req.matter_code, "initial_ticket_id": ticket_id })),
    )
        .into_response()
}

async fn internal_validate_ticket(
    State(state): State<DeskState>,
    headers: HeaderMap,
    AxumPath(ticket_id): AxumPath<String>,
) -> Response {
    if let Err(resp) = verify_internal_key(&headers, &state.internal_service_key) {
        return resp;
    }
    let conn = state.db.lock().unwrap();
    let row: Option<(String, String)> = conn
        .query_row(
            "SELECT matter_code, status FROM tickets WHERE ticket_id = ?1",
            params![ticket_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .unwrap_or(None);

    match row {
        Some((matter_code, status)) if status != "Closed" => Json(TicketValidationResponse {
            valid: true,
            ticket_id,
            matter_code: Some(matter_code),
            status: Some(status),
            reason: None,
        })
        .into_response(),
        Some((matter_code, status)) => Json(TicketValidationResponse {
            valid: false,
            ticket_id,
            matter_code: Some(matter_code),
            status: Some(status),
            reason: Some("Ticket is Closed; mutations require an Open or In Progress ticket.".into()),
        })
        .into_response(),
        None => Json(TicketValidationResponse {
            valid: false,
            ticket_id,
            matter_code: None,
            status: None,
            reason: Some("Ticket ID not found in tracer Desk.".into()),
        })
        .into_response(),
    }
}

async fn internal_ingest_receipt(
    State(state): State<DeskState>,
    headers: HeaderMap,
    Json(payload): Json<OperationalReceiptPayload>,
) -> Response {
    if let Err(resp) = verify_internal_key(&headers, &state.internal_service_key) {
        return resp;
    }
    let conn = state.db.lock().unwrap();
    let kind_str = serde_json::to_string(&payload.kind)
        .unwrap_or_default()
        .trim_matches('"')
        .to_string();
    let status_str = serde_json::to_string(&payload.status)
        .unwrap_or_default()
        .trim_matches('"')
        .to_string();
    let now = Utc::now().to_rfc3339();

    let res = conn.execute(
        r#"INSERT OR REPLACE INTO operational_receipts
           (receipt_id, kind, ticket_id, reference_ticket_id, reference_operation_id,
            matter_code, operator_email, status, documents_processed, documents_deduplicated,
            exceptions_quarantined, fields_mutated, started_at, completed_at, received_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)"#,
        params![
            payload.receipt_id,
            kind_str,
            payload.ticket_id,
            payload.reference_ticket_id,
            payload.reference_operation_id,
            payload.matter_code,
            payload.operator_email,
            status_str,
            payload.documents_processed as i64,
            payload.documents_deduplicated as i64,
            payload.exceptions_quarantined as i64,
            payload.fields_mutated as i64,
            payload.started_at.to_rfc3339(),
            payload.completed_at.to_rfc3339(),
            now
        ],
    );

    match res {
        Ok(_) => (
            StatusCode::ACCEPTED,
            Json(serde_json::json!({ "accepted": true, "receipt_id": payload.receipt_id })),
        )
            .into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env().add_directive("info".parse()?))
        .init();

    let port: u16 = std::env::var("TICKETING_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(4001);
    let data_dir = std::env::var("TICKETING_DATA_DIR").unwrap_or_else(|_| "./data/ticketing".into());
    let jwt_secret = std::env::var("TRACER_JWT_SECRET")
        .unwrap_or_else(|_| "tracer-dev-jwt-secret-change-in-prod".into());
    let internal_key = std::env::var("TRACER_INTERNAL_SERVICE_KEY")
        .unwrap_or_else(|_| "tracer-dev-internal-key-change-in-prod".into());
    let web_root = PathBuf::from(
        std::env::var("WEB_ROOT").unwrap_or_else(|_| "./web/ticketing".into()),
    );

    let conn = init_desk_db(&data_dir)?;
    let state = DeskState {
        db: Arc::new(Mutex::new(conn)),
        jwt_secret,
        internal_service_key: internal_key,
    };

    let app = build_desk_router(state, Some(web_root));
    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    tracing::info!("tracer Desk (ticketing-gateway) listening on http://{addr}");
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
    async fn discovery_only_user_blocked_with_403_on_desk() {
        let dir = std::env::temp_dir().join(format!("tracer-desk-test-{}", uuid::Uuid::new_v4()));
        let conn = init_desk_db(&dir).unwrap();
        let state = DeskState {
            db: Arc::new(Mutex::new(conn)),
            jwt_secret: "secret".into(),
            internal_service_key: "svc-key".into(),
        };
        let app = build_desk_router(state, None);

        let resp = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/auth/login")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        r#"{"email":"reviewer@vault.local","password":"tracer-demo"}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
    }
}
