use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use anyhow::Result;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Multipart, Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use ediscovery_engine::{
    CreateGridViewInput, CreateMatterInput, CreateProductionInput, DedupeScope, IngestionOptions,
    OverlayRowInput, SearchQuery, UpsertMatterMemberInput, VaultEngine,
};
use serde::{Deserialize, Serialize};
use shared_models::{
    demo_users, sign_jwt, verify_jwt, Claims, GatewayKind, OperationalReceiptPayload, Scope,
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

pub fn build_discovery_router(state: DiscoveryState, web_root: Option<PathBuf>) -> Router {
    let api = Router::new()
        .route("/health", get(health))
        .route("/ws/logs", get(ws_logs_handler))
        .route("/api/auth/login", post(login))
        .route("/api/admin/login-history", get(list_login_history))
        .route("/api/ai/ask", post(ai_ask_local))
        .route("/api/auth/me", get(me))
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
        .layer(axum::extract::DefaultBodyLimit::max(256 * 1024 * 1024))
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

fn extract_discovery_claims(headers: &HeaderMap, secret: &str) -> Result<Claims, Response> {
    let auth = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .ok_or_else(|| json_error(StatusCode::UNAUTHORIZED, "Missing Bearer token"))?;

    let claims = verify_jwt(secret, auth)
        .map_err(|_| json_error(StatusCode::UNAUTHORIZED, "Invalid or expired JWT"))?;

    if !claims.has_discovery_access() {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "Access denied: Ticketing-only JWT lacks data:* scope for tracer Discovery (403 Forbidden).",
        ));
    }
    Ok(claims)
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

    let engine = state.engine.clone();
    ws.on_upgrade(move |socket| handle_log_socket(socket, engine))
}

async fn handle_log_socket(mut socket: WebSocket, engine: Arc<VaultEngine>) {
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

    while let Ok(ev) = rx.recv().await {
        if let Ok(payload) = serde_json::to_string(&ev) {
            if socket.send(Message::Text(payload)).await.is_err() {
                break;
            }
        }
    }
}

#[derive(Deserialize)]
struct AiAskRequest {
    prompt: String,
    context: Option<String>,
}

