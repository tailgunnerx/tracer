use super::*;
use axum::extract::Query;
use chrono::NaiveDate;
type Res<T> = std::result::Result<T, Response>;
fn bad(s: &str) -> Response {
    json_error(StatusCode::BAD_REQUEST, s)
}
fn denied() -> Response {
    json_error(
        StatusCode::FORBIDDEN,
        "You cannot perform this time entry action.",
    )
}
fn conflict() -> Response {
    json_error(
        StatusCode::CONFLICT,
        "The day or settings changed. Reload before continuing.",
    )
}
fn db_err(e: rusqlite::Error) -> Response {
    tracing::error!("Time storage: {e}");
    json_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Unable to access time records.",
    )
}
fn decode(raw: &str) -> Res<Value> {
    serde_json::from_str(raw).map_err(|_| failure())
}
fn reply(data: Value) -> Response {
    ([(header::CACHE_CONTROL, "private, no-store")], Json(data)).into_response()
}
struct Access {
    admin: bool,
    review: bool,
    finance: bool,
}
fn access(db: &Connection, c: &Claims) -> Res<Access> {
    if setup::is_demo_email(&c.email) || !has_current_scope(db, c, Scope::TicketsRead) {
        return Err(denied());
    }
    let admin = has_current_scope(db, c, Scope::AdminAll);
    let role: String = db
        .query_row(
            "SELECT role FROM staff_users WHERE email=?1",
            [&c.email],
            |r| r.get(0),
        )
        .map_err(db_err)?;
    let current = role == c.role;
    let can = if current { roles::abilities_for(db, &role) } else { Vec::new() };
    Ok(Access {
        admin,
        review: admin || current && can.iter().any(|a| a == "time_review"),
        finance: admin || current && can.iter().any(|a| a == "invoices"),
    })
}
fn redact(day: &mut Value, admin: bool) {
    if !admin {
        for e in day["entries"].as_array_mut().unwrap() {
            e.as_object_mut().unwrap().remove("rate");
        }
    }
}
#[derive(Deserialize)]
pub(crate) struct Filter {
    view: String,
    from: NaiveDate,
    to: NaiveDate,
}
fn period(f: &Filter) -> Res<()> {
    if !(0..=31).contains(&(f.to - f.from).num_days()) {
        return Err(bad("Choose up to 32 days."));
    }
    Ok(())
}
fn records(db: &Connection, c: &Claims, f: &Filter, a: &Access) -> Res<Value> {
    period(f)?;
    let finance = f.view == "invoices";
    match f.view.as_str() {
        "mine" => (),
        "team" if a.review => (),
        "invoices" if a.finance => (),
        _ => return Err(denied()),
    }
    let mut q = db
        .prepare(
            "SELECT id,snapshot FROM desk_days WHERE work_date BETWEEN ?1 AND ?2
         AND ((?3='mine' AND email=?4) OR (?3!='mine' AND submitted=1))
         ORDER BY work_date DESC,id",
        )
        .map_err(db_err)?;
    let rows = q
        .query_map(
            params![f.from.to_string(), f.to.to_string(), f.view, c.email],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
        )
        .map_err(db_err)?;
    let mut days = vec![];
    let mut lines = vec![];
    let mut used = db
        .prepare("SELECT invoice_id FROM desk_invoiced_lines WHERE day_id=?1 AND line=?2")
        .map_err(db_err)?;
    for row in rows {
        let (id, raw) = row.map_err(db_err)?;
        let mut d = decode(&raw)?;
        if !finance {
            redact(&mut d, a.admin);
            days.push(d);
            continue;
        }
        if d["pending"] == true || d["accounting"] != true || d["invoice"] != true {
            continue;
        }
        for (i, e) in d["entries"].as_array().unwrap().iter().enumerate() {
            let mins = e["billable"].as_i64().unwrap();
            if mins == 0 || used.exists(params![id, i as i64]).map_err(db_err)? {
                continue;
            }
            let cents = price(e["rate"]["billing"].as_str().unwrap_or(""))?;
            lines.push(json!({
                "key":format!("{id}:{i}"),
                "date":d["date"],
                "employee":d["name"],
                "ticket":e["ticket"],
                "matter":e["ticket"]["matter_code"],
                "client":e["ticket"]["client_name"],
                "company":e["company"],
                "currency":e["currency"],
                "activity":e["fields"]["activity"]["value"],
                "description":e["description"],
                "minutes":mins,
                "rate":cents,
                "amount":(cents*mins+30)/60
            }));
        }
    }
    let mut invoices = vec![];
    if finance {
        let mut q=db.prepare("SELECT snapshot FROM desk_invoices WHERE substr(issued_at,1,10) BETWEEN ?1 AND ?2 ORDER BY id DESC").map_err(db_err)?;
        let rows = q
            .query_map(params![f.from.to_string(), f.to.to_string()], |r| {
                r.get::<_, String>(0)
            })
            .map_err(db_err)?;
        for r in rows {
            invoices.push(decode(&r.map_err(db_err)?)?);
        }
    }
    Ok(json!({"days":days,"lines":lines,"invoices":invoices}))
}
pub(crate) async fn list(
    State(state): State<DeskState>,
    headers: HeaderMap,
    Query(f): Query<Filter>,
) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let a = access(&db, &c)?;
    Ok(reply(records(&db, &c, &f, &a)?))
}
// Hourly rates in hundredths. Round each billed line to the nearest hundredth.
fn price(raw: &str) -> Res<i64> {
    let (whole, frac) = raw.split_once('.').unwrap_or((raw, ""));
    if whole.len() <= 7
        && frac.len() <= 2
        && raw.bytes().filter(|b| b.is_ascii_digit()).count() == whole.len() + frac.len()
    {
        if let Ok(n) = format!("{whole}{frac:0<2}").parse::<i64>() {
            if n > 0 {
                return Ok(n);
            }
        }
    }
    Err(bad(
        "Billable time needs an activity with a positive hourly rate (up to two decimal places).",
    ))
}
#[derive(Deserialize)]
pub(crate) struct Change {
    action: String,
    #[serde(default)]
    email: String,
    date: Option<NaiveDate>,
    revision: Option<u32>,
    settings: Option<u32>,
    entries: Option<Vec<Entry>>,
    #[serde(default)]
    reason: String,
    from: Option<NaiveDate>,
    to: Option<NaiveDate>,
    keys: Option<Vec<String>>,
}
#[derive(Deserialize)]
struct Entry {
    start: i64,
    end: i64,
    billable: i64,
    ticket: TicketRef,
    description: String,
    service: String,
    quantity: String,
    unit: String,
    fields: BTreeMap<String, Answer>,
    #[serde(default)]
    template: String,
    #[serde(default)]
    answers: BTreeMap<String, String>,
}
#[derive(Deserialize)]
struct TicketRef {
    ticket_id: String,
}
#[derive(Deserialize)]
struct Answer {
    value: String,
}
fn normalize(
    db: &Connection,
    c: &Claims,
    entries: Vec<Entry>,
    s: &Settings,
    submit: bool,
) -> Res<Vec<Value>> {
    let d = json!(s.defaults);
    let mut out: Vec<Value> = vec![];
    if entries.len() > 128 || submit && entries.is_empty() {
        return Err(bad("Check the number of time entries."));
    }
    for e in entries {
        if e.start < 0
            || e.end > 1440
            || e.start >= e.end
            || e.start % 15 != 0
            || e.end % 15 != 0
            || e.billable < 0
            || e.billable > e.end - e.start
            || e.billable % 15 != 0
            || (!s.switches["partial"] && e.billable != 0 && e.billable != e.end - e.start)
        {
            return Err(bad("Check start, end and billable quarter hours."));
        }
        if !(d["user"] == true && d["employee"] == true)
            && out.iter().any(|v| {
                e.start < v["end"].as_i64().unwrap() && e.end > v["start"].as_i64().unwrap()
            })
        {
            return Err(bad("Time entries overlap."));
        }
        // A template writes the description itself, so staff cannot send different text.
        let tpl = if e.template.is_empty() {
            None
        } else {
            Some(
                s.templates
                    .iter()
                    .find(|t| t.active && t.name == e.template)
                    .ok_or_else(|| bad("Choose an available description template."))?,
            )
        };
        if tpl.is_none() && s.require_template && s.templates.iter().any(|t| t.active) {
            return Err(bad("Choose a work description template."));
        }
        let description = match tpl {
            Some(t) => render_template(t, &e.answers).map_err(bad)?,
            None => e.description.clone(),
        };
        if d["description"] == true && description.trim().is_empty() {
            return Err(bad("Enter a work description."));
        }
        let rules = tpl.map(|t| &t.billing).filter(|b| b.enabled);
        if let Some(b) = rules {
            if e.billable != 0 && (e.billable % b.increment != 0 || e.billable < b.min_billable) {
                return Err(bad("Billable time must follow this template's minimum and increment."));
            }
            let listed = |v: &str, list: &Vec<String>| {
                v.trim().is_empty() || list.is_empty() || list.iter().any(|x| x.trim() == v.trim())
            };
            if !listed(&e.service, &b.services) || !listed(&e.unit, &b.units) {
                return Err(bad("Choose a service and unit from the template's lists."));
            }
            if b.quantity_required
                && (e.service.trim().is_empty() || e.unit.trim().is_empty() || e.quantity.trim().is_empty())
            {
                return Err(bad("This template requires a service, quantity and unit."));
            }
            if let Ok(q) = e.quantity.parse::<f64>() {
                if b.quantity_min.parse::<f64>().is_ok_and(|m| q < m)
                    || b.quantity_max.parse::<f64>().is_ok_and(|m| q > m)
                    || b.whole && q.fract() != 0.
                {
                    return Err(bad("Check the quantity against the template's limits."));
                }
            }
        }
        if !(e.service.is_empty() && e.unit.is_empty() && e.quantity.is_empty())
            && (!(s.switches["units"] || rules.is_some())
                || e.service.trim().is_empty()
                || e.unit.trim().is_empty()
                || !e
                    .quantity
                    .parse::<f64>()
                    .is_ok_and(|q| q.is_finite() && q > 0.))
        {
            return Err(bad("Check the additional billing details."));
        }
        let ticket = db
            .query_row(
                "SELECT t.title,t.matter_code,t.billing_code,m.client FROM tickets t
             JOIN matters m ON m.matter_code=t.matter_code WHERE ticket_id=?1",
                [&e.ticket.ticket_id],
                |r| {
                    Ok(json!({
                        "ticket_id":e.ticket.ticket_id,
                        "title":r.get::<_,String>(0)?,
                        "matter_code":r.get::<_,String>(1)?,
                        "billing_code":r.get::<_,String>(2)?,
                        "client_name":r.get::<_,String>(3)?
                    }))
                },
            )
            .optional()
            .map_err(db_err)?
            .ok_or_else(|| bad("Ticket not found."))?;
        let answer = |key: &str| e.fields.get(key).map(|v| v.value.trim()).unwrap_or("");
        let activity = answer("activity");
        let rate = s
            .rates
            .iter()
            .filter(|r| {
                r.active
                    && r.title == activity
                    && (r.email.is_empty() || r.email.eq_ignore_ascii_case(&c.email))
            })
            .max_by_key(|r| !r.email.is_empty());
        if rate.is_none() && (!activity.is_empty() || d["activity"] == true) {
            return Err(bad("Choose an available activity."));
        }
        if submit && e.billable > 0 && d["invoice"] == true && s.switches["accounting"] {
            price(rate.map(|r| r.billing.as_str()).unwrap_or(""))?;
            if ticket["client_name"].as_str().unwrap().trim().is_empty() {
                return Err(bad("A client is required for invoicing."));
            }
        }
        let mut fields = json!({});
        for (key, title) in [
            ("activity", "Activity type"),
            ("completed", "Task completed"),
            ("note", "Timesheet note"),
            ("expected", "Expected hours"),
        ] {
            let v = answer(key);
            if !v.is_empty() && (key == "activity" || d[key] == true) {
                if key == "expected" && !v.parse::<f64>().is_ok_and(|n| n >= 0. && n.is_finite())
                    || key == "completed" && !matches!(v, "Yes" | "No")
                {
                    return Err(bad("Check the activity details."));
                }
                fields[key] = json!({"title":title,"value":v});
            }
        }
        for f in s.fields.iter().filter(|f| f.active) {
            let key = format!("custom:{}", f.title);
            let v = answer(&key);
            if v.is_empty() {
                if f.mandatory {
                    return Err(bad("Complete all required fields."));
                }
                continue;
            }
            if !match f.kind.as_str() {
                "Choice" => f.choices.split(',').any(|x| x.trim() == v),
                "Date" => v.parse::<NaiveDate>().is_ok(),
                "Number" => v.parse::<f64>().is_ok_and(f64::is_finite),
                _ => true,
            } {
                return Err(bad("Invalid custom field value."));
            }
            fields[key] = json!({"title":f.title,"value":v});
        }
        out.push(json!({
            "ticket":ticket,
            "fields":fields,
            "rate":rate,
            "start":e.start,
            "end":e.end,
            "minutes":e.end-e.start,
            "billable":e.billable,
            "description":description,
            "template":tpl.map(|t| t.name.clone()).unwrap_or_default(),
            "answers":tpl.map(|t| t.fields.iter().filter_map(|f| e.answers.get(&f.title).map(|v| (f.title.clone(), v.trim().to_string()))).collect::<BTreeMap<_,_>>()).unwrap_or_default(),
            "service":e.service,
            "quantity":e.quantity,
            "unit":e.unit,
            "company":d["company"],
            "department":d["department"],
            "base":d["base"],
            "currency":d["currency"],
            "exchange":d["rate"].as_str().and_then(|v|v.parse::<f64>().ok())
        }));
    }
    Ok(out)
}
fn issue(db: &Connection, c: &Claims, a: &Access, r: Change, now: &str) -> Res<Value> {
    if !a.finance {
        return Err(denied());
    }
    let f = Filter {
        view: "invoices".into(),
        from: r.from.ok_or_else(conflict)?,
        to: r.to.ok_or_else(conflict)?,
    };
    let keys = r.keys.ok_or_else(conflict)?;
    let data = records(db, c, &f, a)?;
    let selected: HashSet<_> = keys.iter().map(String::as_str).collect();
    let lines: Vec<_> = data["lines"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|v| selected.contains(v["key"].as_str().unwrap()))
        .collect();
    if lines.is_empty() || lines.len() != keys.len() || lines.len() > 1000 {
        return Err(conflict());
    }
    let first = lines[0];
    if lines.iter().any(|l| {
        ["currency", "company", "client", "matter"]
            .iter()
            .any(|k| l[*k] != first[*k])
    }) {
        return Err(bad("Select a single company, client, matter and currency."));
    }
    let total: i64 = lines.iter().map(|l| l["amount"].as_i64().unwrap()).sum();
    db.execute(
        "INSERT INTO desk_invoices(issued_at,issuer,snapshot) VALUES(?1,?2,'{}')",
        params![now, c.email],
    )
    .map_err(db_err)?;
    let id = db.last_insert_rowid();
    for l in &lines {
        let (day, line) = l["key"].as_str().unwrap().split_once(':').unwrap();
        db.execute(
            "INSERT INTO desk_invoiced_lines VALUES(?1,?2,?3)",
            params![day, line, id],
        )
        .map_err(db_err)?;
    }
    let doc = json!({
        "number":format!("INV-{id:06}"),
        "issued":now,
        "issuer":c.email,
        "matter":first["matter"],
        "client":first["client"],
        "company":first["company"],
        "currency":first["currency"],
        "total":total,
        "lines":lines
    });
    db.execute(
        "UPDATE desk_invoices SET snapshot=?1 WHERE id=?2",
        params![doc.to_string(), id],
    )
    .map_err(db_err)?;
    Ok(doc)
}
fn update(db: &Connection, c: &Claims, a: &Access, r: Change, now: &str) -> Res<Value> {
    let date = r.date.ok_or_else(conflict)?.to_string();
    let review = matches!(r.action.as_str(), "approve" | "return");
    let owner = if review {
        if !a.review || r.email.eq_ignore_ascii_case(&c.email) {
            return Err(denied());
        }
        &r.email
    } else {
        &c.email
    };
    let existing = db
        .query_row(
            "SELECT id,snapshot FROM desk_days WHERE email=?1 AND work_date=?2",
            params![owner, date],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(db_err)?;
    let (id, mut day) = match existing {
        Some((id, raw)) => (id, decode(&raw)?),
        None if r.action == "save" => {
            db.execute("INSERT INTO desk_days(email,work_date,revision,submitted,snapshot) VALUES(?1,?2,0,0,'{}')",params![owner,date]).map_err(db_err)?;
            (
                db.last_insert_rowid(),
                json!({"email":owner,"name":c.display_name,"date":date,"history":[],"revision":0,"submitted":false,"pending":false}),
            )
        }
        _ => return Err(conflict()),
    };
    let rev = r.revision.ok_or_else(conflict)?;
    if day["revision"] != rev {
        return Err(conflict());
    }
    let event = match r.action.as_str() {
        "approve" | "return" => {
            if day["submitted"] != true || day["pending"] != true {
                return Err(conflict());
            }
            let approve = r.action == "approve";
            if !approve && r.reason.trim().is_empty() {
                return Err(bad("Provide a reason for corrections."));
            }
            day["pending"] = json!(false);
            day["submitted"] = json!(approve);
            if !approve {
                day["returned"] = json!(r.reason.trim());
            }
            if approve {
                "Approved"
            } else {
                "Returned"
            }
        }
        "save" | "submit" => {
            if !has_current_scope(db, c, Scope::TicketsWrite) {
                return Err(denied());
            }
            if day["submitted"] == true {
                return Err(conflict());
            }
            let config = db
                .query_row(
                    "SELECT revision,settings FROM billing_settings WHERE id=1",
                    [],
                    |row| Ok((row.get::<_, u32>(0)?, row.get::<_, String>(1)?)),
                )
                .optional()
                .map_err(db_err)?;
            let (version, s) = match config {
                Some((v, raw)) => (
                    v,
                    serde_json::from_str::<Settings>(&raw).map_err(|_| failure())?,
                ),
                None => (
                    0,
                    Settings {
                        switches: [
                            "enabled",
                            "partial",
                            "units",
                            "projectManager",
                            "accounting",
                        ]
                        .into_iter()
                        .map(|k| (k.into(), true))
                        .collect(),
                        defaults: serde_json::from_value(
                            json!({"currency":"USD","base":"USD","rate":"1"}),
                        )
                        .unwrap(),
                        rates: vec![],
                        fields: vec![],
                        templates: vec![],
                        require_template: false,
                    },
                ),
            };
            if r.settings != Some(version) {
                return Err(conflict());
            }
            if !s.switches["enabled"] {
                return Err(denied());
            }
            let submit = r.action == "submit";
            let entries = if submit {
                serde_json::from_value(day["entries"].clone()).map_err(|_| failure())?
            } else {
                r.entries.ok_or_else(conflict)?
            };
            day["entries"] = json!(normalize(db, c, entries, &s, submit)?);
            if submit {
                if day["reference"].is_null() {
                    // Day references are plain numbers, with no letters in front.
                    day["reference"] = json!(format!("{id:06}"));
                }
                day["invoice"] = json!(s.defaults.get("invoice") == Some(&Value::Bool(true)));
                day["pending"] = json!(s.switches["projectManager"]);
                day["accounting"] = json!(s.switches["accounting"]);
                day["submitted"] = json!(true);
                day["returned"] = json!("");
                "Submitted"
            } else {
                "Saved"
            }
        }
        _ => return Err(bad("Unknown action.")),
    };
    if event != "Saved" {
        let note = if review { r.reason.trim() } else { "" };
        day["history"].as_array_mut().unwrap().push(json!(format!(
            "{now} · {event} · {} {note}",
            c.display_name
        )));
    }
    day["revision"] = json!(rev + 1);
    let raw = day.to_string();
    db.execute(
        "UPDATE desk_days SET revision=?1,submitted=?2,snapshot=?3 WHERE id=?4",
        params![rev + 1, day["submitted"] == true, raw, id],
    )
    .map_err(db_err)?;
    db.execute(
        "INSERT INTO desk_day_history VALUES(?1,?2,?3,?4,?5,?6)",
        params![id, rev + 1, c.email, now, r.action, raw],
    )
    .map_err(db_err)?;
    redact(&mut day, a.admin);
    Ok(day)
}
pub(crate) async fn change(
    State(state): State<DeskState>,
    headers: HeaderMap,
    Json(r): Json<Change>,
) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let mut db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(db_err)?;
    let a = access(&tx, &c)?;
    let now = Utc::now().to_rfc3339();
    let result = if r.action == "issue" {
        issue(&tx, &c, &a, r, &now)?
    } else {
        update(&tx, &c, &a, r, &now)?
    };
    tx.commit().map_err(db_err)?;
    Ok(reply(result))
}
