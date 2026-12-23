//! Box drawing, block and braille characters drawn as shapes that fit their cell
//! exactly, as Ghostty does. Font glyphs for these rarely span the whole
//! cell, so tables get gaps between rows and block art gets seams.

use gpui::{Bounds, Hsla, PathBuilder, Pixels, Window, fill, point, px, size};

/// Per direction (up, right, down, left): 0 none, 1 light, 2 heavy, 3 double.
fn lines(c: char) -> Option<[u8; 4]> {
    const LIGHT_HEAVY: &str = "\
        0101 0202 1010 2020 0101 0202 1010 2020 0101 0202 1010 2020 \
        0110 0210 0120 0220 0011 0012 0021 0022 1100 1200 2100 2200 \
        1001 1002 2001 2002 1110 1210 2110 1120 2120 2210 1220 2220 \
        1011 1012 2011 1021 2021 2012 1022 2022 0111 0112 0211 0212 \
        0121 0122 0221 0222 1101 1102 1201 1202 2101 2102 2201 2202 \
        1111 1112 1211 1212 2111 1121 2121 2112 2211 1122 1221 2212 \
        1222 2122 2221 2222 0101 0202 1010 2020";
    const DOUBLE: &str = "\
        0303 3030 0310 0130 0330 0013 0031 0033 1300 3100 3300 1003 \
        3001 3003 1310 3130 3330 1013 3031 3033 0313 0131 0333 1303 \
        3101 3303 1313 3131 3333 0110 0011 1001 1100";
    const SINGLES: &str = "0001 1000 0100 0010 0002 2000 0200 0020 0201 1020 0102 2010";
    let code = c as u32;
    let (table, base) = match code {
        0x2500..=0x254F => (LIGHT_HEAVY, 0x2500),
        0x2550..=0x2570 => (DOUBLE, 0x2550),
        0x2574..=0x257F => (SINGLES, 0x2574),
        _ => return None,
    };
    let word = table.split_whitespace().nth((code - base) as usize)?;
    let mut out = [0u8; 4];
    for (o, b) in out.iter_mut().zip(word.bytes()) {
        *o = b - b'0';
    }
    Some(out)
}

/// Rounded corners (╭╮╯╰): which way their two arms leave the center,
/// (right or left, down or up). Drawn as arcs, as Ghostty does.
fn arc(c: char) -> Option<(f32, f32)> {
    match c {
        '╭' => Some((1.0, 1.0)),
        '╮' => Some((-1.0, 1.0)),
        '╯' => Some((-1.0, -1.0)),
        '╰' => Some((1.0, -1.0)),
        _ => None,
    }
}

/// Dashed lines: (dashes per cell, heavy, horizontal), as Ghostty draws them.
fn dashes(c: char) -> Option<(u8, bool, bool)> {
    Some(match c {
        '┄' => (3, false, true),
        '┅' => (3, true, true),
        '┆' => (3, false, false),
        '┇' => (3, true, false),
        '┈' => (4, false, true),
        '┉' => (4, true, true),
        '┊' => (4, false, false),
        '┋' => (4, true, false),
        '╌' => (2, false, true),
        '╍' => (2, true, true),
        '╎' => (2, false, false),
        '╏' => (2, true, false),
        _ => return None,
    })
}

const BLOCKS: std::ops::RangeInclusive<char> = '\u{2580}'..='\u{259F}';

/// Block elements (U+2580..U+259F) as Ghostty 1.4.0's block.zig draws them
/// on a `w` x `h` device-pixel cell: disjoint rectangles (x0, y0, x1, y1)
/// and the coverage byte of its shade.
fn blocks(c: char, w: i32, h: i32) -> Option<(Vec<[i32; 4]>, u8)> {
    if !BLOCKS.contains(&c) {
        return None;
    }
    // blockShade: round(cell * fraction) pixels against one edge, so a
    // right or lower block keeps its rounded size and gives up the remainder.
    let size = |len: i32, f: f64| (len as f64 * f).round() as i32;
    let eighths = |n: u32| n as f64 / 8.0;
    // fill's Fraction.min / max for the quadrants: the far half starts at
    // len - round(len / 2), so on an odd cell both halves cover the middle pixel.
    let (left_end, right_start) = (size(w, 0.5), w - size(w, 0.5));
    let (top_end, bottom_start) = (size(h, 0.5), h - size(h, 0.5));
    // The halves overlap on an odd cell's middle row and column, and Ghostty's
    // coverage mask counts those pixels once, so the quadrants are emitted as
    // disjoint bands (above, on and below the middle row) for a translucent
    // (faint) colour to blend once.
    let quads = |tl: bool, tr: bool, bl: bool, br: bool| {
        let mut v = Vec::with_capacity(6);
        for (y0, y1, l, r) in [(0, bottom_start, tl, tr), (bottom_start, top_end, tl || bl, tr || br), (top_end, h, bl, br)] {
            if l && r {
                v.push([0, y0, w, y1]);
            } else if l {
                v.push([0, y0, left_end, y1]);
            } else if r {
                v.push([right_start, y0, w, y1]);
            }
        }
        (v, 0xff)
    };
    let full = |shade: u8| (vec![[0, 0, w, h]], shade);
    let (mut rects, shade) = match c {
        '▀' => (vec![[0, 0, w, size(h, 0.5)]], 0xff),
        '▁'..='▇' => (vec![[0, h - size(h, eighths(c as u32 - '▁' as u32 + 1)), w, h]], 0xff),
        '█' => full(0xff),
        '▉'..='▏' => (vec![[0, 0, size(w, eighths(7 - (c as u32 - '▉' as u32))), h]], 0xff),
        '▐' => (vec![[w - size(w, 0.5), 0, w, h]], 0xff),
        // Ghostty's Shade: light 0x40, medium 0x80, dark 0xc0.
        '░' => full(0x40),
        '▒' => full(0x80),
        '▓' => full(0xc0),
        '▔' => (vec![[0, 0, w, size(h, eighths(1))]], 0xff),
        '▕' => (vec![[w - size(w, eighths(1)), 0, w, h]], 0xff),
        '▖' => quads(false, false, true, false),
        '▗' => quads(false, false, false, true),
        '▘' => quads(true, false, false, false),
        '▙' => quads(true, false, true, true),
        '▚' => quads(true, false, false, true),
        '▛' => quads(true, true, true, false),
        '▜' => quads(true, true, false, true),
        '▝' => quads(false, true, false, false),
        '▞' => quads(false, true, true, false),
        '▟' => quads(false, true, true, true),
        _ => unreachable!("{c:?} is in U+2580..U+259F"),
    };
    // A fraction of a tiny cell can round to nothing, which Ghostty skips.
    rects.retain(|r| r[0] < r[2] && r[1] < r[3]);
    Some((rects, shade))
}


/// Ghostty's dot sizing, with vertical spacing even across adjacent cells.
/// Bit order is 1,2,3,7 down the left, 4,5,6,8 down the right.
fn braille(c: char, width: i32, height: i32) -> Option<Vec<[i32; 4]>> {
    if !('\u{2800}'..='\u{28FF}').contains(&c) {
        return None;
    }
    let mut dot = (width / 4).min(height / 8);
    let (mut xs, ys) = (width / 4, height / 8);
    let (mut xm, ym) = (xs / 2, ys / 2);
    let mut xr = width - 2 * xm - xs - 2 * dot;
    let mut yr = height - 2 * ym - 3 * ys - 4 * dot;
    if xr >= 2 && yr >= 4 && dot == 0 {
        dot += 1;
        xr -= 2;
        yr -= 4;
    }
    if xr >= 2 && xm == 0 {
        xm = 1;
        xr -= 2;
    }
    if yr >= 2 && ym == 0 {
        yr -= 2;
    }
    if xr >= 1 {
        xs += 1;
        xr -= 1;
    }
    if yr >= 3 {
        yr -= 3;
    }
    if xr >= 2 {
        xm += 1;
        xr -= 2;
    }
    if yr >= 2 {
        yr -= 2;
    }
    if xr >= 2 && yr >= 4 {
        dot += 1;
    }
    let mut rects = Vec::new();
    for (bit, col, row) in [(0, 0, 0), (1, 0, 1), (2, 0, 2), (3, 1, 0), (4, 1, 1), (5, 1, 2), (6, 0, 3), (7, 1, 3)] {
        if (c as u32) & (1 << bit) != 0 {
            let x = xm + col * (dot + xs);
            let y = ((2 * row + 1) * height - 4 * dot + 4) / 8;
            rects.push([x, y, x + dot, y + dot]);
        }
    }
    Some(rects)
}

