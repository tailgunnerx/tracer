//! Search term reports: for a list of search terms, how many documents each one hits, how many
//! only that term hits, and how many that is once whole families are counted. Reports are saved
//! per matter with their last result so the counts can be printed or compared later.

use std::collections::{HashMap, HashSet};

use anyhow::{anyhow, Result};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tantivy::query::QueryParser;
use tantivy::schema::Value;
use tantivy::{ReloadPolicy, TantivyDocument, Term};
use uuid::Uuid;

use crate::VaultEngine;

/// Most terms one report may hold.
pub const MAX_STR_TERMS: usize = 200;
/// Longest single term, in characters.
pub const MAX_STR_TERM_LEN: usize = 500;
/// Most saved reports per matter.
pub const MAX_STR_REPORTS: usize = 100;

pub(crate) fn init_search_term_report_schema(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS search_term_reports (
            report_id TEXT PRIMARY KEY,
            matter_code TEXT NOT NULL,
            name TEXT NOT NULL,
            terms_json TEXT NOT NULL,
            published_only INTEGER NOT NULL DEFAULT 1,
            result_json TEXT NOT NULL DEFAULT '',
            run_at TEXT NOT NULL DEFAULT '',
            created_by TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_str_matter ON search_term_reports(matter_code, updated_at);
        "#,
    )?;
    Ok(())
}

/// The counts for one search term.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TermHit {
    pub term: String,
    /// Documents that contain the term.
    pub docs_with_hits: usize,
    /// Documents that contain this term and none of the other terms in the report.
    pub exclusive: usize,
    /// Documents with hits plus every other document in the same family.
    pub with_family: usize,
    /// Set when the term could not be read as a search (the counts are then 0).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// The result of running a report.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct StrRun {
    /// Documents in the searched set.
    pub total_docs: usize,
    /// Documents that hit at least one term.
    pub docs_any_hit: usize,
    /// Same, counting whole families.
    pub docs_any_hit_family: usize,
    pub rows: Vec<TermHit>,
}

/// A saved report with its last result.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchTermReport {
    pub report_id: String,
    pub matter_code: String,
    pub name: String,
    pub terms: Vec<String>,
    /// True: only documents published to Review. False: every document in the matter.
    pub published_only: bool,
    pub result: StrRun,
    /// Empty until the first run.
    pub run_at: String,
    pub created_by: String,
    pub created_at: String,
    pub updated_at: String,
}

/// Trim, drop blanks and repeats (ignoring case), and reject lists that are too long.
pub fn clean_terms(raw: &[String]) -> Result<Vec<String>> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for t in raw {
        let t = t.trim();
        if t.is_empty() || !seen.insert(t.to_lowercase()) {
            continue;
        }
        if t.chars().count() > MAX_STR_TERM_LEN {
            return Err(anyhow!("A search term is longer than {MAX_STR_TERM_LEN} characters."));
        }
        out.push(t.to_string());
    }
    if out.is_empty() {
        return Err(anyhow!("Enter at least one search term."));
    }
    if out.len() > MAX_STR_TERMS {
        return Err(anyhow!("A report can hold at most {MAX_STR_TERMS} terms."));
    }
    Ok(out)
}

