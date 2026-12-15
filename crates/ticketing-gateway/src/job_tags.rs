//! Job tags: the labels shown in a job's Priority field ("Standard", "Rush / Same-Day", ...).
//!
//! Administrators manage the list from Desk Settings: add, rename, recolour,
//! reorder and remove. Renaming a tag updates every job and workflow template
//! that uses it. A tag that open jobs still use cannot be removed.
use super::*;
use serde_json::json;

const DEFAULTS: [(&str, &str); 2] = [("Standard", "#64748b"), ("Rush / Same-Day", "#c2410c")];
/// Colours offered in Settings. Each passes contrast as white-on-colour text is not used:
/// badges draw the colour as text on a light tint of itself.
pub(super) const PALETTE: [&str; 10] = [
    "#64748b", "#1e40af", "#0e7490", "#047857", "#4d7c0f", "#a16207", "#c2410c", "#b91c1c", "#be185d", "#6d28d9",
];
const MAX_TAGS: usize = 20;

/// A colour is one of the offered ones, or any six-digit `#rrggbb` picked in Settings. Only that exact shape
/// is accepted (lower case), because the colour is written into the page's styles.
pub(super) fn valid_color(c: &str) -> bool {
    PALETTE.contains(&c) || (c.len() == 7 && c.starts_with('#') && c[1..].bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

pub(super) fn init(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS job_tags (
            name TEXT PRIMARY KEY COLLATE NOCASE, color TEXT NOT NULL, position INTEGER NOT NULL
        );",
    )?;
    let empty: bool = db.query_row("SELECT NOT EXISTS(SELECT 1 FROM job_tags)", [], |r| r.get(0))?;
    if empty {
        for (i, (name, color)) in DEFAULTS.iter().enumerate() {
            db.execute("INSERT INTO job_tags(name,color,position) VALUES(?1,?2,?3)", params![name, color, i as i64])?;
        }
    }
    Ok(())
}

/// True when `name` is one of the current job tags.
pub(super) fn exists(db: &Connection, name: &str) -> bool {
    db.query_row("SELECT EXISTS(SELECT 1 FROM job_tags WHERE name=?1)", [name], |r| r.get(0))
        .unwrap_or(false)
}

/// The first tag, used when a job is created without one.
pub(super) fn default_tag(db: &Connection) -> String {
    db.query_row("SELECT name FROM job_tags ORDER BY position LIMIT 1", [], |r| r.get(0))
        .unwrap_or_else(|_| "Standard".into())
}

type Res<T> = std::result::Result<T, Response>;
fn fail(e: rusqlite::Error) -> Response {
    tracing::error!("Job tags: {e}");
    json_error(StatusCode::INTERNAL_SERVER_ERROR, "Unable to save job tags.")
}

fn load(db: &Connection) -> rusqlite::Result<Vec<serde_json::Value>> {
    let mut q = db.prepare(
        "SELECT name,color,
           (SELECT COUNT(*) FROM tickets t WHERE t.priority=job_tags.name AND t.status!='Closed')
         FROM job_tags ORDER BY position",
    )?;
    let rows = q
        .query_map([], |r| {
            Ok(json!({"name": r.get::<_, String>(0)?, "color": r.get::<_, String>(1)?, "open_jobs": r.get::<_, i64>(2)?}))
        })?
        .collect();
    rows
}

pub(super) async fn list(State(state): State<DeskState>, headers: HeaderMap) -> Res<Response> {
    let _ = extract_desk_claims(&headers, &state)?;
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    Ok(Json(json!({"tags": load(&db).map_err(fail)?, "palette": PALETTE})).into_response())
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

/// Checks a proposed list; returns cleaned (name, color, from) entries.
fn validate(tags: Vec<TagInput>) -> std::result::Result<Vec<(String, String, Option<String>)>, String> {
    if tags.is_empty() {
        return Err("Keep at least one job tag.".into());
    }
    if tags.len() > MAX_TAGS {
        return Err(format!("Use {MAX_TAGS} job tags or fewer."));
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
        if !valid_color(&color) {
            return Err(format!("Choose a colour for \"{name}\": one of the offered ones, or a six-digit #rrggbb colour."));
        }
        out.push((name, color, t.from.map(|f| f.trim().to_owned()).filter(|f| !f.is_empty())));
    }
    Ok(out)
}

pub(super) async fn save(
    State(state): State<DeskState>,
    headers: HeaderMap,
    Json(req): Json<SaveTags>,
) -> Res<Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    if !has_current_scope(&db, &c, Scope::AdminAll) {
        return Err(json_error(StatusCode::FORBIDDEN, "Only administrators can change job tags."));
    }
    let tags = validate(req.tags).map_err(|m| json_error(StatusCode::BAD_REQUEST, m))?;
    let tx = db.unchecked_transaction().map_err(fail)?;
    let existing: Vec<String> = tx
        .prepare("SELECT name FROM job_tags")
        .and_then(|mut q| q.query_map([], |r| r.get(0))?.collect())
        .map_err(fail)?;
    // A tag kept under its old name or renamed counts as kept; anything else is being removed.
    let kept = |old: &str| tags.iter().any(|(n, _, f)| f.as_deref().unwrap_or(n).eq_ignore_ascii_case(old));
    for old in existing.iter().filter(|o| !kept(o)) {
        let open: i64 = tx
            .query_row("SELECT COUNT(*) FROM tickets WHERE priority=?1 AND status!='Closed'", [old], |r| r.get(0))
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
            tx.execute("UPDATE tickets SET priority=?1, updated_at=?2 WHERE priority=?3 COLLATE NOCASE", params![name, now, from]).map_err(fail)?;
            tx.execute("UPDATE workflow_templates SET priority=?1 WHERE priority=?2 COLLATE NOCASE", params![name, from]).map_err(fail)?;
        }
    }
    tx.execute("DELETE FROM job_tags", []).map_err(fail)?;
    for (i, (name, color, _)) in tags.iter().enumerate() {
        tx.execute("INSERT INTO job_tags(name,color,position) VALUES(?1,?2,?3)", params![name, color, i as i64]).map_err(fail)?;
    }
    tx.commit().map_err(fail)?;
    state.changes.send_modify(|v| *v += 1);
    Ok(Json(json!({"tags": load(&db).map_err(fail)?, "palette": PALETTE})).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tag(name: &str, color: &str, from: Option<&str>) -> TagInput {
        TagInput { name: name.into(), color: color.into(), from: from.map(Into::into) }
    }

    #[test]
    fn defaults_are_seeded_once() {
        let db = Connection::open_in_memory().unwrap();
        init(&db).unwrap();
        db.execute("DELETE FROM job_tags WHERE name='Standard'", []).unwrap();
        init(&db).unwrap();
        assert!(!exists(&db, "Standard"), "a removed default must not come back");
        assert!(exists(&db, "rush / same-day"), "names match without regard to case");
        assert_eq!(default_tag(&db), "Rush / Same-Day");
    }

    #[test]
    fn validation_cleans_names_and_rejects_bad_lists() {
        let ok = validate(vec![tag("  Hot   matter ", "#B91C1C", Some("Rush / Same-Day"))]).unwrap();
        assert_eq!(ok, vec![("Hot matter".into(), "#b91c1c".into(), Some("Rush / Same-Day".into()))]);
        assert!(validate(vec![]).is_err());
        assert!(validate(vec![tag("A", "#123456", None)]).is_ok(), "any six-digit colour can be picked");
        for bad in ["red", "#12345", "#1234567", "#12345g", "#fff", "url(x)", "", "#12345;", "123456"] {
            assert!(validate(vec![tag("A", bad, None)]).is_err(), "{bad} is not an accepted colour");
        }
        assert!(validate(vec![tag("Same", "#64748b", None), tag("same", "#1e40af", None)]).is_err());
        assert!(validate(vec![tag(&"x".repeat(41), "#64748b", None)]).is_err());
    }
}
