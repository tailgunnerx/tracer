use std::collections::HashSet;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use anyhow::Result;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Multipart, Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post, put};
use axum::{Json, Router};
use ediscovery_engine::{
    CreateGridViewInput, CreateMatterInput, CreateProductionInput, DedupeScope, IngestionOptions, MatterRef,
    OverlayRowInput, PurgeScope, SearchQuery, SettingWriter, UpsertMatterMemberInput, VaultEngine,
};
use serde::{Deserialize, Serialize};
use shared_models::{
    sign_jwt, verify_jwt, Claims, GatewayKind, OperationalReceiptPayload, Scope,
    TicketValidationResponse, INTERNAL_SERVICE_KEY_HEADER,
};
use tower_http::cors::CorsLayer;
use tower_http::services::ServeDir;
use tracing_subscriber::EnvFilter;

#[derive(Clone)]
pub struct DiscoveryState {
    pub engine: Arc<VaultEngine>,
    pub jwt_secret: String,
    pub internal_service_key: String,
    pub desk_internal_url: String,
    pub http: reqwest::Client,
    pub timeline_exhibits_dir: PathBuf,
    /// Whether Desk reports demo mode; see `spawn_demo_mode_watch`.
    pub demo_active: Arc<std::sync::atomic::AtomicBool>,
}

#[derive(Debug, Deserialize)]
struct LoginRequest {
    email: String,
    password: String,
}

#[derive(Debug, Serialize)]
struct UserView {
    email: String,
    display_name: String,
    role: String,
    scopes: Vec<shared_models::Scope>,
}

#[derive(Debug, Serialize)]
struct LoginResponse {
    token: String,
    user: UserView,
}

#[derive(Debug, Deserialize)]
struct FilterParams {
    matter_code: Option<String>,
}

#[derive(Debug, Deserialize)]
struct WsAuthQuery {
    token: Option<String>,
}

#[derive(Debug, Deserialize)]
struct UpdateMatterArchiveRequest {
    archived: bool,
}

#[derive(Debug, Deserialize)]
struct RetryExceptionRequest {
    password: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ApplyOverlayRequest {
    ticket_id: String,
    matter_code: String,
    description: String,
    rows: Vec<OverlayRowInput>,
}

#[derive(Debug, Deserialize)]
struct RollbackOverlayRequest {
    remediation_ticket_id: String,
}

#[derive(Debug, Deserialize)]
struct JsonIngestFile {
    filename: String,
    content_utf8: String,
}

#[derive(Debug, Deserialize)]
struct IngestFromDropRequest {
    drop_id: String,
    ticket_id: String,
    matter_code: String,
    custodian: String,
    denist_enabled: Option<bool>,
    dedupe_scope: Option<DedupeScope>,
    control_prefix: Option<String>,
}

#[derive(Debug, Deserialize)]
struct JsonIngestRequest {
    ticket_id: String,
    matter_code: String,
    custodian: String,
    denist_enabled: Option<bool>,
    dedupe_scope: Option<DedupeScope>,
    control_prefix: Option<String>,
    files: Vec<JsonIngestFile>,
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

pub fn build_discovery_router(state: DiscoveryState, web_root: Option<PathBuf>) -> Router {
    let api = Router::new()
        .route("/health", get(health))
        .route("/api/system/tools", get(system_tools))
        .route("/ws/logs", get(ws_logs_handler))
        .route("/api/auth/login", post(login))
        .route("/api/admin/login-history", get(list_login_history))
        .route("/api/auth/me", get(me))
        .route("/api/setup/status", get(setup_status))
        .route("/api/admin/switch-to-production", post(switch_to_production))
        .route("/api/matters", get(list_matters).post(create_matter))
        .route("/api/matters/next-id", get(next_matter_id))
        .route("/api/matters/:matter_id", patch(update_matter_archive))
        .route(
            "/api/matters/:matter_code/members",
            get(list_matter_members).post(upsert_matter_member),
        )
        .route(
            "/api/matters/:matter_code/members/:member_id",
            delete(delete_matter_member),
        )
        .route("/api/matters/:matter_code/access-history", get(matter_access_history))
        .route(
            "/api/matters/:matter_code/search-term-reports",
            get(list_search_term_reports).post(create_search_term_report),
        )
        .route(
            "/api/matters/:matter_code/search-term-reports/:report_id",
            get(get_search_term_report)
                .put(update_search_term_report)
                .delete(delete_search_term_report),
        )
        .route(
            "/api/matters/:matter_code/search-term-report-audit",
            get(list_search_term_report_audit),
        )
        .route(
            "/api/matters/:matter_code/search-term-reports/:report_id/use",
            post(record_search_term_report_use),
        )
        .route("/api/matter-modules", get(list_matter_modules))
        .route("/api/matters/:matter_code/settings", get(get_matter_settings))
        .route("/api/matters/:matter_code/settings/:key", put(put_matter_setting))
        .route("/api/matters/:matter_code/purge", post(purge_matter_documents))
        .route("/api/matters/:matter_code/purge-audit", get(list_purge_audit))
        .route("/api/documents", get(list_documents))
        .route("/api/documents/:doc_id", get(get_document))
        .route("/api/documents/:doc_id/family", get(get_document_family))
        .route("/api/documents/:doc_id/pdf", get(export_document_pdf))
        .route("/api/documents/:doc_id/native", get(get_document_native))
        .route("/api/documents/:doc_id/render-image", post(render_document_image))
        .route("/api/documents/:doc_id/ocr", post(ocr_document))
        .route("/api/documents/:doc_id/image-preview", get(get_document_image_preview))
        .route("/api/documents/:doc_id/image-tiff", get(get_document_image_tiff))
        .route("/api/documents/:doc_id/production-tag", post(set_doc_production_tag))
        .route("/api/filters", get(get_filters))
        .route("/api/eca", get(get_eca))
        .route("/api/eca/promote", post(eca_promote))
        .route("/api/productions/concordance", get(export_concordance))
        .route("/api/productions/tagged", get(list_production_tagged))
        .route("/api/productions", get(list_productions).post(create_production))
        // Embedded Document Review Workflow Subsystem (Phases 1-4)
        .route("/api/review/layouts", get(list_review_layouts))
        .route("/api/review/queues", get(list_review_queues).post(create_review_queue))
        .route("/api/review/queues/:queue_id/status", patch(update_review_queue_status))
        .route("/api/review/queues/:queue_id/batches", get(list_review_batches))
        .route("/api/review/queues/:queue_id/next", post(next_linear_queue_doc))
        .route("/api/review/batches/:batch_id/checkout", post(checkout_review_batch))
        .route("/api/review/batches/:batch_id/checkin", post(checkin_review_batch))
        .route("/api/review/documents/:doc_id/code", post(code_document_workflow))
        .route("/api/review/audit", post(record_review_audit))
        .route("/api/review/metrics", get(get_review_metrics))
        .route("/api/productions/:prod_id/image", post(image_production))
        .route("/api/productions/:prod_id/counsel-qc", post(approve_production_qc))
        .route("/api/productions/:prod_id/run", post(run_production))
        .route("/api/productions/:prod_id/opt", get(export_production_opt))
        .route("/api/productions/:prod_id/csv", get(export_production_csv))
        .route("/api/productions/:prod_id/package", get(export_production_package))
        .route("/api/views", get(list_views).post(create_view))
        .route("/api/views/:view_id", delete(delete_view))
        .route("/api/batches", get(list_batches))
        .route("/api/batches/:batch_id/publish", post(publish_batch))
        .route("/api/exceptions", get(list_exceptions))
        .route("/api/exceptions/:exception_id/retry", post(retry_exception))
        .route("/api/ingest", post(ingest_multipart))
        .route("/api/ingest/json", post(ingest_json))
        .route("/api/ingest/from-drop", post(ingest_from_drop))
        .route("/api/jobs", get(list_jobs))
        .route("/api/jobs/:job_id", get(get_job))
        .route("/api/overlays", get(list_overlays).post(apply_overlay))
        .route("/api/overlays/:overlay_id/rollback", post(rollback_overlay))
        // Standalone Air-Gapped Timeline Exhibit Vault (zero queries to Discovery documents/blobs)
        .route(
            "/api/timeline/exhibits",
            get(list_timeline_exhibits).post(upload_timeline_exhibit),
        )
        .route(
            "/api/timeline/exhibits/:matter_code/:exhibit_id/file",
            get(get_timeline_exhibit_file),
        )
        .route(
            "/api/timeline/exhibits/:matter_code/:exhibit_id",
            delete(delete_timeline_exhibit),
        )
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

/// Run a synchronous engine call (SQLite, Tantivy, imaging, OCR) on the blocking thread pool so
/// it does not stall the async workers that serve every other request.
async fn run_blocking<T, F>(state: &DiscoveryState, f: F) -> T
where
    T: Send + 'static,
    F: FnOnce(&VaultEngine) -> T + Send + 'static,
{
    let engine = state.engine.clone();
    match tokio::task::spawn_blocking(move || f(&engine)).await {
        Ok(v) => v,
        Err(e) => std::panic::resume_unwind(e.into_panic()),
    }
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

fn extract_discovery_claims(headers: &HeaderMap, state: &DiscoveryState) -> Result<Claims, Response> {
    let auth = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .ok_or_else(|| json_error(StatusCode::UNAUTHORIZED, "Missing Bearer token"))?;

    let claims = verify_jwt(&state.jwt_secret, auth)
        .map_err(|_| json_error(StatusCode::UNAUTHORIZED, "Invalid or expired JWT"))?;

    if demo_session_ended(&claims, &state.demo_active) {
        return Err(json_error(
            StatusCode::UNAUTHORIZED,
            "Demo accounts are turned off on this server. Sign in with your own account.",
        ));
    }

    if !claims.has_discovery_access() {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "Access denied: Ticketing-only JWT lacks data:* scope for tracer Discovery (403 Forbidden).",
        ));
    }
    Ok(claims)
}

/// What a request needs to be allowed to do on a matter.
#[derive(Debug, Clone, Copy)]
enum MatterPerm {
    View,
    Code,
    ExportPdf,
    ManageUsers,
}

impl MatterPerm {
    fn label(self) -> &'static str {
        match self {
            MatterPerm::View => "view",
            MatterPerm::Code => "coding",
            MatterPerm::ExportPdf => "export",
            MatterPerm::ManageUsers => "user-management",
        }
    }
}

/// Matter-level authorization. Administrators (`admin:all`) may act on every matter; everyone
/// else needs a `matter_members` row for the matter with the requested permission.
fn require_matter(
    state: &DiscoveryState,
    claims: &Claims,
    matter_code: &str,
    perm: MatterPerm,
) -> Result<(), Response> {
    if claims.has_scope(Scope::AdminAll) {
        return Ok(());
    }
    let access = state
        .engine
        .matter_access(matter_code.trim(), &claims.email)
        .map_err(|e| json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let allowed = access.is_some_and(|a| {
        a.can_view
            && match perm {
                MatterPerm::View => true,
                MatterPerm::Code => a.can_code,
                MatterPerm::ExportPdf => a.can_export_pdf,
                MatterPerm::ManageUsers => a.can_manage_users,
            }
    });
    if allowed {
        Ok(())
    } else {
        Err(json_error(
            StatusCode::FORBIDDEN,
            format!(
                "You do not have {} access to Matter #{}. Ask a matter administrator to add you.",
                perm.label(),
                matter_code.trim()
            ),
        ))
    }
}

/// Authorize access to a record (document, production, batch, ...) through the matter it
/// belongs to. Administrators skip the lookup so the handler can report its own 404.
fn require_record(
    state: &DiscoveryState,
    claims: &Claims,
    kind: MatterRef,
    id: &str,
    perm: MatterPerm,
) -> Result<(), Response> {
    if claims.has_scope(Scope::AdminAll) {
        return Ok(());
    }
    let matter_code = state
        .engine
        .matter_code_of(kind, id)
        .map_err(|e| json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .ok_or_else(|| json_error(StatusCode::NOT_FOUND, "Record not found"))?;
    require_matter(state, claims, &matter_code, perm)
}

/// Matter codes the caller may see: `None` for administrators (no restriction).
fn viewable_matters(
    state: &DiscoveryState,
    claims: &Claims,
) -> Result<Option<HashSet<String>>, Response> {
    if claims.has_scope(Scope::AdminAll) {
        return Ok(None);
    }
    state
        .engine
        .viewable_matter_codes(&claims.email)
        .map(Some)
        .map_err(|e| json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
}

/// For list endpoints with an optional `matter_code` filter: check the named matter, or for a
/// non-admin with no filter return the set of matters to keep.
fn scope_list_to_matters(
    state: &DiscoveryState,
    claims: &Claims,
    matter_code: Option<&str>,
) -> Result<Option<HashSet<String>>, Response> {
    match matter_code.map(str::trim).filter(|m| !m.is_empty()) {
        Some(mc) => require_matter(state, claims, mc, MatterPerm::View).map(|_| None),
        None => viewable_matters(state, claims),
    }
}

/// Aggregate endpoints (facets, ECA, exports) need an explicit matter for non-admins.
fn require_matter_param(
    state: &DiscoveryState,
    claims: &Claims,
    matter_code: Option<&str>,
    perm: MatterPerm,
) -> Result<(), Response> {
    match matter_code.map(str::trim).filter(|m| !m.is_empty()) {
        Some(mc) => require_matter(state, claims, mc, perm),
        None if claims.has_scope(Scope::AdminAll) => Ok(()),
        None => Err(json_error(StatusCode::BAD_REQUEST, "matter_code is required.")),
    }
}

/// Serialize a list and drop items whose `key` field is not in `allowed` (when restricted).
fn filter_items_by_matter<T: Serialize>(
    items: Vec<T>,
    allowed: &Option<HashSet<String>>,
    key: &str,
) -> Response {
    let Some(allowed) = allowed else {
        return Json(items).into_response();
    };
    let kept: Vec<serde_json::Value> = items
        .into_iter()
        .filter_map(|item| serde_json::to_value(item).ok())
        .filter(|v| {
            v.get(key)
                .and_then(|m| m.as_str())
                .is_some_and(|m| allowed.contains(m))
        })
        .collect();
    Json(kept).into_response()
}

async fn validate_open_ticket(
    state: &DiscoveryState,
    ticket_id: &str,
) -> Result<TicketValidationResponse, Response> {
    if ticket_id.trim().is_empty() {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "An open Ticket ID from tracer Desk is required for all Vault mutations.",
        ));
    }
    let url = format!(
        "{}/internal/tickets/{}/validate",
        state.desk_internal_url.trim_end_matches('/'),
        ticket_id.trim()
    );
    let resp = state
        .http
        .get(&url)
        .header(INTERNAL_SERVICE_KEY_HEADER, &state.internal_service_key)
        .send()
        .await
        .map_err(|e| {
            json_error(
                StatusCode::BAD_GATEWAY,
                format!("Could not reach tracer Desk to validate ticket {ticket_id}: {e}"),
            )
        })?;

    if !resp.status().is_success() {
        return Err(json_error(
            StatusCode::BAD_GATEWAY,
            format!("tracer Desk rejected ticket validation with HTTP {}", resp.status()),
        ));
    }

    let body: TicketValidationResponse = resp.json().await.map_err(|e| {
        json_error(
            StatusCode::BAD_GATEWAY,
            format!("Invalid ticket validation response: {e}"),
        )
    })?;

    if !body.valid {
        return Err(json_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            body.reason
                .unwrap_or_else(|| format!("Ticket {ticket_id} is not valid or not open.")),
        ));
    }
    Ok(body)
}

async fn push_receipt_to_desk(state: &DiscoveryState, receipt: &OperationalReceiptPayload) {
    let url = format!(
        "{}/internal/receipts",
        state.desk_internal_url.trim_end_matches('/')
    );
    match state
        .http
        .post(&url)
        .header(INTERNAL_SERVICE_KEY_HEADER, &state.internal_service_key)
        .json(receipt)
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => {
            tracing::info!(receipt_id = %receipt.receipt_id, ticket_id = %receipt.ticket_id, "Pushed Zero-PII receipt to tracer Desk");
        }
        Ok(r) => {
            tracing::warn!(status = %r.status(), receipt_id = %receipt.receipt_id, "tracer Desk returned non-2xx for receipt push");
        }
        Err(e) => {
            tracing::warn!(error = %e, receipt_id = %receipt.receipt_id, "Failed pushing Zero-PII receipt to tracer Desk");
        }
    }
}

