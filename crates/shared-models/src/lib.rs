use chrono::{DateTime, Duration, Utc};
use jsonwebtoken::{decode, encode, DecodingKey, EncodingKey, Header, Validation};
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Header used for internal Vault <-> Desk service-to-service validation & receipts.
pub const INTERNAL_SERVICE_KEY_HEADER: &str = "x-internal-service-key";

#[derive(Debug, Error)]
pub enum AuthError {
    #[error("invalid or expired token")]
    InvalidToken,
    #[error("missing required scope for gateway")]
    ForbiddenScope,
    #[error("token signing failed: {0}")]
    SigningFailed(String),
}

/// Fine-grained JWT scopes enforcing hard gateway separation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Scope {
    #[serde(rename = "tickets:read")]
    TicketsRead,
    #[serde(rename = "tickets:write")]
    TicketsWrite,
    #[serde(rename = "data:read")]
    DataRead,
    #[serde(rename = "data:write")]
    DataWrite,
    #[serde(rename = "data:overlay")]
    DataOverlay,
    #[serde(rename = "admin:all")]
    AdminAll,
}

impl Scope {
    pub fn is_ticketing_scope(self) -> bool {
        matches!(self, Scope::TicketsRead | Scope::TicketsWrite | Scope::AdminAll)
    }

