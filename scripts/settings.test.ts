import { test, expect } from "bun:test";
import { readFile } from "node:fs/promises";

// The Settings window's Text and Look pages without a window or a core: their steppers
// and what a click writes to settings.json.
class Element {
  nodes: Element[] = [];
  calls: Record<string, any[]> = {};
  constructor() {
    const proxy: Element = new Proxy(this, {
      get: (target, key: string) => key in target ? (target as any)[key] : (...args: any[]) => {
        if (key === "child") target.nodes.push(args[0]);
        else if (key === "children") target.nodes.push(...args[0]);
        else if (key === "when") { if (args[0]) args[1](proxy); }
        else target.calls[key] = args;
        return proxy;
      },
    });
    return proxy;
  }
}
const element = () => new Element();
// The window's props: app.settings' section.
let propsNow: Record<string, any> = {};
// The window: its platform, and whether it's the active one.
let windowNow: Record<string, any> = { platform: "linux" };
// What toastLooks() gives the Settings window's toast previews.
let looksNow: Record<string, any> = {};
// What themes() lists, and shared.json apart from the layout's name.
let themeList: any[] = [];
const sharedDisk: Record<string, any> = {};
// shared("herd.enabled"): HERDR_HERD=1 where Herdr started.
let herdOn = true;
// Overlays closed and opened, and what nextCommand() gives next (null: no more).
const overlayChanges: unknown[][] = [];
const commandQueue: string[] = [];
// What `hc machine ls` lists.
let machineDisk: any[] = [];
// An input field: its text, whether it was focused, and the range last selected.
const fakeInput = () => {
  const input = { text: "", focused: false, selected: null as any, on() {}, focus() { input.focused = true; }, value: () => input.text, set_value(v: string) { input.text = v; }, set_selected_range(r: any) { input.selected = r; } };
  return input;
};
// The app's layoutSpacing() for a tree: the mod's own spacingFieldsOf, set once the mod loads.
let fieldsOf: (tree: any) => any = () => null;
const source = await readFile(new URL("../defaults/frame/settings/main.js", import.meta.url), "utf8");
let composed: Record<string, any> = {};
// The shipped mods' schemas, as modSchemas() lists them; the person's values as Herdr keeps
// them (behind modSettings / setModSetting), and every write.
const schemaOf = async (mod: string) => JSON.parse(await readFile(new URL(`../defaults/mods/${mod}/mod.schema.json`, import.meta.url), "utf8")).properties.settings.properties;
const modSchemaList = [{ mod: "agents", title: "Agents", settings: await schemaOf("agents") }, { mod: "pane", title: "Pane header", settings: await schemaOf("pane") }, { mod: "demo", title: "Demo", settings: { look: { title: "Look", type: "string", enum: ["a", "b"], "x-labels": ["A", "B"], default: "a" }, on: { title: "On", type: "boolean", default: false } } }];
const modDisk: Record<string, Record<string, any>> = {};
const modWrites: any[] = [];
// While set, a write lands on disk but modSettings() still gives what Herdr read before it.
const modLag: { on: boolean; seen: Record<string, Record<string, any>> } = { on: false, seen: {} };
const modDefaults = (mod: string) => Object.fromEntries(Object.entries(modSchemaList.find((m) => m.mod === mod)?.settings ?? {}).map(([k, s]: [string, any]) => [k, s.default]));
// What layouts() lists.
let layoutList = ["win98"];
// A layout that declares options (its root `options`), as layout() gives it.
const optionsLayout = () => ({
  options: {
    zebra: { kind: "switch", label: "Zebra", default: false },
    apple: { kind: "switch", label: "Apple", default: true },
    mode: { kind: "choice", label: "Sidebar button", default: "rail", choices: [
      { value: "rail", label: "Rail" }, { value: "hide", label: "Hide" },
    ] },
  },
});

// settings.json as `raw`, and layouts/example.json shown with its options.
function resetDisk(raw: string | null, { fail, readFail, race }: Pick<typeof disk, "fail" | "readFail" | "race"> = {}) {
  Object.assign(disk, { raw, writes: 0, fail, readFail, race, beforeWrite: undefined, toasts: [] });
  Object.assign(layoutDisk, { name: "example", shown: optionsLayout(), runs: [] });
}

// Holds the next settings.json write until released, saying when it started.
function delayNextWrite() {
  let signalStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { signalStarted = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  disk.beforeWrite = () => {
    disk.beforeWrite = undefined;
    signalStarted();
    return released;
  };
  return { started, release };
}
// What unavailableLayoutOptions() gives: positions of the shown layout's options its mods block.
let unavailable: Record<string, unknown> = {};
// What `wsl.exe --list --quiet` gives through exec(), or throws.
let wslList: { code: number; stdout: string; stderr: string } | Error = { code: 0, stdout: "", stderr: "" };
// While set, what every hc() call gets, in place of the `hc machine ls` stand-in.
let herdHc: ((args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>) | undefined;
const values: Record<string, any> = {
  exec: async () => {
    if (wslList instanceof Error) throw wslList;
    return wslList;
  },
  modSchemas: () => modSchemaList,
  modSettings: (mod: string) => ({ ...modDefaults(mod), ...(modLag.on ? modLag.seen[mod] : modDisk[mod]) }),
  setModSetting: (key: string, value: any, mod: string) => {
    modWrites.push([mod, key, value]);
    if (modLag.on) modLag.seen[mod] ??= { ...modDisk[mod] };
    modDisk[mod] ??= {};
    if (value === null) delete modDisk[mod][key];
    else modDisk[mod][key] = value;
    return { ...modDefaults(mod), ...modDisk[mod] };
  },
  View: class {}, div: element, svg: element, image: element, v_flex: element, h_flex: element,
  Scrollbar: { vertical: element }, Input: { new: element }, InputState: { new: () => fakeInput() }, Popup: { new: element },
  // The theme grid's list: what it was given, and where its handle was asked to scroll.
  v_virtual_list: (...args: any[]) => { const list = element(); list.calls.v_virtual_list = args; return list; },
  VirtualListScrollHandle: { new: () => { const handle = { scrolls: [] as any[], scroll_to_item(i: number, how: string) { handle.scrolls.push([i, how]); } }; return handle; } },
  toastLooks: () => looksNow,
  closeOverlay: (id: string) => overlayChanges.push(["close", id]),
  openOverlay: (spec: unknown) => overlayChanges.push(["open", spec]),
  nextCommand: async () => commandQueue.shift() ?? null,
  // Herdr's cursor effect preview: an element that remembers its id and props.
  CursorPreview: { new: (id: string, props: any) => { const el = element(); el.calls.cursorPreview = [id, props]; return el; } },
  themes: () => themeList, layouts: () => layoutList, layoutOptions: () => ({}), unavailableLayoutOptions: () => unavailable, setShared: (key: string, value: any) => { sharedDisk[key] = value; },
  settings: () => ({ theme_dark: "ayu-mirage", theme_light: "ayu-light", ...composed }), window: () => windowNow, props: () => propsNow,
  // Pages search reads besides Text and Look: a build from source that checks nothing.
  updates: () => ({ app: { version: "0.1.0", updates: false }, core: { version: "0.1.17" }, checks: false }), telemetry: () => null,
  hc: async (args: string[]) => herdHc ? herdHc(args) : (args.join(" ") === "machine ls --json" ? { code: 0, stdout: JSON.stringify({ machines: machineDisk }) } : { code: 1, stderr: "no" }),
  // Herdr's preview of a pane_header_info template: here, the template as one segment (a test may swap it).
  headerInfoPreview: (template: string) => previewOf(template),
  // Herdr's preview of an agents_card_info template on the sample agent: here, each segment as written (a test may swap it).
  cardInfoPreview: (template: string | null) => cardPreviewOf(template),
  appHome: () => "/home", notify: (n: any) => { disk.toasts.push(n); },
  shared: (key: string) => (key === "layout" ? layoutDisk.name : key === "herd.enabled" ? herdOn : sharedDisk[key]), run: (name: string, args: any) => { layoutDisk.runs.push([name, args]); },
  layout: () => { layoutDisk.layoutReads++; return layoutDisk.shown; },
  layoutSpacing: () => fieldsOf(layoutDisk.shown),
  readTextFile: async (path: string) => {
    if (path.startsWith("/home/layouts/")) {
      if (layoutDisk.readFail) throw new Error(layoutDisk.readFail);
      return path === `/home/layouts/${layoutDisk.name}.json` ? layoutDisk.raw : null;
    }
    if (disk.readFail) throw new Error(disk.readFail);
    return disk.raw;
  },
  writeTextFile: async (path: string, text: string, expected: string | null) => {
    if (path.startsWith("/home/layouts/")) {
      layoutDisk.writes++;
      if (path !== `/home/layouts/${layoutDisk.name}.json` || expected !== layoutDisk.raw) throw new Error("changed since read");
      layoutDisk.raw = text;
      return;
    }
    disk.writes++;
    if (disk.beforeWrite) await disk.beforeWrite();
    if (disk.fail) throw new Error(disk.fail);
    if (disk.race !== undefined) {
      disk.raw = disk.race;
      disk.race = undefined;
    }
    if (expected !== disk.raw) throw new Error("changed since read");
    disk.raw = text;
  },
};
// What cardInfoPreview gives: the default resolved as Herdr does, else the template's segments as written.
let cardPreviewOf = (template: string | null): any => {
  const parts = (template ?? "{remote} · {space}").split(/[·|]/).map((p) => p.trim()).filter(Boolean)
    .map((p) => p.replace("{remote}", "vps").replace("{space}", "herdr-app"));
  return parts.length ? { text: parts.join(" · "), segments: parts.map((text, i) => ({ sep: i ? " · " : "", text, ask: false })) } : null;
};
// What headerInfoPreview gives for a template.
let previewOf = (template: string): any => ({ text: template, segments: [{ sep: "", text: template, ask: false }] });
// settings.json as the mod sees it through readTextFile / writeTextFile.
const disk: { raw: string | null; writes: number; fail?: string; readFail?: string; race?: string; beforeWrite?: () => Promise<void>; toasts: any[] } = { raw: null, writes: 0, toasts: [] };
// Timers the Settings window starts, and a click's context that records them.
type FakeTimer = { ms: number; f: (cx: any) => void; every: boolean; cancelled: boolean; cancel(): void; is_done(): boolean };
const timers: FakeTimer[] = [];
const fakeTimer = (every: boolean) => (ms: number, f: (cx: any) => void) => {
  const t: FakeTimer = { ms, f, every, cancelled: false, cancel() { t.cancelled = true; }, is_done: () => t.cancelled };
  timers.push(t);
  return t;
};
const clickCx = () => ({ notify() {}, timer: { after: fakeTimer(false), every: fakeTimer(true) } });
const live = () => timers.filter((t) => !t.cancelled);
// The shown layout's file (layouts/<name>.json), apart from settings.json.
const layoutDisk: { name: string; raw: string | null; shown: any; writes: number; runs: any[]; layoutReads: number; readFail?: string } = { name: "mine", raw: null, shown: null, writes: 0, runs: [], layoutReads: 0 };
const names = [...source.matchAll(/^import \{([^}]*)\}/gm)].flatMap(m => m[1].split(",").map(n => n.trim()));
const args = names.map(name => values[name] ?? (() => undefined));
const body = source
  .replace(/^import .*;\n/gm, "")
  .replace(/^export function /gm, "function ")
  .replace("export default class Settings", "const Settings = class Settings")
  + "\nreturn { Settings, scaleStep, spacingOf, spacingFieldsOf, sameSpacing, settlePending, searchWords, wordSpan, matchSetting, markRuns, pageFor, over, contrast, tonal, forkTag, oklch, themeTemperature, themeContrast, themeLook };";
const { Settings, scaleStep, spacingOf, spacingFieldsOf, sameSpacing, settlePending, searchWords, wordSpan, matchSetting, markRuns, pageFor, over, contrast, tonal, forkTag, oklch, themeTemperature, themeContrast, themeLook } = new Function(...names, body)(...args);
fieldsOf = spacingFieldsOf;
const spacingOfTree = (tree: any) => spacingOf(spacingFieldsOf(tree));

function find(root: Element, id: string): Element {
  if (root?.calls?.id?.[0] === id) return root;
  for (const child of root?.nodes ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return undefined as any;
}

// What clicking `id` under `root` runs, if it's drawn.
const clickOf = (root: Element, id: string) => find(root, id)?.calls.on_click?.[0];

/** Clicks `id` on the Text group's pages (or `page`) with `person` in settings.json; what gets written. */
function click(person: Record<string, any>, shown: Record<string, any>, id: string, real: string[] = [], page: string | string[] = ["zoom", "fonts", "grid", "rendering"]) {
  composed = { zoom: 1, font_size: 14, font_weight: 500, line_height: 1.15, terminal_cell_width: 1, ui_scale_ranges: { ui_zoom: [0.75, 1.5], ui_text_scale: [0.8, 1.3] }, ...shown };
  const view = new Settings();
  view.person = person;
  for (const part of ["layoutPicker", "spacing", "choicePicker", "fontButton", "fontList"]) if (!real.includes(part)) view[part] = element;
  let written: Record<string, any> | undefined;
  view.change = (edit: (q: Record<string, any>) => void) => {
    written = structuredClone(person);
    edit(written);
  };
  const theme = new Proxy({}, { get: () => "#000000" });
  const button = [page].flat().map((p) => find(view.page(p, theme, {}), id)).find(Boolean);
  if (real.includes("shown?")) return button;
  expect(button).toBeDefined();
  button.calls.on_click[0](null, {});
  return written;
}

test("dock badge: on unless false, and a click toggles the key in settings.json", () => {
  const toggle = (person: Record<string, any>) => click(person, {}, "st-dock_badge", ["choicePicker"], "alerts");
  expect(toggle({})).toEqual({ dock_badge: false });
  expect(toggle({ dock_badge: false, dock_bounce: true })).toEqual({ dock_bounce: true });
});

test("notification sound, marks and icons write settings.json's keys", () => {
  const pick = (person: Record<string, any>, label: string) => click(person, {}, `st-ns-${label}`, ["choicePicker"], "alerts");
  expect(pick({}, "System")).toEqual({ notification_sounds: "default" });
  expect(pick({ notification_sounds: "default" }, "Silent")).toEqual({});
  expect(pick({}, "By state")).toEqual({ notification_sounds: { done: "Glass", blocked: "Purr", error: "Basso" } });
  // A per-state choice of the person's own stays as it is.
  expect(pick({ notification_sounds: { done: "Hero" } }, "By state")).toEqual({ notification_sounds: { done: "Hero" } });
  expect(pick({ notification_sounds: "Ping" }, "Silent")).toEqual({});
  const toggle = (person: Record<string, any>, id: string) => click(person, {}, id, ["choicePicker"], "alerts");
  expect(toggle({}, "st-notification_marks")).toEqual({ notification_marks: true });
  expect(toggle({ notification_marks: true }, "st-notification_marks")).toEqual({});
  expect(toggle({}, "st-notification_icons")).toEqual({ notification_icons: false });
  expect(toggle({ notification_icons: false }, "st-notification_icons")).toEqual({});
});

test("interface scale steppers step 5% from the value in use", () => {
  expect(click({}, { ui_zoom: 1, ui_text_scale: 1 }, "st-ui_zoom-plus")).toEqual({ ui_zoom: 1.05 });
  expect(click({ ui_text_scale: 1.1 }, { ui_zoom: 1, ui_text_scale: 1.1 }, "st-ui_text_scale-minus")).toEqual({ ui_text_scale: 1.05 });
  // Out of range in settings.json: Herdr uses the end, so the first click moves off it.
  expect(click({ ui_zoom: 9 }, { ui_zoom: 1.5, ui_text_scale: 1 }, "st-ui_zoom-minus")).toEqual({ ui_zoom: 1.45 });
  expect(click({ ui_zoom: 1.5 }, { ui_zoom: 1.5, ui_text_scale: 1 }, "st-ui_zoom-plus")).toEqual({ ui_zoom: 1.5 });
  // Back at 100%, the key leaves settings.json.
  expect(click({ ui_zoom: 1.05, font_size: 15 }, { ui_zoom: 1.05, ui_text_scale: 1 }, "st-ui_zoom-minus")).toEqual({ font_size: 15 });
});

test("pane zoom keys: on unless false, and a click toggles the key in settings.json", () => {
  // On by default: the click writes false.
  expect(click({}, {}, "st-pane_zoom_keys")).toEqual({ pane_zoom_keys: false });
  expect(click({ zoom: 1.1 }, { pane_zoom_keys: true }, "st-pane_zoom_keys")).toEqual({ zoom: 1.1, pane_zoom_keys: false });
  // Off: the click turns it back on by leaving the key out.
  expect(click({ pane_zoom_keys: false, zoom: 1.1 }, { pane_zoom_keys: false }, "st-pane_zoom_keys")).toEqual({ zoom: 1.1 });
});

test("scale steps stay in the range Rust publishes, in hundredths", () => {
  const f32 = (v: number) => Math.fround(v);
  expect(scaleStep(undefined, 1, 0.05, [f32(0.8), f32(1.3)])).toBe(1.05);
  expect(scaleStep(0.85, 0.85, -0.05, [f32(0.8), f32(1.3)])).toBe(0.8);
  expect(scaleStep(0.8, 0.8, -0.05, [f32(0.8), f32(1.3)])).toBe(0.8);
  expect(scaleStep("big", 1.2, 0.05, [0.75, 1.5])).toBe(1.25);
  expect(scaleStep(Number.NaN, 1, -0.05, [0.75, 1.5])).toBe(0.95);
});

function settled(invoke: (cx: unknown) => void) {
  return new Promise<void>((done) => {
    invoke({ spawn: (task: (cx: unknown) => Promise<void>) => task({ notify: done }) });
  });
}

async function change(raw: string | null, edit: (q: Record<string, any>) => void, fail?: string, readFail?: string) {
  resetDisk(raw, { fail, readFail });
  const view = new Settings();
  await settled((cx) => view.change(edit, cx));
  return { view, toasts: disk.toasts };
}

test("unavailable positions keep their row, explain why, and cannot be clicked", () => {
  resetDisk(null);
  unavailable = {
    zebra: { blocked: { off: ["usage"] }, active: "on" },
    mode: { blocked: { hide: ["panel"] }, active: "rail" },
  };
  try {
    const view = new Settings();
    const tree = view.layoutOptionRows({});
    const strings = textsOf(tree);
    expect(strings).toContain("Zebra");
    expect(strings).toContain("Requires mod: usage.");
    expect(strings).toContain("Requires mod: panel.");
    const click = (id: string) => find(tree, id)?.calls.on_click?.[0];
    expect(find(tree, "st-opt-zebra-0")).toBeDefined();
    expect(click("st-opt-zebra-0")).toBeUndefined();
    expect(click("st-opt-zebra-1")).toBeFunction();
    expect(click("st-opt-mode-0")).toBeFunction();
    expect(click("st-opt-mode-1")).toBeUndefined();
  } finally {
    unavailable = {};
  }
});

test("a change writes settings.json, keeping what else it holds", async () => {
  const { view, toasts } = await change('{"font_size": 15}', (q) => { q.wsl = "Ubuntu"; });
  expect(JSON.parse(disk.raw!)).toEqual({ font_size: 15, wsl: "Ubuntu" });
  expect(view.person).toEqual({ font_size: 15, wsl: "Ubuntu" });
  expect(toasts).toEqual([]);
});

type Choice = (value: string, cx: unknown) => void;

function captureChoice(view: InstanceType<typeof Settings>, render: () => void) {
  let choose!: Choice;
  view.layoutOptionPicker = (_t: unknown, _id: string, _options: unknown, _selected: unknown, action: Choice) => {
    choose = action;
    return element();
  };
  render();
  return (value: string) => settled((cx) => choose(value, cx));
}

async function clickFirstOption(raw: string, race?: string, clicks = 1) {
  resetDisk(raw, { race });
  const view = new Settings();
  const labels: string[] = [];
  const actions: ((event: unknown, cx: unknown) => void)[] = [];
  view.row = (_t: unknown, label: string) => { labels.push(label); return element(); };
  view.toggle = (_t: unknown, _id: string, _on: boolean, action: (event: unknown, cx: unknown) => void) => {
    actions.push(action);
    return element();
  };
  captureChoice(view, () => view.layoutOptionRows({}));
  expect(labels).toEqual(["Zebra", "Apple", "Sidebar button"]);
  await Promise.all(Array.from({ length: clicks }, () => settled((cx) => actions[0](null, cx))));
}

function layoutChoice(view: InstanceType<typeof Settings>) {
  view.row = () => element();
  view.toggle = () => element();
  return captureChoice(view, () => view.layoutOptionRows({}));
}

// Every node of a drawn tree, and its text.
function* nodesOf(node: any): Iterable<any> {
  yield node;
  for (const child of node?.nodes ?? []) yield* nodesOf(child);
}
const textsOf = (node: any) => [...nodesOf(node)].filter((n) => typeof n === "string");
// The part of the layout picker holding layout `name`'s tile.
const activeLayout = (tree: Element, name: string) => {
  const part = tree.nodes.find((item) => find(item, `st-l-${name}`));
  expect(part).toBeDefined();
  return part!;
};

test("the Layout card follows a pick and brings its options with it", () => {
  resetDisk(null);
  const titles = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`other-${i}`, `Other ${i}`]));
  layoutList = ["example", ...Object.keys(titles)];
  try {
    const view = new Settings();
    view.previews = {};
    view.layoutTitles = titles;
    const cx = { spawn() {}, notify() {} };
    const first = view.layoutPicker({}, cx);
    const firstActive = activeLayout(first, "example");
    expect(textsOf(firstActive)).toContain("Zebra");
    expect(find(firstActive, "st-opt-zebra")).toBeDefined();
    expect(find(firstActive, "st-l-other-0")).toBeUndefined();
    expect(textsOf(first)).toContain("11");
    const next = find(first, "st-l-other-0");
    expect(next).toBeDefined();
    next.calls.on_click[0](null, cx);
    expect(layoutDisk.runs.at(-1)).toEqual(["layout.switch", { name: "other-0" }]);
    // Herdr switches: the shown layout is other-0, which declares no options.
    Object.assign(layoutDisk, { name: "other-0", shown: { title: "Other 0" } });

    const second = view.layoutPicker({}, cx);
    const active = activeLayout(second, "other-0");
    expect(textsOf(active)).toContain("Other 0");
    expect(textsOf(active)).toContain("This layout has no options.");
    expect(find(second, "st-opt-zebra")).toBeUndefined();
    expect(find(active, "st-l-example")).toBeUndefined();
    expect(textsOf(second)).toContain("11");

    layoutList = ["example", "other-0", "other-1"];
    expect(textsOf(view.layoutPicker({}, cx))).toContain("2");
  } finally {
    layoutList = ["win98"];
  }
});

