//! Every command the app runs, defined once. Keys, menus, mods and
//! `herdr-app do` all run these; key checks, `herdr-app commands` and the docs come
//! from this list. Mods' own commands are `<mod>.<command>`.

use serde_json::{Value, json};

pub struct Arg {
    pub name: &'static str,
    pub required: bool,
}

pub struct Command {
    pub name: &'static str,
    pub args: &'static [Arg],
    pub about: &'static str,
}

const fn req(name: &'static str) -> Arg {
    Arg { name, required: true }
}

const fn opt(name: &'static str) -> Arg {
    Arg { name, required: false }
}

const fn cmd(name: &'static str, args: &'static [Arg], about: &'static str) -> Command {
    Command { name, args, about }
}

pub const COMMANDS: &[Command] = &[
    // What exists.
    cmd("space.new", &[opt("name"), opt("folder"), opt("tab"), opt("argv"), opt("task"), opt("machine"), opt("focus")],
        "Make a space: its name (default: none, so it's called after where its first terminal is), the folder its terminals start in (default: the focused terminal's), its first tab's name (default: none, so it's called by its number), optionally an agent (argv) and its first message (task), and the machine it lives on (`hc machine ls`; default the focused space's machine for keys and clicks, this computer for scripts; empty string: this computer; its terminals start in that machine's home unless folder). It is shown at once; focus false keeps the shown space and tab (with no space shown, the new space is shown)."),
    cmd("space.close", &[opt("id"), opt("confirmed")], "Close a space and end its terminals (asks first unless confirmed)."),
    cmd("space.rename", &[opt("id"), opt("name")], "Rename a space (asks the person when no name; an empty name: called after where its first terminal is again)."),
    cmd("space.move", &[req("id"), req("index")], "Move a space to a position (1 = first)."),
    cmd("tab.new", &[opt("name"), opt("space"), opt("folder"), opt("argv"), opt("task"), opt("mod"), opt("props"), opt("focus")],
        "Make a tab in a space (default: the selected one; name default: none, so it's called by its number) with a terminal in folder (default: the focused terminal's), optionally an agent (argv) and its first message (task); or with a mod as its only pane (`mod`, its `props`: a file, a board). It is shown at once; focus false adds it last in its space and keeps the shown space and the target space's selected tab. With no space open, a person's new tab starts a space (as space.new)."),
    cmd("tab.close", &[opt("id"), opt("confirmed")], "Close a tab and end its terminals."),
    cmd("tab.rename", &[opt("id"), opt("name")], "Rename a tab (asks the person when no name; an empty name: called by its number again)."),
    cmd("tab.move", &[opt("id"), opt("index"), opt("by")], "Move a tab (the active one if no id) to a position in its space (1 = first), or `by` places left (-) or right (+), wrapping."),
    cmd("tab.move_left", &[opt("id")], "Move a tab (default: the shown one) one place left in its space; at the first place, nothing happens."),
    cmd("tab.move_right", &[opt("id")], "Move a tab (default: the shown one) one place right in its space; at the last place, nothing happens."),
    cmd("tab.move_to_space", &[req("space"), opt("id"), opt("index")], "Move a tab (default: the shown one) to another space on its machine, at a position (1 = first; default: last), and show it there. Its panes, floats, name and terminals go with it; a space it leaves empty closes."),
    cmd("tab.set_icon", &[opt("id"), opt("icon")], "Choose a tab's icon (default: the selected tab): icon {\"kind\": \"glyph\" | \"emoji\", \"value\": one glyph or emoji} or {\"kind\": \"letter\"} (the first letter of its name); null or absent (a misspelt key too): its focused pane's again. Kept with the tab."),
    cmd("pane.split", &[req("direction"), opt("pane"), opt("argv"), opt("mod"), opt("props")], "Split a pane (default: the focused one) \"right\" or \"down\" with a new terminal, or with a mod (`mod`, its `props`) beside it."),
    cmd("pane.close", &[opt("pane")], "Close a pane and end its terminal."),
    cmd("pane.set_icon", &[opt("pane"), opt("icon")], "Choose a pane's icon (default: the focused one): icon {\"kind\": \"glyph\" | \"emoji\", \"value\": one glyph or emoji} or {\"kind\": \"letter\"} (the first letter of its label); null or absent (a misspelt key too): its automatic icon again. Kept with the pane."),
    cmd("terminal.open", &[opt("argv"), opt("folder"), opt("place"), opt("name")], "Start a terminal: as a new tab (place \"tab\", default), or \"right\"/\"down\" of the focused pane."),
    cmd("terminal.popup", &[req("argv"), opt("cwd"), opt("hold"), opt("wait"), opt("width"), opt("height")],
        "Run a program on this computer in a popup over the tab (terminal.peek's, with keep-as-tab and close), started without a parent. It closes when the program ends, and the terminal goes with it unless wait is true, which keeps it until `{\"wait\": terminal}` on the control socket (as `herdr-app popup` sends) has read its exit code and signal (unread for a minute, it goes too). cwd: where it starts (default: home); hold: keep it up after the program ends until a key (not on Windows); width, height: the popup's size (px, or a fraction of the window up to 1; default 0.8). Closing the popup (✕, Esc, the backdrop) ends its program, and so does the next popup; keep-as-tab keeps it."),
    cmd("terminal.keep", &[req("terminal"), opt("place")], "Give a running terminal without a pane (a sub-agent) a pane: a new tab, or \"right\"/\"down\". A peek of it closes; a popup kept is the person's and no longer ends with the popup."),
    cmd("terminal.park", &[req("terminal")], "Take a terminal's pane away and disable core keep; it keeps running (a sub-agent shows under its parent again)."),
    cmd("terminal.right_click", &[req("to"), opt("terminal")], "Where right-clicks in a terminal (default: the focused one) go when its program takes the mouse: \"program\" or \"menu\" (Herdr's, the default). Shift+right-click is always the menu."),
    cmd("terminal.pin", &[req("terminal"), req("pinned")], "Pin an agent to the top of the agent lists (pinned true) or unpin it (false). Pins are kept with the terminal, so every Herdr client shows them, and end with it."),
    cmd("terminal.kill", &[req("terminal")], "End a terminal and its sub-agents. Spare branches whose first sub-agent has a pane or a herdr.space label. Core still applies parent-lifetime rules."),
    cmd("session.resume", &[opt("terminal"), opt("confirmed")],
        "Resume the recorded agents (programs with a `resume` rule in programs.json, such as Claude Code) whose terminals are back to a bare shell, typically after a restart: types `cd <folder> && <command>` into each (default: every one; terminal: just that one). Asks first unless confirmed; scripts pass confirmed: true. Skips, and says why, a terminal not running, running something else, or sharing its session with another."),
    cmd("session.saved", &[], "List the recorded agents session.resume would bring back, each with its terminal, where, folder, command line and session, and whether it can be resumed now (ready, else why not)."),
    // What you see.
    cmd("space.select", &[opt("index"), opt("id")], "Show a space (by position or id)."),
    cmd("space.next", &[], "Show the next space."),
    cmd("space.prev", &[], "Show the previous space."),
    cmd("tab.select", &[opt("index"), opt("id")], "Show a tab (by position in the space, or id)."),
    cmd("tab.settle", &[opt("id")], "Put a tab away on this screen (default: the shown one): out of the lists, still running. It comes back when shown or when an agent in it needs you."),
    cmd("tab.unsettle", &[opt("id")], "Bring a settled tab back to the lists."),
    cmd("tab.next", &[], "Show the next tab."),
    cmd("tab.prev", &[], "Show the previous tab."),
    cmd("pane.zoom", &[opt("pane")], "Show only this pane of its tab, or all again."),
    cmd("pane.menu", &[opt("pane")], "Open a pane's menu (default: the focused one) at the pointer, as a right-click on its terminal does but with no selection: the layout's terminal_menu mod, else menu. For a pane header's right-click."),
    cmd("pane.zoom_text_in", &[opt("pane")], "Make a terminal pane's text bigger (default: the focused terminal) by one zoom step, on top of the app's zoom; its program gets the new rows and columns. Kept for the life of the pane's terminal view."),
    cmd("pane.zoom_text_out", &[opt("pane")], "Make a terminal pane's text smaller (default: the focused terminal) by one zoom step."),
    cmd("pane.zoom_text_reset", &[opt("pane")], "Put a terminal pane's text (default: the focused terminal) back at the app's size."),
    cmd("pane.rename", &[opt("pane"), opt("name")], "Name a pane (default: the focused one; asks the person when no name, starting from its name or, with pane_auto_names, its automatic one; an empty name: unnamed again)."),
    cmd("pane.focus", &[opt("pane"), opt("terminal")], "Focus a pane (or the pane showing a terminal)."),
    cmd("pane.refocus", &[], "Give the keyboard back to the focused pane (or the agent shown) without changing what it shows: for a mod that took the keyboard for a moment, as the tab bar does while dragging a tab (Esc cancels)."),
    cmd("pane.go", &[req("direction")], "Focus the pane or focusable mod to the \"left\", \"right\", \"up\" or \"down\"."),
    cmd("pane.resize", &[req("direction"), opt("pane"), opt("px")], "Move the border of a pane (default: the focused one) \"left\", \"right\", \"up\" or \"down\" by px (default 40), like dragging the divider."),
    cmd("pane.swap", &[opt("direction"), opt("pane"), opt("target")], "Swap a pane (default: the focused one) with its neighbor in a direction, or with another pane of its tab (target). Give exactly one of direction or target."),
    cmd("pane.arrange", &[req("mode"), opt("tab")],
        "Rearrange a tab's panes (default: the shown tab) evenly: \"tiled\" (a grid), \"bsp\" (each pane takes half of what's left, right then down), \"master\" (the focused pane on the left half, the rest stacked on the right), \"columns\", \"rows\", \"next\" (the mode after the tab's last one, from tiled), or \"off\". Panes keep their terminals and go in reading order (top to bottom, then left to right); a zoomed pane unzooms. The tab keeps its mode: a pane split into it or closed in it arranges it again, a new pane right after the one it split. In \"bsp\" the tree stays instead, as in tuios and bspwm: a split halves the pane it splits in the direction asked, and a closed pane's space goes back to the pane it was split with. \"off\" clears the mode and leaves the panes where they are."),
    cmd("pane.float", &[opt("pane"), opt("rect")], "Float a tiled pane (default: the focused one) above its tab, in front and focused: rect is [x, y, w, h] as fractions of the tab area (default: centred at 60% \u{d7} 60%). It keeps its id, terminal, name and icon; a zoomed pane unzooms. The tab's document keeps it, so every screen of the machine shows it."),
    cmd("pane.dock", &[opt("pane"), opt("target"), opt("edge")], "Put a floating pane (default: the focused one) back into its tab's tiled panes: beside target (a tiled pane) on edge (\"left\", \"right\", \"top\" or \"bottom\", default \"right\"), else beside the pane it floated from on the same side at the same share, else beside the tiled pane focused last. An arranged tab places it in reading order there and arranges again."),
    cmd("pane.float_toggle", &[opt("pane")], "Float a tiled pane (default: the focused one), or dock a floating one."),
    cmd("pane.float_move", &[opt("direction"), opt("cells"), opt("rect"), opt("to"), opt("pane")], "Move a floating pane (default: the focused one). Give exactly one of: direction (\"left\", \"right\", \"up\", \"down\") by cells (default 2 columns or 1 row), rect ([x, y, w, h] fractions of the tab area), or to: \"center\", \"left\", \"right\", \"top\", \"bottom\" (halves), \"top-left\", \"top-right\", \"bottom-left\", \"bottom-right\" (quarters) or \"full\". It stays inside the tab."),
    cmd("pane.float_resize", &[req("direction"), opt("cells"), opt("pane")], "Resize a floating pane (default: the focused one) by cells (default 2 columns or 1 row), its top-left corner staying: \"right\" and \"down\" grow its width and height, \"left\" and \"up\" shrink them."),
    cmd("pane.raise", &[opt("to"), opt("pane")], "Bring a floating pane (default: the focused one) one step forward, or to: \"front\". Floating panes are always above the tiled ones."),
    cmd("pane.lower", &[opt("to"), opt("pane")], "Send a floating pane (default: the focused one) one step back, or to: \"back\"; it stays above the tiled panes."),
    cmd("pane.float_cycle", &[opt("reverse")], "Focus the next floating pane of the shown tab, bringing it to the front: from a tiled pane the front one, then back to front (front to back with reverse: true)."),
    cmd("focus.toggle_follows_mouse", &[], "Turn focus follows mouse on or off (settings.json's focus_follows_mouse): the pointer resting on a terminal pane focuses it."),
    cmd("terminal.peek", &[req("terminal")], "Peek at a running terminal over the tab, with keep-as-tab and close controls."),
    cmd("terminal.show", &[opt("terminal"), opt("pane")], "Show a terminal in a pane for now, in place of its own (no terminal: back)."),
    cmd("terminal.select_all", &[opt("terminal")], "Select a terminal's whole screen and scrollback (default: the focused one), ready to copy. On the alternate screen, select only that screen."),
    cmd("terminal.select", &[opt("terminal"), opt("at"), opt("to"), opt("mode")], "Start a terminal selection (default: the focused one), replacing the old selection. at defaults to \"cursor\" or takes {row, col}: zero-based cells, rows from the top of the history including the active screen. mode is \"cell\" (default), \"word\" or \"line\" (like double/triple click). With to: {row, col}, the endpoints are exact and the view follows to. Line mode with to selects whole screen rows. Mods read the inclusive endpoints from focused().selection or terminals(); selection.end is the moving end."),
    cmd("terminal.adjust_selection", &[opt("terminal"), req("direction")], "Move the selection's moving end: left, right, up, down, page_up, page_down, home, end, line_start or line_end. The view follows the moving end. Fails if there is no selection. Defaults to the focused terminal."),
    cmd("terminal.clear_selection", &[opt("terminal")], "Clear a terminal's selection (default: the focused one)."),
    cmd("terminal.copy", &[opt("terminal")], "Copy a terminal's selection (default: the focused terminal's). With nothing selected, that key goes to the program."),
    cmd("terminal.copy_all", &[opt("terminal")], "Copy a terminal's screen and all the history the core keeps (default: the focused terminal), as plain text without the blank lines below the last text: what `hc read` prints. A full-screen program's history is read by scrolling it (typed keys wait meanwhile; up to 1000 lines). It answers at once; a toast says how it went."),
    cmd("terminal.copy_path", &[opt("terminal")], "Copy the folder a terminal is in (default: the focused terminal)."),
    cmd("terminal.copy_last_output", &[opt("terminal")], "Copy the output of the last command that finished in a terminal (default: the focused terminal), wrapped lines joined, without trailing blank lines. Needs a shell that marks its prompts (OSC 133); fails without marks, on a full-screen program, or when that command printed nothing."),
    cmd("terminal.scroll", &[opt("lines"), opt("pages"), opt("to"), opt("terminal")], "Scroll a terminal's view of its history (default: the focused one). Give exactly one of: lines (a whole number; negative goes up, toward history), pages (a number, fractions allowed; one page is the terminal's rows), to: \"top\" (oldest history) or \"bottom\" (the live screen). This scrolls Herdr's view, not the program."),
    cmd("terminal.send_key", &[req("keys"), opt("terminal")], "Send one key in keys.json syntax, such as ctrl-b, to a terminal (default: the focused one). It uses the program's current keyboard mode and goes through the same connection as typing. The terminal must have a view."),
    cmd("terminal.paste", &[opt("terminal")], "Paste into a terminal (default: the focused one; copied files as if dropped; an image alone as terminal.paste_image pastes it)."),
    cmd("terminal.paste_image", &[], "Ctrl+V: the clipboard's image as a file on the focused terminal's machine, when that's another one; on Windows, paste clipboard text; otherwise Ctrl+V goes to the terminal."),
    cmd("terminal.search", &[], "Search the focused terminal's screen and scrollback; the find bar and query stay with that terminal."),
    cmd("agent.focus", &[req("terminal")], "Show an agent (sub-agents too)."),
    cmd("agent.next", &[], "Show the next agent, in the order the agents list shows them."),
    cmd("agent.prev", &[], "Show the previous agent."),
    cmd("agent.select", &[req("index")], "Show an agent by position (1 = first), in the same navigation order as `agent.next`."),
    cmd("layout.switch", &[opt("name")], "Show a layout (layouts/<name>.json), or the next one."),
    cmd("layout.clone", &[req("name"), opt("as")], "Duplicate and show a layout, using the requested destination or the next available copy name."),
    cmd("mod.clone", &[req("name"), opt("as")], "Duplicate a mod as <name>-copy (or as)."),
    cmd("layout.set", &[req("layout")], "Replace a personal layout tree; shipped layouts accept only click/look fields (not structure)."),
    cmd("layout.toggle", &[req("id")], "Hide or show a layout node."),
    cmd("layout.show", &[req("id")], "Show a layout node."),
    cmd("layout.hide", &[req("id")], "Hide a layout node."),
    cmd("layout.resize", &[req("id"), opt("px"), opt("weight")], "Size a layout node."),
    cmd("layout.select", &[req("stack"), req("child")], "Show one child of a stack."),
    cmd("layout.spacing", &[opt("pane_gap"), opt("area_padding"), opt("area_gap"), opt("terminal_padding"), opt("reset")], "Space around the shown tab's panes, px 0 to 40, kept with the layout's clicks (its file is not changed; a later edit of the same field in the file wins): pane_gap (between panes: the tab block's pane.gap), area_padding (number or [y, x]) and area_gap (the row or column holding the tab block), terminal_padding ([x, y]: the layout root's). reset: a list of those names, back to the file's values."),
    cmd("layout.reset", &[opt("name")], "Reset a shipped layout and its clicks (the old file is kept aside)."),
    cmd("mod.open", &[req("name"), opt("props")], "Toggle a mod as the overlay its mod.json describes (props: what its props() holds); calling again closes it, or reopens it with other props."),
    cmd("overlay.close", &[opt("id")], "Close an overlay (default: the top dialog or popup)."),
    cmd("toast.dismiss_all", &[], "Close every toast without running its action."),
    // The app.
    cmd("app.help", &[], "Toggle the keys dialog."),
    cmd("system.notify", &[req("title"), opt("body"), opt("subtitle"), opt("sound"), opt("agent"), opt("id"), opt("urgent"), opt("icon")],
        "Post a notification as Herdr, for any program. sound: \"default\" (the default), \"none\" or a sound's name (\"Glass\"); agent: a terminal address or an agent's name, whose terminal a click shows (and whose program icon it carries unless icon or notification_icons: false); id: a newer one with the same id replaces the older; icon: an absolute path to a PNG, JPEG, GIF or HEIC up to 10 MB. Follows system_notifications: off fails; background, while Herdr is in front, shows the window's toast instead unless urgent: true. Text is cut at 200 characters (title, subtitle) and 2000 (body); control characters are left out. Fails where macOS won't show it (notifications denied, or a build not run from Herdr.app)."),
    cmd("app.welcome", &[], "Show the welcome again."),
    cmd("app.whats_new", &[], "Show what this release brought (it opens once by itself after an update)."),
    cmd("app.feedback", &[opt("message"), opt("from")], "Draft feedback for the person to review and send (from: person or agent)."),
    cmd("app.palette", &[], "Toggle the command palette: every command by name, with its key; calling again closes it."),
    cmd("app.settings", &[opt("section")], "Open the settings at a page (section: themes, layout, window, panes, zoom, fonts, grid, rendering, keyboard on macOS, mouse, activity, alerts, machines, updates, privacy; look opens themes and text zoom)."),
    cmd("app.check_updates", &[], "Look for a newer Herdr and herdr-core now, even when automatic checks are off."),
    cmd("app.download_update", &[], "Download an available Herdr update and stage it for restart."),
    cmd("app.test_notification", &[], "Send a test system notification now (macOS asks for permission the first time)."),
    cmd("app.update_core", &[], "Update herdr-core to its latest release of this generation; terminals keep running."),
    cmd("app.reset", &[], "The escape hatch: set the shown layout and keys aside, back to the default screen."),
    cmd("app.theme", &[req("name")], "Use a theme (a preset or themes/<name>.json)."),
    cmd("app.zoom_in", &[], "Make everything bigger."),
    cmd("app.zoom_out", &[], "Make everything smaller."),
    cmd("app.zoom_reset", &[], "Back to normal size."),
    cmd("app.update", &[], "Restart into the update Herdr downloaded (your terminals keep running)."),
    cmd("app.restart", &[], "Restart Herdr without requiring a downloaded update (your terminals keep running)."),
    cmd("app.quit", &[], "Quit (macOS)."),
    cmd("app.hide", &[], "Hide the app (macOS)."),
    cmd("app.hide_others", &[], "Hide other apps (macOS)."),
    cmd("app.show_all", &[], "Show all apps (macOS)."),
    cmd("window.close", &[], "Close the window (on Linux, quits)."),
    cmd("window.minimize", &[], "Minimize the window."),
    cmd("window.maximize", &[], "Maximize the window, or back."),
];

