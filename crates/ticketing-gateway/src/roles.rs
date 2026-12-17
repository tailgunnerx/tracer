//! Staff roles, what each role can do, and the org chart.
//!
//! A role is a job title (Operations Manager, QA Specialist) with a place in the company (who it
//! reports to) and a list of abilities: the work Desk lets that title do. Titles are free labels, so
//! every organisation can set up its own. Administrators can do everything, whatever their title.
//! Who may see which files is separate again, in Admin, Files and access.
use super::*;
use serde_json::json;

const MAX_ROLES: usize = 60;

/// What a role can be allowed to do: (key, label, what it means). The keys of the first five are the
/// ticket stages and approvals that `WorkflowAccess` checks, so they must not change.
pub(super) const ABILITIES: &[(&str, &str, &str)] = &[
    ("cpuboss", "Verify processing tickets", "Sign off the Intake stage of a job"),
    ("execution", "Run ingest and production", "Do the Ingest stage and prepare productions"),
    ("qa", "Do QA checks", "Sign off the QC stage of a job"),
    ("approve", "Approve productions", "Give the final approval on a production"),
    ("coord", "Coordinate jobs", "Close jobs, assign work and manage job tags"),
    ("time_review", "Review time", "Approve or return submitted hours before they are billed"),
    ("invoices", "Issue invoices", "Turn approved time into invoices"),
];

/// What a title carried before abilities existed, matched by name. Used to start existing roles
/// with the access their people already have, so turning this on changes nothing for them.
fn legacy(name: &str) -> &'static [&'static str] {
    match name.trim().to_ascii_lowercase().as_str() {
        "cpu ticket maker" | "cpu supervisor" => &["cpuboss"],
        "ediscovery specialist" | "ediscovery specialist #1" | "discovery production lead" => &["execution"],
        "qa specialist" | "ediscovery specialist #2 (qa)" => &["qa", "approve"],
        "lead counsel" => &["approve"],
        "project coordinator" | "operations manager" => &["coord"],
        "project manager" => &["time_review"],
        "accounting" => &["invoices"],
        _ => &[],
    }
}

pub(super) fn csv(list: &[&str]) -> String {
    list.join(",")
}
pub(super) fn parse(csv: &str) -> Vec<String> {
    ABILITIES.iter().filter(|(k, _, _)| csv.split(',').any(|c| c.trim() == *k)).map(|(k, _, _)| (*k).to_string()).collect()
}

/// What this title may do right now: from the role's saved abilities, or what the title carried
/// before for a title that has not been added to the chart yet.
pub(super) fn abilities_for(db: &Connection, role: &str) -> Vec<String> {
    match db.query_row("SELECT abilities FROM staff_roles WHERE name=?1 COLLATE NOCASE", [role.trim()], |r| r.get::<_, Option<String>>(0)) {
        Ok(Some(saved)) => parse(&saved),
        _ => legacy(role).iter().map(|s| (*s).to_string()).collect(),
    }
}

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

pub(super) fn init(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS staff_roles (
            name TEXT PRIMARY KEY COLLATE NOCASE,
            reports_to TEXT NOT NULL DEFAULT '',
            description TEXT NOT NULL DEFAULT '',
            position INTEGER NOT NULL,
            abilities TEXT
        );",
    )?;
    // Databases from before abilities existed get the column, then every role without a saved list
    // starts with what its title carried, so nobody's access changes.
    let has: i64 = db.query_row("SELECT COUNT(*) FROM pragma_table_info('staff_roles') WHERE name='abilities'", [], |r| r.get(0))?;
    if has == 0 {
        db.execute("ALTER TABLE staff_roles ADD COLUMN abilities TEXT", [])?;
    }
    let n: i64 = db.query_row("SELECT COUNT(*) FROM staff_roles", [], |r| r.get(0))?;
    if n == 0 {
        for (i, (name, parent, about)) in BUILT_IN.iter().enumerate() {
            db.execute(
                "INSERT INTO staff_roles(name,reports_to,description,position,abilities) VALUES(?1,?2,?3,?4,?5)",
                params![name, parent, about, i as i64, csv(legacy(name))],
            )?;
        }
    }
    let unset: Vec<String> = db
        .prepare("SELECT name FROM staff_roles WHERE abilities IS NULL")?
        .query_map([], |r| r.get(0))?
        .collect::<std::result::Result<_, _>>()?;
    for name in unset {
        db.execute("UPDATE staff_roles SET abilities=?1 WHERE name=?2", params![csv(legacy(&name)), name])?;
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
        db.execute("INSERT OR IGNORE INTO staff_roles(name,reports_to,description,position,abilities) VALUES(?1,'','',?2,?3)", params![name, next, csv(legacy(&name))])?;
    }
    Ok(())
}

