//! Staff roles and the org chart.
//!
//! A role is a job title (Operations Manager, QA Specialist) with a place in the company: who it
//! reports to. Roles are not permissions. Access is granted separately, in Admin, Files and access.
//! A few titles are recognised by name elsewhere in Desk (ticket stages, time review, invoicing),
//! so those can be moved on the chart but never renamed or removed.
use super::*;
use serde_json::json;

const MAX_ROLES: usize = 60;

/// Titles that other parts of Desk match by name. They stay on the chart.
const SYSTEM: &[&str] = &[
    "administrator", "project manager", "accounting", "cpu ticket maker", "cpu supervisor",
    "ediscovery specialist", "ediscovery specialist #1", "ediscovery specialist #2 (qa)",
    "discovery production lead", "qa specialist", "project coordinator", "operations manager", "lead counsel",
];

/// The starting chart: (title, reports to, what the role does).
const BUILT_IN: &[(&str, &str, &str)] = &[
    ("Administrator", "", "Runs the system and manages staff"),
    ("Operations Manager", "Administrator", "Oversees day-to-day delivery"),
    ("Lead Counsel", "Administrator", "Legal sign-off on productions"),
    ("Project Coordinator", "Operations Manager", "Keeps jobs moving and assigned"),
    ("Project Manager", "Operations Manager", "Reviews time before it is billed"),
    ("Accounting", "Operations Manager", "Issues invoices"),
    ("CPU Supervisor", "Operations Manager", "Verifies processing tickets"),
    ("CPU Ticket Maker", "CPU Supervisor", "Opens processing tickets"),
    ("Discovery Production Lead", "Operations Manager", "Leads production work"),
    ("eDiscovery Specialist", "Discovery Production Lead", "Executes ingest and production"),
    ("QA Specialist", "Discovery Production Lead", "Quality checks and approvals"),
];

pub(super) fn is_system(name: &str) -> bool {
    SYSTEM.iter().any(|s| s.eq_ignore_ascii_case(name.trim()))
}

pub(super) fn init(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS staff_roles (
            name TEXT PRIMARY KEY COLLATE NOCASE,
            reports_to TEXT NOT NULL DEFAULT '',
            description TEXT NOT NULL DEFAULT '',
            position INTEGER NOT NULL
        );",
    )?;
    let n: i64 = db.query_row("SELECT COUNT(*) FROM staff_roles", [], |r| r.get(0))?;
    if n == 0 {
        for (i, (name, parent, about)) in BUILT_IN.iter().enumerate() {
            db.execute(
                "INSERT INTO staff_roles(name,reports_to,description,position) VALUES(?1,?2,?3,?4)",
                params![name, parent, about, i as i64],
            )?;
        }
    }
    Ok(())
}

/// Titles that staff already hold but that are not on the chart yet are added at the top level,
/// so nobody is missing from it.
fn adopt(db: &Connection) -> rusqlite::Result<()> {
    let missing: Vec<String> = db
        .prepare(
            "SELECT DISTINCT TRIM(role) FROM staff_users WHERE TRIM(role)!=''
             AND NOT EXISTS (SELECT 1 FROM staff_roles r WHERE r.name = TRIM(staff_users.role) COLLATE NOCASE)
             ORDER BY 1",
        )?
        .query_map([], |r| r.get(0))?
        .collect::<std::result::Result<_, _>>()?;
    for name in missing {
        let next: i64 = db.query_row("SELECT COALESCE(MAX(position)+1,0) FROM staff_roles", [], |r| r.get(0))?;
        db.execute("INSERT OR IGNORE INTO staff_roles(name,reports_to,description,position) VALUES(?1,'','',?2)", params![name, next])?;
    }
    Ok(())
}

type Res<T> = std::result::Result<T, Response>;
fn fail(e: rusqlite::Error) -> Response {
    tracing::error!("Roles: {e}");
    json_error(StatusCode::INTERNAL_SERVER_ERROR, "Unable to save roles.")
}

