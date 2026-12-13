use std::{fs, path::Path, process::Command};
use uuid::Uuid;

type Extraction = (String, &'static str, &'static str);

pub(super) fn extract(bytes: &[u8]) -> Extraction {
    let dir = std::env::temp_dir().join(format!("tracer_pdf_{}", Uuid::new_v4()));
    if fs::create_dir(&dir).is_err() {
        return (String::new(), "QUEUED", "FAILED");
    }
    let pdf = dir.join("doc.pdf");
    let result = if fs::write(&pdf, bytes).is_ok() {
        read_pages(&pdf)
    } else {
        (String::new(), "QUEUED", "FAILED")
    };
    let _ = fs::remove_dir_all(dir);
    result
}

fn read_pages(pdf: &Path) -> Extraction {
    let info = Command::new("pdfinfo").env("LC_ALL", "C").arg(pdf).output();
    let pages = match info {
        Ok(out) if out.status.success() => String::from_utf8_lossy(&out.stdout)
            .lines()
            .find_map(|line| line.strip_prefix("Pages:")?.trim().parse::<u32>().ok()),
        Ok(out)
            if String::from_utf8_lossy(&out.stderr)
                .to_lowercase()
                .contains("password") =>
        {
            return (String::new(), "NOT_REQUIRED", "PASSWORD")
        }
        _ => None,
    };
    let Some(count) = pages.filter(|n| *n > 0) else {
        // An older deployment may have only pdftotext. Preserve available text,
        // but don't claim we checked every page for scans.
        return match Command::new("pdftotext")
            .arg("-layout")
            .arg(pdf)
            .arg("-")
            .output()
        {
            Ok(out) if out.status.success() && !out.stdout.is_empty() => (
                String::from_utf8_lossy(&out.stdout).trim().to_owned(),
                "QUEUED",
                "INCOMPLETE",
            ),
            Ok(out)
                if String::from_utf8_lossy(&out.stderr)
                    .to_lowercase()
                    .contains("password") =>
            {
                (String::new(), "NOT_REQUIRED", "PASSWORD")
            }
            _ => (String::new(), "QUEUED", "FAILED"),
        };
    };

    let mut text = String::new();
    let mut incomplete = false;
    let mut used_ocr = false;
    let mut missing_tool = false;
    // Each form feed terminates a page. Render only pages without a text layer,
    // including scans interleaved with digital pages. Keep one raster at a time.
    for first in (1..=count).step_by(16) {
        let last = first.saturating_add(15).min(count);
        let result = Command::new("pdftotext")
            .args(["-layout", "-f", &first.to_string(), "-l", &last.to_string()])
            .arg(pdf)
            .arg("-")
            .output();
        let chunk = result
            .ok()
            .filter(|out| out.status.success())
            .map(|out| String::from_utf8_lossy(&out.stdout).into_owned())
            .unwrap_or_default();
        let mut native = chunk.split('\u{c}');
        for page in first..=last {
            let embedded = native.next().unwrap_or_default().trim();
            let scanned;
            let content = if embedded.is_empty() {
                used_ocr = true;
                if missing_tool {
                    continue;
                }
                match ocr_page(pdf, page) {
                    Ok(output) => {
                        scanned = output;
                        scanned.trim()
                    }
                    Err(err) => {
                        incomplete = true;
                        missing_tool = err.kind() == std::io::ErrorKind::NotFound;
                        continue;
                    }
                }
            } else {
                embedded
            };
            if !content.is_empty() {
                if !text.is_empty() {
                    text.push_str("\n\n");
                }
                text.push_str(content);
            }
        }
    }
    let status = if missing_tool {
        "QUEUED"
    } else if text.is_empty() {
        "OCR_EMPTY"
    } else if used_ocr {
        "OCR_COMPLETED"
    } else {
        "NOT_REQUIRED"
    };
    let issue = if incomplete { "INCOMPLETE" } else { "" };
    (text, status, issue)
}

fn ocr_page(pdf: &Path, page: u32) -> std::io::Result<String> {
    let prefix = pdf.with_file_name(format!("page-{page}"));
    let image = prefix.with_extension("png");
    let number = page.to_string();
    let render = Command::new("pdftoppm")
        .args([
            "-f",
            &number,
            "-l",
            &number,
            "-singlefile",
            "-png",
            "-scale-to",
            "2400",
        ])
        .arg(pdf)
        .arg(&prefix)
        .output()?;
    if !render.status.success() {
        let _ = fs::remove_file(image);
        return Err(std::io::Error::other("PDF page rendering failed"));
    }
    let output = Command::new("tesseract")
        .arg(&image)
        .args(["stdout", "-l", "eng"])
        .output();
    let _ = fs::remove_file(image);
    let out = output?;
    if !out.status.success() {
        return Err(std::io::Error::other("PDF page OCR failed"));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}
