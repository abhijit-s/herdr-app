//! Sprites that a `TimedTransformation` keeps moving with no redraw: frames of
//! a cycle (`Easing::Frame`) take turns, glyphs and emoji animate inside
//! `Window::with_sprite_animation` (glyphs grayscale, emoji by opacity), and a
//! sprite drawn fully transparent is left out, so it keeps nothing animating.
use gpui::{
    App, Context, Easing, IntoElement, Render, TestAppContext, TimedTransformation, Transformation, VisualTestContext, Window, div, prelude::*, px,
    red, svg, transparent_black,
};
use std::{cell::Cell, rc::Rc, time::Duration};

const SQUARE_SVG: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="8" height="16"/></svg>"#;
const SLOT: Duration = Duration::from_millis(100);
const FRAMES: u32 = 3;

/// Frame `index` of `count`, each shown for one `SLOT`.
fn frame(index: u32, count: u32) -> TimedTransformation {
    TimedTransformation::new(SLOT * count)
        .from(Transformation::alpha(0.))
        .to(Transformation::alpha(1.))
        .with_alpha_easing(Easing::Frame { index, count })
        .with_max_fps(1000. / SLOT.as_millis() as f32)
}

/// The rendered frame's monochrome sprites' alphas, left to right, after
/// moving the clock on by `advance`.
fn alphas_after(cx: &mut VisualTestContext, advance: Duration) -> Vec<f32> {
    cx.executor().advance_clock(advance);
    cx.update(|window, cx| {
        window.advance_painted_animations(cx);
        let mut sprites = window.painted_monochrome_sprites();
        sprites.sort_by(|a, b| a.bounds.origin.x.0.total_cmp(&b.bounds.origin.x.0));
        sprites.iter().map(|sprite| sprite.color.a).collect()
    })
}

fn one_hot(shown: u32) -> Vec<f32> {
    (0..FRAMES).map(|i| if i == shown { 1. } else { 0. }).collect()
}

struct SvgFrames(Rc<Cell<usize>>);

impl Render for SvgFrames {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        self.0.set(self.0.get() + 1);
        div().flex().children((0..FRAMES).map(|i| svg().data(SQUARE_SVG).size(px(16.)).text_color(red()).with_timed_transformation(frame(i, FRAMES))))
    }
}

fn a_frame_cycle_shows_exactly_its_frame_at_each_slot(cx: &mut TestAppContext) {
    let renders = Rc::new(Cell::new(0));
    let (_, cx) = cx.add_window_view({
        let renders = renders.clone();
        move |_, _| SvgFrames(renders)
    });
    cx.run_until_parked();
    let drawn = renders.get();
    assert_eq!(cx.update(|window, _| window.painted_animation_frame_interval()), Some(SLOT), "one present a slot");
    assert_eq!(alphas_after(cx, Duration::ZERO), one_hot(0));
    for slot in 1..=2 * FRAMES {
        assert_eq!(alphas_after(cx, SLOT / 2), one_hot((slot - 1) % FRAMES), "mid slot {}", slot - 1);
        assert_eq!(alphas_after(cx, SLOT / 2), one_hot(slot % FRAMES), "start of slot {slot}");
    }
    assert_eq!(renders.get(), drawn, "the frames step with no redraw");
}

struct Invisible;

impl Render for Invisible {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        let spin = TimedTransformation::rotation(Duration::from_secs(1), Transformation::default()).with_max_fps(10.);
        div()
            .child(svg().data(SQUARE_SVG).size(px(16.)).text_color(transparent_black()).with_timed_transformation(spin))
            .child(div().opacity(0.).child(svg().data(SQUARE_SVG).size(px(16.)).text_color(red()).with_timed_transformation(frame(0, FRAMES))))
    }
}

fn a_sprite_drawn_fully_transparent_adds_no_animation(cx: &mut TestAppContext) {
    let (_, cx) = cx.add_window_view(|_, _| Invisible);
    cx.run_until_parked();
    cx.update(|window, _| {
        assert!(window.painted_monochrome_sprites().is_empty(), "nothing visible is drawn");
        assert_eq!(window.painted_animation_frame_interval(), None, "and nothing keeps the window presenting");
    });
}

#[cfg(target_os = "macos")]
mod text {
    use super::*;
    use gpui::{TextAlign, TextRun, canvas, font, point};