test("an option click can save when settings.json is empty", async () => {
  resetDisk("");
  await layoutChoice(new Settings())("hide");
  expect(JSON.parse(disk.raw!)).toEqual({ layouts: { example: { mode: "hide" } } });
  expect(disk.toasts).toEqual([]);
});

test("overlapping clicks keep the layout each control was rendered for", async () => {
  resetDisk('{"layouts":{"example":{"mode":"rail"},"other":{"mode":"hide"}},"keep":1}');
  const view = new Settings();
  const example = layoutChoice(view);
  const write = delayNextWrite();
  const pending = example("hide");
  await write.started;
  layoutDisk.name = "other";
  const other = layoutChoice(view);
  const second = other("rail");
  write.release();
  await Promise.all([pending, second]);
  expect(JSON.parse(disk.raw!)).toEqual({ layouts: { example: { mode: "hide" }, other: { mode: "rail" } }, keep: 1 });
  expect(disk.toasts).toEqual([]);
});

test("an option click retries a conflict and preserves unrelated choices", async () => {
  const raw = '{"layouts":{"example":{"retired":"keep"},"other":{"mode":"full"}},"outside":1}';
  const raced = '{"layouts":{"example":{"retired":"keep"},"other":{"mode":"full"}},"outside":2}';
  await clickFirstOption(raw, raced);
  expect(disk.writes).toBe(2);
  expect(JSON.parse(disk.raw!)).toEqual({
    layouts: { example: { retired: "keep", zebra: true }, other: { mode: "full" } },
    outside: 2,
  });
  expect(disk.toasts).toEqual([]);
});

test("two switch clicks before reload flip the latest saved value twice", async () => {
  await clickFirstOption('{"layouts":{"example":{"zebra":"retired","keep":1}}}', undefined, 2);
  expect(JSON.parse(disk.raw!)).toEqual({ layouts: { example: { zebra: false, keep: 1 } } });
  expect(disk.writes).toBeGreaterThanOrEqual(2);
  expect(disk.toasts).toEqual([]);
});

test("an option click leaves malformed settings maps alone", async () => {
  for (const raw of ['{"layouts":[]}', '{"layouts":{"example":[]}}']) {
    await clickFirstOption(raw);
    expect(disk.raw).toBe(raw);
    expect(disk.writes).toBe(0);
    expect(disk.toasts[0].body).toContain("must be an object");
  }
});

test("a broken settings.json is never written over, and says so", async () => {
  for (const raw of ['{"font_size": 15, "theme": "x",}', "null", "[]", "42", "{broken"]) {
    const { toasts } = await change(raw, (q) => { q.wsl = "Ubuntu"; });
    expect(disk.writes).toBe(0);
    expect(toasts).toEqual([{ title: "settings.json has errors: fix it first", level: "error" }]);
  }
});

test("a write that keeps failing is reported, not dropped", async () => {
  const { view, toasts } = await change("{}", (q) => { q.wsl = "Ubuntu"; }, "disk full");
  expect(disk.writes).toBe(3);
  expect(toasts).toEqual([{ title: "Not saved to settings.json", body: "disk full", level: "error" }]);
  expect(view.person?.wsl).toBeUndefined();
});

test("a settings.json that can't be read, or an edit that throws, says why", async () => {
  const unread = await change("{}", (q) => { q.wsl = "Ubuntu"; }, undefined, "permission denied");
  expect(disk.writes).toBe(0);
  expect(unread.toasts).toEqual([{ title: "Cannot read settings.json", body: "permission denied", level: "error" }]);

  const thrown = await change("{}", () => { throw new Error("no such section"); });
  expect(disk.writes).toBe(0);
  expect(thrown.toasts).toEqual([{ title: "Cannot read settings.json", body: "no such section", level: "error" }]);
});

test("terminal font weight steps by 25 within 100 to 900", () => {
  expect(click({}, {}, "st-font_weight-plus")).toEqual({ font_weight: 525 });
  expect(click({ font_weight: 425 }, { font_weight: 425 }, "st-font_weight-minus")).toEqual({ font_weight: 400 });
  expect(click({ font_weight: 900 }, { font_weight: 900 }, "st-font_weight-plus")).toEqual({ font_weight: 900 });
  expect(click({ font_weight: 100 }, { font_weight: 100 }, "st-font_weight-minus")).toEqual({ font_weight: 100 });
});

test("the thicken picker writes true or false, and Auto removes font_thicken", () => {
  const pick = (person: Record<string, any>, id: string) => click(person, {}, id, ["choicePicker"]);
  expect(pick({ font_size: 15 }, "st-font_thicken-On")).toEqual({ font_size: 15, font_thicken: true });
  expect(pick({ font_size: 15 }, "st-font_thicken-Off")).toEqual({ font_size: 15, font_thicken: false });
  expect(pick({ font_thicken: true }, "st-font_thicken-Off")).toEqual({ font_thicken: false });
  expect(pick({ font_size: 15, font_thicken: true }, "st-font_thicken-Auto")).toEqual({ font_size: 15 });
  expect(pick({ font_thicken: false }, "st-font_thicken-Auto")).toEqual({});
});

test("thicken strength shows only while thickening, and steps by 16 within 0 to 255", () => {
  expect(() => click({}, {}, "st-font_thicken_strength-minus")).toThrow();
  expect(() => click({ font_thicken: false }, {}, "st-font_thicken_strength-minus")).toThrow();
  expect(() => click({ font_thicken: "auto" }, {}, "st-font_thicken_strength-minus")).toThrow();
  const on = { font_thicken: true };
  expect(click(on, {}, "st-font_thicken_strength-minus")).toEqual({ ...on, font_thicken_strength: 240 });
  expect(click({ ...on, font_thicken_strength: 96 }, {}, "st-font_thicken_strength-plus")).toEqual({ ...on, font_thicken_strength: 112 });
  expect(click({ ...on, font_thicken_strength: 0 }, {}, "st-font_thicken_strength-minus")).toEqual({ ...on, font_thicken_strength: 0 });
  expect(click({ ...on, font_thicken_strength: 999 }, {}, "st-font_thicken_strength-minus")).toEqual({ ...on, font_thicken_strength: 240 });
  // Back at 255, the key leaves settings.json.
  expect(click({ ...on, font_thicken_strength: 240 }, {}, "st-font_thicken_strength-plus")).toEqual(on);
  expect(click({ ...on, font_thicken_strength: 250 }, {}, "st-font_thicken_strength-plus")).toEqual(on);
});

test("the thicken pickers show auto, true and false selected, and nothing for an unknown string", () => {
  // choicePicker marks the picked option with a border; the others have none.
  const selected = (person: Record<string, any>, key: string) =>
    ["Auto", "On", "Off"].filter((label) => click(person, {}, `st-${key}-${label}`, ["choicePicker", "shown?"]).calls.border_1);
  for (const key of ["font_thicken", "ui_font_thicken"]) {
    expect(selected({}, key)).toEqual(["Auto"]);
    expect(selected({ [key]: "auto" }, key)).toEqual(["Auto"]);
    expect(selected({ [key]: true }, key)).toEqual(["On"]);
    expect(selected({ [key]: false }, key)).toEqual(["Off"]);
    expect(selected({ [key]: "thin" }, key)).toEqual([]);
  }
});

test("the interface thicken picker writes ui_font_thicken apart from the terminal's", () => {
  const pick = (person: Record<string, any>, id: string) => click(person, {}, id, ["choicePicker"]);
  expect(pick({ font_size: 15 }, "st-ui_font_thicken-On")).toEqual({ font_size: 15, ui_font_thicken: true });
  expect(pick({ ui_font_thicken: true }, "st-ui_font_thicken-Off")).toEqual({ ui_font_thicken: false });
  expect(pick({ ui_font_thicken: true }, "st-ui_font_thicken-Auto")).toEqual({});
  expect(pick({ font_thicken: true }, "st-ui_font_thicken-Off")).toEqual({ font_thicken: true, ui_font_thicken: false });
  expect(pick({ ui_font_thicken: true }, "st-font_thicken-Off")).toEqual({ ui_font_thicken: true, font_thicken: false });
});

test("contrast steps by 0.1 within 0 to 1, terminal and interface apart", () => {
  expect(click({}, {}, "st-text_contrast-plus")).toEqual({ text_contrast: 0.1 });
  expect(click({ text_contrast: 0.3 }, {}, "st-text_contrast-plus")).toEqual({ text_contrast: 0.4 });
  expect(click({ text_contrast: 1 }, {}, "st-text_contrast-plus")).toEqual({ text_contrast: 1 });
  expect(click({ text_contrast: 7 }, {}, "st-text_contrast-minus")).toEqual({ text_contrast: 0.9 });
  // Back at 0, the key leaves settings.json.
  expect(click({ text_contrast: 0.1 }, {}, "st-text_contrast-minus")).toEqual({});
  expect(click({}, {}, "st-text_contrast-minus")).toEqual({});
  expect(click({ text_contrast: 0.5 }, {}, "st-ui_text_contrast-plus")).toEqual({ text_contrast: 0.5, ui_text_contrast: 0.1 });
  expect(click({ ui_text_contrast: 0.2, text_contrast: 0.5 }, {}, "st-ui_text_contrast-minus")).toEqual({ ui_text_contrast: 0.1, text_contrast: 0.5 });
});

test("copy on select sits on the Mouse page: on unless false, and a click writes false or takes it out", () => {
  expect(click({}, {}, "st-copy_on_select", [], "mouse")).toEqual({ copy_on_select: false });
  expect(click({ copy_on_select: false }, {}, "st-copy_on_select", [], "mouse")).toEqual({});
  expect(click({ copy_on_select: true, focus_follows_mouse: true }, {}, "st-copy_on_select", [], "mouse")).toEqual({ copy_on_select: false, focus_follows_mouse: true });
  const on = (person: Record<string, any>) => click(person, {}, "st-copy_on_select", ["shown?"], "mouse").calls.justify_end !== undefined;
  expect([on({}), on({ copy_on_select: true }), on({ copy_on_select: false })]).toEqual([true, true, false]);
});

test("cell width steps by 5% within 0.8 to 2 from the value in use, leaving 100% out", () => {
  expect(click({}, {}, "st-terminal_cell_width-minus")).toEqual({ terminal_cell_width: 0.95 });
  expect(click({}, {}, "st-terminal_cell_width-plus")).toEqual({ terminal_cell_width: 1.05 });
  expect(click({ terminal_cell_width: 0.95 }, { terminal_cell_width: 0.95 }, "st-terminal_cell_width-plus")).toEqual({});
  // Settings arrive as f32s widened to f64; the step lands on a whole 5% all the same.
  expect(click({ terminal_cell_width: 1.100000023841858 }, {}, "st-terminal_cell_width-plus")).toEqual({ terminal_cell_width: 1.15 });
  expect(click({}, { terminal_cell_width: 1.100000023841858 }, "st-terminal_cell_width-plus")).toEqual({ terminal_cell_width: 1.15 });
  expect(click({ terminal_cell_width: 0.8 }, {}, "st-terminal_cell_width-minus")).toEqual({ terminal_cell_width: 0.8 });
  expect(click({ terminal_cell_width: 2 }, {}, "st-terminal_cell_width-plus")).toEqual({ terminal_cell_width: 2 });
  // A value off the steps or out of range comes back onto them.
  expect(click({ terminal_cell_width: 0.97 }, {}, "st-terminal_cell_width-plus")).toEqual({});
  expect(click({ terminal_cell_width: 0.92 }, {}, "st-terminal_cell_width-plus")).toEqual({ terminal_cell_width: 0.95 });
  expect(click({ terminal_cell_width: 7 }, {}, "st-terminal_cell_width-minus")).toEqual({ terminal_cell_width: 2 });
});

test("faint opacity steps by 0.1 within 0 to 1 and leaves Ghostty's 0.5 out", () => {
  expect(click({}, {}, "st-faint_opacity-plus")).toEqual({ faint_opacity: 0.6 });
  expect(click({}, {}, "st-faint_opacity-minus")).toEqual({ faint_opacity: 0.4 });
  expect(click({ faint_opacity: 0.6 }, {}, "st-faint_opacity-minus")).toEqual({});
  expect(click({ faint_opacity: 1 }, {}, "st-faint_opacity-plus")).toEqual({ faint_opacity: 1 });
  expect(click({ faint_opacity: 0.1 }, {}, "st-faint_opacity-minus")).toEqual({ faint_opacity: 0 });
});

test("interface thicken strength shows only while it's on, and steps by 16 within 0 to 255", () => {
  expect(() => click({}, {}, "st-ui_font_thicken_strength-minus")).toThrow();
  expect(() => click({ font_thicken: true }, {}, "st-ui_font_thicken_strength-minus")).toThrow();
  expect(() => click({ ui_font_thicken: false }, {}, "st-ui_font_thicken_strength-minus")).toThrow();
  const on = { ui_font_thicken: true };
  expect(click(on, {}, "st-ui_font_thicken_strength-minus")).toEqual({ ...on, ui_font_thicken_strength: 240 });
  expect(click({ ...on, ui_font_thicken_strength: 96 }, {}, "st-ui_font_thicken_strength-plus")).toEqual({ ...on, ui_font_thicken_strength: 112 });
  expect(click({ ...on, ui_font_thicken_strength: 0 }, {}, "st-ui_font_thicken_strength-minus")).toEqual({ ...on, ui_font_thicken_strength: 0 });
  expect(click({ ...on, ui_font_thicken_strength: 240 }, {}, "st-ui_font_thicken_strength-plus")).toEqual(on);
  expect(click({ ...on, font_thicken_strength: 96 }, {}, "st-ui_font_thicken_strength-minus")).toEqual({ ...on, font_thicken_strength: 96, ui_font_thicken_strength: 240 });
});

test("interface font weight steps by 25 within 100 to 900, leaving 400 out of settings.json", () => {
  expect(click({}, {}, "st-ui_font_weight-plus")).toEqual({ ui_font_weight: 425 });
  expect(click({ font_size: 15 }, {}, "st-ui_font_weight-minus")).toEqual({ font_size: 15, ui_font_weight: 375 });
  expect(click({ ui_font_weight: 425 }, {}, "st-ui_font_weight-minus")).toEqual({});
  expect(click({ ui_font_weight: 900 }, {}, "st-ui_font_weight-plus")).toEqual({ ui_font_weight: 900 });
  expect(click({ ui_font_weight: 100 }, {}, "st-ui_font_weight-minus")).toEqual({ ui_font_weight: 100 });
  // Out of range in settings.json: Herdr uses the end, so the first click moves off it.
  expect(click({ ui_font_weight: 950 }, {}, "st-ui_font_weight-minus")).toEqual({ ui_font_weight: 875 });
  expect(click({ font_weight: 300 }, { font_weight: 300 }, "st-ui_font_weight-plus")).toEqual({ font_weight: 300, ui_font_weight: 425 });
  expect(click({ ui_font_weight: 600 }, {}, "st-font_weight-plus")).toEqual({ ui_font_weight: 600, font_weight: 525 });
});

test("text smoothing pickers write subpixel and leave grayscale out, terminal and interface apart", () => {
  const pick = (person: Record<string, any>, id: string) => click(person, {}, id, ["choicePicker"]);
  expect(pick({}, "st-tr-Subpixel")).toEqual({ text_rendering: "subpixel" });
  expect(pick({ text_rendering: "subpixel" }, "st-tr-Grayscale")).toEqual({});
  expect(pick({}, "st-uitr-Subpixel")).toEqual({ ui_text_rendering: "subpixel" });
  expect(pick({ ui_text_rendering: "subpixel", text_rendering: "subpixel" }, "st-uitr-Grayscale")).toEqual({ text_rendering: "subpixel" });
});

