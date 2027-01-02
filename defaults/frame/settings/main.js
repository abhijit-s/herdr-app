// App-owned settings mod. Writes changes immediately; no Save step.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, InputState, Input, Popup, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import { hc, exec, run, theme, themes, fonts, updates, telemetry, settings, layout, layoutOptions, unavailableLayoutOptions, layoutSpacing, layouts, shared, setShared, appHome, readTextFile, writeTextFile, playSound, props, closeOverlay, openOverlay, nextCommand, notify, window, headerInfoPreview, cardInfoPreview, modSchemas, modSettings, setModSetting, toastLooks, CursorPreview } from "herdr";

const I = (name) => `frame/settings/${name}.svg`;

// Your herd (network status, members, devices) only with HERDR_HERD=1; else the page lists SSH machines.
const herdEnabled = () => Boolean(shared("herd.enabled"));

async function herdCommand(args) {
  const r = await hc(["--json", ...args]);
  let value;
  try { value = JSON.parse(r.stdout || r.stderr); } catch {}
  if (r.code === 0 && value) return value;
  throw Object.assign(new Error(value?.error?.message ?? (r.stderr || r.stdout || "Herdr core didn't answer.").trim()),
    { kind: value?.error?.kind });
}

function accessLabel(member) {
  return member.outbound === "everyone" && !member.expires_at ? "Full access" : "Limited access";
}

const leaveKey = "network:leave";

function leaveDescription({ admin, members = [] }) {
  if (!admin) return "This computer will lose access to your herd. An admin will still need to remove it from the herd.";
  const others = members.filter(m => !m.is_self);
  if (others.some(m => m.admin)) return "This computer will remove itself from your herd and need a new invite to rejoin.";
  if (others.length) return "This computer is the last admin. Make another device an admin first, or leave locally.";
  return "This computer will lose access to your herd and need a new invite to rejoin.";
}

// What search leaves out of a page: a card skips it rather than drawing an empty row.
const HIDDEN = new WeakSet();
const hidden = () => {
  const el = div();
  HIDDEN.add(el);
  return el;
};
const shows = (el) => Boolean(el) && !HIDDEN.has(el);

/**
 * The next `ui_zoom` / `ui_text_scale` after a stepper click: from what Herdr
 * uses (settings.json's value as Herdr clamps it, else `composed`), `delta`
 * on, within `[lo, hi]` (settings().ui_scale_ranges), in hundredths.
 */
export function scaleStep(asked, composed, delta, [lo, hi]) {
  const within = (v) => Math.max(lo, Math.min(hi, v));
  const from = typeof asked === "number" && Number.isFinite(asked) ? within(asked) : composed;
  return Math.round(within(from + delta) * 100) / 100;
}

// Spacing around the shown tab's panes (layout.spacing): Herdr's values
// when the layout leaves them out. Padding is [y, x], as layouts write it;
// terminal_padding is [x, y].
const SPACING_DEFAULTS = { pane_gap: 0, area_padding: [0, 0], area_gap: 0, terminal_padding: [10, 6] };
const SPACING_RANGE = [0, 40];

// The tab block on screen, as Herdr finds it (the first visible one: hidden
// nodes and a stack's other children don't count), and the node holding it.
function tabBlock(node, parent = null) {
  if (!node || typeof node !== "object" || node.hidden) return null;
  const c = node.content;
  if (node.type === "block" && c && typeof c === "object" && ("tab" in c || "context" in c)) return { block: node, parent };
  const children = (Array.isArray(node.children) ? node.children : []).filter((child) => child && !child.hidden);
  const shown = node.type === "stack" ? [children.find((child) => child.id === node.active) ?? children[0]].filter(Boolean) : children;
  for (const child of shown) {
    const found = tabBlock(child, node);
    if (found) return found;
  }
  return null;
}

// The spacing fields a layout tree writes, in layoutSpacing()'s shape (the
// app's `layout_sync::spacing_fields`): null when no block shows a tab;
// otherwise `pane` (a pane frame) and `area` (a row or column around the tab
// block), and each field as written, left out when unset. For the layout
// file, which the app doesn't publish.
function spacingFieldsOf(tree) {
  const found = tabBlock(tree);
  if (!found) return null;
  const pane = found.block.content.pane;
  const area = ["row", "column"].includes(found.parent?.type) ? found.parent : null;
  const out = { pane: Boolean(pane && typeof pane === "object"), area: Boolean(area) };
  const fields = { pane_gap: out.pane ? pane.gap : undefined, area_padding: area?.padding, area_gap: area?.gap, terminal_padding: tree.terminal_padding };
  for (const [key, value] of Object.entries(fields)) if (value !== undefined && value !== null) out[key] = value;
  return out;
}

// Spacing values arrive as f32 widened to f64 (2.3 as 2.299999952...).
function sameSpacing(a, b) {
  const pair = (v) => (typeof v === "number" ? [v, v] : v);
  // `"gap": null` in a file is the field left out.
  [a, b] = [a ?? undefined, b ?? undefined];
  if (a === undefined || b === undefined) return a === b;
  const [x, y] = [pair(a), pair(b)];
  return Array.isArray(x) && Array.isArray(y) && x.length === y.length && x.every((v, i) => Math.abs(v - y[i]) < 0.005);
}

// Each spacing value shown, from spacing fields, or null for one the layout
// has no place for (no pane frame, no row or column around the tab block);
// null when no block shows a tab.
function spacingOf(fields) {
  if (!fields) return null;
  const num = (v, d) => (typeof v === "number" && Number.isFinite(v) ? v : d);
  const pair = (v, d) => (typeof v === "number" ? [v, v] : Array.isArray(v) && v.length === 2 ? v.map((x) => num(x, 0)) : d);
  return {
    pane_gap: fields.pane ? num(fields.pane_gap, SPACING_DEFAULTS.pane_gap) : null,
    area_padding: fields.area ? pair(fields.area_padding, SPACING_DEFAULTS.area_padding) : null,
    area_gap: fields.area ? num(fields.area_gap, SPACING_DEFAULTS.area_gap) : null,
    terminal_padding: pair(fields.terminal_padding, SPACING_DEFAULTS.terminal_padding),
  };
}

// How long a step waits to show in layoutSpacing() before the stepper lets it go
// (a refused layout.spacing never shows); `settleLater` times it.
const SPACING_PENDING_MS = 1000;

// Drops pending steps layoutSpacing() now shows, expired ones, and all of them when
// the shown layout changed; true when any went.
function settlePending(pending, shown, now) {
  let dropped = false;
  for (const [key, { value, at }] of Object.entries(pending)) {
    if (sameSpacing(value, shown?.[key]) || now - at > SPACING_PENDING_MS) {
      delete pending[key];
      dropped = true;
    }
  }
  return dropped;
}

function stepSpacing(v, d) {
  const [lo, hi] = SPACING_RANGE;
  return Math.max(lo, Math.min(hi, Math.round(v + d)));
}

// Mods' own settings, each mod's declared in its mod.schema.json (`modSchemas()`),
// the person's values in settings.json's `mods.<name>`: a page each, `mod:<name>`.
const MOD_SCHEMAS = modSchemas() ?? [];
// Where mods' values are stored is Herdr's to know: they are read through
// modSettings(mod) and written through setModSetting(key, value, mod) only.

// How long what setModSetting handed back outranks modSettings(), which catches up once
// Herdr reads settings.json again; after that an edit made elsewhere shows.
const MOD_WRITTEN_MS = 3000;

/** A mod setting's value: the person's, else the schema's default. `written`: what the
 *  window's last setModSetting for each mod handed back, `{ values, at }`, drawn until
 *  modSettings(mod) catches up so a click shows at once. */
function modValue(mod, key, spec, written = {}) {
  let values = modSettings(mod) ?? {};
  const w = written[mod];
  if (w) {
    if (JSON.stringify(w.values) === JSON.stringify(values) || Date.now() - w.at > MOD_WRITTEN_MS) delete written[mod];
    else values = w.values;
  }
  return Object.hasOwn(values, key) ? values[key] : spec.default;
}

// The value to write: null for the default (a blank text setting whose default is blank too).
function toWrite(spec, value) {
  return typeof value === "string" && typeof spec.default === "string" && value.trim() === spec.default.trim() ? null : value;
}

// How a mod setting is drawn, from its schema: a choice, a switch, a stepper, else a text field.
function modControlKind(spec) {
  if (Array.isArray(spec.enum)) return "choice";
  if (spec.type === "boolean") return "switch";
  if (spec.type === "number" || spec.type === "integer") return "number";
  return "text";
}

// Every mod setting drawn as a text field.
function modTextSettings() {
  return MOD_SCHEMAS.flatMap((m) => Object.entries(m.settings).filter(([, spec]) => modControlKind(spec) === "text").map(([key, spec]) => ({ mod: m.mod, key, spec })));
}

// The sidebar: groups that open and close, each with its pages. A page's id is
// what app.settings' section names.
const GROUPS = [
  { id: "appearance", title: "Appearance", icon: "palette", pages: [["themes", "Themes"], ["layout", "Layout"], ["window", "Window"], ["panes", "Panes"], ["cursor", "Cursor"]] },
  { id: "text", title: "Text", icon: "type", pages: [["zoom", "Zoom"], ["fonts", "Fonts"], ["grid", "Terminal grid"], ["rendering", "Rendering"]] },
  { id: "input", title: "Input", icon: "keyboard", pages: [...(window()?.platform === "macos" ? [["keyboard", "Keyboard"]] : []), ["mouse", "Mouse"]] },
  { id: "agents", title: "Agents", icon: "bell", pages: [["activity", "Activity"], ["alerts", "Alerts"]] },
  ...(MOD_SCHEMAS.length ? [{ id: "mods", title: "Mods", icon: "puzzle", pages: MOD_SCHEMAS.map((m) => [`mod:${m.mod}`, m.title]) }] : []),
  { id: "system", title: "System", icon: "server", pages: [["machines", herdEnabled() ? "Your herd" : "Machines"], ["updates", "Updates"], ["privacy", "Privacy"]] },
];
const PAGES = GROUPS.flatMap((g) => g.pages.map(([id, title]) => ({ id, title, group: g.id })));
// Sections named before the pages were grouped.
const ALIASES = { look: "themes", text: "zoom" };
// Where the open groups are kept (shared.json), so the sidebar opens as it was left.
const OPEN_GROUPS = "settings.groups.open";

/** The page app.settings' `section` names: a page, an older name for one, else Themes. */
export function pageFor(section) {
  const id = ALIASES[section] ?? section;
  return PAGES.some((p) => p.id === id) ? id : "themes";
}

const groupOf = (page) => PAGES.find((p) => p.id === page).group;
// A fork build reports `fork.<sha>` beside its version: shown as ` (fork <sha>)`.
const forkTag = (build) => (build ? ` (fork ${build.slice("fork.".length)})` : "");

// Themes made by `herdr-app rex-themes` are named rex-<name>; the rest are Standard.
const REX_PREFIX = "rex-";
const THEME_SOURCES = [
  ["standard", "Standard"],
  ["rex", "Rex"],
];
const themeSourceOf = (x) => (x.name.startsWith(REX_PREFIX) ? "rex" : "standard");
// Look tags, read off a theme's own colours in OKLCH (perceptual lightness,
// chroma, hue). Temperature is the background's: below NEUTRAL_CHROMA it is
// grey whatever its hue (dark greys carry a trace of tint that isn't seen);
// above, reds, oranges, yellows and browns (hue WARM_FROM° round to WARM_TO°)
// are warm and greens, teals, blues and purples cool.
const THEME_TEMPERATURES = [
  ["warm", "Warm"],
  ["neutral", "Neutral"],
  ["cool", "Cool"],
];
const NEUTRAL_CHROMA = 0.005;
const WARM_FROM = 330;
const WARM_TO = 115;
// Contrast is the OKLCH lightness gap between text and background, so a
// light theme reads like a dark one: under SOFT_GAP it's soft (greyish text
// such as #cccac2 on #1f2430, a gap of 0.58), from HIGH_GAP high. Text
// within NEAR_EXTREME of white is high whatever the background (#f7f7ee on a
// lifted #2c2f3c is still glaring); near-black text on a light theme already
// clears HIGH_GAP. The cut-offs split the author's 173 themes 63 : 77 : 33.
const THEME_CONTRASTS = [
  ["soft", "Soft"],
  ["standard", "Standard contrast"],
  ["high", "High contrast"],
];
const SOFT_GAP = 0.59;
const HIGH_GAP = 0.68;
const NEAR_EXTREME = 0.05;
// The theme grid: cards to a row and their size, so the list knows each row's height.
const THEME_COLUMNS = 5;
const THEME_CARD_W = 112;
const THEME_ROW_H = 84;
const THEME_HEAD_H = 30;
// The grid's own scroll area, under the tabs and chips, within the dialog.
const THEME_GRID_H = 330;

const LOOKS = { main: "Herdr", terminals: "Terminals", win98: "Herdr 98" };
const APPEARANCES = [
  [null, "System"],
  ["light", "Light"],
  ["dark", "Dark"],
];
// zoom_step: what one press of the zoom keys moves.
const ZOOM_STEPS = [
  ["tenth", "10%"],
  ["point", "Whole points"],
];
// app_icon: the built-in icons, previewed from frame/settings/app-icons (scripts/app-icons.py; theme's,
// in Graphite, from src/app_icon.rs's tests).
const APP_ICONS = [
  ["classic", "Classic"],
  ["theme", "Theme"],
  ["midnight", "Midnight"],
  ["mirage", "Mirage"],
  ["glass", "Glass"],
  ["phosphor", "Phosphor"],
  ["graphite", "Graphite"],
];
// cell_rounding: how the grid snaps cells and rows to device pixels.
const CELL_ROUNDINGS = [
  ["outward", "Outward"],
  ["nearest", "Nearest"],
];
// Trial: subpixel smoothing (macOS, 1x displays; grayscale elsewhere).
const TEXT_RENDERINGS = [
  ["grayscale", "Grayscale"],
  ["subpixel", "Subpixel"],
];
// font_thicken and ui_font_thicken: macOS smoothing by text color, Ghostty's
// font-thicken, or smoothing off. Auto, the default, stays out of settings.json.
const THICKENS = [
  ["auto", "Auto"],
  [true, "On"],
  [false, "Off"],
];
const SUBPIXEL_ORDERS = [
  ["rgb", "RGB"],
  ["bgr", "BGR"],
];
// pane.arrange's modes for settings.json's default_arrange; Off leaves it out.
const ARRANGES = [
  [null, "Off"],
  ["tiled", "Tiled"],
  ["bsp", "BSP"],
  ["master", "Master"],
  ["columns", "Columns"],
  ["rows", "Rows"],
];
// What unfocused_dim fades; Window is the default, left out of settings.json.
const DIM_SCOPES = [
  ["window", "Window"],
  ["text", "Text"],
];
// How panels derive colors a theme leaves unset; Tinted is the default, left out of settings.json.
const PANEL_COLORS = [
  ["tinted", "Tinted"],
  ["classic", "Classic"],
];
// When the sidebar takes a shade darker; Flat is the default, left out of settings.json.
const SIDEBAR_SHADES = [
  ["flat", "Flat"],
  ["active", "Darker when active"],
  ["always", "Always darker"],
];
// Where toasts show (toast_position), a window's top row then its bottom row, as Rex
// names them; Bottom right is the default, left out of settings.json.
const TOAST_POSITIONS = [
  ["top-left", "Top left"],
  ["top-center", "Top center"],
  ["top-right", "Top right"],
  ["bottom-left", "Bottom left"],
  ["bottom-center", "Bottom center"],
  ["bottom-right", "Bottom right"],
];
const TOAST_POSITION_DEFAULT = "bottom-right";
// How long toasts stay up (toast_duration); Normal is the default, left out of settings.json.
const TOAST_DURATIONS = [
  ["short", "Short"],
  ["normal", "Normal"],
  ["long", "Long"],
  ["until-dismissed", "Until clicked"],
];
// How toasts look (toast_style), each drawn as a small toast in the current theme
// (toastLooks().styles); Standard is the default, left out of settings.json.
const TOAST_STYLES = [
  ["standard", "Standard"],
  ["subtle", "Subtle"],
  ["high-contrast", "High contrast"],
  ["accent", "Accent"],
];
// A toast's corners (toast_corners), their radius from toastLooks().radius; Rounded is the default.
const TOAST_CORNERS = [
  ["square", "Square"],
  ["slight", "Slight"],
  ["rounded", "Rounded"],
];
// A toast's shape (toast_design), each drawn as a small toast in the current theme
// (toastLooks().designs); Card is the default, left out of settings.json.
const TOAST_DESIGNS = [
  ["card", "Card"],
  ["pill", "Pill"],
  ["terminal", "Terminal"],
  ["outline", "Outline"],
  ["icon-card", "Icon card"],
  ["banner", "Banner"],
];
// Whether a design takes toast_corners and toast_mark (toastLooks().takes, from
// settings.rs's ToastDesign): a pill's ends are always round, a terminal's and a
// banner's corners square, and the terminal's [WARN] and the outline's border are
// their marks. Both, when Herdr doesn't say.
const toastTakes = (design) => toastLooks()?.takes?.[design ?? "card"] ?? { corners: true, mark: true };
// The level mark down a toast's left (toast_mark); Stripe is the default.
const TOAST_MARKS = [
  ["stripe", "Stripe"],
  ["dot", "Dot"],
  ["none", "None"],
];
// A choice whose default isn't listed first: picking `def` leaves `key` out of settings.json.
const writeOrDrop = (key, def) => (p, value) => {
  if (value === def) delete p[key];
  else p[key] = value;
};
// The active pane's border width (focus_border_width); Layout, the layout's own, is left out of settings.json.
const FOCUS_WIDTHS = [
  [null, "Layout"],
  [1, "1 px"],
  [2, "2 px"],
  [3, "3 px"],
];
// Whether panes slide to a new layout (pane_motion); None is the default, left out of settings.json.
const PANE_MOTIONS = [
  ["none", "None"],
  ["basic", "Basic"],
];
// pane_motion_ms and pane_motion_max_panes: the app's PANE_MOTION_MS and PANE_MOTION_MAX ranges and defaults (settings.rs).
const PANE_MOTION_MS = [50, 1000];
const PANE_MOTION_MS_DEFAULT = 160;
const PANE_MOTION_MAX = [1, 64];
const PANE_MOTION_MAX_DEFAULT = 16;
// The terminals' cursor shape until a program sets its own (cursor_style); Block is the default, left out of settings.json.
const CURSOR_STYLES = [
  ["block", "Block"],
  ["beam", "Beam"],
  ["underline", "Underline"],
  ["block_hollow", "Hollow block"],
];
// When a cursor trail is drawn (cursor_trail); Off is the default, left out of settings.json.
const CURSOR_TRAILS = [
  ["off", "Off"],
  ["panes", "When focus moves"],
  ["all", "Every jump"],
];
// How the trail looks (cursor_trail_style); Comet is the default, left out of settings.json.
const TRAIL_STYLES = [
  ["comet", "Comet"],
  ["tail", "Tail"],
  ["sweep", "Sweep"],
  ["warp", "Warp"],
  ["blaze", "Blaze"],
  ["blaze_tapered", "Blaze tapered"],
];
// What a program's startup output draws with Every jump (cursor_trail_startup);
// At the prompt is the default, left out of settings.json.
const TRAIL_STARTUPS = [
  ["prompt", "At the prompt"],
  ["quiet", "Quiet"],
  ["every", "Every jump"],
];
// Particles along a trail's path (cursor_trail_particles); Off is the default, left out of settings.json.
const PARTICLES = [
  ["off", "Off"],
  ["pixiedust", "Pixie dust"],
];
// The pulse as the focus lands (cursor_arrival); Off is the default, left out of settings.json.
const ARRIVALS = [
  ["off", "Off"],
  ["ripple", "Ripple"],
  ["boom", "Boom"],
  ["ripple_rect", "Ripple box"],
  ["boom_rect", "Boom box"],
];
// cursor_arrival_size and cursor_arrival_intensity: the app's ARRIVAL_SIZE_RANGE and
// ARRIVAL_INTENSITY_RANGE (settings.rs), in steps of 0.25; 1 is left out of settings.json,
// and 0 on either turns the pulse off.
const ARRIVAL_SIZE = [0, 2];
const ARRIVAL_INTENSITY = [0, 2];
// cursor_trail_settle_ms and cursor_trail_min_cells: the app's SETTLE_MS and MIN_CELLS ranges and defaults (settings.rs).
const SETTLE_MS = [0, 500];
const SETTLE_MS_DEFAULT = 10;
const MIN_CELLS = [0, 50];
const MIN_CELLS_DEFAULT = 2;
// cursor_trail_duration_ms: the app's TRAIL_MS range and TRAIL_MS_DEFAULT (settings.rs).
const TRAIL_MS = [50, 1000];
const TRAIL_MS_DEFAULT = 120;
// Theme colors offered for the active pane's border (colors.focus).
const FOCUS_SWATCHES = ["ansi1", "ansi2", "ansi3", "ansi4", "ansi5", "ansi6", "terminal_foreground"];
// A header info separator as the pane header mods draw it (their separator()): the mark
// alone with SEP_PAD (4) px either side, which is how fitHeaderInfo measures it.
function headerSeparator(t, sep) {
  return div().flex_none().px(4).text_color(t.dim).child(sep.trim() || sep);
}

// Previews under a shipped mod's text setting, by `<mod>.<key>`: the pane
// header's info as a blocked agent's header shows it, and the chips an agents
// card for an agent on another machine shows.
const MOD_PREVIEWS = {
  "pane.header_info": (t, typed) => {
    const preview = typed.trim() ? headerInfoPreview(typed) : null;
    return h_flex()
      .id("st-hi-preview")
      .h(18)
      .min_w(0)
      .items_center()
      .text_size(12)
      .when(!preview, (el) => el.text_color(t.dim).child(typed.trim() ? "Nothing to show" : "Off: headers show no extra info"))
      .when(Boolean(preview), (el) =>
        el.tooltip(preview.text).overflow_hidden().children(
          preview.segments.flatMap((s, i) => [
            ...(s.sep ? [headerSeparator(t, s.sep)] : []),
            div().when(i === preview.segments.length - 1, (d) => d.min_w(0).truncate()).when(i < preview.segments.length - 1, (d) => d.flex_none().whitespace_nowrap()).text_color(s.ask ? t.blocked : t.dim).child(s.text),
          ]),
        ),
      );
  },
  "agents.card_info": (t, typed) => {
    const preview = typed.trim() ? cardInfoPreview(typed) : null;
    return h_flex()
      .id("st-ci-preview")
      .h(18)
      .min_w(0)
      .gap(4)
      .items_center()
      .overflow_hidden()
      .text_size(11)
      .when(!preview, (el) => el.text_size(12).text_color(t.dim).child(typed.trim() ? "Nothing to show" : "Off: cards show only the name"))
      .when(Boolean(preview), (el) =>
        el.tooltip(preview.text).children(
          preview.segments.map((s, i) => div().when(i === preview.segments.length - 1, (d) => d.min_w(0).truncate()).when(i < preview.segments.length - 1, (d) => d.flex_none().whitespace_nowrap()).px(5).py(1).rounded(4).bg(t.chrome).text_color(s.ask ? t.blocked : t.muted).child(s.text)),
        ),
      );
  },
};

