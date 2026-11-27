use std::collections::HashMap;
use std::fs;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use shared_models::{OperationalReceiptPayload, ReceiptKind, ReceiptStatus};
use tantivy::collector::TopDocs;
use tantivy::query::QueryParser;
use tantivy::schema::{
    Field, Schema, Value, FAST, INDEXED, STORED, STRING, TEXT,
};
use tantivy::{doc, Index, IndexWriter, ReloadPolicy, TantivyDocument};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DocumentRecord {
    pub doc_id: String,
    pub matter_code: String,
    pub batch_id: String,
    pub ticket_id: String,
    pub family_id: String,
    pub parent_doc_id: Option<String>,
    pub sha256: String,
    pub filename: String,
    pub file_ext: String,
    pub mime_type: String,
    pub custodian: String,
    pub author: String,
    pub subject: String,
    pub sent_date: String,
    pub review_status: String,
    pub privilege_tag: String,
    pub responsiveness: String,
    pub byte_size: i64,
    pub text_preview: String,
    pub ingested_at: String,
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
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IngestionBatch {
    pub batch_id: String,
    pub ticket_id: String,
    pub matter_code: String,
    pub operator_email: String,
    pub status: String,
    pub total_items: u64,
    pub documents_processed: u64,
    pub documents_deduplicated: u64,
    pub exceptions_quarantined: u64,
    pub started_at: String,
    pub completed_at: Option<String>,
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
pub struct SearchQuery {
    pub q: Option<String>,
    pub matter_code: Option<String>,
    pub custodian: Option<String>,
    pub file_ext: Option<String>,
    pub review_status: Option<String>,
    pub privilege_tag: Option<String>,
    pub limit: Option<usize>,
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
    pub status: String,
    pub progress_pct: u8,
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
}

const ALLOWED_OVERLAY_FIELDS: &[&str] = &[
    "custodian",
    "author",
    "subject",
    "sent_date",
    "review_status",
    "privilege_tag",
    "responsiveness",
];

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
            CREATE TABLE IF NOT EXISTS ingestion_batches (
                batch_id TEXT PRIMARY KEY,
                ticket_id TEXT NOT NULL,
                matter_code TEXT NOT NULL,
                operator_email TEXT NOT NULL,
                status TEXT NOT NULL,
                total_items INTEGER NOT NULL,
                documents_processed INTEGER NOT NULL,
                documents_deduplicated INTEGER NOT NULL,
                exceptions_quarantined INTEGER NOT NULL,
                started_at TEXT NOT NULL,
                completed_at TEXT
            );

            CREATE TABLE IF NOT EXISTS documents (
                doc_id TEXT PRIMARY KEY,
                matter_code TEXT NOT NULL,
                batch_id TEXT NOT NULL,
                ticket_id TEXT NOT NULL,
                family_id TEXT NOT NULL,
                parent_doc_id TEXT,
                sha256 TEXT NOT NULL,
                filename TEXT NOT NULL,
                file_ext TEXT NOT NULL,
                mime_type TEXT NOT NULL,
                custodian TEXT NOT NULL,
                author TEXT NOT NULL,
                subject TEXT NOT NULL,
                sent_date TEXT NOT NULL,
                review_status TEXT NOT NULL DEFAULT 'Unreviewed',
                privilege_tag TEXT NOT NULL DEFAULT 'None',
                responsiveness TEXT NOT NULL DEFAULT 'Pending',
                byte_size INTEGER NOT NULL,
                text_body TEXT NOT NULL,
                ingested_at TEXT NOT NULL,
                UNIQUE(matter_code, sha256)
            );

            CREATE TABLE IF NOT EXISTS quarantine_exceptions (
                exception_id TEXT PRIMARY KEY,
                batch_id TEXT NOT NULL,
                ticket_id TEXT NOT NULL,
                matter_code TEXT NOT NULL,
                source_name TEXT NOT NULL,
                error_code TEXT NOT NULL,
                detail TEXT NOT NULL,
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
            "#,
        )?;

        let mut schema_builder = Schema::builder();
        let doc_id = schema_builder.add_text_field("doc_id", STRING | STORED);
        let matter_code = schema_builder.add_text_field("matter_code", STRING | STORED | FAST);
        let custodian = schema_builder.add_text_field("custodian", TEXT | STORED);
        let filename = schema_builder.add_text_field("filename", TEXT | STORED);
        let subject = schema_builder.add_text_field("subject", TEXT | STORED);
        let body = schema_builder.add_text_field("body", TEXT | INDEXED);
        let schema = schema_builder.build();

        let index = if index_dir.join("meta.json").exists() {
            Index::open_in_dir(&index_dir)?
        } else {
            Index::create_in_dir(&index_dir, schema)?
        };
        let writer = index.writer(25_000_000)?;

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
        })
    }

    /// Seed realistic demo evidence if the vault is empty so the UI is immediately interactive.
    pub fn seed_demo_if_empty(&self) -> Result<()> {
        let count: i64 = {
            let conn = self.db.lock().unwrap();
            conn.query_row("SELECT COUNT(*) FROM documents", [], |r| r.get(0))?
        };
        if count > 0 {
            return Ok(());
        }

        let sample_eml_1 = b"From: elena.vance@acme-corp.example\r\nTo: marcus.hale@acme-corp.example\r\nSubject: Q4 Settlement Reserve & Patent Licensing Memo\r\nDate: Tue, 10 Nov 2026 09:14:00 -0500\r\n\r\nMarcus,\r\nPlease keep the updated patent royalty schedule under attorney-client privilege until outside counsel completes review.\r\nBest,\r\nElena";
        let sample_eml_2 = b"From: marcus.hale@acme-corp.example\r\nTo: elena.vance@acme-corp.example\r\nSubject: Re: Q4 Settlement Reserve & Patent Licensing Memo\r\nDate: Tue, 10 Nov 2026 10:42:00 -0500\r\n\r\nUnderstood. We have preserved the engineering logs and vendor invoices for Matter MTR-2026-001.";
        let sample_txt = b"CONFIDENTIAL ENGINEERING AUDIT\nProject: Meridian Core\nFindings: Zero data loss during archival migration. SHA-256 verification passed across 48,120 artifacts.";

        self.ingest_files(
            "TKT-1001",
            "MTR-2026-001",
            "litsupport@tracerlegal.com",
            "Elena Vance",
            vec![
                ("q4_settlement_memo.eml".into(), sample_eml_1.to_vec()),
                ("re_q4_settlement_memo.eml".into(), sample_eml_2.to_vec()),
                ("meridian_audit_report.txt".into(), sample_txt.to_vec()),
            ],
        )?;
        Ok(())
    }

    pub fn register_job(&self, ticket_id: &str, matter_code: &str) -> JobStatus {
        let job_id = format!("JOB-{}", &Uuid::new_v4().to_string()[..8].to_uppercase());
        let status = JobStatus {
            job_id: job_id.clone(),
            batch_id: None,
            ticket_id: ticket_id.to_string(),
            matter_code: matter_code.to_string(),
            status: "QUEUED".into(),
            progress_pct: 5,
            message: "Queued for Rust ingestion worker pool".into(),
            receipt: None,
        };
        self.jobs.lock().unwrap().insert(job_id, status.clone());
        status
    }

    pub fn update_job(&self, job: JobStatus) {
        self.jobs.lock().unwrap().insert(job.job_id.clone(), job);
    }

    pub fn get_job(&self, job_id: &str) -> Option<JobStatus> {
        self.jobs.lock().unwrap().get(job_id).cloned()
    }

    pub fn list_jobs(&self) -> Vec<JobStatus> {
        let map = self.jobs.lock().unwrap();
        let mut items: Vec<_> = map.values().cloned().collect();
        items.sort_by(|a, b| b.job_id.cmp(&a.job_id));
        items
    }

    /// Ingest one or more uploaded files (including ZIP containers, EML emails with attachments, and text formats).
    pub fn ingest_files(
        &self,
        ticket_id: &str,
        matter_code: &str,
        operator_email: &str,
        default_custodian: &str,
        files: Vec<(String, Vec<u8>)>,
    ) -> Result<IngestionOutcome> {
        let started_at = Utc::now();
        let batch_id = format!("BAT-{}", &Uuid::new_v4().to_string()[..8].to_uppercase());

        let mut processed: u64 = 0;
        let mut deduplicated: u64 = 0;
        let mut quarantined: u64 = 0;
        let mut total_items: u64 = 0;

        for (filename, bytes) in files {
            total_items += 1;
            let ext = file_extension(&filename);

            if bytes.is_empty() {
                quarantined += 1;
                self.record_exception(
                    &batch_id,
                    ticket_id,
                    matter_code,
                    &filename,
                    "ZERO_BYTE_FILE",
                    "File contained 0 bytes and was quarantined without failing the batch.",
                )?;
                continue;
            }

            if ext == "zip" {
                match self.ingest_zip_container(
                    &batch_id,
                    ticket_id,
                    matter_code,
                    default_custodian,
                    &filename,
                    &bytes,
                ) {
                    Ok((p, d, q, t)) => {
                        processed += p;
                        deduplicated += d;
                        quarantined += q;
                        total_items += t.saturating_sub(1);
                    }
                    Err(err) => {
                        quarantined += 1;
                        self.record_exception(
                            &batch_id,
                            ticket_id,
                            matter_code,
                            &filename,
                            "CORRUPT_ARCHIVE",
                            &format!("Archive could not be opened: {err}"),
                        )?;
                    }
                }
                continue;
            }

            match self.ingest_single_item(
                &batch_id,
                ticket_id,
                matter_code,
                default_custodian,
                None,
                None,
                &filename,
                &bytes,
            )? {
                ItemResult::Processed(extra_children) => {
                    processed += 1 + extra_children;
                }
                ItemResult::Deduplicated => {
                    deduplicated += 1;
                }
                ItemResult::Quarantined => {
                    quarantined += 1;
                }
            }
        }

        {
            let mut writer = self.writer.lock().unwrap();
            writer.commit()?;
        }

        let completed_at = Utc::now();
        let status_enum = if quarantined > 0 {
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

        let batch = IngestionBatch {
            batch_id: batch_id.clone(),
            ticket_id: ticket_id.to_string(),
            matter_code: matter_code.to_string(),
            operator_email: operator_email.to_string(),
            status: status_str.into(),
            total_items,
            documents_processed: processed,
            documents_deduplicated: deduplicated,
            exceptions_quarantined: quarantined,
            started_at: started_at.to_rfc3339(),
            completed_at: Some(completed_at.to_rfc3339()),
        };

        {
            let conn = self.db.lock().unwrap();
            conn.execute(
                r#"INSERT INTO ingestion_batches
                   (batch_id, ticket_id, matter_code, operator_email, status, total_items,
                    documents_processed, documents_deduplicated, exceptions_quarantined, started_at, completed_at)
                   VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)"#,
                params![
                    batch.batch_id,
                    batch.ticket_id,
                    batch.matter_code,
                    batch.operator_email,
                    batch.status,
                    batch.total_items as i64,
                    batch.documents_processed as i64,
                    batch.documents_deduplicated as i64,
                    batch.exceptions_quarantined as i64,
                    batch.started_at,
                    batch.completed_at
                ],
            )?;
        }

        let receipt = OperationalReceiptPayload {
            receipt_id: batch_id,
            kind: ReceiptKind::IngestionBatch,
            ticket_id: ticket_id.to_string(),
            reference_ticket_id: None,
            reference_operation_id: None,
            matter_code: matter_code.to_string(),
            operator_email: operator_email.to_string(),
            status: status_enum,
            documents_processed: processed,
            documents_deduplicated: deduplicated,
            exceptions_quarantined: quarantined,
            fields_mutated: 0,
            started_at,
            completed_at,
        };

        Ok(IngestionOutcome { batch, receipt })
    }

    fn ingest_zip_container(
        &self,
        batch_id: &str,
        ticket_id: &str,
        matter_code: &str,
        default_custodian: &str,
        archive_name: &str,
        bytes: &[u8],
    ) -> Result<(u64, u64, u64, u64)> {
        let reader = Cursor::new(bytes);
        let mut archive = zip::ZipArchive::new(reader).context("invalid zip stream")?;
        let family_id = format!("FAM-{}", &Uuid::new_v4().to_string()[..8].to_uppercase());

        let mut processed = 0u64;
        let mut deduped = 0u64;
        let mut quarantined = 0u64;
        let mut total = 0u64;

        for i in 0..archive.len() {
            let mut entry = archive.by_index(i)?;
            if entry.is_dir() {
                continue;
            }
            total += 1;
            let entry_name = format!("{archive_name}::{}", entry.name());
            let mut buf = Vec::new();
            if let Err(e) = entry.read_to_end(&mut buf) {
                quarantined += 1;
                self.record_exception(
                    batch_id,
                    ticket_id,
                    matter_code,
                    &entry_name,
                    "CORRUPT_ARCHIVE",
                    &format!("Failed to extract archive member: {e}"),
                )?;
                continue;
            }
            if buf.is_empty() {
                quarantined += 1;
                self.record_exception(
                    batch_id,
                    ticket_id,
                    matter_code,
                    &entry_name,
                    "ZERO_BYTE_FILE",
                    "Archive member had 0 bytes.",
                )?;
                continue;
            }
            match self.ingest_single_item(
                batch_id,
                ticket_id,
                matter_code,
                default_custodian,
                Some(family_id.clone()),
                None,
                &entry_name,
                &buf,
            )? {
                ItemResult::Processed(children) => processed += 1 + children,
                ItemResult::Deduplicated => deduped += 1,
                ItemResult::Quarantined => quarantined += 1,
            }
        }
        Ok((processed, deduped, quarantined, total))
    }

    #[allow(clippy::too_many_arguments)]
    fn ingest_single_item(
        &self,
        batch_id: &str,
        ticket_id: &str,
        matter_code: &str,
        default_custodian: &str,
        family_override: Option<String>,
        parent_doc_id: Option<String>,
        filename: &str,
        bytes: &[u8],
    ) -> Result<ItemResult> {
        let ext = file_extension(filename);
        let supported = matches!(
            ext.as_str(),
            "eml" | "txt" | "md" | "csv" | "json" | "log" | "html" | "xml"
        );
        if !supported {
            self.record_exception(
                batch_id,
                ticket_id,
                matter_code,
                filename,
                "UNSUPPORTED_FORMAT",
                &format!("Extension '.{ext}' is not supported by native parser yet; quarantined cleanly."),
            )?;
            return Ok(ItemResult::Quarantined);
        }

        let sha256 = sha256_hex(bytes);

        // Matter-scoped SHA-256 deduplication
        {
            let conn = self.db.lock().unwrap();
            let exists: Option<String> = conn
                .query_row(
                    "SELECT doc_id FROM documents WHERE matter_code = ?1 AND sha256 = ?2",
                    params![matter_code, sha256],
                    |r| r.get(0),
                )
                .optional()?;
            if exists.is_some() {
                return Ok(ItemResult::Deduplicated);
            }
        }

        let doc_id = format!("DOC-{}", &Uuid::new_v4().to_string()[..8].to_uppercase());
        let family_id = family_override
            .unwrap_or_else(|| format!("FAM-{}", &Uuid::new_v4().to_string()[..8].to_uppercase()));

        // Persist immutable content-addressed blob
        let blob_path = self.blobs_dir.join(&sha256);
        if !blob_path.exists() {
            fs::write(&blob_path, bytes)?;
        }

        let mut author = default_custodian.to_string();
        let mut subject = filename.to_string();
        let mut sent_date = Utc::now().format("%Y-%m-%d").to_string();
        let mut mime_type = mime_for_ext(&ext).to_string();
        let mut body_text = String::new();
        let mut child_attachments: Vec<(String, Vec<u8>)> = Vec::new();

        if ext == "eml" {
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
        } else {
            body_text = String::from_utf8_lossy(bytes).to_string();
        }

        let ingested_at = Utc::now().to_rfc3339();
        {
            let conn = self.db.lock().unwrap();
            conn.execute(
                r#"INSERT INTO documents
                   (doc_id, matter_code, batch_id, ticket_id, family_id, parent_doc_id, sha256,
                    filename, file_ext, mime_type, custodian, author, subject, sent_date,
                    review_status, privilege_tag, responsiveness, byte_size, text_body, ingested_at)
                   VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14,
                           'Unreviewed', 'None', 'Pending', ?15, ?16, ?17)"#,
                params![
                    doc_id,
                    matter_code,
                    batch_id,
                    ticket_id,
                    family_id,
                    parent_doc_id,
                    sha256,
                    filename,
                    ext,
                    mime_type,
                    default_custodian,
                    author,
                    subject,
                    sent_date,
                    bytes.len() as i64,
                    body_text,
                    ingested_at
                ],
            )?;
        }

        // Index in Tantivy
        {
            let writer = self.writer.lock().unwrap();
            writer.add_document(doc!(
                self.fields.doc_id => doc_id.clone(),
                self.fields.matter_code => matter_code.to_string(),
                self.fields.custodian => default_custodian.to_string(),
                self.fields.filename => filename.to_string(),
                self.fields.subject => subject.clone(),
                self.fields.body => body_text.clone(),
            ))?;
        }

        // Preserve parent-child family relationships for EML attachments
        let mut child_count = 0u64;
        for (att_name, att_bytes) in child_attachments {
            if !att_bytes.is_empty() {
                if let ItemResult::Processed(nested) = self.ingest_single_item(
                    batch_id,
                    ticket_id,
                    matter_code,
                    default_custodian,
                    Some(family_id.clone()),
                    Some(doc_id.clone()),
                    &att_name,
                    &att_bytes,
                )? {
                    child_count += 1 + nested;
                }
            }
        }

        Ok(ItemResult::Processed(child_count))
    }

    fn record_exception(
        &self,
        batch_id: &str,
        ticket_id: &str,
        matter_code: &str,
        source_name: &str,
        error_code: &str,
        detail: &str,
    ) -> Result<()> {
        let exception_id = format!("EXC-{}", &Uuid::new_v4().to_string()[..8].to_uppercase());
        let conn = self.db.lock().unwrap();
        conn.execute(
            r#"INSERT INTO quarantine_exceptions
               (exception_id, batch_id, ticket_id, matter_code, source_name, error_code, detail, created_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)"#,
            params![
                exception_id,
                batch_id,
                ticket_id,
                matter_code,
                source_name,
                error_code,
                detail,
                Utc::now().to_rfc3339()
            ],
        )?;
        Ok(())
    }

    pub fn search_documents(&self, query: &SearchQuery) -> Result<Vec<DocumentRecord>> {
        let limit = query.limit.unwrap_or(100).min(500);
        let mut candidate_ids: Option<Vec<String>> = None;

        if let Some(q) = query.q.as_ref().map(|s| s.trim()).filter(|s| !s.is_empty()) {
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
                let top_docs = searcher.search(&parsed_q, &TopDocs::with_limit(limit))?;
                let mut ids = Vec::with_capacity(top_docs.len());
                for (_score, addr) in top_docs {
                    let retrieved: TantivyDocument = searcher.doc(addr)?;
                    if let Some(val) = retrieved.get_first(self.fields.doc_id) {
                        if let Some(s) = val.as_str() {
                            ids.push(s.to_string());
                        }
                    }
                }
                candidate_ids = Some(ids);
            }
        }

        let conn = self.db.lock().unwrap();
        let mut stmt = conn.prepare(
            r#"SELECT doc_id, matter_code, batch_id, ticket_id, family_id, parent_doc_id, sha256,
                      filename, file_ext, mime_type, custodian, author, subject, sent_date,
                      review_status, privilege_tag, responsiveness, byte_size, text_body, ingested_at
               FROM documents
               ORDER BY ingested_at DESC"#,
        )?;
        let rows = stmt.query_map([], map_document_row)?;
        let mut docs = Vec::new();
        for row in rows {
            let doc = row?;
            if let Some(ref ids) = candidate_ids {
                if !ids.contains(&doc.doc_id) {
                    continue;
                }
            }
            if let Some(ref m) = query.matter_code {
                if !m.is_empty() && doc.matter_code != *m {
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
            docs.push(doc);
            if docs.len() >= limit {
                break;
            }
        }
        Ok(docs)
    }

    pub fn get_document(&self, doc_id: &str) -> Result<Option<(DocumentRecord, String)>> {
        let conn = self.db.lock().unwrap();
        conn.query_row(
            r#"SELECT doc_id, matter_code, batch_id, ticket_id, family_id, parent_doc_id, sha256,
                      filename, file_ext, mime_type, custodian, author, subject, sent_date,
                      review_status, privilege_tag, responsiveness, byte_size, text_body, ingested_at
               FROM documents WHERE doc_id = ?1"#,
            params![doc_id],
            |row| {
                let full_text: String = row.get(18)?;
                let rec = map_document_row(row)?;
                Ok((rec, full_text))
            },
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn smart_filters(&self, matter_code: Option<&str>) -> Result<SmartFilters> {
        let docs = self.search_documents(&SearchQuery {
            q: None,
            matter_code: matter_code.map(|s| s.to_string()),
            custodian: None,
            file_ext: None,
            review_status: None,
            privilege_tag: None,
            limit: Some(500),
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

    pub fn list_batches(&self) -> Result<Vec<IngestionBatch>> {
        let conn = self.db.lock().unwrap();
        let mut stmt = conn.prepare(
            r#"SELECT batch_id, ticket_id, matter_code, operator_email, status, total_items,
                      documents_processed, documents_deduplicated, exceptions_quarantined, started_at, completed_at
               FROM ingestion_batches ORDER BY started_at DESC"#,
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(IngestionBatch {
                batch_id: r.get(0)?,
                ticket_id: r.get(1)?,
                matter_code: r.get(2)?,
                operator_email: r.get(3)?,
                status: r.get(4)?,
                total_items: r.get::<_, i64>(5)? as u64,
                documents_processed: r.get::<_, i64>(6)? as u64,
                documents_deduplicated: r.get::<_, i64>(7)? as u64,
                exceptions_quarantined: r.get::<_, i64>(8)? as u64,
                started_at: r.get(9)?,
                completed_at: r.get(10)?,
            })
        })?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(Into::into)
    }

    pub fn list_exceptions(&self) -> Result<Vec<ExceptionRecord>> {
        let conn = self.db.lock().unwrap();
        let mut stmt = conn.prepare(
            r#"SELECT exception_id, batch_id, ticket_id, matter_code, source_name, error_code, detail, created_at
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
                created_at: r.get(7)?,
            })
        })?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(Into::into)
    }

    /// Apply an atomic metadata overlay, recording exact field-level old_value -> new_value diffs.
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

        let mut conn = self.db.lock().unwrap();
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
        for row in &rows {
            let select_sql = format!("SELECT {} FROM documents WHERE doc_id = ?1", row.field);
            let old_val: String = tx
                .query_row(&select_sql, params![row.doc_id], |r| r.get(0))
                .with_context(|| format!("document '{}' not found", row.doc_id))?;

            let update_sql = format!("UPDATE documents SET {} = ?1 WHERE doc_id = ?2", row.field);
            tx.execute(&update_sql, params![row.new_value, row.doc_id])?;

            tx.execute(
                r#"INSERT INTO overlay_diffs (overlay_id, doc_id, field_name, old_value, new_value)
                   VALUES (?1, ?2, ?3, ?4, ?5)"#,
                params![overlay_id, row.doc_id, row.field, old_val, row.new_value],
            )?;
            let diff_id = tx.last_insert_rowid();
            diffs.push(OverlayDiff {
                diff_id,
                overlay_id: overlay_id.clone(),
                doc_id: row.doc_id.clone(),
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
            started_at,
            completed_at,
        };

        Ok(OverlayOutcome { overlay, receipt })
    }

    /// Deterministically roll back an overlay in 1 click, cross-referencing both the remediation ticket and original ticket.
    pub fn rollback_overlay(
        &self,
        overlay_id: &str,
        remediation_ticket_id: &str,
        operator_email: &str,
    ) -> Result<RollbackOutcome> {
        let started_at = Utc::now();
        let rollback_id = format!("RBK-{}", &Uuid::new_v4().to_string()[..8].to_uppercase());

        let mut conn = self.db.lock().unwrap();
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

        for (doc_id, field_name, old_value) in &diffs {
            if !ALLOWED_OVERLAY_FIELDS.contains(&field_name.as_str()) {
                return Err(anyhow!("invalid field '{field_name}' in diff log"));
            }
            let sql = format!("UPDATE documents SET {} = ?1 WHERE doc_id = ?2", field_name);
            tx.execute(&sql, params![old_value, doc_id])?;
        }

        tx.execute(
            "UPDATE metadata_overlays SET rolled_back = 1, rollback_id = ?1, rollback_ticket_id = ?2 WHERE overlay_id = ?3",
            params![rollback_id, remediation_ticket_id, overlay_id],
        )?;
        tx.commit()?;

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

    pub fn list_overlays(&self) -> Result<Vec<OverlayRecord>> {
        let conn = self.db.lock().unwrap();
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

        let mut overlays = rows.collect::<std::result::Result<Vec<_>, _>>()?;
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
}

enum ItemResult {
    Processed(u64),
    Deduplicated,
    Quarantined,
}

fn map_document_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<DocumentRecord> {
    let full_text: String = row.get(18)?;
    let preview: String = full_text.chars().take(180).collect();
    Ok(DocumentRecord {
        doc_id: row.get(0)?,
        matter_code: row.get(1)?,
        batch_id: row.get(2)?,
        ticket_id: row.get(3)?,
        family_id: row.get(4)?,
        parent_doc_id: row.get(5)?,
        sha256: row.get(6)?,
        filename: row.get(7)?,
        file_ext: row.get(8)?,
        mime_type: row.get(9)?,
        custodian: row.get(10)?,
        author: row.get(11)?,
        subject: row.get(12)?,
        sent_date: row.get(13)?,
        review_status: row.get(14)?,
        privilege_tag: row.get(15)?,
        responsiveness: row.get(16)?,
        byte_size: row.get(17)?,
        text_preview: preview,
        ingested_at: row.get(19)?,
    })
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn file_extension(name: &str) -> String {
    Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

fn mime_for_ext(ext: &str) -> &'static str {
    match ext {
        "eml" => "message/rfc822",
        "txt" | "log" | "md" => "text/plain",
        "csv" => "text/csv",
        "json" => "application/json",
        "html" => "text/html",
        "xml" => "application/xml",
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

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_engine() -> VaultEngine {
        let dir = std::env::temp_dir().join(format!("tracer-engine-test-{}", Uuid::new_v4()));
        VaultEngine::open(&dir).unwrap()
    }

    #[test]
    fn dedup_quarantine_and_overlay_rollback() {
        let engine = temp_engine();

        let files = vec![
            ("memo.txt".into(), b"Privileged settlement discussion".to_vec()),
            ("memo_dup.txt".into(), b"Privileged settlement discussion".to_vec()),
            ("empty.txt".into(), Vec::new()),
            ("broken.zip".into(), b"not-a-real-zip".to_vec()),
            ("binary.xyz".into(), b"unsupported".to_vec()),
        ];

        let out = engine
            .ingest_files("TKT-2001", "MTR-TEST", "litsupport@tracerlegal.com", "Alice", files)
            .unwrap();
        assert_eq!(out.batch.documents_processed, 1);
        assert_eq!(out.batch.documents_deduplicated, 1);
        assert_eq!(out.batch.exceptions_quarantined, 3);
        assert_eq!(out.receipt.exceptions_quarantined, 3);

        let excs = engine.list_exceptions().unwrap();
        let codes: Vec<_> = excs.iter().map(|e| e.error_code.as_str()).collect();
        assert!(codes.contains(&"ZERO_BYTE_FILE"));
        assert!(codes.contains(&"CORRUPT_ARCHIVE"));
        assert!(codes.contains(&"UNSUPPORTED_FORMAT"));

        // Search via Tantivy
        let found = engine
            .search_documents(&SearchQuery {
                q: Some("settlement".into()),
                matter_code: Some("MTR-TEST".into()),
                custodian: None,
                file_ext: None,
                review_status: None,
                privilege_tag: None,
                limit: Some(10),
            })
            .unwrap();
        assert_eq!(found.len(), 1);
        let doc_id = found[0].doc_id.clone();

        // Apply atomic overlay
        let ov = engine
            .apply_overlay(
                "TKT-2002",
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
        assert_eq!(ov.overlay.fields_mutated, 1);
        assert_eq!(engine.get_document(&doc_id).unwrap().unwrap().0.custodian, "Wrong Custodian");

        // 1-click deterministic rollback
        let rbk = engine
            .rollback_overlay(&ov.overlay.overlay_id, "TKT-2003", "admin@tracerlegal.com")
            .unwrap();
        assert_eq!(rbk.original_ticket_id, "TKT-2002");
        assert_eq!(rbk.remediation_ticket_id, "TKT-2003");
        assert_eq!(rbk.receipt.reference_ticket_id.as_deref(), Some("TKT-2002"));
        assert_eq!(rbk.receipt.reference_operation_id.as_deref(), Some(ov.overlay.overlay_id.as_str()));
        assert_eq!(engine.get_document(&doc_id).unwrap().unwrap().0.custodian, "Alice");
    }
}
