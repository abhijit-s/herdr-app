//! Selective redraws: `Window::only_view_notified` and `view_dirty` tell a
//! parent's render why it runs; `refresh_view_in_prepaint`, called from that
//! render, draws a cached child again; and `ViewElement::reuse_nested` lets
//! that child reuse the cached views under it that weren't notified.
use gpui::{Context, Entity, IntoElement, Render, StyleRefinement, TestAppContext, Window, div, prelude::*};
use std::{cell::Cell, rc::Rc};

#[derive(Default)]
struct Renders {
    root: Cell<usize>,
    middle: Cell<usize>,
    leaf: Cell<usize>,
}

impl Renders {
    fn get(&self) -> (usize, usize, usize) {
        (self.root.get(), self.middle.get(), self.leaf.get())
    }
}

fn bump(count: &Cell<usize>) {
    count.set(count.get() + 1);
}

struct Leaf(Rc<Renders>);

impl Render for Leaf {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        bump(&self.0.leaf);
        div().size_full()
    }
}

struct Middle {
    renders: Rc<Renders>,
    leaf: Entity<Leaf>,
}

impl Render for Middle {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        bump(&self.renders.middle);
        div().size_full().child(self.leaf.clone().cached(StyleRefinement::default().size_full()))
    }
}

struct Root {
    renders: Rc<Renders>,
    middle: Entity<Middle>,
    reuse_nested: bool,
    redraw_middle: bool,
    // (only this root notified, middle dirty) as its last render saw them.
    seen: (bool, bool),
}

impl Render for Root {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        bump(&self.renders.root);
        let middle = self.middle.entity_id();
        self.seen = (window.only_view_notified(cx.entity_id()), window.view_dirty(middle));
        if self.redraw_middle {
            window.refresh_view_in_prepaint(middle);
        }
        let middle = self.middle.clone().cached(StyleRefinement::default().size_full());
        let middle = if self.reuse_nested { middle.reuse_nested() } else { middle };
        div().size_full().child(middle)
    }
}

fn run(cx: &mut TestAppContext, reuse_nested: bool) {
    let renders = Rc::new(Renders::default());
    let leaf = cx.new(|_| Leaf(renders.clone()));
    let middle = cx.new(|_| Middle { renders: renders.clone(), leaf: leaf.clone() });
    let window = cx.add_window(|_, _| Root { renders: renders.clone(), middle, reuse_nested, redraw_middle: false, seen: (false, false) });
    cx.run_until_parked();
    assert_eq!(renders.get(), (1, 1, 1), "the first frame draws every view");

    window.update(cx, |_, _, cx| cx.notify()).unwrap();
    cx.run_until_parked();
    assert_eq!(renders.get(), (2, 1, 1), "the root alone draws; its cached child is reused");
    assert_eq!(window.update(cx, |root, _, _| root.seen).unwrap(), (true, false));

    window
        .update(cx, |root, _, cx| {
            root.redraw_middle = true;
            cx.notify();
        })
        .unwrap();
    cx.run_until_parked();
    let leaf_renders = if reuse_nested { 1 } else { 2 };
    assert_eq!(renders.get(), (3, 2, leaf_renders), "the root's render draws its cached child again (reuse_nested {reuse_nested})");
    assert_eq!(window.update(cx, |root, _, _| root.seen).unwrap(), (true, false));

    window.update(cx, |root, _, _| root.redraw_middle = false).unwrap();
    leaf.update(cx, |_, cx| cx.notify());
    cx.run_until_parked();
    assert_eq!(renders.get(), (4, 3, leaf_renders + 1), "a notified leaf draws again with its ancestors");
    assert_eq!(window.update(cx, |root, _, _| root.seen).unwrap(), (false, true), "the root sees it wasn't the one notified");
}

#[gpui::test]
fn a_redrawn_cached_view_draws_its_cached_children_again(cx: &mut TestAppContext) {
    run(cx, false);
}

#[gpui::test]
fn reuse_nested_keeps_the_cached_children_that_werent_notified(cx: &mut TestAppContext) {
    run(cx, true);
}