/// ⏺ (Claude Code marks every step with it): few terminal fonts have it, and
/// off macOS the fallback may draw nothing. macOS always has a font for it,
/// so it draws from the fonts, fitted to its cell as other fallback symbols
/// are, matching Ghostty.
const RECORD: char = '\u{23FA}';

const BRANCH: std::ops::RangeInclusive<char> = '\u{F5D0}'..='\u{F60D}';

pub fn is_sprite(text: &str) -> bool {
    let mut chars = text.chars();
    match (chars.next(), chars.next()) {
        (Some(c), None) => lines(c).is_some() || BLOCKS.contains(&c) || ('\u{2800}'..='\u{28FF}').contains(&c) || ('\u{E0B0}'..='\u{E0BF}').contains(&c) || BRANCH.contains(&c) || (c == RECORD && !cfg!(target_os = "macos")),
        _ => false,
    }
}

/// The cell on whole device pixels: origin and size.
fn device_cell(cell: Bounds<Pixels>, scale: f32) -> (f32, f32, f32, f32) {
    let (x, y, w, h) = (f32::from(cell.origin.x), f32::from(cell.origin.y), f32::from(cell.size.width), f32::from(cell.size.height));
    let (dx, dy) = ((x * scale).round(), (y * scale).round());
    (dx, dy, ((x + w) * scale).round() - dx, ((y + h) * scale).round() - dy)
}

/// The centre of a stroke `t` px thick across `len` device pixels from
/// `origin`, as Ghostty places it: its near edge on device pixel
/// floor((len - t) / 2), so a light line sits above or left of the middle
/// when the two don't share parity.
fn centre(origin: f32, len: f32, t: f32, scale: f32) -> f32 {
    (origin + ((len - t * scale).max(0.0) / 2.0).floor()) / scale + t / 2.0
}

/// Paints `text` (one sprite character) into `cell`, snapped to device
/// pixels. `thickness` is a light line's, Ghostty's box thickness: the
/// font's underline thickness on whole device pixels.
pub fn paint(text: &str, cell: Bounds<Pixels>, thickness: Pixels, color: Hsla, window: &mut Window) {
    let Some(c) = text.chars().next() else { return };
    // Kitty branch drawing, in the order of Ghostty's sprite/draw/branch.zig.
    // A junction overlays ordinary box strokes in the same cell.
    const TURNS: [&str; 24] = [
        "╭", "╮", "╰", "╯", "│╰", "│╭", "╰╭", "│╯", "│╮", "╯╮",
        "╮─", "╭─", "╭╮", "╯─", "╰─", "╰╯", "│╯╰", "│╮╭",
        "─╮╯", "─╰╭", "│╯╭", "│╰╮", "─╯╭", "─╰╮",
    ];
    match c {
        '\u{F5D0}' => paint_part('─', cell, thickness, color, window),
        '\u{F5D1}' => paint_part('│', cell, thickness, color, window),
        '\u{F5D6}'..='\u{F5ED}' => {
            for part in TURNS[c as usize - 0xF5D6].chars() {
                paint_part(part, cell, thickness, color, window);
            }
        }
        _ => paint_part(c, cell, thickness, color, window),
    }
}

fn paint_part(c: char, cell: Bounds<Pixels>, thickness: Pixels, color: Hsla, window: &mut Window) {
    let scale = window.scale_factor();
    let snap = |v: f32| (v * scale).round() / scale;
    let (x, y, w, h) = (f32::from(cell.origin.x), f32::from(cell.origin.y), f32::from(cell.size.width), f32::from(cell.size.height));
    let mut rect = |x0: f32, y0: f32, x1: f32, y1: f32, color: Hsla| {
        let (x0, y0, x1, y1) = (snap(x0), snap(y0), snap(x1), snap(y1));
        if x1 > x0 && y1 > y0 {
            window.paint_quad(fill(Bounds::new(point(px(x0), px(y0)), size(px(x1 - x0), px(y1 - y0))), color));
        }
    };

    let (dx, dy, dw, dh) = device_cell(cell, scale);
    if let Some(dots) = braille(c, dw as i32, dh as i32) {
        for [x0, y0, x1, y1] in dots {
            rect((dx + x0 as f32) / scale, (dy + y0 as f32) / scale,
                (dx + x1 as f32) / scale, (dy + y1 as f32) / scale, color);
        }
        return;
    }
    if c == RECORD {
        let d = snap((w * 0.62).min(h * 0.5));
        let (x0, y0) = (snap(x + (w - d) / 2.0), snap(y + (h - d) / 2.0));
        window.paint_quad(fill(Bounds::new(point(px(x0), px(y0)), size(px(d), px(d))), color).corner_radii(px(d / 2.0)));
        return;
    }
    let light = light_thickness(thickness, scale);
    if ('\u{E0B0}'..='\u{E0BF}').contains(&c) {
        let outline = !(c as u32).is_multiple_of(2);
        let mut path = if outline { PathBuilder::stroke(px(light)) } else { PathBuilder::fill() };
        let at = |x: f32, y: f32| point(px((dx + x) / scale), px((dy + y) / scale));
        powerline(c, dw, dh, light * scale, |cmd| match cmd {
            Cmd::Move(x, y) => path.move_to(at(x, y)),
            Cmd::Line(x, y) => path.line_to(at(x, y)),
            Cmd::Cubic(ax, ay, bx, by, x, y) => path.cubic_bezier_to(at(x, y), at(ax, ay), at(bx, by)),
            Cmd::Close => path.close(),
        });
        if let Ok(path) = path.build() {
            window.paint_path(path, color);
        }
        return;
    }
    if let Some((rects, shade)) = blocks(c, dw as i32, dh as i32) {
        let mut color = color;
        color.a *= shade as f32 / 255.0;
        for [x0, y0, x1, y1] in rects {
            rect((dx + x0 as f32) / scale, (dy + y0 as f32) / scale,
                (dx + x1 as f32) / scale, (dy + y1 as f32) / scale, color);
        }
        return;
    }
    // Kitty branch fades and nodes, centred as the solid arms are (`centre`),
    // so their strokes meet the arms and the box lines beside them exactly.
    if matches!(c, '\u{F5D2}'..='\u{F5D5}' | '\u{F5EE}'..='\u{F60D}') {
        use gpui::{BorderStyle, linear_color_stop, linear_gradient, outline};

        let (cx, cy) = (centre(dx, dw, light, scale), centre(dy, dh, light, scale));
        let ((x0, x1), (y0, y1)) = ((cx - light / 2.0, cx + light / 2.0), (cy - light / 2.0, cy + light / 2.0));
        let (left, right, top, bottom) = (dx / scale, (dx + dw) / scale, dy / scale, (dy + dh) / scale);
        if c <= '\u{F5D5}' {
            let angle = [90., 270., 180., 0.][c as usize - 0xF5D2];
            let bounds = if c <= '\u{F5D3}' {
                Bounds::new(point(px(left), px(y0)), size(px(right - left), px(y1 - y0)))
            } else {
                Bounds::new(point(px(x0), px(top)), size(px(x1 - x0), px(bottom - top)))
            };
            let clear = Hsla { a: 0., ..color };
            window.paint_quad(fill(bounds, linear_gradient(angle, linear_color_stop(color, 0.), linear_color_stop(clear, 1.))));
            return;
        }

        // Each set of arms has a filled node followed by a hollow one.
        const ARMS: [&str; 16] = [
            "", "r", "l", "rl", "d", "u", "ud", "rd",
            "dl", "ur", "ul", "urd", "udl", "rdl", "url", "urdl",
        ];
        let index = c as usize - 0xF5EE;
        let arms = ARMS[index / 2];
        let (cx, cy) = ((x0 + x1) / 2., (y0 + y1) / 2.);
        let r = (cx - left).min(right - cx).min(cy - top).min(bottom - cy);
        if r <= 0. { return; }
        let stroke = x1 - x0;
        let join = (r - stroke / 2.).max(0.);
        if arms.contains('u') { rect(x0, top, x1, cy - join, color); }
        if arms.contains('r') { rect(cx + join, y0, right, y1, color); }
        if arms.contains('d') { rect(x0, cy + join, x1, bottom, color); }
        if arms.contains('l') { rect(left, y0, cx - join, y1, color); }
        let bounds = Bounds::new(point(px(cx - r), px(cy - r)), size(px(2. * r), px(2. * r)));
        let node = if index % 2 == 0 {
            fill(bounds, color)
        } else {
            outline(bounds, color, BorderStyle::Solid).border_widths(px(stroke))
        };
        window.paint_quad(node.corner_radii(px(r)));
        return;
    }
    if let Some((sx, sy)) = arc(c) {
        // Centred as the solid arms are, so the stroke meets them exactly.
        let (cx, cy) = (centre(dx, dw, light, scale), centre(dy, dh, light, scale));
        let ex = snap(if sx > 0.0 { x + w } else { x });
        let ey = snap(if sy > 0.0 { y + h } else { y });
        // Keep the turn inside the snapped cell, without doubling back.
        let (r, k) = ((ex - cx).abs().min((ey - cy).abs()), 0.25);
        let mut path = PathBuilder::stroke(px(light));
        path.move_to(point(px(cx), px(ey)));
        path.line_to(point(px(cx), px(cy + sy * r)));
        path.cubic_bezier_to(point(px(cx + sx * r), px(cy)), point(px(cx), px(cy + sy * k * r)), point(px(cx + sx * k * r), px(cy)));
        path.line_to(point(px(ex), px(cy)));
        if let Ok(path) = path.build() {
            window.paint_path(path, color);
        }
        return;
    }
    strokes(c, cell, scale, light, |x0, y0, x1, y1| rect(x0, y0, x1, y1, color));
}