    pub fn is_data_scope(self) -> bool {
        matches!(
            self,
            Scope::DataRead | Scope::DataWrite | Scope::DataOverlay | Scope::AdminAll
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GatewayKind {
    Desk,
    Discovery,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Claims {
    pub sub: String,
    pub email: String,
    pub display_name: String,
    pub role: String,
    pub scopes: Vec<Scope>,
    pub gateway: GatewayKind,
    pub iat: i64,
    pub exp: i64,
}

impl Claims {
    pub fn has_desk_access(&self) -> bool {
        self.scopes.iter().any(|s| s.is_ticketing_scope())
    }

    pub fn has_discovery_access(&self) -> bool {
        self.scopes.iter().any(|s| s.is_data_scope())
    }

    pub fn has_scope(&self, required: Scope) -> bool {
        self.scopes
            .iter()
            .any(|s| *s == required || *s == Scope::AdminAll)
    }
}

pub fn sign_jwt(
    secret: &str,
    email: &str,
    display_name: &str,
    role: &str,
    scopes: Vec<Scope>,
    gateway: GatewayKind,
    ttl_hours: i64,
) -> Result<String, AuthError> {
    let now = Utc::now();
    let claims = Claims {
        sub: email.to_string(),
        email: email.to_string(),
        display_name: display_name.to_string(),
        role: role.to_string(),
        scopes,
        gateway,
        iat: now.timestamp(),
        exp: (now + Duration::hours(ttl_hours)).timestamp(),
    };
    encode(
        &Header::default(),
        &claims,
        &EncodingKey::from_secret(secret.as_bytes()),
    )
    .map_err(|e| AuthError::SigningFailed(e.to_string()))
}

pub fn verify_jwt(secret: &str, token: &str) -> Result<Claims, AuthError> {
    let validation = Validation::default();
    decode::<Claims>(
        token,
        &DecodingKey::from_secret(secret.as_bytes()),
        &validation,
    )
    .map(|data| data.claims)
    .map_err(|_| AuthError::InvalidToken)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DemoUser {
    pub email: String,
    pub display_name: String,
    pub role: String,
    pub password: String,
    pub scopes: Vec<Scope>,
}

/// Shared directory matching the Tracer Legal Operations org chart.
pub fn demo_users() -> Vec<DemoUser> {
    vec![
        DemoUser {
            email: "pm@ops.local".into(),
            display_name: "Morgan Vance (@pm)".into(),
            role: "Operations Manager".into(),
            password: "tracer-demo".into(),
            scopes: vec![Scope::TicketsRead, Scope::TicketsWrite],
        },
        DemoUser {
            email: "cpu@tracerlegal.com".into(),
            display_name: "Maya Lin (@cpu)".into(),
            role: "CPU Ticket Maker".into(),
            password: "tracer-demo".into(),
            scopes: vec![Scope::TicketsRead, Scope::TicketsWrite],
        },
        DemoUser {
            email: "cpuboss@tracerlegal.com".into(),
            display_name: "Derek Shaw (@cpuboss)".into(),
            role: "CPU Supervisor".into(),
            password: "tracer-demo".into(),
            scopes: vec![Scope::TicketsRead, Scope::TicketsWrite],
        },
        DemoUser {
            email: "bruce@tracerlegal.com".into(),
            display_name: "Bruce Miller (@bruce)".into(),
            role: "Accounts Receivable".into(),
            password: "tracer-demo".into(),
            scopes: vec![Scope::TicketsRead, Scope::TicketsWrite],
        },
        DemoUser {
            email: "disco1@tracerlegal.com".into(),
            display_name: "Alex Rivera (@disco1)".into(),
            role: "eDiscovery Specialist #1".into(),
            password: "tracer-demo".into(),
            scopes: vec![
                Scope::TicketsRead,
                Scope::TicketsWrite,
                Scope::DataRead,
                Scope::DataWrite,
                Scope::DataOverlay,
            ],
        },
        DemoUser {
            email: "disco2@tracerlegal.com".into(),
            display_name: "Taylor Kim (@disco2)".into(),
            role: "eDiscovery Specialist #2 (QA)".into(),
            password: "tracer-demo".into(),
            scopes: vec![
                Scope::TicketsRead,
                Scope::TicketsWrite,
                Scope::DataRead,
                Scope::DataWrite,
                Scope::DataOverlay,
            ],
        },
        DemoUser {
            email: "john@tracerlegal.com".into(),
            display_name: "John Carter (@john)".into(),
            role: "Discovery Production Lead".into(),
            password: "tracer-demo".into(),
            scopes: vec![
                Scope::TicketsRead,
                Scope::TicketsWrite,
                Scope::DataRead,
                Scope::DataWrite,
                Scope::DataOverlay,
            ],
        },
        DemoUser {
            email: "coord1@tracerlegal.com".into(),
            display_name: "Casey Morales (@coord1)".into(),
            role: "Project Coordinator".into(),
            password: "tracer-demo".into(),
            scopes: vec![
                Scope::TicketsRead,
                Scope::TicketsWrite,
                Scope::DataRead,
                Scope::DataWrite,
                Scope::DataOverlay,
            ],
        },
        DemoUser {
            email: "reviewer@vault.local".into(),
            display_name: "Jordan Brooks".into(),
            role: "Client Reviewer (Discovery Only)".into(),
            password: "tracer-demo".into(),
            scopes: vec![Scope::DataRead, Scope::DataWrite, Scope::DataOverlay],
        },
        DemoUser {
            email: "it@tracerlegal.com".into(),
            display_name: "Devon Park (@IT)".into(),
            role: "IT & Systems Admin".into(),
            password: "tracer-demo".into(),
            scopes: vec![Scope::AdminAll],
        },
        DemoUser {
            email: "admin@tracerlegal.com".into(),
            display_name: "Sam Patel".into(),
            role: "Administrator".into(),
            password: "tracer-demo".into(),
            scopes: vec![Scope::AdminAll],
        },
    ]
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ReceiptKind {
    IngestionBatch,
    MetadataOverlay,
    OverlayRollback,
    ProductionRun,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ReceiptStatus {
    Completed,
    CompletedWithExceptions,
    Failed,
    RolledBack,
}

/// Strictly Zero-PII operational receipt pushed one-way from Discovery (Vault) -> Desk.
/// Contains ONLY opaque IDs, matter codes, operator emails, timestamps, status, and numeric counts.
/// Never carries filenames, document text, custodian names, or field values.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OperationalReceiptPayload {
    pub receipt_id: String,
    pub kind: ReceiptKind,
    pub ticket_id: String,
    pub reference_ticket_id: Option<String>,
    pub reference_operation_id: Option<String>,
    pub matter_code: String,
    pub operator_email: String,
    pub status: ReceiptStatus,
    pub documents_processed: u64,
    pub documents_deduplicated: u64,
    pub exceptions_quarantined: u64,
    pub fields_mutated: u64,
    #[serde(default)]
    pub raw_bytes: u64,
    #[serde(default)]
    pub expanded_bytes: u64,
    #[serde(default)]
    pub documents_denisted: u64,
    pub started_at: DateTime<Utc>,
    pub completed_at: DateTime<Utc>,
}

/// Response from Desk when Discovery validates an open ticket before mutating evidence.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TicketValidationResponse {
    pub valid: bool,
    pub ticket_id: String,
    pub matter_code: Option<String>,
    pub status: Option<String>,
    pub reason: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scope_isolation_enforced() {
        let secret = "test-secret";
        let pm = demo_users()
            .into_iter()
            .find(|u| u.email == "pm@ops.local")
            .unwrap();
        let token = sign_jwt(
            secret,
            &pm.email,
            &pm.display_name,
            &pm.role,
            pm.scopes,
            GatewayKind::Desk,
            2,
        )
        .unwrap();
        let claims = verify_jwt(secret, &token).unwrap();
        assert!(claims.has_desk_access());
        assert!(!claims.has_discovery_access());

        let rev = demo_users()
            .into_iter()
            .find(|u| u.email == "reviewer@vault.local")
            .unwrap();
        let rev_token = sign_jwt(
            secret,
            &rev.email,
            &rev.display_name,
            &rev.role,
            rev.scopes,
            GatewayKind::Discovery,
            2,
        )
        .unwrap();
        let rev_claims = verify_jwt(secret, &rev_token).unwrap();
        assert!(!rev_claims.has_desk_access());
        assert!(rev_claims.has_discovery_access());
    }

    #[test]
    fn operational_receipt_rejects_unknown_pii_fields() {
        let bad_json = r#"{
            "receipt_id": "BAT-123",
            "kind": "INGESTION_BATCH",
            "ticket_id": "TKT-1001",
            "reference_ticket_id": null,
            "reference_operation_id": null,
            "matter_code": "MTR-2026-001",
            "operator_email": "litsupport@tracerlegal.com",
            "status": "COMPLETED",
            "documents_processed": 10,
            "documents_deduplicated": 2,
            "exceptions_quarantined": 0,
            "fields_mutated": 0,
            "started_at": "2026-11-27T12:00:00Z",
            "completed_at": "2026-11-27T12:01:00Z",
            "custodian_name": "LEAKED_PII"
        }"#;
        let parsed: Result<OperationalReceiptPayload, _> = serde_json::from_str(bad_json);
        assert!(parsed.is_err(), "Zero-PII receipt must reject unknown fields");
    }
}
