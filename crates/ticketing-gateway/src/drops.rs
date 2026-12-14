use super::*;
use serde_json::{json, Value};

fn offline() -> Response {
    json_error(
        StatusCode::BAD_GATEWAY,
        "Drop is unavailable. Retry or use a file path.",
    )
}
async fn forward(
    state: DeskState,
    headers: HeaderMap,
    conversion: Option<(String, Value)>,
) -> Result<Response, Response> {
    let claims = extract_desk_claims(&headers, &state)?;
    let scope = if conversion.is_some() {
        Scope::TicketsWrite
    } else {
        Scope::TicketsRead
    };
    if !has_current_scope(
        &state.db.lock().unwrap_or_else(|e| e.into_inner()),
        &claims,
        scope,
    ) {
        return Err(json_error(StatusCode::FORBIDDEN, "Desk access required."));
    }
    let base =
        std::env::var("TRANSFER_INTERNAL_URL").unwrap_or_else(|_| "http://127.0.0.1:4003".into());
    let url = format!("{}/api/drops", base.trim_end_matches('/'));
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|_| offline())?;
    let listing = conversion.is_none();
    let request = if let Some((id, body)) = conversion {
        if id.is_empty() || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "Invalid Drop reference.",
            ));
        }
        client
            .post(format!("{url}/{id}/convert-ticket"))
            .json(&body)
    } else {
        client.get(url)
    };
    let response = request
        .header(
            header::AUTHORIZATION,
            headers[header::AUTHORIZATION].clone(),
        )
        .send()
        .await
        .map_err(|_| offline())?;
    let status = response.status();
    let mut data = response.json::<Value>().await.map_err(|_| offline())?;
    if !status.is_success() {
        if status.is_server_error() {
            return Err(offline());
        }
        return Err(json_error(
            status,
            data["error"].as_str().unwrap_or("Could not access Drop."),
        ));
    }
    if listing {
        for drop in data.as_array_mut().ok_or_else(offline)? {
            drop.as_object_mut().ok_or_else(offline)?.retain(|k, _| {
                matches!(
                    k.as_str(),
                    "drop_id"
                        | "matter_code"
                        | "custodian_label"
                        | "sender_name"
                        | "drop_intent"
                        | "file_count"
                        | "total_bytes"
                        | "urgency"
                        | "deadline_date"
                        | "linked_ticket_id"
                        | "created_at"
                        | "handling_notes"
                        | "prep_path"
                        | "collection_source"
                )
            });
        }
    }
    Ok(([(header::CACHE_CONTROL, "private, no-store")], Json(data)).into_response())
}
pub(super) async fn list(
    State(state): State<DeskState>,
    headers: HeaderMap,
) -> Result<Response, Response> {
    forward(state, headers, None).await
}
#[derive(Deserialize)]
pub(super) struct Draft {
    title: String,
    instructions: String,
    priority: String,
    due_date: String,
    assignee_email: String,
}
pub(super) async fn convert(
    State(state): State<DeskState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(d): Json<Draft>,
) -> Result<Response, Response> {
    let known_tag = {
        let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
        super::job_tags::exists(&db, &d.priority)
    };
    if d.title.trim().is_empty() || !known_tag {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Check the title and priority.",
        ));
    }
    forward(state,headers,Some((id,json!({"title":d.title,"instructions":d.instructions,"priority":d.priority,"due_date":d.due_date,"assignee_email":d.assignee_email})))).await
}