/// A light line's thickness: `thickness` on whole device pixels, at least one.
fn light_thickness(thickness: Pixels, scale: f32) -> f32 {
    (f32::from(thickness) * scale).round().max(1.0) / scale
}

/// The rectangles (x0, y0, x1, y1) of a straight or dashed box-drawing
/// character, before snapping. Each stroke is centred as Ghostty centres it
/// (`centre`), so a stroke's edges fall on device pixels.
fn strokes(c: char, cell: Bounds<Pixels>, scale: f32, light: f32, mut rect: impl FnMut(f32, f32, f32, f32)) {
    let (dx, dy, dw, dh) = device_cell(cell, scale);
    let (left, top, right, bottom) = (dx / scale, dy / scale, (dx + dw) / scale, (dy + dh) / scale);
    // Centres of a vertical (cx) or horizontal (cy) stroke `t` thick.
    let cx = |t: f32| centre(dx, dw, t, scale);
    let cy = |t: f32| centre(dy, dh, t, scale);
    if let Some((n, heavy, horizontal)) = dashes(c) {
        // Ghostty's layout, on whole device pixels: gaps of 4px (or a light
        // line, if wider) but at most half the cell, and leftover pixels added
        // to the first dashes. A horizontal line keeps half a gap at its left
        // end and a vertical one its gap below, so neighbors tile evenly. A
        // cell too small for them gets a solid light line.
        let (origin, len, n) = if horizontal { (dx, dw, n as f32) } else { (dy, dh, n as f32) };
        let (t, count, gap) = if len < 2.0 * n {
            (light, 1.0, 0.0)
        } else {
            (if heavy { light * 2.0 } else { light }, n, (light * scale).max(4.0).min((len / (2.0 * n)).floor()))
        };
        let dash = ((len - count * gap) / count).floor();
        let mut extra = (len - count * gap) - dash * count;
        let mut at = if horizontal { (gap / 2.0).floor() } else { 0.0 };
        for _ in 0..count as usize {
            let end = at + dash + if extra > 0.0 { 1.0 } else { 0.0 };
            extra -= 1.0;
            let (a0, a1) = ((origin + at) / scale, (origin + end) / scale);
            if horizontal {
                rect(a0, cy(t) - t / 2.0, a1, cy(t) + t / 2.0);
            } else {
                rect(cx(t) - t / 2.0, a0, cx(t) + t / 2.0, a1);
            }
            at = end + gap;
        }
        return;
    }
    let Some(dirs) = lines(c) else { return };
    let thick = |k: u8| if k == 2 { light * 2.0 } else { light };
    // Where a line along an arm starts, measured toward the arm from the
    // centre of the crossing stroke it reaches (the second value's thickness):
    // `before` and `after` are the crossing arms on this line's side and the
    // other side. Negative reaches past the centre so joins close.
    let cover = |k: u8| if k == 3 { light * 1.5 } else { thick(k) / 2.0 };
    let start = |before: u8, after: u8, double: bool, opposite_differs: bool| -> (f32, f32) {
        match (before, after) {
            // A double line stops at a double crossing on its side (inner corner).
            (3, _) if double => (light / 2.0, light),
            // With nothing crossing, arms overlap by a light line's width, as in Ghostty.
            (0, 0) => (-light / 2.0, light),
            // A T onto a matching pair of crossing lines stops at their near
            // edge, as in Ghostty, so ╧ and ╟ keep the double line's gap open.
            (k, j) if k == j && k != 2 && opposite_differs => (light / 2.0, light),
            (0, k) | (k, _) => (-cover(k), thick(k)),
        }
    };
    // Arms: (direction, sign along the axis, horizontal?).
    for (i, sign, horizontal) in [(0usize, -1.0f32, false), (1, 1.0, true), (2, 1.0, false), (3, -1.0, true)] {
        let k = dirs[i];
        if k == 0 {
            continue;
        }
        // The crossing arms on each side of this arm (up/down for a horizontal arm).
        let (side_a, side_b) = if horizontal { (dirs[0], dirs[2]) } else { (dirs[3], dirs[1]) };
        let (a, b) = if side_a >= side_b { (side_a, side_b) } else { (side_b, side_a) };
        let doubled = [(-light, light, side_a, side_b), (light, light, side_b, side_a)];
        let single = [(0.0, thick(k), a, b)];
        let lines: &[(f32, f32, u8, u8)] = if k == 3 { &doubled } else { &single };
        for &(off, t, before, after) in lines {
            let (near, crossing) = start(before, after, k == 3, dirs[(i + 2) % 4] != k);
            let (c, edge) = if horizontal { (cx(crossing), if sign > 0.0 { right } else { left }) } else { (cy(crossing), if sign > 0.0 { bottom } else { top }) };
            let from = c + sign * near;
            let (a0, a1) = if sign > 0.0 { (from, edge) } else { (edge, from) };
            if horizontal {
                rect(a0, cy(t) + off - t / 2.0, a1, cy(t) + off + t / 2.0);
            } else {
                rect(cx(t) + off - t / 2.0, a0, cx(t) + off + t / 2.0, a1);
            }
        }
    }
}

/// A path step in device pixels from a cell's top-left corner. `Cubic` is
/// (first control, second control, end).
#[derive(Clone, Copy, Debug, PartialEq)]
enum Cmd {
    Move(f32, f32),
    Line(f32, f32),
    Cubic(f32, f32, f32, f32, f32, f32),
    Close,
}

impl Cmd {
    fn mirrored(self, w: f32) -> Self {
        match self {
            Cmd::Move(x, y) => Cmd::Move(w - x, y),
            Cmd::Line(x, y) => Cmd::Line(w - x, y),
            Cmd::Cubic(ax, ay, bx, by, x, y) => Cmd::Cubic(w - ax, ay, w - bx, by, w - x, y),
            Cmd::Close => Cmd::Close,
        }
    }
}

