// What a phone needs beyond the desktop interface: the keys its keyboard lacks, and the Android back button.
// The layout itself is in styles.css, under `.phone`.
import { onBackButtonPress } from "@tauri-apps/api/app";
import type { Terminal } from "@xterm/xterm";

import { el } from "./dom";
import { t } from "./i18n";

export const PHONE = navigator.userAgent.includes("Android");
document.documentElement.classList.toggle("phone", PHONE);

/** What MainActivity.kt offers the page: the web view gives access neither to the clipboard nor to the activity. */
declare global {
  interface Window {
    AmarreAndroid?: { clipboard(): string; leave(): void; keepAlive(text: string, busy: boolean): void };
  }
}

/** What must go on when the app leaves the screen. Android kills an app in the background unless a notification says why it runs. */
const live = { sessions: 0, tunnels: 0, transfers: 0 };
let told = "";

export function keepAlive(kind: keyof typeof live, count: number): void {
  live[kind] = count;
  const text = [
    ...(live.sessions ? [t("Sessions: {0}", live.sessions)] : []),
    ...(live.tunnels ? [t("Tunnels: {0}", live.tunnels)] : []),
    ...(live.transfers ? [t("Transfers: {0}", live.transfers)] : []),
  ].join(", ");
  if (text === told) return;
  told = text;
  window.AmarreAndroid?.keepAlive(text, live.transfers > 0);
}

/** Ctrl and Alt of the key bar stay down until the next key, as on every phone terminal: a finger cannot hold them. */
const held = { ctrl: false, alt: false };
const holders: Partial<Record<keyof typeof held, HTMLButtonElement>> = {};

function hold(key: keyof typeof held, down: boolean): void {
  held[key] = down;
  if (holders[key]) holders[key].ariaPressed = String(down);
}

/** What the terminal typed, with the modifiers held on the key bar, which are then released. */
export function withModifiers(data: string): string {
  if (!held.ctrl && !held.alt) return data;
  const { ctrl, alt } = held;
  hold("ctrl", false);
  hold("alt", false);
  if ([...data].length !== 1) return data;
  // Ctrl keeps the five low bits of @, the letters and [ \ ] ^ _; Ctrl+Space is NUL.
  const key = ctrl && /[ @a-z[\\\]^_]/i.test(data) ? String.fromCharCode(data.charCodeAt(0) & 0x1f) : data;
  return alt ? `\x1b${key}` : key;
}

/** Final letter of the keys sent as `ESC [ letter`, as xterm does. */
const CURSOR: Record<string, string> = { "←": "D", "↓": "B", "↑": "A", "→": "C", Home: "H", End: "F" };
const PAGE: Record<string, string> = { PgUp: "5", PgDn: "6" };

/** Bytes of a key of the bar. `application`: the program asked for the other form of the cursor keys (vim, less). */
function sequence(key: string, application: boolean): string {
  const modifier = 1 + (held.alt ? 2 : 0) + (held.ctrl ? 4 : 0);
  if (key in CURSOR || key in PAGE) {
    hold("ctrl", false);
    hold("alt", false);
    if (key in PAGE) return `\x1b[${PAGE[key]}${modifier > 1 ? `;${modifier}` : ""}~`;
    return modifier > 1 ? `\x1b[1;${modifier}${CURSOR[key]}` : `\x1b${application ? "O" : "["}${CURSOR[key]}`;
  }
  return key === "Esc" ? "\x1b" : key === "Tab" ? "\t" : key;
}

const KEYS = ["Esc", "Tab", "Ctrl", "Alt", "←", "↓", "↑", "→", "/", "-", "|", "~", "Home", "End", "PgUp", "PgDn"];

/** Row of keys under the terminal. `current`: the terminal shown, if any (styles.css hides the bar without one). */
export function mountKeyBar(current: () => Terminal | null | undefined): void {
  if (!PHONE) return;
  const key = (label: string, press: () => void) => {
    const button = el("button", { type: "button", textContent: label, onclick: press });
    // Keeps the focus in the terminal: the keyboard would close at each press.
    button.addEventListener("mousedown", (event) => event.preventDefault());
    return button;
  };
  const bar = el(
    "div",
    { id: "keybar", role: "toolbar", ariaLabel: t("Terminal keys") },
    ...KEYS.map((name) => {
      if (name !== "Ctrl" && name !== "Alt")
        return key(name, () => {
          const term = current();
          term?.input(sequence(name, term.modes.applicationCursorKeysMode));
        });
      const which = name === "Ctrl" ? "ctrl" : "alt";
      const button = key(name, () => hold(which, !held[which]));
      holders[which] = button;
      hold(which, false);
      return button;
    }),
    key(t("Paste"), () => {
      const text = window.AmarreAndroid?.clipboard();
      if (text) current()?.paste(text);
    }),
  );
  document.body.append(bar);
}

/** Makes a terminal, just opened in `screen`, usable by touch. */
export function touchTerminal(term: Terminal, screen: HTMLElement): void {
  if (!PHONE) return;
  // Keyboards then send each letter as it is typed, instead of the word once it is over.
  // Limitation: a keyboard may ignore it; the letters then wait for the space.
  term.textarea?.setAttribute("autocomplete", "off");
  // A terminal that got the focus without a tap (after a dialog) keeps it: the keyboard only opens for a new focus.
  screen.addEventListener("click", () => {
    if (window.innerHeight < window.screen.height * 0.75) return;
    term.blur();
    term.focus();
  });
  // A finger moves the text: back in the scrollback, or as a mouse wheel in a program that takes the whole screen
  // or the mouse (less, vim, tmux). xterm ignores a made-up wheel event for the scrollback, hence the two ways.
  // Limitation: the text stops with the finger, it does not coast.
  let last = 0;
  screen.addEventListener("touchstart", (event) => (last = event.touches[0].clientY), { passive: true });
  screen.addEventListener("touchmove", (event) => {
    event.preventDefault();
    const { clientX, clientY } = event.touches[0];
    const text = term.element?.querySelector(".xterm-screen");
    if (!text) return;
    const row = text.clientHeight / term.rows;
    const lines = Math.trunc((last - clientY) / row);
    if (lines === 0) return;
    last -= lines * row;
    if (term.buffer.active.type === "normal" && term.modes.mouseTrackingMode === "none") term.scrollLines(lines);
    else text.dispatchEvent(new WheelEvent("wheel", { deltaY: lines * row, clientX, clientY, bubbles: true, cancelable: true }));
  });
}

/** Back closes what is open on top, then leaves the session for the home page (`home`, false when already there), then the app. */
export function mountBackButton(home: () => boolean): void {
  if (!PHONE) return;
  onBackButtonPress(() => {
    const open = [...document.querySelectorAll<HTMLElement>(":popover-open")].filter((node) => !node.matches(".tip"))[0];
    const dialog = [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")].pop();
    if (open) open.hidePopover();
    // As Escape does: the editor asks before it drops changes.
    else if (dialog) dialog.requestClose();
    // The app goes to the background rather than quit, which would end the sessions.
    else if (!home()) window.AmarreAndroid?.leave();
  }).catch(() => {});
}
