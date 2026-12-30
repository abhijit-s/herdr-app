// HERDR: from zed #67486 (replace CAMetalDisplayLink with CADisplayLink).
use objc2::{
    DefinedClass, MainThreadMarker, MainThreadOnly, Message, define_class, msg_send,
    rc::Retained,
    runtime::{AnyObject, Sel},
    sel,
};
use objc2_foundation::{NSObject, NSObjectProtocol, NSRunLoop, NSRunLoopCommonModes};
pub use objc2_quartz_core::CADisplayLink;
use objc2_quartz_core::{CAFrameRateRange, CAFrameRateRangeDefault};
use std::cell::{Cell, RefCell};

struct DisplayLinkTargetIvars {
    callback: Box<dyn Fn()>,
}

define_class!(
    // SAFETY: `NSObject` has no subclassing requirements.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = DisplayLinkTargetIvars]
    struct DisplayLinkTarget;

    unsafe impl NSObjectProtocol for DisplayLinkTarget {}

    impl DisplayLinkTarget {
        #[unsafe(method(displayLinkFired:))]
        fn display_link_fired(&self, _link: &CADisplayLink) {
            // The callback may drop its `DisplayLink`, which calls `invalidate`
            // and releases the link's strong reference to `self`.
            let target = self.retain();
            (target.ivars().callback)();
        }
    }
);

impl DisplayLinkTarget {
    fn new(main_thread: MainThreadMarker, callback: impl Fn() + 'static) -> Retained<Self> {
        let this = Self::alloc(main_thread).set_ivars(DisplayLinkTargetIvars {
            callback: Box::new(callback),
        });
        // SAFETY: `NSObject`'s `init` is its designated initializer.
        unsafe { msg_send![super(this), init] }
    }
}

/// A main-run-loop `CADisplayLink` shared across Apple platforms (macOS 14+ and
/// iOS/iPadOS).
///
/// Unlike `CAMetalDisplayLink`, `CADisplayLink` only paces frames: the renderer
/// acquires drawables from `CAMetalLayer` and presents them immediately instead
/// of queuing them for a `targetPresentationTimestamp` several refreshes ahead.
pub struct DisplayLink {
    link: Retained<CADisplayLink>,
    target: Retained<DisplayLinkTarget>,
    invalidated: Cell<bool>,
    _main_thread: MainThreadMarker,
}

impl DisplayLink {
    /// Starts delivering vsync ticks on the main run loop in common modes using
    /// the `CADisplayLink` returned by `create(target, selector)`.
    pub fn new(
        main_thread: MainThreadMarker,
        create: impl FnOnce(&AnyObject, Sel) -> Retained<CADisplayLink>,
        callback: impl Fn() + 'static,
    ) -> Self {
        Self::build(main_thread, false, create, callback)
    }

    /// Creates a `CADisplayLink` registered on the main run loop in common
    /// modes, initially paused until [`Self::set_paused`] resumes it.
    pub fn new_paused(
        main_thread: MainThreadMarker,
        create: impl FnOnce(&AnyObject, Sel) -> Retained<CADisplayLink>,
        callback: impl Fn() + 'static,
    ) -> Self {
        Self::build(main_thread, true, create, callback)
    }

    fn build(
        main_thread: MainThreadMarker,
        paused: bool,
        create: impl FnOnce(&AnyObject, Sel) -> Retained<CADisplayLink>,
        callback: impl Fn() + 'static,
    ) -> Self {
        let target = DisplayLinkTarget::new(main_thread, callback);
        let link = Self::attach(&target, paused, create);
        Self {
            link,
            target,
            invalidated: Cell::new(false),
            _main_thread: main_thread,
        }
    }

