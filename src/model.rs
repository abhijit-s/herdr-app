//! The app's shared world, the same for every layout: spaces, each with
//! tabs (named pieces of work), each tab holding its terminals and
//! how they're split. Plus which pane has focus and agent attention (done vs
//! seen) with Herdr's rollup. Pure data; the window drives it.

use crate::float_pane::{DockHint, FloatPane, Rect};
use crate::layout::{Axis, Content, Edge, Node};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};

/// A named piece of work in a space: its terminals and how they're split.
#[derive(Clone, Debug)]
pub struct Tab {
    pub id: String,
    pub name: String,
    /// The arrangement: a row/column tree of terminal blocks. Its id is the tab's.
    /// Its panes are only the tiled ones: `Tab::panes` and `Tab::find` cover both layers.
    pub root: Node,
    /// Panes floating above `root`, back to front.
    pub floating: Vec<FloatPane>,
    pub focused: Option<String>,
    /// Panes focused before, most recent last: closing the focused pane goes back.
    pub before: Vec<String>,
    pub zoomed: Option<String>,
    /// Put away (ms since the epoch): out of the lists, still running. Comes
    /// back when it's shown or one of its agents needs the person.
    pub settled: Option<u64>,
    /// How pane.arrange last arranged it on this screen; `next` goes on from it.
    pub arrange: Option<crate::arrange::Mode>,
    /// Fields of its document entry this build doesn't read (a newer build's),
    /// written back as they were.
    pub rest: serde_json::Map<String, Value>,
}

/// A place to work, plus the folder its new terminals start in.
#[derive(Clone, Debug)]
pub struct Space {
    pub id: String,
    /// The name someone gave it; empty: named after where its first
    /// terminal is (Herdr's way, `Model::space_name`).
    pub name: String,
    pub folder: String,
    /// The machine its terminals run on (`hc machine ls`); None: this one.
    pub machine: Option<String>,
    pub tabs: Vec<Tab>,
    /// The selected tab.
    pub active: Option<String>,
    /// Fields of its document entry this build doesn't read (a newer build's),
    /// written back as they were.
    pub rest: serde_json::Map<String, Value>,
}

/// A closed space, so opening it again doesn't ask for its name.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Recent {
    pub name: String,
    pub folder: String,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Alert {
    /// Needs the person: blocked on a question, a permission or a login.
    Blocked,
    /// Needs the person: stopped on an error.
    Error,
    /// Finished while the person wasn't looking.
    Done,
}

impl Alert {
    pub fn needs_you(self) -> bool {
        self != Alert::Done
    }
}

/// What core and the user's attention say about one terminal.
#[derive(Clone, Debug, Default)]
pub struct Agent {
    /// The program's 7501 word (working, idle, done, blocked, error), if it reports.
    pub word: Option<String>,
    /// The agent's name from its 7501 report (`app`), e.g. "claude-code".
    pub app: Option<String>,
    /// Whether the person has seen it since it last stopped working.
    pub seen: bool,
    /// Core's turn counter: goes up each time it stops working.
    pub turn: u64,
    /// The last turn a person looked at on any client (`herdr.seen`, docs/labels.md).
    /// None: no client shares it yet, so `seen` decides.
    pub seen_turn: Option<u64>,
    /// Bumped on every state change (for "most recent" ordering).
    pub seq: u64,
    /// When the state last changed, ms since the epoch (0: not since the app started).
    pub since: u64,
}

#[derive(Default)]
pub struct Model {
    pub spaces: Vec<Space>,
    /// The selected space.
    pub active: Option<String>,
    pub recent: Vec<Recent>,
    /// Each pane's live folder, for its display name.
    pub pane_folders: BTreeMap<String, String>,
    pub agents: HashMap<String, Agent>,
    seq: u64,
    /// Where each terminal works now: its repo (worktrees included) and branch.
    pub folder_info: HashMap<String, FolderInfo>,
    /// The mode tabs made on this screen start in (settings.json `default_arrange`).
    pub default_arrange: Option<crate::arrange::Mode>,
    /// Icons someone chose (`pane.set_icon`, `tab.set_icon`), by pane or tab id;
    /// kept in each machine's layout document with its spaces.
    pub icons: BTreeMap<String, crate::pane_icons::Choice>,
    /// Icon entries as their machine's document held them, by id, until someone
    /// chooses or clears that icon: written back as read, so a read alone writes
    /// nothing and entries this build can't read (a newer build's) survive.
    pub icons_read: BTreeMap<String, serde_json::Value>,
}

/// Herdr's attention priority: blocked > done > working > idle > nothing.
pub fn priority(status: Option<&str>) -> u8 {
    match status {
        Some("blocked") => 4,
        Some("done") => 3,
        Some("working") => 2,
        Some("idle") => 1,
        _ => 0,
    }
}

impl Tab {
    /// A tab with one terminal pane.
    pub fn new(id: &str, name: &str, pane_id: &str, address: &str) -> Tab {
        Tab::with_pane(id, name, pane(pane_id, address))
    }

    /// A tab with one pane (a terminal or a mod).
    pub fn with_pane(id: &str, name: &str, pane: Node) -> Tab {
        Tab {
            id: id.to_owned(),
            name: name.to_owned(),
            focused: Some(pane.id.clone()),
            before: Vec::new(),
            root: Node::container(id, Axis::Row, vec![pane]),
            floating: Vec::new(),
            zoomed: None,
            settled: None,
            arrange: None,
            rest: Default::default(),
        }
    }

    /// Its panes: the tiled ones in tree order, then the floating ones back to front.
    pub fn panes(&self) -> Vec<&Node> {
        let mut panes = self.root.panes();
        // A float holds one pane today; walking it keeps a newer build's split float whole.
        panes.extend(self.floating.iter().flat_map(|f| f.pane.panes()));
        panes
    }

    /// Its terminal panes, in `panes` order.
    pub fn terminals(&self) -> Vec<&Node> {
        self.panes().into_iter().filter(|n| n.terminal().is_some()).collect()
    }

    /// Its terminals' addresses, in `panes` order.
    pub fn addresses(&self) -> Vec<String> {
        self.terminals().iter().filter_map(|n| n.terminal().map(str::to_owned)).collect()
    }

    /// A node by id: a split or pane of the tiled tree, or a floating pane.
    pub fn find(&self, id: &str) -> Option<&Node> {
        self.root.find(id).or_else(|| self.floating.iter().find_map(|f| f.pane.find(id)))
    }

    pub fn find_mut(&mut self, id: &str) -> Option<&mut Node> {
        if self.root.find(id).is_some() {
            return self.root.find_mut(id);
        }
        self.floating.iter_mut().find_map(|f| f.pane.find_mut(id))
    }

    /// A pane by id, in either layer.
    pub fn pane(&self, id: &str) -> Option<&Node> {
        self.find(id).filter(|n| n.is_pane())
    }

    /// A pane of the tiled tree.
    pub fn tiled_pane(&self, id: &str) -> Option<&Node> {
        self.root.find(id).filter(|n| n.is_pane())
    }

    /// How many tiled panes it has.
    pub fn tiled_count(&self) -> usize {
        self.root.panes().len()
    }

    /// A floating pane.
    pub fn float(&self, pane: &str) -> Option<&FloatPane> {
        self.floating.iter().find(|f| f.pane.id == pane)
    }

    /// Whether a zoom on `id` still has something to show: a tiled pane needs
    /// another tiled one (floats draw over a tiled zoom either way), a float
    /// any other pane.
    pub fn keeps_zoom(&self, id: &str) -> bool {
        if self.float(id).is_some() {
            self.panes().len() >= 2
        } else {
            self.root.panes().len() >= 2 && self.root.find(id).is_some()
        }
    }

    /// The floating panes drawn, back to front: only a zoomed one, when one is.
    pub fn shown_floats(&self) -> impl DoubleEndedIterator<Item = &FloatPane> {
        let zoomed = self.zoomed.as_deref().filter(|z| self.float(z).is_some());
        self.floating.iter().filter(move |f| zoomed.is_none_or(|z| z == f.pane.id))
    }

    /// The ids from the root down to a node: a floating pane's is itself alone.
    pub fn path_to(&self, id: &str) -> Option<Vec<String>> {
        self.root.path_to(id).or_else(|| self.float(id).map(|_| vec![id.to_owned()]))
    }

    /// The tiled pane focused last (a floating pane's way back when its own
    /// neighbour is gone), else the last tiled pane.
    pub fn last_tiled(&self) -> Option<String> {
        let tiled = |p: &&String| self.tiled_pane(p).is_some();
        self.focused.iter().chain(self.before.iter().rev()).find(tiled).cloned().or_else(|| self.root.panes().last().map(|n| n.id.clone()))
    }

    /// Where a split of `pane` goes: a floating pane holds one pane, so beside
    /// the tiled pane it would dock by, else `last_tiled`.
    fn split_target(&self, pane: &str) -> Option<String> {
        let Some(f) = self.float(pane) else { return Some(pane.to_owned()) };
        f.dock.as_ref().and_then(|h| h.anchor(&self.root)).map(str::to_owned).or_else(|| self.last_tiled())
    }

    /// Trades the places of two panes, a floating one among them: each takes
    /// the other's slot (a tiled one's size, a floating one's rect). A float
    /// given another pane has no way back of its own: it docks by `last_tiled`.
    fn trade(&mut self, a: &str, b: &str) {
        let (Some(na), Some(nb)) = (self.pane(a).cloned(), self.pane(b).cloned()) else { return };
        let mut put = |id: &str, mut node: Node| {
            if let Some(f) = self.floating.iter_mut().find(|f| f.pane.id == id) {
                node.size = None;
                f.pane = node;
                f.dock = None;
            } else if let Some(n) = self.root.find_mut(id) {
                node.size = n.size;
                *n = node;
            }
        };
        let hold = format!("\u{0}trade-{a}");
        let mut held = nb;
        held.id = hold.clone();
        put(a, held);
        put(b, na);
        if let Some(n) = self.find_mut(&hold) {
            n.id = b.to_owned();
        }
    }

    /// Moves a floating pane forward (`step` > 0) or back in z-order, at most to
    /// the front or back. False: it doesn't float.
    pub fn restack(&mut self, pane: &str, step: isize) -> bool {
        let Some(from) = self.floating.iter().position(|f| f.pane.id == pane) else { return false };
        let to = from.saturating_add_signed(step).min(self.floating.len() - 1);
        let f = self.floating.remove(from);
        self.floating.insert(to, f);
        true
    }

    /// Focuses a pane and remembers the one it leaves. A zoomed tab shows the
    /// pane it focuses, never a hidden one. A floating pane comes to the front.
    pub fn focus(&mut self, pane: &str) {
        self.restack(pane, isize::MAX);
        self.focus_in_place(pane);
    }

    /// `focus` without bringing a floating pane to the front (the pointer
    /// resting on it), so floats don't reshuffle, or write the document, as it passes.
    pub fn focus_in_place(&mut self, pane: &str) {
        match self.zoomed.as_deref().map(|z| self.float(z).is_some()) {
            // A zoomed float covers the tab: a tiled pane taking the focus unzooms it.
            Some(true) if self.float(pane).is_none() => self.zoomed = None,
            // A zoomed tiled pane stays zoomed under a float taking the focus.
            Some(false) if self.float(pane).is_some() => {}
            Some(_) => self.zoomed = Some(pane.to_owned()),
            None => {}
        }
        if let Some(old) = self.focused.take().filter(|o| o != pane) {
            self.before.retain(|p| *p != old && p != pane);
            self.before.push(old);
            if self.before.len() > 32 {
                self.before.remove(0);
            }
        }
        self.focused = Some(pane.to_owned());
    }

