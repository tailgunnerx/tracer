//! Simulated file explorer for staff with elevated permissions (administrators and IT).
//!
//! It shows every matter's drops as a Windows-style folder tree (`/<matter>/FROM/<drop>/…` and an
//! empty `/<matter>/TO/`), lets staff move files and folders around, and opens zip files in place:
//! browse them, check them, and "extract" them into a folder of their own.
//!
//! Everything here is a simulation over the real drops. Moves, new folders and extracted
//! folders are rows in the `sim_nodes` table. Files on disk are only ever read: the sealed
//! `00_RAW_IMMUTABLE` copies are never moved, changed or unpacked onto the disk, and a zip entry is read
//! straight out of the archive when someone previews it.

use std::io::{Cursor, Read};

use axum::extract::Query;
use shared_models::Scope;

use super::*;

const MAX_ZIP_ENTRIES: usize = 20_000;
const TEXT_PREVIEW_BYTES: u64 = 256 * 1024;
const IMAGE_MAX_BYTES: u64 = 80 * 1024 * 1024;
const IMAGE_MAX_WIDTH: u32 = 2200;

pub fn init_tables(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS sim_nodes (
            path TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            drop_id TEXT,
            filename TEXT,
            zip_entry TEXT,
            byte_size INTEGER NOT NULL DEFAULT 0,
            modified TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS sim_seeded (drop_id TEXT PRIMARY KEY);
        "#,
    )
}

// ---------------------------------------------------------------------------------------------
// Access
// ---------------------------------------------------------------------------------------------

/// `TRACER_DROP_SIM_EXPLORER=0` turns the explorer off on a server. It is on by default.
fn explorer_off() -> bool {
    std::env::var("TRACER_DROP_SIM_EXPLORER")
        .map(|v| v == "0" || v.eq_ignore_ascii_case("off") || v.eq_ignore_ascii_case("false"))
        .unwrap_or(false)
}

fn gate(headers: &HeaderMap, state: &DropState) -> Result<Claims, Response> {
    let claims = extract_staff_claims(headers, state)?;
    if explorer_off() {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "The simulated explorer is turned off on this server.",
        ));
    }
    if !claims.has_scope(Scope::ItManage) {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "The simulated explorer needs an administrator or IT account.",
        ));
    }
    Ok(claims)
}

pub async fn status(State(state): State<DropState>, headers: HeaderMap) -> Response {
    let claims = match extract_staff_claims(&headers, &state) {
        Ok(c) => c,
        Err(r) => return r,
    };
    Json(serde_json::json!({
        "enabled": !explorer_off(),
        "allowed": claims.has_scope(Scope::ItManage),
    }))
    .into_response()
}

// ---------------------------------------------------------------------------------------------
// Virtual tree
// ---------------------------------------------------------------------------------------------

#[derive(Clone)]
struct Node {
    path: String,
    kind: String,
    drop_id: Option<String>,
    filename: Option<String>,
    zip_entry: Option<String>,
    size: i64,
    modified: String,
}

fn db(state: &DropState) -> std::sync::MutexGuard<'_, Connection> {
    state.db.lock().unwrap_or_else(|e| e.into_inner())
}

fn seg_ok(s: &str) -> bool {
    !s.is_empty()
        && s != "."
        && s != ".."
        && s.len() <= 200
        && !s.contains(['\\', '\0', '/'])
        && s == s.trim()
}

/// Turns `a//b/` into `/a/b`. Rejects `.`/`..` segments and odd characters.
fn norm(p: &str) -> Result<String, &'static str> {
    let segs: Vec<&str> = p.split('/').filter(|s| !s.is_empty()).collect();
    if segs.len() > 40 {
        return Err("That path is too deep.");
    }
    for s in &segs {
        if !seg_ok(s) {
            return Err("That path has a name that isn't allowed.");
        }
    }
    Ok(if segs.is_empty() { "/".into() } else { format!("/{}", segs.join("/")) })
}

fn clean_seg(s: &str) -> String {
    let t: String = s.chars().map(|c| if matches!(c, '/' | '\\' | '\0') { '_' } else { c }).collect();
    let t = t.trim().to_string();
    if t.is_empty() || t == "." || t == ".." { "_".into() } else { t }
}

fn depth(p: &str) -> usize {
    p.split('/').filter(|s| !s.is_empty()).count()
}
fn name_of(p: &str) -> &str {
    p.rsplit('/').next().unwrap_or("")
}
fn parent_of(p: &str) -> String {
    match p.rfind('/') {
        Some(0) | None => "/".into(),
        Some(i) => p[..i].to_string(),
    }
}
fn matter_of(p: &str) -> &str {
    p.split('/').find(|s| !s.is_empty()).unwrap_or("")
}
fn join(dir: &str, name: &str) -> String {
    if dir == "/" { format!("/{name}") } else { format!("{dir}/{name}") }
}
fn is_zip_name(n: &str) -> bool {
    n.to_ascii_lowercase().ends_with(".zip")
}

fn put(
    conn: &Connection,
    path: &str,
    kind: &str,
    drop_id: Option<&str>,
    filename: Option<&str>,
    zip_entry: Option<&str>,
    size: i64,
    modified: &str,
) {
    let _ = conn.execute(
        "INSERT OR IGNORE INTO sim_nodes (path, kind, drop_id, filename, zip_entry, byte_size, modified)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![path, kind, drop_id, filename, zip_entry, size, modified],
    );
}

