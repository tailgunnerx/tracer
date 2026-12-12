//! First-run setup, demo mode, and account recovery for Tracer Desk.
//!
//! A new install starts in [`SetupState::Pending`]. Desk prints a one-time setup code to its log;
//! whoever deployed the server enters it on the welcome screen and either creates the first
//! administrator ([`SetupState::Production`]) or turns on the sample accounts
//! ([`SetupState::Demo`]). A demo install can later switch to real use, which first creates a real
//! administrator and then removes every sample account. No account has a built-in password.

use std::net::SocketAddr;
use std::sync::atomic::Ordering;

use anyhow::Result;
use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use rand_core::{OsRng, RngCore};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use shared_models::{
    demo_personas, sign_jwt, validate_new_password, GatewayKind, Scope, SetupState, SetupStatus,
    DEMO_PASSWORD, PUBLIC_DEFAULT_PASSWORDS,
};

use super::{
    extract_desk_claims, hash_password, json_error, log_activity, verify_internal_key, DeskState,
    LoginResponse, UserView, PASSWORD_WORKERS,
};

/// Wrong setup codes per client IP per 15 minutes. The code space (31^8) and this limit together
/// make guessing impractical.
static SETUP_FAILURES: std::sync::LazyLock<shared_models::SlidingWindowLimiter> =
    std::sync::LazyLock::new(|| {
        shared_models::SlidingWindowLimiter::new(5, std::time::Duration::from_secs(900))
    });

const SETUP_STATE_KEY: &str = "setup_state";
const DEFAULT_PASSWORD_AUDIT_KEY: &str = "default_password_audit";
const LOCKED_HASH: &str = "!locked:public-default-password";
/// Unambiguous characters for codes and generated passwords (no 0/O, 1/I/L).
const CODE_ALPHABET: &[u8] = b"ABCDEFGHJKMNPQRSTUVWXYZ23456789";

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

/// Adds the setup tables and columns, decides the state of an existing database, and locks any
/// account still using a password published in this repository.
pub fn migrate(conn: &mut Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS system_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
    )?;
    let has_is_demo: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('staff_users') WHERE name = 'is_demo')",
        [],
        |r| r.get(0),
    )?;
    if !has_is_demo {
        conn.execute_batch(
            "ALTER TABLE staff_users ADD COLUMN is_demo INTEGER NOT NULL DEFAULT 0",
        )?;
    }
    if get_setting(conn, SETUP_STATE_KEY)?.is_none() {
        // Databases from before first-run setup already have their accounts.
        let has_staff: bool =
            conn.query_row("SELECT EXISTS(SELECT 1 FROM staff_users)", [], |r| r.get(0))?;
        let state = if has_staff { SetupState::Production } else { SetupState::Pending };
        write_setup_state(conn, state)?;
    }
    if get_setting(conn, DEFAULT_PASSWORD_AUDIT_KEY)?.is_none() {
        lock_public_default_passwords(conn)?;
        set_setting(conn, DEFAULT_PASSWORD_AUDIT_KEY, "done")?;
    }
    Ok(())
}

fn get_setting(conn: &Connection, key: &str) -> rusqlite::Result<Option<String>> {
    conn.query_row("SELECT value FROM system_settings WHERE key = ?", [key], |r| r.get(0))
        .optional()
}

fn set_setting(conn: &Connection, key: &str, value: &str) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO system_settings (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )
    .map(|_| ())
}

pub fn read_setup_state(conn: &Connection) -> Result<SetupState> {
    Ok(match get_setting(conn, SETUP_STATE_KEY)?.as_deref() {
        Some("demo") => SetupState::Demo,
        Some("production") => SetupState::Production,
        _ => SetupState::Pending,
    })
}

fn write_setup_state(conn: &Connection, state: SetupState) -> rusqlite::Result<()> {
    let value = match state {
        SetupState::Pending => "pending",
        SetupState::Demo => "demo",
        SetupState::Production => "production",
    };
    set_setting(conn, SETUP_STATE_KEY, value)
}

pub fn is_demo_email(email: &str) -> bool {
    let email = email.trim();
    demo_personas().iter().any(|p| p.email.eq_ignore_ascii_case(email))
}

