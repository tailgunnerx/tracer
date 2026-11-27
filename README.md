# Tracer

**Tracer** is a modern, source-available Rust eDiscovery & Legal Operations platform engineered as a fast, crash-proof alternative to legacy review suites.

## Architecture: Two Strictly Isolated Gateways

| Gateway | App Name | Internal Port | Domain | Isolated Storage |
| --- | --- | --- | --- | --- |
| `ticketing-gateway` | **tracer Desk** | `:4001` | `desk.tracerlegal.com` | `/data/ticketing/tickets.db` |
| `ediscovery-gateway` | **tracer Discovery** | `:4002` | `discovery.tracerlegal.com` | `/data/ediscovery/{evidence.db, tantivy_index/, vault_blobs/}` |

### Hard Security & Data Lineage Guarantees
- **Zero Evidence Leakage:** `ticketing-gateway` has **no** dependency on `ediscovery-engine` and zero filesystem/database access to evidence, Tantivy indexes, or vault blobs.
- **Scope Enforcement:** `ediscovery-gateway` requires `data:*` JWT scopes; ticketing-only accounts (e.g., `pm@ops.local`) receive `HTTP 403 Forbidden` at login and if replaying a Desk JWT.
- **Ticket-Locked Mutations:** Every ingestion batch, metadata overlay, and 1-click rollback validates an open Ticket ID against Desk using `X-Internal-Service-Key`.
- **One-Way Non-PII Receipts (Vault → Desk):** Completed batches, overlays, and rollbacks push opaque IDs (`BAT-...`, `OVL-...`, `RBK-...`), matter codes, operator emails, timestamps, and numeric counts — never filenames, document text, custodian names, or field values.
- **Deterministic 1-Click Rollback:** Every metadata overlay records exact field-level `old_value -> new_value` diffs so any bad overlay can be reverted cleanly with full cross-referenced ticket lineage.

## Running Locally

```bash
# Terminal 1 — tracer Desk (http://127.0.0.1:4001)
cargo run -p ticketing-gateway

# Terminal 2 — tracer Discovery (http://127.0.0.1:4002)
cargo run -p ediscovery-gateway
```

### Demo Accounts (Seeded Automatically)
| Email | Password | Role | Desk (`:4001`) | Discovery (`:4002`) |
| --- | --- | --- | --- | --- |
| `pm@ops.local` | `tracer-demo` | Legal Ops PM (Ticketing-Only) | Allowed | **403 Forbidden** |
| `analyst@ediscovery.local` | `tracer-demo` | eDiscovery Analyst | Allowed | Allowed |
| `admin@tracerlegal.com` | `tracer-demo` | Platform Admin | Allowed | Allowed |

## Deployment (Oracle Cloud ARM64 VM)

```bash
cp .env.example .env
# Edit .env with strong secrets and your domains
docker compose up -d --build
```

## Licensing
Source-available under the [PolyForm Noncommercial License 1.0.0](./LICENSE). Commercial use by law firms, corporations, and LSPs requires a [Commercial License](./COMMERCIAL-LICENSE.md).