    fn attach(
        target: &DisplayLinkTarget,
        paused: bool,
        create: impl FnOnce(&AnyObject, Sel) -> Retained<CADisplayLink>,
    ) -> Retained<CADisplayLink> {
        let link = create(target, sel!(displayLinkFired:));
        link.setPaused(paused);
        // SAFETY: `DisplayLinkTarget` is main-thread-only, so this runs on the
        // main thread, and the main run loop outlives the link.
        unsafe { link.addToRunLoop_forMode(&NSRunLoop::mainRunLoop(), NSRunLoopCommonModes) };
        link
    }

    // HERDR: from zed #67878 (rebuild the view's display link when its window becomes visible).
    /// Replaces the `CADisplayLink` with a new one from `create`, keeping the
    /// callback and paused state. Does nothing once invalidated.
    pub fn recreate(&mut self, create: impl FnOnce(&AnyObject, Sel) -> Retained<CADisplayLink>) {
        if self.is_invalidated() {
            return;
        }
        let paused = self.is_paused();
        self.link.invalidate();
        self.link = Self::attach(&self.target, paused, create);
    }

    /// Starts delivering vsync ticks for the main display on iOS/iPadOS.
    #[cfg(target_os = "ios")]
    pub fn for_main_display(main_thread: MainThreadMarker, callback: impl Fn() + 'static) -> Self {
        Self::new(
            main_thread,
            |target, selector| {
                // SAFETY: `DisplayLink::new` supplies a target implementing `selector`.
                unsafe { CADisplayLink::displayLinkWithTarget_selector(target, selector) }
            },
            callback,
        )
    }

    pub fn set_paused(&self, paused: bool) {
        // HERDR: bench counter (`gpui::frame_counts`): a paused link resuming.
        if !paused && self.link.isPaused() {
            gpui::frame_counts::link_started();
        }
        self.link.setPaused(paused);
    }

    pub fn is_paused(&self) -> bool {
        self.link.isPaused()
    }

    // HERDR: display link capped at the animation pace.
    /// Asks the link to tick at most `max_fps` times a second (rounded down to
    /// a rate the display supports, at least half of it), or at the system's
    /// default rate for `None`.
    pub fn set_frame_rate_cap(&self, max_fps: Option<f32>) {
        let range = match max_fps {
            Some(fps) => CAFrameRateRange::new(fps / 2.0, fps, fps),
            // SAFETY: `CAFrameRateRangeDefault` is an immutable QuartzCore constant.
            None => unsafe { CAFrameRateRangeDefault },
        };
        self.link.setPreferredFrameRateRange(range);
    }

    pub fn invalidate(&self) {
        if !self.invalidated.replace(true) {
            self.link.invalidate();
        }
    }

    pub fn is_invalidated(&self) -> bool {
        self.invalidated.get()
    }
}

impl Drop for DisplayLink {
    fn drop(&mut self) {
        self.invalidate();
    }
}

#[derive(Debug, Clone, Copy)]
pub struct DisplayLinkDebugState {
    pub attached: bool,
    pub active: bool,
    pub paused: bool,
    pub woken: bool,
}

#[derive(Default)]
struct FrameDemand {
    /// Whether the owner currently permits display-link ticks (e.g. visible and
    /// not inside a synchronous transaction draw).
    active: Cell<bool>,
    /// Whether GPUI asked for a frame since the current tick began.
    woken: Cell<bool>,
    /// Whether GPUI has presented since the previous tick began.
    presented: Cell<bool>,
    // HERDR: display link capped at the animation pace.
    /// Whether a tick is running, so a wake comes from GPUI's own frame.
    in_tick: Cell<bool>,
    /// The rate the link is capped at, `None` for the system's default.
    frame_rate_cap: Cell<Option<f32>>,
}

impl FrameDemand {
    fn stop(&self) {
        self.active.set(false);
        self.presented.set(false);
    }

    fn wake(&self) -> bool {
        self.woken.set(true);
        self.active.get()
    }

    fn can_draw_early(&self) -> bool {
        self.active.get() && !self.presented.get()
    }

