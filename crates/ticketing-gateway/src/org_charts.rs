//! Draft and archived org charts.
//!
//! The chart in use is `staff_roles`: it is what Desk's access checks read, so nothing touches it while
//! someone works on a new chart. A new chart is built as a draft beside it. Making a draft the chart in
//! use swaps the two: the old chart is kept as an archived chart, and anyone whose title is not on the
//! new chart is moved to a role on it first, so nobody is left without a place or keeps access by accident.
use super::*;
use roles::{fail, validate, Res, RoleInput};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};

const MAX_CHARTS: i64 = 30;
/// A role as stored: title, reports to, description, abilities (comma separated).
type Row = (String, String, String, String);

pub(super) fn init(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS org_charts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            status TEXT NOT NULL,
            created_by TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            archived_at TEXT
        );
        CREATE TABLE IF NOT EXISTS org_chart_roles (
            chart_id INTEGER NOT NULL,
            name TEXT NOT NULL COLLATE NOCASE,
            reports_to TEXT NOT NULL DEFAULT '',
            description TEXT NOT NULL DEFAULT '',
            position INTEGER NOT NULL,
            abilities TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (chart_id, name)
        );
        CREATE TABLE IF NOT EXISTS org_chart_live (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            name TEXT NOT NULL,
            since TEXT NOT NULL
        );",
    )?;
    db.execute("INSERT OR IGNORE INTO org_chart_live(id,name,since) VALUES(1,'Current organization',?1)", [now()])?;
    Ok(())
}

fn now() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}
fn clean(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}
fn admin(db: &Connection, c: &Claims) -> Res<()> {
    if WorkflowAccess::load(db, c).admin {
        Ok(())
    } else {
        Err(json_error(StatusCode::FORBIDDEN, "Only administrators can manage org charts."))
    }
}