test("the new tabs arrangement writes its mode and leaves off out", () => {
  const pick = (person: Record<string, any>, id: string) => click(person, {}, id, ["choicePicker"], "panes");
  expect(pick({}, "st-da-BSP")).toEqual({ default_arrange: "bsp" });
  expect(pick({ default_arrange: "bsp" }, "st-da-Tiled")).toEqual({ default_arrange: "tiled" });
  expect(pick({ default_arrange: "rows", zoom: 1.1 }, "st-da-Off")).toEqual({ zoom: 1.1 });
});

test("focus border width writes 1 to 3 px and leaves the layout's width out", () => {
  const pick = (person: Record<string, any>, id: string) => click(person, {}, id, ["choicePicker"], "panes");
  expect(pick({}, "st-fw-2 px")).toEqual({ focus_border_width: 2 });
  expect(pick({ focus_border_width: 2 }, "st-fw-3 px")).toEqual({ focus_border_width: 3 });
  expect(pick({ focus_border_width: 3, zoom: 1.1 }, "st-fw-Layout")).toEqual({ zoom: 1.1 });
});

test("pane motion writes basic and leaves none out", () => {
  const pick = (person: Record<string, any>, id: string) => click(person, {}, id, ["choicePicker"], "panes");
  expect(pick({}, "st-pm-Basic")).toEqual({ pane_motion: "basic" });
  expect(pick({ pane_motion: "basic", zoom: 1.1 }, "st-pm-None")).toEqual({ zoom: 1.1 });
});

test("slide time and most panes show only with pane motion on, step within their ranges and leave their defaults out", () => {
  const step = (person: Record<string, any>, id: string) => click(person, {}, id, [], "panes");
  expect(() => step({}, "st-pane_motion_ms-plus")).toThrow();
  expect(() => step({}, "st-pane_motion_max_panes-plus")).toThrow();
  const on = { pane_motion: "basic" };
  expect(step(on, "st-pane_motion_ms-plus")).toEqual({ ...on, pane_motion_ms: 180 });
  expect(step(on, "st-pane_motion_ms-minus")).toEqual({ ...on, pane_motion_ms: 140 });
  expect(step({ ...on, pane_motion_ms: 180 }, "st-pane_motion_ms-minus")).toEqual(on);
  expect(step({ ...on, pane_motion_ms: 60 }, "st-pane_motion_ms-minus")).toEqual({ ...on, pane_motion_ms: 50 });
  expect(step({ ...on, pane_motion_ms: 1000 }, "st-pane_motion_ms-plus")).toEqual({ ...on, pane_motion_ms: 1000 });
  expect(step(on, "st-pane_motion_max_panes-plus")).toEqual({ ...on, pane_motion_max_panes: 17 });
  expect(step({ ...on, pane_motion_max_panes: 17 }, "st-pane_motion_max_panes-minus")).toEqual(on);
  expect(step({ ...on, pane_motion_max_panes: 1 }, "st-pane_motion_max_panes-minus")).toEqual({ ...on, pane_motion_max_panes: 1 });
  expect(step({ ...on, pane_motion_max_panes: 64 }, "st-pane_motion_max_panes-plus")).toEqual({ ...on, pane_motion_max_panes: 64 });
  const shown = texts(search("slide").root).join("|");
  expect(shown).toContain("Appearance › Panes|Panes|Pane");
});

test("cursor effects sit on their own Cursor page, each writing its choice and leaving the default out", () => {
  const pick = (person: Record<string, any>, id: string) => click(person, {}, id, ["choicePicker"], "cursor");
  expect(pick({}, "st-ct-When focus moves")).toEqual({ cursor_trail: "panes" });
  expect(pick({}, "st-ct-Every jump")).toEqual({ cursor_trail: "all" });
  expect(pick({ cursor_trail: "panes", zoom: 1.1 }, "st-ct-Off")).toEqual({ zoom: 1.1 });
  expect(pick({ cursor_trail: "panes" }, "st-cs-Warp")).toEqual({ cursor_trail: "panes", cursor_trail_style: "warp" });
  expect(pick({ cursor_trail: "panes" }, "st-cs-Blaze")).toEqual({ cursor_trail: "panes", cursor_trail_style: "blaze" });
  expect(pick({ cursor_trail: "panes" }, "st-cs-Blaze tapered")).toEqual({ cursor_trail: "panes", cursor_trail_style: "blaze_tapered" });
  expect(pick({ cursor_trail: "panes", cursor_trail_style: "tail" }, "st-cs-Comet")).toEqual({ cursor_trail: "panes" });
  expect(pick({}, "st-ca-Ripple box")).toEqual({ cursor_arrival: "ripple_rect" });
  expect(pick({ cursor_arrival: "boom" }, "st-ca-Off")).toEqual({});
  // Nothing about the cursor is left on the Panes page.
  expect(() => click({}, {}, "st-ct-When focus moves", ["choicePicker"], "panes")).toThrow();
  const shown = texts(search("cursor_arrival").root).join("|");
  expect(shown).toContain("Appearance › Cursor|Cursor effects|Arrival");
});

test("the cursor style picker writes its shape, leaves block out, and shows the preview", () => {
  const pick = (person: Record<string, any>, id: string) => click(person, {}, id, ["choicePicker"], "cursor");
  expect(pick({}, "st-cst-Beam")).toEqual({ cursor_style: "beam" });
  expect(pick({}, "st-cst-Underline")).toEqual({ cursor_style: "underline" });
  expect(pick({ cursor_style: "beam" }, "st-cst-Hollow block")).toEqual({ cursor_style: "block_hollow" });
  expect(pick({ cursor_style: "underline", zoom: 1.1 }, "st-cst-Block")).toEqual({ zoom: 1.1 });
  const shown = (person: Record<string, any>, id: string) => click(person, {}, id, ["choicePicker", "shown?"], "cursor") !== undefined;
  expect(shown({}, "st-cst-Beam")).toBe(true);
  expect(shown({ cursor_trail: "all" }, "st-cst-Beam")).toBe(true);
  const preview = (person: Record<string, any>) => click(person, {}, "st-cursor-preview", ["choicePicker", "shown?"], "cursor");
  expect(preview({ cursor_style: "block" })).toBeUndefined();
  expect(preview({ cursor_style: "beam" })).toBeDefined();
  expect(texts(search("cursor_style").root).join("|")).toContain("Appearance › Cursor|Cursor effects|Cursor| |style|");
});

test("trail style shows only while the trail is on; the arrival effect always", () => {
  const shown = (person: Record<string, any>, id: string) => click(person, {}, id, ["choicePicker", "shown?"], "cursor") !== undefined;
  expect(shown({}, "st-cs-Warp")).toBe(false);
  expect(shown({ cursor_trail: "all" }, "st-cs-Warp")).toBe(true);
  expect(shown({}, "st-ca-Boom")).toBe(true);
});

test("the preview heads the Cursor page while the trail or the pulse is on", () => {
  const preview = (person: Record<string, any>) => click(person, {}, "st-cursor-preview", ["choicePicker", "shown?"], "cursor");
  expect(preview({})).toBeUndefined();
  for (const person of [{ cursor_trail: "panes" }, { cursor_arrival: "boom" }, { cursor_trail: "all", cursor_trail_style: "warp" }]) {
    const box = preview(person);
    expect(box).toBeDefined();
    expect(box.nodes[0].calls.cursorPreview).toEqual(["cursor-effects", {}]);
    expect(texts(box).join("|")).toContain("Try it: click a cell");
  }
  // Above every effect row: the first thing under the heading.
  const view = new Settings();
  view.person = { cursor_trail: "panes" };
  view.choicePicker = element;
  const page = view.page("cursor", new Proxy({}, { get: () => "#000000" }), {});
  const shown = texts(page);
  expect(shown.findIndex((x: string) => x.startsWith("Try it: click a cell"))).toBeLessThan(shown.indexOf("Cursor trail"));
  expect(shown.indexOf("Cursor trail")).toBeGreaterThan(-1);
  // Not among search results.
  expect(texts(search("cursor_trail").root).join("|")).not.toContain("Try it: click a cell");
});

test("particles show while the trail is on and write their choice, leaving off out", () => {
  const pick = (person: Record<string, any>, id: string) => click(person, {}, id, ["choicePicker"], "cursor");
  const shown = (person: Record<string, any>) => click(person, {}, "st-cp-Pixie dust", ["choicePicker", "shown?"], "cursor") !== undefined;
  expect(shown({})).toBe(false);
  expect(shown({ cursor_trail: "panes" })).toBe(true);
  expect(pick({ cursor_trail: "panes" }, "st-cp-Pixie dust")).toEqual({ cursor_trail: "panes", cursor_trail_particles: "pixiedust" });
  expect(pick({ cursor_trail: "panes", cursor_trail_particles: "pixiedust" }, "st-cp-Off")).toEqual({ cursor_trail: "panes" });
});

test("motion blur shows only for the tail and toggles its key, leaving off out", () => {
  const toggle = (person: Record<string, any>) => click(person, {}, "st-cursor_trail_motion_blur", ["choicePicker"], "cursor");
  const shown = (person: Record<string, any>) => click(person, {}, "st-cursor_trail_motion_blur", ["choicePicker", "shown?"], "cursor") !== undefined;
  expect(shown({ cursor_trail: "panes" })).toBe(false);
  expect(shown({ cursor_trail_style: "tail" })).toBe(false);
  expect(shown({ cursor_trail: "all", cursor_trail_style: "tail" })).toBe(true);
  const tail = { cursor_trail: "panes", cursor_trail_style: "tail" };
  expect(toggle(tail)).toEqual({ ...tail, cursor_trail_motion_blur: true });
  expect(toggle({ ...tail, cursor_trail_motion_blur: true })).toEqual(tail);
});

test("effect time shows while the trail or the pulse is on, and steps by 20 ms within 50 to 1000, leaving 120 out", () => {
  const step = (person: Record<string, any>, id: string) => click(person, {}, id, [], "cursor");
  expect(() => step({}, "st-cursor_trail_duration_ms-plus")).toThrow();
  expect(step({ cursor_arrival: "ripple" }, "st-cursor_trail_duration_ms-plus")).toEqual({ cursor_arrival: "ripple", cursor_trail_duration_ms: 140 });
  const on = { cursor_trail: "panes" };
  expect(step(on, "st-cursor_trail_duration_ms-plus")).toEqual({ ...on, cursor_trail_duration_ms: 140 });
  expect(step(on, "st-cursor_trail_duration_ms-minus")).toEqual({ ...on, cursor_trail_duration_ms: 100 });
  expect(step({ ...on, cursor_trail_duration_ms: 50 }, "st-cursor_trail_duration_ms-minus")).toEqual({ ...on, cursor_trail_duration_ms: 50 });
  expect(step({ ...on, cursor_trail_duration_ms: 1000 }, "st-cursor_trail_duration_ms-plus")).toEqual({ ...on, cursor_trail_duration_ms: 1000 });
  expect(step({ ...on, cursor_trail_duration_ms: 5000 }, "st-cursor_trail_duration_ms-minus")).toEqual({ ...on, cursor_trail_duration_ms: 980 });
  expect(step({ ...on, cursor_trail_duration_ms: 140 }, "st-cursor_trail_duration_ms-minus")).toEqual(on);
});

test("arrival size and intensity show next to the arrival picker while the pulse is on, in quarter steps within their ranges, 1 left out", () => {
  const step = (person: Record<string, any>, id: string) => click(person, {}, id, [], "cursor");
  for (const key of ["cursor_arrival_size", "cursor_arrival_intensity"]) {
    expect(() => step({}, `st-${key}-plus`)).toThrow();
    expect(() => step({ cursor_trail: "panes" }, `st-${key}-plus`)).toThrow();
  }
  const on = { cursor_arrival: "ripple" };
  expect(step(on, "st-cursor_arrival_size-plus")).toEqual({ ...on, cursor_arrival_size: 1.25 });
  expect(step(on, "st-cursor_arrival_size-minus")).toEqual({ ...on, cursor_arrival_size: 0.75 });
  expect(step({ ...on, cursor_arrival_size: 0.5 }, "st-cursor_arrival_size-minus")).toEqual({ ...on, cursor_arrival_size: 0.25 });
  expect(step({ ...on, cursor_arrival_size: 2 }, "st-cursor_arrival_size-plus")).toEqual({ ...on, cursor_arrival_size: 2 });
  expect(step({ ...on, cursor_arrival_size: 9 }, "st-cursor_arrival_size-minus")).toEqual({ ...on, cursor_arrival_size: 1.75 });
  expect(step({ ...on, cursor_arrival_size: 1.25 }, "st-cursor_arrival_size-minus")).toEqual(on);
  expect(step(on, "st-cursor_arrival_intensity-plus")).toEqual({ ...on, cursor_arrival_intensity: 1.25 });
  expect(step({ ...on, cursor_arrival_intensity: 0.25 }, "st-cursor_arrival_intensity-minus")).toEqual({ ...on, cursor_arrival_intensity: 0 });
  expect(step({ ...on, cursor_arrival_intensity: 2 }, "st-cursor_arrival_intensity-plus")).toEqual({ ...on, cursor_arrival_intensity: 2 });
  expect(step({ ...on, cursor_arrival_intensity: 0 }, "st-cursor_arrival_intensity-plus")).toEqual({ ...on, cursor_arrival_intensity: 0.25 });
  expect(step({ ...on, cursor_arrival_intensity: -3 }, "st-cursor_arrival_intensity-plus")).toEqual({ ...on, cursor_arrival_intensity: 0.25 });
  expect(step({ ...on, cursor_arrival_intensity: 0.75 }, "st-cursor_arrival_intensity-plus")).toEqual(on);
  // Right after the arrival picker, before the effect time.
  const view = new Settings();
  view.person = { cursor_arrival: "boom" };
  view.choicePicker = element;
  const shown = texts(view.page("cursor", new Proxy({}, { get: () => "#000000" }), {}));
  const at = (label: string) => shown.indexOf(label);
  expect(at("Arrival effect")).toBeGreaterThan(-1);
  expect(at("Arrival effect")).toBeLessThan(at("Arrival size"));
  expect(at("Arrival size")).toBeLessThan(at("Arrival intensity"));
  expect(at("Arrival intensity")).toBeLessThan(at("Effect time"));
  expect(shown).toContain("1×");
});

test("an arrival size or intensity of 0 shows Off, the minus button stops there, and the rows stay to step back up", () => {
  const step = (person: Record<string, any>, id: string) => click(person, {}, id, [], "cursor");
  const on = { cursor_arrival: "ripple" };
  for (const key of ["cursor_arrival_size", "cursor_arrival_intensity"]) {
    expect(step({ ...on, [key]: 0.25 }, `st-${key}-minus`)).toEqual({ ...on, [key]: 0 });
    expect(step({ ...on, [key]: 0 }, `st-${key}-minus`)).toEqual({ ...on, [key]: 0 });
    expect(step({ ...on, [key]: 0 }, `st-${key}-plus`)).toEqual({ ...on, [key]: 0.25 });
  }
  const shown = (person: Record<string, any>) => {
    const view = new Settings();
    view.person = person;
    view.choicePicker = element;
    return texts(view.page("cursor", new Proxy({}, { get: () => "#000000" }), {}));
  };
  const offs = (texts: string[]) => texts.filter((s) => s === "Off").length;
  const zero = shown({ ...on, cursor_arrival_size: 0, cursor_arrival_intensity: 0 });
  expect(offs(zero)).toBe(offs(shown(on)) + 2);
  expect(zero).toContain("Arrival size");
  expect(zero).toContain("Arrival intensity");
  expect(zero).not.toContain("0×");
  const one = shown({ ...on, cursor_arrival_size: 0 });
  expect(offs(one)).toBe(offs(shown(on)) + 1);
  expect(one).toContain("1×");
  expect(one).not.toContain("0×");
});

test("settle time and ignored moves show only for Every jump, within their ranges, defaults left out", () => {
  const step = (person: Record<string, any>, id: string) => click(person, {}, id, [], "cursor");
  expect(() => step({ cursor_trail: "panes" }, "st-cursor_trail_settle_ms-plus")).toThrow();
  const all = { cursor_trail: "all" };
  expect(step(all, "st-cursor_trail_settle_ms-plus")).toEqual({ ...all, cursor_trail_settle_ms: 20 });
  expect(step({ ...all, cursor_trail_settle_ms: 0 }, "st-cursor_trail_settle_ms-minus")).toEqual({ ...all, cursor_trail_settle_ms: 0 });
  expect(step({ ...all, cursor_trail_settle_ms: 500 }, "st-cursor_trail_settle_ms-plus")).toEqual({ ...all, cursor_trail_settle_ms: 500 });
  expect(step({ ...all, cursor_trail_settle_ms: 20 }, "st-cursor_trail_settle_ms-minus")).toEqual(all);
  // Ignored moves, across and down: one number while they're equal, else [x, y].
  expect(step(all, "st-cursor_trail_min_cells_x-plus")).toEqual({ ...all, cursor_trail_min_cells: [3, 2] });
  expect(step(all, "st-cursor_trail_min_cells_y-minus")).toEqual({ ...all, cursor_trail_min_cells: [2, 1] });
  expect(step({ ...all, cursor_trail_min_cells: 6 }, "st-cursor_trail_min_cells_x-plus")).toEqual({ ...all, cursor_trail_min_cells: [7, 6] });
  expect(step({ ...all, cursor_trail_min_cells: [7, 6] }, "st-cursor_trail_min_cells_x-minus")).toEqual({ ...all, cursor_trail_min_cells: 6 });
  expect(step({ ...all, cursor_trail_min_cells: [3, 2] }, "st-cursor_trail_min_cells_x-minus")).toEqual(all);
  expect(step({ ...all, cursor_trail_min_cells: 0 }, "st-cursor_trail_min_cells_y-minus")).toEqual({ ...all, cursor_trail_min_cells: 0 });
  expect(step({ ...all, cursor_trail_min_cells: [50, 0] }, "st-cursor_trail_min_cells_x-plus")).toEqual({ ...all, cursor_trail_min_cells: [50, 0] });
  // What the app would reject steps to what it reads: whole cells, both axes.
  expect(step({ ...all, cursor_trail_min_cells: [4] }, "st-cursor_trail_min_cells_x-plus")).toEqual({ ...all, cursor_trail_min_cells: [5, 2] });
  expect(step({ ...all, cursor_trail_min_cells: 2.5 }, "st-cursor_trail_min_cells_y-plus")).toEqual({ ...all, cursor_trail_min_cells: [3, 4] });
  expect(step({ ...all, cursor_trail_min_cells: "abc" }, "st-cursor_trail_min_cells_x-plus")).toEqual({ ...all, cursor_trail_min_cells: [3, 2] });
});

test("the startup choice shows only for Every jump and leaves At the prompt out", () => {
  const step = (person: Record<string, any>, id: string) => click(person, {}, id, ["choicePicker"], "cursor");
  expect(() => step({ cursor_trail: "panes" }, "st-ctsu-Quiet")).toThrow();
  const all = { cursor_trail: "all" };
  expect(step(all, "st-ctsu-Quiet")).toEqual({ ...all, cursor_trail_startup: "quiet" });
  expect(step(all, "st-ctsu-Every jump")).toEqual({ ...all, cursor_trail_startup: "every" });
  expect(step({ ...all, cursor_trail_startup: "every" }, "st-ctsu-At the prompt")).toEqual(all);
});

