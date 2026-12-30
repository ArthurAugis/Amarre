// App settings: colour theme (built-in or made by the user), interface size, terminal and updates.
// Kept in localStorage: every Amarre window shares it and hears the others' changes through the `storage` event.

import { getVersion } from "@tauri-apps/api/app";
import { getCurrentWebview } from "@tauri-apps/api/webview";

import { invoke } from "./backend";
import { el, flyout } from "./dom";
import { languages, setLanguage, t } from "./i18n";
import { PHONE } from "./touch";

/** The colours a theme sets. The rest of the palette is derived from them in styles.css and in `apply`. */
const KEYS = [
  ["chrome", t("Title bar")],
  ["bg", t("Background")],
  ["surface", t("Panels")],
  ["raised", t("Raised surfaces")],
  ["line", t("Lines")],
  ["text", t("Text")],
  ["muted", t("Secondary text")],
  ["accent", t("Accent")],
  ["danger", t("Danger")],
] as const;
type Key = (typeof KEYS)[number][0];

interface Theme {
  id: string;
  name: string;
  colors: Record<Key, string>;
}

const theme = (id: string, name: string, ...values: string[]): Theme => ({
  id,
  name,
  colors: Object.fromEntries(KEYS.map(([key], index) => [key, values[index]])) as Record<Key, string>,
});

// Same order as KEYS.
const BUILT_IN: Theme[] = [
  theme("slate", t("Slate"), "#141729", "#1d2033", "#282b3d", "#3e4257", "#34384c", "#ffffff", "#9da0b5", "#1a73b8", "#ff6b7d"),
  theme("midnight", t("Midnight"), "#08090c", "#0e1014", "#16191f", "#262b34", "#20242c", "#f2f4f7", "#8b93a1", "#2f81f7", "#ff7b72"),
  theme("forest", t("Forest"), "#0f1a17", "#15231f", "#1d2f2a", "#2c443d", "#263b35", "#f1f7f4", "#93ada4", "#1f9d6b", "#ff7a7a"),
  theme("plum", t("Plum"), "#1a1424", "#221a2e", "#2d233b", "#443656", "#382c48", "#faf7ff", "#a99fbb", "#8e5bd6", "#ff6f91"),
  theme("paper", t("Paper"), "#dfe2e8", "#f6f7f9", "#ebedf1", "#d5d9e0", "#cfd3da", "#161a22", "#5a6272", "#1565c0", "#c62828"),
];
const ZOOMS = [0.8, 0.9, 1, 1.1, 1.25, 1.5];
// Monospace fonts shipped with Windows.
const FONTS = ["Cascadia Mono", "Cascadia Code", "Consolas", "Lucida Console", "Courier New"];
const SIZES = [12, 13, 14, 15, 16, 18, 20];
const SCROLLBACKS = [1000, 5000, 10000, 50000];

// The 16 ANSI colours, in xterm's order: one set for dark backgrounds, one for light ones.
const ANSI = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"].flatMap((name) => [name, `bright${name[0].toUpperCase()}${name.slice(1)}`]);
const ansi = (...values: string[]) => Object.fromEntries(ANSI.map((name, index) => [name, values[index]]));
const DARK_ANSI = ansi(
  ...["#3f4451", "#6b7385", "#e06c75", "#f0868f", "#98c379", "#a9d389", "#e5c07b", "#f0d08f"],
  ...["#61afef", "#7fc1ff", "#c678dd", "#d68fec", "#56b6c2", "#6fd0db", "#d7dae0", "#ffffff"],
);
const LIGHT_ANSI = ansi(
  ...["#1f2329", "#57606a", "#c62828", "#d84343", "#2e7d32", "#388e3c", "#9a6700", "#b07d00"],
  ...["#1565c0", "#1e7fd6", "#8e24aa", "#a33dbd", "#00798a", "#0a8fa0", "#6b7280", "#3d4450"],
);
const STORE = "amarre.settings";
// Handled in main.ts (and the terminal search in its key handler).
const SHORTCUTS = [
  ["Ctrl+Shift+T", t("New tab: back to the hosts, search focused")],
  ["Ctrl+Tab", t("Next tab")],
  ["Ctrl+Shift+Tab", t("Previous tab")],
  ["Ctrl+Shift+D", t("Split the pane to the right")],
  ["Ctrl+Shift+E", t("Split the pane down")],
  ["Ctrl+Shift+W", t("Close the pane (the tab, when it is the last one)")],
  ["Ctrl+Shift+F", t("Find in the terminal")],
];