pub(super) type Res<T> = std::result::Result<T, Response>;
pub(super) fn fail(e: rusqlite::Error) -> Response {
    tracing::error!("Roles: {e}");
    json_error(StatusCode::INTERNAL_SERVER_ERROR, "Unable to save roles.")
}

/// The chart in use, as JSON.
fn load(db: &Connection) -> rusqlite::Result<Vec<serde_json::Value>> {
    let rows: Vec<(String, String, String, String)> = db
        .prepare("SELECT name,reports_to,description,COALESCE(abilities,'') FROM staff_roles ORDER BY position")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
        .collect::<std::result::Result<_, _>>()?;
    describe(db, rows)
}

/// Roles as JSON for the page, with the staff who hold each title today. Works for any chart's rows.
pub(super) fn describe(db: &Connection, rows: Vec<(String, String, String, String)>) -> rusqlite::Result<Vec<serde_json::Value>> {
    let mut people = db.prepare("SELECT email,display_name FROM staff_users WHERE role=?1 COLLATE NOCASE ORDER BY display_name COLLATE NOCASE")?;
    rows.into_iter()
        .map(|(name, parent, about, can)| {
            let folks: Vec<serde_json::Value> = people
                .query_map([&name], |r| Ok(json!({"email": r.get::<_, String>(0)?, "name": r.get::<_, String>(1)?})))?
                .collect::<std::result::Result<_, _>>()?;
            Ok(json!({"name": name, "reports_to": parent, "description": about, "abilities": parse(&can), "people": folks}))
        })
        .collect()
}

fn payload(db: &Connection, access: &WorkflowAccess) -> Res<Response> {
    adopt(db).map_err(fail)?;
    let catalog: Vec<serde_json::Value> = ABILITIES.iter().map(|(k, l, h)| json!({"key": k, "label": l, "hint": h})).collect();
    let mine: Vec<String> = if access.admin { ABILITIES.iter().map(|(k, _, _)| (*k).to_string()).collect() } else { access.abilities.clone() };
    Ok(Json(json!({"roles": load(db).map_err(fail)?, "can_edit": access.admin, "catalog": catalog, "mine": mine})).into_response())
}

pub(super) async fn list(State(state): State<DeskState>, headers: HeaderMap) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    payload(&db, &WorkflowAccess::load(&db, &c))
}

#[derive(Deserialize)]
pub(super) struct RoleInput {
    name: String,
    #[serde(default)]
    reports_to: String,
    #[serde(default)]
    description: String,
    /// `None` keeps what the role can already do (an older page that does not send the list).
    #[serde(default)]
    abilities: Option<Vec<String>>,
}
#[derive(Deserialize)]
pub(super) struct SaveRoles {
    roles: Vec<RoleInput>,
}

#[derive(Debug, PartialEq)]
pub(super) struct Role {
    pub(super) name: String,
    pub(super) reports_to: String,
    pub(super) description: String,
    pub(super) abilities: Option<Vec<String>>,
}