test("ignored moves show both axes of a pair or a single number", () => {
  const drawn = (person: Record<string, any>) => {
    composed = {};
    const view = new Settings();
    view.person = person;
    return texts(view.page("cursor", new Proxy({}, { get: () => "#000000" }), {}));
  };
  const cells = (person: Record<string, any>) => {
    const t = drawn(person);
    return [t[t.indexOf("Ignore moves across up to") + 3], t[t.indexOf("Ignore moves down up to") + 3]];
  };
  expect(cells({ cursor_trail: "all" })).toEqual(["2 cells", "2 cells"]);
  expect(cells({ cursor_trail: "all", cursor_trail_min_cells: 6 })).toEqual(["6 cells", "6 cells"]);
  expect(cells({ cursor_trail: "all", cursor_trail_min_cells: [8, 1] })).toEqual(["8 cells", "1 cell"]);
});

test("focus border picks a theme color into colors.focus and from theme takes it out", () => {
  const theme = new Proxy({ ansi1: "#E06C75", ansi4: "#61afef", terminal_foreground: "#abb2bf" } as Record<string, string>, { get: (o, k: string) => o[k] ?? (k.startsWith("ansi") ? undefined : "#000000") });
  const swatch = (person: Record<string, any>, id: string) => {
    composed = {};
    const view = new Settings();
    view.person = person;
    for (const part of ["layoutPicker", "spacing", "choicePicker", "fontButton", "fontList", "iconPicker"]) view[part] = element;
    let written: Record<string, any> | undefined;
    view.change = (edit: (q: Record<string, any>) => void) => { written = structuredClone(person); edit(written); };
    const button = find(view.page("panes", theme, {}), id);
    if (!button) return undefined;
    button.calls.on_click[0](null, {});
    return written;
  };
  expect(swatch({}, "st-fc-#e06c75")).toEqual({ colors: { focus: "#e06c75" } });
  expect(swatch({ colors: { accent: "#123456" } }, "st-fc-#61afef")).toEqual({ colors: { accent: "#123456", focus: "#61afef" } });
  expect(swatch({ colors: { focus: "#61afef" }, zoom: 1.1 }, "st-fc-theme")).toEqual({ zoom: 1.1 });
  expect(swatch({ colors: { focus: "#61afef", accent: "#123456" } }, "st-fc-theme")).toEqual({ colors: { accent: "#123456" } });
  // A color written by hand shows as its own swatch.
  expect(swatch({ colors: { focus: "#FF8800" } }, "st-fc-#ff8800")).toEqual({ colors: { focus: "#ff8800" } });
  expect(swatch({}, "st-fc-#ff8800")).toBeUndefined();
});

test("name panes automatically sits on the Panes page, writes true and leaves off out", () => {
  expect(click({}, {}, "st-pane_auto_names", [], "panes")).toEqual({ pane_auto_names: true });
  expect(click({ pane_auto_names: true, zoom: 1.1 }, {}, "st-pane_auto_names", [], "panes")).toEqual({ zoom: 1.1 });
  const on = (person: Record<string, any>) => click(person, {}, "st-pane_auto_names", ["shown?"], "panes").calls.justify_end !== undefined;
  expect(on({ pane_auto_names: true })).toBe(true);
  expect(on({})).toBe(false);
  expect(on({ pane_auto_names: false })).toBe(false);
  const shown = texts(search("pane_auto_names").root).join("|");
  expect(shown).toContain("Appearance › Panes|Panes|Name");
  expect(shown).toContain("pane|_|auto|_|names");
});

test("the working spinner picker previews each choice, writes its name and leaves the ring out", () => {
  const presets = { working_spinner_presets: [{ name: "braille", frames: ["⠋", "⠙"], interval_ms: 80 }, { name: "line", frames: ["|", "/"], interval_ms: 100 }] };
  expect(click({}, presets, "st-ws-braille", [], "activity")).toEqual({ working_spinner: "braille" });
  expect(click({ working_spinner: "braille", zoom: 1.1 }, presets, "st-ws-line", [], "activity")).toEqual({ working_spinner: "line", zoom: 1.1 });
  expect(click({ working_spinner: "line", zoom: 1.1 }, presets, "st-ws-ring", [], "activity")).toEqual({ zoom: 1.1 });
  // What Herdr resolved: frames for a name it knows (or your own), null for the ring or a name it doesn't.
  const drawn = (v: any) => (v && v !== "ring" && v !== "spiral" ? { frames: ["x"], interval_ms: 80 } : null);
  const chip = (person: Record<string, any>, name: string) => click(person, { ...presets, working_spinner: drawn(person.working_spinner) }, `st-ws-${name}`, ["shown?"], "activity");
  const preview = (name: string) => chip({}, name).nodes[0].calls;
  expect(preview("braille").frames).toEqual([["⠋", "⠙"], 80]);
  expect(preview("ring").spin).toEqual([900]);
  const chosen = (person: Record<string, any>, name: string) => chip(person, name).calls.bg !== undefined;
  expect(chosen({}, "ring")).toBe(true);
  expect(chosen({ working_spinner: "line" }, "line")).toBe(true);
  expect(chosen({ working_spinner: "spiral" }, "ring")).toBe(true);
  expect(chosen({ working_spinner: "line" }, "ring")).toBe(false);
  expect(["ring", "braille", "line"].some((n) => chosen({ working_spinner: { frames: ["a"], interval_ms: 80 } }, n))).toBe(false);
});

test("dim when inactive sits on the Window page, its scope writes text and leaves window out", () => {
  expect(click({}, {}, "st-unfocused_dim-plus", [], "window")).toEqual({ unfocused_dim: 0.1 });
  expect(click({ unfocused_dim: 0.3 }, {}, "st-unfocused_dim-minus", [], "window")).toEqual({ unfocused_dim: 0.2 });
  const pick = (person: Record<string, any>, id: string) => click(person, {}, id, ["choicePicker"], "window");
  expect(pick({ unfocused_dim: 0.3 }, "st-ds-Text")).toEqual({ unfocused_dim: 0.3, unfocused_dim_scope: "text" });
  expect(pick({ unfocused_dim: 0.3, unfocused_dim_scope: "text" }, "st-ds-Window")).toEqual({ unfocused_dim: 0.3 });
  expect(pick({}, "st-ss-Darker when active")).toEqual({ sidebar_shade: "active" });
  expect(pick({}, "st-ss-Always darker")).toEqual({ sidebar_shade: "always" });
  expect(pick({ sidebar_shade: "active" }, "st-ss-Flat")).toEqual({});
  expect(pick({}, "st-pc-Classic")).toEqual({ panel_colors: "classic" });
  expect(pick({ panel_colors: "classic" }, "st-pc-Tinted")).toEqual({});
  const shadeShown = (person: Record<string, any>) => click(person, {}, "st-ss-Flat", ["choicePicker", "shown?"], "window") !== undefined;
  expect(shadeShown({})).toBe(true);
  expect(shadeShown({ panel_colors: "classic" })).toBe(false);
  const shadeShownOver = (inUse: string) => click({}, { panels_in_use: inUse }, "st-ss-Flat", ["choicePicker", "shown?"], "window") !== undefined;
  expect(shadeShownOver("tinted")).toBe(true);
  expect(shadeShownOver("classic")).toBe(false);
});

test("notification position sits on the Window page: six places, bottom right left out", () => {
  const pick = (person: Record<string, any>, value: string) => click(person, {}, `st-tp-${value}`, [], "window");
  for (const value of ["top-left", "top-center", "top-right", "bottom-left", "bottom-center"]) {
    expect(pick({}, value)).toEqual({ toast_position: value });
  }
  expect(pick({ toast_position: "top-left" }, "bottom-right")).toEqual({});
  // The offset, settings.json's own, stays as it is.
  expect(pick({ toast_offset: { y: 24 } }, "top-center")).toEqual({ toast_offset: { y: 24 }, toast_position: "top-center" });
});

test("notification time, style, corners and level mark sit beside the position, each default left out", () => {
  const pick = (person: Record<string, any>, id: string) => click(person, {}, id, ["choicePicker"], "window");
  expect(pick({}, "st-td-Short")).toEqual({ toast_duration: "short" });
  expect(pick({}, "st-td-Long")).toEqual({ toast_duration: "long" });
  expect(pick({}, "st-td-Until clicked")).toEqual({ toast_duration: "until-dismissed" });
  expect(pick({ toast_duration: "long" }, "st-td-Normal")).toEqual({});
  expect(pick({}, "st-tr-Square")).toEqual({ toast_corners: "square" });
  expect(pick({}, "st-tr-Slight")).toEqual({ toast_corners: "slight" });
  expect(pick({ toast_corners: "square" }, "st-tr-Rounded")).toEqual({});
  expect(pick({}, "st-tm-Dot")).toEqual({ toast_mark: "dot" });
  expect(pick({}, "st-tm-None")).toEqual({ toast_mark: "none" });
  expect(pick({ toast_mark: "none" }, "st-tm-Stripe")).toEqual({});
  const style = (person: Record<string, any>, value: string) => click(person, {}, `st-ts-${value}`, [], "window");
  for (const value of ["subtle", "high-contrast", "accent"]) expect(style({}, value)).toEqual({ toast_style: value });
  expect(style({ toast_style: "accent", toast_mark: "dot" }, "standard")).toEqual({ toast_mark: "dot" });
});

test("each style's preview is a small toast in that style's colours, with the chosen corners and mark", () => {
  const styles = {
    standard: { toast: "#202020", toast_border: "#505050", toast_foreground: "#eeeeee", toast_info: "#3b82f6" },
    subtle: { toast: "#181818", toast_border: "#303030", toast_foreground: "#dddddd", toast_info: "#2563eb" },
  };
  looksNow = { styles, radius: { square: 0, slight: 4, rounded: 8 } };
  const cell = (person: Record<string, any>, value: string) => click(person, {}, `st-ts-${value}`, ["shown?"], "window");
  const toast = (person: Record<string, any>, value: string) => cell(person, value).nodes[0];
  expect(toast({}, "subtle").calls.bg).toEqual(["#181818"]);
  expect(toast({}, "subtle").calls.border_color).toEqual(["#303030"]);
  expect(find(cell({}, "subtle"), "st-ts-subtle-stripe").calls.bg).toEqual(["#2563eb"]);
  expect(toast({}, "standard").calls.rounded).toEqual([4]);
  expect(toast({ toast_corners: "square" }, "standard").calls.rounded).toEqual([0]);
  expect(toast({ toast_corners: "slight" }, "standard").calls.rounded).toEqual([2]);
  const marks = (person: Record<string, any>) => ["stripe", "dot"].filter((m) => find(cell(person, "standard"), `st-ts-standard-${m}`));
  expect(marks({})).toEqual(["stripe", "dot"]);
  expect(marks({ toast_mark: "dot" })).toEqual(["dot"]);
  expect(marks({ toast_mark: "none" })).toEqual([]);
  // A style Herdr didn't send draws in the theme's own toast colours.
  expect(toast({}, "accent").calls.bg).toEqual(["#000000"]);
  // The radii are Herdr's own.
  looksNow = { styles, radius: { square: 1, slight: 3, rounded: 10 } };
  expect(toast({ toast_corners: "square" }, "standard").calls.rounded).toEqual([0.5]);
  expect(toast({}, "standard").calls.rounded).toEqual([5]);
  // The chosen design's own corners and mark, as Herdr says it draws them.
  looksNow = { styles, radius: { square: 0, slight: 4, rounded: 8 }, takes: { terminal: { corners: false, mark: false, radius: 0, draws: "none" }, pill: { corners: false, mark: true, radius: 999, draws: "dot" } } };
  expect(toast({ toast_design: "terminal" }, "standard").calls.rounded).toEqual([0]);
  expect(marks({ toast_design: "terminal" })).toEqual([]);
  expect(marks({ toast_design: "pill" })).toEqual(["dot"]);
  looksNow = {};
});

test("notification design: six designs, card left out; corners and mark only where the design takes them", () => {
  const design = (person: Record<string, any>, value: string) => click(person, {}, `st-tg-${value}`, [], "window");
  for (const value of ["pill", "terminal", "outline", "icon-card", "banner"]) expect(design({}, value)).toEqual({ toast_design: value });
  expect(design({ toast_design: "banner", toast_style: "subtle" }, "card")).toEqual({ toast_style: "subtle" });
  const shown = (person: Record<string, any>, id: string) => click(person, {}, id, ["choicePicker", "shown?"], "window") !== undefined;
  const rows = (toast_design?: string) => [shown({ toast_design }, "st-tr-Square"), shown({ toast_design }, "st-tm-Dot")];
  // Without Herdr's word, both rows show.
  looksNow = {};
  expect(rows("terminal")).toEqual([true, true]);
  // Herdr says which designs take corners and marks (toastLooks().takes, from ToastDesign::takes).
  const takes = (corners: boolean, mark: boolean) => ({ corners, mark });
  looksNow = { takes: { card: takes(true, true), pill: takes(false, true), terminal: takes(false, false), outline: takes(true, false), "icon-card": takes(true, false), banner: takes(false, true) } };
  expect(rows()).toEqual([true, true]);
  expect(rows("card")).toEqual([true, true]);
  expect(rows("pill")).toEqual([false, true]);
  expect(rows("terminal")).toEqual([false, false]);
  expect(rows("outline")).toEqual([true, false]);
  expect(rows("icon-card")).toEqual([true, false]);
  expect(rows("banner")).toEqual([false, true]);
  looksNow = {};
});

test("each design's preview is a small toast in that design's colours, from toastLooks()", () => {
  const card = { toast: "#202020", toast_border: "#505050", toast_foreground: "#eeeeee", toast_info: "#3b82f6" };
  looksNow = {
    designs: { card, pill: card, terminal: { ...card, toast_info: "#5599ff" }, outline: { ...card, toast_ghost: "#202020b3" }, "icon-card": card, banner: card },
    radius: { square: 0, slight: 4, rounded: 8 },
    font_family: "Iosevka",
  };
  const cell = (person: Record<string, any>, value: string) => click(person, {}, `st-tg-${value}`, ["shown?"], "window");
  const toast = (value: string, person: Record<string, any> = {}) => find(cell(person, value), `st-tg-${value}-toast`);
  expect(toast("card").calls.bg).toEqual(["#202020"]);
  expect(toast("card").calls.rounded).toEqual([4]);
  expect(toast("card", { toast_corners: "square" }).calls.rounded).toEqual([0]);
  expect(toast("pill").calls.rounded).toEqual([7]);
  expect(toast("terminal").calls.font_family).toEqual(["Iosevka"]);
  expect(find(cell({}, "terminal"), "st-tg-terminal-tag").calls.text_color).toEqual(["#5599ff"]);
  expect(toast("terminal").calls.rounded).toBeUndefined();
  expect([toast("outline").calls.bg, toast("outline").calls.border_color]).toEqual([["#202020b3"], ["#3b82f6"]]);
  expect(find(cell({}, "icon-card"), "st-tg-icon-card-icon").calls.bg).toEqual(["#3b82f6"]);
  expect(toast("banner").calls.w_full).toEqual([]);
  // A design Herdr didn't send draws in the theme's own toast colours.
  looksNow = {};
  expect(toast("pill").calls.bg).toEqual(["#000000"]);
});

test("notification countdown toggles toast_progress, off left out", () => {
  const toggle = (person: Record<string, any>) => click(person, {}, "st-toast_progress", [], "window");
  expect(toggle({})).toEqual({ toast_progress: true });
  expect(toggle({ toast_progress: true, toast_style: "accent" })).toEqual({ toast_style: "accent" });
});

test("search finds the toast settings by their keys and words", () => {
  for (const [q, title] of [["toast_duration", "Notification time"], ["toast style", "Notification style"], ["corners", "Notification corners"], ["toast_mark", "Notification level mark"], ["toast_design", "Notification design"], ["banner", "Notification design"], ["toast_progress", "Notification countdown"], ["countdown", "Notification countdown"]]) {
    expect(texts(search(q).root).join("")).toContain(title);
  }
});

test("subpixel order shows only while either text is subpixel, and leaves rgb out", () => {
  const shown = (person: Record<string, any>) => click(person, {}, "st-so-BGR", ["choicePicker", "shown?"]) !== undefined;
  expect(shown({})).toBe(false);
  expect(shown({ text_rendering: "subpixel" })).toBe(true);
  expect(shown({ ui_text_rendering: "subpixel" })).toBe(true);
  const pick = (person: Record<string, any>, id: string) => click(person, {}, id, ["choicePicker"]);
  expect(pick({ text_rendering: "subpixel" }, "st-so-BGR")).toEqual({ text_rendering: "subpixel", subpixel_order: "bgr" });
  expect(pick({ text_rendering: "subpixel", subpixel_order: "bgr" }, "st-so-RGB")).toEqual({ text_rendering: "subpixel" });
});

test("resume agents after restart sits on the Activity page, writes auto or off and leaves ask out", () => {
  const pick = (person: Record<string, any>, id: string) => click(person, {}, id, ["choicePicker"], "activity");
  expect(pick({}, "st-ra-Auto")).toEqual({ resume_agents: "auto" });
  expect(pick({ resume_agents: "auto" }, "st-ra-Off")).toEqual({ resume_agents: "off" });
  expect(pick({ resume_agents: "off", zoom: 1.1 }, "st-ra-Ask")).toEqual({ zoom: 1.1 });
});

test("sub-agents sits on the Activity page, writes folded or off and leaves tree out", () => {
  const pick = (person: Record<string, any>, id: string) => click(person, {}, id, ["choicePicker"], "activity");
  expect(pick({}, "st-sa-Folded")).toEqual({ agents_subagents: "folded" });
  expect(pick({ agents_subagents: "folded" }, "st-sa-Off")).toEqual({ agents_subagents: "off" });
  expect(pick({ agents_subagents: "off", zoom: 1.1 }, "st-sa-Tree")).toEqual({ zoom: 1.1 });
});

test("sub-agent click sits right after sub-agents on the Activity page, writes transcript and leaves claude out", () => {
  const pick = (person: Record<string, any>, id: string) => click(person, {}, id, ["choicePicker"], "activity");
  expect(pick({}, "st-sc-Transcript")).toEqual({ agents_subagent_click: "transcript" });
  expect(pick({ agents_subagent_click: "transcript", zoom: 1.1 }, "st-sc-Claude's view")).toEqual({ zoom: 1.1 });
  expect(pick({ agents_subagent_click: "transcript" }, "st-sc-Transcript")).toEqual({ agents_subagent_click: "transcript" });
  const view = new Settings();
  view.person = {};
  const drawn = texts(view.page("activity", new Proxy({}, { get: () => "#000000" }), {}));
  const at = drawn.indexOf("Sub-agents");
  expect(at).toBeGreaterThanOrEqual(0);
  expect(drawn.indexOf("Sub-agent click")).toBeGreaterThan(at);
  // Only the Sub-agents row's own hint and choices lie between the two titles.
  expect(drawn.slice(at + 2, drawn.indexOf("Sub-agent click"))).toEqual(["Tree", "Folded", "Off"]);
  const after = drawn.indexOf("Sub-agent click");
  expect(drawn.slice(after + 2, after + 4)).toEqual(["Claude's view", "Transcript"]);
});

