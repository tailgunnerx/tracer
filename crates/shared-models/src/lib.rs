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
    #[serde(rename = "it:manage")]
    ItManage,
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
///
/// A missing or placeholder secret is refused so a deployment can never run on a value that is
/// published in this repository. Set `TRACER_DEV_MODE=1` to fall back to `dev_default` for local
/// development only.
pub fn secret_from_env(primary: &str, legacy: &str, dev_default: &str) -> Result<String, String> {
    resolve_secret(read_env(primary).or_else(|| read_env(legacy)), primary, dev_default, dev_mode())
}

fn read_env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// `TRACER_DEV_MODE=1` (or `true`) enables development fallbacks such as public secrets.
pub fn dev_mode() -> bool {
    matches!(read_env("TRACER_DEV_MODE").as_deref(), Some("1") | Some("true") | Some("yes"))
}

fn resolve_secret(
    value: Option<String>,
    primary: &str,
    dev_default: &str,
    dev_mode: bool,
) -> Result<String, String> {
    match value {
        Some(v) if !v.starts_with("change-me") => Ok(v),
        _ if dev_mode => {
            eprintln!(
                "WARNING: TRACER_DEV_MODE is on and {primary} is unset or a placeholder; using the \
                 public development value. Never expose this service like this."
            );
            Ok(dev_default.to_string())
        }
        Some(_) => Err(format!(
            "{primary} still holds the placeholder from .env.example. Set it to a long random \
             string (for example `openssl rand -hex 32`), or set TRACER_DEV_MODE=1 for local development."
        )),
        None => Err(format!(
            "{primary} is not set. Set it to a long random string (for example `openssl rand -hex 32`), \
             or set TRACER_DEV_MODE=1 for local development."
        )),
    }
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

/// Shared password for the sample accounts created when an install is set up in demo mode.
/// It is shown on the login page while demo mode is on, so it must never protect real data.
pub const DEMO_PASSWORD: &str = "tracer-demo";

/// Passwords that are published in this repository or its history and must never be accepted
/// for a real account.
pub const PUBLIC_DEFAULT_PASSWORDS: &[&str] = &["tracer-admin", "tracer-demo", "ChangeMe123!"];

pub const MIN_PASSWORD_LEN: usize = 12;

/// Checks a password chosen for a real (non-demo) account. Returns a message for the user when
/// the password is not acceptable.
pub fn validate_new_password(email: &str, password: &str) -> Result<(), String> {
    if password.chars().count() < MIN_PASSWORD_LEN {
        return Err(format!("Use a password of at least {MIN_PASSWORD_LEN} characters."));
    }
    if PUBLIC_DEFAULT_PASSWORDS.iter().any(|p| p.eq_ignore_ascii_case(password)) {
        return Err("That password is published in Tracer's source code. Choose another.".into());
    }
    if password.trim().eq_ignore_ascii_case(email.trim()) {
        return Err("Your password cannot be your email address.".into());
    }
    Ok(())
}

/// Sample staff created when an install is set up in demo mode. Each one shows a different
/// level of access across Desk and Discovery. All share [`DEMO_PASSWORD`].
pub fn demo_personas() -> Vec<DemoUser> {
    let desk = || vec![Scope::TicketsRead, Scope::TicketsWrite];
    let both = || {
        vec![
            Scope::TicketsRead,
            Scope::TicketsWrite,
            Scope::DataRead,
            Scope::DataWrite,
            Scope::DataOverlay,
        ]
    };
    let persona = |email: &str, name: &str, role: &str, scopes: Vec<Scope>| DemoUser {
        email: email.into(),
        display_name: name.into(),
        role: role.into(),
        password: DEMO_PASSWORD.into(),
        scopes,
    };
    vec![
        persona("admin@tracerlegal.com", "Sam Patel", "Administrator", vec![Scope::AdminAll]),
        persona("pm@ops.local", "Morgan Vance (@pm)", "Operations Manager", desk()),
        persona("cpu@tracerlegal.com", "Maya Lin (@cpu)", "CPU Ticket Maker", desk()),
        persona("cpuboss@tracerlegal.com", "Derek Shaw (@cpuboss)", "CPU Supervisor", desk()),
        persona("bruce@tracerlegal.com", "Bruce Miller (@bruce)", "Accounts Receivable", desk()),
        persona("disco1@tracerlegal.com", "Alex Rivera (@disco1)", "eDiscovery Specialist #1", both()),
        persona("disco2@tracerlegal.com", "Taylor Kim (@disco2)", "eDiscovery Specialist #2 (QA)", both()),
        persona("john@tracerlegal.com", "John Carter (@john)", "Discovery Production Lead", both()),
        persona("coord1@tracerlegal.com", "Casey Morales (@coord1)", "Project Coordinator", both()),
        persona(
            "reviewer@vault.local",
            "Jordan Brooks",
            "Client Reviewer (Discovery Only)",
            vec![Scope::DataRead, Scope::DataWrite, Scope::DataOverlay],
        ),
        persona("it@tracerlegal.com", "Devon Park (@IT)", "IT & Systems Admin", vec![Scope::AdminAll]),
    ]
}

/// Whether an install still needs its first administrator, is a demo, or is in real use.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SetupState {
    Pending,
    Demo,
    Production,
}

