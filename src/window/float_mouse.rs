//! Moving and resizing floating panes with the mouse (phase 2 of
//! `fork/design/floating-panes.md`): the header's empty area, shown always or
//! on hover (else a top grip), or Alt anywhere moves a float; its controls keep
//! their presses (`herdr_shell::press_claim`). Lanes on its edges and corners resize
//! it. While a gesture runs its rect lives here, not in the model, and its
//! terminal keeps its size; the release makes one model edit (`pane.float_move`),
//! so the document is written and `panes()` published once per gesture.

use super::*;
use crate::float_pane::{MIN_COLS, MIN_ROWS, Rect};
use crate::layout::Edge;
use crate::terminal::TerminalView;

/// The resize lanes' width, straddling the frame line, and the move grip's height, px at zoom 1.
pub(super) const LANE: f32 = 6.0;
/// How far the pointer moves before a press becomes a drag.
const DRAG_START: f32 = 4.0;
/// A resize held still this long resizes the program once meanwhile.
pub(super) const STILL: Duration = Duration::from_millis(150);

/// Which edges a gesture moves; none is a move of the whole float.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(super) struct Sides {
    pub left: bool,
    pub right: bool,
    pub top: bool,
    pub bottom: bool,
}

impl Sides {
    const MOVE: Sides = Sides { left: false, right: false, top: false, bottom: false };

    fn moves(self) -> bool {
        self == Self::MOVE
    }

    fn cursor(self) -> CursorStyle {
        match (self.left || self.right, self.top || self.bottom) {
            (true, false) => CursorStyle::ResizeLeftRight,
            (false, true) => CursorStyle::ResizeUpDown,
            (true, true) if self.left == self.top => CursorStyle::ResizeUpLeftDownRight,
            (true, true) => CursorStyle::ResizeUpRightDownLeft,
            (false, false) => CursorStyle::ClosedHand,
        }
    }

    /// The eight lanes: sides, and where each sits in a float `w` × `h` px
    /// grown by `lane` on every side (left, top, width, height).
    fn lanes(w: f32, h: f32, lane: f32) -> [(Sides, [f32; 4]); 8] {
        let (ow, oh, corner) = (w + lane, h + lane, 2.0 * lane);
        let s = |left, right, top, bottom| Sides { left, right, top, bottom };
        [
            (s(true, false, false, false), [0.0, corner, lane, oh - 2.0 * corner]),
            (s(false, true, false, false), [ow - lane, corner, lane, oh - 2.0 * corner]),
            (s(false, false, true, false), [corner, 0.0, ow - 2.0 * corner, lane]),
            (s(false, false, false, true), [corner, oh - lane, ow - 2.0 * corner, lane]),
            (s(true, false, true, false), [0.0, 0.0, corner, corner]),
            (s(false, true, true, false), [ow - corner, 0.0, corner, corner]),
            (s(true, false, false, true), [0.0, oh - corner, corner, corner]),
            (s(false, true, false, true), [ow - corner, oh - corner, corner, corner]),
        ]
    }
}

pub(super) struct FloatGesture {
    pub pane: String,
    tab: String,
    sides: Sides,
    down: Point<Pixels>,
    pointer: Point<Pixels>,
    /// The float as drawn at the press, inside its tab area.
    from: Bounds<Pixels>,
    area: Size<Pixels>,
    min: Size<Pixels>,
    moving: bool,
    /// The terminal held at its size while a resize runs.
    frozen: Option<Entity<TerminalView>>,
    /// Bumped on every move, so a stillness timer knows it's still current.
    moves: u64,
    /// With Shift held, the tiled pane (and edge) a move would dock at, as
    /// pane drag's drop targets.
    dock: Option<(String, Option<Edge>)>,
}

/// A cancelled gesture easing back to where the float is.
pub(super) struct FloatSpring {
    pub pane: String,
    from: Bounds<Pixels>,
    start: Instant,
    frozen: Option<Entity<TerminalView>>,
}