// A layout like agent-deck: the tab block in a row beside a panel.
const deck = () => ({
  id: "root", type: "row", terminal_padding: [14, 12],
  children: [
    { id: "side", type: "column", children: [] },
    { id: "work-body", type: "row", padding: 4, gap: 8, children: [
      { id: "main", type: "block", content: { tab: "active", pane: { radius: 10, gap: 6, lone: true } } },
      { id: "panel", type: "column", children: [] },
    ] },
  ],
});

test("spacing reads the tab block's pane gap, its container's padding and gap, and the root's terminal padding", () => {
  expect(spacingOfTree(deck())).toEqual({ pane_gap: 6, area_padding: [4, 4], area_gap: 8, terminal_padding: [14, 12] });
  // Unset, Herdr's defaults; no pane frame or no row or column around the tab block: nothing to set there.
  expect(spacingOfTree({ id: "root", type: "block", content: { context: "active" } })).toEqual({ pane_gap: null, area_padding: null, area_gap: null, terminal_padding: [10, 6] });
  expect(spacingOfTree({ id: "root", type: "column", padding: [6, 2], children: [{ type: "block", content: { tab: "active", pane: {} } }] })).toEqual({ pane_gap: 0, area_padding: [6, 2], area_gap: 0, terminal_padding: [10, 6] });
  expect(spacingOfTree({ id: "root", type: "row", children: [{ type: "block", content: { mod: "x" } }] })).toBeNull();
});

/** The Look page's Spacing group, `shown` being layoutSpacing() and `file` the layout's file; clicks `id`. */
async function spacingClick(shown: any, file: any, id?: string) {
  Object.assign(layoutDisk, { name: "mine", raw: file === null ? null : JSON.stringify(file), shown, writes: 0, runs: [], layoutReads: 0 });
  const view = new Settings();
  await view.loadLayoutFile();
  const group = view.spacing(new Proxy({}, { get: () => "#000000" }), {});
  const button = id ? find(group, id) : undefined;
  button?.calls.on_click[0](null, clickCx());
  return { view, group, button, runs: layoutDisk.runs };
}

test("spacing steppers run layout.spacing, never write the layout file, and stay within 0 to 40", async () => {
  expect((await spacingClick(deck(), deck(), "st-sp-pane_gap-plus")).runs).toEqual([["layout.spacing", { pane_gap: 7 }]]);
  expect((await spacingClick(deck(), deck(), "st-sp-area_padding-minus")).runs).toEqual([["layout.spacing", { area_padding: 3 }]]);
  expect((await spacingClick(deck(), deck(), "st-sp-area_gap-plus")).runs).toEqual([["layout.spacing", { area_gap: 9 }]]);
  expect((await spacingClick(deck(), deck(), "st-sp-terminal_padding-y-minus")).runs).toEqual([["layout.spacing", { terminal_padding: [14, 11] }]]);
  const uneven = deck();
  uneven.children[1].padding = [4, 6] as any;
  expect((await spacingClick(uneven, uneven, "st-sp-area_padding-plus")).runs).toEqual([["layout.spacing", { area_padding: [5, 7] }]]);
  const edge = deck();
  edge.children[1].gap = 40;
  edge.children[1].children[0].content.pane!.gap = 0;
  expect((await spacingClick(edge, edge, "st-sp-area_gap-plus")).runs).toEqual([["layout.spacing", { area_gap: 40 }]]);
  expect((await spacingClick(edge, edge, "st-sp-pane_gap-minus")).runs).toEqual([["layout.spacing", { pane_gap: 0 }]]);
  expect(layoutDisk.writes).toBe(0);
});

test("reset shows only where a value differs from the layout file, and clears that click", async () => {
  const clicked = deck();
  clicked.children[1].gap = 12;
  clicked.terminal_padding = [8, 4];
  const { group, runs } = await spacingClick(clicked, deck(), "st-sp-area_gap-reset");
  expect(runs).toEqual([["layout.spacing", { reset: ["area_gap"] }]]);
  expect(find(group, "st-sp-terminal_padding-reset")).toBeDefined();
  expect(find(group, "st-sp-pane_gap-reset")).toBeUndefined();
  expect(find(group, "st-sp-area_padding-reset")).toBeUndefined();
});

test("a layout file that can't be read or parsed hides the steppers and says why", async () => {
  for (const raw of ['{"type": "row",}', "[]", ""]) {
    Object.assign(layoutDisk, { name: "mine", raw, shown: deck(), runs: [] });
    const view = new Settings();
    await view.loadLayoutFile();
    const group = view.spacing(new Proxy({}, { get: () => "#000000" }), {});
    for (const id of ["st-sp-pane_gap-plus", "st-sp-terminal_padding-x-plus", "st-sp-area_gap-reset"]) expect(find(group, id)).toBeUndefined();
    expect(texts(group).some((t) => t.includes("layouts/mine.json can't be read or has errors"))).toBe(true);
  }
});

test("a layout with nothing to space hides those controls and says why", async () => {
  const alone = { id: "root", type: "block", content: { tab: "active" } };
  const { group } = await spacingClick(alone, alone);
  for (const id of ["st-sp-pane_gap-plus", "st-sp-area_padding-plus", "st-sp-area_gap-plus"]) expect(find(group, id)).toBeUndefined();
  expect(find(group, "st-sp-terminal_padding-x-plus")).toBeDefined();
  const none = await spacingClick({ id: "root", type: "row", children: [] }, null);
  expect(find(none.group, "st-sp-terminal_padding-x-plus")).toBeUndefined();
});

/** Every string drawn under `root`. */
function texts(root: any): string[] {
  return (root?.nodes ?? []).flatMap((n: any) => (typeof n === "string" ? [n] : texts(n)));
}

test("spacing follows the tab block on screen: not a hidden one, not a stack's other child", () => {
  const tree = {
    id: "root", type: "row", children: [
      { id: "h", type: "block", hidden: true, content: { tab: "active", pane: { gap: 1 } } },
      { id: "st", type: "stack", active: "b", children: [
        { id: "a", type: "column", gap: 2, children: [{ id: "ta", type: "block", content: { tab: "active", pane: { gap: 3 } } }] },
        { id: "b", type: "row", gap: 4, children: [{ id: "tb", type: "block", content: { tab: "active", pane: { gap: 5 } } }] },
      ] },
    ],
  };
  expect(spacingOfTree(tree)).toMatchObject({ pane_gap: 5, area_gap: 4 });
  (tree.children[1] as any).active = undefined;
  expect(spacingOfTree(tree)).toMatchObject({ pane_gap: 3, area_gap: 2 });
});

test("spacing shows f32 values rounded, and a value equal to the file's offers no reset", async () => {
  const shown = deck();
  shown.children[1].children[0].content.pane!.gap = 2.299999952316284;
  const file = deck();
  file.children[1].children[0].content.pane!.gap = 2.3;
  const { group } = await spacingClick(shown, file);
  expect(texts(group)).toContain("2.3");
  expect(texts(group).some((t) => t.includes("2.2999"))).toBe(false);
  expect(find(group, "st-sp-pane_gap-reset")).toBeUndefined();
});

test("a click equal to Herdr's default still offers a reset when the file leaves the field out", async () => {
  const file = deck();
  delete (file as any).terminal_padding;
  const shown = deck();
  shown.terminal_padding = [10, 6];
  const { group } = await spacingClick(shown, file);
  expect(find(group, "st-sp-terminal_padding-reset")).toBeDefined();
});

test("quick clicks each step once, before layoutSpacing() catches up", async () => {
  const { view } = await spacingClick(deck(), deck());
  const t = new Proxy({}, { get: () => "#000000" });
  for (let i = 0; i < 2; i++) find(view.spacing(t, {}), "st-sp-pane_gap-plus").calls.on_click[0](null, clickCx());
  expect(layoutDisk.runs).toEqual([["layout.spacing", { pane_gap: 7 }], ["layout.spacing", { pane_gap: 8 }]]);
  // Once layoutSpacing() shows it, the pending step is gone and layoutSpacing() leads again.
  layoutDisk.shown = deck();
  layoutDisk.shown.children[1].children[0].content.pane.gap = 8;
  find(view.spacing(t, {}), "st-sp-pane_gap-plus").calls.on_click[0](null, clickCx());
  expect(layoutDisk.runs.at(-1)).toEqual(["layout.spacing", { pane_gap: 9 }]);
});

test("reset drops a pending step, so the stepper shows layoutSpacing() again", async () => {
  const clicked = deck();
  clicked.children[1].children[0].content.pane!.gap = 7;
  const { view } = await spacingClick(clicked, deck());
  const t = new Proxy({}, { get: () => "#000000" });
  find(view.spacing(t, {}), "st-sp-pane_gap-plus").calls.on_click[0](null, clickCx());
  find(view.spacing(t, {}), "st-sp-pane_gap-reset").calls.on_click[0](null, clickCx());
  expect(view.spacingPending).toEqual({});
  // layoutSpacing() now has the file's 6 again: the next step counts from it.
  layoutDisk.shown = deck();
  find(view.spacing(t, {}), "st-sp-pane_gap-plus").calls.on_click[0](null, clickCx());
  expect(layoutDisk.runs).toEqual([["layout.spacing", { pane_gap: 8 }], ["layout.spacing", { reset: ["pane_gap"] }], ["layout.spacing", { pane_gap: 7 }]]);
});

test("a step layoutSpacing() never shows (a refused call) expires, and steps don't carry to another layout", async () => {
  const { view } = await spacingClick(deck(), deck());
  const t = new Proxy({}, { get: () => "#000000" });
  find(view.spacing(t, {}), "st-sp-pane_gap-plus").calls.on_click[0](null, clickCx());
  expect(texts(view.spacing(t, {}))).toContain("7");
  // What the one-shot settle timer (1050 ms after the newest step) does: nothing to drop yet, then the step expires.
  expect(settlePending(view.spacingPending, spacingOfTree(deck()), Date.now())).toBe(false);
  expect(settlePending(view.spacingPending, spacingOfTree(deck()), Date.now() + 1001)).toBe(true);
  expect(view.spacingPending).toEqual({});
  expect(texts(view.spacing(t, {}))).toContain("6");
  // A step on one layout is gone once another shows.
  find(view.spacing(t, {}), "st-sp-pane_gap-plus").calls.on_click[0](null, clickCx());
  layoutDisk.name = "other";
  view.layoutFile = { name: "other", tree: deck() };
  view.spacing(t, {});
  expect(view.spacingPending).toEqual({});
});

test("spacing treats a null field as left out, and shows padding as x, y like terminal padding", async () => {
  expect(sameSpacing(null, undefined)).toBe(true);
  expect(sameSpacing(null, 0)).toBe(false);
  const file = deck();
  (file.children[1] as any).gap = null;
  const shown = deck();
  delete (shown.children[1] as any).gap;
  shown.children[1].padding = [4, 6] as any;
  file.children[1].padding = [4, 6] as any;
  const { group } = await spacingClick(shown, file);
  expect(find(group, "st-sp-area_gap-reset")).toBeUndefined();
  expect(texts(group)).toContain("6, 4");
});

test("a missing layout file keeps the steppers (Herdr takes layout.spacing then), without a Reset", async () => {
  const clicked = deck();
  clicked.children[1].gap = 12;
  const { group, runs } = await spacingClick(clicked, null, "st-sp-pane_gap-plus");
  expect(runs).toEqual([["layout.spacing", { pane_gap: 7 }]]);
  expect(find(group, "st-sp-area_gap-reset")).toBeUndefined();
});

test("the Settings window runs no spacing timer until a step is pending, and stops it once none is", async () => {
  timers.length = 0;
  const view = new Settings();
  view.init({}, { ...clickCx(), focus_handle: () => ({ focus() {} }), spawn() {} });
  // The window's own timers (update check, file and machine refresh) and nothing faster.
  expect(timers.map((t) => [t.every, t.ms])).toEqual([[true, 300], [true, 3000]]);
  timers.length = 0;
  Object.assign(layoutDisk, { name: "mine", raw: JSON.stringify(deck()), shown: deck(), runs: [] });
  await view.loadLayoutFile();
  const t = new Proxy({}, { get: () => "#000000" });
  view.spacing(t, {});
  expect(timers).toEqual([]);
  // A step starts one one-shot timer; another replaces it.
  find(view.spacing(t, {}), "st-sp-pane_gap-plus").calls.on_click[0](null, clickCx());
  find(view.spacing(t, {}), "st-sp-pane_gap-plus").calls.on_click[0](null, clickCx());
  expect(live().map((x) => [x.every, x.ms])).toEqual([[false, 1050]]);
  // Reset leaves nothing pending: no timer.
  layoutDisk.shown.children[1].children[0].content.pane.gap = 7;
  find(view.spacing(t, {}), "st-sp-pane_gap-reset").calls.on_click[0](null, clickCx());
  expect(live()).toEqual([]);
  // A step layoutSpacing() never shows: when the timer fires after it expired, it goes and nothing re-arms.
  find(view.spacing(t, {}), "st-sp-pane_gap-plus").calls.on_click[0](null, clickCx());
  const [pending] = live();
  view.spacingPending.pane_gap.at -= 2000;
  let notified = 0;
  pending.f({ ...clickCx(), notify() { notified++; } });
  expect(view.spacingPending).toEqual({});
  expect(notified).toBe(1);
  expect(live().filter((x) => x !== pending)).toEqual([]);
});

test("the mod's spacing fields have the app's shape, and the page never reads the whole layout", async () => {
  expect(spacingFieldsOf(deck())).toEqual({ pane: true, area: true, pane_gap: 6, area_padding: 4, area_gap: 8, terminal_padding: [14, 12] });
  expect(spacingFieldsOf({ id: "root", type: "block", content: { tab: "active", pane: { gap: null } } })).toEqual({ pane: true, area: false });
  expect(spacingFieldsOf({ id: "root", type: "row", children: [] })).toBeNull();
  const { view } = await spacingClick(deck(), deck(), "st-sp-pane_gap-plus");
  view.spacing(new Proxy({}, { get: () => "#000000" }), {});
  expect(layoutDisk.layoutReads).toBe(0);
});

test("re-reading an unchanged layout file asks for no redraw", async () => {
  Object.assign(layoutDisk, { name: "mine", raw: JSON.stringify(deck()), readFail: undefined });
  const view = new Settings();
  expect(await view.loadLayoutFile()).toBe(true);
  expect(await view.loadLayoutFile()).toBe(false);
  layoutDisk.raw = JSON.stringify({ ...deck(), terminal_padding: [1, 1] });
  expect(await view.loadLayoutFile()).toBe(true);
  expect(view.layoutFile.tree.terminal_padding).toEqual([1, 1]);
  // The same failure twice is no change either.
  layoutDisk.readFail = "permission denied";
  expect(await view.loadLayoutFile()).toBe(true);
  expect(await view.loadLayoutFile()).toBe(false);
  expect(view.layoutFile.tree).toBeNull();
  layoutDisk.readFail = undefined;
});

// Search ----------------------------------------------------------------------

/** Every text an element tree draws, in order. */
function texts(root: any): string[] {
  if (typeof root === "string") return [root];
  return (root?.nodes ?? []).flatMap(texts);
}
const t = new Proxy({}, { get: () => "#000000" });
const searchCx = { spawn() {}, notify() {}, stop_propagation() {} };

/** A Settings window searching for `query`: what its results draw, and the view. */
function search(query: string, person: Record<string, any> = {}) {
  composed = { zoom: 1, font_size: 14, font_weight: 500, line_height: 1.15, terminal_cell_width: 1, ui_scale_ranges: { ui_zoom: [0.75, 1.5], ui_text_scale: [0.8, 1.3] } };
  const view = new Settings();
  view.init({}, { ...searchCx, focus_handle: () => ({ focus() {} }), timer: { every() {}, after() {} } });
  view.person = person;
  for (const part of ["layoutPicker", "spacing", "fontButton", "fontList", "iconPicker"]) view[part] = element;
  view.setQuery(query);
  return { view, root: view.results(t, searchCx) };
}

test("search words are lower case, with settings.json's _ - . as spaces", () => {
  expect(searchWords("  Cell_Rounding  zoom-step ")).toEqual(["cell", "rounding", "zoom", "step"]);
  expect(searchWords("   ")).toEqual([]);
});

test("a word matches as a prefix or substring anywhere, and with one typo only in titles and keys", () => {
  expect(wordSpan("round", "Cell rounding", true)).toEqual([5, 10]);
  expect(wordSpan("ound", "Cell rounding", true)).toEqual([6, 10]);
  expect(wordSpan("roundng", "Cell rounding", true)).toEqual([5, 13]);
  expect(wordSpan("ligatrues", "Ligatures", true)).toEqual([0, 9]);
  expect(wordSpan("zooom", "Zoom steps", true)).toEqual([0, 4]);
  // Short words and descriptions only match as typed.
  expect(wordSpan("zom", "Zoom steps", true)).toBeNull();
  expect(wordSpan("zoom", "Zom", true)).toEqual([0, 3]);
  // A typo is forgiven against a whole word that starts the same.
  expect(wordSpan("sound", "Cell rounding", true)).toBeNull();
  expect(wordSpan("sound", "Round", true)).toBeNull();
  expect(wordSpan("roun", "Cell rounding", true)).toEqual([5, 9]);
  expect(wordSpan("roundng", "Cell rounding", false)).toBeNull();
  expect(wordSpan("rounding", "cell_rounding", true)).toEqual([5, 13]);
});

test("every word must match the title, a key, the description or the heading", () => {
  const entry = { title: "Cell rounding", about: "Nearest keeps rows within half a pixel.", keys: ["cell_rounding"], heading: "Terminal text" };
  expect(matchSetting(searchWords("cell rounding"), entry)).toEqual({ title: [[0, 4], [5, 13]], about: [], keys: [[[0, 4], [5, 13]]] });
  expect(matchSetting(searchWords("pixel"), entry)?.about).toEqual([[33, 38]]);
  expect(matchSetting(searchWords("terminal"), entry)).not.toBeNull();
  expect(matchSetting(searchWords("cell zoom"), entry)).toBeNull();
  expect(matchSetting([], entry)).toBeNull();
});

test("marked text is cut into runs, overlaps merged", () => {
  expect(markRuns("Cell rounding", [[5, 9], [7, 13]])).toEqual([["Cell ", false], ["rounding", true]]);
  expect(markRuns("abc", [])).toEqual([["abc", false]]);
});

test("search shows only matching settings, under their page and heading", () => {
  const { root } = search("rounding");
  const shown = texts(root).join("|");
  expect(find(root, "st-found-grid")).toBeDefined();
  expect(find(root, "st-found-window")).toBeUndefined();
  expect(shown).toContain("Text › Terminal grid");
  expect(shown).toContain("rounding");
  expect(shown).toContain("|Terminal grid|");
  expect(shown).not.toContain("Ligatures");
  expect(shown).not.toContain("SIZE");
  // The row's settings.json key shows, marked where it matched.
  expect(shown).toContain("cell_|rounding");
});

