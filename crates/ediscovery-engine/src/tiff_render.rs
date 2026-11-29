//! Pure-Rust 300 DPI single-page 1-bit bi-level TIFF 6.0 renderer for eDiscovery production images.
//! Uses real TrueType fonts via `ab_glyph` (Liberation Sans = Arial metric-compatible Relativity
//! default, Liberation Serif = Times New Roman, Liberation Mono = Courier New), supporting
//! configurable branding font size (8-30pt) and up to 4 stacked lines of confidentiality stamping.

use crate::DocumentRecord;
use ab_glyph::{Font, FontVec, PxScale, ScaleFont};

const WIDTH: usize = 2550; // 8.5 in @ 300 DPI
const HEIGHT: usize = 3300; // 11.0 in @ 300 DPI
const ROW_BYTES: usize = WIDTH.div_ceil(8); // 319 bytes/row

struct Canvas {
    // 1-bit WhiteIsZero (0 = white, 1 = black)
    buf: Vec<u8>,
}

impl Canvas {
    fn new() -> Self {
        Self {
            buf: vec![0u8; ROW_BYTES * HEIGHT],
        }
    }

    #[inline]
    fn set_px(&mut self, x: usize, y: usize) {
        if x < WIDTH && y < HEIGHT {
            let idx = y * ROW_BYTES + (x >> 3);
            self.buf[idx] |= 0x80 >> (x & 7);
        }
    }

    fn fill_rect(&mut self, x: usize, y: usize, w: usize, h: usize) {
        for dy in 0..h {
            for dx in 0..w {
                self.set_px(x + dx, y + dy);
            }
        }
    }

    fn stroke_rect(&mut self, x: usize, y: usize, w: usize, h: usize, thickness: usize) {
        self.fill_rect(x, y, w, thickness);
        self.fill_rect(x, y + h.saturating_sub(thickness), w, thickness);
        self.fill_rect(x, y, thickness, h);
        self.fill_rect(x + w.saturating_sub(thickness), y, thickness, h);
    }

    /// Measure pixel width of `text` using a TrueType `FontVec` at `pt_size` (300 DPI).
    fn measure_ttf(font: &FontVec, text: &str, pt_size: f32) -> f32 {
        let px_scale = PxScale::from(pt_size * 300.0 / 72.0);
        let scaled = font.as_scaled(px_scale);
        let mut x = 0.0f32;
        let mut prev = None;
        for ch in text.chars() {
            let gid = scaled.glyph_id(ch);
            if let Some(p) = prev {
                x += scaled.kern(p, gid);
            }
            x += scaled.h_advance(gid);
            prev = Some(gid);
        }
        x
    }

    /// Render crisp TrueType text at `(x, baseline_y)` using `ab_glyph` at 300 DPI.
    fn draw_ttf(&mut self, font: &FontVec, text: &str, x: f32, baseline_y: f32, pt_size: f32, max_x: f32) {
        let px_scale = PxScale::from(pt_size * 300.0 / 72.0);
        let scaled = font.as_scaled(px_scale);
        let mut cursor_x = x;
        let mut prev = None;
        for ch in text.chars() {
            let gid = scaled.glyph_id(ch);
            if let Some(p) = prev {
                cursor_x += scaled.kern(p, gid);
            }
            let adv = scaled.h_advance(gid);
            if cursor_x + adv > max_x {
                break;
            }
            let glyph = gid.with_scale_and_position(px_scale, ab_glyph::point(cursor_x, baseline_y));
            if let Some(outlined) = font.outline_glyph(glyph) {
                let bounds = outlined.px_bounds();
                outlined.draw(|gx, gy, cov| {
                    if cov >= 0.42 {
                        let px = bounds.min.x as i32 + gx as i32;
                        let py = bounds.min.y as i32 + gy as i32;
                        if px >= 0 && py >= 0 {
                            self.set_px(px as usize, py as usize);
                        }
                    }
                });
            }
            cursor_x += adv;
            prev = Some(gid);
        }
    }

