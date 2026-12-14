use super::*;
use serde_json::json;

pub(super) fn init(db: &Connection) -> Result<()> {
    db.execute_batch("
    CREATE TABLE IF NOT EXISTS desk_notifications (
        id INTEGER PRIMARY KEY, recipient TEXT NOT NULL, ticket_id TEXT NOT NULL,
        kind TEXT NOT NULL, comment_id INTEGER, created TEXT NOT NULL, seen INTEGER NOT NULL DEFAULT 0,
        actor_email TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS desk_notifications_user ON desk_notifications(recipient,seen,id);
    CREATE INDEX IF NOT EXISTS ticket_note_participants ON ticket_comments(ticket_id,author_email);
    CREATE TABLE IF NOT EXISTS job_followers(
        ticket_id TEXT NOT NULL REFERENCES tickets(ticket_id) ON DELETE CASCADE,
        email TEXT NOT NULL, PRIMARY KEY(ticket_id,email)
    );
    ")?;
    // Older databases were created before notifications recorded who made the change.
    let has_actor: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('desk_notifications') WHERE name='actor_email')",
        [],
        |r| r.get(0),
    )?;
    if !has_actor {
        db.execute_batch("ALTER TABLE desk_notifications ADD COLUMN actor_email TEXT NOT NULL DEFAULT '';")?;
    }
    db.execute_batch("
    DROP TRIGGER IF EXISTS notify_reassignment;
    DROP TRIGGER IF EXISTS notify_note;
    DROP TRIGGER IF EXISTS notify_assignment;
    CREATE TRIGGER notify_assignment AFTER INSERT ON tickets
    WHEN NEW.assignee_email<>'' AND NEW.assignee_email<>NEW.requester_email
    BEGIN
        INSERT INTO desk_notifications(recipient,ticket_id,kind,created,actor_email)
        VALUES(NEW.assignee_email,NEW.ticket_id,'assignment',NEW.created_at,NEW.requester_email);
    END;
    CREATE TRIGGER IF NOT EXISTS notify_note AFTER INSERT ON ticket_comments
    WHEN NEW.phase IS NOT NULL
    BEGIN
        INSERT INTO desk_notifications(recipient,ticket_id,kind,comment_id,created,actor_email)
        SELECT email,NEW.ticket_id,
          CASE WHEN email=(SELECT author_email FROM ticket_comments WHERE comment_id=NEW.reply_to)
               THEN 'reply' ELSE 'comment' END,NEW.comment_id,NEW.created_at,NEW.author_email
        FROM (
          SELECT requester_email AS email FROM tickets WHERE ticket_id=NEW.ticket_id
          UNION SELECT email FROM job_followers WHERE ticket_id=NEW.ticket_id
          UNION SELECT assignee_email FROM tickets WHERE ticket_id=NEW.ticket_id
          UNION SELECT author_email FROM ticket_comments WHERE ticket_id=NEW.ticket_id AND phase IS NOT NULL
        ) WHERE email<>NEW.author_email AND email<>'';
    END;")?;
    Ok(())
}
fn failure(_: rusqlite::Error) -> Response {
    json_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Could not load notifications.",
    )
}
#[derive(Deserialize)]
pub(super) struct Watch {
    since: Option<u64>,
}
pub(super) async fn list(
    axum::extract::Query(query): axum::extract::Query<Watch>,
    State(state): State<DeskState>,
    headers: HeaderMap,
) -> Result<Response, Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let mut changes = state.changes.subscribe();
    let initial = *changes.borrow_and_update();
    if query.since == Some(initial) {
        let _ = tokio::time::timeout(std::time::Duration::from_secs(22), changes.changed()).await;
        extract_desk_claims(&headers, &state)?;
    }
    let version = *changes.borrow();
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    if !has_current_scope(&db, &c, Scope::TicketsRead) {
        return Err(json_error(StatusCode::FORBIDDEN, "Desk access required."));
    }
    let mut subscriptions = db
        .prepare("SELECT ticket_id FROM job_followers WHERE email=?1")
        .map_err(failure)?;
    let following = subscriptions
        .query_map([&c.email], |r| r.get::<_, String>(0))
        .map_err(failure)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(failure)?;
    let (count,through):(i64,i64)=db.query_row("SELECT COUNT(*),COALESCE(MAX(id),0) FROM desk_notifications WHERE recipient=?1 AND seen=0",[&c.email],|r|Ok((r.get(0)?,r.get(1)?))).map_err(failure)?;
    let mut stmt=db.prepare("SELECT n.id,n.ticket_id,n.kind,n.comment_id,n.created,n.seen,t.title,c.author_name,c.phase,substr(c.body,1,140),
        COALESCE(NULLIF(c.author_name,''),s.display_name,''),COALESCE(m.name,t.matter_code),t.category
 FROM desk_notifications n JOIN tickets t ON t.ticket_id=n.ticket_id
 LEFT JOIN ticket_comments c ON c.comment_id=n.comment_id
 LEFT JOIN staff_users s ON lower(s.email)=lower(n.actor_email) AND n.actor_email<>''
 LEFT JOIN matters m ON m.matter_code=t.matter_code
 WHERE n.recipient=?1 ORDER BY n.seen,n.id DESC LIMIT 40").map_err(failure)?;
    let rows=stmt.query_map([&c.email],|r|Ok(json!({
    "id":r.get::<_,i64>(0)?, "ticket":r.get::<_,String>(1)?, "kind":r.get::<_,String>(2)?,
    "comment":r.get::<_,Option<i64>>(3)?, "created":r.get::<_,String>(4)?, "seen":r.get::<_,bool>(5)?,
    "title":r.get::<_,String>(6)?, "author":r.get::<_,Option<String>>(7)?,
    "phase":r.get::<_,Option<String>>(8)?, "body":r.get::<_,Option<String>>(9)?,
    "actor":r.get::<_,String>(10)?, "matter":r.get::<_,String>(11)?, "category":r.get::<_,String>(12)?
 }))).map_err(failure)?.collect::<rusqlite::Result<Vec<_>>>().map_err(failure)?;
    Ok((
        [(header::CACHE_CONTROL, "private, no-store")],
        Json(json!({"following":following,"version":version,"count":count,"through":through,"items":rows})),
    )
        .into_response())
}
#[derive(Deserialize)]
pub(super) struct Read {
    id: Option<i64>,
    through: Option<i64>,
}
pub(super) async fn mark(
    State(state): State<DeskState>,
    headers: HeaderMap,
    Json(req): Json<Read>,
) -> Result<Response, Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    if !has_current_scope(&db, &c, Scope::TicketsRead) {
        return Err(json_error(StatusCode::FORBIDDEN, "Desk access required."));
    }
    db.execute(
        "UPDATE desk_notifications SET seen=1 WHERE recipient=?1 AND (id=?2 OR id<=?3)",
        params![c.email, req.id, req.through],
    )
    .map_err(failure)?;
    state.changes.send_modify(|v| *v += 1);
    Ok(Json(json!({"ok":true})).into_response())
}

