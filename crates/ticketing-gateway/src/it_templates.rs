use super::{
    extract_desk_claims, has_current_scope, json_error, log_activity, CreateItTicketRequest,
    DeskState,
};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use shared_models::Scope;

#[derive(Serialize, Deserialize)]
pub(super) struct Template {
    #[serde(default)]
    id: String,
    #[serde(default)]
    revision: u32,
    name: String,
    fields: Vec<Field>,
    steps: Vec<String>,
}

#[derive(Serialize, Deserialize)]
struct Field {
    label: String,
    required: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Intake {
    template_id: String,
    location: String,
    asset: String,
    answers: Vec<Answer>,
    steps: Vec<Step>,
}

#[derive(Debug, Serialize, Deserialize)]
struct Answer {
    label: String,
    value: String,
}

#[derive(Debug, Serialize, Deserialize)]
struct Step {
    label: String,
    done: bool,
}

pub(super) fn migrate(tx: &rusqlite::Transaction<'_>) -> anyhow::Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS it_templates(
        id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        revision INTEGER NOT NULL, document TEXT NOT NULL
    )",
    )?;
    let has_intake: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('it_tickets') WHERE name='intake_json')",
        [],
        |r| r.get(0),
    )?;
    if !has_intake {
        tx.execute_batch("ALTER TABLE it_tickets ADD COLUMN intake_json TEXT")?;
    }
    if tx.query_row("SELECT EXISTS(SELECT 1 FROM it_templates)", [], |r| {
        r.get::<_, bool>(0)
    })? {
        return Ok(());
    }
    for (id, name, question, extra, steps) in [
        (
            "hardware",
            "Workstation / Hardware",
            "Which device or peripheral is affected?",
            "When can IT visit your workstation?",
            [
                "Confirm location and equipment",
                "Inspect or replace hardware",
                "Verify with employee",
            ],
        ),
        (
            "network",
            "VPN / SFTP Mount",
            "Which service or network is affected?",
            "What error message appears?",
            [
                "Confirm connectivity",
                "Check service configuration",
                "Verify connection",
            ],
        ),
        (
            "software",
            "Software Install",
            "Which application do you need?",
            "Which version or license is needed?",
            [
                "Check license and approval",
                "Install application",
                "Verify launch",
            ],
        ),
        (
            "access",
            "Access & Permissions",
            "Which system or folder do you need?",
            "What level of access is needed?",
            [
                "Confirm authorization",
                "Apply approved permissions",
                "Verify access",
            ],
        ),
        (
            "support",
            "Troubleshooting",
            "What were you trying to do?",
            "Who else is affected?",
            ["Reproduce the issue", "Apply a fix", "Confirm resolution"],
        ),
    ] {
        let template = Template {
            id: id.into(),
            revision: 1,
            name: name.into(),
            fields: vec![
                Field {
                    label: question.into(),
                    required: true,
                },
                Field {
                    label: extra.into(),
                    required: false,
                },
            ],
            steps: steps.into_iter().map(String::from).collect(),
        };
        tx.execute(
            "INSERT INTO it_templates(id,name,revision,document) VALUES (?1,?2,1,?3)",
            params![id, name, serde_json::to_string(&template)?],
        )?;
    }
    Ok(())
}

pub(super) async fn list(State(state): State<DeskState>, headers: HeaderMap) -> Response {
    if let Err(resp) = extract_desk_claims(&headers, &state) {
        return resp;
    }
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let load = || -> anyhow::Result<Vec<Template>> {
        let mut stmt = conn.prepare("SELECT document FROM it_templates ORDER BY rowid")?;
        let docs = stmt.query_map([], |row| row.get::<_, String>(0))?;
        docs.map(|s| Ok(serde_json::from_str(&s?)?)).collect()
    };
    match load() {
        Ok(rows) => Json(rows).into_response(),
        Err(_) => json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not load IT templates",
        ),
    }
}

fn valid(value: &str, limit: usize) -> bool {
    !value.trim().is_empty() && value.chars().count() <= limit
}