fn load(db: &Connection) -> rusqlite::Result<Vec<serde_json::Value>> {
    let rows: Vec<(String, String, String)> = db
        .prepare("SELECT name,reports_to,description FROM staff_roles ORDER BY position")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<std::result::Result<_, _>>()?;
    let mut people = db.prepare("SELECT email,display_name FROM staff_users WHERE role=?1 COLLATE NOCASE ORDER BY display_name COLLATE NOCASE")?;
    rows.into_iter()
        .map(|(name, parent, about)| {
            let folks: Vec<serde_json::Value> = people
                .query_map([&name], |r| Ok(json!({"email": r.get::<_, String>(0)?, "name": r.get::<_, String>(1)?})))?
                .collect::<std::result::Result<_, _>>()?;
            Ok(json!({"name": name, "reports_to": parent, "description": about, "system": is_system(&name), "people": folks}))
        })
        .collect()
}

fn payload(db: &Connection, can_edit: bool) -> Res<Response> {
    adopt(db).map_err(fail)?;
    Ok(Json(json!({"roles": load(db).map_err(fail)?, "can_edit": can_edit})).into_response())
}

pub(super) async fn list(State(state): State<DeskState>, headers: HeaderMap) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let can_edit = WorkflowAccess::load(&db, &c).admin;
    payload(&db, can_edit)
}

#[derive(Deserialize)]
pub(super) struct RoleInput {
    name: String,
    #[serde(default)]
    reports_to: String,
    #[serde(default)]
    description: String,
}
#[derive(Deserialize)]
pub(super) struct SaveRoles {
    roles: Vec<RoleInput>,
}

#[derive(Debug, PartialEq)]
struct Role {
    name: String,
    reports_to: String,
    description: String,
}