    fn begin_frame(&self) {
        self.woken.set(false);
        self.presented.set(false);
        self.in_tick.set(true);
    }

    fn end_frame(&self) {
        self.in_tick.set(false);
    }

    /// The cap to apply for GPUI's `max_fps`, or `None` when it is already set.
    fn change_frame_rate_cap(&self, max_fps: Option<f32>) -> Option<Option<f32>> {
        (self.frame_rate_cap.replace(max_fps) != max_fps).then_some(max_fps)
    }

    /// Whether a wake must lift the cap: one from outside GPUI's frames (input,
    /// output, a timer) is new demand the capped link would serve too late.
    fn wake_lifts_frame_rate_cap(&self) -> bool {
        !self.in_tick.get() && self.frame_rate_cap.get().is_some()
    }

    fn should_pause_after_frame(&self) -> bool {
        !self.presented.get() && !self.woken.get()
    }
}

/// Demand-driven `CADisplayLink` frame state shared with GPUI's frame waker so
/// that waking a paused link does not need to acquire a platform window lock.
///
/// The link pauses after any tick in which GPUI neither presented nor asked for
/// another frame, so an idle window receives no callbacks.
pub struct DisplayLinkFrames {
    link: RefCell<DisplayLink>,
    demand: FrameDemand,
}

impl DisplayLinkFrames {
    pub fn new(
        main_thread: MainThreadMarker,
        create: impl FnOnce(&AnyObject, Sel) -> Retained<CADisplayLink>,
        callback: impl Fn() + 'static,
    ) -> Self {
        Self {
            link: RefCell::new(DisplayLink::new_paused(main_thread, create, callback)),
            demand: FrameDemand::default(),
        }
    }

    pub fn resume(&self) {
        self.demand.active.set(true);
        self.link.borrow().set_paused(false);
    }

    pub fn stop(&self) {
        self.demand.stop();
        self.link.borrow().set_paused(true);
        // HERDR: display link capped at the animation pace.
        self.set_frame_rate_cap(None);
    }

    pub fn invalidate(&self) {
        self.demand.stop();
        self.link.borrow().invalidate();
    }

    // HERDR: from zed #67878.
    /// Replaces the `CADisplayLink` with a new one from `create`, keeping the
    /// frame demand and paused state.
    pub fn rebuild(&self, create: impl FnOnce(&AnyObject, Sel) -> Retained<CADisplayLink>) {
        self.link.borrow_mut().recreate(create);
        // HERDR: display link capped at the animation pace. A new link starts
        // uncapped; the cap GPUI asked for carries over.
        if let Some(fps) = self.demand.frame_rate_cap.get() {
            self.link.borrow().set_frame_rate_cap(Some(fps));
        }
    }

    pub fn wake(&self) {
        // HERDR: display link capped at the animation pace. Pausing first
        // makes the resume below tick at the next refresh rather than at the
        // capped one.
        if self.demand.wake_lifts_frame_rate_cap() {
            self.set_frame_rate_cap(None);
            self.link.borrow().set_paused(true);
        }
        if self.demand.wake() {
            self.link.borrow().set_paused(false);
        }
    }

    pub fn is_active(&self) -> bool {
        self.demand.active.get()
    }

    pub fn has_pending_wake(&self) -> bool {
        self.demand.woken.get()
    }

    pub fn clear_pending_wake(&self) {
        self.demand.woken.set(false);
    }

    pub fn did_present(&self) {
        self.demand.presented.set(true);
    }

    /// Whether an input-triggered draw can present immediately without
    /// presenting more than once in the current refresh interval.
    pub fn can_draw_early(&self) -> bool {
        self.demand.can_draw_early()
    }

    pub fn begin_frame(&self) {
        self.demand.begin_frame();
    }

