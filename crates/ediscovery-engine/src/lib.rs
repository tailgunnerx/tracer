use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Instant;

mod matter_admin;
mod pdf_text;
mod search_term_report;
pub mod review_workflow;
pub mod tools;
mod tiff_render;

pub use search_term_report::{SearchTermReport, SearchTermReportAudit, StrRun, TermHit};
pub use matter_admin::{
    setting_writer, MatterAccessAudit, MatterSetting, PurgeAuditEntry, PurgeResult, PurgeScope, SettingWriter,
    MAX_PURGE_DOCS,
};

use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use md5::Md5;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use shared_models::{OperationalReceiptPayload, ReceiptKind, ReceiptStatus};
use tantivy::query::QueryParser;
use tantivy::schema::{Field, Schema, Value, FAST, STORED, STRING, TEXT};
use tantivy::{doc, Index, IndexWriter, ReloadPolicy, TantivyDocument, Term};
use tokio::sync::broadcast;
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum DedupeScope {
    Global,
    Custodial,
    None,
}

impl Default for DedupeScope {
    fn default() -> Self {
        DedupeScope::Global
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IngestionOptions {
    pub ticket_id: String,
    pub matter_code: String,
    pub operator_email: String,
    pub custodian: String,
    pub denist_enabled: bool,
    pub dedupe_scope: DedupeScope,
    pub control_prefix: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IngestionLogEvent {
    pub job_id: String,
    pub batch_id: String,
    pub stage: String,
    pub level: String,
    pub file: Option<String>,
    pub message: String,
    pub timestamp: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MatterRecord {
    pub matter_id: i64,
    pub matter_code: String,
    pub name: String,
    pub client: String,
    pub matter_type: String,
    pub status: String,
    pub archived: bool,
    pub lead_counsel: String,
    pub docket_ref: String,
    pub bates_prefix: String,
    pub dedupe_scope: String,
    pub default_timezone: String,
    pub ocr_mode: String,
    pub export_format: String,
    pub retention_policy: String,
    pub created_at: String,
    pub doc_count: i64,
    pub email_count: i64,
    pub text_count: i64,
    pub image_count: i64,
    pub total_bytes: i64,
    pub custodian_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateMatterInput {
    pub name: String,
    pub client: String,
    pub matter_type: String,
    pub lead_counsel: String,
    pub docket_ref: String,
    pub bates_prefix: String,
    pub dedupe_scope: String,
    pub default_timezone: String,
    pub ocr_mode: String,
    pub export_format: String,
    pub retention_policy: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DocumentRecord {
    pub doc_id: String,
    pub control_number: String,
    pub matter_code: String,
    pub batch_id: String,
    pub ticket_id: String,
    pub family_id: String,
    pub parent_doc_id: Option<String>,
    pub md5: String,
    pub sha256: String,
    pub filename: String,
    pub file_ext: String,
    pub magic_file_type: String,
    pub mime_type: String,
    pub custodian: String,
    pub author: String,
    pub subject: String,
    pub sent_date: String,
    pub review_status: String,
    pub privilege_tag: String,
    pub responsiveness: String,
    pub ocr_status: String,
    #[serde(default)]
    pub processing_tags: Vec<String>,
    pub byte_size: i64,
    pub text_preview: String,
    pub ingested_at: String,
    #[serde(default)]
    pub unique_id: i64,
    #[serde(default)]
    pub published_to_review: bool,
    #[serde(default)]
    pub production_tag: String,
    #[serde(default)]
    pub issue_tags: String,
    #[serde(default)]
    pub reviewer_notes: String,
    #[serde(default)]
    pub beg_bates: Option<String>,
    #[serde(default)]
    pub end_bates: Option<String>,
    #[serde(default)]
    pub production_set: Option<String>,
    #[serde(default)]
    pub confidentiality: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExceptionRecord {
    pub exception_id: String,
    pub batch_id: String,
    pub ticket_id: String,
    pub matter_code: String,
    pub source_name: String,
    pub error_code: String,
    pub detail: String,
    pub stack_trace: String,
    pub remediation_status: String,
    pub retry_count: i64,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IngestionBatch {
    pub batch_id: String,
    pub ticket_id: String,
    pub matter_code: String,
    pub operator_email: String,
    pub status: String,
    pub denist_enabled: bool,
    pub dedupe_scope: String,
    pub control_prefix: String,
    pub total_items: u64,
    pub documents_processed: u64,
    pub documents_deduplicated: u64,
    pub documents_denisted: u64,
    pub ocr_queued: u64,
    pub exceptions_quarantined: u64,
    pub files_per_sec: f64,
    pub started_at: String,
    pub completed_at: Option<String>,
    #[serde(default)]
    pub published_to_review: bool,
    #[serde(default)]
    pub published_by: Option<String>,
    #[serde(default)]
    pub published_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OverlayRowInput {
    pub doc_id: String,
    pub field: String,
    pub new_value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OverlayDiff {
    pub diff_id: i64,
    pub overlay_id: String,
    pub doc_id: String,
    pub field_name: String,
    pub old_value: String,
    pub new_value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OverlayRecord {
    pub overlay_id: String,
    pub ticket_id: String,
    pub matter_code: String,
    pub operator_email: String,
    pub description: String,
    pub fields_mutated: u64,
    pub rolled_back: bool,
    pub rollback_id: Option<String>,
    pub rollback_ticket_id: Option<String>,
    pub created_at: String,
    pub diffs: Vec<OverlayDiff>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SmartFilters {
    pub total_documents: usize,
    pub matters: HashMap<String, usize>,
    pub custodians: HashMap<String, usize>,
    pub file_types: HashMap<String, usize>,
    pub review_statuses: HashMap<String, usize>,
    pub privilege_tags: HashMap<String, usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EcaSummary {
    pub matter_code: Option<String>,
    pub total_documents: usize,
    pub total_bytes: i64,
    pub total_deduplicated: u64,
    pub total_denisted: u64,
    pub total_ocr_queued: u64,
    pub total_exceptions: usize,
    pub by_custodian: HashMap<String, usize>,
    pub by_magic_type: HashMap<String, usize>,
    pub by_review_status: HashMap<String, usize>,
    pub by_privilege: HashMap<String, usize>,
    /// Job (batch) the summary is scoped to, if any.
    #[serde(default)]
    pub batch_id: Option<String>,
    /// Documents still in Holding (not yet promoted to Review).
    #[serde(default)]
    pub held_documents: usize,
    /// Documents already promoted to Review.
    #[serde(default)]
    pub in_review_documents: usize,
    /// Jobs available to scope ECA to, newest first.
    #[serde(default)]
    pub jobs: Vec<EcaJob>,
    #[serde(default)]
    pub filter: EcaFilter,
    /// Everything received, step by step down to the Review basket.
    #[serde(default)]
    pub funnel: Vec<EcaFunnelStep>,
    #[serde(default)]
    pub basket: EcaBasket,
    /// People with documents still waiting, for the "who" filter.
    #[serde(default)]
    pub custodian_facets: Vec<EcaFacet>,
    /// True file types still waiting, for the "what kind" filter.
    #[serde(default)]
    pub type_facets: Vec<EcaFacet>,
    #[serde(default)]
    pub by_month: Vec<EcaMonth>,
    #[serde(default)]
    pub date_min: Option<String>,
    #[serde(default)]
    pub date_max: Option<String>,
    /// Documents still waiting that have no readable date.
    #[serde(default)]
    pub undated_waiting: usize,
    #[serde(default)]
    pub duplicates_removed: u64,
    #[serde(default)]
    pub system_files_removed: u64,
    #[serde(default)]
    pub promotions: Vec<EcaPromotion>,
}

/// What the lawyer has narrowed the data to in ECA. Empty lists / `None` mean "no limit".
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct EcaFilter {
    #[serde(default)]
    pub batch_id: Option<String>,
    #[serde(default)]
    pub custodians: Vec<String>,
    /// True file types (`magic_file_type`).
    #[serde(default)]
    pub file_types: Vec<String>,
    /// Inclusive, `YYYY-MM-DD`.
    #[serde(default)]
    pub date_from: Option<String>,
    /// Inclusive, `YYYY-MM-DD`.
    #[serde(default)]
    pub date_to: Option<String>,
}

/// One step of the reduction funnel.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EcaFunnelStep {
    pub key: String,
    pub label: String,
    pub documents: usize,
    pub bytes: i64,
    /// False when the step removes nothing because no filter is set for it.
    pub active: bool,
}

/// The documents that would go to Review if the lawyer sends the current selection now.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct EcaBasket {
    pub documents: usize,
    pub bytes: i64,
    pub possibly_privileged: usize,
    pub undated: usize,
    pub ocr_pending: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EcaFacet {
    pub name: String,
    pub documents: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EcaMonth {
    pub month: String,
    /// Documents still waiting in that month.
    pub waiting: usize,
    /// Of those, how many are in the current selection.
    pub selected: usize,
}

/// A logged "Send to Review" action.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EcaPromotion {
    pub promotion_id: String,
    pub matter_code: String,
    pub batch_id: Option<String>,
    pub documents: usize,
    pub bytes: i64,
    pub promoted_by: String,
    pub promoted_at: String,
    pub filter: EcaFilter,
}

/// One ingestion job as shown in the ECA job picker.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EcaJob {
    pub batch_id: String,
    pub status: String,
    pub started_at: String,
    pub documents: usize,
    pub published_to_review: bool,
    pub published_by: Option<String>,
    pub published_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FamilyNode {
    pub doc_id: String,
    pub control_number: String,
    pub parent_doc_id: Option<String>,
    pub filename: String,
    pub subject: String,
    pub magic_file_type: String,
    pub byte_size: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MatterMember {
    pub member_id: i64,
    pub matter_code: String,
    pub email: String,
    pub display_name: String,
    pub organization: String,
    pub role_label: String,
    pub can_view: bool,
    pub can_code: bool,
    pub can_redact: bool,
    pub can_export_pdf: bool,
    pub can_manage_users: bool,
    pub ticket_id: String,
    pub updated_by: String,
    pub updated_at: String,
}

/// A user's permissions on one matter, from `matter_members`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct MatterAccess {
    pub can_view: bool,
    pub can_code: bool,
    pub can_redact: bool,
    pub can_export_pdf: bool,
    pub can_manage_users: bool,
}

/// Kinds of record whose owning matter can be looked up for access checks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MatterRef {
    Document,
    Production,
    IngestBatch,
    Exception,
    Overlay,
    ReviewQueue,
    ReviewBatch,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpsertMatterMemberInput {
    pub email: String,
    pub display_name: String,
    pub organization: String,
    pub role_label: String,
    pub can_view: bool,
    pub can_code: bool,
    pub can_redact: bool,
    pub can_export_pdf: bool,
    pub can_manage_users: bool,
    pub ticket_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProductionSet {
    pub prod_id: String,
    pub ticket_id: String,
    pub matter_code: String,
    pub prod_name: String,
    pub bates_prefix: String,
    pub confidentiality_stamp: String,
    pub stamp_font: String,
    pub stamp_font_size: i64,
    pub slipsheet_extensions: String,
    pub slipsheet_text: String,
    pub status: String,
    pub total_docs: i64,
    pub imaged_count: i64,
    pub slipsheeted_count: i64,
    pub imaged_by: Option<String>,
    pub imaged_at: Option<String>,
    pub counsel_qc_status: String,
    pub counsel_qc_by: Option<String>,
    pub counsel_qc_at: Option<String>,
    pub produced_by: Option<String>,
    pub produced_at: Option<String>,
    pub created_by: String,
    pub created_at: String,
}

fn default_stamp_font() -> String {
    "Arial".to_string()
}
fn default_stamp_font_size() -> i64 {
    10
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateProductionInput {
    pub ticket_id: String,
    pub matter_code: String,
    pub prod_name: String,
    pub bates_prefix: String,
    pub confidentiality_stamp: String,
    #[serde(default = "default_stamp_font")]
    pub stamp_font: String,
    #[serde(default = "default_stamp_font_size")]
    pub stamp_font_size: i64,
    pub slipsheet_extensions: String,
    pub slipsheet_text: String,
    #[serde(default)]
    pub doc_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProductionRunOutcome {
    pub production: ProductionSet,
    pub receipt: OperationalReceiptPayload,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GridView {
    pub view_id: String,
    pub name: String,
    pub columns_json: String,
    pub is_global: bool,
    pub owner_email: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateGridViewInput {
    pub name: String,
    pub columns_json: String,
    pub is_global: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchQuery {
    pub q: Option<String>,
    pub matter_code: Option<String>,
    pub custodian: Option<String>,
    pub file_ext: Option<String>,
    pub review_status: Option<String>,
    pub privilege_tag: Option<String>,
    pub limit: Option<usize>,
    #[serde(default)]
    pub published_only: Option<bool>,
    pub processing_tag: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IngestionOutcome {
    pub batch: IngestionBatch,
    pub receipt: OperationalReceiptPayload,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OverlayOutcome {
    pub overlay: OverlayRecord,
    pub receipt: OperationalReceiptPayload,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RollbackOutcome {
    pub rollback_id: String,
    pub overlay_id: String,
    pub original_ticket_id: String,
    pub remediation_ticket_id: String,
    pub fields_reverted: u64,
    pub receipt: OperationalReceiptPayload,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JobStatus {
    pub job_id: String,
    pub batch_id: Option<String>,
    pub ticket_id: String,
    pub matter_code: String,
    pub custodian: String,
    pub status: String,
    pub progress_pct: u8,
    pub files_per_sec: f64,
    pub errors: u64,
    pub message: String,
    pub receipt: Option<OperationalReceiptPayload>,
}

struct SearchFields {
    doc_id: Field,
    matter_code: Field,
    custodian: Field,
    filename: Field,
    subject: Field,
    body: Field,
}

pub struct VaultEngine {
    db: Mutex<Connection>,
    blobs_dir: PathBuf,
    index: Index,
    writer: Mutex<IndexWriter>,
    fields: SearchFields,
    jobs: Arc<Mutex<HashMap<String, JobStatus>>>,
    log_tx: broadcast::Sender<IngestionLogEvent>,
    nsrl_hashes: HashSet<String>,
}

const ALLOWED_OVERLAY_FIELDS: &[&str] = &[
    "custodian",
    "author",
    "subject",
    "sent_date",
    "review_status",
    "privilege_tag",
    "responsiveness",
    "issue_tags",
    "reviewer_notes",
    "filename",
    "production_tag",
];

/// Sample NIST NSRL benign system file SHA-256 hashes (including standard Windows/macOS noise files
/// such as desktop.ini / .DS_Store test fixtures) for deterministic De-NISTing.
fn default_nsrl_hashes() -> HashSet<String> {
    let mut set = HashSet::new();
    // SHA-256 of "[.ShellClassInfo]\r\nLocalizedResourceName=@%SystemRoot%\\system32\\shell32.dll,-21769\r\n"
    set.insert(sha256_hex(
        b"[.ShellClassInfo]\r\nLocalizedResourceName=@%SystemRoot%\\system32\\shell32.dll,-21769\r\n",
    ));
    // Known benign OS stub marker used in De-NIST verification tests
    set.insert(sha256_hex(b"NIST_NSRL_BENIGN_SYSTEM_FILE_STUB"));
    set.insert(sha256_hex(b"Bud1\0\0\0\0")); // macOS .DS_Store stub
    set
}

impl VaultEngine {
    pub fn open<P: AsRef<Path>>(data_dir: P) -> Result<Self> {
        let root = data_dir.as_ref().to_path_buf();
        let blobs_dir = root.join("vault_blobs");
        let index_dir = root.join("tantivy_index");
        fs::create_dir_all(&blobs_dir)?;
        fs::create_dir_all(&index_dir)?;

        let db_path = root.join("evidence.db");
        let conn = Connection::open(&db_path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;

        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS matters (
                matter_id INTEGER PRIMARY KEY AUTOINCREMENT,
                matter_code TEXT NOT NULL UNIQUE,
                name TEXT NOT NULL,
                client TEXT NOT NULL,
                matter_type TEXT NOT NULL DEFAULT 'Commercial Litigation',
                status TEXT NOT NULL DEFAULT 'Ingestion Open',
                archived INTEGER NOT NULL DEFAULT 0,
                lead_counsel TEXT NOT NULL DEFAULT '',
                docket_ref TEXT NOT NULL DEFAULT '',
                bates_prefix TEXT NOT NULL DEFAULT 'TRCR',
                dedupe_scope TEXT NOT NULL DEFAULT 'GLOBAL',
                default_timezone TEXT NOT NULL DEFAULT 'UTC',
                ocr_mode TEXT NOT NULL DEFAULT 'Auto-OCR',
                export_format TEXT NOT NULL DEFAULT 'Concordance (.dat / .opt)',
                retention_policy TEXT NOT NULL DEFAULT 'Active Until Manual Archive',
                created_at TEXT NOT NULL
            );

            INSERT INTO sqlite_sequence (name, seq)
            SELECT 'matters', 1000
            WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'matters');

            CREATE TABLE IF NOT EXISTS control_sequences (
                prefix TEXT PRIMARY KEY,
                last_seq INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS ingestion_batches (
                batch_id TEXT PRIMARY KEY,
                ticket_id TEXT NOT NULL,
                matter_code TEXT NOT NULL,
                operator_email TEXT NOT NULL,
                status TEXT NOT NULL,
                denist_enabled INTEGER NOT NULL DEFAULT 1,
                dedupe_scope TEXT NOT NULL DEFAULT 'GLOBAL',
                control_prefix TEXT NOT NULL DEFAULT 'CUST01',
                total_items INTEGER NOT NULL,
                documents_processed INTEGER NOT NULL,
                documents_deduplicated INTEGER NOT NULL,
                documents_denisted INTEGER NOT NULL DEFAULT 0,
                ocr_queued INTEGER NOT NULL DEFAULT 0,
                exceptions_quarantined INTEGER NOT NULL,
                files_per_sec REAL NOT NULL DEFAULT 0.0,
                started_at TEXT NOT NULL,
                completed_at TEXT
            );

            CREATE TABLE IF NOT EXISTS documents (
                doc_id TEXT PRIMARY KEY,
                control_number TEXT NOT NULL DEFAULT '',
                matter_code TEXT NOT NULL,
                batch_id TEXT NOT NULL,
                ticket_id TEXT NOT NULL,
                family_id TEXT NOT NULL,
                parent_doc_id TEXT,
                md5 TEXT NOT NULL DEFAULT '',
                sha256 TEXT NOT NULL,
                filename TEXT NOT NULL,
                file_ext TEXT NOT NULL,
                magic_file_type TEXT NOT NULL DEFAULT 'Unknown',
                mime_type TEXT NOT NULL,
                custodian TEXT NOT NULL,
                author TEXT NOT NULL,
                subject TEXT NOT NULL,
                sent_date TEXT NOT NULL,
                review_status TEXT NOT NULL DEFAULT 'Unreviewed',
                privilege_tag TEXT NOT NULL DEFAULT 'None',
                responsiveness TEXT NOT NULL DEFAULT 'Pending',
                ocr_status TEXT NOT NULL DEFAULT 'NOT_REQUIRED',
                byte_size INTEGER NOT NULL,
                text_body TEXT NOT NULL,
                ingested_at TEXT NOT NULL,
                unique_id INTEGER NOT NULL DEFAULT 0,
                published_to_review INTEGER NOT NULL DEFAULT 0,
                production_tag TEXT NOT NULL DEFAULT '',
                issue_tags TEXT NOT NULL DEFAULT '',
                reviewer_notes TEXT NOT NULL DEFAULT ''
            );

            CREATE TABLE IF NOT EXISTS quarantine_exceptions (
                exception_id TEXT PRIMARY KEY,
                batch_id TEXT NOT NULL,
                ticket_id TEXT NOT NULL,
                matter_code TEXT NOT NULL,
                source_name TEXT NOT NULL,
                error_code TEXT NOT NULL,
                detail TEXT NOT NULL,
                stack_trace TEXT NOT NULL DEFAULT '',
                remediation_status TEXT NOT NULL DEFAULT 'QUARANTINED',
                retry_count INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS metadata_overlays (
                overlay_id TEXT PRIMARY KEY,
                ticket_id TEXT NOT NULL,
                matter_code TEXT NOT NULL,
                operator_email TEXT NOT NULL,
                description TEXT NOT NULL,
                fields_mutated INTEGER NOT NULL,
                rolled_back INTEGER NOT NULL DEFAULT 0,
                rollback_id TEXT,
                rollback_ticket_id TEXT,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS overlay_diffs (
                diff_id INTEGER PRIMARY KEY AUTOINCREMENT,
                overlay_id TEXT NOT NULL,
                doc_id TEXT NOT NULL,
                field_name TEXT NOT NULL,
                old_value TEXT NOT NULL,
                new_value TEXT NOT NULL,
                FOREIGN KEY (overlay_id) REFERENCES metadata_overlays(overlay_id)
            );

            CREATE TABLE IF NOT EXISTS matter_members (
                member_id INTEGER PRIMARY KEY AUTOINCREMENT,
                matter_code TEXT NOT NULL,
                email TEXT NOT NULL,
                display_name TEXT NOT NULL,
                organization TEXT NOT NULL DEFAULT 'Client Law Firm',
                role_label TEXT NOT NULL DEFAULT 'Reviewer',
                can_view INTEGER NOT NULL DEFAULT 1,
                can_code INTEGER NOT NULL DEFAULT 1,
                can_redact INTEGER NOT NULL DEFAULT 0,
                can_export_pdf INTEGER NOT NULL DEFAULT 0,
                can_manage_users INTEGER NOT NULL DEFAULT 0,
                ticket_id TEXT NOT NULL DEFAULT '',
                updated_by TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                UNIQUE(matter_code, email)
            );

            CREATE TABLE IF NOT EXISTS production_sets (
                prod_id TEXT PRIMARY KEY,
                ticket_id TEXT NOT NULL,
                matter_code TEXT NOT NULL,
                prod_name TEXT NOT NULL,
                bates_prefix TEXT NOT NULL DEFAULT 'PROD',
                confidentiality_stamp TEXT NOT NULL DEFAULT 'CONFIDENTIAL',
                slipsheet_extensions TEXT NOT NULL DEFAULT 'csv,xlsx,xls,pptx,mp4,wav,zip',
                slipsheet_text TEXT NOT NULL DEFAULT 'PRODUCED IN NATIVE FORMAT PER COUNSEL SPECS',
                status TEXT NOT NULL DEFAULT 'TAGGED_FOR_PRODUCTION',
                total_docs INTEGER NOT NULL DEFAULT 0,
                imaged_count INTEGER NOT NULL DEFAULT 0,
                slipsheeted_count INTEGER NOT NULL DEFAULT 0,
                imaged_by TEXT,
                imaged_at TEXT,
                counsel_qc_status TEXT NOT NULL DEFAULT 'Pending Counsel QC',
                counsel_qc_by TEXT,
                counsel_qc_at TEXT,
                produced_by TEXT,
                produced_at TEXT,
                created_by TEXT NOT NULL,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS production_items (
                item_id INTEGER PRIMARY KEY AUTOINCREMENT,
                prod_id TEXT NOT NULL,
                doc_id TEXT NOT NULL,
                bates_number TEXT NOT NULL,
                filename TEXT NOT NULL,
                file_ext TEXT NOT NULL,
                render_mode TEXT NOT NULL DEFAULT 'PENDING',
                slipsheet_reason TEXT NOT NULL DEFAULT '',
                page_count INTEGER NOT NULL DEFAULT 1,
                FOREIGN KEY (prod_id) REFERENCES production_sets(prod_id)
            );

            CREATE TABLE IF NOT EXISTS eca_promotions (
                promotion_id TEXT PRIMARY KEY,
                matter_code TEXT NOT NULL,
                batch_id TEXT,
                filter_json TEXT NOT NULL,
                documents INTEGER NOT NULL,
                bytes INTEGER NOT NULL,
                promoted_by TEXT NOT NULL,
                promoted_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS grid_views (
                view_id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                columns_json TEXT NOT NULL,
                is_global INTEGER NOT NULL DEFAULT 0,
                owner_email TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            "#,
        )?;

        // Lightweight migrations for existing evidence.db files on disk
        let migrations = [
            "ALTER TABLE documents ADD COLUMN extraction_issue TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE documents ADD COLUMN index_pending INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE documents ADD COLUMN control_number TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE documents ADD COLUMN md5 TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE documents ADD COLUMN magic_file_type TEXT NOT NULL DEFAULT 'Plain Text'",
            "ALTER TABLE documents ADD COLUMN ocr_status TEXT NOT NULL DEFAULT 'NOT_REQUIRED'",
            "ALTER TABLE documents ADD COLUMN published_to_review INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE documents ADD COLUMN production_tag TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE documents ADD COLUMN unique_id INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE documents ADD COLUMN issue_tags TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE documents ADD COLUMN reviewer_notes TEXT NOT NULL DEFAULT ''",
            "WITH ranked AS (SELECT doc_id, ROW_NUMBER() OVER (PARTITION BY matter_code ORDER BY ingested_at ASC, doc_id ASC) AS rn FROM documents) UPDATE documents SET unique_id = (SELECT rn FROM ranked WHERE ranked.doc_id = documents.doc_id) WHERE unique_id = 0",
            "ALTER TABLE ingestion_batches ADD COLUMN denist_enabled INTEGER NOT NULL DEFAULT 1",
            "ALTER TABLE ingestion_batches ADD COLUMN dedupe_scope TEXT NOT NULL DEFAULT 'GLOBAL'",
            "ALTER TABLE ingestion_batches ADD COLUMN control_prefix TEXT NOT NULL DEFAULT 'CUST01'",
            "ALTER TABLE ingestion_batches ADD COLUMN documents_denisted INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE ingestion_batches ADD COLUMN ocr_queued INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE ingestion_batches ADD COLUMN files_per_sec REAL NOT NULL DEFAULT 0.0",
            "ALTER TABLE ingestion_batches ADD COLUMN published_to_review INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE ingestion_batches ADD COLUMN published_by TEXT",
            "ALTER TABLE ingestion_batches ADD COLUMN published_at TEXT",
            "ALTER TABLE quarantine_exceptions ADD COLUMN stack_trace TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE quarantine_exceptions ADD COLUMN remediation_status TEXT NOT NULL DEFAULT 'QUARANTINED'",
            "ALTER TABLE quarantine_exceptions ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE production_sets ADD COLUMN stamp_font TEXT NOT NULL DEFAULT 'Arial'",
            "ALTER TABLE production_sets ADD COLUMN stamp_font_size INTEGER NOT NULL DEFAULT 10",
            "UPDATE documents SET text_body = '' WHERE text_body LIKE '[Image file %' OR text_body LIKE '[Media file %' OR text_body LIKE '[%bytes) — open Native tab%'",
        ];
        for sql in migrations {
            let _ = conn.execute(sql, []);
        }
        review_workflow::init_review_workflow_schema(&conn)?;
        matter_admin::init_matter_admin_schema(&conn)?;
        search_term_report::init_search_term_report_schema(&conn)?;

        let mut schema_builder = Schema::builder();
        let doc_id = schema_builder.add_text_field("doc_id", STRING | STORED);
        let matter_code = schema_builder.add_text_field("matter_code", STRING | STORED | FAST);
        let custodian = schema_builder.add_text_field("custodian", TEXT | STORED);
        let filename = schema_builder.add_text_field("filename", TEXT | STORED);
        let subject = schema_builder.add_text_field("subject", TEXT | STORED);
        let body = schema_builder.add_text_field("body", TEXT);
        let schema = schema_builder.build();

        let index = if index_dir.join("meta.json").exists() {
            Index::open_in_dir(&index_dir)?
        } else {
            Index::create_in_dir(&index_dir, schema)?
        };
        let writer = index.writer(25_000_000)?;
        let (log_tx, _) = broadcast::channel(512);

        Ok(Self {
            db: Mutex::new(conn),
            blobs_dir,
            index,
            writer: Mutex::new(writer),
            fields: SearchFields {
                doc_id,
                matter_code,
                custodian,
                filename,
                subject,
                body,
            },
            jobs: Arc::new(Mutex::new(HashMap::new())),
            log_tx,
            nsrl_hashes: default_nsrl_hashes(),
        })
    }

    pub fn subscribe_logs(&self) -> broadcast::Receiver<IngestionLogEvent> {
        self.log_tx.subscribe()
    }

    fn emit_log(
        &self,
        job_id: &str,
        batch_id: &str,
        stage: &str,
        level: &str,
        file: Option<&str>,
        message: impl Into<String>,
    ) {
        let _ = self.log_tx.send(IngestionLogEvent {
            job_id: job_id.to_string(),
            batch_id: batch_id.to_string(),
            stage: stage.to_string(),
            level: level.to_string(),
            file: file.map(|s| s.to_string()),
            message: message.into(),
            timestamp: Utc::now().to_rfc3339(),
        });
    }

    fn next_doc_id(&self) -> Result<String> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        conn.execute(
            "INSERT INTO control_sequences (prefix, last_seq) VALUES ('__DOC_ID__', 0) ON CONFLICT(prefix) DO NOTHING",
            [],
        )?;
        conn.execute(
            "UPDATE control_sequences SET last_seq = last_seq + 1 WHERE prefix = '__DOC_ID__'",
            [],
        )?;
        let seq: i64 = conn.query_row(
            "SELECT last_seq FROM control_sequences WHERE prefix = '__DOC_ID__'",
            [],
            |r| r.get(0),
        )?;
        Ok(seq.to_string())
    }

    fn next_matter_unique_id(&self, matter_code: &str) -> Result<i64> {
        let seq_key = format!("{}::__UNIQUE_ID__", matter_code.trim());
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let seed: i64 = conn
            .query_row(
                "SELECT COALESCE(MAX(unique_id), COUNT(*), 0) FROM documents WHERE matter_code = ?1",
                params![matter_code.trim()],
                |r| r.get(0),
            )
            .unwrap_or(0);
        conn.execute(
            "INSERT INTO control_sequences (prefix, last_seq) VALUES (?1, ?2) ON CONFLICT(prefix) DO NOTHING",
            params![seq_key, seed],
        )?;
        conn.execute(
            "UPDATE control_sequences SET last_seq = last_seq + 1 WHERE prefix = ?1",
            params![seq_key],
        )?;
        let seq: i64 = conn.query_row(
            "SELECT last_seq FROM control_sequences WHERE prefix = ?1",
            params![seq_key],
            |r| r.get(0),
        )?;
        Ok(seq)
    }

    fn next_control_number(&self, matter_code: &str, prefix: &str) -> Result<String> {
        let clean = if prefix.trim().is_empty() {
            "CUST01"
        } else {
            prefix.trim()
        };
        let seq_key = format!("{}::{}", matter_code.trim(), clean);
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let existing_legacy: i64 = conn
            .query_row(
                "SELECT COALESCE((SELECT last_seq FROM control_sequences WHERE prefix = ?1), 0)",
                params![clean],
                |r| r.get(0),
            )
            .unwrap_or(0);
        let matter_has_docs: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM documents WHERE matter_code = ?1 AND control_number LIKE ?2",
                params![matter_code.trim(), format!("{clean}_%")],
                |r| r.get(0),
            )
            .unwrap_or(0);
        let seed = if matter_has_docs > 0 {
            existing_legacy.max(matter_has_docs)
        } else {
            0
        };
        conn.execute(
            "INSERT INTO control_sequences (prefix, last_seq) VALUES (?1, ?2) ON CONFLICT(prefix) DO NOTHING",
            params![seq_key, seed],
        )?;
        conn.execute(
            "UPDATE control_sequences SET last_seq = last_seq + 1 WHERE prefix = ?1",
            params![seq_key],
        )?;
        let seq: i64 = conn.query_row(
            "SELECT last_seq FROM control_sequences WHERE prefix = ?1",
            params![seq_key],
            |r| r.get(0),
        )?;
        Ok(format!("{clean}_{seq:08}"))
    }

    pub fn create_matter(&self, input: CreateMatterInput) -> Result<MatterRecord> {
        let name = input.name.trim();
        if name.is_empty() {
            return Err(anyhow!("Matter name is required"));
        }
        let client = if input.client.trim().is_empty() {
            "Unassigned Client"
        } else {
            input.client.trim()
        };
        let created_at = Utc::now().format("%Y-%m-%d").to_string();
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let temp_code = format!("TMP-{}", &Uuid::new_v4().to_string()[..8]);
        conn.execute(
            r#"INSERT INTO matters
               (matter_code, name, client, matter_type, status, archived, lead_counsel, docket_ref,
                bates_prefix, dedupe_scope, default_timezone, ocr_mode, export_format, retention_policy, created_at)
               VALUES (?1, ?2, ?3, ?4, 'Ingestion Open', 0, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)"#,
            params![
                temp_code,
                name,
                client,
                input.matter_type,
                input.lead_counsel,
                input.docket_ref,
                input.bates_prefix,
                input.dedupe_scope,
                input.default_timezone,
                input.ocr_mode,
                input.export_format,
                input.retention_policy,
                created_at
            ],
        )?;
        let matter_id = conn.last_insert_rowid();
        let matter_code = matter_id.to_string();
        conn.execute(
            "UPDATE matters SET matter_code = ?1 WHERE matter_id = ?2",
            params![matter_code, matter_id],
        )?;
        drop(conn);
        self.get_matter(matter_id)?
            .ok_or_else(|| anyhow!("failed to reload newly created matter"))
    }

    pub fn get_matter(&self, matter_id: i64) -> Result<Option<MatterRecord>> {
        let all = self.list_matters()?;
        Ok(all.into_iter().find(|m| m.matter_id == matter_id))
    }

    pub fn list_matters(&self) -> Result<Vec<MatterRecord>> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let mut stmt = conn.prepare(
            r#"SELECT m.matter_id, m.matter_code, m.name, m.client, m.matter_type, m.status,
                      m.archived, m.lead_counsel, m.docket_ref, m.bates_prefix, m.dedupe_scope,
                      m.default_timezone, m.ocr_mode, m.export_format, m.retention_policy, m.created_at,
                      (SELECT COUNT(*) FROM documents d WHERE d.matter_code = m.matter_code) AS doc_count,
                      (SELECT COUNT(*) FROM documents d WHERE d.matter_code = m.matter_code AND (d.file_ext IN ('eml','msg') OR d.magic_file_type = 'RFC822 Email')) AS email_count,
                      (SELECT COUNT(*) FROM documents d WHERE d.matter_code = m.matter_code AND d.magic_file_type LIKE '%Image%') AS image_count,
                      (SELECT COALESCE(SUM(d.byte_size), 0) FROM documents d WHERE d.matter_code = m.matter_code) AS total_bytes,
                      (SELECT COUNT(DISTINCT d.custodian) FROM documents d WHERE d.matter_code = m.matter_code) AS custodian_count
               FROM matters m
               ORDER BY m.matter_id DESC"#,
        )?;
        let rows = stmt.query_map([], |r| {
            let doc_count: i64 = r.get(16)?;
            let email_count: i64 = r.get(17)?;
            let image_count: i64 = r.get(18)?;
            let text_count = (doc_count - email_count - image_count).max(0);
            Ok(MatterRecord {
                matter_id: r.get(0)?,
                matter_code: r.get(1)?,
                name: r.get(2)?,
                client: r.get(3)?,
                matter_type: r.get(4)?,
                status: r.get(5)?,
                archived: r.get::<_, i64>(6)? != 0,
                lead_counsel: r.get(7)?,
                docket_ref: r.get(8)?,
                bates_prefix: r.get(9)?,
                dedupe_scope: r.get(10)?,
                default_timezone: r.get(11)?,
                ocr_mode: r.get(12)?,
                export_format: r.get(13)?,
                retention_policy: r.get(14)?,
                created_at: r.get(15)?,
                doc_count,
                email_count,
                text_count,
                image_count,
                total_bytes: r.get(19)?,
                custodian_count: r.get(20)?,
            })
        })?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(Into::into)
    }

    pub fn update_matter_archive(&self, matter_id: i64, archived: bool) -> Result<MatterRecord> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let changed = conn.execute(
            "UPDATE matters SET archived = ?1 WHERE matter_id = ?2",
            params![if archived { 1 } else { 0 }, matter_id],
        )?;
        if changed == 0 {
            return Err(anyhow!("Matter {matter_id} not found"));
        }
        drop(conn);
        self.get_matter(matter_id)?
            .ok_or_else(|| anyhow!("Matter {matter_id} not found"))
    }

    pub fn next_matter_id_preview(&self) -> Result<i64> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let seq: i64 = conn
            .query_row(
                "SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'matters'), 1000)",
                [],
                |r| r.get(0),
            )
            .unwrap_or(1000);
        Ok(seq + 1)
    }

    pub fn seed_demo_if_empty(&self) -> Result<()> {
        Ok(())
    }

    pub fn register_job(&self, ticket_id: &str, matter_code: &str, custodian: &str) -> JobStatus {
        let job_id = format!("JOB-{}", &Uuid::new_v4().to_string()[..8].to_uppercase());
        let status = JobStatus {
            job_id: job_id.clone(),
            batch_id: None,
            ticket_id: ticket_id.to_string(),
            matter_code: matter_code.to_string(),
            custodian: custodian.to_string(),
            status: "QUEUED".into(),
            progress_pct: 5,
            files_per_sec: 0.0,
            errors: 0,
            message: "Queued for 9-stage Rust ingestion pipeline".into(),
            receipt: None,
        };
        self.jobs.lock().unwrap_or_else(|e| e.into_inner()).insert(job_id, status.clone());
        status
    }

    pub fn update_job(&self, job: JobStatus) {
        self.jobs.lock().unwrap_or_else(|e| e.into_inner()).insert(job.job_id.clone(), job);
    }

    pub fn get_job(&self, job_id: &str) -> Option<JobStatus> {
        self.jobs.lock().unwrap_or_else(|e| e.into_inner()).get(job_id).cloned()
    }

    pub fn list_jobs(&self) -> Vec<JobStatus> {
        let map = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
        let mut items: Vec<_> = map.values().cloned().collect();
        items.sort_by(|a, b| b.job_id.cmp(&a.job_id));
        items
    }

    pub fn ingest_files(
        &self,
        ticket_id: &str,
        matter_code: &str,
        operator_email: &str,
        default_custodian: &str,
        files: Vec<(String, Vec<u8>)>,
    ) -> Result<IngestionOutcome> {
        let opts = IngestionOptions {
            ticket_id: ticket_id.to_string(),
            matter_code: matter_code.to_string(),
            operator_email: operator_email.to_string(),
            custodian: default_custodian.to_string(),
            denist_enabled: true,
            dedupe_scope: DedupeScope::Global,
            control_prefix: "CUST01".into(),
        };
        self.ingest_files_with_options("JOB-SYNC", &opts, files)
    }

    /// Full 9-stage eDiscovery ingestion pipeline with live WebSocket/SSE telemetry.
    pub fn ingest_files_with_options(
        &self,
        job_id: &str,
        opts: &IngestionOptions,
        files: Vec<(String, Vec<u8>)>,
    ) -> Result<IngestionOutcome> {
        let started_at = Utc::now();
        let timer = Instant::now();
        let next_seq: i64 = {
            let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
            let seed: i64 = conn
                .query_row("SELECT COUNT(*) FROM ingestion_batches", [], |r| r.get(0))
                .unwrap_or(0);
            let _ = conn.execute(
                "INSERT INTO control_sequences (prefix, last_seq) VALUES ('__BATCH_SEQ__', ?1) ON CONFLICT(prefix) DO NOTHING",
                params![seed],
            );
            let _ = conn.execute(
                "UPDATE control_sequences SET last_seq = MAX(last_seq, ?1) + 1 WHERE prefix = '__BATCH_SEQ__'",
                params![seed],
            );
            conn.query_row(
                "SELECT last_seq FROM control_sequences WHERE prefix = '__BATCH_SEQ__'",
                [],
                |r| r.get(0),
            )
            .unwrap_or(seed + 1)
        };
        let batch_id = format!("JOB-{next_seq:04}");

        self.emit_log(
            job_id,
            &batch_id,
            "STAGE_1_INTAKE",
            "INFO",
            None,
            format!(
                "Starting batch {batch_id} for matter {} (ticket {}, custodian {}, de-NIST={}, dedupe={:?}, prefix={})",
                opts.matter_code,
                opts.ticket_id,
                opts.custodian,
                opts.denist_enabled,
                opts.dedupe_scope,
                opts.control_prefix
            ),
        );

        let mut counters = BatchCounters { cull: self.cull_rules(&opts.matter_code), ..Default::default() };

        for (filename, bytes) in files {
            counters.total_items += 1;
            counters.raw_bytes += bytes.len() as u64;
            self.process_item_recursive(
                job_id,
                &batch_id,
                opts,
                None,
                None,
                &filename,
                &bytes,
                0,
                &mut counters,
            )?;
        }

        {
            let mut writer = self.writer.lock().unwrap_or_else(|e| e.into_inner());
            writer.commit()?;
        }

        // Only clear the pending flag after Tantivy has committed the batch.
        self.db.lock().unwrap_or_else(|e| e.into_inner()).execute(
            "UPDATE documents SET index_pending = 0 WHERE batch_id = ?1 AND index_pending = 1",
            params![batch_id],
        )?;
        let elapsed = timer.elapsed().as_secs_f64().max(0.001);
        let files_per_sec = ((counters.total_items as f64) / elapsed * 10.0).round() / 10.0;
        let completed_at = Utc::now();
        let status_enum = if counters.quarantined > 0 {
            ReceiptStatus::CompletedWithExceptions
        } else {
            ReceiptStatus::Completed
        };
        let status_str = match status_enum {
            ReceiptStatus::Completed => "COMPLETED",
            ReceiptStatus::CompletedWithExceptions => "COMPLETED_WITH_EXCEPTIONS",
            ReceiptStatus::Failed => "FAILED",
            ReceiptStatus::RolledBack => "ROLLED_BACK",
        };
        let dedupe_str = format!("{:?}", opts.dedupe_scope).to_uppercase();

        let batch = IngestionBatch {
            batch_id: batch_id.clone(),
            ticket_id: opts.ticket_id.clone(),
            matter_code: opts.matter_code.clone(),
            operator_email: opts.operator_email.clone(),
            status: status_str.into(),
            denist_enabled: opts.denist_enabled,
            dedupe_scope: dedupe_str,
            control_prefix: opts.control_prefix.clone(),
            total_items: counters.total_items,
            documents_processed: counters.processed,
            documents_deduplicated: counters.deduplicated,
            documents_denisted: counters.denisted,
            ocr_queued: counters.ocr_queued,
            exceptions_quarantined: counters.quarantined,
            files_per_sec,
            started_at: started_at.to_rfc3339(),
            completed_at: Some(completed_at.to_rfc3339()),
            published_to_review: false,
            published_by: None,
            published_at: None,
        };

        {
            let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
            conn.execute(
                r#"INSERT INTO ingestion_batches
                   (batch_id, ticket_id, matter_code, operator_email, status, denist_enabled, dedupe_scope,
                    control_prefix, total_items, documents_processed, documents_deduplicated,
                    documents_denisted, ocr_queued, exceptions_quarantined, files_per_sec, started_at, completed_at)
                   VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)"#,
                params![
                    batch.batch_id,
                    batch.ticket_id,
                    batch.matter_code,
                    batch.operator_email,
                    batch.status,
                    if batch.denist_enabled { 1 } else { 0 },
                    batch.dedupe_scope,
                    batch.control_prefix,
                    batch.total_items as i64,
                    batch.documents_processed as i64,
                    batch.documents_deduplicated as i64,
                    batch.documents_denisted as i64,
                    batch.ocr_queued as i64,
                    batch.exceptions_quarantined as i64,
                    batch.files_per_sec,
                    batch.started_at,
                    batch.completed_at
                ],
            )?;
        }

        self.emit_log(
            job_id,
            &batch_id,
            "STAGE_8_COMPLETE",
            "INFO",
            None,
            format!(
                "Batch {batch_id} finished in {:.2}s ({:.1} files/s): {} processed, {} deduped, {} de-NISTed, {} culled by matter rules, {} OCR queued, {} quarantined.",
                elapsed,
                files_per_sec,
                counters.processed,
                counters.deduplicated,
                counters.denisted,
                counters.culled,
                counters.ocr_queued,
                counters.quarantined
            ),
        );

        let receipt = OperationalReceiptPayload {
            receipt_id: batch_id,
            kind: ReceiptKind::IngestionBatch,
            ticket_id: opts.ticket_id.clone(),
            reference_ticket_id: None,
            reference_operation_id: None,
            matter_code: opts.matter_code.clone(),
            operator_email: opts.operator_email.clone(),
            status: status_enum,
            documents_processed: counters.processed,
            documents_deduplicated: counters.deduplicated,
            exceptions_quarantined: counters.quarantined,
            fields_mutated: 0,
            raw_bytes: counters.raw_bytes,
            expanded_bytes: counters.expanded_bytes,
            documents_denisted: counters.denisted,
            started_at,
            completed_at,
        };

        Ok(IngestionOutcome { batch, receipt })
    }

    #[allow(clippy::too_many_arguments)]
    fn process_item_recursive(
        &self,
        job_id: &str,
        batch_id: &str,
        opts: &IngestionOptions,
        family_override: Option<String>,
        parent_doc_id: Option<String>,
        filename: &str,
        bytes: &[u8],
        depth: usize,
        counters: &mut BatchCounters,
    ) -> Result<()> {
        if depth > 6 {
            counters.quarantined += 1;
            self.record_exception(
                batch_id,
                &opts.ticket_id,
                &opts.matter_code,
                filename,
                "CORRUPT_ARCHIVE",
                "Maximum archive recursion depth exceeded (deeply nested archives).",
                "depth > 6 safeguard triggered",
            )?;
            return Ok(());
        }

        if bytes.is_empty() {
            counters.quarantined += 1;
            self.emit_log(
                job_id,
                batch_id,
                "STAGE_9_QUARANTINE",
                "WARN",
                Some(filename),
                "Quarantined ZERO_BYTE_FILE (0 bytes).",
            );
            self.record_exception(
                batch_id,
                &opts.ticket_id,
                &opts.matter_code,
                filename,
                "ZERO_BYTE_FILE",
                "File contained 0 bytes and was quarantined without failing the batch.",
                "len(bytes) == 0",
            )?;
            return Ok(());
        }

        // Stage 1: Dual hashing (MD5 + SHA-256)
        let md5_val = md5_hex(bytes);
        let sha256_val = sha256_hex(bytes);

        // Stage 2: Magic-byte True File Type Identification
        let ext = file_extension(filename);
        let magic_type = detect_magic_file_type(bytes, &ext);
        self.emit_log(
            job_id,
            batch_id,
            "STAGE_2_MAGIC_ID",
            "INFO",
            Some(filename),
            format!(
                "Identified true type '{magic_type}' (MD5={}, SHA256={}...)",
                &md5_val[..8],
                &sha256_val[..10]
            ),
        );

        // Stage 3: De-NISTing (drop benign OS/system files)
        if opts.denist_enabled && self.nsrl_hashes.contains(&sha256_val) {
            counters.denisted += 1;
            self.emit_log(
                job_id,
                batch_id,
                "STAGE_3_DENIST",
                "INFO",
                Some(filename),
                "Matched NIST NSRL benign system hash — dropped cleanly.",
            );
            return Ok(());
        }

        // Stage 3b: Matter culling rules — excluded file types
        if counters.cull.excludes_ext(&ext) {
            counters.culled += 1;
            self.emit_log(
                job_id,
                batch_id,
                "STAGE_3_CULL",
                "INFO",
                Some(filename),
                format!("Culled: .{ext} files are excluded by this matter's culling rules."),
            );
            return Ok(());
        }

        // Stage 4: Recursive archive unpacking (.zip, .tar) — preserve OOXML Office files (.xlsx/.docx/.pptx) intact
        let is_ooxml = matches!(
            ext.as_str(),
            "xlsx" | "xlsm" | "docx" | "docm" | "pptx" | "pptm" | "odt" | "ods" | "odp"
        );
        if !is_ooxml && (magic_type == "ZIP Archive" || ext == "zip") {
            self.unpack_zip(
                job_id,
                batch_id,
                opts,
                family_override,
                parent_doc_id,
                filename,
                bytes,
                depth,
                counters,
            )?;
            return Ok(());
        }
        if magic_type == "TAR Archive" || ext == "tar" {
            self.unpack_tar(
                job_id,
                batch_id,
                opts,
                family_override,
                parent_doc_id,
                filename,
                bytes,
                depth,
                counters,
            )?;
            return Ok(());
        }
        if magic_type == "Outlook PST/OST" || ext == "pst" || ext == "ost" {
            self.unpack_pst(
                job_id,
                batch_id,
                opts,
                filename,
                bytes,
                depth,
                counters,
            )?;
            return Ok(());
        }
        if ext == "msg" || magic_type == "Outlook MSG" {
            self.unpack_msg(
                job_id,
                batch_id,
                opts,
                filename,
                bytes,
                depth,
                counters,
            )?;
            return Ok(());
        }
        if ext == "mbox" {
            self.unpack_mbox(
                job_id,
                batch_id,
                opts,
                filename,
                bytes,
                depth,
                counters,
            )?;
            return Ok(());
        }
        if matches!(ext.as_str(), "e01" | "ex01" | "l01" | "lx01") {
            self.unpack_encase(
                job_id,
                batch_id,
                opts,
                filename,
                bytes,
                depth,
                counters,
            )?;
            return Ok(());
        }
        let is_generic_archive = matches!(
            ext.as_str(),
            "7z" | "rar" | "gz" | "tgz" | "bz2" | "tbz2" | "xz" | "txz" | "cab" | "iso" | "zst"
        ) || matches!(magic_type, "GZIP Archive" | "7-Zip Archive" | "RAR Archive");
        if is_generic_archive {
            self.unpack_7z(
                job_id,
                batch_id,
                opts,
                filename,
                bytes,
                depth,
                counters,
            )?;
            return Ok(());
        }

        // Check if image-only file (queue for OCR instead of rejecting!)
        let is_image = matches!(
            magic_type,
            "PNG Image"
                | "JPEG Image"
                | "TIFF Image"
                | "GIF Image"
                | "BMP Image"
                | "WebP Image"
                | "HEIC/HEIF Image"
        ) || matches!(
            ext.as_str(),
            "png" | "jpg" | "jpeg" | "tif" | "tiff" | "gif" | "bmp" | "webp" | "heic" | "heif" | "svg"
        );
        let is_supported_text = matches!(
            ext.as_str(),
            "eml" | "txt" | "md" | "csv" | "tsv" | "json" | "log" | "html" | "htm" | "xml" | "rtf" | "vcf" | "ics" | "yaml" | "yml" | "dat" | "opt" | "lfp"
        ) || matches!(
            magic_type,
            "RFC822 Email" | "Plain Text" | "Rich Text Format (RTF)" | "vCard Contact (VCF)" | "iCalendar Invite (ICS)"
        );
        let is_supported_office_or_pdf = matches!(
            ext.as_str(),
            "xlsx" | "xlsm" | "xls" | "docx" | "docm" | "doc" | "pptx" | "pptm" | "ppt" | "pdf" | "odt" | "ods" | "odp"
        ) || matches!(magic_type, "PDF Document" | "OLE2 Compound (MSG/DOC/XLS)");
        let is_supported_media = matches!(
            ext.as_str(),
            "mp4" | "m4v" | "webm" | "mov" | "avi" | "mkv" | "wmv" | "ogv" | "mp3" | "wav" | "ogg" | "oga" | "m4a" | "flac" | "aac" | "wma" | "amr" | "opus"
        ) || matches!(
            magic_type,
            "MP4 Video"
                | "QuickTime Video (MOV)"
                | "WebM Video"
                | "Matroska Video (MKV)"
                | "AVI Video"
                | "OGG Video"
                | "Windows Media Video (WMV)"
                | "MP3 Audio"
                | "WAV Audio"
                | "OGG Audio"
                | "MPEG-4 Audio (M4A)"
                | "FLAC Audio"
                | "Windows Media Audio (WMA)"
                | "AMR Mobile Audio"
        );

        if !is_supported_text && !is_image && !is_supported_office_or_pdf && !is_supported_media {
            counters.quarantined += 1;
            self.emit_log(
                job_id,
                batch_id,
                "STAGE_9_QUARANTINE",
                "WARN",
                Some(filename),
                format!("Quarantined UNSUPPORTED_FORMAT ({magic_type}, .{ext})."),
            );
            self.record_exception(
                batch_id,
                &opts.ticket_id,
                &opts.matter_code,
                filename,
                "UNSUPPORTED_FORMAT",
                &format!("Detected '{magic_type}' (.{ext}); quarantined for specialized parser."),
                "UnsupportedMagicType",
            )?;
            return Ok(());
        }

        // Stage 6: Deduplication (Global vs Custodial, preserving child attachments tethered to parent!)
        let is_child_attachment = parent_doc_id.is_some();
        if !is_child_attachment && opts.dedupe_scope != DedupeScope::None {
            let dup = {
                let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
                match opts.dedupe_scope {
                    DedupeScope::Global => conn
                        .query_row(
                            "SELECT doc_id FROM documents WHERE matter_code = ?1 AND sha256 = ?2",
                            params![opts.matter_code, sha256_val],
                            |r| r.get::<_, String>(0),
                        )
                        .optional()?,
                    DedupeScope::Custodial => conn
                        .query_row(
                            "SELECT doc_id FROM documents WHERE matter_code = ?1 AND custodian = ?2 AND sha256 = ?3",
                            params![opts.matter_code, opts.custodian, sha256_val],
                            |r| r.get::<_, String>(0),
                        )
                        .optional()?,
                    DedupeScope::None => None,
                }
            };
            if dup.is_some() {
                counters.deduplicated += 1;
                self.emit_log(
                    job_id,
                    batch_id,
                    "STAGE_6_DEDUP",
                    "INFO",
                    Some(filename),
                    format!("Deduplicated ({:?} scope) — duplicate SHA-256.", opts.dedupe_scope),
                );
                return Ok(());
            }
        }

        // Stage 6b: Matter culling rules — excluded senders and email date range
        if counters.cull.has_email_rules() && (ext == "eml" || magic_type == "RFC822 Email") {
            if let Ok((headers, _)) = mailparse::parse_headers(bytes) {
                use mailparse::MailHeaderMap;
                let from = headers.get_first_value("From").unwrap_or_default();
                let date = headers.get_first_value("Date").unwrap_or_default();
                if let Some(reason) = counters.cull.email_cull_reason(&from, &date) {
                    counters.culled += 1;
                    self.emit_log(
                        job_id,
                        batch_id,
                        "STAGE_6_CULL",
                        "INFO",
                        Some(filename),
                        format!("Culled by matter rules: {reason}."),
                    );
                    return Ok(());
                }
            }
        }

        // Stage 7: Sequential Control / Bates Numbering
        let doc_id = self.next_doc_id()?;
        let unique_id = self.next_matter_unique_id(&opts.matter_code)?;
        let control_number = self.next_control_number(&opts.matter_code, &opts.control_prefix)?;
        let family_id = family_override
            .unwrap_or_else(|| format!("FAM-{}", &Uuid::new_v4().to_string()[..8].to_uppercase()));

        // Persist immutable content-addressed blob
        let blob_path = self.blobs_dir.join(&sha256_val);
        if !blob_path.exists() {
            fs::write(&blob_path, bytes)?;
        }

        // Stage 5: Text & Metadata Extraction + OCR Queuing
        let mut author = opts.custodian.clone();
        let mut subject = filename.to_string();
        let mut sent_date = Utc::now().format("%Y-%m-%d").to_string();
        let mut mime_type = mime_for_ext(&ext).to_string();
        let mut issue = "";
        let mut ocr_status = "NOT_REQUIRED".to_string();
        let mut child_attachments: Vec<(String, Vec<u8>)> = Vec::new();
        let body_text: String;

        if is_image {
            counters.ocr_queued += 1;
            mime_type = match magic_type {
                "PNG Image" => "image/png",
                "JPEG Image" => "image/jpeg",
                "TIFF Image" => "image/tiff",
                "GIF Image" => "image/gif",
                "WebP Image" => "image/webp",
                "HEIC/HEIF Image" => "image/heic",
                _ => mime_for_ext(&ext),
            }
            .into();
            let (ocr_txt, status_lbl) = run_image_ocr_bytes(&ext, bytes);
            body_text = ocr_txt;
            ocr_status = status_lbl.to_string();
            self.emit_log(
                job_id,
                batch_id,
                "STAGE_5_OCR_QUEUE",
                "INFO",
                Some(filename),
                format!("Image OCR status for {control_number}: {ocr_status} ({} chars).", body_text.len()),
            );
        } else if is_supported_media {
            // Audio/video files have no page text unless transcribed; never inject internal filenames into text_body
            body_text = String::new();
        } else if ext == "eml" || magic_type == "RFC822 Email" {
            mime_type = "message/rfc822".into();
            if let Ok(parsed) = mailparse::parse_mail(bytes) {
                for h in &parsed.headers {
                    let key = h.get_key_ref().to_ascii_lowercase();
                    match key.as_str() {
                        "from" => author = h.get_value(),
                        "subject" => subject = h.get_value(),
                        "date" => sent_date = h.get_value(),
                        _ => {}
                    }
                }
                body_text = extract_eml_body(&parsed, &mut child_attachments);
            } else {
                body_text = String::from_utf8_lossy(bytes).to_string();
            }
        } else if ext == "rtf" || bytes.starts_with(b"{\\rtf") {
            body_text = strip_rtf_to_plain_text(&String::from_utf8_lossy(bytes));
        } else if is_supported_office_or_pdf {
            let (extracted, status_lbl, outcome) = extract_office_or_pdf_text(&ext, magic_type, bytes);
            issue = outcome;
            body_text = extracted;
            ocr_status = status_lbl.to_string();
        } else {
            body_text = String::from_utf8_lossy(bytes).to_string();
        }

        let tags = processing_tags(body_text.len(), &ocr_status, issue, false);
        if !tags.is_empty() {
            let level = if tags.iter().all(|tag| tag == "Large Document") { "INFO" } else { "WARN" };
            self.emit_log(job_id, batch_id, "STAGE_5_TEXT", level, Some(filename),
                format!("{control_number}: {}", tags.join(", ")));
        }
        let privilege_tag = match counters.cull.privilege_hit(&body_text) {
            Some(term) => {
                self.emit_log(
                    job_id,
                    batch_id,
                    "STAGE_5_PRIV_FLAG",
                    "INFO",
                    Some(filename),
                    format!("{control_number} flagged Potentially Privileged (matched \"{term}\")."),
                );
                "Potentially Privileged"
            }
            None => "None",
        };
        let ingested_at = Utc::now().to_rfc3339();
        {
            let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
            conn.execute(
                r#"INSERT INTO documents
                   (doc_id, control_number, matter_code, batch_id, ticket_id, family_id, parent_doc_id,
                    md5, sha256, filename, file_ext, magic_file_type, mime_type, custodian, author,
                    subject, sent_date, review_status, privilege_tag, responsiveness, ocr_status,
                    byte_size, text_body, ingested_at, unique_id, extraction_issue, index_pending)
                   VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15,
                           ?16, ?17, 'Unreviewed', ?23, 'Pending', ?18, ?19, ?20, ?21, ?22, ?24, 1)"#,
                params![
                    doc_id,
                    control_number,
                    opts.matter_code,
                    batch_id,
                    opts.ticket_id,
                    family_id,
                    parent_doc_id,
                    md5_val,
                    sha256_val,
                    filename,
                    ext,
                    magic_type,
                    mime_type,
                    opts.custodian,
                    author,
                    subject,
                    sent_date,
                    ocr_status,
                    bytes.len() as i64,
                    body_text,
                    ingested_at,
                    unique_id,
                    privilege_tag,
                    issue
                ],
            )?;
        }

        // Index in Tantivy (include control_number in body tokens without altering on-disk schema)
        {
            let indexed_body = format!("{control_number}\n{body_text}");
            let writer = self.writer.lock().unwrap_or_else(|e| e.into_inner());
            writer.add_document(doc!(
                self.fields.doc_id => doc_id.clone(),
                self.fields.matter_code => opts.matter_code.clone(),
                self.fields.custodian => opts.custodian.clone(),
                self.fields.filename => filename.to_string(),
                self.fields.subject => subject.clone(),
                self.fields.body => indexed_body,
            ))?;
        }

        counters.processed += 1;
        counters.expanded_bytes += bytes.len() as u64;
        self.emit_log(
            job_id,
            batch_id,
            "STAGE_7_BATES",
            "INFO",
            Some(filename),
            format!("Assigned Control # {control_number} ({doc_id}, family {family_id})."),
        );

        // Recursively process child attachments tethered to parent email
        for (att_name, att_bytes) in child_attachments {
            counters.total_items += 1;
            self.process_item_recursive(
                job_id,
                batch_id,
                opts,
                Some(family_id.clone()),
                Some(doc_id.clone()),
                &att_name,
                &att_bytes,
                depth + 1,
                counters,
            )?;
        }

        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn unpack_zip(
        &self,
        job_id: &str,
        batch_id: &str,
        opts: &IngestionOptions,
        family_override: Option<String>,
        parent_doc_id: Option<String>,
        archive_name: &str,
        bytes: &[u8],
        depth: usize,
        counters: &mut BatchCounters,
    ) -> Result<()> {
        let reader = Cursor::new(bytes);
        let mut archive = match zip::ZipArchive::new(reader) {
            Ok(a) => a,
            Err(e) => {
                counters.quarantined += 1;
                self.emit_log(
                    job_id,
                    batch_id,
                    "STAGE_9_QUARANTINE",
                    "ERROR",
                    Some(archive_name),
                    format!("CORRUPT_ARCHIVE: {e}"),
                );
                self.record_exception(
                    batch_id,
                    &opts.ticket_id,
                    &opts.matter_code,
                    archive_name,
                    "CORRUPT_ARCHIVE",
                    &format!("ZIP archive could not be opened: {e}"),
                    &format!("{e:?}"),
                )?;
                return Ok(());
            }
        };

        let fam = family_override
            .unwrap_or_else(|| format!("FAM-{}", &Uuid::new_v4().to_string()[..8].to_uppercase()));
        self.emit_log(
            job_id,
            batch_id,
            "STAGE_4_UNPACK",
            "INFO",
            Some(archive_name),
            format!("Extracting {} member(s) from ZIP container (family {fam}).", archive.len()),
        );

        for i in 0..archive.len() {
            let entry_res = archive.by_index(i);
            let mut entry = match entry_res {
                Ok(e) => e,
                Err(e) => {
                    let msg = e.to_string();
                    let code = if msg.to_lowercase().contains("password")
                        || msg.to_lowercase().contains("encrypted")
                    {
                        "PASSWORD_PROTECTED"
                    } else {
                        "CORRUPT_ARCHIVE"
                    };
                    counters.quarantined += 1;
                    self.record_exception(
                        batch_id,
                        &opts.ticket_id,
                        &opts.matter_code,
                        &format!("{archive_name}::entry_{i}"),
                        code,
                        &msg,
                        &format!("{e:?}"),
                    )?;
                    continue;
                }
            };
            if entry.is_dir() {
                continue;
            }
            let entry_name = format!("{archive_name}::{}", zip_entry_name(&entry));
            let buf = match read_member_within_budget(&mut entry, counters) {
                Ok(Some(buf)) => buf,
                Ok(None) => {
                    counters.quarantined += 1;
                    self.record_exception(
                        batch_id,
                        &opts.ticket_id,
                        &opts.matter_code,
                        &entry_name,
                        "ARCHIVE_TOO_LARGE",
                        "Archive expands beyond the batch size limit (TRACER_MAX_EXPANDED_BYTES); remaining members skipped.",
                        "ExpansionLimit",
                    )?;
                    break;
                }
                Err(e) => {
                    counters.quarantined += 1;
                    self.record_exception(
                        batch_id,
                        &opts.ticket_id,
                        &opts.matter_code,
                        &entry_name,
                        "CORRUPT_ARCHIVE",
                        &format!("Failed to read ZIP member: {e}"),
                        &format!("{e:?}"),
                    )?;
                    continue;
                }
            };
            counters.total_items += 1;
            self.process_item_recursive(
                job_id,
                batch_id,
                opts,
                Some(fam.clone()),
                parent_doc_id.clone(),
                &entry_name,
                &buf,
                depth + 1,
                counters,
            )?;
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn unpack_tar(
        &self,
        job_id: &str,
        batch_id: &str,
        opts: &IngestionOptions,
        family_override: Option<String>,
        parent_doc_id: Option<String>,
        archive_name: &str,
        bytes: &[u8],
        depth: usize,
        counters: &mut BatchCounters,
    ) -> Result<()> {
        let mut archive = tar::Archive::new(Cursor::new(bytes));
        let entries = match archive.entries() {
            Ok(e) => e,
            Err(e) => {
                counters.quarantined += 1;
                self.record_exception(
                    batch_id,
                    &opts.ticket_id,
                    &opts.matter_code,
                    archive_name,
                    "CORRUPT_ARCHIVE",
                    &format!("TAR archive could not be opened: {e}"),
                    &format!("{e:?}"),
                )?;
                return Ok(());
            }
        };
        let fam = family_override
            .unwrap_or_else(|| format!("FAM-{}", &Uuid::new_v4().to_string()[..8].to_uppercase()));
        for entry_res in entries {
            let mut entry = match entry_res {
                Ok(e) => e,
                Err(e) => {
                    counters.quarantined += 1;
                    self.record_exception(
                        batch_id,
                        &opts.ticket_id,
                        &opts.matter_code,
                        archive_name,
                        "CORRUPT_ARCHIVE",
                        &format!("Corrupt TAR entry: {e}"),
                        &format!("{e:?}"),
                    )?;
                    continue;
                }
            };
            if !entry.header().entry_type().is_file() {
                continue;
            }
            let path_str = entry
                .path()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_else(|_| "member".into());
            let entry_name = format!("{archive_name}::{path_str}");
            let buf = match read_member_within_budget(&mut entry, counters) {
                Ok(Some(buf)) => buf,
                Ok(None) => {
                    counters.quarantined += 1;
                    self.record_exception(
                        batch_id,
                        &opts.ticket_id,
                        &opts.matter_code,
                        &entry_name,
                        "ARCHIVE_TOO_LARGE",
                        "Archive expands beyond the batch size limit (TRACER_MAX_EXPANDED_BYTES); remaining members skipped.",
                        "ExpansionLimit",
                    )?;
                    break;
                }
                Err(_) => continue,
            };
            {
                counters.total_items += 1;
                self.process_item_recursive(
                    job_id,
                    batch_id,
                    opts,
                    Some(fam.clone()),
                    parent_doc_id.clone(),
                    &entry_name,
                    &buf,
                    depth + 1,
                    counters,
                )?;
            }
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn unpack_pst(
        &self,
        job_id: &str,
        batch_id: &str,
        opts: &IngestionOptions,
        archive_name: &str,
        bytes: &[u8],
        depth: usize,
        counters: &mut BatchCounters,
    ) -> Result<()> {
        let tmp_dir = std::env::temp_dir().join(format!("tracer_pst_{}", Uuid::new_v4()));
        let out_dir = tmp_dir.join("out");
        if let Err(e) = std::fs::create_dir_all(&out_dir) {
            counters.quarantined += 1;
            self.record_exception(
                batch_id,
                &opts.ticket_id,
                &opts.matter_code,
                archive_name,
                "CORRUPT_ARCHIVE",
                &format!("Failed to create PST staging directory: {e}"),
                &format!("{e:?}"),
            )?;
            return Ok(());
        }
        let pst_path = tmp_dir.join("input.pst");
        if let Err(e) = std::fs::write(&pst_path, bytes) {
            let _ = std::fs::remove_dir_all(&tmp_dir);
            counters.quarantined += 1;
            self.record_exception(
                batch_id,
                &opts.ticket_id,
                &opts.matter_code,
                archive_name,
                "CORRUPT_ARCHIVE",
                &format!("Failed to stage PST file for readpst: {e}"),
                &format!("{e:?}"),
            )?;
            return Ok(());
        }

        self.emit_log(
            job_id,
            batch_id,
            "STAGE_4_UNPACK",
            "INFO",
            Some(archive_name),
            "Unpacking Outlook PST/OST container via readpst (RFC822 EML + MIME attachments + Deleted Items)...",
        );

        let cmd_res = std::process::Command::new("readpst")
            .arg("-e")
            .arg("-D")
            .arg("-o")
            .arg(&out_dir)
            .arg(&pst_path)
            .output();

        let output = match cmd_res {
            Ok(o) => o,
            Err(e) => {
                let _ = std::fs::remove_dir_all(&tmp_dir);
                counters.quarantined += 1;
                self.record_exception(
                    batch_id,
                    &opts.ticket_id,
                    &opts.matter_code,
                    archive_name,
                    "UNSUPPORTED_FORMAT",
                    &format!("readpst binary unavailable for Outlook PST/OST: {e}"),
                    &format!("{e:?}"),
                )?;
                return Ok(());
            }
        };

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let _ = std::fs::remove_dir_all(&tmp_dir);
            counters.quarantined += 1;
            self.record_exception(
                batch_id,
                &opts.ticket_id,
                &opts.matter_code,
                archive_name,
                "CORRUPT_ARCHIVE",
                &format!("readpst failed on '{archive_name}': {stderr}"),
                "ReadPstExitError",
            )?;
            return Ok(());
        }

        fn walk_dir_files(dir: &std::path::Path, acc: &mut Vec<std::path::PathBuf>) {
            if let Ok(rd) = std::fs::read_dir(dir) {
                let mut entries: Vec<_> = rd.flatten().collect();
                entries.sort_by_key(|e| e.file_name());
                for entry in entries {
                    let p = entry.path();
                    if p.is_dir() {
                        walk_dir_files(&p, acc);
                    } else if p.is_file() {
                        acc.push(p);
                    }
                }
            }
        }

        let mut extracted = Vec::new();
        walk_dir_files(&out_dir, &mut extracted);
        self.emit_log(
            job_id,
            batch_id,
            "STAGE_4_UNPACK",
            "INFO",
            Some(archive_name),
            format!("Extracted {} message/item file(s) from PST container.", extracted.len()),
        );

        for file_path in extracted {
            let rel = file_path
                .strip_prefix(&out_dir)
                .unwrap_or(&file_path)
                .to_string_lossy()
                .replace('\\', "/");
            let entry_name = format!("{archive_name}::{rel}");
            if let Some(buf) = self.read_extracted_within_budget(&file_path, batch_id, opts, &entry_name, counters)? {
                if buf.is_empty() {
                    continue;
                }
                counters.total_items += 1;
                self.process_item_recursive(
                    job_id,
                    batch_id,
                    opts,
                    None,
                    None,
                    &entry_name,
                    &buf,
                    depth + 1,
                    counters,
                )?;
            }
        }

        let _ = std::fs::remove_dir_all(&tmp_dir);
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn unpack_encase(
        &self,
        job_id: &str,
        batch_id: &str,
        opts: &IngestionOptions,
        archive_name: &str,
        bytes: &[u8],
        depth: usize,
        counters: &mut BatchCounters,
    ) -> Result<()> {
        let tmp_dir = std::env::temp_dir().join(format!("tracer_encase_{}", Uuid::new_v4()));
        let out_dir = tmp_dir.join("out");
        let _ = std::fs::create_dir_all(&out_dir);
        let safe_name = std::path::Path::new(archive_name)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("image.E01");
        let in_path = tmp_dir.join(safe_name);
        if let Err(e) = std::fs::write(&in_path, bytes) {
            let _ = std::fs::remove_dir_all(&tmp_dir);
            counters.quarantined += 1;
            self.record_exception(batch_id, &opts.ticket_id, &opts.matter_code, archive_name, "CORRUPT_ARCHIVE", &format!("Failed to stage EnCase image: {e}"), "StageError")?;
            return Ok(());
        }
        self.emit_log(job_id, batch_id, "STAGE_4_UNPACK", "INFO", Some(archive_name), "Extracting EnCase forensic image via Sleuth Kit (tsk_recover)...");
        let cmd_res = std::process::Command::new("tsk_recover")
            .arg("-e")
            .arg(&in_path)
            .arg(&out_dir)
            .output();
        match cmd_res {
            Ok(o) if o.status.success() => {
                fn walk(dir: &std::path::Path, acc: &mut Vec<std::path::PathBuf>) {
                    if let Ok(rd) = std::fs::read_dir(dir) {
                        let mut entries: Vec<_> = rd.flatten().collect();
                        entries.sort_by_key(|e| e.file_name());
                        for e in entries {
                            let p = e.path();
                            if p.is_dir() { walk(&p, acc); } else if p.is_file() { acc.push(p); }
                        }
                    }
                }
                let mut extracted = Vec::new();
                walk(&out_dir, &mut extracted);
                self.emit_log(job_id, batch_id, "STAGE_4_UNPACK", "INFO", Some(archive_name), format!("Extracted {} file(s) from EnCase forensic image.", extracted.len()));
                for fp in extracted {
                    let rel = fp.strip_prefix(&out_dir).unwrap_or(&fp).to_string_lossy().replace('\\', "/");
                    let entry_name = format!("{archive_name}::{rel}");
                    if let Some(buf) = self.read_extracted_within_budget(&fp, batch_id, opts, &entry_name, counters)? {
                        if !buf.is_empty() {
                            counters.total_items += 1;
                            self.process_item_recursive(job_id, batch_id, opts, None, None, &entry_name, &buf, depth + 1, counters)?;
                        }
                    }
                }
            }
            Ok(o) => {
                let stderr = String::from_utf8_lossy(&o.stderr).trim().to_string();
                counters.quarantined += 1;
                self.record_exception(batch_id, &opts.ticket_id, &opts.matter_code, archive_name, "CORRUPT_ARCHIVE", &format!("EnCase extraction failed: {stderr}"), "EnCaseError")?;
            }
            Err(e) => {
                counters.quarantined += 1;
                self.record_exception(batch_id, &opts.ticket_id, &opts.matter_code, archive_name, "UNSUPPORTED_FORMAT", &format!("tsk_recover binary unavailable: {e}"), "EnCaseMissing")?;
            }
        }
        let _ = std::fs::remove_dir_all(&tmp_dir);
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn unpack_7z(
        &self,
        job_id: &str,
        batch_id: &str,
        opts: &IngestionOptions,
        archive_name: &str,
        bytes: &[u8],
        depth: usize,
        counters: &mut BatchCounters,
    ) -> Result<()> {
        let tmp_dir = std::env::temp_dir().join(format!("tracer_7z_{}", Uuid::new_v4()));
        let out_dir = tmp_dir.join("out");
        let _ = std::fs::create_dir_all(&out_dir);
        let safe_name = std::path::Path::new(archive_name)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("archive.bin");
        let in_path = tmp_dir.join(safe_name);
        if let Err(e) = std::fs::write(&in_path, bytes) {
            let _ = std::fs::remove_dir_all(&tmp_dir);
            counters.quarantined += 1;
            self.record_exception(batch_id, &opts.ticket_id, &opts.matter_code, archive_name, "CORRUPT_ARCHIVE", &format!("Failed to stage archive: {e}"), "StageError")?;
            return Ok(());
        }
        self.emit_log(job_id, batch_id, "STAGE_4_UNPACK", "INFO", Some(archive_name), "Unpacking container via 7z universal extractor...");
        let cmd_res = std::process::Command::new("7z")
            .arg("x")
            .arg("-y")
            .arg("-p")
            .arg(format!("-o{}", out_dir.display()))
            .arg(&in_path)
            .output();
        match cmd_res {
            Ok(o) if o.status.success() => {
                fn walk(dir: &std::path::Path, acc: &mut Vec<std::path::PathBuf>) {
                    if let Ok(rd) = std::fs::read_dir(dir) {
                        let mut entries: Vec<_> = rd.flatten().collect();
                        entries.sort_by_key(|e| e.file_name());
                        for e in entries {
                            let p = e.path();
                            if p.is_dir() { walk(&p, acc); } else if p.is_file() { acc.push(p); }
                        }
                    }
                }
                let mut extracted = Vec::new();
                walk(&out_dir, &mut extracted);
                for fp in extracted {
                    let rel = fp.strip_prefix(&out_dir).unwrap_or(&fp).to_string_lossy().replace('\\', "/");
                    let entry_name = format!("{archive_name}::{rel}");
                    if let Some(buf) = self.read_extracted_within_budget(&fp, batch_id, opts, &entry_name, counters)? {
                        if !buf.is_empty() {
                            counters.total_items += 1;
                            self.process_item_recursive(job_id, batch_id, opts, None, None, &entry_name, &buf, depth + 1, counters)?;
                        }
                    }
                }
            }
            Ok(o) => {
                let stderr = String::from_utf8_lossy(&o.stderr).trim().to_string();
                counters.quarantined += 1;
                self.record_exception(batch_id, &opts.ticket_id, &opts.matter_code, archive_name, "CORRUPT_ARCHIVE", &format!("7z extraction failed: {stderr}"), "SevenZipError")?;
            }
            Err(e) => {
                counters.quarantined += 1;
                self.record_exception(batch_id, &opts.ticket_id, &opts.matter_code, archive_name, "UNSUPPORTED_FORMAT", &format!("7z binary unavailable: {e}"), "SevenZipMissing")?;
            }
        }
        let _ = std::fs::remove_dir_all(&tmp_dir);
        Ok(())
    }

    /// Read a file an external extractor wrote, charging it to the batch expansion budget.
    /// Over-budget files are quarantined (never silently dropped); unreadable files are skipped.
    fn read_extracted_within_budget(
        &self,
        path: &std::path::Path,
        batch_id: &str,
        opts: &IngestionOptions,
        entry_name: &str,
        counters: &mut BatchCounters,
    ) -> Result<Option<Vec<u8>>> {
        let Ok(file) = std::fs::File::open(path) else {
            return Ok(None);
        };
        match read_member_within_budget(file, counters) {
            Ok(Some(buf)) => Ok(Some(buf)),
            Ok(None) => {
                counters.quarantined += 1;
                self.record_exception(
                    batch_id,
                    &opts.ticket_id,
                    &opts.matter_code,
                    entry_name,
                    "ARCHIVE_TOO_LARGE",
                    "Container expands beyond the batch size limit (TRACER_MAX_EXPANDED_BYTES).",
                    "ExpansionLimit",
                )?;
                Ok(None)
            }
            Err(_) => Ok(None),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn unpack_msg(
        &self,
        job_id: &str,
        batch_id: &str,
        opts: &IngestionOptions,
        archive_name: &str,
        bytes: &[u8],
        depth: usize,
        counters: &mut BatchCounters,
    ) -> Result<()> {
        let tmp_dir = std::env::temp_dir().join(format!("tracer_msg_{}", Uuid::new_v4()));
        let _ = std::fs::create_dir_all(&tmp_dir);
        let in_path = tmp_dir.join("input.msg");
        let out_path = tmp_dir.join("output.eml");
        if std::fs::write(&in_path, bytes).is_err() {
            let _ = std::fs::remove_dir_all(&tmp_dir);
            return Ok(());
        }
        let cmd_res = std::process::Command::new("msgconvert")
            .arg("--outfile")
            .arg(&out_path)
            .arg(&in_path)
            .output();
        match cmd_res {
            Ok(o) if o.status.success() => {
                if let Ok(eml_bytes) = std::fs::read(&out_path) {
                    if !eml_bytes.is_empty() {
                        let eml_name = format!("{archive_name}.eml");
                        self.process_item_recursive(job_id, batch_id, opts, None, None, &eml_name, &eml_bytes, depth + 1, counters)?;
                    }
                }
            }
            Ok(o) => {
                let stderr = String::from_utf8_lossy(&o.stderr).trim().to_string();
                counters.quarantined += 1;
                self.record_exception(batch_id, &opts.ticket_id, &opts.matter_code, archive_name, "CORRUPT_ARCHIVE", &format!("msgconvert failed: {stderr}"), "MsgConvertError")?;
            }
            Err(e) => {
                counters.quarantined += 1;
                self.record_exception(batch_id, &opts.ticket_id, &opts.matter_code, archive_name, "UNSUPPORTED_FORMAT", &format!("msgconvert unavailable: {e}"), "MsgConvertMissing")?;
            }
        }
        let _ = std::fs::remove_dir_all(&tmp_dir);
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn unpack_mbox(
        &self,
        job_id: &str,
        batch_id: &str,
        opts: &IngestionOptions,
        archive_name: &str,
        bytes: &[u8],
        depth: usize,
        counters: &mut BatchCounters,
    ) -> Result<()> {
        let text = String::from_utf8_lossy(bytes);
        let mut msg_idx = 0usize;
        for chunk in text.split("\nFrom ") {
            let trimmed = chunk.trim();
            if trimmed.is_empty() {
                continue;
            }
            // Strip the mbox envelope line so RFC822 headers start cleanly
            let body = if let Some(pos) = trimmed.find('\n') {
                if trimmed.starts_with("From ") || msg_idx > 0 {
                    &trimmed[pos + 1..]
                } else {
                    trimmed
                }
            } else {
                trimmed
            };
            if body.trim().is_empty() {
                continue;
            }
            msg_idx += 1;
            counters.total_items += 1;
            let entry_name = format!("{archive_name}::message_{msg_idx:05}.eml");
            self.process_item_recursive(job_id, batch_id, opts, None, None, &entry_name, body.as_bytes(), depth + 1, counters)?;
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn record_exception(
        &self,
        batch_id: &str,
        ticket_id: &str,
        matter_code: &str,
        source_name: &str,
        error_code: &str,
        detail: &str,
        stack_trace: &str,
    ) -> Result<()> {
        let exception_id = format!("EXC-{}", &Uuid::new_v4().to_string()[..8].to_uppercase());
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        conn.execute(
            r#"INSERT INTO quarantine_exceptions
               (exception_id, batch_id, ticket_id, matter_code, source_name, error_code, detail, stack_trace, remediation_status, retry_count, created_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'QUARANTINED', 0, ?9)"#,
            params![
                exception_id,
                batch_id,
                ticket_id,
                matter_code,
                source_name,
                error_code,
                detail,
                stack_trace,
                Utc::now().to_rfc3339()
            ],
        )?;
        Ok(())
    }

    pub fn retry_exception(
        &self,
        exception_id: &str,
        password: Option<&str>,
    ) -> Result<ExceptionRecord> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let note = match password {
            Some(p) if !p.is_empty() => "Retry queued with supplied decryption password",
            _ => "Retry queued without password",
        };
        let changed = conn.execute(
            "UPDATE quarantine_exceptions SET retry_count = retry_count + 1, remediation_status = 'RETRY_QUEUED', detail = detail || ' | ' || ?1 WHERE exception_id = ?2",
            params![note, exception_id],
        )?;
        if changed == 0 {
            return Err(anyhow!("Exception '{exception_id}' not found"));
        }
        conn.query_row(
            r#"SELECT exception_id, batch_id, ticket_id, matter_code, source_name, error_code,
                      detail, stack_trace, remediation_status, retry_count, created_at
               FROM quarantine_exceptions WHERE exception_id = ?1"#,
            params![exception_id],
            |r| {
                Ok(ExceptionRecord {
                    exception_id: r.get(0)?,
                    batch_id: r.get(1)?,
                    ticket_id: r.get(2)?,
                    matter_code: r.get(3)?,
                    source_name: r.get(4)?,
                    error_code: r.get(5)?,
                    detail: r.get(6)?,
                    stack_trace: r.get(7)?,
                    remediation_status: r.get(8)?,
                    retry_count: r.get(9)?,
                    created_at: r.get(10)?,
                })
            },
        )
        .map_err(Into::into)
    }

    pub fn search_documents(&self, query: &SearchQuery) -> Result<Vec<DocumentRecord>> {
        let limit = query.limit.unwrap_or(500).min(50_000);
        let matter_filter = query.matter_code.as_deref().unwrap_or("").trim();
        let mut candidate_ids: Option<HashSet<String>> = None;
        let mut plain_substring_q: Option<String> = None;

        // Keep system labels out of the evidence text and normal keyword searches.
        let term = query.q.as_deref().map(str::trim).filter(|s| !s.is_empty());
        let processing = term.and_then(|s| s.strip_prefix("processing:"))
            .map(|s| s.trim().trim_matches('"'));
        if let Some(q) = term.filter(|_| processing.is_none()) {
            let upper = q.to_uppercase();
            let has_bool_ops = upper.contains(" AND ")
                || upper.contains(" OR ")
                || upper.contains(" NOT ")
                || q.starts_with('-')
                || q.starts_with('+')
                || q.contains('"')
                || q.contains(':')
                || q.contains('(')
                || q.contains(')');
            if !has_bool_ops {
                plain_substring_q = Some(q.trim_end_matches('*').to_lowercase());
            }

            let reader = self
                .index
                .reader_builder()
                .reload_policy(ReloadPolicy::Manual)
                .try_into()?;
            reader.reload()?;
            let searcher = reader.searcher();
            let parser = QueryParser::for_index(
                &self.index,
                vec![
                    self.fields.filename,
                    self.fields.subject,
                    self.fields.custodian,
                    self.fields.body,
                ],
            );
            if let Ok(parsed_q) = parser.parse_query(q) {
                // Restrict to the matter inside the query and collect every hit. Filtering after a
                // top-N cut let other matters' hits crowd out this matter's real matches.
                let scoped_q: Box<dyn tantivy::query::Query> = if matter_filter.is_empty() {
                    parsed_q
                } else {
                    Box::new(tantivy::query::BooleanQuery::new(vec![
                        (tantivy::query::Occur::Must, parsed_q),
                        (
                            tantivy::query::Occur::Must,
                            Box::new(tantivy::query::TermQuery::new(
                                Term::from_field_text(self.fields.matter_code, matter_filter),
                                tantivy::schema::IndexRecordOption::Basic,
                            )),
                        ),
                    ]))
                };
                let hits = searcher.search(&scoped_q, &tantivy::collector::DocSetCollector)?;
                let mut ids = HashSet::with_capacity(hits.len());
                for addr in hits {
                    let retrieved: TantivyDocument = searcher.doc(addr)?;
                    if let Some(val) = retrieved.get_first(self.fields.doc_id) {
                        if let Some(s) = val.as_str() {
                            ids.insert(s.to_string());
                        }
                    }
                }
                candidate_ids = Some(ids);
            } else {
                // Malformed Lucene syntax: never silently return all docs; fall back to literal substring match
                candidate_ids = Some(HashSet::new());
                plain_substring_q = Some(q.to_lowercase());
            }
        }

        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let sql = if query.published_only == Some(true) {
            r#"SELECT d.doc_id, d.control_number, d.matter_code, d.batch_id, d.ticket_id, d.family_id, d.parent_doc_id,
                      d.md5, d.sha256, d.filename, d.file_ext, d.magic_file_type, d.mime_type, d.custodian, d.author,
                      d.subject, d.sent_date, d.review_status, d.privilege_tag, d.responsiveness, d.ocr_status,
                      d.byte_size, substr(d.text_body, 1, 400), d.ingested_at,
                      COALESCE(d.unique_id, 0), COALESCE(d.published_to_review, 0),
                      COALESCE(d.production_tag, ''), COALESCE(d.issue_tags, ''), COALESCE(d.reviewer_notes, ''),
                      (SELECT pi.bates_number FROM production_items pi WHERE pi.doc_id = d.doc_id ORDER BY pi.item_id DESC LIMIT 1),
                      (SELECT ps.prod_name FROM production_items pi JOIN production_sets ps ON ps.prod_id = pi.prod_id WHERE pi.doc_id = d.doc_id ORDER BY pi.item_id DESC LIMIT 1),
                      (SELECT ps.confidentiality_stamp FROM production_items pi JOIN production_sets ps ON ps.prod_id = pi.prod_id WHERE pi.doc_id = d.doc_id ORDER BY pi.item_id DESC LIMIT 1),
                      octet_length(d.text_body), d.extraction_issue, d.index_pending
               FROM documents d
               WHERE d.published_to_review = 1 AND (?1 = '' OR d.matter_code = ?1)
               ORDER BY d.ingested_at DESC"#
        } else {
            r#"SELECT d.doc_id, d.control_number, d.matter_code, d.batch_id, d.ticket_id, d.family_id, d.parent_doc_id,
                      d.md5, d.sha256, d.filename, d.file_ext, d.magic_file_type, d.mime_type, d.custodian, d.author,
                      d.subject, d.sent_date, d.review_status, d.privilege_tag, d.responsiveness, d.ocr_status,
                      d.byte_size, substr(d.text_body, 1, 400), d.ingested_at,
                      COALESCE(d.unique_id, 0), COALESCE(d.published_to_review, 0),
                      COALESCE(d.production_tag, ''), COALESCE(d.issue_tags, ''), COALESCE(d.reviewer_notes, ''),
                      (SELECT pi.bates_number FROM production_items pi WHERE pi.doc_id = d.doc_id ORDER BY pi.item_id DESC LIMIT 1),
                      (SELECT ps.prod_name FROM production_items pi JOIN production_sets ps ON ps.prod_id = pi.prod_id WHERE pi.doc_id = d.doc_id ORDER BY pi.item_id DESC LIMIT 1),
                      (SELECT ps.confidentiality_stamp FROM production_items pi JOIN production_sets ps ON ps.prod_id = pi.prod_id WHERE pi.doc_id = d.doc_id ORDER BY pi.item_id DESC LIMIT 1),
                      octet_length(d.text_body), d.extraction_issue, d.index_pending
               FROM documents d
               WHERE (?1 = '' OR d.matter_code = ?1)
               ORDER BY d.ingested_at DESC"#
        };
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map(params![matter_filter], map_document_row)?;
        let mut docs = Vec::new();
        for row in rows {
            let doc = row?;
            if let Some(ref ids) = candidate_ids {
                let tantivy_hit = ids.contains(&doc.doc_id);
                let metadata_hit = plain_substring_q
                    .as_ref()
                    .map(|sub| {
                        !sub.is_empty()
                            && (doc.control_number.to_lowercase().contains(sub)
                                || doc.filename.to_lowercase().contains(sub)
                                || doc.subject.to_lowercase().contains(sub)
                                || doc.custodian.to_lowercase().contains(sub)
                                || doc.author.to_lowercase().contains(sub)
                                || doc.doc_id.to_lowercase().contains(sub)
                                || doc.issue_tags.to_lowercase().contains(sub)
                                || doc.unique_id.to_string() == *sub
                                || doc
                                    .beg_bates
                                    .as_deref()
                                    .map(|b| b.to_lowercase().contains(sub))
                                    .unwrap_or(false))
                    })
                    .unwrap_or(false);
                if !tantivy_hit && !metadata_hit {
                    continue;
                }
            }
            if let Some(ref c) = query.custodian {
                if !c.is_empty() && doc.custodian != *c {
                    continue;
                }
            }
            if let Some(ref ext) = query.file_ext {
                if !ext.is_empty() && doc.file_ext != *ext {
                    continue;
                }
            }
            if let Some(ref rs) = query.review_status {
                if !rs.is_empty() && doc.review_status != *rs {
                    continue;
                }
            }
            if let Some(ref pt) = query.privilege_tag {
                if !pt.is_empty() && doc.privilege_tag != *pt {
                    continue;
                }
            }
            if [processing, query.processing_tag.as_deref()].into_iter().flatten()
                .any(|label| !doc.processing_tags.iter().any(|tag| tag.eq_ignore_ascii_case(label)))
            {
                continue;
            }
            docs.push(doc);
            if docs.len() >= limit {
                break;
            }
        }
        Ok(docs)
    }

    pub fn get_document(&self, doc_id: &str) -> Result<Option<(DocumentRecord, String)>> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        conn.query_row(
            r#"SELECT d.doc_id, d.control_number, d.matter_code, d.batch_id, d.ticket_id, d.family_id, d.parent_doc_id,
                      d.md5, d.sha256, d.filename, d.file_ext, d.magic_file_type, d.mime_type, d.custodian, d.author,
                      d.subject, d.sent_date, d.review_status, d.privilege_tag, d.responsiveness, d.ocr_status,
                      d.byte_size, d.text_body, d.ingested_at,
                      COALESCE(d.unique_id, 0), COALESCE(d.published_to_review, 0),
                      COALESCE(d.production_tag, ''), COALESCE(d.issue_tags, ''), COALESCE(d.reviewer_notes, ''),
                      (SELECT pi.bates_number FROM production_items pi WHERE pi.doc_id = d.doc_id ORDER BY pi.item_id DESC LIMIT 1),
                      (SELECT ps.prod_name FROM production_items pi JOIN production_sets ps ON ps.prod_id = pi.prod_id WHERE pi.doc_id = d.doc_id ORDER BY pi.item_id DESC LIMIT 1),
                      (SELECT ps.confidentiality_stamp FROM production_items pi JOIN production_sets ps ON ps.prod_id = pi.prod_id WHERE pi.doc_id = d.doc_id ORDER BY pi.item_id DESC LIMIT 1),
                      octet_length(d.text_body), d.extraction_issue, d.index_pending
               FROM documents d WHERE d.doc_id = ?1"#,
            params![doc_id],
            |row| {
                let full_text: String = row.get(22)?;
                let rec = map_document_row(row)?;
                Ok((rec, full_text))
            },
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn get_family_tree(&self, doc_id: &str) -> Result<Vec<FamilyNode>> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let family_id: Option<String> = conn
            .query_row(
                "SELECT family_id FROM documents WHERE doc_id = ?1",
                params![doc_id],
                |r| r.get(0),
            )
            .optional()?;
        let Some(fam) = family_id else {
            return Ok(Vec::new());
        };
        let mut stmt = conn.prepare(
            r#"SELECT doc_id, control_number, parent_doc_id, filename, subject, magic_file_type, byte_size
               FROM documents WHERE family_id = ?1 ORDER BY parent_doc_id IS NOT NULL ASC, control_number ASC"#,
        )?;
        let rows = stmt.query_map(params![fam], |r| {
            Ok(FamilyNode {
                doc_id: r.get(0)?,
                control_number: r.get(1)?,
                parent_doc_id: r.get(2)?,
                filename: r.get(3)?,
                subject: r.get(4)?,
                magic_file_type: r.get(5)?,
                byte_size: r.get(6)?,
            })
        })?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(Into::into)
    }

    /// Documents in scope for ECA: the matter, narrowed to one job when `batch_id` is set.
    fn eca_scope_docs(&self, matter_code: Option<&str>, batch_id: Option<&str>) -> Result<Vec<DocumentRecord>> {
        let batch_id = batch_id.filter(|b| !b.is_empty());
        let mut docs = self.search_documents(&SearchQuery {
            q: None,
            matter_code: matter_code.map(|s| s.to_string()),
            custodian: None,
            file_ext: None,
            review_status: None,
            privilege_tag: None,
            published_only: None,
            processing_tag: None,
            limit: Some(50_000),
        })?;
        if let Some(b) = batch_id {
            docs.retain(|d| d.batch_id == b);
        }
        Ok(docs)
    }

    /// Reduction funnel, Review basket and chart data for the ECA panel.
    pub fn eca_summary(&self, matter_code: Option<&str>, filter: &EcaFilter) -> Result<EcaSummary> {
        let (date_from, date_to) = eca_filter_dates(filter)?;
        let batch_id = filter.batch_id.as_deref().filter(|b| !b.is_empty());
        let all_docs = self.eca_scope_docs(matter_code, batch_id)?;
        let batches = self.list_batches(matter_code)?;
        let exceptions = self.list_exceptions(matter_code)?;

        let mut jobs: Vec<EcaJob> = batches
            .iter()
            .filter(|b| matter_code.map(|m| m.is_empty() || b.matter_code == m).unwrap_or(true))
            .map(|b| EcaJob {
                batch_id: b.batch_id.clone(),
                status: b.status.clone(),
                started_at: b.started_at.clone(),
                documents: self_count_batch(&all_docs, &b.batch_id, batch_id),
                published_to_review: b.published_to_review,
                published_by: b.published_by.clone(),
                published_at: b.published_at.clone(),
            })
            .collect();
        jobs.sort_by(|a, b| b.started_at.cmp(&a.started_at));
        // Job picker counts should not shrink when one job is selected.
        if batch_id.is_some() {
            let every = self.eca_scope_docs(matter_code, None)?;
            for j in jobs.iter_mut() {
                j.documents = every.iter().filter(|d| d.batch_id == j.batch_id).count();
            }
        }

        let mut total_bytes = 0i64;
        let mut by_custodian = HashMap::new();
        let mut by_magic_type = HashMap::new();
        let mut by_review_status = HashMap::new();
        let mut by_privilege = HashMap::new();
        let mut in_review_documents = 0usize;
        for d in &all_docs {
            total_bytes += d.byte_size;
            if d.published_to_review {
                in_review_documents += 1;
            }
            *by_custodian.entry(d.custodian.clone()).or_insert(0) += 1;
            *by_magic_type.entry(d.magic_file_type.clone()).or_insert(0) += 1;
            *by_review_status.entry(d.review_status.clone()).or_insert(0) += 1;
            *by_privilege.entry(d.privilege_tag.clone()).or_insert(0) += 1;
        }

        let filtered_batches: Vec<_> = batches
            .into_iter()
            .filter(|b| matter_code.map(|m| m.is_empty() || b.matter_code == m).unwrap_or(true))
            .filter(|b| batch_id.map(|id| b.batch_id == id).unwrap_or(true))
            .collect();
        let total_deduplicated: u64 = filtered_batches.iter().map(|b| b.documents_deduplicated).sum();
        let total_denisted: u64 = filtered_batches.iter().map(|b| b.documents_denisted).sum();
        let total_ocr_queued = filtered_batches.iter().map(|b| b.ocr_queued).sum();
        let total_exceptions = exceptions
            .into_iter()
            .filter(|e| matter_code.map(|m| m.is_empty() || e.matter_code == m).unwrap_or(true))
            .filter(|e| batch_id.map(|id| e.batch_id == id).unwrap_or(true))
            .count();

        // ---- funnel: received -> readable -> waiting -> dates -> people -> file types ----
        let sum_bytes = |v: &[&DocumentRecord]| v.iter().map(|d| d.byte_size).sum::<i64>();
        let waiting: Vec<&DocumentRecord> = all_docs.iter().filter(|d| !d.published_to_review).collect();
        let after_dates: Vec<&DocumentRecord> = waiting
            .iter()
            .copied()
            .filter(|d| eca_date_ok(d, date_from, date_to))
            .collect();
        let after_people: Vec<&DocumentRecord> = after_dates
            .iter()
            .copied()
            .filter(|d| filter.custodians.is_empty() || filter.custodians.contains(&d.custodian))
            .collect();
        let basket_docs: Vec<&DocumentRecord> = after_people
            .iter()
            .copied()
            .filter(|d| filter.file_types.is_empty() || filter.file_types.contains(&d.magic_file_type))
            .collect();

        let received = all_docs.len() as u64 + total_deduplicated + total_denisted + total_exceptions as u64;
        let all_refs: Vec<&DocumentRecord> = all_docs.iter().collect();
        let step = |key: &str, label: &str, docs: &[&DocumentRecord], active: bool| EcaFunnelStep {
            key: key.into(),
            label: label.into(),
            documents: docs.len(),
            bytes: sum_bytes(docs),
            active,
        };
        let funnel = vec![
            EcaFunnelStep {
                key: "received".into(),
                label: "Received".into(),
                documents: received as usize,
                // Bytes of removed files are not kept; show only what is stored.
                bytes: total_bytes,
                active: true,
            },
            step("readable", "Kept after removing duplicates and system files", &all_refs, true),
            step("waiting", "Not yet sent to Review", &waiting, in_review_documents > 0),
            step("dates", "Within your date range", &after_dates, date_from.is_some() || date_to.is_some()),
            step("people", "From the people you picked", &after_people, !filter.custodians.is_empty()),
            step("types", "Of the file types you picked", &basket_docs, !filter.file_types.is_empty()),
        ];

        let basket = EcaBasket {
            documents: basket_docs.len(),
            bytes: sum_bytes(&basket_docs),
            possibly_privileged: basket_docs.iter().filter(|d| d.privilege_tag != "None").count(),
            undated: basket_docs.iter().filter(|d| eca_doc_day(d).is_none()).count(),
            ocr_pending: basket_docs
                .iter()
                .filter(|d| !matches!(d.ocr_status.as_str(), "NOT_REQUIRED" | "COMPLETE" | "COMPLETED" | "DONE"))
                .count(),
        };

        // ---- facets and timeline over everything still waiting ----
        let facet = |name_of: &dyn Fn(&DocumentRecord) -> String| {
            let mut m: HashMap<String, usize> = HashMap::new();
            for d in &waiting {
                *m.entry(name_of(d)).or_insert(0) += 1;
            }
            let mut v: Vec<EcaFacet> = m.into_iter().map(|(name, documents)| EcaFacet { name, documents }).collect();
            v.sort_by(|a, b| b.documents.cmp(&a.documents).then(a.name.cmp(&b.name)));
            v
        };
        let custodian_facets = facet(&|d| d.custodian.clone());
        let type_facets = facet(&|d| d.magic_file_type.clone());

        let basket_ids: HashSet<&str> = basket_docs.iter().map(|d| d.doc_id.as_str()).collect();
        let mut months: std::collections::BTreeMap<String, (usize, usize)> = std::collections::BTreeMap::new();
        let mut undated_waiting = 0usize;
        let (mut date_min, mut date_max): (Option<chrono::NaiveDate>, Option<chrono::NaiveDate>) = (None, None);
        for d in &waiting {
            match eca_doc_day(d) {
                Some(day) => {
                    let e = months.entry(day.format("%Y-%m").to_string()).or_insert((0, 0));
                    e.0 += 1;
                    if basket_ids.contains(d.doc_id.as_str()) {
                        e.1 += 1;
                    }
                    date_min = Some(date_min.map_or(day, |m| m.min(day)));
                    date_max = Some(date_max.map_or(day, |m| m.max(day)));
                }
                None => undated_waiting += 1,
            }
        }
        let by_month = months
            .into_iter()
            .map(|(month, (waiting, selected))| EcaMonth { month, waiting, selected })
            .collect();

        let promotions = self.list_eca_promotions(matter_code, 20)?;

        Ok(EcaSummary {
            matter_code: matter_code.map(|s| s.to_string()),
            total_documents: all_docs.len(),
            total_bytes,
            total_deduplicated,
            total_denisted,
            total_ocr_queued,
            total_exceptions,
            by_custodian,
            by_magic_type,
            by_review_status,
            by_privilege,
            batch_id: batch_id.map(|s| s.to_string()),
            held_documents: all_docs.len() - in_review_documents,
            in_review_documents,
            jobs,
            filter: filter.clone(),
            funnel,
            basket,
            custodian_facets,
            type_facets,
            by_month,
            date_min: date_min.map(|d| d.to_string()),
            date_max: date_max.map(|d| d.to_string()),
            undated_waiting,
            duplicates_removed: total_deduplicated,
            system_files_removed: total_denisted,
            promotions,
        })
    }

    fn list_eca_promotions(&self, matter_code: Option<&str>, limit: usize) -> Result<Vec<EcaPromotion>> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let mc = matter_code.unwrap_or("");
        let mut stmt = conn.prepare(
            r#"SELECT promotion_id, matter_code, batch_id, filter_json, documents, bytes, promoted_by, promoted_at
               FROM eca_promotions WHERE (?1 = '' OR matter_code = ?1)
               ORDER BY promoted_at DESC LIMIT ?2"#,
        )?;
        let rows = stmt.query_map(params![mc, limit as i64], |r| {
            let filter_json: String = r.get(3)?;
            Ok(EcaPromotion {
                promotion_id: r.get(0)?,
                matter_code: r.get(1)?,
                batch_id: r.get(2)?,
                filter: serde_json::from_str(&filter_json).unwrap_or_default(),
                documents: r.get::<_, i64>(4)? as usize,
                bytes: r.get(5)?,
                promoted_by: r.get(6)?,
                promoted_at: r.get(7)?,
            })
        })?;
        rows.collect::<std::result::Result<Vec<_>, _>>().map_err(Into::into)
    }

    /// Send the documents that match `filter` (and are still waiting) to Review, and log it.
    pub fn eca_promote(&self, matter_code: &str, filter: &EcaFilter, operator_email: &str) -> Result<EcaPromotion> {
        if matter_code.trim().is_empty() {
            return Err(anyhow!("A matter is required to send documents to Review."));
        }
        let (date_from, date_to) = eca_filter_dates(filter)?;
        let batch_id = filter.batch_id.as_deref().filter(|b| !b.is_empty());
        let docs = self.eca_scope_docs(Some(matter_code), batch_id)?;
        let chosen: Vec<&DocumentRecord> = docs
            .iter()
            .filter(|d| !d.published_to_review)
            .filter(|d| eca_date_ok(d, date_from, date_to))
            .filter(|d| filter.custodians.is_empty() || filter.custodians.contains(&d.custodian))
            .filter(|d| filter.file_types.is_empty() || filter.file_types.contains(&d.magic_file_type))
            .collect();
        if chosen.is_empty() {
            return Err(anyhow!("No waiting documents match the current selection."));
        }
        let bytes: i64 = chosen.iter().map(|d| d.byte_size).sum();
        let promotion = EcaPromotion {
            promotion_id: format!("PROMO-{}", &Uuid::new_v4().simple().to_string()[..8].to_uppercase()),
            matter_code: matter_code.to_string(),
            batch_id: batch_id.map(|s| s.to_string()),
            documents: chosen.len(),
            bytes,
            promoted_by: operator_email.to_string(),
            promoted_at: Utc::now().to_rfc3339(),
            filter: filter.clone(),
        };
        let touched_batches: HashSet<&str> = chosen.iter().map(|d| d.batch_id.as_str()).collect();

        let mut conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let tx = conn.transaction()?;
        {
            let mut up = tx.prepare("UPDATE documents SET published_to_review = 1 WHERE doc_id = ?1 AND published_to_review = 0")?;
            for d in &chosen {
                up.execute(params![d.doc_id])?;
            }
        }
        // A job counts as published once nothing in it is still waiting.
        for b in touched_batches {
            let left: i64 = tx.query_row(
                "SELECT COUNT(*) FROM documents WHERE batch_id = ?1 AND published_to_review = 0",
                params![b],
                |r| r.get(0),
            )?;
            if left == 0 {
                tx.execute(
                    "UPDATE ingestion_batches SET published_to_review = 1, published_by = ?1, published_at = ?2 WHERE batch_id = ?3",
                    params![operator_email, promotion.promoted_at, b],
                )?;
            }
        }
        tx.execute(
            r#"INSERT INTO eca_promotions
               (promotion_id, matter_code, batch_id, filter_json, documents, bytes, promoted_by, promoted_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)"#,
            params![
                promotion.promotion_id,
                promotion.matter_code,
                promotion.batch_id,
                serde_json::to_string(filter)?,
                promotion.documents as i64,
                promotion.bytes,
                promotion.promoted_by,
                promotion.promoted_at
            ],
        )?;
        tx.commit()?;
        Ok(promotion)
    }

    /// Generate a Concordance `.dat` load file (standard thorn `þ` / DC4 `` delimiters).
    pub fn export_concordance_dat(&self, matter_code: Option<&str>) -> Result<String> {
        let docs = self.search_documents(&SearchQuery {
            q: None,
            matter_code: matter_code.map(|s| s.to_string()),
            custodian: None,
            file_ext: None,
            review_status: None,
            privilege_tag: None,
            published_only: None,
            processing_tag: None,
            limit: Some(50_000),
        })?;
        let q = '\u{00FE}'; // thorn
        let sep = '\u{0014}'; // DC4
        let cols = [
            "BEGDOC",
            "ENDDOC",
            "BEGATTACH",
            "FAMILY_ID",
            "CUSTODIAN",
            "AUTHOR",
            "SUBJECT",
            "SENT_DATE",
            "FILENAME",
            "MAGIC_TYPE",
            "MD5",
            "SHA256",
            "REVIEW_STATUS",
            "PRIVILEGE",
            "RESPONSIVENESS",
            "PROCESSING_TAGS",
        ];
        let mut out = String::new();
        out.push_str(
            &cols
                .iter()
                .map(|c| format!("{q}{c}{q}"))
                .collect::<Vec<_>>()
                .join(&sep.to_string()),
        );
        out.push('\n');
        for d in docs {
            let beg = if d.control_number.is_empty() {
                &d.doc_id
            } else {
                &d.control_number
            };
            let attach = d.parent_doc_id.as_deref().unwrap_or(beg);
            let vals = [
                beg,
                beg,
                attach,
                &d.family_id,
                &d.custodian,
                &d.author,
                &d.subject,
                &d.sent_date,
                &d.filename,
                &d.magic_file_type,
                &d.md5,
                &d.sha256,
                &d.review_status,
                &d.privilege_tag,
                &d.responsiveness,
                &d.processing_tags.join("; "),
            ];
            out.push_str(
                &vals
                    .iter()
                    .map(|v| format!("{q}{}{q}", v.replace(['\r', '\n'], " ")))
                    .collect::<Vec<_>>()
                    .join(&sep.to_string()),
            );
            out.push('\n');
        }
        Ok(out)
    }

    pub fn smart_filters(&self, matter_code: Option<&str>) -> Result<SmartFilters> {
        let docs = self.search_documents(&SearchQuery {
            q: None,
            matter_code: matter_code.map(|s| s.to_string()),
            custodian: None,
            file_ext: None,
            review_status: None,
            privilege_tag: None,
            published_only: None,
            processing_tag: None,
            limit: Some(50_000),
        })?;

        let mut matters = HashMap::new();
        let mut custodians = HashMap::new();
        let mut file_types = HashMap::new();
        let mut review_statuses = HashMap::new();
        let mut privilege_tags = HashMap::new();

        for d in &docs {
            *matters.entry(d.matter_code.clone()).or_insert(0) += 1;
            *custodians.entry(d.custodian.clone()).or_insert(0) += 1;
            *file_types.entry(d.file_ext.clone()).or_insert(0) += 1;
            *review_statuses.entry(d.review_status.clone()).or_insert(0) += 1;
            *privilege_tags.entry(d.privilege_tag.clone()).or_insert(0) += 1;
        }

        Ok(SmartFilters {
            total_documents: docs.len(),
            matters,
            custodians,
            file_types,
            review_statuses,
            privilege_tags,
        })
    }

    pub fn list_batches(&self, matter_code: Option<&str>) -> Result<Vec<IngestionBatch>> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let mut stmt = conn.prepare(
            r#"SELECT batch_id, ticket_id, matter_code, operator_email, status, denist_enabled,
                      dedupe_scope, control_prefix, total_items, documents_processed,
                      documents_deduplicated, documents_denisted, ocr_queued, exceptions_quarantined,
                      files_per_sec, started_at, completed_at,
                      COALESCE(published_to_review, 0), published_by, published_at
               FROM ingestion_batches ORDER BY started_at DESC"#,
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(IngestionBatch {
                batch_id: r.get(0)?,
                ticket_id: r.get(1)?,
                matter_code: r.get(2)?,
                operator_email: r.get(3)?,
                status: r.get(4)?,
                denist_enabled: r.get::<_, i64>(5)? != 0,
                dedupe_scope: r.get(6)?,
                control_prefix: r.get(7)?,
                total_items: r.get::<_, i64>(8)? as u64,
                documents_processed: r.get::<_, i64>(9)? as u64,
                documents_deduplicated: r.get::<_, i64>(10)? as u64,
                documents_denisted: r.get::<_, i64>(11)? as u64,
                ocr_queued: r.get::<_, i64>(12)? as u64,
                exceptions_quarantined: r.get::<_, i64>(13)? as u64,
                files_per_sec: r.get(14)?,
                started_at: r.get(15)?,
                completed_at: r.get(16)?,
                published_to_review: r.get::<_, i64>(17)? != 0,
                published_by: r.get(18)?,
                published_at: r.get(19)?,
            })
        })?;
        let all = rows.collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(match matter_code.filter(|m| !m.is_empty()) {
            Some(m) => all.into_iter().filter(|b| b.matter_code == m).collect(),
            None => all,
        })
    }

    pub fn publish_batch_to_review(&self, batch_id: &str, operator_email: &str) -> Result<u64> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let now = Utc::now().to_rfc3339();
        let docs_updated = conn.execute(
            "UPDATE documents SET published_to_review = 1 WHERE batch_id = ?1",
            params![batch_id],
        )? as u64;
        conn.execute(
            "UPDATE ingestion_batches SET published_to_review = 1, published_by = ?1, published_at = ?2 WHERE batch_id = ?3",
            params![operator_email, now, batch_id],
        )?;
        Ok(docs_updated)
    }

    pub fn list_exceptions(&self, matter_code: Option<&str>) -> Result<Vec<ExceptionRecord>> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let mut stmt = conn.prepare(
            r#"SELECT exception_id, batch_id, ticket_id, matter_code, source_name, error_code,
                      detail, stack_trace, remediation_status, retry_count, created_at
               FROM quarantine_exceptions ORDER BY created_at DESC"#,
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(ExceptionRecord {
                exception_id: r.get(0)?,
                batch_id: r.get(1)?,
                ticket_id: r.get(2)?,
                matter_code: r.get(3)?,
                source_name: r.get(4)?,
                error_code: r.get(5)?,
                detail: r.get(6)?,
                stack_trace: r.get(7)?,
                remediation_status: r.get(8)?,
                retry_count: r.get(9)?,
                created_at: r.get(10)?,
            })
        })?;
        let all = rows.collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(match matter_code.filter(|m| !m.is_empty()) {
            Some(m) => all.into_iter().filter(|e| e.matter_code == m).collect(),
            None => all,
        })
    }

    pub fn apply_overlay(
        &self,
        ticket_id: &str,
        matter_code: &str,
        operator_email: &str,
        description: &str,
        rows: Vec<OverlayRowInput>,
    ) -> Result<OverlayOutcome> {
        if rows.is_empty() {
            return Err(anyhow!("overlay must contain at least one field mutation"));
        }
        for row in &rows {
            if !ALLOWED_OVERLAY_FIELDS.contains(&row.field.as_str()) {
                return Err(anyhow!("unsupported overlay field '{}'", row.field));
            }
        }

        let started_at = Utc::now();
        let overlay_id = format!("OVL-{}", &Uuid::new_v4().to_string()[..8].to_uppercase());

        let mut conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let tx = conn.transaction()?;

        tx.execute(
            r#"INSERT INTO metadata_overlays
               (overlay_id, ticket_id, matter_code, operator_email, description, fields_mutated, rolled_back, created_at)
               VALUES (?1, ?2, ?3, ?4, ?5, 0, 0, ?6)"#,
            params![
                overlay_id,
                ticket_id,
                matter_code,
                operator_email,
                description,
                started_at.to_rfc3339()
            ],
        )?;

        let mut diffs = Vec::new();
        let mut touched_docs = HashSet::new();
        for row in &rows {
            let key = row.doc_id.trim();
            let select_sql = format!(
                "SELECT doc_id, COALESCE({}, '') FROM documents WHERE (?1 = '' OR matter_code = ?1) AND (doc_id = ?2 OR LOWER(control_number) = LOWER(?2) OR CAST(unique_id AS TEXT) = ?2) LIMIT 1",
                row.field
            );
            let (resolved_doc_id, old_val): (String, String) = tx
                .query_row(&select_sql, params![matter_code.trim(), key], |r| {
                    Ok((r.get(0)?, r.get(1)?))
                })
                .with_context(|| format!("document '{}' not found in matter '{}'", key, matter_code))?;

            let update_sql = format!("UPDATE documents SET {} = ?1 WHERE doc_id = ?2", row.field);
            tx.execute(&update_sql, params![row.new_value, resolved_doc_id])?;

            tx.execute(
                r#"INSERT INTO overlay_diffs (overlay_id, doc_id, field_name, old_value, new_value)
                   VALUES (?1, ?2, ?3, ?4, ?5)"#,
                params![overlay_id, resolved_doc_id, row.field, old_val, row.new_value],
            )?;
            let diff_id = tx.last_insert_rowid();
            touched_docs.insert(resolved_doc_id.clone());
            diffs.push(OverlayDiff {
                diff_id,
                overlay_id: overlay_id.clone(),
                doc_id: resolved_doc_id,
                field_name: row.field.clone(),
                old_value: old_val,
                new_value: row.new_value.clone(),
            });
        }

        let mutated = diffs.len() as u64;
        tx.execute(
            "UPDATE metadata_overlays SET fields_mutated = ?1 WHERE overlay_id = ?2",
            params![mutated as i64, overlay_id],
        )?;
        tx.commit()?;
        drop(conn);

        if !touched_docs.is_empty() {
            let _ = self.reindex_documents(&touched_docs);
        }

        let completed_at = Utc::now();
        let overlay = OverlayRecord {
            overlay_id: overlay_id.clone(),
            ticket_id: ticket_id.to_string(),
            matter_code: matter_code.to_string(),
            operator_email: operator_email.to_string(),
            description: description.to_string(),
            fields_mutated: mutated,
            rolled_back: false,
            rollback_id: None,
            rollback_ticket_id: None,
            created_at: started_at.to_rfc3339(),
            diffs,
        };

        let receipt = OperationalReceiptPayload {
            receipt_id: overlay_id,
            kind: ReceiptKind::MetadataOverlay,
            ticket_id: ticket_id.to_string(),
            reference_ticket_id: None,
            reference_operation_id: None,
            matter_code: matter_code.to_string(),
            operator_email: operator_email.to_string(),
            status: ReceiptStatus::Completed,
            documents_processed: 0,
            documents_deduplicated: 0,
            exceptions_quarantined: 0,
            fields_mutated: mutated,
            raw_bytes: 0,
            expanded_bytes: 0,
            documents_denisted: 0,
            started_at,
            completed_at,
        };

        Ok(OverlayOutcome { overlay, receipt })
    }

    pub fn rollback_overlay(
        &self,
        overlay_id: &str,
        remediation_ticket_id: &str,
        operator_email: &str,
    ) -> Result<RollbackOutcome> {
        let started_at = Utc::now();
        let rollback_id = format!("RBK-{}", &Uuid::new_v4().to_string()[..8].to_uppercase());

        let mut conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let tx = conn.transaction()?;

        let (orig_ticket, matter_code, already_rolled_back): (String, String, i64) = tx
            .query_row(
                "SELECT ticket_id, matter_code, rolled_back FROM metadata_overlays WHERE overlay_id = ?1",
                params![overlay_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .with_context(|| format!("overlay '{overlay_id}' not found"))?;

        if already_rolled_back != 0 {
            return Err(anyhow!("overlay '{overlay_id}' has already been rolled back"));
        }

        let diffs: Vec<(String, String, String)> = {
            let mut stmt = tx.prepare(
                "SELECT doc_id, field_name, old_value FROM overlay_diffs WHERE overlay_id = ?1 ORDER BY diff_id DESC",
            )?;
            let rows = stmt.query_map(params![overlay_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })?;
            rows.collect::<std::result::Result<Vec<_>, _>>()?
        };

        let mut touched_docs = HashSet::new();
        for (doc_id, field_name, old_value) in &diffs {
            if !ALLOWED_OVERLAY_FIELDS.contains(&field_name.as_str()) {
                return Err(anyhow!("invalid field '{field_name}' in diff log"));
            }
            let sql = format!("UPDATE documents SET {} = ?1 WHERE doc_id = ?2 AND (?3 = '' OR matter_code = ?3)", field_name);
            tx.execute(&sql, params![old_value, doc_id, matter_code])?;
            touched_docs.insert(doc_id.clone());
        }

        tx.execute(
            "UPDATE metadata_overlays SET rolled_back = 1, rollback_id = ?1, rollback_ticket_id = ?2 WHERE overlay_id = ?3",
            params![rollback_id, remediation_ticket_id, overlay_id],
        )?;
        tx.commit()?;
        drop(conn);

        if !touched_docs.is_empty() {
            let _ = self.reindex_documents(&touched_docs);
        }

        let completed_at = Utc::now();
        let reverted = diffs.len() as u64;
        let receipt = OperationalReceiptPayload {
            receipt_id: rollback_id.clone(),
            kind: ReceiptKind::OverlayRollback,
            ticket_id: remediation_ticket_id.to_string(),
            reference_ticket_id: Some(orig_ticket.clone()),
            reference_operation_id: Some(overlay_id.to_string()),
            matter_code,
            operator_email: operator_email.to_string(),
            status: ReceiptStatus::RolledBack,
            documents_processed: 0,
            documents_deduplicated: 0,
            exceptions_quarantined: 0,
            fields_mutated: reverted,
            raw_bytes: 0,
            expanded_bytes: 0,
            documents_denisted: 0,
            started_at,
            completed_at,
        };

        Ok(RollbackOutcome {
            rollback_id,
            overlay_id: overlay_id.to_string(),
            original_ticket_id: orig_ticket,
            remediation_ticket_id: remediation_ticket_id.to_string(),
            fields_reverted: reverted,
            receipt,
        })
    }

    pub fn list_overlays(&self, matter_code: Option<&str>) -> Result<Vec<OverlayRecord>> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let mut stmt = conn.prepare(
            r#"SELECT overlay_id, ticket_id, matter_code, operator_email, description,
                      fields_mutated, rolled_back, rollback_id, rollback_ticket_id, created_at
               FROM metadata_overlays ORDER BY created_at DESC"#,
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(OverlayRecord {
                overlay_id: r.get(0)?,
                ticket_id: r.get(1)?,
                matter_code: r.get(2)?,
                operator_email: r.get(3)?,
                description: r.get(4)?,
                fields_mutated: r.get::<_, i64>(5)? as u64,
                rolled_back: r.get::<_, i64>(6)? != 0,
                rollback_id: r.get(7)?,
                rollback_ticket_id: r.get(8)?,
                created_at: r.get(9)?,
                diffs: Vec::new(),
            })
        })?;

        let mut overlays: Vec<OverlayRecord> = rows
            .collect::<std::result::Result<Vec<_>, _>>()?
            .into_iter()
            .filter(|ov| matter_code.map(|m| m.is_empty() || ov.matter_code == m).unwrap_or(true))
            .collect();
        for ov in &mut overlays {
            let mut dstmt = conn.prepare(
                "SELECT diff_id, overlay_id, doc_id, field_name, old_value, new_value FROM overlay_diffs WHERE overlay_id = ?1 ORDER BY diff_id ASC",
            )?;
            let drows = dstmt.query_map(params![ov.overlay_id], |r| {
                Ok(OverlayDiff {
                    diff_id: r.get(0)?,
                    overlay_id: r.get(1)?,
                    doc_id: r.get(2)?,
                    field_name: r.get(3)?,
                    old_value: r.get(4)?,
                    new_value: r.get(5)?,
                })
            })?;
            ov.diffs = drows.collect::<std::result::Result<Vec<_>, _>>()?;
        }
        Ok(overlays)
    }

    /// Permissions a user holds on a matter through `matter_members`, or `None` if not a member.
    pub fn matter_access(&self, matter_code: &str, email: &str) -> Result<Option<MatterAccess>> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        Ok(conn
            .query_row(
                r#"SELECT can_view, can_code, can_redact, can_export_pdf, can_manage_users
                   FROM matter_members WHERE matter_code = ?1 AND lower(email) = lower(?2)"#,
                params![matter_code, email.trim()],
                |r| {
                    Ok(MatterAccess {
                        can_view: r.get::<_, i64>(0)? != 0,
                        can_code: r.get::<_, i64>(1)? != 0,
                        can_redact: r.get::<_, i64>(2)? != 0,
                        can_export_pdf: r.get::<_, i64>(3)? != 0,
                        can_manage_users: r.get::<_, i64>(4)? != 0,
                    })
                },
            )
            .optional()?)
    }

    /// Matter codes the user may view (member rows with `can_view`).
    pub fn viewable_matter_codes(&self, email: &str) -> Result<HashSet<String>> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let mut stmt = conn.prepare(
            "SELECT matter_code FROM matter_members WHERE lower(email) = lower(?1) AND can_view = 1",
        )?;
        let rows = stmt.query_map(params![email.trim()], |r| r.get::<_, String>(0))?;
        Ok(rows.collect::<std::result::Result<HashSet<_>, _>>()?)
    }

    /// The matter a record belongs to, for access checks. `None` if the record does not exist.
    pub fn matter_code_of(&self, kind: MatterRef, id: &str) -> Result<Option<String>> {
        let sql = match kind {
            MatterRef::Document => "SELECT matter_code FROM documents WHERE doc_id = ?1",
            MatterRef::Production => "SELECT matter_code FROM production_sets WHERE prod_id = ?1",
            MatterRef::IngestBatch => "SELECT matter_code FROM ingestion_batches WHERE batch_id = ?1",
            MatterRef::Exception => {
                "SELECT matter_code FROM quarantine_exceptions WHERE exception_id = ?1"
            }
            MatterRef::Overlay => "SELECT matter_code FROM metadata_overlays WHERE overlay_id = ?1",
            MatterRef::ReviewQueue => "SELECT workspace_id FROM review_queues WHERE queue_id = ?1",
            MatterRef::ReviewBatch => "SELECT workspace_id FROM review_batches WHERE batch_id = ?1",
        };
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        Ok(conn
            .query_row(sql, params![id], |r| r.get::<_, String>(0))
            .optional()?)
    }

    pub fn list_matter_members(&self, matter_code: &str) -> Result<Vec<MatterMember>> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let mut stmt = conn.prepare(
            r#"SELECT member_id, matter_code, email, display_name, organization, role_label,
                      can_view, can_code, can_redact, can_export_pdf, can_manage_users,
                      ticket_id, updated_by, updated_at
               FROM matter_members WHERE matter_code = ?1 ORDER BY member_id ASC"#,
        )?;
        let rows = stmt.query_map(params![matter_code], |r| {
            Ok(MatterMember {
                member_id: r.get(0)?,
                matter_code: r.get(1)?,
                email: r.get(2)?,
                display_name: r.get(3)?,
                organization: r.get(4)?,
                role_label: r.get(5)?,
                can_view: r.get::<_, i64>(6)? != 0,
                can_code: r.get::<_, i64>(7)? != 0,
                can_redact: r.get::<_, i64>(8)? != 0,
                can_export_pdf: r.get::<_, i64>(9)? != 0,
                can_manage_users: r.get::<_, i64>(10)? != 0,
                ticket_id: r.get(11)?,
                updated_by: r.get(12)?,
                updated_at: r.get(13)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn upsert_matter_member(
        &self,
        matter_code: &str,
        operator_email: &str,
        input: UpsertMatterMemberInput,
    ) -> Result<MatterMember> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let now = Utc::now().to_rfc3339();
        // What this person could do before this save, so the audit trail can show before and after.
        let before: Option<String> = conn
            .query_row(
                "SELECT can_view, can_code, can_redact, can_export_pdf, can_manage_users
                 FROM matter_members WHERE matter_code = ?1 AND email = ?2",
                params![matter_code, input.email.trim()],
                |r| {
                    Ok(matter_admin::access_summary(
                        r.get::<_, i64>(0)? != 0,
                        r.get::<_, i64>(1)? != 0,
                        r.get::<_, i64>(2)? != 0,
                        r.get::<_, i64>(3)? != 0,
                        r.get::<_, i64>(4)? != 0,
                    ))
                },
            )
            .optional()?;
        let after = matter_admin::access_summary(
            input.can_view,
            input.can_code,
            input.can_redact,
            input.can_export_pdf,
            input.can_manage_users,
        );
        conn.execute(
            r#"INSERT INTO matter_members
               (matter_code, email, display_name, organization, role_label,
                can_view, can_code, can_redact, can_export_pdf, can_manage_users,
                ticket_id, updated_by, updated_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
               ON CONFLICT(matter_code, email) DO UPDATE SET
                display_name = excluded.display_name,
                organization = excluded.organization,
                role_label = excluded.role_label,
                can_view = excluded.can_view,
                can_code = excluded.can_code,
                can_redact = excluded.can_redact,
                can_export_pdf = excluded.can_export_pdf,
                can_manage_users = excluded.can_manage_users,
                ticket_id = excluded.ticket_id,
                updated_by = excluded.updated_by,
                updated_at = excluded.updated_at"#,
            params![
                matter_code,
                input.email.trim(),
                input.display_name.trim(),
                input.organization.trim(),
                input.role_label.trim(),
                if input.can_view { 1 } else { 0 },
                if input.can_code { 1 } else { 0 },
                if input.can_redact { 1 } else { 0 },
                if input.can_export_pdf { 1 } else { 0 },
                if input.can_manage_users { 1 } else { 0 },
                input.ticket_id.trim(),
                operator_email,
                now
            ],
        )?;
        match &before {
            None => matter_admin::record_access_change(
                &conn, matter_code, input.email.trim(), input.display_name.trim(),
                "ADDED", "no access", &after, input.ticket_id.trim(), operator_email,
            )?,
            Some(b) if *b != after => matter_admin::record_access_change(
                &conn, matter_code, input.email.trim(), input.display_name.trim(),
                "CHANGED", b, &after, input.ticket_id.trim(), operator_email,
            )?,
            _ => {}
        }
        let member = conn.query_row(
            r#"SELECT member_id, matter_code, email, display_name, organization, role_label,
                      can_view, can_code, can_redact, can_export_pdf, can_manage_users,
                      ticket_id, updated_by, updated_at
               FROM matter_members WHERE matter_code = ?1 AND email = ?2"#,
            params![matter_code, input.email.trim()],
            |r| {
                Ok(MatterMember {
                    member_id: r.get(0)?,
                    matter_code: r.get(1)?,
                    email: r.get(2)?,
                    display_name: r.get(3)?,
                    organization: r.get(4)?,
                    role_label: r.get(5)?,
                    can_view: r.get::<_, i64>(6)? != 0,
                    can_code: r.get::<_, i64>(7)? != 0,
                    can_redact: r.get::<_, i64>(8)? != 0,
                    can_export_pdf: r.get::<_, i64>(9)? != 0,
                    can_manage_users: r.get::<_, i64>(10)? != 0,
                    ticket_id: r.get(11)?,
                    updated_by: r.get(12)?,
                    updated_at: r.get(13)?,
                })
            },
        )?;
        Ok(member)
    }

    pub fn delete_matter_member(&self, matter_code: &str, member_id: i64, operator_email: &str) -> Result<bool> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let gone: Option<(String, String, String)> = conn
            .query_row(
                "SELECT email, display_name, can_view || ',' || can_code || ',' || can_redact || ',' || can_export_pdf || ',' || can_manage_users
                 FROM matter_members WHERE matter_code = ?1 AND member_id = ?2",
                params![matter_code, member_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let n = conn.execute(
            "DELETE FROM matter_members WHERE matter_code = ?1 AND member_id = ?2",
            params![matter_code, member_id],
        )?;
        if let (true, Some((email, name, flags))) = (n > 0, gone) {
            let f: Vec<bool> = flags.split(',').map(|v| v == "1").collect();
            let flag = |i: usize| f.get(i).copied().unwrap_or(false);
            let before = matter_admin::access_summary(flag(0), flag(1), flag(2), flag(3), flag(4));
            matter_admin::record_access_change(&conn, matter_code, &email, &name, "REMOVED", &before, "no access", "", operator_email)?;
        }
        Ok(n > 0)
    }

    /// The access history for one matter, newest first.
    pub fn matter_access_audit(&self, matter_code: &str, limit: usize) -> Result<Vec<MatterAccessAudit>> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let mut stmt = conn.prepare(
            "SELECT audit_id, matter_code, email, display_name, action, before_access, after_access, job_id, changed_by, changed_at
             FROM matter_access_audit WHERE matter_code = ?1 ORDER BY audit_id DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![matter_code, limit as i64], |r| {
            Ok(MatterAccessAudit {
                audit_id: r.get(0)?,
                matter_code: r.get(1)?,
                email: r.get(2)?,
                display_name: r.get(3)?,
                action: r.get(4)?,
                before_access: r.get(5)?,
                after_access: r.get(6)?,
                job_id: r.get(7)?,
                changed_by: r.get(8)?,
                changed_at: r.get(9)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    fn reindex_documents(&self, doc_ids: &HashSet<String>) -> Result<()> {
        let mut to_index = Vec::with_capacity(doc_ids.len());
        {
            let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
            for did in doc_ids {
                if let Some(row) = conn
                    .query_row(
                        "SELECT doc_id, matter_code, custodian, filename, subject, control_number || char(10) || text_body FROM documents WHERE doc_id = ?1",
                        params![did],
                        |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, String>(2)?,
                                r.get::<_, String>(3)?,
                                r.get::<_, String>(4)?,
                                r.get::<_, String>(5)?,
                            ))
                        },
                    )
                    .optional()?
                {
                    to_index.push(row);
                }
            }
        }
        let mut writer = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        for (doc_id, matter_code, custodian, filename, subject, body_text) in to_index {
            writer.delete_term(Term::from_field_text(self.fields.doc_id, &doc_id));
            writer.add_document(doc!(
                self.fields.doc_id => doc_id,
                self.fields.matter_code => matter_code,
                self.fields.custodian => custodian,
                self.fields.filename => filename,
                self.fields.subject => subject,
                self.fields.body => body_text,
            ))?;
        }
        writer.commit()?;
        Ok(())
    }

    fn is_safe_doc_id(doc_id: &str) -> bool {
        !doc_id.is_empty()
            && doc_id.len() <= 64
            && doc_id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    }

    /// Renders a real 300 DPI TIFF (stored for production prep) + exact-match BMP preview for a document.
    pub fn render_document_image(&self, doc_id: &str) -> Result<Option<(String, usize)>> {
        if !Self::is_safe_doc_id(doc_id) {
            return Ok(None);
        }
        let Some((doc, text)) = self.get_document(doc_id)? else {
            return Ok(None);
        };
        let ext_lower = doc.file_ext.trim().to_lowercase();
        let mime_lower = doc.mime_type.trim().to_lowercase();
        if matches!(
            ext_lower.as_str(),
            "mp4" | "m4v" | "webm" | "mov" | "avi" | "mkv" | "wmv" | "ogv" | "mp3" | "wav" | "ogg" | "oga" | "m4a" | "flac" | "aac" | "wma" | "amr" | "opus"
        )
            || mime_lower.starts_with("video/")
            || mime_lower.starts_with("audio/")
        {
            anyhow::bail!(
                "Audio and video files cannot be converted to static 300 DPI TIFF images; review natively or withhold via a Production Slipsheet."
            );
        }
        let img_dir = self.blobs_dir.parent().unwrap_or(&self.blobs_dir).join("rendered_images");
        fs::create_dir_all(&img_dir)?;
        let (tiff_bytes, bmp_bytes) = tiff_render::build_document_tiff_and_preview(&doc, &text);
        let tiff_len = tiff_bytes.len();
        fs::write(img_dir.join(format!("{}.tif", doc_id)), &tiff_bytes)?;
        fs::write(img_dir.join(format!("{}.bmp", doc_id)), &bmp_bytes)?;
        let bates = if doc.control_number.is_empty() {
            doc.doc_id
        } else {
            doc.control_number
        };
        Ok(Some((format!("{}.tif", bates), tiff_len)))
    }

    /// Runs OCR / native text extraction on an existing document blob and updates `text_body` + Tantivy.
    pub fn ocr_document(&self, doc_id: &str) -> Result<Option<(String, String, usize, String, Vec<String>)>> {
        if !Self::is_safe_doc_id(doc_id) {
            return Ok(None);
        }
        let Some((doc, existing_text)) = self.get_document(doc_id)? else {
            return Ok(None);
        };
        let ext = doc.file_ext.trim().to_lowercase();
        let blob_path = self.blobs_dir.join(&doc.sha256);
        let bytes = fs::read(&blob_path)
            .with_context(|| format!("Native blob unavailable for document {}", doc.doc_id))?;

        let is_img = matches!(
            ext.as_str(),
            "png" | "jpg" | "jpeg" | "tif" | "tiff" | "gif" | "bmp" | "webp" | "heic" | "heif"
        ) || doc.mime_type.starts_with("image/");

        if doc.ocr_status == "PURGED" { return Err(anyhow!("Document text was purged")); }
        let (extracted, new_status, issue) = if is_img {
            let (text, status) = run_image_ocr_bytes(&ext, &bytes);
            (text, status, "")
        } else if matches!(ext.as_str(), "xlsx" | "xlsm" | "xls" | "docx" | "docm" | "doc" | "pptx" | "pptm" | "ppt" | "pdf" | "odt" | "ods" | "odp")
            || matches!(doc.magic_file_type.as_str(), "PDF Document" | "OLE2 Compound (MSG/DOC/XLS)") {
            extract_office_or_pdf_text(&ext, &doc.magic_file_type, &bytes)
        } else if ext == "rtf" || bytes.starts_with(b"{\\rtf") {
            (strip_rtf_to_plain_text(&String::from_utf8_lossy(&bytes)), "NOT_REQUIRED", "")
        } else {
            (existing_text.clone(), "NOT_REQUIRED", "")
        };

        // Failed retries must not erase useful searchable text from an earlier pass.
        let (extracted, issue) = if extracted.is_empty() && !existing_text.is_empty()
            && (!issue.is_empty() || new_status != "NOT_REQUIRED") {
            (existing_text, if issue.is_empty() { "INCOMPLETE" } else { issue })
        } else {
            (extracted, issue)
        };
        {
            let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
            conn.execute(
                "UPDATE documents SET text_body = ?1, ocr_status = ?2, extraction_issue = ?4, index_pending = 1 WHERE doc_id = ?3",
                params![extracted, new_status, doc.doc_id, issue],
            )?;
        }
        let mut touched = HashSet::new();
        touched.insert(doc.doc_id.clone());
        self.reindex_documents(&touched)?;
        self.db.lock().unwrap_or_else(|e| e.into_inner()).execute(
            "UPDATE documents SET index_pending = 0 WHERE doc_id = ?1", params![doc.doc_id],
        )?;
        let tags = processing_tags(extracted.len(), new_status, issue, false);

        let ctrl = if doc.control_number.is_empty() {
            doc.doc_id
        } else {
            doc.control_number
        };
        let chars = extracted.chars().count();
        Ok(Some((ctrl, new_status.to_string(), chars, extracted, tags)))
    }

    pub fn has_rendered_image(&self, doc_id: &str) -> bool {
        if !Self::is_safe_doc_id(doc_id) {
            return false;
        }
        let img_dir = self.blobs_dir.parent().unwrap_or(&self.blobs_dir).join("rendered_images");
        img_dir.join(format!("{}.tif", doc_id)).exists()
    }

    pub fn get_rendered_image_preview(&self, doc_id: &str) -> Option<Vec<u8>> {
        if !Self::is_safe_doc_id(doc_id) {
            return None;
        }
        let img_dir = self.blobs_dir.parent().unwrap_or(&self.blobs_dir).join("rendered_images");
        fs::read(img_dir.join(format!("{}.bmp", doc_id))).ok()
    }

    pub fn get_rendered_image_tiff(&self, doc_id: &str) -> Option<Vec<u8>> {
        if !Self::is_safe_doc_id(doc_id) {
            return None;
        }
        let img_dir = self.blobs_dir.parent().unwrap_or(&self.blobs_dir).join("rendered_images");
        fs::read(img_dir.join(format!("{}.tif", doc_id))).ok()
    }

    /// Generates a real single-page PDF 1.4 document with Bates & Privilege endorsement + extracted text.
    pub fn get_native_blob(&self, doc_id: &str) -> Result<Option<(String, String, Vec<u8>)>> {
        let Some((doc, _)) = self.get_document(doc_id)? else {
            return Ok(None);
        };
        let bytes = match std::fs::read(self.blobs_dir.join(&doc.sha256)) {
            Ok(b) => b,
            Err(_) => return Ok(None),
        };
        let mime = if doc.mime_type.is_empty() {
            "application/octet-stream".to_string()
        } else {
            doc.mime_type.clone()
        };
        Ok(Some((doc.filename, mime, bytes)))
    }

    pub fn generate_document_pdf(&self, doc_id: &str) -> Result<Option<(String, Vec<u8>)>> {
        let Some((doc, text)) = self.get_document(doc_id)? else {
            return Ok(None);
        };
        // If the native file in the vault is already a PDF, return the exact unmodified native bytes.
        if let Ok(native_bytes) = std::fs::read(self.blobs_dir.join(&doc.sha256)) {
            if doc.file_ext.eq_ignore_ascii_case("pdf") || native_bytes.starts_with(b"%PDF-") {
                let fname = if doc.filename.to_ascii_lowercase().ends_with(".pdf") {
                    doc.filename.clone()
                } else {
                    format!("{}.pdf", doc.filename)
                };
                return Ok(Some((fname, native_bytes)));
            }
        }
        // For non-PDFs, render a clean PDF of ONLY the document's own content (no injected headers, Bates, or watermarks).
        let mut lines: Vec<String> = Vec::new();
        for raw_line in text.lines().take(54) {
            let clean: String = raw_line
                .chars()
                .map(|c| if c.is_ascii() && !c.is_control() { c } else { ' ' })
                .collect();
            for chunk in clean.as_bytes().chunks(84) {
                lines.push(String::from_utf8_lossy(chunk).to_string());
                if lines.len() >= 54 {
                    break;
                }
            }
            if lines.len() >= 54 {
                break;
            }
        }
        if lines.is_empty() {
            lines.push(String::new());
        }

        let mut stream = String::from("BT\n/F1 9 Tf\n42 752 Td\n13 TL\n");
        for (i, line) in lines.iter().enumerate() {
            let escaped = line.replace('\\', "\\\\").replace('(', "\\(").replace(')', "\\)");
            if i == 0 {
                stream.push_str(&format!("({}) Tj\n", escaped));
            } else {
                stream.push_str(&format!("T* ({}) Tj\n", escaped));
            }
        }
        stream.push_str("ET\n");

        let obj1 = "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n";
        let obj2 = "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n";
        let obj3 = "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n";
        let obj4 = "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>\nendobj\n";
        let obj5 = format!(
            "5 0 obj\n<< /Length {} >>\nstream\n{}endstream\nendobj\n",
            stream.len(),
            stream
        );

        let mut pdf = Vec::new();
        pdf.extend_from_slice(b"%PDF-1.4\n");
        let mut offsets = Vec::new();
        for obj in [obj1, obj2, obj3, obj4, obj5.as_str()] {
            offsets.push(pdf.len());
            pdf.extend_from_slice(obj.as_bytes());
        }
        let xref_pos = pdf.len();
        pdf.extend_from_slice(b"xref\n0 6\n0000000000 65535 f \n");
        for off in offsets {
            pdf.extend_from_slice(format!("{:010} 00000 n \n", off).as_bytes());
        }
        pdf.extend_from_slice(
            format!(
                "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n{}\n%%EOF\n",
                xref_pos
            )
            .as_bytes(),
        );
        let out_name = if doc.filename.is_empty() {
            format!("{}.pdf", doc.doc_id)
        } else {
            format!("{}.pdf", doc.filename)
        };
        Ok(Some((out_name, pdf)))
    }

    pub fn list_productions(&self, matter_code: Option<&str>) -> Result<Vec<ProductionSet>> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let (sql, param) = if let Some(m) = matter_code.filter(|s| !s.trim().is_empty()) {
            (
                r#"SELECT prod_id, ticket_id, matter_code, prod_name, bates_prefix, confidentiality_stamp,
                          COALESCE(stamp_font, 'Arial'), COALESCE(stamp_font_size, 10),
                          slipsheet_extensions, slipsheet_text, status, total_docs, imaged_count, slipsheeted_count,
                          imaged_by, imaged_at, counsel_qc_status, counsel_qc_by, counsel_qc_at,
                          produced_by, produced_at, created_by, created_at
                   FROM production_sets WHERE matter_code = ?1 ORDER BY created_at DESC"#,
                Some(m.to_string()),
            )
        } else {
            (
                r#"SELECT prod_id, ticket_id, matter_code, prod_name, bates_prefix, confidentiality_stamp,
                          COALESCE(stamp_font, 'Arial'), COALESCE(stamp_font_size, 10),
                          slipsheet_extensions, slipsheet_text, status, total_docs, imaged_count, slipsheeted_count,
                          imaged_by, imaged_at, counsel_qc_status, counsel_qc_by, counsel_qc_at,
                          produced_by, produced_at, created_by, created_at
                   FROM production_sets ORDER BY created_at DESC"#,
                None,
            )
        };
        let mut stmt = conn.prepare(sql)?;
        let map_row = |r: &rusqlite::Row<'_>| {
            Ok(ProductionSet {
                prod_id: r.get(0)?,
                ticket_id: r.get(1)?,
                matter_code: r.get(2)?,
                prod_name: r.get(3)?,
                bates_prefix: r.get(4)?,
                confidentiality_stamp: r.get(5)?,
                stamp_font: r.get(6)?,
                stamp_font_size: r.get(7)?,
                slipsheet_extensions: r.get(8)?,
                slipsheet_text: r.get(9)?,
                status: r.get(10)?,
                total_docs: r.get(11)?,
                imaged_count: r.get(12)?,
                slipsheeted_count: r.get(13)?,
                imaged_by: r.get(14)?,
                imaged_at: r.get(15)?,
                counsel_qc_status: r.get(16)?,
                counsel_qc_by: r.get(17)?,
                counsel_qc_at: r.get(18)?,
                produced_by: r.get(19)?,
                produced_at: r.get(20)?,
                created_by: r.get(21)?,
                created_at: r.get(22)?,
            })
        };
        let rows = if let Some(m) = param {
            stmt.query_map(params![m], map_row)?
                .collect::<std::result::Result<Vec<_>, _>>()?
        } else {
            stmt.query_map([], map_row)?
                .collect::<std::result::Result<Vec<_>, _>>()?
        };
        Ok(rows)
    }

    pub fn create_production_set(
        &self,
        operator_email: &str,
        input: CreateProductionInput,
    ) -> Result<ProductionSet> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let seed: i64 = conn
            .query_row("SELECT COUNT(*) FROM production_sets", [], |r| r.get(0))
            .unwrap_or(0);
        let _ = conn.execute(
            "INSERT INTO control_sequences (prefix, last_seq) VALUES ('__PROD_SEQ__', ?1) ON CONFLICT(prefix) DO NOTHING",
            params![seed],
        );
        let _ = conn.execute(
            "UPDATE control_sequences SET last_seq = MAX(last_seq, ?1) + 1 WHERE prefix = '__PROD_SEQ__'",
            params![seed],
        );
        let prod_seq: i64 = conn
            .query_row(
                "SELECT last_seq FROM control_sequences WHERE prefix = '__PROD_SEQ__'",
                [],
                |r| r.get(0),
            )
            .unwrap_or(seed + 1);
        let prod_id = format!("PROD-2026-{:03}", prod_seq);
        let now = Utc::now().to_rfc3339();

        let docs: Vec<(String, String, String, String)> = if !input.doc_ids.is_empty() {
            let mut out = Vec::new();
            for did in &input.doc_ids {
                if let Some(row) = conn
                    .query_row(
                        "SELECT doc_id, control_number, filename, file_ext FROM documents WHERE matter_code = ?1 AND doc_id = ?2 AND COALESCE(privilege_tag, 'None') IN ('None', '')",
                        params![input.matter_code.trim(), did.trim()],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                    )
                    .optional()?
                {
                    out.push(row);
                }
            }
            out
        } else {
            let mut stmt = conn.prepare(
                "SELECT doc_id, control_number, filename, file_ext FROM documents WHERE matter_code = ?1 AND COALESCE(production_tag, '') != '' AND COALESCE(privilege_tag, 'None') IN ('None', '') ORDER BY ingested_at ASC",
            )?;
            let mapped = stmt.query_map(params![input.matter_code.trim()], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })?;
            mapped.collect::<std::result::Result<Vec<_>, _>>()?
        };
        if docs.is_empty() {
            return Err(anyhow!(
                "No non-privileged documents are tagged for production in matter #{}. Tag responsive documents first before creating a production set.",
                input.matter_code.trim()
            ));
        }

        let prefix = if input.bates_prefix.trim().is_empty() {
            "PROD".to_string()
        } else {
            input.bates_prefix.trim().trim_end_matches('_').to_uppercase()
        };

        let stamp_font = if input.stamp_font.trim().is_empty() {
            "Arial".to_string()
        } else {
            input.stamp_font.trim().to_string()
        };
        let stamp_font_size = input.stamp_font_size.clamp(8, 30);

        conn.execute(
            r#"INSERT INTO production_sets
               (prod_id, ticket_id, matter_code, prod_name, bates_prefix, confidentiality_stamp,
                stamp_font, stamp_font_size, slipsheet_extensions, slipsheet_text, status, total_docs, created_by, created_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'TAGGED_FOR_PRODUCTION', ?11, ?12, ?13)"#,
            params![
                prod_id,
                input.ticket_id.trim(),
                input.matter_code.trim(),
                input.prod_name.trim(),
                prefix,
                input.confidentiality_stamp.trim(),
                stamp_font,
                stamp_font_size,
                input.slipsheet_extensions.trim(),
                input.slipsheet_text.trim(),
                docs.len() as i64,
                operator_email,
                now
            ],
        )?;

        for (idx, (doc_id, _ctrl, filename, ext)) in docs.iter().enumerate() {
            let bates = format!("{}_{:08}", prefix, idx + 1);
            conn.execute(
                r#"INSERT INTO production_items
                   (prod_id, doc_id, bates_number, filename, file_ext, render_mode, slipsheet_reason, page_count)
                   VALUES (?1, ?2, ?3, ?4, ?5, 'PENDING', '', 1)"#,
                params![prod_id, doc_id, bates, filename, ext],
            )?;
        }

        drop(conn);
        Ok(self
            .list_productions(Some(&input.matter_code))?
            .into_iter()
            .find(|p| p.prod_id == prod_id)
            .ok_or_else(|| anyhow!("production set not found after insert"))?)
    }

    /// Converts documents in a production set into 300 DPI TIFF/PDF images and slipsheets un-imageable files per counsel's rules.
    pub fn image_and_slipsheet_production(
        &self,
        prod_id: &str,
        operator_email: &str,
    ) -> Result<ProductionSet> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let (matter_code, slip_exts, slip_text): (String, String, String) = conn.query_row(
            "SELECT matter_code, slipsheet_extensions, slipsheet_text FROM production_sets WHERE prod_id = ?1",
            params![prod_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        let slip_set: HashSet<String> = slip_exts
            .split(',')
            .map(|s| s.trim().trim_start_matches('.').to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .collect();

        let items: Vec<(i64, String)> = {
            let mut stmt = conn.prepare(
                "SELECT item_id, file_ext FROM production_items WHERE prod_id = ?1",
            )?;
            let mapped = stmt.query_map(params![prod_id], |r| Ok((r.get(0)?, r.get(1)?)))?;
            mapped.collect::<std::result::Result<Vec<_>, _>>()?
        };

        let mut imaged = 0i64;
        let mut slipsheeted = 0i64;
        for (item_id, ext) in items {
            let clean_ext = ext.trim().trim_start_matches('.').to_ascii_lowercase();
            if slip_set.contains(&clean_ext) {
                slipsheeted += 1;
                conn.execute(
                    "UPDATE production_items SET render_mode = 'SLIPSHEETED', slipsheet_reason = ?1 WHERE item_id = ?2",
                    params![format!("{} (.{})", slip_text, clean_ext), item_id],
                )?;
            } else {
                imaged += 1;
                conn.execute(
                    "UPDATE production_items SET render_mode = 'IMAGED_TIFF', slipsheet_reason = '' WHERE item_id = ?1",
                    params![item_id],
                )?;
            }
        }
        let now = Utc::now().to_rfc3339();
        conn.execute(
            r#"UPDATE production_sets
               SET status = 'IMAGED_AND_SLIPSHEETED', imaged_count = ?1, slipsheeted_count = ?2,
                   imaged_by = ?3, imaged_at = ?4
               WHERE prod_id = ?5"#,
            params![imaged, slipsheeted, operator_email, now, prod_id],
        )?;
        drop(conn);
        self.list_productions(Some(&matter_code))?
            .into_iter()
            .find(|p| p.prod_id == prod_id)
            .ok_or_else(|| anyhow!("production set not found"))
    }

    /// Records Pre-Production Counsel QC approval before production runs.
    pub fn approve_production_counsel_qc(
        &self,
        prod_id: &str,
        approver_label: &str,
    ) -> Result<ProductionSet> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let matter_code: String = conn.query_row(
            "SELECT matter_code FROM production_sets WHERE prod_id = ?1",
            params![prod_id],
            |r| r.get(0),
        )?;
        let now = Utc::now().to_rfc3339();
        conn.execute(
            "UPDATE production_sets SET counsel_qc_status = 'Approved by Counsel', counsel_qc_by = ?1, counsel_qc_at = ?2 WHERE prod_id = ?3",
            params![approver_label, now, prod_id],
        )?;
        drop(conn);
        self.list_productions(Some(&matter_code))?
            .into_iter()
            .find(|p| p.prod_id == prod_id)
            .ok_or_else(|| anyhow!("production set not found"))
    }

    /// Executes the final production run (requires Imaging/Slipsheeting + Counsel Pre-QC approval) & returns Zero-PII receipt.
    pub fn execute_production_run(
        &self,
        prod_id: &str,
        operator_email: &str,
    ) -> Result<ProductionRunOutcome> {
        let started_at = Utc::now();
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let (ticket_id, matter_code, status, counsel_qc, total_docs): (String, String, String, String, i64) =
            conn.query_row(
                "SELECT ticket_id, matter_code, status, counsel_qc_status, total_docs FROM production_sets WHERE prod_id = ?1",
                params![prod_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )?;
        if status == "TAGGED_FOR_PRODUCTION" {
            return Err(anyhow!(
                "Run Imaging & Slipsheeting before executing final production."
            ));
        }
        if counsel_qc != "Approved by Counsel" {
            return Err(anyhow!(
                "Pre-Production Counsel QC must be approved before production can run."
            ));
        }
        let now = Utc::now();
        conn.execute(
            "UPDATE production_sets SET status = 'PRODUCED', produced_by = ?1, produced_at = ?2 WHERE prod_id = ?3",
            params![operator_email, now.to_rfc3339(), prod_id],
        )?;
        drop(conn);
        let prod = self
            .list_productions(Some(&matter_code))?
            .into_iter()
            .find(|p| p.prod_id == prod_id)
            .ok_or_else(|| anyhow!("production set not found"))?;
        let receipt = OperationalReceiptPayload {
            receipt_id: format!("PRD-{}", &Uuid::new_v4().to_string()[..8].to_uppercase()),
            kind: ReceiptKind::ProductionRun,
            ticket_id,
            reference_ticket_id: None,
            reference_operation_id: Some(prod_id.to_string()),
            matter_code,
            operator_email: operator_email.to_string(),
            status: ReceiptStatus::Completed,
            documents_processed: total_docs.max(0) as u64,
            documents_deduplicated: 0,
            exceptions_quarantined: 0,
            fields_mutated: 0,
            raw_bytes: 0,
            expanded_bytes: 0,
            documents_denisted: 0,
            started_at,
            completed_at: now,
        };
        Ok(ProductionRunOutcome {
            production: prod,
            receipt,
        })
    }

    /// Exports an Opticon (.OPT) image/slipsheet cross-reference load file for a production set.
    pub fn export_production_opt(&self, prod_id: &str, image_format: &str) -> Result<String> {
        let img_ext = if image_format.eq_ignore_ascii_case("pdf") {
            "pdf"
        } else {
            "tif"
        };
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let mut stmt = conn.prepare(
            "SELECT bates_number, render_mode, page_count FROM production_items WHERE prod_id = ?1 ORDER BY item_id ASC",
        )?;
        let rows = stmt.query_map(params![prod_id], |r| {
            let bates: String = r.get(0)?;
            let mode: String = r.get(1)?;
            let pages: i64 = r.get(2)?;
            let folder = if mode == "SLIPSHEETED" { "SLIPSHEETS" } else { "IMAGES" };
            Ok(format!(
                "{bates},VOL001,\\{folder}\\{bates}.{img_ext},Y,,,{pages}"
            ))
        })?;
        let lines = rows.collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(lines.join("\r\n") + "\r\n")
    }

    /// What is still missing before this document may be tagged for production.
    /// `None` means the document does not exist; an empty list means it is ready.
    pub fn production_blockers(&self, doc_id: &str) -> Result<Option<Vec<String>>> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let row: Option<(String, String, String)> = conn
            .query_row(
                "SELECT COALESCE(review_status, ''), COALESCE(responsiveness, ''), COALESCE(privilege_tag, '') FROM documents WHERE doc_id = ?1",
                params![doc_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        Ok(row.map(|(status, resp, privilege)| production_blockers_for(&status, &resp, &privilege)))
    }

    pub fn set_document_production_tag(&self, doc_id: &str, production_tag: &str) -> Result<bool> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let n = conn.execute(
            "UPDATE documents SET production_tag = ?1 WHERE doc_id = ?2",
            params![production_tag.trim(), doc_id],
        )?;
        Ok(n > 0)
    }

    pub fn list_production_tagged(&self, matter_code: &str) -> Result<Vec<serde_json::Value>> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let mut stmt = conn.prepare(
            r#"SELECT doc_id, control_number, subject, custodian, filename, COALESCE(production_tag, '')
               FROM documents
               WHERE matter_code = ?1 AND COALESCE(production_tag, '') != ''
               ORDER BY ingested_at ASC"#,
        )?;
        let rows = stmt.query_map(params![matter_code], |r| {
            Ok(serde_json::json!({
                "doc_id": r.get::<_, String>(0)?,
                "control_number": r.get::<_, String>(1)?,
                "subject": r.get::<_, String>(2)?,
                "custodian": r.get::<_, String>(3)?,
                "filename": r.get::<_, String>(4)?,
                "production_tag": r.get::<_, String>(5)?,
            }))
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    fn build_stamped_production_pdf(
        doc: &DocumentRecord,
        prod_bates: &str,
        conf_stamp: &str,
        stamp_font: &str,
        stamp_font_size: i64,
        slipsheet_reason: &str,
        text: &str,
    ) -> Vec<u8> {
        let esc = |s: &str| -> String {
            s.chars()
                .map(|c| if c.is_ascii() && !c.is_control() { c } else { '-' })
                .collect::<String>()
                .replace('\\', "\\\\")
                .replace('(', "\\(")
                .replace(')', "\\)")
        };

        let pdf_stamp_font = if stamp_font.to_ascii_lowercase().contains("times") {
            "/Times-Bold"
        } else if stamp_font.to_ascii_lowercase().contains("courier") {
            "/Courier-Bold"
        } else {
            "/Helvetica-Bold"
        };
        let stamp_pt = stamp_font_size.clamp(8, 30) as f32;

        let mut body_lines: Vec<String> = Vec::new();
        if !doc.subject.trim().is_empty() && doc.subject != doc.filename {
            body_lines.push(format!("Subject:   {}", doc.subject));
            body_lines.push(format!("From:      {}", doc.author));
            body_lines.push(format!("Date:      {}", doc.sent_date));
            body_lines.push("------------------------------------------------------------------------------------".into());
        }
        if !slipsheet_reason.is_empty() {
            body_lines.push(String::new());
            body_lines.push(format!("SLIPSHEET PLACEHOLDER: {}", slipsheet_reason));
            body_lines.push(format!("Native File Produced: NATIVES/{}.{}", prod_bates, doc.file_ext));
        } else {
            for raw_line in text.lines().take(36) {
                let clean: String = raw_line
                    .chars()
                    .map(|c| if c.is_ascii() && !c.is_control() { c } else { ' ' })
                    .collect();
                if clean.trim().is_empty() {
                    body_lines.push(String::new());
                } else {
                    for chunk in clean.as_bytes().chunks(84) {
                        body_lines.push(String::from_utf8_lossy(chunk).to_string());
                        if body_lines.len() >= 42 {
                            break;
                        }
                    }
                }
                if body_lines.len() >= 42 {
                    break;
                }
            }
        }

        let bates_esc = esc(prod_bates);
        let conf_lines: Vec<String> = conf_stamp
            .lines()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty())
            .take(4)
            .collect();

        let mut stream = String::new();
        stream.push_str("0.08 0.10 0.14 rg\n");
        stream.push_str("BT\n/F1 9 Tf\n42 744 Td\n13.5 TL\n");
        for (i, line) in body_lines.iter().enumerate() {
            let escaped = esc(line);
            if i == 0 {
                stream.push_str(&format!("({}) Tj\n", escaped));
            } else {
                stream.push_str(&format!("T* ({}) Tj\n", escaped));
            }
        }
        stream.push_str("ET\n");

        let line_h = stamp_pt * 1.25;
        let rule_y = 28.0 + (conf_lines.len().max(1) as f32 * line_h) + 12.0;
        stream.push_str(&format!("0.70 0.74 0.80 RG 0.75 w 42 {:.1} m 570 {:.1} l S\n", rule_y, rule_y));

        // Bottom-Left: Up to 4 stacked confidentiality lines
        stream.push_str("0.10 0.12 0.16 rg\n");
        let num_conf = conf_lines.len();
        for (idx, line) in conf_lines.iter().enumerate() {
            let ly = 26.0 + ((num_conf - 1 - idx) as f32 * line_h);
            stream.push_str(&format!(
                "BT\n/F2 {:.1} Tf\n42 {:.1} Td\n({}) Tj\nET\n",
                stamp_pt,
                ly,
                esc(line)
            ));
        }

        // Bottom-Right: Clean right-aligned Bates stamp
        let approx_w = (prod_bates.len() as f32) * stamp_pt * 0.60;
        let bx = (570.0 - approx_w).max(320.0);
        stream.push_str(&format!(
            "BT\n/F2 {:.1} Tf\n{:.1} 26 Td\n({}) Tj\nET\n",
            stamp_pt, bx, bates_esc
        ));

        let obj1 = "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n";
        let obj2 = "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n";
        let obj3 = "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R /F2 6 0 R >> >> /Contents 5 0 R >>\nendobj\n";
        let obj4 = "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n";
        let obj5 = format!(
            "5 0 obj\n<< /Length {} >>\nstream\n{}endstream\nendobj\n",
            stream.len(),
            stream
        );
        let obj6 = format!(
            "6 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont {} >>\nendobj\n",
            pdf_stamp_font
        );

        let mut pdf = Vec::new();
        pdf.extend_from_slice(b"%PDF-1.4\n");
        let mut offsets = Vec::new();
        for obj in [obj1, obj2, obj3, obj4, obj5.as_str(), obj6.as_str()] {
            offsets.push(pdf.len());
            pdf.extend_from_slice(obj.as_bytes());
        }
        let xref_pos = pdf.len();
        pdf.extend_from_slice(b"xref\n0 7\n0000000000 65535 f \n");
        for off in offsets {
            pdf.extend_from_slice(format!("{:010} 00000 n \n", off).as_bytes());
        }
        pdf.extend_from_slice(
            format!(
                "trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n{}\n%%EOF\n",
                xref_pos
            )
            .as_bytes(),
        );
        pdf
    }

    fn csv_escape(val: &str) -> String {
        let clean = val.replace(['\r', '\n'], " ");
        if clean.contains(',') || clean.contains('"') {
            format!("\"{}\"", clean.replace('"', "\"\""))
        } else {
            clean
        }
    }

    /// Exports a standard EDRM Production Metadata CSV load file for a production set.
    pub fn export_production_csv(&self, prod_id: &str, image_format: &str) -> Result<String> {
        let img_ext = if image_format.eq_ignore_ascii_case("pdf") {
            "pdf"
        } else {
            "tif"
        };
        let (conf_stamp, items): (String, Vec<(String, String, String, String)>) = {
            let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
            let conf: String = conn.query_row(
                "SELECT confidentiality_stamp FROM production_sets WHERE prod_id = ?1",
                params![prod_id],
                |r| r.get(0),
            )?;
            let mut stmt = conn.prepare(
                "SELECT doc_id, bates_number, file_ext, render_mode FROM production_items WHERE prod_id = ?1 ORDER BY item_id ASC",
            )?;
            let rows = stmt
                .query_map(params![prod_id], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
                })?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            (conf, rows)
        };

        let mut out = String::from("BEGDOC,ENDDOC,BEGATTACH,ENDATTACH,CONTROL_NUMBER,CUSTODIAN,AUTHOR,SUBJECT,SENT_DATE,FILENAME,MAGIC_TYPE,MD5,SHA256,CONFIDENTIALITY,NATIVE_LINK,TEXT_LINK,IMAGE_LINK\r\n");
        for (doc_id, bates, ext, mode) in items {
            if let Some((doc, _)) = self.get_document(&doc_id)? {
                let clean_ext = if ext.is_empty() { "bin" } else { ext.as_str() };
                let img_dir = if mode == "SLIPSHEETED" { "SLIPSHEETS" } else { "IMAGES" };
                let cols = [
                    bates.clone(),
                    bates.clone(),
                    bates.clone(),
                    bates.clone(),
                    doc.control_number.clone(),
                    doc.custodian.clone(),
                    doc.author.clone(),
                    doc.subject.clone(),
                    doc.sent_date.clone(),
                    doc.filename.clone(),
                    doc.magic_file_type.clone(),
                    doc.md5.clone(),
                    doc.sha256.clone(),
                    conf_stamp.clone(),
                    format!("NATIVES\\{}.{}", bates, clean_ext),
                    format!("TEXT\\{}.txt", bates),
                    format!("{}\\{}.{}", img_dir, bates, img_ext),
                ];
                out.push_str(
                    &cols
                        .iter()
                        .map(|c| Self::csv_escape(c))
                        .collect::<Vec<_>>()
                        .join(","),
                );
                out.push_str("\r\n");
            }
        }
        Ok(out)
    }

    /// Assembles a complete downloadable ZIP production deliverable (NATIVES/, TEXT/, IMAGES/ stamped .TIF default or .PDF option, DATA/ CSV + DAT + OPT + MANIFEST).
    pub fn export_production_package_zip(
        &self,
        prod_id: &str,
        image_format: &str,
    ) -> Result<(String, Vec<u8>)> {
        use std::io::Write;
        let use_pdf = image_format.eq_ignore_ascii_case("pdf");
        let img_ext = if use_pdf { "pdf" } else { "tif" };
        let (ticket_id, matter_code, prod_name, conf_stamp, stamp_font, stamp_font_size, counsel_qc_by, items): (
            String,
            String,
            String,
            String,
            String,
            i64,
            Option<String>,
            Vec<(String, String, String, String, String)>,
        ) = {
            let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
            let (tkt, mc, pname, conf, sfont, ssize, qc): (String, String, String, String, String, i64, Option<String>) = conn.query_row(
                "SELECT ticket_id, matter_code, prod_name, confidentiality_stamp, COALESCE(stamp_font, 'Arial'), COALESCE(stamp_font_size, 10), counsel_qc_by FROM production_sets WHERE prod_id = ?1",
                params![prod_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)),
            )?;
            let mut stmt = conn.prepare(
                "SELECT doc_id, bates_number, file_ext, render_mode, slipsheet_reason FROM production_items WHERE prod_id = ?1 ORDER BY item_id ASC",
            )?;
            let rows = stmt
                .query_map(params![prod_id], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
                })?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            (tkt, mc, pname, conf, sfont, ssize, qc, rows)
        };

        let csv_content = self.export_production_csv(prod_id, img_ext)?;
        let opt_content = self.export_production_opt(prod_id, img_ext)?;

        let q = '\u{00FE}';
        let sep = '\u{0014}';
        let dat_headers = [
            "BEGDOC", "ENDDOC", "BEGATTACH", "ENDATTACH", "CUSTODIAN", "AUTHOR", "SUBJECT",
            "SENT_DATE", "FILENAME", "MD5", "SHA256", "CONFIDENTIALITY", "NATIVE_LINK",
            "TEXT_LINK", "IMAGE_LINK",
        ];
        let mut dat_content = dat_headers
            .iter()
            .map(|c| format!("{q}{c}{q}"))
            .collect::<Vec<_>>()
            .join(&sep.to_string())
            + "\r\n";

        let mut cursor = std::io::Cursor::new(Vec::new());
        {
            let mut zip = zip::ZipWriter::new(&mut cursor);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);

            let mut manifest = format!(
                "TRACER DISCOVERY -- CERTIFIED PRODUCTION DELIVERABLE\r\nProduction ID: {}\r\nProduction Name: {}\r\nMatter: #{}\r\nDesk Ticket: {}\r\nImage Format: {}\r\nConfidentiality Stamp: {}\r\nCounsel Pre-Production QC: {}\r\nGenerated UTC: {}\r\nTotal Documents: {}\r\n\r\nITEMS:\r\n",
                prod_id,
                prod_name,
                matter_code,
                ticket_id,
                if use_pdf { "Stamped PDF (.pdf)" } else { "Single-Page 300 DPI TIFF (.tif)" },
                conf_stamp,
                counsel_qc_by.as_deref().unwrap_or("Pending"),
                Utc::now().to_rfc3339(),
                items.len()
            );

            for (doc_id, bates, ext, mode, slip_reason) in &items {
                if let Some((doc, text)) = self.get_document(doc_id)? {
                    let clean_ext = if ext.is_empty() { "bin" } else { ext.as_str() };
                    let native_bytes = std::fs::read(self.blobs_dir.join(&doc.sha256))
                        .unwrap_or_else(|_| text.as_bytes().to_vec());
                    let img_dir = if mode == "SLIPSHEETED" { "SLIPSHEETS" } else { "IMAGES" };
                    let stamped_image = if use_pdf {
                        Self::build_stamped_production_pdf(
                            &doc,
                            bates,
                            &conf_stamp,
                            &stamp_font,
                            stamp_font_size,
                            slip_reason,
                            &text,
                        )
                    } else {
                        tiff_render::build_stamped_production_tiff(
                            &doc,
                            bates,
                            &conf_stamp,
                            &stamp_font,
                            stamp_font_size,
                            slip_reason,
                            &text,
                        )
                    };

                    zip.start_file(format!("NATIVES/{}.{}", bates, clean_ext), opts)?;
                    zip.write_all(&native_bytes)?;

                    zip.start_file(format!("TEXT/{}.txt", bates), opts)?;
                    zip.write_all(text.as_bytes())?;

                    zip.start_file(format!("{}/{}.{}", img_dir, bates, img_ext), opts)?;
                    zip.write_all(&stamped_image)?;

                    let vals = [
                        bates.clone(),
                        bates.clone(),
                        bates.clone(),
                        bates.clone(),
                        doc.custodian.clone(),
                        doc.author.clone(),
                        doc.subject.clone(),
                        doc.sent_date.clone(),
                        doc.filename.clone(),
                        doc.md5.clone(),
                        doc.sha256.clone(),
                        conf_stamp.clone(),
                        format!("NATIVES\\{}.{}", bates, clean_ext),
                        format!("TEXT\\{}.txt", bates),
                        format!("{}\\{}.{}", img_dir, bates, img_ext),
                    ];
                    dat_content.push_str(
                        &vals
                            .iter()
                            .map(|v| format!("{q}{}{q}", v.replace(['\r', '\n'], " ")))
                            .collect::<Vec<_>>()
                            .join(&sep.to_string()),
                    );
                    dat_content.push_str("\r\n");

                    manifest.push_str(&format!(
                        "- {} | {} | Custodian: {} | MD5: {} | SHA-256: {}\r\n",
                        bates, doc.filename, doc.custodian, doc.md5, doc.sha256
                    ));
                }
            }

            zip.start_file(format!("DATA/{}_METADATA.csv", prod_id), opts)?;
            zip.write_all(csv_content.as_bytes())?;

            zip.start_file(format!("DATA/{}_CONCORDANCE.dat", prod_id), opts)?;
            zip.write_all(dat_content.as_bytes())?;

            zip.start_file(format!("DATA/{}_OPTICON.opt", prod_id), opts)?;
            zip.write_all(opt_content.as_bytes())?;

            zip.start_file("PRODUCTION_MANIFEST.txt", opts)?;
            zip.write_all(manifest.as_bytes())?;

            zip.finish()?;
        }

        Ok((format!("{}_DELIVERABLE.zip", prod_id), cursor.into_inner()))
    }

    pub fn record_login_event(
        &self,
        email: &str,
        display_name: &str,
        role: &str,
        client_ip: &str,
        user_agent: &str,
        outcome: &str,
        reason: &str,
    ) -> Result<()> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        conn.execute(
            r#"CREATE TABLE IF NOT EXISTS login_audit_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts TEXT NOT NULL,
                email TEXT NOT NULL,
                display_name TEXT NOT NULL,
                role TEXT NOT NULL,
                client_ip TEXT NOT NULL,
                user_agent TEXT NOT NULL,
                outcome TEXT NOT NULL,
                reason TEXT NOT NULL
            )"#,
            [],
        )?;
        conn.execute(
            "INSERT INTO login_audit_log (ts, email, display_name, role, client_ip, user_agent, outcome, reason) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![Utc::now().to_rfc3339(), email, display_name, role, client_ip, user_agent, outcome, reason],
        )?;
        Ok(())
    }

    /// Failed sign-ins in the window as `(from_this_ip, for_this_email)`. Attempts that were
    /// refused by the rate limiter itself are not counted, so a blocked client cannot keep
    /// extending its own (or someone else's) lockout.
    pub fn count_recent_failed_logins(&self, email: &str, client_ip: &str, window_secs: i64) -> Result<(i64, i64)> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        conn.execute(
            r#"CREATE TABLE IF NOT EXISTS login_audit_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts TEXT NOT NULL,
                email TEXT NOT NULL,
                display_name TEXT NOT NULL,
                role TEXT NOT NULL,
                client_ip TEXT NOT NULL,
                user_agent TEXT NOT NULL,
                outcome TEXT NOT NULL,
                reason TEXT NOT NULL
            )"#,
            [],
        )?;
        let cutoff = (Utc::now() - chrono::Duration::seconds(window_secs)).to_rfc3339();
        let counts: (i64, i64) = conn
            .query_row(
                "SELECT COALESCE(SUM(client_ip = ?2), 0), COALESCE(SUM(lower(email) = lower(?1)), 0)
                 FROM login_audit_log
                 WHERE outcome = 'Failed' AND ts >= ?3 AND reason NOT LIKE 'Rate-limited%'
                   AND (lower(email) = lower(?1) OR client_ip = ?2)",
                params![email, client_ip, cutoff],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap_or((0, 0));
        Ok(counts)
    }

    pub fn list_login_events(&self, limit: i64) -> Result<Vec<serde_json::Value>> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        conn.execute(
            r#"CREATE TABLE IF NOT EXISTS login_audit_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts TEXT NOT NULL,
                email TEXT NOT NULL,
                display_name TEXT NOT NULL,
                role TEXT NOT NULL,
                client_ip TEXT NOT NULL,
                user_agent TEXT NOT NULL,
                outcome TEXT NOT NULL,
                reason TEXT NOT NULL
            )"#,
            [],
        )?;
        let mut stmt = conn.prepare(
            "SELECT ts, email, display_name, role, client_ip, user_agent, outcome, reason FROM login_audit_log ORDER BY id DESC LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit], |r| {
            Ok(serde_json::json!({
                "ts": r.get::<_, String>(0)?,
                "email": r.get::<_, String>(1)?,
                "name": r.get::<_, String>(2)?,
                "role": r.get::<_, String>(3)?,
                "ip": r.get::<_, String>(4)?,
                "user_agent": r.get::<_, String>(5)?,
                "outcome": r.get::<_, String>(6)?,
                "reason": r.get::<_, String>(7)?,
            }))
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn list_grid_views(&self, user_email: &str) -> Result<Vec<GridView>> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let mut stmt = conn.prepare(
            r#"SELECT view_id, name, columns_json, is_global, owner_email, created_at
               FROM grid_views
               WHERE is_global = 1 OR lower(owner_email) = lower(?1)
               ORDER BY is_global DESC, created_at DESC"#,
        )?;
        let rows = stmt.query_map(params![user_email], |r| {
            Ok(GridView {
                view_id: r.get(0)?,
                name: r.get(1)?,
                columns_json: r.get(2)?,
                is_global: r.get::<_, i64>(3)? != 0,
                owner_email: r.get(4)?,
                created_at: r.get(5)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn create_grid_view(
        &self,
        owner_email: &str,
        input: CreateGridViewInput,
    ) -> Result<GridView> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let view_id = format!("VIEW-{}", &Uuid::new_v4().to_string()[..8].to_uppercase());
        let now = Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO grid_views (view_id, name, columns_json, is_global, owner_email, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                view_id,
                input.name.trim(),
                input.columns_json,
                if input.is_global { 1 } else { 0 },
                owner_email,
                now
            ],
        )?;
        Ok(GridView {
            view_id,
            name: input.name.trim().to_string(),
            columns_json: input.columns_json,
            is_global: input.is_global,
            owner_email: owner_email.to_string(),
            created_at: now,
        })
    }

    pub fn delete_grid_view(&self, view_id: &str, requester_email: &str, is_admin: bool) -> Result<bool> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let n = if is_admin {
            conn.execute("DELETE FROM grid_views WHERE view_id = ?1", params![view_id])?
        } else {
            conn.execute(
                "DELETE FROM grid_views WHERE view_id = ?1 AND lower(owner_email) = lower(?2)",
                params![view_id, requester_email],
            )?
        };
        Ok(n > 0)
    }
}

/// Cap on bytes expanded out of archives in one ingestion batch, so a small, highly compressed archive cannot
/// exhaust memory. Override with `TRACER_MAX_EXPANDED_BYTES`; default 8 GiB.
fn max_expanded_bytes() -> u64 {
    std::env::var("TRACER_MAX_EXPANDED_BYTES")
        .ok()
        .and_then(|v| v.trim().parse().ok())
        .unwrap_or(8 * 1024 * 1024 * 1024)
}

/// Read one archive member without exceeding the batch's remaining expansion budget.
/// Returns `Ok(None)` when the member would exceed it.
fn read_member_within_budget<R: Read>(reader: R, counters: &BatchCounters) -> std::io::Result<Option<Vec<u8>>> {
    let remaining = max_expanded_bytes().saturating_sub(counters.expanded_bytes);
    let mut buf = Vec::new();
    reader.take(remaining.saturating_add(1)).read_to_end(&mut buf)?;
    if buf.len() as u64 > remaining {
        return Ok(None);
    }
    Ok(Some(buf))
}

#[derive(Default)]
struct BatchCounters {
    /// The matter's culling rules, loaded once per batch.
    cull: matter_admin::CullRules,
    culled: u64,
    total_items: u64,
    processed: u64,
    deduplicated: u64,
    denisted: u64,
    ocr_queued: u64,
    quarantined: u64,
    raw_bytes: u64,
    expanded_bytes: u64,
}

// Derived from processing facts, never from reviewer coding or the 400-character preview.
fn processing_tags(bytes: usize, ocr: &str, issue: &str, pending: bool) -> Vec<String> {
    if ocr == "PURGED" { return Vec::new(); }
    let mut tags = Vec::new();
    if bytes > 5 * 1024 * 1024 { tags.push("Large Document"); }
    if pending || (bytes > 0 && !issue.is_empty()) { tags.push("Partially Indexed"); }
    if issue == "INCOMPLETE" { tags.push("Incomplete Extraction"); }
    if matches!(ocr, "QUEUED" | "QUEUED_FOR_OCR" | "OCR_EMPTY") { tags.push("OCR Required"); }
    if issue == "FAILED" || ocr == "OCR_EMPTY" { tags.push("Extraction Failed"); }
    if issue == "PASSWORD" { tags.push("Password Protected"); }
    tags.into_iter().map(String::from).collect()
}

fn map_document_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<DocumentRecord> {
    let full_text: String = row.get(22)?;
    let preview: String = full_text.chars().take(180).collect();
    let beg_bates: Option<String> = row.get(29).ok().flatten();
    Ok(DocumentRecord {
        doc_id: row.get(0)?,
        control_number: row.get(1)?,
        matter_code: row.get(2)?,
        batch_id: row.get(3)?,
        ticket_id: row.get(4)?,
        family_id: row.get(5)?,
        parent_doc_id: row.get(6)?,
        md5: row.get(7)?,
        sha256: row.get(8)?,
        filename: row.get(9)?,
        file_ext: row.get(10)?,
        magic_file_type: row.get(11)?,
        mime_type: row.get(12)?,
        custodian: row.get(13)?,
        author: row.get(14)?,
        subject: row.get(15)?,
        sent_date: row.get(16)?,
        review_status: row.get(17)?,
        privilege_tag: row.get(18)?,
        responsiveness: row.get(19)?,
        processing_tags: processing_tags(row.get::<_, i64>(32)? as usize, &row.get::<_, String>(20)?, &row.get::<_, String>(33)?, row.get(34)?),
        ocr_status: row.get(20)?,
        byte_size: row.get(21)?,
        text_preview: preview,
        ingested_at: row.get(23)?,
        unique_id: row.get(24).unwrap_or(0),
        published_to_review: row.get::<_, i64>(25).unwrap_or(0) != 0,
        production_tag: row.get(26).unwrap_or_default(),
        issue_tags: row.get(27).unwrap_or_default(),
        reviewer_notes: row.get(28).unwrap_or_default(),
        beg_bates: beg_bates.clone(),
        end_bates: beg_bates,
        production_set: row.get(30).ok().flatten(),
        confidentiality: row.get(31).ok().flatten(),
    })
}

fn md5_hex(bytes: &[u8]) -> String {
    let mut hasher = Md5::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

/// Magic-byte True File Type Identification (does not blindly trust filename extensions).
pub fn detect_magic_file_type(bytes: &[u8], ext: &str) -> &'static str {
    if bytes.starts_with(&[0x50, 0x4B, 0x03, 0x04]) || bytes.starts_with(&[0x50, 0x4B, 0x05, 0x06]) {
        return "ZIP Archive";
    }
    if bytes.len() > 262 && &bytes[257..262] == b"ustar" {
        return "TAR Archive";
    }
    if bytes.starts_with(&[0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C]) {
        return "7-Zip Archive";
    }
    if bytes.starts_with(b"%PDF-") {
        return "PDF Document";
    }
    if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
        return "PNG Image";
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return "JPEG Image";
    }
    if bytes.starts_with(b"II*\0") || bytes.starts_with(b"MM\0*") {
        return "TIFF Image";
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return "GIF Image";
    }
    if bytes.starts_with(b"BM") && bytes.len() > 14 {
        return "BMP Image";
    }
    if bytes.starts_with(b"!BDN") {
        return "Outlook PST/OST";
    }
    if bytes.starts_with(&[0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]) {
        return "OLE2 Compound (MSG/DOC/XLS)";
    }
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        let brand = &bytes[8..12];
        if matches!(brand, b"heic" | b"heix" | b"hevc" | b"mif1" | b"msf1") || matches!(ext, "heic" | "heif") {
            return "HEIC/HEIF Image";
        }
        return match ext {
            "mov" => "QuickTime Video (MOV)",
            "m4a" => "MPEG-4 Audio (M4A)",
            _ => "MP4 Video",
        };
    }
    if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        return "WebP Image";
    }
    if bytes.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        return if ext == "webm" { "WebM Video" } else { "Matroska Video (MKV)" };
    }
    if bytes.starts_with(b"ID3") || (bytes.len() >= 2 && bytes[0] == 0xFF && (bytes[1] & 0xE0) == 0xE0) {
        return "MP3 Audio";
    }
    if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WAVE" {
        return "WAV Audio";
    }
    if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"AVI " {
        return "AVI Video";
    }
    if bytes.starts_with(b"OggS") {
        return if ext == "ogv" { "OGG Video" } else { "OGG Audio" };
    }
    if bytes.starts_with(b"fLaC") {
        return "FLAC Audio";
    }
    if bytes.starts_with(&[0x30, 0x26, 0xB2, 0x75, 0x8E, 0x66, 0xCF, 0x11]) {
        return if ext == "wma" { "Windows Media Audio (WMA)" } else { "Windows Media Video (WMV)" };
    }
    if bytes.starts_with(b"#!AMR") {
        return "AMR Mobile Audio";
    }
    if bytes.starts_with(b"{\\rtf") {
        return "Rich Text Format (RTF)";
    }
    if bytes.starts_with(b"SQLite format 3\0") {
        return "SQLite Database";
    }
    if bytes.starts_with(b"Rar!\x1A\x07") {
        return "RAR Archive";
    }
    if bytes.starts_with(&[0x1F, 0x8B]) {
        return "GZIP Archive";
    }
    if bytes.starts_with(b"BZh") {
        return "BZIP2 Archive";
    }
    if bytes.starts_with(&[0xFD, 0x37, 0x7A, 0x58, 0x5A, 0x00]) {
        return "XZ Archive";
    }
    if bytes.len() > 262 && &bytes[257..262] == b"ustar" {
        return "TAR Archive";
    }
    if bytes.starts_with(b"EVF\x09\x0D\x0A\xFF\x00") {
        return "EnCase Forensic Image (E01)";
    }
    if bytes.starts_with(b"AC10") {
        return "AutoCAD Drawing (DWG)";
    }
    if bytes.starts_with(b"8BPS") {
        return "Adobe Photoshop (PSD)";
    }
    if bytes.starts_with(b"PAR1") {
        return "Apache Parquet Dataset";
    }
    if bytes.starts_with(b"%!PS-") {
        return "PostScript / EPS";
    }
    if bytes.starts_with(b"BEGIN:VCARD") {
        return "vCard Contact (VCF)";
    }
    if bytes.starts_with(b"BEGIN:VCALENDAR") {
        return "iCalendar Invite (ICS)";
    }
    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(4096)]);
    if (head.contains("From:") && head.contains("Subject:")) || ext == "eml" {
        return "RFC822 Email";
    }
    if bytes.iter().take(512).all(|b| *b == 9 || *b == 10 || *b == 13 || (*b >= 32 && *b <= 126)) {
        return "Plain Text";
    }
    "Binary / Unknown"
}

fn file_extension(name: &str) -> String {
    Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

fn run_image_ocr_bytes(ext: &str, bytes: &[u8]) -> (String, &'static str) {
    let safe_ext = if ext.is_empty() { "img" } else { ext };
    let tmp_path = std::env::temp_dir().join(format!("tracer_ocr_{}.{}", Uuid::new_v4(), safe_ext));
    if fs::write(&tmp_path, bytes).is_err() {
        return (String::new(), "QUEUED");
    }
    let out = std::process::Command::new("tesseract")
        .arg(&tmp_path)
        .arg("stdout")
        .arg("-l")
        .arg("eng")
        .output();
    let _ = fs::remove_file(&tmp_path);
    match out {
        Ok(o) if o.status.success() => {
            let txt = String::from_utf8_lossy(&o.stdout).trim().to_string();
            if txt.is_empty() {
                (String::new(), "OCR_EMPTY")
            } else {
                (txt, "OCR_COMPLETED")
            }
        }
        _ => (String::new(), "QUEUED"),
    }
}

fn strip_xml_to_text(xml: &str) -> String {
    let mut out = String::with_capacity(xml.len() / 2);
    let mut in_tag = false;
    let mut tag_buf = String::new();
    for ch in xml.chars() {
        if ch == '<' {
            in_tag = true;
            tag_buf.clear();
        } else if ch == '>' {
            in_tag = false;
            let t = tag_buf.trim().to_ascii_lowercase();
            if t.starts_with("/w:p")
                || t.starts_with("w:br")
                || t.starts_with("/row")
                || t.starts_with("/a:p")
                || t.starts_with("/text:p")
            {
                out.push('\n');
            } else if t.starts_with("w:tab") || t.starts_with("/c") {
                out.push('\t');
            }
        } else if in_tag {
            if tag_buf.len() < 24 {
                tag_buf.push(ch);
            }
        } else {
            out.push(ch);
        }
    }
    out.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .lines()
        .map(|l| l.trim_end())
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string()
}

fn strip_rtf_to_plain_text(rtf: &str) -> String {
    let chars: Vec<char> = rtf.chars().collect();
    let n = chars.len();
    let mut out = String::new();
    let mut i = 0usize;
    let mut depth = 0i32;
    let mut ignore_depth = -1i32;
    let skip_dests = [
        "fonttbl", "colortbl", "stylesheet", "info", "pict", "object",
        "header", "footer", "fldinst", "xmlnstbl", "listtable", "rsidtbl", "generator",
    ];
    while i < n {
        let ch = chars[i];
        if ch == '{' {
            depth += 1;
            if ignore_depth < 0 {
                let ahead: String = chars[i + 1..(i + 32).min(n)].iter().collect();
                if ahead.starts_with("\\*\\") {
                    ignore_depth = depth;
                } else if let Some(rest) = ahead.strip_prefix('\\') {
                    let word: String = rest.chars().take_while(|c| c.is_ascii_alphabetic()).collect();
                    let wl = word.to_ascii_lowercase();
                    if skip_dests.contains(&wl.as_str()) {
                        ignore_depth = depth;
                    }
                }
            }
            i += 1;
        } else if ch == '}' {
            if depth == ignore_depth {
                ignore_depth = -1;
            }
            depth = (depth - 1).max(0);
            i += 1;
        } else if ch == '\\' {
            i += 1;
            if i >= n {
                break;
            }
            let next = chars[i];
            if next == '\\' || next == '{' || next == '}' {
                if ignore_depth < 0 {
                    out.push(next);
                }
                i += 1;
            } else if next == '\'' && i + 2 < n {
                let hex: String = chars[i + 1..i + 3].iter().collect();
                if ignore_depth < 0 {
                    if let Ok(b) = u8::from_str_radix(&hex, 16) {
                        out.push(b as char);
                    }
                }
                i += 3;
            } else if next == '~' {
                if ignore_depth < 0 {
                    out.push(' ');
                }
                i += 1;
            } else if next == '\n' || next == '\r' {
                if ignore_depth < 0 {
                    out.push('\n');
                }
                i += 1;
            } else if next.is_ascii_alphabetic() {
                let mut word = String::new();
                while i < n && chars[i].is_ascii_alphabetic() {
                    word.push(chars[i]);
                    i += 1;
                }
                let mut num = String::new();
                if i < n && (chars[i] == '-' || chars[i].is_ascii_digit()) {
                    num.push(chars[i]);
                    i += 1;
                    while i < n && chars[i].is_ascii_digit() {
                        num.push(chars[i]);
                        i += 1;
                    }
                }
                if i < n && chars[i] == ' ' {
                    i += 1;
                }
                if ignore_depth < 0 {
                    let wl = word.to_ascii_lowercase();
                    if matches!(wl.as_str(), "par" | "line" | "row" | "page" | "sect") {
                        out.push('\n');
                    } else if matches!(wl.as_str(), "tab" | "cell") {
                        out.push('\t');
                    } else if wl == "u" {
                        if let Ok(mut cp) = num.parse::<i32>() {
                            if cp < 0 {
                                cp += 65536;
                            }
                            if let Some(uch) = char::from_u32(cp as u32) {
                                if cp >= 32 {
                                    out.push(uch);
                                }
                            }
                            if i < n && chars[i] == '?' {
                                i += 1;
                            }
                        }
                    }
                }
            } else {
                i += 1;
            }
        } else if ch == '\r' || ch == '\n' {
            i += 1;
        } else {
            if ignore_depth < 0 {
                out.push(ch);
            }
            i += 1;
        }
    }
    out.trim().to_string()
}

/// Most text read from any single XML part of an Office/OpenDocument file.
const OFFICE_XML_PART_LIMIT: u64 = 64 * 1024 * 1024;
/// Most text read across all XML parts of one Office/OpenDocument file.
const OFFICE_XML_TOTAL_LIMIT: u64 = 256 * 1024 * 1024;

/// A ZIP member's name. Names that are not valid UTF-8 are kept (lossily)
/// rather than dropped, so the member still appears in the evidence record.
fn zip_entry_name<R: Read + ?Sized>(entry: &zip::read::ZipFile<'_, R>) -> String {
    match entry.name() {
        Ok(name) => name.into_owned(),
        Err(_) => String::from_utf8_lossy(entry.name_raw()).into_owned(),
    }
}

fn extract_office_or_pdf_text(ext: &str, magic_type: &str, bytes: &[u8]) -> (String, &'static str, &'static str) {
    // 1. PDF: run pdftotext, falling back to pdftoppm + tesseract for image-only scanned PDFs
    if ext == "pdf" || magic_type == "PDF Document" || bytes.starts_with(b"%PDF-") {
        if !bytes.starts_with(b"%PDF-") {
            if let Ok(utf8) = std::str::from_utf8(bytes) {
                return (utf8.trim().to_string(), "NOT_REQUIRED", "");
            }
            return (String::new(), "QUEUED", "");
        }
        return pdf_text::extract(bytes);
    }

    // 2. OpenXML / OpenDocument ZIP containers (.docx, .xlsx, .pptx, .odt, .ods, .odp)
    if bytes.starts_with(b"PK\x03\x04") {
        if let Ok(mut z) = zip::ZipArchive::new(Cursor::new(bytes)) {
            let mut parts = Vec::new();
            // A crafted document can declare a tiny compressed part that expands to
            // gigabytes when decompressed. Cap what we decompress per part and per document.
            let mut budget = OFFICE_XML_TOTAL_LIMIT;
            let mut issue = "";
            let mut found = false;
            for i in 0..z.len() {
                let f = match z.by_index(i) {
                    Ok(f) => f,
                    Err(err) => {
                        let message = err.to_string().to_lowercase();
                        if message.contains("password") || message.contains("encrypted") {
                            return (String::new(), "NOT_REQUIRED", "PASSWORD");
                        }
                        issue = "INCOMPLETE";
                        continue;
                    }
                };
                let name = zip_entry_name(&f);
                if name == "word/document.xml"
                    || name == "xl/sharedStrings.xml"
                    || (name.starts_with("ppt/slides/slide") && name.ends_with(".xml"))
                    || name == "content.xml"
                {
                    found = true;
                    let limit = budget.min(OFFICE_XML_PART_LIMIT);
                    let mut raw = Vec::new();
                    // A one-byte probe distinguishes an exact fit from a truncated part.
                    let read = f.take(limit + 1).read_to_end(&mut raw);
                    if read.is_err() || raw.len() as u64 > limit { issue = "INCOMPLETE"; }
                    raw.truncate(limit as usize);
                    budget = budget.saturating_sub(raw.len() as u64);
                    if read.is_ok() {
                        let cleaned = strip_xml_to_text(&String::from_utf8_lossy(&raw));
                        if !cleaned.is_empty() {
                            parts.push(cleaned);
                        }
                    }
                }
            }
            if !found || (parts.is_empty() && !issue.is_empty()) { issue = "FAILED"; }
            return (parts.join("\n\n"), "NOT_REQUIRED", issue);
        }
        return (String::new(), "NOT_REQUIRED", "FAILED");
    }

    // 3. Plain UTF-8 text (e.g. text-based .xls/.doc templates)
    if let Ok(utf8) = std::str::from_utf8(bytes) {
        return (utf8.trim().to_string(), "NOT_REQUIRED", "");
    }

    // 4. Legacy OLE2 Office binaries (.doc, .xls, .ppt): use catdoc / xls2csv / catppt when installed
    let tool = match ext {
        "xls" => "xls2csv",
        "ppt" => "catppt",
        _ => "catdoc",
    };
    let tmp_path = std::env::temp_dir().join(format!("tracer_ole_{}.{}", Uuid::new_v4(), ext));
    if fs::write(&tmp_path, bytes).is_ok() {
        if let Ok(o) = std::process::Command::new(tool).arg(&tmp_path).output() {
            let _ = fs::remove_file(&tmp_path);
            if o.status.success() {
                let txt = String::from_utf8_lossy(&o.stdout).trim().to_string();
                if !txt.is_empty() {
                    return (txt, "NOT_REQUIRED", "");
                }
            }
        } else {
            let _ = fs::remove_file(&tmp_path);
        }
    }

    // 5. Fallback printable ASCII extraction (never prepending internal filenames or paths)
    let ascii_runs: String = bytes
        .split(|b| !(*b == b'\n' || *b == b'\r' || *b == b'\t' || (*b >= 32 && *b <= 126)))
        .map(|seg| String::from_utf8_lossy(seg).trim().to_string())
        .filter(|s| s.len() >= 6 && s.chars().filter(|c| c.is_ascii_alphabetic()).count() >= 3)
        .take(400)
        .collect::<Vec<_>>()
        .join("\n");
    let issue = if ascii_runs.is_empty() { "FAILED" } else { "INCOMPLETE" };
    (ascii_runs, "NOT_REQUIRED", issue)
}

fn mime_for_ext(ext: &str) -> &'static str {
    match ext {
        "eml" => "message/rfc822",
        "txt" | "log" | "md" | "dat" | "opt" | "lfp" | "yaml" | "yml" => "text/plain",
        "csv" => "text/csv",
        "tsv" => "text/tab-separated-values",
        "json" => "application/json",
        "html" | "htm" => "text/html",
        "xml" => "application/xml",
        "rtf" => "application/rtf",
        "vcf" => "text/vcard",
        "ics" => "text/calendar",
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "tif" | "tiff" => "image/tiff",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "webp" => "image/webp",
        "heic" | "heif" => "image/heic",
        "svg" => "image/svg+xml",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "avi" => "video/x-msvideo",
        "mkv" => "video/x-matroska",
        "wmv" => "video/x-ms-wmv",
        "ogv" => "video/ogg",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "m4a" => "audio/mp4",
        "flac" => "audio/flac",
        "aac" => "audio/aac",
        "wma" => "audio/x-ms-wma",
        "amr" => "audio/amr",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        _ => "application/octet-stream",
    }
}

fn extract_eml_body(
    mail: &mailparse::ParsedMail<'_>,
    attachments: &mut Vec<(String, Vec<u8>)>,
) -> String {
    if mail.subparts.is_empty() {
        let disp = mail.get_content_disposition();
        if disp.disposition == mailparse::DispositionType::Attachment {
            if let Some(fname) = disp.params.get("filename") {
                if let Ok(raw) = mail.get_body_raw() {
                    attachments.push((fname.clone(), raw));
                }
            }
            return String::new();
        }
        return mail.get_body().unwrap_or_default();
    }

    let mut combined = String::new();
    for part in &mail.subparts {
        let disp = part.get_content_disposition();
        if disp.disposition == mailparse::DispositionType::Attachment {
            let fname = disp
                .params
                .get("filename")
                .cloned()
                .unwrap_or_else(|| "attachment.txt".into());
            if let Ok(raw) = part.get_body_raw() {
                attachments.push((fname, raw));
            }
        } else {
            let chunk = extract_eml_body(part, attachments);
            if !chunk.is_empty() {
                if !combined.is_empty() {
                    combined.push('\n');
                }
                combined.push_str(&chunk);
            }
        }
    }
    combined
}

fn self_count_batch(docs: &[DocumentRecord], batch: &str, scoped: Option<&str>) -> usize {
    match scoped {
        Some(sc) if sc != batch => 0,
        _ => docs.iter().filter(|d| d.batch_id == batch).count(),
    }
}

fn eca_doc_day(d: &DocumentRecord) -> Option<chrono::NaiveDate> {
    matter_admin::parse_sent_day(&d.sent_date)
}

/// Documents with no readable date are kept (never silently dropped by a date filter).
fn eca_date_ok(d: &DocumentRecord, from: Option<chrono::NaiveDate>, to: Option<chrono::NaiveDate>) -> bool {
    if from.is_none() && to.is_none() {
        return true;
    }
    match eca_doc_day(d) {
        None => true,
        Some(day) => from.map_or(true, |f| day >= f) && to.map_or(true, |t| day <= t),
    }
}

fn eca_filter_dates(f: &EcaFilter) -> Result<(Option<chrono::NaiveDate>, Option<chrono::NaiveDate>)> {
    let parse = |v: &Option<String>, what: &str| -> Result<Option<chrono::NaiveDate>> {
        match v.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            None => Ok(None),
            Some(s) => chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d")
                .map(Some)
                .map_err(|_| anyhow!("{what} must look like 2024-03-31.")),
        }
    };
    Ok((parse(&f.date_from, "The start date")?, parse(&f.date_to, "The end date")?))
}

/// The rule for sending a document to the production queue: a reviewer has finished it,
/// called it responsive, and it is not (or not yet decided to be) privileged.
pub fn production_blockers_for(review_status: &str, responsiveness: &str, privilege_tag: &str) -> Vec<String> {
    let mut out = Vec::new();
    if !review_status.trim().eq_ignore_ascii_case("reviewed") {
        out.push("Review status must be Reviewed".to_string());
    }
    let resp = responsiveness.trim().to_ascii_lowercase();
    if resp != "responsive" && resp != "hot doc" {
        out.push("Responsiveness must be Responsive or Hot Doc".to_string());
    }
    let privilege = privilege_tag.trim().to_ascii_lowercase();
    if !(privilege.is_empty() || privilege == "none" || privilege == "confidential") {
        out.push(format!("Privilege tag \"{}\" must be resolved first", privilege_tag.trim()));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn zip_with(entries: &[(&str, &[u8])], method: zip::CompressionMethod) -> Vec<u8> {
        use std::io::Write;
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut cursor);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(method)
                .large_file(true);
            for (name, data) in entries {
                zw.start_file(*name, opts).unwrap();
                zw.write_all(data).unwrap();
            }
            zw.finish().unwrap();
        }
        cursor.into_inner()
    }

    #[test]
    fn production_gate_needs_reviewed_responsive_and_no_open_privilege() {
        assert!(production_blockers_for("Reviewed", "Responsive", "None").is_empty());
        assert!(production_blockers_for("Reviewed", "Hot Doc", "Confidential").is_empty());
        assert_eq!(production_blockers_for("Unreviewed", "Responsive", "None").len(), 1);
        assert_eq!(production_blockers_for("Reviewed", "Pending", "None").len(), 1);
        assert_eq!(production_blockers_for("Reviewed", "Non-Responsive", "None").len(), 1);
        assert_eq!(production_blockers_for("Reviewed", "Responsive", "Potentially Privileged").len(), 1);
        assert_eq!(production_blockers_for("Reviewed", "Responsive", "Work Product").len(), 1);
        assert_eq!(production_blockers_for("Unreviewed", "Pending", "Attorney-Client Privileged").len(), 3);
    }

    #[test]
    fn office_text_extraction_reads_normal_documents() {
        let xml = b"<w:document><w:body><w:p><w:r><w:t>Privileged and confidential</w:t></w:r></w:p></w:body></w:document>";
        let docx = zip_with(&[("word/document.xml", xml)], zip::CompressionMethod::Deflated);
        let (text, status, issue) = extract_office_or_pdf_text("docx", "docx", &docx);
        assert_eq!(status, "NOT_REQUIRED");
        assert_eq!(issue, "");
        assert!(text.contains("Privileged and confidential"), "got: {text:?}");
    }

    #[test]
    fn office_text_extraction_caps_oversized_parts() {
        // ~80 MiB of text that deflates to well under 1 MiB: a small upload that
        // used to be read into memory in full.
        let huge = vec![b'a'; (OFFICE_XML_PART_LIMIT + 16 * 1024 * 1024) as usize];
        let docx = zip_with(&[("word/document.xml", &huge)], zip::CompressionMethod::Deflated);
        assert!(docx.len() < 2 * 1024 * 1024, "fixture should be a small compressed file, was {} bytes", docx.len());
        drop(huge);
        let (text, status, issue) = extract_office_or_pdf_text("docx", "docx", &docx);
        assert_eq!(status, "NOT_REQUIRED");
        assert!(
            issue == "INCOMPLETE" && text.len() as u64 <= OFFICE_XML_PART_LIMIT,
            "extracted {} bytes, limit is {}",
            text.len(),
            OFFICE_XML_PART_LIMIT
        );
    }

    #[test]
    fn zip_entry_names_survive_non_utf8_bytes() {
        let mut bytes = zip_with(&[("QQQQ.txt", b"hello")], zip::CompressionMethod::Stored);
        // Swap the ASCII name for bytes that are not valid UTF-8, in both the local
        // header and the central directory, as some legacy archivers produce.
        let mut i = 0;
        while i + 4 <= bytes.len() {
            if &bytes[i..i + 4] == b"QQQQ" {
                bytes[i..i + 4].copy_from_slice(&[0x8e, 0xe9, 0xff, 0x81]);
            }
            i += 1;
        }
        let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();
        let entry = archive.by_index(0).unwrap();
        let name = zip_entry_name(&entry);
        assert!(name.ends_with(".txt"), "got: {name:?}");
        assert_eq!(name.chars().count(), 8);
    }

    fn eml(subject: &str, date: &str) -> Vec<u8> {
        format!("From: a@example.com\r\nTo: b@example.com\r\nSubject: {subject}\r\nDate: {date}\r\n\r\nBody of {subject}\r\n")
            .into_bytes()
    }

    #[test]
    fn eca_funnel_filters_and_promote_are_logged() {
        let engine = temp_engine();
        engine
            .ingest_files("1", "MTR-E", "ops@example.com", "Alice",
                vec![
                    ("old.eml".into(), eml("old", "Sun, 05 Jan 2020 10:00:00 +0000")),
                    ("new.eml".into(), eml("new", "Thu, 10 Jun 2021 10:00:00 +0000")),
                ])
            .unwrap();
        engine
            .ingest_files("1", "MTR-E", "ops@example.com", "Bob",
                vec![("bob.eml".into(), eml("bob", "Fri, 11 Jun 2021 10:00:00 +0000"))])
            .unwrap();

        let all = engine.eca_summary(Some("MTR-E"), &EcaFilter::default()).unwrap();
        assert_eq!(all.basket.documents, 3);
        assert_eq!(all.held_documents, 3);
        assert_eq!(all.funnel.first().unwrap().documents, 3);
        assert_eq!(all.custodian_facets.len(), 2);
        assert_eq!(all.date_min.as_deref(), Some("2020-01-05"));
        assert_eq!(all.date_max.as_deref(), Some("2021-06-11"));
        assert!(all.funnel.iter().all(|s| s.documents <= 3));

        let since_2021 = EcaFilter { date_from: Some("2021-01-01".into()), ..Default::default() };
        let s = engine.eca_summary(Some("MTR-E"), &since_2021).unwrap();
        assert_eq!(s.basket.documents, 2);
        assert!(s.funnel.iter().find(|f| f.key == "dates").unwrap().active);

        let bob = EcaFilter { custodians: vec!["Bob".into()], ..Default::default() };
        assert_eq!(engine.eca_summary(Some("MTR-E"), &bob).unwrap().basket.documents, 1);

        let bad = EcaFilter { date_from: Some("last week".into()), ..Default::default() };
        assert!(engine.eca_summary(Some("MTR-E"), &bad).is_err());

        let sent = engine.eca_promote("MTR-E", &bob, "lawyer@example.com").unwrap();
        assert_eq!(sent.documents, 1);
        let after = engine.eca_summary(Some("MTR-E"), &EcaFilter::default()).unwrap();
        assert_eq!(after.held_documents, 2);
        assert_eq!(after.in_review_documents, 1);
        assert_eq!(after.promotions.len(), 1);
        assert_eq!(after.promotions[0].promoted_by, "lawyer@example.com");
        // Already sent: nothing left to send for the same selection.
        assert!(engine.eca_promote("MTR-E", &bob, "lawyer@example.com").is_err());
        // Sent documents are visible to Review.
        assert_eq!(engine.list_batches(Some("MTR-E")).unwrap().iter().filter(|b| b.published_to_review).count(), 1);

        engine.eca_promote("MTR-E", &EcaFilter::default(), "lawyer@example.com").unwrap();
        assert!(engine.list_batches(Some("MTR-E")).unwrap().iter().all(|b| b.published_to_review));
    }

    fn member_input(email: &str, view: bool, code: bool, manage: bool) -> UpsertMatterMemberInput {
        UpsertMatterMemberInput {
            email: email.into(), display_name: "Pat Example".into(), organization: "Firm".into(),
            role_label: "Reviewer".into(), can_view: view, can_code: code, can_redact: false,
            can_export_pdf: false, can_manage_users: manage, ticket_id: "1058".into(),
        }
    }

    #[test]
    fn matter_access_changes_leave_an_append_only_trail() {
        let engine = temp_engine();
        // Added, then saved again with nothing changed (no entry), then changed, then removed.
        let m = engine.upsert_matter_member("MTR-X", "admin@example.com", member_input("pat@example.com", true, false, false)).unwrap();
        engine.upsert_matter_member("MTR-X", "admin@example.com", member_input("pat@example.com", true, false, false)).unwrap();
        engine.upsert_matter_member("MTR-X", "boss@example.com", member_input("pat@example.com", true, true, true)).unwrap();
        assert!(engine.delete_matter_member("MTR-X", m.member_id, "boss@example.com").unwrap());
        // Another matter's history stays apart.
        engine.upsert_matter_member("MTR-Y", "admin@example.com", member_input("pat@example.com", true, false, false)).unwrap();

        let trail = engine.matter_access_audit("MTR-X", 50).unwrap();
        let actions: Vec<&str> = trail.iter().rev().map(|e| e.action.as_str()).collect();
        assert_eq!(actions, ["ADDED", "CHANGED", "REMOVED"]);
        let changed = trail.iter().find(|e| e.action == "CHANGED").unwrap();
        assert_eq!(changed.before_access, "view");
        assert_eq!(changed.after_access, "view, code, manage users");
        assert_eq!(changed.changed_by, "boss@example.com");
        let removed = trail.iter().find(|e| e.action == "REMOVED").unwrap();
        assert_eq!(removed.before_access, "view, code, manage users");
        assert_eq!(removed.after_access, "no access");
        assert_eq!(engine.matter_access_audit("MTR-Y", 50).unwrap().len(), 1);

        // The database itself refuses edits and deletes.
        let conn = engine.db.lock().unwrap();
        assert!(conn.execute("UPDATE matter_access_audit SET changed_by = 'x'", []).is_err());
        assert!(conn.execute("DELETE FROM matter_access_audit", []).is_err());
    }

    fn temp_engine() -> VaultEngine {
        let dir = std::env::temp_dir().join(format!("tracer-engine-test-{}", Uuid::new_v4()));
        VaultEngine::open(&dir).unwrap()
    }

    #[test]
    #[ignore = "requires Poppler and English Tesseract"]
    fn mixed_pdf_indexes_scan_after_page_25() {
        let engine = temp_engine();
        let pdf = include_bytes!("../tests/mixed-27-pages.pdf");
        engine.ingest_files("1", "MTR-A", "ops@example.com", "Test",
            vec![("mixed.pdf".into(), pdf.to_vec())]).unwrap();
        let query = SearchQuery {
            q: Some("lighthouse AND embedded".into()), matter_code: Some("MTR-A".into()),
            custodian: None, file_ext: None, review_status: None,
            privilege_tag: None, limit: None, published_only: None,
            processing_tag: None,
        };
        let docs = engine.search_documents(&query).unwrap();
        assert_eq!(docs.len(), 1);
        assert_eq!(docs[0].ocr_status, "OCR_COMPLETED");
        assert!(docs[0].processing_tags.is_empty());
    }

    #[test]
    fn processing_facts_survive_review_and_clear_on_reprocessing() {
        let engine = temp_engine();
        let docx = zip_with(&[("word/document.xml", b"<p>hello again</p>")], zip::CompressionMethod::Deflated);
        engine.ingest_files("1", "MTR-A", "ops@example.com", "Test",
            vec![("example.docx".into(), docx)]).unwrap();
        let mut query = SearchQuery {
            q: None, matter_code: Some("MTR-A".into()), custodian: None, file_ext: None,
            review_status: None, privilege_tag: None, limit: None, published_only: None,
            processing_tag: None,
        };
        let doc = engine.search_documents(&query).unwrap().pop().unwrap();
        assert!(doc.processing_tags.is_empty());
        engine.db.lock().unwrap().execute(
            "UPDATE documents SET extraction_issue='INCOMPLETE', issue_tags='Custom', text_body=?1 WHERE doc_id=?2",
            params!["x".repeat(5 * 1024 * 1024 + 1),doc.doc_id]).unwrap();
        query.q = Some("processing:Partially Indexed".into());
        let tagged = engine.search_documents(&query).unwrap();
        assert_eq!(tagged[0].processing_tags, ["Large Document", "Partially Indexed", "Incomplete Extraction"]);
        query.q = Some("hello".into());
        query.processing_tag = Some("Large Document".into());
        assert_eq!(engine.search_documents(&query).unwrap().len(), 1);
        query.processing_tag = Some("OCR Required".into());
        assert!(engine.search_documents(&query).unwrap().is_empty());
        query.processing_tag = Some("Large Document".into());
        let dat = engine.export_concordance_dat(Some("MTR-A")).unwrap();
        assert!(dat.contains("PROCESSING_TAGS") && dat.contains("Incomplete Extraction"));
        let (_, _, _, text, tags) = engine.ocr_document(&doc.doc_id).unwrap().unwrap();
        assert!(tags.is_empty() && text.contains("hello again"));
        assert!(engine.search_documents(&query).unwrap().is_empty());
        assert_eq!(engine.get_document(&doc.doc_id).unwrap().unwrap().0.issue_tags, "Custom");
    }

    #[test]
    fn processing_tags_distinguish_queued_failed_and_protected() {
        assert!(processing_tags(5 * 1024 * 1024, "NOT_REQUIRED", "", false).is_empty());
        assert_eq!(processing_tags(0, "QUEUED", "", false), ["OCR Required"]);
        assert_eq!(processing_tags(0, "OCR_EMPTY", "", false), ["OCR Required", "Extraction Failed"]);
        assert_eq!(processing_tags(0, "NOT_REQUIRED", "PASSWORD", false), ["Password Protected"]);
        assert_eq!(processing_tags(4, "NOT_REQUIRED", "", true), ["Partially Indexed"]);
        assert!(processing_tags(0, "PURGED", "FAILED", true).is_empty());
        let (_, _, issue) = extract_office_or_pdf_text("docx", "", b"PK\x03\x04broken");
        assert_eq!(issue, "FAILED");
    }

    #[test]
    fn archive_reads_stop_at_the_expansion_budget() {
        let max = max_expanded_bytes();
        let counters = BatchCounters {
            expanded_bytes: max - 10,
            ..Default::default()
        };
        // Fits in the remaining 10 bytes.
        assert_eq!(
            read_member_within_budget(&b"0123456789"[..], &counters).unwrap(),
            Some(b"0123456789".to_vec())
        );
        // One byte over: refused, and never buffers more than budget + 1.
        assert_eq!(read_member_within_budget(&[0u8; 11][..], &counters).unwrap(), None);
        let spent = BatchCounters { expanded_bytes: max, ..Default::default() };
        assert_eq!(read_member_within_budget(&b"x"[..], &spent).unwrap(), None);
    }

    #[test]
    fn full_text_search_is_scoped_to_the_requested_matter() {
        let engine = temp_engine();
        for (matter, file) in [("MTR-A", "a.txt"), ("MTR-B", "b.txt")] {
            engine
                .ingest_files(
                    "1",
                    matter,
                    "ops@example.com",
                    "Custodian",
                    vec![(file.into(), format!("quarterly zebra forecast for {matter}").into_bytes())],
                )
                .unwrap();
        }
        let search = |matter: Option<&str>| {
            engine
                .search_documents(&SearchQuery {
                    q: Some("zebra AND forecast".into()),
                    matter_code: matter.map(str::to_string),
                    custodian: None,
                    file_ext: None,
                    review_status: None,
                    privilege_tag: None,
                    limit: None,
                    published_only: None,
                    processing_tag: None,
                })
                .unwrap()
        };
        let in_a = search(Some("MTR-A"));
        assert_eq!(in_a.len(), 1);
        assert_eq!(in_a[0].matter_code, "MTR-A");
        assert!(in_a[0].text_preview.contains("zebra"));
        assert_eq!(search(None).len(), 2);
    }

    #[test]
    fn matter_settings_round_trip_and_reject_unknown_or_oversized_values() {
        let engine = temp_engine();
        let modules = serde_json::json!({ "eca": true, "timeline": { "enabled": false } });
        engine.put_matter_setting("MTR-A", "modules", &modules, "admin@example.com").unwrap();
        let settings = engine.matter_settings("MTR-A").unwrap();
        assert_eq!(settings["modules"].value, modules);
        assert_eq!(settings["modules"].updated_by, "admin@example.com");
        assert!(engine.matter_settings("MTR-B").unwrap().is_empty());
        assert_eq!(engine.setting_for_all_matters("modules").unwrap().len(), 1);

        assert!(engine.put_matter_setting("MTR-A", "made_up", &modules, "a@example.com").is_err());
        let huge = serde_json::Value::String("x".repeat(MAX_SETTING_BYTES_FOR_TEST + 1));
        assert!(engine.put_matter_setting("MTR-A", "tags", &huge, "a@example.com").is_err());
    }

    const MAX_SETTING_BYTES_FOR_TEST: usize = 256 * 1024;

    #[test]
    fn companion_apps_follow_the_matter_switch_and_per_user_overrides() {
        let engine = temp_engine();
        let member = |email: &str| UpsertMatterMemberInput {
            email: email.into(),
            display_name: email.into(),
            organization: String::new(),
            role_label: "Reviewer".into(),
            can_view: true,
            can_code: true,
            can_redact: false,
            can_export_pdf: false,
            can_manage_users: false,
            ticket_id: "1".into(),
        };
        engine.upsert_matter_member("MTR-A", "admin@example.com", member("a@example.com")).unwrap();
        engine.upsert_matter_member("MTR-A", "admin@example.com", member("b@example.com")).unwrap();

        // No setting yet: members get in, outsiders do not.
        assert!(engine.companion_app_allows("MTR-A", "timeline", "a@example.com").unwrap());
        assert!(!engine.companion_app_allows("MTR-A", "timeline", "stranger@example.com").unwrap());

        let modules = serde_json::json!({
            "timeline": { "enabled": true, "users": { "b@example.com": false, "stranger@example.com": true } },
            "hold": { "enabled": false }
        });
        engine.put_matter_setting("MTR-A", "modules", &modules, "admin@example.com").unwrap();
        assert!(engine.companion_app_allows("MTR-A", "timeline", "A@example.com").unwrap());
        assert!(!engine.companion_app_allows("MTR-A", "timeline", "b@example.com").unwrap());
        // A per-user "allow" never admits someone who is not a member of the matter.
        assert!(!engine.companion_app_allows("MTR-A", "timeline", "stranger@example.com").unwrap());
        assert!(!engine.companion_app_allows("MTR-A", "hold", "a@example.com").unwrap());
    }

    #[test]
    fn purge_preserves_control_boundaries_and_rejects_ambiguous_matches() {
        let engine = temp_engine();
        engine.ingest_files(
            "1", "MTR-A", "ops@example.com", "Custodian",
            vec![
                ("first.txt".into(), b"first letter".to_vec()),
                ("second.txt".into(), b"second letter".to_vec()),
            ],
        ).unwrap();
        let set_control = |file: &str, control: &str| {
            let conn = engine.db.lock().unwrap();
            assert_eq!(conn.execute("UPDATE documents SET control_number = ?1 WHERE filename = ?2",
                params![control, file]).unwrap(), 1);
        };
        let purge = |control: &str| engine.purge_documents(
            "MTR-A", &[control.into()], false, PurgeScope::Text, "1", "Re-OCR", "ops@example.com",
        );
        set_control("first.txt", "ACME_00000001");
        set_control("second.txt", "acme_00000001");
        assert!(purge("ACME_00000001").is_err());
        assert!(engine.purge_audit("MTR-A", 10).unwrap().is_empty());
        set_control("second.txt", "2026 ACME_00000001");
        let result = purge("2026 ACME_00000001").unwrap();
        assert_eq!(result.purged.len(), 1);
        assert_eq!(result.purged[0].filename, "second.txt");
        assert_eq!(engine.purge_audit("MTR-A", 10).unwrap().len(), 1);
    }

    #[test]
    fn purge_removes_documents_files_and_index_entries_and_keeps_an_append_only_audit() {
        let engine = temp_engine();
        engine
            .ingest_files(
                "1",
                "MTR-A",
                "ops@example.com",
                "Custodian",
                vec![
                    ("keep.txt".into(), b"walrus budget memo".to_vec()),
                    ("drop.txt".into(), b"walrus pricing secret".to_vec()),
                    ("text_only.txt".into(), b"walrus clawback letter".to_vec()),
                ],
            )
            .unwrap();
        let docs = engine
            .search_documents(&SearchQuery {
                q: None,
                matter_code: Some("MTR-A".into()),
                custodian: None,
                file_ext: None,
                review_status: None,
                privilege_tag: None,
                limit: None,
                published_only: None,
                processing_tag: None,
            })
            .unwrap();
        assert_eq!(docs.len(), 3);
        let by_name = |n: &str| docs.iter().find(|d| d.filename == n).unwrap().clone();
        let drop_doc = by_name("drop.txt");
        let text_doc = by_name("text_only.txt");
        let blob = engine.blobs_dir.join(&drop_doc.sha256);
        assert!(blob.exists());

        let search = |q: &str| {
            engine
                .search_documents(&SearchQuery {
                    q: Some(q.into()),
                    matter_code: Some("MTR-A".into()),
                    custodian: None,
                    file_ext: None,
                    review_status: None,
                    privilege_tag: None,
                    limit: None,
                    published_only: None,
                    processing_tag: None,
                })
                .unwrap()
        };
        assert_eq!(search("walrus").len(), 3);

        // Another matter cannot purge this matter's documents.
        let other = engine
            .purge_documents("MTR-B", &[drop_doc.control_number.clone()], false, PurgeScope::All, "1", "test", "x@example.com")
            .unwrap();
        assert!(other.purged.is_empty());
        assert_eq!(other.not_found.len(), 1);

        let res = engine
            .purge_documents(
                "MTR-A",
                &[drop_doc.control_number.clone(), "NO-SUCH-DOC".into()],
                false,
                PurgeScope::All,
                "1",
                "Clawback",
                "admin@example.com",
            )
            .unwrap();
        assert!(res.purged.is_empty());
        assert_eq!(res.not_found, vec!["NO-SUCH-DOC".to_string()]);
        assert!(blob.exists());
        assert!(engine.purge_audit("MTR-A", 100).unwrap().is_empty());
        let res = engine.purge_documents("MTR-A", &[drop_doc.doc_id.clone()], true,
            PurgeScope::All, "1", "Clawback", "admin@example.com").unwrap();
        assert_eq!(res.purged.len(), 1);
        assert!(res.purged[0].outcome.contains("native file deleted"));
        assert!(engine.get_document(&drop_doc.doc_id).unwrap().is_none());
        assert!(!blob.exists());
        assert_eq!(search("pricing").len(), 0);

        engine
            .purge_documents("MTR-A", &[text_doc.doc_id.clone()], true, PurgeScope::Text, "1", "Re-OCR", "admin@example.com")
            .unwrap();
        let (_, text) = engine.get_document(&text_doc.doc_id).unwrap().unwrap();
        assert!(text.is_empty());
        assert_eq!(search("clawback").len(), 0);
        assert_eq!(search("walrus").len(), 1);

        let audit = engine.purge_audit("MTR-A", 100).unwrap();
        assert_eq!(audit.len(), 3);
        assert_eq!(audit[0].scope, "text");
        assert_eq!(audit[1].scope, "all:cleanup");
        assert_eq!(engine.purge_audit_before("MTR-A", 1, Some(audit[0].purge_id)).unwrap()[0].purge_id, audit[1].purge_id);
        let blocked = engine.blobs_dir.parent().unwrap().join("rendered_images").join(format!("{}.png", text_doc.doc_id));
        std::fs::create_dir_all(&blocked).unwrap();
        let partial = engine.purge_documents("MTR-A", &[text_doc.doc_id.clone()], true,
            PurgeScope::Image, "1", "Re-render", "admin@example.com").unwrap();
        assert_eq!(partial.failed_cleanup, vec![text_doc.control_number.clone()]);
        assert_eq!(engine.purge_audit("MTR-A", 1).unwrap()[0].scope, "image:file-error");
        assert_eq!(audit[1].reason, "Clawback");
        let conn = engine.db.lock().unwrap();
        assert!(conn.execute("DELETE FROM document_purge_audit", []).is_err());
        assert!(conn.execute("UPDATE document_purge_audit SET reason = 'x'", []).is_err());
    }

    #[test]
    fn matter_culling_rules_drop_excluded_files_and_flag_privileged_text() {
        let engine = temp_engine();
        let rules = serde_json::json!({
            "exts": "tmp, .LOG",
            "domains": "newsletter.example, noreply@alerts.example",
            "start": "2001-01-01",
            "end": "2001-12-31",
            "privTerms": "attorney-client"
        });
        engine.put_matter_setting("MTR-C", "exclusions", &rules, "admin@example.com").unwrap();
        let email = |from: &str, date: &str, body: &str| {
            format!("From: {from}\r\nTo: x@corp.example\r\nSubject: s\r\nDate: {date}\r\n\r\n{body}\r\n").into_bytes()
        };
        let out = engine
            .ingest_files(
                "1",
                "MTR-C",
                "ops@example.com",
                "Custodian",
                vec![
                    ("scratch.tmp".into(), b"temp".to_vec()),
                    ("run.log".into(), b"log line".to_vec()),
                    ("promo.eml".into(), email("Deals <deals@mail.newsletter.example>", "Mon, 14 May 2001 16:39:00 -0700", "sale")),
                    ("alert.eml".into(), email("noreply@alerts.example", "Mon, 14 May 2001 16:39:00 -0700", "ping")),
                    ("old.eml".into(), email("ken@corp.example", "Fri, 1 Dec 2000 09:00:00 -0800", "too early")),
                    ("keep.eml".into(), email("ken@corp.example", "Mon, 14 May 2001 16:39:00 -0700", "plain update")),
                    ("priv.txt".into(), b"Attorney-Client communication re: merger".to_vec()),
                ],
            )
            .unwrap();
        assert_eq!(out.batch.documents_processed, 2, "only keep.eml and priv.txt survive");
        let docs = engine
            .search_documents(&SearchQuery {
                q: None,
                matter_code: Some("MTR-C".into()),
                custodian: None,
                file_ext: None,
                review_status: None,
                privilege_tag: None,
                limit: None,
                published_only: None,
                processing_tag: None,
            })
            .unwrap();
        let tag = |n: &str| docs.iter().find(|d| d.filename == n).map(|d| d.privilege_tag.clone());
        assert_eq!(tag("priv.txt").as_deref(), Some("Potentially Privileged"));
        assert_eq!(tag("keep.eml").as_deref(), Some("None"));
        assert_eq!(docs.len(), 2);

        // Other matters are not affected by MTR-C's rules.
        let other = engine
            .ingest_files("1", "MTR-D", "ops@example.com", "Custodian", vec![("scratch2.tmp".into(), b"temp2".to_vec())])
            .unwrap();
        assert_eq!(other.batch.documents_processed, 1);
    }

    #[test]
    fn nine_stage_pipeline_denist_magic_bates_dedup_quarantine_and_rollback() {
        let engine = temp_engine();

        // PNG magic header for OCR queue check
        let png_stub = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x01];
        let files = vec![
            ("memo.txt".into(), b"Privileged settlement discussion".to_vec()),
            ("memo_dup.txt".into(), b"Privileged settlement discussion".to_vec()),
            ("desktop.ini".into(), b"NIST_NSRL_BENIGN_SYSTEM_FILE_STUB".to_vec()),
            ("scan.png".into(), png_stub),
            ("empty.txt".into(), Vec::new()),
            ("broken.zip".into(), b"not-a-real-zip".to_vec()),
            ("binary.xyz".into(), vec![0x00, 0x01, 0x02, 0xFF, 0xFE]),
        ];

        let opts = IngestionOptions {
            ticket_id: "2001".into(),
            matter_code: "MTR-TEST".into(),
            operator_email: "litsupport@tracerlegal.com".into(),
            custodian: "Alice".into(),
            denist_enabled: true,
            dedupe_scope: DedupeScope::Global,
            control_prefix: "ALICE".into(),
        };

        let out = engine.ingest_files_with_options("JOB-1", &opts, files).unwrap();
        assert_eq!(out.batch.documents_processed, 2); // memo.txt + scan.png
        assert_eq!(out.batch.documents_deduplicated, 1);
        assert_eq!(out.batch.documents_denisted, 1);
        assert_eq!(out.batch.ocr_queued, 1);
        assert_eq!(out.batch.exceptions_quarantined, 3);

        let found = engine
            .search_documents(&SearchQuery {
                q: Some("settlement".into()),
                matter_code: Some("MTR-TEST".into()),
                custodian: None,
                file_ext: None,
                review_status: None,
                privilege_tag: None,
                published_only: None,
                processing_tag: None,
                limit: Some(10),
            })
            .unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].control_number, "ALICE_00000001");
        assert_eq!(found[0].md5.len(), 32);
        assert_eq!(found[0].magic_file_type, "Plain Text");

        // Concordance .dat export contains BEGDOC & ALICE_00000001
        let dat = engine.export_concordance_dat(Some("MTR-TEST")).unwrap();
        assert!(dat.contains("BEGDOC"));
        assert!(dat.contains("ALICE_00000001"));

        // Apply atomic overlay & 1-click rollback
        let doc_id = found[0].doc_id.clone();
        let ov = engine
            .apply_overlay(
                "2002",
                "MTR-TEST",
                "litsupport@tracerlegal.com",
                "Accidental custodian rename",
                vec![OverlayRowInput {
                    doc_id: doc_id.clone(),
                    field: "custodian".into(),
                    new_value: "Wrong Custodian".into(),
                }],
            )
            .unwrap();
        let rbk = engine
            .rollback_overlay(&ov.overlay.overlay_id, "2003", "admin@tracerlegal.com")
            .unwrap();
        assert_eq!(rbk.original_ticket_id, "2002");
        assert_eq!(engine.get_document(&doc_id).unwrap().unwrap().0.custodian, "Alice");
    }

    #[test]
    fn media_formats_ingested_without_quarantine_and_matter_sequences_isolated() {
        let engine = temp_engine();
        let mut mp4 = vec![0x00, 0x00, 0x00, 0x18];
        mp4.extend_from_slice(b"ftypmp42");
        mp4.extend_from_slice(&[0u8; 16]);
        let mp3 = b"ID3\x04\x00\x00\x00\x00\x00\x00audio".to_vec();
        let mut wav = b"RIFF\x24\x00\x00\x00WAVEfmt ".to_vec();
        wav.extend_from_slice(&[0u8; 16]);
        let ogg = b"OggS\x00\x02\x00\x00\x00\x00\x00\x00".to_vec();
        let webm = vec![0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42, 0x86, 0x81, 0x01];
        let mut mov = vec![0x00, 0x00, 0x00, 0x14];
        mov.extend_from_slice(b"ftypqt  ");
        mov.extend_from_slice(&[0u8; 8]);

        let opts_a = IngestionOptions {
            ticket_id: "3001".into(),
            matter_code: "1004".into(),
            operator_email: "admin@tracer.local".into(),
            custodian: "Media QA".into(),
            denist_enabled: true,
            dedupe_scope: DedupeScope::Global,
            control_prefix: "MEDIA".into(),
        };
        let out_a = engine
            .ingest_files_with_options(
                "JOB-MEDIA",
                &opts_a,
                vec![
                    ("clip.mp4".into(), mp4),
                    ("cam.webm".into(), webm),
                    ("walk.mov".into(), mov),
                    ("vm.mp3".into(), mp3),
                    ("call.wav".into(), wav),
                    ("memo.ogg".into(), ogg),
                ],
            )
            .unwrap();
        assert_eq!(out_a.batch.documents_processed, 6);
        assert_eq!(out_a.batch.exceptions_quarantined, 0);

        // Verify Control Number prefix search finds all 6 media docs in Matter 1004
        let media_hits = engine
            .search_documents(&SearchQuery {
                q: Some("MEDIA_0000".into()),
                matter_code: Some("1004".into()),
                custodian: None,
                file_ext: None,
                review_status: None,
                privilege_tag: None,
                published_only: None,
                processing_tag: None,
                limit: Some(10),
            })
            .unwrap();
        assert_eq!(media_hits.len(), 6);
        // Audio/video files must have clean empty text_body (never synthetic internal path strings)
        assert!(engine.get_document(&media_hits[0].doc_id).unwrap().unwrap().1.is_empty());
        // Audio/video files must never render static 300 DPI TIFF page images
        assert!(engine.render_document_image(&media_hits[0].doc_id).is_err());

        // Verify per-matter sequence isolation with same prefix "MEDIA" in a second matter
        let opts_b = IngestionOptions {
            matter_code: "1005".into(),
            ..opts_a.clone()
        };
        let out_b = engine
            .ingest_files_with_options(
                "JOB-M2",
                &opts_b,
                vec![("note.txt".into(), b"Separate matter doc".to_vec())],
            )
            .unwrap();
        assert_eq!(out_b.batch.documents_processed, 1);
        let docs_b = engine
            .search_documents(&SearchQuery {
                q: None,
                matter_code: Some("1005".into()),
                custodian: None,
                file_ext: None,
                review_status: None,
                privilege_tag: None,
                published_only: None,
                processing_tag: None,
                limit: Some(10),
            })
            .unwrap();
        assert_eq!(docs_b[0].control_number, "MEDIA_00000001");
        assert_eq!(docs_b[0].unique_id, 1);

        // Verify issue_tags persistence in code_document_workflow
        let mut decisions = HashMap::new();
        decisions.insert("responsiveness".to_string(), "Responsive".to_string());
        decisions.insert("privilege_tag".to_string(), "None".to_string());
        decisions.insert("issue_tags".to_string(), "Hot Docs; Depo Prep".to_string());
        engine
            .code_document_workflow(
                &docs_b[0].doc_id,
                "admin@tracer.local",
                review_workflow::CodeDocumentInput {
                    workspace_id: "1005".into(),
                    queue_id: None,
                    batch_id: None,
                    layout_id: None,
                    session_id: None,
                    reviewer_group: None,
                    decisions,
                    propagate_family: Some(false),
                    is_mass_edit: Some(false),
                },
            )
            .unwrap();
        let reloaded = engine.get_document(&docs_b[0].doc_id).unwrap().unwrap().0;
        assert_eq!(reloaded.review_status, "Reviewed");
        assert_eq!(reloaded.issue_tags, "Hot Docs; Depo Prep");
    }
}
