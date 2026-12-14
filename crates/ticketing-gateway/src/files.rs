use super::*;
use axum::{body::Bytes, extract::Query};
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
fn access(db: &Connection, c: &Claims, key: &str) -> Res<Rights> {
    staff(db, c)?;
    valid_space(db, key)?;
    if admin(db, c) {
        return Ok(Rights {
            view: true,
            upload: true,
            reorganize: true,
            delete: true,
        });
    }
    let fallback = if key.starts_with("s:") { "shared" } else { "*" };
    let raw:Option<String>=db.query_row("SELECT permissions FROM desk_file_rules WHERE space IN (?1,?2,'*') AND email IN (?3,'') ORDER BY (space=?1) DESC,(space=?2) DESC,(email=?3) DESC LIMIT 1",params![key,fallback,c.email],|r|r.get(0)).optional().map_err(fail)?;
    let mut rights = match raw {
        Some(v) => serde_json::from_str(&v).map_err(|_| denied())?,
        None => Rights {
            view: true,
            upload: true,
            reorganize: true,
            delete: false,
        },
    };
    if !rights.view {
        return Ok(Rights {
            view: false,
            upload: false,
            reorganize: false,
            delete: false,
        });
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
pub(super) async fn rules(State(state): State<DeskState>, headers: HeaderMap) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    if !admin(&db, &c) {
        return Err(denied());
    }
    let mut q = db
        .prepare("SELECT space,email,permissions FROM desk_file_rules")
        .map_err(fail)?;
    let rows=q.query_map([],|r|Ok(json!({"space":r.get::<_,String>(0)?,"email":r.get::<_,String>(1)?,"rights":serde_json::from_str::<Value>(&r.get::<_,String>(2)?).unwrap_or(Value::Null)}))).map_err(fail)?.collect::<rusqlite::Result<Vec<_>>>().map_err(fail)?;
    Ok(reply(json!({"roots":roots(&db,&c)?,"rules":rows})))
}
#[derive(Deserialize)]
pub(super) struct Rule {
    space: String,
    email: String,
    rights: Option<Rights>,
}
pub(super) async fn configure(
    State(state): State<DeskState>,
    headers: HeaderMap,
    Json(r): Json<Rule>,
) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    if !admin(&db, &c) {
        return Err(denied());
    }
    if r.space != "*" {
        valid_space(&db, &r.space)?;
    }
    if !r.email.is_empty() && staff_scopes(&db, &r.email).map_err(|_| denied())?.is_none() {
        return Err(bad("Unknown employee."));
    }
    if let Some(rights) = r.rights {
        db.execute(
            "INSERT OR REPLACE INTO desk_file_rules VALUES(?1,?2,?3)",
            params![r.space, r.email, json!(rights).to_string()],
        )
        .map_err(fail)?;
    } else {
        db.execute(
            "DELETE FROM desk_file_rules WHERE space=?1 AND email=?2",
            params![r.space, r.email],
        )
        .map_err(fail)?;
    }
    Ok(reply(json!({"saved":true})))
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