pub fn find(name: &str) -> Option<&'static Command> {
    COMMANDS.iter().find(|c| c.name == name)
}

/// A key's `name:value` shorthand: the value fills the first argument (a
/// number fills `index` when there is one).
pub fn shorthand(c: &Command, value: &str) -> Value {
    let index = value.parse::<u64>().ok().filter(|_| c.args.iter().any(|a| a.name == "index"));
    match (index, c.args.first()) {
        (Some(i), _) => json!({ "index": i }),
        (None, Some(a)) => json!({ a.name: value }),
        (None, None) => Value::Null,
    }
}

/// Reject misspelled arguments before a command can use its current-target default.
/// Null is the argument-free form used by keys and mods.
pub fn validate_args(c: &Command, args: &Value) -> Result<(), String> {
    let valid = if c.args.is_empty() { "none".into() } else { c.args.iter().map(|a| a.name).collect::<Vec<_>>().join(", ") };
    match args {
        Value::Null => Ok(()),
        Value::Object(args) => {
            let unknown: Vec<_> = args.keys().filter(|key| !c.args.iter().any(|a| a.name == key.as_str())).map(String::as_str).collect();
            if !unknown.is_empty() {
                return Err(format!("{}: unknown argument(s): {}; valid arguments: {valid}", c.name, unknown.join(", ")));
            }
            for (key, value) in args {
                if matches!(key.as_str(), "id" | "pane" | "space" | "tab" | "terminal" | "target") && !value.is_string() && !value.is_null() {
                    return Err(format!("{}: argument {key} must be a string (or null to omit it)", c.name));
                }
            }
            Ok(())
        }
        _ => Err(format!("{}: arguments must be an object; valid arguments: {valid}", c.name)),
    }
}

