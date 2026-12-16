use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use anyhow::Result;
use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::Argon2;
use rand_core::OsRng;
use axum::extract::{ConnectInfo, Path as AxumPath, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use shared_models::{
    sign_jwt, verify_jwt, Claims, GatewayKind, OperationalReceiptPayload,
    Scope, TicketValidationResponse, INTERNAL_SERVICE_KEY_HEADER,
};
use tower_http::cors::CorsLayer;
use tower_http::services::ServeDir;
use tracing_subscriber::EnvFilter;

mod setup;
mod it_templates;
mod billing;
mod files;
mod drops;
mod notifications;
mod attachments;
mod job_tags;
mod job_labels;
mod roles;
mod org_charts;
mod storage;

/// Failed Desk sign-ins per client IP per 15 minutes.
static LOGIN_FAILURES: std::sync::LazyLock<shared_models::SlidingWindowLimiter> =
    std::sync::LazyLock::new(|| {
        shared_models::SlidingWindowLimiter::new(10, std::time::Duration::from_secs(900))
    });

#[derive(Clone)]
pub struct DeskState {
    changes: tokio::sync::watch::Sender<u64>,
    pub db: Arc<Mutex<Connection>>,
    pub jwt_secret: String,
    pub internal_service_key: String,
    /// One-time code that claims a new install. Present only while setup is pending.
    pub setup_code: Arc<Mutex<Option<String>>>,
    /// Mirrors the stored setup state so token checks need no database lock.
    pub demo_active: Arc<std::sync::atomic::AtomicBool>,
}

impl DeskState {
    /// Wraps an opened Desk database. Reads the stored setup state; issues no setup code.
    pub fn new(conn: Connection, jwt_secret: String, internal_service_key: String) -> Self {
        let demo = setup::read_setup_state(&conn).ok() == Some(shared_models::SetupState::Demo);
        Self {
            changes: tokio::sync::watch::channel(0).0,
            db: Arc::new(Mutex::new(conn)),
            jwt_secret,
            internal_service_key,
            setup_code: Arc::new(Mutex::new(None)),
            demo_active: Arc::new(std::sync::atomic::AtomicBool::new(demo)),
        }
    }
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
    pub priority: String,
    #[serde(default)]
    pub tag: String,
    pub due_date: String,
    pub requester_email: String,
    pub assignee_email: String,
    pub approval_status: String,
    pub approved_by: Option<String>,
    pub approved_at: Option<String>,
    pub carrier_tracking: String,
    pub evidence_seal_no: String,
    pub media_serial_no: String,
    pub hsm_key_ref: String,
    pub source_sha256: String,
    pub billing_code: String,
    pub sec_checklist_json: String,
    #[serde(default)]
    pub ingest_checks: Vec<String>,
    #[serde(default)]
    pub qc_checks: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub can_close: Option<bool>,
    pub conversion_required: bool,
    pub media_type: String,
    pub conversion_stage: String,
    pub box_id: String,
    pub pages_scanned: i64,
    pub images_created: i64,
    pub conversion_tech: String,
    pub phase_status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub can_update_phase: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub can_approve: Option<bool>,
    pub phase_intake_by: Option<String>,
    pub phase_intake_at: Option<String>,
    pub phase_cpuboss_by: Option<String>,
    pub phase_cpuboss_at: Option<String>,
    pub phase_execution_by: Option<String>,
    pub phase_execution_at: Option<String>,
    pub phase_qa_by: Option<String>,
    pub phase_qa_at: Option<String>,
    pub phase_coord_by: Option<String>,
    pub phase_coord_at: Option<String>,
    pub receipt_count: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ClientSow {
    pub sow_id: String,
    pub client_name: String,
    pub matter_code: String,
    pub billing_contact: String,
    pub status: String,
    pub ingestion_rate_per_gb: f64,
    pub hosting_rate_per_gb_mo: f64,
    pub scan_rate_per_page: f64,
    pub pm_hourly_rate: f64,
    pub production_flat_fee: f64,
    pub notes: String,
    pub created_by: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ActivityEvent {
    pub event_id: i64,
    pub actor_email: String,
    pub actor_name: String,
    pub actor_role: String,
    pub action_type: String,
    pub ticket_id: Option<String>,
    pub matter_code: Option<String>,
    pub summary: String,
    pub created_at: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ClientOrg {
    #[serde(default)]
    pub onboarding: std::collections::BTreeMap<String, String>,
    pub client_id: String,
    pub name: String,
    pub firm_domain: String,
    pub primary_contact: String,
    pub contact_email: String,
    pub contact_phone: String,
    pub billing_address: String,
    pub created_by: String,
    pub created_at: String,
}

#[derive(Debug, Deserialize)]
struct CreateClientRequest {
    #[serde(default)]
    onboarding: std::collections::BTreeMap<String, String>,
    name: String,
    firm_domain: String,
    primary_contact: String,
    contact_email: String,
    contact_phone: Option<String>,
    billing_address: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ItTicket {
    pub intake: Option<it_templates::Intake>,
    pub it_ticket_id: String,
    pub title: String,
    pub category: String,
    pub priority: String,
    pub status: String,
    pub description: String,
    pub requester_email: String,
    pub assignee_email: String,
    pub resolution_notes: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Deserialize)]
struct CreateItTicketRequest {
    template_id: Option<String>,
    template_revision: Option<u32>,
    #[serde(default)]
    answers: Vec<String>,
    #[serde(default)]
    location: String,
    #[serde(default)]
    asset: String,
    title: String,
    category: String,
    priority: Option<String>,
    description: String,
    assignee_email: Option<String>,
}

#[derive(Debug, Deserialize)]
struct UpdateItTicketRequest {
    step_index: Option<usize>,
    step_done: Option<bool>,
    status: Option<String>,
    assignee_email: Option<String>,
    resolution_notes: Option<String>,
}

#[derive(Debug, Deserialize)]
struct CreateStaffRequest {
    email: String,
    display_name: String,
    role: String,
    password: String,
    desk_access: bool,
    discovery_access: bool,
    is_admin: Option<bool>,
    #[serde(default)]
    it_manage: bool,
}

#[derive(Deserialize)]
struct ItAccessRequest {
    email: String,
    it_manage: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct WorkflowTemplate {
    pub template_id: String,
    pub name: String,
    pub category: String,
    pub description: String,
    pub stages_json: String,
    pub ticket_title: String,
    pub priority: String,
    pub created_by: String,
    pub created_at: String,
}

#[derive(Debug, Deserialize)]
struct CreateTemplateRequest {
    name: String,
    category: String,
    description: Option<String>,
    stages_json: String,
    ticket_title: Option<String>,
    priority: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct EmployeeActivityRow {
    pub actor_email: String,
    pub actor_name: String,
    pub actor_role: String,
    pub tickets_created: i64,
    pub tickets_closed: i64,
    pub phases_signed: i64,
    pub conversion_updates: i64,
    pub receipts_processed: i64,
    pub total_actions: i64,
    pub last_active_utc: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct TicketComment {
    pub reply_to: Option<i64>,
    pub phase: Option<String>,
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
    pub documents_denisted: i64,
    pub exceptions_quarantined: i64,
    pub fields_mutated: i64,
    pub raw_bytes: i64,
    pub expanded_bytes: i64,
    pub started_at: String,
    pub completed_at: String,
    pub received_at: String,
}

#[derive(Debug, Serialize)]
pub struct MatterBillingSummary {
    pub matter_code: String,
    pub matter_name: String,
    pub client: String,
    pub total_tickets: i64,
    pub open_tickets: i64,
    pub receipt_count: i64,
    pub total_documents_processed: i64,
    pub total_documents_deduplicated: i64,
    pub total_documents_denisted: i64,
    pub total_raw_bytes: i64,
    pub total_expanded_bytes: i64,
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
struct InternalDropTicketRequest {
    assignee_email: Option<String>,
    prep_path: Option<String>,
    drop_id: String,
    matter_code: String,
    title: String,
    description: String,
    priority: String,
    due_date: String,
    operator_email: String,
    evidence_seal_no: String,
    source_sha256: String,
    billing_code: String,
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
    priority: Option<String>,
    tag: Option<String>,
    due_date: Option<String>,
    assignee_email: Option<String>,
    carrier_tracking: Option<String>,
    evidence_seal_no: Option<String>,
    media_serial_no: Option<String>,
    hsm_key_ref: Option<String>,
    source_sha256: Option<String>,
    billing_code: Option<String>,
    conversion_required: Option<bool>,
    media_type: Option<String>,
    conversion_stage: Option<String>,
    box_id: Option<String>,
    pages_scanned: Option<i64>,
    images_created: Option<i64>,
    conversion_tech: Option<String>,
}

#[derive(Debug, Deserialize)]
struct UpdateTicketRequest {
    claim: Option<bool>,
    status: Option<String>,
    priority: Option<String>,
    tag: Option<String>,
    due_date: Option<String>,
    assignee_email: Option<String>,
    approve: Option<bool>,
    conversion_required: Option<bool>,
    media_type: Option<String>,
    conversion_stage: Option<String>,
    box_id: Option<String>,
    pages_scanned: Option<i64>,
    images_created: Option<i64>,
    conversion_tech: Option<String>,
    complete_phase: Option<String>,
    phase_status: Option<String>,
    /// Take back the most recent completed task (Intake, Ingest or QC), so a stray Completed can be undone.
    reopen_phase: Option<String>,
}

#[derive(Debug, Deserialize)]
struct CreateSowRequest {
    client_name: String,
    matter_code: String,
    billing_contact: String,
    status: Option<String>,
    ingestion_rate_per_gb: Option<f64>,
    hosting_rate_per_gb_mo: Option<f64>,
    scan_rate_per_page: Option<f64>,
    pm_hourly_rate: Option<f64>,
    production_flat_fee: Option<f64>,
    notes: Option<String>,
}

#[derive(Debug, Deserialize)]
struct UpdateSowRequest {
    billing_contact: Option<String>,
    status: Option<String>,
    ingestion_rate_per_gb: Option<f64>,
    hosting_rate_per_gb_mo: Option<f64>,
    scan_rate_per_page: Option<f64>,
    pm_hourly_rate: Option<f64>,
    production_flat_fee: Option<f64>,
    notes: Option<String>,
}

#[derive(Debug, Deserialize)]
struct CreateCommentRequest {
    reply_to: Option<i64>,
    phase: Option<String>,
    body: String,
}

#[derive(Debug, Serialize)]
struct DirectoryEntry {
    email: String,
    display_name: String,
    role: String,
    desk_access: bool,
    discovery_access: bool,
    is_admin: bool,
    it_manage: bool,
    can_edit_it_access: bool,
}

fn ingest_checks() -> Vec<String> {
    [
        "Match the source location, matter and custodians to Intake.",
        "Confirm file types, date range and time zone.",
        "Check deduplication and system file exclusions.",
        "Verify OCR, hidden content and exception handling.",
    ].map(String::from).into()
}

fn qc_checks(category: &str) -> Vec<String> {
    let checks: &[&str] = if category == "Production Export" {
        &[
            "Check DAT delimiters, UTF-8 encoding and OPT page counts.",
            "Verify image resolution, Bates numbers and confidentiality markings.",
            "Test native file links and extracted text paths.",
            "Reconcile the privilege log and check for unredacted privileged documents.",
            "Verify delivery encryption and the SHA-256 manifest.",
        ]
    } else {
        &[
            "Reconcile source and loaded document counts.",
            "Spot-check custodians, metadata, dates and extracted text.",
            "Verify OCR, document families, attachments and duplicates.",
            "Review exceptions and record unresolved issues in the notes.",
        ]
    };
    checks.iter().map(|s| (*s).to_owned()).collect()
}

fn hash_password(password: &str) -> Result<String> {
    let salt = SaltString::generate(&mut OsRng);
    Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|hash| hash.to_string())
        .map_err(|_| anyhow::anyhow!("Could not hash staff password"))
}

fn initialize_staff_passwords(conn: &mut Connection) -> Result<()> {
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    // The column name marks the schema version, even for a legacy password
    // that happens to look like an encoded hash.
    if tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('staff_users') WHERE name = 'password')",
        [],
        |row| row.get::<_, bool>(0),
    )? {
        tx.execute_batch("ALTER TABLE staff_users RENAME COLUMN password TO password_hash")?;
        let rows = {
            let mut stmt = tx.prepare("SELECT email, password_hash FROM staff_users")?;
            let rows = stmt.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        for (email, password) in rows {
            tx.execute(
                "UPDATE staff_users SET password_hash = ? WHERE email = ?",
                params![hash_password(&password)?, email],
            )?;
        }
    }

    // Accounts are no longer created here: first-run setup (see `setup.rs`) creates the first
    // administrator or the demo accounts.
    tx.commit()?;
    Ok(())
}

pub fn init_desk_db<P: AsRef<Path>>(data_dir: P) -> Result<Connection> {
    std::fs::create_dir_all(data_dir.as_ref())?;
    let db_path = data_dir.as_ref().join("tickets.db");
    let mut conn = Connection::open(db_path)?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "foreign_keys", "ON")?;

    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS desk_files (
            id INTEGER PRIMARY KEY AUTOINCREMENT, space TEXT NOT NULL, parent INTEGER NOT NULL,
            name TEXT NOT NULL COLLATE NOCASE, folder INTEGER NOT NULL, bytes INTEGER NOT NULL,
            author TEXT NOT NULL, created_at TEXT NOT NULL, removed_at TEXT, removed_by TEXT
        );
        CREATE UNIQUE INDEX IF NOT EXISTS desk_file_names ON desk_files(space,parent,name) WHERE removed_at IS NULL;
        CREATE TABLE IF NOT EXISTS desk_file_data (id INTEGER PRIMARY KEY REFERENCES desk_files(id), body BLOB NOT NULL);
        CREATE TABLE IF NOT EXISTS desk_file_rules (
            space TEXT NOT NULL, email TEXT NOT NULL, permissions TEXT NOT NULL, PRIMARY KEY(space,email)
        );
        CREATE TABLE IF NOT EXISTS desk_access_groups (
            id INTEGER PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, description TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS desk_access_members (
            group_id INTEGER NOT NULL REFERENCES desk_access_groups(id) ON DELETE CASCADE, email TEXT NOT NULL,
            PRIMARY KEY(group_id,email)
        );
        CREATE TABLE IF NOT EXISTS desk_access_grants (
            space TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('everyone','group','user')), subject TEXT NOT NULL,
            rights TEXT NOT NULL, PRIMARY KEY(space,kind,subject)
        );
        CREATE TABLE IF NOT EXISTS desk_access_log (
            id INTEGER PRIMARY KEY, at TEXT NOT NULL, actor TEXT NOT NULL, summary TEXT NOT NULL
        );
        INSERT OR IGNORE INTO desk_access_grants(space,kind,subject,rights)
            SELECT space, CASE email WHEN '' THEN 'everyone' ELSE 'user' END, email, permissions FROM desk_file_rules;
        DELETE FROM desk_file_rules;
        CREATE TABLE IF NOT EXISTS desk_days (
            id INTEGER PRIMARY KEY, email TEXT NOT NULL, work_date TEXT NOT NULL,
            revision INTEGER NOT NULL, submitted INTEGER NOT NULL, snapshot TEXT NOT NULL,
            UNIQUE(email,work_date)
        );
        CREATE INDEX IF NOT EXISTS desk_review ON desk_days(submitted,work_date);
        CREATE TABLE IF NOT EXISTS desk_day_history (
            day_id INTEGER NOT NULL, revision INTEGER NOT NULL, actor TEXT NOT NULL,
            changed_at TEXT NOT NULL, action TEXT NOT NULL, snapshot TEXT NOT NULL,
            PRIMARY KEY(day_id,revision)
        );
        CREATE TABLE IF NOT EXISTS desk_invoices (
            id INTEGER PRIMARY KEY, issued_at TEXT NOT NULL, issuer TEXT NOT NULL, snapshot TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS desk_invoiced_lines (
            day_id INTEGER NOT NULL, line INTEGER NOT NULL, invoice_id INTEGER NOT NULL,
            PRIMARY KEY(day_id,line)
        );
        CREATE TABLE IF NOT EXISTS billing_settings (
            id INTEGER PRIMARY KEY CHECK(id=1),
            revision INTEGER NOT NULL,
            settings TEXT NOT NULL,
            updated_by TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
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
            priority TEXT NOT NULL DEFAULT 'Standard',
            due_date TEXT NOT NULL DEFAULT '',
            requester_email TEXT NOT NULL,
            assignee_email TEXT NOT NULL,
            approval_status TEXT NOT NULL DEFAULT 'Not Required',
            approved_by TEXT,
            approved_at TEXT,
            carrier_tracking TEXT NOT NULL DEFAULT '',
            evidence_seal_no TEXT NOT NULL DEFAULT '',
            media_serial_no TEXT NOT NULL DEFAULT '',
            hsm_key_ref TEXT NOT NULL DEFAULT '',
            source_sha256 TEXT NOT NULL DEFAULT '',
            billing_code TEXT NOT NULL DEFAULT '',
            sec_checklist_json TEXT NOT NULL DEFAULT '[]',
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
            documents_denisted INTEGER NOT NULL DEFAULT 0,
            exceptions_quarantined INTEGER NOT NULL,
            fields_mutated INTEGER NOT NULL,
            raw_bytes INTEGER NOT NULL DEFAULT 0,
            expanded_bytes INTEGER NOT NULL DEFAULT 0,
            started_at TEXT NOT NULL,
            completed_at TEXT NOT NULL,
            received_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS client_sows (
            sow_id TEXT PRIMARY KEY,
            client_name TEXT NOT NULL,
            matter_code TEXT NOT NULL,
            billing_contact TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'Active',
            ingestion_rate_per_gb REAL NOT NULL DEFAULT 125.0,
            hosting_rate_per_gb_mo REAL NOT NULL DEFAULT 18.0,
            scan_rate_per_page REAL NOT NULL DEFAULT 0.12,
            pm_hourly_rate REAL NOT NULL DEFAULT 225.0,
            production_flat_fee REAL NOT NULL DEFAULT 350.0,
            notes TEXT NOT NULL DEFAULT '',
            created_by TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS activity_events (
            event_id INTEGER PRIMARY KEY AUTOINCREMENT,
            actor_email TEXT NOT NULL,
            actor_name TEXT NOT NULL,
            actor_role TEXT NOT NULL,
            action_type TEXT NOT NULL,
            ticket_id TEXT,
            matter_code TEXT,
            summary TEXT NOT NULL,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS workflow_templates (
            template_id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            category TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            stages_json TEXT NOT NULL,
            created_by TEXT NOT NULL,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS clients (
            client_id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            firm_domain TEXT NOT NULL,
            primary_contact TEXT NOT NULL,
            contact_email TEXT NOT NULL,
            contact_phone TEXT NOT NULL DEFAULT '',
            billing_address TEXT NOT NULL DEFAULT '',
            created_by TEXT NOT NULL,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS it_tickets (
            it_ticket_id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            category TEXT NOT NULL,
            priority TEXT NOT NULL DEFAULT 'Standard',
            status TEXT NOT NULL DEFAULT 'Open',
            description TEXT NOT NULL,
            requester_email TEXT NOT NULL,
            assignee_email TEXT NOT NULL DEFAULT '',
            resolution_notes TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS staff_users (
            email TEXT PRIMARY KEY,
            display_name TEXT NOT NULL,
            role TEXT NOT NULL,
            password_hash TEXT NOT NULL,
            scopes_json TEXT NOT NULL,
            created_by TEXT NOT NULL DEFAULT 'system',
            created_at TEXT NOT NULL
        );
        "#,
    )?;
    conn.execute_batch(attachments::SCHEMA)?;
    job_tags::init(&conn)?;
    job_labels::init(&conn)?;
    roles::init(&conn)?;
    org_charts::init(&conn)?;

    {
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let has_onboarding: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('clients') WHERE name = 'onboarding_json')",
            [], |row| row.get(0),
        )?;
        if !has_onboarding {
            tx.execute_batch("ALTER TABLE clients ADD COLUMN onboarding_json TEXT NOT NULL DEFAULT '{}'")?;
        }
        it_templates::migrate(&tx)?;
        tx.commit()?;
    }
    initialize_staff_passwords(&mut conn)?;
    setup::migrate(&mut conn)?;

    // Seed 3 standard eDiscovery workflow templates if table is empty
    let tpl_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM workflow_templates", [], |r| r.get(0))
        .unwrap_or(0);
    if tpl_count == 0 {
        let now = Utc::now().to_rfc3339();
        let defaults = [
            (
                "TPL-INGEST-STD",
                "Standard ESI Ingestion & QA",
                "Ingestion",
                "End-to-end electronic data intake from Tracer Drop through 9-stage Rust ingestion and dual QA sign-off.",
                r#"[{"id":"intake","label":"CPU Intake","owner":"Intake"},{"id":"cpuboss","label":"CPU Boss Verification","owner":"Supervisor"},{"id":"ingest","label":"9-Stage ESI Ingestion","owner":"eDiscovery Specialist"},{"id":"qa","label":"Specialist QA Check","owner":"QA Specialist"},{"id":"coord","label":"Coordinator Final Sign-Off","owner":"Project Coordinator"}]"#,
            ),
            (
                "TPL-PHYS-SCAN",
                "Physical Media Scan, OCR & Load",
                "Ingestion",
                "Paper boxes and physical drives: chain-of-custody logging, scanning/OCR conversion markers, and vault loading.",
                r#"[{"id":"intake","label":"Physical CoC Intake","owner":"Intake"},{"id":"scan","label":"Box Scan & OCR Conversion","owner":"Intake"},{"id":"cpuboss","label":"CPU Boss Spec Check","owner":"Supervisor"},{"id":"ingest","label":"Vault Load & Indexing","owner":"eDiscovery Specialist"},{"id":"qa","label":"Specialist QA Audit","owner":"QA Specialist"},{"id":"coord","label":"Coordinator Sign-Off","owner":"Project Coordinator"}]"#,
            ),
            (
                "TPL-SEC-PROD",
                "SEC Production Deliverable & Slipsheeting",
                "Production Export",
                "Full production workflow: TIFF imaging, counsel-specified slipsheeting, counsel Pre-QC, Concordance/Opticon packaging.",
                r#"[{"id":"intake","label":"Production Spec Intake","owner":"Intake"},{"id":"cpuboss","label":"CPU Boss Spec Check","owner":"Supervisor"},{"id":"image","label":"Imaging & Slipsheeting","owner":"eDiscovery Specialist"},{"id":"tag","label":"Production Set Tagging","owner":"Production Lead"},{"id":"counsel_qc","label":"Counsel Pre-Production QC","owner":"Counsel"},{"id":"run","label":"Production Burn & Load Files","owner":"Production Lead"},{"id":"qa","label":"Specialist QA Verification","owner":"QA Specialist"},{"id":"coord","label":"Coordinator Final Release","owner":"Project Coordinator"}]"#,
            ),
        ];
        for (id, name, cat, desc, stages) in defaults {
            let _ = conn.execute(
                "INSERT OR IGNORE INTO workflow_templates (template_id, name, category, description, stages_json, created_by, created_at) VALUES (?1, ?2, ?3, ?4, ?5, 'pm@ops.local', ?6)",
                params![id, name, cat, desc, stages, now],
            );
        }
    }

    // Idempotent migrations for existing tickets.db files
    let migrations = [
        "ALTER TABLE tickets ADD COLUMN source_drop_id TEXT",
        "ALTER TABLE tickets ADD COLUMN status_before_inactive TEXT",
        "CREATE UNIQUE INDEX IF NOT EXISTS ticket_drop ON tickets(source_drop_id)",
        "ALTER TABLE workflow_templates ADD COLUMN ticket_title TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE workflow_templates ADD COLUMN priority TEXT NOT NULL DEFAULT 'Standard'",
        "ALTER TABLE tickets ADD COLUMN priority TEXT NOT NULL DEFAULT 'Standard'",
        "ALTER TABLE tickets ADD COLUMN tag TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE tickets ADD COLUMN due_date TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE tickets ADD COLUMN approval_status TEXT NOT NULL DEFAULT 'Not Required'",
        "ALTER TABLE tickets ADD COLUMN approved_by TEXT",
        "ALTER TABLE tickets ADD COLUMN approved_at TEXT",
        "ALTER TABLE tickets ADD COLUMN carrier_tracking TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE tickets ADD COLUMN evidence_seal_no TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE tickets ADD COLUMN media_serial_no TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE tickets ADD COLUMN hsm_key_ref TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE tickets ADD COLUMN source_sha256 TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE tickets ADD COLUMN billing_code TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE tickets ADD COLUMN sec_checklist_json TEXT NOT NULL DEFAULT '[]'",
        "ALTER TABLE tickets ADD COLUMN conversion_required INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE tickets ADD COLUMN media_type TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE tickets ADD COLUMN conversion_stage TEXT NOT NULL DEFAULT 'Not Applicable'",
        "ALTER TABLE tickets ADD COLUMN box_id TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE tickets ADD COLUMN pages_scanned INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE tickets ADD COLUMN images_created INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE tickets ADD COLUMN conversion_tech TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE tickets ADD COLUMN phase_intake_by TEXT",
        "ALTER TABLE tickets ADD COLUMN phase_intake_at TEXT",
        "ALTER TABLE tickets ADD COLUMN phase_cpuboss_by TEXT",
        "ALTER TABLE tickets ADD COLUMN phase_cpuboss_at TEXT",
        "ALTER TABLE tickets ADD COLUMN phase_execution_by TEXT",
        "ALTER TABLE tickets ADD COLUMN phase_execution_at TEXT",
        "ALTER TABLE tickets ADD COLUMN phase_qa_by TEXT",
        "ALTER TABLE tickets ADD COLUMN phase_qa_at TEXT",
        "ALTER TABLE tickets ADD COLUMN phase_coord_by TEXT",
        "ALTER TABLE tickets ADD COLUMN phase_coord_at TEXT",
        "ALTER TABLE ticket_comments ADD COLUMN phase TEXT",
        "ALTER TABLE ticket_comments ADD COLUMN reply_to INTEGER REFERENCES ticket_comments(comment_id)",
        "ALTER TABLE tickets ADD COLUMN phase_status TEXT NOT NULL DEFAULT 'Not started'",
        "ALTER TABLE operational_receipts ADD COLUMN documents_denisted INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE operational_receipts ADD COLUMN raw_bytes INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE operational_receipts ADD COLUMN expanded_bytes INTEGER NOT NULL DEFAULT 0",
    ];
    for sql in migrations {
        let _ = conn.execute(sql, []);
    }
    clean_legacy_owner_handles(&conn);

    notifications::init(&conn)?;
    Ok(conn)
}

/// Older databases hold workflow templates whose stages name their owner with an internal handle such as
/// "@cpu". Replace those with the role they stood for. Safe to run on every start.
fn clean_legacy_owner_handles(conn: &Connection) {
    // "@cpuboss" must come before "@cpu", which it starts with.
    const OWNERS: [(&str, &str); 8] = [
        ("@cpuboss", "Supervisor"), ("@cpu", "Intake"), ("@supervisor", "Supervisor"), ("@disco1", "eDiscovery Specialist"),
        ("@disco2", "QA Specialist"), ("@coord1", "Project Coordinator"), ("@john", "Production Lead"), ("@lawyer", "Counsel"),
    ];
    for (handle, role) in OWNERS {
        let _ = conn.execute(
            "UPDATE workflow_templates SET stages_json = REPLACE(stages_json, ?1, ?2) WHERE stages_json LIKE '%\"owner\":\"@%'",
            params![format!("\"owner\":\"{handle}\""), format!("\"owner\":\"{role}\"")],
        );
    }
    let _ = conn.execute("UPDATE workflow_templates SET description = REPLACE(description, '@lawyer Pre-QC', 'counsel Pre-QC') WHERE description LIKE '%@lawyer%'", []);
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

pub fn build_desk_router(state: DeskState, web_root: Option<PathBuf>) -> Router {
    let api = Router::new()
        .route("/health", get(health))
        .route("/api/auth/login", post(login))
        .route("/api/auth/me", get(me))
        .route("/api/auth/change-password", post(setup::change_password))
        .route("/api/setup/status", get(setup::setup_status))
        .route("/api/setup/complete", post(setup::complete_setup))
        .route("/api/admin/switch-to-production", post(setup::switch_to_production))
        .route("/api/staff/reset-password", post(setup::reset_staff_password))
        .route("/internal/admin/switch-to-production", post(setup::internal_switch_to_production))
        .route("/api/tickets/:ticket_id/follow", axum::routing::patch(notifications::follow))
        .route("/api/notifications", get(notifications::list).patch(notifications::mark))
        .route("/api/incoming-drops", get(drops::list))
        .route("/api/incoming-drops/:id/convert", post(drops::convert))
        .route("/api/matters", get(list_matters))
        .route("/api/tickets", get(list_tickets).post(create_ticket))
        .route("/api/tickets/:ticket_id", patch(update_ticket))
        .route("/api/tickets/:ticket_id/inactive", post(deactivate_ticket))
        .route("/api/tickets/:ticket_id/reactivate", post(reactivate_ticket))
        .route("/api/tickets/:ticket_id/audit", get(export_ticket_audit))
        .route("/api/job-tags", get(job_tags::list).put(job_tags::save))
        .route("/api/job-labels", get(job_labels::list).put(job_labels::save))
        .route("/api/roles", get(roles::list).put(roles::save))
        .route("/api/org-charts", get(org_charts::list).post(org_charts::create))
        .route("/api/org-charts/:id", get(org_charts::get).put(org_charts::save).delete(org_charts::remove))
        .route("/api/org-charts/:id/activate", post(org_charts::activate))
        .route("/api/admin/storage", get(storage::report))
        .route(
            "/api/tickets/:ticket_id/attachments",
            get(attachments::list)
                .post(attachments::upload)
                .layer(axum::extract::DefaultBodyLimit::max(attachments::LIMIT)),
        )
        .route(
            "/api/tickets/:ticket_id/attachments/:id",
            get(attachments::read).delete(attachments::remove),
        )
        .route(
            "/api/tickets/:ticket_id/comments",
            get(list_comments).post(create_comment),
        )
        .route("/api/receipts", get(list_receipts))
        .route("/api/billing/summary", get(billing_summary))
        .route("/api/sows", get(list_sows).post(create_sow))
        .route("/api/sows/:sow_id", patch(update_sow))
        .route("/api/clients", get(list_clients).post(create_client))
        .route("/api/it-tickets", get(list_it_tickets).post(create_it_ticket))
        .route("/api/it-templates", get(it_templates::list).post(it_templates::save))
        .route("/api/it-tickets/:it_ticket_id", patch(update_it_ticket))
        .route("/api/files", get(files::list).post(files::edit))
        .route("/api/files/access", get(files::rules).put(files::configure))
        .route("/api/files/access/check", get(files::check))
        .route("/api/files/groups", post(files::group_create))
        .route("/api/files/groups/:id", axum::routing::put(files::group_update).delete(files::group_delete))
        .route("/api/files/upload", post(files::upload).layer(axum::extract::DefaultBodyLimit::max(files::LIMIT)))
        .route("/api/files/:id", get(files::read))
        .route("/api/time", get(billing::time::list).post(billing::time::change))
        .route("/api/billing/settings", get(billing::load).put(billing::save))
        .route("/api/billing/erpnext", get(billing::import))
        .route("/api/staff", post(create_staff_user))
        .route("/api/staff/it-access", patch(set_it_access))
        .route("/api/staff/role", patch(roles::change))
        .route("/api/templates", get(list_templates).post(create_template))
        .route("/api/templates/:template_id", delete(delete_template))
        .route("/api/reports/operations", get(operations_report))
        .route("/api/directory", get(list_directory))
        .route("/internal/auth/verify", post(internal_verify_staff))
        .route(
            "/internal/tickets/:ticket_id/validate",
            get(internal_validate_ticket),
        )
        .route("/internal/receipts", post(internal_ingest_receipt))
        .route("/internal/matters", post(internal_sync_matter))
        .route("/internal/drops/ticket", post(internal_drop_ticket))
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

fn extract_desk_claims(headers: &HeaderMap, state: &DeskState) -> Result<Claims, Response> {
    let auth = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .ok_or_else(|| json_error(StatusCode::UNAUTHORIZED, "Missing Bearer token"))?;

    let claims = verify_jwt(&state.jwt_secret, auth)
        .map_err(|_| json_error(StatusCode::UNAUTHORIZED, "Invalid or expired JWT"))?;

    // Sessions opened with a sample account end as soon as demo mode is turned off.
    if setup::is_demo_email(&claims.email)
        && !state.demo_active.load(std::sync::atomic::Ordering::Relaxed)
    {
        return Err(json_error(
            StatusCode::UNAUTHORIZED,
            "Demo accounts are turned off on this server. Sign in with your own account.",
        ));
    }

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
    if expected.is_empty() || !shared_models::constant_time_eq(provided, expected) {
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

// Bound concurrent memory-hard operations independently of SQLite access.
static PASSWORD_WORKERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);

async fn find_staff_user(
    state: &DeskState,
    req: LoginRequest,
) -> Result<Option<shared_models::DemoUser>> {
    let db = Arc::clone(&state.db);
    let permit = PASSWORD_WORKERS.acquire().await?;
    tokio::task::spawn_blocking(move || -> Result<_> {
        let _permit = permit;
        let row = {
            let conn = db.lock().unwrap_or_else(|e| e.into_inner());
            conn.query_row(
                "SELECT email, display_name, role, scopes_json, password_hash FROM staff_users WHERE lower(email) = lower(?1)",
                [req.email.trim()],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?, r.get::<_, String>(4)?)),
            ).optional()?
        };
        let Some((email, display_name, role, scopes, encoded)) = row else {
            return Ok(None);
        };
        // A locked account (see `setup::lock_public_default_passwords`) holds no valid hash.
        let Ok(hash) = PasswordHash::new(&encoded) else {
            return Ok(None);
        };
        if Argon2::default().verify_password(req.password.as_bytes(), &hash).is_err() {
            return Ok(None);
        }
        Ok(Some(shared_models::DemoUser {
            email, display_name, role, scopes: serde_json::from_str(&scopes)?,
            // Older gateway clients require this field in the verification response.
            password: String::new(),
        }))
    }).await?
}

async fn login(
    State(state): State<DeskState>,
    peer: Option<ConnectInfo<SocketAddr>>,
    headers: HeaderMap,
    Json(req): Json<LoginRequest>,
) -> Response {
    let ip = shared_models::client_ip(
        peer.map(|ConnectInfo(a)| a.ip()),
        headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()),
    );
    if LOGIN_FAILURES.is_limited(&ip) {
        return json_error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many failed sign-in attempts from this address. Try again in 15 minutes.",
        );
    }
    let Ok(user) = find_staff_user(&state, req).await else {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Staff authentication unavailable");
    };

    let Some(user) = user else {
        LOGIN_FAILURES.record(&ip);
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
    match extract_desk_claims(&headers, &state) {
        Ok(c) => {
            // The title can change after sign-in (an administrator moves someone), so show the current one.
            let role = state.db.lock().unwrap_or_else(|e| e.into_inner())
                .query_row("SELECT role FROM staff_users WHERE email = ?1", [&c.email], |r| r.get::<_, String>(0))
                .unwrap_or_else(|_| c.role.clone());
            Json(UserView { email: c.email, display_name: c.display_name, role, scopes: c.scopes }).into_response()
        }
        Err(resp) => resp,
    }
}

async fn list_matters(State(state): State<DeskState>, headers: HeaderMap) -> Response {
    if let Err(resp) = extract_desk_claims(&headers, &state) {
        return resp;
    }
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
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

fn log_activity(
    conn: &Connection,
    actor_email: &str,
    actor_name: &str,
    actor_role: &str,
    action_type: &str,
    ticket_id: Option<&str>,
    matter_code: Option<&str>,
    summary: &str,
) {
    let now = Utc::now().to_rfc3339();
    let _ = conn.execute(
        r#"INSERT INTO activity_events
           (actor_email, actor_name, actor_role, action_type, ticket_id, matter_code, summary, created_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)"#,
        params![
            actor_email,
            actor_name,
            actor_role,
            action_type,
            ticket_id,
            matter_code,
            summary,
            now
        ],
    );
}

fn map_ticket_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Ticket> {
    Ok(Ticket {
        ticket_id: r.get(0)?,
        matter_code: r.get(1)?,
        title: r.get(2)?,
        category: r.get(3)?,
        description: r.get(4)?,
        status: r.get(5)?,
        priority: r.get(6)?,
        due_date: r.get(7)?,
        requester_email: r.get(8)?,
        assignee_email: r.get(9)?,
        approval_status: r.get(10)?,
        approved_by: r.get(11)?,
        approved_at: r.get(12)?,
        carrier_tracking: r.get(13)?,
        evidence_seal_no: r.get(14)?,
        media_serial_no: r.get(15)?,
        hsm_key_ref: r.get(16)?,
        source_sha256: r.get(17)?,
        billing_code: r.get(18)?,
        sec_checklist_json: r.get(19)?,
        ingest_checks: ingest_checks(),
        qc_checks: qc_checks(&r.get::<_, String>(3)?),
        can_close: None,
        conversion_required: r.get::<_, i64>(20)? != 0,
        media_type: r.get(21)?,
        conversion_stage: r.get(22)?,
        box_id: r.get(23)?,
        pages_scanned: r.get(24)?,
        images_created: r.get(25)?,
        conversion_tech: r.get(26)?,
        phase_status: r.get(40)?,
        can_update_phase: None,
        can_approve: None,
        phase_intake_by: r.get(27)?,
        phase_intake_at: r.get(28)?,
        phase_cpuboss_by: r.get(29)?,
        phase_cpuboss_at: r.get(30)?,
        phase_execution_by: r.get(31)?,
        phase_execution_at: r.get(32)?,
        phase_qa_by: r.get(33)?,
        phase_qa_at: r.get(34)?,
        phase_coord_by: r.get(35)?,
        phase_coord_at: r.get(36)?,
        receipt_count: r.get(37)?,
        created_at: r.get(38)?,
        updated_at: r.get(39)?,
        tag: r.get(41)?,
    })
}

// Submission populates phase_intake_by. The existing verification record
// marks Intake complete. Coordinator release happens at ticket closure.
const PHASES: [(&str, &str); 3] = [
    ("cpuboss", "Intake"),
    ("execution", "Ingest"),
    ("qa", "QC"),
];

fn current_phase(completed: [bool; 3]) -> Option<usize> {
    completed.iter().position(|done| !done)
}

// Staff titles are assigned by an administrator. Recheck the current grant
// and role so a prior login cannot retain a revoked workflow permission.
struct WorkflowAccess {
    admin: bool,
    /// What the person's role lets them do (see `roles::ABILITIES`). Empty if their grant or title changed since sign-in.
    abilities: Vec<String>,
}

impl WorkflowAccess {
    fn load(conn: &Connection, claims: &Claims) -> Self {
        let role = conn.query_row("SELECT role FROM staff_users WHERE email = ?1",
            [&claims.email], |r| r.get::<_, String>(0)).unwrap_or_default();
        // The title is read from the database on every request, so a person moved to another role has that
        // role's abilities at once, without signing in again.
        let active = has_current_scope(conn, claims, Scope::TicketsWrite);
        Self {
            admin: active && has_current_scope(conn, claims, Scope::AdminAll),
            abilities: if active { roles::abilities_for(conn, &role) } else { Vec::new() },
        }
    }

    fn allows(&self, key: &str, pending: bool) -> bool {
        if pending && key == "execution" { return false; }
        self.admin || self.abilities.iter().any(|a| a == key)
    }
}

async fn list_tickets(State(state): State<DeskState>, headers: HeaderMap) -> Response {
    let claims = match extract_desk_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let access = WorkflowAccess::load(&conn, &claims);
    let mut stmt = match conn.prepare(
        r#"SELECT t.ticket_id, t.matter_code, t.title, t.category, t.description, t.status,
                  t.priority, t.due_date, t.requester_email, t.assignee_email,
                  t.approval_status, t.approved_by, t.approved_at,
                  t.carrier_tracking, t.evidence_seal_no, t.media_serial_no,
                  t.hsm_key_ref, t.source_sha256, t.billing_code, t.sec_checklist_json,
                  t.conversion_required, t.media_type, t.conversion_stage, t.box_id,
                  t.pages_scanned, t.images_created, t.conversion_tech,
                  t.phase_intake_by, t.phase_intake_at, t.phase_cpuboss_by, t.phase_cpuboss_at,
                  t.phase_execution_by, t.phase_execution_at,
                  t.phase_qa_by, t.phase_qa_at, t.phase_coord_by, t.phase_coord_at,
                  (SELECT COUNT(*) FROM operational_receipts r
                   WHERE r.ticket_id = t.ticket_id OR r.reference_ticket_id = t.ticket_id) AS receipt_count,
                  t.created_at, t.updated_at, t.phase_status, t.tag
           FROM tickets t
           WHERE (t.status <> 'Inactive' OR ?1 = 1)
           ORDER BY t.ticket_id DESC"#,
    ) {
        Ok(s) => s,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    let rows = stmt
        .query_map([has_current_scope(&conn, &claims, shared_models::Scope::TicketsWrite) as i64], |row| {
            let mut t = map_ticket_row(row)?;
            let phase = current_phase([t.phase_cpuboss_by.is_some(),
                t.phase_execution_by.is_some(), t.phase_qa_by.is_some()]);
            t.can_close = Some(t.status != "Closed" && t.status != "Inactive" && phase.is_none() && access.allows("coord", false));
            let pending = t.approval_status == "Pending Approval";
            if phase.is_none() { t.phase_status = "Completed".into(); }
            t.can_update_phase = Some(t.status != "Closed" && t.status != "Inactive" &&
                phase.is_some_and(|i| access.allows(PHASES[i].0, pending)));
            t.can_approve = Some(t.status != "Closed" && t.status != "Inactive" && pending && access.allows("approve", pending)
                && !claims.email.eq_ignore_ascii_case(&t.requester_email));
            Ok(t)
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
    let claims = match extract_desk_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if !claims.has_scope(shared_models::Scope::TicketsWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing tickets:write scope to create tickets.");
    }
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM tickets", [], |r| r.get(0))
        .unwrap_or(0);
    let ticket_id = format!("{}", 1001 + count);
    let now = Utc::now().to_rfc3339();
    let priority = req
        .priority
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| job_tags::default_tag(&conn));
    if !job_tags::exists(&conn, &priority) {
        return json_error(StatusCode::BAD_REQUEST, "Choose one of the job tags.");
    }
    let tag = match job_labels::clean_tags(&conn, req.tag.as_deref().unwrap_or("")) {
        Ok(t) => t,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "Choose from the existing tags, or leave it empty."),
    };
    let due_date = req.due_date.unwrap_or_default();
    let assignee = req
        .assignee_email
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_default();
    let needs_approval = matches!(
        req.category.as_str(),
        "Metadata Overlay" | "Rollback" | "Production Export"
    );
    let approval_status = if needs_approval {
        "Pending Approval".to_string()
    } else {
        "Not Required".to_string()
    };
    let checks = qc_checks(&req.category);
    let carrier_tracking = req.carrier_tracking.unwrap_or_default();
    let evidence_seal_no = req.evidence_seal_no.unwrap_or_default();
    let media_serial_no = req.media_serial_no.unwrap_or_default();
    let hsm_key_ref = req.hsm_key_ref.unwrap_or_default();
    let source_sha256 = req.source_sha256.unwrap_or_default();
    let billing_code = req.billing_code.unwrap_or_default();
    let conversion_required = req.conversion_required.unwrap_or(false);
    let media_type = req.media_type.unwrap_or_default();
    let conversion_stage = req.conversion_stage.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| {
        if conversion_required { "Received".into() } else { "Not Applicable".into() }
    });
    let box_id = req.box_id.unwrap_or_default();
    let pages_scanned = req.pages_scanned.unwrap_or(0);
    let images_created = req.images_created.unwrap_or(0);
    let conversion_tech = req.conversion_tech.unwrap_or_default();

    let res = conn.execute(
        r#"INSERT INTO tickets
           (ticket_id, matter_code, title, category, description, status, priority, due_date,
            requester_email, assignee_email, approval_status, approved_by, approved_at,
            carrier_tracking, evidence_seal_no, media_serial_no, hsm_key_ref, source_sha256,
            billing_code, sec_checklist_json, conversion_required, media_type, conversion_stage,
            box_id, pages_scanned, images_created, conversion_tech,
            phase_intake_by, phase_intake_at, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, 'Open', ?6, ?7, ?8, ?9, ?10, NULL, NULL,
                   ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20,
                   ?21, ?22, ?23, ?24, ?25, ?26, ?26, ?26)"#,
        params![
            ticket_id,
            req.matter_code,
            req.title,
            req.category,
            req.description,
            priority,
            due_date,
            claims.email,
            assignee,
            approval_status,
            carrier_tracking,
            evidence_seal_no,
            media_serial_no,
            hsm_key_ref,
            source_sha256,
            billing_code,
            "[]",
            if conversion_required { 1 } else { 0 },
            media_type,
            conversion_stage,
            box_id,
            pages_scanned,
            images_created,
            conversion_tech,
            claims.email,
            now
        ],
    );
    if res.is_ok() && !tag.is_empty() {
        let _ = conn.execute("UPDATE tickets SET tag=?1 WHERE ticket_id=?2", params![tag, ticket_id]);
    }
    match res {
        Ok(_) => {
            state.changes.send_modify(|v| *v += 1);
            log_activity(
                &conn,
                &claims.email,
                &claims.display_name,
                &claims.role,
                "TICKET_CREATED",
                Some(&ticket_id),
                Some(&req.matter_code),
                &format!("Created {} ({}) — {}", ticket_id, req.category, req.title),
            );
            (
                StatusCode::CREATED,
                Json(Ticket {
                    ticket_id,
                    matter_code: req.matter_code,
                    title: req.title,
                    category: req.category,
                    description: req.description,
                    status: "Open".into(),
                    priority,
                    tag,
                    due_date,
                    requester_email: claims.email.clone(),
                    assignee_email: assignee,
                    approval_status,
                    approved_by: None,
                    approved_at: None,
                    carrier_tracking,
                    evidence_seal_no,
                    media_serial_no,
                    hsm_key_ref,
                    source_sha256,
                    billing_code,
                    sec_checklist_json: "[]".into(),
                    ingest_checks: ingest_checks(),
                    qc_checks: checks,
                    can_close: None,
                    conversion_required,
                    media_type,
                    conversion_stage,
                    box_id,
                    pages_scanned,
                    images_created,
                    conversion_tech,
                    phase_status: "Not started".into(),
                    can_update_phase: None,
                    can_approve: None,
                    phase_intake_by: Some(claims.email),
                    phase_intake_at: Some(now.clone()),
                    phase_cpuboss_by: None,
                    phase_cpuboss_at: None,
                    phase_execution_by: None,
                    phase_execution_at: None,
                    phase_qa_by: None,
                    phase_qa_at: None,
                    phase_coord_by: None,
                    phase_coord_at: None,
                    receipt_count: 0,
                    created_at: now.clone(),
                    updated_at: now,
                }),
            )
                .into_response()
        }
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

fn update_workflow(conn: &Connection, claims: &Claims, id: &str, matter: &str,
    req: &UpdateTicketRequest, now: &str) -> Response {
    let access = WorkflowAccess::load(conn, claims);
    let Ok(tx) = conn.unchecked_transaction() else {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Cannot begin workflow update");
    };
    let Ok((phase, status, previous, pending, requester)) = tx.query_row(
        "SELECT phase_cpuboss_by IS NOT NULL, phase_execution_by IS NOT NULL, phase_qa_by IS NOT NULL,
         status, phase_status, approval_status = 'Pending Approval', requester_email
         FROM tickets WHERE ticket_id = ?1", [id], |r| Ok((
            current_phase([r.get(0)?, r.get(1)?, r.get(2)?]),
            r.get::<_, String>(3)?, r.get::<_, String>(4)?, r.get::<_, bool>(5)?, r.get::<_, String>(6)?
         ))) else {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Cannot load workflow");
    };
    if status == "Closed" {
        return json_error(StatusCode::CONFLICT, if req.reopen_phase.is_some() {
            "This job is completed. Change its status in the job menu first, then reopen the task."
        } else { "Ticket is closed" });
    }
    let (result, action, note) = if let Some(requested) = req.reopen_phase.as_deref() {
        if req.approve == Some(true) || req.complete_phase.is_some() || req.phase_status.is_some() {
            return json_error(StatusCode::CONFLICT, "Reopening must be a separate action");
        }
        // Only the most recent completed task can be taken back, so the order of the work stays intact.
        let last_done = match phase { Some(0) => None, Some(i) => Some(i - 1), None => Some(PHASES.len() - 1) };
        let Some(index) = last_done else {
            return json_error(StatusCode::CONFLICT, "No completed task to reopen");
        };
        let (key, label) = PHASES[index];
        if requested != key {
            return json_error(StatusCode::CONFLICT, "Only the most recent completed task can be reopened. Refresh the ticket.");
        }
        if !(access.allows("coord", false) || access.allows(key, pending)) {
            return json_error(StatusCode::FORBIDDEN, "Reopening this task needs its role, a coordinator or an administrator");
        }
        // Only keys from PHASES can be interpolated into column names.
        let sql = format!("UPDATE tickets SET phase_{key}_by=NULL, phase_{key}_at=NULL,
            phase_status='In progress', updated_at=?1 WHERE ticket_id=?2");
        (tx.execute(&sql, params![now, id]), format!("PHASE_{}_REOPENED", key.to_ascii_uppercase()),
            format!("{label} changed from Completed to In progress"))
    } else if req.approve == Some(true) {
        if !pending || req.complete_phase.is_some() || req.phase_status.is_some() {
            return json_error(StatusCode::CONFLICT, "Approval must be a separate pending action");
        }
        if !access.allows("approve", pending) || claims.email.eq_ignore_ascii_case(&requester) {
            return json_error(StatusCode::FORBIDDEN, "Approval requires a different authorized reviewer");
        }
        (tx.execute("UPDATE tickets SET approval_status='Approved', approved_by=?1, approved_at=?2,
            updated_at=?2 WHERE ticket_id=?3", params![claims.email, now, id]),
            "QC_APPROVED".to_string(), "QC approval granted".to_string())
    } else {
        let Some(index) = phase else {
            return json_error(StatusCode::CONFLICT, "Workflow already complete");
        };
        let (key, label) = PHASES[index];
        if req.complete_phase.as_deref() != Some(key) {
            return json_error(StatusCode::CONFLICT, "Stage changed. Refresh the ticket.");
        }
        if !access.allows(key, pending) {
            return json_error(StatusCode::FORBIDDEN, "This stage is locked or requires a different role");
        }
        // Existing clients send only complete_phase for a single completion.
        let next = req.phase_status.as_deref().unwrap_or("Completed");
        if !matches!(next, "Not started" | "In progress" | "On hold" | "Completed") {
            return json_error(StatusCode::BAD_REQUEST, "Invalid stage status");
        }
        if previous == next {
            return Json(serde_json::json!({"ticket_id": id})).into_response();
        }
        let (result, action) = if next == "Completed" {
            // Only keys from PHASES can be interpolated into column names.
            let sql = format!("UPDATE tickets SET phase_{key}_by=?1, phase_{key}_at=?2,
                phase_status=?3, status='In Progress', updated_at=?2 WHERE ticket_id=?4");
            let last = index == PHASES.len() - 1;
            (tx.execute(&sql, params![claims.email, now, if last { "Completed" } else { "Not started" }, id]),
                format!("PHASE_{}_SIGNED", key.to_ascii_uppercase()))
        } else {
            (tx.execute("UPDATE tickets SET phase_status=?1, updated_at=?2,
                status=CASE WHEN ?1='In progress' THEN 'In Progress' WHEN ?1='On hold' THEN 'On Hold' ELSE status END WHERE ticket_id=?3",
                params![next, now, id]), "PHASE_STATUS_CHANGED".to_string())
        };
        (result, action, format!("{label} changed from {previous} to {next}"))
    };
    if !matches!(result, Ok(1)) || tx.execute(
        "INSERT INTO ticket_comments (ticket_id,author_email,author_name,body,created_at) VALUES (?1,?2,?3,?4,?5)",
        params![id, claims.email, claims.display_name, note, now]).is_err() {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Could not save stage update");
    }
    log_activity(&tx, &claims.email, &claims.display_name, &claims.role, &action, Some(id), Some(matter), &note);
    if tx.commit().is_err() {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Could not commit stage update");
    }
    Json(serde_json::json!({"ticket_id":id,"updated_at":now})).into_response()
}

// Record actual stored values in the same transaction as each edit. Workflow
// transitions already write their own history entries in update_workflow.
fn job_details(db: &Connection, id: &str) -> rusqlite::Result<Vec<String>> {
    db.query_row(
        "SELECT status, priority, due_date, assignee_email, conversion_required,
         media_type, conversion_stage, box_id, pages_scanned, images_created, conversion_tech, tag
         FROM tickets WHERE ticket_id=?1", [id], |row| {
            (0..12).map(|idx| Ok(match row.get_ref(idx)? {
                rusqlite::types::ValueRef::Text(v) => String::from_utf8_lossy(v).into_owned(),
                rusqlite::types::ValueRef::Integer(n) if idx==4 => (n!=0).to_string(),
                rusqlite::types::ValueRef::Integer(n) => n.to_string(),
                _ => String::new(),
            })).collect()
        })
}

fn record_details(db:&Connection, id:&str, actor:&Claims, now:&str, previous:Vec<String>) -> rusqlite::Result<bool> {
    let labels=["Status","Priority","Due date","Assignee","Conversion required","Media type",
        "Conversion stage","Box ID","Pages scanned","Images created","Conversion technician","Tag"];
    let mut lines=Vec::new();
    for ((label,old),new) in labels.into_iter().zip(previous).zip(job_details(db,id)?) {
        if old==new { continue; }
        let empty=if label=="Assignee" {"Unassigned"} else {"Unset"};
        // Several tags are stored one per line; history lines are split on line breaks, so show them as a list.
        let display=|v:String| if v.is_empty(){empty.to_string()}else{v.replace('\n',", ")};
        lines.push(format!("{label} changed from {} to {}",display(old),display(new)));
    }
    if lines.is_empty() {return Ok(false);}
    db.execute("INSERT INTO ticket_comments(ticket_id,author_email,author_name,body,created_at)
                VALUES (?1,?2,?3,?4,?5)",params![id,actor.email,actor.display_name,lines.join("\n"),now])?;
    Ok(true)
}

/// Anyone who can edit jobs may set one inactive: the job is kept, marked Inactive and left out of the queue and counts.
async fn deactivate_ticket(
    State(state): State<DeskState>,
    headers: HeaderMap,
    AxumPath(ticket_id): AxumPath<String>,
) -> Response {
    let claims = match extract_desk_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    if !has_current_scope(&conn, &claims, shared_models::Scope::TicketsWrite) {
        return json_error(StatusCode::FORBIDDEN, "You need permission to edit jobs to make one inactive.");
    }
    let now = Utc::now().to_rfc3339();
    let matter: Option<String> = conn
        .query_row("SELECT matter_code FROM tickets WHERE ticket_id = ?1 AND status <> 'Inactive'", params![ticket_id], |r| r.get(0))
        .optional()
        .unwrap_or(None);
    let Some(matter_code) = matter else {
        return json_error(StatusCode::NOT_FOUND, "Job not found, or it is already inactive.");
    };
    if conn
        .execute(
            "UPDATE tickets SET status_before_inactive = status, status = 'Inactive', updated_at = ?2 WHERE ticket_id = ?1",
            params![ticket_id, now],
        )
        .is_err()
    {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Could not make the job inactive.");
    }
    log_activity(&conn, &claims.email, &claims.display_name, &claims.role, "TICKET_INACTIVE",
        Some(&ticket_id), Some(&matter_code), &format!("Set job {} inactive", ticket_id));
    state.changes.send_modify(|v| *v += 1);
    Json(serde_json::json!({"ticket_id": ticket_id, "status": "Inactive"})).into_response()
}

/// Same permission: bring an inactive job back with the status it had.
async fn reactivate_ticket(
    State(state): State<DeskState>,
    headers: HeaderMap,
    AxumPath(ticket_id): AxumPath<String>,
) -> Response {
    let claims = match extract_desk_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    if !has_current_scope(&conn, &claims, shared_models::Scope::TicketsWrite) {
        return json_error(StatusCode::FORBIDDEN, "You need permission to edit jobs to reactivate one.");
    }
    let now = Utc::now().to_rfc3339();
    let row: Option<(String, Option<String>)> = conn
        .query_row("SELECT matter_code, status_before_inactive FROM tickets WHERE ticket_id = ?1 AND status = 'Inactive'", params![ticket_id], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()
        .unwrap_or(None);
    let Some((matter_code, before)) = row else {
        return json_error(StatusCode::NOT_FOUND, "That job is not inactive.");
    };
    let back = before.filter(|b| b != "Inactive").unwrap_or_else(|| "Open".into());
    if conn
        .execute(
            "UPDATE tickets SET status = ?2, status_before_inactive = NULL, updated_at = ?3 WHERE ticket_id = ?1",
            params![ticket_id, back, now],
        )
        .is_err()
    {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Could not reactivate the job.");
    }
    log_activity(&conn, &claims.email, &claims.display_name, &claims.role, "TICKET_REACTIVATED",
        Some(&ticket_id), Some(&matter_code), &format!("Reactivated job {} as {}", ticket_id, back));
    state.changes.send_modify(|v| *v += 1);
    Json(serde_json::json!({"ticket_id": ticket_id, "status": back})).into_response()
}

async fn update_ticket(
    State(state): State<DeskState>,
    headers: HeaderMap,
    AxumPath(ticket_id): AxumPath<String>,
    Json(req): Json<UpdateTicketRequest>,
) -> Response {
    let claims = match extract_desk_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if !claims.has_scope(shared_models::Scope::TicketsWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing tickets:write scope to update tickets.");
    }
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let is_inactive: bool = conn
        .query_row("SELECT status = 'Inactive' FROM tickets WHERE ticket_id = ?1", params![ticket_id], |r| r.get(0))
        .unwrap_or(false);
    if is_inactive {
        return json_error(StatusCode::CONFLICT, "This job is inactive. Reactivate it first.");
    }
    let now = Utc::now().to_rfc3339();

    let Ok((matter_code, ready)) = conn.query_row(
        "SELECT matter_code, phase_cpuboss_by IS NOT NULL AND phase_execution_by IS NOT NULL
         AND phase_qa_by IS NOT NULL FROM tickets WHERE ticket_id = ?1", [&ticket_id],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?))) else {
        return json_error(StatusCode::NOT_FOUND, "Ticket not found");
    };

    if req.complete_phase.is_some() || req.phase_status.is_some() || req.approve == Some(true) || req.reopen_phase.is_some() {
        let result=update_workflow(&conn, &claims, &ticket_id, &matter_code, &req, &now);
        if result.status().is_success() {
            notifications::changed(&conn,&ticket_id,&claims.email,&now,None);
            state.changes.send_modify(|v| *v += 1);
        }
        return result;
    }

    let save_error=||json_error(StatusCode::INTERNAL_SERVER_ERROR,"Could not save job history.");
    let Ok(conn)=conn.unchecked_transaction() else {return save_error();};
    let Ok(previous)=job_details(&conn,&ticket_id) else {return save_error();};
    if req.claim == Some(true) {
        if !has_current_scope(&conn, &claims, Scope::TicketsWrite) {
            return json_error(StatusCode::FORBIDDEN, "Desk write access required.");
        }
        // Check and assign in one statement so two people cannot claim the same job.
        return match conn.execute(
            "UPDATE tickets SET assignee_email=?1, updated_at=?2
             WHERE ticket_id=?3 AND assignee_email='' AND status!='Closed'",
            params![claims.email, now, ticket_id],
        ) {
            Ok(1) => {
                notifications::changed(&conn,&ticket_id,&claims.email,&now,None);

                log_activity(&conn, &claims.email, &claims.display_name, &claims.role,
                    "TICKET_CLAIMED", Some(&ticket_id), Some(&matter_code), "Assigned ticket to self");
                if record_details(&conn,&ticket_id,&claims,&now,previous).is_err() || conn.commit().is_err() {
                    return save_error();
                }
                state.changes.send_modify(|v| *v += 1);
                Json(serde_json::json!({"assignee_email":claims.email})).into_response()
            }
            Ok(_) => json_error(StatusCode::CONFLICT, "This ticket was already assigned or closed."),
            Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "Could not claim ticket."),
        };
    }

    if let Some(ref st) = req.status {
        if !matches!(st.as_str(), "Open" | "In Progress" | "On Hold" | "Closed") {
            return json_error(StatusCode::BAD_REQUEST, "Invalid ticket status");
        }
        if st == "Closed" {
            if !ready {
                return json_error(StatusCode::UNPROCESSABLE_ENTITY, "Complete Intake, Ingest and QC before closing");
            }
            if !WorkflowAccess::load(&conn, &claims).allows("coord", false) {
                return json_error(StatusCode::FORBIDDEN, "Only a coordinator, operations manager or admin can close");
            }
        }
        let result = conn.execute(
            "UPDATE tickets SET status=?1, updated_at=?2,
             phase_coord_by=CASE WHEN ?1='Closed' THEN ?4 ELSE phase_coord_by END,
             phase_coord_at=CASE WHEN ?1='Closed' THEN ?2 ELSE phase_coord_at END
             WHERE ticket_id=?3 AND status<>?1",
            params![st, now, ticket_id, claims.email],
        );
        match result {
            Ok(0) => return json_error(StatusCode::CONFLICT, "Ticket already has this status"),
            Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Could not save ticket status"),
            _ => {}
        }
        if st == "Closed" {
            log_activity(
                &conn,
                &claims.email,
                &claims.display_name,
                &claims.role,
                "TICKET_CLOSED",
                Some(&ticket_id),
                Some(&matter_code),
                &format!("Closed {} after QC", ticket_id),
            );
        }
    }
    if let Some(ref pr) = req.priority {
        let current: String = conn
            .query_row("SELECT priority FROM tickets WHERE ticket_id=?1", [&ticket_id], |r| r.get(0))
            .unwrap_or_default();
        if *pr != current && !job_tags::exists(&conn, pr) {
            return json_error(StatusCode::BAD_REQUEST, "Choose one of the job tags.");
        }
        let _ = conn.execute(
            "UPDATE tickets SET priority = ?1, updated_at = ?2 WHERE ticket_id = ?3",
            params![pr, now, ticket_id],
        );
    }
    if let Some(ref tag) = req.tag {
        let tag = match job_labels::clean_tags(&conn, tag) {
            Ok(t) => t,
            Err(_) => return json_error(StatusCode::BAD_REQUEST, "Choose from the existing tags, or clear them."),
        };
        let _ = conn.execute(
            "UPDATE tickets SET tag = ?1, updated_at = ?2 WHERE ticket_id = ?3",
            params![tag, now, ticket_id],
        );
    }
    if let Some(ref dd) = req.due_date {
        let _ = conn.execute(
            "UPDATE tickets SET due_date = ?1, updated_at = ?2 WHERE ticket_id = ?3",
            params![dd, now, ticket_id],
        );
    }
    let mut assigned=None;
    let mut previous_assignee=String::new();
    if let Some(ref asg) = req.assignee_email {
        previous_assignee=conn
            .query_row("SELECT assignee_email FROM tickets WHERE ticket_id=?1",[&ticket_id],|r|r.get(0))
            .unwrap_or_default();
        match conn.execute(
            "UPDATE tickets SET assignee_email = ?1, updated_at = ?2 WHERE ticket_id = ?3 AND assignee_email<>?1",
            params![asg, now, ticket_id],
        ) {
            Ok(1) => assigned=Some(asg.as_str()),
            Ok(_) => (),
            Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Could not update assignee."),
        }
    }
    if req.conversion_required.is_some()
        || req.media_type.is_some()
        || req.conversion_stage.is_some()
        || req.box_id.is_some()
        || req.pages_scanned.is_some()
        || req.images_created.is_some()
        || req.conversion_tech.is_some()
    {
        if let Some(cr) = req.conversion_required {
            let _ = conn.execute(
                "UPDATE tickets SET conversion_required = ?1, updated_at = ?2 WHERE ticket_id = ?3",
                params![if cr { 1 } else { 0 }, now, ticket_id],
            );
        }
        if let Some(ref mt) = req.media_type {
            let _ = conn.execute(
                "UPDATE tickets SET media_type = ?1, updated_at = ?2 WHERE ticket_id = ?3",
                params![mt, now, ticket_id],
            );
        }
        if let Some(ref cs) = req.conversion_stage {
            let _ = conn.execute(
                "UPDATE tickets SET conversion_stage = ?1, updated_at = ?2 WHERE ticket_id = ?3",
                params![cs, now, ticket_id],
            );
        }
        if let Some(ref bid) = req.box_id {
            let _ = conn.execute(
                "UPDATE tickets SET box_id = ?1, updated_at = ?2 WHERE ticket_id = ?3",
                params![bid, now, ticket_id],
            );
        }
        if let Some(pg) = req.pages_scanned {
            let _ = conn.execute(
                "UPDATE tickets SET pages_scanned = ?1, updated_at = ?2 WHERE ticket_id = ?3",
                params![pg, now, ticket_id],
            );
        }
        if let Some(im) = req.images_created {
            let _ = conn.execute(
                "UPDATE tickets SET images_created = ?1, updated_at = ?2 WHERE ticket_id = ?3",
                params![im, now, ticket_id],
            );
        }
        if let Some(ref ct) = req.conversion_tech {
            let _ = conn.execute(
                "UPDATE tickets SET conversion_tech = ?1, updated_at = ?2 WHERE ticket_id = ?3",
                params![ct, now, ticket_id],
            );
        }
        log_activity(
            &conn,
            &claims.email,
            &claims.display_name,
            &claims.role,
            "CONVERSION_UPDATED",
            Some(&ticket_id),
            Some(&matter_code),
            &format!(
                "Updated physical conversion markers on {} (stage: {}, pages: {})",
                ticket_id,
                req.conversion_stage.as_deref().unwrap_or("updated"),
                req.pages_scanned.unwrap_or(0)
            ),
        );
    }
    let Ok(changed)=record_details(&conn,&ticket_id,&claims,&now,previous) else {return save_error();};
    if changed {
        notifications::reassigned(&conn,&ticket_id,&claims.email,&now,assigned,&previous_assignee);
    }
    if conn.commit().is_err() {return save_error();}
    if changed {
        state.changes.send_modify(|v| *v += 1);
    }
    Json(serde_json::json!({ "ticket_id": ticket_id, "updated_at": now })).into_response()
}

async fn export_ticket_audit(
    State(state): State<DeskState>,
    headers: HeaderMap,
    AxumPath(ticket_id): AxumPath<String>,
) -> Response {
    if let Err(resp) = extract_desk_claims(&headers, &state) {
        return resp;
    }
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let ticket = conn
        .query_row(
            r#"SELECT t.ticket_id, t.matter_code, t.title, t.category, t.description, t.status,
                      t.priority, t.due_date, t.requester_email, t.assignee_email,
                      t.approval_status, t.approved_by, t.approved_at,
                      t.carrier_tracking, t.evidence_seal_no, t.media_serial_no,
                      t.hsm_key_ref, t.source_sha256, t.billing_code, t.sec_checklist_json,
                      t.conversion_required, t.media_type, t.conversion_stage, t.box_id,
                      t.pages_scanned, t.images_created, t.conversion_tech,
                      t.phase_intake_by, t.phase_intake_at, t.phase_cpuboss_by, t.phase_cpuboss_at,
                      t.phase_execution_by, t.phase_execution_at,
                      t.phase_qa_by, t.phase_qa_at, t.phase_coord_by, t.phase_coord_at,
                      (SELECT COUNT(*) FROM operational_receipts r
                       WHERE r.ticket_id = t.ticket_id OR r.reference_ticket_id = t.ticket_id),
                      t.created_at, t.updated_at, t.phase_status, t.tag
               FROM tickets t WHERE t.ticket_id = ?1"#,
            params![ticket_id],
            map_ticket_row,
        )
        .optional()
        .unwrap_or(None);

    let Some(ticket) = ticket else {
        return json_error(StatusCode::NOT_FOUND, "Ticket not found");
    };

    let comments: Vec<TicketComment> = conn
        .prepare("SELECT comment_id, ticket_id, author_email, author_name, body, created_at, phase, reply_to FROM ticket_comments WHERE ticket_id = ?1 ORDER BY comment_id ASC")
        .and_then(|mut s| {
            s.query_map(params![ticket_id], |r| {
                Ok(TicketComment {
                    phase: r.get(6)?,
                    reply_to: r.get(7)?,
                    comment_id: r.get(0)?,
                    ticket_id: r.get(1)?,
                    author_email: r.get(2)?,
                    author_name: r.get(3)?,
                    body: r.get(4)?,
                    created_at: r.get(5)?,
                })
            })
            .and_then(|m| m.collect::<std::result::Result<Vec<_>, _>>())
        })
        .unwrap_or_default();

    let receipts: Vec<StoredReceipt> = conn
        .prepare(
            r#"SELECT receipt_id, kind, ticket_id, reference_ticket_id, reference_operation_id,
                      matter_code, operator_email, status, documents_processed, documents_deduplicated,
                      documents_denisted, exceptions_quarantined, fields_mutated, raw_bytes,
                      expanded_bytes, started_at, completed_at, received_at
               FROM operational_receipts
               WHERE ticket_id = ?1 OR reference_ticket_id = ?1
               ORDER BY received_at ASC"#,
        )
        .and_then(|mut s| {
            s.query_map(params![ticket_id], map_receipt_row)
                .and_then(|m| m.collect::<std::result::Result<Vec<_>, _>>())
        })
        .unwrap_or_default();

    let mut report = format!(
        "TRACER DESK -- CHAIN OF CUSTODY AUDIT REPORT\r\nExported UTC: {}\r\nZero-PII Guarantee: true\r\nTicket ID: {}\r\nMatter: #{}\r\nCategory: {}\r\nStatus: {} (Priority: {})\r\nTitle: {}\r\nApproval: {}\r\n\r\nVERIFIED RECEIPTS ({}):\r\n",
        Utc::now().to_rfc3339(),
        ticket.ticket_id,
        ticket.matter_code,
        ticket.category,
        ticket.status,
        ticket.priority,
        ticket.title,
        ticket.approval_status,
        receipts.len()
    );
    for r in &receipts {
        report.push_str(&format!(
            "- {} | {} | Status: {} | Operator: {} | Docs: {} | Mutated: {} | Completed: {}\r\n",
            r.receipt_id, r.kind, r.status, r.operator_email, r.documents_processed, r.fields_mutated, r.completed_at
        ));
    }
    report.push_str(&format!("\r\nACTIVITY LOG ({}):\r\n", comments.len()));
    for c in &comments {
        report.push_str(&format!(
            "- [{}] {} ({}): {}\r\n",
            c.created_at, c.author_name, c.author_email, c.body
        ));
    }

    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "text/plain; charset=utf-8"),
            (
                header::CONTENT_DISPOSITION,
                "attachment; filename=\"tracer_coc_audit.txt\"",
            ),
        ],
        report,
    )
        .into_response()
}

async fn list_comments(
    State(state): State<DeskState>,
    headers: HeaderMap,
    AxumPath(ticket_id): AxumPath<String>,
) -> Response {
    if let Err(resp) = extract_desk_claims(&headers, &state) {
        return resp;
    }
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let mut stmt = match conn.prepare(
        "SELECT comment_id, ticket_id, author_email, author_name, body, created_at, phase, reply_to FROM ticket_comments WHERE ticket_id = ?1 ORDER BY comment_id ASC",
    ) {
        Ok(s) => s,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    let rows = stmt
        .query_map(params![ticket_id], |r| {
            Ok(TicketComment {
                phase: r.get(6)?,
                reply_to: r.get(7)?,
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
    let claims = match extract_desk_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    if !has_current_scope(&conn, &claims, Scope::TicketsWrite) {
        return json_error(StatusCode::FORBIDDEN, "Ticket write access required to add notes");
    }
    if req.phase.as_deref().is_some_and(|phase| !PHASES.iter().any(|(key, _)| *key == phase)) {
        return json_error(StatusCode::BAD_REQUEST, "Unknown ticket stage");
    }
    if let Some(parent) = req.reply_to {
        let valid = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM ticket_comments WHERE comment_id=?1 AND ticket_id=?2 AND phase=?3)",
            params![parent, ticket_id, req.phase], |row| row.get::<_, bool>(0),
        );
        if !matches!(valid, Ok(true)) {
            return json_error(StatusCode::BAD_REQUEST, "Reply to a note in this ticket and stage.");
        }
    }
    let body = req.body.trim().to_owned();
    if body.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "Enter a note first");
    }
    let now = Utc::now().to_rfc3339();
    match conn.execute(
        "INSERT INTO ticket_comments (ticket_id, author_email, author_name, body, created_at, phase, reply_to)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![ticket_id, claims.email, claims.display_name, body, now, req.phase, req.reply_to],
    ) {
        Ok(_) => {
            state.changes.send_modify(|v| *v += 1);
            let id = conn.last_insert_rowid();
            (
                StatusCode::CREATED,
                Json(TicketComment {
                    comment_id: id,
                    reply_to: req.reply_to,
                    phase: req.phase,
                    ticket_id,
                    author_email: claims.email,
                    author_name: claims.display_name,
                    body,
                    created_at: now,
                }),
            )
                .into_response()
        }
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

fn map_receipt_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<StoredReceipt> {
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
        documents_denisted: r.get(10)?,
        exceptions_quarantined: r.get(11)?,
        fields_mutated: r.get(12)?,
        raw_bytes: r.get(13)?,
        expanded_bytes: r.get(14)?,
        started_at: r.get(15)?,
        completed_at: r.get(16)?,
        received_at: r.get(17)?,
    })
}

async fn list_receipts(State(state): State<DeskState>, headers: HeaderMap) -> Response {
    if let Err(resp) = extract_desk_claims(&headers, &state) {
        return resp;
    }
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let mut stmt = match conn.prepare(
        r#"SELECT receipt_id, kind, ticket_id, reference_ticket_id, reference_operation_id,
                  matter_code, operator_email, status, documents_processed, documents_deduplicated,
                  documents_denisted, exceptions_quarantined, fields_mutated, raw_bytes,
                  expanded_bytes, started_at, completed_at, received_at
           FROM operational_receipts ORDER BY received_at DESC"#,
    ) {
        Ok(s) => s,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    let rows = stmt
        .query_map([], map_receipt_row)
        .and_then(|m| m.collect::<std::result::Result<Vec<_>, _>>());

    match rows {
        Ok(list) => Json(list).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn billing_summary(State(state): State<DeskState>, headers: HeaderMap) -> Response {
    if let Err(resp) = extract_desk_claims(&headers, &state) {
        return resp;
    }
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let mut stmt = match conn.prepare(
        r#"SELECT m.matter_code, m.name, m.client,
                  (SELECT COUNT(*) FROM tickets t WHERE t.matter_code = m.matter_code),
                  (SELECT COUNT(*) FROM tickets t WHERE t.matter_code = m.matter_code AND t.status != 'Closed'),
                  (SELECT COUNT(*) FROM operational_receipts r WHERE r.matter_code = m.matter_code),
                  (SELECT COALESCE(SUM(r.documents_processed), 0) FROM operational_receipts r WHERE r.matter_code = m.matter_code),
                  (SELECT COALESCE(SUM(r.documents_deduplicated), 0) FROM operational_receipts r WHERE r.matter_code = m.matter_code),
                  (SELECT COALESCE(SUM(r.documents_denisted), 0) FROM operational_receipts r WHERE r.matter_code = m.matter_code),
                  (SELECT COALESCE(SUM(r.raw_bytes), 0) FROM operational_receipts r WHERE r.matter_code = m.matter_code),
                  (SELECT COALESCE(SUM(r.expanded_bytes), 0) FROM operational_receipts r WHERE r.matter_code = m.matter_code)
           FROM matters m
           ORDER BY m.created_at DESC"#,
    ) {
        Ok(s) => s,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    let rows = stmt
        .query_map([], |r| {
            Ok(MatterBillingSummary {
                matter_code: r.get(0)?,
                matter_name: r.get(1)?,
                client: r.get(2)?,
                total_tickets: r.get(3)?,
                open_tickets: r.get(4)?,
                receipt_count: r.get(5)?,
                total_documents_processed: r.get(6)?,
                total_documents_deduplicated: r.get(7)?,
                total_documents_denisted: r.get(8)?,
                total_raw_bytes: r.get(9)?,
                total_expanded_bytes: r.get(10)?,
            })
        })
        .and_then(|m| m.collect::<std::result::Result<Vec<_>, _>>());

    match rows {
        Ok(list) => Json(list).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn list_sows(State(state): State<DeskState>, headers: HeaderMap) -> Response {
    if let Err(resp) = extract_desk_claims(&headers, &state) {
        return resp;
    }
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let mut stmt = match conn.prepare(
        r#"SELECT sow_id, client_name, matter_code, billing_contact, status,
                  ingestion_rate_per_gb, hosting_rate_per_gb_mo, scan_rate_per_page,
                  pm_hourly_rate, production_flat_fee, notes, created_by, created_at, updated_at
           FROM client_sows ORDER BY created_at DESC"#,
    ) {
        Ok(s) => s,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    let rows = stmt
        .query_map([], |r| {
            Ok(ClientSow {
                sow_id: r.get(0)?,
                client_name: r.get(1)?,
                matter_code: r.get(2)?,
                billing_contact: r.get(3)?,
                status: r.get(4)?,
                ingestion_rate_per_gb: r.get(5)?,
                hosting_rate_per_gb_mo: r.get(6)?,
                scan_rate_per_page: r.get(7)?,
                pm_hourly_rate: r.get(8)?,
                production_flat_fee: r.get(9)?,
                notes: r.get(10)?,
                created_by: r.get(11)?,
                created_at: r.get(12)?,
                updated_at: r.get(13)?,
            })
        })
        .and_then(|m| m.collect::<std::result::Result<Vec<_>, _>>());

    match rows {
        Ok(list) => Json(list).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn create_sow(
    State(state): State<DeskState>,
    headers: HeaderMap,
    Json(req): Json<CreateSowRequest>,
) -> Response {
    let claims = match extract_desk_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if !claims.has_scope(shared_models::Scope::TicketsWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing tickets:write scope to create SOWs.");
    }
    if req.client_name.trim().is_empty() || req.matter_code.trim().is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "client_name and matter_code are required");
    }
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM client_sows", [], |r| r.get(0))
        .unwrap_or(0);
    let sow_id = format!("SOW-2026-{:03}", count + 1);
    let now = Utc::now().to_rfc3339();
    let status = req.status.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "Active".into());
    let ing = req.ingestion_rate_per_gb.unwrap_or(125.0);
    let host = req.hosting_rate_per_gb_mo.unwrap_or(18.0);
    let scan = req.scan_rate_per_page.unwrap_or(0.12);
    let pm = req.pm_hourly_rate.unwrap_or(225.0);
    let prod = req.production_flat_fee.unwrap_or(350.0);
    let notes = req.notes.unwrap_or_default();

    let res = conn.execute(
        r#"INSERT INTO client_sows
           (sow_id, client_name, matter_code, billing_contact, status,
            ingestion_rate_per_gb, hosting_rate_per_gb_mo, scan_rate_per_page,
            pm_hourly_rate, production_flat_fee, notes, created_by, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?13)"#,
        params![
            sow_id,
            req.client_name.trim(),
            req.matter_code.trim(),
            req.billing_contact.trim(),
            status,
            ing,
            host,
            scan,
            pm,
            prod,
            notes,
            claims.email,
            now
        ],
    );
    match res {
        Ok(_) => {
            log_activity(
                &conn,
                &claims.email,
                &claims.display_name,
                &claims.role,
                "SOW_CREATED",
                None,
                Some(req.matter_code.trim()),
                &format!("Created {} for {} (Matter #{})", sow_id, req.client_name.trim(), req.matter_code.trim()),
            );
            (
                StatusCode::CREATED,
                Json(ClientSow {
                    sow_id,
                    client_name: req.client_name.trim().into(),
                    matter_code: req.matter_code.trim().into(),
                    billing_contact: req.billing_contact.trim().into(),
                    status,
                    ingestion_rate_per_gb: ing,
                    hosting_rate_per_gb_mo: host,
                    scan_rate_per_page: scan,
                    pm_hourly_rate: pm,
                    production_flat_fee: prod,
                    notes,
                    created_by: claims.email,
                    created_at: now.clone(),
                    updated_at: now,
                }),
            )
                .into_response()
        }
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn update_sow(
    State(state): State<DeskState>,
    headers: HeaderMap,
    AxumPath(sow_id): AxumPath<String>,
    Json(req): Json<UpdateSowRequest>,
) -> Response {
    let claims = match extract_desk_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if !claims.has_scope(shared_models::Scope::TicketsWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing tickets:write scope to update SOWs.");
    }
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let now = Utc::now().to_rfc3339();
    if let Some(ref bc) = req.billing_contact {
        let _ = conn.execute("UPDATE client_sows SET billing_contact = ?1, updated_at = ?2 WHERE sow_id = ?3", params![bc, now, sow_id]);
    }
    if let Some(ref st) = req.status {
        let _ = conn.execute("UPDATE client_sows SET status = ?1, updated_at = ?2 WHERE sow_id = ?3", params![st, now, sow_id]);
    }
    if let Some(v) = req.ingestion_rate_per_gb {
        let _ = conn.execute("UPDATE client_sows SET ingestion_rate_per_gb = ?1, updated_at = ?2 WHERE sow_id = ?3", params![v, now, sow_id]);
    }
    if let Some(v) = req.hosting_rate_per_gb_mo {
        let _ = conn.execute("UPDATE client_sows SET hosting_rate_per_gb_mo = ?1, updated_at = ?2 WHERE sow_id = ?3", params![v, now, sow_id]);
    }
    if let Some(v) = req.scan_rate_per_page {
        let _ = conn.execute("UPDATE client_sows SET scan_rate_per_page = ?1, updated_at = ?2 WHERE sow_id = ?3", params![v, now, sow_id]);
    }
    if let Some(v) = req.pm_hourly_rate {
        let _ = conn.execute("UPDATE client_sows SET pm_hourly_rate = ?1, updated_at = ?2 WHERE sow_id = ?3", params![v, now, sow_id]);
    }
    if let Some(v) = req.production_flat_fee {
        let _ = conn.execute("UPDATE client_sows SET production_flat_fee = ?1, updated_at = ?2 WHERE sow_id = ?3", params![v, now, sow_id]);
    }
    if let Some(ref n) = req.notes {
        let _ = conn.execute("UPDATE client_sows SET notes = ?1, updated_at = ?2 WHERE sow_id = ?3", params![n, now, sow_id]);
    }
    log_activity(
        &conn,
        &claims.email,
        &claims.display_name,
        &claims.role,
        "SOW_UPDATED",
        None,
        None,
        &format!("Updated SOW pricing/terms on {}", sow_id),
    );
    Json(serde_json::json!({ "sow_id": sow_id, "updated_at": now })).into_response()
}

async fn operations_report(State(state): State<DeskState>, headers: HeaderMap) -> Response {
    if let Err(resp) = extract_desk_claims(&headers, &state) {
        return resp;
    }
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());

    let total_tickets: i64 = conn.query_row("SELECT COUNT(*) FROM tickets", [], |r| r.get(0)).unwrap_or(0);
    let open_tickets: i64 = conn.query_row("SELECT COUNT(*) FROM tickets WHERE status = 'Open'", [], |r| r.get(0)).unwrap_or(0);
    let in_progress_tickets: i64 = conn.query_row("SELECT COUNT(*) FROM tickets WHERE status = 'In Progress'", [], |r| r.get(0)).unwrap_or(0);
    let closed_tickets: i64 = conn.query_row("SELECT COUNT(*) FROM tickets WHERE status = 'Closed'", [], |r| r.get(0)).unwrap_or(0);
    let qa_signed_tickets: i64 = conn.query_row("SELECT COUNT(*) FROM tickets WHERE phase_qa_by IS NOT NULL", [], |r| r.get(0)).unwrap_or(0);
    let coord_signed_tickets: i64 = conn.query_row("SELECT COUNT(*) FROM tickets WHERE phase_coord_by IS NOT NULL", [], |r| r.get(0)).unwrap_or(0);
    let total_pages_scanned: i64 = conn.query_row("SELECT COALESCE(SUM(pages_scanned), 0) FROM tickets", [], |r| r.get(0)).unwrap_or(0);
    let active_sows: i64 = conn.query_row("SELECT COUNT(*) FROM client_sows WHERE status = 'Active'", [], |r| r.get(0)).unwrap_or(0);

    let (total_docs_indexed, total_raw_bytes, total_expanded_bytes): (i64, i64, i64) = conn
        .query_row(
            "SELECT COALESCE(SUM(documents_processed),0), COALESCE(SUM(raw_bytes),0), COALESCE(SUM(expanded_bytes),0) FROM operational_receipts",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap_or((0, 0, 0));

    // Per-matter revenue calculation using SOW rates (or default rates when no SOW yet)
    let mut matter_profitability = Vec::new();
    let mut est_ing_rev = 0.0_f64;
    let mut est_host_rev = 0.0_f64;
    let mut est_conv_rev = 0.0_f64;
    let mut est_prod_rev = 0.0_f64;

    if let Ok(mut stmt) = conn.prepare(
        r#"SELECT m.matter_code, m.name, m.client,
                  COALESCE((SELECT s.sow_id FROM client_sows s WHERE s.matter_code = m.matter_code ORDER BY s.created_at DESC LIMIT 1), 'Standard Rate'),
                  COALESCE((SELECT s.ingestion_rate_per_gb FROM client_sows s WHERE s.matter_code = m.matter_code ORDER BY s.created_at DESC LIMIT 1), 125.0),
                  COALESCE((SELECT s.hosting_rate_per_gb_mo FROM client_sows s WHERE s.matter_code = m.matter_code ORDER BY s.created_at DESC LIMIT 1), 18.0),
                  COALESCE((SELECT s.scan_rate_per_page FROM client_sows s WHERE s.matter_code = m.matter_code ORDER BY s.created_at DESC LIMIT 1), 0.12),
                  COALESCE((SELECT s.production_flat_fee FROM client_sows s WHERE s.matter_code = m.matter_code ORDER BY s.created_at DESC LIMIT 1), 350.0),
                  COALESCE((SELECT SUM(r.raw_bytes) FROM operational_receipts r WHERE r.matter_code = m.matter_code), 0),
                  COALESCE((SELECT SUM(r.expanded_bytes) FROM operational_receipts r WHERE r.matter_code = m.matter_code), 0),
                  COALESCE((SELECT SUM(t.pages_scanned) FROM tickets t WHERE t.matter_code = m.matter_code), 0),
                  COALESCE((SELECT COUNT(*) FROM tickets t WHERE t.matter_code = m.matter_code AND t.category = 'Production Export'), 0),
                  COALESCE((SELECT COUNT(*) FROM tickets t WHERE t.matter_code = m.matter_code), 0)
           FROM matters m ORDER BY m.created_at DESC"#,
    ) {
        if let Ok(rows) = stmt.query_map([], |r| {
            let matter_code: String = r.get(0)?;
            let name: String = r.get(1)?;
            let client: String = r.get(2)?;
            let sow_id: String = r.get(3)?;
            let ing_rate: f64 = r.get(4)?;
            let host_rate: f64 = r.get(5)?;
            let scan_rate: f64 = r.get(6)?;
            let prod_fee: f64 = r.get(7)?;
            let raw_b: i64 = r.get(8)?;
            let exp_b: i64 = r.get(9)?;
            let pages: i64 = r.get(10)?;
            let prod_cnt: i64 = r.get(11)?;
            let tkt_cnt: i64 = r.get(12)?;

            // Minimum 1 GB billable unit if any data ingested for realistic vendor billing
            let billable_ing_gb = if raw_b > 0 { (raw_b as f64 / 1_073_741_824.0).max(1.0) } else { 0.0 };
            let billable_host_gb = if exp_b > 0 { (exp_b as f64 / 1_073_741_824.0).max(1.0) } else { 0.0 };
            let ing_rev = billable_ing_gb * ing_rate;
            let host_rev = billable_host_gb * host_rate;
            let conv_rev = (pages as f64) * scan_rate;
            let prod_rev = (prod_cnt as f64) * prod_fee;
            let total_rev = ing_rev + host_rev + conv_rev + prod_rev;

            Ok((
                serde_json::json!({
                    "matter_code": matter_code,
                    "matter_name": name,
                    "client": client,
                    "sow_id": sow_id,
                    "ticket_count": tkt_cnt,
                    "pages_scanned": pages,
                    "ingestion_revenue": (ing_rev * 100.0).round() / 100.0,
                    "hosting_revenue": (host_rev * 100.0).round() / 100.0,
                    "conversion_revenue": (conv_rev * 100.0).round() / 100.0,
                    "production_revenue": (prod_rev * 100.0).round() / 100.0,
                    "total_revenue": (total_rev * 100.0).round() / 100.0,
                }),
                ing_rev,
                host_rev,
                conv_rev,
                prod_rev,
            ))
        }) {
            for row in rows.flatten() {
                matter_profitability.push(row.0);
                est_ing_rev += row.1;
                est_host_rev += row.2;
                est_conv_rev += row.3;
                est_prod_rev += row.4;
            }
        }
    }

    // Client Operations totals and its audit feed share the same workspace boundary.
    let employee_daily_stats: Vec<EmployeeActivityRow> = conn
        .prepare(
            r#"SELECT actor_email, actor_name, actor_role,
                      SUM(CASE WHEN action_type = 'TICKET_CREATED' THEN 1 ELSE 0 END),
                      SUM(CASE WHEN action_type = 'TICKET_CLOSED' THEN 1 ELSE 0 END),
                      SUM(CASE WHEN action_type IN ('PHASE_CPUBOSS_SIGNED','PHASE_EXECUTION_SIGNED','PHASE_QA_SIGNED','PHASE_COORD_SIGNED') THEN 1 ELSE 0 END),
                      SUM(CASE WHEN action_type = 'CONVERSION_UPDATED' THEN 1 ELSE 0 END),
                      SUM(CASE WHEN action_type = 'RECEIPT_INGESTED' THEN 1 ELSE 0 END),
                      COUNT(*),
                      MAX(created_at)
               FROM activity_events
               WHERE action_type NOT GLOB 'IT_*'
               GROUP BY actor_email
               ORDER BY COUNT(*) DESC"#,
        )
        .and_then(|mut s| {
            s.query_map([], |r| {
                Ok(EmployeeActivityRow {
                    actor_email: r.get(0)?,
                    actor_name: r.get(1)?,
                    actor_role: r.get(2)?,
                    tickets_created: r.get(3)?,
                    tickets_closed: r.get(4)?,
                    phases_signed: r.get(5)?,
                    conversion_updates: r.get(6)?,
                    receipts_processed: r.get(7)?,
                    total_actions: r.get(8)?,
                    last_active_utc: r.get(9)?,
                })
            })
            .and_then(|m| m.collect::<std::result::Result<Vec<_>, _>>())
        })
        .unwrap_or_default();

    let recent_activity: Vec<ActivityEvent> = conn
        .prepare(
            r#"SELECT event_id, actor_email, actor_name, actor_role, action_type, ticket_id, matter_code, summary, created_at
               FROM activity_events WHERE action_type NOT GLOB 'IT_*'
               ORDER BY event_id DESC LIMIT 50"#,
        )
        .and_then(|mut s| {
            s.query_map([], |r| {
                Ok(ActivityEvent {
                    event_id: r.get(0)?,
                    actor_email: r.get(1)?,
                    actor_name: r.get(2)?,
                    actor_role: r.get(3)?,
                    action_type: r.get(4)?,
                    ticket_id: r.get(5)?,
                    matter_code: r.get(6)?,
                    summary: r.get(7)?,
                    created_at: r.get(8)?,
                })
            })
            .and_then(|m| m.collect::<std::result::Result<Vec<_>, _>>())
        })
        .unwrap_or_default();

    let total_est_rev = est_ing_rev + est_host_rev + est_conv_rev + est_prod_rev;
    Json(serde_json::json!({
        "generated_at_utc": Utc::now().to_rfc3339(),
        "company_kpis": {
            "total_tickets": total_tickets,
            "open_tickets": open_tickets,
            "in_progress_tickets": in_progress_tickets,
            "closed_tickets": closed_tickets,
            "qa_signed_tickets": qa_signed_tickets,
            "coord_signed_tickets": coord_signed_tickets,
            "total_pages_scanned": total_pages_scanned,
            "total_docs_indexed": total_docs_indexed,
            "total_raw_bytes": total_raw_bytes,
            "total_expanded_bytes": total_expanded_bytes,
            "active_sows": active_sows,
            "estimated_ingestion_revenue": (est_ing_rev * 100.0).round() / 100.0,
            "estimated_hosting_revenue": (est_host_rev * 100.0).round() / 100.0,
            "estimated_conversion_revenue": (est_conv_rev * 100.0).round() / 100.0,
            "estimated_production_revenue": (est_prod_rev * 100.0).round() / 100.0,
            "total_estimated_revenue": (total_est_rev * 100.0).round() / 100.0,
        },
        "employee_daily_stats": employee_daily_stats,
        "matter_profitability": matter_profitability,
        "recent_activity": recent_activity
    }))
    .into_response()
}

async fn list_templates(State(state): State<DeskState>, headers: HeaderMap) -> Response {
    if let Err(resp) = extract_desk_claims(&headers, &state) {
        return resp;
    }
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let mut stmt = match conn.prepare(
        "SELECT template_id, name, category, description, stages_json, created_by, created_at, ticket_title, priority FROM workflow_templates ORDER BY created_at DESC",
    ) {
        Ok(s) => s,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    let rows = stmt
        .query_map([], |r| {
            Ok(WorkflowTemplate {
                template_id: r.get(0)?,
                name: r.get(1)?,
                category: r.get(2)?,
                description: r.get(3)?,
                stages_json: r.get(4)?,
                ticket_title: r.get(7)?,
                priority: r.get(8)?,
                created_by: r.get(5)?,
                created_at: r.get(6)?,
            })
        })
        .and_then(|m| m.collect::<std::result::Result<Vec<_>, _>>());
    match rows {
        Ok(list) => Json(list).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn create_template(
    State(state): State<DeskState>,
    headers: HeaderMap,
    Json(req): Json<CreateTemplateRequest>,
) -> Response {
    let claims = match extract_desk_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if req.name.trim().is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "Template name is required");
    }
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM workflow_templates", [], |r| r.get(0))
        .unwrap_or(0);
    let template_id = format!("TPL-CUSTOM-{:03}", count + 1);
    let now = Utc::now().to_rfc3339();
    let desc = req.description.unwrap_or_default();
    let ticket_title = req.ticket_title.unwrap_or_default();
    let priority = req.priority.filter(|p| !p.trim().is_empty()).unwrap_or_else(|| job_tags::default_tag(&conn));
    if !job_tags::exists(&conn, &priority) {
        return json_error(StatusCode::BAD_REQUEST, "Invalid template priority");
    }
    let res = conn.execute(
        "INSERT INTO workflow_templates (template_id, name, category, description, stages_json, created_by, created_at, ticket_title, priority) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![template_id, req.name.trim(), req.category.trim(), desc, req.stages_json, claims.email, now, ticket_title, priority],
    );
    match res {
        Ok(_) => (
            StatusCode::CREATED,
            Json(WorkflowTemplate {
                template_id,
                name: req.name.trim().into(),
                category: req.category.trim().into(),
                description: desc,
                stages_json: req.stages_json,
                ticket_title,
                priority,
                created_by: claims.email,
                created_at: now,
            }),
        )
            .into_response(),
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn delete_template(
    State(state): State<DeskState>,
    headers: HeaderMap,
    AxumPath(template_id): AxumPath<String>,
) -> Response {
    let claims = match extract_desk_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if !claims.has_scope(shared_models::Scope::TicketsWrite) {
        return json_error(StatusCode::FORBIDDEN, "Missing tickets:write scope to delete templates.");
    }
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let _ = conn.execute("DELETE FROM workflow_templates WHERE template_id = ?1", params![template_id]);
    Json(serde_json::json!({ "deleted": true })).into_response()
}

async fn list_clients(State(state): State<DeskState>, headers: HeaderMap) -> Response {
    if let Err(resp) = extract_desk_claims(&headers, &state) {
        return resp;
    }
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let mut stmt = match conn.prepare(
        "SELECT client_id, name, firm_domain, primary_contact, contact_email, contact_phone, billing_address, created_by, created_at, onboarding_json FROM clients ORDER BY created_at DESC",
    ) {
        Ok(s) => s,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    let rows = stmt
        .query_map([], |r| {
            Ok(ClientOrg {
                onboarding: serde_json::from_str(&r.get::<_, String>(9)?).map_err(|err|
                    rusqlite::Error::FromSqlConversionFailure(9, rusqlite::types::Type::Text, Box::new(err)))?,
                client_id: r.get(0)?,
                name: r.get(1)?,
                firm_domain: r.get(2)?,
                primary_contact: r.get(3)?,
                contact_email: r.get(4)?,
                contact_phone: r.get(5)?,
                billing_address: r.get(6)?,
                created_by: r.get(7)?,
                created_at: r.get(8)?,
            })
        })
        .and_then(|m| m.collect::<std::result::Result<Vec<_>, _>>());
    match rows {
        Ok(list) => Json(list).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn create_client(
    State(state): State<DeskState>,
    headers: HeaderMap,
    Json(req): Json<CreateClientRequest>,
) -> Response {
    let claims = match extract_desk_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if req.name.trim().is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "Client name is required");
    }
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    // Client IDs are plain numbers that count up from 1001. Older "CLI-001" style IDs are read by their number.
    let next: i64 = conn
        .query_row(
            "SELECT max(COALESCE(MAX(CAST(REPLACE(client_id,'CLI-','') AS INTEGER)),0),1000)+1 FROM clients",
            [],
            |r| r.get(0),
        )
        .unwrap_or(1001);
    let client_id = next.to_string();
    let now = Utc::now().to_rfc3339();
    let phone = req.contact_phone.unwrap_or_default();
    let addr = req.billing_address.unwrap_or_default();
    let res = conn.execute(
        "INSERT INTO clients (client_id, name, firm_domain, primary_contact, contact_email, contact_phone, billing_address, created_by, created_at, onboarding_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![client_id, req.name.trim(), req.firm_domain.trim(), req.primary_contact.trim(), req.contact_email.trim(), phone, addr, claims.email, now, serde_json::json!(req.onboarding).to_string()],
    );
    match res {
        Ok(_) => {
            log_activity(
                &conn,
                &claims.email,
                &claims.display_name,
                &claims.role,
                "CLIENT_CREATED",
                None,
                None,
                &format!("Onboarded client {} ({})", req.name.trim(), req.firm_domain.trim()),
            );
            (
                StatusCode::CREATED,
                Json(ClientOrg {
                    onboarding: req.onboarding,
                    client_id,
                    name: req.name.trim().into(),
                    firm_domain: req.firm_domain.trim().into(),
                    primary_contact: req.primary_contact.trim().into(),
                    contact_email: req.contact_email.trim().into(),
                    contact_phone: phone,
                    billing_address: addr,
                    created_by: claims.email,
                    created_at: now,
                }),
            )
                .into_response()
        }
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

// A signed token alone must not retain queue access after a grant is revoked.
fn staff_scopes(conn: &Connection, email: &str) -> Result<Option<Vec<Scope>>> {
    let raw: Option<String> = conn.query_row(
        "SELECT scopes_json FROM staff_users WHERE email = ?1", [email], |row| row.get(0),
    ).optional()?;
    Ok(raw.map(|s| serde_json::from_str(&s)).transpose()?)
}

fn has_current_scope(conn: &Connection, claims: &Claims, scope: Scope) -> bool {
    claims.has_scope(scope) && staff_scopes(conn, &claims.email).ok().flatten()
        .is_some_and(|scopes| scopes.contains(&scope) || scopes.contains(&Scope::AdminAll))
}

async fn set_it_access(
    State(state): State<DeskState>, headers: HeaderMap, Json(req): Json<ItAccessRequest>,
) -> Response {
    let claims = match extract_desk_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    if !has_current_scope(&conn, &claims, Scope::AdminAll) {
        return json_error(StatusCode::FORBIDDEN, "Only administrators can change IT access");
    }
    let email = req.email.trim();
    let mut scopes = match staff_scopes(&conn, email) {
        Ok(Some(s)) => s,
        Ok(None) => return json_error(StatusCode::NOT_FOUND, "Staff member not found"),
        Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Could not read staff permissions"),
    };
    if setup::is_demo_email(email) || scopes.contains(&Scope::AdminAll)
        || !scopes.iter().any(|s| s.is_ticketing_scope()) {
        return json_error(StatusCode::BAD_REQUEST, "IT management requires a non-admin Desk staff account");
    }
    scopes.retain(|s| *s != Scope::ItManage);
    if req.it_manage {
        scopes.push(Scope::ItManage);
    }
    let Ok(encoded) = serde_json::to_string(&scopes) else {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Could not encode permissions");
    };
    if !matches!(conn.execute("UPDATE staff_users SET scopes_json = ?1 WHERE email = ?2",
        params![encoded, email]), Ok(1)) {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Could not save IT permissions");
    }
    log_activity(&conn, &claims.email, &claims.display_name, &claims.role,
        "IT_ACCESS_CHANGED", None, None, &format!("IT management for {email}: {}", req.it_manage));
    Json(serde_json::json!({"email":email, "it_manage":req.it_manage})).into_response()
}

async fn list_it_tickets(State(state): State<DeskState>, headers: HeaderMap) -> Response {
    if let Err(resp) = extract_desk_claims(&headers, &state) {
        return resp;
    }
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let mut stmt = match conn.prepare(
        "SELECT it_ticket_id, title, category, priority, status, description, requester_email, assignee_email, resolution_notes, created_at, updated_at, intake_json
         FROM it_tickets ORDER BY created_at DESC, it_ticket_id DESC",
    ) {
        Ok(s) => s,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    let rows = stmt
        .query_map([], |r| {
            Ok(ItTicket {
                intake: it_templates::read(r, 11)?,
                it_ticket_id: r.get(0)?,
                title: r.get(1)?,
                category: r.get(2)?,
                priority: r.get(3)?,
                status: r.get(4)?,
                description: r.get(5)?,
                requester_email: r.get(6)?,
                assignee_email: r.get(7)?,
                resolution_notes: r.get(8)?,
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

async fn create_it_ticket(
    State(state): State<DeskState>,
    headers: HeaderMap,
    Json(req): Json<CreateItTicketRequest>,
) -> Response {
    let claims = match extract_desk_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if req.title.trim().is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "IT ticket title is required");
    }
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let (category, intake) = match it_templates::snapshot(&conn, &req) {
        Ok(data) => data,
        Err(resp) => return resp,
    };
    let Ok(intake_json) = intake.as_ref().map(serde_json::to_string).transpose() else {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Could not encode IT ticket");
    };
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM it_tickets", [], |r| r.get(0)).unwrap_or(0);
    let it_ticket_id = format!("IT-{}", 1001 + count);
    let now = Utc::now().to_rfc3339();
    let priority = req.priority.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "Standard".into());
    let assignee = req.assignee_email
        .filter(|s| !s.trim().is_empty() && has_current_scope(&conn, &claims, Scope::ItManage))
        .unwrap_or_default();
    let res = conn.execute(
        "INSERT INTO it_tickets (it_ticket_id, title, category, priority, status, description, requester_email, assignee_email, resolution_notes, created_at, updated_at, intake_json) VALUES (?1, ?2, ?3, ?4, 'Open', ?5, ?6, ?7, '', ?8, ?8, ?9)",
        params![it_ticket_id, req.title.trim(), category, priority, req.description.trim(), claims.email, assignee, now, intake_json],
    );
    match res {
        Ok(_) => {
            log_activity(
                &conn,
                &claims.email,
                &claims.display_name,
                &claims.role,
                "IT_TICKET_CREATED",
                Some(&it_ticket_id),
                None,
                &format!("Submitted IT ticket {} ({}) — {}", it_ticket_id, category, req.title.trim()),
            );
            (
                StatusCode::CREATED,
                Json(ItTicket {
                    it_ticket_id,
                    intake,
                    title: req.title.trim().into(),
                    category,
                    priority,
                    status: "Open".into(),
                    description: req.description.trim().into(),
                    requester_email: claims.email,
                    assignee_email: assignee,
                    resolution_notes: String::new(),
                    created_at: now.clone(),
                    updated_at: now,
                }),
            )
                .into_response()
        }
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn update_it_ticket(
    State(state): State<DeskState>,
    headers: HeaderMap,
    AxumPath(it_ticket_id): AxumPath<String>,
    Json(req): Json<UpdateItTicketRequest>,
) -> Response {
    let claims = match extract_desk_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    if !has_current_scope(&conn, &claims, Scope::ItManage) {
        return json_error(StatusCode::FORBIDDEN, "IT management permission required");
    }
    if let Some(status) = &req.status {
        if !matches!(status.as_str(), "Open" | "In Progress" | "Resolved" | "Closed") {
            return json_error(StatusCode::BAD_REQUEST, "Invalid IT ticket status");
        }
    }
    let intake = match it_templates::updated_intake(&conn, &it_ticket_id, req.step_index, req.step_done) {
        Ok(value) => value,
        Err(resp) => return resp,
    };
    let Ok(intake_json) = intake.as_ref().map(serde_json::to_string).transpose() else {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Could not encode IT ticket");
    };
    let now = Utc::now().to_rfc3339();
    match conn.execute(
        "UPDATE it_tickets SET status = COALESCE(?1, status),
         assignee_email = COALESCE(?2, assignee_email),
         resolution_notes = COALESCE(?3, resolution_notes), updated_at = ?4, intake_json = ?6
         WHERE it_ticket_id = ?5",
        params![req.status, req.assignee_email, req.resolution_notes, now, it_ticket_id, intake_json],
    ) {
        Ok(0) => return json_error(StatusCode::NOT_FOUND, "IT ticket not found"),
        Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Could not update IT ticket"),
        Ok(_) => {}
    }
    log_activity(
        &conn,
        &claims.email,
        &claims.display_name,
        &claims.role,
        "IT_TICKET_UPDATED",
        Some(&it_ticket_id),
        None,
        &format!("Updated IT ticket {} (status: {})", it_ticket_id, req.status.as_deref().unwrap_or("updated")),
    );
    Json(serde_json::json!({ "it_ticket_id": it_ticket_id, "updated_at": now, "intake": intake })).into_response()
}

async fn create_staff_user(
    State(state): State<DeskState>,
    headers: HeaderMap,
    Json(req): Json<CreateStaffRequest>,
) -> Response {
    let claims = match extract_desk_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if !claims.has_scope(shared_models::Scope::AdminAll) {
        return json_error(
            StatusCode::FORBIDDEN,
            "Administrator privileges (admin:all) are required to provision or modify staff accounts.",
        );
    }
    if req.email.trim().is_empty() || req.display_name.trim().is_empty() || req.password.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "email, display_name, and password are required");
    }
    if setup::is_demo_email(&req.email) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "That address belongs to a built-in demo account. Use a real work email.",
        );
    }
    if let Err(msg) = shared_models::validate_new_password(&req.email, &req.password) {
        return json_error(StatusCode::BAD_REQUEST, msg);
    }
    let mut scopes = Vec::new();
    if req.is_admin.unwrap_or(false) {
        scopes.push(shared_models::Scope::AdminAll);
    } else {
        if req.it_manage && !req.desk_access {
            return json_error(StatusCode::BAD_REQUEST, "IT management requires Desk access");
        }
        if req.desk_access {
            scopes.push(shared_models::Scope::TicketsRead);
            scopes.push(shared_models::Scope::TicketsWrite);
            if req.it_manage {
                scopes.push(Scope::ItManage);
            }
        }
        if req.discovery_access {
            scopes.push(shared_models::Scope::DataRead);
            scopes.push(shared_models::Scope::DataWrite);
            scopes.push(shared_models::Scope::DataOverlay);
        }
    }
    let scopes_json = serde_json::to_string(&scopes).unwrap_or_else(|_| "[]".into());
    let Ok(permit) = PASSWORD_WORKERS.acquire().await else {
        return json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Staff authentication unavailable",
        );
    };
    let hash = match tokio::task::spawn_blocking(move || {
        let _permit = permit;
        hash_password(&req.password)
    })
    .await
    {
        Ok(Ok(hash)) => hash,
        _ => {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not secure staff password",
            )
        }
    };
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let now = Utc::now().to_rfc3339();
    let res = conn.execute(
        r#"INSERT INTO staff_users (email, display_name, role, password_hash, scopes_json, created_by, created_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
           ON CONFLICT(email) DO UPDATE SET
            display_name = excluded.display_name,
            role = excluded.role,
            password_hash = excluded.password_hash,
            scopes_json = excluded.scopes_json"#,
        params![req.email.trim(), req.display_name.trim(), req.role.trim(), hash, scopes_json, claims.email, now],
    );
    match res {
        Ok(_) => {
            log_activity(
                &conn,
                &claims.email,
                &claims.display_name,
                &claims.role,
                "STAFF_CREATED",
                None,
                None,
                &format!("Provisioned staff account {} ({})", req.display_name.trim(), req.email.trim()),
            );
            (
                StatusCode::CREATED,
                Json(DirectoryEntry {
                    email: req.email.trim().into(),
                    display_name: req.display_name.trim().into(),
                    role: req.role.trim().into(),
                    desk_access: scopes.iter().any(|s| s.is_ticketing_scope()),
                    discovery_access: scopes.iter().any(|s| s.is_data_scope()),
                    is_admin: scopes.contains(&Scope::AdminAll),
                    it_manage: scopes.contains(&Scope::ItManage) || scopes.contains(&Scope::AdminAll),
                    can_edit_it_access: req.desk_access && !scopes.contains(&Scope::AdminAll),
                }),
            )
                .into_response()
        }
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn internal_verify_staff(
    State(state): State<DeskState>,
    headers: HeaderMap,
    Json(req): Json<LoginRequest>,
) -> Response {
    if let Err(resp) = verify_internal_key(&headers, &state.internal_service_key) {
        return resp;
    }
    match find_staff_user(&state, req).await {
        Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "Staff authentication unavailable"),
        Ok(Some(u)) => Json(u).into_response(),
        Ok(None) => json_error(StatusCode::UNAUTHORIZED, "Invalid credentials"),
    }
}

async fn list_directory(State(state): State<DeskState>, headers: HeaderMap) -> Response {
    if let Err(resp) = extract_desk_claims(&headers, &state) {
        return resp;
    }
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let entries: Vec<DirectoryEntry> = conn
        .prepare("SELECT email, display_name, role, scopes_json FROM staff_users ORDER BY created_at ASC")
        .and_then(|mut s| {
            s.query_map([], |r| {
                let sj: String = r.get(3)?;
                let scopes: Vec<shared_models::Scope> = serde_json::from_str(&sj).unwrap_or_default();
                let email: String = r.get(0)?;
                let is_admin = scopes.contains(&Scope::AdminAll);
                let desk_access = scopes.iter().any(|sc| sc.is_ticketing_scope());
                Ok(DirectoryEntry {
                    can_edit_it_access: desk_access && !is_admin && !setup::is_demo_email(&email),
                    is_admin,
                    it_manage: is_admin || scopes.contains(&Scope::ItManage),
                    email,
                    display_name: r.get(1)?,
                    role: r.get(2)?,
                    desk_access,
                    discovery_access: scopes.iter().any(|sc| sc.is_data_scope()),
                })
            })
            .and_then(|m| m.collect::<std::result::Result<Vec<_>, _>>())
        })
        .unwrap_or_default();
    Json(entries).into_response()
}

async fn internal_drop_ticket(
    State(state): State<DeskState>,
    headers: HeaderMap,
    Json(req): Json<InternalDropTicketRequest>,
) -> Response {
    if let Err(resp) = verify_internal_key(&headers, &state.internal_service_key) {
        return resp;
    }
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let now = Utc::now().to_rfc3339();
    // Repeated conversions (including retries after a lost response) return the same ticket.
    match conn.query_row("SELECT ticket_id FROM tickets WHERE source_drop_id=?1", [&req.drop_id],
        |r| r.get::<_, String>(0)).optional() {
        Ok(Some(id)) => return Json(serde_json::json!({"ticket_id": id,"drop_id":req.drop_id})).into_response(),
        Ok(None) => {}
        Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Cannot check linked ticket"),
    }
    // Ensure matter exists in Desk if dropped against a matter code
    let _ = conn.execute(
        "INSERT OR IGNORE INTO matters (matter_code, name, client, status, created_at) VALUES (?1, ?2, 'Client', 'Active', ?3)",
        params![req.matter_code, format!("Matter #{}", req.matter_code), now],
    );
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM tickets", [], |r| r.get(0))
        .unwrap_or(0);
    let ticket_id = format!("{}", 1001 + count);
    let res = conn.execute(
        r#"INSERT INTO tickets
           (ticket_id, matter_code, title, category, description, status, priority, due_date,
            requester_email, assignee_email, approval_status, carrier_tracking, evidence_seal_no,
            media_serial_no, hsm_key_ref, source_sha256, billing_code, sec_checklist_json,
            phase_intake_by, phase_intake_at, created_at, updated_at, source_drop_id)
           VALUES (?1, ?2, ?3, 'Ingestion', ?4, 'Open', ?5, ?6, ?7, ?13, 'Not Required',
                   ?8, ?9, 'Tracer Drop Staging Package', 'N/A (HTTPS Transfer)', ?10, ?11, '[]',
                   ?7, ?12, ?12, ?12, ?14)"#,
        params![
            ticket_id,
            req.matter_code,
            req.title,
            req.description,
            req.priority,
            req.due_date,
            req.operator_email,
            req.prep_path.filter(|v| !v.is_empty()).unwrap_or_else(|| format!("Tracer Drop {}", req.drop_id)),
            req.evidence_seal_no,
            req.source_sha256,
            req.billing_code,
            now,
            req.assignee_email.unwrap_or_default(),
            req.drop_id
        ],
    );
    match res {
        Ok(_) => {
            state.changes.send_modify(|v| *v += 1);
            log_activity(
                &conn,
                &req.operator_email,
                &req.operator_email,
                "CPU Intake",
                "TICKET_CREATED",
                Some(&ticket_id),
                Some(&req.matter_code),
                &format!("Converted {} into Ingestion Ticket {}", req.drop_id, ticket_id),
            );
            (
                StatusCode::CREATED,
                Json(serde_json::json!({ "ticket_id": ticket_id, "drop_id": req.drop_id })),
            )
                .into_response()
        }
        Err(e) => json_error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

async fn internal_sync_matter(
    State(state): State<DeskState>,
    headers: HeaderMap,
    Json(req): Json<InternalSyncMatterRequest>,
) -> Response {
    if let Err(resp) = verify_internal_key(&headers, &state.internal_service_key) {
        return resp;
    }
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let now = Utc::now().to_rfc3339();
    let _ = conn.execute(
        "INSERT OR IGNORE INTO matters (matter_code, name, client, status, created_at) VALUES (?1, ?2, ?3, 'Active', ?4)",
        params![req.matter_code, req.name, req.client, now],
    );
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM tickets", [], |r| r.get(0))
        .unwrap_or(0);
    let ticket_id = format!("{}", 1001 + count);
    let _ = conn.execute(
        r#"INSERT INTO tickets
           (ticket_id, matter_code, title, category, description, status, priority, due_date,
            requester_email, assignee_email, approval_status, created_at, updated_at)
           VALUES (?1, ?2, ?3, 'Ingestion', ?4, 'Open', 'Standard', '', ?5, ?5, 'Not Required', ?6, ?6)"#,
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
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let row: Option<(String, String, String)> = conn
        .query_row(
            "SELECT matter_code, status, approval_status FROM tickets WHERE ticket_id = ?1",
            params![ticket_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .unwrap_or(None);

    match row {
        Some((matter_code, status, _)) if status == "Inactive" => Json(TicketValidationResponse {
            valid: false,
            ticket_id,
            matter_code: Some(matter_code),
            status: Some(status),
            reason: Some("Job is inactive in tracer Desk.".into()),
        })
        .into_response(),
        Some((matter_code, status, approval)) if status != "Closed" && approval != "Pending Approval" => {
            Json(TicketValidationResponse {
                valid: true,
                ticket_id,
                matter_code: Some(matter_code),
                status: Some(status),
                reason: None,
            })
            .into_response()
        }
        Some((matter_code, status, approval)) if approval == "Pending Approval" => {
            Json(TicketValidationResponse {
                valid: false,
                ticket_id,
                matter_code: Some(matter_code),
                status: Some(status),
                reason: Some("Ticket requires Lead Counsel / QC Approval in tracer Desk before Discovery execution.".into()),
            })
            .into_response()
        }
        Some((matter_code, status, _)) => Json(TicketValidationResponse {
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
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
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
            documents_denisted, exceptions_quarantined, fields_mutated, raw_bytes,
            expanded_bytes, started_at, completed_at, received_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)"#,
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
            payload.documents_denisted as i64,
            payload.exceptions_quarantined as i64,
            payload.fields_mutated as i64,
            payload.raw_bytes as i64,
            payload.expanded_bytes as i64,
            payload.started_at.to_rfc3339(),
            payload.completed_at.to_rfc3339(),
            now
        ],
    );

    match res {
        Ok(_) => {
            let actor: Option<(String, String)> = conn
                .query_row(
                    "SELECT display_name, role FROM staff_users WHERE lower(email) = lower(?1)",
                    [&payload.operator_email],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .ok()
                .flatten();
            let actor_name = actor.as_ref().map(|u| u.0.as_str()).unwrap_or(&payload.operator_email);
            let actor_role = actor.as_ref().map(|u| u.1.as_str()).unwrap_or("eDiscovery Specialist");
            log_activity(
                &conn,
                &payload.operator_email,
                actor_name,
                actor_role,
                "RECEIPT_INGESTED",
                Some(&payload.ticket_id),
                Some(&payload.matter_code),
                &format!(
                    "{} completed on {} ({} docs processed, {} fields mutated)",
                    kind_str, payload.ticket_id, payload.documents_processed, payload.fields_mutated
                ),
            );
            (
                StatusCode::ACCEPTED,
                Json(serde_json::json!({ "accepted": true, "receipt_id": payload.receipt_id })),
            )
                .into_response()
        }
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

    // `ticketing-gateway --reset-admin <email>` recovers a locked-out install and exits.
    let args: Vec<String> = std::env::args().collect();
    if let Some(pos) = args.iter().position(|a| a == "--reset-admin") {
        let Some(email) = args.get(pos + 1).filter(|e| !e.starts_with("--")) else {
            anyhow::bail!("Usage: ticketing-gateway --reset-admin <email>");
        };
        let mut conn = init_desk_db(&data_dir)?;
        let password = setup::reset_admin(&mut conn, email)?;
        println!("\nAdministrator {email} can now sign in to Tracer Desk with this one-time password:\n");
        println!("    {password}\n");
        println!("Change it after signing in (your name, top right → Change password).");
        return Ok(());
    }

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
        std::env::var("WEB_ROOT").unwrap_or_else(|_| "./web/ticketing".into()),
    );

    let mut conn = init_desk_db(&data_dir)?;
    setup::apply_env_bootstrap(&mut conn)?;
    let state = DeskState::new(conn, jwt_secret, internal_key);
    setup::issue_setup_code_if_pending(&state);

    let app = build_desk_router(state, Some(web_root));
    let addr = shared_models::bind_addr_from_env(port);
    tracing::info!("tracer Desk (ticketing-gateway) listening on http://{addr}");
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

    #[test]
    fn workflow_templates_carry_roles_not_internal_handles() {
        let dir = std::env::temp_dir().join(format!("desk-owners-{}", uuid::Uuid::new_v4()));
        let conn = init_desk_db(&dir).unwrap();
        // A fresh database seeds templates that name roles.
        let seeded: Vec<(String, String)> = conn
            .prepare("SELECT stages_json, description FROM workflow_templates")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<std::result::Result<_, _>>()
            .unwrap();
        assert!(!seeded.is_empty());
        assert!(seeded.iter().all(|(s, d)| !s.contains("\"@") && !d.contains('@')), "no handles in seeded templates");
        assert!(seeded.iter().any(|(s, _)| s.contains("\"owner\":\"Intake\"")));
        // A database from before keeps working: its handles are replaced with the role they meant.
        conn.execute(
            "INSERT INTO workflow_templates(template_id,name,category,description,stages_json,created_by,created_at)
             VALUES('OLD','Old','Ingestion','Pre-QC by @lawyer Pre-QC','[{\"id\":\"a\",\"label\":\"A\",\"owner\":\"@cpuboss\"},{\"id\":\"b\",\"label\":\"B\",\"owner\":\"@cpu\"},{\"id\":\"c\",\"label\":\"C\",\"owner\":\"@john\"}]','x','')",
            [],
        )
        .unwrap();
        clean_legacy_owner_handles(&conn);
        let (stages, desc): (String, String) = conn
            .query_row("SELECT stages_json, description FROM workflow_templates WHERE template_id='OLD'", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert_eq!(stages.matches("Supervisor").count(), 1);
        assert!(stages.contains("\"owner\":\"Intake\"") && stages.contains("\"owner\":\"Production Lead\""));
        assert!(!stages.contains('@') && desc == "Pre-QC by counsel Pre-QC");
    }

    #[tokio::test]
    async fn stage_handoff_is_ordered_and_permission_checked() {
        let dir = std::env::temp_dir().join(format!("desk-stages-{}", uuid::Uuid::new_v4()));
        let conn = init_desk_db(&dir).unwrap();
        conn.execute_batch("INSERT INTO matters(matter_code,name,client,created_at) VALUES('M','Test','Client','');
            INSERT INTO tickets(ticket_id,matter_code,title,category,description,requester_email,
            assignee_email,created_at,updated_at,phase_intake_by)
            VALUES('T','M','Test','Ingestion','','requester','analyst','','','maker');").unwrap();
        let login = |name: &str, role: &str| {
            conn.execute("INSERT INTO staff_users(email,display_name,role,password_hash,scopes_json,created_at)
                VALUES(?1,?1,?2,'',?3,'')", params![name, role, r#"["tickets:read","tickets:write"]"#]).unwrap();
            let token = sign_jwt("test-secret", name, name, role, vec![Scope::TicketsRead, Scope::TicketsWrite],
                GatewayKind::Desk, 1).unwrap();
            let mut h = HeaderMap::new();
            h.insert(header::AUTHORIZATION, format!("Bearer {token}").parse().unwrap());
            h
        };
        let maker = login("maker", "CPU Ticket Maker");
        let coordinator = login("coordinator", "Project Coordinator");
        let analyst = login("analyst", "eDiscovery Specialist");
        let qa = login("qa", "QA Specialist");
        let state = DeskState::new(conn, "test-secret".into(), "test-service".into());
        let change = |headers: &HeaderMap, phase: &str, status: &str| {
            let req = serde_json::from_value(serde_json::json!({
                "complete_phase":phase,"phase_status":status
            })).unwrap();
            update_ticket(State(state.clone()), headers.clone(), AxumPath("T".into()), Json(req))
        };
        async fn read(s: &DeskState, h: &HeaderMap) -> Ticket {
            let res = list_tickets(State(s.clone()), h.clone()).await;
            let body = axum::body::to_bytes(res.into_body(), 65536).await.unwrap();
            serde_json::from_slice::<Vec<Ticket>>(&body).unwrap().remove(0)
        }
        let patch = |headers: &HeaderMap, body: serde_json::Value| {
            update_ticket(State(state.clone()), headers.clone(), AxumPath("T".into()),
                Json(serde_json::from_value(body).unwrap()))
        };
        assert_eq!(read(&state, &maker).await.can_update_phase, Some(true));
        assert_eq!(change(&maker, "cpuboss", "Completed").await.status(), StatusCode::OK);
        let post = |phase: &str, body: &str| {
            create_comment(State(state.clone()), analyst.clone(), AxumPath("T".into()),
                Json(CreateCommentRequest { reply_to: None, phase: Some(phase.into()), body: body.into() }))
        };
        assert_eq!(post("invalid", "Test").await.status(), StatusCode::BAD_REQUEST);
        assert_eq!(post("qa", "  ").await.status(), StatusCode::BAD_REQUEST);
        for (phase, name) in PHASES {
            assert_eq!(post(phase, name).await.status(), StatusCode::CREATED);
        }
        let res = list_comments(State(state.clone()), qa.clone(), AxumPath("T".into())).await;
        let bytes = axum::body::to_bytes(res.into_body(), 65536).await.unwrap();
        let comments: Vec<TicketComment> = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(comments.len(), 4);
        assert!(comments[0].phase.is_none());
        for (note, (phase, name)) in comments[1..].iter().zip(PHASES) {
            assert_eq!(note.phase.as_deref(), Some(phase));
            assert_eq!(note.author_email, "analyst");
            assert_eq!(note.body, name);
        }
        let close = serde_json::json!({"status":"Closed"});
        assert_eq!(patch(&coordinator, close.clone()).await.status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(change(&qa, "qa", "Completed").await.status(), StatusCode::CONFLICT);
        assert_eq!(change(&qa, "execution", "Completed").await.status(), StatusCode::FORBIDDEN);
        assert_eq!(change(&analyst, "execution", "In progress").await.status(), StatusCode::OK);
        assert_eq!(read(&state, &qa).await.phase_status, "In progress");
        assert_eq!(change(&analyst, "execution", "Completed").await.status(), StatusCode::OK);
        assert_eq!(change(&analyst, "execution", "Completed").await.status(), StatusCode::CONFLICT);
        // A stray Completed can be taken back: only the most recent completed task, only by someone who may
        // do it or coordinate, and the history says so.
        let reopen = |headers: &HeaderMap, phase: &str| patch(headers, serde_json::json!({"reopen_phase":phase}));
        assert_eq!(reopen(&maker, "cpuboss").await.status(), StatusCode::CONFLICT, "Intake is not the most recent");
        assert_eq!(reopen(&qa, "execution").await.status(), StatusCode::FORBIDDEN, "QC cannot reopen Ingest");
        assert_eq!(reopen(&analyst, "execution").await.status(), StatusCode::OK);
        let reopened = read(&state, &qa).await;
        assert!(reopened.phase_execution_by.is_none());
        assert_eq!(reopened.phase_status, "In progress");
        assert_eq!(reopen(&analyst, "execution").await.status(), StatusCode::CONFLICT, "Intake is now the most recent");
        let res = list_comments(State(state.clone()), qa.clone(), AxumPath("T".into())).await;
        let notes: Vec<TicketComment> = serde_json::from_slice(&axum::body::to_bytes(res.into_body(), 65536).await.unwrap()).unwrap();
        assert!(notes.iter().any(|n| n.body == "Ingest changed from Completed to In progress"));
        assert_eq!(change(&analyst, "execution", "Completed").await.status(), StatusCode::OK);
        assert_eq!(reopen(&coordinator, "execution").await.status(), StatusCode::OK, "a coordinator can reopen any task");
        assert_eq!(change(&analyst, "execution", "Completed").await.status(), StatusCode::OK);
        assert_eq!(read(&state, &analyst).await.can_update_phase, Some(false));
        let ticket = read(&state, &qa).await;
        assert_eq!(ticket.phase_status, "Not started");
        assert_eq!(ticket.phase_execution_by.as_deref(), Some("analyst"));
        assert_eq!(ticket.can_update_phase, Some(true));
        assert_eq!(change(&qa, "qa", "In progress").await.status(), StatusCode::OK);
        assert!(!ticket.ingest_checks.is_empty() && !ticket.qc_checks.is_empty());
        assert_eq!(change(&qa, "qa", "Completed").await.status(), StatusCode::OK);
        assert_eq!(read(&state, &coordinator).await.can_close, Some(true));
        assert_eq!(patch(&qa, close.clone()).await.status(), StatusCode::FORBIDDEN);
        assert_eq!(patch(&coordinator, close).await.status(), StatusCode::OK);
        assert_eq!(read(&state, &qa).await.status, "Closed");
        drop(state);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn client_activity_excludes_it_tickets_but_preserves_events() {
        let dir = std::env::temp_dir().join(format!("desk-workspaces-{}", uuid::Uuid::new_v4()));
        let conn = init_desk_db(&dir).unwrap();
        conn.execute("INSERT INTO staff_users (email, display_name, role, password_hash, scopes_json, created_at)
            VALUES ('qa@example.test', 'QA', 'Admin', '', ?1, '')", [r#"["admin:all"]"#]).unwrap();
        log_activity(&conn, "qa@example.test", "QA", "Admin", "TICKET_CREATED", None, None, "Client work");
        let state = DeskState::new(conn, "test-secret".into(), "test-service".into());
        let token = sign_jwt("test-secret", "qa@example.test", "QA", "Admin",
            vec![shared_models::Scope::AdminAll], GatewayKind::Desk, 1).unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(header::AUTHORIZATION, format!("Bearer {token}").parse().unwrap());
        let request = serde_json::from_value(serde_json::json!({
            "title":"Laptop dock", "category":"Workstation / Hardware", "description":"Display flickers"
        })).unwrap();
        let created = create_it_ticket(State(state.clone()), headers.clone(), Json(request)).await;
        assert_eq!(created.status(), StatusCode::CREATED);
        let body = axum::body::to_bytes(created.into_body(), 65536).await.unwrap();
        let ticket: ItTicket = serde_json::from_slice(&body).unwrap();
        let change = serde_json::from_value(serde_json::json!({
            "status":"Resolved", "resolution_notes":"Replaced cable"
        })).unwrap();
        let saved = update_it_ticket(State(state.clone()), headers.clone(),
            AxumPath(ticket.it_ticket_id), Json(change)).await;
        assert_eq!(saved.status(), StatusCode::OK);
        let listed = list_it_tickets(State(state.clone()), headers.clone()).await;
        let body = axum::body::to_bytes(listed.into_body(), 65536).await.unwrap();
        let rows: Vec<ItTicket> = serde_json::from_slice(&body).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].status, "Resolved");
        assert_eq!(rows[0].resolution_notes, "Replaced cable");
        let patch = serde_json::from_value(serde_json::json!({"status":"Closed"})).unwrap();
        let missing = update_it_ticket(State(state.clone()), headers.clone(),
            AxumPath("IT-missing".into()), Json(patch)).await;
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);
        let response = operations_report(State(state.clone()), headers).await;
        let body = axum::body::to_bytes(response.into_body(), 65536).await.unwrap();
        let report: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(report["company_kpis"]["total_tickets"], 0);
        assert_eq!(report["employee_daily_stats"][0]["total_actions"], 1);
        assert_eq!(report["recent_activity"].as_array().unwrap().len(), 1);
        assert_eq!(report["recent_activity"][0]["action_type"], "TICKET_CREATED");
        assert_eq!(state.db.lock().unwrap().query_row("SELECT COUNT(*) FROM activity_events",
            [], |r| r.get::<_, i64>(0)).unwrap(), 3);
        drop(state);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn onboarding_fields_survive_database_reopen() {
        let dir = std::env::temp_dir().join(format!("tracer-client-test-{}", uuid::Uuid::new_v4()));
        let open = || DeskState::new(init_desk_db(&dir).unwrap(), "test-secret".into(), "test-service".into());
        let token = sign_jwt("test-secret", "qa@example.test", "QA", "Admin",
            vec![shared_models::Scope::AdminAll], GatewayKind::Desk, 1).unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(header::AUTHORIZATION, format!("Bearer {token}").parse().unwrap());
        let fields = serde_json::json!({"ap_email":"billing@example.test", "notes":"Keep originals", "host_rate":"0"});
        let req = serde_json::from_value(serde_json::json!({
            "name":"Example", "firm_domain":"example.test", "primary_contact":"QA",
            "contact_email":"qa@example.test", "onboarding": fields
        })).unwrap();
        let response = create_client(State(open()), headers.clone(), Json(req)).await;
        assert_eq!(response.status(), StatusCode::CREATED);
        let response = list_clients(State(open()), headers).await;
        let body = axum::body::to_bytes(response.into_body(), 65536).await.unwrap();
        let clients: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(clients[0]["onboarding"], fields);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn migrates_legacy_passwords_once_and_preserves_sign_in() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE staff_users (email TEXT PRIMARY KEY, display_name TEXT, role TEXT,
             password TEXT NOT NULL, scopes_json TEXT, created_by TEXT, created_at TEXT);
             INSERT INTO staff_users VALUES ('a@example.test','A','Staff','old password','[]','','');
             INSERT INTO staff_users VALUES ('b@example.test','B','Staff','old password','[]','','');"
        ).unwrap();
        initialize_staff_passwords(&mut conn).unwrap();
        let stored = |conn: &Connection, email: &str| -> String {
            conn.query_row(
                "SELECT password_hash FROM staff_users WHERE email = ?",
                [email],
                |r| r.get(0),
            )
            .unwrap()
        };
        let hash = stored(&conn, "a@example.test");
        assert!(hash.starts_with("$argon2id$"));
        assert_ne!(hash, stored(&conn, "b@example.test"));
        initialize_staff_passwords(&mut conn).unwrap();
        assert_eq!(hash, stored(&conn, "a@example.test"));

        let state = DeskState::new(conn, String::new(), String::new());
        let request = |email: &str, password: &str| LoginRequest {
            email: email.into(),
            password: password.into(),
        };
        let user = find_staff_user(&state, request("A@example.test", "old password"))
            .await
            .unwrap()
            .unwrap();
        assert!(user.password.is_empty());
        assert!(find_staff_user(&state, request("a@example.test", "wrong"))
            .await
            .unwrap()
            .is_none());
        // No account exists unless it is in the database: there is no built-in admin.
        assert!(find_staff_user(&state, request("admin@tracer.local", "tracer-admin"))
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn discovery_only_user_blocked_with_403_on_desk() {
        let dir = std::env::temp_dir().join(format!("tracer-desk-test-{}", uuid::Uuid::new_v4()));
        let conn = init_desk_db(&dir).unwrap();
        let state = DeskState::new(conn, "secret".into(), "svc-key".into());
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
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
    }
}