// How the agents list shows sub-agents (agents_subagents); Tree is the default, left out of settings.json.
const AGENTS_SUBAGENTS = [
  ["tree", "Tree"],
  ["folded", "Folded"],
  ["off", "Off"],
];
// What a click on a sub-agent row opens (agents_subagent_click); Claude's view is the default, left out of settings.json.
const AGENTS_SUBAGENT_CLICK = [
  ["claude", "Claude's view"],
  ["transcript", "Transcript"],
];
const RESUME_AGENTS = [
  ["ask", "Ask"],
  ["auto", "Auto"],
  ["off", "Off"],
];
// system_notifications: where app and agent alerts show (absent is background).
const SYSTEM_NOTIFICATIONS = [
  ["background", "When away"],
  ["always", "Always"],
  ["off", "In-app only"],
];

// notification_sounds: silent, the system's sound, or one per state (Glass, Purr, Basso).
const NOTIFICATION_SOUNDS = [
  ["none", "Silent"],
  ["default", "System"],
  ["state", "By state"],
];
const SOUNDS_BY_STATE = { done: "Glass", blocked: "Purr", error: "Basso" };
const soundsKind = (v) =>
  v === undefined || v === null || v === false || v === "none" ? "none" : v === "default" || v === true ? "default" : typeof v === "object" ? "state" : "named";

// What the app uses when settings.json names no font (settings.rs).
const DEFAULT_FONT = "JetBrains Mono";
const DEFAULT_UI_FONT = "Geist";
const DEFAULT_UI_FONT_WEIGHT = 400;

// Search -----------------------------------------------------------------

// Lower case, with settings.json's _ - . read as spaces, so "cell_rounding"
// finds "Cell rounding". Keeps the length, so spans index the original text: a
// letter whose lower case is longer ("İ") stays as it is.
const fold = (s) => s.replace(/[\s\S]/g, (c) => { const l = c.toLowerCase(); return l.length === 1 ? l : c; }).replace(/[_\-.]/g, " ");

/** The typed words to look for; none while nothing is typed. */
export function searchWords(query) {
  return fold(query).split(/\s+/).filter(Boolean);
}

// Whether one typo (a letter added, dropped or changed, or two swapped) makes
// `a` into `b`.
function oneTypo(a, b) {
  if (Math.abs(a.length - b.length) > 1 || a === b) return a === b;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const rest = (x, y) => a.slice(x) === b.slice(y);
  return rest(i + 1, i + 1) || rest(i + 1, i) || rest(i, i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && rest(i + 2, i + 2));
}

/**
 * Where `word` (from searchWords) falls in `text`: [start, end], or null. Anywhere
 * as typed (a prefix or a substring); with `typos`, words of four letters or more
 * also find a whole word of the text one typo away that starts with the same
 * letter ("roundng" finds "rounding", "sound" doesn't find "round").
 */
export function wordSpan(word, text, typos) {
  const t = fold(text);
  const at = t.indexOf(word);
  if (at >= 0) return [at, at + word.length];
  if (!typos || word.length < 4) return null;
  for (const m of t.matchAll(/[a-z0-9]+/g)) {
    if (m[0][0] === word[0] && oneTypo(word, m[0])) return [m.index, m.index + m[0].length];
  }
  return null;
}

/**
 * How a setting matches `words`: every word must fall in its title, its keys
 * (settings.json names), its description or its section's heading. The spans
 * to mark per field, or null. Titles and keys forgive a typo; the longer
 * descriptions only match as typed, where a typo would find too much.
 */
export function matchSetting(words, entry) {
  if (!words.length) return null;
  const spans = { title: [], about: [], keys: entry.keys.map(() => []) };
  for (const w of words) {
    let hit = false;
    const mark = (list, span) => { if (span) { list.push(span); hit = true; } };
    mark(spans.title, wordSpan(w, entry.title, true));
    entry.keys.forEach((k, i) => mark(spans.keys[i], wordSpan(w, k, true)));
    mark(spans.about, entry.about ? wordSpan(w, entry.about, false) : null);
    if (!hit && !(entry.heading && wordSpan(w, entry.heading, false))) return null;
  }
  return spans;
}

/** `text` cut into [piece, marked] runs by `spans`, overlaps merged. */
export function markRuns(text, spans) {
  const lit = new Array(text.length).fill(false);
  for (const [a, b] of spans) for (let i = a; i < b && i < text.length; i++) lit[i] = true;
  const runs = [];
  for (let i = 0; i < text.length; i++) {
    const last = runs[runs.length - 1];
    if (last && last[1] === lit[i]) last[0] += text[i];
    else runs.push([text[i], lit[i]]);
  }
  return runs;
}

// Selection ---------------------------------------------------------------

const SELECTED_ALPHA = 0.16;
const SELECTED_RING_ALPHA = 0.5;
const INACTIVE_ALPHA = 0.1;
const INACTIVE_RING_ALPHA = 0.25;
const HOVER_ALPHA = 0.04;
const MIN_CONTRAST = 4.5;

