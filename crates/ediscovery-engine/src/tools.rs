//! Outside programs that ingest relies on, and whether this machine has them.
//!
//! Ingest shells out to a few well-known open-source tools (for Outlook PSTs, `.msg`
//! files, archives, EnCase images and OCR). If one is missing, files that need it are
//! set aside as errors. This module lets the server say so up front instead.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// One outside program, what it is used for, and whether it was found.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ToolStatus {
    pub program: String,
    /// Plain-language purpose, for example "Outlook PST/OST mailboxes".
    pub purpose: String,
    /// File extensions (lowercase, no dot) that cannot be read without it. Empty when it
    /// only improves a feature (for example OCR of scanned PDFs).
    pub extensions: Vec<String>,
    /// Debian/Ubuntu package that provides it, matching `scripts/install.sh`.
    pub package: String,
    pub installed: bool,
}

struct ToolSpec {
    program: &'static str,
    purpose: &'static str,
    extensions: &'static [&'static str],
    package: &'static str,
}

const TOOLS: &[ToolSpec] = &[
    ToolSpec {
        program: "readpst",
        purpose: "Outlook PST/OST mailboxes",
        extensions: &["pst", "ost"],
        package: "pst-utils",
    },
    ToolSpec {
        program: "7z",
        purpose: "7z, RAR and other archives",
        extensions: &["7z", "rar", "cab", "iso", "xz", "txz", "bz2", "tbz2", "zst"],
        package: "p7zip-full",
    },
    ToolSpec {
        program: "msgconvert",
        purpose: "Outlook .msg messages",
        extensions: &["msg"],
        package: "libemail-outlook-message-perl",
    },
    ToolSpec {
        program: "tsk_recover",
        purpose: "EnCase forensic images",
        extensions: &["e01", "l01"],
        package: "sleuthkit ewf-tools",
    },
    ToolSpec {
        program: "pdftotext",
        purpose: "text from PDFs",
        extensions: &[],
        package: "poppler-utils",
    },
    ToolSpec {
        program: "tesseract",
        purpose: "OCR of scanned PDFs and images",
        extensions: &[],
        package: "tesseract-ocr tesseract-ocr-eng",
    },
];

/// True when `program` exists in any of `dirs` (also trying the Windows executable suffixes).
fn found_in_dirs(program: &str, dirs: impl IntoIterator<Item = PathBuf>, suffixes: &[String]) -> bool {
    dirs.into_iter().any(|dir| {
        std::iter::once(String::new())
            .chain(suffixes.iter().cloned())
            .any(|suffix| is_file(&dir.join(format!("{program}{suffix}"))))
    })
}

fn is_file(p: &Path) -> bool {
    p.metadata().map(|m| m.is_file()).unwrap_or(false)
}

fn on_path(program: &str) -> bool {
    let dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    let suffixes: Vec<String> = if cfg!(windows) {
        std::env::var("PATHEXT")
            .unwrap_or_else(|_| ".EXE;.CMD;.BAT".into())
            .split(';')
            .filter(|s| !s.is_empty())
            .map(|s| s.to_ascii_lowercase())
            .collect()
    } else {
        Vec::new()
    };
    found_in_dirs(program, dirs, &suffixes)
}

/// Status of every outside program ingest can use, in a stable order.
pub fn processing_tools() -> Vec<ToolStatus> {
    TOOLS
        .iter()
        .map(|t| ToolStatus {
            program: t.program.into(),
            purpose: t.purpose.into(),
            extensions: t.extensions.iter().map(|e| (*e).into()).collect(),
            package: t.package.into(),
            installed: on_path(t.program),
        })
        .collect()
}

/// One log-ready line per missing program, or an empty list when everything is present.
pub fn missing_tool_warnings(tools: &[ToolStatus]) -> Vec<String> {
    tools
        .iter()
        .filter(|t| !t.installed)
        .map(|t| {
            format!(
                "`{}` is not installed, so {} cannot be processed. Install it with: apt install {}",
                t.program, t.purpose, t.package
            )
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_a_program_only_when_it_is_in_a_listed_folder() {
        let dir = std::env::temp_dir().join(format!("tracer-tools-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("fake-reader"), b"").unwrap();
        std::fs::write(dir.join("winlike.exe"), b"").unwrap();
        let empty = std::env::temp_dir().join(format!("tracer-tools-empty-{}", uuid::Uuid::new_v4()));

        assert!(found_in_dirs("fake-reader", [dir.clone()], &[]));
        assert!(!found_in_dirs("fake-reader", [empty.clone()], &[]));
        assert!(!found_in_dirs("missing-tool", [dir.clone()], &[]));
        // A folder named like a program is not a program.
        std::fs::create_dir_all(dir.join("a-folder")).unwrap();
        assert!(!found_in_dirs("a-folder", [dir.clone()], &[]));
        // Windows-style suffix lookup.
        assert!(found_in_dirs("winlike", [dir.clone()], &[".exe".to_string()]));
        assert!(!found_in_dirs("winlike", [dir.clone()], &[]));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn warnings_name_the_package_to_install() {
        let tools = vec![
            ToolStatus {
                program: "readpst".into(),
                purpose: "Outlook PST/OST mailboxes".into(),
                extensions: vec!["pst".into()],
                package: "pst-utils".into(),
                installed: false,
            },
            ToolStatus {
                program: "7z".into(),
                purpose: "archives".into(),
                extensions: vec![],
                package: "p7zip-full".into(),
                installed: true,
            },
        ];
        let w = missing_tool_warnings(&tools);
        assert_eq!(w.len(), 1);
        assert!(w[0].contains("readpst") && w[0].contains("apt install pst-utils"));
    }

    #[test]
    fn every_tool_has_a_package_and_purpose() {
        for t in processing_tools() {
            assert!(!t.package.is_empty() && !t.purpose.is_empty(), "{}", t.program);
        }
    }
}