/// Pure counting step. `universe` maps every searched doc_id to its family id ("" when it has none).
/// `hits[i]` is the documents term `i` matched, or the reason it could not be searched.
pub fn compute_rows(
    terms: &[String],
    hits: &[std::result::Result<HashSet<String>, String>],
    universe: &HashMap<String, String>,
) -> StrRun {
    let sets: Vec<HashSet<&String>> = hits
        .iter()
        .map(|h| match h {
            Ok(ids) => ids.iter().filter(|id| universe.contains_key(*id)).collect(),
            Err(_) => HashSet::new(),
        })
        .collect();

    let mut by_family: HashMap<&str, Vec<&String>> = HashMap::new();
    for (id, fam) in universe {
        if !fam.is_empty() {
            by_family.entry(fam.as_str()).or_default().push(id);
        }
    }
    let with_family = |set: &HashSet<&String>| -> usize {
        let mut all: HashSet<&String> = set.clone();
        for id in set {
            let fam = universe.get(*id).map(String::as_str).unwrap_or("");
            if let Some(members) = by_family.get(fam).filter(|_| !fam.is_empty()) {
                all.extend(members.iter().copied());
            }
        }
        all.len()
    };

    // How many terms hit each document, so "exclusive" is a lookup.
    let mut hit_count: HashMap<&String, usize> = HashMap::new();
    for s in &sets {
        for id in s {
            *hit_count.entry(*id).or_insert(0) += 1;
        }
    }

    let rows = terms
        .iter()
        .enumerate()
        .map(|(i, term)| TermHit {
            term: term.clone(),
            docs_with_hits: sets[i].len(),
            exclusive: sets[i].iter().filter(|id| hit_count.get(**id) == Some(&1)).count(),
            with_family: with_family(&sets[i]),
            error: hits[i].as_ref().err().cloned(),
        })
        .collect();

    let any: HashSet<&String> = sets.iter().flat_map(|s| s.iter().copied()).collect();
    StrRun {
        total_docs: universe.len(),
        docs_any_hit: any.len(),
        docs_any_hit_family: with_family(&any),
        rows,
    }
}

impl VaultEngine {
    /// Run `terms` against one matter without saving anything.
    pub fn search_term_report_run(&self, matter_code: &str, terms: &[String], published_only: bool) -> Result<StrRun> {
        let terms = clean_terms(terms)?;
        let matter = matter_code.trim();

        let reader = self
            .index
            .reader_builder()
            .reload_policy(ReloadPolicy::Manual)
            .try_into()?;
        reader.reload()?;
        let searcher = reader.searcher();
        let parser = QueryParser::for_index(
            &self.index,
            vec![self.fields.filename, self.fields.subject, self.fields.custodian, self.fields.body],
        );

        let mut hits = Vec::with_capacity(terms.len());
        for term in &terms {
            let parsed = match parser.parse_query(term) {
                Ok(q) => q,
                Err(_) => {
                    hits.push(Err("This term is not a valid search. Check quotes and brackets.".to_string()));
                    continue;
                }
            };
            let scoped: Box<dyn tantivy::query::Query> = Box::new(tantivy::query::BooleanQuery::new(vec![
                (tantivy::query::Occur::Must, parsed),
                (
                    tantivy::query::Occur::Must,
                    Box::new(tantivy::query::TermQuery::new(
                        Term::from_field_text(self.fields.matter_code, matter),
                        tantivy::schema::IndexRecordOption::Basic,
                    )),
                ),
            ]));
            let addrs = searcher.search(&scoped, &tantivy::collector::DocSetCollector)?;
            let mut ids = HashSet::with_capacity(addrs.len());
            for addr in addrs {
                let d: TantivyDocument = searcher.doc(addr)?;
                if let Some(s) = d.get_first(self.fields.doc_id).and_then(|v| v.as_str()) {
                    ids.insert(s.to_string());
                }
            }
            hits.push(Ok(ids));
        }

        let universe: HashMap<String, String> = {
            let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
            let sql = if published_only {
                "SELECT doc_id, COALESCE(family_id, '') FROM documents WHERE matter_code = ?1 AND published_to_review = 1"
            } else {
                "SELECT doc_id, COALESCE(family_id, '') FROM documents WHERE matter_code = ?1"
            };
            let mut stmt = conn.prepare(sql)?;
            let rows = stmt.query_map(params![matter], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            rows.collect::<std::result::Result<_, _>>()?
        };
        Ok(compute_rows(&terms, &hits, &universe))
    }

    /// Saved reports for a matter, most recently changed first.
    pub fn search_term_reports(&self, matter_code: &str) -> Result<Vec<SearchTermReport>> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let mut stmt = conn.prepare(&format!("{SELECT_REPORT} WHERE matter_code = ?1 ORDER BY updated_at DESC, report_id"))?;
        let rows = stmt.query_map(params![matter_code.trim()], read_report)?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn search_term_report(&self, matter_code: &str, report_id: &str) -> Result<Option<SearchTermReport>> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        load_report(&conn, matter_code, report_id)
    }