/// A sample account listed on login pages while demo mode is on.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DemoAccountCard {
    pub email: String,
    pub display_name: String,
    pub role: String,
    pub desk_access: bool,
    pub discovery_access: bool,
}

/// Public answer to "how should the login page look?", served by every gateway.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SetupStatus {
    pub state: SetupState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub demo_password: Option<String>,
    #[serde(default)]
    pub demo_accounts: Vec<DemoAccountCard>,
}

impl SetupStatus {
    pub fn for_state(state: SetupState) -> Self {
        if state != SetupState::Demo {
            return Self { state, demo_password: None, demo_accounts: Vec::new() };
        }
        Self {
            state,
            demo_password: Some(DEMO_PASSWORD.into()),
            demo_accounts: demo_personas()
                .into_iter()
                .map(|u| DemoAccountCard {
                    desk_access: u.scopes.iter().any(|s| s.is_ticketing_scope()),
                    discovery_access: u.scopes.iter().any(|s| s.is_data_scope()),
                    email: u.email,
                    display_name: u.display_name,
                    role: u.role,
                })
                .collect(),
        }
    }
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
            Ok("legacy-value".to_string())
        );
        std::env::set_var("TRACER_TEST_PRIMARY_SECRET", "primary-value");
        assert_eq!(
            secret_from_env("TRACER_TEST_PRIMARY_SECRET", "TRACER_TEST_LEGACY_SECRET", "dev"),
            Ok("primary-value".to_string())
        );
        assert!(constant_time_eq("abc", "abc"));
        assert!(!constant_time_eq("abc", "abd"));
        assert!(!constant_time_eq("abc", "abcd"));
    }

    #[test]
    fn missing_or_placeholder_secrets_are_refused_outside_dev_mode() {
        assert!(resolve_secret(None, "S", "dev", false).is_err());
        assert!(resolve_secret(Some("change-me-please".into()), "S", "dev", false).is_err());
        assert_eq!(resolve_secret(None, "S", "dev", true), Ok("dev".into()));
        assert_eq!(resolve_secret(Some("real".into()), "S", "dev", false), Ok("real".into()));
    }

    #[test]
    fn new_passwords_reject_short_public_and_email_values() {
        assert!(validate_new_password("a@b.test", "short").is_err());
        assert!(validate_new_password("a@b.test", "TRACER-ADMIN").is_err());
        assert!(validate_new_password("someone@firm.test", "someone@firm.test").is_err());
        assert!(validate_new_password("a@b.test", "correct horse battery").is_ok());
    }

    #[test]
    fn setup_status_only_lists_demo_accounts_in_demo_mode() {
        let prod = SetupStatus::for_state(SetupState::Production);
        assert!(prod.demo_password.is_none() && prod.demo_accounts.is_empty());
        let demo = SetupStatus::for_state(SetupState::Demo);
        assert_eq!(demo.demo_password.as_deref(), Some(DEMO_PASSWORD));
        assert_eq!(demo.demo_accounts.len(), demo_personas().len());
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