    /// Fallback 5x7 bitmap draw (only used if no system TrueType fonts are present, e.g., minimal CI).
    fn draw_fallback(&mut self, s: &str, x: usize, y: usize, scale: usize) {
        let adv = 6 * scale;
        let mut cx = x;
        for ch in s.chars() {
            if cx + 5 * scale >= WIDTH.saturating_sub(80) {
                break;
            }
            let rows = glyph_5x7(ch);
            for (ry, &bits) in rows.iter().enumerate() {
                for rx in 0..5 {
                    if (bits & (1 << (4 - rx))) != 0 {
                        self.fill_rect(cx + rx * scale, y + ry * scale, scale, scale);
                    }
                }
            }
            cx += adv;
        }
    }

    /// Encode as standard little-endian uncompressed 1-bit bi-level TIFF 6.0 (WhiteIsZero, 300 DPI).
    fn to_tiff_bytes(&self) -> Vec<u8> {
        let img_offset: u32 = 8;
        let img_len = self.buf.len() as u32;
        let xres_offset: u32 = img_offset + img_len;
        let yres_offset: u32 = xres_offset + 8;
        let ifd_offset: u32 = yres_offset + 8;

        let mut out = Vec::with_capacity(self.buf.len() + 256);
        out.extend_from_slice(b"II");
        out.extend_from_slice(&42u16.to_le_bytes());
        out.extend_from_slice(&ifd_offset.to_le_bytes());
        out.extend_from_slice(&self.buf);

        // 300 / 1 DPI
        out.extend_from_slice(&300u32.to_le_bytes());
        out.extend_from_slice(&1u32.to_le_bytes());
        out.extend_from_slice(&300u32.to_le_bytes());
        out.extend_from_slice(&1u32.to_le_bytes());

        let entries: [(u16, u16, u32, u32); 12] = [
            (256, 4, 1, WIDTH as u32),
            (257, 4, 1, HEIGHT as u32),
            (258, 3, 1, 1),
            (259, 3, 1, 1),
            (262, 3, 1, 0),
            (273, 4, 1, img_offset),
            (277, 3, 1, 1),
            (278, 4, 1, HEIGHT as u32),
            (279, 4, 1, img_len),
            (282, 5, 1, xres_offset),
            (283, 5, 1, yres_offset),
            (296, 3, 1, 2),
        ];

        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        for (tag, typ, count, val) in entries {
            out.extend_from_slice(&tag.to_le_bytes());
            out.extend_from_slice(&typ.to_le_bytes());
            out.extend_from_slice(&count.to_le_bytes());
            out.extend_from_slice(&val.to_le_bytes());
        }
        out.extend_from_slice(&0u32.to_le_bytes());
        out
    }

    /// Encode the exact same 300 DPI 1-bit raster as a browser-native BMP (`image/bmp`) for live preview.
    fn to_bmp_bytes(&self) -> Vec<u8> {
        let bmp_row_bytes = (ROW_BYTES + 3) & !3; // 4-byte aligned rows (320 bytes/row)
        let pixel_size = (bmp_row_bytes * HEIGHT) as u32;
        let header_size: u32 = 14 + 40 + 8; // BITMAPFILEHEADER + BITMAPINFOHEADER + 2-color palette
        let file_size = header_size + pixel_size;

        let mut out = Vec::with_capacity(file_size as usize);
        // BITMAPFILEHEADER (14 bytes)
        out.extend_from_slice(b"BM");
        out.extend_from_slice(&file_size.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&header_size.to_le_bytes());

        // BITMAPINFOHEADER (40 bytes) — negative height = top-down scanlines
        out.extend_from_slice(&40u32.to_le_bytes());
        out.extend_from_slice(&(WIDTH as i32).to_le_bytes());
        out.extend_from_slice(&(-(HEIGHT as i32)).to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes()); // planes
        out.extend_from_slice(&1u16.to_le_bytes()); // 1 bpp
        out.extend_from_slice(&0u32.to_le_bytes()); // BI_RGB (uncompressed)
        out.extend_from_slice(&pixel_size.to_le_bytes());
        out.extend_from_slice(&11811i32.to_le_bytes()); // 300 DPI in px/meter
        out.extend_from_slice(&11811i32.to_le_bytes());
        out.extend_from_slice(&2u32.to_le_bytes()); // colors used
        out.extend_from_slice(&0u32.to_le_bytes());

        // 2-color palette matching WhiteIsZero: 0 = White (0xFFFFFF), 1 = Black (0x000000)
        out.extend_from_slice(&[255, 255, 255, 0]);
        out.extend_from_slice(&[0, 0, 0, 0]);

        let pad = bmp_row_bytes - ROW_BYTES;
        for y in 0..HEIGHT {
            let start = y * ROW_BYTES;
            out.extend_from_slice(&self.buf[start..start + ROW_BYTES]);
            for _ in 0..pad {
                out.push(0);
            }
        }
        out
    }
}