interface Settings {
  theme: string;
  custom: Theme[];
  zoom: number;
  terminal: { font: string; size: number; scrollback: number; reconnect: boolean };
  /** Look for a newer release when the app starts. */
  updates: boolean;
  /** Code of the interface language (see i18n.ts). */
  language: string;
}

function read(): Settings {
  const defaults: Settings = { theme: "slate", custom: [], zoom: 1, terminal: { font: FONTS[0], size: 14, scrollback: 1000, reconnect: true }, updates: true, language: "en" };
  try {
    const stored = JSON.parse(localStorage.getItem(STORE) ?? "{}") as Partial<Settings>;
    return { ...defaults, ...stored, terminal: { ...defaults.terminal, ...stored.terminal } };
  } catch {
    return defaults;
  }
}

let settings = read();
let page: HTMLElement | null = null;
const listeners: (() => void)[] = [];

const themes = () => [...BUILT_IN, ...settings.custom];
const current = () => themes().find((each) => each.id === settings.theme) ?? BUILT_IN[0];

/** Relative luminance (WCAG) of a `#rrggbb` colour. */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((at) => {
    const value = parseInt(hex.slice(at, at + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function apply(): void {
  setLanguage(settings.language);
  const { colors } = current();
  const root = document.documentElement.style;
  for (const [key] of KEYS) root.setProperty(`--${key}`, colors[key]);
  // Whichever of white and near-black reads best on the accent.
  root.setProperty("--on-accent", luminance(colors.accent) > 0.179 ? "#10131a" : "#ffffff");
  root.setProperty("color-scheme", luminance(colors.bg) > 0.4 ? "light" : "dark");
  getCurrentWebview()
    .setZoom(settings.zoom)
    .catch(() => {});
  for (const run of listeners) run();
}

function save(): void {
  localStorage.setItem(STORE, JSON.stringify(settings));
  apply();
}

/** The themes made by the user, for the export file. */
export const customThemes = (): Theme[] => settings.custom;

/**
 * Adds the themes of an imported file; one already known by its identifier is replaced. Returns how many were kept.
 * The file comes from outside: a theme without every colour, or with anything but `#rrggbb`, is left out.
 */
export function importThemes(found: Theme[]): number {
  const sound = found.filter((each) => !BUILT_IN.some((built) => built.id === each.id) && KEYS.every(([key]) => /^#[0-9a-f]{6}$/i.test(each.colors?.[key] ?? "")));
  if (sound.length === 0) return 0;
  settings = read();
  settings.custom = [...settings.custom.filter((each) => !sound.some((other) => other.id === each.id)), ...sound.map(({ id, name, colors }) => ({ id, name, colors }))];
  save();
  render();
  return sound.length;
}

/** Calls `run` whenever the colours or the terminal settings change, in this window or another. */
export function onTheme(run: () => void): void {
  listeners.push(run);
}

/** xterm options following the settings: font, scrollback, and colours matching the app theme. */
// Limitation: the ANSI palette is picked by the background (dark or light), not editable per theme; add the 16 colours to Theme if asked.
export function terminalOptions() {
  const { colors } = current();
  const { font, size, scrollback } = settings.terminal;
  return {
    // The name ends up in a style: only a known one passes.
    fontFamily: `"${FONTS.includes(font) ? font : FONTS[0]}", monospace`,
    fontSize: Number(size) || 14,
    scrollback: Number(scrollback) || 1000,
    // Whatever a program or a custom theme picks, text keeps a readable contrast with its background.
    minimumContrastRatio: 4.5,
    theme: {
      background: colors.bg,
      foreground: colors.text,
      cursor: colors.text,
      cursorAccent: colors.bg,
      selectionBackground: colors.raised,
      ...(luminance(colors.bg) > 0.4 ? LIGHT_ANSI : DARK_ANSI),
    },
  };
}

/** Whether a terminal whose connection dropped reconnects by itself. */
export const autoReconnect = (): boolean => settings.terminal.reconnect;

/** Colours of the matches of a terminal search: all of them, then the current one. */
export const matchColours = (): [string, string] => [current().colors.line, current().colors.accent];

/** A row of buttons, one pressed: picks one of `values`. */
function segmented<T>(label: string, values: readonly T[], text: (value: T) => string, selected: T, pick: (value: T) => void): HTMLElement {
  return el(
    "div",
    { className: "segmented", role: "group", ariaLabel: label },
    ...values.map((value) =>
      el("button", {
        type: "button",
        textContent: text(value),
        ariaPressed: String(value === selected),
        onclick: () => {
          pick(value);
          save();
          render();
        },
      }),
    ),
  );
}

function card(each: Theme): HTMLElement {
  const preview = el("span", { className: "theme-preview" }, el("i"), el("i"), el("b", { textContent: "Aa" }));
  const { colors } = each;
  preview.style.background = `linear-gradient(${colors.chrome} 0 9px, transparent 9px), linear-gradient(90deg, ${colors.surface} 0 30%, ${colors.bg} 30%)`;
  (preview.children[0] as HTMLElement).style.background = colors.raised;
  (preview.children[1] as HTMLElement).style.background = colors.accent;
  (preview.children[2] as HTMLElement).style.color = colors.text;
  return el(
    "button",
    {
      type: "button",
      className: "theme-card",
      ariaPressed: String(each.id === current().id),
      onclick: () => {
        settings.theme = each.id;
        save();
        render();
      },
    },
    preview,
    el("span", { textContent: each.name }),
  );
}

/** `#rrggbb` to hue (0-360), saturation and value (0-1). */
function toHsv(hex: string): [number, number, number] {
  const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const spread = max - Math.min(r, g, b);
  const hue = spread === 0 ? 0 : max === r ? ((g - b) / spread) % 6 : max === g ? (b - r) / spread + 2 : (r - g) / spread + 4;
  return [(hue * 60 + 360) % 360, max === 0 ? 0 : spread / max, max];
}

function toHex(hue: number, saturation: number, value: number): string {
  const channel = (n: number) => {
    const k = (n + hue / 60) % 6;
    return Math.round((value - value * saturation * Math.max(0, Math.min(k, 4 - k, 1))) * 255)
      .toString(16)
      .padStart(2, "0");
  };
  return `#${channel(5)}${channel(3)}${channel(1)}`;
}

/** Panel under `swatch`: a saturation and brightness area, a hue slider and the hex code. `pick` hears every change. */
function colourPicker(swatch: HTMLButtonElement, pick: (hex: string) => void, onClose: () => void): void {
  let [hue, saturation, value] = toHsv(swatch.value);
  const thumb = el("span", { className: "picker-thumb" });
  const area = el("div", { className: "picker-area", tabIndex: 0, role: "slider", ariaLabel: t("Saturation and brightness") }, thumb);
  const slider = el("input", { type: "range", className: "picker-hue", min: "0", max: "359", ariaLabel: t("Hue") });
  const code = el("input", { className: "picker-hex", spellcheck: false, maxLength: 7, ariaLabel: t("Hex colour") });
  const show = (source?: HTMLElement) => {
    area.style.setProperty("--hue", String(hue));
    thumb.style.left = `${saturation * 100}%`;
    thumb.style.top = `${(1 - value) * 100}%`;
    area.ariaValueText = t("Saturation {0} %, brightness {1} %", Math.round(saturation * 100), Math.round(value * 100));
    if (source !== slider) slider.value = String(Math.round(hue));
    if (source !== code) code.value = toHex(hue, saturation, value);
    if (source) pick(source === code ? code.value.toLowerCase() : toHex(hue, saturation, value));
  };
  const unit = (number: number) => Math.max(0, Math.min(1, number));
  const point = (event: PointerEvent) => {
    const box = area.getBoundingClientRect();
    saturation = unit((event.clientX - box.left) / box.width);
    value = 1 - unit((event.clientY - box.top) / box.height);
    show(area);
  };
  area.addEventListener("pointerdown", (event) => {
    point(event);
    const stop = () => {
      window.removeEventListener("pointermove", point);
      window.removeEventListener("pointerup", stop);
    };
    window.addEventListener("pointermove", point);
    window.addEventListener("pointerup", stop);
  });
  area.addEventListener("keydown", (event) => {
    const step: Record<string, [number, number]> = { ArrowLeft: [-0.02, 0], ArrowRight: [0.02, 0], ArrowUp: [0, 0.02], ArrowDown: [0, -0.02] };
    if (!(event.key in step)) return;
    event.preventDefault();
    saturation = unit(saturation + step[event.key][0]);
    value = unit(value + step[event.key][1]);
    show(area);
  });
  slider.addEventListener("input", () => {
    hue = Number(slider.value);
    show(slider);
  });
  code.addEventListener("input", () => {
    if (!/^#[0-9a-f]{6}$/i.test(code.value)) return;
    [hue, saturation, value] = toHsv(code.value);
    show(code);
  });
  show();
  flyout(swatch, el("div", { className: "colour-picker" }, area, slider, code), onClose);
}

function editor(edited: Theme): HTMLElement {
  const name = el("input", { value: edited.name, maxLength: 30, ariaLabel: t("Theme name") });
  name.addEventListener("change", () => {
    edited.name = name.value.trim() || edited.name;
    save();
    render();
  });
  return el(
    "div",
    { className: "theme-editor" },
    el(
      "div",
      { className: "row" },
      name,
      el("button", {
        type: "button",
        className: "danger",
        textContent: t("Delete theme"),
        onclick: () => {
          settings.custom = settings.custom.filter((each) => each !== edited);
          settings.theme = BUILT_IN[0].id;
          save();
          render();
        },
      }),
    ),
    el(
      "div",
      { className: "theme-colors" },
      ...KEYS.map(([key, label]) => {
        const swatch = el("button", { type: "button", className: "theme-swatch", name: key, value: edited.colors[key] });
        swatch.style.background = swatch.value;
        // Applied while the picker is open; the cards are redrawn once it closes.
        swatch.onclick = () =>
          colourPicker(
            swatch,
            (hex) => {
              edited.colors[key] = swatch.value = swatch.style.background = hex;
              save();
            },
            render,
          );
        return el("label", {}, swatch, label);
      }),
    ),
  );
}

function render(): void {
  if (!page) return;
  const edited = settings.custom.find((each) => each.id === settings.theme);
  const { terminal } = settings;
  const fonts = segmented(t("Font"), FONTS, (font) => font, terminal.font, (font) => (terminal.font = font));
  // Each name in its own font.
  for (const [index, button] of [...fonts.children].entries()) (button as HTMLElement).style.fontFamily = `"${FONTS[index]}", monospace`;
  const reconnect = el("input", { type: "checkbox", id: "auto-reconnect", className: "switch", checked: terminal.reconnect });
  reconnect.addEventListener("change", () => {
    terminal.reconnect = reconnect.checked;
    save();
  });
  page.replaceChildren(
    ...(languages.length > 1
      ? [
          el("h2", { textContent: t("Language") }),
          segmented(
            t("Language"),
            languages,
            (each) => each.name,
            languages.find((each) => each.code === settings.language) ?? languages[0],
            (each) => (settings.language = each.code),
          ),
        ]
      : []),
    el("h2", { textContent: t("Theme") }),
    el(
      "div",
      { className: "theme-grid" },
      ...themes().map(card),
      el("button", {
        type: "button",
        className: "theme-card theme-new",
        textContent: t("New theme"),
        onclick: () => {
          // Starts as a copy of the theme in use.
          const made: Theme = { id: `custom-${Date.now()}`, name: t("Custom {0}", settings.custom.length + 1), colors: { ...current().colors } };
          settings.custom.push(made);
          settings.theme = made.id;
          save();
          render();
        },
      }),
    ),
    ...(edited ? [editor(edited)] : [el("p", { className: "hint", textContent: t("New theme copies the theme in use, then every colour can be changed.") })]),
    el("h2", { textContent: t("Interface size") }),
    segmented(t("Interface size"), ZOOMS, (zoom) => `${Math.round(zoom * 100)} %`, settings.zoom, (zoom) => (settings.zoom = zoom)),
    el("h2", { textContent: t("Terminal") }),
    el("p", { className: "setting-label", textContent: t("Font") }),
    fonts,
    el("p", { className: "setting-label", textContent: t("Font size") }),
    segmented(t("Font size"), SIZES, (size) => `${size} px`, terminal.size, (size) => (terminal.size = size)),
    el("p", { className: "setting-label", textContent: t("Scrollback") }),
    segmented(t("Scrollback"), SCROLLBACKS, (lines) => t("{0} lines", lines.toLocaleString("en-US")), terminal.scrollback, (lines) => (terminal.scrollback = lines)),
    el("label", { className: "switch-row" }, reconnect, t("Reconnect automatically when the connection drops")),
    // Limitation: on Android no assistant can start Amarre.
    ...(PHONE ? [] : [...shortcuts(), ...assistants()]),
    ...updates(),
  );
}

function shortcuts(): HTMLElement[] {
  return [
    el("h2", { textContent: t("Keyboard shortcuts") }),
    el("dl", { className: "shortcuts" }, ...SHORTCUTS.flatMap(([keys, what]) => [el("dt", {}, el("kbd", { textContent: keys })), el("dd", { textContent: what })])),
  ];
}

// ---------------------------------------------------------- AI assistants

/** Kept in a file beside hosts.json, where the MCP server started by the assistant reads it. */
let mcp: { enabled: boolean; command: string } | null = null;
invoke<{ enabled: boolean; command: string }>("mcp_status")
  .then((status) => {
    mcp = status;
    render();
  })
  .catch(() => {});

function assistants(): HTMLElement[] {
  if (mcp === null) return [];
  const status = mcp;
  const toggle = el("input", { type: "checkbox", id: "mcp-enabled", className: "switch", checked: status.enabled });
  toggle.addEventListener("change", async () => {
    try {
      await invoke("mcp_set", { enabled: toggle.checked });
      status.enabled = toggle.checked;
    } catch {
      toggle.checked = status.enabled;
    }
    render();
  });
  return [
    el("h2", { textContent: t("AI assistants") }),
    el("label", { className: "switch-row" }, toggle, t("Let AI assistants use the hosts you allow (MCP)")),
    el("p", {
      className: "hint",
      textContent: t(
        "An assistant such as Claude Code can then run commands and transfer files on each host whose form allows it, with its saved login. Unknown host keys are refused: connect once from Amarre first.",
      ),
    }),
    ...(status.enabled
      ? [
          el("p", { className: "hint", textContent: t("To add Amarre to Claude Code, run:") }),
          el(
            "div",
            { className: "mcp-command" },
            el("code", { textContent: status.command }),
            el("button", { type: "button", textContent: t("Copy"), onclick: () => navigator.clipboard.writeText(status.command) }),
          ),
        ]
      : []),
  ];
}

// ---------------------------------------------------------------- updates

let version = "";
/** Newer release found by the last check, if any. */
let found: { version: string; notes: string } | null = null;
let updateStatus = "";
let busy = false;

/**
 * The updater of Tauri is for computers: on a phone, the page asks GitHub itself. A release counts once its APK is there,
 * which comes last.
 */
async function checkRelease(): Promise<typeof found> {
  const answer = await fetch("https://api.github.com/repos/ArthurAugis/Amarre/releases/latest", { headers: { Accept: "application/vnd.github+json" } });
  if (!answer.ok) throw new Error(`GitHub: ${answer.status}`);
  const release = (await answer.json()) as { tag_name: string; body: string | null; assets: { name: string }[] };
  const latest = release.tag_name.replace(/^v/, "");
  const [theirs, ours] = [latest, await getVersion()].map((each) => each.split(".").map(Number));
  const step = theirs.map((part, index) => part - (ours[index] ?? 0)).find((difference) => difference !== 0) ?? 0;
  return step > 0 && release.assets.some(({ name }) => name.endsWith(".apk")) ? { version: latest, notes: release.body ?? "" } : null;
}

/** Looks for a newer release. Silent when nothing is found, unless the user asked (`manual`). */
async function checkUpdates(manual: boolean): Promise<void> {
  busy = true;
  if (manual) updateStatus = t("Checking");
  render();
  try {
    found = PHONE ? await checkRelease() : await invoke<typeof found>("update_check");
    updateStatus = found ? t("Version {0} is available.", found.version) : manual ? t("Amarre is up to date.") : "";
  } catch (error) {
    updateStatus = manual ? t("Could not check: {0}", String(error)) : "";
  }
  busy = false;
  const badge = document.getElementById("update-badge");
  if (badge) badge.hidden = found === null;
  render();
}

async function installUpdate(): Promise<void> {
  busy = true;
  updateStatus = t("Downloading the update. Amarre restarts when it is installed.");
  render();
  try {
    await invoke("update_install");
  } catch (error) {
    updateStatus = t("Update failed: {0}", String(error));
  }
  busy = false;
  render();
}

function updates(): HTMLElement[] {
  const auto = el("input", { type: "checkbox", id: "update-auto", className: "switch", checked: settings.updates });
  auto.addEventListener("change", () => {
    settings.updates = auto.checked;
    save();
  });
  return [
    el("h2", { textContent: t("Updates") }),
    el("label", { className: "switch-row" }, auto, t("Check for updates when Amarre starts")),
    el(
      "div",
      { className: "row update-row" },
      el("button", { type: "button", textContent: t("Check for updates"), disabled: busy, onclick: () => checkUpdates(true) }),
      ...(found ? [el("button", { type: "button", className: "primary", textContent: PHONE ? t("Download") : t("Install and restart"), disabled: busy, onclick: () => (PHONE ? window.AmarreAndroid?.openRelease() : installUpdate()) })] : []),
      el("span", { id: "update-status", role: "status", textContent: updateStatus }),
    ),
    el("p", {
      className: "hint",
      textContent: PHONE
        ? t("{0}Checking asks github.com for the latest release; nothing about you or your hosts is sent. Download the APK there and open it: it installs over this version and keeps your hosts.", version ? t("Amarre {0}. ", version) : "")
        : t("{0}Checking asks github.com for the latest release; nothing about you or your hosts is sent. Installing closes the open sessions.", version ? t("Amarre {0}. ", version) : ""),
    }),
  ];
}

/** Draws the settings page in `root` and keeps it current. */
export function mountSettings(root: HTMLElement): void {
  page = root;
  render();
}

window.addEventListener("storage", (event) => {
  if (event.key !== STORE) return;
  settings = read();
  apply();
  render();
});
apply();
getVersion().then((value) => {
  version = value;
  render();
});
// One window asks, not each of them.
if (settings.updates && getCurrentWebview().label === "main") checkUpdates(false);
