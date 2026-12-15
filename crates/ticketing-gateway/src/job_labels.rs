//! Job tags: free labels that anyone running the queue can add to a job, separate from its Priority.
//!
//! Priority is a fixed ladder (see `job_tags`). Tags start out empty and are whatever the team
//! wants, such as "Needs partner review" or "Waiting on client". Administrators and roles that can
//! coordinate jobs keep the list; renaming a tag updates every job that
//! carries it, and a tag that open jobs still carry cannot be removed.
use super::*;
use serde_json::json;

const MAX_TAGS: usize = 40;

pub(super) fn init(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS job_labels (
            name TEXT PRIMARY KEY COLLATE NOCASE, color TEXT NOT NULL, position INTEGER NOT NULL
        );",
    )
}

/// True when `name` is one of the current tags. A job with no tag stores an empty string.
pub(super) fn exists(db: &Connection, name: &str) -> bool {
    name.is_empty()
        || db
            .query_row("SELECT EXISTS(SELECT 1 FROM job_labels WHERE name=?1)", [name], |r| r.get(0))
            .unwrap_or(false)
}

/// A job can carry several tags. They are stored in the one `tag` column, one per line. A tag name
/// is always a single line (names are whitespace-normalised on save), so a line break is a safe separator.
/// Returns the cleaned, de-duplicated list joined by line breaks, or the first name that is not a tag.
pub(super) fn clean_tags(db: &Connection, raw: &str) -> std::result::Result<String, String> {
    let mut out: Vec<String> = Vec::new();
    for piece in raw.split('\n') {
        let name = piece.split_whitespace().collect::<Vec<_>>().join(" ");
        if name.is_empty() || out.contains(&name) {
            continue;
        }
        if !exists(db, &name) {
            return Err(name);
        }
        out.push(name);
    }
    Ok(out.join("\n"))
}

/// SQL test for "this job's tag column holds the tag `name`" (a whole line, not a part of one).
const HAS_TAG: &str = "instr(char(10)||t.tag||char(10), char(10)||?1||char(10))>0";

/// Rename (`to` is Some) or drop (`to` is None) one tag on every job that carries it.
fn rewrite_tag(tx: &Connection, from: &str, to: Option<&str>, now: &str) -> rusqlite::Result<()> {
    let rows: Vec<(String, String)> = tx
        .prepare("SELECT ticket_id, tag FROM tickets WHERE instr(lower(char(10)||tag||char(10)), lower(char(10)||?1||char(10)))>0")?
        .query_map([from], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    for (id, tag) in rows {
        let mut out: Vec<String> = Vec::new();
        for piece in tag.split('\n') {
            let next = if piece.eq_ignore_ascii_case(from) { to.unwrap_or("") } else { piece };
            if !next.is_empty() && !out.iter().any(|o| o == next) {
                out.push(next.to_string());
            }
        }
        tx.execute("UPDATE tickets SET tag=?1, updated_at=?2 WHERE ticket_id=?3", params![out.join("\n"), now, id])?;
    }
    Ok(())
}

type Res<T> = std::result::Result<T, Response>;
fn fail(e: rusqlite::Error) -> Response {
    tracing::error!("Tags: {e}");
    json_error(StatusCode::INTERNAL_SERVER_ERROR, "Unable to save tags.")
}

fn load(db: &Connection) -> rusqlite::Result<Vec<serde_json::Value>> {
    let mut q = db.prepare(
        "SELECT name,color,
           (SELECT COUNT(*) FROM tickets t WHERE instr(char(10)||t.tag||char(10), char(10)||job_labels.name||char(10))>0 AND t.status!='Closed'),
           (SELECT COUNT(*) FROM tickets t WHERE instr(char(10)||t.tag||char(10), char(10)||job_labels.name||char(10))>0)
         FROM job_labels ORDER BY position",
    )?;
    let rows = q
        .query_map([], |r| {
            Ok(json!({"name": r.get::<_, String>(0)?, "color": r.get::<_, String>(1)?,
                "open_jobs": r.get::<_, i64>(2)?, "jobs": r.get::<_, i64>(3)?}))
        })?
        .collect();
    rows
}

pub(super) async fn list(State(state): State<DeskState>, headers: HeaderMap) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let can_edit = WorkflowAccess::load(&db, &c).allows("coord", false);
    Ok(Json(json!({"tags": load(&db).map_err(fail)?, "palette": job_tags::PALETTE, "can_edit": can_edit})).into_response())
}

