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

/// Read a secret from the environment.
///
/// `primary` is the documented name (e.g. `TRACER_JWT_SECRET`). `legacy` is the name older
/// `scripts/install.sh` versions wrote into the systemd units (e.g. `JWT_SECRET`); accepting it
/// means those deployments pick up their generated secret instead of the public dev default.
/// Empty values are treated as unset (docker-compose passes `""` for an unset `${VAR}`), so an
/// empty HMAC key can never be used.
pub fn secret_from_env(primary: &str, legacy: &str, dev_default: &str) -> String {
    let read = |name: &str| {
        std::env::var(name)
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    };
    if let Some(v) = read(primary).or_else(|| read(legacy)) {
        if v.starts_with("change-me") {
            eprintln!(
                "WARNING: {primary} still holds the placeholder from .env.example. \
                 Replace it with a long random string (e.g. `openssl rand -hex 32`)."
            );
        }
        return v;
    }
    eprintln!(
        "WARNING: {primary} is not set; using the built-in development value. \
         This value is public: set {primary} to a long random string before exposing this service."
    );
    dev_default.to_string()
}

/// Listen address for a gateway. `TRACER_BIND_ADDR` (an IP such as `127.0.0.1`) keeps the
/// gateway off public interfaces when a reverse proxy runs on the same host. Defaults to all
/// interfaces, which containers need so the proxy can reach them over the Docker network.
pub fn bind_addr_from_env(port: u16) -> std::net::SocketAddr {
    let ip = std::env::var("TRACER_BIND_ADDR")
        .ok()
        .and_then(|v| v.trim().parse::<std::net::IpAddr>().ok())
        .unwrap_or(std::net::IpAddr::from([0, 0, 0, 0]));
    std::net::SocketAddr::new(ip, port)
}