pub(super) async fn save(
    State(state): State<DeskState>,
    headers: HeaderMap,
    Json(mut tpl): Json<Template>,
) -> Response {
    let claims = match extract_desk_claims(&headers, &state) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let conn = state.db.lock().unwrap_or_else(|e| e.into_inner());
    if !has_current_scope(&conn, &claims, Scope::ItManage) {
        return json_error(StatusCode::FORBIDDEN, "IT management permission required");
    }
    tpl.name = tpl.name.trim().to_owned();
    if !valid(&tpl.name, 80)
        || !(1..=10).contains(&tpl.fields.len())
        || !(1..=10).contains(&tpl.steps.len())
        || tpl.fields.iter().any(|f| !valid(&f.label, 80))
        || tpl.steps.iter().any(|s| !valid(s, 100))
    {
        return json_error(
            StatusCode::BAD_REQUEST,
            "Enter a template name, 1–10 questions and 1–10 workflow steps.",
        );
    }
    let create = tpl.id.is_empty();
    if create {
        tpl.id = uuid::Uuid::new_v4().to_string();
        tpl.revision = 0;
    }
    let Some(revision) = tpl.revision.checked_add(1) else {
        return json_error(StatusCode::BAD_REQUEST, "Invalid revision");
    };
    tpl.revision = revision;
    let Ok(doc) = serde_json::to_string(&tpl) else {
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not encode IT template",
        );
    };
    let sql = if create {
        "INSERT INTO it_templates(id,name,revision,document) VALUES (?1,?2,?3,?4)"
    } else {
        "UPDATE it_templates SET name=?2, revision=?3, document=?4 WHERE id=?1 AND revision=?3-1"
    };
    match conn.execute(sql, params![tpl.id, tpl.name, revision, doc]) {
        Ok(1) => {}
        Ok(_) => {
            return json_error(
                StatusCode::CONFLICT,
                "Template changed. Refresh Internal IT before editing again.",
            )
        }
        Err(e) if e.sqlite_error_code() == Some(rusqlite::ErrorCode::ConstraintViolation) => {
            return json_error(
                StatusCode::CONFLICT,
                "An IT template already has this name.",
            )
        }
        Err(_) => {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not save IT template",
            )
        }
    }
    log_activity(
        &conn,
        &claims.email,
        &claims.display_name,
        &claims.role,
        "IT_TEMPLATE_SAVED",
        None,
        None,
        &format!("Saved IT template {} revision {}", tpl.name, revision),
    );
    Json(tpl).into_response()
}

// Copy the prompts and steps so future template edits never reinterpret existing tickets.
pub(super) fn snapshot(
    conn: &Connection,
    req: &CreateItTicketRequest,
) -> Result<(String, Option<Intake>), Response> {
    let Some(id) = &req.template_id else {
        return Ok((req.category.trim().to_owned(), None));
    };
    let doc: Option<String> = conn
        .query_row("SELECT document FROM it_templates WHERE id=?1", [id], |r| {
            r.get(0)
        })
        .optional()
        .map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not read IT template",
            )
        })?;
    let Some(doc) = doc else {
        return Err(json_error(StatusCode::BAD_REQUEST, "Unknown IT template"));
    };
    let tpl: Template = serde_json::from_str(&doc)
        .map_err(|_| json_error(StatusCode::INTERNAL_SERVER_ERROR, "Invalid IT template"))?;
    if req.template_revision != Some(tpl.revision) {
        return Err(json_error(
            StatusCode::CONFLICT,
            "Template changed. Refresh Internal IT and review the current questions.",
        ));
    }
    if !valid(&req.location, 160)
        || req.asset.chars().count() > 100
        || req.answers.len() != tpl.fields.len()
        || req.description.trim().is_empty()
    {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Check location, equipment, answers and issue details.",
        ));
    }
    let mut answers = Vec::new();
    for (field, answer) in tpl.fields.into_iter().zip(&req.answers) {
        if (field.required && answer.trim().is_empty()) || answer.chars().count() > 500 {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "Complete all required questions. Answers can contain up to 500 characters.",
            ));
        }
        answers.push(Answer {
            label: field.label,
            value: answer.trim().to_owned(),
        });
    }
    Ok((
        tpl.name,
        Some(Intake {
            template_id: tpl.id,
            location: req.location.trim().to_owned(),
            asset: req.asset.trim().to_owned(),
            answers,
            steps: tpl
                .steps
                .into_iter()
                .map(|label| Step { label, done: false })
                .collect(),
        }),
    ))
}

pub(super) fn read(row: &rusqlite::Row<'_>, index: usize) -> rusqlite::Result<Option<Intake>> {
    let raw: Option<String> = row.get(index)?;
    raw.map(|s| {
        serde_json::from_str(&s).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(
                index,
                rusqlite::types::Type::Text,
                Box::new(e),
            )
        })
    })
    .transpose()
}

pub(super) fn updated_intake(
    conn: &Connection,
    id: &str,
    index: Option<usize>,
    done: Option<bool>,
) -> Result<Option<Intake>, Response> {
    let item = conn
        .query_row(
            "SELECT intake_json FROM it_tickets WHERE it_ticket_id=?1",
            [id],
            |row| read(row, 0),
        )
        .optional()
        .map_err(|_| json_error(StatusCode::INTERNAL_SERVER_ERROR, "Could not load workflow"))?;
    let Some(mut intake) = item else {
        return Err(json_error(StatusCode::NOT_FOUND, "IT ticket not found"));
    };
    match (index, done) {
        (Some(i), Some(value)) => {
            let Some(step) = intake.as_mut().and_then(|v| v.steps.get_mut(i)) else {
                return Err(json_error(
                    StatusCode::BAD_REQUEST,
                    "Unknown IT workflow step",
                ));
            };
            step.done = value;
        }
        (None, None) => {}
        _ => {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "Specify a step and its completion status",
            ))
        }
    }
    Ok(intake)
}