#[derive(Deserialize)]
pub(super) struct Follow {
    following: bool,
}

pub(super) async fn follow(
    State(state): State<DeskState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<Follow>,
) -> Result<Response, Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    if !has_current_scope(&db, &c, Scope::TicketsRead) {
        return Err(json_error(StatusCode::FORBIDDEN, "Desk access required."));
    }
    if !db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM tickets WHERE ticket_id=?1)",
            [&id],
            |r| r.get::<_, bool>(0),
        )
        .map_err(failure)?
    {
        return Err(json_error(StatusCode::NOT_FOUND, "Job not found."));
    }
    db.execute(
        if req.following {
            "INSERT OR IGNORE INTO job_followers(ticket_id,email) VALUES(?1,?2)"
        } else {
            "DELETE FROM job_followers WHERE ticket_id=?1 AND email=?2"
        },
        params![id, c.email],
    )
    .map_err(failure)?;
    state.changes.send_modify(|v| *v += 1);
    Ok(Json(json!({"following":req.following})).into_response())
}

pub(super) fn changed(db: &Connection, id: &str, actor: &str, now: &str, assigned: Option<&str>) {
    reassigned(db, id, actor, now, assigned, "");
}

/// Notifies followers of a change. When the assignee changed, the new assignee hears
/// "assignment" (it was unassigned) or "reassigned" (it moved from someone else), and the
/// previous assignee hears "unassigned".
pub(super) fn reassigned(db: &Connection, id: &str, actor: &str, now: &str, assigned: Option<&str>, previous: &str) {
    let kind = if previous.is_empty() { "assignment" } else { "reassigned" };
    if let Err(e) = db.execute(
        "INSERT INTO desk_notifications(recipient,ticket_id,kind,created,actor_email)
         SELECT email,?1,CASE WHEN email=?4 THEN ?5 WHEN email=?6 THEN 'unassigned' ELSE 'update' END,?3,?2
         FROM (SELECT email FROM job_followers WHERE ticket_id=?1 UNION SELECT ?4 AS email
               UNION SELECT ?6 AS email WHERE ?4 IS NOT NULL)
         WHERE email<>?2 AND email<>''",
        params![id, actor, now, assigned, kind, previous],
    ) {
        eprintln!("Could not notify job followers: {e}");
    }
}
