# Tracer

**Tracer** is a modern, open-source Rust **eDiscovery & Legal Operations Suite** built for law firms, corporate legal departments, and litigation support teams. Engineered on Rust, SQLite, and Tantivy, Tracer delivers a fast, self-hostable alternative to legacy review platforms with strict gateway isolation, full-text search, native multi-format review, redactions, productions, legal holds, chronology building, ticketing, and secure file transfers.

![The Tracer Workspace Hub: Desk, Discovery, Drop, Hold and Timeline](docs/screenshots/workspace-hub.png)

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

![tracer Discovery — Matter Directory](docs/screenshots/discovery-matters.png)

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

Start the three Rust gateways (each in its own terminal). **tracer Hold** and **tracer Timeline** are served directly by `ediscovery-gateway` alongside **tracer Discovery**—they share the matter vault and do not require separate gateway processes.

`TRACER_DEV_MODE=1` lets the gateways start without real secrets, using public development values. Use it only on your own machine.

```bash
export TRACER_DEV_MODE=1     # PowerShell: $env:TRACER_DEV_MODE = "1"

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

Then open Desk and complete first-run setup (below). Desk prints the setup code in Terminal 1.

---

## First-Run Setup

Tracer ships with **no built-in accounts and no default password**. The first time Desk starts, it prints a one-time **setup code** to its log:

```
  Tracer is not set up yet.
  Open Tracer Desk in your browser and enter this setup code:

      7KQ2-MX9P
```

Open Tracer Desk, enter the code, and choose:

- **Set up for real use**: create your administrator account (email + a password of at least 12 characters). You land in Desk, signed in. Add the rest of your team in **Staff Directory → Provision Staff Account**.
- **Explore with demo accounts**: turns on a set of sample staff (project manager, specialists, reviewer, administrators) that share the public password `tracer-demo`. The login pages list them while demo mode is on. **Never load real data in demo mode.**

The code works once, changes every time Desk restarts, and is rate-limited, so only someone who can read the server's log can claim the install.

**Going live from demo mode:** sign in to Discovery with a demo administrator (for example `admin@tracerlegal.com`), open **Super Admin Panel → Switch to real use**, and create your own administrator. Tracer removes every demo account and ends their sessions (immediately in Desk, within about 10 seconds in Discovery and Drop).

**Scripted installs** can skip the welcome screen. Set these only on Desk (`ticketing-gateway`):

| Variable | Effect (only while setup is pending) |
| --- | --- |
| `TRACER_ADMIN_EMAIL` + `TRACER_ADMIN_PASSWORD` | Creates the first administrator. The password must be 12+ characters and not a published default. |
| `TRACER_DEMO_MODE=1` | Turns on the demo accounts. |

After setup these values are ignored. They are never used to sign in, so you can remove them.

**Passwords and recovery**
- Anyone can change their own password from their name (top right) → **Change password** in Desk.
- Administrators can set a new password for a staff member from **Staff Directory** → click the person.
- If the only administrator is locked out, run this on the server. It gives that account administrator access and prints a new one-time password:

  ```bash
  TICKETING_DATA_DIR=/data/ticketing ticketing-gateway --reset-admin you@yourfirm.com
  # Docker: docker compose exec ticketing-gateway ticketing-gateway --reset-admin you@yourfirm.com
  ```

**Upgrading an existing install:** accounts are kept. Any account still using a password published in this repository (such as the old built-in `tracer-admin`) is locked on first start, and the log names it. Unlock it with `--reset-admin` or an administrator reset.

---

## Deployment

```bash
bash scripts/generate-env.sh   # writes .env with fresh secrets; then set your domains in it
docker compose up -d --build
docker compose logs ticketing-gateway | grep -A3 "setup code"
```

Then open your Desk domain and enter the setup code. The gateways refuse to start if `TRACER_JWT_SECRET` or `TRACER_INTERNAL_SERVICE_KEY` is missing or still holds the `change-me` placeholder.

On a plain Ubuntu VM, `sudo DOMAIN=example.com bash scripts/install.sh` installs all three apps behind Caddy and prints the setup code when it finishes.

Production deployments to Ubuntu/ARM64/x86_64 VMs are also automated via GitHub Actions in [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml).

## Licensing

Tracer is open source under the [Apache License 2.0](./LICENSE). You are free to use, modify, and distribute it, including for commercial purposes.
