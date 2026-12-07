// App settings: colour theme (built-in or made by the user) and interface size.
// Kept in localStorage: every Amarre window shares it and hears the others' changes through the `storage` event.

import { getCurrentWebview } from "@tauri-apps/api/webview";

import { el } from "./dom";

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
}

function read(): Settings {
  const defaults: Settings = { theme: "slate", custom: [], zoom: 1 };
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

/** Calls `run` whenever the colours change, in this window or another. */
export function onTheme(run: () => void): void {
  listeners.push(run);
}

/** xterm colours matching the app theme. */
// ponytail: the 16 ANSI colours stay xterm's defaults, tuned for dark backgrounds; add them to Theme if a light theme needs them.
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
        const input = el("input", { type: "color", name: key, value: edited.colors[key] });
        // Applied while the picker is open; the cards are redrawn once it closes.
        input.addEventListener("input", () => {
          edited.colors[key] = input.value;
          save();
        });
        input.addEventListener("change", render);
        return el("label", {}, input, label);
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
  );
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