fn load_font_candidates(paths: &[&str]) -> Option<FontVec> {
    for p in paths {
        if let Ok(bytes) = std::fs::read(p) {
            if let Ok(f) = FontVec::try_from_vec(bytes) {
                return Some(f);
            }
        }
    }
    None
}

fn load_branding_fonts(font_family: &str) -> (Option<FontVec>, Option<FontVec>) {
    let key = font_family.trim().to_ascii_lowercase();
    let (reg_paths, bold_paths): (&[&str], &[&str]) = if key.contains("times") || key.contains("serif") {
        (
            &[
                "/usr/share/fonts/truetype/liberation/LiberationSerif-Regular.ttf",
                "/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf",
                "C:\\Windows\\Fonts\\times.ttf",
            ],
            &[
                "/usr/share/fonts/truetype/liberation/LiberationSerif-Bold.ttf",
                "/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf",
                "C:\\Windows\\Fonts\\timesbd.ttf",
            ],
        )
    } else if key.contains("courier") || key.contains("mono") {
        (
            &[
                "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf",
                "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
                "C:\\Windows\\Fonts\\cour.ttf",
            ],
            &[
                "/usr/share/fonts/truetype/liberation/LiberationMono-Bold.ttf",
                "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf",
                "C:\\Windows\\Fonts\\courbd.ttf",
            ],
        )
    } else {
        // Default: Arial / Liberation Sans (Relativity standard)
        (
            &[
                "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
                "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
                "C:\\Windows\\Fonts\\arial.ttf",
            ],
            &[
                "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
                "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
                "C:\\Windows\\Fonts\\arialbd.ttf",
            ],
        )
    };
    let reg = load_font_candidates(reg_paths);
    let bold = load_font_candidates(bold_paths).or_else(|| load_font_candidates(reg_paths));
    (reg, bold)
}