/// `from` dragged by `(dx, dy)` on `sides`, kept inside `area` and at least `min`.
pub(super) fn dragged(from: Bounds<Pixels>, sides: Sides, (dx, dy): (f32, f32), area: Size<Pixels>, min: Size<Pixels>) -> Bounds<Pixels> {
    let (aw, ah) = (f32::from(area.width), f32::from(area.height));
    let (min_w, min_h) = (f32::from(min.width).min(aw), f32::from(min.height).min(ah));
    let [mut l, mut t, mut r, mut b] = [from.left(), from.top(), from.right(), from.bottom()].map(f32::from);
    if sides.moves() {
        let x = (l + dx).min(aw - (r - l)).max(0.0);
        let y = (t + dy).min(ah - (b - t)).max(0.0);
        (r, b) = (x + r - l, y + b - t);
        (l, t) = (x, y);
    } else {
        if sides.left {
            l = (l + dx).max(0.0).min(r - min_w);
        }
        if sides.right {
            r = (r + dx).min(aw).max(l + min_w);
        }
        if sides.top {
            t = (t + dy).max(0.0).min(b - min_h);
        }
        if sides.bottom {
            b = (b + dy).min(ah).max(t + min_h);
        }
    }
    Bounds::from_corners(point(px(l), px(t)), point(px(r), px(b)))
}

/// What the model keeps for bounds drawn in `area`: fractions, the size half
/// a pixel over, so drawing them again (`float_bounds`, which floors to
/// cells) gives back the same whole cells.
pub(super) fn rect_of(b: Bounds<Pixels>, area: Size<Pixels>) -> Rect {
    let (aw, ah) = (f64::from(f32::from(area.width)), f64::from(f32::from(area.height)));
    let f = |v: Pixels| f64::from(f32::from(v));
    [f(b.left()) / aw, f(b.top()) / ah, ((f(b.size.width) + 0.5) / aw).min(1.0), ((f(b.size.height) + 0.5) / ah).min(1.0)]
}

fn lerp(a: Bounds<Pixels>, b: Bounds<Pixels>, t: f32) -> Bounds<Pixels> {
    let mix = |a: Pixels, b: Pixels| a + (b - a) * t;
    Bounds::from_corners(point(mix(a.left(), b.left()), mix(a.top(), b.top())), point(mix(a.right(), b.right()), mix(a.bottom(), b.bottom())))
}

fn slot(pane: &str) -> String {
    format!("float-pane:{pane}")
}

fn set_frozen(view: &Option<Entity<TerminalView>>, frozen: bool, cx: &mut App) {
    if let Some(v) = view {
        v.read(cx).set_frozen(frozen);
        v.update(cx, |_, cx| cx.notify());
    }
}

impl AppWindow {
    /// Where a float draws inside its tab area: following a gesture, easing
    /// back from a cancelled one, else where its rect says.
    pub(super) fn float_drawn(&self, pane: &str, rect: Rect, area: Size<Pixels>, frame: Option<&PaneFrame>, now: Instant) -> Bounds<Pixels> {
        if let Some(g) = self.float_gesture.as_ref().filter(|g| g.pane == pane && g.moving) {
            return g.bounds();
        }
        let home = self.float_bounds(rect, area, frame);
        match self.float_spring.as_ref().filter(|s| s.pane == pane) {
            Some(s) => lerp(s.from, home, floats::spring(s.progress(now))),
            None => home,
        }
    }

    /// The smallest float, `MIN_COLS` × `MIN_ROWS` cells and its frame.
    fn float_min(&self, frame: Option<&PaneFrame>) -> Size<Pixels> {
        let (w, h) = self.float_chrome(frame);
        let cell = self.float_cell.get();
        size(px(w + MIN_COLS as f32 * f32::from(cell.width).max(1.0)), px(h + MIN_ROWS as f32 * f32::from(cell.height).max(1.0)))
    }

