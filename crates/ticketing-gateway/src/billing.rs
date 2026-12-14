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
/// A question a work description template asks, such as "Document type".
#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct TemplateField {
    title: String,
    #[serde(rename = "type")]
    kind: String,
    choices: String,
    mandatory: bool,
}
/// Extra billing rules that apply when a template is used: allowed services and units, quantity limits,
/// and the smallest billable block (a minimum and an increment, in minutes).
#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields, default)]
struct BillingRules {
    enabled: bool,
    services: Vec<String>,
    units: Vec<String>,
    #[serde(rename = "quantityRequired")]
    quantity_required: bool,
    #[serde(rename = "quantityMin")]
    quantity_min: String,
    #[serde(rename = "quantityMax")]
    quantity_max: String,
    whole: bool,
    #[serde(rename = "minBillable")]
    min_billable: i64,
    increment: i64,
}
impl Default for BillingRules {
    fn default() -> Self {
        Self {
            enabled: false,
            services: vec![],
            units: vec![],
            quantity_required: false,
            quantity_min: String::new(),
            quantity_max: String::new(),
            whole: false,
            min_billable: 0,
            increment: 15,
        }
    }
}
impl BillingRules {
    fn valid(&self) -> bool {
        let list = |l: &Vec<String>| {
            let mut seen = HashSet::new();
            l.len() <= 30
                && l.iter().all(|s| {
                    !s.trim().is_empty()
                        && s.chars().count() <= 60
                        && seen.insert(s.trim().to_lowercase())
                })
        };
        let number = |s: &str| s.is_empty() || s.parse::<f64>().is_ok_and(|v| v.is_finite() && v >= 0.0);
        let bounds = match (self.quantity_min.parse::<f64>(), self.quantity_max.parse::<f64>()) {
            (Ok(a), Ok(b)) => a <= b,
            _ => true,
        };
        list(&self.services)
            && list(&self.units)
            && number(&self.quantity_min)
            && number(&self.quantity_max)
            && bounds
            && [15, 30, 60].contains(&self.increment)
            && (0..=240).contains(&self.min_billable)
            && self.min_billable % self.increment == 0
    }
}
/// A work description template: management writes the sentence once, staff only fill in the blanks.
#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct DescTemplate {
    name: String,
    pattern: String,
    active: bool,
    fields: Vec<TemplateField>,
    #[serde(default)]
    billing: BillingRules,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    switches: BTreeMap<String, bool>,
    defaults: BTreeMap<String, Value>,
    rates: Vec<Rate>,
    fields: Vec<Field>,
    #[serde(default)]
    templates: Vec<DescTemplate>,
    #[serde(default, rename = "requireTemplate")]
    require_template: bool,
}
/// The `{Field}` names used in a template's wording, or None when a brace is unmatched.
fn tokens(pattern: &str) -> Option<Vec<String>> {
    let mut out = vec![];
    let mut cur: Option<String> = None;
    for ch in pattern.chars() {
        match (ch, cur.is_some()) {
            ('{', false) => cur = Some(String::new()),
            ('{', true) | ('}', false) => return None,
            ('}', true) => out.push(cur.take().unwrap()),
            (c, true) => cur.as_mut().unwrap().push(c),
            _ => {}
        }
    }
    if cur.is_some() {
        None
    } else {
        Some(out)
    }
}
/// Collapses spacing and removes the leftovers of blank optional fields, such as "()" or " ,".
/// The browser has the same function so the preview matches what is saved.
fn tidy(text: &str) -> String {
    let join = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut s = join(text);
    loop {
        let before = s.clone();
        for empty in ["( )", "()", "[ ]", "[]"] {
            s = s.replace(empty, "");
        }
        for p in [",", ".", ";", ":", ")"] {
            s = s.replace(&format!(" {p}"), p);
        }
        s = join(&s);
        if s == before {
            break;
        }
    }
    s.replace(",.", ".")
        .trim_end_matches(|c: char| c == ',' || c == ';' || c == ':' || c.is_whitespace())
        .trim_start()
        .to_string()
}
/// Builds the client-facing description from a template and the answers a person gave.
fn render_template(
    t: &DescTemplate,
    answers: &BTreeMap<String, String>,
) -> std::result::Result<String, &'static str> {
    let mut text = String::new();
    let mut cur: Option<String> = None;
    for ch in t.pattern.chars() {
        match (ch, cur.is_some()) {
            ('{', _) => cur = Some(String::new()),
            ('}', _) => {
                let name = cur.take().unwrap_or_default();
                let field = t
                    .fields
                    .iter()
                    .find(|f| f.title.trim().eq_ignore_ascii_case(name.trim()))
                    .ok_or("This description template is invalid.")?;
                let value = answers
                    .get(&field.title)
                    .map(|v| v.split_whitespace().collect::<Vec<_>>().join(" "))
                    .unwrap_or_default();
                if value.is_empty() {
                    if field.mandatory {
                        return Err("Complete all required description fields.");
                    }
                } else if value.chars().count() > 200 || value.contains(|c| c == '{' || c == '}') {
                    return Err("Check the description answers.");
                } else if field.kind == "Choice" && !field.choices.split(',').any(|c| c.trim() == value) {
                    return Err("Choose an available description option.");
                } else if field.kind == "Number" && !value.parse::<f64>().is_ok_and(f64::is_finite) {
                    return Err("Enter a number where a number is asked for.");
                }
                text.push_str(&value);
            }
            (c, true) => cur.as_mut().unwrap().push(c),
            (c, false) => text.push(c),
        }
    }
    let out = tidy(&text);
    if out.chars().count() > 500 {
        return Err("The work description is too long.");
    }
    Ok(out)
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
            "currency",
            "base",
            "rate",
            "services",
            "units",
        ];
        if !self.templates_valid() {
            return false;
        }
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
    fn templates_valid(&self) -> bool {
        if self.templates.len() > 30
            || (self.require_template && !self.templates.iter().any(|t| t.active))
        {
            return false;
        }
        let mut names = HashSet::new();
        self.templates.iter().all(|t| {
            let name = t.name.trim();
            if name.is_empty()
                || name.chars().count() > 60
                || !names.insert(name.to_lowercase())
                || t.pattern.trim().is_empty()
                || t.pattern.chars().count() > 400
                || t.fields.len() > 10
            {
                return false;
            }
            let Some(used) = tokens(&t.pattern) else {
                return false;
            };
            let mut titles = HashSet::new();
            let fields_ok = t.fields.iter().all(|f| {
                let title = f.title.trim();
                !title.is_empty()
                    && title.chars().count() <= 40
                    && !title.contains(|c| c == '{' || c == '}')
                    && titles.insert(title.to_lowercase())
                    && match f.kind.as_str() {
                        "Choice" => {
                            f.choices.split(',').any(|s| !s.trim().is_empty())
                                && f.choices.chars().count() <= 400
                        }
                        "Text" | "Number" => true,
                        _ => false,
                    }
            });
            fields_ok
                && used.iter().all(|u| titles.contains(&u.trim().to_lowercase()))
                && t.fields
                    .iter()
                    .all(|f| used.iter().any(|u| u.trim().eq_ignore_ascii_case(f.title.trim())))
                && t.billing.valid()
        })
    }
    fn redact(&mut self, email: &str) {
        self.templates.retain(|t| t.active);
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

    fn review_template() -> DescTemplate {
        serde_json::from_value(json!({
            "name":"Document review",
            "pattern":"Reviewed {Number of documents} {Document type} for {Purpose}. {Notes}",
            "active":true,
            "fields":[
                {"title":"Number of documents","type":"Number","choices":"","mandatory":true},
                {"title":"Document type","type":"Choice","choices":"Emails, Contracts","mandatory":true},
                {"title":"Purpose","type":"Text","choices":"","mandatory":true},
                {"title":"Notes","type":"Text","choices":"","mandatory":false}
            ]
        }))
        .unwrap()
    }
    fn answers(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }
    fn settings_with(templates: Vec<DescTemplate>, require: bool) -> Settings {
        serde_json::from_value(json!({
            "switches":{"enabled":true,"partial":true,"units":true,"projectManager":true,"accounting":true},
            "defaults":{"user":false,"employee":false,"invoice":false,"bill":true,"description":false,"activity":false,
                "expected":false,"completed":false,"note":false,"company":"","department":"",
                "currency":"USD","base":"USD","rate":"1","services":"","units":""},
            "rates":[],"fields":[],"templates":templates,"requireTemplate":require
        }))
        .unwrap()
    }

    #[test]
    fn templates_write_clean_client_text() {
        let t = review_template();
        let full = answers(&[
            ("Number of documents", "25"),
            ("Document type", "Emails"),
            ("Purpose", "privilege"),
            ("Notes", "Flagged two for follow-up"),
        ]);
        assert_eq!(
            render_template(&t, &full).unwrap(),
            "Reviewed 25 Emails for privilege. Flagged two for follow-up"
        );
        // A blank optional field leaves no stray spaces or punctuation behind.
        let short = answers(&[("Number of documents", " 25 "), ("Document type", "Emails"), ("Purpose", "privilege")]);
        assert_eq!(render_template(&t, &short).unwrap(), "Reviewed 25 Emails for privilege.");
        assert_eq!(tidy("Met (  ) with Pat , about it ."), "Met with Pat, about it.");
    }

    #[test]
    fn templates_reject_bad_answers() {
        let t = review_template();
        let ok = [("Number of documents", "25"), ("Document type", "Emails"), ("Purpose", "privilege")];
        let with = |key: &str, value: &str| {
            let mut a = answers(&ok);
            a.insert(key.into(), value.into());
            render_template(&t, &a)
        };
        assert!(with("Purpose", "").is_err(), "required answers cannot be blank");
        assert!(with("Document type", "Photos").is_err(), "choices must come from the list");
        assert!(with("Number of documents", "many").is_err(), "numbers must be numbers");
        assert!(with("Notes", "{Purpose}").is_err(), "answers cannot contain braces");
        assert!(with("Notes", &"x".repeat(201)).is_err(), "answers are limited in length");
    }

    #[test]
    fn template_settings_are_checked() {
        assert!(settings_with(vec![review_template()], true).valid());
        let mutate = |f: &dyn Fn(&mut DescTemplate)| {
            let mut t = review_template();
            f(&mut t);
            settings_with(vec![t], false).valid()
        };
        assert!(!mutate(&|t| t.pattern = "Reviewed {Missing}".into()), "unknown field in the wording");
        assert!(!mutate(&|t| t.pattern = "Reviewed {Purpose".into()), "unmatched brace");
        assert!(!mutate(&|t| t.pattern = "Reviewed {Purpose}".into()), "fields that never appear in the wording");
        assert!(!mutate(&|t| t.name = "  ".into()));
        assert!(!mutate(&|t| t.fields[1].choices = " , ".into()), "choice fields need choices");
        assert!(!mutate(&|t| t.billing.increment = 20));
        assert!(!mutate(&|t| t.billing.min_billable = 20), "minimum must be a multiple of the increment");
        assert!(!mutate(&|t| {
            t.billing.quantity_min = "5".into();
            t.billing.quantity_max = "2".into();
        }));
        assert!(!settings_with(vec![review_template(), review_template()], false).valid(), "duplicate names");
        let mut off = review_template();
        off.active = false;
        assert!(!settings_with(vec![off], true).valid(), "requiring templates needs an active one");
        // Settings saved before templates existed still load.
        let old: Settings = serde_json::from_value(json!({
            "switches":{"enabled":true,"partial":true,"units":true,"projectManager":true,"accounting":true},
            "defaults":{},"rates":[],"fields":[]
        }))
        .unwrap();
        assert!(old.templates.is_empty() && !old.require_template);
    }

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
          "defaults":{"user":false,"employee":false,"invoice":false,"bill":true,"description":false,"activity":false,"expected":false,"completed":false,"note":false,"company":"Desk","department":"","currency":"USD","base":"USD","rate":"1","services":"","units":""},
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
