# Tracer

**Tracer** is a modern, open-source Rust **eDiscovery & Legal Operations Suite** built for law firms, corporate legal departments, and litigation support teams. Engineered on Rust, SQLite, and Tantivy, Tracer delivers a fast, self-hostable alternative to legacy review platforms with strict gateway isolation, full-text search, native multi-format review, redactions, productions, legal holds, chronology building, ticketing, and secure file transfers.

---

## Platform Suite & Architecture

Tracer runs as **three strictly isolated Rust gateways** serving **five unified web applications**:

| Gateway Crate | Application(s) | Port | Isolated Storage |
| --- | --- | --- | --- |
| `ediscovery-gateway` | **tracer Discovery**, **tracer Hold**, **tracer Timeline** | `:4002` | `/data/ediscovery/{evidence.db, tantivy_index/, vault_blobs/, rendered_images/}` |
| `ticketing-gateway` | **tracer Desk** | `:4001` | `/data/ticketing/tickets.db` |
| `transfer-gateway` | **tracer Drop** | `:4003` | `/data/drop/{drop.db, packages/}` |

---

## Screenshots & Applications

### 1. tracer Discovery — Document Review Workbench
Four-pane review workspace with smart facet filters, saved searches, customizable metadata grid views, multi-tab viewer (`Native`, `Image`, `Text`, `Production`, `Metadata`, `History`), pop-out second-monitor viewer, and hotkey-driven review coding.

![tracer Discovery — Document Review Workbench](docs/screenshots/discovery-review.png)

### 2. tracer Discovery — 9-Stage Ingest Holding & Overlays
Automated ingestion holding environment with live WebSocket stage telemetry, NIST NSRL de-NISTing, MD5/SHA-256 deduplication, quarantine exception remediation, External Load (`.DAT` / `.OPT` / CSV, plus Bates-named PDFs), Cloud Connectors, and the CSV Metadata Overlay Studio with 1-click rollback.

![tracer Discovery — Ingest Holding](docs/screenshots/discovery-ingest.png)

### 3. tracer Discovery — Production Studio & Slipsheets
End-to-end production builder with Bates prefix sequencing, 300 DPI TIFF imaging, customizable native/privilege slipsheets, counsel QC approval gates, Concordance `.DAT` / `.OPT` load-file generation, and full production ZIP exports.

![tracer Discovery — Production Studio](docs/screenshots/discovery-productions.png)

### 4. tracer Desk — Legal Operations & SOW Ticketing
Dedicated legal operations command center for managing matters, work requests, workflow templates, automated SOW-backed billing and revenue tracking, and non-PII operational receipts from Discovery.

![tracer Desk — Legal Operations Dashboard](docs/screenshots/desk-dashboard.png)

### 5. tracer Drop — Multi-Firm Secure File Transfer Portal
Encrypted, matter-aware upload and staging portal for outside counsel, clients, and custodians with isolated firm/matter chroot folder structures (`00_RAW_IMMUTABLE/` and `01_PREP_WORKSPACE/`), chain-of-custody receipts, download links, and direct handoff to Discovery ingestion.

### 6. tracer Hold — Legal Hold & Preservation Command Center
Matter-scoped legal hold notices, custodian tracking, acknowledgement links (`?ack=`), automated reminder workflows, and preservation audit logs.

![tracer Hold — Legal Hold Command Center](docs/screenshots/hold-center.png)

### 7. tracer Timeline — Case Chronology & Deposition Storybuilder
Interactive case chronology and witness storybuilder linked directly to matter evidence for deposition prep and trial presentation.

![tracer Timeline — Case Chronology & Storybuilder](docs/screenshots/timeline-builder.png)

---

## Core Features

### Ingestion, Processing & Format Support
- **9-Stage Forensic Pipeline**: Unpacking, magic-byte file identification, MD5 & SHA-256 hashing, NIST NSRL de-NISTing, Global or Custodian-level deduplication, OCR/text extraction, per-matter Control Number & UniqueID assignment, Tantivy indexing, and exception quarantine.
- **Broad Container & File Support**: Outlook `.pst` / `.ost` (`readpst`), `.msg`, `.mbox`, `.eml`, `.zip`, `.7z`, EnCase `.E01` (`tsk_recover`), PDFs (`pdftotext` + `pdftoppm`/`tesseract` OCR fallback), Office documents (`.docx`, `.xlsx`, `.pptx`, `.doc`, `.xls`, `.ppt`, `.rtf`, `.odt`, `.ods`), raster images (`.png`, `.jpg`, `.tif`, `.gif`, `.bmp`, `.webp`, `.heic`), and native audio/video playback (`.mp4`, `.webm`, `.mov`, `.mp3`, `.wav`, `.ogg`, `.m4a`, `.flac`).
- **Clean Extracted Text & On-Demand OCR**: Stores authentic extracted or OCR text (`POST /api/documents/:id/ocr`) without injecting internal container paths into `text_body` or exported `.TXT` production files.
- **External Load Files & Overlays**: Import Concordance `.DAT`, multipage `.OPT`, and CSV load files (or derive records from Bates-named PDF filenames) with live field mapping, duplicate-destination checks, and custom delimiters. The importer creates metadata records only; it does not upload original PDFs or extract archives. Apply atomic CSV metadata overlays with exact `old_value -> new_value` diffs and deterministic 1-click rollback.

