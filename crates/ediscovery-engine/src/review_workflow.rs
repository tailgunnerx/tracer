use anyhow::{anyhow, Result};
use chrono::{DateTime, Duration, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

use crate::VaultEngine;

// ---------------------------------------------------------------------------
// Data Models
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReviewQueue {
    pub queue_id: String,
    pub workspace_id: String,
    pub name: String,
    pub queue_type: String, // "BATCHED" | "LINEAR"
    pub saved_search_id: Option<String>,
    pub layout_id: String,
    pub batch_size: i64,
    pub status: String, // "ACTIVE" | "PAUSED" | "COMPLETED"
    pub total_docs: i64,
    pub coded_docs: i64,
    pub created_by: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReviewBatch {
    pub batch_id: String,
    pub queue_id: String,
    pub workspace_id: String,
    pub batch_number: i64,
    pub status: String, // "UNASSIGNED" | "CHECKED_OUT" | "PENDING" | "COMPLETE"
    pub assigned_to: Option<String>,
    pub checked_out_at: Option<String>,
    pub checked_in_at: Option<String>,
    pub total_docs: i64,
    pub coded_docs: i64,
    pub doc_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CodingLayout {
    pub layout_id: String,
    pub workspace_id: String,
    pub name: String,
    pub schema_json: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateQueueInput {
    pub workspace_id: String,
    pub name: String,
    pub queue_type: String, // "BATCHED" | "LINEAR"
    pub saved_search_id: Option<String>,
    pub layout_id: Option<String>,
    pub batch_size: Option<i64>,
    pub custodian: Option<String>,
    pub file_ext: Option<String>,
    pub unreviewed_only: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CodeDocumentInput {
    pub workspace_id: String,
    pub queue_id: Option<String>,
    pub batch_id: Option<String>,
    pub layout_id: Option<String>,
    pub session_id: Option<String>,
    pub reviewer_group: Option<String>, // "FIRST_PASS" | "QC"
    pub decisions: HashMap<String, String>,
    pub propagate_family: Option<bool>,
    pub is_mass_edit: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CodeDocumentResult {
    pub doc_id: String,
    pub propagated_count: usize,
    pub next_doc_id: Option<String>,
    pub batch_remaining: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditEventInput {
    pub workspace_id: String,
    pub queue_id: Option<String>,
    pub document_id: String,
    pub session_id: Option<String>,
    pub event_type: String, // "VIEW" | "EDIT" | "MASS_EDIT" | "PROPAGATE" | "SKIP"
    pub field_id: Option<String>,
    pub old_value: Option<String>,
    pub new_value: Option<String>,
    pub reviewer_group: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReviewerProductivityRow {
    pub user_id: String,
    pub active_usage_seconds: i64,
    pub total_views: i64,
    pub distinct_views: i64,
    pub total_edits: i64,
    pub distinct_edits: i64,
    pub distinct_edits_per_hour: f64,
    pub avg_seconds_per_doc: f64,
    pub positive_rate: f64,
    pub mass_edits: i64,
    pub propagations: i64,
    pub skips: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QcOverturnSummary {
    pub total_qc_comparisons: i64,
    pub overturn_count: i64,
    pub overturn_rate: f64,
    pub by_field: Vec<QcOverturnFieldRow>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QcOverturnFieldRow {
    pub field_id: String,
    pub comparisons: i64,
    pub overturns: i64,
    pub overturn_rate: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReviewMetricsResponse {
    pub workspace_id: String,
    pub downtime_threshold_minutes: i64,
    pub reviewers: Vec<ReviewerProductivityRow>,
    pub qc_overturns: QcOverturnSummary,
    pub queues: Vec<ReviewQueue>,
}

// ---------------------------------------------------------------------------
// Phase 1: Schema Migrations & Default Coding Layout Seed
// ---------------------------------------------------------------------------

pub const DEFAULT_CODING_LAYOUT_JSON: &str = r#"{
  "version": 1,
  "fields": [
    {
      "id": "responsiveness",
      "label": "Responsiveness",
      "type": "radio",
      "required": true,
      "options": ["Responsive", "Non-Responsive", "Hot Doc", "Technical Issue"]
    },
    {
      "id": "privilege_tag",
      "label": "Privilege",
      "type": "radio",
      "required": true,
      "options": ["None", "Potentially Privileged", "Attorney-Client Privileged", "Work Product", "Confidential"]
    },
    {
      "id": "privilege_reason",
      "label": "Privilege Basis / Reason",
      "type": "text",
      "required": false,
      "placeholder": "Required when marked Privileged or Work Product",
      "required_if": {
        "field": "privilege_tag",
        "in": ["Attorney-Client Privileged", "Work Product"]
      }
    },
    {
      "id": "issue_tags",
      "label": "Issue Codes",
      "type": "text",
      "required": false,
      "placeholder": "e.g., Valuation, SEC Inquiry, Board Minutes"
    },
    {
      "id": "reviewer_notes",
      "label": "Reviewer Notes",
      "type": "textarea",
      "required": false,
      "placeholder": "Optional substantive or QC notes..."
    }
  ]
}"#;

pub fn init_review_workflow_schema(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS coding_layouts (
            layout_id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL,
            name TEXT NOT NULL,
            schema_json TEXT NOT NULL,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS review_queues (
            queue_id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL,
            name TEXT NOT NULL,
            queue_type TEXT NOT NULL,
            saved_search_id TEXT,
            layout_id TEXT NOT NULL,
            batch_size INTEGER NOT NULL DEFAULT 50,
            status TEXT NOT NULL DEFAULT 'ACTIVE',
            total_docs INTEGER NOT NULL DEFAULT 0,
            created_by TEXT NOT NULL,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS review_batches (
            batch_id TEXT PRIMARY KEY,
            queue_id TEXT NOT NULL,
            workspace_id TEXT NOT NULL,
            batch_number INTEGER NOT NULL,
            status TEXT NOT NULL DEFAULT 'UNASSIGNED',
            assigned_to TEXT,
            checked_out_at TEXT,
            checked_in_at TEXT,
            total_docs INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS review_batch_docs (
            batch_id TEXT NOT NULL,
            queue_id TEXT NOT NULL,
            doc_id TEXT NOT NULL,
            seq_order INTEGER NOT NULL,
            PRIMARY KEY (batch_id, doc_id)
        );
        CREATE INDEX IF NOT EXISTS idx_rbd_queue ON review_batch_docs(queue_id, seq_order);

        CREATE TABLE IF NOT EXISTS coding_decisions (
            decision_id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL,
            document_id TEXT NOT NULL,
            queue_id TEXT,
            field_id TEXT NOT NULL,
            value TEXT NOT NULL,
            user_id TEXT NOT NULL,
            reviewer_group TEXT NOT NULL DEFAULT 'FIRST_PASS',
            updated_at TEXT NOT NULL,
            UNIQUE(workspace_id, document_id, field_id, reviewer_group)
        );

        CREATE TABLE IF NOT EXISTS document_locks (
            document_id TEXT PRIMARY KEY,
            queue_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            locked_at TEXT NOT NULL,
            expires_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS review_audit_events (
            event_id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            document_id TEXT NOT NULL,
            queue_id TEXT,
            event_type TEXT NOT NULL,
            field_id TEXT,
            old_value TEXT,
            new_value TEXT,
            reviewer_group TEXT NOT NULL DEFAULT 'FIRST_PASS',
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_rae_ws_ts ON review_audit_events(workspace_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_rae_doc_field ON review_audit_events(document_id, field_id);
        "#,
    )?;

    // Ensure a default global coding layout exists
    conn.execute(
        "INSERT OR IGNORE INTO coding_layouts (layout_id, workspace_id, name, schema_json, created_at)
         VALUES ('LAY-DEFAULT', '*', 'First-Pass & Privilege Review (Standard)', ?1, ?2)",
        params![DEFAULT_CODING_LAYOUT_JSON, Utc::now().to_rfc3339()],
    )?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Audit Event Writer (Append-Only)
// ---------------------------------------------------------------------------

pub fn write_audit_event(
    conn: &Connection,
    workspace_id: &str,
    user_id: &str,
    session_id: &str,
    document_id: &str,
    queue_id: Option<&str>,
    event_type: &str,
    field_id: Option<&str>,
    old_value: Option<&str>,
    new_value: Option<&str>,
    reviewer_group: &str,
) -> Result<String> {
    let event_id = format!("AUD-{}", &Uuid::new_v4().to_string()[..10].to_uppercase());
    let now = Utc::now().to_rfc3339();
    conn.execute(
        "INSERT INTO review_audit_events
            (event_id, workspace_id, user_id, session_id, document_id, queue_id, event_type, field_id, old_value, new_value, reviewer_group, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        params![
            event_id,
            workspace_id,
            user_id,
            session_id,
            document_id,
            queue_id,
            event_type,
            field_id,
            old_value,
            new_value,
            reviewer_group,
            now
        ],
    )?;
    Ok(event_id)
}

// ---------------------------------------------------------------------------
// VaultEngine Methods for Review Workflow
// ---------------------------------------------------------------------------

impl VaultEngine {
    pub fn list_coding_layouts(&self, workspace_id: Option<&str>) -> Result<Vec<CodingLayout>> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let mut stmt = conn.prepare(
            "SELECT layout_id, workspace_id, name, schema_json, created_at
             FROM coding_layouts
             WHERE workspace_id = '*' OR workspace_id = COALESCE(?1, '*')
             ORDER BY created_at ASC",
        )?;
        let rows = stmt
            .query_map(params![workspace_id], |r| {
                Ok(CodingLayout {
                    layout_id: r.get(0)?,
                    workspace_id: r.get(1)?,
                    name: r.get(2)?,
                    schema_json: r.get(3)?,
                    created_at: r.get(4)?,
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn record_review_audit(&self, user_id: &str, input: AuditEventInput) -> Result<String> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let sess = input
            .session_id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("SES-{}", user_id));
        let grp = input
            .reviewer_group
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "FIRST_PASS".to_string());
        write_audit_event(
            &conn,
            &input.workspace_id,
            user_id,
            &sess,
            &input.document_id,
            input.queue_id.as_deref(),
            &input.event_type,
            input.field_id.as_deref(),
            input.old_value.as_deref(),
            input.new_value.as_deref(),
            &grp,
        )
    }

    /// Phase 2.1 & 2.2: Create BATCHED or LINEAR queue with family-aware batching.
    pub fn create_review_queue(&self, user_id: &str, input: CreateQueueInput) -> Result<ReviewQueue> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let qtype = match input.queue_type.to_uppercase().as_str() {
            "LINEAR" => "LINEAR",
            _ => "BATCHED",
        };
        let batch_size = input.batch_size.unwrap_or(50).clamp(1, 5000);
        let layout_id = input
            .layout_id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "LAY-DEFAULT".to_string());

        // Fetch eligible published documents in this workspace/matter, preserving family grouping
        let mut sql = String::from(
            "SELECT doc_id, COALESCE(NULLIF(family_id, ''), doc_id) AS fam
             FROM documents
             WHERE matter_code = ?1 AND published_to_review = 1",
        );
        let mut dyn_params: Vec<String> = vec![input.workspace_id.clone()];
        if let Some(c) = input.custodian.as_deref().filter(|s| !s.trim().is_empty()) {
            dyn_params.push(c.to_string());
            sql.push_str(&format!(" AND custodian = ?{}", dyn_params.len()));
        }
        if let Some(ext) = input.file_ext.as_deref().filter(|s| !s.trim().is_empty()) {
            dyn_params.push(ext.to_lowercase());
            sql.push_str(&format!(" AND LOWER(file_ext) = ?{}", dyn_params.len()));
        }
        if input.unreviewed_only.unwrap_or(false) {
            sql.push_str(" AND (review_status IS NULL OR review_status != 'Reviewed')");
        }
        sql.push_str(" ORDER BY fam ASC, CASE WHEN parent_doc_id IS NULL OR parent_doc_id = '' THEN 0 ELSE 1 END ASC, control_number ASC");

        let mut stmt = conn.prepare(&sql)?;
        let param_refs: Vec<&dyn rusqlite::ToSql> =
            dyn_params.iter().map(|s| s as &dyn rusqlite::ToSql).collect();
        let doc_rows: Vec<(String, String)> = stmt
            .query_map(param_refs.as_slice(), |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<std::result::Result<Vec<_>, _>>()?;

        // Group documents by family_id so parent emails & attachments are NEVER split across batches
        let mut family_order: Vec<String> = Vec::new();
        let mut family_map: HashMap<String, Vec<String>> = HashMap::new();
        for (doc_id, fam) in &doc_rows {
            if !family_map.contains_key(fam) {
                family_order.push(fam.clone());
            }
            family_map.entry(fam.clone()).or_default().push(doc_id.clone());
        }

        let queue_id = format!("QUE-{}", &Uuid::new_v4().to_string()[..8].to_uppercase());
        let now = Utc::now().to_rfc3339();
        let total_docs = doc_rows.len() as i64;

        conn.execute(
            "INSERT INTO review_queues
                (queue_id, workspace_id, name, queue_type, saved_search_id, layout_id, batch_size, status, total_docs, created_by, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'ACTIVE', ?8, ?9, ?10)",
            params![
                queue_id,
                input.workspace_id,
                input.name.trim(),
                qtype,
                input.saved_search_id,
                layout_id,
                batch_size,
                total_docs,
                user_id,
                now
            ],
        )?;

        if qtype == "BATCHED" {
            let mut batches: Vec<Vec<String>> = Vec::new();
            let mut current: Vec<String> = Vec::new();
            for fam in family_order {
                let members = family_map.remove(&fam).unwrap_or_default();
                if !current.is_empty() && (current.len() + members.len()) as i64 > batch_size {
                    batches.push(current);
                    current = Vec::new();
                }
                current.extend(members);
            }
            if !current.is_empty() {
                batches.push(current);
            }

            for (idx, docs_in_batch) in batches.into_iter().enumerate() {
                let batch_id = format!("RBT-{}", &Uuid::new_v4().to_string()[..8].to_uppercase());
                conn.execute(
                    "INSERT INTO review_batches (batch_id, queue_id, workspace_id, batch_number, status, total_docs)
                     VALUES (?1, ?2, ?3, ?4, 'UNASSIGNED', ?5)",
                    params![
                        batch_id,
                        queue_id,
                        input.workspace_id,
                        (idx + 1) as i64,
                        docs_in_batch.len() as i64
                    ],
                )?;
                for (seq, doc_id) in docs_in_batch.into_iter().enumerate() {
                    conn.execute(
                        "INSERT INTO review_batch_docs (batch_id, queue_id, doc_id, seq_order)
                         VALUES (?1, ?2, ?3, ?4)",
                        params![batch_id, queue_id, doc_id, (seq + 1) as i64],
                    )?;
                }
            }
        } else {
            // LINEAR queue: single logical pool batch for ordering
            let pool_id = format!("LIN-{}", &Uuid::new_v4().to_string()[..8].to_uppercase());
            conn.execute(
                "INSERT INTO review_batches (batch_id, queue_id, workspace_id, batch_number, status, total_docs)
                 VALUES (?1, ?2, ?3, 1, 'ACTIVE', ?4)",
                params![pool_id, queue_id, input.workspace_id, total_docs],
            )?;
            let mut seq = 1i64;
            for fam in family_order {
                for doc_id in family_map.remove(&fam).unwrap_or_default() {
                    conn.execute(
                        "INSERT INTO review_batch_docs (batch_id, queue_id, doc_id, seq_order)
                         VALUES (?1, ?2, ?3, ?4)",
                        params![pool_id, queue_id, doc_id, seq],
                    )?;
                    seq += 1;
                }
            }
        }

        Ok(ReviewQueue {
            queue_id,
            workspace_id: input.workspace_id,
            name: input.name,
            queue_type: qtype.to_string(),
            saved_search_id: input.saved_search_id,
            layout_id,
            batch_size,
            status: "ACTIVE".to_string(),
            total_docs,
            coded_docs: 0,
            created_by: user_id.to_string(),
            created_at: now,
        })
    }

    pub fn list_review_queues(&self, workspace_id: &str) -> Result<Vec<ReviewQueue>> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let mut stmt = conn.prepare(
            "SELECT q.queue_id, q.workspace_id, q.name, q.queue_type, q.saved_search_id,
                    q.layout_id, q.batch_size, q.status, q.total_docs, q.created_by, q.created_at,
                    (SELECT COUNT(DISTINCT rbd.doc_id)
                     FROM review_batch_docs rbd
                     JOIN documents d ON d.doc_id = rbd.doc_id
                     WHERE rbd.queue_id = q.queue_id AND d.review_status = 'Reviewed') AS coded_docs
             FROM review_queues q
             WHERE q.workspace_id = ?1
             ORDER BY q.created_at DESC",
        )?;
        let rows = stmt
            .query_map(params![workspace_id], |r| {
                Ok(ReviewQueue {
                    queue_id: r.get(0)?,
                    workspace_id: r.get(1)?,
                    name: r.get(2)?,
                    queue_type: r.get(3)?,
                    saved_search_id: r.get(4)?,
                    layout_id: r.get(5)?,
                    batch_size: r.get(6)?,
                    status: r.get(7)?,
                    total_docs: r.get(8)?,
                    created_by: r.get(9)?,
                    created_at: r.get(10)?,
                    coded_docs: r.get(11)?,
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn update_review_queue_status(&self, queue_id: &str, status: &str) -> Result<()> {
        let clean = match status.to_uppercase().as_str() {
            "ACTIVE" | "PAUSED" | "COMPLETED" => status.to_uppercase(),
            _ => return Err(anyhow!("Invalid queue status")),
        };
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        conn.execute(
            "UPDATE review_queues SET status = ?1 WHERE queue_id = ?2",
            params![clean, queue_id],
        )?;
        Ok(())
    }

    pub fn list_review_batches(&self, queue_id: &str) -> Result<Vec<ReviewBatch>> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let mut stmt = conn.prepare(
            "SELECT b.batch_id, b.queue_id, b.workspace_id, b.batch_number, b.status,
                    b.assigned_to, b.checked_out_at, b.checked_in_at, b.total_docs,
                    (SELECT COUNT(DISTINCT rbd.doc_id)
                     FROM review_batch_docs rbd
                     JOIN documents d ON d.doc_id = rbd.doc_id
                     WHERE rbd.batch_id = b.batch_id AND d.review_status = 'Reviewed') AS coded_docs
             FROM review_batches b
             WHERE b.queue_id = ?1
             ORDER BY b.batch_number ASC",
        )?;
        let mut batches: Vec<ReviewBatch> = stmt
            .query_map(params![queue_id], |r| {
                Ok(ReviewBatch {
                    batch_id: r.get(0)?,
                    queue_id: r.get(1)?,
                    workspace_id: r.get(2)?,
                    batch_number: r.get(3)?,
                    status: r.get(4)?,
                    assigned_to: r.get(5)?,
                    checked_out_at: r.get(6)?,
                    checked_in_at: r.get(7)?,
                    total_docs: r.get(8)?,
                    coded_docs: r.get(9)?,
                    doc_ids: Vec::new(),
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;

        let mut dstmt = conn.prepare(
            "SELECT doc_id FROM review_batch_docs WHERE batch_id = ?1 ORDER BY seq_order ASC",
        )?;
        for b in &mut batches {
            b.doc_ids = dstmt
                .query_map(params![b.batch_id], |r| r.get(0))?
                .collect::<std::result::Result<Vec<String>, _>>()?;
        }
        Ok(batches)
    }

    pub fn checkout_review_batch(&self, batch_id: &str, user_id: &str) -> Result<ReviewBatch> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let current: Option<(String, Option<String>, String)> = conn
            .query_row(
                "SELECT status, assigned_to, queue_id FROM review_batches WHERE batch_id = ?1",
                params![batch_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let Some((status, assigned_to, queue_id)) = current else {
            return Err(anyhow!("Batch not found"));
        };
        if status == "CHECKED_OUT" && assigned_to.as_deref() != Some(user_id) {
            return Err(anyhow!(
                "Batch is already checked out by {}",
                assigned_to.unwrap_or_default()
            ));
        }
        let now = Utc::now().to_rfc3339();
        conn.execute(
            "UPDATE review_batches
             SET status = 'CHECKED_OUT', assigned_to = ?1, checked_out_at = ?2, checked_in_at = NULL
             WHERE batch_id = ?3",
            params![user_id, now, batch_id],
        )?;
        drop(conn);
        let batches = self.list_review_batches(&queue_id)?;
        batches
            .into_iter()
            .find(|b| b.batch_id == batch_id)
            .ok_or_else(|| anyhow!("Batch not found after checkout"))
    }

    pub fn checkin_review_batch(
        &self,
        batch_id: &str,
        status: &str,
        assign_to: Option<&str>,
    ) -> Result<ReviewBatch> {
        let next_status = match status.to_uppercase().as_str() {
            "COMPLETE" => "COMPLETE",
            "UNASSIGNED" => "UNASSIGNED",
            _ => "PENDING",
        };
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let queue_id: Option<String> = conn
            .query_row(
                "SELECT queue_id FROM review_batches WHERE batch_id = ?1",
                params![batch_id],
                |r| r.get(0),
            )
            .optional()?;
        let Some(queue_id) = queue_id else {
            return Err(anyhow!("Batch not found"));
        };
        let now = Utc::now().to_rfc3339();
        if let Some(target_user) = assign_to {
            conn.execute(
                "UPDATE review_batches SET assigned_to = ?1, status = ?2 WHERE batch_id = ?3",
                params![target_user, next_status, batch_id],
            )?;
        } else {
            let clear_assignee = next_status == "UNASSIGNED" || next_status == "PENDING";
            conn.execute(
                "UPDATE review_batches
                 SET status = ?1,
                     checked_in_at = ?2,
                     assigned_to = CASE WHEN ?3 THEN NULL ELSE assigned_to END
                 WHERE batch_id = ?4",
                params![next_status, now, clear_assignee, batch_id],
            )?;
        }
        drop(conn);
        let batches = self.list_review_batches(&queue_id)?;
        batches
            .into_iter()
            .find(|b| b.batch_id == batch_id)
            .ok_or_else(|| anyhow!("Batch not found after checkin"))
    }

    /// Phase 2.3: For LINEAR queues, atomically acquire a 15-min TTL lock on the next uncoded doc.
    pub fn next_linear_queue_doc(&self, queue_id: &str, user_id: &str) -> Result<Option<String>> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let now = Utc::now();
        let now_str = now.to_rfc3339();
        let expires_str = (now + Duration::minutes(15)).to_rfc3339();

        // Purge expired locks first
        conn.execute(
            "DELETE FROM document_locks WHERE expires_at <= ?1",
            params![now_str],
        )?;

        // Find next uncoded doc in queue not locked by another user
        let next_doc: Option<String> = conn
            .query_row(
                "SELECT rbd.doc_id
                 FROM review_batch_docs rbd
                 JOIN documents d ON d.doc_id = rbd.doc_id
                 LEFT JOIN document_locks l ON l.document_id = rbd.doc_id
                 WHERE rbd.queue_id = ?1
                   AND (d.review_status IS NULL OR d.review_status != 'Reviewed')
                   AND (l.document_id IS NULL OR l.user_id = ?2)
                 ORDER BY rbd.seq_order ASC
                 LIMIT 1",
                params![queue_id, user_id],
                |r| r.get(0),
            )
            .optional()?;

        if let Some(ref doc_id) = next_doc {
            conn.execute(
                "INSERT INTO document_locks (document_id, queue_id, user_id, locked_at, expires_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(document_id) DO UPDATE SET
                   queue_id = excluded.queue_id,
                   user_id = excluded.user_id,
                   locked_at = excluded.locked_at,
                   expires_at = excluded.expires_at",
                params![doc_id, queue_id, user_id, now_str, expires_str],
            )?;
        }
        Ok(next_doc)
    }

    /// Phase 2.3: Validate against coding_layout conditional rules, persist tags, optionally propagate
    /// to family members, write AuditEvents, release lock, and return next uncoded doc ID.
    pub fn code_document_workflow(
        &self,
        doc_id: &str,
        user_id: &str,
        input: CodeDocumentInput,
    ) -> Result<CodeDocumentResult> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let layout_id = input
            .layout_id
            .clone()
            .unwrap_or_else(|| "LAY-DEFAULT".to_string());

        // Validate conditional rules from coding_layout schema_json
        if let Some(schema_json) = conn
            .query_row(
                "SELECT schema_json FROM coding_layouts WHERE layout_id = ?1",
                params![layout_id],
                |r| r.get::<_, String>(0),
            )
            .optional()?
        {
            if let Ok(schema) = serde_json::from_str::<serde_json::Value>(&schema_json) {
                if let Some(fields) = schema.get("fields").and_then(|f| f.as_array()) {
                    for f in fields {
                        let fid = f.get("id").and_then(|x| x.as_str()).unwrap_or("");
                        let label = f.get("label").and_then(|x| x.as_str()).unwrap_or(fid);
                        let val = input.decisions.get(fid).map(|s| s.trim()).unwrap_or("");
                        if f.get("required").and_then(|x| x.as_bool()).unwrap_or(false) && val.is_empty() {
                            return Err(anyhow!("Field '{}' is required.", label));
                        }
                        if let Some(cond) = f.get("required_if") {
                            let ref_field = cond.get("field").and_then(|x| x.as_str()).unwrap_or("");
                            let ref_val = input.decisions.get(ref_field).map(|s| s.trim()).unwrap_or("");
                            if let Some(arr) = cond.get("in").and_then(|x| x.as_array()) {
                                let matched = arr.iter().any(|v| v.as_str() == Some(ref_val));
                                if matched && val.is_empty() {
                                    return Err(anyhow!(
                                        "Field '{}' is required when '{}' is '{}'.",
                                        label,
                                        ref_field,
                                        ref_val
                                    ));
                                }
                            }
                        }
                    }
                }
            }
        }

        let sess = input
            .session_id
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("SES-{}", user_id));
        let grp = input
            .reviewer_group
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "FIRST_PASS".to_string());
        let ev_type = if input.is_mass_edit.unwrap_or(false) {
            "MASS_EDIT"
        } else {
            "EDIT"
        };

        let apply_to_doc = |target_doc: &str, event_kind: &str| -> Result<()> {
            let now = Utc::now().to_rfc3339();
            for (fid, new_val) in &input.decisions {
                let old_val: Option<String> = conn
                    .query_row(
                        "SELECT value FROM coding_decisions
                         WHERE workspace_id = ?1 AND document_id = ?2 AND field_id = ?3 AND reviewer_group = ?4",
                        params![input.workspace_id, target_doc, fid, grp],
                        |r| r.get(0),
                    )
                    .optional()?;
                let dec_id = format!("DEC-{}", &Uuid::new_v4().to_string()[..10].to_uppercase());
                conn.execute(
                    "INSERT INTO coding_decisions
                        (decision_id, workspace_id, document_id, queue_id, field_id, value, user_id, reviewer_group, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                     ON CONFLICT(workspace_id, document_id, field_id, reviewer_group) DO UPDATE SET
                        value = excluded.value,
                        user_id = excluded.user_id,
                        updated_at = excluded.updated_at",
                    params![
                        dec_id,
                        input.workspace_id,
                        target_doc,
                        input.queue_id,
                        fid,
                        new_val,
                        user_id,
                        grp,
                        now
                    ],
                )?;
                write_audit_event(
                    &conn,
                    &input.workspace_id,
                    user_id,
                    &sess,
                    target_doc,
                    input.queue_id.as_deref(),
                    event_kind,
                    Some(fid),
                    old_val.as_deref(),
                    Some(new_val),
                    &grp,
                )?;
            }

            // Mirror standard fields onto documents table so Review Grid & Filters stay in sync
            let has_resp = if input.decisions.contains_key("responsiveness") { 1 } else { 0 };
            let resp = input.decisions.get("responsiveness").cloned().unwrap_or_default();
            let has_priv = if input.decisions.contains_key("privilege_tag") { 1 } else { 0 };
            let priv_tag = input.decisions.get("privilege_tag").cloned().unwrap_or_default();
            let has_tags = if input.decisions.contains_key("issue_tags") { 1 } else { 0 };
            let issue_tags = input.decisions.get("issue_tags").cloned().unwrap_or_default();
            let has_notes = if input.decisions.contains_key("reviewer_notes") { 1 } else { 0 };
            let notes = input.decisions.get("reviewer_notes").cloned().unwrap_or_default();
            let ws_filter = input.workspace_id.trim();
            conn.execute(
                "UPDATE documents
                 SET review_status = 'Reviewed',
                     responsiveness = CASE WHEN ?1 = 1 THEN ?2 ELSE responsiveness END,
                     privilege_tag = CASE WHEN ?3 = 1 THEN ?4 ELSE privilege_tag END,
                     issue_tags = CASE WHEN ?5 = 1 THEN ?6 ELSE issue_tags END,
                     reviewer_notes = CASE WHEN ?7 = 1 THEN ?8 ELSE reviewer_notes END
                 WHERE doc_id = ?9 AND (?10 = '' OR matter_code = ?10)",
                params![has_resp, resp, has_priv, priv_tag, has_tags, issue_tags, has_notes, notes, target_doc, ws_filter],
            )?;
            Ok(())
        };

        apply_to_doc(doc_id, ev_type)?;

        // Optional family propagation
        let mut propagated_count = 0usize;
        if input.propagate_family.unwrap_or(false) {
            let ws_filter = input.workspace_id.trim();
            let fam_id: Option<String> = conn
                .query_row(
                    "SELECT family_id FROM documents WHERE doc_id = ?1 AND (?2 = '' OR matter_code = ?2)",
                    params![doc_id, ws_filter],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(fam) = fam_id.filter(|s| !s.trim().is_empty()) {
                let mut fstmt = conn.prepare(
                    "SELECT doc_id FROM documents WHERE family_id = ?1 AND doc_id != ?2 AND (?3 = '' OR matter_code = ?3)",
                )?;
                let siblings: Vec<String> = fstmt
                    .query_map(params![fam, doc_id, ws_filter], |r| r.get(0))?
                    .collect::<std::result::Result<Vec<_>, _>>()?;
                for sib in siblings {
                    apply_to_doc(&sib, "PROPAGATE")?;
                    propagated_count += 1;
                }
            }
        }

        // Release any lock held on this doc
        conn.execute("DELETE FROM document_locks WHERE document_id = ?1", params![doc_id])?;

        // Determine next uncoded doc & remaining count in batch/queue
        let (next_doc_id, batch_remaining) = if let Some(ref bid) = input.batch_id {
            let rem: i64 = conn.query_row(
                "SELECT COUNT(*) FROM review_batch_docs rbd
                 JOIN documents d ON d.doc_id = rbd.doc_id
                 WHERE rbd.batch_id = ?1 AND (d.review_status IS NULL OR d.review_status != 'Reviewed')",
                params![bid],
                |r| r.get(0),
            )?;
            let next: Option<String> = conn
                .query_row(
                    "SELECT rbd.doc_id FROM review_batch_docs rbd
                     JOIN documents d ON d.doc_id = rbd.doc_id
                     WHERE rbd.batch_id = ?1 AND rbd.doc_id != ?2
                       AND (d.review_status IS NULL OR d.review_status != 'Reviewed')
                     ORDER BY rbd.seq_order ASC LIMIT 1",
                    params![bid, doc_id],
                    |r| r.get(0),
                )
                .optional()?;
            (next, rem)
        } else {
            (None, 0)
        };

        Ok(CodeDocumentResult {
            doc_id: doc_id.to_string(),
            propagated_count,
            next_doc_id,
            batch_remaining,
        })
    }

    /// Phase 4.2: Metrics Aggregation Service over review_audit_events + QC Overturn Report.
    pub fn compute_review_metrics(
        &self,
        workspace_id: &str,
        downtime_threshold_minutes: i64,
        date_from: Option<&str>,
        date_to: Option<&str>,
    ) -> Result<ReviewMetricsResponse> {
        let threshold_mins = downtime_threshold_minutes.clamp(1, 120);
        let threshold_secs = threshold_mins * 60;
        let queues = self.list_review_queues(workspace_id)?;

        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let mut sql = String::from(
            "SELECT user_id, session_id, document_id, event_type, field_id, new_value, reviewer_group, created_at
             FROM review_audit_events
             WHERE workspace_id = ?1",
        );
        let mut dparams: Vec<String> = vec![workspace_id.to_string()];
        if let Some(df) = date_from.filter(|s| !s.trim().is_empty()) {
            dparams.push(df.to_string());
            sql.push_str(&format!(" AND created_at >= ?{}", dparams.len()));
        }
        if let Some(dt) = date_to.filter(|s| !s.trim().is_empty()) {
            dparams.push(format!("{}T23:59:59Z", dt));
            sql.push_str(&format!(" AND created_at <= ?{}", dparams.len()));
        }
        sql.push_str(" ORDER BY user_id ASC, session_id ASC, created_at ASC");

        let mut stmt = conn.prepare(&sql)?;
        let prefs: Vec<&dyn rusqlite::ToSql> =
            dparams.iter().map(|s| s as &dyn rusqlite::ToSql).collect();

        struct EvRow {
            user_id: String,
            session_id: String,
            doc_id: String,
            event_type: String,
            field_id: Option<String>,
            new_value: Option<String>,
            reviewer_group: String,
            created_at: String,
        }

        let events: Vec<EvRow> = stmt
            .query_map(prefs.as_slice(), |r| {
                Ok(EvRow {
                    user_id: r.get(0)?,
                    session_id: r.get(1)?,
                    doc_id: r.get(2)?,
                    event_type: r.get(3)?,
                    field_id: r.get(4)?,
                    new_value: r.get(5)?,
                    reviewer_group: r.get(6)?,
                    created_at: r.get(7)?,
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;

        // Aggregate per-reviewer metrics
        struct Acc {
            active_secs: i64,
            total_views: i64,
            distinct_view_docs: HashSet<String>,
            total_edits: i64,
            distinct_edit_docs: HashSet<String>,
            positive_docs: HashSet<String>,
            mass_edits: i64,
            propagations: i64,
            skips: i64,
            last_ts_by_session: HashMap<String, DateTime<Utc>>,
        }
        let mut by_user: HashMap<String, Acc> = HashMap::new();

        // Track first-pass vs QC decisions for Overturn Rate
        let mut first_pass: HashMap<(String, String), String> = HashMap::new();
        let mut qc_pass: HashMap<(String, String), String> = HashMap::new();

        for ev in &events {
            let acc = by_user.entry(ev.user_id.clone()).or_insert_with(|| Acc {
                active_secs: 0,
                total_views: 0,
                distinct_view_docs: HashSet::new(),
                total_edits: 0,
                distinct_edit_docs: HashSet::new(),
                positive_docs: HashSet::new(),
                mass_edits: 0,
                propagations: 0,
                skips: 0,
                last_ts_by_session: HashMap::new(),
            });

            if let Ok(ts) = DateTime::parse_from_rfc3339(&ev.created_at) {
                let ts_utc = ts.with_timezone(&Utc);
                if matches!(ev.event_type.as_str(), "VIEW" | "EDIT") {
                    if let Some(prev) = acc.last_ts_by_session.get(&ev.session_id) {
                        let delta = (ts_utc - *prev).num_seconds();
                        if delta > 0 && delta <= threshold_secs {
                            acc.active_secs += delta;
                        }
                    }
                    acc.last_ts_by_session.insert(ev.session_id.clone(), ts_utc);
                }
            }

            match ev.event_type.as_str() {
                "VIEW" => {
                    acc.total_views += 1;
                    acc.distinct_view_docs.insert(ev.doc_id.clone());
                }
                "EDIT" => {
                    acc.total_edits += 1;
                    acc.distinct_edit_docs.insert(ev.doc_id.clone());
                    if ev.field_id.as_deref() == Some("responsiveness")
                        && matches!(ev.new_value.as_deref(), Some("Responsive") | Some("Hot Doc"))
                    {
                        acc.positive_docs.insert(ev.doc_id.clone());
                    }
                }
                "MASS_EDIT" => {
                    acc.mass_edits += 1;
                }
                "PROPAGATE" => {
                    acc.propagations += 1;
                }
                "SKIP" => {
                    acc.skips += 1;
                }
                _ => {}
            }

            if matches!(ev.event_type.as_str(), "EDIT" | "MASS_EDIT" | "PROPAGATE") {
                if let (Some(fid), Some(nv)) = (ev.field_id.as_ref(), ev.new_value.as_ref()) {
                    let key = (ev.doc_id.clone(), fid.clone());
                    if ev.reviewer_group == "QC" {
                        qc_pass.insert(key, nv.clone());
                    } else {
                        first_pass.insert(key, nv.clone());
                    }
                }
            }
        }

        let mut reviewers: Vec<ReviewerProductivityRow> = by_user
            .into_iter()
            .map(|(user_id, a)| {
                let d_views = a.distinct_view_docs.len() as i64;
                let d_edits = a.distinct_edit_docs.len() as i64;
                let hours = (a.active_secs.max(1) as f64) / 3600.0;
                let edits_per_hr = if a.active_secs > 0 {
                    (d_edits as f64 / hours * 10.0).round() / 10.0
                } else {
                    0.0
                };
                let avg_secs = if d_edits > 0 {
                    (a.active_secs as f64 / d_edits as f64 * 10.0).round() / 10.0
                } else {
                    0.0
                };
                let pos_rate = if d_edits > 0 {
                    (a.positive_docs.len() as f64 / d_edits as f64 * 1000.0).round() / 10.0
                } else {
                    0.0
                };
                ReviewerProductivityRow {
                    user_id,
                    active_usage_seconds: a.active_secs,
                    total_views: a.total_views,
                    distinct_views: d_views,
                    total_edits: a.total_edits,
                    distinct_edits: d_edits,
                    distinct_edits_per_hour: edits_per_hr,
                    avg_seconds_per_doc: avg_secs,
                    positive_rate: pos_rate,
                    mass_edits: a.mass_edits,
                    propagations: a.propagations,
                    skips: a.skips,
                }
            })
            .collect();
        reviewers.sort_by(|a, b| b.distinct_edits.cmp(&a.distinct_edits));

        // Compute QC Overturn Rate by field
        let mut field_comp: HashMap<String, (i64, i64)> = HashMap::new();
        let mut total_comp = 0i64;
        let mut total_overturns = 0i64;
        for ((doc_id, field_id), qc_val) in &qc_pass {
            if let Some(fp_val) = first_pass.get(&(doc_id.clone(), field_id.clone())) {
                total_comp += 1;
                let entry = field_comp.entry(field_id.clone()).or_insert((0, 0));
                entry.0 += 1;
                if fp_val != qc_val {
                    total_overturns += 1;
                    entry.1 += 1;
                }
            }
        }
        let mut by_field: Vec<QcOverturnFieldRow> = field_comp
            .into_iter()
            .map(|(field_id, (c, o))| QcOverturnFieldRow {
                field_id,
                comparisons: c,
                overturns: o,
                overturn_rate: if c > 0 { (o as f64 / c as f64 * 1000.0).round() / 10.0 } else { 0.0 },
            })
            .collect();
        by_field.sort_by(|a, b| a.field_id.cmp(&b.field_id));

        Ok(ReviewMetricsResponse {
            workspace_id: workspace_id.to_string(),
            downtime_threshold_minutes: threshold_mins,
            reviewers,
            qc_overturns: QcOverturnSummary {
                total_qc_comparisons: total_comp,
                overturn_count: total_overturns,
                overturn_rate: if total_comp > 0 {
                    (total_overturns as f64 / total_comp as f64 * 1000.0).round() / 10.0
                } else {
                    0.0
                },
                by_field,
            },
            queues,
        })
    }
}