/// Which outside programs ingest needs, and whether this server has them.
async fn system_tools(State(state): State<DiscoveryState>, headers: HeaderMap) -> Response {
    if let Err(resp) = extract_discovery_claims(&headers, &state) {
        return resp;
    }
    Json(ediscovery_engine::tools::processing_tools()).into_response()
}

async fn health() -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "service": "ediscovery-gateway",
        "app": "tracer Discovery",
        "engine": "rust-9stage-sqlite-tantivy",
        "status": "ok"
    }))
}

async fn ws_logs_handler(
    ws: WebSocketUpgrade,
    State(state): State<DiscoveryState>,
    Query(q): Query<WsAuthQuery>,
) -> Response {
    let Some(token) = q.token else {
        return json_error(StatusCode::UNAUTHORIZED, "Missing WebSocket token");
    };
    let Ok(claims) = verify_jwt(&state.jwt_secret, &token) else {
        return json_error(StatusCode::UNAUTHORIZED, "Invalid WebSocket token");
    };
    if !claims.has_discovery_access() {
        return json_error(StatusCode::FORBIDDEN, "Missing data:* scope");
    }

    // Non-admins only receive telemetry for ingestion jobs in matters they can view; the
    // events carry evidence filenames.
    let allowed = match viewable_matters(&state, &claims) {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    let engine = state.engine.clone();
    ws.on_upgrade(move |socket| handle_log_socket(socket, engine, allowed))
}

async fn handle_log_socket(
    mut socket: WebSocket,
    engine: Arc<VaultEngine>,
    allowed: Option<HashSet<String>>,
) {
    let mut rx = engine.subscribe_logs();
    let _ = socket
        .send(Message::Text(
            serde_json::json!({
                "stage": "CONSOLE_READY",
                "level": "INFO",
                "message": "Connected to Tracer 9-stage Rust Ingestion Telemetry Stream."
            })
            .to_string(),
        ))
        .await;

    loop {
        let ev = match rx.recv().await {
            Ok(ev) => ev,
            // A slow client missed some events: keep streaming rather than dropping the socket.
            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
        };
        if let Some(allowed) = &allowed {
            let visible = engine
                .get_job(&ev.job_id)
                .is_some_and(|job| allowed.contains(&job.matter_code));
            if !visible {
                continue;
            }
        }
        if let Ok(payload) = serde_json::to_string(&ev) {
            if socket.send(Message::Text(payload)).await.is_err() {
                break;
            }
        }
    }
}

fn sanitize_header_filename(name: &str) -> String {
    name.chars()
        .filter(|c| !c.is_control() && *c != '"' && *c != '\\' && *c != '/')
        .collect::<String>()
}

fn resolve_matter_code_from_ticket(
    req_matter: &str,
    validated: &TicketValidationResponse,
) -> Result<String, Response> {
    let req_mc = req_matter.trim();
    let val_mc = validated.matter_code.as_deref().unwrap_or("").trim();
    if !req_mc.is_empty() && !val_mc.is_empty() && req_mc != val_mc {
        return Err(json_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            format!(
                "Ticket {} is bound to Matter #{}, not Matter #{}.",
                validated.ticket_id, val_mc, req_mc
            ),
        ));
    }
    let resolved = if !req_mc.is_empty() { req_mc } else { val_mc };
    if resolved.is_empty() {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Target matter_code is required.",
        ));
    }
    Ok(resolved.to_string())
}

async fn list_login_history(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if !claims.has_scope(Scope::AdminAll) {
        return json_error(
            StatusCode::FORBIDDEN,
            "Administrator privileges required to view login audit history.",
        );
    }
    match state.engine.list_login_events(250) {
        Ok(items) => Json(items).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, &format!("Audit query failed: {e}")),
    }
}

async fn login(
    State(state): State<DiscoveryState>,
    peer: Option<ConnectInfo<SocketAddr>>,
    headers: HeaderMap,
    Json(req): Json<LoginRequest>,
) -> Response {
    let client_ip = shared_models::client_ip(
        peer.map(|ConnectInfo(a)| a.ip()),
        headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()),
    );
    let user_agent = headers
        .get("user-agent")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("Unknown")
        .to_string();

    // Brute-force protection: lock out after 5 failed attempts within 15 minutes
    // Brute-force protection. The per-IP limit is tight; the per-account limit is looser so a
    // single attacker cannot cheaply lock a real user (e.g. the shared admin) out of Discovery.
    let (ip_failures, email_failures) = state
        .engine
        .count_recent_failed_logins(req.email.trim(), &client_ip, 900)
        .unwrap_or((0, 0));
    if ip_failures >= 5 || email_failures >= 20 {
        let _ = state.engine.record_login_event(
            req.email.trim(),
            "—",
            "Unknown",
            &client_ip,
            &user_agent,
            "Failed",
            "Rate-limited (too many failed attempts in 15 min)",
        );
        return json_error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many failed sign-in attempts. Please wait 15 minutes and try again.",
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
        let _ = state.engine.record_login_event(
            req.email.trim(),
            "—",
            "Unknown",
            &client_ip,
            &user_agent,
            "Failed",
            "Invalid work email or password",
        );
        return json_error(StatusCode::UNAUTHORIZED, "Invalid work email or password");
    };

    if !user.scopes.iter().any(|s| s.is_data_scope()) {
        let _ = state.engine.record_login_event(
            &user.email,
            &user.display_name,
            &format!("{:?}", user.role),
            &client_ip,
            &user_agent,
            "Failed",
            "Desk-only account blocked from Discovery",
        );
        return json_error(
            StatusCode::FORBIDDEN,
            "Account is Desk-only (lacks data:* scope) and blocked from tracer Discovery (403 Forbidden).",
        );
    }

    let _ = state.engine.record_login_event(
        &user.email,
        &user.display_name,
        &format!("{:?}", user.role),
        &client_ip,
        &user_agent,
        "Success",
        "Authenticated JWT session",
    );

    match sign_jwt(
        &state.jwt_secret,
        &user.email,
        &user.display_name,
        &user.role,
        user.scopes.clone(),
        GatewayKind::Discovery,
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

async fn setup_status(State(state): State<DiscoveryState>) -> Response {
    setup_status_proxy(&state.http, &state.desk_internal_url).await
}

/// Super Admin Panel → "Switch to real use". Desk creates the real administrator and removes the
/// demo accounts; this gateway only checks that the caller is an administrator.
async fn switch_to_production(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    Json(body): Json<serde_json::Value>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if !claims.has_scope(Scope::AdminAll) {
        return json_error(StatusCode::FORBIDDEN, "Only an administrator can turn off demo mode.");
    }
    let mut payload = body;
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("actor_email".into(), serde_json::Value::String(claims.email.clone()));
    } else {
        return json_error(StatusCode::BAD_REQUEST, "Expected a JSON object");
    }
    let url = format!(
        "{}/internal/admin/switch-to-production",
        state.desk_internal_url.trim_end_matches('/')
    );
    let resp = match state
        .http
        .post(&url)
        .header(INTERNAL_SERVICE_KEY_HEADER, &state.internal_service_key)
        .json(&payload)
        .send()
        .await
    {
        Ok(r) => r,
        Err(_) => return json_error(StatusCode::BAD_GATEWAY, "Tracer Desk could not be reached. Try again."),
    };
    let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let body: serde_json::Value = resp.json().await.unwrap_or(serde_json::Value::Null);
    if status.is_success() {
        state.demo_active.store(false, std::sync::atomic::Ordering::Relaxed);
    }
    (status, Json(body)).into_response()
}

