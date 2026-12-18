//! Per-matter configuration (modules, tag trees, coding rules, culling rules, ...) and the
//! audited single / small-batch document purge used by Matter Administration.

use std::collections::{BTreeMap, HashSet};
use std::fs;

use anyhow::{anyhow, Result};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tantivy::Term;

use crate::VaultEngine;

/// Largest JSON value accepted for one matter setting.
pub const MAX_SETTING_BYTES: usize = 256 * 1024;
/// Most documents one purge request may name.
pub const MAX_PURGE_DOCS: usize = 200;

/// Who may change a setting. Everything is readable by anyone who can view the matter.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SettingWriter {
    /// Matter administrators (can_manage_users) and platform administrators.
    MatterAdmin,
    /// Anyone with coding rights: reviewers add issue codes to the tag palette while reviewing.
    Coder,
}

/// The settings a matter stores, and who may write each one.
pub fn setting_writer(key: &str) -> Option<SettingWriter> {
    Some(match key {
        "tags" | "saved_searches" | "ingest_custodians" => SettingWriter::Coder,
        "modules" | "highlights" | "object_security" | "exclusions" | "review_workflow"
        | "tag_folders" | "tag_rules" | "rq_folders" | "rq_folder_map" | "rq_hidden" => {
            SettingWriter::MatterAdmin
        }
        _ => return None,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MatterSetting {
    pub value: serde_json::Value,
    pub updated_by: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PurgeScope {
    /// Remove the document record, its text, images, native file and index entry.
    All,
    /// Clear extracted / OCR text and its index entry; keep the record and files.
    Text,
    /// Delete rendered images (TIFF / preview).
    Image,
    /// Both of the above.
    TextImage,
    /// Delete the native file from the vault (kept if another document shares it).
    Native,
}

impl PurgeScope {
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s.trim() {
            "all" => PurgeScope::All,
            "text" => PurgeScope::Text,
            "image" => PurgeScope::Image,
            "text+image" | "text_image" => PurgeScope::TextImage,
            "native" => PurgeScope::Native,
            _ => return None,
        })
    }

    pub fn as_str(self) -> &'static str {
        match self {
            PurgeScope::All => "all",
            PurgeScope::Text => "text",
            PurgeScope::Image => "image",
            PurgeScope::TextImage => "text+image",
            PurgeScope::Native => "native",
        }
    }

    fn clears_text(self) -> bool {
        matches!(self, PurgeScope::All | PurgeScope::Text | PurgeScope::TextImage)
    }

    fn clears_images(self) -> bool {
        matches!(self, PurgeScope::All | PurgeScope::Image | PurgeScope::TextImage)
    }

    fn clears_native(self) -> bool {
        matches!(self, PurgeScope::All | PurgeScope::Native)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PurgeAuditEntry {
    pub purge_id: i64,
    pub matter_code: String,
    pub doc_id: String,
    pub control_number: String,
    pub filename: String,
    pub sha256: String,
    pub scope: String,
    pub ticket_id: String,
    pub reason: String,
    pub outcome: String,
    pub purged_by: String,
    pub purged_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PurgeResult {
    pub purged: Vec<PurgeAuditEntry>,
    /// Requested identifiers that matched no document in this matter.
    pub not_found: Vec<String>,
    pub failed_cleanup: Vec<String>,
}

pub(crate) fn init_matter_admin_schema(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS matter_settings (
            matter_code TEXT NOT NULL,
            setting_key TEXT NOT NULL,
            value_json TEXT NOT NULL,
            updated_by TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (matter_code, setting_key)
        );

        CREATE TABLE IF NOT EXISTS document_purge_audit (
            purge_id INTEGER PRIMARY KEY AUTOINCREMENT,
            matter_code TEXT NOT NULL,
            doc_id TEXT NOT NULL,
            control_number TEXT NOT NULL,
            filename TEXT NOT NULL,
            sha256 TEXT NOT NULL,
            scope TEXT NOT NULL,
            ticket_id TEXT NOT NULL,
            reason TEXT NOT NULL,
            outcome TEXT NOT NULL,
            purged_by TEXT NOT NULL,
            purged_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_purge_audit_matter ON document_purge_audit(matter_code, purge_id);

        -- The audit trail is append-only: refuse edits and deletes at the database level.
        CREATE TRIGGER IF NOT EXISTS document_purge_audit_no_update
            BEFORE UPDATE ON document_purge_audit
            BEGIN SELECT RAISE(ABORT, 'document_purge_audit is append-only'); END;
        CREATE TRIGGER IF NOT EXISTS document_purge_audit_no_delete
            BEFORE DELETE ON document_purge_audit
            BEGIN SELECT RAISE(ABORT, 'document_purge_audit is append-only'); END;

        -- Who was given, changed or lost access to a matter. Append-only like the purge audit.
        CREATE TABLE IF NOT EXISTS matter_access_audit (
            audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
            matter_code TEXT NOT NULL,
            email TEXT NOT NULL,
            display_name TEXT NOT NULL,
            action TEXT NOT NULL,
            before_access TEXT NOT NULL,
            after_access TEXT NOT NULL,
            job_id TEXT NOT NULL,
            changed_by TEXT NOT NULL,
            changed_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_access_audit_matter ON matter_access_audit(matter_code, audit_id);
        CREATE TRIGGER IF NOT EXISTS matter_access_audit_no_update
            BEFORE UPDATE ON matter_access_audit
            BEGIN SELECT RAISE(ABORT, 'matter_access_audit is append-only'); END;
        CREATE TRIGGER IF NOT EXISTS matter_access_audit_no_delete
            BEFORE DELETE ON matter_access_audit
            BEGIN SELECT RAISE(ABORT, 'matter_access_audit is append-only'); END;
        "#,
    )?;
    Ok(())
}

/// One change to who can reach a matter: added, changed or removed.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MatterAccessAudit {
    pub audit_id: i64,
    pub matter_code: String,
    pub email: String,
    pub display_name: String,
    /// ADDED, CHANGED or REMOVED.
    pub action: String,
    pub before_access: String,
    pub after_access: String,
    pub job_id: String,
    pub changed_by: String,
    pub changed_at: String,
}

/// The access flags as one readable line, e.g. "view, code, manage users" or "no access".
pub(crate) fn access_summary(view: bool, code: bool, redact: bool, export_pdf: bool, manage_users: bool) -> String {
    let mut parts = Vec::new();
    if view { parts.push("view"); }
    if code { parts.push("code"); }
    if redact { parts.push("redact"); }
    if export_pdf { parts.push("export PDF"); }
    if manage_users { parts.push("manage users"); }
    if parts.is_empty() { "no access".to_string() } else { parts.join(", ") }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn record_access_change(
    conn: &Connection,
    matter_code: &str,
    email: &str,
    display_name: &str,
    action: &str,
    before_access: &str,
    after_access: &str,
    job_id: &str,
    changed_by: &str,
) -> Result<()> {
    conn.execute(
        "INSERT INTO matter_access_audit
         (matter_code, email, display_name, action, before_access, after_access, job_id, changed_by, changed_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![matter_code, email, display_name, action, before_access, after_access, job_id, changed_by, Utc::now().to_rfc3339()],
    )?;
    Ok(())
}

struct PurgeTarget {
    doc_id: String,
    control_number: String,
    filename: String,
    sha256: String,
}

impl VaultEngine {
    /// All stored settings for one matter, keyed by setting name.
    pub fn matter_settings(&self, matter_code: &str) -> Result<BTreeMap<String, MatterSetting>> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let mut stmt = conn.prepare(
            "SELECT setting_key, value_json, updated_by, updated_at FROM matter_settings WHERE matter_code = ?1",
        )?;
        let rows = stmt.query_map(params![matter_code.trim()], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
            ))
        })?;
        let mut out = BTreeMap::new();
        for row in rows {
            let (key, json, updated_by, updated_at) = row?;
            let value = serde_json::from_str(&json).unwrap_or(serde_json::Value::Null);
            out.insert(key, MatterSetting { value, updated_by, updated_at });
        }
        Ok(out)
    }

    /// One setting for every matter that has it, e.g. `modules` for the Matters Directory.
    pub fn setting_for_all_matters(&self, key: &str) -> Result<BTreeMap<String, serde_json::Value>> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let mut stmt =
            conn.prepare("SELECT matter_code, value_json FROM matter_settings WHERE setting_key = ?1")?;
        let rows = stmt.query_map(params![key], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        let mut out = BTreeMap::new();
        for row in rows {
            let (code, json) = row?;
            if let Ok(v) = serde_json::from_str(&json) {
                out.insert(code, v);
            }
        }
        Ok(out)
    }

    pub fn put_matter_setting(
        &self,
        matter_code: &str,
        key: &str,
        value: &serde_json::Value,
        operator_email: &str,
    ) -> Result<MatterSetting> {
        if setting_writer(key).is_none() {
            return Err(anyhow!("Unknown matter setting '{key}'."));
        }
        let json = serde_json::to_string(value)?;
        if json.len() > MAX_SETTING_BYTES {
            return Err(anyhow!(
                "Setting '{key}' is too large ({} KB; the limit is {} KB).",
                json.len() / 1024,
                MAX_SETTING_BYTES / 1024
            ));
        }
        let now = Utc::now().to_rfc3339();
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        conn.execute(
            r#"INSERT INTO matter_settings (matter_code, setting_key, value_json, updated_by, updated_at)
               VALUES (?1, ?2, ?3, ?4, ?5)
               ON CONFLICT(matter_code, setting_key) DO UPDATE SET
                 value_json = excluded.value_json,
                 updated_by = excluded.updated_by,
                 updated_at = excluded.updated_at"#,
            params![matter_code.trim(), key, json, operator_email, now],
        )?;
        Ok(MatterSetting { value: value.clone(), updated_by: operator_email.to_string(), updated_at: now })
    }

    /// Whether a companion app (`hold` or `timeline`) is open to this user on this matter.
    /// The app is on unless switched off, and a member may be individually allowed or blocked;
    /// with no per-user entry, any member who can view the matter gets in.
    pub fn companion_app_allows(&self, matter_code: &str, module: &str, email: &str) -> Result<bool> {
        let modules = {
            let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
            conn.query_row(
                "SELECT value_json FROM matter_settings WHERE matter_code = ?1 AND setting_key = 'modules'",
                params![matter_code.trim()],
                |r| r.get::<_, String>(0),
            )
            .optional()?
        };
        let cfg = modules
            .and_then(|j| serde_json::from_str::<serde_json::Value>(&j).ok())
            .and_then(|v| v.get(module).cloned());
        if let Some(cfg) = &cfg {
            if cfg.get("enabled").and_then(|e| e.as_bool()) == Some(false) {
                return Ok(false);
            }
            let em = email.trim().to_ascii_lowercase();
            if let Some(allowed) = cfg.get("users").and_then(|u| u.get(&em)).and_then(|a| a.as_bool()) {
                return Ok(allowed && self.matter_access(matter_code, email)?.is_some());
            }
        }
        Ok(self.matter_access(matter_code, email)?.is_some_and(|a| a.can_view))
    }

    pub fn purge_audit(&self, matter_code: &str, limit: usize) -> Result<Vec<PurgeAuditEntry>> {
        self.purge_audit_before(matter_code, limit, None)
    }

    pub fn purge_audit_before(&self, matter_code: &str, limit: usize, before: Option<i64>) -> Result<Vec<PurgeAuditEntry>> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let mut stmt = conn.prepare(
            r#"SELECT purge_id, matter_code, doc_id, control_number, filename, sha256, scope,
                      ticket_id, reason, outcome, purged_by, purged_at
               FROM document_purge_audit WHERE matter_code = ?1 AND purge_id < ?3
               ORDER BY purge_id DESC LIMIT ?2"#,
        )?;
        let rows = stmt.query_map(params![matter_code.trim(), limit as i64, before.unwrap_or(i64::MAX)], read_audit_row)?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    /// Permanently remove all or part of the named documents (by control number or doc ID) from
    /// one matter. Every document touched gets an append-only audit row, written in the same
    /// transaction as the database change; files are removed after that commits.
    pub fn purge_documents(
        &self,
        matter_code: &str,
        identifiers: &[String],
        by_doc_id: bool,
        scope: PurgeScope,
        ticket_id: &str,
        reason: &str,
        operator_email: &str,
    ) -> Result<PurgeResult> {
        let matter_code = matter_code.trim();
        let reason = reason.trim();
        if reason.is_empty() {
            return Err(anyhow!("A deletion reason is required."));
        }
        let mut wanted: Vec<String> = Vec::new();
        let mut seen = HashSet::new();
        for id in identifiers.iter().map(|s| s.trim()).filter(|s| !s.is_empty()) {
            if seen.insert(id.to_ascii_uppercase()) {
                wanted.push(id.to_string());
            }
        }
        if wanted.is_empty() {
            return Err(anyhow!("Name at least one control number to purge."));
        }
        if wanted.len() > MAX_PURGE_DOCS {
            return Err(anyhow!(
                "At most {MAX_PURGE_DOCS} documents can be purged at once ({} were named).",
                wanted.len()
            ));
        }

        let now = Utc::now().to_rfc3339();
        let mut not_found = Vec::new();
        let mut targets: Vec<PurgeTarget> = Vec::new();
        let mut purged = Vec::new();
        // Native files to delete once the transaction commits: (index into `purged`, sha256).
        let mut blobs_to_delete: Vec<(usize, String)> = Vec::new();

        {
            let mut conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
            let tx = conn.transaction()?;
            let field = if by_doc_id { "doc_id" } else { "control_number COLLATE NOCASE" };
            {
                let mut stmt = tx.prepare(&format!(
                    "SELECT doc_id, control_number, filename, sha256 FROM documents
                     WHERE matter_code = ?1 AND {field} = ?2 LIMIT 2"
                ))?;
                for id in &wanted {
                    let mut rows = stmt.query_map(params![matter_code, id], |r| {
                        Ok(PurgeTarget {
                            doc_id: r.get(0)?,
                            control_number: r.get(1)?,
                            filename: r.get(2)?,
                            sha256: r.get(3)?,
                        })
                    })?;
                    match rows.next().transpose()? {
                        Some(t) => targets.push(t),
                        None => not_found.push(id.clone()),
                    }
                    if rows.next().transpose()?.is_some() {
                        return Err(anyhow!("Ambiguous control number {id}. Use checked documents instead."));
                    }
                }
            }
            if !not_found.is_empty() {
                return Ok(PurgeResult { purged, not_found, failed_cleanup: Vec::new() });
            }
            for t in &targets {
                let mut outcome: Vec<&str> = Vec::new();
                if scope == PurgeScope::All {
                    tx.execute("DELETE FROM documents WHERE doc_id = ?1", params![t.doc_id])?;
                    tx.execute("DELETE FROM overlay_diffs WHERE doc_id = ?1", params![t.doc_id])?;
                    // Items of a production that was already produced stay as the record of
                    // what left the building; unfinished productions drop the document.
                    tx.execute(
                        r#"DELETE FROM production_items WHERE doc_id = ?1 AND prod_id IN
                           (SELECT prod_id FROM production_sets WHERE produced_at IS NULL)"#,
                        params![t.doc_id],
                    )?;
                    tx.execute("DELETE FROM review_batch_docs WHERE doc_id = ?1", params![t.doc_id])?;
                    tx.execute("DELETE FROM coding_decisions WHERE document_id = ?1", params![t.doc_id])?;
                    tx.execute("DELETE FROM document_locks WHERE document_id = ?1", params![t.doc_id])?;
                    outcome.push("record, coding and batch entries removed");
                } else if scope.clears_text() {
                    tx.execute(
                        "UPDATE documents SET text_body = '', ocr_status = 'PURGED' WHERE doc_id = ?1",
                        params![t.doc_id],
                    )?;
                    outcome.push("extracted text cleared");
                }
                if scope.clears_images() {
                    outcome.push("image cleanup pending");
                }
                let mut native_note = String::new();
                if scope.clears_native() {
                    // Native files are stored once per hash, so keep one another document uses.
                    let still_used: i64 = tx.query_row(
                        "SELECT COUNT(*) FROM documents WHERE sha256 = ?1 AND doc_id <> ?2",
                        params![t.sha256, t.doc_id],
                        |r| r.get(0),
                    )?;
                    native_note = if still_used > 0 {
                        format!("native file kept: shared with {still_used} other document(s)")
                    } else {
                        blobs_to_delete.push((purged.len(), t.sha256.clone()));
                        "native cleanup pending".to_string()
                    };
                }
                if !native_note.is_empty() {
                    outcome.push(&native_note);
                }
                let outcome_text = outcome.join("; ");
                tx.execute(
                    r#"INSERT INTO document_purge_audit
                       (matter_code, doc_id, control_number, filename, sha256, scope, ticket_id,
                        reason, outcome, purged_by, purged_at)
                       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)"#,
                    params![
                        matter_code,
                        t.doc_id,
                        t.control_number,
                        t.filename,
                        t.sha256,
                        scope.as_str(),
                        ticket_id.trim(),
                        reason,
                        outcome_text,
                        operator_email,
                        now
                    ],
                )?;
                purged.push(PurgeAuditEntry {
                    purge_id: tx.last_insert_rowid(),
                    matter_code: matter_code.to_string(),
                    doc_id: t.doc_id.clone(),
                    control_number: t.control_number.clone(),
                    filename: t.filename.clone(),
                    sha256: t.sha256.clone(),
                    scope: scope.as_str().to_string(),
                    ticket_id: ticket_id.trim().to_string(),
                    reason: reason.to_string(),
                    outcome: outcome_text,
                    purged_by: operator_email.to_string(),
                    purged_at: now.clone(),
                });
            }
            tx.commit()?;
        }

        // Search index: drop the document, or re-add it without its text.
        if scope.clears_text() && !targets.is_empty() {
            if scope == PurgeScope::All {
                let mut writer = self.writer.lock().unwrap_or_else(|e| e.into_inner());
                for t in &targets {
                    writer.delete_term(Term::from_field_text(self.fields.doc_id, &t.doc_id));
                }
                writer.commit()?;
            } else {
                let ids: HashSet<String> = targets.iter().map(|t| t.doc_id.clone()).collect();
                self.reindex_documents(&ids)?;
            }
        }

        // Files, after the database change is committed.
        let img_dir = self.blobs_dir.parent().unwrap_or(&self.blobs_dir).join("rendered_images");
        let mut failed_cleanup = Vec::new();
        let remove = |path: std::path::PathBuf| match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.to_string()),
        };
        for (idx, entry) in purged.iter_mut().enumerate() {
            let mut errors = Vec::new();
            if scope.clears_images() {
                if Self::is_safe_doc_id(&entry.doc_id) {
                    for ext in ["tif", "bmp", "png"] {
                        if let Err(e) = remove(img_dir.join(format!("{}.{ext}", entry.doc_id))) {
                            errors.push(format!("{ext}: {e}"));
                        }
                    }
                } else {
                    errors.push("invalid image identifier".to_owned());
                }
                let note = if errors.is_empty() { "rendered images deleted" } else { "image cleanup incomplete" };
                entry.outcome = entry.outcome.replace("image cleanup pending", note);
            }
            let blob = blobs_to_delete.iter().find(|(i, _)| *i == idx);
            if !scope.clears_images() && blob.is_none() {
                continue;
            }
            if let Some((_, sha)) = blob {
                let result = if is_hex_digest(sha) {
                    remove(self.blobs_dir.join(sha))
                } else {
                    Err("unexpected storage name".to_owned())
                };
                let note = match result {
                    Ok(()) => "native file deleted",
                    Err(e) => {
                        errors.push(format!("native: {e}"));
                        "native file NOT deleted"
                    }
                };
                entry.outcome = entry.outcome.replace("native cleanup pending", note);
            }
            let event = if errors.is_empty() {
                "cleanup"
            } else {
                failed_cleanup.push(entry.control_number.clone());
                entry.outcome.push_str(&format!(" ({})", errors.join(", ")));
                "file-error"
            };
            // Keep the original intent immutable. Record completion only after file I/O.
            let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
            conn.execute(
                "INSERT INTO document_purge_audit
                 (matter_code, doc_id, control_number, filename, sha256, scope, ticket_id,
                  reason, outcome, purged_by, purged_at)
                 SELECT matter_code, doc_id, control_number, filename, sha256, ?1, ticket_id,
                        reason, ?2, purged_by, ?3 FROM document_purge_audit WHERE purge_id = ?4",
                params![format!("{}:{event}", entry.scope), entry.outcome, Utc::now().to_rfc3339(), entry.purge_id],
            )?;
        }
        Ok(PurgeResult { purged, not_found, failed_cleanup })
    }
}