    /// A float drawn at `b` (inside its tab area) with its hit lanes around
    /// it: the lanes resize, the header's empty area or the grip moves, and
    /// Alt moves from anywhere. `inner` is the float itself, sized to `b`.
    pub(super) fn float_with_handles(&self, pane: &str, b: Bounds<Pixels>, inner: Div, frame: Option<&PaneFrame>, cx: &mut Context<Self>) -> AnyElement {
        let lane = settings::z(LANE);
        let half = lane / 2.0;
        let measure = {
            let (bounds_map, key) = (self.bounds.clone(), slot(pane));
            canvas(move |b, _, _| { bounds_map.borrow_mut().insert(key, b); }, |_, _, _, _| {}).absolute().size_full()
        };
        let header = frame.and_then(|f| f.header.as_ref());
        // A zoomed float fills the tab and takes no gestures: no ring past the tab area, no dead lanes.
        if self.model.active_tab().is_some_and(|t| t.zoomed.as_deref() == Some(pane)) {
            return inner.absolute().occlude().left(b.origin.x).top(b.origin.y).w(b.size.width).h(b.size.height).into_any_element();
        }
        let (alt_pane, head_pane, up_pane) = (pane.to_owned(), pane.to_owned(), pane.to_owned());
        let mut outer = div()
            .id(SharedString::from(slot(pane)))
            .absolute()
            .left(b.origin.x - half)
            .top(b.origin.y - half)
            .w(b.size.width + lane)
            .h(b.size.height + lane)
            .occlude()
            .child(measure)
            .capture_any_mouse_down(movable::prepare_drag)
            // Alt: before the terminal sees the press, so it neither selects nor reports it.
            .capture_any_mouse_down(cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                if ev.button == MouseButton::Left && ev.modifiers.alt && settings::get().float_alt_drag && this.float_pane_press(&alt_pane, Sides::MOVE, ev.position, window, cx) {
                    cx.stop_propagation();
                }
            }))
            // A press the terminal leaves and no header control claimed: the header's empty area moves it.
            .on_mouse_down(MouseButton::Left, cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                if this.float_header_down(&head_pane, ev.position, window, cx) {
                    cx.stop_propagation();
                }
            }))
            // A quick release can come before the tracker is drawn: a press that never moved ends here.
            .on_mouse_up(MouseButton::Left, cx.listener(move |this, _: &MouseUpEvent, window, cx| {
                if this.float_gesture.as_ref().is_some_and(|g| g.pane == up_pane && !g.moving) {
                    this.float_gesture_release(window, cx);
                }
            }))
            .child(inner.absolute().left(half).top(half).w(b.size.width).h(b.size.height));
        // The grip, where no header is: a hover header at the top is drawn there and moves the float itself.
        if header.is_none_or(|h| h.hover() && h.bottom()) {
            let p = pane.to_owned();
            outer = outer.child(
                div()
                    .id(SharedString::from(format!("float-grip:{pane}")))
                    .absolute()
                    .left(lane * 2.0)
                    .top(lane)
                    .w((b.size.width + lane - lane * 4.0).max(px(0.0)))
                    .h(lane)
                    .rounded(lane / 2.0)
                    .cursor(CursorStyle::OpenHand)
                    .hover(|s| s.bg(c("hover")))
                    .on_mouse_down(MouseButton::Left, cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                        if this.float_pane_press(&p, Sides::MOVE, ev.position, window, cx) {
                            cx.stop_propagation();
                        }
                    })),
            );
        }
        let (w, h) = (f32::from(b.size.width), f32::from(b.size.height));
        for (sides, [x, y, lw, lh]) in Sides::lanes(w, h, f32::from(lane)) {
            let p = pane.to_owned();
            outer = outer.child(
                div()
                    .absolute()
                    .left(px(x))
                    .top(px(y))
                    .w(px(lw.max(0.0)))
                    .h(px(lh.max(0.0)))
                    .cursor(sides.cursor())
                    .on_mouse_down(MouseButton::Left, cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                        if this.float_pane_press(&p, sides, ev.position, window, cx) {
                            cx.stop_propagation();
                        }
                    })),
            );
        }
        outer.into_any_element()
    }

    /// A left press on `pane`'s header: starts a move unless one of its
    /// controls or its text took the press, and then still focuses and raises
    /// the float, as a click does. True when it started a move.
    pub(super) fn float_header_down(&mut self, pane: &str, at: Point<Pixels>, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some(free) = self.on_float_header(pane, at) else { return false };
        if free && movable::claim_drag(at, window, cx) && self.float_pane_press(pane, Sides::MOVE, at, window, cx) {
            return true;
        }
        if self.float_gesture.is_none() {
            self.focus_float(pane, window, cx);
        }
        false
    }

    /// Whether a press at `at` (window coordinates) is on `pane`'s header
    /// (the header and the frame around it), and then whether none of its
    /// controls claimed it: such a press moves a float. A header shown on
    /// hover counts too: the pointer over it shows it.
    fn on_float_header(&self, pane: &str, at: Point<Pixels>) -> Option<bool> {
        let frame = self.float_frame();
        let h = frame.and_then(|f| f.header.as_ref())?;
        let outer = self.bounds.borrow().get(&slot(pane)).copied()?;
        let zoom = settings::ui_scale();
        let half = settings::z(LANE) / 2.0;
        let inset = px(frame.map_or(1.0, pane_size::frame_inset) * zoom);
        let head = px(pane_size::header_height(h) * zoom);
        let float = Bounds::from_corners(point(outer.left() + half, outer.top() + half), point(outer.right() - half, outer.bottom() - half));
        let inner = Bounds::from_corners(point(float.left() + inset, float.top() + inset), point(float.right() - inset, float.bottom() - inset));
        let (header, handle) = if h.bottom() {
            let top = inner.bottom() - head;
            (Bounds::from_corners(point(inner.left(), top), point(inner.right(), inner.bottom())), Bounds::from_corners(point(float.left(), top), float.bottom_right()))
        } else {
            let bottom = inner.top() + head;
            (Bounds::from_corners(inner.origin, point(inner.right(), bottom)), Bounds::from_corners(float.origin, point(float.right(), bottom)))
        };
        // The header mod's own root spans the header; a control narrower than it keeps its press.
        // Measured inside its border (`on_prepaint`), so the slack allows a zoomed border on each side.
        let spans = |c: Bounds<Pixels>| c.size.width >= header.size.width - px(2.0 * zoom + 1.0);
        handle.contains(&at).then(|| herdr_shell::press_claim().is_none_or(spans))
    }

    /// Focuses and raises `pane`, as a click does.
    fn focus_float(&mut self, pane: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.model.focus_pane(pane);
        self.focused_block = None;
        self.focused_pane = None;
        cx.defer_in(window, |this, window, cx| this.restore_focus(window, cx));
        cx.notify();
    }

    /// A press on a float's handle or lane: focuses and raises it, as a click
    /// does, and tracks the press until it becomes a drag. False: no gesture
    /// (a zoomed float, one not drawn yet, a gesture already running).
    pub(super) fn float_pane_press(&mut self, pane: &str, sides: Sides, at: Point<Pixels>, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.float_gesture.is_some() {
            return false;
        }
        let Some(tab) = self.model.active_tab().filter(|t| t.zoomed.as_deref() != Some(pane)) else { return false };
        let Some(rect) = tab.float(pane).map(|f| f.rect) else { return false };
        let tab = tab.id.clone();
        let Some(area) = self.bounds.borrow().get(&format!("float-layer:{tab}")).map(|b| b.size) else { return false };
        self.land_float_spring(cx);
        let frame = self.float_frame();
        let from = self.float_bounds(rect, area, frame);
        let min = self.float_min(frame);
        let frozen = if sides.moves() { None } else { self.pane_term(pane).map(|t| t.view.clone()) };
        self.float_gesture = Some(FloatGesture { pane: pane.to_owned(), tab, sides, down: at, pointer: at, from, area, min, moving: false, frozen, moves: 0, dock: None });
        self.focus_float(pane, window, cx);
        true
    }

    fn float_gesture_move(&mut self, at: Point<Pixels>, pressed: bool, shift: bool, window: &mut Window, cx: &mut Context<Self>) {
        if !pressed {
            // The release happened outside the window.
            return self.cancel_float_gesture(false, cx);
        }
        let Some(g) = self.float_gesture.as_mut() else { return };
        g.pointer = at;
        let dist = f32::from((at.x - g.down.x).abs()).max(f32::from((at.y - g.down.y).abs()));
        if !g.moving && dist < f32::from(settings::z(DRAG_START)) {
            return;
        }
        g.moving = true;
        g.moves += 1;
        if g.sides.moves() {
            self.aim_float_dock(shift, cx);
            cx.notify();
            return;
        }
        set_frozen(&g.frozen, true, cx);
        let (moves, down) = (g.moves, g.down);
        cx.spawn_in(window, async move |this, cx| {
            cx.background_executor().timer(STILL).await;
            let _ = this.update(cx, |this, cx| {
                if let Some(g) = this.float_gesture.as_ref().filter(|g| g.moves == moves && g.down == down) {
                    // Held still: the program sees this size now, the rest on release.
                    set_frozen(&g.frozen, false, cx);
                    cx.notify();
                }
            });
        })
        .detach();
        cx.notify();
    }

    /// Ends a press. A drag writes the float's new rect, snapped to cells
    /// (returns true so the release clicks nothing under it); a plain press was a click.
    fn float_gesture_release(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some(g) = self.float_gesture.take() else { return false };
        set_frozen(&g.frozen, false, cx);
        cx.notify();
        if !g.moving {
            return false;
        }
        // Aimed again where it is let go: a target closed meanwhile leaves a plain move.
        if let Some((target, edge)) = g.dock.as_ref().and_then(|_| self.float_dock_at(&g.tab, &g.pane, g.pointer)) {
            // One model edit through the command, so it slides as a grip drop does.
            let (name, args) = match edge {
                None => ("pane.swap", json!({ "pane": g.pane, "target": target })),
                Some(edge) => ("pane.dock", json!({ "pane": g.pane, "target": target, "edge": edge })),
            };
            let reply = self.run_as(name, args, false, window, cx);
            if let Some(e) = reply.get("error") {
                tracing::warn!("float drop of {} on {target}: {e}", g.pane);
            }
            cx.defer_in(window, |this, window, cx| this.restore_focus(window, cx));
            return true;
        }
        let drawn = g.bounds();
        let mut snapped = self.float_bounds(rect_of(drawn, g.area), g.area, self.float_frame());
        // Snapping trims the far edges; a left or top drag keeps the right or bottom edge where it was.
        if g.sides.left {
            snapped.origin.x = (drawn.right() - snapped.size.width).max(px(0.0));
        }
        if g.sides.top {
            snapped.origin.y = (drawn.bottom() - snapped.size.height).max(px(0.0));
        }
        let rect = rect_of(snapped, g.area);
        let now = self.model.tab(&g.tab).and_then(|t| t.float(&g.pane)).map(|f| f.rect);
        if now.is_some_and(|r| r != rect) {
            let reply = self.run_as("pane.float_move", json!({ "pane": g.pane, "rect": rect }), false, window, cx);
            if let Some(e) = reply.get("error") {
                tracing::warn!("float drag of {}: {e}", g.pane);
            }
        }
        cx.defer_in(window, |this, window, cx| this.restore_focus(window, cx));
        true
    }

    /// Esc, a release outside the window, or the float gone: back where it
    /// started, springing there with `spring` (and pane motion on).
    pub(super) fn cancel_float_gesture(&mut self, spring: bool, cx: &mut Context<Self>) {
        let Some(g) = self.float_gesture.take() else { return };
        cx.notify();
        let motion = settings::get().pane_motion != settings::PaneMotion::None && !cx.reduce_motion();
        if spring && motion && g.moving {
            // Unfrozen by a held-still resize: frozen again, so the spring never resizes the program per frame.
            set_frozen(&g.frozen, true, cx);
            self.float_spring = Some(FloatSpring { pane: g.pane.clone(), from: g.bounds(), start: cx.background_executor().now(), frozen: g.frozen });
        } else {
            set_frozen(&g.frozen, false, cx);
        }
    }

    /// Shift held: a moving float aims at the tiled pane under the pointer,
    /// as a pane grip does; let go, it is a plain move again.
    pub(super) fn aim_float_dock(&mut self, shift: bool, cx: &mut Context<Self>) {
        let Some(g) = self.float_gesture.as_ref().filter(|g| g.moving && g.sides.moves()) else { return };
        let dock = if shift { self.float_dock_at(&g.tab, &g.pane, g.pointer) } else { None };
        let g = self.float_gesture.as_mut().unwrap();
        if g.dock != dock {
            g.dock = dock;
            cx.notify();
        }
    }

    pub(super) fn float_dock_target(&self) -> Option<&(String, Option<Edge>)> {
        self.float_gesture.as_ref()?.dock.as_ref()
    }

    pub(super) fn float_gesture_active(&self) -> bool {
        self.float_gesture.is_some()
    }

    fn land_float_spring(&mut self, cx: &mut Context<Self>) {
        if let Some(s) = self.float_spring.take() {
            set_frozen(&s.frozen, false, cx);
            cx.notify();
        }
    }

    /// Each frame: ends a gesture whose float isn't shown any more, lands a
    /// finished spring, and asks for frames while one runs.
    pub(super) fn tick_float_mouse(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let shown = |this: &Self, pane: &str| this.model.active_tab().is_some_and(|t| t.shown_floats().any(|f| f.pane.id == pane));
        if self.float_gesture.as_ref().is_some_and(|g| !shown(self, &g.pane) || self.model.active_tab().map(|t| t.id.as_str()) != Some(g.tab.as_str())) {
            self.cancel_float_gesture(false, cx);
        }
        let now = cx.background_executor().now();
        if let Some(s) = &self.float_spring {
            if s.progress(now) >= 1.0 || !shown(self, &s.pane) {
                self.land_float_spring(cx);
            } else {
                window.request_animation_frame();
            }
        }
    }

    /// While a float is pressed: follows the pointer anywhere in the window.
    pub(super) fn float_gesture_tracker(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let g = self.float_gesture.as_ref()?;
        let this = cx.entity().downgrade();
        Some(
            div()
                .absolute()
                .inset_0()
                .when(g.moving, |d| d.occlude().cursor(g.sides.cursor()))
                .child(
                    canvas(
                        |_, _, _| {},
                        move |_, _, window, _| {
                            let t = this.clone();
                            window.on_mouse_event(move |ev: &MouseMoveEvent, phase, window, cx| {
                                if phase == DispatchPhase::Capture {
                                    let _ = t.update(cx, |this, cx| this.float_gesture_move(ev.position, ev.pressed_button == Some(MouseButton::Left), ev.modifiers.shift, window, cx));
                                }
                            });
                            let t = this.clone();
                            window.on_mouse_event(move |ev: &MouseUpEvent, phase, window, cx| {
                                if phase == DispatchPhase::Capture && ev.button == MouseButton::Left && t.update(cx, |this, cx| this.float_gesture_release(window, cx)).unwrap_or(false) {
                                    cx.stop_propagation();
                                }
                            });
                        },
                    )
                    .absolute()
                    .size_full(),
                )
                .into_any_element(),
        )
    }
}