/// Lays out any drops that are not in the simulation yet: `/<matter>/FROM/<drop>/<file>` and `/<matter>/TO`.
fn seed(conn: &Connection) -> rusqlite::Result<()> {
    let drops: Vec<(String, String, String)> = conn
        .prepare("SELECT drop_id, matter_code, created_at FROM data_drops WHERE drop_id NOT IN (SELECT drop_id FROM sim_seeded)")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<std::result::Result<_, _>>()?;
    for (drop_id, matter, created) in drops {
        let m = format!("/{}", clean_seg(&matter));
        let from = format!("{m}/FROM");
        let d = format!("{from}/{}", clean_seg(&drop_id));
        put(conn, &m, "dir", None, None, None, 0, &created);
        put(conn, &from, "dir", None, None, None, 0, &created);
        put(conn, &format!("{m}/TO"), "dir", None, None, None, 0, &created);
        put(conn, &d, "dir", None, None, None, 0, &created);
        let files: Vec<(String, i64)> = conn
            .prepare("SELECT filename, byte_size FROM drop_files WHERE drop_id = ?1 ORDER BY file_id")?
            .query_map(params![drop_id], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<std::result::Result<_, _>>()?;
        for (fname, size) in files {
            put(conn, &join(&d, &clean_seg(&fname)), "file", Some(&drop_id), Some(&fname), None, size, &created);
        }
        conn.execute("INSERT OR IGNORE INTO sim_seeded (drop_id) VALUES (?1)", params![drop_id])?;
    }
    Ok(())
}

fn node_from_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Node> {
    Ok(Node {
        path: r.get(0)?,
        kind: r.get(1)?,
        drop_id: r.get(2)?,
        filename: r.get(3)?,
        zip_entry: r.get(4)?,
        size: r.get(5)?,
        modified: r.get(6)?,
    })
}
const NODE_COLS: &str = "path, kind, drop_id, filename, zip_entry, byte_size, modified";

fn get_node(conn: &Connection, path: &str) -> Option<Node> {
    conn.query_row(
        &format!("SELECT {NODE_COLS} FROM sim_nodes WHERE path = ?1"),
        params![path],
        node_from_row,
    )
    .optional()
    .unwrap_or(None)
}

/// Everything at or below `path` (the node itself plus its subtree).
fn subtree(conn: &Connection, path: &str) -> Vec<Node> {
    let lo = format!("{path}/");
    let hi = format!("{path}0"); // '0' is the character after '/'
    let mut out = Vec::new();
    if let Some(n) = get_node(conn, path) {
        out.push(n);
    }
    if let Ok(mut stmt) = conn.prepare(&format!(
        "SELECT {NODE_COLS} FROM sim_nodes WHERE path >= ?1 AND path < ?2 ORDER BY path"
    )) {
        if let Ok(rows) = stmt.query_map(params![lo, hi], node_from_row) {
            out.extend(rows.flatten());
        }
    }
    out
}

fn children(conn: &Connection, dir: &str) -> Vec<Node> {
    let prefix = if dir == "/" { "/".to_string() } else { format!("{dir}/") };
    subtree_range(conn, &prefix)
        .into_iter()
        .filter(|n| !n.path[prefix.len()..].contains('/'))
        .collect()
}

fn subtree_range(conn: &Connection, prefix: &str) -> Vec<Node> {
    let hi = format!("{}0", &prefix[..prefix.len() - 1]);
    let mut out = Vec::new();
    if let Ok(mut stmt) = conn.prepare(&format!(
        "SELECT {NODE_COLS} FROM sim_nodes WHERE path >= ?1 AND path < ?2 ORDER BY path"
    )) {
        if let Ok(rows) = stmt.query_map(params![prefix, hi], node_from_row) {
            out.extend(rows.flatten());
        }
    }
    out
}

fn entry_json(n: &Node) -> serde_json::Value {
    let name = name_of(&n.path);
    serde_json::json!({
        "name": name,
        "path": n.path,
        "kind": n.kind,
        "size": n.size,
        "modified": n.modified,
        "is_zip": n.kind == "file" && n.zip_entry.is_none() && is_zip_name(name),
        "inside_zip": n.zip_entry.is_some(),
    })
}

#[derive(Deserialize)]
pub struct PathQ {
    path: Option<String>,
}

pub async fn list(State(state): State<DropState>, headers: HeaderMap, Query(q): Query<PathQ>) -> Response {
    if let Err(r) = gate(&headers, &state) {
        return r;
    }
    let path = match norm(q.path.as_deref().unwrap_or("/")) {
        Ok(p) => p,
        Err(e) => return json_error(StatusCode::BAD_REQUEST, e),
    };
    let conn = db(&state);
    let _ = seed(&conn);
    if path != "/" && !matches!(get_node(&conn, &path), Some(n) if n.kind == "dir") {
        return json_error(StatusCode::NOT_FOUND, "That folder doesn't exist.");
    }
    let mut kids = children(&conn, &path);
    kids.sort_by(|a, b| {
        (a.kind != "dir", name_of(&a.path).to_lowercase()).cmp(&(b.kind != "dir", name_of(&b.path).to_lowercase()))
    });
    Json(serde_json::json!({
        "path": path,
        "parent": if path == "/" { serde_json::Value::Null } else { serde_json::Value::String(parent_of(&path)) },
        "entries": kids.iter().map(entry_json).collect::<Vec<_>>(),
    }))
    .into_response()
}

// ---------------------------------------------------------------------------------------------
// Folders and moves
// ---------------------------------------------------------------------------------------------

#[derive(Deserialize)]
pub struct MkdirReq {
    path: String,
}

pub async fn mkdir(State(state): State<DropState>, headers: HeaderMap, Json(req): Json<MkdirReq>) -> Response {
    if let Err(r) = gate(&headers, &state) {
        return r;
    }
    let path = match norm(&req.path) {
        Ok(p) => p,
        Err(e) => return json_error(StatusCode::BAD_REQUEST, e),
    };
    if depth(&path) < 3 {
        return json_error(StatusCode::BAD_REQUEST, "New folders go inside a FROM or TO folder.");
    }
    let conn = db(&state);
    let _ = seed(&conn);
    if get_node(&conn, &path).is_some() {
        return json_error(StatusCode::CONFLICT, "Something with that name is already there.");
    }
    let parent = parent_of(&path);
    if !matches!(get_node(&conn, &parent), Some(n) if n.kind == "dir") {
        return json_error(StatusCode::NOT_FOUND, "The folder to create it in doesn't exist.");
    }
    put(&conn, &path, "dir", None, None, None, 0, &Utc::now().to_rfc3339());
    Json(serde_json::json!({ "path": path })).into_response()
}

#[derive(Deserialize)]
pub struct MoveReq {
    from: String,
    to: String,
}

pub async fn move_node(State(state): State<DropState>, headers: HeaderMap, Json(req): Json<MoveReq>) -> Response {
    if let Err(r) = gate(&headers, &state) {
        return r;
    }
    let (from, to) = match (norm(&req.from), norm(&req.to)) {
        (Ok(f), Ok(t)) => (f, t),
        (Err(e), _) | (_, Err(e)) => return json_error(StatusCode::BAD_REQUEST, e),
    };
    let mut conn = db(&state);
    let _ = seed(&conn);
    let Some(src) = get_node(&conn, &from) else {
        return json_error(StatusCode::NOT_FOUND, "That item doesn't exist.");
    };
    if depth(&from) <= 2 {
        return json_error(StatusCode::BAD_REQUEST, "The matter, FROM and TO folders stay where they are.");
    }
    // Dropping onto an existing folder puts the item inside it; otherwise `to` is the new full path.
    let dest = match get_node(&conn, &to) {
        Some(n) if n.kind == "dir" => join(&to, name_of(&from)),
        Some(_) => return json_error(StatusCode::CONFLICT, "Something with that name is already there."),
        None => to.clone(),
    };
    if matter_of(&dest) != matter_of(&from) {
        return json_error(StatusCode::BAD_REQUEST, "Files stay inside their own matter. Firms are kept apart.");
    }
    if depth(&dest) < 3 {
        return json_error(StatusCode::BAD_REQUEST, "Put it inside a FROM or TO folder.");
    }
    if dest == from {
        return Json(serde_json::json!({ "path": dest })).into_response();
    }
    if src.kind == "dir" && (dest == from || dest.starts_with(&format!("{from}/"))) {
        return json_error(StatusCode::BAD_REQUEST, "A folder can't go inside itself.");
    }
    if get_node(&conn, &dest).is_some() {
        return json_error(StatusCode::CONFLICT, "Something with that name is already there.");
    }
    if !matches!(get_node(&conn, &parent_of(&dest)), Some(n) if n.kind == "dir") {
        return json_error(StatusCode::NOT_FOUND, "The folder to move it into doesn't exist.");
    }
    let nodes = subtree(&conn, &from);
    let tx = match conn.transaction() {
        Ok(t) => t,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    for n in &nodes {
        let _ = tx.execute("DELETE FROM sim_nodes WHERE path = ?1", params![n.path]);
    }
    for n in &nodes {
        let new_path = format!("{dest}{}", &n.path[from.len()..]);
        let _ = tx.execute(
            "INSERT INTO sim_nodes (path, kind, drop_id, filename, zip_entry, byte_size, modified)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![new_path, n.kind, n.drop_id, n.filename, n.zip_entry, n.size, n.modified],
        );
    }
    if let Err(e) = tx.commit() {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }
    Json(serde_json::json!({ "path": dest, "moved": nodes.len() })).into_response()
}

/// Puts the simulation back to the real layout of the drops.
pub async fn reset(State(state): State<DropState>, headers: HeaderMap) -> Response {
    if let Err(r) = gate(&headers, &state) {
        return r;
    }
    let conn = db(&state);
    let _ = conn.execute("DELETE FROM sim_nodes", []);
    let _ = conn.execute("DELETE FROM sim_seeded", []);
    let _ = seed(&conn);
    Json(serde_json::json!({ "ok": true })).into_response()
}

// ---------------------------------------------------------------------------------------------
// Reading real files (read-only) and zip entries
// ---------------------------------------------------------------------------------------------

fn real_path(conn: &Connection, drop_id: &str, filename: &str) -> Option<PathBuf> {
    if Path::new(filename).file_name().and_then(|f| f.to_str()) != Some(filename) {
        return None;
    }
    let raw: String = conn
        .query_row("SELECT raw_path FROM data_drops WHERE drop_id = ?1", params![drop_id], |r| r.get(0))
        .optional()
        .unwrap_or(None)?;
    Some(PathBuf::from(raw).join(filename))
}

fn node_source(conn: &Connection, n: &Node) -> Option<PathBuf> {
    real_path(conn, n.drop_id.as_deref()?, n.filename.as_deref()?)
}

struct ZEntry {
    name: String,
    size: u64,
    compressed: u64,
    is_dir: bool,
    encrypted: bool,
    safe: bool,
}

struct ZIndex {
    entries: Vec<ZEntry>,
    warnings: Vec<String>,
}

fn read_zip_index(p: &Path) -> std::result::Result<ZIndex, String> {
    let f = fs::File::open(p).map_err(|e| format!("The stored file can't be opened: {e}"))?;
    let mut a = zip::ZipArchive::new(f).map_err(|e| format!("This doesn't open as a zip file: {e}"))?;
    if a.len() > MAX_ZIP_ENTRIES {
        return Err(format!("This zip has {} entries; the explorer opens up to {MAX_ZIP_ENTRIES}.", a.len()));
    }
    let mut entries = Vec::with_capacity(a.len());
    let (mut unsafe_n, mut enc_n, mut total, mut total_c) = (0usize, 0usize, 0u64, 0u64);
    for i in 0..a.len() {
        let Ok(e) = a.by_index_raw(i) else { continue };
        let safe_name = e.enclosed_name().map(|pb| {
            pb.components()
                .filter_map(|c| match c {
                    std::path::Component::Normal(s) => s.to_str().map(|s| s.to_string()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("/")
        });
        let safe = matches!(&safe_name, Some(s) if !s.is_empty());
        if !safe {
            unsafe_n += 1;
        }
        let encrypted = e.encrypted();
        if encrypted {
            enc_n += 1;
        }
        total += e.size();
        total_c += e.compressed_size();
        entries.push(ZEntry {
            name: if safe { safe_name.unwrap_or_default() } else { e.name().map(|n| n.to_string()).unwrap_or_else(|_| "(unreadable name)".into()) },
            size: e.size(),
            compressed: e.compressed_size(),
            is_dir: e.is_dir(),
            encrypted,
            safe,
        });
    }
    let mut warnings = Vec::new();
    if unsafe_n > 0 {
        warnings.push(format!("{unsafe_n} entr{} use unsafe paths (absolute or ..) and will be skipped.", if unsafe_n == 1 { "y" } else { "ies" }));
    }
    if enc_n > 0 {
        warnings.push(format!("{enc_n} entr{} password-protected and can't be previewed.", if enc_n == 1 { "y is" } else { "ies are" }));
    }
    if total > 4 * 1024 * 1024 * 1024 {
        warnings.push("The contents add up to more than 4 GB once unpacked.".into());
    }
    if total_c > 0 && total / total_c > 200 && total > 100 * 1024 * 1024 {
        warnings.push("The compression ratio is unusually high, which can mean a zip bomb.".into());
    }
    Ok(ZIndex { entries, warnings })
}

/// Reads up to `cap` bytes of a node. Returns the bytes, the full size, and whether it was cut short.
fn read_node(conn: &Connection, n: &Node, cap: u64) -> std::result::Result<(Vec<u8>, u64, bool), (StatusCode, String)> {
    let src = node_source(conn, n).ok_or((StatusCode::NOT_FOUND, "The stored file is missing.".to_string()))?;
    match &n.zip_entry {
        None => {
            let f = fs::File::open(&src).map_err(|e| (StatusCode::NOT_FOUND, format!("The stored file can't be opened: {e}")))?;
            let total = f.metadata().map(|m| m.len()).unwrap_or(0);
            let mut buf = Vec::new();
            f.take(cap).read_to_end(&mut buf).map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            Ok((buf, total, total > cap))
        }
        Some(entry) => {
            let f = fs::File::open(&src).map_err(|e| (StatusCode::NOT_FOUND, format!("The stored zip can't be opened: {e}")))?;
            let mut a = zip::ZipArchive::new(f).map_err(|e| (StatusCode::UNPROCESSABLE_ENTITY, e.to_string()))?;
            let mut z = a.by_name(entry).map_err(|e| (StatusCode::UNPROCESSABLE_ENTITY, format!("That entry can't be read ({e}).")))?;
            let total = z.size();
            let mut buf = Vec::new();
            (&mut z).take(cap).read_to_end(&mut buf).map_err(|e| (StatusCode::UNPROCESSABLE_ENTITY, e.to_string()))?;
            Ok((buf, total, total > cap))
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Zip: check and extract
// ---------------------------------------------------------------------------------------------

fn zip_node(conn: &Connection, path: &str) -> std::result::Result<(Node, PathBuf), Response> {
    let Some(n) = get_node(conn, path) else {
        return Err(json_error(StatusCode::NOT_FOUND, "That item doesn't exist."));
    };
    if n.kind != "file" || n.zip_entry.is_some() || !is_zip_name(name_of(&n.path)) {
        return Err(json_error(StatusCode::BAD_REQUEST, "That isn't a zip file."));
    }
    match node_source(conn, &n) {
        Some(p) => Ok((n, p)),
        None => Err(json_error(StatusCode::NOT_FOUND, "The stored file is missing.")),
    }
}

pub async fn zip_contents(State(state): State<DropState>, headers: HeaderMap, Query(q): Query<PathQ>) -> Response {
    if let Err(r) = gate(&headers, &state) {
        return r;
    }
    let path = match norm(q.path.as_deref().unwrap_or("")) {
        Ok(p) => p,
        Err(e) => return json_error(StatusCode::BAD_REQUEST, e),
    };
    let src = {
        let conn = db(&state);
        let _ = seed(&conn);
        match zip_node(&conn, &path) {
            Ok((_, p)) => p,
            Err(r) => return r,
        }
    };
    let idx = match read_zip_index(&src) {
        Ok(i) => i,
        Err(e) => return json_error(StatusCode::UNPROCESSABLE_ENTITY, e),
    };
    let files = idx.entries.iter().filter(|e| !e.is_dir).count();
    let dirs = idx.entries.len() - files;
    let total: u64 = idx.entries.iter().map(|e| e.size).sum();
    let mut by_ext: std::collections::BTreeMap<String, (usize, u64)> = std::collections::BTreeMap::new();
    for e in idx.entries.iter().filter(|e| !e.is_dir) {
        let ext = Path::new(&e.name)
            .extension()
            .and_then(|x| x.to_str())
            .map(|x| x.to_ascii_lowercase())
            .unwrap_or_else(|| "(none)".into());
        let slot = by_ext.entry(ext).or_default();
        slot.0 += 1;
        slot.1 += e.size;
    }
    Json(serde_json::json!({
        "path": path,
        "files": files,
        "folders": dirs,
        "uncompressed_bytes": total,
        "warnings": idx.warnings,
        "by_type": by_ext.iter().map(|(k, v)| serde_json::json!({"ext": k, "files": v.0, "bytes": v.1})).collect::<Vec<_>>(),
        "entries": idx.entries.iter().map(|e| serde_json::json!({
            "name": e.name, "size": e.size, "compressed": e.compressed,
            "is_dir": e.is_dir, "encrypted": e.encrypted, "safe": e.safe,
        })).collect::<Vec<_>>(),
    }))
    .into_response()
}

#[derive(Deserialize)]
pub struct ExtractReq {
    path: String,
}

/// "Extract here": makes `<zip name>_extracted` next to the zip. Nothing is written to the disk.
pub async fn extract(State(state): State<DropState>, headers: HeaderMap, Json(req): Json<ExtractReq>) -> Response {
    if let Err(r) = gate(&headers, &state) {
        return r;
    }
    let path = match norm(&req.path) {
        Ok(p) => p,
        Err(e) => return json_error(StatusCode::BAD_REQUEST, e),
    };
    let (node, src) = {
        let conn = db(&state);
        let _ = seed(&conn);
        match zip_node(&conn, &path) {
            Ok(v) => v,
            Err(r) => return r,
        }
    };
    let idx = match read_zip_index(&src) {
        Ok(i) => i,
        Err(e) => return json_error(StatusCode::UNPROCESSABLE_ENTITY, e),
    };
    let conn = db(&state);
    let parent = parent_of(&path);
    let stem = name_of(&path).trim_end_matches(|c| c != '.').trim_end_matches('.').to_string();
    let stem = if stem.is_empty() { name_of(&path).to_string() } else { stem };
    let mut folder = join(&parent, &format!("{stem}_extracted"));
    let mut n = 2;
    while get_node(&conn, &folder).is_some() && n < 100 {
        folder = join(&parent, &format!("{stem}_extracted ({n})"));
        n += 1;
    }
    let now = Utc::now().to_rfc3339();
    let (drop_id, filename) = (node.drop_id.clone().unwrap_or_default(), node.filename.clone().unwrap_or_default());
    let (mut files, mut dirs, mut skipped) = (0usize, 1usize, 0usize);
    put(&conn, &folder, "dir", None, None, None, 0, &now);
    for e in &idx.entries {
        let segs: Vec<String> = e.name.split('/').map(|s| s.to_string()).collect();
        if !e.safe || segs.iter().any(|s| !seg_ok(s)) {
            skipped += 1;
            continue;
        }
        let upto = if e.is_dir { segs.len() } else { segs.len() - 1 };
        let mut cur = folder.clone();
        for s in &segs[..upto] {
            cur = join(&cur, s);
            if get_node(&conn, &cur).is_none() {
                put(&conn, &cur, "dir", None, None, None, 0, &now);
                dirs += 1;
            }
        }
        if !e.is_dir {
            let target = join(&cur, segs.last().map(|s| s.as_str()).unwrap_or(""));
            put(&conn, &target, "file", Some(&drop_id), Some(&filename), Some(&e.name), e.size as i64, &now);
            files += 1;
        }
    }
    Json(serde_json::json!({
        "folder": folder, "files": files, "folders": dirs, "skipped": skipped, "warnings": idx.warnings,
    }))
    .into_response()
}

// ---------------------------------------------------------------------------------------------
// Viewing files
// ---------------------------------------------------------------------------------------------

/// Decodes a load file or text file. Handles UTF-8, UTF-16 (with BOM) and falls back to Latin-1.
fn decode_text(b: &[u8], truncated: bool) -> Option<(String, &'static str)> {
    if b.starts_with(&[0xFF, 0xFE]) || b.starts_with(&[0xFE, 0xFF]) {
        let le = b[0] == 0xFF;
        let units: Vec<u16> = b[2..]
            .chunks_exact(2)
            .map(|c| if le { u16::from_le_bytes([c[0], c[1]]) } else { u16::from_be_bytes([c[0], c[1]]) })
            .collect();
        return Some((String::from_utf16_lossy(&units), if le { "UTF-16 LE" } else { "UTF-16 BE" }));
    }
    let head = &b[..b.len().min(8192)];
    if head.contains(&0) {
        return None; // binary
    }
    let b = b.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(b);
    match std::str::from_utf8(b) {
        Ok(s) => Some((s.to_string(), "UTF-8")),
        Err(e) if truncated && e.error_len().is_none() => {
            // The preview limit cut a character in half.
            Some((String::from_utf8_lossy(&b[..e.valid_up_to()]).into_owned(), "UTF-8"))
        }
        Err(_) => Some((b.iter().map(|&c| c as char).collect(), "Windows-1252 (approx.)")),
    }
}

fn image_ext(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    [".tif", ".tiff", ".png", ".jpg", ".jpeg"].iter().any(|e| n.ends_with(e))
}

pub async fn preview(State(state): State<DropState>, headers: HeaderMap, Query(q): Query<PathQ>) -> Response {
    if let Err(r) = gate(&headers, &state) {
        return r;
    }
    let path = match norm(q.path.as_deref().unwrap_or("")) {
        Ok(p) => p,
        Err(e) => return json_error(StatusCode::BAD_REQUEST, e),
    };
    let conn = db(&state);
    let _ = seed(&conn);
    let Some(node) = get_node(&conn, &path) else {
        return json_error(StatusCode::NOT_FOUND, "That item doesn't exist.");
    };
    if node.kind != "file" {
        return json_error(StatusCode::BAD_REQUEST, "That's a folder.");
    }
    let name = name_of(&path).to_string();
    let base = serde_json::json!({ "name": name, "path": path, "size": node.size });
    if node.zip_entry.is_none() && is_zip_name(&name) {
        return Json(merge(base, serde_json::json!({ "kind": "archive" }))).into_response();
    }
    if image_ext(&name) {
        return Json(merge(base, serde_json::json!({ "kind": "image" }))).into_response();
    }
    match read_node(&conn, &node, TEXT_PREVIEW_BYTES) {
        Ok((bytes, total, truncated)) => match decode_text(&bytes, truncated) {
            Some((text, enc)) => Json(merge(
                base,
                serde_json::json!({ "kind": "text", "text": text, "encoding": enc, "truncated": truncated, "total_bytes": total }),
            ))
            .into_response(),
            None => Json(merge(base, serde_json::json!({ "kind": "binary", "total_bytes": total }))).into_response(),
        },
        Err((code, msg)) => json_error(code, msg),
    }
}

fn merge(mut a: serde_json::Value, b: serde_json::Value) -> serde_json::Value {
    if let (Some(x), serde_json::Value::Object(y)) = (a.as_object_mut(), b) {
        x.extend(y);
    }
    a
}

/// Page images (TIFF, PNG, JPEG) come back as a PNG the browser can show, so staff can check Bates stamps.
pub async fn image(State(state): State<DropState>, headers: HeaderMap, Query(q): Query<PathQ>) -> Response {
    if let Err(r) = gate(&headers, &state) {
        return r;
    }
    let path = match norm(q.path.as_deref().unwrap_or("")) {
        Ok(p) => p,
        Err(e) => return json_error(StatusCode::BAD_REQUEST, e),
    };
    let bytes = {
        let conn = db(&state);
        let _ = seed(&conn);
        let Some(node) = get_node(&conn, &path) else {
            return json_error(StatusCode::NOT_FOUND, "That item doesn't exist.");
        };
        if node.kind != "file" || !image_ext(name_of(&path)) {
            return json_error(StatusCode::BAD_REQUEST, "That isn't an image file.");
        }
        match read_node(&conn, &node, IMAGE_MAX_BYTES) {
            Ok((b, _, false)) => b,
            Ok(_) => return json_error(StatusCode::PAYLOAD_TOO_LARGE, "That image is too large to preview."),
            Err((c, m)) => return json_error(c, m),
        }
    };
    let decoded = tokio::task::spawn_blocking(move || -> std::result::Result<(Vec<u8>, u32, u32), String> {
        let mut reader = image::ImageReader::new(Cursor::new(bytes))
            .with_guessed_format()
            .map_err(|e| e.to_string())?;
        let mut limits = image::Limits::default();
        limits.max_image_width = Some(12_000);
        limits.max_image_height = Some(12_000);
        limits.max_alloc = Some(768 * 1024 * 1024);
        reader.limits(limits);
        let mut img = reader.decode().map_err(|e| e.to_string())?;
        let (w, h) = (img.width(), img.height());
        if w > IMAGE_MAX_WIDTH {
            img = img.resize(IMAGE_MAX_WIDTH, u32::MAX / 2, image::imageops::FilterType::Triangle);
        }
        let mut out = Vec::new();
        img.write_to(&mut Cursor::new(&mut out), image::ImageFormat::Png).map_err(|e| e.to_string())?;
        Ok((out, w, h))
    })
    .await;
    match decoded {
        Ok(Ok((png, w, h))) => (
            [
                (header::CONTENT_TYPE, "image/png".to_string()),
                (header::CACHE_CONTROL, "no-store".to_string()),
                (header::HeaderName::from_static("x-image-size"), format!("{w}x{h}")),
            ],
            png,
        )
            .into_response(),
        Ok(Err(e)) => json_error(StatusCode::UNPROCESSABLE_ENTITY, format!("This image can't be shown here ({e}).")),
        Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "The image preview failed."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use shared_models::{sign_jwt, GatewayKind};
    use tower::ServiceExt;

    fn state(dir: PathBuf) -> DropState {
        let conn = crate::init_drop_db(&dir).unwrap();
        DropState {
            db: Arc::new(Mutex::new(conn)),
            staging_root: dir,
            desk_internal_url: "http://127.0.0.1:4001".into(),
            jwt_secret: "secret".into(),
            internal_service_key: "svc".into(),
            http: reqwest::Client::new(),
            demo_active: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        }
    }

    fn token(scopes: Vec<Scope>) -> String {
        sign_jwt("secret", "t@example.com", "T", "Staff", scopes, GatewayKind::Desk, 1).unwrap()
    }

    async fn call(app: &Router, method: &str, uri: &str, tok: &str, json: Option<serde_json::Value>) -> (StatusCode, Vec<u8>) {
        let mut b = Request::builder().method(method).uri(uri).header("authorization", format!("Bearer {tok}"));
        let body = match json {
            Some(v) => {
                b = b.header("content-type", "application/json");
                Body::from(v.to_string())
            }
            None => Body::empty(),
        };
        let resp = app.clone().oneshot(b.body(body).unwrap()).await.unwrap();
        let status = resp.status();
        (status, axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap().to_vec())
    }

    fn j(b: &[u8]) -> serde_json::Value {
        serde_json::from_slice(b).unwrap_or(serde_json::Value::Null)
    }

    fn sample_zip() -> Vec<u8> {
        use std::io::Write;
        let mut tiff = Vec::new();
        image::RgbImage::new(12, 8)
            .write_to(&mut Cursor::new(&mut tiff), image::ImageFormat::Tiff)
            .unwrap();
        let mut w = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let o = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        w.start_file("DATA/loadfile.dat", o).unwrap();
        w.write_all("DOCID\u{14}NAME\r\nEX000001\u{14}Sample".as_bytes()).unwrap();
        w.start_file("TEXT/001/EX000001.txt", o).unwrap();
        w.write_all(b"hello text").unwrap();
        w.start_file("IMAGES/001/EX000001.tif", o).unwrap();
        w.write_all(&tiff).unwrap();
        w.start_file("../evil.txt", o).unwrap();
        w.write_all(b"nope").unwrap();
        w.finish().unwrap().into_inner()
    }

    async fn upload(app: &Router, tok: &str, zip_bytes: &[u8]) {
        let b = "XBX";
        let mut body = Vec::new();
        for (k, v) in [("matter_code", "1007"), ("sender_name", "S"), ("sender_email", "s@example.com"), ("custodian_label", "Test")] {
            body.extend(format!("--{b}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n").bytes());
        }
        body.extend(format!("--{b}\r\nContent-Disposition: form-data; name=\"files\"; filename=\"prod.zip\"\r\nContent-Type: application/zip\r\n\r\n").bytes());
        body.extend_from_slice(zip_bytes);
        body.extend(format!("\r\n--{b}--\r\n").bytes());
        let req = Request::builder()
            .method("POST")
            .uri("/api/drops")
            .header("authorization", format!("Bearer {tok}"))
            .header("content-type", format!("multipart/form-data; boundary={b}"))
            .body(Body::from(body))
            .unwrap();
        assert_eq!(app.clone().oneshot(req).await.unwrap().status(), StatusCode::CREATED);
    }

    #[tokio::test]
    async fn explorer_browses_checks_and_extracts_zips_without_touching_the_stored_files() {
        let dir = std::env::temp_dir().join(format!("tracer-explorer-{}", uuid::Uuid::new_v4()));
        let app = crate::build_drop_router(state(dir.clone()), None);
        let it = token(vec![Scope::TicketsRead, Scope::ItManage]);
        let plain = token(vec![Scope::TicketsRead]);
        upload(&app, &plain, &sample_zip()).await;

        // Permissions: any staff can ask what's allowed, but only IT/admin can use it.
        let (c, b) = call(&app, "GET", "/api/explorer/status", &plain, None).await;
        assert_eq!((c, j(&b)["allowed"].as_bool()), (StatusCode::OK, Some(false)));
        let (c, _) = call(&app, "GET", "/api/explorer/list?path=/", &plain, None).await;
        assert_eq!(c, StatusCode::FORBIDDEN);
        let (c, _) = call(&app, "GET", "/api/explorer/list?path=/", "bad", None).await;
        assert_eq!(c, StatusCode::UNAUTHORIZED);

        // Matter -> FROM / TO -> drop -> zip.
        let (_, b) = call(&app, "GET", "/api/explorer/list?path=/", &it, None).await;
        assert_eq!(j(&b)["entries"][0]["name"], "1007");
        let (_, b) = call(&app, "GET", "/api/explorer/list?path=/1007", &it, None).await;
        let names: Vec<_> = j(&b)["entries"].as_array().unwrap().iter().map(|e| e["name"].as_str().unwrap().to_string()).collect();
        assert_eq!(names, ["FROM", "TO"]);
        let (_, b) = call(&app, "GET", "/api/explorer/list?path=/1007/FROM", &it, None).await;
        let drop_dir = j(&b)["entries"][0]["path"].as_str().unwrap().to_string();
        let (_, b) = call(&app, "GET", &format!("/api/explorer/list?path={drop_dir}"), &it, None).await;
        let zip_entry = j(&b)["entries"][0].clone();
        assert_eq!(zip_entry["is_zip"], true);
        let zip_path = zip_entry["path"].as_str().unwrap().to_string();

        // Check the zip without extracting: contents, types and warnings (the ../ entry is flagged).
        let (c, b) = call(&app, "GET", &format!("/api/explorer/zip?path={zip_path}"), &it, None).await;
        assert_eq!(c, StatusCode::OK);
        let z = j(&b);
        assert_eq!(z["files"], 4);
        assert!(z["warnings"].as_array().unwrap().iter().any(|w| w.as_str().unwrap().contains("unsafe")));
        assert!(z["by_type"].as_array().unwrap().iter().any(|t| t["ext"] == "tif"));

        // Extract here: a folder of its own next to the zip. The unsafe entry is skipped.
        let (c, b) = call(&app, "POST", "/api/explorer/extract", &it, Some(serde_json::json!({ "path": zip_path }))).await;
        assert_eq!(c, StatusCode::OK);
        let ex = j(&b);
        assert_eq!((ex["files"].as_u64(), ex["skipped"].as_u64()), (Some(3), Some(1)));
        let folder = ex["folder"].as_str().unwrap().to_string();
        assert!(folder.ends_with("prod_extracted"));
        let (_, b) = call(&app, "GET", &format!("/api/explorer/list?path={folder}/DATA"), &it, None).await;
        let dat = j(&b)["entries"][0]["path"].as_str().unwrap().to_string();

        // View a load file (Concordance delimiter kept), a text file, and a TIFF page.
        let (_, b) = call(&app, "GET", &format!("/api/explorer/preview?path={dat}"), &it, None).await;
        let p = j(&b);
        assert_eq!(p["kind"], "text");
        assert!(p["text"].as_str().unwrap().contains('\u{14}'));
        let (_, b) = call(&app, "GET", &format!("/api/explorer/preview?path={folder}/TEXT/001/EX000001.txt"), &it, None).await;
        assert_eq!(j(&b)["text"], "hello text");
        let (c, b) = call(&app, "GET", &format!("/api/explorer/image?path={folder}/IMAGES/001/EX000001.tif"), &it, None).await;
        assert_eq!(c, StatusCode::OK);
        assert_eq!(&b[..4], &[0x89, b'P', b'N', b'G']);

        // Move the zip into TO; folders can be made; matters stay apart; the stored file never moves.
        let (c, _) = call(&app, "POST", "/api/explorer/mkdir", &it, Some(serde_json::json!({ "path": "/1007/TO/batch1" }))).await;
        assert_eq!(c, StatusCode::OK);
        let (c, b) = call(&app, "POST", "/api/explorer/move", &it, Some(serde_json::json!({ "from": zip_path, "to": "/1007/TO/batch1" }))).await;
        assert_eq!((c, j(&b)["path"].as_str()), (StatusCode::OK, Some("/1007/TO/batch1/prod.zip")));
        let (_, b) = call(&app, "GET", &format!("/api/explorer/list?path={drop_dir}"), &it, None).await;
        assert!(j(&b)["entries"].as_array().unwrap().iter().all(|e| e["name"] != "prod.zip"));
        let (c, _) = call(&app, "POST", "/api/explorer/move", &it, Some(serde_json::json!({ "from": "/1007/TO/batch1", "to": "/1007/TO/batch1/inner" }))).await;
        assert_eq!(c, StatusCode::BAD_REQUEST);
        let (c, _) = call(&app, "POST", "/api/explorer/move", &it, Some(serde_json::json!({ "from": "/1007/TO", "to": "/1007/FROM" }))).await;
        assert_eq!(c, StatusCode::BAD_REQUEST);
        let mut on_disk: Vec<String> = fs::read_dir(dir.join("DROP-2026-0001").join("00_RAW_IMMUTABLE"))
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        on_disk.sort();
        assert_eq!(on_disk, ["DROP_MANIFEST.json", "prod.zip"], "extracting and moving must not write or move files on disk");

        // Reset puts the real layout back.
        let (c, _) = call(&app, "POST", "/api/explorer/reset", &it, None).await;
        assert_eq!(c, StatusCode::OK);
        let (_, b) = call(&app, "GET", &format!("/api/explorer/list?path={drop_dir}"), &it, None).await;
        assert!(j(&b)["entries"].as_array().unwrap().iter().any(|e| e["name"] == "prod.zip"));
    }

    #[test]
    fn text_decoding_handles_load_file_encodings() {
        assert_eq!(decode_text(b"a,b", false).unwrap().1, "UTF-8");
        let utf16: Vec<u8> = [0xFF, 0xFE].into_iter().chain("DOCID".encode_utf16().flat_map(|u| u.to_le_bytes())).collect();
        assert_eq!(decode_text(&utf16, false).unwrap(), ("DOCID".to_string(), "UTF-16 LE"));
        assert!(decode_text(&[1, 0, 2, 0, 0], false).is_none(), "binary is not shown as text");
        assert_eq!(decode_text(&[b'c', b'a', b'f', 0xE9], false).unwrap().0, "caf\u{e9}");
        // A multi-byte character cut in half by the preview limit is trimmed, not mangled.
        assert_eq!(decode_text(&[b'c', b'a', b'f', 0xC3], true).unwrap().0, "caf");
    }

    #[test]
    fn paths_are_normalised_and_unsafe_names_rejected() {
        assert_eq!(norm("//1007//FROM/").unwrap(), "/1007/FROM");
        assert_eq!(norm("").unwrap(), "/");
        assert!(norm("/1007/../2000").is_err());
        assert!(norm("/a\\b").is_err());
    }
}