    /// The focused pane, else the first one.
    pub fn focused_pane(&self) -> Option<String> {
        self.focused.clone().filter(|p| self.find(p).is_some()).or_else(|| self.panes().first().map(|n| n.id.clone()))
    }

    /// The tiled tree drawn: only the zoomed pane when a tiled one is zoomed.
    /// Floating panes draw above it either way.
    pub fn shown(&self) -> &Node {
        self.zoomed.as_deref().and_then(|z| self.root.find(z)).unwrap_or(&self.root)
    }
}

impl Space {
    pub fn tab(&self, id: &str) -> Option<&Tab> {
        self.tabs.iter().find(|c| c.id == id)
    }

    /// The selected tab, else the first.
    pub fn active_tab(&self) -> Option<&Tab> {
        self.active.as_deref().and_then(|a| self.tab(a)).or(self.tabs.first())
    }

    fn select(&mut self, ctx: &str) {
        if self.tab(ctx).is_some() {
            self.active = Some(ctx.to_owned());
        }
    }
}

impl Model {
    pub fn fresh_id(&mut self, prefix: &str) -> String {
        use std::hash::{BuildHasher, Hasher};
        let random = || std::collections::hash_map::RandomState::new().build_hasher().finish();
        format!("{prefix}{:016x}{:016x}", random(), random())
    }

    pub fn fresh_id_on(&mut self, prefix: &str, machine: Option<&str>) -> String {
        crate::mirror::qualify(&self.fresh_id(prefix), machine)
    }

    /// Machine blocks have one order on every screen; order inside each stays shared.
    pub fn order_spaces(&mut self) {
        self.spaces.sort_by(|a, b| a.machine.cmp(&b.machine));
    }

    pub fn move_space(&mut self, id: &str, index: usize) -> bool {
        self.order_spaces();
        let Some(from) = self.spaces.iter().position(|s| s.id == id) else { return false };
        let machine = self.spaces[from].machine.clone();
        let first = self.spaces.iter().position(|s| s.machine == machine).unwrap();
        let last = self.spaces.iter().rposition(|s| s.machine == machine).unwrap();
        let to = index.saturating_sub(1).clamp(first, last);
        let space = self.spaces.remove(from);
        self.spaces.insert(to, space);
        true
    }

    /// Moves a tab within its space (1 = first). Only a tab id: not `space_of`, which also
    /// finds the space of a pane or container, and those have no place in `tabs`.
    pub fn move_tab(&mut self, id: &str, index: usize) -> bool {
        let Some((p, from)) = self.spaces.iter_mut().find_map(|p| p.tabs.iter().position(|c| c.id == id).map(|from| (p, from))) else { return false };
        let tab = p.tabs.remove(from);
        let to = index.saturating_sub(1).min(p.tabs.len());
        p.tabs.insert(to, tab);
        true
    }

    /// Moves a tab one place left (-1) or right (1) in its space. None: no such
    /// tab; Some(false): it's already at that end.
    pub fn step_tab(&mut self, id: &str, step: isize) -> Option<bool> {
        let p = self.spaces.iter_mut().find(|p| p.tab(id).is_some())?;
        let from = p.tabs.iter().position(|c| c.id == id).unwrap();
        let Some(to) = from.checked_add_signed(step).filter(|to| *to < p.tabs.len()) else { return Some(false) };
        p.tabs.swap(from, to);
        Some(true)
    }

    /// Moves a whole tab (layout, floats, name, focus and zoom) to a place in
    /// another space of its machine (1 = first; None or past the end: last)
    /// and shows it there. A space it leaves empty closes, as after its last
    /// tab, but nothing ends. Ok: whether that space closed.
    pub fn move_tab_to_space(&mut self, id: &str, space: &str, index: Option<usize>) -> Result<bool, String> {
        let from = self.spaces.iter().position(|p| p.tab(id).is_some()).ok_or_else(|| format!("no tab {id:?}"))?;
        let to = self.spaces.iter().position(|p| p.id == space).ok_or_else(|| format!("no space {space:?}"))?;
        if from == to {
            return Err(format!("tab {id:?} is already in space {space:?}"));
        }
        if self.spaces[from].machine != self.spaces[to].machine {
            return Err(format!("space {space:?} is on another machine: a tab's terminals stay on their own"));
        }
        let source = &mut self.spaces[from];
        let at = source.tabs.iter().position(|c| c.id == id).unwrap();
        let tab = source.tabs.remove(at);
        if source.active.as_deref() == Some(id) {
            source.active = source.tabs.get(at).or(source.tabs.last()).map(|c| c.id.clone());
        }
        let emptied = source.tabs.is_empty().then(|| source.id.clone());
        let target = &mut self.spaces[to];
        let place = index.map_or(target.tabs.len(), |i| i.saturating_sub(1).min(target.tabs.len()));
        target.tabs.insert(place, tab);
        if let Some(gone) = &emptied {
            self.remove_space(gone);
        }
        self.select_tab(id);
        Ok(emptied.is_some())
    }

    /// Moves a tab `by` places, skipping settled tabs as `tab.next` does, wrapping at
    /// either end.
    pub fn shift_tab(&mut self, id: &str, by: i64) -> bool {
        let Some(p) = self.spaces.iter().find(|p| p.tabs.iter().any(|c| c.id == id)) else { return false };
        let shown: Vec<_> = p.tabs.iter().enumerate().filter(|(_, c)| c.settled.is_none() || c.id == id).map(|(i, _)| i).collect();
        let from = shown.iter().position(|&i| p.tabs[i].id == id).unwrap();
        let n = shown.len() as i64;
        let to = shown[(from as i64 + by.rem_euclid(n)).rem_euclid(n) as usize];
        self.move_tab(id, to + 1)
    }

    pub fn active_index(&self) -> Option<usize> {
        let id = self.active.as_deref()?;
        self.spaces.iter().position(|p| p.id == id).or((!self.spaces.is_empty()).then_some(0))
    }

    pub fn active_space(&self) -> Option<&Space> {
        self.active_index().map(|i| &self.spaces[i])
    }

    pub fn active_tab(&self) -> Option<&Tab> {
        self.active_space()?.active_tab()
    }

    pub fn space(&self, id: &str) -> Option<&Space> {
        self.spaces.iter().find(|p| p.id == id)
    }

    pub fn space_mut(&mut self, id: &str) -> Option<&mut Space> {
        self.spaces.iter_mut().find(|p| p.id == id)
    }

    pub fn tabs(&self) -> impl Iterator<Item = &Tab> {
        self.spaces.iter().flat_map(|p| p.tabs.iter())
    }

    pub fn tab(&self, id: &str) -> Option<&Tab> {
        self.tabs().find(|c| c.id == id)
    }

    pub fn tab_mut(&mut self, id: &str) -> Option<&mut Tab> {
        self.spaces.iter_mut().flat_map(|p| p.tabs.iter_mut()).find(|c| c.id == id)
    }

    /// The space holding a tab or a node inside one.
    pub fn space_of(&self, node: &str) -> Option<&Space> {
        self.spaces.iter().find(|p| p.tabs.iter().any(|c| c.id == node || c.find(node).is_some()))
    }

    /// The tab holding a node (pane, container).
    pub fn tab_of(&self, node: &str) -> Option<&Tab> {
        self.tabs().find(|c| c.find(node).is_some())
    }

    fn tab_of_mut(&mut self, node: &str) -> Option<&mut Tab> {
        self.spaces.iter_mut().flat_map(|p| p.tabs.iter_mut()).find(|c| c.find(node).is_some())
    }

    /// The name someone gave a pane (kept as its block's title); None: its program's.
    pub fn pane_name(&self, pane: &str) -> Option<&str> {
        self.tab_of(pane).and_then(|c| c.pane(pane)).and_then(|n| n.title.as_deref())
    }

    /// Test fixture: gives a pane a name as `pane.rename` would (window.rs).
    #[cfg(test)]
    pub fn name_pane(&mut self, pane: &str, name: &str) {
        self.tab_of_mut(pane).and_then(|c| c.find_mut(pane)).expect("a pane").title = Some(name.to_owned());
    }

    /// Keeps only the spaces, and their icons, of machines `keep` names (and this machine's).
    pub fn retain_machines(&mut self, keep: impl Fn(&str) -> bool) {
        self.spaces.retain(|s| s.machine.as_deref().is_none_or(&keep));
        let kept = |id: &String| crate::mirror::machine_of(id).is_none_or(&keep);
        self.icons.retain(|id, _| kept(id));
        self.icons_read.retain(|id, _| kept(id));
    }

    /// Chooses a pane's or a tab's icon (None: its automatic one again). False: no such pane or tab.
    pub fn set_icon(&mut self, id: &str, icon: Option<crate::pane_icons::Choice>) -> bool {
        let pane = self.tab_of(id).and_then(|c| c.pane(id)).is_some();
        if !pane && self.tab(id).is_none() {
            return false;
        }
        self.icons_read.remove(id);
        match icon {
            Some(c) => self.icons.insert(id.to_owned(), c),
            None => self.icons.remove(id),
        };
        true
    }

    /// Adds a space at the end and selects it.
    /// What a space is called: its name, else its first terminal's checkout
    /// (a worktree's own folder; outside git its folder), as Herdr names workspaces.
    pub fn space_name(&self, p: &Space, home: &str) -> String {
        if !p.name.is_empty() {
            return p.name.clone();
        }
        let first = p.tabs.iter().flat_map(|c| c.terminals()).next();
        let folder = first
            .and_then(|n| n.terminal().and_then(|a| self.folder_info.get(a)).map(|f| f.top.clone()).or_else(|| self.pane_folders.get(&n.id).cloned()))
            .unwrap_or_else(|| p.folder.clone());
        folder_name(&folder, home)
    }

    /// What a tab is called: its name, else its place in its space (1, 2, ...).
    pub fn tab_name(p: &Space, c: &Tab) -> String {
        if !c.name.is_empty() {
            return c.name.clone();
        }
        (p.tabs.iter().position(|x| x.id == c.id).unwrap_or(0) + 1).to_string()
    }

    pub fn add_space(&mut self, id: &str, name: &str, folder: &str, ctx: Tab) {
        self.insert_space(id, name, folder, ctx, true);
    }

    /// Adds a space without showing it; with no space shown yet, it is shown.
    pub fn add_space_unshown(&mut self, id: &str, name: &str, folder: &str, ctx: Tab) {
        self.insert_space(id, name, folder, ctx, false);
    }

    fn insert_space(&mut self, id: &str, name: &str, folder: &str, mut ctx: Tab, show: bool) {
        ctx.arrange = ctx.arrange.or(self.default_arrange);
        let show = show || self.active_index().is_none();
        let active = Some(ctx.id.clone());
        self.spaces.push(Space { id: id.to_owned(), name: name.to_owned(), folder: folder.to_owned(), machine: None, tabs: vec![ctx], active, rest: Default::default() });
        self.recent.retain(|r| r.name != name);
        if show {
            self.active = Some(id.to_owned());
        }
    }