    /// Create a report (`report_id` None) or change one, then run it and keep the result.
    pub fn save_search_term_report(
        &self,
        matter_code: &str,
        report_id: Option<&str>,
        name: &str,
        terms: &[String],
        published_only: bool,
        user: &str,
    ) -> Result<SearchTermReport> {
        let name = name.trim();
        if name.is_empty() {
            return Err(anyhow!("Give the report a name."));
        }
        if name.chars().count() > 120 {
            return Err(anyhow!("The report name is longer than 120 characters."));
        }
        let terms = clean_terms(terms)?;
        let matter = matter_code.trim();
        let run = self.search_term_report_run(matter, &terms, published_only)?;
        let now = Utc::now().to_rfc3339();
        let terms_json = serde_json::to_string(&terms)?;
        let result_json = serde_json::to_string(&run)?;

        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let id = match report_id {
            Some(id) => {
                let n = conn.execute(
                    "UPDATE search_term_reports SET name = ?1, terms_json = ?2, published_only = ?3, result_json = ?4,
                         run_at = ?5, updated_at = ?5 WHERE report_id = ?6 AND matter_code = ?7",
                    params![name, terms_json, published_only as i64, result_json, now, id, matter],
                )?;
                if n == 0 {
                    return Err(anyhow!("Report not found."));
                }
                id.to_string()
            }
            None => {
                let count: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM search_term_reports WHERE matter_code = ?1",
                    params![matter],
                    |r| r.get(0),
                )?;
                if count as usize >= MAX_STR_REPORTS {
                    return Err(anyhow!("This matter already has {MAX_STR_REPORTS} saved reports. Delete one first."));
                }
                let id = format!("STR-{}", &Uuid::new_v4().to_string()[..8].to_uppercase());
                conn.execute(
                    "INSERT INTO search_term_reports (report_id, matter_code, name, terms_json, published_only, result_json,
                         run_at, created_by, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?7, ?7)",
                    params![id, matter, name, terms_json, published_only as i64, result_json, now, user],
                )?;
                id
            }
        };
        load_report(&conn, matter, &id)?.ok_or_else(|| anyhow!("Report not found."))
    }

    pub fn delete_search_term_report(&self, matter_code: &str, report_id: &str) -> Result<bool> {
        let conn = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let n = conn.execute(
            "DELETE FROM search_term_reports WHERE report_id = ?1 AND matter_code = ?2",
            params![report_id, matter_code.trim()],
        )?;
        Ok(n > 0)
    }
}

const SELECT_REPORT: &str = "SELECT report_id, matter_code, name, terms_json, published_only, result_json, run_at,
    created_by, created_at, updated_at FROM search_term_reports";

fn read_report(r: &rusqlite::Row<'_>) -> rusqlite::Result<SearchTermReport> {
    let terms_json: String = r.get(3)?;
    let result_json: String = r.get(5)?;
    Ok(SearchTermReport {
        report_id: r.get(0)?,
        matter_code: r.get(1)?,
        name: r.get(2)?,
        terms: serde_json::from_str(&terms_json).unwrap_or_default(),
        published_only: r.get::<_, i64>(4)? != 0,
        result: serde_json::from_str(&result_json).unwrap_or_default(),
        run_at: r.get(6)?,
        created_by: r.get(7)?,
        created_at: r.get(8)?,
        updated_at: r.get(9)?,
    })
}

