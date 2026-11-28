//! Pure-Rust single-page 1-bit bi-level TIFF 6.0 renderer for eDiscovery production images.
//! Renders crisp document text, header metadata, slipsheet placeholders, a pinned bottom-left
//! Confidentiality Endorsement, and a bordered bottom-right Bates Stamp Box.

use crate::DocumentRecord;

const WIDTH: usize = 1275; // 8.5 in @ 150 DPI
const HEIGHT: usize = 1650; // 11.0 in @ 150 DPI
const ROW_BYTES: usize = WIDTH.div_ceil(8); // 160 bytes/row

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

    fn draw_char(&mut self, ch: char, x: usize, y: usize, scale: usize, bold: bool) {
        let rows = glyph_5x7(ch);
        for (ry, &bits) in rows.iter().enumerate() {
            for rx in 0..5 {
                if (bits & (1 << (4 - rx))) != 0 {
                    let px = x + rx * scale;
                    let py = y + ry * scale;
                    self.fill_rect(px, py, scale, scale);
                    if bold {
                        self.fill_rect(px + 1, py, scale, scale);
                    }
                }
            }
        }
    }

    fn draw_text(&mut self, s: &str, x: usize, y: usize, scale: usize, bold: bool) {
        let adv = 6 * scale + if bold { 1 } else { 0 };
        let mut cx = x;
        for ch in s.chars() {
            if cx + 5 * scale >= WIDTH.saturating_sub(40) {
                break;
            }
            self.draw_char(ch, cx, y, scale, bold);
            cx += adv;
        }
    }

    /// Encode as standard little-endian uncompressed 1-bit bi-level TIFF 6.0 (WhiteIsZero, 150 DPI).
    fn to_tiff_bytes(&self) -> Vec<u8> {
        let img_offset: u32 = 8;
        let img_len = self.buf.len() as u32;
        let xres_offset: u32 = img_offset + img_len;
        let yres_offset: u32 = xres_offset + 8;
        let ifd_offset: u32 = yres_offset + 8;

        let mut out = Vec::with_capacity(self.buf.len() + 256);
        // Header: Little-endian ("II"), magic 42, offset to first IFD
        out.extend_from_slice(b"II");
        out.extend_from_slice(&42u16.to_le_bytes());
        out.extend_from_slice(&ifd_offset.to_le_bytes());

        // Image strip data
        out.extend_from_slice(&self.buf);

        // Rational values for XResolution & YResolution (150 / 1 DPI)
        out.extend_from_slice(&150u32.to_le_bytes());
        out.extend_from_slice(&1u32.to_le_bytes());
        out.extend_from_slice(&150u32.to_le_bytes());
        out.extend_from_slice(&1u32.to_le_bytes());

        // IFD entries (must be sorted strictly by tag ID ascending)
        let entries: [(u16, u16, u32, u32); 12] = [
            (256, 4, 1, WIDTH as u32),        // ImageWidth (LONG)
            (257, 4, 1, HEIGHT as u32),       // ImageLength (LONG)
            (258, 3, 1, 1),                   // BitsPerSample = 1 (SHORT)
            (259, 3, 1, 1),                   // Compression = 1 (None)
            (262, 3, 1, 0),                   // PhotometricInterpretation = 0 (WhiteIsZero)
            (273, 4, 1, img_offset),          // StripOffsets
            (277, 3, 1, 1),                   // SamplesPerPixel = 1
            (278, 4, 1, HEIGHT as u32),       // RowsPerStrip
            (279, 4, 1, img_len),             // StripByteCounts
            (282, 5, 1, xres_offset),         // XResolution (RATIONAL)
            (283, 5, 1, yres_offset),         // YResolution (RATIONAL)
            (296, 3, 1, 2),                   // ResolutionUnit = 2 (Inch)
        ];

        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        for (tag, typ, count, val) in entries {
            out.extend_from_slice(&tag.to_le_bytes());
            out.extend_from_slice(&typ.to_le_bytes());
            out.extend_from_slice(&count.to_le_bytes());
            out.extend_from_slice(&val.to_le_bytes());
        }
        // Next IFD offset = 0 (single-page TIFF)
        out.extend_from_slice(&0u32.to_le_bytes());
        out
    }
}

