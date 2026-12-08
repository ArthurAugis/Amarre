/// <reference types="vite/client" />
/**
 * Interface languages. English is the text written in the code and in index.html; every other language is a file
 * `locales/<code>.json` that maps that text to its translation. A text without a translation stays in English.
 *
 * Adding a language: `npm run i18n <code>` creates the file with every text to translate, then it shows in
 * Settings by itself. Nothing else is to be declared.
 */

/** Key of a locale file holding the name of the language, as Settings shows it. */
const NAME = "@language";

const files = import.meta.glob<Record<string, string>>("./locales/*.json", { eager: true, import: "default" });
const tables = new Map(Object.entries(files).map(([path, table]) => [path.slice("./locales/".length, -".json".length), table]));

export const languages = [{ code: "en", name: "English" }, ...[...tables].map(([code, table]) => ({ code, name: table[NAME] || code }))];

const fill = (text: string, values: (string | number)[]) =>
  text.replace(/\{(\d+)\}/g, (whole, index) => (Number(index) < values.length ? String(values[Number(index)]) : whole));

/** A text that holds values, as what recognises a message built from it. */
interface Pattern {
  shape: RegExp;
  /** The same text in the other language. */
  to: string;
  /** Number of the value each group of `shape` captures. */
  values: number[];
}

/**
 * What turns a text of one language into another, from the pairs of the two. A text built with values
 * ("Cannot read file: access denied") is matched against the texts that hold values ("Cannot read file: {0}");
 * a value may itself be a text ("Jump host: {0}"). Unknown texts stay as they are.
 */
function way(pairs: [string, string][]): (message: string) => string {
  const whole = new Map(pairs);
  let patterns: Pattern[] | null = null;
  const turn = (message: string): string => {
    const known = whole.get(message);
    if (known) return known;
    patterns ??= pairs
      // A text made of values only would match anything.
      .filter(([from]) => /\{\d+\}/.test(from) && from.replace(/\{\d+\}/g, "").trim().length >= 6)
      // The most precise text first.
      .sort(([a], [b]) => b.replace(/\{\d+\}/g, "").length - a.replace(/\{\d+\}/g, "").length)
      .map(([from, to]) => ({
        shape: new RegExp(`^${from.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\{\d+\}/g, "([\\s\\S]*?)")}$`),
        to,
        values: [...from.matchAll(/\{(\d+)\}/g)].map((found) => Number(found[1])),
      }));
    for (const pattern of patterns) {
      const found = pattern.shape.exec(message);
      if (!found) continue;
      const values: string[] = [];
      pattern.values.forEach((value, group) => (values[value] = turn(found[group + 1])));
      return fill(pattern.to, values);
    }
    return message;
  };
  return turn;
}

/** Language of this window. It follows the setting at once: see `setLanguage`. */
export let language = "en";
let table: Record<string, string> = {};
const same = (text: string) => text;
let fromEnglish = same;
let toEnglish = same;

/**
 * The text in the language of the interface. `{0}`, `{1}`... stand for `values`, so that a translation
 * can put them in another order.
 */
export function t(text: string, ...values: (string | number)[]): string {
  return fill(table[text] || text, values);
}

/** A message written by the backend, in English with its values already in, in the language of the interface. */
export function tr(message: string): string {
  return fromEnglish(message);
}

/** How a text of the page is looked up: spaces and line breaks reduced to one space. */
const key = (text: string) => text.replace(/\s+/g, " ").trim();

/** Where the text is not ours: the screen of a terminal, a file being edited, the names of files. */
const FOREIGN = ".xterm, textarea, script, style, td.files-name";

/**
 * Changes the language of this window, without reloading it: what is on the page is translated where it stands,
 * from the texts of the old language to those of the new one, and what is drawn afterwards uses `t`.
 */
// Limitation: a text glued from several pieces by the code ("Terminal: user@host") is not recognised; it follows
// when its part of the page is drawn again. The `language` event lets a view redraw itself at once.
export function setLanguage(code: string): void {
  const next = tables.has(code) ? code : "en";
  if (next === language) return;
  const back = toEnglish;
  language = next;
  table = tables.get(next) ?? {};
  const pairs = Object.entries(table).filter(([text, translated]) => text !== NAME && translated);
  fromEnglish = next === "en" ? same : way(pairs);
  toEnglish = next === "en" ? same : way(pairs.map(([text, translated]) => [translated, text]));
  document.documentElement.lang = next;

  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    const text = key(node.data);
    if (text === "" || node.parentElement?.closest(FOREIGN)) continue;
    const found = fromEnglish(back(text));
    // The spaces around the text separate it from its neighbours (a label and its field): kept.
    if (found !== text) node.data = (/^\s/.test(node.data) ? " " : "") + found + (/\s$/.test(node.data) ? " " : "");
  }
  for (const attribute of ["title", "data-tip", "placeholder", "aria-label"]) {
    for (const node of document.querySelectorAll(`[${attribute}]`)) {
      const text = node.getAttribute(attribute)!;
      const found = fromEnglish(back(key(text)));
      if (found !== key(text)) node.setAttribute(attribute, found);
    }
  }
  window.dispatchEvent(new Event("language"));
}

// The page as written in index.html, translated before anything is added to it.
try {
  // Kept with the other settings (see settings.ts); read here because the texts are needed before anything is drawn.
  setLanguage(String(JSON.parse(localStorage.getItem("amarre.settings") ?? "{}").language ?? "en"));
} catch {
  // Unreadable settings: English.
}