    /// Adds a tab after the space's selected one and selects it (not the space).
    pub fn add_tab(&mut self, space: &str, ctx: Tab) -> bool {
        self.insert_tab(space, ctx, true)
    }

    /// Adds a tab at the end of the space, so several keep their order; its selected tab stays.
    pub fn add_tab_unselected(&mut self, space: &str, ctx: Tab) -> bool {
        self.insert_tab(space, ctx, false)
    }

    fn insert_tab(&mut self, space: &str, mut ctx: Tab, select: bool) -> bool {
        ctx.arrange = ctx.arrange.or(self.default_arrange);
        let Some(p) = self.space_mut(space) else { return false };
        if !select {
            p.tabs.push(ctx);
            return true;
        }
        let at = p.active.as_deref().and_then(|a| p.tabs.iter().position(|c| c.id == a)).map_or(p.tabs.len(), |i| i + 1);
        p.active = Some(ctx.id.clone());
        p.tabs.insert(at, ctx);
        true
    }

    /// Splits `target` (a pane) with a new terminal pane and focuses it.
    pub fn split(&mut self, target: &str, axis: Axis, new_pane: &str, address: &str) -> bool {
        self.split_with(target, axis, pane(new_pane, address))
    }

    pub fn split_terminal_unfocused(&mut self, target: &str, axis: Axis, new_pane: &str, address: &str) -> bool {
        self.insert_split(target, axis, pane(new_pane, address), false)
    }

    /// Splits a pane with any block: a terminal, or a mod (a viewer beside the shell).
    pub fn split_with(&mut self, target: &str, axis: Axis, block: Node) -> bool {
        self.insert_split(target, axis, block, true)
    }

    fn insert_split(&mut self, target: &str, axis: Axis, block: Node, focus: bool) -> bool {
        let new_pane = block.id.clone();
        let Some(root) = self.split_tree(target, axis, block) else { return false };
        let c = self.tab_of_mut(target).unwrap();
        c.root = root;
        if focus {
            c.zoomed = None;
            c.focus(&new_pane);
        }
        true
    }

    /// The tree of `target`'s tab with `block` split beside it, left as is.
    /// In a tab with a mode other than `bsp` the mode runs again, the new pane
    /// right after `target` in reading order; in `bsp` the two make a pair.
    pub fn split_tree(&mut self, target: &str, axis: Axis, block: Node) -> Option<Node> {
        let machine = self.space_of(target).and_then(|s| s.machine.clone());
        let container = self.fresh_id_on("s", machine.as_deref());
        self.split_tree_in(target, axis, block, container)
    }

    /// `split_tree` with the id the new split takes, when there is one.
    pub fn split_tree_in(&mut self, target: &str, axis: Axis, block: Node, container: String) -> Option<Node> {
        let machine = self.space_of(target).and_then(|s| s.machine.clone());
        let new_pane = block.id.clone();
        let tab = self.tab_of(target)?;
        let mut order = pane_order(&tab.root);
        let mut root = tab.root.clone();
        let split = if tab.arrange == Some(crate::arrange::Mode::Bsp) { Node::split_pair } else { Node::split };
        let target = match tab.split_target(target) {
            Some(t) => t,
            None => {
                root.children_mut()?.push(block);
                return Some(root);
            }
        };
        let target = target.as_str();
        if !split(&mut root, target, axis, block, container) {
            return None;
        }
        let at = order.iter().position(|p| p == target).map_or(order.len(), |i| i + 1);
        order.insert(at, new_pane);
        let mode = tab.arrange;
        Some(self.rearranged(root, mode, &order, machine.as_deref()))
    }

    /// The axis for splitting `target` when nobody asked for one: in `bsp`,
    /// across its parent (bspwm's spiral), so panes added one after another
    /// dwindle rather than thin out side by side; otherwise side by side.
    pub fn auto_axis(&self, target: &str) -> Axis {
        let Some(tab) = self.tab_of(target) else { return Axis::Row };
        match tab.root.parent_of(target) {
            Some(p) if tab.arrange == Some(crate::arrange::Mode::Bsp) && p.children().len() > 1 && p.axis() == Some(Axis::Row) => Axis::Column,
            _ => Axis::Row,
        }
    }

    /// `root` rebuilt in `mode` with its panes in `order`, for a tab whose
    /// panes came or went; as it is without a mode, in `bsp`, or holding other blocks.
    fn rearranged(&mut self, root: Node, mode: Option<crate::arrange::Mode>, order: &[String], machine: Option<&str>) -> Node {
        match mode {
            Some(mode) if mode.rebuilds_on_change() && crate::arrange::check(&root).is_ok() => crate::arrange::arrange_in(&root, order, mode, None, || self.fresh_id_on("s", machine)),
            _ => root,
        }
    }

    /// Rearranges existing panes in one tab without changing their terminal addresses.
    /// No edge swaps their places; an edge places the source beside the target.
    pub fn move_pane(&mut self, source: &str, target: &str, edge: Option<crate::layout::Edge>) -> bool {
        if source == target {
            return false;
        }
        let Some(tab) = self.tab_of(source) else { return false };
        if tab.tiled_pane(source).is_none() || tab.tiled_pane(target).is_none() {
            return false;
        }
        let bsp = tab.arrange == Some(crate::arrange::Mode::Bsp);
        let mut root = tab.root.clone();
        if let Some(edge) = edge {
            use crate::layout::Edge;
            let mut pane = root.remove(source).unwrap();
            pane.size = None;
            let axis = if matches!(edge, Edge::Left | Edge::Right) { Axis::Row } else { Axis::Column };
            let machine = self.space_of(source).and_then(|s| s.machine.clone());
            let container = self.fresh_id_on("s", machine.as_deref());
            let split = if bsp { Node::split_pair } else { Node::split };
            if !split(&mut root, target, axis, pane, container) {
                return false;
            }
            if matches!(edge, Edge::Left | Edge::Top) {
                root.swap(source, target);
            }
        } else if !root.swap(source, target) {
            return false;
        }
        let tab = self.tab_of_mut(source).unwrap();
        tab.root = root;
        tab.focus(source);
        true
    }

    /// Rebuilds a tab's panes in `mode` (pane.arrange), the focused one as
    /// master. Terminals, mod panes and focus stay; a zoomed pane unzooms.
    pub fn arrange_tab(&mut self, tab: &str, mode: crate::arrange::Mode) -> Result<(), String> {
        let machine = self.space_of(tab).and_then(|s| s.machine.clone());
        let Some(t) = self.tab(tab) else { return Err(format!("no tab {tab:?}")) };
        crate::arrange::check(&t.root)?;
        let (root, master) = (t.root.clone(), t.focused_pane());
        let root = crate::arrange::arrange(&root, mode, master.as_deref(), || self.fresh_id_on("s", machine.as_deref()));
        let t = self.tab_mut(tab).unwrap();
        t.root = root;
        t.zoomed = None;
        t.arrange = Some(mode);
        Ok(())
    }

    pub fn swap_panes(&mut self, pane: &str, target: &str) -> Result<(), String> {
        let is_pane = |m: &Model, id: &str| m.tab_of(id).and_then(|c| c.pane(id)).is_some();
        if !is_pane(self, pane) {
            return Err(format!("no pane {pane:?}"));
        }
        if !is_pane(self, target) {
            return Err(format!("no target pane {target:?}"));
        }
        if pane == target {
            return Err("pane.swap target is the pane itself".into());
        }
        let Some(c) = self.tab_of_mut(pane) else { return Err(format!("no pane {pane:?}")) };
        if c.find(target).is_none() {
            return Err(format!("pane.swap target {target:?} is in another tab"));
        }
        if c.float(pane).is_some() || c.float(target).is_some() {
            c.trade(pane, target);
        } else {
            c.root.swap(pane, target);
        }
        Ok(())
    }

    /// Removes a pane. Returns what else closed: the tab, and the space if it was its last.
    pub fn remove_pane(&mut self, pane_id: &str) -> (bool, bool) {
        let machine = self.space_of(pane_id).and_then(|s| s.machine.clone());
        let Some(c) = self.tab_of(pane_id) else { return (false, false) };
        let (id, mode) = (c.id.clone(), c.arrange);
        let mut root = c.root.clone();
        if c.float(pane_id).is_none() {
            let order: Vec<String> = pane_order(&c.root).into_iter().filter(|p| p != pane_id).collect();
            root.remove(pane_id);
            if !root.panes().is_empty() {
                root = self.rearranged(root, mode, &order, machine.as_deref());
            }
        }
        let c = self.tab_mut(&id).unwrap();
        c.root = root;
        c.floating.retain(|f| f.pane.id != pane_id);
        // One pane left is all there is to show: the zoom ends with the split.
        if c.zoomed.as_deref().is_some_and(|z| z == pane_id || !c.keeps_zoom(z)) {
            c.zoomed = None;
        }
        if !c.panes().is_empty() {
            c.before.retain(|p| p != pane_id);
            if c.focused.as_deref() == Some(pane_id) {
                // Back to the pane focused before it that's still here, else the first.
                let here: Vec<String> = c.panes().iter().map(|n| n.id.clone()).collect();
                c.before.retain(|p| here.contains(p));
                c.focused = c.before.pop().or_else(|| here.first().cloned());
            }
            return (false, false);
        }
        let id = c.id.clone();
        let (_, space_closed) = self.remove_tab(&id);
        (true, space_closed)
    }

    /// Floats a tiled pane at `rect` (fractions of the tab area), at the front
    /// and focused, remembering where it docks back. A zoomed pane unzooms; an
    /// arranged tab lays out the panes left.
    pub fn float_pane(&mut self, pane: &str, rect: Rect) -> Result<(), String> {
        let machine = self.space_of(pane).and_then(|s| s.machine.clone());
        let tab = self.tab_of(pane).ok_or_else(|| format!("no pane {pane:?}"))?;
        if tab.float(pane).is_some() {
            return Err(format!("pane {pane:?} already floats"));
        }
        if tab.tiled_pane(pane).is_none() {
            return Err(format!("{pane:?} is not a pane"));
        }
        let (id, mode) = (tab.id.clone(), tab.arrange);
        let order: Vec<String> = pane_order(&tab.root).into_iter().filter(|p| p != pane).collect();
        let mut root = tab.root.clone();
        let (node, dock) = crate::float_pane::lift(&mut root, pane).ok_or_else(|| format!("pane {pane:?} can't float"))?;
        if !root.panes().is_empty() {
            root = self.rearranged(root, mode, &order, machine.as_deref());
        }
        let t = self.tab_mut(&id).unwrap();
        t.root = root;
        if t.zoomed.as_deref() == Some(pane) {
            t.zoomed = None;
        }
        t.floating.push(FloatPane { pane: node, rect: crate::float_pane::clamp(rect), dock: Some(dock) });
        t.focus(pane);
        Ok(())
    }

