use super::*;
use axum::{body::Bytes, extract::Query};
use rusqlite::OptionalExtension;
use serde_json::{json, Value};
use std::io::{Cursor, Read};

pub(super) const LIMIT: usize = 25 * 1024 * 1024;
type Res<T> = std::result::Result<T, Response>;
fn bad(s: &str) -> Response {
    json_error(StatusCode::BAD_REQUEST, s)
}
fn denied() -> Response {
    json_error(StatusCode::FORBIDDEN, "File access denied.")
}
fn fail(e: rusqlite::Error) -> Response {
    if matches!(e,rusqlite::Error::SqliteFailure(ref err,_) if err.extended_code.get()==2067) {
        return json_error(StatusCode::CONFLICT, "That name is already in use.");
    }
    tracing::error!("Files: {e}");
    json_error(StatusCode::INTERNAL_SERVER_ERROR, "Unable to access files.")
}
fn reply(v: Value) -> Response {
    ([(header::CACHE_CONTROL, "private, no-store")], Json(v)).into_response()
}
#[derive(Serialize, Deserialize, Clone, Copy)]
struct Rights {
    view: bool,
    upload: bool,
    reorganize: bool,
    delete: bool,
}
fn admin(db: &Connection, c: &Claims) -> bool {
    has_current_scope(db, c, Scope::AdminAll)
}
fn staff(db: &Connection, c: &Claims) -> Res<()> {
    if !has_current_scope(db, c, Scope::TicketsRead) {
        return Err(denied());
    }
    Ok(())
}
fn valid_space(db: &Connection, key: &str) -> Res<()> {
    let found = if let Some(code) = key.strip_prefix("m:") {
        db.query_row(
            "SELECT EXISTS(SELECT 1 FROM matters WHERE matter_code=?1)",
            [code],
            |r| r.get(0),
        )
        .map_err(fail)?
    } else if let Some(id) = key.strip_prefix("s:") {
        db.query_row("SELECT EXISTS(SELECT 1 FROM desk_files WHERE space='shared' AND 's:'||id=?1 AND removed_at IS NULL)",[format!("s:{id}")],|r|r.get(0)).map_err(fail)?
    } else {
        key == "shared"
    };
    if !found {
        return Err(bad("Unknown folder or matter."));
    }
    Ok(())
}
const NONE: Rights = Rights { view: false, upload: false, reorganize: false, delete: false };
const FULL: Rights = Rights { view: true, upload: true, reorganize: true, delete: true };
// Who may do what when no rule says otherwise.
const DEFAULT: Rights = Rights { view: true, upload: true, reorganize: true, delete: false };
fn parse_rights(raw: &str) -> Rights {
    serde_json::from_str(raw).unwrap_or(NONE)
}
/// What one person may do in one location, and the rule that decided it.
/// The nearest location with a rule wins (the folder itself, then Shared folders, then All locations).
/// Inside that location: a rule for the person beats group rules, group rules beat the Everyone rule,
/// several group rules add up, and a group set to No access always wins over the other groups.
fn effective(db: &Connection, email: &str, key: &str) -> Res<(Rights, Value)> {
    let mut tiers = vec![key.to_string()];
    if key.starts_with("s:") {
        tiers.push("shared".into());
    }
    tiers.push("*".into());
    let mut q = db
        .prepare(
            "SELECT g.kind,g.subject,g.rights,COALESCE(n.name,'') FROM desk_access_grants g \
             LEFT JOIN desk_access_groups n ON g.kind='group' AND n.id=CAST(g.subject AS INTEGER) \
             WHERE g.space=?1 AND (g.kind='everyone' OR (g.kind='user' AND g.subject=?2) OR \
             (g.kind='group' AND g.subject IN (SELECT CAST(group_id AS TEXT) FROM desk_access_members WHERE email=?2)))",
        )
        .map_err(fail)?;
    for space in tiers {
        let rows: Vec<(String, String, Rights, String)> = q
            .query_map(params![space, email], |r| {
                Ok((r.get(0)?, r.get(1)?, parse_rights(&r.get::<_, String>(2)?), r.get(3)?))
            })
            .map_err(fail)?
            .collect::<std::result::Result<_, _>>()
            .map_err(fail)?;
        if rows.is_empty() {
            continue;
        }
        let why = |kind: &str, label: &str| json!({"space":space,"kind":kind,"label":label});
        if let Some((_, subject, rights, _)) = rows.iter().find(|r| r.0 == "user") {
            return Ok((*rights, why("user", subject)));
        }
        let groups: Vec<_> = rows.iter().filter(|r| r.0 == "group").collect();
        if !groups.is_empty() {
            if let Some(deny) = groups.iter().find(|g| !g.2.view) {
                return Ok((NONE, why("group", &deny.3)));
            }
            let mut sum = NONE;
            for g in &groups {
                sum.view |= g.2.view;
                sum.upload |= g.2.upload;
                sum.reorganize |= g.2.reorganize;
                sum.delete |= g.2.delete;
            }
            let names: Vec<&str> = groups.iter().map(|g| g.3.as_str()).collect();
            return Ok((sum, why("group", &names.join(", "))));
        }
        if let Some((_, _, rights, _)) = rows.iter().find(|r| r.0 == "everyone") {
            return Ok((*rights, why("everyone", "Everyone")));
        }
    }
    Ok((DEFAULT, json!({"space":"","kind":"default","label":"Default"})))
}
fn access(db: &Connection, c: &Claims, key: &str) -> Res<Rights> {
    staff(db, c)?;
    valid_space(db, key)?;
    if admin(db, c) {
        return Ok(FULL);
    }
    let (mut rights, _) = effective(db, &c.email, key)?;
    if !rights.view {
        return Ok(NONE);
    }
    if !has_current_scope(db, c, Scope::TicketsWrite) {
        rights.upload = false;
        rights.reorganize = false;
        rights.delete = false;
    }
    Ok(rights)
}
fn roots(db: &Connection, c: &Claims) -> Res<Vec<Value>> {
    let mut q=db.prepare("SELECT 's:'||id,name,'' FROM desk_files WHERE space='shared' AND removed_at IS NULL UNION ALL SELECT 'm:'||matter_code,name,client FROM matters ORDER BY 2").map_err(fail)?;
    let mut out = vec![];
    for row in q
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })
        .map_err(fail)?
    {
        let (key, name, client) = row.map_err(fail)?;
        let rights = access(db, c, &key)?;
        if rights.view {
            // How many files sit anywhere inside this folder, so the list can show it without opening it.
            let files: i64 = db
                .query_row("SELECT COUNT(*) FROM desk_files WHERE space=?1 AND folder=0 AND removed_at IS NULL", [&key], |r| r.get(0))
                .unwrap_or(0);
            out.push(json!({"key":key,"name":name,"client":client,"files":files,"rights":rights}));
        }
    }
    Ok(out)
}
#[derive(Deserialize)]
pub(super) struct Filter {
    space: Option<String>,
    word: Option<bool>,
}
pub(super) async fn list(
    State(state): State<DeskState>,
    headers: HeaderMap,
    Query(f): Query<Filter>,
) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    staff(&db, &c)?;
    let Some(key) = f.space else {
        return Ok(reply(
            json!({"roots":roots(&db,&c)?,"shared":access(&db,&c,"shared")?}),
        ));
    };
    if key == "shared" || !access(&db, &c, &key)?.view {
        return Err(denied());
    }
    let mut q=db.prepare("SELECT id,parent,name,folder,bytes,author,created_at FROM desk_files WHERE space=?1 AND removed_at IS NULL ORDER BY folder DESC,name").map_err(fail)?;
    let rows=q.query_map([key],|r|Ok(json!({"id":r.get::<_,i64>(0)?,"parent":r.get::<_,i64>(1)?,"name":r.get::<_,String>(2)?,"folder":r.get::<_,bool>(3)?,"bytes":r.get::<_,i64>(4)?,"author":r.get::<_,String>(5)?,"created":r.get::<_,String>(6)?}))).map_err(fail)?.collect::<rusqlite::Result<Vec<_>>>().map_err(fail)?;
    Ok(reply(json!(rows)))
}
fn all_roots(db: &Connection) -> Res<Vec<Value>> {
    let mut q = db
        .prepare("SELECT 's:'||id,name,'' FROM desk_files WHERE space='shared' AND parent=0 AND folder=1 AND removed_at IS NULL UNION ALL SELECT 'm:'||matter_code,name,client FROM matters ORDER BY 2")
        .map_err(fail)?;
    let rows = q
        .query_map([], |r| Ok(json!({"key":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"client":r.get::<_,String>(2)?})))
        .map_err(fail)?
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(fail)?;
    Ok(rows)
}
fn groups_json(db: &Connection) -> Res<Vec<Value>> {
    let mut q = db
        .prepare("SELECT id,name,description FROM desk_access_groups ORDER BY name COLLATE NOCASE")
        .map_err(fail)?;
    let groups = q
        .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))
        .map_err(fail)?
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(fail)?;
    let mut out = vec![];
    for (id, name, description) in groups {
        let mut m = db
            .prepare("SELECT email FROM desk_access_members WHERE group_id=?1 ORDER BY email")
            .map_err(fail)?;
        let members = m
            .query_map([id], |r| r.get::<_, String>(0))
            .map_err(fail)?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(fail)?;
        out.push(json!({"id":id,"name":name,"description":description,"members":members}));
    }
    Ok(out)
}
fn note(db: &Connection, actor: &str, text: String) {
    let _ = db.execute(
        "INSERT INTO desk_access_log(at,actor,summary) VALUES(?1,?2,?3)",
        params![Utc::now().to_rfc3339(), actor, text],
    );
    let _ = db.execute("DELETE FROM desk_access_log WHERE id <= (SELECT MAX(id) FROM desk_access_log) - 200", []);
}
fn space_name(db: &Connection, key: &str) -> String {
    match key {
        "*" => "All locations".into(),
        "shared" => "Shared folders".into(),
        _ => all_roots(db)
            .ok()
            .and_then(|v| v.into_iter().find(|r| r["key"] == key))
            .and_then(|r| r["name"].as_str().map(String::from))
            .unwrap_or_else(|| key.into()),
    }
}
pub(super) async fn rules(State(state): State<DeskState>, headers: HeaderMap) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    if !admin(&db, &c) {
        return Err(denied());
    }
    let mut q = db
        .prepare("SELECT g.space,g.kind,g.subject,g.rights,COALESCE(n.name,'') FROM desk_access_grants g LEFT JOIN desk_access_groups n ON g.kind='group' AND n.id=CAST(g.subject AS INTEGER)")
        .map_err(fail)?;
    let grants = q
        .query_map([], |r| {
            Ok(json!({"space":r.get::<_,String>(0)?,"kind":r.get::<_,String>(1)?,"subject":r.get::<_,String>(2)?,
                "rights":parse_rights(&r.get::<_,String>(3)?),"label":r.get::<_,String>(4)?}))
        })
        .map_err(fail)?
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(fail)?;
    let mut l = db
        .prepare("SELECT at,actor,summary FROM desk_access_log ORDER BY id DESC LIMIT 30")
        .map_err(fail)?;
    let log = l
        .query_map([], |r| Ok(json!({"at":r.get::<_,String>(0)?,"actor":r.get::<_,String>(1)?,"summary":r.get::<_,String>(2)?})))
        .map_err(fail)?
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(fail)?;
    Ok(reply(json!({"roots":all_roots(&db)?,"grants":grants,"groups":groups_json(&db)?,"log":log})))
}
#[derive(Deserialize)]
pub(super) struct Grant {
    space: String,
    kind: String,
    #[serde(default)]
    subject: String,
    rights: Option<Rights>,
}
pub(super) async fn configure(
    State(state): State<DeskState>,
    headers: HeaderMap,
    Json(r): Json<Grant>,
) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    if !admin(&db, &c) {
        return Err(denied());
    }
    if r.space != "*" {
        valid_space(&db, &r.space)?;
    }
    let who = match r.kind.as_str() {
        "everyone" if r.subject.is_empty() => "everyone".to_string(),
        "user" => {
            if staff_scopes(&db, &r.subject).map_err(|_| denied())?.is_none() {
                return Err(bad("Unknown employee."));
            }
            r.subject.clone()
        }
        "group" => db
            .query_row("SELECT name FROM desk_access_groups WHERE id=?1", [r.subject.parse::<i64>().unwrap_or(-1)], |x| x.get::<_, String>(0))
            .optional()
            .map_err(fail)?
            .ok_or_else(|| bad("Unknown group."))?,
        _ => return Err(bad("Choose Everyone, a group or a person.")),
    };
    let place = space_name(&db, &r.space);
    if let Some(rights) = r.rights {
        let rights = if rights.view { rights } else { NONE };
        db.execute(
            "INSERT OR REPLACE INTO desk_access_grants(space,kind,subject,rights) VALUES(?1,?2,?3,?4)",
            params![r.space, r.kind, r.subject, json!(rights).to_string()],
        )
        .map_err(fail)?;
        let level = if !rights.view { "no access".to_string() } else {
            let mut parts = vec!["view"];
            if rights.upload { parts.push("upload"); }
            if rights.reorganize { parts.push("move"); }
            if rights.delete { parts.push("delete"); }
            parts.join(", ")
        };
        note(&db, &c.email, format!("{who} on {place}: {level}"));
    } else {
        db.execute(
            "DELETE FROM desk_access_grants WHERE space=?1 AND kind=?2 AND subject=?3",
            params![r.space, r.kind, r.subject],
        )
        .map_err(fail)?;
        note(&db, &c.email, format!("Removed the rule for {who} on {place}"));
    }
    Ok(reply(json!({"saved":true})))
}
#[derive(Deserialize)]
pub(super) struct GroupBody {
    name: Option<String>,
    description: Option<String>,
    members: Option<Vec<String>>,
}
fn group_fields(db: &Connection, b: &GroupBody) -> Res<(Option<String>, Option<String>, Option<Vec<String>>)> {
    let name = b.name.as_ref().map(|n| n.trim().to_string());
    if name.as_ref().is_some_and(|n| n.is_empty() || n.chars().count() > 60) {
        return Err(bad("Give the group a name of up to 60 characters."));
    }
    let description = b.description.as_ref().map(|d| d.trim().to_string());
    if description.as_ref().is_some_and(|d| d.chars().count() > 200) {
        return Err(bad("Keep the description under 200 characters."));
    }
    let members = match &b.members {
        None => None,
        Some(list) => {
            if list.len() > 500 {
                return Err(bad("A group can have up to 500 people."));
            }
            let mut seen: Vec<String> = vec![];
            for e in list {
                let e = e.trim().to_lowercase();
                if staff_scopes(db, &e).ok().flatten().is_none() {
                    return Err(bad("Unknown employee."));
                }
                if !seen.contains(&e) {
                    seen.push(e);
                }
            }
            Some(seen)
        }
    };
    Ok((name, description, members))
}
fn set_members(db: &Connection, id: i64, members: &[String]) -> Res<()> {
    db.execute("DELETE FROM desk_access_members WHERE group_id=?1", [id]).map_err(fail)?;
    for m in members {
        db.execute("INSERT INTO desk_access_members(group_id,email) VALUES(?1,?2)", params![id, m]).map_err(fail)?;
    }
    Ok(())
}
pub(super) async fn group_create(State(state): State<DeskState>, headers: HeaderMap, Json(b): Json<GroupBody>) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let mut db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    if !admin(&db, &c) {
        return Err(denied());
    }
    let (name, description, members) = group_fields(&db, &b)?;
    let name = name.ok_or_else(|| bad("Give the group a name."))?;
    let tx = db.transaction().map_err(fail)?;
    tx.execute(
        "INSERT INTO desk_access_groups(name,description) VALUES(?1,?2)",
        params![name, description.unwrap_or_default()],
    )
    .map_err(fail)?;
    let id = tx.last_insert_rowid();
    set_members(&tx, id, &members.unwrap_or_default())?;
    note(&tx, &c.email, format!("Created the group {name}"));
    tx.commit().map_err(fail)?;
    Ok(reply(json!({"id":id})))
}
pub(super) async fn group_update(State(state): State<DeskState>, headers: HeaderMap, AxumPath(id): AxumPath<i64>, Json(b): Json<GroupBody>) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let mut db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    if !admin(&db, &c) {
        return Err(denied());
    }
    let (name, description, members) = group_fields(&db, &b)?;
    let tx = db.transaction().map_err(fail)?;
    let current: String = tx
        .query_row("SELECT name FROM desk_access_groups WHERE id=?1", [id], |r| r.get(0))
        .optional()
        .map_err(fail)?
        .ok_or_else(|| bad("Unknown group."))?;
    if let Some(n) = &name {
        tx.execute("UPDATE desk_access_groups SET name=?2 WHERE id=?1", params![id, n]).map_err(fail)?;
    }
    if let Some(d) = &description {
        tx.execute("UPDATE desk_access_groups SET description=?2 WHERE id=?1", params![id, d]).map_err(fail)?;
    }
    if let Some(m) = &members {
        set_members(&tx, id, m)?;
        note(&tx, &c.email, format!("{} now has {} {}", name.as_deref().unwrap_or(&current), m.len(), if m.len() == 1 { "person" } else { "people" }));
    }
    tx.commit().map_err(fail)?;
    Ok(reply(json!({"saved":true})))
}
pub(super) async fn group_delete(State(state): State<DeskState>, headers: HeaderMap, AxumPath(id): AxumPath<i64>) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let mut db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    if !admin(&db, &c) {
        return Err(denied());
    }
    let tx = db.transaction().map_err(fail)?;
    let name: String = tx
        .query_row("SELECT name FROM desk_access_groups WHERE id=?1", [id], |r| r.get(0))
        .optional()
        .map_err(fail)?
        .ok_or_else(|| bad("Unknown group."))?;
    tx.execute("DELETE FROM desk_access_grants WHERE kind='group' AND subject=?1", [id.to_string()]).map_err(fail)?;
    tx.execute("DELETE FROM desk_access_members WHERE group_id=?1", [id]).map_err(fail)?;
    tx.execute("DELETE FROM desk_access_groups WHERE id=?1", [id]).map_err(fail)?;
    note(&tx, &c.email, format!("Deleted the group {name}"));
    tx.commit().map_err(fail)?;
    Ok(reply(json!({"deleted":true})))
}
#[derive(Deserialize)]
pub(super) struct Who {
    email: String,
}
/// What one person can do in every location, and which rule decided each answer.
pub(super) async fn check(State(state): State<DeskState>, headers: HeaderMap, Query(w): Query<Who>) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    if !admin(&db, &c) {
        return Err(denied());
    }
    let email = w.email.trim().to_lowercase();
    let scopes = staff_scopes(&db, &email).map_err(|_| denied())?.ok_or_else(|| bad("Unknown employee."))?;
    let is_admin = scopes.contains(&Scope::AdminAll);
    let can_see = is_admin || scopes.contains(&Scope::TicketsRead);
    let can_write = is_admin || scopes.contains(&Scope::TicketsWrite);
    let mut rows = vec![];
    for r in all_roots(&db)? {
        let key = r["key"].as_str().unwrap_or_default().to_string();
        let (rights, why) = if !can_see {
            (NONE, json!({"kind":"scope","label":"No Desk access"}))
        } else if is_admin {
            (FULL, json!({"kind":"admin","label":"Administrator"}))
        } else {
            let (mut rights, why) = effective(&db, &email, &key)?;
            if !rights.view {
                rights = NONE;
            } else if !can_write {
                rights.upload = false;
                rights.reorganize = false;
                rights.delete = false;
            }
            (rights, why)
        };
        rows.push(json!({"key":key,"name":r["name"],"client":r["client"],"rights":rights,"why":why}));
    }
    Ok(reply(json!({"email":email,"admin":is_admin,"readOnly":can_see&&!can_write,"rows":rows})))
}
#[derive(Deserialize)]
pub(super) struct Edit {
    space: String,
    #[serde(default)]
    parent: i64,
    #[serde(default)]
    name: String,
    #[serde(default)]
    id: i64,
    #[serde(default)]
    action: String,
}
fn mutate(state: DeskState, headers: HeaderMap, e: Edit, body: Option<Bytes>) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let mut db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let tx = db.transaction().map_err(fail)?;
    let rights = access(&tx, &c, &e.space)?;
    let now = Utc::now().to_rfc3339();
    let root = e.space == "shared";
    let id = if body.is_some() || e.action == "folder" {
        if !rights.upload || root && (body.is_some() || e.parent != 0) {
            return Err(denied());
        }
        let name = e.name.trim();
        if name.is_empty()
            || name.len() > 255
            || matches!(name, "." | "..")
            || name.contains(['/', '\\'])
            || name.chars().any(char::is_control)
        {
            return Err(bad("Enter a valid name."));
        }
        if e.parent != 0 {
            folder_parent(&tx, &e.space, e.parent)?;
        }
        tx.execute("INSERT INTO desk_files(space,parent,name,folder,bytes,author,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7)",params![e.space,e.parent,name,body.is_none(),body.as_ref().map_or(0,|b|b.len() as i64),c.email,now]).map_err(fail)?;
        let id = tx.last_insert_rowid();
        if let Some(data) = body {
            tx.execute(
                "INSERT INTO desk_file_data VALUES(?1,?2)",
                params![id, data.as_ref()],
            )
            .map_err(fail)?;
        }
        id
    } else {
        if root || !rights.view {
            return Err(denied());
        }
        let shared_root = e.id == 0 && e.space.starts_with("s:");
        let (key, id) = if shared_root {
            ("shared", e.space[2..].parse::<i64>().map_err(|_| denied())?)
        } else {
            (e.space.as_str(), e.id)
        };
        let count = match e.action.as_str() {
            "move" if rights.reorganize && !shared_root => {
                let mut p = e.parent;
                while p != 0 {
                    if p == id {
                        return Err(bad("A folder cannot contain itself."));
                    }
                    p = folder_parent(&tx, key, p)?;
                }
                tx.execute("UPDATE desk_files SET parent=?1 WHERE id=?2 AND space=?3 AND removed_at IS NULL",params![e.parent,id,key]).map_err(fail)?
            }
            "delete" if rights.delete => {
                if tx.query_row("SELECT EXISTS(SELECT 1 FROM desk_files WHERE space=?1 AND parent=?2 AND removed_at IS NULL)",params![e.space,e.id],|r|r.get::<_,bool>(0)).map_err(fail)?{return Err(bad("Only empty folders can be deleted."))}
                tx.execute("UPDATE desk_files SET removed_at=?1,removed_by=?2 WHERE id=?3 AND space=?4 AND removed_at IS NULL",params![now,c.email,id,key]).map_err(fail)?
            }
            _ => return Err(denied()),
        };
        if count != 1 {
            return Err(bad("This item is no longer available."));
        }
        id
    };
    tx.commit().map_err(fail)?;
    Ok(reply(json!({"id":id})))
}
fn folder_parent(db: &Connection, key: &str, id: i64) -> Res<i64> {
    db.query_row("SELECT parent FROM desk_files WHERE id=?1 AND space=?2 AND folder=1 AND removed_at IS NULL",params![id,key],|r|r.get(0)).optional().map_err(fail)?.ok_or_else(||bad("Choose a folder in this location."))
}
pub(super) async fn edit(
    State(state): State<DeskState>,
    headers: HeaderMap,
    Json(e): Json<Edit>,
) -> Res<Response> {
    mutate(state, headers, e, None)
}
pub(super) async fn upload(
    State(state): State<DeskState>,
    headers: HeaderMap,
    Query(e): Query<Edit>,
    data: Bytes,
) -> Res<Response> {
    mutate(state, headers, e, Some(data))
}