impl FloatSpring {
    /// 0 at the start, 1 at the end (the executor's clock, so tests can step it).
    fn progress(&self, now: Instant) -> f32 {
        now.saturating_duration_since(self.start).as_secs_f32() * 1000.0 / floats::SNAP_MS
    }
}

impl FloatGesture {
    fn bounds(&self) -> Bounds<Pixels> {
        let delta = (f32::from(self.pointer.x - self.down.x), f32::from(self.pointer.y - self.down.y));
        dragged(self.from, self.sides, delta, self.area, self.min)
    }
}

#[cfg(test)]
mod tests {
    use super::{Sides, dragged, rect_of};
    use gpui::{Bounds, CursorStyle, point, px, size};

    fn b(x: f32, y: f32, w: f32, h: f32) -> Bounds<gpui::Pixels> {
        Bounds::new(point(px(x), px(y)), size(px(w), px(h)))
    }

    #[test]
    fn a_move_keeps_the_size_and_stays_inside_the_area() {
        let (area, min) = (size(px(1000.0), px(600.0)), size(px(100.0), px(50.0)));
        let from = b(100.0, 100.0, 300.0, 200.0);
        assert_eq!(dragged(from, Sides::MOVE, (37.0, -12.0), area, min), b(137.0, 88.0, 300.0, 200.0), "1:1 with the pointer");
        assert_eq!(dragged(from, Sides::MOVE, (5000.0, 5000.0), area, min), b(700.0, 400.0, 300.0, 200.0));
        assert_eq!(dragged(from, Sides::MOVE, (-5000.0, -5000.0), area, min), b(0.0, 0.0, 300.0, 200.0));
    }