fn is_hex_digest(s: &str) -> bool {
    s.len() == 64 && s.chars().all(|c| c.is_ascii_hexdigit())
}

fn read_audit_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<PurgeAuditEntry> {
    Ok(PurgeAuditEntry {
        purge_id: r.get(0)?,
        matter_code: r.get(1)?,
        doc_id: r.get(2)?,
        control_number: r.get(3)?,
        filename: r.get(4)?,
        sha256: r.get(5)?,
        scope: r.get(6)?,
        ticket_id: r.get(7)?,
        reason: r.get(8)?,
        outcome: r.get(9)?,
        purged_by: r.get(10)?,
        purged_at: r.get(11)?,
    })
}

/// A matter's culling rules (the `exclusions` setting), applied while ingesting.
#[derive(Debug, Default, Clone)]
pub(crate) struct CullRules {
    exts: HashSet<String>,
    senders: Vec<String>,
    start: Option<chrono::NaiveDate>,
    end: Option<chrono::NaiveDate>,
    priv_terms: Vec<String>,
}

fn split_list(v: &serde_json::Value, key: &str) -> Vec<String> {
    v.get(key)
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .split([',', ';', '\n'])
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect()
}

fn parse_day(v: &serde_json::Value, key: &str) -> Option<chrono::NaiveDate> {
    let s = v.get(key)?.as_str()?.trim();
    chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").ok()
}

