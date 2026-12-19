// Keeps the locale files (src/locales/<code>.json) in step with the texts of the interface.
//
//   npm run i18n            checks every locale: lists the texts still to translate, removes those no longer used
//   npm run i18n -- de      same, and creates src/locales/de.json if it does not exist yet
//
// A locale file maps each English text to its translation; an empty translation shows the English text.
// "@language" is the name of the language as Settings shows it. {0}, {1}... stand for values and must be kept.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");

const keys = new Set();

// TypeScript: the first argument of every t("...").
for (const file of readdirSync(new URL("src/", root)).filter((name) => name.endsWith(".ts"))) {
  for (const [, literal] of read(`src/${file}`).matchAll(/\bt\(\s*("(?:[^"\\]|\\.)*")/g)) keys.add(JSON.parse(literal));
}

// Rust: the messages the backend sends to the interface, which translates them when it shows them (tr in
// src/i18n.ts). They are found by their look: a text of several words, outside the tests and the test server.
// Their values ({error}, {}) become {0}, {1}... in the order they are written.
for (const file of readdirSync(new URL("src-tauri/src/", root)).filter((name) => name.endsWith(".rs"))) {
  // mcp.rs speaks to AI assistants, in English like the protocol.
  if (["testserver.rs", "e2e.rs", "main.rs", "history.rs", "mcp.rs"].includes(file)) continue;
  const code = read(`src-tauri/src/${file}`).split("#[cfg(test)]\nmod tests")[0];
  for (const line of code.split("\n")) {
    if (line.trimStart().startsWith("//")) continue;
    for (const [literal, text] of line.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
      const before = line.slice(0, line.indexOf(literal));
      if (!/^[A-Za-z].* /.test(text) || /[ :]$|-----|\//.test(text) || /expect\($|starts_with\($|contains\($|strip_prefix\($/.test(before)) continue;
      let value = 0;
      keys.add(JSON.parse(`"${text}"`).replace(/\{[^{}]*\}/g, () => `{${value++}}`));
    }
  }
}

// index.html: the texts between the tags and three attributes, looked up the same way by src/i18n.ts.
const html = read("index.html")
  .replace(/<!--[\s\S]*?-->/g, "")
  .replace(/<(script|style)[\s\S]*?<\/\1>/g, "");
const entities = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&nbsp;": " " };
const plain = (text) =>
  text
    .replace(/&(amp|lt|gt|quot|nbsp);/g, (entity) => entities[entity])
    .replace(/\s+/g, " ")
    .trim();
const body = html.slice(html.indexOf("<body"));
for (const text of body.split(/<[^>]*>/)) if (/\p{L}/u.test(text)) keys.add(plain(text));
for (const [, , value] of body.matchAll(/\s(title|placeholder|aria-label)="([^"]*)"/g)) if (/\p{L}/u.test(value)) keys.add(plain(value));

const asked = process.argv[2];
if (asked && !/^[a-z]{2,3}(-[A-Z]{2})?$/.test(asked)) {
  console.error(`"${asked}" is not a language code (fr, de, pt-BR...)`);
  process.exit(1);
}
const codes = readdirSync(new URL("src/locales/", root))
  .filter((name) => name.endsWith(".json"))
  .map((name) => name.slice(0, -5));
if (asked && !codes.includes(asked)) codes.push(asked);

let missing = 0;
for (const code of codes) {
  const path = new URL(`src/locales/${code}.json`, root);
  const known = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  // The order of the file follows the sorted texts, so that a diff only shows what changed.
  const next = { "@language": known["@language"] || code };
  for (const key of [...keys].sort()) next[key] = known[key] ?? "";
  const dropped = Object.keys(known).filter((key) => key !== "@language" && !keys.has(key));
  const todo = Object.keys(next).filter((key) => next[key] === "");
  writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`);
  console.log(`${code}: ${keys.size} texts, ${todo.length} to translate, ${dropped.length} removed (no longer used)`);
  for (const key of todo) console.log(`  to translate: ${JSON.stringify(key)}`);
  for (const key of dropped) console.log(`  removed: ${JSON.stringify(key)}`);
  // A translation that lost a value would show a text with a hole in it.
  for (const [key, text] of Object.entries(next)) {
    for (const [value] of key.matchAll(/\{\d+\}/g)) {
      if (text !== "" && !text.includes(value)) {
        console.log(`  ${value} missing in the translation of ${JSON.stringify(key)}`);
        missing++;
      }
    }
  }
  missing += todo.length;
}
process.exit(missing > 0 ? 1 : 0);
