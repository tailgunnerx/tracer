//! Server storage for the Admin page: which server Tracer runs on, how full its
//! disk is, and how much of that is Tracer's own data.
use super::*;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// Name, shape and region from the cloud provider, read once. Oracle Cloud
/// answers on its link-local metadata address; elsewhere this stays empty.
static CLOUD: OnceLock<serde_json::Value> = OnceLock::new();

async fn cloud_info() -> serde_json::Value {
    if let Some(v) = CLOUD.get() {
        return v.clone();
    }
    let fetched = async {
        let client = reqwest::Client::builder().timeout(std::time::Duration::from_millis(1500)).build().ok()?;
        let d: serde_json::Value = client
            .get("http://169.254.169.254/opc/v2/instance/")
            .header("Authorization", "Bearer Oracle")
            .send()
            .await
            .ok()?
            .json()
            .await
            .ok()?;
        Some(json!({
            "provider": "Oracle Cloud",
            "name": d["displayName"],
            "shape": d["shape"],
            "region": d["canonicalRegionName"],
        }))
    }
    .await
    .unwrap_or(serde_json::Value::Null);
    CLOUD.get_or_init(|| fetched).clone()
}

fn host_name() -> String {
    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .ok()
        .or_else(|| std::fs::read_to_string("/etc/hostname").ok())
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Unknown".into())
}

/// Total size of the files under `dir` (symbolic links are not followed).
/// Hard-linked files are counted each time they appear.
fn dir_size(dir: &Path) -> u64 {
    let mut total = 0;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&d) else { continue };
        for e in entries.flatten() {
            let Ok(meta) = e.metadata() else { continue };
            if meta.is_dir() {
                stack.push(e.path());
            } else if meta.is_file() {
                total += meta.len();
            }
        }
    }
    total
}

fn label(name: &str) -> String {
    match name {
        "ticketing" => "Desk (jobs, files, ticket attachments)".into(),
        "ediscovery" => "Discovery (evidence, Hold, Timeline)".into(),
        "transfer_staging" => "Drop (file transfers)".into(),
        "backups" => "Nightly backups".into(),
        other => other.into(),
    }
}

fn measure(root: PathBuf) -> serde_json::Value {
    let (total, available) = match (fs4::total_space(&root), fs4::available_space(&root)) {
        (Ok(t), Ok(a)) => (t, a),
        _ => (0, 0),
    };
    let mut parts: Vec<(String, u64)> = std::fs::read_dir(&root)
        .map(|it| {
            it.flatten()
                .filter(|e| e.metadata().is_ok_and(|m| m.is_dir()))
                .map(|e| (e.file_name().to_string_lossy().into_owned(), dir_size(&e.path())))
                .collect()
        })
        .unwrap_or_default();
    parts.sort_by(|a, b| b.1.cmp(&a.1));
    let tracer: u64 = parts.iter().map(|p| p.1).sum();
    json!({
        "path": root.display().to_string(),
        "total_bytes": total,
        "available_bytes": available,
        "used_bytes": total.saturating_sub(available),
        "tracer_bytes": tracer,
        "parts": parts.into_iter().map(|(n, b)| json!({"name": label(&n), "bytes": b})).collect::<Vec<_>>(),
    })
}

pub(super) async fn report(State(state): State<DeskState>, headers: HeaderMap) -> Result<Response, Response> {
    let c = extract_desk_claims(&headers, &state)?;
    let root = {
        let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
        if !has_current_scope(&db, &c, Scope::AdminAll) {
            return Err(json_error(StatusCode::FORBIDDEN, "Only administrators can see server storage."));
        }
        // Desk keeps its database in <data root>/ticketing; the other apps sit beside it.
        db.path()
            .map(PathBuf::from)
            .and_then(|p| p.parent()?.parent().map(Path::to_path_buf))
            .unwrap_or_else(|| PathBuf::from("."))
    };
    let disk = tokio::task::spawn_blocking(move || measure(root))
        .await
        .map_err(|_| json_error(StatusCode::INTERNAL_SERVER_ERROR, "Unable to read storage."))?;
    Ok(Json(json!({
        "host": host_name(),
        "cloud": cloud_info().await,
        "disk": disk,
        "checked_at": Utc::now().to_rfc3339(),
    }))
    .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn measures_disk_and_each_data_folder() {
        let root = std::env::temp_dir().join(format!("tracer-storage-{}", std::process::id()));
        std::fs::create_dir_all(root.join("ticketing/attachments")).unwrap();
        std::fs::create_dir_all(root.join("backups")).unwrap();
        std::fs::write(root.join("ticketing/tickets.db"), vec![0u8; 3000]).unwrap();
        std::fs::write(root.join("ticketing/attachments/a"), vec![0u8; 500]).unwrap();
        std::fs::write(root.join("backups/x.gz"), vec![0u8; 200]).unwrap();
        let r = measure(root.clone());
        std::fs::remove_dir_all(&root).ok();
        assert_eq!(r["tracer_bytes"], 3700);
        assert_eq!(r["parts"][0]["bytes"], 3500, "largest folder first");
        assert!(r["total_bytes"].as_u64().unwrap() >= r["available_bytes"].as_u64().unwrap());
        assert!(r["total_bytes"].as_u64().unwrap() > 0);
    }
}