pub(super) async fn read(
    State(state): State<DeskState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<i64>,
    Query(f): Query<Filter>,
) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let body: Vec<u8> = {
        let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
        let key: String = db
            .query_row(
                "SELECT space FROM desk_files WHERE id=?1 AND folder=0 AND removed_at IS NULL",
                [id],
                |r| r.get(0),
            )
            .optional()
            .map_err(fail)?
            .ok_or_else(denied)?;
        if !access(&db, &c, &key)?.view {
            return Err(denied());
        }
        db.query_row("SELECT body FROM desk_file_data WHERE id=?1", [id], |r| {
            r.get(0)
        })
        .map_err(fail)?
    };
    let body = if f.word == Some(true) {
        tokio::task::spawn_blocking(move || {
            let mut archive = zip::ZipArchive::new(Cursor::new(body)).ok()?;
            let file = archive.by_name("word/document.xml").ok()?;
            let mut xml = Vec::new();
            file.take(8_388_609).read_to_end(&mut xml).ok()?;
            (xml.len() <= 8_388_608).then_some(xml)
        })
        .await
        .ok()
        .flatten()
        .ok_or_else(|| bad("Cannot preview this Word file. Download the original."))?
    } else {
        body
    };
    Ok((
        [
            (header::CONTENT_TYPE, "application/octet-stream"),
            (header::CONTENT_DISPOSITION, "attachment"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (header::CACHE_CONTROL, "private, no-store"),
        ],
        body,
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE desk_access_groups (id INTEGER PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '');
             CREATE TABLE desk_access_members (group_id INTEGER NOT NULL, email TEXT NOT NULL);
             CREATE TABLE desk_access_grants (space TEXT NOT NULL, kind TEXT NOT NULL, subject TEXT NOT NULL, rights TEXT NOT NULL, PRIMARY KEY(space,kind,subject));
             INSERT INTO desk_access_groups(id,name) VALUES (1,'Review team'),(2,'Contractors');
             INSERT INTO desk_access_members VALUES (1,'ana@x.test'),(2,'ana@x.test'),(1,'bo@x.test'),(2,'cy@x.test');",
        )
        .unwrap();
        db
    }
    fn grant(db: &Connection, space: &str, kind: &str, subject: &str, r: &str) {
        db.execute("INSERT INTO desk_access_grants VALUES (?1,?2,?3,?4)", params![space, kind, subject, r]).unwrap();
    }
    const VIEW: &str = r#"{"view":true,"upload":false,"reorganize":false,"delete":false}"#;
    const EDIT: &str = r#"{"view":true,"upload":true,"reorganize":true,"delete":false}"#;
    const ALL: &str = r#"{"view":true,"upload":true,"reorganize":true,"delete":true}"#;
    const NO: &str = r#"{"view":false,"upload":false,"reorganize":false,"delete":false}"#;
    fn rights(db: &Connection, who: &str, key: &str) -> (bool, bool, bool, bool, String) {
        let (r, why) = effective(db, who, key).ok().unwrap();
        (r.view, r.upload, r.reorganize, r.delete, why["kind"].as_str().unwrap().into())
    }

    #[test]
    fn nobody_configured_keeps_the_old_defaults() {
        let db = db();
        assert_eq!(rights(&db, "bo@x.test", "m:1"), (true, true, true, false, "default".into()));
    }
    #[test]
    fn the_nearest_location_decides_and_a_person_beats_groups() {
        let db = db();
        grant(&db, "*", "everyone", "", VIEW);
        grant(&db, "m:1", "group", "1", EDIT);
        grant(&db, "m:1", "user", "bo@x.test", ALL);
        // Matter 1 has its own rules, so the everywhere rule does not apply there.
        assert_eq!(rights(&db, "bo@x.test", "m:1"), (true, true, true, true, "user".into()));
        assert_eq!(rights(&db, "ana@x.test", "m:1").1, true);
        assert_eq!(rights(&db, "cy@x.test", "m:2"), (true, false, false, false, "everyone".into()));
    }
    #[test]
    fn groups_add_up_but_no_access_always_wins() {
        let db = db();
        grant(&db, "*", "group", "1", VIEW);
        grant(&db, "*", "group", "2", EDIT);
        // Bo is only in the first group.
        assert_eq!(rights(&db, "bo@x.test", "m:1").1, false);
        // Cy is only in the second.
        assert_eq!(rights(&db, "cy@x.test", "m:1").1, true);
        // Ana is in both, so she gets what they allow together.
        assert_eq!(rights(&db, "ana@x.test", "m:1").1, true);
        grant(&db, "m:9", "group", "1", EDIT);
        grant(&db, "m:9", "group", "2", NO);
        let (view, _, _, _, kind) = rights(&db, "ana@x.test", "m:9");
        assert!(!view);
        assert_eq!(kind, "group");
        // Bo is not in the blocked group.
        assert!(rights(&db, "bo@x.test", "m:9").0);
    }
    #[test]
    fn shared_subfolders_fall_back_to_shared_before_everywhere() {
        let db = db();
        grant(&db, "*", "everyone", "", EDIT);
        grant(&db, "shared", "everyone", "", NO);
        assert!(!rights(&db, "bo@x.test", "s:4").0);
        assert!(rights(&db, "bo@x.test", "m:4").0);
    }
}