const rgbOf = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const hexOf = (rgb) => `#${rgb.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;

/** `fg` laid `alpha` of the way over `bg`, opaque (#rrggbb; any alpha of their own dropped). */
export function over(fg, bg, alpha) {
  const [a, b] = [rgbOf(fg), rgbOf(bg)];
  return hexOf(a.map((v, i) => b[i] + (v - b[i]) * alpha));
}

/** WCAG contrast ratio between two colors. */
export function contrast(a, b) {
  const lum = (hex) => {
    const [r, g, bl] = rgbOf(hex).map((v) => (v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** A color in OKLCH: [lightness 0..1, chroma, hue in degrees]. */
export function oklch(hex) {
  const [r, g, b] = rgbOf(hex).map((v) => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const [L, A, B] = [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
  return [L, Math.hypot(A, B), ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360];
}

/** "warm", "neutral" or "cool": how a theme's background reads. */
export function themeTemperature(background) {
  const [, chroma, hue] = oklch(background);
  if (chroma < NEUTRAL_CHROMA) return "neutral";
  return hue >= WARM_FROM || hue < WARM_TO ? "warm" : "cool";
}

/** "soft", "standard" or "high": how hard a theme's text stands off its background. */
export function themeContrast(foreground, background) {
  const [fg, bg] = [oklch(foreground)[0], oklch(background)[0]];
  const gap = Math.abs(fg - bg);
  if (gap >= HIGH_GAP || fg >= 1 - NEAR_EXTREME) return "high";
  return gap < SOFT_GAP ? "soft" : "standard";
}

const HEX_COLOR = /^#[0-9a-f]{6}([0-9a-f]{2})?$/i;
const lookMemo = new Map();
/**
 * A theme's look tags from its card colours: { temperature, contrast }, each
 * null when the colour it reads is missing. Kept per colour pair, since the
 * Themes page asks again on every draw.
 */
export function themeLook(colors) {
  const [bg, fg] = [colors?.background, colors?.terminal_foreground];
  const key = `${bg}|${fg}`;
  let look = lookMemo.get(key);
  if (!look) {
    const ok = (c) => typeof c === "string" && HEX_COLOR.test(c);
    look = { temperature: ok(bg) ? themeTemperature(bg) : null, contrast: ok(bg) && ok(fg) ? themeContrast(fg, bg) : null };
    lookMemo.set(key, Object.freeze(look));
  }
  return look;
}

/**
 * How a selected row, tab, chip or card draws: `fill` the accent (or ring) at
 * a sixth over the dialog, `text` the accent moved toward the foreground until
 * it reads at 4.5:1 on that fill, `ring` its border. In a window that isn't
 * active, a neutral grey with foreground text instead.
 */
export function tonal(t, active) {
  const bg = t.popover ?? t.background;
  if (!active) return { fill: over(t.foreground, bg, INACTIVE_ALPHA), text: t.foreground, ring: over(t.foreground, bg, INACTIVE_RING_ALPHA) };
  const accent = t.accent ?? t.ring;
  const fill = over(accent, bg, SELECTED_ALPHA);
  let text = hexOf(rgbOf(accent));
  for (let k = 0.1; contrast(text, fill) < MIN_CONTRAST && k <= 1.001; k += 0.1) text = over(t.foreground, accent, k);
  return { fill, text, ring: over(accent, bg, SELECTED_RING_ALPHA) };
}

/** A pointer over something not selected: the foreground at a whisper, never the accent. */
const hoverFill = (t) => over(t.foreground, t.popover ?? t.background, HOVER_ALPHA);

export default class Settings extends View {
  init(_props, cx) {
    this.section = pageFor(props()?.section);
    const open = shared(OPEN_GROUPS);
    this.open = new Set([...(Array.isArray(open) ? open : []), groupOf(this.section)]);
    // The Themes page: the slot being picked for, the source shown, a filter
    // on names, and what the grid last scrolled to the current theme for.
    const s = settings();
    this.themeSlot = s.theme === s.theme_light && s.theme !== s.theme_dark ? "light" : "dark";
    this.themeSource = null;
    // Look chips: one temperature and one contrast at most, null for any.
    this.themeLooks = { temperature: null, contrast: null };
    this.themeFilter = "";
    this.themesClosed = new Set();
    this.themeScroll = VirtualListScrollHandle.new();
    this.themeScrolledFor = null;
    this.themeInput = InputState.new({ placeholder: "Filter themes" });
    this.themeInput.on("change", (_e, cx) => { this.themeFilter = this.themeInput.value(); cx.notify(); });
    this.themeInput.on("focus", (_e, cx) => { this.themeInputFocused = true; cx.notify(); });
    this.themeInput.on("blur", (_e, cx) => { this.themeInputFocused = false; cx.notify(); });
    this.picking = null; // "font" | "ui_font" | "wsl" while its list is open
    this.filter = "";
    this.fontInput = InputState.new({ placeholder: "Type to search fonts" });
    this.fontInput.on("change", (_e, cx) => { this.filter = this.fontInput.value(); cx.notify(); });
    this.renameInput = InputState.new();
    this.renameInput.on("focus", (_e, cx) => { this.renameFocused = true; cx.notify(); });
    this.renameInput.on("blur", (_e, cx) => { this.renameFocused = false; cx.notify(); });
    this.renameInput.on("change", (_e, cx) => { if (this.machineEdit?.action === "rename") this.machineEdit.name = this.renameInput.value(); cx.notify(); });
    this.renameInput.on("submit", (_e, cx) => {
      const edit = this.machineEdit;
      if (edit?.action === "rename") this.machineAction(edit.machine, "rename", cx, edit.name);
    });
    this.person = {};
    this.raw = null;
    this.previews = Object.create(null);
    this.previewsOf = "";
    this.layoutFile = null; // the shown layout's file: { name, tree }
    this.layoutTitles = Object.create(null);
    this.showData = false;
    this.machineList = null;
    this.machineLoading = false;
    this.machineError = null;
    this.machineBusy = {};
    this.machineResults = {};
    this.machineEdit = null;
    this.machineNotice = null;
    // Search: the typed words, an index of every page's settings (built again
    // only when what the pages draw from changes), and what the words match.
    this.query = "";
    this.words = [];
    this.place = { page: this.section, heading: "" };
    this.index = null;
    this.matched = null;
    this.modInputStates();
    this.searchInput = InputState.new({ placeholder: "Search settings" });
    this.searchInput.on("change", (_e, cx) => { this.setQuery(this.searchInput.value(), false); cx.notify(); });
    this.searchInput.on("focus", (_e, cx) => { this.searchFocused = true; cx.notify(); });
    this.searchInput.on("blur", (_e, cx) => { this.searchFocused = false; cx.notify(); });
    this.wslDistros = [];
    this.wslListError = null;
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.spawn(async (cx) => {
      await this.load(true);
      if (this.section === "machines") await this.loadMachines();
      cx.notify();
    });
    // Settings is a window that stays open: app.settings raises it and says "focus", or
    // "section:<id>" to show that page.
    cx.spawn(async (cx) => {
      for (let command; (command = await nextCommand()); ) this.command(command, cx);
    });
    // After "Check now": follow the look (the answer comes from the app), then
    // "Up to date" for a moment.
    cx.timer.every(300, (cx) => {
      if (!this.asked) return;
      if (updates().checking) this.asked = Date.now();
      else if (Date.now() - this.asked >= 3000) this.asked = null;
      cx.notify();
    });
    cx.timer.every(3000, (cx) => {
      if (this.section === "layout") {
        // The layout file may change under us (an agent, an editor).
        cx.spawn(async (cx) => {
          if (await this.loadLayoutFile()) cx.notify();
        });
        return;
      }
      if (this.section !== "machines" || window()?.visible === false || this.herdBusy || Object.keys(this.machineBusy).length) return;
      cx.spawn(async (cx) => {
        await this.loadMachines();
        cx.notify();
      });
    });
  }

  file() {
    return `${appHome()}/settings.json`;
  }

  // Each layout file may name itself and a picture of itself.
  loadPreviews(names, cx) {
    const key = names.join("\n");
    this.previewsOf = key;
    cx.spawn(async (cx) => {
      const previews = Object.create(null);
      const titles = Object.create(null);
      for (const name of names) {
        try {
          const { title, preview } = JSON.parse((await readTextFile(`${appHome()}/layouts/${name}.json`)) ?? "{}");
          if (typeof preview === "string" && preview) previews[name] = preview;
          if (typeof title === "string" && title.trim()) titles[name] = title.trim();
        } catch {}
      }
      if (this.previewsOf !== key) return;
      this.previews = previews;
      this.layoutTitles = titles;
      cx.notify();
    });
  }

  // `broken`: settings.json doesn't parse (mid-edit), or isn't an object, so
  // nothing may be written over it.
  // `syncFields`: put settings.json's mod text settings in their fields (on opening;
  // not on a save's re-read, which would undo what a field is writing).
  async load(syncFields = false) {
    this.raw = await readTextFile(this.file());
    try {
      const person = this.raw ? JSON.parse(this.raw) : {};
      this.broken = !person || typeof person !== "object" || Array.isArray(person);
      this.person = this.broken ? {} : person;
    } catch {
      this.person = {};
      this.broken = true;
    }
    if (!syncFields) return;
    for (const { mod, key, spec } of modTextSettings()) {
      const id = `${mod}.${key}`;
      const now = String(modValue(mod, key, spec, this.modWritten) ?? "");
      const input = this.modInputs[id];
      if (input && this.modFocused !== id && input.value() !== now) input.set_value(now);
    }
  }

  // A field for each mod text setting, by `<mod>.<key>`: previewed live, written
  // on Enter or leaving it. Made in init (input state can't be made while rendering).
  modInputStates() {
    if (this.modInputs) return;
    this.modInputs = {};
    for (const { mod, key, spec } of modTextSettings()) {
      const id = `${mod}.${key}`;
      const input = (this.modInputs[id] = InputState.new({ placeholder: spec.default ? String(spec.default) : "Off" }));
      input.set_value(String(modValue(mod, key, spec, this.modWritten) ?? ""));
      input.on("change", (_e, cx) => cx.notify());
      input.on("focus", (_e, cx) => { this.modFocused = id; cx.notify(); });
      input.on("blur", (_e, cx) => { if (this.modFocused === id) this.modFocused = null; this.setModValue(mod, key, spec, input.value(), cx); });
      input.on("submit", (_e, cx) => this.setModValue(mod, key, spec, input.value(), cx));
    }
  }

  // Writes one mod setting, unless it already holds `value`.
  setModValue(mod, key, spec, value, cx) {
    if (JSON.stringify(value) === JSON.stringify(modValue(mod, key, spec, this.modWritten))) return cx.notify();
    try {
      const now = setModSetting(key, toWrite(spec, value), mod);
      if (now && typeof now === "object") (this.modWritten ??= {})[mod] = { values: now, at: Date.now() };
    } catch (e) { notify({ title: "Not saved to settings.json", body: String(e?.message ?? e), level: "error" }); }
    cx.notify();
  }

  // Changes settings.json the way an agent would: read, change, write back
  // only if nobody changed it meanwhile (else read again and redo). Says so
  // when it couldn't. One save at a time, in click order: each reads what the
  // one before it wrote.
  change(edit, cx) {
    cx.spawn(async (cx) => {
      const pending = (this.pendingSave ?? Promise.resolve()).then(() => this.save(edit));
      this.pendingSave = pending;
      const failed = await pending;
      if (this.pendingSave === pending) this.pendingSave = null;
      if (failed) notify({ ...failed, level: "error" });
      cx.notify();
    });
  }

  // The toast saying why `edit` wasn't written, or null once it is.
  async save(edit) {
    let error;
    for (let attempt = 0; attempt < 3; attempt++) {
      let next;
      try {
        await this.load();
        if (this.broken) return { title: "settings.json has errors: fix it first" };
        next = JSON.parse(JSON.stringify(this.person));
        edit(next);
      } catch (e) {
        return { title: "Cannot read settings.json", body: String(e?.message ?? e) };
      }
      try {
        await writeTextFile(this.file(), JSON.stringify(next, null, 2) + "\n", this.raw);
        this.person = next;
        return null;
      } catch (e) {
        error = e;
      }
    }
    return { title: "Not saved to settings.json", body: String(error?.message ?? error) };
  }

  // The shown layout's file as written, to tell its values from clicks on
  // them; null when it can't be read or doesn't parse. True when it changed
  // since the last read, so an unchanged file costs no redraw.
  async loadLayoutFile() {
    const name = shared("layout") ?? "main";
    let raw;
    try {
      raw = await readTextFile(`${appHome()}/layouts/${name}.json`);
    } catch (e) {
      // Kept as text so the same failure compares equal next time (no parse).
      raw = `\u0000${e?.message ?? e}`;
    }
    if (this.layoutFile?.name === name && this.layoutFile.raw === raw) return false;
    let tree = null;
    try {
      tree = raw ? JSON.parse(raw) : null;
    } catch {}
    // No tree: Herdr shows its shipped stand-in. It takes layout.spacing for
    // a missing file but refuses it for one it can't read or parse.
    this.layoutFile = { name, raw, missing: raw === null, tree: tree && typeof tree === "object" && !Array.isArray(tree) ? tree : null };
    return true;
  }

  // One timer, only while a step is pending: once the newest one expires,
  // whatever layoutSpacing() hasn't shown (a refused layout.spacing) goes.
  settleLater(cx) {
    this.spacingTimer?.cancel();
    this.spacingTimer = null;
    if (Object.keys(this.spacingPending ?? {}).length === 0) return;
    this.spacingTimer = cx.timer.after(SPACING_PENDING_MS + 50, (cx) => {
      this.spacingTimer = null;
      if (settlePending(this.spacingPending, spacingOf(layoutSpacing()), Date.now())) cx.notify();
      this.settleLater(cx);
    });
  }

  close() {
    closeOverlay(props().overlay);
  }

  // What app.settings sends the open window: "focus", or "section:<id>" (an app.settings section).
  command(command, cx) {
    if (command.startsWith("section:")) this.go(pageFor(command.slice("section:".length)), cx);
    else if (command === "focus") this.handle.focus();
    else return;
    this.reload(cx);
  }

  // settings.json again: it may have changed while the window stayed open behind others.
  // After any save in flight, so the read can't show the file from before it.
  reload(cx) {
    cx.spawn(async (cx) => {
      await this.pendingSave;
      await this.load(true);
      cx.notify();
    });
  }

  // Esc backs out one step: a picker, a rename or a confirmation, a device's page, then the window.
  dismiss(cx) {
    if (this.picking) this.picking = null;
    else if (this.machineEdit || this.herdConfirm || this.herdFailed === leaveKey) {
      this.machineEdit = null;
      this.herdConfirm = null;
      this.cancelHerdLeave();
    } else if (this.herdDevice) {
      this.herdDevice = null;
      this.herdError = null;
    } else return this.close();
    this.handle.focus();
    cx.notify();
  }

  // Add a machine is a dialog of its own: Settings closes, and its back button opens Your herd again.
  openMachineAdd(tab, herdSsh) {
    const { width } = globalThis.window.viewport_size();
    this.close();
    openOverlay({
      mod: "machine-add", kind: "dialog", modal: true,
      width: Math.min(920, Math.max(1, width / settings().zoom - 24)),
      props: { from: "settings", tab, herdSsh },
    });
  }

  // Search ---------------------------------------------------------------

  setQuery(query, toInput = true) {
    this.query = query;
    this.words = searchWords(query);
    if (toInput && this.searchInput.value() !== query) {
      this.searchInput.set_value(query);
      const end = encodeURIComponent(query).replace(/%[0-9A-F]{2}/g, "_").length;
      this.searchInput.set_selected_range({ start: end, end });
    }
  }

  // True while the pages draw as search results (not while the index is built).
  filtering() {
    return this.words?.length > 0 && !this.indexing;
  }

  // Every page's settings, from the pages themselves: what row() and block() see.
  buildIndex(t, cx) {
    // Pages not opened yet haven't read what they list: read it now, and index
    // again once it's here (results() sees the list change).
    if (this.machineList === null && !this.machineLoading && !this.machineError) cx.spawn(async (cx) => { await this.loadMachines(); cx.notify(); });
    this.index = new Map();
    this.indexing = true;
    try {
      for (const p of PAGES) {
        this.place = { page: p.id, heading: "" };
        this.page(p.id, t, cx);
      }
    } finally {
      this.indexing = false;
    }
    this.indexStale = false;
    this.matched = null;
  }

  page(id, t, cx) {
    if (id.startsWith("mod:")) return this.modPage(t, id.slice("mod:".length));
    switch (id) {
      case "themes": return this.themesPage(t);
      case "layout": return this.layoutPage(t, cx);
      case "window": return this.windowPage(t);
      case "panes": return this.panes(t);
      case "cursor": return this.cursorPage(t);
      case "zoom":
      case "fonts":
      case "grid":
      case "rendering": return this.text(t, id);
      case "keyboard": return this.keyboard(t);
      case "mouse": return this.followsMouse(t);
      case "activity": return this.activity(t);
      case "alerts": return this.alerts(t);
      case "machines": return this.machines(t);
      case "privacy": return this.privacy(t);
      default: return this.updates(t);
    }
  }

  // Every page with a match, each showing only its matches under their headings.
  results(t, cx) {
    // What the pages draw from: descriptions and conditional rows follow it (an
    // update check, a theme's panels, a mod's settings: reading them here also redraws search
    // when only they change), so a change means a new index.
    const from = JSON.stringify([settings(), updates(), telemetry(), layoutSpacing(), this.person, this.machineList, this.herd, this.layoutFile?.name, this.layoutFile?.raw, MOD_SCHEMAS.map((m) => modSettings(m.mod))]);
    if (!this.index || this.indexStale || from !== this.indexedFrom) this.buildIndex(t, cx);
    this.indexedFrom = from;
    const m = this.match();
    const found = PAGES.filter((p) => m.pages.has(p.id));
    if (!found.length) {
      return v_flex()
        .id("st-none")
        .w_full()
        .pt(48)
        .gap(6)
        .items_center()
        .child(div().text_size(14).text_color(t.foreground).child("No settings match"))
        .child(div().text_size(12.5).text_color(t.dim).child(`Nothing has “${this.query.trim()}” in its name, description or settings.json key.`));
    }
    return v_flex()
      .w_full()
      .children(
        found.map((p) => {
          const g = GROUPS.find((g) => g.id === p.group);
          this.place = { page: p.id, heading: "" };
          return v_flex()
            .w_full()
            .pb(22)
            .child(
              h_flex()
                .id(`st-found-${p.id}`)
                .gap(8)
                .pb(10)
                .items_center()
                .cursor_pointer()
                .tooltip(`Open ${p.title}`)
                .on_click((_e, cx) => this.go(p.id, cx))
                .child(svg(I(g.icon)).size(14).text_color(t.accent))
                .child(div().text_size(15).font_semibold().text_color(t.foreground).child(`${g.title} › ${p.title}`)),
            )
            .child(this.page(p.id, t, cx));
        }),
      );
  }

  // Shows page `id`, leaving any search, with its group open.
  go(id, cx) {
    this.setQuery("");
    this.section = id;
    if (!this.open.has(groupOf(id))) this.toggleGroup(groupOf(id));
    this.themeScrolledFor = null;
    this.picking = null;
    this.machineEdit = null;
    this.herdConfirm = null;
    this.herdDevice = null;
    this.handle.focus();
    if (id === "machines") cx.spawn(async (cx) => { await this.loadMachines(); cx.notify(); });
    // The layout file may have changed while another page showed.
    if (id === "layout") cx.spawn(async (cx) => { if (await this.loadLayoutFile()) cx.notify(); });
    cx.notify();
  }

  // Opens or closes group `id`, remembered for the next time Settings opens.
  toggleGroup(id) {
    if (!this.open.delete(id)) this.open.add(id);
    setShared(OPEN_GROUPS, GROUPS.map((g) => g.id).filter((g) => this.open.has(g)));
  }

  // A key typed with nothing focused that takes keys (no field, no list) starts
  // a search with it.
  typesIntoSearch(e) {
    const m = e.modifiers ?? {};
    const c = e.key_char;
    if (this.searchFocused || this.picking || this.renameFocused || this.machineEdit || this.modFocused || this.themeInputFocused) return false;
    // Option types characters on macOS; elsewhere Alt is a shortcut.
    if (m.control || m.platform || m.function || (m.alt && window()?.platform !== "macos")) return false;
    if (typeof c !== "string" || c.length !== 1 || c < " " || c === "\u007f") return false;
    return !(c === " " && !this.query);
  }

  // What the words match in the index, once per change of words or index.
  match() {
    const q = this.words.join(" ");
    if (this.matched?.q === q && this.matched.index === this.index) return this.matched;
    const spans = new Map();
    const headings = new Set();
    const pages = new Map();
    for (const e of this.index.values()) {
      const hit = matchSetting(this.words, e);
      spans.set(e.id, hit);
      if (hit) {
        headings.add(`${e.page}|${e.heading}`);
        pages.set(e.page, (pages.get(e.page) ?? 0) + 1);
      }
    }
    this.matched = { q, index: this.index, spans, headings, pages };
    return this.matched;
  }

  // While searching, how a setting matches: its spans, or false to hide it;
  // null otherwise. Building the index records it instead.
  searchHit(title, about, keys) {
    if (!this.words?.length) return null;
    const { page, heading } = this.place;
    const id = `${page}|${heading}|${title}`;
    const entry = { id, page, heading, title, about: typeof about === "string" ? about : "", keys: [keys ?? []].flat().filter(Boolean) };
    if (this.indexing) {
      this.index.set(id, entry);
      return null;
    }
    const m = this.match();
    if (m.spans.has(id)) return m.spans.get(id) ?? false;
    // Shown since the index was built: matched here, indexed with the next build.
    const hit = matchSetting(this.words, entry);
    m.spans.set(id, hit);
    this.indexStale = true;
    return hit ?? false;
  }

  // A piece of a page that isn't a row (a picker, a list) but is a setting:
  // search finds it by `title`, `about` and `keys`, and shows it unmarked.
  block(title, about, keys, el) {
    return this.searchHit(title, about, keys) === false ? hidden() : el;
  }

  // Notes and spacing between settings: not shown in search results.
  plain(el) {
    return this.filtering() ? hidden() : el;
  }

  // Text with `spans` marked. `wrap`: it may run over lines, so each word is its
  // own piece and lines break between them. Marks tint the background only, so
  // nothing moves as they change.
  marked(t, text, spans, wrap) {
    const piece = ([s, lit]) => div().child(s).when(lit, (el) => el.bg(t.accent.length === 7 ? `${t.accent}40` : t.raised).rounded(2));
    const runs = markRuns(text, spans);
    if (!wrap) return h_flex().children(runs.map(piece));
    const words = [[]];
    for (const [s, lit] of runs) {
      s.split(/( )/).forEach((part) => {
        if (part === " ") words.push([]);
        else if (part) words[words.length - 1].push([part, lit]);
      });
    }
    return h_flex().flex_wrap().children(words.filter((w) => w.length).map((w) => h_flex().mr(3.5).children(w.map(piece))));
  }

  // A row as a search result: its matches marked, and the settings.json names
  // it writes.
  foundRow(t, title, about, control, keys, hit) {
    return h_flex()
      .w_full()
      .min_h(52)
      .px(16)
      .py(12)
      .gap(12)
      .items_center()
      .flex_wrap()
      .child(
        v_flex()
          .flex_grow(1)
          .flex_basis(130)
          .min_w(0)
          .gap(3)
          .child(div().text_size(13.5).text_color(t.foreground).child(this.marked(t, title, hit.title, false)))
          .when(Boolean(about), (el) => el.child(div().text_size(12).line_height("17px").text_color(t.muted).child(typeof about === "string" ? this.marked(t, about, hit.about, true) : about)))
          .when(keys.length > 0, (el) =>
            el.child(h_flex().gap(8).flex_wrap().children(keys.map((k, i) => div().font_family(DEFAULT_FONT).text_size(11.5).text_color(t.muted).child(this.marked(t, k, hit.keys[i], false)))))),
      )
      .child(div().flex_none().max_w_full().child(control));
  }

  // A group (a heading over a card of settings) that search filters: `rows`
  // builds them once the heading is known, so each is indexed under it. While
  // searching it shows only its matching rows, without the caption, and
  // nothing when none match.
  cardGroup(t, title, rows, caption) {
    (this.place ??= { page: this.section, heading: "" }).heading = title;
    if (this.filtering() && !this.matched.headings.has(`${this.place.page}|${title}`)) return hidden();
    const shown = rows().filter(shows);
    if (!shown.length) return hidden();
    return this.group(t, title, shown, this.filtering() ? null : caption);
  }

  // A page's groups, spaced as upstream's pages space theirs; hidden ones take no room.
  stack(children) {
    return v_flex().w_full().gap(26).children(children.filter(shows));
  }

  // Pieces ---------------------------------------------------------------

  heading(t, text, count) {
    return h_flex().items_center().gap(6).px(2).pb(8).text_size(13).font_semibold().text_color(t.foreground)
      .child(text)
      .when(count !== undefined, (el) => el.child(div().text_color(t.muted).font_medium().child(String(count))));
  }

  caption(t, text) {
    return div().px(2).pt(8).text_size(12).line_height("17px").text_color(t.muted).child(text);
  }

  rows(t, rows) {
    return v_flex().w_full().children(rows.filter(shows).map((row, i) => i ? row.border_t(1).border_color(t.border) : row));
  }

  card(t, rows) {
    return this.rows(t, rows).rounded(11).border_1().border_color(t.border).bg(t.surface);
  }

  group(t, title, rows, caption) {
    return v_flex().w_full()
      .child(this.heading(t, title))
      .child(this.card(t, rows))
      .when(Boolean(caption), (el) => el.child(this.caption(t, caption)));
  }

  // One setting: what it is on the left, the control on the right. `keys`: the
  // settings.json names it writes, which search finds and shows.
  row(t, title, about, control, keys) {
    const hit = this.searchHit(title, about, keys);
    if (hit === false) return hidden();
    if (hit) return this.foundRow(t, title, about, control, [keys ?? []].flat().filter(Boolean), hit);
    return h_flex()
      .w_full()
      .min_h(52)
      .px(16)
      .py(12)
      .gap(12)
      .items_center()
      .flex_wrap()
      .child(
        v_flex()
          .flex_grow(1)
          .flex_basis(130)
          .min_w(0)
          .gap(3)
          .child(div().text_size(13.5).text_color(t.foreground).child(title))
          .when(Boolean(about), (el) => el.child(div().text_size(12).line_height("17px").text_color(t.muted).child(about))),
      )
      .child(div().flex_none().max_w_full().child(control));
  }

  button(t, id, label, onClick) {
    return div()
      .id(id)
      .px(12)
      .py(5)
      .rounded(7)
      .border_1()
      .border_color(t.border)
      .bg(t.raised)
      .cursor_pointer()
      .text_size(13)
      .text_color(t.foreground)
      .hover((s) => s.bg(t.hover))
      .on_click(onClick)
      .child(label);
  }

  // − value +
  stepper(t, id, value, onMinus, onPlus) {
    const b = (k, label, f) =>
      div()
        .id(`${id}-${k}`)
        .w(28)
        .h(28)
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .text_size(15)
        .text_color(t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click(f)
        .child(label);
    return h_flex()
      .items_center()
      .rounded(7)
      .border_1()
      .border_color(t.border)
      .bg(t.raised)
      .overflow_hidden()
      .child(b("minus", "\u2212", onMinus))
      .child(div().w(54).text_size(13).text_color(t.foreground).flex().justify_center().child(value))
      .child(b("plus", "+", onPlus));
  }

  toggle(t, id, on, onClick) {
    return div()
      .id(id)
      .w(36)
      .h(20)
      .rounded(10)
      .p(2)
      .cursor_pointer()
      .bg(on ? t.accent : t.hover)
      .flex()
      .when(on, (el) => el.justify_end())
      .on_click(onClick)
      .child(div().w(16).h(16).rounded(8).bg(on ? t.accent_foreground : t.muted));
  }

  // Look -----------------------------------------------------------------

  // A small drawing of each layout, in the theme's colors (as the welcome draws them).
  preview(t, name) {
    const row = () => div().flex().flex_row();
    const col = () => div().flex().flex_col();
    const term = (bg = t.background, edge = t.border) => div().flex_1().rounded(2).bg(bg).border_1().border_color(edge);
    const line = (w, c = t.dim) => div().h(3).w(w).flex_none().rounded(2).bg(c);
    const lines = (n, c) => col().gap(4).p(5).children([...Array(n)].map((_, i) => line(i % 2 ? 22 : 32, c)));
    const frame = (el) => el.size_full().rounded(6).overflow_hidden().border_1().border_color(t.border).bg(t.surface);
    if (name === "main")
      return frame(row()).bg(t.chrome)
        .child(col().w(36).child(lines(4)))
        .child(col().flex_1().min_w(0).pr(5).pb(6)
          .child(row().h(14).items_end().gap(4).pl(8)
            .child(div().w(24).h(10).rounded_t(3).bg(t.background))
            .child(line(14).self_center()))
          .child(row().flex_1().rounded(3).overflow_hidden().bg(t.background)
            .child(col().flex_1().border_r(1).border_color(t.border).child(lines(2)))
            .child(col().flex_1().child(lines(2)))));
    if (name === "terminals") {
      const card = () => col().flex_1().rounded(4).border_1().border_color("#2c2f34").bg("#17191c").child(row().h(7).px(3).items_center().border_b(1).border_color("#25282c").child(line(14, "#5d6168")));
      return frame(col())
        .bg("#131619")
        .p(4)
        .gap(4)
        .child(row().h(10).gap(3).p(1).rounded(4).bg("#1d1f22").child(div().w(30).rounded(3).bg("#34373c").border_1().border_color("#4a4d53")).child(div().w(30)))
        .child(row().flex_1().gap(4).child(card()).child(card()));
    }
    // A layout of the person's own: a plain frame.
    return frame(col()).child(row().h(11).border_b(1).border_color(t.border)).child(row().flex_1().p(4).child(term()));
  }

  pickerTile(t, selected) {
    return v_flex().gap(4).p(3).rounded(8).border_2()
      .border_color(selected ? t.accent : "#00000000")
      .cursor_pointer()
      .hover((s) => s.bg(t.hover));
  }

  layoutTitle(name) {
    return this.layoutTitles?.[name] || (Object.hasOwn(LOOKS, name) ? LOOKS[name] : name);
  }

  layoutThumbnail(t, name, height) {
    const preview = this.previews[name];
    return div().w_full().h(height).overflow_hidden()
      .child(preview ? image(preview).w_full().h(height).rounded(6).border_1().border_color(t.border) : this.preview(t, name));
  }

  layoutTile(t, name, selected, title) {
    return this.pickerTile(t, selected)
      .id(`st-l-${name}`)
      .role("button")
      .accessibility_label(selected ? `${title}, in use` : title)
      .tooltip(title)
      .on_click((_e, cx) => {
        run("layout.switch", { name });
        cx.notify();
      });
  }

  layoutPicker(t, cx) {
    const current = shared("layout") ?? "main";
    // Shipped looks in the welcome's order, then the person's own; new files show up by themselves.
    const shipped = Object.keys(LOOKS);
    const rank = (n) => (shipped.includes(n) ? shipped.indexOf(n) : shipped.length);
    const names = [...layouts()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    const details = names.includes(current) ? names : [...names, current];
    if (details.join("\n") !== this.previewsOf) this.loadPreviews(details, cx);
    const others = names.filter((name) => name !== current);
    const title = layout()?.title?.trim() || this.layoutTitle(current);
    const options = this.layoutOptionRows(t);
    const active = h_flex().w_full().px(16).py(14).gap(16).items_center().flex_wrap()
      .child(this.layoutTile(t, current, true, title).w(162).max_w_full().child(this.layoutThumbnail(t, current, 86)))
      .child(v_flex().flex_grow(1).flex_basis(125).min_w(0).gap(5)
        .child(h_flex().items_center().flex_wrap().gap(8)
          .child(div().text_size(15).font_semibold().text_color(t.foreground).child(title))
          .child(div().px(7).py(2).rounded(6).bg(t.hover).text_size(11).font_medium().text_color(t.accent).child("In use")))
        .when(!options, (el) => el.child(div().text_size(12).text_color(t.muted).child("This layout has no options."))));
    return v_flex().w_full().gap(26)
      .child(this.group(t, "Layout", options ? [active, options] : [active]))
      .when(others.length > 0, (el) => el.child(v_flex().w_full()
        .child(this.heading(t, "Other layouts", others.length))
        .child(h_flex().w_full().flex_wrap().gap(6)
          .children(others.map((name) => {
            const title = this.layoutTitle(name);
            return this.layoutTile(t, name, false, title)
              .w(98)
              .max_w_full()
              .child(this.layoutThumbnail(t, name, 50))
              .child(div().w_full().truncate().text_size(12).text_color(t.muted).child(title));
          })))));
  }

  layoutOptionRows(t) {
    const shown = layout();
    const unavailable = unavailableLayoutOptions();
    const entries = Object.entries(shown?.options ?? {}).filter(([, option]) => option.kind === "switch" || option.kind === "choice");
    if (!entries.length) return null;

    const name = shared("layout");
    const title = shown.title?.trim() || this.layoutTitle(name);
    const active = layoutOptions();
    const change = (key, edit, cx) => this.change((p) => {
      const layouts = p.layouts;
      const previous = layouts && Object.hasOwn(layouts, name) ? layouts[name] : undefined;
      const ensureMap = (object, path) => {
        if (object !== undefined && (!object || typeof object !== "object" || Array.isArray(object)))
          throw new Error(`${path} must be an object`);
      };
      ensureMap(layouts, "layouts");
      ensureMap(previous, `layouts.${name}`);
      const saved = previous && Object.hasOwn(previous, key) ? previous[key] : undefined;
      p.layouts = { ...layouts, [name]: { ...previous, [key]: edit(saved) } };
    }, cx);

    const rows = entries.map(([key, option]) => {
      const id = `st-opt-${key}`;
      const value = Object.hasOwn(active, key) ? active[key] : option.default;
      const availability = Object.hasOwn(unavailable, key) ? unavailable[key] : null;
      const blocked = availability?.blocked ?? {};
      const missing = [...new Set(Object.values(blocked).flat())].join(", ");
      const description = [option.description, missing && `Requires mod: ${missing}.`].filter(Boolean).join(" ");
      const isSwitch = option.kind === "switch";
      const choose = (value, cx) => change(key, () => isSwitch ? value === "on" : value, cx);
      if (isSwitch && !availability) {
        const control = this.toggle(t, id, value, (_e, cx) => change(key, (saved) => !(typeof saved === "boolean" ? saved : option.default), cx));
        return this.row(t, option.label, description, control, `layouts.${name}.${key}`);
      }
      const choices = isSwitch ? [{ value: "off", label: "Off" }, { value: "on", label: "On" }] : option.choices;
      const control = this.layoutOptionPicker(t, id, choices, availability ? availability.active : value, choose, blocked);
      return this.row(t, option.label, description, control, `layouts.${name}.${key}`);
    });
    // While searching, no options header over options that don't match.
    if (this.filtering() && !rows.some(shows)) return null;
    return v_flex()
      .w_full()
      .child(h_flex().px(16).pt(10).gap(8).flex_wrap().items_center()
        .child(div().text_size(12).font_medium().text_color(t.muted).child(`${title} options`))
        .child(div().text_size(12).text_color(t.muted).child("Only affects this layout.")))
      .child(this.rows(t, rows));
  }

  layoutOptionPicker(t, id, choices, selected, choose, blocked) {
    return h_flex()
      .max_w(256)
      .flex_wrap()
      .p(2)
      .gap(2)
      .rounded(8)
      .border_1()
      .border_color(t.border)
      .bg(t.background)
      .children(
        choices.map(({ value, label }, index) => {
          const enabled = !Object.hasOwn(blocked, value);
          return div()
            .id(`${id}-${index}`)
            .max_w(240)
            .truncate()
            .tooltip(label)
            .px(12)
            .py(4)
            .rounded(6)
            .text_size(13)
            .when(selected === value, (el) => el.bg(t.raised).text_color(t.foreground).border_1().border_color(t.border))
            .when(selected !== value, (el) => el.text_color(enabled ? t.muted : t.dim))
            .when(enabled, (el) => el.cursor_pointer()
              .when(selected !== value, (el) => el.hover((s) => s.text_color(t.foreground)))
              .on_click((_e, cx) => choose(value, cx)))
            .child(label);
        }),
      );
  }

  // The app icon: a tile per built-in; an image file (set in settings.json) shows as its path.
  iconPicker(t) {
    const now = this.person.app_icon ?? "classic";
    const file = !APP_ICONS.some(([name]) => name === now);
    return v_flex()
      .gap(6)
      .items_end()
      .child(
        h_flex()
          .gap(6)
          .flex_wrap()
          .justify_end()
          .children(
            APP_ICONS.map(([name, label]) =>
              v_flex()
                .id(`st-icon-${name}`)
                .items_center()
                .gap(3)
                .p(4)
                .rounded(10)
                .border_2()
                .border_color(now === name ? t.accent : "#00000000")
                .cursor_pointer()
                .hover((s) => s.bg(t.raised))
                .on_click((_e, cx) =>
                  this.change((p) => {
                    if (name === "classic") delete p.app_icon;
                    else p.app_icon = name;
                  }, cx),
                )
                .child(image(`frame/settings/app-icons/${name}.png`).w(40).h(40))
                .child(div().text_size(11).text_color(now === name ? t.foreground : t.muted).child(label)),
            ),
          ),
      )
      .when(file, (el) => el.child(div().id("st-icon-file").text_size(11.5).text_color(t.dim).child(`Your file: ${now}`)));
  }

  // One of a few values; picking the first (the default) leaves it out of settings.json.
  // `now` and `write` read and write a value that isn't one of the choices as written; `pick` takes the click instead of settings.json.
  choicePicker(t, id, key, choices, { now: shown, write, pick } = {}) {
    const def = choices[0][0];
    const now = shown ?? this.person[key] ?? def;
    return h_flex()
      .p(2)
      .gap(2)
      .rounded(8)
      .border_1()
      .border_color(t.border)
      .bg(t.background)
      .children(
        choices.map(([value, label]) =>
          div()
            .id(`${id}-${label}`)
            .px(12)
            .py(4)
            .rounded(6)
            .text_size(13)
            .cursor_pointer()
            .when(now === value, (el) => el.bg(t.raised).text_color(t.foreground).border_1().border_color(t.border))
            .when(now !== value, (el) => el.text_color(t.muted).hover((s) => s.text_color(t.foreground)))
            .on_click((_e, cx) => pick ? pick(value, cx) :
              this.change((p) => {
                if (write) write(p, value);
                else if (value === def) delete p[key];
                else p[key] = value;
              }, cx),
            )
            .child(label),
        ),
      );
  }

  // A small window: its top row and bottom row of places, the chosen one the tonal pill,
  // each holding a toast-shaped bar on its edge and side. Its name underneath.
  toastPositionPicker(t) {
    const now = this.person.toast_position ?? TOAST_POSITION_DEFAULT;
    const sel = tonal(t, window()?.active !== false);
    const cell = ([value, label]) => {
      const on = now === value;
      const side = value.endsWith("left") ? "start" : value.endsWith("right") ? "end" : "center";
      return h_flex()
        .id(`st-tp-${value}`)
        .w(46)
        .h(24)
        .px(6)
        .py(4)
        .rounded(6)
        .border_1()
        .cursor_pointer()
        .when(value.startsWith("top"), (el) => el.items_start())
        .when(value.startsWith("bottom"), (el) => el.items_end())
        .when(side === "start", (el) => el.justify_start())
        .when(side === "center", (el) => el.justify_center())
        .when(side === "end", (el) => el.justify_end())
        .when(on, (el) => el.bg(sel.fill).border_color(sel.ring))
        .when(!on, (el) => el.border_color(t.background).hover((s) => s.bg(hoverFill(t))))
        .on_click((_e, cx) =>
          this.change((p) => {
            if (value === TOAST_POSITION_DEFAULT) delete p.toast_position;
            else p.toast_position = value;
          }, cx),
        )
        .child(div().w(16).h(5).rounded(2).bg(on ? sel.text : t.dim));
    };
    const label = (TOAST_POSITIONS.find(([v]) => v === now) ?? TOAST_POSITIONS.find(([v]) => v === TOAST_POSITION_DEFAULT))[1];
    return v_flex()
      .gap(4)
      .items_end()
      .child(
        v_flex()
          .p(2)
          .gap(10)
          .rounded(8)
          .border_1()
          .border_color(t.border)
          .bg(t.background)
          .child(h_flex().gap(2).children(TOAST_POSITIONS.slice(0, 3).map(cell)))
          .child(h_flex().gap(2).children(TOAST_POSITIONS.slice(3).map(cell))),
      )
      .child(div().id("st-tp-now").text_size(12).text_color(t.dim).child(label));
  }

  // One small toast per style, in the current theme's colours for that style, with the
  // chosen corners and level mark, the chosen style the tonal pill. Its name underneath.
  toastStylePicker(t) {
    const now = this.person.toast_style ?? "standard";
    const looks = toastLooks() ?? {};
    const styles = looks.styles ?? {};
    const sel = tonal(t, window()?.active !== false);
    // The corners and mark the chosen design draws for the person's own (toastLooks().takes).
    const drawn = looks.takes?.[this.person.toast_design ?? "card"];
    const radius = drawn?.radius ?? looks.radius?.[this.person.toast_corners] ?? looks.radius?.rounded ?? 8;
    const mark = drawn?.draws ?? this.person.toast_mark ?? "stripe";
    const cell = ([value, label]) => {
      const on = now === value;
      const c = styles[value] ?? t;
      const toast = h_flex()
        .w(58)
        .h(22)
        .gap(4)
        .items_center()
        .overflow_hidden()
        .rounded(radius / 2)
        .border_1()
        .border_color(c.toast_border)
        .bg(c.toast)
        .when(mark === "stripe", (el) => el.child(div().id(`st-ts-${value}-stripe`).w(2).h_full().flex_none().bg(c.toast_info)))
        .child(div().w(mark === "stripe" ? 1 : 4).flex_none())
        .when(mark !== "none", (el) => el.child(div().id(`st-ts-${value}-dot`).size(5).rounded(3).flex_none().bg(c.toast_info)))
        .child(div().w(22).h(3).rounded(1).bg(c.toast_foreground));
      return v_flex()
        .id(`st-ts-${value}`)
        .p(4)
        .gap(3)
        .items_center()
        .rounded(6)
        .border_1()
        .cursor_pointer()
        .when(on, (el) => el.bg(sel.fill).border_color(sel.ring))
        .when(!on, (el) => el.border_color(t.background).hover((s) => s.bg(hoverFill(t))))
        .on_click((_e, cx) => this.change((p) => writeOrDrop("toast_style", "standard")(p, value), cx))
        .child(toast)
        .child(div().text_size(11).text_color(on ? sel.text : t.dim).child(label));
    };
    return h_flex().p(2).gap(2).rounded(8).border_1().border_color(t.border).bg(t.background).children(TOAST_STYLES.map(cell));
  }

  // One small toast per design, in the current theme's colours for that design and the
  // chosen style (toastLooks().designs), the chosen one the tonal pill. Its name underneath.
  toastDesignPicker(t) {
    const now = this.person.toast_design ?? "card";
    const looks = toastLooks() ?? {};
    const designs = looks.designs ?? {};
    const sel = tonal(t, window()?.active !== false);
    const radius = (looks.radius?.[this.person.toast_corners] ?? looks.radius?.rounded ?? 8) / 2;
    const bar = (id, w, color) => div().id(id).w(w).h(3).rounded(1).flex_none().bg(color);
    const preview = (value, c) => {
      const box = (el) => el.id(`st-tg-${value}-toast`).items_center().overflow_hidden().border_1().border_color(c.toast_border).bg(c.toast);
      switch (value) {
        case "pill":
          return box(h_flex().w(46).h(14).px(6).gap(4).rounded(7)).child(div().size(5).rounded(3).flex_none().bg(c.toast_info)).child(bar(`st-tg-${value}-text`, 22, c.toast_foreground));
        case "terminal":
          return box(h_flex().w(58).h(22).px(4).gap(3))
            .font_family(looks.font_family ?? "monospace")
            .child(div().id(`st-tg-${value}-tag`).text_size(8).text_color(c.toast_info).child("[OK]"))
            .child(bar(`st-tg-${value}-text`, 18, c.toast_foreground));
        case "outline":
          return h_flex().id(`st-tg-${value}-toast`).w(58).h(22).px(6).gap(4).items_center().rounded(radius).border_1().border_color(c.toast_info).bg(c.toast_ghost ?? c.toast)
            .child(bar(`st-tg-${value}-text`, 26, c.toast_info));
        case "icon-card":
          return box(h_flex().w(58).h(26).px(4).gap(4).rounded(radius))
            .child(div().id(`st-tg-${value}-icon`).size(12).rounded(6).flex_none().bg(c.toast_info))
            .child(v_flex().gap(3).child(bar(`st-tg-${value}-text`, 26, c.toast_foreground)).child(bar(`st-tg-${value}-button`, 10, c.toast_info)));
        case "banner":
          return v_flex().w(58).h(26).rounded(3).border_1().border_color(t.border).bg(t.background).overflow_hidden()
            .child(box(h_flex().w_full().h(8).px(3).gap(3)).border_0().border_b(1).child(bar(`st-tg-${value}-text`, 20, c.toast_foreground)));
        default:
          return box(h_flex().w(58).h(22).gap(4).rounded(radius))
            .child(div().w(2).h_full().flex_none().bg(c.toast_info))
            .child(div().size(5).rounded(3).flex_none().bg(c.toast_info))
            .child(bar(`st-tg-${value}-text`, 22, c.toast_foreground));
      }
    };
    const cell = ([value, label]) => {
      const on = now === value;
      return v_flex()
        .id(`st-tg-${value}`)
        .p(4)
        .gap(3)
        .items_center()
        .rounded(6)
        .border_1()
        .cursor_pointer()
        .when(on, (el) => el.bg(sel.fill).border_color(sel.ring))
        .when(!on, (el) => el.border_color(t.background).hover((s) => s.bg(hoverFill(t))))
        .on_click((_e, cx) => this.change((p) => writeOrDrop("toast_design", "card")(p, value), cx))
        .child(preview(value, designs[value] ?? t))
        .child(div().text_size(11).text_color(on ? sel.text : t.dim).child(label));
    };
    return v_flex()
      .p(2)
      .gap(2)
      .rounded(8)
      .border_1()
      .border_color(t.border)
      .bg(t.background)
      .child(h_flex().gap(2).children(TOAST_DESIGNS.slice(0, 3).map(cell)))
      .child(h_flex().gap(2).children(TOAST_DESIGNS.slice(3).map(cell)));
  }

  themesPage(t) {
    const s = settings();
    const all = themes();
    const sel = tonal(t, window()?.active !== false);
    const tab = (slot, title, about, name) => {
      const on = this.themeSlot === slot;
      const c = all.find((x) => x.name === name)?.colors ?? {};
      return this.block(title, about, `theme.${slot}`, h_flex()
        .id(`st-tt-${slot}`)
        .flex_1()
        .min_w(0)
        .gap(10)
        .px(10)
        .py(8)
        .items_center()
        .rounded(9)
        .border_1()
        .border_color(on ? sel.ring : t.border)
        .bg(on ? sel.fill : t.background)
        .cursor_pointer()
        .when(!on, (el) => el.hover((st) => st.bg(hoverFill(t))))
        .on_click((_e, cx) => {
          this.themeSlot = slot;
          cx.notify();
        })
        .child(h_flex().w(34).h(22).flex_none().p(3).gap(2).items_end().rounded(5).border_1().border_color(t.border).bg(c.background ?? t.background).children(["ansi1", "ansi2", "ansi3", "ansi4"].map((k) => div().w(4).h(4).rounded(2).bg(c[k] ?? t.dim))))
        .child(v_flex().min_w(0).child(div().text_size(11).text_color(on ? sel.text : t.dim).child(title)).child(div().truncate().text_size(13.5).text_color(on ? sel.text : t.foreground).when(on, (el) => el.font_semibold()).child(name.replace(/-/g, " ")))));
    };
    const appearance = this.cardGroup(t, "Theme", () => [
      this.row(t, "Appearance", "Light or dark, or as your system is now.", this.choicePicker(t, "st-ap", "appearance", APPEARANCES), "appearance"),
    ], "For the layout you're in: each layout keeps its own light and dark theme.");
    const tabs = [
      tab("dark", "Dark theme", "Colours for the layout you're in, when dark.", s.theme_dark),
      tab("light", "Light theme", "Colours for the layout you're in, when light.", s.theme_light),
    ].filter(shows);
    return this.stack([
      appearance,
      // While searching, the tabs say what's picked; the grid is on the page.
      this.words.length && !tabs.length ? hidden() : v_flex()
        .w_full()
        .when(tabs.length > 0, (el) => el.child(h_flex().w_full().gap(8).children(tabs)))
        .when(!this.words.length, (el) => el.child(this.themeGrid(t, all, sel))),
    ]);
  }

  // The themes the shown slot can take that match the filter.
  themeCandidates(all) {
    const words = searchWords(this.themeFilter);
    const light = this.themeSlot === "light";
    const [layout, others] = [shared("layout"), layouts()];
    return all.filter(
      // A theme named like a layout (themes/win98.json) is that layout's own.
      (x) => Boolean(x.light) === light && (x.name === layout || !others.includes(x.name)) && words.every((w) => fold(x.name).includes(w)),
    );
  }

  // Whether a theme has the picked look chips, leaving out the `except` row's.
  themeHasLooks(x, except) {
    const look = themeLook(x.colors);
    return Object.entries(this.themeLooks).every(([row, id]) => row === except || !id || look[row] === id);
  }

  // The candidates with the picked looks, by source: [[source, title, themes]],
  // sources with none left out.
  themeGroups(all) {
    const shown = this.themeCandidates(all).filter((x) => this.themeHasLooks(x));
    return THEME_SOURCES.map(([id, title]) => [id, title, shown.filter((x) => themeSourceOf(x) === id)]).filter(([, , list]) => list.length);
  }

  // How many themes each look chip would list, with the source and the other row's pick.
  themeLookCounts(all) {
    const base = this.themeCandidates(all).filter((x) => !this.themeSource || themeSourceOf(x) === this.themeSource);
    const counts = {};
    for (const row of Object.keys(this.themeLooks)) {
      counts[row] = {};
      for (const x of base) {
        if (!this.themeHasLooks(x, row)) continue;
        const id = themeLook(x.colors)[row];
        if (id) counts[row][id] = (counts[row][id] ?? 0) + 1;
      }
    }
    return counts;
  }

  // The grid's rows for `groups`: a heading per source while more than one
  // shows (closed ones without their cards), then the cards THEME_COLUMNS to a row.
  themeRows(groups) {
    const shown = groups.filter(([id]) => !this.themeSource || id === this.themeSource);
    const rows = [];
    for (const [id, title, list] of shown) {
      if (shown.length > 1) rows.push({ head: id, title, count: list.length });
      if (shown.length > 1 && this.themesClosed.has(id)) continue;
      for (let i = 0; i < list.length; i += THEME_COLUMNS) rows.push({ cards: list.slice(i, i + THEME_COLUMNS) });
    }
    return rows;
  }

  // Source chips, a filter, and the cards as a list that draws only the rows
  // on screen. It shows the picked theme whenever what it lists changes.
  themeGrid(t, all, sel) {
    const s = settings();
    const current = this.themeSlot === "light" ? s.theme_light : s.theme_dark;
    const groups = this.themeGroups(all);
    const rows = this.themeRows(groups);
    const listed = `${this.themeSlot}|${this.themeSource}|${this.themeLooks.temperature}|${this.themeLooks.contrast}|${this.themeFilter}|${[...this.themesClosed]}`;
    if (listed !== this.themeScrolledFor) {
      this.themeScrolledFor = listed;
      const at = rows.findIndex((r) => r.cards?.some((x) => x.name === current));
      // Listed: the picked theme; filtered out: the top, not wherever the last listing was.
      if (rows.length) this.themeScroll.scroll_to_item(Math.max(at, 0), at >= 0 ? "center" : "top");
    }
    const pill = (key, on, label, count, pick) =>
      div()
        .id(key)
        .px(10)
        .py(3)
        .rounded(12)
        .border_1()
        .text_size(12)
        .cursor_pointer()
        .border_color(on ? sel.ring : t.border)
        .when(on, (el) => el.bg(sel.fill).text_color(sel.text).font_semibold())
        .when(!on, (el) => el.text_color(t.muted).hover((st) => st.bg(hoverFill(t))))
        .on_click((_e, cx) => {
          pick();
          cx.notify();
        })
        .child(`${label} ${count}`);
    const chip = (id, label, count) => pill(`st-tc-${id ?? "all"}`, this.themeSource === id, label, count, () => (this.themeSource = id));
    // A look chip toggles: a second click on the picked one shows every look again.
    const counts = this.themeLookCounts(all);
    const lookChips = (row, chips) =>
      chips.map(([id, label]) => {
        const pick = () => (this.themeLooks[row] = this.themeLooks[row] === id ? null : id);
        return pill(`st-tl-${id}`, this.themeLooks[row] === id, label, counts[row][id] ?? 0, pick);
      });
    const total = groups.reduce((n, [, , list]) => n + list.length, 0);
    const head = (r) =>
      h_flex()
        .id(`st-th-${r.head}`)
        .h(THEME_HEAD_H)
        .gap(6)
        .items_center()
        .cursor_pointer()
        .on_click((_e, cx) => {
          if (!this.themesClosed.delete(r.head)) this.themesClosed.add(r.head);
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/chevron-${this.themesClosed.has(r.head) ? "right" : "down"}.svg`).size(12).text_color(t.dim))
        .child(div().text_size(12.5).font_medium().text_color(t.muted).child(r.title))
        .child(div().text_size(12.5).text_color(t.dim).child(`${r.count}`));
    return v_flex()
      .w_full()
      .pt(12)
      .gap(8)
      .child(
        h_flex()
          .w_full()
          .gap(6)
          .items_center()
          .child(chip(null, "All", total))
          // The picked source keeps its chip when a look or the filter empties it.
          .children(THEME_SOURCES.map(([id, title]) => [id, title, groups.find(([g]) => g === id)?.[2].length ?? 0]).filter(([id, , n]) => n || id === this.themeSource).map(([id, title, n]) => chip(id, title, n)))
          .child(div().flex_1())
          .child(h_flex().w(160).h(26).px(8).items_center().rounded(7).border_1().border_color(this.themeInputFocused ? t.accent : t.border).bg(t.background).text_size(12).child(Input.new(this.themeInput).flex_1().h(24).text_color(t.foreground))),
      )
      .child(
        h_flex()
          .w_full()
          .gap(6)
          .items_center()
          .children(lookChips("temperature", THEME_TEMPERATURES))
          .child(div().w(1).h(16).mx(4).bg(t.border))
          .children(lookChips("contrast", THEME_CONTRASTS)),
      )
      .child(
        rows.length
          ? div()
              .relative()
              .w_full()
              .h(THEME_GRID_H)
              // Let the list scroll before stopping the page's wheel event.
              .on_scroll_wheel((_e, cx) => cx.stop_propagation())
              .child(
                v_virtual_list(
                  "st-themes",
                  rows.length,
                  rows.map((r) => (r.head ? THEME_HEAD_H : THEME_ROW_H)),
                  (i) => (rows[i].head ? `head:${rows[i].head}` : `row:${rows[i].cards[0].name}`),
                  (range) => rows.slice(range.start, range.end).map((r) => (r.head ? head(r) : h_flex().gap(4).children(r.cards.map((x) => this.themeCard(t, x, current, sel))))),
                )
                  .track_scroll(this.themeScroll)
                  .size_full(),
              )
              .child(Scrollbar.vertical("st-themes").absolute().inset_0())
          : div().id("st-themes-none").py(24).text_size(12.5).text_color(t.dim).child("No themes match."),
      );
  }

  themeCard(t, { name, colors: c }, current, sel) {
    const on = name === current;
    const label = (name.startsWith(REX_PREFIX) ? name.slice(REX_PREFIX.length) : name).replace(/-/g, " ");
    const dot = (color) => div().w(8).h(8).rounded(4).bg(color);
    return v_flex()
      .id(`st-t-${name}`)
      .w(THEME_CARD_W)
      .gap(4)
      .p(4)
      .rounded(10)
      .border_2()
      .border_color(on ? sel.ring : "#00000000")
      .cursor_pointer()
      .when(on, (el) => el.bg(sel.fill))
      .when(!on, (el) => el.hover((st) => st.bg(hoverFill(t))))
      .on_click((_e, cx) => {
        run("app.theme", { name });
        cx.notify();
      })
      .child(
        v_flex()
          .h(44)
          .w_full()
          .px(7)
          .py(6)
          .gap(5)
          .rounded(6)
          .border_1()
          .border_color(t.border)
          .bg(c.background)
          .child(h_flex().gap(5).font_family(DEFAULT_FONT).text_size(10).child(div().text_color(c.accent).child("❯")).child(div().text_color(c.terminal_foreground).child("ls")))
          .child(h_flex().gap(4).children(["ansi1", "ansi2", "ansi3", "ansi4", "ansi5", "ansi6"].map((k) => dot(c[k])))),
      )
      .child(
        h_flex()
          .w_full()
          .min_w(0)
          .gap(5)
          .items_center()
          .child(div().h(18).min_w(0).truncate().tooltip(label).text_size(12).text_color(on ? sel.text : t.muted).when(on, (el) => el.font_semibold()).child(label))
          .when(on, (el) => el.child(svg(I("check")).size(12).flex_none().text_color(sel.text))),
      );
  }

  // The font in use, written in itself; a click opens the list.
  fontButton(t, which, family, def) {
    const open = this.picking === which;
    const trigger = div()
      .id(`st-f-${which}`)
      .w(200)
      .max_w_full()
      .px(12)
      .py(6)
      .rounded(7)
      .border_1()
      .border_color(open ? t.accent : t.border)
      .bg(t.raised)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => {
        this.picking = open ? null : which;
        this.filter = "";
        this.fontInput.set_value("");
        if (this.picking) this.fontInput.focus();
        else this.handle.focus();
        cx.notify();
      })
      .child(div().font_family(family).text_size(13.5).text_color(t.foreground).child(family));
    return Popup.new(`st-fp-${which}`, trigger)
      .when(open, (el) => el.content(this.fontList(t, which, def)));
  }

  fontList(t, which, def) {
    const q = this.filter.toLowerCase();
    const matches = fonts().filter((f) => f.toLowerCase().includes(q)).slice(0, 200);
    const choose = (name, cx) => {
      this.change((p) => {
        if (name === null) delete p[which];
        else p[which] = name;
      }, cx);
      this.picking = null;
      this.handle.focus();
      cx.notify();
    };
    const item = (id, label, family, onClick) =>
      div()
        .id(id)
        .px(10)
        .py(5)
        .rounded(6)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click(onClick)
        .child(div().font_family(family).text_size(13.5).text_color(t.foreground).child(label));
    return v_flex()
      .id(`st-font-list-${which}`)
      .w(360)
      .on_mouse_down_out((_e, cx) => {
        this.picking = null;
        this.handle.focus();
        cx.notify();
      })
      .rounded(8)
      .border_1()
      .border_color(t.border)
      .bg(t.background)
      // Let the child's native scroll run before stopping the page's wheel event.
      .on_scroll_wheel((_e, cx) => cx.stop_propagation())
      .child(
        div()
          .px(12)
          .py(8)
          .border_b(1)
          .border_color(t.border)
          .text_size(13)
          .child(Input.new(this.fontInput).h(28).text_color(t.foreground)),
      )
      .child(
        div()
          .id(`st-fl-${which}`)
          .h(200)
          .p(4)
          .overflow_y_scrollbar()
          .when(!q, (el) => el.child(item(`st-fd-${which}`, `Default (${def})`, def, (_e, cx) => choose(null, cx))))
          .children(matches.map((f, i) => item(`st-fi-${which}-${i}`, f, f, (_e, cx) => choose(f, cx)))),
      );
  }

  layoutPage(t, cx) {
    this.place.heading = "Layout";
    const picker = this.block("Layout", "The layout Herdr draws its window with.", "layout", this.layoutPicker(t, cx));
    // Searching, a matching layout option shows without the picker around it.
    const options = !shows(picker) && this.layoutOptionRows(t);
    return this.stack([options ? this.group(t, "Layout", [options]) : picker, this.spacing(t, cx)]);
  }

  windowPage(t) {
    const takes = toastTakes(this.person.toast_design);
    const shade = this.person.panel_colors !== "classic" && settings().panels_in_use !== "classic";
    return this.stack([
      this.cardGroup(t, "Window", () => [
        this.row(t, "App icon", "The Dock's icon. An install from a checkout puts it on the app too.", this.iconPicker(t), "app_icon"),
        this.row(t, "Panel colours", settings().panels_in_use === "classic" && this.person.panel_colors !== "classic"
          ? "This theme or layout keeps classic panels, so it has no sidebar shade."
          : "Tinted takes each theme's own hue. Classic is plain grey with a darker sidebar, so it has no sidebar shade.", this.choicePicker(t, "st-pc", "panel_colors", PANEL_COLORS), "panel_colors"),
        ...(shade ? [this.row(t, "Sidebar shade", "A shade darker sidebar on dark themes, while Herdr is the active window or always.", this.choicePicker(t, "st-ss", "sidebar_shade", SIDEBAR_SHADES), "sidebar_shade")] : []),
        this.row(t, "Notification position", "Where toasts show. toast_offset in settings.json moves them in from the edges, to clear a status bar.", this.toastPositionPicker(t), ["toast_position", "toast_offset"]),
        this.row(t, "Notification time", "How long toasts stay up: errors and warnings stay longer than the rest. Until clicked keeps them until you click one. A toast that sets its own time, such as Copied, keeps it.", this.choicePicker(t, "st-td", "toast_duration", TOAST_DURATIONS, { now: this.person.toast_duration ?? "normal", write: writeOrDrop("toast_duration", "normal") }), "toast_duration"),
        this.row(t, "Notification design", "A toast's shape: a card, a one-line pill, terminal text, an outline over the window, a card with a big icon and buttons, or a banner across the window's top or bottom edge (the half of the position it's in), one at a time.", this.toastDesignPicker(t), "toast_design"),
        this.row(t, "Notification style", "How toasts stand off the window: Subtle sits closer to the panels, High contrast has a stronger border and text, Accent takes the theme's accent. A theme's own toast colours still win.", this.toastStylePicker(t), "toast_style"),
        ...(takes.corners ? [this.row(t, "Notification corners", "Square, slightly rounded or rounded toasts.", this.choicePicker(t, "st-tr", "toast_corners", TOAST_CORNERS, { now: this.person.toast_corners ?? "rounded", write: writeOrDrop("toast_corners", "rounded") }), "toast_corners")] : []),
        ...(takes.mark ? [this.row(t, "Notification level mark", "What shows a toast's level: a stripe down its left side with a dot, the dot alone, or neither. A pill draws a dot for the stripe.", this.choicePicker(t, "st-tm", "toast_mark", TOAST_MARKS), "toast_mark")] : []),
        this.row(
          t,
          "Notification countdown",
          "A thin bar along a toast's bottom edge showing the time left before it closes. Toasts kept until clicked have none.",
          this.toggle(t, "st-toast_progress", this.person.toast_progress === true, (_e, cx) =>
            this.change((p) => {
              if (p.toast_progress) delete p.toast_progress;
              else p.toast_progress = true;
            }, cx),
          ),
          "toast_progress",
        ),
      ]),
      this.cardGroup(t, "Inactive window", () => [
        this.contrast(t, "unfocused_dim", "Dim when inactive", "Fades this far toward the background while Herdr isn't the active window."),
        this.row(t, "Dim", "The whole window, or only terminal text.", this.choicePicker(t, "st-ds", "unfocused_dim_scope", DIM_SCOPES), "unfocused_dim_scope"),
      ]),
    ]);
  }

  panes(t) {
    const motion = (this.person.pane_motion ?? "none") !== "none";
    const ranged = (key, [lo, hi], def, by) => {
      const clamp = (n) => Math.max(lo, Math.min(hi, n));
      const now = clamp(this.person[key] ?? def);
      const step = (d) => (_e, cx) =>
        this.change((q) => {
          const next = clamp(Math.round((clamp(q[key] ?? def) + d) / by) * by);
          if (next === def) delete q[key];
          else q[key] = next;
        }, cx);
      return [now, step(-by), step(by)];
    };
    const [ms, msLess, msMore] = ranged("pane_motion_ms", PANE_MOTION_MS, PANE_MOTION_MS_DEFAULT, 20);
    const [most, mostLess, mostMore] = ranged("pane_motion_max_panes", PANE_MOTION_MAX, PANE_MOTION_MAX_DEFAULT, 1);
    return this.cardGroup(t, "Panes", () => [
      this.row(t, "New tabs arrange", "New tabs start in this arrangement: splits and closes arrange their panes again.", this.choicePicker(t, "st-da", "default_arrange", ARRANGES), "default_arrange"),
      this.row(
        t,
        "Name panes automatically",
        "A pane at a bare shell that nobody named shows two words of its own, such as hazy-inlet, the same every time. Renaming it starts from that name.",
        this.toggle(t, "st-pane_auto_names", this.person.pane_auto_names === true, (_e, cx) =>
          this.change((p) => {
            if (p.pane_auto_names) delete p.pane_auto_names;
            else p.pane_auto_names = true;
          }, cx),
        ),
        "pane_auto_names",
      ),
      this.row(t, "Focus border", "The color around the pane you're typing in, where the layout draws it. From theme is the accent, or the theme's own focus color.", this.focusColorPicker(t), "colors.focus"),
      this.row(t, "Focus border width", "Layout keeps the layout's own width. Panes keep their size as the focus moves.", this.choicePicker(t, "st-fw", "focus_border_width", FOCUS_WIDTHS), "focus_border_width"),
      this.row(t, "Pane motion", "Basic slides the shown tab's panes to their new places as you arrange, swap, split or close them. Programs are resized once, as the panes land. Off while macOS Reduce motion is on.", this.choicePicker(t, "st-pm", "pane_motion", PANE_MOTIONS), "pane_motion"),
      ...(motion ? [
        this.row(t, "Slide time", "How long panes take to reach their new places.", this.stepper(t, "st-pane_motion_ms", `${ms} ms`, msLess, msMore), "pane_motion_ms"),
        this.row(t, "Most panes to slide", "With more panes than this moving, the new layout shows at once.", this.stepper(t, "st-pane_motion_max_panes", `${most}`, mostLess, mostMore), "pane_motion_max_panes"),
      ] : []),
    ]);
  }

  // Cursor effects: the trail (Off, When focus moves between carets, or that and the focused
  // caret's jumps), its style while it's on, the arrival pulse with its size and intensity while it's
  // on (0.25 steps, 1 left out), how long they take (20 ms steps)
  // while either is on, and, for jumps, how still the cursor must be (10 ms steps) and
  // how small a move it ignores. Off, Comet, Off, 120 ms, 10 ms and 2 cells are the defaults,
  // left out of settings.json.
  cursorPage(t) {
    const on = (this.person.cursor_trail ?? "off") !== "off";
    const jumps = this.person.cursor_trail === "all";
    const pulse = (this.person.cursor_arrival ?? "off") !== "off";
    const shaped = (this.person.cursor_style ?? "block") !== "block";
    const clamp = (ms) => Math.max(TRAIL_MS[0], Math.min(TRAIL_MS[1], ms));
    const ms = clamp(this.person.cursor_trail_duration_ms ?? TRAIL_MS_DEFAULT);
    const step = (d, cx) =>
      this.change((q) => {
        const next = clamp(Math.round((clamp(q.cursor_trail_duration_ms ?? TRAIL_MS_DEFAULT) + d) / 20) * 20);
        if (next === TRAIL_MS_DEFAULT) delete q.cursor_trail_duration_ms;
        else q.cursor_trail_duration_ms = next;
      }, cx);
    // A stepper over [lo, hi] in steps of `by` whose default `def` is left out of settings.json.
    const within = (key, [lo, hi], def, by) => {
      const clampTo = (v) => Math.max(lo, Math.min(hi, v));
      const go = (d, cx) =>
        this.change((q) => {
          const next = clampTo(Math.round((clampTo(q[key] ?? def) + d) / by) * by);
          if (next === def) delete q[key];
          else q[key] = next;
        }, cx);
      return [clampTo(this.person[key] ?? def), (_e, cx) => go(-by, cx), (_e, cx) => go(by, cx)];
    };
    const [settle, settleLess, settleMore] = within("cursor_trail_settle_ms", SETTLE_MS, SETTLE_MS_DEFAULT, 10);
    const [arrivalSize, smaller, larger] = within("cursor_arrival_size", ARRIVAL_SIZE, 1, 0.25);
    const [arrivalIntensity, fainter, stronger] = within("cursor_arrival_intensity", ARRIVAL_INTENSITY, 1, 0.25);
    const times = (v) => (v === 0 ? "Off" : `${v}×`);
    // cursor_trail_min_cells: one number for both axes, or [columns, rows];
    // written back as one number while they're equal, left out at the default.
    const cellsKey = "cursor_trail_min_cells";
    const cellsOf = (v) => {
      const keep = (n) => (Number.isFinite(n) ? Math.max(MIN_CELLS[0], Math.min(MIN_CELLS[1], Math.round(n))) : MIN_CELLS_DEFAULT);
      const [x, y] = Array.isArray(v) ? v : [v ?? MIN_CELLS_DEFAULT, v ?? MIN_CELLS_DEFAULT];
      return [keep(x ?? MIN_CELLS_DEFAULT), keep(y ?? MIN_CELLS_DEFAULT)];
    };
    const cells = cellsOf(this.person[cellsKey]);
    const cellStep = (axis, d) => (_e, cx) =>
      this.change((q) => {
        const pair = cellsOf(q[cellsKey]);
        pair[axis] = Math.max(MIN_CELLS[0], Math.min(MIN_CELLS[1], pair[axis] + d));
        if (pair[0] === pair[1] && pair[0] === MIN_CELLS_DEFAULT) delete q[cellsKey];
        else q[cellsKey] = pair[0] === pair[1] ? pair[0] : pair;
      }, cx);
    const cellsLabel = (n) => `${n} ${n === 1 ? "cell" : "cells"}`;
    const tail = on && (this.person.cursor_trail_style ?? "comet") === "tail";
    return this.cardGroup(t, "Cursor effects", () => [
      ...((on || pulse || shaped) && !this.filtering() ? [this.cursorPreview(t)] : []),
      this.row(t, "Cursor style", "The cursor's shape in your terminals until a program sets its own, and again when it resets it. A pane without the focus shows a hollow box.", this.choicePicker(t, "st-cst", "cursor_style", CURSOR_STYLES), "cursor_style"),
      this.row(t, "Cursor trail", "A trail from one cursor to the next as the focus moves: between panes, and into and out of text fields such as the command palette or find. With Every jump, also as the cursor jumps in the pane or field you're typing in.", this.choicePicker(t, "st-ct", "cursor_trail", CURSOR_TRAILS), "cursor_trail"),
      ...(on ? [
        this.row(t, "Trail style", "Comet: a glowing streak. Tail: the cursor stretched, as kitty does. Sweep: a block shrinking into the cursor. Warp: the cursor stretching and springing into place, after Neovide. Blaze: a flame-colored beam pulled into the cursor, after kitty; tapered, it narrows to a line.", this.choicePicker(t, "st-cs", "cursor_trail_style", TRAIL_STYLES), "cursor_trail_style"),
        this.row(t, "Particles", "Pixie dust: glittering particles shed along the trail's path, flying off, falling and fading, with any trail style.", this.choicePicker(t, "st-cp", "cursor_trail_particles", PARTICLES), "cursor_trail_particles"),
      ] : []),
      ...(tail ? [
        this.row(
          t,
          "Motion blur",
          "The tail smeared along its way between frames, so a fast move reads as one streak rather than hops.",
          this.toggle(t, "st-cursor_trail_motion_blur", this.person.cursor_trail_motion_blur === true, (_e, cx) =>
            this.change((p) => {
              if (p.cursor_trail_motion_blur) delete p.cursor_trail_motion_blur;
              else p.cursor_trail_motion_blur = true;
            }, cx),
          ),
          "cursor_trail_motion_blur",
        ),
      ] : []),
      ...(jumps ? [
        this.row(t, "Settle time", "How long the program leaves the cursor still before a jump counts, so streaming output draws nothing until it pauses.", this.stepper(t, "st-cursor_trail_settle_ms", `${settle} ms`, settleLess, settleMore), "cursor_trail_settle_ms"),
        this.row(t, "Ignore moves across up to", "Moves of this many columns or fewer, and no more rows than below, from where the cursor last settled draw nothing, so typing never does, as in kitty. 0 draws every move.", this.stepper(t, "st-cursor_trail_min_cells_x", cellsLabel(cells[0]), cellStep(0, -1), cellStep(0, 1)), cellsKey),
        this.row(t, "Ignore moves down up to", "The same for rows: a move of more rows than this draws, however few columns it crosses.", this.stepper(t, "st-cursor_trail_min_cells_y", cellsLabel(cells[1]), cellStep(1, -1), cellStep(1, 1)), cellsKey),
        this.row(t, "While a program starts", "What a shell's or a command's output draws before its prompt. At the prompt: one trail from where it started to the prompt. Quiet: none. Every jump: a trail each time the output pauses.", this.choicePicker(t, "st-ctsu", "cursor_trail_startup", TRAIL_STARTUPS), "cursor_trail_startup"),
      ] : []),
      this.row(t, "Arrival effect", "A pulse at the cursor as the focus lands in another pane or text field, with the trail or without it; with Every jump, also after a jump or a cursor shape change.", this.choicePicker(t, "st-ca", "cursor_arrival", ARRIVALS), "cursor_arrival"),
      ...(pulse ? [
        this.row(t, "Arrival size", "How far the pulse spreads, up to twice its usual reach. Off draws no pulse.", this.stepper(t, "st-cursor_arrival_size", times(arrivalSize), smaller, larger), "cursor_arrival_size"),
        this.row(t, "Arrival intensity", "How strongly the pulse is drawn: its opacity and, for a ring, how bold its stroke is. Off draws no pulse.", this.stepper(t, "st-cursor_arrival_intensity", times(arrivalIntensity), fainter, stronger), "cursor_arrival_intensity"),
      ] : []),
      ...(on || pulse ? [
        this.row(t, "Effect time", "How long the trail and the pulse take.", this.stepper(t, "st-cursor_trail_duration_ms", `${ms} ms`, (_e, cx) => step(-20, cx), (_e, cx) => step(20, cx)), "cursor_trail_duration_ms"),
      ] : []),
    ]);
  }

  // While an effect is on: Herdr's stand-in terminal, where a click moves the cursor and
  // plays the effect as set at that moment.
  cursorPreview(t) {
    return v_flex()
      .id("st-cursor-preview")
      .w_full()
      .px(16)
      .py(12)
      .gap(6)
      .child(CursorPreview.new("cursor-effects", {}))
      .child(div().text_size(12).text_color(t.muted).child("Try it: click a cell and the cursor jumps there with your trail and pulse."));
  }

  activity(t) {
    return this.stack([
      this.cardGroup(t, "Agents", () => [
        this.row(t, "Working spinner", "What spins while an agent works: in pane headers, tabs, the agents list, the picker and peeks.", this.spinnerPicker(t), "working_spinner"),
        this.row(
          t,
          "Sub-agents",
          "Each agent's live sub-agents in the agents list: a tree under it, the same folded to a count until you open it, or Off (no rows, no count). A fold you make is kept. Header info's {subagents} is set there, apart from this.",
          this.choicePicker(t, "st-sa", "agents_subagents", AGENTS_SUBAGENTS),
          "agents_subagents",
        ),
        this.row(
          t,
          "Sub-agent click",
          "What a click on a sub-agent row opens: the sub-agent in Claude Code's own view, or a transcript popup. A preference agents mods may honour: the shipped agents list doesn't read it and keeps focusing the parent agent.",
          this.choicePicker(t, "st-sc", "agents_subagent_click", AGENTS_SUBAGENT_CLICK),
          "agents_subagent_click",
        ),
      ]),
      this.cardGroup(t, "After a restart", () => [
        this.row(
          t,
          "Resume agents after restart",
          "Agents that ran in terminals now back to a plain shell, such as Claude Code: Ask shows a note to resume them, Auto resumes them, Off leaves the shells.",
          this.choicePicker(t, "st-ra", "resume_agents", RESUME_AGENTS),
          "resume_agents",
        ),
      ]),
    ]);
  }

  // Mods ----------------------------------------------------------------

  // A mod's page: a row per setting its schema declares, in schema order.
  modPage(t, mod) {
    const m = MOD_SCHEMAS.find((m) => m.mod === mod);
    if (!m) return div();
    return this.cardGroup(t, m.title ?? mod, () =>
      Object.entries(m.settings).map(([key, spec]) =>
        this.row(t, spec.title ?? key, spec.description ?? "", this.modControl(t, mod, key, spec), `${mod}.${key}`),
      ),
    );
  }

  // The control a mod setting's schema asks for, using the window's own pieces.
  modControl(t, mod, key, spec) {
    const id = `st-mod-${mod}-${key}`;
    const now = modValue(mod, key, spec, this.modWritten);
    const set = (value, cx) => this.setModValue(mod, key, spec, value, cx);
    switch (modControlKind(spec)) {
      case "choice": {
        const labels = spec["x-labels"] ?? [];
        const choices = spec.enum.map((v, i) => [v, labels[i] ?? String(v)]);
        return this.choicePicker(t, id, null, choices, { now, pick: (v, cx) => set(v, cx) });
      }
      case "switch":
        return this.toggle(t, id, now === true, (_e, cx) => set(now !== true, cx));
      case "number": {
        const step = spec["x-step"] ?? 1;
        const n = typeof now === "number" ? now : 0;
        const to = (v) => Math.min(spec.maximum ?? Infinity, Math.max(spec.minimum ?? -Infinity, Math.round(v * 1e6) / 1e6));
        const label = spec["x-unit"] ? `${n} ${spec["x-unit"]}` : String(n);
        return this.stepper(t, id, label, (_e, cx) => set(to(n - step), cx), (_e, cx) => set(to(n + step), cx));
      }
      default:
        return this.modTextField(t, mod, key, spec);
    }
  }

  // A text setting: the field, the schema's first example to use, and the mod's preview if it has one.
  modTextField(t, mod, key, spec) {
    const id = `${mod}.${key}`;
    this.modInputStates();
    const input = this.modInputs[id];
    if (!input) return div();
    const typed = input.value();
    const example = spec.examples?.[0];
    const preview = MOD_PREVIEWS[id];
    return v_flex()
      .w(340)
      .gap(6)
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .child(Input.new(input).flex_1().min_w(0).h(28).px(8).rounded(7).border_1().border_color(this.modFocused === id ? t.accent : t.input).bg(t.background).text_size(12).font_family(DEFAULT_FONT).text_color(t.foreground))
          .when(typeof example === "string" && typed !== example, (el) =>
            el.child(
              div()
                .id(`st-mod-${mod}-${key}-example`)
                .flex_none()
                .px(8)
                .py(4)
                .rounded(6)
                .text_size(12)
                .text_color(t.muted)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx) => {
                  input.set_value(example);
                  this.setModValue(mod, key, spec, example, cx);
                })
                .child("Use suggested"),
            ),
          ),
      )
      .when(Boolean(preview), (el) => el.child(preview(t, typed)));
  }

  // From theme (no colors.focus), or one of the shown theme's colors as it is
  // now; a hand-written color shows as its own swatch.
  focusColorPicker(t) {
    const now = this.person.colors?.focus;
    const swatches = [...new Set([...FOCUS_SWATCHES.map((name) => t[name]), now].filter(Boolean).map((c) => c.toLowerCase()))];
    const set = (value, cx) =>
      this.change((p) => {
        const colors = { ...p.colors };
        if (value) colors.focus = value;
        else delete colors.focus;
        if (Object.keys(colors).length) p.colors = colors;
        else delete p.colors;
      }, cx);
    const picked = (c) => now?.toLowerCase() === c;
    return h_flex()
      .p(2)
      .gap(4)
      .items_center()
      .rounded(8)
      .border_1()
      .border_color(t.border)
      .bg(t.background)
      .child(
        div()
          .id("st-fc-theme")
          .px(12)
          .py(4)
          .rounded(6)
          .text_size(13)
          .cursor_pointer()
          .when(!now, (el) => el.bg(t.raised).text_color(t.foreground).border_1().border_color(t.border))
          .when(Boolean(now), (el) => el.text_color(t.muted).hover((s) => s.text_color(t.foreground)))
          .on_click((_e, cx) => set(null, cx))
          .child("From theme"),
      )
      .children(
        swatches.map((c) =>
          div()
            .id(`st-fc-${c}`)
            .w(18)
            .h(18)
            .rounded(9)
            .bg(c)
            .border_2()
            .border_color(picked(c) ? t.foreground : "#00000000")
            .cursor_pointer()
            .tooltip(c)
            .on_click((_e, cx) => set(c, cx)),
        ),
      );
  }

  // working_spinner: each choice spinning as it will; the ring (the default)
  // leaves it out of settings.json, a name Herdr doesn't know shows the ring
  // it draws, and your own frames select none.
  spinnerPicker(t) {
    const now = settings().working_spinner ? this.person.working_spinner : "ring";
    const choices = [{ name: "ring" }, ...(settings().working_spinner_presets ?? [])];
    return h_flex()
      .max_w(360)
      .flex_wrap()
      .justify_end()
      .gap(4)
      .children(
        choices.map((c) =>
          h_flex()
            .id(`st-ws-${c.name}`)
            .gap(6)
            .px(8)
            .py(3)
            .items_center()
            .rounded(6)
            .border_1()
            .text_size(12)
            .cursor_pointer()
            .when(now === c.name, (el) => el.bg(t.raised).border_color(t.border).text_color(t.foreground))
            .when(now !== c.name, (el) => el.border_color(t.background).text_color(t.muted).hover((s) => s.text_color(t.foreground)))
            .on_click((_e, cx) =>
              this.change((p) => {
                if (c.name === "ring") delete p.working_spinner;
                else p.working_spinner = c.name;
              }, cx),
            )
            .child(
              c.frames
                ? div().min_w(12).flex_none().flex().justify_center().font_family(settings().font_family).text_color(t.working).frames(c.frames, c.interval_ms).child(c.frames[0])
                : svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900),
            )
            .child(c.name),
        ),
      );
  }

  // The Text group's pages: zoom, fonts, grid or rendering.
  text(t, page) {
    const s = settings();
    const p = this.person;
    // Numbers come back from the host as 32-bit floats: 1.1 reads as 1.100000023841858.
    const same = (a, b) => (typeof a === "number" && typeof b === "number" ? Math.abs(a - b) < 1e-4 : a === b);
    const own = (key, composed, def) => !same(p[key] ?? def, composed);
    const size = (key, value, d, cx) => this.change((q) => (q[key] = Math.max(8, Math.min(32, (q[key] ?? value) + d))), cx);
    const step = (key, value, d, lo, hi, cx) => this.change((q) => (q[key] = Math.round(Math.max(lo, Math.min(hi, (q[key] ?? value) + d)) * 100) / 100), cx);
    // 100% is the default, left out of settings.json.
    const scrollStep = (d, cx) =>
      this.change((q) => {
        const next = Math.round(Math.max(0.1, Math.min(5, (q.terminal_scroll_speed ?? s.terminal_scroll_speed) + d)) * 10) / 10;
        if (next === 1) delete q.terminal_scroll_speed;
        else q.terminal_scroll_speed = next;
      }, cx);
    // Upstream's steps (#962): 5% within 0.8..2; 100% is the default, left out of settings.json.
    const cellWidthStep = (d, cx) =>
      this.change((q) => {
        const next = Math.max(0.8, Math.min(2, Math.round(Math.round(((q.terminal_cell_width ?? s.terminal_cell_width) + d) / 0.05) * 0.05 * 100) / 100));
        if (next === 1) delete q.terminal_cell_width;
        else q.terminal_cell_width = next;
      }, cx);
    // Writes terminal_line_height, taking line_height (its other name) with it.
    const lineStep = (d, cx) =>
      this.change((q) => {
        q.terminal_line_height = Math.round(Math.max(0.8, Math.min(2, (q.terminal_line_height ?? q.line_height ?? s.terminal_line_height) + d)) * 100) / 100;
        delete q.line_height;
      }, cx);
    // Fractional settings arrive as f32 widened to f64 (1.15 as 1.1499999...).
    const ownFraction = (key, composed, def) => Math.abs((p[key] ?? def) - composed) > 0.001;
    const fraction = (v) => `${Math.round(v * 100) / 100}`;
    // A percent in 5% steps within Herdr's range; 100% leaves it out of settings.json.
    const scaleStepper = (key, value) => {
      const now = value ?? 1;
      const go = (d, cx) =>
        this.change((q) => {
          const next = scaleStep(q[key], now, d, s.ui_scale_ranges?.[key] ?? [now, now]);
          if (next === 1) delete q[key];
          else q[key] = next;
        }, cx);
      return this.stepper(t, `st-${key}`, `${Math.round(now * 100)}%`, (_e, cx) => go(-0.05, cx), (_e, cx) => go(0.05, cx));
    };
    // 400 is the default, left out of settings.json. Layouts don't set it.
    const weightIn = (w) => Math.max(100, Math.min(900, w ?? DEFAULT_UI_FONT_WEIGHT));
    const uiWeight = weightIn(this.person.ui_font_weight);
    const uiWeightStep = (d, cx) =>
      this.change((q) => {
        const next = weightIn(weightIn(q.ui_font_weight) + d);
        if (next === DEFAULT_UI_FONT_WEIGHT) delete q.ui_font_weight;
        else q.ui_font_weight = next;
      }, cx);
    // Unset, bold draws at 700 or the weight when that is heavier; stepping back there leaves it out of settings.json.
    const boldAuto = Math.max(s.font_weight, 700);
    const bold = s.font_weight_bold ?? boldAuto;
    const boldStep = (d, cx) =>
      this.change((q) => {
        const next = Math.max(100, Math.min(900, (q.font_weight_bold ?? bold) + d));
        if (next === boldAuto) delete q.font_weight_bold;
        else q.font_weight_bold = next;
      }, cx);
    const fontRow = (which, sizeKey, title, family, def, sizeNow) =>
      this.row(
        t,
        title,
        own(which, family, def) ? "This layout sets its own; yours shows in the others." : null,
        h_flex()
          .max_w_full()
          .flex_wrap()
          .gap(8)
          .items_center()
          .child(this.fontButton(t, which, family, def))
          // The panels' text follows zoom: they size their rows to it.
          .when(Boolean(sizeKey), (el) => el.child(this.stepper(t, `st-${sizeKey}`, `${Math.round(sizeNow)}`, (_e, cx) => size(sizeKey, sizeNow, -1, cx), (_e, cx) => size(sizeKey, sizeNow, 1, cx)))),
        [which, sizeKey],
      );
    // At whole-point steps, the terminals' text size in points.
    const zoomShown = s.zoom_step === "point" ? `${Math.round(s.font_size * s.zoom * 10) / 10} pt` : `${Math.round(s.zoom * 100)}%`;
    switch (page) {
      case "zoom":
        return this.cardGroup(t, "Size", () => [
          this.row(
            t,
            "Zoom",
            "Everything: terminals, panels, text.",
            h_flex()
              .gap(8)
              .items_center()
              .child(this.stepper(t, "st-zoom", zoomShown, () => run("app.zoom_out"), () => run("app.zoom_in")))
              .child(this.button(t, "st-zoom-reset", "Reset", () => run("app.zoom_reset"))),
            "zoom",
          ),
          this.row(t, "Zoom steps", "Whole points move the terminals' text a point at a time, as Ghostty does; the panels scale with it.", this.choicePicker(t, "st-zs", "zoom_step", ZOOM_STEPS), "zoom_step"),
          this.row(
            t,
            "Pane zoom keys",
            `${window()?.platform === "macos" ? "Ctrl = and Ctrl − (Ctrl 0 resets)" : "Keys bound to pane.zoom_text_in, _out and _reset in keys.json"} zoom only the focused terminal's text, in zoom steps, on top of Zoom. Off, those keys reach the program.`,
            this.toggle(t, "st-pane_zoom_keys", s.pane_zoom_keys !== false, (_e, cx) =>
              this.change((q) => {
                if (s.pane_zoom_keys !== false) q.pane_zoom_keys = false;
                else delete q.pane_zoom_keys;
              }, cx),
            ),
            "pane_zoom_keys",
          ),
          this.row(t, "Interface zoom", "Panels, tabs and popups, on top of zoom. Terminals keep their size.", scaleStepper("ui_zoom", s.ui_zoom), "ui_zoom"),
          this.row(t, "Interface text size", "The panels' text only: spacing and icons keep their size.", scaleStepper("ui_text_scale", s.ui_text_scale), "ui_text_scale"),
        ]);
      case "fonts":
        return this.stack([
          this.cardGroup(t, "Interface text", () => [
            fontRow("ui_font", null, "Interface font", s.ui_font_family, DEFAULT_UI_FONT),
            this.row(t, "Interface font weight", "Panels, tabs and popups. Bold text stays as much bolder; terminals keep theirs.", this.stepper(t, "st-ui_font_weight", `${uiWeight}`, (_e, cx) => uiWeightStep(-25, cx), (_e, cx) => uiWeightStep(25, cx)), "ui_font_weight"),
          ]),
          this.cardGroup(t, "Terminal text", () => [
            fontRow("font", "font_size", "Font", s.font_family, DEFAULT_FONT, s.font_size),
            this.row(
              t,
              "Weight",
              own("font_weight", s.font_weight, 500) ? "This layout sets its own; yours shows in the others." : "Bold text is at least 700.",
              this.stepper(t, "st-font_weight", `${s.font_weight}`, (_e, cx) => step("font_weight", s.font_weight, -25, 100, 900, cx), (_e, cx) => step("font_weight", s.font_weight, 25, 100, 900, cx)),
              "font_weight",
            ),
            this.row(
              t,
              "Bold weight",
              own("font_weight_bold", s.font_weight_bold, null) ? "This layout sets its own; yours shows in the others." : "Unset, 700 or the weight when that is heavier.",
              this.stepper(t, "st-font_weight_bold", `${bold}`, (_e, cx) => boldStep(-25, cx), (_e, cx) => boldStep(25, cx)),
              "font_weight_bold",
            ),
            this.row(
              t,
              "Ligatures",
              "Joins pairs like -> and != where the font has them.",
              this.toggle(t, "st-font_ligatures", s.font_ligatures, (_e, cx) =>
                this.change((q) => {
                  if (s.font_ligatures) delete q.font_ligatures;
                  else q.font_ligatures = true;
                }, cx),
              ),
              "font_ligatures",
            ),
          ]),
        ]);
      case "grid":
        return this.cardGroup(t, "Terminal grid", () => [
          this.row(
            t,
            "Line height",
            Math.abs((p.terminal_line_height ?? p.line_height ?? 1.15) - s.terminal_line_height) > 0.001 ? "This layout sets its own; yours shows in the others." : "Row height, as a multiple of the font's height.",
            this.stepper(t, "st-line_height", fraction(s.terminal_line_height), (_e, cx) => lineStep(-0.05, cx), (_e, cx) => lineStep(0.05, cx)),
            "terminal_line_height",
          ),
          this.row(
            t,
            "Scroll speed",
            ownFraction("terminal_scroll_speed", s.terminal_scroll_speed, 1) ? "This layout sets its own; yours shows in the others." : "Wheel and trackpad scrolling, mouse reports to programs included.",
            this.stepper(t, "st-terminal_scroll_speed", `${Math.round(s.terminal_scroll_speed * 100)}%`, (_e, cx) => scrollStep(-0.1, cx), (_e, cx) => scrollStep(0.1, cx)),
            "terminal_scroll_speed",
          ),
          this.row(
            t,
            "Cell width",
            ownFraction("terminal_cell_width", s.terminal_cell_width, 1) ? "This layout sets its own; yours shows in the others." : "Column width, as Ghostty's adjust-cell-width (95% is -5%; Ghostty's very cells when cells snap to the nearest pixel). Letters are placed in their cells as Ghostty places them.",
            this.stepper(t, "st-terminal_cell_width", `${Math.round(s.terminal_cell_width * 100)}%`, (_e, cx) => cellWidthStep(-0.05, cx), (_e, cx) => cellWidthStep(0.05, cx)),
            "terminal_cell_width",
          ),
          this.row(t, "Cell rounding", "Nearest keeps cells and rows within half a pixel of the font's size; Outward rounds cells down and rows up.", this.choicePicker(t, "st-cr", "cell_rounding", CELL_ROUNDINGS), "cell_rounding"),
        ]);
      default:
        return this.stack([
          this.cardGroup(t, "Interface text", () => [
            ...this.thicken(t, "ui_font_thicken", "Thicken interface text", "Panels, tabs and popups as heavy whatever their color (On), or unsmoothed (Off). Terminals follow their own."),
            this.contrast(t, "ui_text_contrast", "Interface contrast", "Crisper edges on the panels' text, at the same weight. Terminals follow their own."),
            this.row(t, "Interface text smoothing", "Trial. Subpixel colors each edge by your display's stripes, on 1x displays; others stay grayscale.", this.choicePicker(t, "st-uitr", "ui_text_rendering", TEXT_RENDERINGS), "ui_text_rendering"),
          ]),
          this.cardGroup(t, "Terminal text", () => [
            ...this.thicken(t, "font_thicken", "Thicken", "Terminal text as heavy whatever its color (On), as Ghostty's font-thicken does, or unsmoothed (Off)."),
            this.contrast(t, "text_contrast", "Contrast", "Crisper edges on terminal text, at the same weight."),
            this.contrast(t, "faint_opacity", "Faint text", "How opaque dim (faint) terminal text draws. 0.5, as Ghostty's faint-opacity.", 0.5),
            this.row(t, "Text smoothing", "Trial. Subpixel colors each edge by your display's stripes, on 1x displays; others stay grayscale.", this.choicePicker(t, "st-tr", "text_rendering", TEXT_RENDERINGS), "text_rendering"),
            ...(this.person.text_rendering === "subpixel" || this.person.ui_text_rendering === "subpixel"
              ? [this.row(t, "Subpixel order", "Your display's color stripes, left to right. Most are RGB.", this.choicePicker(t, "st-so", "subpixel_order", SUBPIXEL_ORDERS), "subpixel_order")]
              : []),
          ]),
        ]);
    }
  }

  // The shown layout's spacing (layoutSpacing() has its clicks on it):
  // set as clicks on it, so its file stays as written. Reset shows where a
  // value differs from the file's (set or not) and puts the file's back.
  spacing(t, cx) {
    const name = shared("layout") ?? "main";
    if (this.layoutFile?.name !== name && this.layoutFileFor !== name) {
      this.layoutFileFor = name;
      cx.spawn(async (cx) => {
        await this.loadLayoutFile();
        this.layoutFileFor = null;
        cx.notify();
      });
    }
    const box = (rows, caption) => this.cardGroup(t, "Spacing", rows, caption);
    const note = (text) => this.plain(div().w_full().px(16).py(12).text_size(12).line_height("17px").text_color(t.muted).child(text));
    // layoutSpacing(), not layout(): this redraws when spacing changes, not on
    // every resize or click on the layout.
    const shown = layoutSpacing();
    const s = spacingOf(shown);
    if (!s) return box(() => [note("This layout shows no tab's panes.")]);
    // Herdr refuses layout.spacing while the file doesn't parse: no steppers then.
    if (this.layoutFile?.name !== name) return box(() => []);
    if (!this.layoutFile.tree && !this.layoutFile.missing) return box(() => [note(`layouts/${name}.json can't be read or has errors: fix it to change spacing.`)]);
    // A step not yet in layoutSpacing() (layout.spacing applies after this returns):
    // the next step counts from it, so quick clicks each move one. Steps
    // belong to the layout they were made on.
    if (this.spacingPendingFor !== name) this.spacingPending = {};
    this.spacingPendingFor = name;
    this.spacingPending ??= {};
    settlePending(this.spacingPending, s, Date.now());
    for (const [key, { value }] of Object.entries(this.spacingPending)) s[key] = value;
    const raw = shown;
    // A missing file's values are the shipped stand-in's, which this can't
    // see: no Reset then.
    const fileRaw = this.layoutFile.tree ? spacingFieldsOf(this.layoutFile.tree) ?? {} : null;
    const clicked = (key) => fileRaw !== null && !sameSpacing(raw[key], fileRaw[key]);
    const round = (v) => Math.round(v * 100) / 100;
    // Pairs read x, y (sides, then top and bottom), as terminal padding does;
    // layouts write padding [y, x].
    const show = (v, key) => {
      if (!Array.isArray(v)) return `${round(v)}`;
      const [a, b] = key === "area_padding" ? [v[1], v[0]] : v;
      return sameSpacing(a, b) ? `${round(a)}` : `${round(a)}, ${round(b)}`;
    };
    const set = (key, value, cx) => {
      if (key === "reset") for (const k of value) delete this.spacingPending[k];
      else this.spacingPending[key] = { value, at: Date.now() };
      run("layout.spacing", { [key]: value });
      this.settleLater(cx);
      cx.notify();
    };
    const steps = (id, value, to, key) => this.stepper(t, id, show(value, key), (_e, cx) => to(-1, cx), (_e, cx) => to(1, cx));
    const reset = (key) => (clicked(key) ? this.button(t, `st-sp-${key}-reset`, "Reset", (_e, cx) => set("reset", [key], cx)) : null);
    const px = (key, title, about) => {
      if (s[key] === null) return null;
      const now = s[key];
      const to = (d, cx) => {
        const next = Array.isArray(now) ? now.map((v) => stepSpacing(v, d)) : stepSpacing(now, d);
        set(key, Array.isArray(next) && next[0] === next[1] ? next[0] : next, cx);
      };
      const r = reset(key);
      return this.row(t, title, about, h_flex().gap(8).items_center().child(steps(`st-sp-${key}`, now, to, key)).when(Boolean(r), (el) => el.child(r)), `layout.spacing.${key}`);
    };
    const [x, y] = s.terminal_padding;
    const axis = (i) => (d, cx) => set("terminal_padding", i === 0 ? [stepSpacing(x, d), y] : [x, stepSpacing(y, d)], cx);
    const tr = reset("terminal_padding");
    const missing = [
      s.pane_gap === null ? "doesn't frame its panes, so they have no gap to set" : null,
      s.area_gap === null ? "has no row or column around its panes, so their container has no spacing to set" : null,
    ].filter(Boolean);
    return box(() => [
      px("pane_gap", "Pane gap", "Space between a tab's panes."),
      px("area_padding", "Pane container padding", "Padding inside the row or column the panes sit in: sides, then top and bottom."),
      px("area_gap", "Pane container gap", "Space between the panes and what sits beside them in that row or column."),
      this.row(
        t,
        "Terminal padding",
        "Space between a terminal's edge and its text: sides, then top and bottom.",
        h_flex()
          .gap(8)
          .items_center()
          .child(steps("st-sp-terminal_padding-x", x, axis(0)))
          .child(steps("st-sp-terminal_padding-y", y, axis(1)))
          .when(Boolean(tr), (el) => el.child(tr)),
        "layout.spacing.terminal_padding",
      ),
    ].filter(Boolean), [...missing.map((m) => `This layout ${m}.`), "For the layout you're in. Its file stays as written; a later edit of the same value there wins."].join(" "));
  }

  // Font thickening (`key` is font_thicken for terminals, ui_font_thicken for
  // the panels): Auto, On or Off, then the strength while it's On. Layouts
  // don't set either. Strength steps by 16 within 0..255, so it lands on each
  // level macOS smoothing draws (about 112, 192, 224 and 255). Auto and 255 are
  // the defaults, left out of settings.json.
  thicken(t, key, label, hint) {
    const strengthKey = `${key}_strength`;
    const on = this.person[key] === true;
    const strength = Math.max(0, Math.min(255, this.person[strengthKey] ?? 255));
    const go = (d, cx) =>
      this.change((q) => {
        const now = Math.max(0, Math.min(255, q[strengthKey] ?? 255));
        const next = Math.max(0, Math.min(255, Math.round((now + d) / 16) * 16));
        if (next === 255) delete q[strengthKey];
        else q[strengthKey] = next;
      }, cx);
    return [
      this.row(t, label, hint, this.choicePicker(t, `st-${key}`, key, THICKENS), key),
      ...(on ? [this.row(t, "Thicken strength", "Like Ghostty's font-thicken-strength; 0 to 96 look the same.", this.stepper(t, `st-${strengthKey}`, `${strength}`, (_e, cx) => go(-16, cx), (_e, cx) => go(16, cx)), strengthKey)] : []),
    ];
  }

  // A fraction (text_contrast for terminals, ui_text_contrast for the panels,
  // unfocused_dim, faint_opacity): 0 to 1 in steps of 0.1. Layouts don't set
  // any. The default (0 unless given) is left out of settings.json.
  contrast(t, key, label, hint, base = 0) {
    const now = Math.max(0, Math.min(1, this.person[key] ?? base));
    const go = (d, cx) =>
      this.change((q) => {
        const was = Math.max(0, Math.min(1, q[key] ?? base));
        const next = Math.max(0, Math.min(1, Math.round((was + d) * 10) / 10));
        if (next === base) delete q[key];
        else q[key] = next;
      }, cx);
    return this.row(t, label, hint, this.stepper(t, `st-${key}`, `${Math.round(now * 10) / 10}`, (_e, cx) => go(-0.1, cx), (_e, cx) => go(0.1, cx)), key);
  }

  // Focus follows mouse: a toggle, then its delay (50 ms steps) while it's on;
  // then copy on select. Off, 150 ms and copying are the defaults, left out of settings.json.
  followsMouse(t) {
    const on = this.person.focus_follows_mouse === true;
    const copies = this.person.copy_on_select !== false;
    const ms = Math.max(0, Math.min(2000, this.person.focus_follows_mouse_delay_ms ?? 150));
    const delay = (d, cx) =>
      this.change((q) => {
        const next = Math.max(0, Math.min(2000, Math.round(((q.focus_follows_mouse_delay_ms ?? 150) + d) / 50) * 50));
        if (next === 150) delete q.focus_follows_mouse_delay_ms;
        else q.focus_follows_mouse_delay_ms = next;
      }, cx);
    return this.cardGroup(t, "Mouse", () => [
      this.row(
        t,
        "Focus follows mouse",
        "Resting the pointer on a terminal pane focuses it. Keys you press keep their pane until the pointer moves.",
        this.toggle(t, "st-focus_follows_mouse", on, (_e, cx) =>
          this.change((q) => {
            if (q.focus_follows_mouse) delete q.focus_follows_mouse;
            else q.focus_follows_mouse = true;
          }, cx),
        ),
        "focus_follows_mouse",
      ),
      ...(on ? [this.row(t, "Focus delay", "How long the pointer rests on a pane first.", this.stepper(t, "st-focus_follows_mouse_delay_ms", `${ms} ms`, (_e, cx) => delay(-50, cx), (_e, cx) => delay(50, cx)), "focus_follows_mouse_delay_ms")] : []),
      this.row(
        t,
        "Copy on select",
        "Text you select in a terminal with the mouse goes to the clipboard as you let go. Off, copy it yourself.",
        this.toggle(t, "st-copy_on_select", copies, (_e, cx) =>
          this.change((q) => {
            if (q.copy_on_select === false) delete q.copy_on_select;
            else q.copy_on_select = false;
          }, cx),
        ),
        "copy_on_select",
      ),
    ]);
  }

  keyboard(t) {
    const choices = [
      ["auto", "Automatic (Alt on US keyboards)"],
      ["on", "Alt"],
      ["off", "Types characters"],
      ["left", "Left Option is Alt"],
      ["right", "Right Option is Alt"],
    ];
    return this.cardGroup(t, "Option key", () => {
      const rows = this.block("Option key", "Use Option for terminal shortcuts (Alt) or to type accents and special characters. Keyboard.", "option_as_alt", choices.map(([value, label], i) => {
        const on = (this.person.option_as_alt ?? "auto") === value;
        return h_flex()
          .id(`st-option-${value}`)
          .gap(10)
          .min_h(52)
          .px(16)
          .py(12)
          .items_center()
          .when(i === 0, (el) => el.rounded_t(10))
          .when(i === choices.length - 1, (el) => el.rounded_b(10))
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.change((p) => { p.option_as_alt = value; }, cx))
          .child(div().text_color(on ? t.accent : t.muted).child(on ? "◉" : "○"))
          .child(div().text_size(13.5).text_color(t.foreground).child(label));
      }));
      return shows(rows) ? rows : [];
    }, "Use Option for terminal shortcuts or to type accents and special characters.");
  }

  // Machines -------------------------------------------------------------

  // One read at a time: a caller while one runs gets that one.
  loadMachines() {
    this.machineLoad ??= this.readMachines().finally(() => { this.machineLoad = null; });
    return this.machineLoad;
  }

  // After a change: a read already running may have started before it, so read once more.
  async refreshMachines() {
    await this.machineLoad;
    await this.loadMachines();
  }

  async readMachines() {
    this.machineLoading = true;
    const herd = herdEnabled() ? herdCommand(["network", "status"]).catch(error => ({ error })) : Promise.resolve(null);
    if (window()?.platform === "windows") {
      try {
        const w = await exec("wsl.exe", ["--list", "--quiet"]);
        if (w.code !== 0) throw new Error(w.stderr || w.stdout || `wsl.exe exited with ${w.code}`);
        this.wslListError = null;
        this.wslDistros = w.stdout
          .split(/\r?\n/)
          .map((s) => s.replace(/\0/g, "").trim())
          .filter((s, i, all) => s && !["docker-desktop", "docker-desktop-data"].includes(s.toLowerCase()) && all.findIndex((d) => d.toLowerCase() === s.toLowerCase()) === i);
      } catch (e) { this.wslListError = `Couldn't list WSL distros: ${String(e)}`; }
    }
    try {
      const r = await hc(["machine", "ls", "--json"]);
      if (r.code !== 0) throw new Error(r.stderr || r.stdout || "Couldn't read machines.");
      const list = JSON.parse(r.stdout).machines;
      if (!Array.isArray(list)) throw new Error("Couldn't read machines.");
      this.machineList = list;
      this.machineError = null;
    } catch (e) {
      this.machineError = String(e);
    } finally {
      this.herd = await herd;
      this.machineLoading = false;
    }
  }

  machineAction(machine, action, cx, name) {
    if (this.machineBusy[machine]) return;
    if (action === "rename" && (!name?.trim() || name.trim() === machine)) return;
    this.machineBusy[machine] = action;
    delete this.machineResults[machine];
    this.machineEdit = null;
    this.handle.focus();
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const args = ["machine", action, machine];
        if (action === "rename") args.push(name.trim());
        const r = await hc(args);
        let payload = null;
        try { payload = JSON.parse(r.stdout || r.stderr); } catch {}
        if (r.code !== 0) throw new Error(payload?.error?.message || (r.stderr || r.stdout || "It didn't work.").trim());
        const message = action === "update"
          ? `Updated ${machine}${payload?.version ? ` to hc ${payload.version}` : ""}; its terminals kept running.`
          : action === "rename" ? `Renamed ${machine} to ${name.trim()}.` : `Removed ${machine}; its terminals keep running there.`;
        if (action === "update") this.machineResults[machine] = { message, ok: true };
        else this.machineNotice = message;
      } catch (e) {
        this.machineResults[machine] = { message: String(e), ok: false };
      } finally {
        // Busy until the list shows the change, so the row doesn't flash its old state.
        await this.refreshMachines();
        delete this.machineBusy[machine];
        cx.notify();
      }
    });
  }

  olderCore(remote, local) {
    const parse = (v) => /^(\d+)\.(\d+)\.(\d+)(?:-([^+]+))?(?:\+.*)?$/.exec(v ?? "");
    const a = parse(remote), b = parse(local);
    if (!a || !b) return false;
    for (let i = 1; i <= 3; i++) {
      if (+a[i] !== +b[i]) return +a[i] < +b[i];
    }
    if (!a[4] || !b[4]) return Boolean(a[4] && !b[4]);
    const x = a[4].split("."), y = b[4].split(".");
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      if (x[i] === y[i]) continue;
      if (x[i] === undefined || y[i] === undefined) return x[i] === undefined;
      const xn = /^\d+$/.test(x[i]), yn = /^\d+$/.test(y[i]);
      return xn && yn ? +x[i] < +y[i] : xn !== yn ? xn : x[i] < y[i];
    }
    return false;
  }

  machineRow(t, m, localVersion) {
    const busy = this.machineBusy[m.name];
    const edit = this.machineEdit?.machine === m.name ? this.machineEdit : null;
    const state = String(m.state ?? "unknown").replace(/[_-]/g, " ");
    const color = ["connected", "online"].includes(m.state) ? t.ansi2 : ["connecting", "reconnecting"].includes(m.state) ? t.working : t.blocked;
    const result = this.machineResults[m.name];
    const members = herdEnabled() ? this.herd?.members ?? [] : [];
    const shadow = m.shadows_network && members.find(member => member.name === m.shadows_network);
    const controls = h_flex().max_w_full().flex_wrap().gap(6).items_center();
    if (busy) controls.child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900)).child(div().text_size(12).text_color(t.muted).child(busy === "update" ? "Updating…" : busy === "rename" ? "Renaming…" : "Removing…"));
    else {
      if (shadow) {
        if (!this.herdBusy) controls.child(this.button(t, `st-switch-${m.name}`, "Switch to herd", (_e, cx) => {
          this.herdAction(["machine", "rm", "--ssh", m.name], cx);
        }));
      } else if (herdEnabled() && this.herd?.admin && !members.some(member => member.name === m.name)) {
        controls.child(this.button(t, `st-add-herd-${m.name}`, "Add to herd", () => this.openMachineAdd("invite", {
          name: m.name, target: m.target, existing: true,
        })));
      }
      if (this.olderCore(m.version, localVersion)) controls.child(this.button(t, `st-m-update-${m.name}`, "Update", (_e, cx) => this.machineAction(m.name, "update", cx)));
      for (const [action, label] of [["rename", "Rename"], ["rm", "Remove"]]) {
        // While its confirmation shows, Remove is the confirmation's button, not this one.
        if (action === "rm" && (shadow || edit?.action === "rm")) continue;
        controls.child(this.button(t, `st-m-${action}-${m.name}`, label, (_e, cx) => {
          this.machineEdit = { machine: m.name, action, name: m.name };
          if (action === "rename") {
            this.renameInput.set_value(m.name);
            this.renameInput.set_selected_range({ start: 0, end: encodeURIComponent(m.name).replace(/%[0-9A-F]{2}/g, "_").length });
            this.renameFocused = true;
            this.renameInput.focus();
          }
          cx.notify();
        }));
      }
    }
    const row = v_flex().w_full().min_h(52).px(16).py(12).gap(8)
      .child(h_flex().gap(10).items_center().flex_wrap()
        .child(div().w(7).h(7).flex_none().rounded(4).bg(color))
        .child(v_flex().flex_grow(1).flex_basis(130).min_w(0).gap(3)
          .child(div().text_size(13.5).text_color(t.foreground).child(m.name))
          .child(div().text_size(12).line_height("17px").text_color(t.muted).child(`SSH · ${m.target ?? ""}${shadow ? " · Also in your herd" : ""} · ${state} · ${m.version ? `hc ${m.version}` : "hc version unknown"}`)))
        .when(m.keeps_running_after_logout === false, el => el.child(div().id(`st-m-logout-${m.name}`)
          .text_color(t.blocked).cursor_pointer().tooltip("Agents stop when you disconnect. Click for the fix.")
          .on_click(() => this.openMachineAdd("ssh")).child("⚠")))
        .child(controls.flex_none()));
    if (m.state === "needs_login") {
      const command = `hc machine login ${m.name}`;
      row.child(v_flex().gap(5)
        .child(div().text_size(12.5).text_color(t.blocked).child("needs a login: run"))
        .child(h_flex().gap(8).items_center()
          .child(div().flex_1().min_w(0).text_size(12.5).text_color(t.foreground).child(command))
          .child(this.button(t, `st-m-login-copy-${m.name}`, this.copiedLogin === command ? "Copied" : "Copy", (_e, cx) => {
            cx.write_to_clipboard(command);
            this.copiedLogin = command;
            cx.notify();
          }))));
    }
    if (busy === "update") row.child(div().text_size(12.5).text_color(t.dim).child("Copying this computer's herdr-core. Its terminals keep running."));
    if (edit && !busy) {
      const cancel = this.button(t, `st-m-cancel-${m.name}`, "Cancel", (_e, cx) => { this.machineEdit = null; this.handle.focus(); cx.notify(); });
      if (edit.action === "rm") row.child(v_flex().gap(8)
        .child(div().text_size(12.5).text_color(t.muted).child(`Remove ${m.name}? Its terminals keep running there.`))
        .child(h_flex().gap(6).child(cancel).child(this.button(t, `st-m-confirm-${m.name}`, "Remove machine", (_e, cx) => this.machineAction(m.name, "rm", cx)))));
      else row.child(v_flex().gap(6)
        .child(div().text_size(12).text_color(t.dim).child("New name (addresses using the old name stop working)"))
        .child(h_flex().gap(6).items_center()
          .child(Input.new(this.renameInput).flex_1().min_w(0).h(32).px(10).rounded(7).border_1().border_color(this.renameFocused ? t.accent : t.input).bg(t.background).text_size(13).text_color(t.foreground))
          .child(cancel).child(this.button(t, `st-m-save-${m.name}`, "Save", (_e, cx) => this.machineAction(m.name, "rename", cx, edit.name)))));
    }
    if (result) row.child(div().text_size(12.5).text_color(result.ok ? t.ansi2 : t.blocked).child(result.message));
    return row;
  }

  selectWsl(value, cx) {
    const now = this.person.wsl ?? null;
    this.picking = null;
    this.handle.focus();
    if (now === value) {
      cx.notify();
      return;
    }
    // Saved at once: the next start applies it, and Setup installs hc or offers a retry there.
    this.change((p) => {
      if (value === null) delete p.wsl;
      else p.wsl = value;
    }, cx);
  }

  wslButton(t) {
    const open = this.picking === "wsl";
    const label = this.person.wsl ? `${this.person.wsl} (WSL)` : "Windows";
    const trigger = h_flex()
      .id("st-wsl-button")
      .min_w(140)
      .px(12)
      .py(5)
      .gap(8)
      .items_center()
      .justify_between()
      .rounded(7)
      .border_1()
      .border_color(open ? t.accent : t.border)
      .bg(t.raised)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .child(div().text_size(13).text_color(t.foreground).child(label))
      .child(svg("mods/workspace-chrome/chevron-down.svg").size(12).text_color(t.muted));
    trigger.on_click((_e, cx) => {
      this.picking = open ? null : "wsl";
      if (open) this.handle.focus();
      cx.notify();
    });
    return Popup.new("st-wsl-popover", trigger)
      .when(open, (el) => el.content(this.wslList(t)));
  }

  wslList(t) {
    const now = this.person.wsl ?? null;
    const distros = [...this.wslDistros];
    if (now && !distros.includes(now)) distros.unshift(now);
    const choices = [[null, "Windows"], ...distros.map((d) => [d, `${d} (WSL)`])];
    return v_flex()
      .id("st-wsl-list")
      .on_mouse_down_out((_e, cx) => { this.picking = null; cx.notify(); })
      .min_w(140)
      .mt(4)
      .p(4)
      .rounded(8)
      .border_1()
      .border_color(t.border)
      .bg(t.popover)
      .shadow_md()
      .children(
        choices.map(([value, label]) => {
          const on = now === value;
          return h_flex()
            .id(`st-wsl-${value ?? "windows"}`)
            .px(10)
            .py(6)
            .gap(12)
            .items_center()
            .justify_between()
            .rounded(6)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => this.selectWsl(value, cx))
            .child(div().text_size(13).text_color(on ? t.foreground : t.muted).child(label))
            .when(on, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(12).text_color(t.accent)));
        }),
      );
  }

  herdStatus(t) {
    const status = this.herd;
    let title = "Reading herd status…";
    let subtitle = "";
    let color = t.dim;
    let cloud = false;
    let paused = false;
    let canInvite = false;
    let canSetup = false;
    if (status?.error) {
      const unsupported = ["usage", "unknown_method", "method_not_found"].includes(status.error.kind);
      title = unsupported ? "Update herdr-core" : "Herd status unavailable";
      subtitle = unsupported ? "Install the latest herdr-core to use Your herd." : status.error.message;
    } else if (status?.sync_state === "removed") {
      title = "Removed";
      subtitle = "This computer was removed from the herd and needs a new invite to rejoin.";
      color = t.blocked;
    } else if (status?.equivocated || status?.sync_state === "equivocated") {
      title = "Quarantined";
      subtitle = "Network conflict detected";
      color = t.blocked;
    } else if (status?.joined) {
      if (status.relay_state === "cut" || status.relay_state === "expired") {
        paused = true;
        title = "Relay access paused";
        color = t.working;
        cloud = true;
        subtitle = "Check your account to restore relay access.";
      } else if (status.sync_state === "kx_mismatch") {
        title = "Update needed";
        color = t.working;
        subtitle = "Update herdr-core to sync.";
      } else if (status.sync_state === "connected") {
        canInvite = status.admin;
        title = "Connected";
        color = t.ansi2;
        cloud = status.mode === "hosted";
        const relay = status.relays?.[0]?.replace(/^https?:\/\//, "").replace(/\/$/, "");
        subtitle = cloud ? "Herdr Cloud" : ["Self-hosted", relay].filter(Boolean).join(" · ");
      } else {
        title = "Offline";
        subtitle = "Reconnecting to herd…";
      }
    } else if (status?.joined === false) {
      canSetup = true;
      title = "Set up your herd";
      subtitle = "Connect another computer or your phone.";
    }

    const controls = h_flex().gap(7).flex_wrap().items_center();
    if (cloud) controls.child(this.button(t, "st-herd-cloud", "cloud.herdr.dev ↗", (_e, cx) => cx.open_url("https://cloud.herdr.dev")));
    if (canInvite) controls.child(this.button(t, "st-herd-invite", "+ Invite a device", () => this.openMachineAdd("invite")));
    if (canSetup) controls.child(this.button(t, "st-herd-setup", "Set up", () => this.openMachineAdd()));
    return v_flex().gap(5).mb(14).rounded(9).border_1().border_color(paused ? t.working + "60" : t.border)
      .bg(paused ? t.working + "12" : t.background)
      .child(this.row(t, title, subtitle, h_flex().gap(8).items_center()
        .child(div().size(8).rounded_full().bg(color)).child(controls)))
      .when(status?.joined && !status.admin, el => el.child(div().px(16).pb(12).text_size(12).text_color(t.muted).child("Limited access")));
  }

  herdAction(args, cx, key = args.join(":")) {
    if (this.herdBusy) return;
    this.herdBusy = true;
    this.herdError = null;
    this.herdFailed = null;
    const run = this.herdRun = {};
    cx.notify();
    cx.spawn(async cx => {
      try {
        await herdCommand(args);
        if (args[0] === "network" || args[1] === "rm" && !args.includes("--ssh")) this.herdDevice = null;
        this.herdConfirm = null;
        await this.refreshMachines();
      } catch (error) {
        this.herdError = error.message;
        // A cancel detaches the run, so a late failure can't offer local removal.
        if (this.herdRun === run) this.herdFailed = key;
      } finally {
        this.herdBusy = false;
        cx.notify();
      }
    });
  }

  memberRow(t, member, machines, device = false) {
    const machine = machines.find(m => m.key === member.key || m.shadows_network === member.name);
    const online = ["connected", "online"].includes(machine?.state) || Boolean(device && member.core_id);
    const about = [device ? accessLabel(member) : "Your herd", member.blocked ? "Blocked" : online ? "Online" : "Offline",
      machine?.version && "hc " + machine.version].filter(Boolean).join(" · ");
    return this.row(t, member.name, about, h_flex().items_center().gap(10)
      .child(div().size(7).rounded_full().bg(online && !member.blocked ? t.ansi2 : t.dim))
      .child(this.button(t, "st-device-" + member.key, "›", (_e, cx) => {
        this.herdDevice = member.key;
        this.herdConfirm = null;
        this.herdError = null;
        cx.notify();
      })));
  }

  deviceDetail(t, member) {
    const machines = (this.herd.members ?? []).filter(m => !m.blocked && m.inbound !== "nobody");
    const all = member.outbound === "everyone";
    const limited = !all || Boolean(member.expires_at);
    const scope = new Set((member.outbound ?? "").split(","));
    // A scope click writes keys; older scopes may name the machines.
    const selected = machine => all || scope.has(machine.name) || scope.has(machine.key);
    const canChange = this.herd.admin && !this.herdBusy;
    const lastAdmin = member.admin && this.herd.members.filter(m => m.admin && !m.expires_at).length <= 1;
    const back = this.button(t, "st-device-back", "← Back", (_e, cx) => {
      this.herdDevice = null; this.herdConfirm = null; this.herdError = null; cx.notify();
    });
    const key = member.fingerprint ?? member.key;
    const admin = !canChange || lastAdmin || limited ? div().text_size(12).text_color(t.muted).child(member.admin ? "On" : "Off")
      : this.button(t, "st-device-admin", member.admin ? "On" : "Off", (_e, cx) => {
        this.herdAction(["machine", "access", member.key, "--admin", member.admin ? "off" : "on"], cx);
      });
    const accessRows = [
      this.row(t, limited ? "Limited access" : "Full access", limited ? "" : "Every machine, no end", div()),
      this.row(t, "Manage the herd", lastAdmin ? "At least one admin is required." : limited ? "Admins need full access with no expiry." : "", admin),
    ];
    // Any device but an admin (who needs every machine) can be limited to some, full access included.
    const scoped = canChange && !member.admin;
    if (machines.length) {
      accessRows.push(v_flex().gap(8).px(16).py(12)
        .child(div().text_size(12).text_color(t.muted).child("Can reach these machines"))
        .child(h_flex().gap(5).flex_wrap().children(machines.map(machine => {
          const on = selected(machine);
          const label = (on ? "✓ " : "") + machine.name;
          if (!scoped) return div().px(6).text_size(12).text_color(on ? t.foreground : t.dim).child(label);
          return this.button(t, "st-device-scope-" + machine.key, label, (_e, cx) => {
            const keys = machines.filter(other => other.key === machine.key ? !on : selected(other)).map(other => other.key);
            const outbound = keys.length === machines.length ? "everyone" : keys.join(",") || "off";
            this.herdAction(["machine", "access", member.key, "--outbound", outbound], cx);
          });
        }))));
    }
    if (limited) {
      if (member.expires_at) {
        const days = Math.max(0, Math.ceil((member.expires_at - Date.now() / 1000) / 86400));
        const expiry = h_flex().gap(6).flex_wrap();
        if (canChange) {
          expiry.child(this.button(t, "st-device-extend", "Extend +7d", (_e, cx) => {
            const seconds = Math.max(0, Math.ceil(member.expires_at - Date.now() / 1000)) + 604800;
            this.herdAction(["machine", "access", member.key, "--extend", seconds + "s"], cx);
          }));
          expiry.child(this.button(t, "st-device-no-expiry", "Remove expiry", (_e, cx) => {
            this.herdAction(["machine", "access", member.key, "--no-expiry"], cx);
          }));
        }
        accessRows.push(this.row(t, days ? "Access ends in " + days + (days === 1 ? " day" : " days") : "Access expired", "", expiry));
      }
    }
    return v_flex().gap(10)
      .child(this.row(t, member.name, member.inbound === "nobody" ? "Other devices" : "Your herd", back))
      .child(this.group(t, "Access", accessRows))
      .child(this.group(t, "Key", [this.row(t, key, "", this.button(t, "st-device-copy", this.herdCopied === key ? "Copied" : "Copy", (_e, cx) => {
        cx.write_to_clipboard(key); this.herdCopied = key; cx.notify();
      }))]))
      .when(this.herd.admin, el => el.child(this.herdDanger(t, "Remove from herd",
        "Remove " + member.name + "? This device will need a new invite to rejoin.",
        ["machine", "rm", member.key])));
  }

  // A button that arms a confirmation, which has its own button: a double click on the
  // first can't do it. The confirmation is this action's (`args`) alone.
  herdDanger(t, title, about, args) {
    const key = args.join(":");
    const confirming = this.herdConfirm === key;
    const buttons = h_flex().gap(6).flex_wrap();
    if (confirming) {
      buttons.child(this.button(t, "st-herd-cancel", "Cancel", (_e, cx) => { this.cancelHerdLeave(); this.herdConfirm = null; cx.notify(); }));
      if (!this.herdBusy) buttons.child(this.button(t, "st-herd-confirm", title, (_e, cx) => {
        if (this.herdConfirm !== key) return;
        this.herdConfirm = null;
        this.herdAction(args, cx);
      }).text_color(t.blocked));
    } else if (!this.herdBusy) {
      buttons.child(this.button(t, "st-herd-danger", title, (_e, cx) => { this.herdConfirm = key; cx.notify(); }).text_color(t.blocked));
    }
    const failedLeave = key === leaveKey && this.herdFailed === key && !confirming && !this.herdBusy;
    return v_flex().mt(9).rounded(8).border_1().border_color(confirming ? t.blocked + "66" : t.border)
      .bg(confirming ? t.blocked + "12" : t.background)
      .child(this.row(t, title, confirming ? about : "", buttons))
      .when(failedLeave, el => el.child(h_flex().px(16).pb(12)
        .child(this.button(t, "st-herd-leave-local", "Remove from this computer anyway", (_e, cx) => {
          if (this.herdFailed === key) this.herdAction([...args, "--local-only"], cx, key);
        }).text_color(t.blocked))));
  }

  // Leaving a failed leave behind: detach a run in flight and drop the local-removal offer.
  cancelHerdLeave() {
    if (!this.herdRun && !this.herdFailed) return false;
    if (this.herdFailed) this.herdError = null;
    this.herdRun = null;
    this.herdFailed = null;
    return true;
  }

  machines(t) {
    const version = updates().core.version;
    const activeWsl = settings()?.wsl ?? null;
    const selectedWsl = this.person.wsl ?? null;
    const hasWsl = window()?.platform === "windows" && (this.wslDistros.length > 0 || Boolean(selectedWsl) || Boolean(activeWsl));
    const connected = Boolean(version);
    const pendingRestart = hasWsl && selectedWsl !== activeWsl;
    const localAbout = `${activeWsl ? `WSL (${activeWsl}) · ` : ""}${connected || !hasWsl ? "Connected · " : ""}${version ? `hc ${version}${forkTag(updates().core.build)}` : "hc version unknown"}${pendingRestart ? ` · Restart to switch to ${selectedWsl ?? "Windows"}` : ""}`;
    const restartBtn = div()
      .id("st-wsl-restart")
      .px(12)
      .py(5)
      .rounded(7)
      .cursor_pointer()
      .bg(t.accent)
      .text_color(t.accent_foreground)
      .text_size(13)
      .font_semibold()
      .hover((s) => s.opacity(0.9))
      .on_click(() => run("app.restart"))
      .child("Restart");
    const statusDot = div().w(7).h(7).rounded(4).bg(t.ansi2);
    const localControl = hasWsl
      ? h_flex()
          .gap(8)
          .items_center()
          .child(this.wslButton(t))
          .when(pendingRestart, (el) => el.child(restartBtn))
          .when(connected, (el) => el.child(statusDot))
      : statusDot;
    const herd = herdEnabled();
    const members = herd ? this.herd?.members ?? [] : [];
    const allMachines = this.machineList ?? [];
    const remote = allMachines.filter(m => !m.temporary && (herd || !m.network));
    const temporary = new Set(allMachines.filter(m => m.temporary).map(m => m.key));
    const ssh = remote.filter(m => !m.network);
    const detail = members.find(m => m.key === this.herdDevice);
    const error = div().text_size(12.5).text_color(t.blocked).child(this.herdError ?? "");
    // Search lists the machines and devices; the herd's status, its danger
    // zone and a device's own page stay out of it.
    const searching = this.words?.length > 0;
    if (detail && !searching) return v_flex().gap(8).child(this.deviceDetail(t, detail))
      .when(Boolean(this.herdError), el => el.child(error));
    const machines = this.cardGroup(t, "Machines", () => {
      const add = this.block("Add an SSH machine", "Another computer, reached over ssh.", null, h_flex().child(this.button(t, "st-m-add", "+ Add SSH machine", () => this.openMachineAdd("ssh"))));
      const quiet = !this.filtering();
      const footer = v_flex().w_full().min_h(52).px(16).py(12).gap(8).justify_center()
        .when(this.machineList === null && !this.machineError && quiet, (el) => el.child(h_flex().gap(8).items_center().child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900)).child(div().text_size(12).text_color(t.muted).child("Reading machines…"))))
        .when(Boolean(this.machineList) && remote.length === 0 && quiet, (el) => el.child(div().text_size(12).text_color(t.muted).child("No other machines yet.")))
        .when(Boolean(this.machineError) && quiet, (el) => el.child(div().text_size(12).text_color(t.blocked).child(this.machineError)))
        .when(Boolean(this.machineNotice) && quiet, (el) => el.child(div().text_size(12).text_color(t.ansi2).child(this.machineNotice)));
      return [
        this.row(t, (herd && this.herd?.own_name) || "This computer", herd && this.herd?.own_name ? "This computer · " + localAbout : localAbout, localControl).id("st-local-machine"),
        ...(hasWsl && this.wslListError ? [this.row(t, "WSL", this.wslListError, div())] : []),
        ...remote.filter(m => m.network && !members.some(member => member.key === m.key)).map(m => this.row(t, m.name, "Your herd", div())),
        ...members.filter(m => !m.is_self && m.inbound !== "nobody" && !m.blocked && !temporary.has(m.key)
          && !ssh.some(s => s.shadows_network === m.name)).map(m => this.memberRow(t, m, remote)),
        ...ssh.map((m) => this.block(m.name, `${m.target ?? ""} machine ssh`, null, this.machineRow(t, m, version))),
        ...(shows(add) ? [footer.child(add)] : []),
      ];
    }, "Shown in your sidebar");
    const devices = members.filter(m => !m.is_self && m.inbound === "nobody");
    // Upstream's spacing for this page, not stack()'s.
    return v_flex().w_full().gap(8).children([
      searching || !herd ? hidden() : this.herdStatus(t),
      machines,
      devices.length > 0 ? this.cardGroup(t, "Other devices", () =>
        devices.map(m => this.memberRow(t, m, allMachines, true)), "Phones & outbound-only peers · not shown in sidebar") : hidden(),
      herd && this.herd?.joined && !searching ? this.herdDanger(t, "Leave this herd",
        leaveDescription(this.herd), ["network", "leave"]) : hidden(),
      this.herdError && !searching ? error : hidden(),
    ].filter(shows));
  }

  // Alerts ---------------------------------------------------------------

  alerts(t) {
    const sounds = this.person.sounds ?? {};
    const on = sounds.enabled !== false;
    const file = (f) => (f ? f.split(/[\\/]/).pop() : "Herdr's sound");
    return this.stack([
      this.cardGroup(t, "Sounds", () => [
        this.row(
          t,
          "Play sounds",
          "When an agent needs you, and when one finishes while you're not looking. A note shows in the corner either way.",
          this.toggle(t, "st-sounds", on, (_e, cx) => this.change((p) => (p.sounds = { ...(p.sounds ?? {}), enabled: !on }), cx)),
          "sounds.enabled",
        ),
        this.row(t, "An agent needs you", file(sounds.blocked), this.button(t, "st-play-blocked", "Play", () => playSound("blocked")), "sounds.blocked"),
        this.row(t, "An agent finished", file(sounds.done), this.button(t, "st-play-done", "Play", () => playSound("done")), "sounds.done"),
      ], "Want your own sounds? Ask your agent to set sounds.done and sounds.blocked in settings.json to an MP3."),
      this.cardGroup(t, "Notifications", () => [
        this.row(
          t,
          "Show notifications",
          "Where app and agent alerts show. When away: toasts, and agent alerts also in the system's notification center while Herdr isn't the app in front. Always: the notification center only. In-app only: toasts. Never for the agent you're looking at.",
          this.choicePicker(t, "st-sn", "system_notifications", SYSTEM_NOTIFICATIONS),
          "system_notifications",
        ),
        this.row(
          t,
          "Notification sound",
          soundsKind(this.person.notification_sounds) === "state" && typeof this.person.notification_sounds === "object"
            ? `By state: ${["done", "blocked", "error"].map((k) => `${k} ${this.person.notification_sounds[k] ?? "none"}`).join(", ")}.`
            : soundsKind(this.person.notification_sounds) === "named"
              ? `${this.person.notification_sounds} for every notification.`
              : "Played by the system notification. By state: Glass when done, Purr when blocked, Basso on an error.",
          this.choicePicker(t, "st-ns", "notification_sounds", NOTIFICATION_SOUNDS, {
            now: soundsKind(this.person.notification_sounds),
            write: (p, value) => {
              if (value === "none") delete p.notification_sounds;
              else if (value === "default") p.notification_sounds = "default";
              else if (soundsKind(p.notification_sounds) !== "state") p.notification_sounds = { ...SOUNDS_BY_STATE };
            },
          }),
          "notification_sounds",
        ),
        this.row(
          t,
          "Marks",
          "The agent's glyph before the title (🤖 Claude) and the state's before the text (✋ ✅ 🔴).",
          this.toggle(t, "st-notification_marks", this.person.notification_marks === true, (_e, cx) =>
            this.change((p) => {
              if (p.notification_marks) delete p.notification_marks;
              else p.notification_marks = true;
            }, cx),
          ),
          "notification_marks",
        ),
        this.row(
          t,
          "Agent icons",
          "The agent's program icon on its notification.",
          this.toggle(t, "st-notification_icons", this.person.notification_icons !== false, (_e, cx) =>
            this.change((p) => {
              if (p.notification_icons === false) delete p.notification_icons;
              else p.notification_icons = false;
            }, cx),
          ),
          "notification_icons",
        ),
        this.row(
          t,
          "Bounce the Dock icon",
          "When an agent needs you while Herdr is in the background.",
          this.toggle(t, "st-dock_bounce", this.person.dock_bounce === true, (_e, cx) =>
            this.change((p) => {
              if (p.dock_bounce) delete p.dock_bounce;
              else p.dock_bounce = true;
            }, cx),
          ),
          "dock_bounce",
        ),
        this.row(
          t,
          "Count waiting agents on the Dock icon",
          "Agents that need you or finished while you weren't looking, as a badge.",
          this.toggle(t, "st-dock_badge", this.person.dock_badge !== false, (_e, cx) =>
            this.change((p) => {
              if (p.dock_badge === false) delete p.dock_badge;
              else p.dock_badge = false;
            }, cx),
          ),
          "dock_badge",
        ),
        this.row(
          t,
          "Send a test notification",
          window()?.platform === "macos"
            ? "The first time, macOS asks whether Herdr may send notifications. Answer here, so no mod's notification is lost to the question."
            : "See how a notification shows outside Herdr.",
          this.button(t, "st-test-notification", "Send", () => run("app.test_notification")),
        ),
      ]),
    ]);
  }

  // Updates --------------------------------------------------------------

  updates(t) {
    const u = updates();
    const a = u.app;
    const c = u.core;
    const checks = !u.off_because && u.checks !== false;
    const at = (secs) => {
      const d = new Date(secs * 1000);
      return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    };
    const asked = this.asked && Date.now() - this.asked < 3000;
    const current = !a.ready && !a.available && !c.ready;
    const result = u.checking ? null : u.checked
      ? `${current ? `${asked ? "✓ " : ""}Up to date. ` : ""}Checked at ${at(u.checked)}.`
      : u.check_failed
        ? "No successful check. Check your connection and try again."
        : u.mode === "off" ? "Automatic checks are off." : "Checks for updates every hour.";
    const check = u.checking
      ? div().px(12).py(5).text_size(13).text_color(t.dim).child("Checking…")
      : this.button(t, "st-check-updates", "Check now", (_e, cx) => {
          this.asked = Date.now();
          run("app.check_updates");
          cx.notify();
        });
    const primary = (id, label, f) =>
      div().id(id).px(12).py(5).rounded(7).cursor_pointer().bg(t.accent).text_color(t.accent_foreground).text_size(13).font_semibold().hover((s) => s.opacity(0.9)).on_click(f).child(label);
    const disabled = "Updates are turned off by HERDR_APP_NO_UPDATE.";
    const ready = !u.off_because && a.updates && a.ready;
    const staged = !ready ? null : u.mode === "auto"
      ? `${ready} is ready. It installs when you quit or restart.`
      : `${ready} is ready. Restart to install it.`;
    let app;
    if (u.off_because) {
      app = [disabled, null];
    } else if (!a.updates) {
      app = ["This build updates with git.", null];
    } else if (a.downloading) {
      app = [a.available ? `Downloading ${a.available}…` : "Downloading…", null];
    } else if (a.available || a.error) {
      app = [
        a.error ? `Download failed. ${a.error}` : `${a.available} is available.`,
        a.available ? primary("st-app-download", a.error ? "Try again" : "Download", () => run("app.download_update")) : null,
      ];
    } else {
      app = [null, null];
    }
    const core = u.off_because
      ? ["In-app core updates are off.", null]
      : c.managed
        ? [`Managed by ${c.managed}.${c.ready ? ` ${c.ready} is available.` : ""}`, null]
        : c.updating
          ? ["Updating… your terminals keep running.", null]
          : c.error
            ? [`The update failed: ${c.error}`, primary("st-core-retry", "Try again", () => run("app.update_core"))]
            : c.ready
              ? [`${c.ready} is available. Your terminals keep running through the update.`, primary("st-core-update", "Update herdr-core", () => run("app.update_core"))]
              : checks
                ? [null, null]
                : ["This build does not check for new core releases.", null];

    const descriptions = {
      auto: "Checks hourly and installs downloaded updates when you quit or restart.",
      notify: "Checks hourly. You choose when to download and restart.",
      off: "Checks only when you choose Check now.",
    };
    return this.stack([
      checks && this.cardGroup(t, "Update mode", () => [
        this.row(t, "App updates", descriptions[u.mode], this.choicePicker(t, "st-updates", "updates", [
          ["auto", "Automatic"], ["notify", "Notify only"], ["off", "Off"],
        ], { now: u.mode }), "updates"),
        this.row(t, "Check for updates", result, check),
      ]),
      this.cardGroup(t, "Herdr", () => [
        this.row(t, `Herdr ${a.version}${forkTag(a.build)}`, [app[0], staged].filter(Boolean).join(" "), h_flex().max_w_full().flex_wrap().gap(8)
          .child(this.button(t, "st-whats-new", "What's new", () => run("app.whats_new")))
          .when(Boolean(app[1]), (el) => el.child(app[1]))
          .when(Boolean(ready), (el) => el.child(primary("st-app-update", "Restart to update", () => run("app.update")))), "update"),
      ]),
      this.cardGroup(t, "herdr-core", () => [
        this.row(t, `herdr-core ${c.version ?? ""}${forkTag(c.build)}`, core[0], core[1] ?? div(), "update"),
      ]),
    ]);
  }


  // Privacy --------------------------------------------------------------

  // A report as it goes out, one line per line of JSON.
  report(t, id, title, about, report) {
    const lines = JSON.stringify(report, null, 2).split("\n");
    return v_flex()
      .w_full()
      .px(16)
      .py(12)
      .gap(4)
      .child(div().text_size(13.5).text_color(t.foreground).child(title))
      .when(Boolean(about), (el) => el.child(div().text_size(12).line_height("17px").text_color(t.muted).child(about)))
      .child(
        v_flex()
          .id(id)
          .mt(4)
          .w_full()
          .min_w(0)
          .p(10)
          .rounded(8)
          .border_1()
          .border_color(t.border)
          .bg(t.background)
          .children(lines.map((l) => div().font_family(DEFAULT_FONT).text_size(12).line_height("17px").text_color(t.muted).child(l || " "))),
      );
  }

  privacy(t) {
    const s = telemetry();
    const on = s ? s.setting : this.person.telemetry !== false;
    const at = (secs) => new Date(secs * 1000).toLocaleString();
    const why = s?.off_because ? `Off for now: ${s.off_because} is set where Herdr started.` : null;
    const off = this.showData && !s?.enabled;
    return this.cardGroup(t, "Usage data", () => {
      const rows = [
        this.row(
          t,
          "Share anonymous usage data",
          why ?? "Once a day: which agents and features you use, how many spaces and tabs, your system and Herdr's version. Never what's in your terminals, never names of files, folders or projects.",
          this.toggle(t, "st-telemetry", on, (_e, cx) =>
            this.change((p) => {
              if (on) p.telemetry = false;
              else delete p.telemetry;
            }, cx),
          ),
          "telemetry",
        ),
        this.row(
          t,
          "What we send",
          s && !s.sends ? "This build never sends: it's built from source. You can still see what a release would send." : "Exactly what leaves your computer, word for word.",
          this.button(t, "st-telemetry-show", this.showData ? "Hide" : "Show", (_e, cx) => {
            this.showData = !this.showData;
            cx.notify();
          }),
        ),
      ];
      if (!this.showData || off || this.filtering()) return rows;
      rows.push(...s.queued.map((r, i) => this.report(t, `st-tq-${i}`, `Waiting to send: ${r.day}`, "Sent as is, soon.", r)));
      if (s.draft) rows.push(this.report(t, "st-td", "Today so far", "A draft: it changes until the day ends (UTC), then goes out once.", s.draft));
      if (s.last_sent) rows.push(this.report(t, "st-tl", `Last sent: ${s.last_sent.report.day}`, `Sent ${at(s.last_sent.at)}.`, s.last_sent.report));
      return rows;
    }, off ? "Nothing is collected or sent while it's off." : null);
  }

  // cmd-f (ctrl-f) and typing start a search; esc clears it, then leaves the
  // field, then closes what's open.
  onKey(e, cx) {
    const k = e.key;
    const m = e.modifiers ?? {};
    if (k === "f" && (window()?.platform === "macos" ? m.platform : m.control) && !m.alt && !m.shift) {
      this.searchInput.focus();
      this.searchInput.set_selected_range({ start: 0, end: encodeURIComponent(this.query).replace(/%[0-9A-F]{2}/g, "_").length });
      cx.stop_propagation();
      cx.notify();
      return;
    }
    // Keys typed into a mod's text setting are the field's, while a search shows it
    // too; esc leaves it (blur writes what it holds, as leaving it any other way).
    if (this.modFocused) {
      if (k !== "escape") return;
      this.handle.focus();
      cx.stop_propagation();
      cx.notify();
      return;
    }
    if (this.searchFocused || this.query) {
      if (k !== "escape") {
        if (!this.typesIntoSearch(e)) return;
        this.searchInput.focus();
        this.setQuery(this.query + e.key_char);
      } else if (this.query) {
        this.setQuery("");
        // A font list or rename opened in the results isn't on the page now shown.
        if (this.picking || this.machineEdit) {
          this.picking = null;
          this.machineEdit = null;
          this.handle.focus();
        }
      } else this.handle.focus();
      cx.stop_propagation();
      cx.notify();
      return;
    }
    // Keys typed into the theme filter are the filter's; esc leaves it.
    if (this.themeInputFocused) {
      if (k !== "escape") return;
      this.handle.focus();
      cx.stop_propagation();
      cx.notify();
      return;
    }
    // Arrows walk the sidebar: up and down to the page before or after (its
    // group opens), left and right close and open the shown page's group.
    const bare = !m.platform && !m.control && !m.alt && !m.shift && !m.function;
    if (bare && ["up", "down", "left", "right"].includes(k) && !this.picking && !this.renameFocused && !this.machineEdit) {
      const g = groupOf(this.section);
      if (k === "left" || k === "right") {
        if (this.open.has(g) !== (k === "right")) this.toggleGroup(g);
      } else {
        const i = PAGES.findIndex((p) => p.id === this.section) + (k === "down" ? 1 : -1);
        this.go(PAGES[Math.max(0, Math.min(PAGES.length - 1, i))].id, cx);
      }
      cx.stop_propagation();
      cx.notify();
      return;
    }
    if (this.typesIntoSearch(e)) {
      this.searchInput.focus();
      this.setQuery(e.key_char);
      cx.stop_propagation();
      cx.notify();
      return;
    }
    if (k !== "escape") return;
    this.dismiss(cx);
    cx.stop_propagation();
  }

  // ----------------------------------------------------------------------

  // The sidebar's groups and pages. While searching, a group with a match is
  // open (what's remembered stays as it was) and each page says how many match.
  sidebar(t, waiting) {
    const counts = this.words.length && this.index && !this.indexing ? this.match().pages : null;
    const sel = tonal(t, window()?.active !== false);
    const badge = (n) => div().px(6).rounded(8).text_size(11).text_color(sel.text).bg(sel.fill).child(`${n}`);
    const dot = () => div().w(7).h(7).rounded(4).bg(t.accent);
    const pill = (el, on) => el.rounded(8).cursor_pointer().when(on, (e) => e.bg(sel.fill)).when(!on, (e) => e.hover((st) => st.bg(hoverFill(t))));
    return v_flex()
      .id("st-nav")
      .flex_1()
      .min_h(0)
      .gap(1)
      .overflow_y_scrollbar()
      .children(
        GROUPS.map((g) => {
          const found = counts ? g.pages.reduce((n, [id]) => n + (counts.get(id) ?? 0), 0) : 0;
          const open = this.open.has(g.id) || found > 0;
          return v_flex()
            .gap(1)
            .child(
              pill(h_flex().id(`st-g-${g.id}`).gap(8).px(8).py(6).items_center(), false)
                // While searching, groups show where the matches are; what's kept waits.
                .on_click((_e, cx) => {
                  if (counts) return;
                  this.toggleGroup(g.id);
                  cx.notify();
                })
                .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none().text_color(t.dim))
                .child(svg(I(g.icon)).size(15).flex_none().text_color(t.dim))
                .child(div().flex_1().text_size(13.5).text_color(open ? t.foreground : t.muted).child(g.title))
                .when(found > 0, (el) => el.child(badge(found)))
                .when(!open && waiting && g.pages.some(([id]) => id === "updates"), (el) => el.child(dot())),
            )
            .when(open, (el) =>
              el.children(
                g.pages.map(([id, title]) => {
                  // While searching no page is the one shown.
                  const on = id === this.section && !this.words.length;
                  const n = counts?.get(id) ?? 0;
                  return pill(h_flex().id(`st-s-${id}`).pl(41).pr(8).py(5).items_center(), on)
                    .on_click((_e, cx) => this.go(id, cx))
                    .child(div().flex_1().text_size(13).text_color(on ? sel.text : counts && !n ? t.dim : t.muted).when(on, (e) => e.font_semibold()).child(title))
                    .when(n > 0, (e) => e.child(badge(n)))
                    .when(id === "updates" && waiting, (e) => e.child(dot()));
                }),
              ),
            );
        }),
      );
  }

  render(cx) {
    const t = theme();
    const u = updates();
    const waiting = Boolean(u.app.ready || (u.app.available && !(u.mode === "auto" && u.app.downloading)) || (u.core.ready && !u.core.managed));
    // The page first: while searching it builds the index the sidebar counts from.
    const page = this.words.length ? this.results(t, cx) : ((this.place = { page: this.section, heading: "" }), this.page(this.section, t, cx));
    const viewport = globalThis.window.viewport_size();
    const zoom = settings().zoom;
    const compact = viewport.width / zoom < 700;
    // Back to the front (or opened again by app.settings): settings.json may have changed meanwhile.
    const active = Boolean(window()?.active && this.handle.is_focused());
    if (active && !this.active) this.reload(cx);
    this.active = active;
    // Settings is a window: a press on its title moves it, so the rest keeps its presses.
    const own = (el) => el.on_mouse_down("left", (_e, cx) => cx.stop_propagation());
    const closeButton = own(div().id("st-close").size(26).flex_none().rounded(6).flex().items_center().justify_center()
      .cursor_pointer().text_color(t.dim).hover((s) => s.bg(hoverFill(t)).text_color(t.foreground))
      .tooltip("Close Settings")
      .on_click(() => this.close())
      .child(svg("mods/workspace-chrome/x.svg").size(14)));
    const nav = v_flex()
      .flex_none()
      .w(compact ? 160 : 200)
      .min_h(0)
      .p(10)
      .gap(2)
      .border_r(1)
      .border_color(t.border)
      .child(h_flex().id("st-title").pl(10).pt(2).pb(8).items_center().justify_between()
        // Takes the keyboard back for Settings' keys, and still moves the window.
        .on_mouse_down("left", () => { if (!this.picking && !this.handle.is_focused()) this.handle.focus(); })
        .child(div().text_size(16).font_semibold().text_color(t.foreground).child("Settings"))
        .child(closeButton))
      .child(
        own(h_flex())
          .id("st-search")
          .mb(8)
          .h(30)
          .px(8)
          .gap(6)
          .items_center()
          .rounded(7)
          .border_1()
          .border_color(this.searchFocused ? t.accent : t.border)
          .bg(t.background)
          .child(svg("mods/workspace-chrome/search.svg").size(13).flex_none().text_color(t.dim))
          .child(Input.new(this.searchInput).flex_1().min_w(0).h(28).text_size(13).text_color(t.foreground)),
      )
      .child(own(this.sidebar(t, waiting)));
    return h_flex()
      .id("settings")
      .track_focus(this.handle)
      .when(Boolean(this.picking), (el) => el.on_action("overlay.close", (_e, cx) => {
        this.picking = null;
        this.handle.focus();
        cx.stop_propagation();
        cx.notify();
      }))
      .w_full()
      .h(Math.max(1, Math.min(620, viewport.height * 0.85 / zoom - 2)))
      .min_h(0)
      .items_start()
      .on_key_down((e, cx) => this.onKey(e, cx))
      .child(nav.h_full().child(own(this.button(t, "st-feedback", "Send feedback", () => run("app.feedback"))).whitespace_nowrap()))
      .child(
        // A bar that always shows: the pages are taller than the dialog and
        // people should see that they scroll.
        own(div())
          .relative()
          .flex_1()
          .min_w(0)
          .h_full()
          .child(
            div()
              .id("st-body")
              .size_full()
              .overflow_y_scroll()
              // Padding inside, not on the scroll area: there it counts as
              // content and a page that fits still shows a bar.
              .child(
                div()
                  .px(compact ? 14 : 28)
                  .py(compact ? 16 : 22)
                  .child(page),
              ),
          )
          .child(Scrollbar.vertical("st-body").mode("always").absolute().inset_0()),
      );
  }
}