    /// Docks a floating pane into its tab's tiled tree, focused: beside
    /// `target` on `edge` when given, else beside the pane it floated from
    /// (`DockHint`), else beside `Tab::last_tiled`. An arranged tab puts it
    /// there in reading order and lays the panes out.
    pub fn dock_pane(&mut self, pane: &str, target: Option<(&str, Edge)>) -> Result<(), String> {
        use crate::float_pane::place;
        let machine = self.space_of(pane).and_then(|s| s.machine.clone());
        let tab = self.tab_of(pane).ok_or_else(|| format!("no pane {pane:?}"))?;
        let Some(f) = tab.float(pane) else { return Err(format!("pane {pane:?} doesn't float")) };
        let hint = match target {
            Some((t, _)) if tab.tiled_pane(t).is_none() => return Err(format!("dock target {t:?} is not a tiled pane of the same tab")),
            Some((t, edge)) => DockHint { beside: Some(t.to_owned()), edge: Some(edge), ..Default::default() },
            None => f.dock.clone().unwrap_or_default(),
        };
        let (id, mode, node, mut root) = (tab.id.clone(), tab.arrange, f.pane.clone(), tab.root.clone());
        let fallback = tab.last_tiled();
        let axis = fallback.as_deref().map_or(Axis::Row, |t| self.auto_axis(t));
        if mode.is_some_and(crate::arrange::Mode::rebuilds_on_change) && crate::arrange::check(&root).is_ok() {
            // The mode lays it out: it only needs its place in reading order.
            let mut order = pane_order(&root);
            let (anchor, before) = match hint.anchor(&root) {
                Some(a) => (Some(a.to_owned()), hint.before()),
                None => (fallback, false),
            };
            let at = anchor.and_then(|a| order.iter().position(|p| *p == a)).map_or(order.len(), |i| if before { i } else { i + 1 });
            order.insert(at, pane.to_owned());
            root.children_mut().ok_or("the tab's tree has no room")?.push(node);
            root = self.rearranged(root, mode, &order, machine.as_deref());
        } else {
            let container = self.fresh_id_on("s", machine.as_deref());
            let bsp = mode == Some(crate::arrange::Mode::Bsp);
            place(&mut root, node, &hint, fallback.as_deref().map(|t| (t, axis)), bsp, container)?;
        }
        let t = self.tab_mut(&id).unwrap();
        t.root = root;
        t.floating.retain(|f| f.pane.id != pane);
        t.focus(pane);
        Ok(())
    }

    /// Moves a floating pane in z-order (`Tab::restack`). False: it doesn't float.
    pub fn restack_pane(&mut self, pane: &str, step: isize) -> bool {
        self.tab_of_mut(pane).is_some_and(|t| t.restack(pane, step))
    }

    /// Sets a floating pane's rect, kept inside the tab area. False: it doesn't float.
    pub fn set_float_rect(&mut self, pane: &str, rect: Rect) -> bool {
        let Some(f) = self.tab_of_mut(pane).and_then(|t| t.floating.iter_mut().find(|f| f.pane.id == pane)) else { return false };
        f.rect = crate::float_pane::clamp(rect);
        true
    }

    /// Removes a tab. Returns its terminal addresses and whether its space closed.
    pub fn remove_tab(&mut self, ctx: &str) -> (Vec<String>, bool) {
        let Some(pi) = self.spaces.iter().position(|p| p.tab(ctx).is_some()) else { return (vec![], false) };
        let p = &mut self.spaces[pi];
        let ci = p.tabs.iter().position(|c| c.id == ctx).unwrap();
        let removed = p.tabs.remove(ci);
        if p.active.as_deref() == Some(ctx) {
            // The tab that slides into the slot, or the last one.
            p.active = p.tabs.get(ci).or(p.tabs.last()).map(|c| c.id.clone());
        }
        let closed = p.tabs.is_empty();
        if closed {
            let id = p.id.clone();
            self.remove_space(&id);
        }
        (removed.addresses(), closed)
    }

    /// Removes a space (remembered in `recent`). Returns its terminal addresses.
    pub fn remove_space(&mut self, id: &str) -> Vec<String> {
        let Some(pi) = self.spaces.iter().position(|p| p.id == id) else { return vec![] };
        let was_active = self.active_index() == Some(pi);
        let p = self.spaces.remove(pi);
        self.recent.retain(|r| r.name != p.name);
        self.recent.insert(0, Recent { name: p.name.clone(), folder: p.folder.clone() });
        self.recent.truncate(20);
        if was_active {
            self.active = self.spaces.get(pi).or(self.spaces.last()).map(|p| p.id.clone());
        }
        p.tabs.iter().flat_map(Tab::addresses).collect()
    }

    /// The focused pane of the selected space's selected tab.
    pub fn focused_pane(&self) -> Option<String> {
        self.active_tab()?.focused_pane()
    }

    /// Selects a tab and its space. Shown again, a settled tab is back.
    pub fn select_tab(&mut self, ctx: &str) -> bool {
        let Some(p) = self.spaces.iter_mut().find(|p| p.tab(ctx).is_some()) else { return false };
        p.select(ctx);
        self.active = Some(p.id.clone());
        self.unsettle(ctx);
        true
    }

    /// Puts a tab away. The shown one hands over to the next unsettled
    /// tab of its space, if there is one.
    pub fn settle(&mut self, ctx: &str, now: u64) -> bool {
        let Some(c) = self.tab_mut(ctx) else { return false };
        c.settled = Some(now);
        let Some(p) = self.spaces.iter_mut().find(|p| p.tab(ctx).is_some()) else { return true };
        if p.active_tab().is_some_and(|c| c.id == ctx) {
            let i = p.tabs.iter().position(|c| c.id == ctx).unwrap_or(0);
            let n = p.tabs.len();
            if let Some(next) = (1..n).map(|k| &p.tabs[(i + k) % n]).find(|c| c.settled.is_none()) {
                p.active = Some(next.id.clone());
            }
        }
        true
    }

    pub fn unsettle(&mut self, ctx: &str) -> bool {
        self.tab_mut(ctx).is_some_and(|c| c.settled.take().is_some())
    }

    /// Zooms a pane, or unzooms it when it's the zoomed one. A tab with one
    /// pane doesn't zoom; a floating pane counts, and zooms over the tab.
    /// Zooming focuses the pane: a zoomed tab never hides the pane that has
    /// the keyboard. Returns whether the pane is now zoomed.
    pub fn toggle_zoom(&mut self, pane_id: &str) -> bool {
        let Some(c) = self.tab_of_mut(pane_id) else { return false };
        if c.zoomed.as_deref() == Some(pane_id) {
            c.zoomed = None;
            return false;
        }
        if !c.keeps_zoom(pane_id) {
            return false;
        }
        c.zoomed = Some(pane_id.to_owned());
        c.focus(pane_id);
        true
    }

    /// Focuses a pane anywhere: selects its space and tab.
    pub fn focus_pane(&mut self, pane_id: &str) -> bool {
        self.focus_pane_raising(pane_id, true)
    }

    /// `focus_pane`; `raise: false` leaves a floating pane where it is in z-order.
    pub fn focus_pane_raising(&mut self, pane_id: &str, raise: bool) -> bool {
        let Some(c) = self.tab_of_mut(pane_id) else { return false };
        if raise { c.focus(pane_id) } else { c.focus_in_place(pane_id) }
        let ctx = c.id.clone();
        self.select_tab(&ctx)
    }

    /// The address shown in a pane block.
    pub fn address_of(&self, pane_id: &str) -> Option<String> {
        self.tabs().find_map(|c| c.find(pane_id)).and_then(|n| n.terminal()).map(str::to_owned)
    }

    pub fn pane_of(&self, address: &str) -> Option<String> {
        self.tabs().flat_map(Tab::terminals).find(|n| n.terminal() == Some(address)).map(|n| n.id.clone())
    }

    /// Every terminal in every tab, in space → tab → pane order.
    pub fn all_addresses(&self) -> Vec<String> {
        self.tabs().flat_map(Tab::addresses).collect()
    }

    /// Applies a status word from core (Herdr's seen rules).
    pub fn set_word(&mut self, address: &str, word: Option<String>, app: Option<String>, looking: bool) -> bool {
        let a = self.agents.entry(address.to_owned()).or_insert_with(|| Agent { seen: true, ..Default::default() });
        a.app = app.or(a.app.take());
        if a.word == word {
            return false;
        }
        let was_busy = matches!(a.word.as_deref(), Some("working" | "blocked"));
        match word.as_deref() {
            Some("working" | "blocked") => a.seen = true,
            // A finish you didn't watch is "done" until you look at it.
            Some(_) if was_busy => a.seen = looking,
            _ => {}
        }
        a.word = word;
        self.seq += 1;
        a.seq = self.seq;
        a.since = now_ms();
        true
    }

    /// Herdr's attention rule for a change of 7501 word: needing you always
    /// alerts; finishing alerts only if the person wasn't looking.
    pub fn alert(prev: Option<&str>, new: Option<&str>, looking: bool) -> Option<Alert> {
        let blocked = |w: Option<&str>| matches!(w, Some("blocked" | "error"));
        let busy = |w: Option<&str>| matches!(w, Some("working" | "blocked" | "error"));
        if blocked(new) && !blocked(prev) {
            Some(if new == Some("error") { Alert::Error } else { Alert::Blocked })
        } else if busy(prev) && new.is_some() && !busy(new) && !looking {
            Some(Alert::Done)
        } else {
            None
        }
    }

    /// `alert` for one terminal: only ours ring. A sub-agent reports to its
    /// parent; a terminal in none of the spaces (another machine's, another
    /// app's) isn't the person's business here.
    pub fn alert_for(&self, addr: &str, sub_agent: bool, prev: Option<&str>, new: Option<&str>, looking: bool) -> Option<Alert> {
        if sub_agent || self.pane_of(addr).is_none() {
            return None;
        }
        Self::alert(prev, new, looking)
    }

    /// Marks what the person is looking at as seen.
    pub fn mark_seen(&mut self, addresses: &[String]) -> bool {
        let mut changed = false;
        for addr in addresses {
            if let Some(a) = self.agents.get_mut(addr)
                && !a.seen
            {
                a.seen = true;
                changed = true;
            }
        }
        changed
    }

    /// Core's turn and the shared seen turn for an agent; true when either changed.
    pub fn set_turn(&mut self, address: &str, turn: u64, seen_turn: Option<u64>) -> bool {
        let Some(a) = self.agents.get_mut(address) else { return false };
        let changed = (a.turn, a.seen_turn) != (turn, seen_turn);
        (a.turn, a.seen_turn) = (turn, seen_turn);
        changed
    }

    /// What the UI shows: working, blocked, done (finished, unseen), idle, or None (not an agent).
    pub fn status(&self, address: &str) -> Option<&'static str> {
        let a = self.agents.get(address)?;
        Some(match a.word.as_deref()? {
            "working" => "working",
            "blocked" | "error" => "blocked",
            _ if a.seen_turn.map_or(!a.seen, |s| a.turn > s) => "done",
            _ => "idle",
        })
    }

    /// When something in a tab last changed state, ms (None: nothing since the app started).
    pub fn changed_at(&self, c: &Tab) -> Option<u64> {
        c.addresses().iter().filter_map(|a| self.agents.get(a)).map(|a| a.since).filter(|t| *t > 0).max()
    }

    /// Since when an agent in a tab has been working, ms (the earliest, if several).
    pub fn working_since(&self, c: &Tab) -> Option<u64> {
        c.addresses()
            .iter()
            .filter_map(|a| self.agents.get(a))
            .filter(|a| a.word.as_deref() == Some("working") && a.since > 0)
            .map(|a| a.since)
            .min()
    }

    /// The most urgent status among some terminals.
    pub fn rollup<'a>(&self, addresses: impl IntoIterator<Item = &'a String>) -> Option<&'static str> {
        addresses.into_iter().filter_map(|a| self.status(a)).max_by_key(|s| priority(Some(s)))
    }


}