async fn ai_ask_local(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    Json(req): Json<AiAskRequest>,
) -> Response {
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
        return resp;
    }
    let ctx = req.context.unwrap_or_default();
    let trimmed_ctx: String = ctx.chars().take(6000).collect();
    let full_prompt = if trimmed_ctx.is_empty() {
        format!("You are tracer AI, an on-premise eDiscovery legal assistant. Answer concisely and accurately.\n\nQuestion: {}", req.prompt.trim())
    } else {
        format!("You are tracer AI, an on-premise eDiscovery legal assistant. Use ONLY the provided document excerpt below to answer concisely with exact citations where possible.\n\n--- DOCUMENT EXCERPT ---\n{trimmed_ctx}\n--- END EXCERPT ---\n\nTask / Question: {}", req.prompt.trim())
    };
    let ollama_url = std::env::var("TRACER_OLLAMA_URL")
        .unwrap_or_else(|_| "http://127.0.0.1:11434/api/generate".to_string());
    let model = std::env::var("TRACER_AI_MODEL").unwrap_or_else(|_| "lfm2:350m".to_string());
    let payload = serde_json::json!({
        "model": model,
        "prompt": full_prompt,
        "stream": false,
        "keep_alive": "30m",
        "options": {
            "num_ctx": 2048,
            "num_predict": 300,
            "temperature": 0.2
        }
    });
    match state.http.post(&ollama_url).json(&payload).send().await {
        Ok(resp) if resp.status().is_success() => {
            if let Ok(j) = resp.json::<serde_json::Value>().await {
                let answer = j.get("response").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                Json(serde_json::json!({
                    "model": model,
                    "on_premise": true,
                    "answer": answer
                })).into_response()
            } else {
                json_error(StatusCode::BAD_GATEWAY, "Invalid response from local AI engine")
            }
        }
        Ok(resp) => json_error(StatusCode::BAD_GATEWAY, &format!("Local AI engine returned HTTP {}", resp.status())),
        Err(e) => json_error(StatusCode::SERVICE_UNAVAILABLE, &format!("Local AI engine offline: {e}")),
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
    let claims = match extract_discovery_claims(&headers, &state.jwt_secret) {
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
    headers: HeaderMap,
    Json(req): Json<LoginRequest>,
) -> Response {
    let client_ip = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(',').next())
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|| "direct".to_string());
    let user_agent = headers
        .get("user-agent")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("Unknown")
        .to_string();

    // Brute-force protection: lock out after 5 failed attempts within 15 minutes
    if state
        .engine
        .count_recent_failed_logins(req.email.trim(), &client_ip, 900)
        .unwrap_or(0)
        >= 5
    {
        let _ = state.engine.record_login_event(
            req.email.trim(),
            "—",
            "Unknown",
            &client_ip,
            &user_agent,
            "Failed",
            "Rate-limited (5+ failed attempts in 15 min)",
        );
        return json_error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many failed sign-in attempts. Account/IP temporarily locked for 15 minutes.",
        );
    }
    let mut matched = demo_users()
        .into_iter()
        .find(|u| u.email.eq_ignore_ascii_case(req.email.trim()) && u.password == req.password);

    if matched.is_none() {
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

async fn me(State(state): State<DiscoveryState>, headers: HeaderMap) -> Response {
    match extract_discovery_claims(&headers, &state.jwt_secret) {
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
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
        return resp;
    }
    match state.engine.list_matters() {
        Ok(list) => Json(list).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn next_matter_id(State(state): State<DiscoveryState>, headers: HeaderMap) -> Response {
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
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
    let claims = match extract_discovery_claims(&headers, &state.jwt_secret) {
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
    let claims = match extract_discovery_claims(&headers, &state.jwt_secret) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if !claims.has_scope(Scope::DataWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing data:write scope to archive matters.");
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
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
        return resp;
    }
    match state.engine.search_documents(&q) {
        Ok(docs) => Json(docs).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn get_document(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(doc_id): AxumPath<String>,
) -> Response {
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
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
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
        return resp;
    }
    match state.engine.render_document_image(&doc_id) {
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
    let claims = match extract_discovery_claims(&headers, &state.jwt_secret) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if !claims.has_scope(Scope::DataWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing data:write scope to run OCR.");
    }
    match state.engine.ocr_document(&doc_id) {
        Ok(Some((control_number, ocr_status, chars, extracted_text))) => Json(serde_json::json!({
            "doc_id": doc_id,
            "control_number": control_number,
            "ocr_status": ocr_status,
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
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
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
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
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
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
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
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
        return resp;
    }
    match state.engine.smart_filters(p.matter_code.as_deref()) {
        Ok(f) => Json(f).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn get_eca(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    Query(p): Query<FilterParams>,
) -> Response {
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
        return resp;
    }
    match state.engine.eca_summary(p.matter_code.as_deref()) {
        Ok(summary) => Json(summary).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn export_concordance(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    Query(p): Query<FilterParams>,
) -> Response {
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
        return resp;
    }
    match state.engine.export_concordance_dat(p.matter_code.as_deref()) {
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
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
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
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
        return resp;
    }
    match state.engine.generate_document_pdf(&doc_id) {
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
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
        return resp;
    }
    match state.engine.list_matter_members(&matter_code) {
        Ok(list) => Json(list).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn upsert_matter_member(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(matter_code): AxumPath<String>,
    Json(req): Json<UpsertMatterMemberInput>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state.jwt_secret) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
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
    let claims = match extract_discovery_claims(&headers, &state.jwt_secret) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if !claims.has_scope(Scope::DataWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing data:write scope to remove matter members.");
    }
    match state.engine.delete_matter_member(&matter_code, member_id) {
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
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
        return resp;
    }
    match state.engine.list_productions(p.matter_code.as_deref()) {
        Ok(list) => Json(list).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn create_production(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    Json(req): Json<CreateProductionInput>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state.jwt_secret) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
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
    let claims = match extract_discovery_claims(&headers, &state.jwt_secret) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if !claims.has_scope(Scope::DataWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing data:write scope to image productions.");
    }
    match state.engine.image_and_slipsheet_production(&prod_id, &claims.email) {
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
    let claims = match extract_discovery_claims(&headers, &state.jwt_secret) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if !claims.has_scope(Scope::DataWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing data:write scope to approve production QC.");
    }
    let label = req
        .approver_label
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("@lawyer (recorded by {})", claims.email));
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
    let claims = match extract_discovery_claims(&headers, &state.jwt_secret) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if !claims.has_scope(Scope::DataWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing data:write scope to execute production run.");
    }
    match state.engine.execute_production_run(&prod_id, &claims.email) {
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
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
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
    let claims = match extract_discovery_claims(&headers, &state.jwt_secret) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if !claims.has_scope(Scope::DataWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing data:write scope to tag documents for production.");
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
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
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
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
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
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
        return resp;
    }
    let fmt = p.image_format.as_deref().unwrap_or("tif");
    match state.engine.export_production_package_zip(&prod_id, fmt) {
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
    let claims = match extract_discovery_claims(&headers, &state.jwt_secret) {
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
    let claims = match extract_discovery_claims(&headers, &state.jwt_secret) {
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
    let claims = match extract_discovery_claims(&headers, &state.jwt_secret) {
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
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
        return resp;
    }
    match state.engine.list_batches(p.matter_code.as_deref()) {
        Ok(b) => Json(b).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn publish_batch(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(batch_id): AxumPath<String>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state.jwt_secret) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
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
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
        return resp;
    }
    match state.engine.list_exceptions(p.matter_code.as_deref()) {
        Ok(e) => Json(e).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn retry_exception(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(exception_id): AxumPath<String>,
    Json(req): Json<RetryExceptionRequest>,
) -> Response {
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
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
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
        return resp;
    }
    Json(state.engine.list_jobs()).into_response()
}

async fn get_job(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    AxumPath(job_id): AxumPath<String>,
) -> Response {
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
        return resp;
    }
    match state.engine.get_job(&job_id) {
        Some(job) => Json(job).into_response(),
        None => json_error(StatusCode::NOT_FOUND, "Job not found"),
    }
}

async fn ingest_multipart(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    mut multipart: Multipart,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state.jwt_secret) {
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
    let claims = match extract_discovery_claims(&headers, &state.jwt_secret) {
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

    match state
        .engine
        .ingest_files_with_options(&format!("JOB-{clean_drop}"), &opts, files)
    {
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
    let claims = match extract_discovery_claims(&headers, &state.jwt_secret) {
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

    match state
        .engine
        .ingest_files_with_options("JOB-JSON", &opts, files)
    {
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
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
        return resp;
    }
    match state.engine.list_overlays(p.matter_code.as_deref()) {
        Ok(list) => Json(list).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn apply_overlay(
    State(state): State<DiscoveryState>,
    headers: HeaderMap,
    Json(req): Json<ApplyOverlayRequest>,
) -> Response {
    let claims = match extract_discovery_claims(&headers, &state.jwt_secret) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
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
    let claims = match extract_discovery_claims(&headers, &state.jwt_secret) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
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
    let jwt_secret = std::env::var("TRACER_JWT_SECRET")
        .unwrap_or_else(|_| "tracer-dev-jwt-secret-change-in-prod".into());
    let internal_key = std::env::var("TRACER_INTERNAL_SERVICE_KEY")
        .unwrap_or_else(|_| "tracer-dev-internal-key-change-in-prod".into());
    let web_root = PathBuf::from(
        std::env::var("WEB_ROOT").unwrap_or_else(|_| "./web/ediscovery".into()),
    );

    let engine = Arc::new(VaultEngine::open(&data_dir)?);
    // Clean-slate startup: do not auto-seed demo matters or sample documents.

    let state = DiscoveryState {
        engine,
        jwt_secret,
        internal_service_key: internal_key,
        desk_internal_url: desk_url,
        http: reqwest::Client::new(),
    };

    let app = build_discovery_router(state, Some(web_root));
    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    tracing::info!("tracer Discovery (ediscovery-gateway) listening on http://{addr}");
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, app).await?;
    Ok(())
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
            "pm@ops.local",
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
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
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
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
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
    let claims = match extract_discovery_claims(&headers, &state.jwt_secret) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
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
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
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
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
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
    let claims = match extract_discovery_claims(&headers, &state.jwt_secret) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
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
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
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
    let claims = match extract_discovery_claims(&headers, &state.jwt_secret) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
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
    let claims = match extract_discovery_claims(&headers, &state.jwt_secret) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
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
    let claims = match extract_discovery_claims(&headers, &state.jwt_secret) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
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
    if let Err(resp) = extract_discovery_claims(&headers, &state.jwt_secret) {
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