test("search finds a setting by its settings.json key, and forgives a typo", () => {
  for (const q of ["cell_rounding", "roundng"]) {
    const shown = texts(search(q).root).join("|");
    expect(shown).toContain("rounding");
    expect(shown).not.toContain("Cell width");
  }
  const icon = search("icon").root;
  expect(find(icon, "st-found-window")).toBeDefined();
  expect(texts(icon).join("|")).not.toContain("Light or dark");
  // Notes between settings aren't results.
  expect(texts(icon).join("|")).not.toContain("For the layout you're in");
});

test("a search with no match says so", () => {
  const { root } = search("qqqzzz");
  expect(find(root, "st-none")).toBeDefined();
  expect(texts(root).join("|")).toContain("No settings match");
});

test("the index is built once per window and again only after a setting changes", () => {
  const { view } = search("zoom");
  let builds = 0;
  const build = view.buildIndex.bind(view);
  view.buildIndex = (...a: any[]) => { builds++; return build(...a); };
  for (const q of ["zoo", "zoom st", "font", "rounding"]) {
    view.setQuery(q);
    view.results(t, searchCx);
  }
  expect(builds).toBe(0);
  // Drawing again with the same words matches nothing again.
  const matched = view.matched;
  view.results(t, searchCx);
  expect(view.matched).toBe(matched);
  view.person = { cell_rounding: "nearest" }; // settings.json written
  view.results(t, searchCx);
  expect(builds).toBe(1);
});

test("with nothing typed, pages draw as before and nothing is indexed or matched", () => {
  composed = { zoom: 1, font_size: 14, font_weight: 500, line_height: 1.15, terminal_cell_width: 1, ui_scale_ranges: { ui_zoom: [0.75, 1.5], ui_text_scale: [0.8, 1.3] } };
  const view = new Settings();
  view.init({}, { ...searchCx, focus_handle: () => ({ focus() {} }), timer: { every() {}, after() {} } });
  view.person = {};
  for (const part of ["fontButton", "fontList"]) view[part] = element;
  view.match = () => { throw new Error("matched with nothing typed"); };
  const shown = ["fonts", "grid"].map((p) => texts(view.page(p, t, searchCx)).join("|")).join("|");
  expect(shown).toContain("Ligatures");
  expect(shown).toContain("Cell rounding");
  expect(view.index).toBeNull();
});

test("cmd-f focuses the field, typing with nothing focused searches, esc clears then leaves", () => {
  const { view } = search("");
  let closed = 0;
  view.close = () => closed++;
  const key = (key: string, key_char?: string, modifiers: Record<string, boolean> = {}) => view.onKey({ key, key_char, modifiers }, searchCx);
  key("f", "f", { control: true }); // the harness's window is Linux: ctrl-f
  expect(view.searchInput.focused).toBe(true);
  expect(view.query).toBe("");
  view.searchInput.focused = false;
  key("z", "z");
  expect(view.query).toBe("z");
  expect(view.searchInput.text).toBe("z");
  expect(view.searchInput.focused).toBe(true);
  key("o", "o"); // the field isn't focused in this harness: the window adds it
  expect(view.query).toBe("zo");
  // Shortcuts and a lone space don't start a search.
  view.setQuery("");
  key("s", "s", { control: true });
  key("space", " ");
  expect(view.query).toBe("");
  // Esc clears the words, then leaves the field, and only then closes the window.
  view.setQuery("zoom");
  view.searchFocused = true;
  key("escape");
  expect(view.query).toBe("");
  expect(closed).toBe(0);
  key("escape");
  expect(closed).toBe(0);
  view.searchFocused = false;
  key("escape");
  expect(closed).toBe(1);
});

/** A search on a window opened at `section`, its spawned work run when `settle` is awaited. */
function searchFrom(section: string) {
  composed = { zoom: 1, font_size: 14, font_weight: 500, line_height: 1.15, terminal_cell_width: 1, ui_scale_ranges: { ui_zoom: [0.75, 1.5], ui_text_scale: [0.8, 1.3] } };
  const pending: Promise<void>[] = [];
  const cx = { ...searchCx, spawn: (f: (cx: any) => Promise<void>) => pending.push(f(cx)), focus_handle: () => ({ focus() {} }), timer: { every() {}, after() {} } };
  const view = new Settings();
  view.init({}, cx);
  view.section = section;
  view.person = {};
  for (const part of ["layoutPicker", "fontButton", "fontList", "iconPicker"]) view[part] = element;
  const shown = (query: string) => { view.setQuery(query); return texts(view.results(t, cx)).join("|"); };
  const settle = async () => { while (pending.length) await pending.shift(); };
  return { view, shown, settle };
}

test("search finds machines and spacing that a page not yet opened reads in", async () => {
  machineDisk = [{ name: "buildbox", target: "me@buildbox", state: "connected", version: "0.1.17" }];
  Object.assign(layoutDisk, { name: "mine", raw: JSON.stringify(deck()), shown: deck(), readFail: undefined });
  const { shown, settle } = searchFrom("updates");
  shown("buildbox");
  shown("pane gap");
  await settle();
  expect(shown("buildbox")).toContain("me@buildbox");
  expect(shown("pane gap")).toContain("layout.spacing.|pane|_|gap");
});

test("Your herd: its status shows on the page, and search finds its members and SSH machines but not the status", () => {
  machineDisk = [];
  const { view, shown } = searchFrom("machines");
  view.machineList = [{ name: "buildbox", target: "me@buildbox", state: "connected", version: "0.1.17" }];
  view.herd = { joined: true, admin: true, sync_state: "connected", mode: "hosted", members: [{ key: "k1", name: "studio", inbound: "everyone", outbound: "everyone" }] };
  const page = view.machines(t);
  expect(texts(page)).toContain("Connected");
  expect(texts(page)).toContain("studio");
  expect(find(page, "st-m-add")).toBeDefined();
  expect(texts(page)).toContain("+ Invite a device");
  expect(shown("studio")).toContain("studio");
  // "Connected" is the status row's title, but search leaves the status out.
  expect(shown("connected")).not.toContain("+ Invite a device");
  expect(shown("buildbox")).toContain("me@buildbox");
  expect(shown("buildbox")).not.toContain("Leave this herd");
  machineDisk = [];
});

test("the spacing rows are found once the layout file is read, with nothing else changing", async () => {
  machineDisk = [];
  Object.assign(layoutDisk, { name: "mine", raw: JSON.stringify(deck()), shown: deck(), readFail: undefined });
  const { view, shown, settle } = searchFrom("updates");
  await view.loadMachines(); // the machine list is in before the search starts
  shown("pane gap");
  await settle();
  expect(shown("pane gap")).toContain("layout.spacing.|pane|_|gap");
});

test("a description that changed since indexing is matched as it is now", () => {
  const { view, shown } = searchFrom("window");
  expect(shown("keeps classic")).not.toContain("Panel colours");
  composed.panels_in_use = "classic";
  // Its page has no other match, so only a new index can show it.
  expect(shown("keeps classic")).toContain("Panel colours");
  // The same state draws from the same index.
  const index = view.index;
  shown("keeps");
  expect(view.index).toBe(index);
});

test("typing into the focused field is left to the field", () => {
  const { view } = search("zo");
  let stopped = 0;
  view.searchFocused = true;
  view.onKey({ key: "o", key_char: "o", modifiers: {} }, { ...searchCx, stop_propagation: () => stopped++ });
  expect(view.query).toBe("zo");
  expect(stopped).toBe(0);
});

test("esc leaves the field for the window, and closes a list opened in the results", () => {
  const { view } = search("font");
  let focused = 0;
  view.handle = { focus: () => focused++ };
  view.picking = "font";
  view.onKey({ key: "escape", modifiers: {} }, searchCx);
  expect(view.query).toBe("");
  expect(view.picking).toBeNull();
  expect(focused).toBe(1);
  view.searchFocused = true;
  view.onKey({ key: "escape", modifiers: {} }, searchCx);
  expect(focused).toBe(2);
});

test("alt starts no search off macOS, and marks keep their place after a letter whose lower case is longer", () => {
  const { view } = search("");
  view.onKey({ key: "x", key_char: "x", modifiers: { alt: true } }, searchCx);
  expect(view.query).toBe("");
  expect(wordSpan("box", "İbox", false)).toEqual([1, 4]);
});

// Groups, pages and the Themes page ------------------------------------------

/** A Settings window opened at `section` (as app.settings names it), on a dark theme. */
function opened(section?: string, palette: Record<string, string> = dark) {
  composed = { zoom: 1, font_size: 14, font_weight: 500, line_height: 1.15, terminal_cell_width: 1 };
  propsNow = { section };
  const view = new Settings();
  view.init({}, { ...searchCx, focus_handle: () => ({ focus() {} }), timer: { every() {}, after() {} } });
  propsNow = {};
  view.person = {};
  return { view, t: palette, nav: () => view.sidebar(palette, false) };
}
const dark: Record<string, string> = { popover: "#2a2f3a", background: "#1f2430", foreground: "#cccac2", accent: "#6dcbfa", border: "#393d46", muted: "#aeb1b7", dim: "#9ca0a6" };
const light: Record<string, string> = { popover: "#fafafa", background: "#ffffff", foreground: "#24292f", accent: "#f2a33a", border: "#e1e4e8", muted: "#57606a", dim: "#6e7781" };
const card = (name: string, isLight = false) => ({ name, light: isLight, colors: { background: isLight ? "#ffffff" : "#000000" } });

test("app.settings' section opens a page, its older names still work, and anything else opens Themes", () => {
  expect(pageFor("look")).toBe("themes");
  expect(pageFor("text")).toBe("zoom");
  expect(pageFor("updates")).toBe("updates");
  expect(pageFor("rendering")).toBe("rendering");
  expect(pageFor("nope")).toBe("themes");
  expect(pageFor(undefined)).toBe("themes");
  // Keyboard is macOS only: elsewhere it isn't a page.
  expect(pageFor("keyboard")).toBe("themes");
  expect(opened("text").view.section).toBe("zoom");
});

test("the sidebar opens the groups left open and the shown page's, and remembers each open and close", () => {
  for (const k of Object.keys(sharedDisk)) delete sharedDisk[k];
  sharedDisk["settings.groups.open"] = ["system"];
  const { view, nav } = opened("look");
  expect(find(nav(), "st-s-themes")).toBeDefined();
  expect(find(nav(), "st-s-updates")).toBeDefined();
  expect(find(nav(), "st-s-zoom")).toBeUndefined();
  find(nav(), "st-g-text").calls.on_click[0](null, searchCx);
  expect(sharedDisk["settings.groups.open"]).toEqual(["appearance", "text", "system"]);
  expect(find(nav(), "st-s-zoom")).toBeDefined();
  find(nav(), "st-g-appearance").calls.on_click[0](null, searchCx);
  expect(sharedDisk["settings.groups.open"]).toEqual(["text", "system"]);
  expect(find(nav(), "st-s-themes")).toBeUndefined();
  // Going to a page opens its group.
  view.go("alerts", searchCx);
  expect(sharedDisk["settings.groups.open"]).toEqual(["text", "agents", "system"]);
  expect(opened("updates").view.open).toEqual(new Set(["text", "agents", "system"]));
});

test("a search opens every group with a match and counts each page's, leaving what's remembered", () => {
  for (const k of Object.keys(sharedDisk)) delete sharedDisk[k];
  const { view, t, nav } = opened("look");
  view.setQuery("rounding");
  view.results(t, searchCx);
  const text = find(nav(), "st-g-text");
  expect(texts(text)).toContain("1");
  expect(texts(find(nav(), "st-s-grid"))).toEqual(["Terminal grid", "1"]);
  expect(texts(find(nav(), "st-s-zoom"))).toEqual(["Zoom"]);
  expect(find(nav(), "st-s-machines")).toBeUndefined();
  // Two matches on one page: a page's count is its matches.
  view.setQuery("focus border");
  view.results(t, searchCx);
  expect(texts(find(nav(), "st-s-panes"))).toEqual(["Panes", "2"]);
  expect(sharedDisk["settings.groups.open"]).toBeUndefined();
  // A click on a group a search opened leaves what's kept alone.
  find(nav(), "st-g-text").calls.on_click[0](null, searchCx);
  expect(sharedDisk["settings.groups.open"]).toBeUndefined();
  view.setQuery("");
  expect(find(nav(), "st-s-grid")).toBeUndefined();
});

test("arrows walk the pages in order, opening their group, and close and open the shown page's group", () => {
  for (const k of Object.keys(sharedDisk)) delete sharedDisk[k];
  const { view } = opened("cursor");
  const key = (k: string, modifiers = {}) => view.onKey({ key: k, modifiers }, searchCx);
  key("down");
  expect(view.section).toBe("zoom");
  expect(view.open.has("text")).toBe(true);
  key("up");
  key("up");
  expect(view.section).toBe("panes");
  key("left");
  expect(view.open.has("appearance")).toBe(false);
  key("right");
  expect(view.open.has("appearance")).toBe(true);
  // The ends stay put, a modifier leaves the key alone, and so does a field with the keyboard.
  view.go("themes", searchCx);
  key("up");
  expect(view.section).toBe("themes");
  key("down", { shift: true });
  expect(view.section).toBe("themes");
  view.themeInputFocused = true;
  key("down");
  expect(view.section).toBe("themes");
});

test("the Themes page lists the shown slot's themes, by source, filtered by chip and name", () => {
  themeList = [card("ayu-mirage"), card("rex-basalt-shore"), card("rex-cinder-peak"), card("dracula"), card("ayu-light", true), card("rex-alpine-milk", true), card("win98", true)];
  const { view, t } = opened("look");
  const rows = () => view.themeRows(view.themeGroups(themeList)).map((r: any) => r.head ?? r.cards.map((x: any) => x.name).join(","));
  expect(rows()).toEqual(["standard", "ayu-mirage,dracula", "rex", "rex-basalt-shore,rex-cinder-peak"]);
  const page = view.themesPage(t);
  expect(texts(find(page, "st-tc-all"))).toEqual(["All 4"]);
  expect(texts(find(page, "st-tc-rex"))).toEqual(["Rex 2"]);
  find(page, "st-tc-rex").calls.on_click[0](null, searchCx);
  expect(rows()).toEqual(["rex-basalt-shore,rex-cinder-peak"]);
  find(page, "st-tt-light").calls.on_click[0](null, searchCx);
  expect(rows()).toEqual(["rex-alpine-milk"]);
  view.themeSource = null;
  expect(rows()).toEqual(["standard", "ayu-light", "rex", "rex-alpine-milk"]);
  view.themeSlot = "dark";
  view.themeFilter = "Cinder";
  expect(rows()).toEqual(["rex-cinder-peak"]);
  view.themeFilter = "nothing";
  expect(find(view.themesPage(t), "st-themes-none")).toBeDefined();
  // A closed source keeps its heading only.
  view.themeFilter = "";
  view.themesClosed.add("standard");
  expect(rows()).toEqual(["standard", "rex", "rex-basalt-shore,rex-cinder-peak"]);
  // A theme named like a layout belongs to that layout.
  view.themeSlot = "light";
  expect(rows()).not.toContain("win98");
});

// [name, background, foreground, temperature, contrast]: real themes' colours.
const LOOKS: [string, string, string, string, string][] = [
  ["melange-dark", "#292522", "#ece1d7", "warm", "standard"],
  ["squirrelsong-dark", "#372920", "#b19b89", "warm", "soft"],
  ["espresso-libre", "#2a211c", "#b8a898", "warm", "soft"],
  ["gruvbox-material-dark", "#282828", "#d4be98", "neutral", "soft"],
  ["kanagawa-dragon", "#181616", "#c5c9c5", "neutral", "standard"],
  ["spacegray-eighties-dull", "#222222", "#c9c6bc", "neutral", "soft"],
  ["zenburn", "#3f3f3f", "#dcdccc", "neutral", "soft"],
  ["tomorrow-night-eighties", "#2d2d2d", "#cccccc", "neutral", "soft"],
  ["tomorrow-night", "#1d1f21", "#c5c8c6", "neutral", "standard"],
  ["a grey", "#1a1a1a", "#ffffff", "neutral", "high"],
  ["ayu-mirage", "#1f2430", "#cccac2", "cool", "soft"],
  ["nord", "#2e3440", "#d8dee9", "cool", "soft"],
  ["tokyonight-night", "#1a1b26", "#c0caf5", "cool", "standard"],
  ["dracula", "#282a36", "#f8f8f2", "cool", "high"],
  ["rex-whitby-bay", "#2c2f3c", "#f7f7ee", "cool", "high"],
  ["rose-pine-dawn", "#faf4ed", "#575279", "warm", "soft"],
  ["gruvbox-light", "#fbf1c7", "#3c3836", "warm", "standard"],
  ["github-light-default", "#ffffff", "#1f2328", "neutral", "high"],
  ["catppuccin-latte", "#eff1f5", "#4c4f69", "cool", "soft"],
];

test("a theme's look is read off its background and text: temperature and contrast, light themes too", () => {
  for (const [name, bg, fg, temperature, contrastTag] of LOOKS) {
    expect([name, themeTemperature(bg)]).toEqual([name, temperature]);
    expect([name, themeContrast(fg, bg)]).toEqual([name, contrastTag]);
    expect([name, themeLook({ background: bg, terminal_foreground: fg })]).toEqual([name, { temperature, contrast: contrastTag }]);
  }
  // White and black sit at OKLCH's ends; a translucent colour reads by its RGB.
  expect(oklch("#ffffff")[0]).toBeCloseTo(1, 4);
  expect(oklch("#000000")[0]).toBeCloseTo(0, 4);
  expect(themeTemperature("#292522cc")).toBe("warm");
  // A colour the card can't read gives no tag rather than a guess.
  expect(themeLook({ background: "#000000" })).toEqual({ temperature: "neutral", contrast: null });
  expect(themeLook({ background: "nope", terminal_foreground: "#ffffff" })).toEqual({ temperature: null, contrast: null });
  expect(themeLook(undefined)).toEqual({ temperature: null, contrast: null });
  // Asked again on every draw: the same answer, worked out once.
  expect(themeLook({ background: "#292522", terminal_foreground: "#ece1d7" })).toBe(themeLook({ background: "#292522", terminal_foreground: "#ece1d7" }));
});

test("tagging 200 themes the page hasn't seen takes well under a frame", () => {
  const hex = (n: number) => `#${n.toString(16).padStart(6, "0")}`;
  const colors = Array.from({ length: 200 }, (_, i) => ({ background: hex(0x0a0b0c + i * 0x10101), terminal_foreground: hex(0xf0f0f0 - i * 0x10101) }));
  const start = performance.now();
  for (const c of colors) themeLook(c);
  expect(performance.now() - start).toBeLessThan(16);
});

