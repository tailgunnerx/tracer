use super::*;
#[path = "time.rs"]
pub(crate) mod time;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Rate {
    title: String,
    email: String,
    billing: String,
    cost: String,
    active: bool,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Field {
    title: String,
    #[serde(rename = "type")]
    kind: String,
    choices: String,
    mandatory: bool,
    active: bool,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    switches: BTreeMap<String, bool>,
    defaults: BTreeMap<String, Value>,
    rates: Vec<Rate>,
    fields: Vec<Field>,
}
#[derive(Deserialize)]
pub(super) struct Update {
    revision: u32,
    settings: Settings,
}

impl Settings {
    fn valid(&self) -> bool {
        let flags = [
            "enabled",
            "partial",
            "units",
            "projectManager",
            "accounting",
        ];
        let checks = [
            "user",
            "employee",
            "invoice",
            "bill",
            "description",
            "activity",
            "expected",
            "completed",
            "note",
        ];
        let texts = [
            "company",
            "department",
            "prefix",
            "currency",
            "base",
            "rate",
            "services",
            "units",
        ];
        let d = &self.defaults;
        if self.switches.len() != flags.len()
            || !flags.iter().all(|k| self.switches.contains_key(*k))
            || d.len() != checks.len() + texts.len()
            || !checks
                .iter()
                .all(|k| d.get(*k).is_some_and(Value::is_boolean))
            || !texts
                .iter()
                .all(|k| d.get(*k).is_some_and(Value::is_string))
        {
            return false;
        }
        let number = |s: &str| s.parse::<f64>().is_ok_and(|v| v.is_finite() && v >= 0.0);
        let mut names = HashSet::new();
        let mut pairs = HashSet::new();
        let exchange = d["rate"].as_str().unwrap();
        number(exchange)
            && exchange.parse::<f64>().unwrap() > 0.0
            && ["currency", "base"].iter().all(|k| {
                let s = d[*k].as_str().unwrap();
                s.len() == 3 && s.bytes().all(|b| b.is_ascii_alphabetic())
            })
            && (d["activity"] != true || self.rates.iter().any(|r| r.active && r.email.is_empty()))
            && self.rates.iter().all(|r| {
                !r.active
                    || (!r.title.trim().is_empty()
                        && number(&r.billing)
                        && number(&r.cost)
                        && pairs.insert((r.title.to_lowercase(), r.email.to_lowercase())))
            })
            && self.fields.iter().all(|f| {
                !f.active
                    || (!f.title.trim().is_empty()
                        && names.insert(f.title.to_lowercase())
                        && match f.kind.as_str() {
                            "Choice" => f.choices.split(',').any(|s| !s.trim().is_empty()),
                            "Text" | "Number" | "Date" => true,
                            _ => false,
                        })
            })
    }
    fn redact(&mut self, email: &str) {
        self.rates
            .retain(|r| r.active && (r.email.is_empty() || r.email.eq_ignore_ascii_case(email)));
        for r in &mut self.rates {
            r.billing = "0".into();
            r.cost = "0".into();
        }
        self.fields.retain(|f| f.active);
    }
}
fn failure() -> Response {
    json_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Could not access billing settings.",
    )
}
pub(super) async fn load(State(state): State<DeskState>, headers: HeaderMap) -> Response {
    let claims = match extract_desk_claims(&headers, &state) {
        Ok(c) => c,
        Err(e) => return e,
    };
    if setup::is_demo_email(&claims.email) {
        return Json(json!({"revision":0,"settings":null,"demo":true})).into_response();
    }
    let admin = claims.has_scope(Scope::AdminAll);
    if !admin && !claims.has_scope(Scope::TicketsRead) {
        return json_error(StatusCode::FORBIDDEN, "Desk access required.");
    }
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let row = db
        .query_row(
            "SELECT revision,settings FROM billing_settings WHERE id=1",
            [],
            |r| Ok((r.get::<_, u32>(0)?, r.get::<_, String>(1)?)),
        )
        .optional();
    let data = match row {
        Ok(Some((revision, raw))) => {
            let Ok(mut settings) = serde_json::from_str::<Settings>(&raw) else {
                return failure();
            };
            if !admin {
                settings.redact(&claims.email);
            }
            json!({"revision":revision,"settings":settings})
        }
        Ok(None) => json!({"revision":0,"settings":null}),
        Err(_) => return failure(),
    };
    ([(header::CACHE_CONTROL, "private, no-store")], Json(data)).into_response()
}
pub(super) async fn save(
    State(state): State<DeskState>,
    headers: HeaderMap,
    Json(update): Json<Update>,
) -> Response {
    let claims = match extract_desk_claims(&headers, &state) {
        Ok(c) => c,
        Err(e) => return e,
    };
    if !claims.has_scope(Scope::AdminAll) || setup::is_demo_email(&claims.email) {
        return json_error(
            StatusCode::FORBIDDEN,
            "A non-demo administrator is required.",
        );
    }
    let raw = serde_json::to_string(&update.settings).unwrap();
    if raw.len() > 131072 || !update.settings.valid() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "Invalid settings. Required activities need a default rate for all employees.",
        );
    }
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let sql = if update.revision == 0 {
        "INSERT OR IGNORE INTO billing_settings VALUES (1,1,?1,?2,?3)"
    } else {
        "UPDATE billing_settings SET settings=?1,updated_by=?2,updated_at=?3,revision=revision+1 WHERE id=1 AND revision=?4"
    };
    let now = Utc::now().to_rfc3339();
    let mut args: Vec<&dyn rusqlite::ToSql> = vec![&raw, &claims.email, &now];
    if update.revision != 0 {
        args.push(&update.revision);
    }
    match db.execute(sql, args.as_slice()) {
        Ok(1) => Json(json!({"revision":update.revision+1})).into_response(),
        Ok(_) => json_error(
            StatusCode::CONFLICT,
            "Another admin saved changes. Reload before editing again.",
        ),
        Err(_) => failure(),
    }
}
fn project_flags(data: &Value) -> Option<Value> {
    let flag = |key: &str| match &data[key] {
        Value::Bool(b) => Some(*b),
        v if v == 0 => Some(false),
        v if v == 1 => Some(true),
        _ => None,
    };
    Some(
        json!({"user":flag("ignore_user_time_overlap")?,"employee":flag("ignore_employee_time_overlap")?,"invoice":flag("fetch_timesheet_in_sales_invoice")?}),
    )
}
async fn fetch_flags(mut url: reqwest::Url, token: String) -> Option<Value> {
    url.set_path("/api/resource/Projects Settings/Projects Settings");
    let client = reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .ok()?;
    let response = client
        .get(url)
        .header(header::AUTHORIZATION, format!("token {token}"))
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?;
    let doc = response.json::<Value>().await.ok()?;
    project_flags(&doc["data"])
}
pub(super) async fn import(State(state): State<DeskState>, headers: HeaderMap) -> Response {
    let claims = match extract_desk_claims(&headers, &state) {
        Ok(c) => c,
        Err(e) => return e,
    };
    if !claims.has_scope(Scope::AdminAll) || setup::is_demo_email(&claims.email) {
        return json_error(
            StatusCode::FORBIDDEN,
            "A non-demo administrator is required.",
        );
    }
    let url = std::env::var("DESK_ERPNEXT_URL")
        .ok()
        .and_then(|s| reqwest::Url::parse(&s).ok())
        .filter(|u| {
            u.scheme() == "https"
                && u.path() == "/"
                && u.query().is_none()
                && u.fragment().is_none()
                && u.username().is_empty()
                && u.password().is_none()
        });
    let token = std::env::var("DESK_ERPNEXT_TOKEN")
        .ok()
        .filter(|s| s.contains(':'));
    let (Some(url), Some(token)) = (url, token) else {
        return json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Set DESK_ERPNEXT_URL and DESK_ERPNEXT_TOKEN on the Desk server first.",
        );
    };
    match fetch_flags(url, token).await {
        Some(flags) => ([(header::CACHE_CONTROL, "no-store")], Json(flags)).into_response(),
        None => json_error(
            StatusCode::BAD_GATEWAY,
            "Unable to read ERPNext Projects Settings. Verify the site and read permissions.",
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flags_require_complete_response() {
        assert_eq!(
            project_flags(
                &json!({"ignore_user_time_overlap":1,"ignore_employee_time_overlap":false,"fetch_timesheet_in_sales_invoice":0})
            ),
            Some(json!({"user":true,"employee":false,"invoice":false}))
        );
        assert!(project_flags(&json!({})).is_none());
    }

    #[tokio::test]
    async fn settings_access_and_revision() {
        let dir = std::env::temp_dir().join(format!("desk-settings-{}", uuid::Uuid::new_v4()));
        let open = || {
            DeskState::new(
                init_desk_db(&dir).unwrap(),
                "secret".into(),
                "service".into(),
            )
        };
        let state = open();
        let headers = |scope| {
            let token = sign_jwt(
                "secret",
                "test@example.test",
                "Test",
                "Staff",
                vec![scope],
                GatewayKind::Desk,
                1,
            )
            .unwrap();
            let mut h = HeaderMap::new();
            h.insert(
                header::AUTHORIZATION,
                format!("Bearer {token}").parse().unwrap(),
            );
            h
        };
        let admin = headers(Scope::AdminAll);
        let staff = headers(Scope::TicketsRead);
        let update = |revision| {
            Json(serde_json::from_value(json!({"revision":revision,"settings":{
          "switches":{"enabled":true,"partial":true,"units":true,"projectManager":true,"accounting":true},
          "defaults":{"user":false,"employee":false,"invoice":false,"bill":true,"description":false,"activity":false,"expected":false,"completed":false,"note":false,"company":"Desk","department":"","prefix":"TS","currency":"USD","base":"USD","rate":"1","services":"","units":""},
          "fields":[],"rates":[{"title":"QC","email":"","billing":"95","cost":"32","active":true},{"title":"QC","email":"other@example.test","billing":"99","cost":"55","active":true}]
        }})).unwrap())
        };
        assert_eq!(
            save(State(state.clone()), staff.clone(), update(0))
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            import(State(state.clone()), staff.clone()).await.status(),
            StatusCode::FORBIDDEN
        );
        for (revision, status) in [
            (0, StatusCode::OK),
            (0, StatusCode::CONFLICT),
            (1, StatusCode::OK),
            (1, StatusCode::CONFLICT),
        ] {
            assert_eq!(
                save(State(state.clone()), admin.clone(), update(revision))
                    .await
                    .status(),
                status
            );
        }
        drop(state);
        let state = open();
        for (auth, count, cost) in [(admin, 2, "32"), (staff, 1, "0")] {
            let response = load(State(state.clone()), auth).await;
            let bytes = axum::body::to_bytes(response.into_body(), 65536)
                .await
                .unwrap();
            let data: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(data["revision"], 2);
            let rates = &data["settings"]["rates"];
            assert_eq!(rates.as_array().unwrap().len(), count);
            assert_eq!(rates[0]["cost"], cost);
        }
        drop(state);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