/// Dates as they appear in email headers and in `sent_date`.
pub(crate) fn parse_sent_day(raw: &str) -> Option<chrono::NaiveDate> {
    let raw = raw.trim();
    if let Ok(dt) = chrono::DateTime::parse_from_rfc2822(raw) {
        return Some(dt.date_naive());
    }
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(raw) {
        return Some(dt.date_naive());
    }
    raw.get(..10).and_then(|d| chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d").ok())
}

impl CullRules {
    pub(crate) fn from_setting(v: &serde_json::Value) -> Self {
        CullRules {
            exts: split_list(v, "exts").into_iter().map(|e| e.trim_start_matches('.').to_string()).collect(),
            senders: split_list(v, "domains"),
            start: parse_day(v, "start"),
            end: parse_day(v, "end"),
            priv_terms: split_list(v, "privTerms"),
        }
    }

    pub(crate) fn excludes_ext(&self, ext: &str) -> bool {
        !ext.is_empty() && self.exts.contains(&ext.to_ascii_lowercase())
    }

    pub(crate) fn has_email_rules(&self) -> bool {
        !self.senders.is_empty() || self.start.is_some() || self.end.is_some()
    }

    /// Why an email should be culled, given its From and Date headers.
    pub(crate) fn email_cull_reason(&self, from: &str, date: &str) -> Option<String> {
        let from_lc = from.to_ascii_lowercase();
        let addresses: Vec<&str> = from_lc
            .split(|c: char| c == '<' || c == '>' || c == ',' || c.is_whitespace() || c == '"')
            .filter(|p| p.contains('@'))
            .collect();
        for rule in &self.senders {
            let hit = addresses.iter().any(|addr| {
                if rule.contains('@') {
                    addr == rule
                } else {
                    addr.ends_with(&format!("@{rule}")) || addr.ends_with(&format!(".{rule}"))
                }
            });
            if hit {
                return Some(format!("sender matches excluded '{rule}'"));
            }
        }
        if self.start.is_some() || self.end.is_some() {
            if let Some(day) = parse_sent_day(date) {
                if self.start.is_some_and(|s| day < s) || self.end.is_some_and(|e| day > e) {
                    return Some(format!("sent {day}, outside the matter date range"));
                }
            }
        }
        None
    }

    pub(crate) fn privilege_hit(&self, text: &str) -> Option<&str> {
        if self.priv_terms.is_empty() {
            return None;
        }
        let lc = text.to_ascii_lowercase();
        self.priv_terms.iter().find(|t| lc.contains(t.as_str())).map(|t| t.as_str())
    }
}

impl VaultEngine {
    pub(crate) fn cull_rules(&self, matter_code: &str) -> CullRules {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        conn.query_row(
            "SELECT value_json FROM matter_settings WHERE matter_code = ?1 AND setting_key = 'exclusions'",
            params![matter_code.trim()],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .ok()
        .flatten()
        .and_then(|j| serde_json::from_str::<serde_json::Value>(&j).ok())
        .map(|v| CullRules::from_setting(&v))
        .unwrap_or_default()
    }
}
