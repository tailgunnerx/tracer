-- =============================================================================
-- Tracer eDiscovery & Legal Operations — Enterprise PostgreSQL Reference DDL
-- =============================================================================
-- Note: Tracer's single-node deployment uses isolated SQLite + Tantivy vaults
-- (/data/ticketing/tickets.db and /data/ediscovery/evidence.db) with identical
-- relational semantics. This PostgreSQL DDL provides the scale-out schema for
-- multi-node / clustered deployments.
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 1. Matters (System-generated sequential numeric Matter IDs)
CREATE TABLE matters (
    matter_id           BIGINT GENERATED ALWAYS AS IDENTITY (START WITH 1001) PRIMARY KEY,
    matter_code         TEXT NOT NULL UNIQUE,
    name                TEXT NOT NULL,
    client_org          TEXT NOT NULL,
    matter_type         TEXT NOT NULL DEFAULT 'Commercial Litigation',
    status              TEXT NOT NULL DEFAULT 'Active Review'
                        CHECK (status IN ('Active Review', 'Ingestion Open', 'Production Ready', 'Closed')),
    archived            BOOLEAN NOT NULL DEFAULT FALSE,
    lead_counsel        TEXT,
    bates_prefix        TEXT NOT NULL DEFAULT 'TRCR',
    dedupe_scope        TEXT NOT NULL DEFAULT 'GLOBAL'
                        CHECK (dedupe_scope IN ('GLOBAL', 'CUSTODIAL', 'NONE')),
    default_timezone    TEXT NOT NULL DEFAULT 'UTC',
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    archived_at         TIMESTAMPTZ
);

-- 2. Custodians (Per-matter custodian directory)
CREATE TABLE custodians (
    custodian_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    matter_id           BIGINT NOT NULL REFERENCES matters(matter_id) ON DELETE CASCADE,
    full_name           TEXT NOT NULL,
    email               TEXT,
    department          TEXT,
    title               TEXT,
    control_prefix      TEXT NOT NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (matter_id, full_name)
);

-- 3. Ingestion Jobs (Ticket-locked batch execution & telemetry)
CREATE TABLE ingestion_jobs (
    job_id                  TEXT PRIMARY KEY,
    batch_id                TEXT NOT NULL UNIQUE,
    matter_id               BIGINT NOT NULL REFERENCES matters(matter_id),
    custodian_id            UUID REFERENCES custodians(custodian_id),
    ticket_id               TEXT NOT NULL,
    operator_email          TEXT NOT NULL,
    denist_enabled          BOOLEAN NOT NULL DEFAULT TRUE,
    dedupe_scope            TEXT NOT NULL DEFAULT 'GLOBAL'
                            CHECK (dedupe_scope IN ('GLOBAL', 'CUSTODIAL', 'NONE')),
    control_prefix          TEXT NOT NULL DEFAULT 'CUST01',
    status                  TEXT NOT NULL DEFAULT 'QUEUED'
                            CHECK (status IN ('QUEUED', 'RUNNING', 'COMPLETED', 'COMPLETED_WITH_EXCEPTIONS', 'FAILED')),
    total_items             BIGINT NOT NULL DEFAULT 0,
    documents_processed     BIGINT NOT NULL DEFAULT 0,
    documents_deduplicated  BIGINT NOT NULL DEFAULT 0,
    documents_denisted      BIGINT NOT NULL DEFAULT 0,
    ocr_queued              BIGINT NOT NULL DEFAULT 0,
    exceptions_quarantined  BIGINT NOT NULL DEFAULT 0,
    files_per_sec           DOUBLE PRECISION NOT NULL DEFAULT 0.0,
    started_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at            TIMESTAMPTZ
);

