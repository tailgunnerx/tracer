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

type Res<T> = std::result::Result<T, Response>;
fn fail(e: rusqlite::Error) -> Response {
    tracing::error!("Tags: {e}");
    json_error(StatusCode::INTERNAL_SERVER_ERROR, "Unable to save tags.")
}

fn load(db: &Connection) -> rusqlite::Result<Vec<serde_json::Value>> {
    let mut q = db.prepare(
        "SELECT name,color,
           (SELECT COUNT(*) FROM tickets t WHERE t.tag=job_labels.name AND t.status!='Closed'),
           (SELECT COUNT(*) FROM tickets t WHERE t.tag=job_labels.name)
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
            .query_row("SELECT COUNT(*) FROM tickets WHERE tag=?1 AND status!='Closed'", [old], |r| r.get(0))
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
            tx.execute("UPDATE tickets SET tag=?1, updated_at=?2 WHERE tag=?3 COLLATE NOCASE", params![name, now, from]).map_err(fail)?;
        }
    }
    // Closed jobs lose a tag that no longer exists.
    for old in existing.iter().filter(|o| !kept(o)) {
        tx.execute("UPDATE tickets SET tag='' WHERE tag=?1 COLLATE NOCASE", [old]).map_err(fail)?;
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
}
