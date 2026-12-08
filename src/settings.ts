// App settings: colour theme (built-in or made by the user), interface size and updates.
// Kept in localStorage: every Amarre window shares it and hears the others' changes through the `storage` event.

import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";

import { el, flyout } from "./dom";

/** The colours a theme sets. The rest of the palette is derived from them in styles.css and in `apply`. */
const KEYS = [
  ["chrome", "Title bar"],
  ["bg", "Background"],
  ["surface", "Panels"],
  ["raised", "Raised surfaces"],
  ["line", "Lines"],
  ["text", "Text"],
  ["muted", "Secondary text"],
  ["accent", "Accent"],
  ["danger", "Danger"],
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
  theme("slate", "Slate", "#141729", "#1d2033", "#282b3d", "#3e4257", "#34384c", "#ffffff", "#9da0b5", "#1a73b8", "#ff6b7d"),
  theme("midnight", "Midnight", "#08090c", "#0e1014", "#16191f", "#262b34", "#20242c", "#f2f4f7", "#8b93a1", "#2f81f7", "#ff7b72"),
  theme("forest", "Forest", "#0f1a17", "#15231f", "#1d2f2a", "#2c443d", "#263b35", "#f1f7f4", "#93ada4", "#1f9d6b", "#ff7a7a"),
  theme("plum", "Plum", "#1a1424", "#221a2e", "#2d233b", "#443656", "#382c48", "#faf7ff", "#a99fbb", "#8e5bd6", "#ff6f91"),
  theme("paper", "Paper", "#dfe2e8", "#f6f7f9", "#ebedf1", "#d5d9e0", "#cfd3da", "#161a22", "#5a6272", "#1565c0", "#c62828"),
];
const ZOOMS = [0.8, 0.9, 1, 1.1, 1.25, 1.5];
const STORE = "amarre.settings";

interface Settings {
  theme: string;
  custom: Theme[];
  zoom: number;
  /** Look for a newer release when the app starts. */
  updates: boolean;
}

function read(): Settings {
  const defaults: Settings = { theme: "slate", custom: [], zoom: 1, updates: true };
  try {
    return { ...defaults, ...(JSON.parse(localStorage.getItem(STORE) ?? "{}") as Partial<Settings>) };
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

/** Calls `run` whenever the colours change, in this window or another. */
export function onTheme(run: () => void): void {
  listeners.push(run);
}

/** xterm colours matching the app theme. */
// Limitation: the 16 ANSI colours stay xterm's defaults, tuned for dark backgrounds; add them to Theme if a light theme needs them.
export function terminalTheme(): { background: string; foreground: string; cursor: string; cursorAccent: string; selectionBackground: string } {
  const { colors } = current();
  return { background: colors.bg, foreground: colors.text, cursor: colors.text, cursorAccent: colors.bg, selectionBackground: colors.raised };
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
  const area = el("div", { className: "picker-area", tabIndex: 0, role: "slider", ariaLabel: "Saturation and brightness" }, thumb);
  const slider = el("input", { type: "range", className: "picker-hue", min: "0", max: "359", ariaLabel: "Hue" });
  const code = el("input", { className: "picker-hex", spellcheck: false, maxLength: 7, ariaLabel: "Hex colour" });
  const show = (source?: HTMLElement) => {
    area.style.setProperty("--hue", String(hue));
    thumb.style.left = `${saturation * 100}%`;
    thumb.style.top = `${(1 - value) * 100}%`;
    area.ariaValueText = `Saturation ${Math.round(saturation * 100)} %, brightness ${Math.round(value * 100)} %`;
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
  const name = el("input", { value: edited.name, maxLength: 30, ariaLabel: "Theme name" });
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
        textContent: "Delete theme",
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
  page.replaceChildren(
    el("h2", { textContent: "Theme" }),
    el(
      "div",
      { className: "theme-grid" },
      ...themes().map(card),
      el("button", {
        type: "button",
        className: "theme-card theme-new",
        textContent: "New theme",
        onclick: () => {
          // Starts as a copy of the theme in use.
          const made: Theme = { id: `custom-${Date.now()}`, name: `Custom ${settings.custom.length + 1}`, colors: { ...current().colors } };
          settings.custom.push(made);
          settings.theme = made.id;
          save();
          render();
        },
      }),
    ),
    ...(edited ? [editor(edited)] : [el("p", { className: "hint", textContent: "New theme copies the theme in use, then every colour can be changed." })]),
    el("h2", { textContent: "Interface size" }),
    el(
      "div",
      { className: "segmented", role: "group", ariaLabel: "Interface size" },
      ...ZOOMS.map((zoom) =>
        el("button", {
          type: "button",
          textContent: `${Math.round(zoom * 100)} %`,
          ariaPressed: String(zoom === settings.zoom),
          onclick: () => {
            settings.zoom = zoom;
            save();
            render();
          },
        }),
      ),
    ),
    ...updates(),
  );
}

// ---------------------------------------------------------------- updates

let version = "";
/** Newer release found by the last check, if any. */
let found: { version: string; notes: string } | null = null;
let updateStatus = "";
let busy = false;

/** Looks for a newer release. Silent when nothing is found, unless the user asked (`manual`). */
async function checkUpdates(manual: boolean): Promise<void> {
  busy = true;
  if (manual) updateStatus = "Checking";
  render();
  try {
    found = await invoke<typeof found>("update_check");
    updateStatus = found ? `Version ${found.version} is available.` : manual ? "Amarre is up to date." : "";
  } catch (error) {
    updateStatus = manual ? `Could not check: ${String(error)}` : "";
  }
  busy = false;
  const badge = document.getElementById("update-badge");
  if (badge) badge.hidden = found === null;
  render();
}

async function installUpdate(): Promise<void> {
  busy = true;
  updateStatus = "Downloading the update. Amarre restarts when it is installed.";
  render();
  try {
    await invoke("update_install");
  } catch (error) {
    updateStatus = `Update failed: ${String(error)}`;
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
    el("h2", { textContent: "Updates" }),
    el("label", { className: "switch-row" }, auto, "Check for updates when Amarre starts"),
    el(
      "div",
      { className: "row update-row" },
      el("button", { type: "button", textContent: "Check for updates", disabled: busy, onclick: () => checkUpdates(true) }),
      ...(found ? [el("button", { type: "button", className: "primary", textContent: "Install and restart", disabled: busy, onclick: installUpdate })] : []),
      el("span", { id: "update-status", role: "status", textContent: updateStatus }),
    ),
    el("p", {
      className: "hint",
      textContent: `${version ? `Amarre ${version}. ` : ""}Checking asks github.com for the latest release; nothing about you or your hosts is sent. Installing closes the open sessions.`,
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