#[derive(Deserialize)]
pub(super) struct TagInput {
    name: String,
    color: String,
    /// The tag's name before this edit; absent for a new tag.
    #[serde(default)]
    from: Option<String>,
}
#[derive(Deserialize)]
pub(super) struct SaveTags {
    tags: Vec<TagInput>,
}

fn validate(tags: Vec<TagInput>) -> std::result::Result<Vec<(String, String, Option<String>)>, String> {
    if tags.len() > MAX_TAGS {
        return Err(format!("Use {MAX_TAGS} tags or fewer."));
    }
    let mut out: Vec<(String, String, Option<String>)> = Vec::new();
    for t in tags {
        let name = t.name.split_whitespace().collect::<Vec<_>>().join(" ");
        if name.is_empty() || name.chars().count() > 40 || name.chars().any(char::is_control) {
            return Err("Each tag needs a name of up to 40 characters.".into());
        }
        if out.iter().any(|(n, _, _)| n.eq_ignore_ascii_case(&name)) {
            return Err(format!("\"{name}\" is listed twice."));
        }
        let color = t.color.to_ascii_lowercase();
        if !job_tags::valid_color(&color) {
            return Err(format!("Choose a colour for \"{name}\": one of the offered ones, or a six-digit #rrggbb colour."));
        }
        out.push((name, color, t.from.map(|f| f.trim().to_owned()).filter(|f| !f.is_empty())));
    }
    Ok(out)
}