    #[test]
    fn each_side_resizes_down_to_the_minimum_and_up_to_the_area() {
        let (area, min) = (size(px(1000.0), px(600.0)), size(px(100.0), px(50.0)));
        let from = b(100.0, 100.0, 300.0, 200.0);
        let s = |left, right, top, bottom| Sides { left, right, top, bottom };
        assert_eq!(dragged(from, s(false, true, false, false), (50.0, 99.0), area, min), b(100.0, 100.0, 350.0, 200.0));
        assert_eq!(dragged(from, s(true, false, false, false), (50.0, 0.0), area, min), b(150.0, 100.0, 250.0, 200.0));
        assert_eq!(dragged(from, s(false, false, true, false), (0.0, -500.0), area, min), b(100.0, 0.0, 300.0, 300.0), "the top stops at the area");
        assert_eq!(dragged(from, s(false, false, false, true), (0.0, -500.0), area, min), b(100.0, 100.0, 300.0, 50.0), "the bottom stops at the minimum");
        assert_eq!(dragged(from, s(true, false, true, false), (900.0, 900.0), area, min), b(300.0, 250.0, 100.0, 50.0), "a corner moves two edges, the far ones stay");
        assert_eq!(dragged(from, s(false, true, false, true), (5000.0, 5000.0), area, min), b(100.0, 100.0, 900.0, 500.0));
    }