async fn me(State(state): State<DiscoveryState>, headers: HeaderMap) -> Response {
    match extract_discovery_claims(&headers, &state) {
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

async fn list_matters(State(state): State<DiscoveryState>, headers: HeaderMap) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let allowed = match viewable_matters(&state, &claims) {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    match state.engine.list_matters() {
        Ok(list) => filter_items_by_matter(list, &allowed, "matter_code"),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn next_matter_id(State(state): State<DiscoveryState>, headers: HeaderMap) -> Response {
    if let Err(resp) = extract_discovery_claims(&headers, &state) {
        return resp;
    }
    match state.engine.next_matter_id_preview() {
        Ok(next_id) => Json(serde_json::json!({ "next_matter_id": next_id })).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn create_matter(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    Json(req): Json<CreateMatterInput>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if !claims.has_scope(Scope::DataWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing data:write scope to create matters.");
    }
    let matter = match state.engine.create_matter(req) {
        Ok(m) => m,
        Err(e) => return json_error(StatusCode::BAD_REQUEST, e.to_string()),
    };

    // The creator becomes a full member so non-admin staff keep access to matters they open.
    if let Err(e) = state.engine.upsert_matter_member(
        &matter.matter_code,
        &claims.email,
        UpsertMatterMemberInput {
            email: claims.email.clone(),
            display_name: claims.display_name.clone(),
            organization: String::new(),
            role_label: "Matter Creator".into(),
            can_view: true,
            can_code: true,
            can_redact: true,
            can_export_pdf: true,
            can_manage_users: true,
            ticket_id: String::new(),
        },
    ) {
        tracing::warn!(error = %e, matter = %matter.matter_code, "could not add matter creator as member");
    }

    // Sync Zero-PII matter metadata to tracer Desk and obtain an open initial ingestion ticket
    let url = format!(
        "{}/internal/matters",
        state.desk_internal_url.trim_end_matches('/')
    );
    let mut initial_ticket_id: Option<String> = None;
    if let Ok(resp) = state
        .http
        .post(&url)
        .header(INTERNAL_SERVICE_KEY_HEADER, &state.internal_service_key)
        .json(&serde_json::json!({
            "matter_code": matter.matter_code,
            "name": matter.name,
            "client": matter.client,
            "operator_email": claims.email
        }))
        .send()
        .await
    {
        if let Ok(v) = resp.json::<serde_json::Value>().await {
            initial_ticket_id = v
                .get("initial_ticket_id")
                .and_then(|t| t.as_str())
                .map(|s| s.to_string());
        }
    }

    (
        StatusCode::CREATED,
        Json(serde_json::json!({
            "matter": matter,
            "initial_ticket_id": initial_ticket_id
        })),
    )
        .into_response()
}

async fn update_matter_archive(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(matter_id): AxumPath<i64>,
    Json(req): Json<UpdateMatterArchiveRequest>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if !claims.has_scope(Scope::DataWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing data:write scope to archive matters.");
    }
    if !claims.has_scope(Scope::AdminAll) {
        let code = match state.engine.list_matters() {
            Ok(list) => list.into_iter().find(|m| m.matter_id == matter_id).map(|m| m.matter_code),
            Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        };
        let Some(code) = code else {
            return json_error(StatusCode::NOT_FOUND, "Matter not found");
        };
        if let Err(resp) = require_matter(&state, &claims, &code, MatterPerm::ManageUsers) {
            return resp;
        }
    }
    match state.engine.update_matter_archive(matter_id, req.archived) {
        Ok(m) => Json(m).into_response(),
        Err(e) => json_error(StatusCode::NOT_FOUND, e.to_string()),
    }
}

async fn list_documents(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    Query(q): Query<SearchQuery>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let allowed = match scope_list_to_matters(&state, &claims, q.matter_code.as_deref()) {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    match run_blocking(&state, move |e| e.search_documents(&q)).await {
        Ok(docs) => filter_items_by_matter(docs, &allowed, "matter_code"),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn get_document(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(doc_id): AxumPath<String>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_record(&state, &claims, MatterRef::Document, &doc_id, MatterPerm::View) {
        return resp;
    }
    match state.engine.get_document(&doc_id) {
        Ok(Some((doc, full_text))) => {
            let has_rendered_image = state.engine.has_rendered_image(&doc_id);
            Json(serde_json::json!({
                "document": doc,
                "full_text": full_text,
                "has_rendered_image": has_rendered_image
            }))
            .into_response()
        }
        Ok(None) => json_error(StatusCode::NOT_FOUND, "Document not found"),
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn render_document_image(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(doc_id): AxumPath<String>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_record(&state, &claims, MatterRef::Document, &doc_id, MatterPerm::View) {
        return resp;
    }
    match run_blocking(&state, { let id = doc_id.clone(); move |e| e.render_document_image(&id) }).await {
        Ok(Some((control_number, tiff_bytes))) => Json(serde_json::json!({
            "doc_id": doc_id,
            "control_number": control_number,
            "filename": control_number,
            "has_rendered_image": true,
            "tiff_bytes": tiff_bytes,
            "dpi": 300,
            "format": "TIFF"
        }))
        .into_response(),
        Ok(None) => json_error(StatusCode::NOT_FOUND, "Document not found"),
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn ocr_document(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(doc_id): AxumPath<String>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_record(&state, &claims, MatterRef::Document, &doc_id, MatterPerm::Code) {
        return resp;
    }
    if !claims.has_scope(Scope::DataWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing data:write scope to run OCR.");
    }
    match run_blocking(&state, { let id = doc_id.clone(); move |e| e.ocr_document(&id) }).await {
        Ok(Some((control_number, ocr_status, chars, extracted_text, processing_tags))) => Json(serde_json::json!({
            "doc_id": doc_id,
            "control_number": control_number,
            "ocr_status": ocr_status,
            "processing_tags": processing_tags,
            "characters": chars,
            "extracted_text": extracted_text,
        }))
        .into_response(),
        Ok(None) => json_error(StatusCode::NOT_FOUND, "Document not found"),
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn get_document_image_preview(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(doc_id): AxumPath<String>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_record(&state, &claims, MatterRef::Document, &doc_id, MatterPerm::View) {
        return resp;
    }
    match state.engine.get_rendered_image_preview(&doc_id) {
        Some(bmp) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "image/bmp"),
                (header::CACHE_CONTROL, "no-store"),
            ],
            bmp,
        )
            .into_response(),
        None => json_error(StatusCode::NOT_FOUND, "No image rendered for this document"),
    }
}

async fn get_document_image_tiff(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(doc_id): AxumPath<String>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_record(&state, &claims, MatterRef::Document, &doc_id, MatterPerm::View) {
        return resp;
    }
    match state.engine.get_rendered_image_tiff(&doc_id) {
        Some(tif) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "image/tiff"),
                (header::CACHE_CONTROL, "no-store"),
            ],
            tif,
        )
            .into_response(),
        None => json_error(StatusCode::NOT_FOUND, "No image rendered for this document"),
    }
}

async fn get_document_family(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(doc_id): AxumPath<String>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_record(&state, &claims, MatterRef::Document, &doc_id, MatterPerm::View) {
        return resp;
    }
    match state.engine.get_family_tree(&doc_id) {
        Ok(nodes) => Json(nodes).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn get_filters(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    Query(p): Query<FilterParams>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter_param(&state, &claims, p.matter_code.as_deref(), MatterPerm::View) {
        return resp;
    }
    match run_blocking(&state, { let mc = p.matter_code.clone(); move |e| e.smart_filters(mc.as_deref()) }).await {
        Ok(f) => Json(f).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

/// ECA filters come as repeated query keys (`custodian=A&custodian=B`) because names can contain commas.
fn eca_filter_from_query(pairs: &[(String, String)]) -> (Option<String>, ediscovery_engine::EcaFilter) {
    let mut matter = None;
    let mut f = ediscovery_engine::EcaFilter::default();
    for (k, v) in pairs {
        let v = v.trim();
        if v.is_empty() {
            continue;
        }
        match k.as_str() {
            "matter_code" => matter = Some(v.to_string()),
            "batch_id" => f.batch_id = Some(v.to_string()),
            "custodian" => f.custodians.push(v.to_string()),
            "file_type" => f.file_types.push(v.to_string()),
            "date_from" => f.date_from = Some(v.to_string()),
            "date_to" => f.date_to = Some(v.to_string()),
            _ => {}
        }
    }
    (matter, f)
}

async fn get_eca(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    Query(pairs): Query<Vec<(String, String)>>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let (matter, filter) = eca_filter_from_query(&pairs);
    if let Err(resp) = require_matter_param(&state, &claims, matter.as_deref(), MatterPerm::View) {
        return resp;
    }
    match run_blocking(&state, move |e| e.eca_summary(matter.as_deref(), &filter)).await {
        Ok(summary) => Json(summary).into_response(),
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

#[derive(Debug, Deserialize)]
struct EcaPromoteRequest {
    matter_code: String,
    #[serde(flatten)]
    filter: ediscovery_engine::EcaFilter,
}

/// Send everything that matches the current ECA selection to Review (logged).
async fn eca_promote(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    Json(req): Json<EcaPromoteRequest>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let matter = req.matter_code.trim().to_string();
    if matter.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "matter_code is required.");
    }
    if let Err(resp) = require_matter(&state, &claims, &matter, MatterPerm::Code) {
        return resp;
    }
    if !claims.has_scope(Scope::DataWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing data:write scope to send documents to Review.");
    }
    let email = claims.email.clone();
    let filter = req.filter;
    match run_blocking(&state, move |e| e.eca_promote(&matter, &filter, &email)).await {
        Ok(p) => Json(p).into_response(),
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn export_concordance(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    Query(p): Query<FilterParams>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter_param(&state, &claims, p.matter_code.as_deref(), MatterPerm::ExportPdf) {
        return resp;
    }
    match run_blocking(&state, { let mc = p.matter_code.clone(); move |e| e.export_concordance_dat(mc.as_deref()) }).await {
        Ok(dat) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "text/plain; charset=utf-8"),
                (
                    header::CONTENT_DISPOSITION,
                    "attachment; filename=\"tracer_production.dat\"",
                ),
            ],
            dat,
        )
            .into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn get_document_native(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(doc_id): AxumPath<String>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_record(&state, &claims, MatterRef::Document, &doc_id, MatterPerm::View) {
        return resp;
    }
    match state.engine.get_native_blob(&doc_id) {
        Ok(Some((filename, mime, bytes))) => {
            let safe_name = sanitize_header_filename(&filename);
            let disp = format!("inline; filename=\"{}\"", safe_name);
            (
                StatusCode::OK,
                [
                    (header::CONTENT_TYPE, mime),
                    (header::CONTENT_DISPOSITION, disp),
                    (header::CACHE_CONTROL, "no-store".to_string()),
                ],
                bytes,
            )
                .into_response()
        }
        Ok(None) => json_error(StatusCode::NOT_FOUND, "Native file not found"),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn export_document_pdf(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(doc_id): AxumPath<String>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_record(&state, &claims, MatterRef::Document, &doc_id, MatterPerm::ExportPdf) {
        return resp;
    }
    match run_blocking(&state, { let id = doc_id.clone(); move |e| e.generate_document_pdf(&id) }).await {
        Ok(Some((filename, bytes))) => {
            let safe_name = sanitize_header_filename(&filename);
            let disp = format!("attachment; filename=\"{}\"", safe_name);
            (
                StatusCode::OK,
                [
                    (header::CONTENT_TYPE, "application/pdf".to_string()),
                    (header::CONTENT_DISPOSITION, disp),
                ],
                bytes,
            )
                .into_response()
        }
        Ok(None) => json_error(StatusCode::NOT_FOUND, "Document not found"),
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn list_matter_members(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(matter_code): AxumPath<String>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter(&state, &claims, &matter_code, MatterPerm::View) {
        return resp;
    }
    match state.engine.list_matter_members(&matter_code) {
        Ok(list) => Json(list).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn matter_access_history(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(matter_code): AxumPath<String>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter(&state, &claims, &matter_code, MatterPerm::ManageUsers) {
        return resp;
    }
    match state.engine.matter_access_audit(&matter_code, 500) {
        Ok(list) => Json(list).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[derive(Deserialize)]
struct SearchTermReportRequest {
    name: String,
    terms: Vec<String>,
    /// Default true: count only documents published to Review.
    #[serde(default = "default_true")]
    published_only: bool,
}

fn default_true() -> bool {
    true
}

async fn list_search_term_reports(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(matter_code): AxumPath<String>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter(&state, &claims, &matter_code, MatterPerm::View) {
        return resp;
    }
    match state.engine.search_term_reports(&matter_code) {
        Ok(list) => Json(list).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn get_search_term_report(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath((matter_code, report_id)): AxumPath<(String, String)>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter(&state, &claims, &matter_code, MatterPerm::View) {
        return resp;
    }
    match state.engine.search_term_report(&matter_code, &report_id) {
        Ok(Some(r)) => Json(r).into_response(),
        Ok(None) => json_error(StatusCode::NOT_FOUND, "Report not found."),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn save_search_term_report(
    state: DiscoveryState,
    headers: HeaderMap,
    matter_code: String,
    report_id: Option<String>,
    req: SearchTermReportRequest,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter(&state, &claims, &matter_code, MatterPerm::Code) {
        return resp;
    }
    match state.engine.save_search_term_report(
        &matter_code,
        report_id.as_deref(),
        &req.name,
        &req.terms,
        req.published_only,
        &claims.email,
    ) {
        Ok(r) => Json(r).into_response(),
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn create_search_term_report(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(matter_code): AxumPath<String>,
    Json(req): Json<SearchTermReportRequest>,
) -> Response {
    save_search_term_report(state, headers, matter_code, None, req).await
}

async fn update_search_term_report(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath((matter_code, report_id)): AxumPath<(String, String)>,
    Json(req): Json<SearchTermReportRequest>,
) -> Response {
    save_search_term_report(state, headers, matter_code, Some(report_id), req).await
}

async fn delete_search_term_report(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath((matter_code, report_id)): AxumPath<(String, String)>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter(&state, &claims, &matter_code, MatterPerm::Code) {
        return resp;
    }
    match state.engine.delete_search_term_report(&matter_code, &report_id, &claims.email) {
        Ok(true) => Json(serde_json::json!({ "deleted": report_id })).into_response(),
        Ok(false) => json_error(StatusCode::NOT_FOUND, "Report not found."),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[derive(Deserialize)]
struct SearchTermReportAuditQuery {
    report_id: Option<String>,
}

/// The history of search term reports on a matter (or of one report). Matter managers only.
async fn list_search_term_report_audit(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(matter_code): AxumPath<String>,
    Query(q): Query<SearchTermReportAuditQuery>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter(&state, &claims, &matter_code, MatterPerm::ManageUsers) {
        return resp;
    }
    match state.engine.search_term_report_audit(&matter_code, q.report_id.as_deref(), 500) {
        Ok(list) => Json(list).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[derive(Deserialize)]
struct SearchTermReportUseRequest {
    action: String,
}

/// The browser tells us when someone prints or exports a report. Anyone who can read it can do that.
async fn record_search_term_report_use(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath((matter_code, report_id)): AxumPath<(String, String)>,
    Json(req): Json<SearchTermReportUseRequest>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter(&state, &claims, &matter_code, MatterPerm::View) {
        return resp;
    }
    match state.engine.record_search_term_report_use(&matter_code, &report_id, &req.action, &claims.email) {
        Ok(()) => Json(serde_json::json!({ "recorded": req.action })).into_response(),
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn upsert_matter_member(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(matter_code): AxumPath<String>,
    Json(req): Json<UpsertMatterMemberInput>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter(&state, &claims, &matter_code, MatterPerm::ManageUsers) {
        return resp;
    }
    if !claims.has_scope(Scope::DataWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing data:write scope to manage matter members.");
    }
    if let Err(resp) = validate_open_ticket(&state, &req.ticket_id).await {
        return resp;
    }
    match state
        .engine
        .upsert_matter_member(&matter_code, &claims.email, req)
    {
        Ok(m) => (StatusCode::CREATED, Json(m)).into_response(),
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn delete_matter_member(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath((matter_code, member_id)): AxumPath<(String, i64)>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter(&state, &claims, &matter_code, MatterPerm::ManageUsers) {
        return resp;
    }
    if !claims.has_scope(Scope::DataWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing data:write scope to remove matter members.");
    }
    match state.engine.delete_matter_member(&matter_code, member_id, &claims.email) {
        Ok(true) => Json(serde_json::json!({ "deleted": true })).into_response(),
        Ok(false) => json_error(StatusCode::NOT_FOUND, "Matter member not found"),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[derive(Debug, Deserialize)]
struct CounselQcRequest {
    approver_label: Option<String>,
}

async fn list_productions(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    Query(p): Query<FilterParams>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let allowed = match scope_list_to_matters(&state, &claims, p.matter_code.as_deref()) {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    match state.engine.list_productions(p.matter_code.as_deref()) {
        Ok(list) => filter_items_by_matter(list, &allowed, "matter_code"),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn create_production(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    Json(req): Json<CreateProductionInput>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter(&state, &claims, &req.matter_code, MatterPerm::Code) {
        return resp;
    }
    if !claims.has_scope(Scope::DataWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing data:write scope to create productions.");
    }
    let validated = match validate_open_ticket(&state, &req.ticket_id).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if let Err(resp) = resolve_matter_code_from_ticket(&req.matter_code, &validated) {
        return resp;
    }
    match state.engine.create_production_set(&claims.email, req) {
        Ok(p) => (StatusCode::CREATED, Json(p)).into_response(),
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn image_production(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(prod_id): AxumPath<String>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_record(&state, &claims, MatterRef::Production, &prod_id, MatterPerm::Code) {
        return resp;
    }
    if !claims.has_scope(Scope::DataWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing data:write scope to image productions.");
    }
    match run_blocking(&state, { let (id, who) = (prod_id.clone(), claims.email.clone()); move |e| e.image_and_slipsheet_production(&id, &who) }).await {
        Ok(p) => Json(p).into_response(),
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn approve_production_qc(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(prod_id): AxumPath<String>,
    Json(req): Json<CounselQcRequest>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_record(&state, &claims, MatterRef::Production, &prod_id, MatterPerm::Code) {
        return resp;
    }
    if !claims.has_scope(Scope::DataWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing data:write scope to approve production QC.");
    }
    let label = req
        .approver_label
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("Counsel (recorded by {})", claims.email));
    match state.engine.approve_production_counsel_qc(&prod_id, &label) {
        Ok(p) => Json(p).into_response(),
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn run_production(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(prod_id): AxumPath<String>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_record(&state, &claims, MatterRef::Production, &prod_id, MatterPerm::Code) {
        return resp;
    }
    if !claims.has_scope(Scope::DataWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing data:write scope to execute production run.");
    }
    match run_blocking(&state, { let (id, who) = (prod_id.clone(), claims.email.clone()); move |e| e.execute_production_run(&id, &who) }).await {
        Ok(outcome) => {
            push_receipt_to_desk(&state, &outcome.receipt).await;
            Json(outcome).into_response()
        }
        Err(e) => json_error(StatusCode::UNPROCESSABLE_ENTITY, e.to_string()),
    }
}

#[derive(Deserialize)]
struct ExportFormatParams {
    image_format: Option<String>,
}

async fn export_production_opt(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(prod_id): AxumPath<String>,
    Query(p): Query<ExportFormatParams>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_record(&state, &claims, MatterRef::Production, &prod_id, MatterPerm::ExportPdf) {
        return resp;
    }
    let fmt = p.image_format.as_deref().unwrap_or("tif");
    match state.engine.export_production_opt(&prod_id, fmt) {
        Ok(opt) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "text/plain; charset=utf-8".to_string()),
                (
                    header::CONTENT_DISPOSITION,
                    format!("attachment; filename=\"{prod_id}.opt\""),
                ),
            ],
            opt,
        )
            .into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[derive(Deserialize)]
struct ProductionTagRequest {
    production_tag: String,
}

async fn set_doc_production_tag(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(doc_id): AxumPath<String>,
    Json(req): Json<ProductionTagRequest>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_record(&state, &claims, MatterRef::Document, &doc_id, MatterPerm::Code) {
        return resp;
    }
    if !claims.has_scope(Scope::DataWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing data:write scope to tag documents for production.");
    }
    if !req.production_tag.trim().is_empty() {
        match state.engine.production_blockers(&doc_id) {
            Ok(Some(blockers)) if !blockers.is_empty() => {
                return json_error(
                    StatusCode::CONFLICT,
                    format!("Not ready for production: {}.", blockers.join("; ")),
                );
            }
            Ok(_) => {}
            Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        }
    }
    match state
        .engine
        .set_document_production_tag(&doc_id, &req.production_tag)
    {
        Ok(true) => Json(serde_json::json!({
            "doc_id": doc_id,
            "production_tag": req.production_tag.trim(),
        }))
        .into_response(),
        Ok(false) => json_error(StatusCode::NOT_FOUND, "Document not found"),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn list_production_tagged(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    Query(p): Query<FilterParams>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter_param(&state, &claims, p.matter_code.as_deref(), MatterPerm::View) {
        return resp;
    }
    let mc = p.matter_code.unwrap_or_default();
    match state.engine.list_production_tagged(&mc) {
        Ok(rows) => Json(rows).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn export_production_csv(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(prod_id): AxumPath<String>,
    Query(p): Query<ExportFormatParams>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_record(&state, &claims, MatterRef::Production, &prod_id, MatterPerm::ExportPdf) {
        return resp;
    }
    let fmt = p.image_format.as_deref().unwrap_or("tif");
    match state.engine.export_production_csv(&prod_id, fmt) {
        Ok(csv) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "text/csv; charset=utf-8".to_string()),
                (
                    header::CONTENT_DISPOSITION,
                    format!("attachment; filename=\"{prod_id}_METADATA.csv\""),
                ),
            ],
            csv,
        )
            .into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn export_production_package(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(prod_id): AxumPath<String>,
    Query(p): Query<ExportFormatParams>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_record(&state, &claims, MatterRef::Production, &prod_id, MatterPerm::ExportPdf) {
        return resp;
    }
    let fmt = p.image_format.as_deref().unwrap_or("tif");
    match run_blocking(&state, { let (id, fmt) = (prod_id.clone(), fmt.to_string()); move |e| e.export_production_package_zip(&id, &fmt) }).await {
        Ok((fname, bytes)) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "application/zip".to_string()),
                (
                    header::CONTENT_DISPOSITION,
                    format!("attachment; filename=\"{fname}\""),
                ),
            ],
            bytes,
        )
            .into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn list_views(State(state): State<DiscoveryState>, headers: HeaderMap) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    match state.engine.list_grid_views(&claims.email) {
        Ok(list) => Json(list).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn create_view(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    Json(req): Json<CreateGridViewInput>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if req.name.trim().is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "View name is required");
    }
    match state.engine.create_grid_view(&claims.email, req) {
        Ok(v) => (StatusCode::CREATED, Json(v)).into_response(),
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn delete_view(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(view_id): AxumPath<String>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let is_admin = claims.has_scope(Scope::AdminAll);
    match state.engine.delete_grid_view(&view_id, &claims.email, is_admin) {
        Ok(true) => Json(serde_json::json!({ "deleted": true })).into_response(),
        Ok(false) => json_error(StatusCode::NOT_FOUND, "View not found or not owned by user"),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn list_batches(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    Query(p): Query<FilterParams>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let allowed = match scope_list_to_matters(&state, &claims, p.matter_code.as_deref()) {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    match state.engine.list_batches(p.matter_code.as_deref()) {
        Ok(b) => filter_items_by_matter(b, &allowed, "matter_code"),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn publish_batch(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(batch_id): AxumPath<String>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_record(&state, &claims, MatterRef::IngestBatch, &batch_id, MatterPerm::Code) {
        return resp;
    }
    if !claims.has_scope(Scope::DataWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing data:write scope to publish batches.");
    }
    match state.engine.publish_batch_to_review(&batch_id, &claims.email) {
        Ok(docs_published) => Json(serde_json::json!({
            "batch_id": batch_id,
            "docs_published": docs_published,
            "published_by": claims.email
        }))
        .into_response(),
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn list_exceptions(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    Query(p): Query<FilterParams>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let allowed = match scope_list_to_matters(&state, &claims, p.matter_code.as_deref()) {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    match state.engine.list_exceptions(p.matter_code.as_deref()) {
        Ok(e) => filter_items_by_matter(e, &allowed, "matter_code"),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn retry_exception(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(exception_id): AxumPath<String>,
    Json(req): Json<RetryExceptionRequest>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_record(&state, &claims, MatterRef::Exception, &exception_id, MatterPerm::Code) {
        return resp;
    }
    match state
        .engine
        .retry_exception(&exception_id, req.password.as_deref())
    {
        Ok(updated) => Json(updated).into_response(),
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn list_jobs(State(state): State<DiscoveryState>, headers: HeaderMap) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let allowed = match viewable_matters(&state, &claims) {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    filter_items_by_matter(state.engine.list_jobs(), &allowed, "matter_code")
}

async fn get_job(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(job_id): AxumPath<String>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    match state.engine.get_job(&job_id) {
        Some(job) => {
            if let Err(resp) = require_matter(&state, &claims, &job.matter_code, MatterPerm::View) {
                return resp;
            }
            Json(job).into_response()
        }
        None => json_error(StatusCode::NOT_FOUND, "Job not found"),
    }
}

async fn ingest_multipart(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    mut multipart: Multipart,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if !claims.has_scope(Scope::DataWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing data:write scope for ingestion.");
    }

    let mut ticket_id = String::new();
    let mut matter_code = String::new();
    let mut custodian = String::from("Unassigned Custodian");
    let mut denist_enabled = true;
    let mut dedupe_scope = DedupeScope::Global;
    let mut control_prefix = String::from("CUST01");
    let mut files: Vec<(String, Vec<u8>)> = Vec::new();

    while let Ok(Some(field)) = multipart.next_field().await {
        let name = field.name().unwrap_or("").to_string();
        match name.as_str() {
            "ticket_id" => {
                ticket_id = field.text().await.unwrap_or_default().trim().to_string();
            }
            "matter_code" => {
                matter_code = field.text().await.unwrap_or_default().trim().to_string();
            }
            "custodian" => {
                let c = field.text().await.unwrap_or_default().trim().to_string();
                if !c.is_empty() {
                    custodian = c;
                }
            }
            "denist_enabled" => {
                let v = field.text().await.unwrap_or_default().trim().to_lowercase();
                denist_enabled = v != "false" && v != "0";
            }
            "dedupe_scope" => {
                let v = field.text().await.unwrap_or_default().trim().to_uppercase();
                dedupe_scope = match v.as_str() {
                    "CUSTODIAL" => DedupeScope::Custodial,
                    "NONE" => DedupeScope::None,
                    _ => DedupeScope::Global,
                };
            }
            "control_prefix" => {
                let p = field.text().await.unwrap_or_default().trim().to_string();
                if !p.is_empty() {
                    control_prefix = p;
                }
            }
            "file" | "files" => {
                let fname = field
                    .file_name()
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| "upload.txt".into());
                if let Ok(bytes) = field.bytes().await {
                    files.push((fname, bytes.to_vec()));
                }
            }
            _ => {}
        }
    }

    if files.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "At least one file is required.");
    }

    let validated = match validate_open_ticket(&state, &ticket_id).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    matter_code = match resolve_matter_code_from_ticket(&matter_code, &validated) {
        Ok(mc) => mc,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter(&state, &claims, &matter_code, MatterPerm::Code) {
        return resp;
    }

    let job = state
        .engine
        .register_job(&ticket_id, &matter_code, &custodian);
    let job_clone = job.clone();
    let state_bg = state.clone();
    let opts = IngestionOptions {
        ticket_id,
        matter_code,
        operator_email: claims.email.clone(),
        custodian,
        denist_enabled,
        dedupe_scope,
        control_prefix,
    };

    tokio::spawn(async move {
        let mut running = job_clone.clone();
        running.status = "RUNNING".into();
        running.progress_pct = 35;
        running.message = format!("Running 9-stage pipeline on {} item(s)...", files.len());
        state_bg.engine.update_job(running.clone());

        let engine_ref = state_bg.engine.clone();
        let jid = running.job_id.clone();

        let result = tokio::task::spawn_blocking(move || {
            engine_ref.ingest_files_with_options(&jid, &opts, files)
        })
        .await;

        match result {
            Ok(Ok(outcome)) => {
                push_receipt_to_desk(&state_bg, &outcome.receipt).await;
                let mut done = running;
                done.batch_id = Some(outcome.batch.batch_id.clone());
                done.status = outcome.batch.status.clone();
                done.progress_pct = 100;
                done.files_per_sec = outcome.batch.files_per_sec;
                done.errors = outcome.batch.exceptions_quarantined;
                done.message = format!(
                    "Processed {}, deduped {}, de-NISTed {}, OCR {}, quarantined {} ({:.1} files/s)",
                    outcome.batch.documents_processed,
                    outcome.batch.documents_deduplicated,
                    outcome.batch.documents_denisted,
                    outcome.batch.ocr_queued,
                    outcome.batch.exceptions_quarantined,
                    outcome.batch.files_per_sec
                );
                done.receipt = Some(outcome.receipt);
                state_bg.engine.update_job(done);
            }
            Ok(Err(e)) => {
                let mut failed = running;
                failed.status = "FAILED".into();
                failed.progress_pct = 100;
                failed.errors = 1;
                failed.message = format!("Ingestion error: {e}");
                state_bg.engine.update_job(failed);
            }
            Err(e) => {
                let mut failed = running;
                failed.status = "FAILED".into();
                failed.progress_pct = 100;
                failed.errors = 1;
                failed.message = format!("Worker panic: {e}");
                state_bg.engine.update_job(failed);
            }
        }
    });

    (StatusCode::ACCEPTED, Json(job)).into_response()
}

async fn ingest_from_drop(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    Json(req): Json<IngestFromDropRequest>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if !claims.has_scope(Scope::DataWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing data:write scope for Drop ingestion.");
    }
    let validated = match validate_open_ticket(&state, &req.ticket_id).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let clean_drop = req.drop_id.trim();
    if !clean_drop.starts_with("DROP-") || clean_drop.contains("..") || clean_drop.contains('/') || clean_drop.contains('\\') {
        return json_error(StatusCode::BAD_REQUEST, "Invalid Drop ID format (expected DROP-2026-XXXX).");
    }
    let staging_root = std::env::var("TRANSFER_DATA_DIR")
        .unwrap_or_else(|_| "./data/transfer_staging".into());
    let prep_dir = PathBuf::from(&staging_root)
        .join(clean_drop)
        .join("01_PREP_WORKSPACE");
    if !prep_dir.exists() {
        return json_error(
            StatusCode::NOT_FOUND,
            format!("Staged prep workspace for {clean_drop} not found."),
        );
    }

    let mut files: Vec<(String, Vec<u8>)> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&prep_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file() {
                if let (Some(name), Ok(bytes)) = (p.file_name().and_then(|n| n.to_str()), std::fs::read(&p)) {
                    files.push((name.to_string(), bytes));
                }
            }
        }
    }
    if files.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, format!("No files found in {clean_drop}/01_PREP_WORKSPACE."));
    }

    let matter_code = match resolve_matter_code_from_ticket(&req.matter_code, &validated) {
        Ok(mc) => mc,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter(&state, &claims, &matter_code, MatterPerm::Code) {
        return resp;
    }
    let opts = IngestionOptions {
        ticket_id: req.ticket_id.clone(),
        matter_code: matter_code.clone(),
        operator_email: claims.email,
        custodian: if req.custodian.trim().is_empty() {
            "Unassigned Custodian".into()
        } else {
            req.custodian.clone()
        },
        denist_enabled: req.denist_enabled.unwrap_or(true),
        dedupe_scope: req.dedupe_scope.unwrap_or_default(),
        control_prefix: req.control_prefix.unwrap_or_else(|| "CUST01".into()),
    };

    let job_id = format!("JOB-{clean_drop}");
    match run_blocking(&state, move |e| e.ingest_files_with_options(&job_id, &opts, files)).await {
        Ok(outcome) => {
            push_receipt_to_desk(&state, &outcome.receipt).await;
            (StatusCode::CREATED, Json(outcome)).into_response()
        }
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn ingest_json(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    Json(req): Json<JsonIngestRequest>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if !claims.has_scope(Scope::DataWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing data:write scope for JSON ingestion.");
    }
    let validated = match validate_open_ticket(&state, &req.ticket_id).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let matter_code = match resolve_matter_code_from_ticket(&req.matter_code, &validated) {
        Ok(mc) => mc,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter(&state, &claims, &matter_code, MatterPerm::Code) {
        return resp;
    }
    let files: Vec<(String, Vec<u8>)> = req
        .files
        .into_iter()
        .map(|f| (f.filename, f.content_utf8.into_bytes()))
        .collect();
    let opts = IngestionOptions {
        ticket_id: req.ticket_id,
        matter_code,
        operator_email: claims.email,
        custodian: req.custodian,
        denist_enabled: req.denist_enabled.unwrap_or(true),
        dedupe_scope: req.dedupe_scope.unwrap_or_default(),
        control_prefix: req.control_prefix.unwrap_or_else(|| "CUST01".into()),
    };

    match run_blocking(&state, move |e| e.ingest_files_with_options("JOB-JSON", &opts, files)).await {
        Ok(outcome) => {
            push_receipt_to_desk(&state, &outcome.receipt).await;
            (StatusCode::CREATED, Json(outcome)).into_response()
        }
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn list_overlays(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    Query(p): Query<FilterParams>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let allowed = match scope_list_to_matters(&state, &claims, p.matter_code.as_deref()) {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    match state.engine.list_overlays(p.matter_code.as_deref()) {
        Ok(list) => filter_items_by_matter(list, &allowed, "matter_code"),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn apply_overlay(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    Json(req): Json<ApplyOverlayRequest>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter(&state, &claims, &req.matter_code, MatterPerm::Code) {
        return resp;
    }
    if !claims.has_scope(Scope::DataOverlay) {
        return json_error(StatusCode::FORBIDDEN, "Missing data:overlay scope to apply metadata overlays.");
    }
    let validated = match validate_open_ticket(&state, &req.ticket_id).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let matter_code = match resolve_matter_code_from_ticket(&req.matter_code, &validated) {
        Ok(mc) => mc,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter(&state, &claims, &matter_code, MatterPerm::Code) {
        return resp;
    }

    match state.engine.apply_overlay(
        &req.ticket_id,
        &matter_code,
        &claims.email,
        &req.description,
        req.rows,
    ) {
        Ok(outcome) => {
            push_receipt_to_desk(&state, &outcome.receipt).await;
            (StatusCode::CREATED, Json(outcome)).into_response()
        }
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn rollback_overlay(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(overlay_id): AxumPath<String>,
    Json(req): Json<RollbackOverlayRequest>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_record(&state, &claims, MatterRef::Overlay, &overlay_id, MatterPerm::Code) {
        return resp;
    }
    if !claims.has_scope(Scope::DataOverlay) {
        return json_error(StatusCode::FORBIDDEN, "Missing data:overlay scope to roll back overlays.");
    }
    if let Err(resp) = validate_open_ticket(&state, &req.remediation_ticket_id).await {
        return resp;
    }
    match state
        .engine
        .rollback_overlay(&overlay_id, &req.remediation_ticket_id, &claims.email)
    {
        Ok(outcome) => {
            push_receipt_to_desk(&state, &outcome.receipt).await;
            Json(outcome).into_response()
        }
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env().add_directive("info".parse()?))
        .init();

    let port: u16 = std::env::var("EDISCOVERY_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(4002);
    let data_dir =
        std::env::var("EDISCOVERY_DATA_DIR").unwrap_or_else(|_| "./data/ediscovery".into());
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
        std::env::var("WEB_ROOT").unwrap_or_else(|_| "./web/ediscovery".into()),
    );

    let engine = Arc::new(VaultEngine::open(&data_dir)?);
    // Clean-slate startup: do not auto-seed demo matters or sample documents.

    let timeline_exhibits_dir = PathBuf::from(
        std::env::var("TIMELINE_EXHIBITS_DIR")
            .unwrap_or_else(|_| format!("{data_dir}/timeline_exhibits")),
    );
    let _ = std::fs::create_dir_all(&timeline_exhibits_dir);

    let state = DiscoveryState {
        engine,
        jwt_secret,
        internal_service_key: internal_key,
        desk_internal_url: desk_url,
        http: reqwest::Client::new(),
        timeline_exhibits_dir,
        demo_active: Arc::new(std::sync::atomic::AtomicBool::new(false)),
    };
    spawn_demo_mode_watch(state.http.clone(), state.desk_internal_url.clone(), state.demo_active.clone());

    let app = build_discovery_router(state, Some(web_root));
    let addr = shared_models::bind_addr_from_env(port);
    for warning in ediscovery_engine::tools::missing_tool_warnings(&ediscovery_engine::tools::processing_tools()) {
        tracing::warn!("{warning}");
    }
    tracing::info!("tracer Discovery (ediscovery-gateway) listening on http://{addr}");
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;
    Ok(())
}

// ===== Matter settings (modules, tag trees, rules) and audited document purge =====

/// Hold and Timeline are per-matter companion apps an administrator can switch off, or open to
/// only some members. Platform administrators always get in.
fn require_companion_app(
    state: &DiscoveryState,
    claims: &Claims,
    matter_code: &str,
    module: &str,
) -> Result<(), Response> {
    if claims.has_scope(Scope::AdminAll) {
        return Ok(());
    }
    match state.engine.companion_app_allows(matter_code, module, &claims.email) {
        Ok(true) => Ok(()),
        Ok(false) => Err(json_error(
            StatusCode::FORBIDDEN,
            format!(
                "tracer {} is not enabled for you on Matter #{}. Ask a matter administrator for access.",
                if module == "hold" { "Hold" } else { "Timeline" },
                matter_code.trim()
            ),
        )),
        Err(e) => Err(json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string())),
    }
}

/// The `modules` setting of every matter the caller can see, for the Matters Directory and the
/// Hold / Timeline matter pickers.
async fn list_matter_modules(State(state): State<DiscoveryState>, headers: HeaderMap) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let allowed = match viewable_matters(&state, &claims) {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    match run_blocking(&state, |e| e.setting_for_all_matters("modules")).await {
        Ok(mut map) => {
            if let Some(allowed) = allowed {
                map.retain(|code, _| allowed.contains(code));
            }
            Json(map).into_response()
        }
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn get_matter_settings(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(matter_code): AxumPath<String>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter(&state, &claims, &matter_code, MatterPerm::View) {
        return resp;
    }
    match run_blocking(&state, move |e| e.matter_settings(&matter_code)).await {
        Ok(map) => Json(map).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[derive(Debug, Deserialize)]
struct PutMatterSettingRequest {
    value: serde_json::Value,
}

async fn put_matter_setting(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath((matter_code, key)): AxumPath<(String, String)>,
    Json(req): Json<PutMatterSettingRequest>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let Some(writer) = ediscovery_engine::setting_writer(&key) else {
        return json_error(StatusCode::NOT_FOUND, format!("Unknown matter setting '{key}'."));
    };
    let perm = match writer {
        SettingWriter::MatterAdmin => MatterPerm::ManageUsers,
        SettingWriter::Coder => MatterPerm::Code,
    };
    if let Err(resp) = require_matter(&state, &claims, &matter_code, perm) {
        return resp;
    }
    if !claims.has_scope(Scope::DataWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing data:write scope to change matter settings.");
    }
    let operator = claims.email.clone();
    match run_blocking(&state, move |e| e.put_matter_setting(&matter_code, &key, &req.value, &operator)).await {
        Ok(saved) => Json(saved).into_response(),
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

#[derive(Debug, Deserialize)]
struct PurgeRequest {
    #[serde(default)]
    doc_ids: Vec<String>,
    #[serde(default)]
    control_numbers: Vec<String>,
    scope: String,
    ticket_id: String,
    reason: String,
}

async fn purge_matter_documents(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(matter_code): AxumPath<String>,
    Json(req): Json<PurgeRequest>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter(&state, &claims, &matter_code, MatterPerm::ManageUsers) {
        return resp;
    }
    if !claims.has_scope(Scope::DataWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing data:write scope to purge documents.");
    }
    let Some(scope) = PurgeScope::parse(&req.scope) else {
        return json_error(StatusCode::BAD_REQUEST, format!("Unknown purge scope '{}'.", req.scope));
    };
    if req.reason.trim().is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "A deletion reason is required.");
    }
    let ticket = match validate_open_ticket(&state, &req.ticket_id).await {
        Ok(t) => t,
        Err(resp) => return resp,
    };
    if let Some(ticket_matter) = ticket.matter_code.as_deref().map(str::trim).filter(|m| !m.is_empty()) {
        if ticket_matter != matter_code.trim() {
            return json_error(
                StatusCode::BAD_REQUEST,
                format!(
                    "Ticket {} belongs to Matter #{ticket_matter}, not Matter #{}.",
                    req.ticket_id.trim(),
                    matter_code.trim()
                ),
            );
        }
    }
    let operator = claims.email.clone();
    let result = run_blocking(&state, move |e| {
        let by_id = !req.doc_ids.is_empty();
        if by_id && !req.control_numbers.is_empty() {
            return Err(anyhow::anyhow!("Choose checked IDs or control numbers, not both."));
        }
        let ids = if by_id { &req.doc_ids } else { &req.control_numbers };
        e.purge_documents(&matter_code, ids, by_id, scope, &req.ticket_id, &req.reason, &operator)
    })
    .await;
    match result {
        Ok(r) => Json(r).into_response(),
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

#[derive(Deserialize)]
struct PurgePage {
    before: Option<i64>,
}

async fn list_purge_audit(
    Query(page): Query<PurgePage>,
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(matter_code): AxumPath<String>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter(&state, &claims, &matter_code, MatterPerm::ManageUsers) {
        return resp;
    }
    match run_blocking(&state, move |e| e.purge_audit_before(&matter_code, 1000, page.before)).await {
        Ok(list) => Json(list).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use shared_models::Scope;
    use tower::ServiceExt;

    #[tokio::test]
    async fn ticketing_only_user_and_desk_jwt_blocked_with_403_on_discovery() {
        let dir =
            std::env::temp_dir().join(format!("tracer-disc-test-{}", uuid::Uuid::new_v4()));
        let engine = Arc::new(VaultEngine::open(&dir).unwrap());
        let state = DiscoveryState {
            engine,
            jwt_secret: "secret".into(),
            internal_service_key: "svc-key".into(),
            desk_internal_url: "http://127.0.0.1:4001".into(),
            http: reqwest::Client::new(),
            timeline_exhibits_dir: dir.join("timeline_exhibits"),
            demo_active: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        };
        let app = build_discovery_router(state.clone(), None);

        let login_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/auth/login")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        r#"{"email":"pm@ops.local","password":"tracer-demo"}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(login_resp.status(), StatusCode::UNAUTHORIZED);

        let desk_jwt = sign_jwt(
            "secret",
            "ops@firm.test",
            "Maya Lin",
            "Project Manager",
            vec![Scope::TicketsRead, Scope::TicketsWrite],
            GatewayKind::Desk,
            2,
        )
        .unwrap();

        let replay_resp = app
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/api/documents")
                    .header("authorization", format!("Bearer {desk_jwt}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(replay_resp.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn demo_account_sessions_end_when_demo_mode_is_off() {
        let dir =
            std::env::temp_dir().join(format!("tracer-disc-demo-{}", uuid::Uuid::new_v4()));
        let state = DiscoveryState {
            engine: Arc::new(VaultEngine::open(&dir).unwrap()),
            jwt_secret: "secret".into(),
            internal_service_key: "svc-key".into(),
            desk_internal_url: "http://127.0.0.1:9".into(),
            http: reqwest::Client::new(),
            timeline_exhibits_dir: dir.join("timeline_exhibits"),
            demo_active: Arc::new(std::sync::atomic::AtomicBool::new(true)),
        };
        let token = sign_jwt("secret", "disco1@tracerlegal.com", "Alex", "Specialist",
            vec![Scope::DataRead], GatewayKind::Discovery, 1).unwrap();
        let me = |app: Router| {
            let auth = format!("Bearer {token}");
            async move {
                app.oneshot(Request::builder().uri("/api/auth/me")
                    .header("authorization", auth)
                    .body(Body::empty()).unwrap()).await.unwrap().status()
            }
        };
        assert_eq!(me(build_discovery_router(state.clone(), None)).await, StatusCode::OK);
        state.demo_active.store(false, std::sync::atomic::Ordering::Relaxed);
        assert_eq!(me(build_discovery_router(state, None)).await, StatusCode::UNAUTHORIZED);
    }

    fn tl_record(id: &str, stored: &str, sha256: Option<String>) -> TimelineExhibitRecord {
        TimelineExhibitRecord {
            id: id.into(),
            matter_code: "M1".into(),
            bates_label: format!("{id}-LABEL"),
            title: format!("{id} title"),
            notes: String::new(),
            filename: stored.into(),
            stored_filename: stored.into(),
            content_type: "application/pdf".into(),
            size_bytes: 0,
            uploaded_by: "a@b.test".into(),
            uploaded_at: String::new(),
            sha256,
        }
    }

    #[test]
    fn timeline_duplicate_found_by_recorded_fingerprint_and_by_legacy_file() {
        let dir = std::env::temp_dir().join(format!("tracer-tl-dup-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("old.pdf"), b"legacy exhibit").unwrap();
        let records = vec![
            tl_record("EXH-NEW", "new.pdf", Some(sha256_hex(b"fingerprinted exhibit"))),
            tl_record("EXH-OLD", "old.pdf", None),
        ];
        assert_eq!(
            find_duplicate_exhibit(&dir, &records, &sha256_hex(b"fingerprinted exhibit")).map(|r| r.id.as_str()),
            Some("EXH-NEW")
        );
        assert_eq!(
            find_duplicate_exhibit(&dir, &records, &sha256_hex(b"legacy exhibit")).map(|r| r.id.as_str()),
            Some("EXH-OLD")
        );
        assert!(find_duplicate_exhibit(&dir, &records, &sha256_hex(b"something else")).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn timeline_manifest_without_fingerprints_still_loads() {
        let dir = std::env::temp_dir().join(format!("tracer-tl-legacy-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut legacy = serde_json::to_value(vec![tl_record("EXH-OLD", "old.pdf", None)]).unwrap();
        assert!(legacy[0].get("sha256").is_none());
        legacy[0].as_object_mut().unwrap().remove("sha256");
        std::fs::write(dir.join("manifest.json"), legacy.to_string()).unwrap();
        let loaded = read_tl_manifest(&dir);
        assert_eq!(loaded.len(), 1);
        assert!(loaded[0].sha256.is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn matter_input(name: &str) -> CreateMatterInput {
        CreateMatterInput {
            name: name.into(),
            client: "Client".into(),
            matter_type: "Litigation".into(),
            lead_counsel: "Counsel".into(),
            docket_ref: String::new(),
            bates_prefix: "TST".into(),
            dedupe_scope: "global".into(),
            default_timezone: "UTC".into(),
            ocr_mode: "auto".into(),
            export_format: "tif".into(),
            retention_policy: "standard".into(),
        }
    }

    async fn get(app: &Router, uri: &str, token: &str) -> (StatusCode, serde_json::Value) {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(uri)
                    .header("authorization", format!("Bearer {token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null))
    }

    async fn send_json(
        app: &Router,
        method: &str,
        uri: &str,
        token: &str,
        body: serde_json::Value,
    ) -> (StatusCode, serde_json::Value) {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(uri)
                    .header("authorization", format!("Bearer {token}"))
                    .header("content-type", "application/json")
                    .body(Body::from(body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null))
    }

    #[tokio::test]
    async fn non_admins_only_reach_matters_they_are_members_of() {
        let dir =
            std::env::temp_dir().join(format!("tracer-disc-authz-{}", uuid::Uuid::new_v4()));
        let engine = Arc::new(VaultEngine::open(&dir).unwrap());
        let mine = engine.create_matter(matter_input("Member Matter")).unwrap();
        let other = engine.create_matter(matter_input("Other Matter")).unwrap();
        let outcome = engine
            .ingest_files(
                "1",
                &other.matter_code,
                "ops@example.com",
                "Custodian",
                vec![("memo.txt".into(), b"privileged strategy memo".to_vec())],
            )
            .unwrap();
        assert_eq!(outcome.batch.matter_code, other.matter_code);
        let other_doc = engine
            .search_documents(&serde_json::from_value(serde_json::json!({
                "matter_code": other.matter_code
            })).unwrap())
            .unwrap()
            .into_iter()
            .next()
            .expect("ingested document")
            .doc_id;

        engine
            .upsert_matter_member(
                &mine.matter_code,
                "admin@example.com",
                UpsertMatterMemberInput {
                    email: "reviewer@example.com".into(),
                    display_name: "Reviewer".into(),
                    organization: String::new(),
                    role_label: "Reviewer".into(),
                    can_view: true,
                    can_code: true,
                    can_redact: false,
                    can_export_pdf: false,
                    can_manage_users: false,
                    ticket_id: String::new(),
                },
            )
            .unwrap();

        let state = DiscoveryState {
            engine,
            jwt_secret: "secret".into(),
            internal_service_key: "svc-key".into(),
            desk_internal_url: "http://127.0.0.1:4001".into(),
            http: reqwest::Client::new(),
            timeline_exhibits_dir: dir.join("timeline_exhibits"),
            demo_active: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        };
        let app = build_discovery_router(state, None);
        let reviewer = sign_jwt(
            "secret",
            "reviewer@example.com",
            "Reviewer",
            "Reviewer",
            vec![Scope::DataRead, Scope::DataWrite],
            GatewayKind::Discovery,
            2,
        )
        .unwrap();
        let admin = sign_jwt(
            "secret",
            "admin@example.com",
            "Admin",
            "Administrator",
            vec![Scope::AdminAll],
            GatewayKind::Discovery,
            2,
        )
        .unwrap();

        // Matter list is limited to the reviewer's own matter.
        let (status, matters) = get(&app, "/api/matters", &reviewer).await;
        assert_eq!(status, StatusCode::OK);
        let codes: Vec<&str> = matters
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|m| m["matter_code"].as_str())
            .collect();
        assert_eq!(codes, vec![mine.matter_code.as_str()]);

        // A document in another matter cannot be opened, and unscoped search hides it.
        let (status, _) = get(&app, &format!("/api/documents/{other_doc}"), &reviewer).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (status, docs) = get(&app, "/api/documents", &reviewer).await;
        assert_eq!(status, StatusCode::OK);
        assert!(docs.as_array().unwrap().is_empty());
        let uri = format!("/api/documents?matter_code={}", other.matter_code);
        assert_eq!(get(&app, &uri, &reviewer).await.0, StatusCode::FORBIDDEN);

        // Aggregates need a matter the user belongs to.
        assert_eq!(get(&app, "/api/filters", &reviewer).await.0, StatusCode::BAD_REQUEST);
        let uri = format!("/api/filters?matter_code={}", mine.matter_code);
        assert_eq!(get(&app, &uri, &reviewer).await.0, StatusCode::OK);

        // Member without user-management rights cannot see member lists of other matters.
        let uri = format!("/api/matters/{}/members", other.matter_code);
        assert_eq!(get(&app, &uri, &reviewer).await.0, StatusCode::FORBIDDEN);

        // Administrators are unaffected.
        let (status, doc) = get(&app, &format!("/api/documents/{other_doc}"), &admin).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(doc["document"]["matter_code"], other.matter_code.as_str());
        let (_, all) = get(&app, "/api/matters", &admin).await;
        assert_eq!(all.as_array().unwrap().len(), 2);

        // Matter settings: members read them; coders may add tags; only managers change the rest.
        let mine_settings = format!("/api/matters/{}/settings", mine.matter_code);
        assert_eq!(get(&app, &mine_settings, &reviewer).await.0, StatusCode::OK);
        let other_settings = format!("/api/matters/{}/settings", other.matter_code);
        assert_eq!(get(&app, &other_settings, &reviewer).await.0, StatusCode::FORBIDDEN);
        let body = serde_json::json!({ "value": [{ "group": "Issue Codes", "label": "Fraud" }] });
        let (status, _) = send_json(&app, "PUT", &format!("{mine_settings}/tags"), &reviewer, body).await;
        assert_eq!(status, StatusCode::OK);
        // Custodian names chosen during External Load are kept for the matter so later loads can reuse them.
        let body = serde_json::json!({ "value": ["Jordan R. Park"] });
        let (status, _) = send_json(&app, "PUT", &format!("{mine_settings}/ingest_custodians"), &reviewer, body).await;
        assert_eq!(status, StatusCode::OK);
        let (_, stored) = get(&app, &mine_settings, &reviewer).await;
        assert_eq!(stored["ingest_custodians"]["value"][0], "Jordan R. Park");
        let body = serde_json::json!({ "value": { "eca": true } });
        let (status, _) = send_json(&app, "PUT", &format!("{mine_settings}/modules"), &reviewer, body.clone()).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (status, _) = send_json(&app, "PUT", &format!("{mine_settings}/modules"), &admin, body.clone()).await;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = send_json(&app, "PUT", &format!("{mine_settings}/not_a_setting"), &admin, body).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (_, mods) = get(&app, "/api/matter-modules", &reviewer).await;
        assert_eq!(mods[mine.matter_code.as_str()]["eca"], true);
        assert!(mods.get(other.matter_code.as_str()).is_none());

        // Purging and its audit trail are for matter managers only.
        let purge = serde_json::json!({
            "control_numbers": ["X"], "scope": "all", "ticket_id": "1", "reason": "test"
        });
        let uri = format!("/api/matters/{}/purge", mine.matter_code);
        assert_eq!(send_json(&app, "POST", &uri, &reviewer, purge).await.0, StatusCode::FORBIDDEN);
        let uri = format!("/api/matters/{}/purge-audit", mine.matter_code);
        assert_eq!(get(&app, &uri, &reviewer).await.0, StatusCode::FORBIDDEN);
        assert_eq!(get(&app, &uri, &admin).await.0, StatusCode::OK);
    }
}

// ---------------------------------------------------------------------------
// Embedded Document Review Workflow Subsystem Handlers (Phases 1-4)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct ReviewWorkspaceQuery {
    workspace_id: Option<String>,
}

#[derive(Debug, Deserialize)]
struct QueueStatusBody {
    status: String,
}

#[derive(Debug, Deserialize)]
struct BatchCheckinBody {
    status: String,
    assign_to: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ReviewMetricsQuery {
    workspace_id: String,
    downtime_threshold_minutes: Option<i64>,
    date_from: Option<String>,
    date_to: Option<String>,
}

async fn list_review_layouts(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    Query(q): Query<ReviewWorkspaceQuery>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter_param(&state, &claims, q.workspace_id.as_deref(), MatterPerm::View) {
        return resp;
    }
    match state.engine.list_coding_layouts(q.workspace_id.as_deref()) {
        Ok(rows) => Json(rows).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn list_review_queues(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    Query(q): Query<ReviewWorkspaceQuery>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter_param(&state, &claims, q.workspace_id.as_deref(), MatterPerm::View) {
        return resp;
    }
    let ws = q.workspace_id.unwrap_or_default();
    match state.engine.list_review_queues(&ws) {
        Ok(rows) => Json(rows).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn create_review_queue(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    Json(input): Json<ediscovery_engine::review_workflow::CreateQueueInput>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter(&state, &claims, &input.workspace_id, MatterPerm::Code) {
        return resp;
    }
    match state.engine.create_review_queue(&claims.email, input) {
        Ok(q) => (StatusCode::CREATED, Json(q)).into_response(),
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn update_review_queue_status(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(queue_id): AxumPath<String>,
    Json(body): Json<QueueStatusBody>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_record(&state, &claims, MatterRef::ReviewQueue, &queue_id, MatterPerm::Code) {
        return resp;
    }
    match state.engine.update_review_queue_status(&queue_id, &body.status) {
        Ok(()) => Json(serde_json::json!({ "queue_id": queue_id, "status": body.status })).into_response(),
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn list_review_batches(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(queue_id): AxumPath<String>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_record(&state, &claims, MatterRef::ReviewQueue, &queue_id, MatterPerm::View) {
        return resp;
    }
    match state.engine.list_review_batches(&queue_id) {
        Ok(rows) => Json(rows).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn checkout_review_batch(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(batch_id): AxumPath<String>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_record(&state, &claims, MatterRef::ReviewBatch, &batch_id, MatterPerm::Code) {
        return resp;
    }
    match state.engine.checkout_review_batch(&batch_id, &claims.email) {
        Ok(b) => Json(b).into_response(),
        Err(e) => json_error(StatusCode::CONFLICT, e.to_string()),
    }
}

async fn checkin_review_batch(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(batch_id): AxumPath<String>,
    Json(body): Json<BatchCheckinBody>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_record(&state, &claims, MatterRef::ReviewBatch, &batch_id, MatterPerm::Code) {
        return resp;
    }
    match state.engine.checkin_review_batch(&batch_id, &body.status, body.assign_to.as_deref()) {
        Ok(b) => Json(b).into_response(),
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn next_linear_queue_doc(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(queue_id): AxumPath<String>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_record(&state, &claims, MatterRef::ReviewQueue, &queue_id, MatterPerm::Code) {
        return resp;
    }
    match state.engine.next_linear_queue_doc(&queue_id, &claims.email) {
        Ok(doc_id) => Json(serde_json::json!({ "queue_id": queue_id, "next_doc_id": doc_id })).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn code_document_workflow(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(doc_id): AxumPath<String>,
    Json(input): Json<ediscovery_engine::review_workflow::CodeDocumentInput>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_record(&state, &claims, MatterRef::Document, &doc_id, MatterPerm::Code) {
        return resp;
    }
    if let Err(resp) = require_matter(&state, &claims, &input.workspace_id, MatterPerm::Code) {
        return resp;
    }
    if !claims.has_scope(Scope::DataWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing data:write scope to code documents.");
    }
    match state.engine.code_document_workflow(&doc_id, &claims.email, input) {
        Ok(res) => Json(res).into_response(),
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn record_review_audit(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    Json(input): Json<ediscovery_engine::review_workflow::AuditEventInput>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter(&state, &claims, &input.workspace_id, MatterPerm::View) {
        return resp;
    }
    match state.engine.record_review_audit(&claims.email, input) {
        Ok(event_id) => (StatusCode::CREATED, Json(serde_json::json!({ "event_id": event_id }))).into_response(),
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn get_review_metrics(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    Query(q): Query<ReviewMetricsQuery>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter(&state, &claims, &q.workspace_id, MatterPerm::View) {
        return resp;
    }
    let thresh = q.downtime_threshold_minutes.unwrap_or(15);
    match state.engine.compute_review_metrics(
        &q.workspace_id,
        thresh,
        q.date_from.as_deref(),
        q.date_to.as_deref(),
    ) {
        Ok(m) => Json(m).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

// ---------------------------------------------------------------------------
// Standalone Air-Gapped Timeline Exhibit Vault
// Stored strictly under {timeline_exhibits_dir}/{matter_code}/ — NEVER reads
// Discovery's SQLite documents table or vault_blobs directory.
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
struct TimelineExhibitRecord {
    id: String,
    matter_code: String,
    bates_label: String,
    title: String,
    notes: String,
    filename: String,
    stored_filename: String,
    content_type: String,
    size_bytes: u64,
    uploaded_by: String,
    uploaded_at: String,
    /// SHA-256 of the file as received at upload. Exhibits uploaded before
    /// fingerprinting existed have none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sha256: Option<String>,
}

#[derive(Debug, Deserialize)]
struct TimelineExhibitQuery {
    matter_code: Option<String>,
    token: Option<String>,
}

fn sanitize_tl_segment(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c
            } else {
                '_'
            }
        })
        .collect();
    cleaned.trim_matches('.').to_string()
}

fn verify_timeline_jwt(
    headers: &HeaderMap,
    query_token: Option<&str>,
    secret: &str,
) -> Result<Claims, Response> {
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .or(query_token)
        .ok_or_else(|| json_error(StatusCode::UNAUTHORIZED, "Missing Bearer token"))?;
    verify_jwt(secret, token)
        .map_err(|_| json_error(StatusCode::UNAUTHORIZED, "Invalid or expired JWT"))
}

fn read_tl_manifest(matter_dir: &std::path::Path) -> Vec<TimelineExhibitRecord> {
    let manifest_path = matter_dir.join("manifest.json");
    match std::fs::read_to_string(&manifest_path) {
        Ok(raw) => serde_json::from_str(&raw).unwrap_or_default(),
        Err(_) => Vec::new(),
    }
}

fn write_tl_manifest(
    matter_dir: &std::path::Path,
    records: &[TimelineExhibitRecord],
) -> Result<(), String> {
    std::fs::create_dir_all(matter_dir).map_err(|e| e.to_string())?;
    let manifest_path = matter_dir.join("manifest.json");
    let body = serde_json::to_string_pretty(records).map_err(|e| e.to_string())?;
    std::fs::write(&manifest_path, body).map_err(|e| e.to_string())
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::Digest;
    format!("{:x}", sha2::Sha256::digest(bytes))
}

/// Finds an exhibit in this matter's vault with the same contents. Exhibits
/// recorded with a fingerprint are compared by it; older ones are hashed from
/// the stored file so they are still caught.
fn find_duplicate_exhibit<'a>(
    matter_dir: &std::path::Path,
    records: &'a [TimelineExhibitRecord],
    sha256: &str,
) -> Option<&'a TimelineExhibitRecord> {
    records.iter().find(|r| match &r.sha256 {
        Some(h) => h.eq_ignore_ascii_case(sha256),
        None => std::fs::read(matter_dir.join(&r.stored_filename))
            .map(|b| sha256_hex(&b) == sha256)
            .unwrap_or(false),
    })
}

fn guess_exhibit_mime(filename: &str) -> &'static str {
    let lower = filename.to_ascii_lowercase();
    if lower.ends_with(".pdf") {
        "application/pdf"
    } else if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else if lower.ends_with(".gif") {
        "image/gif"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else if lower.ends_with(".txt") || lower.ends_with(".log") || lower.ends_with(".md") {
        "text/plain; charset=utf-8"
    } else if lower.ends_with(".csv") {
        "text/csv; charset=utf-8"
    } else if lower.ends_with(".html") || lower.ends_with(".htm") {
        "text/plain; charset=utf-8"
    } else {
        "application/octet-stream"
    }
}

async fn list_timeline_exhibits(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    Query(q): Query<TimelineExhibitQuery>,
) -> Response {
    let claims = match verify_timeline_jwt(&headers, q.token.as_deref(), &state.jwt_secret) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter_param(&state, &claims, q.matter_code.as_deref(), MatterPerm::View) {
        return resp;
    }
    if let Err(resp) = require_companion_app(&state, &claims, q.matter_code.as_deref().unwrap_or(""), "timeline") {
        return resp;
    }
    let matter = sanitize_tl_segment(q.matter_code.as_deref().unwrap_or(""));
    if matter.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "matter_code is required");
    }
    let matter_dir = state.timeline_exhibits_dir.join(&matter);
    let records = read_tl_manifest(&matter_dir);
    Json(records).into_response()
}

async fn upload_timeline_exhibit(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    mut multipart: Multipart,
) -> Response {
    let claims = match verify_timeline_jwt(&headers, None, &state.jwt_secret) {
        Ok(c) => c,
        Err(resp) => return resp,
    };

    let mut matter_code = String::new();
    let mut bates_label = String::new();
    let mut title = String::new();
    let mut notes = String::new();
    let mut orig_filename = String::new();
    let mut file_bytes: Vec<u8> = Vec::new();
    let mut allow_duplicate = false;

    while let Ok(Some(field)) = multipart.next_field().await {
        let name = field.name().unwrap_or("").to_string();
        if name == "file" {
            orig_filename = field.file_name().unwrap_or("exhibit.bin").to_string();
            match field.bytes().await {
                Ok(b) => file_bytes = b.to_vec(),
                Err(e) => return json_error(StatusCode::BAD_REQUEST, format!("Failed to read file: {e}")),
            }
        } else if let Ok(txt) = field.text().await {
            match name.as_str() {
                "matter_code" => matter_code = txt.trim().to_string(),
                "bates_label" => bates_label = txt.trim().to_string(),
                "title" => title = txt.trim().to_string(),
                "notes" => notes = txt.trim().to_string(),
                "allow_duplicate" => allow_duplicate = txt.trim() == "true",
                _ => {}
            }
        }
    }

    let safe_matter = sanitize_tl_segment(&matter_code);
    if safe_matter.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "matter_code is required");
    }
    if let Err(resp) = require_matter(&state, &claims, &matter_code, MatterPerm::Code) {
        return resp;
    }
    if let Err(resp) = require_companion_app(&state, &claims, &matter_code, "timeline") {
        return resp;
    }
    if file_bytes.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "An exhibit file is required");
    }
    if file_bytes.len() > 50 * 1024 * 1024 {
        return json_error(StatusCode::PAYLOAD_TOO_LARGE, "Exhibit file exceeds 50 MB limit");
    }

    let safe_name = {
        let s = sanitize_tl_segment(&orig_filename);
        if s.is_empty() { "exhibit.bin".to_string() } else { s }
    };
    let file_sha256 = sha256_hex(&file_bytes);
    let matter_dir = state.timeline_exhibits_dir.join(&safe_matter);
    if !allow_duplicate {
        let existing = read_tl_manifest(&matter_dir);
        if let Some(dup) = find_duplicate_exhibit(&matter_dir, &existing, &file_sha256) {
            return (
                StatusCode::CONFLICT,
                Json(serde_json::json!({
                    "error": format!(
                        "This file is already in the vault as {} ({}).",
                        dup.bates_label, dup.title
                    ),
                    "duplicate": {
                        "id": dup.id,
                        "bates_label": dup.bates_label,
                        "title": dup.title,
                    },
                    "sha256": file_sha256,
                })),
            )
                .into_response();
        }
    }
    let exhibit_id = format!("EXH-{}", &uuid::Uuid::new_v4().to_string()[..8].to_uppercase());
    let stored_filename = format!("{exhibit_id}_{safe_name}");
    if let Err(e) = std::fs::create_dir_all(&matter_dir) {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, format!("Storage error: {e}"));
    }
    if let Err(e) = std::fs::write(matter_dir.join(&stored_filename), &file_bytes) {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, format!("Write failed: {e}"));
    }

    let record = TimelineExhibitRecord {
        id: exhibit_id,
        matter_code: safe_matter.clone(),
        bates_label: if bates_label.is_empty() { safe_name.clone() } else { bates_label },
        title: if title.is_empty() { orig_filename.clone() } else { title },
        notes,
        filename: orig_filename,
        stored_filename,
        content_type: guess_exhibit_mime(&safe_name).to_string(),
        size_bytes: file_bytes.len() as u64,
        uploaded_by: claims.email,
        uploaded_at: chrono::Utc::now().to_rfc3339(),
        sha256: Some(file_sha256),
    };

    let mut records = read_tl_manifest(&matter_dir);
    records.insert(0, record.clone());
    if let Err(e) = write_tl_manifest(&matter_dir, &records) {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, format!("Manifest update failed: {e}"));
    }

    (StatusCode::CREATED, Json(record)).into_response()
}

async fn get_timeline_exhibit_file(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath((matter_code, exhibit_id)): AxumPath<(String, String)>,
    Query(q): Query<TimelineExhibitQuery>,
) -> Response {
    let claims = match verify_timeline_jwt(&headers, q.token.as_deref(), &state.jwt_secret) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter(&state, &claims, &matter_code, MatterPerm::View) {
        return resp;
    }
    if let Err(resp) = require_companion_app(&state, &claims, &matter_code, "timeline") {
        return resp;
    }
    let safe_matter = sanitize_tl_segment(&matter_code);
    let safe_id = sanitize_tl_segment(&exhibit_id);
    if safe_matter.is_empty() || safe_id.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "Invalid exhibit path");
    }
    let matter_dir = state.timeline_exhibits_dir.join(&safe_matter);
    let records = read_tl_manifest(&matter_dir);
    let Some(rec) = records.into_iter().find(|r| r.id == safe_id) else {
        return json_error(StatusCode::NOT_FOUND, "Timeline exhibit not found");
    };
    let file_path = matter_dir.join(&rec.stored_filename);
    let bytes = match std::fs::read(&file_path) {
        Ok(b) => b,
        Err(_) => return json_error(StatusCode::NOT_FOUND, "Exhibit file missing from vault"),
    };
    if let Some(expected) = &rec.sha256 {
        if !sha256_hex(&bytes).eq_ignore_ascii_case(expected) {
            return json_error(
                StatusCode::CONFLICT,
                "This exhibit no longer matches the fingerprint recorded at upload, so it was not opened.",
            );
        }
    }
    let safe_disp = sanitize_tl_segment(&rec.filename);
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, rec.content_type),
            (
                header::CONTENT_DISPOSITION,
                format!("inline; filename=\"{safe_disp}\""),
            ),
            (header::CACHE_CONTROL, "private, no-store".to_string()),
        ],
        bytes,
    )
        .into_response()
}

async fn delete_timeline_exhibit(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath((matter_code, exhibit_id)): AxumPath<(String, String)>,
) -> Response {
    let claims = match verify_timeline_jwt(&headers, None, &state.jwt_secret) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_matter(&state, &claims, &matter_code, MatterPerm::Code) {
        return resp;
    }
    if let Err(resp) = require_companion_app(&state, &claims, &matter_code, "timeline") {
        return resp;
    }
    let safe_matter = sanitize_tl_segment(&matter_code);
    let safe_id = sanitize_tl_segment(&exhibit_id);
    if safe_matter.is_empty() || safe_id.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "Invalid exhibit path");
    }
    let matter_dir = state.timeline_exhibits_dir.join(&safe_matter);
    let mut records = read_tl_manifest(&matter_dir);
    if let Some(pos) = records.iter().position(|r| r.id == safe_id) {
        let removed = records.remove(pos);
        let _ = std::fs::remove_file(matter_dir.join(&removed.stored_filename));
        if let Err(e) = write_tl_manifest(&matter_dir, &records) {
            return json_error(StatusCode::INTERNAL_SERVER_ERROR, format!("Manifest update failed: {e}"));
        }
        return Json(serde_json::json!({ "deleted": safe_id })).into_response();
    }
    json_error(StatusCode::NOT_FOUND, "Timeline exhibit not found")
}