test("look chips filter the grid with the source chips and the name filter, and count what each would list", () => {
  const look = (name: string, bg: string, fg: string, isLight = false) => ({ name, light: isLight, colors: { background: bg, terminal_foreground: fg } });
  themeList = [
    look("melange-dark", "#292522", "#ece1d7"),
    look("espresso-libre", "#2a211c", "#b8a898"),
    look("ayu-mirage", "#1f2430", "#cccac2"),
    look("dracula", "#282a36", "#f8f8f2"),
    look("rex-ember-hollow", "#1b1614", "#e0cfc4"),
    look("rex-roasted-umber", "#1a1511", "#d9c8b8"),
    look("rex-silver-point-dark", "#171717", "#b4b4b4"),
    look("rose-pine-dawn", "#faf4ed", "#575279", true),
    look("github-light-default", "#ffffff", "#1f2328", true),
  ];
  const { view, t } = opened("themes");
  const rows = () => view.themeRows(view.themeGroups(themeList)).map((r: any) => r.head ?? r.cards.map((x: any) => x.name).join(","));
  const chipText = (id: string) => texts(find(view.themesPage(t), id));
  const click = (id: string) => find(view.themesPage(t), id).calls.on_click[0](null, searchCx);
  expect(chipText("st-tl-warm")).toEqual(["Warm 4"]);
  expect(chipText("st-tl-neutral")).toEqual(["Neutral 1"]);
  expect(chipText("st-tl-cool")).toEqual(["Cool 2"]);
  expect(chipText("st-tl-soft")).toEqual(["Soft 3"]);
  expect(chipText("st-tl-standard")).toEqual(["Standard contrast 3"]);
  expect(chipText("st-tl-high")).toEqual(["High contrast 1"]);
  // Warm, then Soft: both rows apply, and each row's counts follow the other's pick.
  click("st-tl-warm");
  expect(rows()).toEqual(["standard", "melange-dark,espresso-libre", "rex", "rex-ember-hollow,rex-roasted-umber"]);
  expect(chipText("st-tl-soft")).toEqual(["Soft 1"]);
  expect(chipText("st-tl-standard")).toEqual(["Standard contrast 3"]);
  expect(chipText("st-tl-cool")).toEqual(["Cool 2"]);
  click("st-tl-soft");
  expect(rows()).toEqual(["espresso-libre"]);
  expect(chipText("st-tl-cool")).toEqual(["Cool 1"]);
  expect(chipText("st-tc-all")).toEqual(["All 1"]);
  // One pick per row: Standard replaces Soft.
  click("st-tl-standard");
  expect(view.themeLooks).toEqual({ temperature: "warm", contrast: "standard" });
  expect(rows()).toEqual(["standard", "melange-dark", "rex", "rex-ember-hollow,rex-roasted-umber"]);
  // The source chip narrows the look counts; the name filter narrows both.
  click("st-tc-rex");
  expect(rows()).toEqual(["rex-ember-hollow,rex-roasted-umber"]);
  expect(chipText("st-tl-neutral")).toEqual(["Neutral 0"]);
  view.themeFilter = "ember";
  expect(rows()).toEqual(["rex-ember-hollow"]);
  expect(chipText("st-tl-warm")).toEqual(["Warm 1"]);
  view.themeFilter = "";
  // A look that empties the picked source keeps its chip, at 0, to be left.
  view.themeLooks = { temperature: "cool", contrast: "high" };
  expect(rows()).toEqual([]);
  expect(chipText("st-tc-rex")).toEqual(["Rex 0"]);
  expect(chipText("st-tc-standard")).toEqual(["Standard 1"]);
  view.themeSource = "standard";
  expect(find(view.themesPage(t), "st-tc-rex")).toBeUndefined();
  view.themeLooks = { temperature: "warm", contrast: "standard" };
  view.themeSource = null;
  // A second click on the picked chip clears its row.
  click("st-tl-standard");
  expect(view.themeLooks).toEqual({ temperature: "warm", contrast: null });
  // Closing a source still works under a look.
  view.themesClosed.add("standard");
  expect(rows()).toEqual(["standard", "rex", "rex-ember-hollow,rex-roasted-umber"]);
  view.themesClosed.clear();
  // A look the shown slot has none of lists nothing, and its chip stays to be cleared.
  click("st-tl-neutral");
  click("st-tl-high");
  expect(rows()).toEqual([]);
  expect(find(view.themesPage(t), "st-themes-none")).toBeDefined();
  expect(chipText("st-tl-high")).toEqual(["High contrast 0"]);
  // Light themes carry the same tags.
  view.themeLooks = { temperature: null, contrast: null };
  view.themeSlot = "light";
  click("st-tl-warm");
  expect(rows()).toEqual(["rose-pine-dawn"]);
  view.themeLooks = { temperature: null, contrast: "high" };
  expect(rows()).toEqual(["github-light-default"]);
});

test("picking a look chip scrolls the grid again", () => {
  themeList = Array.from({ length: 12 }, (_, i) => ({ name: `theme-${String(i).padStart(2, "0")}`, light: false, colors: { background: i % 2 ? "#292522" : "#1f2430", terminal_foreground: "#cccac2" } }));
  composed = { theme_dark: "theme-11" };
  const { view, t } = opened("themes");
  composed = { theme_dark: "theme-11" };
  view.themesPage(t);
  const before = view.themeScroll.scrolls.length;
  find(view.themesPage(t), "st-tl-cool").calls.on_click[0](null, searchCx);
  view.themesPage(t);
  // theme-11 is warm: filtered out, the list starts at the top.
  expect(view.themeScroll.scrolls.length).toBe(before + 1);
  expect(view.themeScroll.scrolls.at(-1)).toEqual([0, "top"]);
});

test("the theme grid scrolls to the picked theme when it opens and when what it lists changes, not on every draw", () => {
  themeList = Array.from({ length: 23 }, (_, i) => card(`theme-${String(i).padStart(2, "0")}`)).concat([card("rex-a"), card("rex-b")]);
  composed = { theme_dark: "theme-17" };
  const { view, t } = opened("themes");
  composed = { theme_dark: "theme-17" };
  view.themesPage(t);
  // Row 0 is Standard's heading; theme-17 is in its fourth row of five.
  expect(view.themeScroll.scrolls).toEqual([[4, "center"]]);
  view.themesPage(t);
  expect(view.themeScroll.scrolls.length).toBe(1);
  view.themeSource = "standard";
  view.themesPage(t);
  expect(view.themeScroll.scrolls.at(-1)).toEqual([3, "center"]);
  // The page builds no card: the list draws the rows on screen, from their heights.
  const args = (function walk(e: any): any { if (e?.calls?.v_virtual_list) return e.calls.v_virtual_list; for (const n of e?.nodes ?? []) { const a = walk(n); if (a) return a; } })(view.themesPage(t));
  expect(find(view.themesPage(t), "st-t-theme-17")).toBeUndefined();
  expect(args[1]).toBe(5);
  expect(args[2]).toEqual([84, 84, 84, 84, 84]);
  expect(args[3](2)).toBe("row:theme-10");
  expect(args[3](0)).toBe("row:theme-00");
  const drawn = args[4]({ start: 3, end: 4 }, searchCx);
  expect(drawn.length).toBe(1);
  expect(find(drawn[0], "st-t-theme-17")).toBeDefined();
  // Coming back to the page shows it again.
  // A listing without the picked theme starts at the top.
  view.themeFilter = "theme-0";
  view.themesPage(t);
  expect(view.themeScroll.scrolls.at(-1)).toEqual([0, "top"]);
  view.themeFilter = "";
  view.themesPage(t);
  const scrolls = view.themeScroll.scrolls.length;
  view.go("zoom", searchCx);
  view.go("themes", searchCx);
  view.themesPage(t);
  expect(view.themeScroll.scrolls.length).toBe(scrolls + 1);
  expect(view.themeScroll.scrolls.at(-1)).toEqual([3, "center"]);
});

test("the selected page, tab, chip and card are a tonal pill; hover is a neutral one", () => {
  themeList = [card("ayu-mirage"), card("dracula")];
  composed = { theme_dark: "ayu-mirage" };
  const { view, t, nav } = opened("themes");
  composed = { theme_dark: "ayu-mirage" };
  const sel = tonal(t, true);
  const hover = (el: any) => { const st = element(); el.calls.hover[0](st); return st.calls.bg?.[0]; };
  const row = find(nav(), "st-s-themes");
  expect(row.calls.bg).toEqual([sel.fill]);
  expect(row.calls.rounded).toEqual([8]);
  expect(row.calls.hover).toBeUndefined();
  const label = row.nodes[0];
  expect(label.calls.text_color).toEqual([sel.text]);
  expect(label.calls.font_semibold).toBeDefined();
  const other = find(nav(), "st-s-layout");
  expect(other.calls.bg).toBeUndefined();
  expect(hover(other)).toBe(over(t.foreground, t.popover, 0.04));
  expect(hover(other)).not.toBe(sel.fill);
  const page = view.themesPage(t);
  expect(find(page, "st-tt-dark").calls.bg).toEqual([sel.fill]);
  expect(find(page, "st-tt-dark").calls.border_color).toEqual([sel.ring]);
  expect(find(page, "st-tt-light").calls.bg).toEqual([t.background]);
  expect(find(page, "st-tc-all").calls.bg).toEqual([sel.fill]);
  expect(find(page, "st-tc-standard").calls.bg).toBeUndefined();
  const picked = view.themeCard(t, themeList[0], "ayu-mirage", sel);
  expect(picked.calls.bg).toEqual([sel.fill]);
  expect(picked.calls.border_color).toEqual([sel.ring]);
  expect(texts(picked)).toContain("ayu mirage");
  const plain = view.themeCard(t, themeList[1], "ayu-mirage", sel);
  expect(plain.calls.border_color).toEqual(["#00000000"]);
  expect(hover(plain)).not.toBe(sel.fill);
});

test("selected text reads at 4.5:1 on its tonal fill on light and dark themes, and an inactive window draws it grey", () => {
  const dim = { ...dark, accent: "#2a3f8f" };
  for (const palette of [dark, light, dim, { ...light, accent: "#ffd400" }]) {
    const { fill, text } = tonal(palette, true);
    expect(fill).toBe(over(palette.accent, palette.popover, 0.16));
    expect(contrast(text, fill)).toBeGreaterThanOrEqual(4.5);
  }
  // An accent that already reads keeps its color.
  expect(tonal(dark, true).text).toBe("#6dcbfa");
  // Without an accent, the ring.
  const ringed = { ...dark, accent: undefined as any, ring: "#ff8800" };
  expect(tonal(ringed, true).fill).toBe(over("#ff8800", dark.popover, 0.16));
  const away = tonal(dark, false);
  expect(away.text).toBe(dark.foreground);
  expect(away.fill).toBe(over(dark.foreground, dark.popover, 0.1));
  expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
  // Drawn so while the window isn't the active one: page, tab, chip and card.
  themeList = [card("ayu-mirage")];
  windowNow = { platform: "linux", active: false };
  try {
    composed = { theme_dark: "ayu-mirage" };
    const { view, t, nav } = opened("themes");
    composed = { theme_dark: "ayu-mirage" };
    const page = view.themesPage(t);
    const grid = (function walk(e: any): any { if (e?.calls?.v_virtual_list) return e.calls.v_virtual_list; for (const n of e?.nodes ?? []) { const a = walk(n); if (a) return a; } })(page);
    const picked = find(grid[4]({ start: 0, end: 1 }, searchCx)[0], "st-t-ayu-mirage");
    for (const el of [find(nav(), "st-s-themes"), find(page, "st-tt-dark"), find(page, "st-tc-all"), picked]) expect(el.calls.bg).toEqual([tonal(t, false).fill]);
  } finally {
    windowNow = { platform: "linux" };
  }
});

test("keys typed into the theme filter stay there, and esc leaves the filter, not the window", () => {
  const { view } = opened("themes");
  let focused = 0, closed = 0;
  view.handle = { focus: () => focused++ };
  view.close = () => closed++;
  view.themeInputFocused = true;
  view.onKey({ key: "a", key_char: "a", modifiers: {} }, searchCx);
  view.onKey({ key: "down", modifiers: {} }, searchCx);
  expect([view.query, view.section]).toEqual(["", "themes"]);
  view.onKey({ key: "escape", modifiers: {} }, searchCx);
  expect([focused, closed]).toEqual([1, 0]);
});

test("a long theme name is cut inside its card, with the whole name on hover and the ✓ kept", () => {
  const { view, t } = opened("themes");
  const sel = tonal(t, true);
  const picked = view.themeCard(t, card("catppuccin-macchiato"), "catppuccin-macchiato", sel);
  const row = picked.nodes[1];
  expect([row.calls.w_full, row.calls.min_w]).toEqual([[], [0]]);
  const name = row.nodes[0];
  expect(name.calls.truncate).toBeDefined();
  expect(name.calls.tooltip).toEqual(["catppuccin macchiato"]);
  expect(row.nodes[1].calls.flex_none).toBeDefined();
  // A Rex theme drops its prefix.
  expect(texts(view.themeCard(t, card("rex-basalt-shore"), "x", sel))).toContain("basalt shore");
});

test("a fork build shows its commit beside the version", () => {
  expect(forkTag("fork.0990622")).toBe(" (fork 0990622)");
  expect(forkTag("fork.0990622.dirty")).toBe(" (fork 0990622.dirty)");
  expect(forkTag(null)).toBe("");
  expect(forkTag(undefined)).toBe("");
});

const modPage = (mod: string) => {
  composed = {};
  const view = new Settings();
  view.person = {};
  const page = view.page(`mod:${mod}`, new Proxy({}, { get: (_t, k) => `#${String(k)}` }), {});
  return { view, page };
};
const resetMods = () => {
  for (const k of Object.keys(modDisk)) delete modDisk[k];
  modWrites.length = 0;
};

test("mods: each mod with a schema gets a page under Mods, its rows from the schema; header and card info left Activity", () => {
  expect(pageFor("mod:pane")).toBe("mod:pane");
  expect(pageFor("mod:agents")).toBe("mod:agents");
  resetMods();
  expect(texts(modPage("pane").page)).toContain("Header info");
  expect(texts(modPage("agents").page)).toContain("Card info");
  composed = {};
  const view = new Settings();
  view.person = {};
  const activity = texts(view.page("activity", new Proxy({}, { get: () => "#000000" }), {}));
  expect(activity).not.toContain("Header info");
  expect(activity).not.toContain("Card info");
});

test("mods: text settings read and write only through modSettings / setModSetting, the default written as null", () => {
  resetMods();
  const suggested = "{ask} · {branch}{ahead}{behind}{dirty} · {state} {elapsed} · {subagents}";
  const { view, page } = modPage("pane");
  expect(view.modInputs["pane.header_info"].value()).toBe("");
  find(page, "st-mod-pane-header_info-example").calls.on_click[0]({}, clickCx());
  expect(modWrites).toEqual([["pane", "header_info", suggested]]);
  view.setModValue("pane", "header_info", modSchemaList[1].settings.header_info, "  ", clickCx());
  expect(modWrites[1]).toEqual(["pane", "header_info", null]);
  view.setModValue("pane", "header_info", modSchemaList[1].settings.header_info, "", clickCx());
  expect(modWrites.length).toBe(2);
  // Card info: the default is the schema's, blank is kept as off.
  const card = modPage("agents");
  expect(card.view.modInputs["agents.card_info"].value()).toBe("{remote} · {space}");
  expect(find(card.page, "st-mod-agents-card_info-example")).toBeUndefined();
  expect(texts(find(card.page, "st-ci-preview"))).toEqual(["vps", "herdr-app"]);
  card.view.setModValue("agents", "card_info", modSchemaList[0].settings.card_info, "", clickCx());
  expect(modWrites[2]).toEqual(["agents", "card_info", ""]);
  expect(texts(find(modPage("agents").page, "st-ci-preview")).join("")).toContain("Off");
  // Opening fills fields from what Herdr gives.
  modDisk.pane = { header_info: "{state}" };
  expect(modPage("pane").view.modInputs["pane.header_info"].value()).toBe("{state}");
});

test("mods: the header preview draws separators as the pane header does, the mark with 4 px either side", () => {
  resetMods();
  const one = previewOf;
  previewOf = () => ({ text: "x", segments: [{ sep: "", text: "approve", ask: true }, { sep: " · ", text: "main", ask: false }, { sep: "|", text: "idle", ask: false }] });
  modDisk.pane = { header_info: "{ask} · {branch}|{state}" };
  const shown = find(modPage("pane").page, "st-hi-preview");
  const seps = (n: any) => (n?.nodes ?? []).filter((c: any) => c?.calls?.px);
  expect(texts(shown)).toEqual(["approve", "·", "main", "|", "idle"]);
  expect(seps(shown).map((c: any) => [c.calls.px, c.calls.text_color, texts(c)])).toEqual([[[4], ["#dim"], ["·"]], [[4], ["#dim"], ["|"]]]);
  previewOf = one;
  resetMods();
});

test("mods: a click shows what setModSetting handed back at once, before Herdr reads settings.json again", () => {
  resetMods();
  Object.assign(modLag, { on: true, seen: {} });
  const view = new Settings();
  view.person = {};
  composed = {};
  const t = new Proxy({}, { get: (_t, k) => `#${String(k)}` });
  const picked = (page: any) => find(page, "st-mod-demo-look-B").calls.bg;
  find(view.page("mod:demo", t, {}), "st-mod-demo-look-B").calls.on_click[0]({}, clickCx());
  expect(modWrites).toEqual([["demo", "look", "b"]]);
  expect(values.modSettings("demo").look).toBe("a");
  expect(picked(view.page("mod:demo", t, {}))).toEqual(["#raised"]);
  find(view.page("mod:demo", t, {}), "st-mod-demo-on").calls.on_click[0]({}, clickCx());
  expect(modWrites[1]).toEqual(["demo", "on", true]);
  expect(find(view.page("mod:demo", t, {}), "st-mod-demo-on").calls.bg).toEqual(["#accent"]);
  // Herdr catches up: its values count again, an edit made elsewhere too.
  Object.assign(modLag, { on: false });
  expect(picked(view.page("mod:demo", t, {}))).toEqual(["#raised"]);
  modDisk.demo = { look: "a" };
  expect(find(view.page("mod:demo", t, {}), "st-mod-demo-look-B").calls.bg).toBeUndefined();
  resetMods();
});

test("search indexes again after a change to only a mod's settings, and finds the new value", () => {
  resetMods();
  const { view } = search("card info");
  let builds = 0;
  const build = view.buildIndex.bind(view);
  view.buildIndex = (...a: any[]) => { builds++; return build(...a); };
  view.results(t, searchCx);
  expect(builds).toBe(0);
  // Herdr installs new values for one mod: settings() and settings.json's other keys are as they were.
  modDisk.demo = { look: "b" };
  const drawn = view.results(t, searchCx);
  expect(builds).toBe(1);
  expect(texts(drawn)).toContain("Mods › Agents");
  view.results(t, searchCx);
  expect(builds).toBe(1);
  resetMods();
});