fn render_production_canvas(
    doc: &DocumentRecord,
    prod_bates: &str,
    conf_stamp: &str,
    stamp_font: &str,
    stamp_font_size: i64,
    slipsheet_reason: &str,
    text: &str,
) -> Canvas {
    let mut c = Canvas::new();
    let (body_font, stamp_bold) = load_branding_fonts(stamp_font);
    let (sans_reg, sans_bold) = load_branding_fonts("Arial");
    let doc_reg = sans_reg.as_ref().or(body_font.as_ref());
    let doc_bold = sans_bold.as_ref().or(stamp_bold.as_ref());

    let left = 150.0f32;
    let right = (WIDTH - 150) as f32;
    let stamp_pt = (stamp_font_size.clamp(8, 30)) as f32;

    // Render ONLY the document's own native content (never inject internal Matter #, Custodian, or archive paths).
    let mut y = 170.0f32;
    let is_email = matches!(
        doc.file_ext.to_ascii_lowercase().as_str(),
        "eml" | "msg" | "mbox" | "pst"
    );
    if is_email {
        if let Some(fb) = doc_bold {
            c.draw_ttf(fb, &doc.subject, left, y, 12.0, right);
        } else {
            c.draw_fallback(&doc.subject, left as usize, 140, 4);
        }
        y += 42.0;
        c.fill_rect(left as usize, y as usize, (right - left) as usize, 2);
        y += 50.0;
        let email_headers = [
            format!("From: {}", doc.author),
            format!("Date: {}", doc.sent_date),
        ];
        for line in &email_headers {
            if let Some(fr) = doc_reg {
                c.draw_ttf(fr, line, left, y, 10.0, right);
            } else {
                c.draw_fallback(line, left as usize, (y - 30.0) as usize, 3);
            }
            y += 46.0;
        }
        c.fill_rect(left as usize, (y - 10.0) as usize, (right - left) as usize, 2);
        y += 52.0;
    }

    // Reserve bottom endorsement zone cleanly only when Bates or Confidentiality stamps are requested
    let has_endorsements = !prod_bates.trim().is_empty() || !conf_stamp.trim().is_empty();
    let conf_lines: Vec<String> = conf_stamp
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .take(4)
        .collect();
    let line_step = (stamp_pt * 300.0 / 72.0) * 1.25;
    let footer_h = (conf_lines.len().max(1) as f32 * line_step) + 120.0;
    let footer_rule_y = if has_endorsements {
        ((HEIGHT as f32) - footer_h).clamp(2600.0, 3060.0)
    } else {
        (HEIGHT - 120) as f32
    };

    // Document Body (or Slipsheet Placeholder)
    if !slipsheet_reason.is_empty() {
        let box_y = 920usize;
        c.stroke_rect(260, box_y, WIDTH - 520, 420, 4);
        if let Some(fb) = doc_bold {
            c.draw_ttf(fb, "NATIVE FILE SLIPSHEET", 360.0, (box_y + 120) as f32, 16.0, right - 120.0);
        }
        if let Some(fr) = doc_reg {
            c.draw_ttf(fr, slipsheet_reason, 360.0, (box_y + 210) as f32, 11.0, right - 120.0);
            let native_ref = format!("Produced Native: NATIVES/{}.{}", prod_bates, doc.file_ext);
            c.draw_ttf(fr, &native_ref, 360.0, (box_y + 290) as f32, 11.0, right - 120.0);
        }
    } else {
        let body_max_y = footer_rule_y - 60.0;
        for raw_line in text.lines() {
            if y >= body_max_y {
                break;
            }
            let clean: String = raw_line
                .chars()
                .map(|ch| if ch.is_ascii() && !ch.is_control() { ch } else { ' ' })
                .collect();
            if clean.trim().is_empty() {
                y += 38.0;
                continue;
            }
            for chunk in clean.as_bytes().chunks(90) {
                if y >= body_max_y {
                    break;
                }
                let s = String::from_utf8_lossy(chunk);
                if let Some(fr) = doc_reg {
                    c.draw_ttf(fr, &s, left, y, 10.5, right);
                } else {
                    c.draw_fallback(&s, left as usize, (y - 28.0) as usize, 3);
                }
                y += 50.0;
            }
        }
    }

    if has_endorsements {
        // Crisp bottom endorsement rule
        c.fill_rect(left as usize, footer_rule_y as usize, (right - left) as usize, 2);

        // Bottom-Left: Up to 4 stacked lines of Confidentiality Endorsement in selected TrueType font & size
        let bottom_margin_y = (HEIGHT - 95) as f32;
        let num_conf = conf_lines.len();
        for (idx, line) in conf_lines.iter().enumerate() {
            let lines_from_bottom = (num_conf - 1 - idx) as f32;
            let ly = bottom_margin_y - lines_from_bottom * line_step;
            if let Some(fb) = stamp_bold.as_ref() {
                c.draw_ttf(fb, line, left, ly, stamp_pt, right - 600.0);
            } else {
                c.draw_fallback(line, left as usize, (ly - 30.0) as usize, 4);
            }
        }

        // Bottom-Right: Clean Relativity-style right-aligned Bates Stamp in selected TrueType font & size
        if !prod_bates.trim().is_empty() {
            if let Some(fb) = stamp_bold.as_ref() {
                let w = Canvas::measure_ttf(fb, prod_bates, stamp_pt);
                let bx = (right - w).max(left + 400.0);
                c.draw_ttf(fb, prod_bates, bx, bottom_margin_y, stamp_pt, right + 20.0);
            } else {
                c.draw_fallback(prod_bates, WIDTH - 640, (bottom_margin_y - 30.0) as usize, 5);
            }
        }
    }

    c
}

