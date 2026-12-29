//! Which of a mod's controls the current press landed on.
//!
//! A host surface that drags from its empty area, such as a floating pane's
//! header, asks here so a press a control owns stays that control's: GPUI
//! fires a click on release, long after the host had to decide on the press.
//! A control is an element with a click, left-press or change handler, or a
//! drag source. Nothing here changes what a mod's own listeners see.

use std::cell::Cell;

use gpui::{Bounds, Pixels};

thread_local! {
    static CLAIM: Cell<Option<Bounds<Pixels>>> = const { Cell::new(None) };
}

/// Forgets the last press's control. A host calls it while capturing a press,
/// before any control hears the press bubble.
pub fn reset_press_claim() {
    CLAIM.with(|c| c.set(None));
}

/// The bounds of the innermost control under the press since the last
/// [`reset_press_claim`], if the press landed on one.
pub fn press_claim() -> Option<Bounds<Pixels>> {
    CLAIM.with(Cell::get)
}

/// A control heard the press. Presses bubble from the innermost element out,
/// so the first control to claim is the innermost one.
pub(crate) fn claim_press(bounds: Bounds<Pixels>) {
    CLAIM.with(|c| {
        if c.get().is_none() {
            c.set(Some(bounds));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::{point, px, size};

    #[test]
    fn the_innermost_control_keeps_the_claim_until_the_next_press() {
        let button = Bounds::new(point(px(10.0), px(5.0)), size(px(20.0), px(20.0)));
        let header = Bounds::new(point(px(0.0), px(0.0)), size(px(300.0), px(30.0)));
        reset_press_claim();
        assert_eq!(press_claim(), None);
        claim_press(button);
        claim_press(header);
        assert_eq!(press_claim(), Some(button), "the button heard the press first");
        reset_press_claim();
        assert_eq!(press_claim(), None);
    }
}