    // x of each text run: three glyph frames, one glyph outside the cycle,
    // and an emoji that is frame 1 of 2.
    const GLYPH_X: [f32; 4] = [0., 20., 40., 60.];
    const EMOJI_X: f32 = 80.;

    fn paint_text(text: &'static str, family: &'static str, x: f32, window: &mut Window, cx: &mut App) {
        let run = TextRun { len: text.len(), font: font(family), color: red(), background_color: None, underline: None, strikethrough: None };
        let line = window.text_system().shape_line(text.into(), px(14.), &[run], None);
        line.paint(point(px(x), px(0.)), px(20.), TextAlign::Left, None, window, cx).unwrap();
    }

    struct TextFrames(Rc<Cell<usize>>);

    impl Render for TextFrames {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            self.0.set(self.0.get() + 1);
            canvas(
                |_, _, _| {},
                |_, _, window, cx| {
                    window.with_glyph_subpixel(true, |window| {
                        for (i, text) in ["a", "b", "c"].into_iter().enumerate() {
                            window.with_sprite_animation(frame(i as u32, FRAMES), |window| paint_text(text, "JetBrains Mono", GLYPH_X[i], window, cx));
                        }
                        paint_text("d", "JetBrains Mono", GLYPH_X[3], window, cx);
                        window.with_sprite_animation(frame(1, 2), |window| paint_text("😀", "Apple Color Emoji", EMOJI_X, window, cx));
                    });
                },
            )
            .size_full()
        }
    }

    fn emoji_opacity(cx: &mut VisualTestContext) -> f32 {
        let sprites = cx.update(|window, _| window.painted_polychrome_sprites());
        assert_eq!(sprites.len(), 1, "one emoji");
        sprites[0].opacity
    }

    pub fn glyphs_and_emoji_step_through_their_frames_with_no_redraw(cx: &mut TestAppContext) {
        cx.update(|cx| {
            let bytes: &'static [u8] = include_bytes!("../assets/fonts/JetBrainsMono-Variable.ttf");
            cx.text_system().add_fonts(vec![bytes.into()]).unwrap();
        });
        let renders = Rc::new(Cell::new(0));
        let (_, cx) = cx.add_window_view({
            let renders = renders.clone();
            move |_, _| TextFrames(renders)
        });
        // Subpixel glyphs show only at 1x.
        cx.simulate_scale_factor_change(1.);
        cx.run_until_parked();
        let drawn = renders.get();

        let subpixel = cx.update(|window, _| window.painted_subpixel_sprites());
        assert_eq!(subpixel.len(), 1, "only the glyph outside the cycle draws subpixel");
        assert!(subpixel[0].bounds.origin.x.0 > GLYPH_X[2] + 10., "and that is the last glyph");

        assert_eq!(alphas_after(cx, Duration::ZERO), one_hot(0), "the three glyph frames, grayscale");
        assert_eq!(emoji_opacity(cx), 0., "the emoji is frame 1 of 2");
        for slot in 1..=2 * FRAMES {
            assert_eq!(alphas_after(cx, SLOT), one_hot(slot % FRAMES), "slot {slot}");
            assert_eq!(emoji_opacity(cx), (slot % 2) as f32, "the emoji fades by opacity in slot {slot}");
        }
        assert_eq!(renders.get(), drawn, "glyphs and emoji step with no redraw");
    }
}

/// Runs each check in a fresh app. On macOS the app shapes and rasterises
/// with CoreText, which the platform makes on the main thread, so this test
/// has no harness.
fn run(name: &str, check: impl FnOnce(&mut TestAppContext)) {
    let dispatcher = gpui::TestDispatcher::new(0);
    #[cfg(target_os = "macos")]
    let mut cx = TestAppContext::build_with_text_system(dispatcher, None, gpui_platform::current_platform(true).text_system());
    #[cfg(not(target_os = "macos"))]
    let mut cx = TestAppContext::build(dispatcher, None);
    check(&mut cx);
    println!("test {name} ... ok");
}

fn main() {
    run("a_frame_cycle_shows_exactly_its_frame_at_each_slot", a_frame_cycle_shows_exactly_its_frame_at_each_slot);
    run("a_sprite_drawn_fully_transparent_adds_no_animation", a_sprite_drawn_fully_transparent_adds_no_animation);
    #[cfg(target_os = "macos")]
    run("glyphs_and_emoji_step_through_their_frames_with_no_redraw", text::glyphs_and_emoji_step_through_their_frames_with_no_redraw);
}
