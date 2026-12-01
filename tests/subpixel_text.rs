#![cfg_attr(not(target_os = "macos"), allow(dead_code, unused_imports))]
//! Exact glyph x, with real rasterising: a glyph painted at a phase
//! (`Window::with_glyph_phase`) lands a whole pixel plus its quarter variant
//! plus the phase to the right, and the CoreGraphics rasteriser moves its ink
//! by exactly that shift. At phase 0 `paint_glyph` keeps upstream's
//! quarter-pixel rounding.
//! The checks here are grayscale; subpixel glyphs join them with the macOS
//! subpixel rasteriser.
use gpui::*;

const TERMINAL_TEXT: &str = "fn main() { let ok = x != 0x1f; } // quick brown fox @ 0O lI1";

#[derive(Clone, Copy, PartialEq)]
struct Text {
    family: &'static str,
    text: &'static str,
    size: f32,
}

// The person's terminal font: JetBrains Mono 12.
const TERMINAL: Text = Text { family: "JetBrains Mono", text: TERMINAL_TEXT, size: 12. };

fn add_fonts(cx: &mut App) {
    let fonts: [&'static [u8]; 1] = [include_bytes!("../assets/fonts/JetBrainsMono-Variable.ttf")];
    cx.text_system().add_fonts(fonts.into_iter().map(Into::into).collect()).unwrap();
}

/// Upstream's quarter-pixel rounding in `paint_glyph`, with its
/// `round_half_toward_zero`.
fn upstream_raster_origin(origin: Point<f32>) -> (Point<f32>, Point<u8>) {
    let round = |v: f32| (v.abs() - 0.5).ceil().copysign(v);
    let quantized = Point::new(
        round(origin.x * SUBPIXEL_VARIANTS_X as f32) / SUBPIXEL_VARIANTS_X as f32,
        round(origin.y * SUBPIXEL_VARIANTS_Y as f32) / SUBPIXEL_VARIANTS_Y as f32,
    );
    let variant = Point::new(
        (quantized.x.fract() * SUBPIXEL_VARIANTS_X as f32) as u8,
        (quantized.y.fract() * SUBPIXEL_VARIANTS_Y as f32) as u8,
    );
    (quantized.map(f32::trunc), variant)
}

/// At phase 0 `glyph_raster_origin` is upstream's rounding, bit for bit,
/// across every eighth of a pixel from -40 to 40 and some odd fractions; at a
/// phase, an origin a whole pixel plus the phase past zero draws at that whole
/// pixel, variant 0. `glyph_phase` keeps the phase-0 atlas key for whole moves.
fn check_raster_origin() {
    let mut origins: Vec<f32> = (-320..=320).map(|i| i as f32 / 8.).collect();
    origins.extend([0.1, 0.37, 1.13, 7.6249, 7.6251, -3.3, 12.875_001, 1e-7, -1e-7, -0.0]);
    for &x in &origins {
        for &y in &[0.0f32, 10.5, 11.5, -2.5, 13.2] {
            let origin = point(x, y);
            let (whole, variant) = glyph_raster_origin(origin, 0.);
            let (up_whole, up_variant) = upstream_raster_origin(origin);
            assert_eq!(variant, up_variant, "variant at {origin:?}");
            assert_eq!((whole.x.to_bits(), whole.y.to_bits()), (up_whole.x.to_bits(), up_whole.y.to_bits()), "origin at {origin:?}");
        }
    }
    for phase in [0.1f32, 0.3, 0.5, 0.9] {
        for whole in [-3i32, 0, 1, 17, 400] {
            let (at, variant) = glyph_raster_origin(point(whole as f32 + phase, 0.), phase);
            assert_eq!((at.x, variant.x), (whole as f32, 0), "phase {phase} at {whole}");
        }
    }
    assert_eq!(glyph_phase(-0.0).to_bits(), 0.0f32.to_bits());
    assert_eq!(glyph_phase(0.999_999_94), 0.0);
    assert_eq!(glyph_phase(3.0), 0.0);
    assert_eq!(glyph_phase(f32::NAN), 0.0);
    assert!((glyph_phase(2.25) - 0.25).abs() < 1e-6);
    assert!((glyph_phase(-0.25) - 0.75).abs() < 1e-6);
    println!("raster origin: phase 0 matches upstream at {} origins", origins.len() * 5);
}

/// A glyph rasterised at a phase (`RenderGlyphParams::subpixel_phase`, as the
/// terminal paints its cells) moves its ink right by the phase, thickened and
/// plain, alone and on top of a quarter variant: the ink's centre across every
/// terminal glyph moves by the whole shift within 0.03 device px, its total
/// within 1%.
fn check_phase_moves_ink(text_system: &std::sync::Arc<dyn PlatformTextSystem>) {
    let font_id = text_system.font_id(&font(TERMINAL.family)).unwrap();
    let glyphs: Vec<GlyphId> = TERMINAL.text.chars().filter_map(|c| text_system.glyph_for_char(font_id, c)).collect();
    // Grayscale only: subpixel glyphs need the macOS subpixel rasteriser.
    for subpixel in [false] {
        for thicken in [GlyphThicken::Off, GlyphThicken::Strength(30)] {
            // The ink's summed coverage, its first moment across in device pixels,
            // how many texels' channels differ by more than a tenth, and how many
            // inked glyphs have no such texel (gray in every channel).
            let ink = |variant: u8, phase: f32| {
                let (mut sum, mut moment, mut colored, mut gray) = (0.0f64, 0.0f64, 0usize, 0usize);
                for &glyph_id in &glyphs {
                    let params = RenderGlyphParams {
                        font_id,
                        glyph_id,
                        font_size: px(TERMINAL.size),
                        subpixel_variant: point(variant, 0),
                        subpixel_phase: phase,
                        scale_factor: 1.0,
                        is_emoji: false,
                        subpixel_rendering: subpixel,
                        dilation: 0,
                        thicken,
                        foreground: [0, 0, 0, 255],
                    };
                    let bounds = text_system.glyph_raster_bounds(&params).unwrap();
                    if bounds.is_zero() {
                        continue;
                    }
                    let (size, bytes) = text_system.rasterize_glyph(&params, bounds).unwrap();
                    let channels = if subpixel { 4 } else { 1 };
                    let width = size.width.0 as usize;
                    let (mut inked, mut glyph_colored) = (false, false);
                    for (i, texel) in bytes.chunks_exact(channels).enumerate() {
                        let rgb = &texel[..channels.min(3)];
                        let a = rgb.iter().map(|&v| v as f64).sum::<f64>() / rgb.len() as f64;
                        sum += a;
                        moment += a * (bounds.origin.x.0 as f64 + (i % width) as f64 + 0.5);
                        let differ = rgb.iter().max().unwrap() - rgb.iter().min().unwrap() > 25;
                        colored += differ as usize;
                        (inked, glyph_colored) = (inked || a > 0.0, glyph_colored || differ);
                    }
                    gray += (inked && !glyph_colored) as usize;
                }
                (sum, moment / sum, colored, gray)
            };
            let (base_sum, base_x, _, base_gray) = ink(0, 0.0);
            assert!(!subpixel || base_gray == 0, "subpixel at no shift, {thicken:?}: {base_gray} glyphs drew gray");
            for (variant, phase) in [(0u8, 0.1f32), (0, 0.9), (3, 0.8)] {
                let (sum, x, colored, gray) = ink(variant, phase);
                assert_eq!(colored > 0, subpixel, "phase {phase} on variant {variant}, subpixel {subpixel}, {thicken:?}: {colored} colored texels");
                assert!(!subpixel || gray == 0, "phase {phase} on variant {variant}, {thicken:?}: {gray} subpixel glyphs drew gray (swash fell back)");
                let shift = variant as f64 / 4.0 + phase as f64;
                let moved = x - base_x;
                println!("phase {phase} on variant {variant}, subpixel {subpixel}, thicken {thicken:?}: ink moved {moved:+.3} device px (shift {shift}), ink {:+.2}%, {colored} colored texels", (sum / base_sum - 1.0) * 100.0);
                assert!((moved - shift).abs() < 0.03, "phase {phase} on variant {variant}, subpixel {subpixel}, {thicken:?}: ink moved {moved}, not {shift}");
                assert!((sum / base_sum - 1.0).abs() < 0.01, "phase {phase} on variant {variant}, subpixel {subpixel}, {thicken:?}: ink {sum} against {base_sum}");
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn main() {
    check_raster_origin();
    let platform_text_system = gpui_platform::current_platform(true).text_system();
    let mut cx = HeadlessAppContext::with_platform(platform_text_system.clone(), std::sync::Arc::new(()), gpui_platform::current_headless_renderer);
    cx.update(add_fonts);
    check_phase_moves_ink(&platform_text_system);
}

#[cfg(not(target_os = "macos"))]
fn main() {}