/// The first required argument that's missing (an empty string counts as missing).
pub fn missing(c: &Command, args: &Value) -> Option<&'static str> {
    c.args.iter().filter(|a| a.required).map(|a| a.name).find(|k| match args.get(k) {
        None | Some(Value::Null) => true,
        Some(Value::String(s)) => s.trim().is_empty(),
        _ => false,
    })
}

/// The list as data, for `herdr-app commands` and mods.
pub fn listing() -> Value {
    Value::Array(
        COMMANDS
            .iter()
            .map(|c| {
                let args: Vec<Value> = c.args.iter().map(|a| json!({ "name": a.name, "required": a.required })).collect();
                json!({ "name": c.name, "args": args, "about": c.about })
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The guide agents read (written to the home folder) names every command.
    #[test]
    fn the_guide_names_every_command() {
        let guide = include_str!("../defaults/AGENTS.md");
        let missing: Vec<&str> = COMMANDS.iter().map(|c| c.name).filter(|n| !guide.contains(&format!("`{n}"))).collect();
        assert!(missing.is_empty(), "defaults/AGENTS.md (## Commands) doesn't name: {missing:?}");
    }

    #[test]
    fn unknown_arguments_are_rejected_for_every_command() {
        for c in COMMANDS {
            let error = validate_args(c, &json!({ "typo": "target" })).unwrap_err();
            assert!(error.contains(c.name), "{error}");
            assert!(error.contains("unknown argument(s): typo"), "{error}");
            assert!(error.contains("valid arguments:"), "{error}");
            assert!(validate_args(c, &Value::Null).is_ok());
            assert!(validate_args(c, &json!({})).is_ok());
            assert!(validate_args(c, &json!(["target"])).is_err());
            let args: serde_json::Map<String, Value> = c.args.iter().map(|a| (a.name.into(), json!("target"))).collect();
            assert!(validate_args(c, &Value::Object(args)).is_ok());
        }
        let close = find("space.close").unwrap();
        assert_eq!(validate_args(close, &json!({"space": "X", "confirmed": true})),
            Err("space.close: unknown argument(s): space; valid arguments: id, confirmed".into()));
        assert!(validate_args(close, &json!({"id": "X", "confirmed": true})).is_ok());
    }

    #[test]
    fn malformed_targets_cannot_fall_back_to_the_current_work() {
        for (name, arg) in [("tab.close", "id"), ("pane.close", "pane"), ("pane.rename", "pane"), ("pane.set_icon", "pane"), ("tab.set_icon", "id"), ("space.close", "id"), ("tab.new", "space"), ("terminal.show", "terminal"), ("pane.swap", "pane"), ("pane.swap", "target"), ("tab.move_to_space", "id"), ("tab.move_to_space", "space")] {
            let c = find(name).unwrap();
            for value in [json!(123), json!(false), json!([]), json!({"id": "target"})] {
                let error = validate_args(c, &json!({arg: value})).unwrap_err();
                assert!(error.contains(name) && error.contains(arg), "{error}");
            }
            // Null keeps its existing omitted-argument meaning for optional targets.
            for value in [Value::Null, json!("target")] {
                assert!(validate_args(c, &json!({arg: value})).is_ok());
            }
        }
    }

    #[test]
    fn names_are_unique_and_shorthand_fills_the_first_argument() {
        let mut names: Vec<&str> = COMMANDS.iter().map(|c| c.name).collect();
        names.sort();
        names.dedup();
        assert_eq!(names.len(), COMMANDS.len());
        assert_eq!(shorthand(find("tab.select").unwrap(), "3"), json!({ "index": 3 }));
        assert_eq!(shorthand(find("agent.select").unwrap(), "3"), json!({ "index": 3 }));
        assert_eq!(shorthand(find("pane.split").unwrap(), "right"), json!({ "direction": "right" }));
        let move_ = find("space.move").unwrap();
        assert_eq!(missing(move_, &json!({ "id": " ", "index": 1 })), Some("id"));
        assert_eq!(missing(move_, &json!({ "id": "sp1", "index": 1 })), None);
        // Names are optional: none is Herdr's automatic one.
        assert_eq!(missing(find("space.new").unwrap(), &json!({})), None);
    }
}