pub(super) async fn save(State(state): State<DeskState>, headers: HeaderMap, Json(req): Json<SaveTags>) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    if !WorkflowAccess::load(&db, &c).allows("coord", false) {
        return Err(json_error(StatusCode::FORBIDDEN, "Only administrators and roles that can coordinate jobs can change tags."));
    }
    let tags = validate(req.tags).map_err(|m| json_error(StatusCode::BAD_REQUEST, m))?;
    let tx = db.unchecked_transaction().map_err(fail)?;
    let existing: Vec<String> = tx
        .prepare("SELECT name FROM job_labels")
        .and_then(|mut q| q.query_map([], |r| r.get(0))?.collect())
        .map_err(fail)?;
    let kept = |old: &str| tags.iter().any(|(n, _, f)| f.as_deref().unwrap_or(n).eq_ignore_ascii_case(old));
    for old in existing.iter().filter(|o| !kept(o)) {
        let open: i64 = tx
            .query_row(&format!("SELECT COUNT(*) FROM tickets t WHERE {HAS_TAG} AND t.status!='Closed'"), [old], |r| r.get(0))
            .map_err(fail)?;
        if open > 0 {
            return Err(json_error(
                StatusCode::CONFLICT,
                format!("\"{old}\" is on {open} open job{}. Change those jobs first, or rename the tag instead.", if open == 1 { "" } else { "s" }),
            ));
        }
    }
    let now = Utc::now().to_rfc3339();
    for (name, _, from) in &tags {
        if let Some(from) = from.as_deref().filter(|f| existing.iter().any(|e| e.eq_ignore_ascii_case(f)) && *f != name) {
            rewrite_tag(&tx, from, Some(name), &now).map_err(fail)?;
        }
    }
    // Closed jobs lose a tag that no longer exists.
    for old in existing.iter().filter(|o| !kept(o)) {
        rewrite_tag(&tx, old, None, &now).map_err(fail)?;
    }
    tx.execute("DELETE FROM job_labels", []).map_err(fail)?;
    for (i, (name, color, _)) in tags.iter().enumerate() {
        tx.execute("INSERT INTO job_labels(name,color,position) VALUES(?1,?2,?3)", params![name, color, i as i64]).map_err(fail)?;
    }
    tx.commit().map_err(fail)?;
    state.changes.send_modify(|v| *v += 1);
    let can_edit = true;
    Ok(Json(json!({"tags": load(&db).map_err(fail)?, "palette": job_tags::PALETTE, "can_edit": can_edit})).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tag(name: &str, color: &str, from: Option<&str>) -> TagInput {
        TagInput { name: name.into(), color: color.into(), from: from.map(Into::into) }
    }

    #[test]
    fn starts_empty_and_an_untagged_job_is_always_valid() {
        let db = Connection::open_in_memory().unwrap();
        init(&db).unwrap();
        let n: i64 = db.query_row("SELECT COUNT(*) FROM job_labels", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 0);
        assert!(exists(&db, ""));
        assert!(!exists(&db, "Waiting on client"));
        db.execute("INSERT INTO job_labels VALUES('Waiting on client','#64748b',0)", []).unwrap();
        assert!(exists(&db, "waiting on CLIENT"));
    }

    #[test]
    fn validation_cleans_names_and_rejects_bad_lists() {
        assert!(validate(vec![]).unwrap().is_empty(), "no tags at all is fine");
        let ok = validate(vec![tag("  Partner   review ", "#B91C1C", Some("Review"))]).unwrap();
        assert_eq!(ok, vec![("Partner review".into(), "#b91c1c".into(), Some("Review".into()))]);
        assert!(validate(vec![tag("A", "#123456", None)]).is_ok(), "any six-digit colour can be picked");
        for bad in ["red", "#12345", "#1234567", "#12345g", "#fff", "url(x)", "", "#12345;", "123456"] {
            assert!(validate(vec![tag("A", bad, None)]).is_err(), "{bad} is not an accepted colour");
        }
        assert!(validate(vec![tag("Same", "#64748b", None), tag("same", "#1e40af", None)]).is_err());
        assert!(validate(vec![tag("", "#64748b", None)]).is_err());
        assert!(validate((0..41).map(|i| tag(&format!("t{i}"), "#64748b", None)).collect()).is_err());
    }

    #[test]
    fn a_job_can_carry_several_tags_and_renames_follow_them() {
        let db = Connection::open_in_memory().unwrap();
        init(&db).unwrap();
        for (i, n) in ["Rush client", "VIP", "Waiting"].iter().enumerate() {
            db.execute("INSERT INTO job_labels VALUES(?1,'#64748b',?2)", params![n, i as i64]).unwrap();
        }
        // Several tags are cleaned, de-duplicated and kept in order, one per line.
        assert_eq!(clean_tags(&db, " VIP \nWaiting\n\nVIP").unwrap(), "VIP\nWaiting");
        assert_eq!(clean_tags(&db, "").unwrap(), "");
        assert_eq!(clean_tags(&db, "VIP\nNot a tag").unwrap_err(), "Not a tag");

        db.execute_batch("CREATE TABLE tickets(ticket_id TEXT, tag TEXT, status TEXT, updated_at TEXT);
            INSERT INTO tickets VALUES('A','VIP\nWaiting','Open',''),('B','VIP','Open',''),('C','Waiting','Open',''),('D','Rush client','Open','');").unwrap();
        // A tag matches only as a whole line, never inside another tag's name.
        let n: i64 = db
            .query_row(&format!("SELECT COUNT(*) FROM tickets t WHERE {HAS_TAG}"), ["VIP"], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 2);
        rewrite_tag(&db, "vip", Some("Very important"), "now").unwrap();
        rewrite_tag(&db, "Waiting", None, "now").unwrap();
        let tags: Vec<String> = db
            .prepare("SELECT tag FROM tickets ORDER BY ticket_id").unwrap()
            .query_map([], |r| r.get(0)).unwrap().collect::<Result<_, _>>().unwrap();
        assert_eq!(tags, vec!["Very important", "Very important", "", "Rush client"]);
    }
}