fn clean(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Cleans the names and checks that the chart is a tree: every manager exists, nobody reports to themselves, and there are no loops.
fn validate(input: Vec<RoleInput>) -> std::result::Result<Vec<Role>, String> {
    if input.is_empty() || input.len() > MAX_ROLES {
        return Err(format!("Keep between 1 and {MAX_ROLES} roles."));
    }
    let mut out: Vec<Role> = Vec::new();
    for r in input {
        let name = clean(&r.name);
        if name.is_empty() || name.chars().count() > 40 || name.chars().any(char::is_control) {
            return Err("Each role needs a title of up to 40 characters.".into());
        }
        if out.iter().any(|o| o.name.eq_ignore_ascii_case(&name)) {
            return Err(format!("\"{name}\" is listed twice."));
        }
        let description = clean(&r.description);
        if description.chars().count() > 120 || description.chars().any(char::is_control) {
            return Err(format!("Keep the description for \"{name}\" under 120 characters."));
        }
        out.push(Role { name, reports_to: clean(&r.reports_to), description });
    }
    let names: Vec<String> = out.iter().map(|r| r.name.clone()).collect();
    for r in &mut out {
        if r.reports_to.is_empty() {
            continue;
        }
        match names.iter().find(|n| n.eq_ignore_ascii_case(&r.reports_to)) {
            Some(parent) => r.reports_to = parent.clone(),
            None => return Err(format!("\"{}\" reports to a role that is not on the chart.", r.name)),
        }
        if r.reports_to.eq_ignore_ascii_case(&r.name) {
            return Err(format!("\"{}\" cannot report to itself.", r.name));
        }
    }
    for r in &out {
        let (mut at, mut steps) = (r, 0);
        while !at.reports_to.is_empty() {
            steps += 1;
            if steps > out.len() {
                return Err(format!("\"{}\" is part of a loop. Someone further up must not report back down.", r.name));
            }
            at = out.iter().find(|o| o.name.eq_ignore_ascii_case(&at.reports_to)).expect("parents were checked");
        }
    }
    Ok(out)
}

/// `existing` is (title, people in it). Built-in titles stay, and a role with people in it cannot be removed.
fn check_removals(existing: &[(String, i64)], new: &[Role]) -> std::result::Result<(), String> {
    for (name, people) in existing {
        if new.iter().any(|r| r.name.eq_ignore_ascii_case(name)) {
            continue;
        }
        if is_system(name) {
            return Err(format!("\"{name}\" is used by Desk to decide who can do what, so it has to stay. You can move it on the chart."));
        }
        if *people > 0 {
            return Err(format!("{people} {} in \"{name}\". Move them to another role first.", if *people == 1 { "person is" } else { "people are" }));
        }
    }
    Ok(())
}

pub(super) async fn save(State(state): State<DeskState>, headers: HeaderMap, Json(req): Json<SaveRoles>) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    if !WorkflowAccess::load(&db, &c).admin {
        return Err(json_error(StatusCode::FORBIDDEN, "Only administrators can change roles."));
    }
    adopt(&db).map_err(fail)?;
    let roles = validate(req.roles).map_err(|m| json_error(StatusCode::BAD_REQUEST, m))?;
    let existing: Vec<(String, i64)> = db
        .prepare("SELECT name,(SELECT COUNT(*) FROM staff_users u WHERE u.role=staff_roles.name COLLATE NOCASE) FROM staff_roles")
        .and_then(|mut q| q.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect())
        .map_err(fail)?;
    check_removals(&existing, &roles).map_err(|m| json_error(StatusCode::CONFLICT, m))?;
    let tx = db.unchecked_transaction().map_err(fail)?;
    tx.execute("DELETE FROM staff_roles", []).map_err(fail)?;
    for (i, r) in roles.iter().enumerate() {
        tx.execute(
            "INSERT INTO staff_roles(name,reports_to,description,position) VALUES(?1,?2,?3,?4)",
            params![r.name, r.reports_to, r.description, i as i64],
        )
        .map_err(fail)?;
    }
    tx.commit().map_err(fail)?;
    payload(&db, true)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input(name: &str, parent: &str) -> RoleInput {
        RoleInput { name: name.into(), reports_to: parent.into(), description: String::new() }
    }

    #[test]
    fn the_starting_chart_is_a_valid_tree_with_one_top() {
        let list = BUILT_IN.iter().map(|(n, p, d)| RoleInput { name: (*n).into(), reports_to: (*p).into(), description: (*d).into() }).collect();
        let roles = validate(list).expect("built-in chart is valid");
        assert_eq!(roles.iter().filter(|r| r.reports_to.is_empty()).count(), 1);
        assert!(BUILT_IN.iter().all(|(n, _, _)| is_system(n)), "every starting title is protected");
    }

    #[test]
    fn rejects_loops_unknown_managers_self_reports_and_duplicates() {
        assert!(validate(vec![]).is_err());
        assert!(validate(vec![input("A", "B"), input("B", "A")]).unwrap_err().contains("loop"));
        assert!(validate(vec![input("A", "Nobody")]).unwrap_err().contains("not on the chart"));
        assert!(validate(vec![input("A", "a")]).unwrap_err().contains("itself"));
        assert!(validate(vec![input("A", ""), input(" a ", "")]).unwrap_err().contains("twice"));
        assert!(validate(vec![input("", "")]).is_err());
        let ok = validate(vec![input("CEO", ""), input("coo", "ceo")]).unwrap();
        assert_eq!(ok[1].reports_to, "CEO", "manager names match the chart's spelling");
    }

    #[test]
    fn built_in_titles_stay_and_occupied_roles_cannot_be_removed() {
        let keep = validate(vec![input("Operations Manager", "")]).unwrap();
        let existing = vec![("Operations Manager".to_string(), 1), ("Intern".to_string(), 0), ("Paralegal".to_string(), 2), ("QA Specialist".to_string(), 0)];
        assert!(check_removals(&existing[..2], &keep).is_ok(), "an empty custom role can go");
        assert!(check_removals(&existing[2..3], &keep).unwrap_err().contains("2 people are"));
        assert!(check_removals(&existing[3..], &keep).unwrap_err().contains("has to stay"));
    }

    #[test]
    fn titles_staff_already_hold_are_added_to_the_chart() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE staff_users (email TEXT PRIMARY KEY, display_name TEXT NOT NULL, role TEXT NOT NULL);").unwrap();
        init(&db).unwrap();
        db.execute("INSERT INTO staff_users VALUES('a@x.test','Ann','qa specialist')", []).unwrap();
        db.execute("INSERT INTO staff_users VALUES('b@x.test','Bo','Paralegal')", []).unwrap();
        adopt(&db).unwrap();
        let rows = load(&db).unwrap();
        assert_eq!(rows.len(), BUILT_IN.len() + 1, "a different spelling of a built-in is not added twice");
        let paralegal = rows.iter().find(|r| r["name"] == "Paralegal").unwrap();
        assert_eq!(paralegal["reports_to"], "");
        assert_eq!(paralegal["people"][0]["name"], "Bo");
        let qa = rows.iter().find(|r| r["name"] == "QA Specialist").unwrap();
        assert_eq!(qa["people"][0]["name"], "Ann");
    }
}