    /// Ends a tick, pausing the link if GPUI neither presented nor asked for
    /// another frame while it ran. Returns whether it paused.
    pub fn end_frame(&self) -> bool {
        // HERDR: display link capped at the animation pace.
        self.demand.end_frame();
        let pause = self.demand.should_pause_after_frame();
        if pause {
            self.link.borrow().set_paused(true);
        }
        pause
    }

    // HERDR: display link capped at the animation pace.
    /// Caps the link at `max_fps` while GPUI only paces animations, or lifts
    /// the cap for `None`. The next wake from outside a tick lifts it too.
    pub fn set_frame_rate_cap(&self, max_fps: Option<f32>) {
        if let Some(max_fps) = self.demand.change_frame_rate_cap(max_fps) {
            self.link.borrow().set_frame_rate_cap(max_fps);
        }
    }

    pub fn debug_state(&self) -> DisplayLinkDebugState {
        DisplayLinkDebugState {
            attached: !self.link.borrow().is_invalidated(),
            active: self.demand.active.get(),
            paused: self.link.borrow().is_paused(),
            woken: self.demand.woken.get(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_pause_only_when_gpui_neither_presents_nor_asks_again() {
        let demand = FrameDemand::default();

        demand.begin_frame();
        demand.presented.set(true);
        assert!(
            !demand.should_pause_after_frame(),
            "a frame that presented keeps the link running"
        );

        demand.begin_frame();
        demand.wake();
        assert!(
            !demand.should_pause_after_frame(),
            "a wake during the tick, like a throttled frame's retry, keeps it running"
        );

        demand.wake();
        demand.begin_frame();
        assert!(
            demand.should_pause_after_frame(),
            "a wake before the tick was served by it"
        );

        demand.presented.set(true);
        demand.begin_frame();
        assert!(
            demand.should_pause_after_frame(),
            "a present before the tick, like an input-driven frame, was not this tick's"
        );

        demand.begin_frame();
        assert!(
            demand.should_pause_after_frame(),
            "an idle tick pauses the link"
        );
    }

    // HERDR: display link capped at the animation pace.
    #[test]
    fn only_wakes_from_outside_a_tick_lift_the_frame_rate_cap() {
        let demand = FrameDemand::default();
        assert_eq!(demand.change_frame_rate_cap(None), None, "uncapped already");
        assert!(!demand.wake_lifts_frame_rate_cap(), "nothing to lift");

        assert_eq!(demand.change_frame_rate_cap(Some(10.0)), Some(Some(10.0)));
        assert_eq!(
            demand.change_frame_rate_cap(Some(10.0)),
            None,
            "an unchanged cap is not set again"
        );
        assert!(
            demand.wake_lifts_frame_rate_cap(),
            "input or output while capped needs the display's rate"
        );

        demand.begin_frame();
        assert!(
            !demand.wake_lifts_frame_rate_cap(),
            "GPUI's own wake for a deferred animation frame keeps the cap"
        );
        demand.end_frame();
        assert!(demand.wake_lifts_frame_rate_cap());

        assert_eq!(demand.change_frame_rate_cap(None), Some(None));
        assert!(!demand.wake_lifts_frame_rate_cap());
    }

    #[test]
    fn early_draws_cap_at_one_present_until_next_tick() {
        let demand = FrameDemand::default();
        assert!(
            !demand.can_draw_early(),
            "an inactive link does not draw early"
        );

        demand.active.set(true);
        assert!(
            demand.can_draw_early(),
            "idle active window draws the first keypress immediately"
        );

        demand.presented.set(true);
        assert!(
            !demand.can_draw_early(),
            "a second keypress before vsync waits for the display-link tick"
        );

        demand.begin_frame();
        assert!(
            demand.can_draw_early(),
            "the next vsync tick re-allows an early draw once idle"
        );

        demand.presented.set(true);
        demand.stop();
        assert!(!demand.can_draw_early());
        demand.active.set(true);
        assert!(
            demand.can_draw_early(),
            "stopping resets the presented flag"
        );
    }
}