/// Best-effort client IP for rate limiting and audit logs.
///
/// `X-Forwarded-For` is only trusted when the TCP peer is a loopback address (a reverse proxy
/// on the same host, as `scripts/install.sh` sets up). In that case the right-most entry is used:
/// it is the one the proxy appended, while anything to its left was supplied by the client.
/// Direct connections use the peer address, so a client cannot pick its own IP.
pub fn client_ip(peer: Option<std::net::IpAddr>, forwarded_for: Option<&str>) -> String {
    let from_proxy = || {
        forwarded_for
            .and_then(|v| v.rsplit(',').next())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    match peer {
        Some(ip) if ip.is_loopback() => from_proxy().unwrap_or_else(|| ip.to_string()),
        Some(ip) => ip.to_string(),
        // No peer info (in-process tests): fall back to the header, else a fixed bucket.
        None => from_proxy().unwrap_or_else(|| "unknown".to_string()),
    }
}

/// In-memory sliding-window limiter keyed by an arbitrary string (usually a client IP).
pub struct SlidingWindowLimiter {
    max_hits: usize,
    window: std::time::Duration,
    hits: std::sync::Mutex<std::collections::HashMap<String, std::collections::VecDeque<std::time::Instant>>>,
}

impl SlidingWindowLimiter {
    pub fn new(max_hits: usize, window: std::time::Duration) -> Self {
        Self {
            max_hits,
            window,
            hits: std::sync::Mutex::new(std::collections::HashMap::new()),
        }
    }

    fn prune(&self, map: &mut std::collections::HashMap<String, std::collections::VecDeque<std::time::Instant>>, now: std::time::Instant) {
        let window = self.window;
        map.retain(|_, q| {
            while q.front().is_some_and(|t| now.duration_since(*t) >= window) {
                q.pop_front();
            }
            !q.is_empty()
        });
    }

    /// True if `key` has already used up its budget for the current window.
    pub fn is_limited(&self, key: &str) -> bool {
        let now = std::time::Instant::now();
        let mut map = self.hits.lock().unwrap_or_else(|e| e.into_inner());
        self.prune(&mut map, now);
        map.get(key).is_some_and(|q| q.len() >= self.max_hits)
    }

    /// Record one hit for `key`.
    pub fn record(&self, key: &str) {
        let now = std::time::Instant::now();
        let mut map = self.hits.lock().unwrap_or_else(|e| e.into_inner());
        map.entry(key.to_string()).or_default().push_back(now);
    }

    /// Record a hit unless `key` is over budget. Returns false when the request should be refused.
    pub fn try_acquire(&self, key: &str) -> bool {
        let now = std::time::Instant::now();
        let mut map = self.hits.lock().unwrap_or_else(|e| e.into_inner());
        self.prune(&mut map, now);
        let q = map.entry(key.to_string()).or_default();
        if q.len() >= self.max_hits {
            return false;
        }
        q.push_back(now);
        true
    }
}

/// Compare two secrets without leaking the position of the first mismatch through timing.
pub fn constant_time_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DemoUser {
    pub email: String,
    pub display_name: String,
    pub role: String,
    pub password: String,
    pub scopes: Vec<Scope>,
}

/// Single bootstrap Administrator account for first-time deployment.
/// Provision additional staff accounts via Tracer Desk → Staff Directory.
pub fn demo_users() -> Vec<DemoUser> {
    let email = std::env::var("TRACER_ADMIN_EMAIL")
        .unwrap_or_else(|_| "admin@tracer.local".into());
    let password = std::env::var("TRACER_ADMIN_PASSWORD")
        .unwrap_or_else(|_| "tracer-admin".into());
    vec![DemoUser {
        email,
        display_name: "System Administrator".into(),
        role: "Administrator".into(),
        password,
        scopes: vec![Scope::AdminAll],
    }]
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
        let token = sign_jwt(
            secret,
            "desk-user@example.com",
            "Desk User",
            "Operations",
            vec![Scope::TicketsRead, Scope::TicketsWrite],
            GatewayKind::Desk,
            2,
        )
        .unwrap();
        let claims = verify_jwt(secret, &token).unwrap();
        assert!(claims.has_desk_access());
        assert!(!claims.has_discovery_access());

        let rev_token = sign_jwt(
            secret,
            "reviewer@example.com",
            "Reviewer",
            "Reviewer",
            vec![Scope::DataRead, Scope::DataWrite, Scope::DataOverlay],
            GatewayKind::Discovery,
            2,
        )
        .unwrap();
        let rev_claims = verify_jwt(secret, &rev_token).unwrap();
        assert!(!rev_claims.has_desk_access());
        assert!(rev_claims.has_discovery_access());
    }

    #[test]
    fn client_ip_only_trusts_forwarded_for_from_local_proxy() {
        let loopback: std::net::IpAddr = "127.0.0.1".parse().unwrap();
        let public: std::net::IpAddr = "203.0.113.9".parse().unwrap();
        // Behind the local proxy: the proxy-appended (right-most) entry wins, spoofed left entries ignored.
        assert_eq!(client_ip(Some(loopback), Some("6.6.6.6, 198.51.100.7")), "198.51.100.7");
        // Direct connection: header is ignored entirely.
        assert_eq!(client_ip(Some(public), Some("6.6.6.6")), "203.0.113.9");
        assert_eq!(client_ip(Some(loopback), None), "127.0.0.1");
    }

    #[test]
    fn sliding_window_limiter_caps_hits_per_key() {
        let lim = SlidingWindowLimiter::new(2, std::time::Duration::from_secs(60));
        assert!(lim.try_acquire("a"));
        assert!(lim.try_acquire("a"));
        assert!(!lim.try_acquire("a"));
        assert!(lim.try_acquire("b"));
        assert!(lim.is_limited("a"));
    }

    #[test]
    fn secret_from_env_ignores_empty_and_uses_legacy_name() {
        std::env::set_var("TRACER_TEST_PRIMARY_SECRET", "  ");
        std::env::set_var("TRACER_TEST_LEGACY_SECRET", "legacy-value");
        assert_eq!(
            secret_from_env("TRACER_TEST_PRIMARY_SECRET", "TRACER_TEST_LEGACY_SECRET", "dev"),
            "legacy-value"
        );
        std::env::set_var("TRACER_TEST_PRIMARY_SECRET", "primary-value");
        assert_eq!(
            secret_from_env("TRACER_TEST_PRIMARY_SECRET", "TRACER_TEST_LEGACY_SECRET", "dev"),
            "primary-value"
        );
        assert!(constant_time_eq("abc", "abc"));
        assert!(!constant_time_eq("abc", "abd"));
        assert!(!constant_time_eq("abc", "abcd"));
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
