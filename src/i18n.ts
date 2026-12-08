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

function chosen(): string {
  try {
    // Kept with the other settings (see settings.ts); read here because the texts are needed before anything is drawn.
    return String(JSON.parse(localStorage.getItem("amarre.settings") ?? "{}").language ?? "en");
  } catch {
    return "en";
  }
}

/** Language of this window, fixed when it opens: changing it in Settings applies at the next launch. */
export const language = tables.has(chosen()) ? chosen() : "en";
const table = tables.get(language) ?? {};

/**
 * The text in the language of the interface. `{0}`, `{1}`... stand for `values`, so that a translation
 * can put them in another order.
 */
export function t(text: string, ...values: (string | number)[]): string {
  return (table[text] || text).replace(/\{(\d+)\}/g, (whole, index) => (Number(index) < values.length ? String(values[Number(index)]) : whole));
}

/** A translated text that holds values, as what recognises a message built from it. */
interface Pattern {
  text: string;
  shape: RegExp;
  /** Number of the value each group of `shape` captures. */
  values: number[];
}
let patterns: Pattern[] | null = null;

/**
 * A message written by the backend, in the language of the interface. The backend has already put the values in
 * ("Cannot read file: access denied"), so the message is matched against the texts that hold values
 * ("Cannot read file: {0}"); a value may itself be a message ("Jump host: {0}"). Unknown messages stay as they are.
 */
export function tr(message: string): string {
  if (language === "en") return message;
  if (table[message]) return table[message];
  patterns ??= Object.keys(table)
    // A text made of values only would match anything.
    .filter((text) => table[text] && /\{\d+\}/.test(text) && text.replace(/\{\d+\}/g, "").trim().length >= 6)
    // The most precise text first.
    .sort((a, b) => b.replace(/\{\d+\}/g, "").length - a.replace(/\{\d+\}/g, "").length)
    .map((text) => ({
      text,
      shape: new RegExp(`^${text.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\{\d+\}/g, "([\\s\\S]*?)")}$`),
      values: [...text.matchAll(/\{(\d+)\}/g)].map((found) => Number(found[1])),
    }));
  for (const pattern of patterns) {
    const found = pattern.shape.exec(message);
    if (!found) continue;
    const values: string[] = [];
    pattern.values.forEach((value, group) => (values[value] = tr(found[group + 1])));
    return t(pattern.text, ...values);
  }
  return message;
}

/** How a text of index.html is looked up: as written, spaces and line breaks reduced to one space. */
const key = (text: string) => text.replace(/\s+/g, " ").trim();

// The page as written in index.html, translated once before anything is added to it.
if (language !== "en") {
  document.documentElement.lang = language;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    const found = table[key(node.data)];
    // The spaces around the text separate it from its neighbours (a label and its field): kept.
    if (found) node.data = (/^\s/.test(node.data) ? " " : "") + found + (/\s$/.test(node.data) ? " " : "");
  }
  for (const attribute of ["title", "placeholder", "aria-label"]) {
    for (const node of document.querySelectorAll(`[${attribute}]`)) {
      const found = table[key(node.getAttribute(attribute)!)];
      if (found) node.setAttribute(attribute, found);
    }
  }
}