fn clean(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Cleans the names and checks that the chart is a tree: every manager exists, nobody reports to themselves, and there are no loops.
pub(super) fn validate(input: Vec<RoleInput>) -> std::result::Result<Vec<Role>, String> {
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
        let abilities = match r.abilities {
            None => None,
            Some(list) => {
                if let Some(bad) = list.iter().find(|k| !ABILITIES.iter().any(|(a, _, _)| a == k)) {
                    return Err(format!("\"{bad}\" is not something a role can be allowed to do."));
                }
                Some(parse(&list.join(",")))
            }
        };
        out.push(Role { name, reports_to: clean(&r.reports_to), description, abilities });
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

/// `existing` is (title, people in it). A role with people in it cannot be removed (or renamed, which
/// removes the old title): their sign-in is tied to the title, so move them first.
fn check_removals(existing: &[(String, i64)], new: &[Role]) -> std::result::Result<(), String> {
    for (name, people) in existing {
        if new.iter().any(|r| r.name.eq_ignore_ascii_case(name)) {
            continue;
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
    let mut roles = validate(req.roles).map_err(|m| json_error(StatusCode::BAD_REQUEST, m))?;
    for role in &mut roles {
        if role.abilities.is_none() {
            role.abilities = Some(abilities_for(&db, &role.name));
        }
    }
    let existing: Vec<(String, i64)> = db
        .prepare("SELECT name,(SELECT COUNT(*) FROM staff_users u WHERE u.role=staff_roles.name COLLATE NOCASE) FROM staff_roles")
        .and_then(|mut q| q.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect())
        .map_err(fail)?;
    check_removals(&existing, &roles).map_err(|m| json_error(StatusCode::CONFLICT, m))?;
    // What each role could do before this save, so the activity log can say what changed.
    let before: Vec<(String, String, String, Vec<String>)> = db
        .prepare("SELECT name,reports_to,description,abilities FROM staff_roles")
        .and_then(|mut q| q.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, parse(&r.get::<_, String>(3)?))))?.collect())
        .map_err(fail)?;
    let tx = db.unchecked_transaction().map_err(fail)?;
    tx.execute("DELETE FROM staff_roles", []).map_err(fail)?;
    for (i, r) in roles.iter().enumerate() {
        tx.execute(
            "INSERT INTO staff_roles(name,reports_to,description,position,abilities) VALUES(?1,?2,?3,?4,?5)",
            params![r.name, r.reports_to, r.description, i as i64, r.abilities.as_deref().unwrap_or(&[]).join(",")],
        )
        .map_err(fail)?;
    }
    tx.commit().map_err(fail)?;
    for line in describe_role_changes(&before, &roles) {
        log_activity(&db, &c.email, &c.display_name, &c.role, "ROLE_RULES_CHANGED", None, None, &line);
    }
    payload(&db, &WorkflowAccess::load(&db, &c))
}

fn ability_label(key: &str) -> String {
    ABILITIES.iter().find(|(k, _, _)| *k == key).map(|(_, l, _)| (*l).to_string()).unwrap_or_else(|| key.to_string())
}

/// One readable line per role that was added, removed or changed by a save.
/// `before` is (title, reports to, description, abilities).
fn describe_role_changes(before: &[(String, String, String, Vec<String>)], after: &[Role]) -> Vec<String> {
    let mut lines = Vec::new();
    for r in after {
        let now = r.abilities.clone().unwrap_or_default();
        match before.iter().find(|b| b.0.eq_ignore_ascii_case(&r.name)) {
            None => lines.push(format!("Role \"{}\" added (reports to {}; may: {})", r.name,
                if r.reports_to.is_empty() { "nobody" } else { &r.reports_to },
                if now.is_empty() { "nothing extra".to_string() } else { now.iter().map(|k| ability_label(k)).collect::<Vec<_>>().join(", ") })),
            Some((_, was_parent, was_about, was)) => {
                let gained: Vec<String> = now.iter().filter(|k| !was.contains(k)).map(|k| ability_label(k)).collect();
                let lost: Vec<String> = was.iter().filter(|k| !now.contains(k)).map(|k| ability_label(k)).collect();
                let mut bits = Vec::new();
                if !gained.is_empty() { bits.push(format!("can now: {}", gained.join(", "))); }
                if !lost.is_empty() { bits.push(format!("can no longer: {}", lost.join(", "))); }
                if !was_parent.eq_ignore_ascii_case(&r.reports_to) {
                    bits.push(format!("reports to {} (was {})", if r.reports_to.is_empty() { "nobody" } else { &r.reports_to }, if was_parent.is_empty() { "nobody" } else { was_parent }));
                }
                if was_about != &r.description { bits.push("description changed".to_string()); }
                if !bits.is_empty() { lines.push(format!("Role \"{}\": {}", r.name, bits.join("; "))); }
            }
        }
    }
    for b in before {
        if !after.iter().any(|r| r.name.eq_ignore_ascii_case(&b.0)) {
            lines.push(format!("Role \"{}\" removed", b.0));
        }
    }
    lines
}

#[derive(Deserialize)]
pub(super) struct ChangeRole {
    email: String,
    role: String,
}

/// Moves one person to another role on the chart in use. Returns their name, the title they held and
/// the title they hold now (spelled as the chart spells it). Access follows the title, so this is all
/// that is needed for their abilities to change.
fn move_person(db: &Connection, email: &str, role: &str) -> std::result::Result<(String, String, String), (StatusCode, String)> {
    let (email, role) = (email.trim(), role.trim());
    let bad = |m: &str| (StatusCode::BAD_REQUEST, m.to_string());
    if role.is_empty() {
        return Err(bad("Choose a role."));
    }
    if setup::is_demo_email(email) {
        return Err(bad("That is a built-in demo account. Its title is set by the demo."));
    }
    let person: Option<(String, String)> = db
        .query_row("SELECT display_name, role FROM staff_users WHERE email = ?1", [email], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "Could not read staff.".to_string()))?;
    let Some((name, from)) = person else {
        return Err((StatusCode::NOT_FOUND, "Staff member not found.".to_string()));
    };
    let to: Option<String> = db
        .query_row("SELECT name FROM staff_roles WHERE name = ?1 COLLATE NOCASE", [role], |r| r.get(0))
        .optional()
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "Could not read roles.".to_string()))?;
    let Some(to) = to else {
        return Err(bad("That role is not on the chart in use. Add it under Roles first."));
    };
    if from != to {
        db.execute("UPDATE staff_users SET role = ?1 WHERE email = ?2", params![to, email])
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "Could not save the role.".to_string()))?;
    }
    Ok((name, from, to))
}

