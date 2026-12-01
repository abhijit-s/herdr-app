#![cfg_attr(not(target_os = "macos"), allow(dead_code, unused_imports))]
//! Real GPU readback: `Window::set_veil` lays one quad over the whole frame,
//! above everything else it paints: opaque quads (drawn first, writing the
//! depth buffer), a translucent rounded quad with a border, glyphs and a
//! deferred draw of the highest priority. A half-black veil halves every
//! pixel; an opaque veil leaves only its own color. Prints the largest
//! channel difference from that and where the veil sits in the draw order.
use gpui::{prelude::*, *};

const WIDTH: f32 = 120.;
const HEIGHT: f32 = 60.;
const TEXT: &str = "veiled 0123";

struct Layers {
    veil: Option<Hsla>,
    // Without text only quads hold the topmost order, so the veil shares it.
    text: bool,
}

impl Render for Layers {
    fn render(&mut self, window: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        window.set_veil(self.veil);
        let text = self.text;
        div()
            .size_full()
            .child(
                canvas(
                    |_, _, _| {},
                    move |_, _, window, cx| {
                        window.paint_quad(fill(Bounds::new(point(px(0.), px(0.)), size(px(WIDTH), px(HEIGHT))), rgb(0xffffff)));
                        window.paint_quad(fill(Bounds::new(point(px(4.), px(4.)), size(px(30.), px(30.))), rgb(0xd03030)));
                        let rounded = Bounds::new(point(px(20.), px(14.)), size(px(40.), px(30.)));
                        window.paint_quad(quad(rounded, px(6.), hsla(0.33, 0.8, 0.4, 0.5), px(2.), rgb(0x2040c0), BorderStyle::Solid));
                        if !text {
                            return;
                        }
                        let run = TextRun { len: TEXT.len(), font: font("JetBrains Mono"), color: rgb(0x101010).into(), background_color: None, underline: None, strikethrough: None };
                        let line = window.text_system().shape_line(TEXT.into(), px(10.), &[run], None);
                        line.paint(point(px(2.), px(40.)), px(16.), TextAlign::Left, None, window, cx).unwrap();
                    },
                )
                .size_full(),
            )
            .child(deferred(div().absolute().top(px(8.)).left(px(80.)).size(px(30.)).bg(rgb(0x30a030))).with_priority(usize::MAX))
    }
}

/// The frame drawn under `veil`, and (veil order, primitives at that order,
/// quads at that order) when there is a veil.
fn draw(cx: &mut HeadlessAppContext, veil: Option<Hsla>, text: bool) -> (image::RgbaImage, Option<(u32, usize, usize)>) {
    let window = cx.open_window(size(px(WIDTH), px(HEIGHT)), |_, cx| cx.new(|_| Layers { veil, text })).unwrap();
    cx.update_window(window.into(), |_, window, cx| {
        let _ = window.draw(cx);
        let image = window.render_to_image().expect("real GPU screenshot");
        let quads = window.painted_quads();
        let orders = window.painted_orders();
        let placement = veil.map(|veil| {
            let last = quads.last().expect("the veil is painted");
            assert_eq!(last.background, Background::from(veil), "the veil is the last quad drawn");
            let viewport = window.viewport_size().scale(window.scale_factor());
            assert_eq!((last.bounds.origin, last.bounds.size), (Point::default(), viewport), "the veil covers the window");
            assert!(orders.iter().all(|o| *o <= last.order), "nothing is ordered above the veil");
            let at = orders.iter().filter(|o| **o == last.order).count();
            let quads_at = quads.iter().filter(|q| q.order == last.order).count();
            // Primitives sharing the veil's order draw by kind (shadows, then quads in
            // paint order), so the veil is above them only if they are all quads.
            assert_eq!(at, quads_at, "only quads share the veil's order");
            (last.order, at, quads_at)
        });
        (image, placement)
    })
    .unwrap()
}

fn max_difference(image: &image::RgbaImage, expected: impl Fn([u8; 4]) -> [f32; 3], under: &image::RgbaImage) -> f32 {
    image
        .pixels()
        .zip(under.pixels())
        .flat_map(|(p, u)| {
            let e = expected(u.0);
            (0..3).map(move |k| (p.0[k] as f32 - e[k]).abs())
        })
        .fold(0., f32::max)
}

#[cfg(target_os = "macos")]
fn main() {
    let mut cx = HeadlessAppContext::with_platform(
        gpui_platform::current_platform(true).text_system(),
        std::sync::Arc::new(()),
        gpui_platform::current_headless_renderer,
    );
    let mono: &'static [u8] = include_bytes!("../assets/fonts/JetBrainsMono-Variable.ttf");
    cx.update(|cx| cx.text_system().add_fonts(vec![mono.into()]).unwrap());

    for text in [true, false] {
        let (plain, none) = draw(&mut cx, None, text);
        assert!(none.is_none());
        // Below the rounded quad, only glyphs are dark.
        let inked = plain.enumerate_pixels().filter(|(_, y, p)| *y as f32 >= 46. * 2. && p.0[..3].iter().all(|c| *c < 0x80)).count();
        assert_eq!(inked > 0, text, "the text is drawn when asked for");

        let (half, placement) = draw(&mut cx, Some(hsla(0., 0., 0., 0.5)), text);
        let placement = placement.unwrap();
        let half_diff = max_difference(&half, |u| [0, 1, 2].map(|k| u[k] as f32 * 0.5), &plain);
        println!("text {text}: half-black veil: order {placement:?} (order, primitives at it, quads at it), max channel difference from half the frame {half_diff}");
        assert!(half_diff <= 1.0, "every pixel, glyphs included, is halved under the veil");
        assert_eq!(placement.1 > 1, !text, "the veil shares the topmost order only when quads alone hold it");

        let grey = rgb(0x808080);
        let (opaque, placement) = draw(&mut cx, Some(grey.into()), text);
        let opaque_diff = max_difference(&opaque, |_| [128.; 3], &plain);
        println!("text {text}: opaque veil: order {:?}, max channel difference from the veil color {opaque_diff}", placement.unwrap());
        assert!(opaque_diff <= 1.0, "an opaque veil hides everything, glyphs included");
    }
}

#[cfg(not(target_os = "macos"))]
fn main() {}