/// Nerd Font powerline separators (U+E0B0..E0BF): arrows, half circles and
/// slants, as Ghostty 1.4.0's powerline.zig draws them across a `w` x `h`
/// device-pixel cell. Even codes are filled, odd ones are outlines stroked a
/// light line `t` device px wide with butt caps. Fonts that have these rarely
/// match the cell, and fonts that don't fall back to whatever font has those
/// codes (on Linux, sometimes digits).
fn powerline(c: char, w: f32, h: f32, t: f32, mut emit: impl FnMut(Cmd)) {
    use Cmd::*;
    // Diagonals overshoot the corners by half a pixel along their slope.
    let (sx, sy) = ((w / h).min(1.0) / 2.0, (h / w).min(1.0) / 2.0);
    // A half circle of radius r, straight between its quarter arcs on a tall cell.
    let r = w.min(h / 2.0);
    const K: f32 = (std::f32::consts::SQRT_2 - 1.0) * 4.0 / 3.0;
    // Ghostty strokes the half circle's outline inset by half the line, so it
    // stays inside the filled shape: the same arcs with radius q = r - t/2.
    let (d, q) = (t / 2.0, (r - t / 2.0).max(0.0));
    let cmds: &[Cmd] = match c {
        '\u{E0B0}' | '\u{E0B2}' => &[Move(0.0, 0.0), Line(w, h / 2.0), Line(0.0, h), Close],
        '\u{E0B1}' | '\u{E0B3}' => &[Move(0.0, 0.0), Line(w, h / 2.0), Line(0.0, h)],
        '\u{E0B4}' | '\u{E0B6}' => &[Move(0.0, 0.0), Cubic(r * K, 0.0, r, r - r * K, r, r), Line(r, h - r), Cubic(r, h - r + r * K, r * K, h, 0.0, h), Close],
        '\u{E0B5}' | '\u{E0B7}' => &[Move(0.0, d), Cubic(q * K, d, q, r - q * K, q, r), Line(q, h - r), Cubic(q, h - r + q * K, q * K, h - d, 0.0, h - d)],
        '\u{E0B8}' => &[Move(0.0, 0.0), Line(w, h), Line(0.0, h), Close],
        '\u{E0BA}' => &[Move(w, 0.0), Line(w, h), Line(0.0, h), Close],
        '\u{E0BC}' => &[Move(0.0, 0.0), Line(w, 0.0), Line(0.0, h), Close],
        '\u{E0BE}' => &[Move(0.0, 0.0), Line(w, 0.0), Line(w, h), Close],
        '\u{E0B9}' | '\u{E0BF}' => &[Move(-sx, -sy), Line(w + sx, h + sy)],
        '\u{E0BB}' | '\u{E0BD}' => &[Move(w + sx, -sy), Line(-sx, h + sy)],
        _ => &[],
    };
    // Ghostty draws the left-pointing arrow and half circle as mirrors of the right ones.
    let flip = matches!(c, '\u{E0B2}' | '\u{E0B3}' | '\u{E0B6}' | '\u{E0B7}');
    for &cmd in cmds {
        emit(if flip { cmd.mirrored(w) } else { cmd });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn braille_patterns_use_all_eight_bits_and_stay_in_the_cell() {
        assert!(!is_sprite("\u{27FF}") && !is_sprite("\u{2900}"));
        assert!(!is_sprite("⠁⠂") && !is_sprite("⠁\u{FE0F}"));
        assert_eq!(braille('A', 8, 22), None);
        let positions = [(1, 2), (1, 7), (1, 13), (5, 2), (5, 7), (5, 13), (1, 18), (5, 18)];
        for pattern in 0u32..256 {
            let c = char::from_u32(0x2800 + pattern).unwrap();
            assert!(is_sprite(&c.to_string()));
            let expected: Vec<_> = positions.iter().enumerate()
                .filter(|(bit, _)| pattern & (1 << bit) != 0)
                .map(|(_, &(x, y))| [x, y, x + 2, y + 2]).collect();
            assert_eq!(braille(c, 8, 22).unwrap(), expected);
        }
        for w in 0..80 {
            for h in 0..160 {
                for [x0, y0, x1, y1] in braille('⣿', w, h).unwrap() {
                    assert!(0 <= x0 && x0 <= x1 && x1 <= w);
                    assert!(0 <= y0 && y0 <= y1 && y1 <= h);
                    assert_eq!(x1 - x0, y1 - y0);
                }
                let dots = braille('⡇', w, h).unwrap();
                let gaps = [dots[1][1] - dots[0][1], dots[2][1] - dots[1][1], dots[3][1] - dots[2][1], h + dots[0][1] - dots[3][1]];
                assert!(gaps.iter().max().unwrap() - gaps.iter().min().unwrap() <= 1, "{w}x{h}: {gaps:?}");
            }
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn rendered_braille_matches_device_pixel_layout() {
        use gpui::{prelude::*, *};

        struct BrailleScene { w: f32, h: f32 }
        impl Render for BrailleScene {
            fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
                let (w, h) = (self.w, self.h);
                div().size_full().bg(rgb(0)).child(canvas(|_, _, _| {}, move |_, _, window, _| {
                    for (col, c) in ['⠀', '⠁', '⠂', '⠄', '⠈', '⠐', '⠠', '⡀', '⢀', '⣿'].into_iter().enumerate() {
                        paint(&c.to_string(), Bounds::new(
                            point(px(7.3 + col as f32 * w), px(5.7)),
                            size(px(w), px(h)),
                        ), px(1.0), rgb(0xffffff).into(), window);
                    }
                }).size_full())
            }
        }
        let mut cx = HeadlessAppContext::with_platform(
            gpui_platform::current_platform(true).text_system(),
            std::sync::Arc::new(()),
            gpui_platform::current_headless_renderer,
        );
        for (w, h) in [(4.2, 11.), (5.04, 13.2), (8.4, 22.), (10.08, 26.4)] {
            let handle = cx.open_window(size(px(120.), px(40.)), |_, cx| cx.new(|_| BrailleScene { w, h })).unwrap();
            cx.update_window(handle.into(), |_, window, cx| {
                let scale = window.scale_factor();
                let _ = window.draw(cx);
                let image = window.render_to_image().unwrap();
                let snap = |v: f32| (v * scale).round() as i32;
                for (col, c) in ['⠀', '⠁', '⠂', '⠄', '⠈', '⠐', '⠠', '⡀', '⢀', '⣿'].into_iter().enumerate() {
                    let (x, y) = (snap(7.3 + col as f32 * w), snap(5.7));
                    let (dw, dh) = (snap(7.3 + (col + 1) as f32 * w) - x, snap(5.7 + h) - y);
                    let dots = braille(c, dw, dh).unwrap();
                    for py in 0..dh {
                        for px in 0..dw {
                            let on = dots.iter().any(|&[x0, y0, x1, y1]| x0 <= px && px < x1 && y0 <= py && py < y1);
                            let actual = image.get_pixel((x + px) as u32, (y + py) as u32).0[0];
                            assert_eq!(actual, if on { 255 } else { 0 }, "{c}: {w}x{h} at {px},{py}");
                        }
                    }
                }
            }).unwrap();
        }
    }

    #[test]
    fn branch_sprites_cover_only_single_graph_characters() {
        for c in '\u{F5D0}'..='\u{F60D}' {
            assert!(is_sprite(&c.to_string()), "U+{:04X}", c as u32);
        }
        for text in ["\u{F5CF}", "\u{F60E}", "\u{F5D0}x"] {
            assert!(!is_sprite(text));
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn rendered_branches_have_ink_and_mirrored_turns() {
        use gpui::{prelude::*, *};

        struct Graph;
        impl Render for Graph {
            fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
                div().size_full().bg(rgb(0)).child(canvas(|_, _, _| {}, |_, _, window, _| {
                    for (i, c) in BRANCH.enumerate() {
                        let at = point(px((i % 16 * 8) as f32), px((i / 16 * 16) as f32));
                        paint(&c.to_string(), Bounds::new(at, size(px(8.), px(16.))), px(1.), rgb(0xffffff).into(), window);
                    }
                }).size_full())
            }
        }

        let mut cx = HeadlessAppContext::with_platform(
            gpui_platform::current_platform(true).text_system(),
            std::sync::Arc::new(()),
            gpui_platform::current_headless_renderer,
        );
        let handle = cx.open_window(size(px(128.), px(64.)), |_, cx| cx.new(|_| Graph)).unwrap();
        cx.update_window(handle.into(), |_, window, cx| {
            let _ = window.draw(cx);
            let image = window.render_to_image().unwrap();
            let (w, h) = (image.width() / 16, image.height() / 4);
            let ink = |code: u32, x, y| {
                let i = code - 0xF5D0;
                image.get_pixel(i % 16 * w + x, i / 16 * h + y).0[0]
            };
            const ARMS: [&str; 16] = [
                "", "r", "l", "rl", "d", "u", "ud", "rd",
                "dl", "ur", "ul", "urd", "udl", "rdl", "url", "urdl",
            ];
            for code in 0xF5D0..=0xF60D {
                assert!((0..h).any(|y| (0..w).any(|x| ink(code, x, y) > 128)), "U+{code:04X}");
                if code >= 0xF5EE {
                    let arms = ARMS[((code - 0xF5EE) / 2) as usize];
                    assert_eq!(ink(code, w / 2, h / 2) > 128, code % 2 == 0, "U+{code:04X}");
                    assert_eq!(ink(code, w / 2, 0) > 128, arms.contains('u'), "U+{code:04X} up");
                    assert_eq!(ink(code, w / 2, h - 1) > 128, arms.contains('d'), "U+{code:04X} down");
                }
            }
            assert!(ink(0xF5D2, 1, h / 2) > ink(0xF5D2, w - 2, h / 2), "F5D2 fades right");
            assert!(ink(0xF5D3, w - 2, h / 2) > ink(0xF5D3, 1, h / 2), "F5D3 fades left");
            assert!(ink(0xF5D4, w / 2, 1) > ink(0xF5D4, w / 2, h - 2), "F5D4 fades down");
            assert!(ink(0xF5D5, w / 2, h - 2) > ink(0xF5D5, w / 2, 1), "F5D5 fades up");
            for (a, b) in [(0xF5D2, 0xF5D3), (0xF5D6, 0xF5D7), (0xF5DA, 0xF5DD), (0xF5EA, 0xF5EB)] {
                for y in 0..h {
                    for x in 0..w {
                        assert!(ink(a, x, y).abs_diff(ink(b, w - 1 - x, y)) <= 24, "U+{a:04X} at {x},{y}");
                    }
                }
            }
        }).unwrap();

        struct NodeChecks;
        impl Render for NodeChecks {
            fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
                div().size_full().bg(rgb(0)).child(canvas(|_, _, _| {}, |_, _, window, _| {
                    // Wide cells (12x6) leave space outside the circle for left/right arm checks.
                    for (i, c) in ['\u{F5EE}', '\u{F5F0}', '\u{F5F2}', '\u{F5F4}'].into_iter().enumerate() {
                        paint(&c.to_string(), Bounds::new(point(px((i * 12) as f32), px(0.)), size(px(12.), px(6.))), px(1.), rgb(0xffffff).into(), window);
                    }
                    // Narrow cells (3.5x8) exercise 1-device-pixel strokes at 2x scale.
                    for (i, c) in ['\u{F60C}', '\u{F60D}'].into_iter().enumerate() {
                        paint(&c.to_string(), Bounds::new(point(px((i * 4) as f32), px(8.)), size(px(3.5), px(8.))), px(0.5), rgb(0xffffff).into(), window);
                    }
                }).size_full())
            }
        }
        let handle = cx.open_window(size(px(48.), px(16.)), |_, cx| cx.new(|_| NodeChecks)).unwrap();
        cx.update_window(handle.into(), |_, window, cx| {
            let _ = window.draw(cx);
            let image = window.render_to_image().unwrap();
            let scale = image.width() / 48;
            let px_at = |x, y| image.get_pixel(x, y).0[0] > 128;
            for (i, (left, right)) in [(false, false), (false, true), (true, false), (true, true)].into_iter().enumerate() {
                let x0 = (i as u32) * 12 * scale;
                let mid_y = 3 * scale;
                assert_eq!(px_at(x0, mid_y), left, "wide node {i} left");
                assert_eq!(px_at(x0 + 12 * scale - 1, mid_y), right, "wide node {i} right");
            }
            // 1px-stroke filled vs hollow node at (0, 8) and (4, 8)
            let mid_y = 12 * scale;
            assert!(px_at(2 * scale, mid_y), "1px-stroke filled node center");
            assert!(!px_at(6 * scale, mid_y), "1px-stroke hollow node center");
        }).unwrap();
    }

    #[test]
    fn tables_cover_their_ranges() {
        assert_eq!(lines('─'), Some([0, 1, 0, 1]));
        assert_eq!(lines('┼'), Some([1, 1, 1, 1]));
        assert_eq!(lines('╋'), Some([2, 2, 2, 2]));
        assert_eq!(lines('┌'), Some([0, 1, 1, 0]));
        assert_eq!(lines('┘'), Some([1, 0, 0, 1]));
        assert_eq!(lines('╏'), Some([2, 0, 2, 0]));
        assert_eq!(lines('╔'), Some([0, 3, 3, 0]));
        assert_eq!(lines('╬'), Some([3, 3, 3, 3]));
        assert_eq!(lines('╭'), Some([0, 1, 1, 0]));
        assert_eq!(lines('╰'), Some([1, 1, 0, 0]));
        assert_eq!(lines('╱'), None);
        assert_eq!(lines('╿'), Some([2, 0, 1, 0]));
        for c in ('\u{2500}'..='\u{2570}').chain('\u{2574}'..='\u{257F}') {
            assert!(lines(c).is_some(), "{c} has no entry");
        }
        for c in '\u{2580}'..='\u{259F}' {
            assert!(blocks(c, 7, 16).is_some() && is_sprite(&c.to_string()), "{c} has no entry");
        }
        assert!(blocks('\u{257F}', 7, 16).is_none() && blocks('\u{25A0}', 7, 16).is_none());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn rendered_rounded_corners_join_straight_lines() {
        use gpui::{prelude::*, *};

        struct BoxScene { w: f32, h: f32, t: f32 }
        impl Render for BoxScene {
            fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
                let (w, h, t) = (self.w, self.h, self.t);
                div().size_full().bg(rgb(0)).child(canvas(|_, _, _| {}, move |_, _, window, _| {
                    for (row, text) in ["╭─╮", "│ │", "╰─╯"].iter().enumerate() {
                        for (col, c) in text.chars().enumerate() {
                            paint(&c.to_string(), Bounds::new(
                                point(px(7.3 + col as f32 * w), px(5.7 + row as f32 * h)),
                                size(px(w), px(h)),
                            ), px(t), rgb(0xffffff).into(), window);
                        }
                    }
                }).size_full())
            }
        }

        let mut cx = HeadlessAppContext::with_platform(
            gpui_platform::current_platform(true).text_system(),
            std::sync::Arc::new(()),
            gpui_platform::current_headless_renderer,
        );
        // The headless platform renders at 2x: a 0.5px line is one device pixel.
        for (w, h, t) in [0.5, 1.0].into_iter().flat_map(|t| [(4.2, 11., t), (5.46, 14.3, t), (8.4, 22., t), (10.92, 28.6, t), (16., 32., t)]) {
            let handle = cx.open_window(size(px(80.), px(120.)), |_, cx| cx.new(|_| BoxScene { w, h, t })).unwrap();
            cx.update_window(handle.into(), |_, window, cx| {
                let scale = window.scale_factor();
                let _ = window.draw(cx);
                let image = window.render_to_image().unwrap();
                let snap = |v: f32| (v * scale).round() as u32;
                // Compare each arc endpoint with the neighboring solid arm,
                // including the background on either side of the stroke.
                for row in [0, 2] {
                    let cy = snap(5.7 + row as f32 * h + h / 2.);
                    for boundary in [1, 2] {
                        let edge = snap(7.3 + boundary as f32 * w);
                        for y in cy - 3..=cy + 3 {
                            let a = image.get_pixel(edge - 1, y).0[0];
                            let b = image.get_pixel(edge, y).0[0];
                            assert!(a.abs_diff(b) <= 24, "horizontal join: {w}x{h} scale {scale}, row {row}, edge {boundary}, y {y}: {a} != {b}");
                        }
                    }
                }
                for col in [0, 2] {
                    let cx = snap(7.3 + col as f32 * w + w / 2.);
                    for boundary in [1, 2] {
                        let edge = snap(5.7 + boundary as f32 * h);
                        for x in cx - 3..=cx + 3 {
                            let a = image.get_pixel(x, edge - 1).0[0];
                            let b = image.get_pixel(x, edge).0[0];
                            assert!(a.abs_diff(b) <= 24, "vertical join: {w}x{h} scale {scale}, col {col}, edge {boundary}, x {x}: {a} != {b}");
                        }
                    }
                }
            }).unwrap();
        }
    }

    /// The device pixels `c`'s strokes cover in a `w` x `h` cell at `scale`,
    /// row by row, with a light line `thickness` px thick.
    fn stroke_mask(c: char, (w, h): (f32, f32), scale: f32, thickness: f32) -> Vec<Vec<bool>> {
        let cell = Bounds::new(point(px(0.0), px(0.0)), size(px(w), px(h)));
        let (_, _, dw, dh) = device_cell(cell, scale);
        let mut mask = vec![vec![false; dw as usize]; dh as usize];
        let at = |v: f32| (v * scale).round() as usize;
        strokes(c, cell, scale, light_thickness(px(thickness), scale), |x0, y0, x1, y1| {
            for row in &mut mask[at(y0)..at(y1)] {
                row[at(x0)..at(x1)].fill(true);
            }
        });
        mask
    }

    /// A mask of full-width rows `rows` and full-height columns `cols`.
    fn cross_mask((dw, dh): (usize, usize), rows: std::ops::Range<usize>, cols: std::ops::Range<usize>) -> Vec<Vec<bool>> {
        (0..dh).map(|y| (0..dw).map(|x| rows.contains(&y) || cols.contains(&x)).collect()).collect()
    }

    #[test]
    fn lines_sit_on_ghosttys_device_pixels() {
        // (cell, scale, light thickness px, light rows, light cols, heavy rows, heavy cols),
        // from Ghostty's linesChar: a stroke's top/left edge at floor((cell - stroke) / 2).
        let cases = [
            ((7.0, 16.0), 1.0, 1.0, 7..8, 3..4, 7..9, 2..4),
            ((7.0, 16.0), 2.0, 1.0, 15..17, 6..8, 14..18, 5..9),
            ((14.0, 32.0), 1.0, 2.0, 15..17, 6..8, 14..18, 5..9),
            ((14.0, 32.0), 2.0, 2.0, 30..34, 12..16, 28..36, 10..18),
        ];
        for (cell, scale, thickness, light_rows, light_cols, heavy_rows, heavy_cols) in cases {
            let device = ((cell.0 * scale) as usize, (cell.1 * scale) as usize);
            let check = |c: char, rows: std::ops::Range<usize>, cols: std::ops::Range<usize>| {
                assert_eq!(stroke_mask(c, cell, scale, thickness), cross_mask(device, rows, cols), "{c} in {cell:?} at {scale}x");
            };
            check('─', light_rows.clone(), 0..0);
            check('│', 0..0, light_cols.clone());
            check('┼', light_rows.clone(), light_cols.clone());
            check('━', heavy_rows.clone(), 0..0);
            check('┃', 0..0, heavy_cols.clone());
            check('╋', heavy_rows, heavy_cols);
        }
    }

    /// A `dw` x `dh` mask lit where `on(x, y)`.
    fn mask_of((dw, dh): (usize, usize), on: impl Fn(usize, usize) -> bool) -> Vec<Vec<bool>> {
        (0..dh).map(|y| (0..dw).map(|x| on(x, y)).collect()).collect()
    }

    #[test]
    fn dashes_follow_ghosttys_pixel_layout() {
        // From Ghostty's dashHorizontal / dashVertical: whole-pixel gaps of
        // min(max(4, light), cell / 2n), leftover pixels on the first dashes.
        assert_eq!(stroke_mask('┄', (7.0, 16.0), 1.0, 1.0), mask_of((7, 16), |x, y| y == 7 && [0, 1, 3, 5].contains(&x)));
        assert_eq!(stroke_mask('┄', (7.0, 16.0), 2.0, 1.0), mask_of((14, 32), |x, y| (15..17).contains(&y) && [1, 2, 3, 6, 7, 8, 11, 12].contains(&x)));
        assert_eq!(stroke_mask('┆', (7.0, 16.0), 1.0, 1.0), mask_of((7, 16), |x, y| x == 3 && [0, 1, 2, 3, 6, 7, 8, 11, 12, 13].contains(&y)));
        assert_eq!(stroke_mask('┅', (7.0, 16.0), 1.0, 1.0), mask_of((7, 16), |x, y| (7..9).contains(&y) && [0, 1, 3, 5].contains(&x)));
        // Too narrow for four dashes and their gaps: a solid light line.
        assert_eq!(stroke_mask('┉', (7.0, 16.0), 1.0, 1.0), mask_of((7, 16), |_, y| y == 7));
    }

    #[test]
    fn a_t_onto_a_double_line_keeps_its_gap_open() {
        // Ghostty stops ╧'s up arm at the upper of the two lines and ╟'s
        // right arm at the right one. Only a crossing (╪ ╫) runs through.
        let double_rows = |y: usize| y == 6 || y == 8;
        assert_eq!(stroke_mask('╧', (7.0, 16.0), 1.0, 1.0), mask_of((7, 16), |x, y| double_rows(y) || (x == 3 && y < 7)));
        assert_eq!(stroke_mask('╤', (7.0, 16.0), 1.0, 1.0), mask_of((7, 16), |x, y| double_rows(y) || (x == 3 && y > 8)));
        assert_eq!(stroke_mask('╪', (7.0, 16.0), 1.0, 1.0), mask_of((7, 16), |x, y| double_rows(y) || x == 3));
        let double_cols = |x: usize| x == 2 || x == 4;
        assert_eq!(stroke_mask('╟', (7.0, 16.0), 1.0, 1.0), mask_of((7, 16), |x, y| double_cols(x) || (y == 7 && x > 4)));
        assert_eq!(stroke_mask('╫', (7.0, 16.0), 1.0, 1.0), mask_of((7, 16), |x, y| double_cols(x) || y == 7));
    }

    #[test]
    fn line_thickness_follows_the_fonts_underline() {
        // A 12x24 cell's font can have a 1px underline, where an eighth of
        // the cell would round to 2px: Ghostty draws its box lines 1px.
        assert_eq!(stroke_mask('─', (12.0, 24.0), 1.0, 1.0), cross_mask((12, 24), 11..12, 0..0));
        assert_eq!(stroke_mask('━', (12.0, 24.0), 1.0, 1.0), cross_mask((12, 24), 11..13, 0..0));
        assert_eq!(stroke_mask('│', (12.0, 24.0), 1.0, 1.0), cross_mask((12, 24), 0..0, 5..6));
        // Never thinner than a device pixel.
        assert_eq!(stroke_mask('─', (12.0, 24.0), 2.0, 0.1), cross_mask((24, 48), 23..24, 0..0));
    }

    #[test]
    fn half_lines_reach_past_the_centre_as_in_ghostty() {
        // Ghostty ends a lone arm at the far edge of a light vertical line.
        assert_eq!(stroke_mask('╴', (7.0, 16.0), 1.0, 1.0), (0..16).map(|y| (0..7).map(|x| y == 7 && x < 4).collect()).collect::<Vec<Vec<bool>>>());
        assert_eq!(stroke_mask('╶', (7.0, 16.0), 1.0, 1.0), (0..16).map(|y| (0..7).map(|x| y == 7 && x >= 3).collect()).collect::<Vec<Vec<bool>>>());
        assert_eq!(stroke_mask('╵', (7.0, 16.0), 1.0, 1.0), (0..16).map(|y| (0..7).map(|x| x == 3 && y < 8).collect()).collect::<Vec<Vec<bool>>>());
    }

    #[test]
    fn rounded_corners_and_dashes_have_their_own_shapes() {
        for c in ['╭', '╮', '╯', '╰'] {
            assert!(arc(c).is_some() && is_sprite(&c.to_string()), "{c}");
        }
        for c in ['┄', '┅', '┆', '┇', '┈', '┉', '┊', '┋', '╌', '╍', '╎', '╏'] {
            assert!(dashes(c).is_some() && is_sprite(&c.to_string()), "{c}");
        }
        assert_eq!(arc('┌'), None);
        assert_eq!(dashes('─'), None);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn rendered_powerline_stays_on_its_cell() {
        use gpui::{prelude::*, *};

        struct PowerlineScene;
        impl Render for PowerlineScene {
            fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
                div().size_full().bg(rgb(0)).child(canvas(|_, _, _| {}, move |_, _, window, _| {
                    for (col, c) in ['\u{E0B0}', '\u{E0B5}', '\u{E0B7}'].into_iter().enumerate() {
                        paint(&c.to_string(), Bounds::new(point(px(7.3 + col as f32 * 14.0), px(5.7)), size(px(7.0), px(16.0))), px(0.5), rgb(0xffffff).into(), window);
                    }
                }).size_full())
            }
        }
        let mut cx = HeadlessAppContext::with_platform(
            gpui_platform::current_platform(true).text_system(),
            std::sync::Arc::new(()),
            gpui_platform::current_headless_renderer,
        );
        let handle = cx.open_window(size(px(80.), px(40.)), |_, cx| cx.new(|_| PowerlineScene)).unwrap();
        cx.update_window(handle.into(), |_, window, cx| {
            // At 2x, a 0.5px underline is a one-device-pixel line.
            assert_eq!(window.scale_factor(), 2.0);
            let _ = window.draw(cx);
            let image = window.render_to_image().unwrap();
            let at = |col: u32, x: i32, y: i32| image.get_pixel((15 + col as i32 * 28 + x) as u32, (11 + y) as u32).0[0];
            for y in 0..32 {
                // The arrow's flat side fills its first column (bar the
                // corners its slanted sides cut) and stops at the cell.
                assert_eq!(at(0, -1, y), 0, "E0B0 left of the cell, row {y}");
                assert_eq!(at(0, 14, y), 0, "E0B0 past the tip, row {y}");
                if (2..30).contains(&y) {
                    assert_eq!(at(0, 0, y), 255, "E0B0 row {y}");
                }
            }
            for y in 15..17 {
                // The half circles' straight run: one column inside the cell's edge.
                assert_eq!((at(1, 12, y), at(1, 13, y), at(1, 14, y)), (0, 255, 0), "E0B5 row {y}");
                assert_eq!((at(2, -1, y), at(2, 0, y), at(2, 1, y)), (0, 255, 0), "E0B7 row {y}");
            }
            for x in 0..3 {
                // The top and bottom edges: in the cell's first and last rows, nothing outside.
                assert_eq!((at(1, x, -1), at(1, x, 32)), (0, 0), "E0B5 column {x}");
            }
            // Anti-aliased where they start to curve, so lit only near the butt cap.
            assert!(at(1, 0, 0) > 200 && at(1, 0, 31) > 200, "E0B5 edge rows");
        }).unwrap();
    }

    /// `c`'s powerline path in a `w` x `h` cell at `scale`, in device pixels,
    /// and its light line's width, with the font's underline `thickness` px.
    fn powerline_cmds(c: char, (w, h): (f32, f32), scale: f32, thickness: f32) -> (Vec<Cmd>, f32) {
        let (_, _, dw, dh) = device_cell(Bounds::new(point(px(0.0), px(0.0)), size(px(w), px(h))), scale);
        let t = light_thickness(px(thickness), scale) * scale;
        let mut cmds = Vec::new();
        powerline(c, dw, dh, t, |cmd| cmds.push(cmd));
        (cmds, t)
    }

    #[test]
    fn half_circle_outline_is_a_light_line_inside_the_shape() {
        // Ghostty's drawE0B5 insets the outline by half its width, so the
        // stroke stays inside the cell: (cell, scale, underline px) ->
        // device rows of the top edge, columns and rows of the straight
        // run, rows of the bottom edge.
        let cases = [
            ((7.0, 16.0), 1.0, 1.0, (0.0, 1.0), (6.0, 7.0), (7.0, 9.0), (15.0, 16.0)),
            ((7.0, 16.0), 2.0, 1.0, (0.0, 2.0), (12.0, 14.0), (14.0, 18.0), (30.0, 32.0)),
            ((14.0, 32.0), 1.0, 2.0, (0.0, 2.0), (12.0, 14.0), (14.0, 18.0), (30.0, 32.0)),
            ((14.0, 32.0), 2.0, 2.0, (0.0, 4.0), (24.0, 28.0), (28.0, 36.0), (60.0, 64.0)),
            // A 1px underline on a 12px-wide cell gives Ghostty's 1px line,
            // not an eighth of the cell (2px).
            ((12.0, 24.0), 1.0, 1.0, (0.0, 1.0), (11.0, 12.0), (12.0, 12.0), (23.0, 24.0)),
        ];
        for (cell, scale, thickness, top, cols, rows, bottom) in cases {
            let (cmds, t) = powerline_cmds('\u{E0B5}', cell, scale, thickness);
            let [Cmd::Move(0.0, y0), Cmd::Cubic(.., x1, y1), Cmd::Line(x2, y2), Cmd::Cubic(.., 0.0, y3)] = cmds[..] else { panic!("{cmds:?}") };
            assert_eq!(x1, x2, "{cell:?} at {scale}x");
            let band = |at: f32| (at - t / 2.0, at + t / 2.0);
            assert_eq!((band(y0), band(x2), (y1, y2), band(y3)), (top, cols, rows, bottom), "{cell:?} at {scale}x");
            // The left-facing one mirrors it onto the cell's first columns.
            let (mirrored, _) = powerline_cmds('\u{E0B7}', cell, scale, thickness);
            let width = (cell.0 * scale).round();
            assert_eq!(mirrored, cmds.iter().map(|cmd| cmd.mirrored(width)).collect::<Vec<_>>());
            assert!(matches!(mirrored[2], Cmd::Line(x, _) if band(x) == (width - cols.1, width - cols.0)));
        }
    }

    /// The device pixels block element `c` covers in a `w` x `h` cell at
    /// `scale`, and its coverage byte. Panics if two rectangles overlap.
    fn block_mask(c: char, (w, h): (f32, f32), scale: f32) -> (Vec<Vec<bool>>, u8) {
        let (_, _, dw, dh) = device_cell(Bounds::new(point(px(0.0), px(0.0)), size(px(w), px(h))), scale);
        let (rects, shade) = blocks(c, dw as i32, dh as i32).unwrap();
        let mut mask = vec![vec![false; dw as usize]; dh as usize];
        for [x0, y0, x1, y1] in rects {
            assert!(0 <= x0 && x0 < x1 && x1 <= dw as i32 && 0 <= y0 && y0 < y1 && y1 <= dh as i32, "{c} {rects:?}", rects = [x0, y0, x1, y1]);
            for row in &mut mask[y0 as usize..y1 as usize] {
                for px in &mut row[x0 as usize..x1 as usize] {
                    assert!(!*px, "{c}: overlapping rectangles in {w}x{h} at {scale}x");
                    *px = true;
                }
            }
        }
        (mask, shade)
    }

    #[test]
    fn blocks_cover_ghosttys_device_pixels() {
        // Worked by hand from Ghostty 1.4.0's block.zig and common.zig,
        // rounding half away from zero: (cell, scale, device size,
        // round(height * n / 8) and round(width * n / 8) for n = 1..7).
        // A half is n = 4: round(len / 2) pixels, against its edge.
        let cases = [
            ((7.0, 16.0), 1.0, (7, 16), [2, 4, 6, 8, 10, 12, 14], [1, 2, 3, 4, 4, 5, 6]),
            ((7.0, 16.0), 2.0, (14, 32), [4, 8, 12, 16, 20, 24, 28], [2, 4, 5, 7, 9, 11, 12]),
            ((14.0, 32.0), 1.0, (14, 32), [4, 8, 12, 16, 20, 24, 28], [2, 4, 5, 7, 9, 11, 12]),
            ((14.0, 32.0), 2.0, (28, 64), [8, 16, 24, 32, 40, 48, 56], [4, 7, 11, 14, 18, 21, 25]),
            ((9.0, 19.0), 1.0, (9, 19), [2, 5, 7, 10, 12, 14, 17], [1, 2, 3, 5, 6, 7, 8]),
            ((9.0, 19.0), 2.0, (18, 38), [5, 10, 14, 19, 24, 29, 33], [2, 5, 7, 9, 11, 14, 16]),
        ];
        for (cell, scale, (dw, dh), heights, widths) in cases {
            let check = |c: char, shade: u8, on: &dyn Fn(usize, usize) -> bool| {
                assert_eq!(block_mask(c, cell, scale), (mask_of((dw, dh), on), shade), "{c} in {cell:?} at {scale}x");
            };
            let (half_w, half_h) = (widths[3], heights[3]);
            for n in 1..=7 {
                let lower = char::from_u32('▁' as u32 + n as u32 - 1).unwrap();
                check(lower, 0xff, &|_, y| y >= dh - heights[n - 1]);
                let left = char::from_u32('▏' as u32 + 1 - n as u32).unwrap();
                check(left, 0xff, &|x, _| x < widths[n - 1]);
            }
            check('▀', 0xff, &|_, y| y < half_h);
            check('▐', 0xff, &|x, _| x >= dw - half_w);
            check('▔', 0xff, &|_, y| y < heights[0]);
            check('▕', 0xff, &|x, _| x >= dw - widths[0]);
            check('█', 0xff, &|_, _| true);
            check('░', 0x40, &|_, _| true);
            check('▒', 0x80, &|_, _| true);
            check('▓', 0xc0, &|_, _| true);
            // Quadrants: fill(.zero, .half) ends at round(len / 2), and
            // fill(.half, .full) starts at len - round(len / 2).
            let (l, r) = (|x: usize| x < half_w, |x: usize| x >= dw - half_w);
            let (t, b) = (|y: usize| y < half_h, |y: usize| y >= dh - half_h);
            check('▘', 0xff, &|x, y| l(x) && t(y));
            check('▝', 0xff, &|x, y| r(x) && t(y));
            check('▖', 0xff, &|x, y| l(x) && b(y));
            check('▗', 0xff, &|x, y| r(x) && b(y));
            check('▚', 0xff, &|x, y| (l(x) && t(y)) || (r(x) && b(y)));
            check('▞', 0xff, &|x, y| (r(x) && t(y)) || (l(x) && b(y)));
            check('▙', 0xff, &|x, y| (l(x) && t(y)) || b(y));
            check('▛', 0xff, &|x, y| t(y) || (l(x) && b(y)));
            check('▜', 0xff, &|x, y| t(y) || (r(x) && b(y)));
            check('▟', 0xff, &|x, y| (r(x) && t(y)) || b(y));
        }
        // An odd cell's halves share its middle pixel: ▐ starts at column 3 of 7.
        assert_eq!(block_mask('▐', (7.0, 16.0), 1.0).0[0], [false, false, false, true, true, true, true]);
    }

    #[test]
    fn blocks_land_on_device_pixels_at_fractional_origins() {
        // paint maps a block's device rectangle to (dx + x0) / scale and
        // snaps it back: every edge must come back as that exact device pixel.
        for scale in [1.0f32, 1.25, 1.5, 2.0, 3.0] {
            for i in 0..200 {
                let (x, y) = (7.3 + i as f32 * 7.13, 5.7 + i as f32 * 16.37);
                let (dx, dy, dw, dh) = device_cell(Bounds::new(point(px(x), px(y)), size(px(7.13), px(16.37))), scale);
                for c in BLOCKS {
                    for [x0, y0, x1, y1] in blocks(c, dw as i32, dh as i32).unwrap().0 {
                        for (origin, edge) in [(dx, x0), (dy, y0), (dx, x1), (dy, y1)] {
                            let logical = (origin + edge as f32) / scale;
                            assert_eq!((logical * scale).round(), origin + edge as f32, "{c} at {scale}x, cell {i}");
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn blocks_stay_disjoint_in_any_cell() {
        for w in 0..40 {
            for h in 0..80 {
                for c in BLOCKS {
                    let (rects, _) = blocks(c, w, h).unwrap();
                    let area: i32 = rects.iter().map(|[x0, y0, x1, y1]| (x1 - x0) * (y1 - y0)).sum();
                    let lit = (0..w).flat_map(|x| (0..h).map(move |y| (x, y)))
                        .filter(|&(x, y)| rects.iter().any(|&[x0, y0, x1, y1]| x0 <= x && x < x1 && y0 <= y && y < y1)).count();
                    assert_eq!(area as usize, lit, "{c} in {w}x{h}: {rects:?}");
                    assert!(rects.iter().all(|&[x0, y0, x1, y1]| 0 <= x0 && x0 < x1 && x1 <= w && 0 <= y0 && y0 < y1 && y1 <= h), "{c} in {w}x{h}: {rects:?}");
                }
            }
        }
    }

    #[test]
    fn powerline_shapes_follow_ghosttys_geometry() {
        use Cmd::*;
        const K: f32 = (std::f32::consts::SQRT_2 - 1.0) * 4.0 / 3.0;
        // Chevrons: corner to the middle of the far side and back, a light line wide.
        assert_eq!(powerline_cmds('\u{E0B1}', (7.0, 16.0), 1.0, 1.0), (vec![Move(0.0, 0.0), Line(7.0, 8.0), Line(0.0, 16.0)], 1.0));
        assert_eq!(powerline_cmds('\u{E0B3}', (7.0, 16.0), 2.0, 1.0), (vec![Move(14.0, 0.0), Line(0.0, 16.0), Line(14.0, 32.0)], 2.0));
        assert_eq!(powerline_cmds('\u{E0B1}', (12.0, 24.0), 1.0, 1.0).1, 1.0);
        // Solid shapes fill exactly the cell, nothing past its sides.
        assert_eq!(powerline_cmds('\u{E0B0}', (7.0, 16.0), 2.0, 1.0).0, vec![Move(0.0, 0.0), Line(14.0, 16.0), Line(0.0, 32.0), Close]);
        assert_eq!(powerline_cmds('\u{E0B2}', (7.0, 16.0), 1.0, 1.0).0, vec![Move(7.0, 0.0), Line(0.0, 8.0), Line(7.0, 16.0), Close]);
        assert_eq!(powerline_cmds('\u{E0BC}', (7.0, 16.0), 1.0, 1.0).0, vec![Move(0.0, 0.0), Line(7.0, 0.0), Line(0.0, 16.0), Close]);
        // A half circle, not a half ellipse: radius min(w, h/2), straight between its arcs.
        assert_eq!(powerline_cmds('\u{E0B4}', (7.0, 16.0), 1.0, 1.0).0,
            vec![Move(0.0, 0.0), Cubic(7.0 * K, 0.0, 7.0, 7.0 - 7.0 * K, 7.0, 7.0), Line(7.0, 9.0), Cubic(7.0, 9.0 + 7.0 * K, 7.0 * K, 16.0, 0.0, 16.0), Close]);
        assert_eq!(powerline_cmds('\u{E0B6}', (12.0, 16.0), 1.0, 1.0).0,
            vec![Move(12.0, 0.0), Cubic(12.0 - 8.0 * K, 0.0, 4.0, 8.0 - 8.0 * K, 4.0, 8.0), Line(4.0, 8.0), Cubic(4.0, 8.0 + 8.0 * K, 12.0 - 8.0 * K, 16.0, 12.0, 16.0), Close]);
        // Diagonals overshoot each corner by half a pixel along their slope.
        assert_eq!(powerline_cmds('\u{E0B9}', (8.0, 16.0), 1.0, 1.0).0, vec![Move(-0.25, -0.5), Line(8.25, 16.5)]);
        assert_eq!(powerline_cmds('\u{E0BD}', (8.0, 16.0), 2.0, 1.0).0, vec![Move(16.25, -0.5), Line(-0.25, 32.5)]);
        for c in '\u{E0B0}'..='\u{E0BF}' {
            assert!(is_sprite(&c.to_string()) && !powerline_cmds(c, (7.0, 16.0), 1.0, 1.0).0.is_empty(), "{c:?}");
        }
    }
}