    #[test]
    fn lanes_ring_the_float_with_resize_cursors() {
        let lanes = Sides::lanes(300.0, 200.0, 6.0);
        assert_eq!(lanes.iter().map(|(s, _)| *s).filter(|s| *s == Sides::MOVE).count(), 0);
        let cursors: Vec<CursorStyle> = lanes.iter().map(|(s, _)| s.cursor()).collect();
        assert_eq!(cursors[..4], [CursorStyle::ResizeLeftRight, CursorStyle::ResizeLeftRight, CursorStyle::ResizeUpDown, CursorStyle::ResizeUpDown]);
        assert_eq!(cursors[4..], [CursorStyle::ResizeUpLeftDownRight, CursorStyle::ResizeUpRightDownLeft, CursorStyle::ResizeUpRightDownLeft, CursorStyle::ResizeUpLeftDownRight]);
        // The right lane straddles the right edge: 3 px out, 3 px in (the float starts 3 px in).
        assert_eq!(lanes[1].1, [300.0, 12.0, 6.0, 182.0]);
    }

    #[test]
    fn rects_keep_the_cells_they_were_drawn_with() {
        let area = size(px(1000.0), px(600.0));
        let r = rect_of(b(250.0, 120.0, 400.0, 300.0), area);
        assert_eq!((r[0], r[1]), (0.25, 0.2));
        assert!(r[2] * 1000.0 > 400.0 && r[2] * 1000.0 < 401.0);
    }
}