test("keys typed into a mod's text setting stay in the field, braces and arrows too, and esc leaves it", () => {
  resetMods();
  const { view } = opened("mod:pane");
  let focused = 0, closed = 0;
  view.handle = { focus: () => focused++ };
  view.close = () => closed++;
  view.modFocused = "pane.header_info";
  let stopped = 0;
  const cx = { ...searchCx, stop_propagation: () => stopped++ };
  for (const c of ["{", "s", "u", "b", "}"]) view.onKey({ key: c, key_char: c, modifiers: {} }, cx);
  view.onKey({ key: "down", modifiers: {} }, cx);
  view.onKey({ key: "enter", modifiers: {} }, cx);
  expect([view.query, view.section, stopped]).toEqual(["", "mod:pane", 0]);
  // While a search shows the row, typing still goes to the field, not the search.
  view.setQuery("header");
  view.onKey({ key: "x", key_char: "x", modifiers: {} }, cx);
  expect(view.query).toBe("header");
  view.onKey({ key: "escape", modifiers: {} }, cx);
  expect([focused, closed, view.query]).toEqual([1, 0, "header"]);
  // With nothing focused, a key starts a search as before.
  view.modFocused = null;
  view.setQuery("");
  view.onKey({ key: "z", key_char: "z", modifiers: {} }, cx);
  expect(view.query).toBe("z");
  resetMods();
});

test("Settings surfaces distro list failures and recovers without losing the selected distro", async () => {
  const view = new Settings();
  view.person = { wsl: "Ubuntu" };
  view.wslDistros = [];
  const before = windowNow;
  windowNow = { ...before, platform: "windows" };
  try {
    wslList = new Error("wsl.exe unavailable");
    await view.loadMachines();
    expect(view.wslListError).toContain("Couldn't list WSL distros: Error: wsl.exe unavailable");
    expect(view.person.wsl).toBe("Ubuntu");
    wslList = { code: 1, stdout: "", stderr: "WSL is starting" };
    await view.loadMachines();
    expect(view.wslListError).toContain("WSL is starting");
    wslList = { code: 0, stdout: "Ubuntu\r\n日本語\r\nubuntu\r\ndocker-desktop\r\n", stderr: "" };
    await view.loadMachines();
    expect(view.wslListError).toBeNull();
    expect(view.wslDistros).toEqual(["Ubuntu", "日本語"]);
  } finally {
    windowNow = before;
    wslList = { code: 0, stdout: "", stderr: "" };
  }
});

test("Settings WSL Restart runs app.restart without requesting an update", () => {
  const before = windowNow;
  windowNow = { ...before, platform: "windows" };
  try {
    const { view, t } = opened("machines");
    view.person = { wsl: "Ubuntu" };
    view.wslDistros = ["Ubuntu"];
    view.machineList = [];
    layoutDisk.runs = [];
    const restart = find(view.machines(t), "st-wsl-restart");
    expect(restart?.calls.on_click?.[0]).toBeFunction();
    restart.calls.on_click[0](null, {});
    expect(layoutDisk.runs.map(([name]: any[]) => name)).toEqual(["app.restart"]);
  } finally {
    windowNow = before;
  }
});

test("Settings saves the chosen distro at once and keeps what else settings.json holds", async () => {
  resetDisk('{"font":"Geist","core":"/home/Name With Space/hc"}');
  const view = new Settings();
  view.handle = { focus() {} };
  await view.load();
  await settled((cx) => view.selectWsl("Ubuntu", cx));
  const expected = { font: "Geist", core: "/home/Name With Space/hc", wsl: "Ubuntu" };
  expect(view.person).toEqual(expected);
  expect(JSON.parse(disk.raw!)).toEqual(expected);
});

test("Settings saves Windows as no distro", async () => {
  resetDisk('{"font":"Geist","wsl":"Ubuntu"}');
  const view = new Settings();
  view.handle = { focus() {} };
  await view.load();
  await settled((cx) => view.selectWsl(null, cx));
  expect(view.person).toEqual({ font: "Geist" });
  expect(JSON.parse(disk.raw!)).toEqual({ font: "Geist" });
});

test("Your herd keeps the paused cloud link and gates setup and invites by core state", () => {
  const view = new Settings();
  const t = { dim: "#aaa", working: "#aa0", border: "#333", background: "#111" };
  view.herd = { joined: true, admin: true, relay_state: "cut", sync_state: "connected" };
  let tree = view.herdStatus(t);
  expect(texts(tree)).toContain("Relay access paused");
  expect(clickOf(tree, "st-herd-cloud")).toBeFunction();
  expect(find(tree, "st-herd-invite")).toBeUndefined();

  view.herd = { joined: true, admin: false, mode: "hosted", sync_state: "connected" };
  tree = view.herdStatus(t);
  expect(find(tree, "st-herd-invite")).toBeUndefined();
  expect(texts(tree)).toContain("Limited access");

  view.herd.admin = true;
  expect(clickOf(view.herdStatus(t), "st-herd-invite")).toBeFunction();
  view.herd = { joined: false };
  expect(clickOf(view.herdStatus(t), "st-herd-setup")).toBeFunction();
});

test("limited and last-admin devices cannot change the admin toggle", () => {
  const view = new Settings();
  const desktop = { key: "desktop", name: "Desktop", inbound: "everyone", outbound: "everyone", admin: true };
  const phone = { key: "phone", name: "Phone", inbound: "nobody", outbound: "desktop", expires_at: 4_000_000_000, admin: false };
  const t = { muted: "#ccc", blocked: "#f00", border: "#333", background: "#111" };
  view.herd = { admin: true, members: [desktop, phone] };
  const limited = view.deviceDetail(t, phone);
  expect(find(limited, "st-device-admin")).toBeUndefined();
  expect(clickOf(limited, "st-device-scope-desktop")).toBeFunction();
  expect(clickOf(limited, "st-device-extend")).toBeFunction();
  expect(find(view.deviceDetail(t, desktop), "st-device-admin")).toBeUndefined();

  phone.outbound = "everyone";
  phone.expires_at = 0;
  const calls: string[][] = [];
  view.herdAction = (args: string[]) => calls.push(args);
  clickOf(view.deviceDetail(t, phone), "st-device-admin")?.(null, null);
  expect(calls).toEqual([["machine", "access", "phone", "--admin", "on"]]);

  view.herd.admin = false;
  const readOnly = view.deviceDetail(t, phone);
  expect(find(readOnly, "st-device-admin")).toBeUndefined();
  expect(find(readOnly, "st-herd-danger")).toBeUndefined();
});

test("legacy SSH remove stays compatible and switching requires a confirmed herd member", async () => {
  const view = new Settings();
  const t = { muted: "#ccc", accent: "#abc", border: "#333", background: "#111" };
  const machine = { name: "lab", target: "user@lab", state: "connected", shadows_network: "lab-peer" };
  const member = { name: "lab-peer", key: "peer" };
  view.machineBusy = {};
  view.machineResults = {};
  view.handle = { focus() {} };
  view.loadMachines = async () => {};
  let task: Promise<void> | undefined;
  const cx = { notify() {}, spawn(run: (cx: any) => Promise<void>) { task = run(cx); } };
  const calls: string[][] = [];
  herdHc = async (args) => { calls.push(args); return { code: 0, stdout: "{}", stderr: "" }; };
  try {
    view.herd = { joined: false };
    expect(find(view.machineRow(t, machine), "st-switch-lab")).toBeUndefined();
    view.machineAction("lab", "rm", cx);
    await task;
    expect(calls).toEqual([["machine", "rm", "lab"]]);

    view.herd = { admin: true, joined: true, members: [member] };
    const shadowed = view.machineRow(t, machine);
    expect(find(shadowed, "st-m-rm-lab")).toBeUndefined();
    clickOf(shadowed, "st-switch-lab")?.(null, cx);
    await task;
    expect(calls.at(-1)).toEqual(["--json", "machine", "rm", "--ssh", "lab"]);
  } finally { herdHc = undefined; }
});

test("Your herd keeps SSH add available whatever the herd's state", () => {
  const view = new Settings();
  view.person = {};
  view.machineList = [];
  const tabs: (string | undefined)[] = [];
  view.openMachineAdd = (tab: string) => tabs.push(tab);
  const statuses = [
    undefined,
    { error: { kind: "usage" } },
    { joined: false },
    { joined: true, admin: false, sync_state: "connected" },
    { joined: true, admin: true, sync_state: "offline" },
    { joined: true, admin: true, sync_state: "connected", relay_state: "cut" },
    { joined: true, admin: true, sync_state: "removed" },
    { joined: true, admin: true, sync_state: "connected", equivocated: true },
    { joined: true, admin: true, sync_state: "connected" },
  ];
  for (const status of statuses) {
    view.herd = status;
    clickOf(view.machines(t), "st-m-add")(null, {});
  }
  expect(tabs).toEqual(Array(statuses.length).fill("ssh"));
});

test("without HERDR_HERD the page lists SSH machines only and never asks the herd", async () => {
  herdOn = false;
  const calls: string[][] = [];
  herdHc = async (args) => {
    calls.push(args);
    return args.join(" ") === "machine ls --json"
      ? { code: 0, stdout: JSON.stringify({ machines: [{ name: "lab", target: "me@lab", state: "connected" }, { name: "peer", network: true, key: "k2" }] }), stderr: "" }
      : { code: 0, stdout: "{}", stderr: "" };
  };
  try {
    const view = new Settings();
    view.person = {};
    view.machineBusy = {};
    view.machineResults = {};
    view.wslDistros = [];
    await view.loadMachines();
    expect(calls).toEqual([["machine", "ls", "--json"]]);
    expect(view.herd).toBeNull();
    // A herd status left from elsewhere still shows nothing of the herd.
    view.herd = { joined: true, admin: true, sync_state: "connected", own_name: "studio", members: [{ key: "k3", name: "phone", inbound: "nobody" }] };
    const page = view.machines(t);
    const shown = texts(page);
    expect(shown).toContain("lab");
    expect(shown).toContain("This computer");
    for (const gone of ["peer", "studio", "phone", "Connected", "Leave this herd", "Other devices"]) expect(shown).not.toContain(gone);
    expect(find(page, "st-add-herd-lab")).toBeUndefined();
  } finally {
    herdOn = true;
    herdHc = undefined;
  }
});

test("a device's scope shows the machines it names by key", () => {
  const view = new Settings();
  const desktop = { key: "k1", name: "Desktop", inbound: "everyone", outbound: "everyone", admin: true };
  const laptop = { key: "k2", name: "Laptop", inbound: "everyone", outbound: "everyone", admin: false };
  const phone = { key: "phone", name: "Phone", inbound: "nobody", outbound: "k2", admin: false };
  view.herd = { admin: true, members: [desktop, laptop, phone] };
  const detail = view.deviceDetail(t, phone);
  expect(texts(find(detail, "st-device-scope-k2"))).toContain("✓ Laptop");
  expect(texts(find(detail, "st-device-scope-k1"))).toContain("Desktop");
  // Full access can be limited too; an admin's can't.
  expect(clickOf(view.deviceDetail(t, laptop), "st-device-scope-k1")).toBeFunction();
  expect(find(view.deviceDetail(t, desktop), "st-device-scope-k2")).toBeUndefined();
});

test("Leave this herd explains who can remove this computer", () => {
  const view = new Settings();
  view.person = {};
  const description = (admin: boolean, others: boolean[]) => {
    view.herd = { joined: true, admin, members: [
      { key: "self", is_self: true, admin }, ...others.map((admin, i) => ({ key: "k" + i, admin, blocked: true })),
    ] };
    // The fork shows the description once the leave is armed.
    view.herdConfirm = "network:leave";
    return texts(view.machines(t));
  };
  expect(description(true, [true])).toContain("This computer will remove itself from your herd and need a new invite to rejoin.");
  expect(description(true, [false])).toContain("This computer is the last admin. Make another device an admin first, or leave locally.");
  expect(description(false, [true])).toContain("This computer will lose access to your herd. An admin will still need to remove it from the herd.");
  expect(description(true, [])).toContain("This computer will lose access to your herd and need a new invite to rejoin.");
});

test("only a failed leave offers to forget this computer locally", async () => {
  const view = new Settings();
  view.refreshMachines = async () => {};
  let task: Promise<void> | undefined;
  const cx = { notify() {}, spawn(run: (cx: any) => Promise<void>) { task = run(cx); } };
  const calls: string[][] = [];
  herdHc = async args => {
    calls.push(args);
    return args.includes("--local-only") ? { code: 0, stdout: "{}", stderr: "" }
      : { code: 1, stdout: "", stderr: "Offline" };
  };
  const render = (args = ["network", "leave"]) => view.herdDanger(t, "Leave", "", args);
  const confirm = async (args?: string[]) => {
    clickOf(render(args), "st-herd-danger")(null, cx);
    clickOf(render(args), "st-herd-confirm")(null, cx);
    await task;
  };
  const fallback = "st-herd-leave-local";
  view.handle = { focus() {} };
  try {
    expect(find(render(), fallback)).toBeUndefined();
    await confirm();
    expect(view.herdError).toContain("Offline");
    // Cancel (here Escape) drops the offer, and a click on a stale copy does nothing.
    const stale = clickOf(render(), fallback);
    view.dismiss(cx);
    expect(view.herdError).toBeNull();
    expect(find(render(), fallback)).toBeUndefined();
    stale(null, cx);
    expect(calls).toEqual([["--json", "network", "leave"]]);
    // A leave cancelled while it runs can't offer local removal when it fails.
    clickOf(render(), "st-herd-danger")(null, cx);
    clickOf(render(), "st-herd-confirm")(null, cx);
    view.cancelHerdLeave();
    await task;
    expect(find(render(), fallback)).toBeUndefined();
    await confirm();
    clickOf(render(), fallback)(null, cx);
    await task;
    expect(calls.at(-1)).toEqual(["--json", "network", "leave", "--local-only"]);
    expect(find(render(), fallback)).toBeUndefined();
    // Another action's failure never offers it.
    const remove = ["machine", "rm", "desktop"];
    await confirm(remove);
    expect(calls.at(-1)).toEqual(["--json", ...remove]);
    expect(find(render(remove), fallback)).toBeUndefined();
    expect(find(render(), fallback)).toBeUndefined();
  } finally { herdHc = undefined; }
});

test("leaving the herd requires a separate confirmation control", () => {
  const view = new Settings();
  const cx = { notify() {} };
  const actions: string[][] = [];
  const args = ["network", "leave"];
  view.herdAction = (args: string[]) => actions.push(args);
  const render = () => view.herdDanger(t, "Leave this herd", "Requires a new invite.", args);
  const first = render();
  expect(find(first, "st-herd-confirm")).toBeUndefined();
  const trigger = clickOf(first, "st-herd-danger");
  trigger(null, cx);
  trigger(null, cx);
  const armed = render();
  expect(find(armed, "st-herd-danger")).toBeUndefined();
  expect(actions).toEqual([]);
  const confirm = clickOf(armed, "st-herd-confirm");
  clickOf(armed, "st-herd-cancel")(null, cx);
  confirm(null, cx);
  expect(actions).toEqual([]);
  trigger(null, cx);
  // Another action's confirmation isn't this one's.
  expect(find(view.herdDanger(t, "Remove from herd", "", ["machine", "rm", "phone"]), "st-herd-confirm")).toBeUndefined();
  clickOf(render(), "st-herd-confirm")(null, cx);
  expect(actions).toEqual([args]);
});

test("Escape backs out of the picker, the confirmation and the device page before closing Settings", () => {
  const view = new Settings();
  let stopped = 0;
  const cx = { notify() {}, stop_propagation: () => stopped++ };
  const esc = () => view.onKey({ key: "escape", modifiers: {} }, cx);
  propsNow = { overlay: "settings" };
  view.handle = { focus() {} };
  view.query = "";
  view.section = "machines";
  view.herdDevice = "desktop";
  view.picking = "wsl";
  view.herdConfirm = "machine:rm:desktop";
  overlayChanges.length = 0;
  try {
    esc();
    expect(view.picking).toBeNull();
    expect(view.herdConfirm).toBeTruthy();
    esc();
    expect(view.herdConfirm).toBeNull();
    expect(view.herdDevice).toBe("desktop");
    esc();
    expect(view.herdDevice).toBeNull();
    expect(overlayChanges).toEqual([]);
    esc();
    expect(overlayChanges).toEqual([["close", "settings"]]);
    expect(stopped).toBe(4);
  } finally { propsNow = {}; }
});

test("Add a machine closes Settings before opening the settings hand-off", () => {
  const view = new Settings();
  const previous = globalThis.window;
  Object.assign(globalThis, { window: { viewport_size: () => ({ width: 1280, height: 820 }) } });
  composed = { zoom: 1 };
  propsNow = { overlay: "settings" };
  overlayChanges.length = 0;
  try {
    view.openMachineAdd("invite", { name: "lab" });
    expect(overlayChanges).toEqual([
      ["close", "settings"],
      ["open", { mod: "machine-add", kind: "dialog", modal: true, width: 920, props: { from: "settings", tab: "invite", herdSsh: { name: "lab" } } }],
    ]);
  } finally {
    Object.assign(globalThis, { window: previous });
    propsNow = {};
  }
});

test("app.settings on the open window shows the section it names, and reads settings.json again", async () => {
  resetDisk('{"sounds":{"enabled":false}}');
  const pending: Promise<void>[] = [];
  let focused = 0;
  const cx = { ...searchCx, spawn: (f: (cx: any) => Promise<void>) => pending.push(f(cx)), focus_handle: () => ({ focus: () => focused++ }), timer: { every() {}, after() {} } };
  const settle = async () => { while (pending.length) await pending.shift(); };
  commandQueue.push("section:alerts");
  const view = new Settings();
  view.init({}, cx);
  await settle();
  expect(view.section).toBe("alerts");
  expect(view.person).toEqual({ sounds: { enabled: false } });
  // An older section name, then a plain raise.
  disk.raw = "{}";
  view.command("section:look", cx);
  await settle();
  expect(view.section).toBe("themes");
  expect(view.person).toEqual({});
  const before = focused;
  disk.raw = '{"telemetry":false}';
  view.command("focus", cx);
  await settle();
  expect(focused).toBe(before + 1);
  expect(view.section).toBe("themes");
  expect(view.person).toEqual({ telemetry: false });
});

test("Show notifications is the one notifications row, and it writes system_notifications", () => {
  const pick = (person: Record<string, any>, label: string) => click(person, {}, `st-sn-${label}`, ["choicePicker"], "alerts");
  expect(pick({}, "Always")).toEqual({ system_notifications: "always" });
  expect(pick({ dock_badge: false }, "In-app only")).toEqual({ dock_badge: false, system_notifications: "off" });
  expect(pick({ system_notifications: "off" }, "When away")).toEqual({});
  const view = new Settings();
  view.person = {};
  const shown = textsOf(view.page("alerts", new Proxy({}, { get: () => "#000000" }), {}));
  expect(shown.filter((s) => s === "Show notifications")).toHaveLength(1);
  expect(shown).not.toContain("System notifications");
});

test("a second change waits for the first one's write, then writes over it", async () => {
  resetDisk("{}");
  const view = new Settings();
  const write = delayNextWrite();
  const first = settled((cx) => view.change((p: any) => { p.a = 1; }, cx));
  await write.started;
  const second = settled((cx) => view.change((p: any) => { p.b = 2; }, cx));
  await Promise.resolve();
  expect(disk.writes).toBe(1);
  write.release();
  await Promise.all([first, second]);
  expect(disk.writes).toBe(2);
  expect(JSON.parse(disk.raw!)).toEqual({ a: 1, b: 2 });
  expect(disk.toasts).toEqual([]);
});