/// A tab's pane ids in reading order (`arrange::reading_order`).
fn pane_order(root: &Node) -> Vec<String> {
    crate::arrange::reading_order(root).iter().map(|n| n.id.clone()).collect()
}

pub fn pane(id: &str, address: &str) -> Node {
    Node::block(id, Content::Terminal { terminal: address.to_owned() })
}

/// A folder as a name: its last part, `~` for the home folder (`/` and `\` both).
pub fn folder_name(path: &str, home: &str) -> String {
    let full = path;
    let path = path.trim_end_matches(['/', '\\']);
    let home = home.trim_end_matches(['/', '\\']);
    let same = if cfg!(windows) { path.eq_ignore_ascii_case(home) } else { path == home };
    if full.is_empty() || same {
        return "~".into();
    }
    if path.is_empty() {
        return full[..1].to_owned();
    }
    path.rsplit(['/', '\\']).find(|s| !s.is_empty()).unwrap_or(path).to_owned()
}

/// Now, in ms since the Unix epoch.
pub fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}


#[derive(Clone, Debug, Default, PartialEq)]
pub struct FolderInfo {
    /// The checkout's top folder (a worktree's own), else the folder itself.
    pub top: String,
    pub branch: Option<String>,
    /// Commits ahead of and behind its upstream, and uncommitted changes, for
    /// `pane_header_info`.
    pub ahead: u64,
    pub behind: u64,
    pub dirty: bool,
}