pub fn build_stamped_production_tiff(
    doc: &DocumentRecord,
    prod_bates: &str,
    conf_stamp: &str,
    stamp_font: &str,
    stamp_font_size: i64,
    slipsheet_reason: &str,
    text: &str,
) -> Vec<u8> {
    render_production_canvas(doc, prod_bates, conf_stamp, stamp_font, stamp_font_size, slipsheet_reason, text)
        .to_tiff_bytes()
}

/// Renders a clean, unstamped 300 DPI TIFF (pre-production review image) and exact-match BMP preview.
/// Bates & confidentiality endorsements are ONLY applied during a Production run.
pub fn build_document_tiff_and_preview(
    doc: &DocumentRecord,
    text: &str,
) -> (Vec<u8>, Vec<u8>) {
    let c = render_production_canvas(doc, "", "", "Arial", 10, "", text);
    (c.to_tiff_bytes(), c.to_bmp_bytes())
}

/// Minimal fallback 5x7 glyph table (only used when no system TrueType fonts are installed).
fn glyph_5x7(ch: char) -> [u8; 7] {
    match ch.to_ascii_uppercase() {
        'A' => [0b01110, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001],
        'B' => [0b11110, 0b10001, 0b10001, 0b11110, 0b10001, 0b10001, 0b11110],
        'C' => [0b01110, 0b10001, 0b10000, 0b10000, 0b10000, 0b10001, 0b01110],
        'D' => [0b11100, 0b10010, 0b10001, 0b10001, 0b10001, 0b10010, 0b11100],
        'E' => [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b11111],
        'F' => [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b10000],
        'G' => [0b01110, 0b10001, 0b10000, 0b10111, 0b10001, 0b10001, 0b01110],
        'H' => [0b10001, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001],
        'I' => [0b01110, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
        'J' => [0b00111, 0b00010, 0b00010, 0b00010, 0b10010, 0b10010, 0b01100],
        'K' => [0b10001, 0b10010, 0b10100, 0b11000, 0b10100, 0b10010, 0b10001],
        'L' => [0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b11111],
        'M' => [0b10001, 0b11011, 0b10101, 0b10101, 0b10001, 0b10001, 0b10001],
        'N' => [0b10001, 0b11001, 0b10101, 0b10011, 0b10001, 0b10001, 0b10001],
        'O' => [0b01110, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
        'P' => [0b11110, 0b10001, 0b10001, 0b11110, 0b10000, 0b10000, 0b10000],
        'Q' => [0b01110, 0b10001, 0b10001, 0b10001, 0b10101, 0b10010, 0b01101],
        'R' => [0b11110, 0b10001, 0b10001, 0b11110, 0b10100, 0b10010, 0b10001],
        'S' => [0b01111, 0b10000, 0b10000, 0b01110, 0b00001, 0b00001, 0b11110],
        'T' => [0b11111, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100],
        'U' => [0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
        'V' => [0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01010, 0b00100],
        'W' => [0b10001, 0b10001, 0b10001, 0b10101, 0b10101, 0b11011, 0b10001],
        'X' => [0b10001, 0b10001, 0b01010, 0b00100, 0b01010, 0b10001, 0b10001],
        'Y' => [0b10001, 0b10001, 0b01010, 0b00100, 0b00100, 0b00100, 0b00100],
        'Z' => [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b10000, 0b11111],
        '0' => [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110],
        '1' => [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
        '2' => [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111],
        '3' => [0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110],
        '4' => [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
        '5' => [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
        '6' => [0b01110, 0b10000, 0b11110, 0b10001, 0b10001, 0b10001, 0b01110],
        '7' => [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
        '8' => [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
        '9' => [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100],
        '-' => [0b00000, 0b00000, 0b00000, 0b11111, 0b00000, 0b00000, 0b00000],
        '_' => [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b11111],
        '.' => [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b01100, 0b01100],
        ':' => [0b00000, 0b00100, 0b00100, 0b00000, 0b00100, 0b00100, 0b00000],
        '/' => [0b00001, 0b00010, 0b00010, 0b00100, 0b01000, 0b01000, 0b10000],
        _ => [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000],
    }
}