pub fn build_stamped_production_tiff(
    doc: &DocumentRecord,
    prod_bates: &str,
    conf_stamp: &str,
    slipsheet_reason: &str,
    text: &str,
) -> Vec<u8> {
    let mut c = Canvas::new();

    // Top Header Banner + Rule
    c.draw_text("TRACER DISCOVERY - CERTIFIED PRODUCTION IMAGE", 68, 56, 2, true);
    let top_bates = format!("BATES: {}", prod_bates);
    c.draw_text(&top_bates, 830, 56, 2, true);
    c.fill_rect(68, 86, WIDTH - 136, 3);

    // Metadata Block
    let mut y = 108usize;
    let meta_lines = [
        format!("SUBJECT:   {}", doc.subject),
        format!("FROM:      {}  |  CUSTODIAN: {}", doc.author, doc.custodian),
        format!("DATE:      {}  |  FILENAME:  {}", doc.sent_date, doc.filename),
        format!("MATTER:    #{}  |  MD5: {}", doc.matter_code, doc.md5),
    ];
    for line in &meta_lines {
        c.draw_text(line, 68, y, 2, false);
        y += 26;
    }
    c.fill_rect(68, y + 6, WIDTH - 136, 2);
    y += 28;

    // Document Body (or Slipsheet Placeholder)
    if !slipsheet_reason.is_empty() {
        y += 120;
        c.stroke_rect(120, y - 30, WIDTH - 240, 210, 3);
        c.draw_text("NATIVE FILE SLIPSHEET PLACEHOLDER", 240, y + 10, 3, true);
        c.draw_text(slipsheet_reason, 160, y + 68, 2, false);
        let native_ref = format!("PRODUCED NATIVE: NATIVES/{}.{}", prod_bates, doc.file_ext);
        c.draw_text(&native_ref, 160, y + 112, 2, true);
    } else {
        let max_y = 1465usize;
        for raw_line in text.lines() {
            if y >= max_y {
                break;
            }
            let clean: String = raw_line
                .chars()
                .map(|ch| if ch.is_ascii() && !ch.is_control() { ch } else { ' ' })
                .collect();
            if clean.trim().is_empty() {
                y += 18;
                continue;
            }
            for chunk in clean.as_bytes().chunks(92) {
                if y >= max_y {
                    break;
                }
                let s = String::from_utf8_lossy(chunk);
                c.draw_text(&s, 68, y, 2, false);
                y += 24;
            }
        }
    }

    // Pinned Bottom Endorsement Bar (y = 1505..1610)
    c.fill_rect(68, 1502, WIDTH - 136, 3);

    // Bottom-Left Confidentiality Endorsement (Bold 2x)
    let conf_text = if conf_stamp.trim().is_empty() {
        "CONFIDENTIAL".to_string()
    } else {
        conf_stamp
            .chars()
            .map(|ch| if ch.is_ascii() && !ch.is_control() { ch } else { '-' })
            .collect()
    };
    c.draw_text(&conf_text.to_uppercase(), 68, 1546, 2, true);

    // Bottom-Right Bordered Bates Stamp Box (Bold 3x)
    let bates_upper = prod_bates.to_uppercase();
    let box_w = (bates_upper.len() * 19 + 44).clamp(320, 480);
    let box_x = WIDTH - 68 - box_w;
    c.stroke_rect(box_x, 1522, box_w, 68, 3);
    c.draw_text(&bates_upper, box_x + 22, 1544, 3, true);

    c.to_tiff_bytes()
}

/// Compact 5x7 uppercase/ASCII bitmap font (each byte's low 5 bits = row pixels).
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
        ',' => [0b00000, 0b00000, 0b00000, 0b00000, 0b00100, 0b00100, 0b01000],
        ':' => [0b00000, 0b00100, 0b00100, 0b00000, 0b00100, 0b00100, 0b00000],
        ';' => [0b00000, 0b00100, 0b00100, 0b00000, 0b00100, 0b00100, 0b01000],
        '/' => [0b00001, 0b00010, 0b00010, 0b00100, 0b01000, 0b01000, 0b10000],
        '\\' => [0b10000, 0b01000, 0b01000, 0b00100, 0b00010, 0b00010, 0b00001],
        '|' => [0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100],
        '#' => [0b01010, 0b11111, 0b01010, 0b01010, 0b11111, 0b01010, 0b00000],
        '@' => [0b01110, 0b10001, 0b10111, 0b10101, 0b10110, 0b10000, 0b01110],
        '(' => [0b00010, 0b00100, 0b01000, 0b01000, 0b01000, 0b00100, 0b00010],
        ')' => [0b01000, 0b00100, 0b00010, 0b00010, 0b00010, 0b00100, 0b01000],
        '<' => [0b00010, 0b00100, 0b01000, 0b10000, 0b01000, 0b00100, 0b00010],
        '>' => [0b01000, 0b00100, 0b00010, 0b00001, 0b00010, 0b00100, 0b01000],
        '%' => [0b11001, 0b11010, 0b00100, 0b00100, 0b01011, 0b10011, 0b00000],
        '&' => [0b01100, 0b10010, 0b10100, 0b01000, 0b10101, 0b10010, 0b01101],
        '+' => [0b00000, 0b00100, 0b00100, 0b11111, 0b00100, 0b00100, 0b00000],
        '=' => [0b00000, 0b00000, 0b11111, 0b00000, 0b11111, 0b00000, 0b00000],
        '!' => [0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00000, 0b00100],
        '?' => [0b01110, 0b10001, 0b00010, 0b00100, 0b00100, 0b00000, 0b00100],
        '\'' => [0b00100, 0b00100, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000],
        '"' => [0b01010, 0b01010, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000],
        ' ' => [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000],
        _ => [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000],
    }
}