/// A space as mods see it. `name` is what to call it; `named`: someone gave it
/// (else it's Herdr's automatic name, which a mod may show its own way).
/// `icon`: each tab's icon (`pane_icons::tab`) and the letter a letter icon
/// shows; `own_icon` the one chosen for it.
pub fn space_json(m: &Model, p: &Space, index: usize, branch: Option<&str>, home: &str, icon: &dyn Fn(&Tab) -> (Value, String)) -> Value {
    let active = p.active_tab().map(|c| c.id.clone());
    let tabs: Vec<Value> = p
        .tabs
        .iter()
        .enumerate()
        .map(|(i, c)| {
            let (icon, letter) = icon(c);
            json!({
                "id": c.id,
                "index": i + 1,
                "name": Model::tab_name(p, c),
                "named": !c.name.is_empty(),
                "active": Some(&c.id) == active.as_ref(),
                "status": m.rollup(&c.addresses()),
                "panes": c.panes().len(),
                "zoomed": c.zoomed.is_some(),
                "arrange": c.arrange.map(crate::arrange::Mode::name),
                "settled": c.settled.is_some(),
                "settled_at": c.settled,
                "changed_at": m.changed_at(c),
                "working_since": m.working_since(c),
                "icon": icon,
                "own_icon": m.icons.get(&c.id),
                "letter": letter,
            })
        })
        .collect();
    let all: Vec<String> = p.tabs.iter().flat_map(Tab::addresses).collect();
    json!({
        "id": p.id,
        "index": index + 1,
        "name": m.space_name(p, home),
        "named": !p.name.is_empty(),
        "folder": p.folder,
        "machine": p.machine,
        "branch": branch,
        "active": m.active.as_deref() == Some(&p.id),
        "status": m.rollup(&all),
        "tabs": tabs,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folders_name_as_in_herdr_on_every_system() {
        assert_eq!(folder_name("/home/can", "/home/can"), "~");
        assert_eq!(folder_name("/home/can/", "/home/can"), "~");
        assert_eq!(folder_name("/Users/can/Projects/herdr", "/Users/can"), "herdr");
        assert_eq!(folder_name("/", "/home/can"), "/");
        assert_eq!(folder_name("", "/home/can"), "~");
        assert_eq!(folder_name(r"C:\Users\can\src\api", r"C:\Users\can"), "api");
        assert_eq!(folder_name(r"\\?\C:\Users\can\src\api\", r"C:\Users\can"), "api");
        assert_eq!(folder_name("C:/Users/can/src/web", r"C:\Users\can"), "web");
    }

    #[test]
    fn unnamed_spaces_follow_their_first_terminal_and_tabs_count() {
        let mut m = Model::default();
        m.add_space("p1", "", "/home/me", Tab::new("c1", "", "x1", "t1"));
        m.add_tab("p1", Tab::new("c2", "review", "x2", "t2"));
        m.add_tab("p1", Tab::new("c3", "", "x3", "t3"));
        let p = m.space("p1").unwrap().clone();
        assert_eq!(m.space_name(&p, "/home/me"), "~");
        m.pane_folders.insert("x1".into(), "/src/notes".into());
        assert_eq!(m.space_name(&p, "/home/me"), "notes");
        m.folder_info.insert("t1".into(), FolderInfo { top: "/src/herdr".into(), branch: Some("main".into()), ..Default::default() });
        assert_eq!(m.space_name(&p, "/home/me"), "herdr");
        let names: Vec<String> = p.tabs.iter().map(|c| Model::tab_name(&p, c)).collect();
        assert_eq!(names.iter().map(String::as_str).collect::<Vec<_>>(), ["1", "review", "3"]);
        m.space_mut("p1").unwrap().name = "api".into();
        assert_eq!(m.space_name(m.space("p1").unwrap(), "/home/me"), "api");
    }

    #[test]
    fn tabs_move_to_a_place_or_one_step_and_stop_at_the_ends() {
        let mut m = Model::default();
        m.add_space("p1", "", "/home/me", Tab::new("c1", "", "x1", "t1"));
        m.add_tab("p1", Tab::new("c2", "", "x2", "t2"));
        m.add_tab("p1", Tab::new("c3", "", "x3", "t3"));
        let order = |m: &Model| m.space("p1").unwrap().tabs.iter().map(|c| c.id.clone()).collect::<Vec<_>>();
        assert!(m.move_tab("c1", 3));
        assert_eq!(order(&m), ["c2", "c3", "c1"]);
        assert!(m.move_tab("c1", 0));
        assert_eq!(order(&m), ["c1", "c2", "c3"]);
        assert!(m.move_tab("c1", 99));
        assert_eq!(order(&m), ["c2", "c3", "c1"]);
        // Only tabs: a pane or an unknown id moves nothing.
        assert!(!m.move_tab("x1", 1));
        assert!(!m.move_tab("nope", 1));

        assert_eq!(m.step_tab("c1", 1), Some(false));
        assert_eq!(m.step_tab("c1", -1), Some(true));
        assert_eq!(order(&m), ["c2", "c1", "c3"]);
        assert_eq!(m.step_tab("c2", -1), Some(false));
        assert_eq!(m.step_tab("c2", 1), Some(true));
        assert_eq!(order(&m), ["c1", "c2", "c3"]);
        assert_eq!(m.step_tab("x1", 1), None);
        assert_eq!(m.step_tab("nope", -1), None);
    }

    #[test]
    fn a_tab_moves_whole_to_another_space_and_is_shown_there() {
        let mut m = Model::default();
        m.add_space("p1", "", "/a", Tab::new("c1", "", "x1", "t1"));
        m.add_tab("p1", Tab::new("c2", "work", "x2", "t2"));
        m.add_tab("p1", Tab::new("c3", "", "x3", "t3"));
        m.add_space("p2", "", "/b", Tab::new("d1", "", "y1", "u1"));
        m.add_tab("p2", Tab::new("d2", "", "y2", "u2"));
        m.split("x2", Axis::Row, "x2b", "t2b");
        let c = m.tab_mut("c2").unwrap();
        c.floating.push(FloatPane { pane: pane("f2", "tf2"), rect: [0.1, 0.1, 0.5, 0.5], dock: None });
        c.focused = Some("x2b".into());
        c.before = vec!["x2".into()];
        c.zoomed = Some("x2b".into());
        c.settled = Some(5);
        c.arrange = Some(crate::arrange::Mode::Rows);
        c.rest.insert("newer".into(), json!(1));
        let before = m.tab("c2").unwrap().clone();
        m.select_tab("c2");
        m.select_tab("d1");

        assert_eq!(m.move_tab_to_space("c2", "p2", Some(2)), Ok(false));
        let order = |m: &Model, s: &str| m.space(s).map(|p| p.tabs.iter().map(|c| c.id.clone()).collect::<Vec<_>>());
        assert_eq!(order(&m, "p1").unwrap(), ["c1", "c3"]);
        assert_eq!(order(&m, "p2").unwrap(), ["d1", "c2", "d2"]);
        let moved = m.tab("c2").unwrap();
        assert_eq!((&moved.root, &moved.floating, &moved.name), (&before.root, &before.floating, &before.name));
        assert_eq!((&moved.focused, &moved.before, &moved.zoomed, &moved.arrange, &moved.rest), (&before.focused, &before.before, &before.zoomed, &before.arrange, &before.rest));
        assert_eq!(moved.settled, None, "shown, so back in the lists");
        assert_eq!(m.space("p2").unwrap().tabs.iter().flat_map(Tab::addresses).collect::<Vec<_>>(), ["u1", "t2", "t2b", "tf2", "u2"]);
        // Shown where it went; the space it left shows the tab that slid into its place.
        assert_eq!((m.active.as_deref(), m.active_tab().map(|c| c.id.as_str())), (Some("p2"), Some("c2")));
        assert_eq!(m.space("p1").unwrap().active.as_deref(), Some("c3"));
        assert_eq!(m.focused_pane().as_deref(), Some("x2b"));

        // No index, or one past the end: last. 1: first.
        assert_eq!(m.move_tab_to_space("c2", "p1", None), Ok(false));
        assert_eq!(order(&m, "p1").unwrap(), ["c1", "c3", "c2"]);
        assert_eq!(m.space("p2").unwrap().active.as_deref(), Some("d2"), "the last tab moved: the new last one");
        assert_eq!(m.move_tab_to_space("c2", "p2", Some(99)), Ok(false));
        assert_eq!(order(&m, "p2").unwrap(), ["d1", "d2", "c2"]);
        assert_eq!(m.move_tab_to_space("c3", "p2", Some(1)), Ok(false));
        assert_eq!(order(&m, "p2").unwrap(), ["c3", "d1", "d2", "c2"]);
        // A tab not shown in its space leaves that space's choice alone.
        m.select_tab("c1");
        m.move_tab_to_space("d1", "p1", Some(0)).unwrap();
        assert_eq!(order(&m, "p1").unwrap(), ["d1", "c1"]);
        assert_eq!(m.space("p2").unwrap().active.as_deref(), Some("c3"), "c3 was p2's shown tab and stays so");

        // Errors, and nothing moves.
        let snapshot = |m: &Model| m.spaces.iter().map(|p| (p.id.clone(), order(m, &p.id).unwrap())).collect::<Vec<_>>();
        let was = snapshot(&m);
        assert_eq!(m.move_tab_to_space("x1", "p2", None), Err("no tab \"x1\"".into()), "a pane id is not a tab");
        assert_eq!(m.move_tab_to_space("nope", "p2", None), Err("no tab \"nope\"".into()));
        assert_eq!(m.move_tab_to_space("c1", "nope", None), Err("no space \"nope\"".into()));
        assert_eq!(m.move_tab_to_space("c1", "c3", None), Err("no space \"c3\"".into()), "a tab id is not a space");
        assert_eq!(m.move_tab_to_space("c1", "p1", None), Err("tab \"c1\" is already in space \"p1\"".into()));
        m.add_space("mac/p3", "", "/c", Tab::new("mac/e1", "", "mac/z1", "mac/v1"));
        m.space_mut("mac/p3").unwrap().machine = Some("mac".into());
        let was = [was, vec![("mac/p3".into(), vec!["mac/e1".into()])]].concat();
        assert!(m.move_tab_to_space("c1", "mac/p3", None).unwrap_err().contains("another machine"));
        assert!(m.move_tab_to_space("mac/e1", "p1", None).unwrap_err().contains("another machine"));
        assert_eq!(snapshot(&m), was);
    }

    #[test]
    fn moving_a_spaces_last_tab_closes_the_space_and_ends_nothing() {
        let mut m = Model::default();
        m.add_space("p1", "kept", "/a", Tab::new("c1", "", "x1", "t1"));
        m.add_space("p2", "", "/b", Tab::new("d1", "", "y1", "u1"));
        m.add_space("p3", "", "/c", Tab::new("e1", "", "z1", "v1"));
        m.select_tab("c1");
        assert_eq!(m.move_tab_to_space("c1", "p3", None), Ok(true));
        assert_eq!(m.spaces.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(), ["p2", "p3"]);
        assert_eq!(m.all_addresses(), ["u1", "v1", "t1"], "every terminal still has its pane");
        assert_eq!((m.active.as_deref(), m.active_tab().map(|c| c.id.as_str())), (Some("p3"), Some("c1")));
        assert_eq!(m.recent.first().map(|r| r.name.as_str()), Some("kept"), "remembered, as a closed space is");
    }

    #[test]
    fn alerts_follow_herdr() {
        let alert = Model::alert;
        assert_eq!(alert(Some("working"), Some("blocked"), true), Some(Alert::Blocked));
        assert_eq!(alert(Some("blocked"), Some("error"), false), None);
        assert_eq!(alert(Some("working"), Some("error"), false), Some(Alert::Error));
        assert_eq!(alert(Some("error"), Some("blocked"), false), None);
        assert_eq!(alert(Some("working"), Some("idle"), false), Some(Alert::Done));
        assert_eq!(alert(Some("blocked"), Some("done"), false), Some(Alert::Done));
        assert_eq!(alert(Some("working"), Some("idle"), true), None);
        assert_eq!(alert(None, Some("idle"), false), None);
        assert_eq!(alert(Some("working"), None, false), None);
    }

    #[test]
    fn only_our_own_agents_alert() {
        let m = model_with_one();
        // In a space: it rings.
        assert_eq!(m.alert_for("t1", false, Some("working"), Some("done"), false), Some(Alert::Done));
        // Another machine's, or another app's, in none of the spaces: quiet.
        assert_eq!(m.alert_for("vps/t7", false, Some("working"), Some("done"), false), None);
        assert_eq!(m.alert_for("t9", false, Some("working"), Some("blocked"), false), None);
        // A sub-agent reports to its parent, not to the person.
        assert_eq!(m.alert_for("t1", true, Some("working"), Some("blocked"), false), None);
    }

    #[test]
    fn tab_move_refuses_panes_and_containers_and_leaves_the_tabs_alone() {
        let mut m = Model::default();
        m.add_space("s1", "api", "/src", Tab::new("c1", "", "x1", "t1"));
        m.split("x1", crate::layout::Axis::Column, "x2", "t2");
        m.add_tab("s1", Tab::new("c2", "", "x3", "t3"));
        // The column split wraps x1 and x2 in a container of their own, inside the tab's root.
        let inner = &m.tab("c1").unwrap().root.children()[0];
        assert!(!inner.is_pane() && inner.id != "c1");
        let container = inner.id.clone();
        let tabs = |m: &Model| m.space("s1").unwrap().tabs.iter().map(|c| c.id.clone()).collect::<Vec<_>>();
        for id in ["x1", "x3", container.as_str(), "s1", "nope"] {
            assert!(!m.move_tab(id, 2), "{id}");
            assert_eq!(tabs(&m), ["c1", "c2"], "{id}");
        }
        assert!(m.move_tab("c2", 1));
        assert_eq!(tabs(&m), ["c2", "c1"]);
        assert!(m.move_tab("c2", 9));
        assert_eq!(tabs(&m), ["c1", "c2"]);
    }

    #[test]
    fn shift_tab_steps_over_the_shown_tabs_and_wraps() {
        let mut m = Model::default();
        m.add_space("s1", "api", "/src", Tab::new("c1", "", "x1", "t1"));
        for (c, x) in [("c2", "x2"), ("c3", "x3"), ("c4", "x4")] {
            m.add_tab("s1", Tab::new(c, "", x, "t"));
        }
        let tabs = |m: &Model| m.space("s1").unwrap().tabs.iter().map(|c| c.id.clone()).collect::<Vec<_>>();
        assert!(m.shift_tab("c2", 1));
        assert_eq!(tabs(&m), ["c1", "c3", "c2", "c4"]);
        assert!(m.shift_tab("c2", -1));
        assert_eq!(tabs(&m), ["c1", "c2", "c3", "c4"]);
        // Past either end: to the other end.
        assert!(m.shift_tab("c4", 1));
        assert_eq!(tabs(&m), ["c4", "c1", "c2", "c3"]);
        assert!(m.shift_tab("c4", -1));
        assert_eq!(tabs(&m), ["c1", "c2", "c3", "c4"]);
        // A settled tab isn't shown, so a step goes past it.
        m.space_mut("s1").unwrap().tabs[2].settled = Some(1);
        assert!(m.shift_tab("c2", 1));
        assert_eq!(tabs(&m), ["c1", "c3", "c4", "c2"]);
        assert!(m.shift_tab("c2", 0));
        assert_eq!(tabs(&m), ["c1", "c3", "c4", "c2"]);
        // Past the end with the settled one before it: to the front.
        assert!(m.shift_tab("c2", 1));
        assert_eq!(tabs(&m), ["c2", "c1", "c3", "c4"]);
        // The settled tab itself moves among the shown ones.
        assert!(m.shift_tab("c3", -1));
        assert_eq!(tabs(&m), ["c2", "c3", "c1", "c4"]);
        // More places than tabs wraps round; i64's ends don't overflow.
        assert!(m.shift_tab("c4", 7));
        assert_eq!(tabs(&m), ["c4", "c2", "c3", "c1"]);
        assert!(m.shift_tab("c4", i64::MAX));
        assert!(m.shift_tab("c4", i64::MIN));
        assert!(!m.shift_tab("x1", 1));
        assert!(!m.shift_tab("nope", 1));
    }

    fn model_with_one() -> Model {
        let mut m = Model::default();
        m.add_space("p1", "api", "/src/api", Tab::new("c1", "fix login", "x1", "t1"));
        m
    }

    #[test]
    fn unshown_spaces_and_unselected_tabs_keep_what_is_shown() {
        let mut m = Model::default();
        m.add_space_unshown("p1", "", "/a", Tab::new("c1", "", "x1", "t1"));
        assert_eq!(m.active.as_deref(), Some("p1"), "with nothing shown, the new space is");
        m.add_space_unshown("p2", "", "/b", Tab::new("c2", "", "x2", "t2"));
        assert_eq!(m.active.as_deref(), Some("p1"));
        assert_eq!(m.space("p2").unwrap().active.as_deref(), Some("c2"), "shown later, it opens on its tab");
        assert!(m.add_tab_unselected("p1", Tab::new("c3", "", "x3", "t3")));
        assert!(m.add_tab_unselected("p2", Tab::new("c4", "", "x4", "t4")));
        assert_eq!(m.active_tab().map(|c| c.id.as_str()), Some("c1"));
        assert_eq!(m.space("p2").unwrap().active.as_deref(), Some("c2"));
        assert!(m.add_tab_unselected("p1", Tab::new("c5", "", "x5", "t5")));
        let order: Vec<&str> = m.space("p1").unwrap().tabs.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(order, ["c1", "c3", "c5"], "at the end, in the order they came");
        assert_eq!(m.active_tab().map(|c| c.id.as_str()), Some("c1"));

        let mut stale = Model { active: Some("gone".into()), ..Model::default() };
        stale.add_space_unshown("p9", "", "/c", Tab::new("c9", "", "x9", "t9"));
        assert_eq!(stale.active.as_deref(), Some("p9"), "a stale id shows nothing, so the new space is shown");
    }

    #[test]
    fn settling_the_shown_tab_hands_over_and_showing_it_brings_it_back() {
        let mut m = model_with_one();
        m.add_tab("p1", Tab::new("c2", "docs", "x2", "t2"));
        m.select_tab("c1");
        assert!(m.settle("c1", 5));
        assert_eq!(m.active_tab().map(|c| c.id.as_str()), Some("c2"));
        assert_eq!(m.tab("c1").unwrap().settled, Some(5));
        // The last unsettled one stays shown, settled.
        assert!(m.settle("c2", 6));
        assert_eq!(m.active_tab().map(|c| c.id.as_str()), Some("c2"));
        m.select_tab("c1");
        assert_eq!(m.tab("c1").unwrap().settled, None);
    }

    #[test]
    fn closing_the_last_pane_closes_tab_then_space_and_remembers_it() {
        let mut m = model_with_one();
        m.add_tab("p1", Tab::new("c2", "docs", "x2", "t2"));
        m.add_space("p2", "web", "/src/web", Tab::new("c3", "deploy", "x3", "t3"));
        assert_eq!(m.active.as_deref(), Some("p2"));
        assert_eq!(m.remove_pane("x3"), (true, true));
        assert_eq!(m.active.as_deref(), Some("p1"));
        assert_eq!(m.recent, [Recent { name: "web".into(), folder: "/src/web".into() }]);
        // A tab closes with its last pane; the space stays while it has another.
        assert_eq!(m.remove_pane("x2"), (true, false));
        assert_eq!(m.active_tab().map(|c| c.id.as_str()), Some("c1"));
        // Opening it again takes it off the recent list.
        m.add_space("p4", "web", "/src/web", Tab::new("c4", "x", "x4", "t4"));
        assert!(m.recent.is_empty());
    }

    #[test]
    fn a_mod_is_a_pane_beside_terminals() {
        let mut m = model_with_one();
        let viewer = Node::block("x2", Content::Mod { name: "markdown".into(), props: json!({ "file": "README.md" }) });
        assert!(m.split_with("x1", Axis::Row, viewer));
        let c = m.tab("c1").unwrap();
        assert_eq!(c.root.panes().len(), 2);
        assert_eq!(c.focused.as_deref(), Some("x2"));
        // It has no terminal: nothing to restart or kill, and the tab survives
        // its terminal pane closing.
        assert_eq!(m.address_of("x2"), None);
        assert_eq!(m.remove_pane("x1"), (false, false));
        assert_eq!(m.tab("c1").unwrap().root.panes().len(), 1);
    }

    #[test]
    fn pane_moves_preserve_terminals_and_focus_for_swap_and_every_edge() {
        use crate::layout::Edge;
        for edge in [None, Some(Edge::Left), Some(Edge::Right), Some(Edge::Top), Some(Edge::Bottom)] {
            let mut m = model_with_one();
            m.split("x1", Axis::Row, "x2", "t2");
            m.split("x2", Axis::Column, "x3", "t3");
            assert!(m.move_pane("x1", "x3", edge));
            assert_eq!(m.focused_pane().as_deref(), Some("x1"));
            for (pane, address) in [("x1", "t1"), ("x2", "t2"), ("x3", "t3")] {
                assert_eq!(m.address_of(pane).as_deref(), Some(address));
            }
            let root = &m.active_tab().unwrap().root;
            assert_eq!(root.panes().len(), 3);
            if let Some(edge) = edge {
                let parent = root.parent_of("x1").unwrap();
                let expected_axis = if matches!(edge, Edge::Left | Edge::Right) { Axis::Row } else { Axis::Column };
                assert_eq!(parent.axis(), Some(expected_axis));
                let ids: Vec<_> = parent.children().iter().map(|n| n.id.as_str()).collect();
                let source = ids.iter().position(|id| *id == "x1").unwrap();
                let target = ids.iter().position(|id| *id == "x3").unwrap();
                assert_eq!(source < target, matches!(edge, Edge::Left | Edge::Top));
                assert_eq!(source.abs_diff(target), 1);
            }
        }
    }

    #[test]
    fn cross_axis_pane_moves_split_equally_not_with_the_old_slot_size() {
        use crate::layout::{Edge, Size};
        for old_size in [Some(Size::Weight { weight: 0.5 }), Some(Size::Px { px: 200. })] {
            let mut m = model_with_one();
            m.split("x1", Axis::Row, "x2", "t2");
            m.tab_of_mut("x2").unwrap().root.find_mut("x2").unwrap().size = old_size;
            assert!(m.move_pane("x2", "x1", Some(Edge::Bottom)));
            let parent = m.active_tab().unwrap().root.parent_of("x2").unwrap();
            assert_eq!(parent.children()[0].size, None);
            assert_eq!(parent.children()[1].size, None);
        }
    }

    #[test]
    fn invalid_pane_moves_leave_the_model_alone() {
        let mut m = model_with_one();
        m.add_tab("p1", Tab::new("c2", "docs", "x2", "t2"));
        let before = format!("{:?}", m.spaces);
        for (source, target) in [("x1", "x1"), ("x1", "missing"), ("missing", "x1"), ("x1", "x2"), ("c1", "x1")] {
            assert!(!m.move_pane(source, target, None));
            assert_eq!(format!("{:?}", m.spaces), before);
        }
    }

    #[test]
    fn arranging_a_tab_keeps_terminals_and_focus_and_persists_like_a_split() {
        use crate::arrange::Mode;
        let mut m = model_with_one();
        m.split("x1", Axis::Row, "x2", "t2");
        m.split("x2", Axis::Column, "x3", "t3");
        m.split("x3", Axis::Row, "x4", "t4");
        m.focus_pane("x2");
        m.tab_mut("c1").unwrap().zoomed = Some("x2".into());
        let shared = crate::mirror::Document::capture(&m, None);
        assert!(m.arrange_tab("c1", Mode::Master).is_ok());
        let tab = m.tab("c1").unwrap();
        assert_eq!((tab.zoomed.as_deref(), tab.arrange, tab.root.id.as_str()), (None, Some(Mode::Master), "c1"));
        assert_eq!(tab.root.children()[0].id, "x2", "the focused pane is master");
        assert_eq!(m.focused_pane().as_deref(), Some("x2"));
        for (pane, address) in [("x1", "t1"), ("x2", "t2"), ("x3", "t3"), ("x4", "t4")] {
            assert_eq!(m.address_of(pane).as_deref(), Some(address));
        }
        // The new tree is the shared document's, as a manual split's is.
        assert_ne!(crate::mirror::Document::capture(&m, None), shared);
        assert!(m.arrange_tab("nope", Mode::Rows).is_err());
    }

    /// The tab's tree as a compact string: R[..] row, C[..] column, pane ids.
    fn shape(n: &Node) -> String {
        match n.axis() {
            Some(axis) => {
                let inner: Vec<String> = n.children().iter().map(shape).collect();
                format!("{}[{}]", if axis == Axis::Row { "R" } else { "C" }, inner.join(" "))
            }
            None => n.id.clone(),
        }
    }

    #[test]
    fn bsp_splits_the_pane_asked_in_the_direction_asked_and_keeps_its_tree() {
        use crate::arrange::Mode;
        use crate::layout::Size;
        let mut m = model_with_one();
        let tab = |m: &Model| shape(&m.tab("c1").unwrap().root);
        m.arrange_tab("c1", Mode::Bsp).unwrap();
        m.split("x1", Axis::Row, "x2", "t2");
        m.split("x2", Axis::Row, "x3", "t3");
        assert_eq!(tab(&m), "R[x1 R[x2 x3]]", "right twice: x2 and x3 share x2's half as a pair");
        // Down from x1: x1 itself splits, the rest stays where it was.
        m.focus_pane("x1");
        assert!(m.split("x1", Axis::Column, "x4", "t4"));
        assert_eq!(tab(&m), "R[C[x1 x4] R[x2 x3]]");
        assert_eq!(m.focused_pane().as_deref(), Some("x4"), "focus goes to the new pane");
        assert_eq!(m.address_of("x4").as_deref(), Some("t4"));
        // A dragged size outlives later splits and closes.
        m.tab_mut("c1").unwrap().root.children_mut().unwrap()[0].size = Some(Size::Weight { weight: 3.0 });
        m.split("x3", Axis::Column, "x5", "t5");
        assert_eq!(tab(&m), "R[C[x1 x4] R[x2 C[x3 x5]]]");
        m.focus_pane("x2");
        assert!(m.remove_pane("x4") == (false, false));
        assert_eq!(tab(&m), "R[x1 R[x2 C[x3 x5]]]", "x4's space goes back to x1");
        assert_eq!(m.focused_pane().as_deref(), Some("x2"));
        // x2's goes to the pair it was split with, not to x1 before it.
        m.remove_pane("x2");
        assert_eq!(tab(&m), "R[x1 C[x3 x5]]");
        let sizes: Vec<_> = m.tab("c1").unwrap().root.children().iter().map(|n| n.size).collect();
        assert_eq!(sizes, [Some(Size::Weight { weight: 3.0 }), Some(Size::Weight { weight: 0.5 })], "x1 keeps 3, the pair's slot keeps its half");
        assert_eq!(m.tab("c1").unwrap().arrange, Some(Mode::Bsp), "the mode stays");
        // With no direction asked (an adopted terminal), panes dwindle.
        assert_eq!(m.auto_axis("x5"), Axis::Row, "x5's parent stacks, so beside it");
        assert_eq!(m.auto_axis("x1"), Axis::Column, "x1's parent is side by side, so below it");
        m.split("x5", m.auto_axis("x5"), "x6", "t6");
        m.split("x6", m.auto_axis("x6"), "x7", "t7");
        assert_eq!(tab(&m), "R[x1 C[x3 R[x5 C[x6 x7]]]]");
        // A pane dragged to an edge pairs up with the pane it lands beside.
        assert!(m.move_pane("x6", "x5", Some(crate::layout::Edge::Right)));
        assert_eq!(tab(&m), "R[x1 C[x3 R[R[x5 x6] x7]]]");
        m.tab_mut("c1").unwrap().arrange = None;
        assert_eq!(m.auto_axis("x1"), Axis::Row, "without bsp, side by side");
    }

    #[test]
    fn a_tab_with_a_mode_arranges_again_when_a_pane_comes_or_goes() {
        use crate::arrange::Mode;
        use crate::layout::Size;
        let mut m = model_with_one();
        let tab = |m: &Model| shape(&m.tab("c1").unwrap().root);
        m.arrange_tab("c1", Mode::Columns).unwrap();
        m.split("x1", Axis::Row, "x2", "t2");
        m.focus_pane("x1");
        assert!(m.split("x1", Axis::Column, "x3", "t3"));
        assert_eq!(tab(&m), "R[x1 x3 x2]", "columns whatever the direction, the new pane after x1");
        assert_eq!(m.focused_pane().as_deref(), Some("x3"), "focus goes to the new pane");
        // A drag's sizes stay until the next pane comes or goes, which evens them.
        m.tab_mut("c1").unwrap().root.children_mut().unwrap()[0].size = Some(Size::Weight { weight: 3.0 });
        m.focus_pane("x2");
        assert!(m.remove_pane("x3") == (false, false));
        assert_eq!(tab(&m), "R[x1 x2]", "closing arranges again");
        assert!(m.tab("c1").unwrap().root.walk().iter().all(|n| n.size.is_none()));
        assert_eq!(m.focused_pane().as_deref(), Some("x2"));
        assert_eq!(m.tab("c1").unwrap().arrange, Some(Mode::Columns));
        // A swap keeps the mode; the next split goes on in the swapped order.
        m.tab_mut("c1").unwrap().root.swap("x1", "x2");
        m.split("x2", Axis::Column, "x5", "t5");
        assert_eq!(tab(&m), "R[x2 x5 x1]");
        // Without a mode, splits and closes are plain again.
        m.tab_mut("c1").unwrap().arrange = None;
        m.split("x1", Axis::Column, "x6", "t6");
        assert_eq!(tab(&m), "R[x2 x5 C[x1 x6]]");
        m.remove_pane("x5");
        assert_eq!(tab(&m), "R[x2 C[x1 x6]]");
    }

    #[test]
    fn master_mode_keeps_its_master_and_tiled_fills_the_grid_as_panes_come() {
        use crate::arrange::Mode;
        let mut m = model_with_one();
        let tab = |m: &Model| shape(&m.tab("c1").unwrap().root);
        m.arrange_tab("c1", Mode::Master).unwrap();
        m.split("x1", Axis::Row, "x2", "t2");
        m.split("x2", Axis::Row, "x3", "t3");
        assert_eq!(tab(&m), "R[x1 C[x2 x3]]", "the focused new pane doesn't take over as master");
        m.split("x1", Axis::Row, "x4", "t4");
        assert_eq!(tab(&m), "R[x1 C[x4 x2 x3]]", "split from the master: first in the stack");
        m.remove_pane("x1");
        assert_eq!(tab(&m), "R[x4 C[x2 x3]]", "the next in reading order becomes master");
        m.arrange_tab("c1", Mode::Tiled).unwrap();
        m.split("x3", Axis::Row, "x5", "t5");
        assert_eq!(tab(&m), "R[C[R[x4 x2] R[x3 x5]]]");
        m.split("x4", Axis::Column, "x6", "t6");
        assert_eq!(tab(&m), "R[C[R[x4 x6 x2] R[x3 x5]]]");
        // A tab holding a block that isn't a pane is left as the split made it.
        let stray = Node::new("x", crate::layout::Kind::Stack { children: vec![], active: None, header: None });
        m.tab_mut("c1").unwrap().root.children_mut().unwrap().push(stray);
        m.split("x5", Axis::Row, "x7", "t7");
        assert!(m.tab("c1").unwrap().root.find("x7").is_some());
        assert_eq!(m.tab("c1").unwrap().root.children().len(), 2);
    }

    #[test]
    fn new_tabs_start_in_the_default_mode() {
        use crate::arrange::Mode;
        let mut m = model_with_one();
        assert_eq!(m.tab("c1").unwrap().arrange, None);
        m.default_arrange = Some(Mode::Columns);
        m.add_tab("p1", Tab::new("c2", "b", "x2", "t2"));
        m.add_space("p2", "web", "/w", Tab::new("c3", "c", "x3", "t3"));
        assert_eq!(m.tab("c2").unwrap().arrange, Some(Mode::Columns));
        assert_eq!(m.tab("c3").unwrap().arrange, Some(Mode::Columns));
        m.split("x2", Axis::Column, "x4", "t4");
        assert_eq!(shape(&m.tab("c2").unwrap().root), "R[x2 x4]");
        assert_eq!(m.tab("c1").unwrap().arrange, None, "tabs already there keep theirs");
    }

    #[test]
    fn new_tabs_go_after_the_selected_one() {
        let mut m = model_with_one();
        m.add_tab("p1", Tab::new("c2", "b", "x2", "t2"));
        m.select_tab("c1");
        m.add_tab("p1", Tab::new("c3", "c", "x3", "t3"));
        let order: Vec<&str> = m.spaces[0].tabs.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(order, ["c1", "c3", "c2"]);
        assert_eq!(m.active_tab().map(|c| c.id.as_str()), Some("c3"));
    }

    fn three_panes_and_another_tab() -> Model {
        let mut m = model_with_one();
        m.split("x1", Axis::Row, "x2", "t2");
        m.split("x2", Axis::Row, "x3", "t3");
        m.add_tab("p1", Tab::new("c2", "docs", "x4", "t4"));
        m.select_tab("c1");
        m.focus_pane("x1");
        m
    }

    fn pane_order(m: &Model, tab: &str) -> Vec<String> {
        m.tab(tab).unwrap().root.panes().iter().map(|n| n.id.clone()).collect()
    }

    #[test]
    fn swapping_panes_by_id_trades_places_and_keeps_focus_on_the_same_id() {
        let mut m = three_panes_and_another_tab();
        assert_eq!(m.swap_panes("x1", "x3"), Ok(()));
        assert_eq!(pane_order(&m, "c1"), ["x3", "x2", "x1"]);
        assert_eq!(m.focused_pane().as_deref(), Some("x1"));
        assert_eq!(m.address_of("x1").as_deref(), Some("t1"));
        assert_eq!(m.swap_panes("x2", "x3"), Ok(()));
        assert_eq!(pane_order(&m, "c1"), ["x2", "x3", "x1"]);
        assert_eq!(m.focused_pane().as_deref(), Some("x1"));
    }

    #[test]
    fn swapping_panes_by_id_refuses_each_bad_pair_without_changes() {
        let mut m = three_panes_and_another_tab();
        let cases = [
            ("nope", "x2", "no pane \"nope\""),
            ("x1", "nope", "no target pane \"nope\""),
            ("x1", "x1", "pane.swap target is the pane itself"),
            ("x1", "x4", "pane.swap target \"x4\" is in another tab"),
        ];
        for (pane, target, error) in cases {
            assert_eq!(m.swap_panes(pane, target), Err(error.to_owned()), "{pane} {target}");
            assert_eq!(pane_order(&m, "c1"), ["x1", "x2", "x3"], "{pane} {target}");
            assert_eq!(pane_order(&m, "c2"), ["x4"], "{pane} {target}");
            assert_eq!(m.focused_pane().as_deref(), Some("x1"), "{pane} {target}");
        }
    }

    #[test]
    fn swapping_refuses_a_container_as_pane_or_target() {
        let mut m = three_panes_and_another_tab();
        let container = m.tab("c1").unwrap().root.id.clone();
        assert_eq!(m.swap_panes(&container, "x1"), Err(format!("no pane {container:?}")));
        assert_eq!(m.swap_panes("x1", &container), Err(format!("no target pane {container:?}")));
        assert_eq!(pane_order(&m, "c1"), ["x1", "x2", "x3"]);
    }

    #[test]
    fn splits_focus_the_new_pane_and_closing_it_moves_focus() {
        let mut m = model_with_one();
        assert!(m.split("x1", Axis::Row, "x9", "t9"));
        assert_eq!(m.focused_pane().as_deref(), Some("x9"));
        assert_eq!(m.remove_pane("x9"), (false, false));
        assert_eq!(m.focused_pane().as_deref(), Some("x1"));
        // The arrangement keeps the tab's id with one pane left.
        assert_eq!(m.active_tab().unwrap().root.id, "c1");
    }

    #[test]
    fn closing_the_focused_pane_goes_back_to_the_one_before() {
        let mut m = model_with_one();
        m.split("x1", Axis::Row, "x2", "t2");
        m.split("x2", Axis::Row, "x3", "t3");
        // From x2 to x3; closing x3 lands on x2, not on the first pane.
        m.remove_pane("x3");
        assert_eq!(m.focused_pane().as_deref(), Some("x2"));
        // Clicked around: x1, then x2; close x2 and it's x1.
        m.split("x2", Axis::Row, "x4", "t4");
        m.focus_pane("x1");
        m.focus_pane("x4");
        m.remove_pane("x4");
        assert_eq!(m.focused_pane().as_deref(), Some("x1"));
        // The one before is gone too: the next one back that's still there.
        m.split("x2", Axis::Row, "x5", "t5");
        m.focus_pane("x2");
        m.remove_pane("x5");
        m.remove_pane("x2");
        assert_eq!(m.focused_pane().as_deref(), Some("x1"));
    }

    #[test]
    fn finishes_you_did_not_watch_are_done_until_seen() {
        let mut m = model_with_one();
        m.set_word("t1", Some("working".into()), Some("claude".into()), false);
        assert_eq!(m.status("t1"), Some("working"));
        m.set_word("t1", Some("idle".into()), None, false);
        assert_eq!(m.status("t1"), Some("done"));
        assert_eq!(m.rollup(&m.all_addresses()), Some("done"));
        m.mark_seen(&["t1".into()]);
        assert_eq!(m.status("t1"), Some("idle"));
        // Watching it finish: straight to idle.
        m.set_word("t1", Some("working".into()), None, true);
        m.set_word("t1", Some("done".into()), None, true);
        assert_eq!(m.status("t1"), Some("idle"));
        m.set_word("t1", Some("blocked".into()), None, true);
        assert_eq!(m.rollup(&m.all_addresses()), Some("blocked"));
    }

    #[test]
    fn a_shared_seen_turn_decides_over_this_screen() {
        let mut m = model_with_one();
        m.set_word("t1", Some("working".into()), None, true);
        m.set_word("t1", Some("idle".into()), None, true);
        assert_eq!(m.status("t1"), Some("idle"));
        // Another client hasn't seen turn 3 (marked unread): done, though we watched.
        assert!(m.set_turn("t1", 3, Some(2)));
        assert_eq!(m.status("t1"), Some("done"));
        assert!(!m.set_turn("t1", 3, Some(2)));
        // Seen elsewhere: idle, though we didn't watch.
        m.set_word("t1", Some("working".into()), None, false);
        m.set_word("t1", Some("idle".into()), None, false);
        m.set_turn("t1", 4, Some(4));
        assert_eq!(m.status("t1"), Some("idle"));
        // Needing you or working beats seen.
        m.set_word("t1", Some("blocked".into()), None, false);
        assert_eq!(m.status("t1"), Some("blocked"));
        // No label: this screen's own rule.
        m.set_word("t1", Some("idle".into()), None, false);
        m.set_turn("t1", 5, None);
        assert_eq!(m.status("t1"), Some("done"));
    }

    #[test]
    fn focusing_another_pane_in_a_zoomed_tab_moves_the_zoom() {
        let mut m = model_with_one();
        assert!(m.split("x1", Axis::Row, "x2", "t2"));
        m.tab_mut("c1").unwrap().zoomed = Some("x2".into());
        assert!(m.focus_pane("x1"));
        assert_eq!(m.tab("c1").unwrap().zoomed.as_deref(), Some("x1"));
        // A tab nobody zoomed stays unzoomed when focus moves.
        m.tab_mut("c1").unwrap().zoomed = None;
        assert!(m.focus_pane("x2"));
        assert_eq!(m.tab("c1").unwrap().zoomed, None);
    }

    #[test]
    fn zooming_a_pane_focuses_it() {
        let mut m = model_with_one();
        // A tab with one pane doesn't zoom.
        assert!(!m.toggle_zoom("x1"));
        assert!(m.split("x1", Axis::Row, "x2", "t2"));
        assert!(m.focus_pane("x2"));
        // Zooming the other pane (its header's button) shows it and gives it the keyboard.
        assert!(m.toggle_zoom("x1"));
        assert_eq!(m.tab("c1").unwrap().zoomed.as_deref(), Some("x1"));
        assert_eq!(m.focused_pane().as_deref(), Some("x1"));
        assert_eq!(m.tab("c1").unwrap().before, ["x2"]);
        // Unzooming leaves focus where it is.
        assert!(!m.toggle_zoom("x1"));
        assert_eq!(m.tab("c1").unwrap().zoomed, None);
        assert_eq!(m.focused_pane().as_deref(), Some("x1"));
    }

    #[test]
    fn a_tab_left_with_one_pane_is_not_zoomed() {
        let mut m = model_with_one();
        m.split("x1", Axis::Row, "x2", "t2");
        m.split("x2", Axis::Row, "x3", "t3");
        // A hidden pane closes (its program exits): two are left, x1 stays zoomed.
        assert!(m.toggle_zoom("x1"));
        m.remove_pane("x3");
        assert_eq!(m.tab("c1").unwrap().zoomed.as_deref(), Some("x1"));
        // The last hidden pane closes: x1 is the tab's only pane, with nothing to unzoom to.
        m.remove_pane("x2");
        assert_eq!(m.tab("c1").unwrap().zoomed, None);
    }

    #[test]
    fn a_zoomed_float_stays_zoomed_while_its_tab_has_another_pane() {
        let mut m = model_with_one();
        m.split("x1", Axis::Row, "x2", "t2");
        m.split("x2", Axis::Row, "x3", "t3");
        m.float_pane("x3", [0.2, 0.2, 0.6, 0.6]).unwrap();
        assert!(m.toggle_zoom("x3"));
        // One tiled pane under it is still another pane: the float stays zoomed.
        m.remove_pane("x2");
        assert_eq!(m.tab("c1").unwrap().zoomed.as_deref(), Some("x3"));
        // The last tiled pane closes: the float is the tab's only pane.
        m.remove_pane("x1");
        assert_eq!(m.tab("c1").unwrap().zoomed, None);
    }

    #[test]
    fn zoom_starts_only_where_it_would_be_kept() {
        let mut m = model_with_one();
        m.split("x1", Axis::Row, "x2", "t2");
        m.float_pane("x2", [0.2, 0.2, 0.6, 0.6]).unwrap();
        // The only tiled pane, under a float: zooming it would show nothing new.
        assert!(!m.toggle_zoom("x1"));
        assert_eq!(m.tab("c1").unwrap().zoomed, None);
        // The float over another pane zooms.
        assert!(m.toggle_zoom("x2"));
        assert_eq!(m.tab("c1").unwrap().zoomed.as_deref(), Some("x2"));
    }

    #[test]
    fn focus_follows_panes_across_tabs_and_spaces() {
        let mut m = model_with_one();
        m.add_tab("p1", Tab::new("c2", "b", "x2", "t2"));
        assert_eq!(m.focused_pane().as_deref(), Some("x2"));
        m.add_space("p2", "web", "/w", Tab::new("c3", "c", "x3", "t3"));
        assert!(m.focus_pane("x1"));
        assert_eq!(m.active.as_deref(), Some("p1"));
        assert_eq!(m.focused_pane().as_deref(), Some("x1"));
        assert_eq!(m.active_tab().map(|c| c.shown().terminals().iter().filter_map(|n| n.terminal()).collect::<Vec<_>>()).unwrap_or_default(), ["t1"]);
    }
}