/// PATCH /api/staff/role: an administrator changes one person's role.
pub(super) async fn change(State(state): State<DeskState>, headers: HeaderMap, Json(req): Json<ChangeRole>) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    if !WorkflowAccess::load(&db, &c).admin {
        return Err(json_error(StatusCode::FORBIDDEN, "Only administrators can change someone's role."));
    }
    let (name, from, to) = move_person(&db, &req.email, &req.role).map_err(|(code, m)| json_error(code, m))?;
    if from != to {
        log_activity(&db, &c.email, &c.display_name, &c.role, "STAFF_ROLE_CHANGED", None, None,
            &format!("{name} ({}): {from} to {to}", req.email.trim()));
    }
    Ok(Json(json!({ "email": req.email.trim(), "role": to, "from": from, "abilities": abilities_for(&db, &to) })).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_save_is_described_role_by_role() {
        let before = vec![
            ("Admin".to_string(), String::new(), String::new(), vec!["qa".to_string()]),
            ("Reviewer".to_string(), "Admin".to_string(), String::new(), vec!["qa".to_string(), "execution".to_string()]),
            ("Old".to_string(), "Admin".to_string(), String::new(), vec![]),
        ];
        let role = |n: &str, p: &str, a: &[&str]| Role { name: n.into(), reports_to: p.into(), description: String::new(), abilities: Some(a.iter().map(|x| x.to_string()).collect()) };
        let after = vec![role("Admin", "", &["qa"]), role("Reviewer", "Admin", &["execution", "cpuboss"]), role("New", "Admin", &[])];
        let lines = describe_role_changes(&before, &after);
        assert_eq!(lines.len(), 3, "{lines:?}");
        assert!(lines.iter().any(|l| l.starts_with("Role \"Reviewer\"") && l.contains("can now: Verify processing tickets") && l.contains("can no longer: Do QA checks")), "{lines:?}");
        assert!(lines.iter().any(|l| l.starts_with("Role \"New\" added")), "{lines:?}");
        assert!(lines.iter().any(|l| l == "Role \"Old\" removed"), "{lines:?}");
        // Nothing changed means nothing logged.
        assert!(describe_role_changes(&before[..2], &after[..1]).iter().all(|l| l.contains("removed")));
    }

    fn input(name: &str, parent: &str) -> RoleInput {
        RoleInput { name: name.into(), reports_to: parent.into(), description: String::new(), abilities: None }
    }

    #[test]
    fn the_starting_chart_is_a_valid_tree_with_one_top() {
        let list = BUILT_IN.iter().map(|(n, p, d)| RoleInput { name: (*n).into(), reports_to: (*p).into(), description: (*d).into(), abilities: None }).collect();
        let roles = validate(list).expect("built-in chart is valid");
        assert_eq!(roles.iter().filter(|r| r.reports_to.is_empty()).count(), 1);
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
    fn occupied_roles_cannot_be_removed_but_any_empty_role_can() {
        let keep = validate(vec![input("Operations Manager", "")]).unwrap();
        let existing = vec![("Operations Manager".to_string(), 1), ("Intern".to_string(), 0), ("Paralegal".to_string(), 2), ("QA Specialist".to_string(), 0)];
        assert!(check_removals(&existing[..2], &keep).is_ok(), "an empty custom role can go");
        assert!(check_removals(&existing[2..3], &keep).unwrap_err().contains("2 people are"));
        assert!(check_removals(&existing[3..], &keep).is_ok(), "a built-in title is free once nobody holds it");
    }

    #[test]
    fn a_person_can_be_moved_only_to_a_role_on_the_chart_and_their_abilities_follow() {
        let db = desk_db();
        db.execute("INSERT INTO staff_users(email,display_name,role) VALUES('ann@example.test','Ann','Accounting'),('demo@tracer.test','Demo','Paralegal')", []).unwrap();
        assert_eq!(abilities_for(&db, "Accounting"), vec!["invoices"]);
        let (name, from, to) = move_person(&db, " ann@example.test ", "project manager").unwrap();
        assert_eq!((name.as_str(), from.as_str(), to.as_str()), ("Ann", "Accounting", "Project Manager"), "the chart's spelling is used");
        let stored: String = db.query_row("SELECT role FROM staff_users WHERE email='ann@example.test'", [], |r| r.get(0)).unwrap();
        assert_eq!(stored, "Project Manager");
        assert_eq!(abilities_for(&db, &stored), vec!["time_review"], "what she can do changes with the title");
        // The same role again changes nothing; a role that is not on the chart, or nobody, is refused.
        let same = move_person(&db, "ann@example.test", "Project Manager").unwrap();
        assert_eq!(same.1, same.2);
        assert_eq!(move_person(&db, "ann@example.test", "Chief Wizard").unwrap_err().0, StatusCode::BAD_REQUEST);
        assert_eq!(move_person(&db, "ann@example.test", "  ").unwrap_err().0, StatusCode::BAD_REQUEST);
        assert_eq!(move_person(&db, "nobody@example.test", "Accounting").unwrap_err().0, StatusCode::NOT_FOUND);
        let demo = &shared_models::demo_personas()[0].email;
        assert_eq!(move_person(&db, demo, "Accounting").unwrap_err().0, StatusCode::BAD_REQUEST, "built-in demo accounts are not changed");
        let unchanged: String = db.query_row("SELECT role FROM staff_users WHERE email='ann@example.test'", [], |r| r.get(0)).unwrap();
        assert_eq!(unchanged, "Project Manager", "refused changes leave the title alone");
    }

    fn desk_db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE staff_users (email TEXT PRIMARY KEY, display_name TEXT NOT NULL, role TEXT NOT NULL);").unwrap();
        init(&db).unwrap();
        db
    }

    /// What each title could do before abilities existed (the old `WorkflowAccess::allows` and time checks).
    fn old_rules(title: &str, key: &str) -> bool {
        let t = title.trim().to_ascii_lowercase();
        match key {
            "cpuboss" => matches!(t.as_str(), "cpu ticket maker" | "cpu supervisor"),
            "execution" => matches!(t.as_str(), "ediscovery specialist" | "ediscovery specialist #1" | "discovery production lead"),
            "qa" => matches!(t.as_str(), "qa specialist" | "ediscovery specialist #2 (qa)"),
            "coord" => matches!(t.as_str(), "project coordinator" | "operations manager"),
            "approve" => matches!(t.as_str(), "qa specialist" | "ediscovery specialist #2 (qa)" | "lead counsel"),
            "time_review" => t == "project manager",
            "invoices" => t == "accounting",
            _ => false,
        }
    }

    #[test]
    fn existing_titles_keep_exactly_the_access_they_had() {
        let db = desk_db();
        let titles = ["Administrator", "Operations Manager", "Lead Counsel", "Project Coordinator", "Project Manager", "Accounting", "CPU Supervisor",
            "CPU Ticket Maker", "Discovery Production Lead", "eDiscovery Specialist", "QA Specialist", "eDiscovery Specialist #1",
            "eDiscovery Specialist #2 (QA)", "  qa SPECIALIST ", "Paralegal", ""];
        for title in titles {
            let got = abilities_for(&db, title);
            for (key, _, _) in ABILITIES {
                assert_eq!(got.iter().any(|a| a == key), old_rules(title, key), "{title:?} / {key}");
            }
        }
    }

    #[test]
    fn a_database_from_before_abilities_is_filled_in_on_start() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE staff_roles (name TEXT PRIMARY KEY COLLATE NOCASE, reports_to TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL);
             INSERT INTO staff_roles VALUES('Project Manager','','',0),('Paralegal','','',1);",
        ).unwrap();
        init(&db).unwrap();
        assert_eq!(abilities_for(&db, "Project Manager"), vec!["time_review"]);
        assert!(abilities_for(&db, "Paralegal").is_empty());
        init(&db).unwrap();
        assert_eq!(abilities_for(&db, "Project Manager"), vec!["time_review"], "starting twice changes nothing");
    }

    #[test]
    fn a_custom_title_can_be_given_any_abilities_and_unknown_ones_are_refused() {
        let db = desk_db();
        let mut input_role = input("Quality Reviewer", "");
        input_role.abilities = Some(vec!["approve".into(), "qa".into(), "qa".into(), "time_review".into()]);
        let roles = validate(vec![input_role]).unwrap();
        assert_eq!(roles[0].abilities, Some(vec!["qa".to_string(), "approve".to_string(), "time_review".to_string()]), "in catalog order, no duplicates");
        db.execute("INSERT INTO staff_roles(name,position,abilities) VALUES('Quality Reviewer',99,?1)", ["qa,approve"]).unwrap();
        assert_eq!(abilities_for(&db, "quality reviewer"), vec!["qa", "approve"]);
        let mut bad = input("X", "");
        bad.abilities = Some(vec!["delete_everything".into()]);
        assert!(validate(vec![bad]).unwrap_err().contains("not something a role can be allowed to do"));
    }

    #[test]
    fn removing_an_ability_from_a_built_in_title_takes_effect() {
        let db = desk_db();
        assert_eq!(abilities_for(&db, "Accounting"), vec!["invoices"]);
        db.execute("UPDATE staff_roles SET abilities='' WHERE name='Accounting'", []).unwrap();
        assert!(abilities_for(&db, "Accounting").is_empty(), "the saved list wins over what the title used to carry");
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