fn load_report(conn: &Connection, matter_code: &str, report_id: &str) -> Result<Option<SearchTermReport>> {
    Ok(conn
        .query_row(
            &format!("{SELECT_REPORT} WHERE report_id = ?1 AND matter_code = ?2"),
            params![report_id, matter_code.trim()],
            read_report,
        )
        .optional()?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(v: &[&str]) -> HashSet<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn counts_hits_exclusive_hits_and_families() {
        // Docs a1+a2 are one family, b1 stands alone, c1+c2 are another family.
        let universe: HashMap<String, String> = [("a1", "A"), ("a2", "A"), ("b1", ""), ("c1", "C"), ("c2", "C")]
            .iter()
            .map(|(d, f)| (d.to_string(), f.to_string()))
            .collect();
        let terms = vec!["x".to_string(), "y".to_string(), "bad".to_string()];
        let hits = vec![
            Ok(ids(&["a1", "b1", "gone"])), // "gone" is outside the searched set and is ignored
            Ok(ids(&["b1", "c1"])),
            Err("not valid".to_string()),
        ];
        let run = compute_rows(&terms, &hits, &universe);
        assert_eq!(run.total_docs, 5);
        assert_eq!(run.rows[0].docs_with_hits, 2);
        assert_eq!(run.rows[0].exclusive, 1); // a1 only; b1 also hits y
        assert_eq!(run.rows[0].with_family, 3); // a1, a2 (family), b1
        assert_eq!(run.rows[1].docs_with_hits, 2);
        assert_eq!(run.rows[1].exclusive, 1); // c1 only
        assert_eq!(run.rows[1].with_family, 3); // b1, c1, c2
        assert_eq!(run.rows[2].docs_with_hits, 0);
        assert!(run.rows[2].error.is_some());
        assert_eq!(run.docs_any_hit, 3); // a1, b1, c1
        assert_eq!(run.docs_any_hit_family, 5);
    }

    #[test]
    fn saved_reports_run_against_the_real_index() {
        let dir = std::env::temp_dir().join(format!("tracer-str-test-{}", Uuid::new_v4()));
        let engine = VaultEngine::open(&dir).unwrap();
        engine
            .ingest_files("1", "MTR-S", "ops@example.com", "Test", vec![
                ("a.txt".into(), b"The merger was approved and the budget was cut.".to_vec()),
                ("b.txt".into(), b"A budget review for the quarter.".to_vec()),
                ("c.txt".into(), b"Lunch plans for Friday.".to_vec()),
            ])
            .unwrap();
        let terms = vec!["merger".to_string(), "budget".to_string(), "\"unclosed".to_string()];
        let run = engine.search_term_report_run("MTR-S", &terms, false).unwrap();
        assert_eq!(run.total_docs, 3);
        assert_eq!(run.rows[0].docs_with_hits, 1);
        assert_eq!(run.rows[1].docs_with_hits, 2);
        assert_eq!(run.rows[1].exclusive, 1); // b.txt only; a.txt also hits "merger"
        assert_eq!(run.docs_any_hit, 2);
        // Another matter sees none of it.
        assert_eq!(engine.search_term_report_run("MTR-OTHER", &terms, false).unwrap().total_docs, 0);

        // Nothing is published to Review yet, so the Review set is empty.
        assert_eq!(engine.search_term_report_run("MTR-S", &terms, true).unwrap().total_docs, 0);

        let saved = engine.save_search_term_report("MTR-S", None, "Deal terms", &terms[..2], false, "pat@example.com").unwrap();
        assert_eq!(saved.terms.len(), 2);
        assert_eq!(saved.result.docs_any_hit, 2);
        assert!(!saved.run_at.is_empty());
        let again = engine.save_search_term_report("MTR-S", Some(&saved.report_id), "Deal terms v2", &terms[..1], false, "pat@example.com").unwrap();
        assert_eq!(again.report_id, saved.report_id);
        assert_eq!(again.result.rows.len(), 1);
        assert_eq!(engine.search_term_reports("MTR-S").unwrap().len(), 1);
        assert!(engine.search_term_reports("MTR-OTHER").unwrap().is_empty());
        assert!(engine.search_term_report("MTR-OTHER", &saved.report_id).unwrap().is_none());
        assert!(!engine.delete_search_term_report("MTR-OTHER", &saved.report_id).unwrap());
        assert!(engine.delete_search_term_report("MTR-S", &saved.report_id).unwrap());
        assert!(engine.save_search_term_report("MTR-S", None, "  ", &terms, false, "x").is_err());
    }

    #[test]
    fn terms_are_cleaned_and_limited() {
        let t = clean_terms(&[" Enron ".into(), "enron".into(), "".into(), "\"write off\"".into()]).unwrap();
        assert_eq!(t, vec!["Enron".to_string(), "\"write off\"".to_string()]);
        assert!(clean_terms(&["  ".into()]).is_err());
        assert!(clean_terms(&vec!["a".repeat(MAX_STR_TERM_LEN + 1)]).is_err());
        let many: Vec<String> = (0..=MAX_STR_TERMS).map(|i| format!("t{i}")).collect();
        assert!(clean_terms(&many).is_err());
    }
}