### Search, Analytics & Review
- **Hybrid Tantivy + Metadata Search**: Full-text Boolean queries, Control Number / Bates / UniqueID lookup, persistent keyword highlighting, smart facets, saved searches, and Matter Volume & Inventory reporting.
- **Multi-Tab & Pop-Out Viewer**: Native rendering for PDFs, Excel spreadsheets (multi-sheet formula bar & zoom), Word `.docx`, cleaned `.rtf`/`.doc`, email threads with clickable attachment chips that transfer selection in the database and open in a synchronized Pop-Out window, plus native video/audio players.
- **Industry-Standard Redactions**:
  - **Native Redactions** restricted to spreadsheet mimetypes (`XLSX`, `XLS`, `CSV`, `TSV`, `ODS`) via cell, row, column, and PII masking.
  - **Image Redactions** restricted to rendered 300 DPI TIFF page images on the **Image** tab (Black, White, Cross-Box, Text labels, Inverse redactions, Markup Sets, and QC transparency toggle).
  - Audio/video streams are protected from misleading box-redaction and handled via native production or Slipsheets.
- **Review Coding & Governance**: Matter-scoped Tag Trees, conditional coding logic (`EXCLUDES`, `REQUIRES`, `AUTO_APPLIES`), family propagation, mass edit, keyboard hotkeys (`R`, `N`, `P`, `H`), and TAR 2.0 / review batch queues.

### Security & Data Lineage Guarantees
- **Zero Evidence Leakage**: `ticketing-gateway` has **no** dependency on `ediscovery-engine` and zero filesystem or database access to evidence, Tantivy indexes, or vault blobs.
- **Strict RBAC & Scope Enforcement**: JWT scope checks (`admin:all`, `data:read`, `data:write`, `data:overlay`, `tickets:write`) prevent ticketing-only accounts from accessing Discovery evidence.
- **Ticket-Locked Mutations**: Ingestion batches, metadata overlays, rollbacks, and productions validate open Ticket IDs against Desk via `X-Internal-Service-Key`.
- **One-Way Non-PII Receipts (Vault -> Desk)**: Completed operations push opaque IDs (`BAT-...`, `OVL-...`, `RBK-...`), matter codes, operator emails, timestamps, and numeric counts — never filenames, document text, or custodian PII.

---

## Running Locally

Start the three Rust gateways (each in its own terminal). **tracer Hold** and **tracer Timeline** are served directly by `ediscovery-gateway` alongside **tracer Discovery**—they share the matter vault and do not require separate gateway processes:

```bash
# Terminal 1 — tracer Desk (http://127.0.0.1:4001)
cargo run -p ticketing-gateway

# Terminal 2 — tracer Discovery, Hold & Timeline (:4002)
#   • Discovery: http://127.0.0.1:4002
#   • Hold:      http://127.0.0.1:4002/hold.html
#   • Timeline:  http://127.0.0.1:4002/timeline.html
cargo run -p ediscovery-gateway

# Terminal 3 — tracer Drop (http://127.0.0.1:4003)
cargo run -p transfer-gateway
```

### Demo Accounts (Seeded Automatically)

| Email | Password | Role | Desk (`:4001`) | Discovery (`:4002`) |
| --- | --- | --- | --- | --- |
| `pm@ops.local` | `tracer-demo` | Legal Ops PM (Ticketing-Only) | Allowed | **403 Forbidden** |
| `analyst@ediscovery.local` | `tracer-demo` | eDiscovery Analyst | Allowed | Allowed |
| `admin@tracerlegal.com` | `tracer-demo` | Platform Admin | Allowed | Allowed |

---

## Deployment

```bash
cp .env.example .env
# Configure JWT secrets, internal service key, and domains in .env
docker compose up -d --build
```

Production deployments to Ubuntu/ARM64/x86_64 VMs are also automated via GitHub Actions in [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml).

## Licensing

Tracer is open source under the [Apache License 2.0](./LICENSE). You are free to use, modify, and distribute it, including for commercial purposes.