/// Accounts created by older versions may still use `tracer-admin` (the old built-in admin
/// password) or another password printed in this repository. Anyone can read those now, so such
/// accounts are locked until an administrator resets them or `--reset-admin` is run.
fn lock_public_default_passwords(conn: &Connection) -> Result<()> {
    use argon2::password_hash::{PasswordHash, PasswordVerifier};
    let rows: Vec<(String, String)> = conn
        .prepare("SELECT email, password_hash FROM staff_users WHERE is_demo = 0")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    for (email, encoded) in rows {
        let Ok(hash) = PasswordHash::new(&encoded) else { continue };
        let uses_public = PUBLIC_DEFAULT_PASSWORDS.iter().any(|p| {
            argon2::Argon2::default().verify_password(p.as_bytes(), &hash).is_ok()
        });
        if uses_public {
            conn.execute(
                "UPDATE staff_users SET password_hash = ? WHERE email = ?",
                params![LOCKED_HASH, email],
            )?;
            tracing::warn!(
                "Locked {email}: its password is published in Tracer's source code. \
                 Run `ticketing-gateway --reset-admin {email}` (or have an administrator reset it) \
                 to set a new one."
            );
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn upsert_staff(
    conn: &Connection,
    email: &str,
    display_name: &str,
    role: &str,
    password_hash: &str,
    scopes: &[Scope],
    created_by: &str,
    is_demo: bool,
) -> Result<()> {
    conn.execute(
        "INSERT INTO staff_users (email, display_name, role, password_hash, scopes_json, created_by, created_at, is_demo)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(email) DO UPDATE SET
           display_name = excluded.display_name, role = excluded.role,
           password_hash = excluded.password_hash, scopes_json = excluded.scopes_json,
           is_demo = excluded.is_demo",
        params![
            email.trim(),
            display_name.trim(),
            role,
            password_hash,
            serde_json::to_string(scopes)?,
            created_by,
            Utc::now().to_rfc3339(),
            is_demo
        ],
    )?;
    Ok(())
}

/// Creates the sample accounts. They all share the public demo password, so one hash serves all.
fn seed_demo_accounts(conn: &Connection) -> Result<()> {
    let hash = hash_password(DEMO_PASSWORD)?;
    for p in demo_personas() {
        upsert_staff(conn, &p.email, &p.display_name, &p.role, &hash, &p.scopes, "demo-setup", true)?;
    }
    Ok(())
}

fn remove_demo_accounts(conn: &Connection) -> Result<usize> {
    Ok(conn.execute("DELETE FROM staff_users WHERE is_demo = 1", [])?)
}

fn random_string(len: usize) -> String {
    let mut bytes = vec![0u8; len];
    OsRng.fill_bytes(&mut bytes);
    // 256 is not a multiple of the alphabet size; the slight bias is irrelevant at this length.
    bytes.iter().map(|b| CODE_ALPHABET[*b as usize % CODE_ALPHABET.len()] as char).collect()
}

fn generate_setup_code() -> String {
    let raw = random_string(8);
    format!("{}-{}", &raw[..4], &raw[4..])
}

fn normalize_code(code: &str) -> String {
    code.chars().filter(|c| c.is_ascii_alphanumeric()).map(|c| c.to_ascii_uppercase()).collect()
}

// ---------------------------------------------------------------------------
// Startup and command line
// ---------------------------------------------------------------------------

fn env_value(name: &str) -> Option<String> {
    std::env::var(name).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

/// Lets scripted installs finish setup without the welcome screen:
/// `TRACER_ADMIN_EMAIL` + `TRACER_ADMIN_PASSWORD` create the first administrator, or
/// `TRACER_DEMO_MODE=1` turns on the sample accounts. Both apply only while setup is pending;
/// afterwards the values are ignored and never used to sign in.
pub fn apply_env_bootstrap(conn: &mut Connection) -> Result<()> {
    let admin_email = env_value("TRACER_ADMIN_EMAIL");
    let admin_password = env_value("TRACER_ADMIN_PASSWORD");
    let demo = matches!(env_value("TRACER_DEMO_MODE").as_deref(), Some("1" | "true" | "yes"));
    if read_setup_state(conn)? != SetupState::Pending {
        if admin_password.is_some() {
            tracing::info!(
                "TRACER_ADMIN_PASSWORD is set but setup is already complete; it is ignored. \
                 You can remove it from this server's configuration."
            );
        }
        return Ok(());
    }
    match (admin_email, admin_password) {
        (Some(email), Some(password)) => {
            if is_demo_email(&email) {
                anyhow::bail!("TRACER_ADMIN_EMAIL is a built-in demo address; use a real work email.");
            }
            validate_new_password(&email, &password)
                .map_err(|m| anyhow::anyhow!("TRACER_ADMIN_PASSWORD was refused: {m}"))?;
            let tx = conn.transaction()?;
            upsert_staff(&tx, &email, "Administrator", "Administrator", &hash_password(&password)?,
                &[Scope::AdminAll], "environment", false)?;
            write_setup_state(&tx, SetupState::Production)?;
            tx.commit()?;
            tracing::info!("Created administrator {email} from TRACER_ADMIN_EMAIL; setup is complete.");
        }
        (Some(_), None) | (None, Some(_)) => anyhow::bail!(
            "Set both TRACER_ADMIN_EMAIL and TRACER_ADMIN_PASSWORD, or neither \
             (then finish setup on the welcome screen)."
        ),
        (None, None) if demo => {
            let tx = conn.transaction()?;
            seed_demo_accounts(&tx)?;
            write_setup_state(&tx, SetupState::Demo)?;
            tx.commit()?;
            tracing::warn!(
                "TRACER_DEMO_MODE is on: sample accounts with the public password `{DEMO_PASSWORD}` \
                 are active. Do not load real data until an administrator switches to real use."
            );
        }
        (None, None) => {}
    }
    Ok(())
}

/// Generates the one-time setup code for a pending install and prints it to the log.
pub fn issue_setup_code_if_pending(state: &DeskState) {
    let pending = {
        let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
        read_setup_state(&conn).ok() == Some(SetupState::Pending)
    };
    if !pending {
        return;
    }
    let code = generate_setup_code();
    *state.setup_code.lock().unwrap_or_else(|e| e.into_inner()) = Some(code.clone());
    tracing::warn!(
        "\n\n  ============================================================\n  \
         Tracer is not set up yet.\n  \
         Open Tracer Desk in your browser and enter this setup code:\n\n      \
         {code}\n\n  \
         The code works once and changes each time Desk restarts.\n  \
         ============================================================\n"
    );
}

/// Implements `ticketing-gateway --reset-admin <email>`: gives that account administrator access
/// and a new random password, creating it if needed. Requires access to the server itself.
pub fn reset_admin(conn: &mut Connection, email: &str) -> Result<String> {
    if is_demo_email(email) {
        anyhow::bail!("{email} is a built-in demo account; reset a real administrator instead.");
    }
    if !email.contains('@') {
        anyhow::bail!("Give the administrator's email address, for example admin@yourfirm.com.");
    }
    let password = random_string(20);
    let tx = conn.transaction()?;
    let existing: Option<(String, String)> = tx
        .query_row(
            "SELECT display_name, role FROM staff_users WHERE lower(email) = lower(?1)",
            [email.trim()],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let (name, role) = existing.unwrap_or_else(|| ("Administrator".into(), "Administrator".into()));
    upsert_staff(&tx, email, &name, &role, &hash_password(&password)?, &[Scope::AdminAll],
        "reset-admin", false)?;
    if read_setup_state(&tx)? == SetupState::Pending {
        write_setup_state(&tx, SetupState::Production)?;
    }
    log_activity(&tx, "system", "System", "System", "ADMIN_RESET", None, None,
        &format!("Administrator access reset from the server command line for {}", email.trim()));
    tx.commit()?;
    Ok(password)
}

// ---------------------------------------------------------------------------
// HTTP handlers
// ---------------------------------------------------------------------------

fn current_state(state: &DeskState) -> Result<SetupState, Response> {
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    read_setup_state(&conn)
        .map_err(|_| json_error(StatusCode::INTERNAL_SERVER_ERROR, "Setup state unavailable"))
}

/// `GET /api/setup/status`: tells login pages whether to show the welcome screen, the demo
/// accounts, or a normal sign-in form.
pub async fn setup_status(State(state): State<DeskState>) -> Response {
    match current_state(&state) {
        Ok(s) => Json(SetupStatus::for_state(s)).into_response(),
        Err(resp) => resp,
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SetupMode {
    Demo,
    Production,
}

#[derive(Debug, Deserialize)]
pub struct CompleteSetupRequest {
    code: String,
    mode: SetupMode,
    #[serde(default)]
    email: String,
    #[serde(default)]
    display_name: String,
    #[serde(default)]
    password: String,
}

#[derive(Debug, Deserialize)]
pub struct NewAdminRequest {
    email: String,
    #[serde(default)]
    display_name: String,
    password: String,
}

fn check_new_admin(email: &str, password: &str) -> Result<(), Response> {
    let email = email.trim();
    if !email.contains('@') || email.len() < 3 {
        return Err(json_error(StatusCode::BAD_REQUEST, "Enter a valid work email address."));
    }
    if is_demo_email(email) {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "That address belongs to a built-in demo account. Use your own work email.",
        ));
    }
    validate_new_password(email, password).map_err(|m| json_error(StatusCode::BAD_REQUEST, m))
}

async fn hash_off_thread(password: String) -> Result<String, Response> {
    let permit = PASSWORD_WORKERS
        .acquire()
        .await
        .map_err(|_| json_error(StatusCode::SERVICE_UNAVAILABLE, "Staff authentication unavailable"))?;
    match tokio::task::spawn_blocking(move || {
        let _permit = permit;
        hash_password(&password)
    })
    .await
    {
        Ok(Ok(h)) => Ok(h),
        _ => Err(json_error(StatusCode::INTERNAL_SERVER_ERROR, "Could not secure the password")),
    }
}

fn admin_display_name(name: &str) -> String {
    let name = name.trim();
    if name.is_empty() { "Administrator".into() } else { name.into() }
}

fn sign_in_response(state: &DeskState, email: &str, display_name: &str) -> Response {
    let scopes = vec![Scope::AdminAll];
    match sign_jwt(&state.jwt_secret, email, display_name, "Administrator", scopes.clone(),
        GatewayKind::Desk, 12)
    {
        Ok(token) => Json(LoginResponse {
            token,
            user: UserView {
                email: email.into(),
                display_name: display_name.into(),
                role: "Administrator".into(),
                scopes,
            },
        })
        .into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

/// `POST /api/setup/complete`: claims a pending install with the one-time code.
pub async fn complete_setup(
    State(state): State<DeskState>,
    peer: Option<ConnectInfo<SocketAddr>>,
    headers: HeaderMap,
    Json(req): Json<CompleteSetupRequest>,
) -> Response {
    let ip = shared_models::client_ip(
        peer.map(|ConnectInfo(a)| a.ip()),
        headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()),
    );
    if SETUP_FAILURES.is_limited(&ip) {
        return json_error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many wrong setup codes from this address. Try again in 15 minutes.",
        );
    }
    let code_ok = {
        let guard = state.setup_code.lock().unwrap_or_else(|e| e.into_inner());
        guard.as_deref().is_some_and(|expected| {
            shared_models::constant_time_eq(&normalize_code(&req.code), &normalize_code(expected))
        })
    };
    if !code_ok {
        if !matches!(current_state(&state), Ok(SetupState::Pending)) {
            return json_error(StatusCode::CONFLICT, "Tracer is already set up. Sign in instead.");
        }
        SETUP_FAILURES.record(&ip);
        return json_error(
            StatusCode::UNAUTHORIZED,
            "That setup code is not right. Copy it from Tracer Desk's server log.",
        );
    }

    let new_admin = match req.mode {
        SetupMode::Production => {
            if let Err(resp) = check_new_admin(&req.email, &req.password) {
                return resp;
            }
            match hash_off_thread(req.password.clone()).await {
                Ok(h) => Some(h),
                Err(resp) => return resp,
            }
        }
        SetupMode::Demo => None,
    };
    let display_name = admin_display_name(&req.display_name);

    // Holding the code lock while writing makes the claim single-use even under concurrent requests.
    let mut code_guard = state.setup_code.lock().unwrap_or_else(|e| e.into_inner());
    if code_guard.is_none() {
        return json_error(StatusCode::CONFLICT, "Tracer is already set up. Sign in instead.");
    }
    let result = {
        let mut conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
        (|| -> Result<()> {
            let tx = conn.transaction()?;
            if read_setup_state(&tx)? != SetupState::Pending {
                anyhow::bail!("already set up");
            }
            match &new_admin {
                Some(hash) => {
                    upsert_staff(&tx, &req.email, &display_name, "Administrator", hash,
                        &[Scope::AdminAll], "first-run-setup", false)?;
                    write_setup_state(&tx, SetupState::Production)?;
                    log_activity(&tx, req.email.trim(), &display_name, "Administrator", "SETUP_COMPLETED",
                        None, None, "Claimed this install and created the first administrator");
                }
                None => {
                    seed_demo_accounts(&tx)?;
                    write_setup_state(&tx, SetupState::Demo)?;
                    log_activity(&tx, "system", "System", "System", "SETUP_COMPLETED", None, None,
                        "Claimed this install in demo mode; sample accounts are active");
                }
            }
            tx.commit()?;
            Ok(())
        })()
    };
    if let Err(e) = result {
        return if e.to_string() == "already set up" {
            json_error(StatusCode::CONFLICT, "Tracer is already set up. Sign in instead.")
        } else {
            json_error(StatusCode::INTERNAL_SERVER_ERROR, format!("Setup failed: {e}"))
        };
    }
    *code_guard = None;
    drop(code_guard);

    if new_admin.is_some() {
        tracing::info!("First-run setup complete: administrator {} created.", req.email.trim());
        sign_in_response(&state, req.email.trim(), &display_name)
    } else {
        state.demo_active.store(true, Ordering::Relaxed);
        tracing::warn!("First-run setup complete in demo mode: sample accounts are active.");
        Json(SetupStatus::for_state(SetupState::Demo)).into_response()
    }
}

/// Creates the real administrator, removes every sample account, and leaves demo mode.
async fn switch_core(state: &DeskState, actor_email: &str, req: NewAdminRequest) -> Result<String, Response> {
    if current_state(state)? != SetupState::Demo {
        return Err(json_error(StatusCode::CONFLICT, "Demo mode is already off."));
    }
    check_new_admin(&req.email, &req.password)?;
    let hash = hash_off_thread(req.password).await?;
    let display_name = admin_display_name(&req.display_name);
    let mut conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let outcome = (|| -> Result<usize> {
        let tx = conn.transaction()?;
        if read_setup_state(&tx)? != SetupState::Demo {
            anyhow::bail!("Demo mode is already off.");
        }
        upsert_staff(&tx, &req.email, &display_name, "Administrator", &hash, &[Scope::AdminAll],
            actor_email, false)?;
        let removed = remove_demo_accounts(&tx)?;
        write_setup_state(&tx, SetupState::Production)?;
        log_activity(&tx, actor_email, "Demo administrator", "Administrator", "DEMO_MODE_OFF", None, None,
            &format!("Switched to real use: created administrator {} and removed {removed} demo accounts",
                req.email.trim()));
        tx.commit()?;
        Ok(removed)
    })();
    drop(conn);
    match outcome {
        Ok(removed) => {
            state.demo_active.store(false, Ordering::Relaxed);
            tracing::info!("Demo mode turned off by {actor_email}; {removed} sample accounts removed.");
            Ok(display_name)
        }
        Err(e) => Err(json_error(StatusCode::CONFLICT, e.to_string())),
    }
}

/// `POST /api/admin/switch-to-production` from Desk itself.
pub async fn switch_to_production(
    State(state): State<DeskState>,
    headers: HeaderMap,
    Json(req): Json<NewAdminRequest>,
) -> Response {
    let claims = match extract_desk_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if !claims.has_scope(Scope::AdminAll) {
        return json_error(StatusCode::FORBIDDEN, "Only an administrator can turn off demo mode.");
    }
    let email = req.email.trim().to_string();
    match switch_core(&state, &claims.email, req).await {
        Ok(name) => sign_in_response(&state, &email, &name),
        Err(resp) => resp,
    }
}

#[derive(Debug, Deserialize)]
pub struct InternalSwitchRequest {
    actor_email: String,
    #[serde(flatten)]
    admin: NewAdminRequest,
}

/// `POST /internal/admin/switch-to-production`, called by Discovery's Super Admin Panel after it
/// has checked the caller's administrator token.
pub async fn internal_switch_to_production(
    State(state): State<DeskState>,
    headers: HeaderMap,
    Json(req): Json<InternalSwitchRequest>,
) -> Response {
    if let Err(resp) = verify_internal_key(&headers, &state.internal_service_key) {
        return resp;
    }
    let actor_is_admin = {
        let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
        conn.query_row(
            "SELECT scopes_json FROM staff_users WHERE lower(email) = lower(?1)",
            [req.actor_email.trim()],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str::<Vec<Scope>>(&s).ok())
        .is_some_and(|scopes| scopes.contains(&Scope::AdminAll))
    };
    if !actor_is_admin {
        return json_error(StatusCode::FORBIDDEN, "Only an administrator can turn off demo mode.");
    }
    match switch_core(&state, &req.actor_email, req.admin).await {
        Ok(_) => Json(serde_json::json!({ "state": "production" })).into_response(),
        Err(resp) => resp,
    }
}

#[derive(Debug, Deserialize)]
pub struct ChangePasswordRequest {
    current_password: String,
    new_password: String,
}

async fn store_password(state: &DeskState, email: &str, password: String) -> Result<(), Response> {
    let hash = hash_off_thread(password).await?;
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    conn.execute(
        "UPDATE staff_users SET password_hash = ?1 WHERE lower(email) = lower(?2) AND is_demo = 0",
        params![hash, email.trim()],
    )
    .map_err(|e| json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
    .and_then(|n| {
        if n == 1 { Ok(()) } else { Err(json_error(StatusCode::NOT_FOUND, "No such staff account.")) }
    })
}

/// `POST /api/auth/change-password`: any signed-in staff member changes their own password.
pub async fn change_password(
    State(state): State<DeskState>,
    headers: HeaderMap,
    Json(req): Json<ChangePasswordRequest>,
) -> Response {
    let claims = match extract_desk_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if is_demo_email(&claims.email) {
        return json_error(StatusCode::FORBIDDEN, "Demo account passwords cannot be changed.");
    }
    let login = super::LoginRequest { email: claims.email.clone(), password: req.current_password };
    match super::find_staff_user(&state, login).await {
        Ok(Some(_)) => {}
        Ok(None) => return json_error(StatusCode::UNAUTHORIZED, "Your current password is not right."),
        Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Staff authentication unavailable"),
    }
    if let Err(m) = validate_new_password(&claims.email, &req.new_password) {
        return json_error(StatusCode::BAD_REQUEST, m);
    }
    if let Err(resp) = store_password(&state, &claims.email, req.new_password).await {
        return resp;
    }
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    log_activity(&conn, &claims.email, &claims.display_name, &claims.role, "PASSWORD_CHANGED", None, None,
        "Changed their own password");
    Json(serde_json::json!({ "ok": true })).into_response()
}

#[derive(Debug, Deserialize)]
pub struct ResetStaffPasswordRequest {
    email: String,
    new_password: String,
}

/// `POST /api/staff/reset-password`: an administrator sets a new password for a staff member.
pub async fn reset_staff_password(
    State(state): State<DeskState>,
    headers: HeaderMap,
    Json(req): Json<ResetStaffPasswordRequest>,
) -> Response {
    let claims = match extract_desk_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if !claims.has_scope(Scope::AdminAll) {
        return json_error(StatusCode::FORBIDDEN, "Only an administrator can reset passwords.");
    }
    if is_demo_email(&req.email) {
        return json_error(StatusCode::BAD_REQUEST, "Demo account passwords cannot be changed.");
    }
    if let Err(m) = validate_new_password(&req.email, &req.new_password) {
        return json_error(StatusCode::BAD_REQUEST, m);
    }
    if let Err(resp) = store_password(&state, &req.email, req.new_password).await {
        return resp;
    }
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    log_activity(&conn, &claims.email, &claims.display_name, &claims.role, "PASSWORD_RESET", None, None,
        &format!("Reset the password for {}", req.email.trim()));
    Json(serde_json::json!({ "ok": true })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use tower::ServiceExt;

    fn new_state() -> (DeskState, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("tracer-setup-test-{}", uuid::Uuid::new_v4()));
        let conn = super::super::init_desk_db(&dir).unwrap();
        let state = DeskState::new(conn, "secret".into(), "svc-key".into());
        issue_setup_code_if_pending(&state);
        (state, dir)
    }

    fn code(state: &DeskState) -> String {
        state.setup_code.lock().unwrap().clone().unwrap()
    }

    async fn call(state: &DeskState, method: &str, uri: &str, body: serde_json::Value, token: Option<&str>)
        -> (StatusCode, serde_json::Value)
    {
        let app = super::super::build_desk_router(state.clone(), None);
        let mut req = Request::builder().method(method).uri(uri).header("content-type", "application/json");
        if let Some(t) = token {
            req = req.header("authorization", format!("Bearer {t}"));
        }
        let body = if method == "GET" { Body::empty() } else { Body::from(body.to_string()) };
        let resp = app.oneshot(req.body(body).unwrap()).await.unwrap();
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null))
    }

    async fn login(state: &DeskState, email: &str, password: &str) -> (StatusCode, serde_json::Value) {
        call(state, "POST", "/api/auth/login", serde_json::json!({"email": email, "password": password}), None).await
    }

    #[tokio::test]
    async fn new_install_has_no_accounts_and_waits_for_setup() {
        let (state, dir) = new_state();
        let (_, status) = call(&state, "GET", "/api/setup/status", serde_json::Value::Null, None).await;
        assert_eq!(status["state"], "pending");
        assert!(status.get("demo_password").is_none());
        assert_eq!(login(&state, "admin@tracer.local", "tracer-admin").await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(login(&state, "admin@tracerlegal.com", DEMO_PASSWORD).await.0, StatusCode::UNAUTHORIZED);
        std::fs::remove_dir_all(dir).ok();
    }

    #[tokio::test]
    async fn real_setup_needs_the_code_creates_one_admin_and_closes() {
        let (state, dir) = new_state();
        let body = |code: &str| serde_json::json!({
            "code": code, "mode": "production", "email": "owner@firm.test",
            "display_name": "Owner", "password": "a long enough password"
        });
        let (s, _) = call(&state, "POST", "/api/setup/complete", body("AAAA-AAAA"), None).await;
        assert_eq!(s, StatusCode::UNAUTHORIZED);
        let weak = serde_json::json!({"code": code(&state), "mode": "production",
            "email": "owner@firm.test", "password": "tracer-admin"});
        assert_eq!(call(&state, "POST", "/api/setup/complete", weak, None).await.0, StatusCode::BAD_REQUEST);

        let good = code(&state).to_lowercase().replace('-', " ");
        let (s, v) = call(&state, "POST", "/api/setup/complete", body(&good), None).await;
        assert_eq!(s, StatusCode::OK, "{v}");
        assert!(v["token"].is_string());
        assert_eq!(login(&state, "owner@firm.test", "a long enough password").await.0, StatusCode::OK);
        assert_eq!(call(&state, "GET", "/api/setup/status", serde_json::Value::Null, None).await.1["state"], "production");
        // The code is single-use.
        assert_eq!(call(&state, "POST", "/api/setup/complete", body(&good), None).await.0, StatusCode::CONFLICT);
        std::fs::remove_dir_all(dir).ok();
    }

    #[tokio::test]
    async fn demo_mode_lists_accounts_and_switching_removes_them() {
        let (state, dir) = new_state();
        let (s, v) = call(&state, "POST", "/api/setup/complete",
            serde_json::json!({"code": code(&state), "mode": "demo"}), None).await;
        assert_eq!(s, StatusCode::OK, "{v}");
        assert_eq!(v["demo_password"], DEMO_PASSWORD);
        let (s, admin) = login(&state, "admin@tracerlegal.com", DEMO_PASSWORD).await;
        assert_eq!(s, StatusCode::OK);
        let demo_token = admin["token"].as_str().unwrap().to_string();
        let (s, pm) = login(&state, "pm@ops.local", DEMO_PASSWORD).await;
        assert_eq!(s, StatusCode::OK);
        let pm_token = pm["token"].as_str().unwrap().to_string();

        // A non-admin demo account cannot switch modes.
        let new_admin = serde_json::json!({"email": "owner@firm.test", "display_name": "Owner",
            "password": "a long enough password"});
        let (s, _) = call(&state, "POST", "/api/admin/switch-to-production", new_admin.clone(), Some(&pm_token)).await;
        assert_eq!(s, StatusCode::FORBIDDEN);
        // A demo address cannot become the real admin.
        let reuse = serde_json::json!({"email": "it@tracerlegal.com", "password": "a long enough password"});
        let (s, _) = call(&state, "POST", "/api/admin/switch-to-production", reuse, Some(&demo_token)).await;
        assert_eq!(s, StatusCode::BAD_REQUEST);

        let (s, v) = call(&state, "POST", "/api/admin/switch-to-production", new_admin, Some(&demo_token)).await;
        assert_eq!(s, StatusCode::OK, "{v}");
        assert_eq!(login(&state, "admin@tracerlegal.com", DEMO_PASSWORD).await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(login(&state, "owner@firm.test", "a long enough password").await.0, StatusCode::OK);
        // Sessions opened with demo accounts end immediately.
        let (s, _) = call(&state, "GET", "/api/auth/me", serde_json::Value::Null, Some(&demo_token)).await;
        assert_eq!(s, StatusCode::UNAUTHORIZED);
        let status = call(&state, "GET", "/api/setup/status", serde_json::Value::Null, None).await.1;
        assert_eq!(status["state"], "production");
        assert!(status["demo_accounts"].as_array().unwrap().is_empty());
        std::fs::remove_dir_all(dir).ok();
    }

    #[tokio::test]
    async fn only_it_and_admins_manage_the_support_queue() {
        use serde_json::{json, Value};
        let (state, dir) = new_state();
        let setup = json!({"code":code(&state), "mode":"production",
            "email":"owner@firm.test","password":"first password here"});
        let admin = call(&state, "POST", "/api/setup/complete", setup, None).await.1["token"]
            .as_str().unwrap().to_owned();
        let staff = json!({"email":"pat@firm.test", "display_name":"Pat", "role":"IT Admin",
            "password":"pats first password", "desk_access":true, "discovery_access":false});
        assert_eq!(call(&state, "POST", "/api/staff", staff, Some(&admin)).await.0, StatusCode::CREATED);
        let employee = login(&state, "pat@firm.test", "pats first password").await.1["token"]
            .as_str().unwrap().to_owned();
        let access = "/api/staff/it-access";
        let grant = json!({"email":"pat@firm.test", "it_manage":true});
        assert_eq!(call(&state, "PATCH", access, grant.clone(), Some(&employee)).await.0, StatusCode::FORBIDDEN);
        let queue = "/api/it-tickets";
        let request = json!({"title":"Display issue","category":"Hardware","description":"Laptop screen",
            "assignee_email":"pat@firm.test"});
        let (status, created) = call(&state, "POST", queue, request.clone(), Some(&employee)).await;
        assert_eq!(status, StatusCode::CREATED);
        assert_ne!(created["assignee_email"], "pat@firm.test");
        let path = format!("{queue}/{}", created["it_ticket_id"].as_str().unwrap());
        let patch = json!({"status":"In Progress"});
        assert_eq!(call(&state, "PATCH", &path, patch.clone(), Some(&employee)).await.0, StatusCode::FORBIDDEN);
        let other = json!({"title":"WiFi","category":"Network","description":"Other private details"});
        assert_eq!(call(&state, "POST", queue, other, Some(&admin)).await.0, StatusCode::CREATED);
        let shared = call(&state, "GET", queue, Value::Null, Some(&employee)).await.1;
        assert_eq!(shared.as_array().unwrap().len(), 2);
        assert!(shared.to_string().contains("Other private details"));
        let templates = "/api/it-templates";
        let draft = json!({"name":"Desk move", "fields":[{"label":"New location", "required":true}],
            "steps":["Reconnect equipment"]});
        assert_eq!(call(&state, "POST", templates, draft.clone(), Some(&employee)).await.0, StatusCode::FORBIDDEN);
        assert_eq!(call(&state, "PATCH", access, grant, Some(&admin)).await.0, StatusCode::OK);
        let manager = login(&state, "pat@firm.test", "pats first password").await.1["token"]
            .as_str().unwrap().to_owned();
        let tickets = call(&state, "GET", queue, Value::Null, Some(&manager)).await.1;
        assert_eq!(tickets.as_array().unwrap().len(), 2);
        assert!(tickets.to_string().contains("Other private details"));
        assert_eq!(call(&state, "PATCH", &path, patch.clone(), Some(&manager)).await.0, StatusCode::OK);
        let (status, saved) = call(&state, "POST", templates, draft, Some(&manager)).await;
        assert_eq!(status, StatusCode::OK);
        let mut guided = json!({"title":"Desk move", "category":"Desk move", "description":"Move desk",
            "location":"East", "template_id":saved["id"], "template_revision":saved["revision"], "answers":[""]});
        assert_eq!(call(&state, "POST", queue, guided.clone(), Some(&employee)).await.0, StatusCode::BAD_REQUEST);
        guided["answers"] = json!(["West"]);
        assert_eq!(call(&state, "POST", queue, guided.clone(), Some(&employee)).await.0, StatusCode::CREATED);
        assert_eq!(call(&state, "POST", templates, saved.clone(), Some(&admin)).await.0, StatusCode::OK);
        assert_eq!(call(&state, "POST", templates, saved.clone(), Some(&manager)).await.0, StatusCode::CONFLICT);
        assert_eq!(call(&state, "POST", queue, guided, Some(&employee)).await.0, StatusCode::CONFLICT);
        let revoke = json!({"email":"pat@firm.test", "it_manage":false});
        assert_eq!(call(&state, "PATCH", access, revoke, Some(&admin)).await.0, StatusCode::OK);
        assert_eq!(call(&state, "PATCH", &path, patch.clone(), Some(&manager)).await.0, StatusCode::FORBIDDEN);
        assert_eq!(call(&state, "POST", templates, saved, Some(&manager)).await.0, StatusCode::FORBIDDEN);
        assert_eq!(call(&state, "PATCH", &path, patch, Some(&admin)).await.0, StatusCode::OK);
        drop(state);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn staff_change_their_password_and_admins_reset_others() {
        let (state, dir) = new_state();
        let body = serde_json::json!({"code": code(&state), "mode": "production",
            "email": "owner@firm.test", "password": "first password here"});
        let token = call(&state, "POST", "/api/setup/complete", body, None).await.1["token"]
            .as_str().unwrap().to_string();

        let wrong = serde_json::json!({"current_password": "nope", "new_password": "second password here"});
        assert_eq!(call(&state, "POST", "/api/auth/change-password", wrong, Some(&token)).await.0, StatusCode::UNAUTHORIZED);
        let ok = serde_json::json!({"current_password": "first password here", "new_password": "second password here"});
        assert_eq!(call(&state, "POST", "/api/auth/change-password", ok, Some(&token)).await.0, StatusCode::OK);
        assert_eq!(login(&state, "owner@firm.test", "second password here").await.0, StatusCode::OK);

        let staff = serde_json::json!({"email": "pat@firm.test", "display_name": "Pat", "role": "Analyst",
            "password": "pats first password", "desk_access": true, "discovery_access": false});
        assert_eq!(call(&state, "POST", "/api/staff", staff, Some(&token)).await.0, StatusCode::CREATED);
        let reset = serde_json::json!({"email": "pat@firm.test", "new_password": "pats new password"});
        assert_eq!(call(&state, "POST", "/api/staff/reset-password", reset, Some(&token)).await.0, StatusCode::OK);
        assert_eq!(login(&state, "pat@firm.test", "pats new password").await.0, StatusCode::OK);
        std::fs::remove_dir_all(dir).ok();
    }

    #[tokio::test]
    async fn reset_admin_recovers_access_and_locks_old_public_passwords() {
        let dir = std::env::temp_dir().join(format!("tracer-setup-test-{}", uuid::Uuid::new_v4()));
        // Simulate a database from an older version with the published built-in admin password.
        {
            let mut conn = super::super::init_desk_db(&dir).unwrap();
            conn.execute("DELETE FROM system_settings", []).unwrap();
            upsert_staff(&conn, "admin@tracer.local", "System Administrator", "Administrator",
                &hash_password("tracer-admin").unwrap(), &[Scope::AdminAll], "system", false).unwrap();
            migrate(&mut conn).unwrap();
        }
        let conn = super::super::init_desk_db(&dir).unwrap();
        let state = DeskState::new(conn, "secret".into(), "svc-key".into());
        assert_eq!(current_state(&state).unwrap(), SetupState::Production);
        assert_eq!(login(&state, "admin@tracer.local", "tracer-admin").await.0, StatusCode::UNAUTHORIZED);

        let password = {
            let mut conn = state.db.lock().unwrap();
            reset_admin(&mut conn, "admin@tracer.local").unwrap()
        };
        assert_eq!(password.len(), 20);
        assert_eq!(login(&state, "admin@tracer.local", &password).await.0, StatusCode::OK);
        std::fs::remove_dir_all(dir).ok();
    }
}
