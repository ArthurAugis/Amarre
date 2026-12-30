// What a phone needs beyond the desktop interface: the keys its keyboard lacks, and the Android back button.
// The layout itself is in styles.css, under `.phone`.
import { onBackButtonPress } from "@tauri-apps/api/app";
import type { Terminal } from "@xterm/xterm";

import { el, iconButton } from "./dom";
import { t } from "./i18n";

export const PHONE = navigator.userAgent.includes("Android");
document.documentElement.classList.toggle("phone", PHONE);

/** What MainActivity.kt offers the page: the web view gives access neither to the clipboard nor to the activity. */
declare global {
  interface Window {
    AmarreAndroid?: { clipboard(): string; copy(text: string): void; leave(): void; openRelease(): void; keepAlive(text: string, busy: boolean): void };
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
  const selection = touchSelection(term, screen);
  screen.addEventListener("touchstart", (event) => (last = event.touches[0].clientY), { passive: true });
  screen.addEventListener("touchmove", (event) => {
    event.preventDefault();
    const { clientX, clientY } = event.touches[0];
    if (selection(clientX, clientY)) return;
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

/**
 * A long press selects the word under the finger, which then drags the end of the selection; a bar offers to copy it.
 * Returns what a move of the finger goes through first: true when it was for the selection, and must not scroll.
 */
function touchSelection(term: Terminal, screen: HTMLElement): (x: number, y: number) => boolean {
  /** First and last cell of the word pressed, counted from the top of the scrollback; null when no selection is being made. */
  let word: [number, number] | null = null;
  let press: { timer: number; x: number; y: number } | null = null;

  const cellAt = (x: number, y: number): number => {
    const box = term.element!.querySelector(".xterm-screen")!.getBoundingClientRect();
    const place = (at: number, size: number, count: number) => Math.min(count - 1, Math.max(0, Math.floor((at / size) * count)));
    return (term.buffer.active.viewportY + place(y - box.top, box.height, term.rows)) * term.cols + place(x - box.left, box.width, term.cols);
  };
  const select = (from: number, to: number) => term.select(from % term.cols, Math.floor(from / term.cols), to - from + 1);
  const filled = (cell: number) => {
    const chars = term.buffer.active.getLine(Math.floor(cell / term.cols))?.getCell(cell % term.cols);
    // The second half of a wide character has no width of its own.
    return chars !== undefined && (chars.getWidth() === 0 || chars.getChars().trim() !== "");
  };
  const drop = () => {
    if (press) clearTimeout(press.timer);
    press = null;
  };

  const bar = el(
    "div",
    { className: "term-search term-selection", role: "toolbar", ariaLabel: t("Selected text"), hidden: true },
    el("button", {
      type: "button",
      className: "primary",
      textContent: t("Copy"),
      onclick: () => {
        window.AmarreAndroid?.copy(term.getSelection());
        term.clearSelection();
      },
    }),
    iconButton(t("Clear the selection"), "close", () => term.clearSelection()),
  );
  // Neither the focus nor the selection of the terminal changes under a tap on the bar.
  for (const type of ["mousedown", "click"]) bar.addEventListener(type, (event) => (type === "mousedown" ? event.preventDefault() : event.stopPropagation()));
  screen.append(bar);
  term.onSelectionChange(() => {
    bar.hidden = !term.hasSelection();
    // Away from the text selected: at the bottom when that starts in the upper half.
    const start = term.getSelectionPosition()?.start.y;
    if (start !== undefined) bar.classList.toggle("low", start - term.buffer.active.viewportY < term.rows / 2);
  });

  screen.addEventListener(
    "touchstart",
    (event) => {
      drop();
      word = null;
      if (event.touches.length > 1 || bar.contains(event.target as Node)) return;
      const { clientX: x, clientY: y } = event.touches[0];
      const timer = window.setTimeout(() => {
        press = null;
        let from = cellAt(x, y);
        let to = from;
        if (filled(from)) {
          // To the blanks around, or the ends of the line: a path or an address comes whole.
          while (from % term.cols > 0 && filled(from - 1)) from--;
          while ((to + 1) % term.cols > 0 && filled(to + 1)) to++;
        }
        word = [from, to];
        select(from, to);
        navigator.vibrate?.(20);
      }, 450);
      press = { timer, x, y };
    },
    { passive: true },
  );
  // The tap that would follow clears the selection, and opens the keyboard.
  screen.addEventListener("touchend", (event) => {
    drop();
    if (word) event.preventDefault();
    word = null;
  });
  screen.addEventListener("touchcancel", () => {
    drop();
    word = null;
  });

  return (x, y) => {
    if (press && Math.hypot(x - press.x, y - press.y) > 10) drop();
    if (!word) return press !== null;
    const box = screen.getBoundingClientRect();
    if (term.buffer.active.type === "normal" && (y < box.top + 24 || y > box.bottom - 24)) term.scrollLines(y < box.top + 24 ? -1 : 1);
    const cell = cellAt(x, y);
    select(Math.min(cell, word[0]), Math.max(cell, word[1]));
    return true;
  };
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