-- 4. Documents (Immutable content-addressed evidence records + Bates/Control IDs)
CREATE TABLE documents (
    doc_id                  TEXT PRIMARY KEY,
    control_number          TEXT NOT NULL UNIQUE,
    matter_id               BIGINT NOT NULL REFERENCES matters(matter_id),
    batch_id                TEXT NOT NULL REFERENCES ingestion_jobs(batch_id),
    ticket_id               TEXT NOT NULL,
    family_id               TEXT NOT NULL,
    parent_doc_id           TEXT REFERENCES documents(doc_id),
    md5                     CHAR(32) NOT NULL,
    sha256                  CHAR(64) NOT NULL,
    filename                TEXT NOT NULL,
    file_ext                TEXT NOT NULL,
    magic_file_type         TEXT NOT NULL,
    mime_type               TEXT NOT NULL,
    custodian               TEXT NOT NULL,
    author                  TEXT NOT NULL,
    subject                 TEXT NOT NULL,
    sent_date               TEXT NOT NULL,
    review_status           TEXT NOT NULL DEFAULT 'Unreviewed',
    privilege_tag           TEXT NOT NULL DEFAULT 'None',
    responsiveness          TEXT NOT NULL DEFAULT 'Pending',
    ocr_status              TEXT NOT NULL DEFAULT 'NOT_REQUIRED'
                            CHECK (ocr_status IN ('NOT_REQUIRED', 'QUEUED', 'COMPLETED', 'FAILED')),
    byte_size               BIGINT NOT NULL,
    blob_uri                TEXT NOT NULL,
    text_body               TEXT NOT NULL,
    ingested_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_documents_matter_sha256 ON documents (matter_id, sha256);
CREATE INDEX idx_documents_matter_custodian_sha256 ON documents (matter_id, custodian, sha256);
CREATE INDEX idx_documents_family_id ON documents (family_id);
CREATE INDEX idx_documents_control_number ON documents (control_number);

-- 5. Document Metadata (Extensible EDRM key-value properties & email headers)
CREATE TABLE document_metadata (
    metadata_id             BIGSERIAL PRIMARY KEY,
    doc_id                  TEXT NOT NULL REFERENCES documents(doc_id) ON DELETE CASCADE,
    meta_key                TEXT NOT NULL,
    meta_value              TEXT NOT NULL,
    source_stage            TEXT NOT NULL DEFAULT 'EXTRACTION',
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_document_metadata_doc_id ON document_metadata (doc_id);
CREATE INDEX idx_document_metadata_key_val ON document_metadata (meta_key, meta_value);

-- 6. Parent-Child Relationships (Explicit relational family & archive hierarchy)
CREATE TABLE parent_child_relationships (
    relationship_id         BIGSERIAL PRIMARY KEY,
    matter_id               BIGINT NOT NULL REFERENCES matters(matter_id),
    family_id               TEXT NOT NULL,
    parent_doc_id           TEXT NOT NULL REFERENCES documents(doc_id) ON DELETE CASCADE,
    child_doc_id            TEXT NOT NULL REFERENCES documents(doc_id) ON DELETE CASCADE,
    relationship_type       TEXT NOT NULL
                            CHECK (relationship_type IN ('EMAIL_ATTACHMENT', 'ARCHIVE_MEMBER', 'EMBEDDED_OBJECT')),
    depth                   INTEGER NOT NULL DEFAULT 1,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (parent_doc_id, child_doc_id)
);

-- 7. Ingestion Exceptions (Structured quarantine table with remediation/retry tracking)
CREATE TABLE ingestion_exceptions (
    exception_id            TEXT PRIMARY KEY,
    batch_id                TEXT NOT NULL REFERENCES ingestion_jobs(batch_id),
    ticket_id               TEXT NOT NULL,
    matter_id               BIGINT NOT NULL REFERENCES matters(matter_id),
    source_name             TEXT NOT NULL,
    error_code              TEXT NOT NULL
                            CHECK (error_code IN (
                                'PASSWORD_PROTECTED',
                                'ENCRYPTED_FILE',
                                'CORRUPT_ARCHIVE',
                                'ZERO_BYTE_FILE',
                                'UNSUPPORTED_FORMAT',
                                'OCR_FAILED'
                            )),
    detail                  TEXT NOT NULL,
    stack_trace             TEXT,
    raw_blob_sha256         CHAR(64),
    remediation_status      TEXT NOT NULL DEFAULT 'QUARANTINED'
                            CHECK (remediation_status IN ('QUARANTINED', 'RETRY_QUEUED', 'RESOLVED', 'IGNORED')),
    retry_count             INTEGER NOT NULL DEFAULT 0,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    resolved_at             TIMESTAMPTZ
);

-- 8. Atomic Metadata Overlays & Deterministic 1-Click Rollback Diffs
CREATE TABLE metadata_overlays (
    overlay_id              TEXT PRIMARY KEY,
    ticket_id               TEXT NOT NULL,
    matter_id               BIGINT NOT NULL REFERENCES matters(matter_id),
    operator_email          TEXT NOT NULL,
    description             TEXT NOT NULL,
    fields_mutated          BIGINT NOT NULL DEFAULT 0,
    rolled_back             BOOLEAN NOT NULL DEFAULT FALSE,
    rollback_id             TEXT,
    rollback_ticket_id      TEXT,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE overlay_diffs (
    diff_id                 BIGSERIAL PRIMARY KEY,
    overlay_id              TEXT NOT NULL REFERENCES metadata_overlays(overlay_id) ON DELETE CASCADE,
    doc_id                  TEXT NOT NULL REFERENCES documents(doc_id),
    field_name              TEXT NOT NULL,
    old_value               TEXT NOT NULL,
    new_value               TEXT NOT NULL
);