fn live_rows(db: &Connection) -> rusqlite::Result<Vec<Row>> {
    db.prepare("SELECT name,reports_to,description,COALESCE(abilities,'') FROM staff_roles ORDER BY position")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
        .collect()
}
fn chart_rows(db: &Connection, id: i64) -> rusqlite::Result<Vec<Row>> {
    db.prepare("SELECT name,reports_to,description,abilities FROM org_chart_roles WHERE chart_id=?1 ORDER BY position")?
        .query_map([id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
        .collect()
}
/// (name, status) of a draft or archived chart.
fn chart(db: &Connection, id: i64) -> Option<(String, String)> {
    db.query_row("SELECT name,status FROM org_charts WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).ok()
}

fn summary(db: &Connection) -> rusqlite::Result<Value> {
    let (name, since): (String, String) = db.query_row("SELECT name,since FROM org_chart_live WHERE id=1", [], |r| Ok((r.get(0)?, r.get(1)?)))?;
    let roles: i64 = db.query_row("SELECT COUNT(*) FROM staff_roles", [], |r| r.get(0))?;
    let charts: Vec<Value> = db
        .prepare(
            "SELECT id,name,status,updated_at,archived_at,(SELECT COUNT(*) FROM org_chart_roles r WHERE r.chart_id=org_charts.id)
             FROM org_charts ORDER BY CASE status WHEN 'draft' THEN 0 ELSE 1 END, updated_at DESC",
        )?
        .query_map([], |r| {
            Ok(json!({"id": r.get::<_, i64>(0)?, "name": r.get::<_, String>(1)?, "status": r.get::<_, String>(2)?,
                      "updated_at": r.get::<_, String>(3)?, "archived_at": r.get::<_, Option<String>>(4)?, "roles": r.get::<_, i64>(5)?}))
        })?
        .collect::<std::result::Result<_, _>>()?;
    Ok(json!({"live": {"name": name, "since": since, "roles": roles}, "charts": charts}))
}

fn chart_name(name: &str) -> std::result::Result<String, String> {
    let name = clean(name);
    if name.is_empty() || name.chars().count() > 60 || name.chars().any(char::is_control) {
        return Err("Give the chart a name of up to 60 characters.".into());
    }
    Ok(name)
}

/// Starts a draft: a copy of the chart in use, a copy of another chart, or blank.
fn create_draft(db: &Connection, name: &str, from: &str, who: &str) -> std::result::Result<i64, String> {
    let name = chart_name(name)?;
    let count: i64 = db.query_row("SELECT COUNT(*) FROM org_charts", [], |r| r.get(0)).map_err(|e| e.to_string())?;
    if count >= MAX_CHARTS {
        return Err(format!("There are already {MAX_CHARTS} saved charts. Delete one you no longer need first."));
    }
    let rows = match from {
        "blank" => Vec::new(),
        "live" => live_rows(db).map_err(|e| e.to_string())?,
        other => {
            let id: i64 = other.parse().map_err(|_| "Choose a chart to copy.".to_string())?;
            if chart(db, id).is_none() {
                return Err("That chart no longer exists.".into());
            }
            chart_rows(db, id).map_err(|e| e.to_string())?
        }
    };
    let at = now();
    db.execute("INSERT INTO org_charts(name,status,created_by,created_at,updated_at) VALUES(?1,'draft',?2,?3,?3)", params![name, who, at])
        .map_err(|e| e.to_string())?;
    let id = db.last_insert_rowid();
    for (i, (n, p, d, a)) in rows.iter().enumerate() {
        db.execute(
            "INSERT INTO org_chart_roles(chart_id,name,reports_to,description,position,abilities) VALUES(?1,?2,?3,?4,?5,?6)",
            params![id, n, p, d, i as i64, a],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(id)
}

/// Replaces a draft's roles. A role saved without an abilities list keeps the one it had.
fn save_rows(db: &Connection, id: i64, name: Option<&str>, roles: Vec<roles::Role>) -> rusqlite::Result<()> {
    let old = chart_rows(db, id)?;
    let tx = db.unchecked_transaction()?;
    tx.execute("DELETE FROM org_chart_roles WHERE chart_id=?1", [id])?;
    for (i, r) in roles.iter().enumerate() {
        let can = match &r.abilities {
            Some(list) => list.join(","),
            None => old.iter().find(|o| o.0.eq_ignore_ascii_case(&r.name)).map(|o| o.3.clone()).unwrap_or_default(),
        };
        tx.execute(
            "INSERT INTO org_chart_roles(chart_id,name,reports_to,description,position,abilities) VALUES(?1,?2,?3,?4,?5,?6)",
            params![id, r.name, r.reports_to, r.description, i as i64, can],
        )?;
    }
    match name {
        Some(n) => tx.execute("UPDATE org_charts SET name=?1, updated_at=?2 WHERE id=?3", params![n, now(), id])?,
        None => tx.execute("UPDATE org_charts SET updated_at=?1 WHERE id=?2", params![now(), id])?,
    };
    tx.commit()
}

/// What making a chart the one in use would do to the staff.
#[derive(Debug)]
struct Plan {
    /// Titles that people hold but the chart does not have, with how many people: they must be moved first.
    missing: Vec<(String, i64)>,
    /// (old title, role on the new chart) for everyone who changes role.
    moves: Vec<(String, String)>,
    /// People whose role or access changes. Administrators are left out: they can do everything.
    changes: Vec<Value>,
}

fn plan(db: &Connection, rows: &[Row], moves: &HashMap<String, String>) -> std::result::Result<Plan, String> {
    let named = |n: &str| rows.iter().find(|r| r.0.eq_ignore_ascii_case(n.trim()));
    let mut mapped: HashMap<String, String> = HashMap::new();
    for (old, new) in moves {
        let target = named(new).ok_or_else(|| format!("\"{}\" is not a role on this chart.", clean(new)))?;
        mapped.insert(old.trim().to_lowercase(), target.0.clone());
    }
    let staff: Vec<(String, String, String, String)> = db
        .prepare("SELECT email,display_name,TRIM(role),scopes_json FROM staff_users ORDER BY display_name COLLATE NOCASE")
        .and_then(|mut q| q.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?.collect())
        .map_err(|e| e.to_string())?;
    let (mut missing, mut pairs, mut changes): (BTreeMap<String, (String, i64)>, Vec<(String, String)>, Vec<Value>) = Default::default();
    for (email, name, title, scopes) in staff {
        if title.is_empty() {
            continue;
        }
        let target = match named(&title) {
            Some(r) => r.0.clone(),
            None => match mapped.get(&title.to_lowercase()) {
                Some(t) => t.clone(),
                None => {
                    missing.entry(title.to_lowercase()).or_insert((title.clone(), 0)).1 += 1;
                    continue;
                }
            },
        };
        let renamed = !target.eq_ignore_ascii_case(&title);
        if renamed && !pairs.iter().any(|p| p.0.eq_ignore_ascii_case(&title)) {
            pairs.push((title.clone(), target.clone()));
        }
        let before = roles::abilities_for(db, &title);
        let after = named(&target).map(|r| roles::parse(&r.3)).unwrap_or_default();
        if !scopes.contains("admin:all") && (renamed || before != after) {
            let lost: Vec<&String> = before.iter().filter(|a| !after.contains(a)).collect();
            let gained: Vec<&String> = after.iter().filter(|a| !before.contains(a)).collect();
            changes.push(json!({"email": email, "name": name, "from": title, "to": target, "lost": lost, "gained": gained}));
        }
    }
    Ok(Plan { missing: missing.into_values().collect(), moves: pairs, changes })
}

/// Swaps a draft in for the chart in use. The old chart is kept as an archived chart.
fn apply(db: &Connection, id: i64, plan: &Plan) -> rusqlite::Result<()> {
    let (draft_name, _) = chart(db, id).ok_or(rusqlite::Error::QueryReturnedNoRows)?;
    let (live_name, since): (String, String) = db.query_row("SELECT name,since FROM org_chart_live WHERE id=1", [], |r| Ok((r.get(0)?, r.get(1)?)))?;
    let at = now();
    let tx = db.unchecked_transaction()?;
    tx.execute("INSERT INTO org_charts(name,status,created_by,created_at,updated_at,archived_at) VALUES(?1,'archived','',?2,?3,?3)", params![live_name, since, at])?;
    let old = tx.last_insert_rowid();
    tx.execute(
        "INSERT INTO org_chart_roles(chart_id,name,reports_to,description,position,abilities)
         SELECT ?1,name,reports_to,description,position,COALESCE(abilities,'') FROM staff_roles",
        [old],
    )?;
    tx.execute("DELETE FROM staff_roles", [])?;
    tx.execute(
        "INSERT INTO staff_roles(name,reports_to,description,position,abilities)
         SELECT name,reports_to,description,position,abilities FROM org_chart_roles WHERE chart_id=?1",
        [id],
    )?;
    tx.execute("DELETE FROM org_chart_roles WHERE chart_id=?1", [id])?;
    tx.execute("DELETE FROM org_charts WHERE id=?1", [id])?;
    tx.execute("UPDATE org_chart_live SET name=?1, since=?2 WHERE id=1", params![draft_name, at])?;
    for (from, to) in &plan.moves {
        tx.execute("UPDATE staff_users SET role=?1 WHERE TRIM(role)=?2 COLLATE NOCASE", params![to, from])?;
    }
    tx.commit()
}

fn bad(msg: impl Into<String>) -> Response {
    json_error(StatusCode::BAD_REQUEST, msg.into())
}

pub(super) async fn list(State(state): State<DeskState>, headers: HeaderMap) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    admin(&db, &c)?;
    Ok(Json(summary(&db).map_err(fail)?).into_response())
}

#[derive(Deserialize)]
pub(super) struct NewChart {
    name: String,
    #[serde(default = "from_live")]
    from: String,
}
fn from_live() -> String {
    "live".into()
}

pub(super) async fn create(State(state): State<DeskState>, headers: HeaderMap, Json(req): Json<NewChart>) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    admin(&db, &c)?;
    let id = create_draft(&db, &req.name, &req.from, &c.email).map_err(bad)?;
    let mut out = summary(&db).map_err(fail)?;
    out["id"] = json!(id);
    Ok(Json(out).into_response())
}

fn show(db: &Connection, id: i64) -> Res<Response> {
    let (name, status) = chart(db, id).ok_or_else(|| json_error(StatusCode::NOT_FOUND, "That chart no longer exists."))?;
    let (updated, archived): (String, Option<String>) = db
        .query_row("SELECT updated_at,archived_at FROM org_charts WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(fail)?;
    let rows = roles::describe(db, chart_rows(db, id).map_err(fail)?).map_err(fail)?;
    let catalog: Vec<Value> = roles::ABILITIES.iter().map(|(k, l, h)| json!({"key": k, "label": l, "hint": h})).collect();
    Ok(Json(json!({
        "chart": {"id": id, "name": name, "status": status, "updated_at": updated, "archived_at": archived},
        "roles": rows, "catalog": catalog, "can_edit": status == "draft",
    }))
    .into_response())
}

pub(super) async fn get(State(state): State<DeskState>, headers: HeaderMap, axum::extract::Path(id): axum::extract::Path<i64>) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    admin(&db, &c)?;
    show(&db, id)
}

#[derive(Deserialize)]
pub(super) struct SaveChart {
    name: Option<String>,
    roles: Vec<RoleInput>,
}

pub(super) async fn save(
    State(state): State<DeskState>, headers: HeaderMap, axum::extract::Path(id): axum::extract::Path<i64>, Json(req): Json<SaveChart>,
) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    admin(&db, &c)?;
    match chart(&db, id) {
        None => return Err(json_error(StatusCode::NOT_FOUND, "That chart no longer exists.")),
        Some((_, status)) if status != "draft" => return Err(json_error(StatusCode::CONFLICT, "Only a draft can be changed. Copy this chart to a new draft to edit it.")),
        Some(_) => {}
    }
    let name = match req.name.as_deref() {
        Some(n) => Some(chart_name(n).map_err(bad)?),
        None => None,
    };
    // A draft may be empty while it is being built; the chart in use never is.
    let roles = if req.roles.is_empty() { Vec::new() } else { validate(req.roles).map_err(bad)? };
    save_rows(&db, id, name.as_deref(), roles).map_err(fail)?;
    show(&db, id)
}

pub(super) async fn remove(State(state): State<DeskState>, headers: HeaderMap, axum::extract::Path(id): axum::extract::Path<i64>) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    admin(&db, &c)?;
    let (name, status) = chart(&db, id).ok_or_else(|| json_error(StatusCode::NOT_FOUND, "That chart no longer exists."))?;
    db.execute("DELETE FROM org_chart_roles WHERE chart_id=?1", [id]).map_err(fail)?;
    db.execute("DELETE FROM org_charts WHERE id=?1", [id]).map_err(fail)?;
    log_activity(&db, &c.email, &c.display_name, &c.role, "ORG_CHART_DELETED", None, None, &format!("Deleted the {status} org chart \"{name}\"."));
    Ok(Json(summary(&db).map_err(fail)?).into_response())
}

#[derive(Deserialize)]
pub(super) struct Activate {
    #[serde(default)]
    moves: HashMap<String, String>,
    #[serde(default)]
    dry_run: bool,
}

/// Previews, or does, making a draft the chart in use.
pub(super) async fn activate(
    State(state): State<DeskState>, headers: HeaderMap, axum::extract::Path(id): axum::extract::Path<i64>, Json(req): Json<Activate>,
) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    admin(&db, &c)?;
    let (name, status) = chart(&db, id).ok_or_else(|| json_error(StatusCode::NOT_FOUND, "That chart no longer exists."))?;
    if status != "draft" {
        return Err(json_error(StatusCode::CONFLICT, "Only a draft can become the chart in use. Copy this chart to a new draft first."));
    }
    let rows = chart_rows(&db, id).map_err(fail)?;
    if rows.is_empty() {
        return Err(bad("Add at least one role before making this the chart in use."));
    }
    let plan = plan(&db, &rows, &req.moves).map_err(bad)?;
    let report = json!({
        "roles": rows.len(),
        "ready": plan.missing.is_empty(),
        "missing": plan.missing.iter().map(|(t, n)| json!({"title": t, "people": n})).collect::<Vec<_>>(),
        "changes": plan.changes,
    });
    if req.dry_run {
        return Ok(Json(report).into_response());
    }
    if !plan.missing.is_empty() {
        let mut body = report;
        body["error"] = json!("Some people hold titles that are not on this chart. Choose a role for each of them first.");
        return Ok((StatusCode::CONFLICT, Json(body)).into_response());
    }
    apply(&db, id, &plan).map_err(fail)?;
    log_activity(
        &db, &c.email, &c.display_name, &c.role, "ORG_CHART_ACTIVATED", None, None,
        &format!("Made the org chart \"{name}\" the chart in use ({} roles, {} people changed role). The previous chart was archived.", rows.len(), plan.moves.len()),
    );
    Ok(Json(summary(&db).map_err(fail)?).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE staff_users (email TEXT PRIMARY KEY, display_name TEXT NOT NULL, role TEXT NOT NULL, scopes_json TEXT NOT NULL DEFAULT '[]');").unwrap();
        roles::init(&db).unwrap();
        init(&db).unwrap();
        db
    }
    fn hire(db: &Connection, email: &str, role: &str, scopes: &str) {
        db.execute("INSERT INTO staff_users VALUES(?1,?1,?2,?3)", params![email, role, scopes]).unwrap();
    }
    fn role(name: &str, parent: &str, can: Option<&[&str]>) -> RoleInput {
        serde_json::from_value(json!({"name": name, "reports_to": parent, "abilities": can})).unwrap()
    }
    fn draft_of(db: &Connection, list: Vec<RoleInput>) -> i64 {
        let id = create_draft(db, "Reorganised", "blank", "a@x.test").unwrap();
        save_rows(db, id, None, validate(list).unwrap()).unwrap();
        id
    }

    #[test]
    fn a_draft_is_a_copy_and_the_chart_in_use_is_untouched() {
        let db = db();
        let id = create_draft(&db, "Next year", "live", "a@x.test").unwrap();
        assert_eq!(chart_rows(&db, id).unwrap().len(), live_rows(&db).unwrap().len());
        let mut roles = validate(vec![role("CEO", "", None), role("Accounting", "CEO", Some(&[]))]).unwrap();
        roles[1].abilities = Some(vec![]);
        save_rows(&db, id, Some("Next year v2"), roles).unwrap();
        assert_eq!(chart_rows(&db, id).unwrap().len(), 2);
        assert_eq!(chart(&db, id).unwrap().0, "Next year v2");
        assert_eq!(roles::abilities_for(&db, "Accounting"), vec!["invoices"], "the chart in use did not change");
        assert!(create_draft(&db, "  ", "live", "a").is_err());
        assert!(create_draft(&db, "X", "9999", "a").is_err());
    }

    #[test]
    fn titles_with_no_place_on_the_new_chart_must_be_moved_first() {
        let db = db();
        hire(&db, "ann@x.test", "Accounting", "[]");
        hire(&db, "bo@x.test", "Paralegal", "[]");
        hire(&db, "cy@x.test", "paralegal", "[]");
        hire(&db, "root@x.test", "Owner", "[\"admin:all\"]");
        let id = draft_of(&db, vec![role("Director", "", Some(&[])), role("Finance Lead", "Director", Some(&["invoices"]))]);
        let rows = chart_rows(&db, id).unwrap();
        let p = plan(&db, &rows, &HashMap::new()).unwrap();
        let held: Vec<(String, i64)> = p.missing.clone();
        assert!(held.contains(&("Accounting".to_string(), 1)));
        assert!(held.contains(&("Paralegal".to_string(), 2)), "different spellings count as one title");
        assert!(held.contains(&("Owner".to_string(), 1)), "an administrator needs a place too");

        let moves: HashMap<String, String> = [("Accounting", "finance lead"), ("PARALEGAL", "Director"), ("Owner", "Director")]
            .into_iter().map(|(a, b)| (a.to_string(), b.to_string())).collect();
        let p = plan(&db, &rows, &moves).unwrap();
        assert!(p.missing.is_empty());
        assert_eq!(p.moves.len(), 3);
        assert!(p.changes.iter().all(|c| c["email"] != "root@x.test"), "administrators are not listed");
        let ann = p.changes.iter().find(|c| c["email"] == "ann@x.test").unwrap();
        assert_eq!(ann["to"], "Finance Lead", "the chart's own spelling is used");
        assert_eq!(ann["lost"].as_array().unwrap().len(), 0, "Accounting keeps invoices under its new title");
        let bad = HashMap::from([("Accounting".to_string(), "Nowhere".to_string())]);
        assert!(plan(&db, &rows, &bad).unwrap_err().contains("not a role on this chart"));
    }

    #[test]
    fn making_a_draft_the_chart_in_use_archives_the_old_one_and_moves_people() {
        let db = db();
        hire(&db, "ann@x.test", "Accounting", "[]");
        hire(&db, "pm@x.test", "Project Manager", "[]");
        let before = live_rows(&db).unwrap();
        let id = draft_of(&db, vec![role("Director", "", Some(&[])), role("Finance Lead", "Director", Some(&["invoices"])), role("Project Manager", "Director", Some(&[]))]);
        let moves = HashMap::from([("Accounting".to_string(), "Finance Lead".to_string())]);
        let p = plan(&db, &chart_rows(&db, id).unwrap(), &moves).unwrap();
        assert!(p.missing.is_empty());
        let pm = p.changes.iter().find(|c| c["email"] == "pm@x.test").unwrap();
        assert_eq!(pm["lost"], json!(["time_review"]), "the new chart takes review away from Project Manager");
        apply(&db, id, &p).unwrap();

        let live: Vec<String> = live_rows(&db).unwrap().into_iter().map(|r| r.0).collect();
        assert_eq!(live, vec!["Director", "Finance Lead", "Project Manager"]);
        assert_eq!(roles::abilities_for(&db, "Finance Lead"), vec!["invoices"]);
        assert!(roles::abilities_for(&db, "Project Manager").is_empty());
        let role_of = |e: &str| db.query_row("SELECT role FROM staff_users WHERE email=?1", [e], |r| r.get::<_, String>(0)).unwrap();
        assert_eq!(role_of("ann@x.test"), "Finance Lead");
        assert_eq!(role_of("pm@x.test"), "Project Manager");
        assert!(chart(&db, id).is_none(), "the draft became the chart in use");
        let s = summary(&db).unwrap();
        assert_eq!(s["live"]["name"], "Reorganised");
        let archived = s["charts"].as_array().unwrap();
        assert_eq!(archived.len(), 1);
        assert_eq!(archived[0]["status"], "archived");
        assert_eq!(archived[0]["name"], "Current organization");
        let old = chart_rows(&db, archived[0]["id"].as_i64().unwrap()).unwrap();
        assert_eq!(old, before, "the old chart is kept exactly as it was");
        // It can be copied back into a new draft.
        let again = create_draft(&db, "Back again", &archived[0]["id"].to_string(), "a").unwrap();
        assert_eq!(chart_rows(&db, again).unwrap(), before);
    }
}
