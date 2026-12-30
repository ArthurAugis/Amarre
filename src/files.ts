// File pane (local disk or SFTP) and transfers between two panes.
// The transfer rules live on the Rust side (`transfer.rs`): here, only the display.

import { Channel } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";

import { invoke } from "./backend";
import { contextMenu, customSelect, el, flyout, icon, iconButton, type MenuItem } from "./dom";
import { t, tr } from "./i18n";
import { keepAlive, PHONE } from "./touch";

/** `phone`: what the user picked in the file picker of Android, only a source or a destination of transfers. */
type FsRef = { kind: "local" } | { kind: "phone" } | { kind: "remote"; id: number };

interface Entry {
  name: string;
  kind: "file" | "dir" | "symlink";
  size: number;
  modified: number | null;
  mode: number | null;
}

interface Note {
  path: string;
  detail: string;
}

interface Failure {
  source: string;
  destination: string;
  error: string;
}

interface Report {
  copied: number;
  kept: number;
  links: Note[];
  ignored: Note[];
  failed: Failure[];
  cancelled: boolean;
}

interface Progress {
  copied: number;
  done: number;
  total: number;
  bytes: number;
  current: string;
  currentBytes: number;
  currentSize: number;
}

export interface FilesOptions {
  /** Null: local disk. */
  host: { id: string; name: string } | null;
  askTrust(fingerprint: string, address: string): Promise<boolean>;
  /** Questions of the server at login, passed as received; `null` when the user gave up. */
  askQuestions(asked: unknown): Promise<string[] | null>;
  describe(error: unknown): string;
  /** `why`: the reason of a "closed". `again`: the connection was working and may come back, another try is worth it. */
  onState(state: "connecting" | "connected" | "closed", why?: string, again?: boolean): void;
  /** Folder to open instead of the home folder: where the pane was before moving to this window. */
  path?: string;
}

export interface FilesView {
  /** Connects again after the connection was lost, in the folder shown. */
  reconnect(): void;
  dispose(): void;
  /** Folder currently shown. */
  path(): string;
}

/** The picker of Android: a `folder`, one `file`, any number of `files`, or a `new` file called `name`. Empty when the user gives up. */
export const phonePick = (what: "folder" | "file" | "files" | "new", name = "") => invoke<{ path: string; name: string }[]>("phone_pick", { what, name });

/** What a pane exposes to the others to serve as a destination. */
interface View {
  root: HTMLElement;
  label: string;
  fs: FsRef | null;
  path: string;
  join(name: string): string;
  refresh(): Promise<void>;
  syncTargets(): void;
  /** Copies here files and folders dropped from Windows. */
  receive(paths: string[]): void;
}

const views = new Set<View>();

/** What "Copy" or "Cut" picked, for "Paste" in any file pane of this window. `host`: null for the local disk. */
let clipboard: { fs: FsRef; host: string | null; paths: string[]; cut: boolean } | null = null;
let nextJob = 1;
/** Transfers under way, in all the panes. */
let transfers = 0;
/** Selection being dragged to another pane. */
let dragged: { from: View; send(to: View): void; out(): void; gone?: boolean } | null = null;

const syncAllTargets = () => views.forEach((view) => view.syncTargets());

/** `drwxr-xr-x`, as `ls -l` writes permission bits. */
function symbolic(mode: number, kind: Entry["kind"]): string {
  const type = kind === "dir" ? "d" : kind === "symlink" ? "l" : "-";
  return type + [6, 3, 0].map((shift) => ["r", "w", "x"].map((letter, bit) => ((mode >> shift) & (4 >> bit) ? letter : "-")).join("")).join("");
}

function size(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let rank = 0;
  let value = bytes;
  while (value >= 1024 && rank < units.length - 1) {
    value /= 1024;
    rank++;
  }
  return `${rank === 0 ? value : value.toFixed(1)} ${units[rank]}`;
}

const date = (seconds: number | null) =>
  seconds === null ? "" : new Date(seconds * 1000).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" });

type SortKey = "name" | "size" | "modified" | "mode";
const COLUMNS: [string, SortKey][] = [
  [t("Name"), "name"],
  [t("Size"), "size"],
  [t("Modified"), "modified"],
  [t("Permissions"), "mode"],
];

/** The disk of this computer has drive letters and backslashes, or a single root and slashes. */
const WINDOWS = navigator.userAgent.includes("Windows");
const LOCAL_SEPARATOR = WINDOWS ? "\\" : "/";

/** `name`, or "name copy", "name copy 2"... when it is in `taken`; the name given joins `taken`. */
function freeName(name: string, taken: Set<string>): string {
  const dot = name.lastIndexOf(".");
  const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  let free = name;
  for (let rank = 1; taken.has(free); rank++) free = `${stem} copy${rank > 1 ? ` ${rank}` : ""}${extension}`;
  taken.add(free);
  return free;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export function mountFiles(body: HTMLElement, options: FilesOptions): FilesView {
  const local = options.host === null;
  const separator = local ? LOCAL_SEPARATOR : "/";
  /** Whether the files shown have POSIX permissions: on a server, and on this computer outside Windows. */
  const posix = !local || !WINDOWS;
  let entries: Entry[] = [];
  let anchor = 0;
  let retry: { to: View; source: FsRef; pairs: [string, string][] } | null = null;
  let job: number | null = null;
  const selected = new Set<string>();
  /** Folder sizes computed on request, by name, for the folder shown. */
  const sizes = new Map<string, number>();
  let sort: { key: SortKey; down: boolean } = { key: "name", down: false };
  const heads = COLUMNS.map(([label, key]) =>
    el(
      "th",
      {},
      el("button", {
        type: "button",
        textContent: label,
        onclick: () => {
          sort = { key, down: sort.key === key && !sort.down };
          order();
          renderRows();
        },
      }),
    ),
  );

  /** Folders first, then by the chosen column; the name settles ties. */
  function order(): void {
    const value = (entry: Entry) =>
      sort.key === "size" ? (sizes.get(entry.name) ?? (entry.kind === "file" ? entry.size : -1)) : sort.key === "modified" ? (entry.modified ?? 0) : (entry.mode ?? 0);
    entries.sort(
      (a, b) =>
        Number(b.kind === "dir") - Number(a.kind === "dir") || (sort.down ? -1 : 1) * ((sort.key === "name" ? 0 : value(a) - value(b)) || a.name.localeCompare(b.name)),
    );
    anchor = 0;
    heads.forEach((head, index) => (head.ariaSort = COLUMNS[index][1] !== sort.key ? "none" : sort.down ? "descending" : "ascending"));
  }

  const pathInput = el("input", { className: "files-path", ariaLabel: t("Path"), spellcheck: false });
  const message = el("p", { className: "files-message", role: "status" });
  const rows = el("tbody");
  const list = el(
    "div",
    { className: "files-list" },
    el(
      "table",
      {},
      el("thead", {}, el("tr", {}, ...heads)),
      rows,
    ),
  );
  const target = el("select", { ariaLabel: t("Destination pane") });
  const onConflict = el(
    "select",
    { ariaLabel: t("If the file already exists") },
    el("option", { value: "overwrite", textContent: t("Existing: overwrite") }),
    el("option", { value: "skip", textContent: t("Existing: keep") }),
    el("option", { value: "newer", textContent: t("Existing: overwrite if older") }),
  );
  const symlinks = el(
    "select",
    { ariaLabel: t("Symbolic links") },
    el("option", { value: "recreate", textContent: t("Links: recreate") }),
    el("option", { value: "follow", textContent: t("Links: copy contents") }),
    el("option", { value: "skip", textContent: t("Links: skip") }),
  );
  const sendButton = el("button", { type: "button", className: "primary", textContent: t("Transfer"), onclick: () => send() });
  const cancelButton = el("button", { type: "button", textContent: t("Cancel"), hidden: true, onclick: () => invoke("transfer_cancel", { job }) });
  const progress = el("span", { className: "files-progress", role: "status" });
  const report = el("div", { className: "files-report", hidden: true });

  const button = (textContent: string, run: (self: HTMLElement) => void) => {
    const self = el("button", { type: "button", textContent });
    self.onclick = () => run(self);
    return self;
  };
  // A phone shows one pane: its files come and go by the picker of Android instead of a second pane.
  const phoneButtons = PHONE && !local ? [button(t("Send files"), () => sendPicked(false)), button(t("Send a folder"), () => sendPicked(true)), button(t("Save to the phone"), savePicked)] : [];
  const removeButton = button(t("Delete"), () => remove());
  const remoteOnly = [button(t("Permissions"), chmod)];
  for (const node of remoteOnly) node.hidden = !posix;

  const root = el(
    "div",
    { className: "files" },
    el(
      "div",
      { className: "files-bar" },
      iconButton(t("Parent folder"), "up", () => load(parentOf(view.path))),
      pathInput,
      iconButton(t("Refresh"), "refresh", () => load(view.path)),
      button(t("New file"), makeFile),
      button(t("New folder"), makeDir),
      button(t("Rename"), rename),
      ...remoteOnly,
      removeButton,
    ),
    message,
    list,
    el("div", { className: "files-transfer" }, ...(phoneButtons.length > 0 ? [] : [target]), onConflict, symlinks, ...(phoneButtons.length > 0 ? phoneButtons : [sendButton]), cancelButton, progress),
    report,
  );
  body.replaceChildren(root);

  const view: View = {
    root,
    label: options.host?.name ?? t("Local files"),
    fs: null,
    path: "",
    join: (name) => (view.path === "" || view.path.endsWith(separator) ? view.path + name : view.path + separator + name),
    refresh: () => load(view.path),
    syncTargets,
    receive: (paths) => send(view, paths.map((from) => [from, view.join(from.replace(/[\\/]+$/, "").split(/[\\/]/).pop()!)]), { kind: "local" }),
  };
  views.add(view);

  function parentOf(path: string): string {
    const trimmed = path.endsWith(separator) ? path.slice(0, -1) : path;
    const cut = trimmed.lastIndexOf(separator);
    // Above a drive: the list of the drives.
    if (local && WINDOWS) return cut < 0 ? "" : trimmed.slice(0, cut) + (cut === 2 ? separator : "");
    return cut <= 0 ? "/" : trimmed.slice(0, cut);
  }

  /** The other file panes of the same tab. */
  function others(): View[] {
    const tab = root.closest(".tab-root");
    return [...views].filter((other) => other !== view && other.fs !== null && other.root.closest(".tab-root") === tab);
  }

  function syncTargets(): void {
    const choices = others();
    const kept = target.selectedIndex;
    target.replaceChildren(...choices.map((other) => el("option", { textContent: t("To {0}: {1}", other.label, other.path || t("drives")) })));
    if (choices.length === 0) target.append(el("option", { textContent: t("No other file pane") }));
    target.selectedIndex = Math.min(Math.max(kept, 0), Math.max(choices.length - 1, 0));
    sendButton.disabled = choices.length === 0 || job !== null;
    for (const each of phoneButtons) each.disabled = job !== null;
  }

  function renderRows(): void {
    // First row "..": the parent folder, never part of the selection.
    const up = el("tr", {}, el("td", { className: "files-name" }, icon("folder"), ".."), el("td"), el("td"), el("td"));
    up.dataset.kind = "dir";
    up.dataset.name = "..";
    up.addEventListener(PHONE ? "click" : "dblclick", () => load(parentOf(view.path)));
    rows.replaceChildren(
      ...(parentOf(view.path) === view.path ? [] : [up]),
      ...entries.map((entry, index) => {
        const row = el(
          "tr",
          { ariaSelected: String(selected.has(entry.name)) },
          el("td", { className: "files-name" }, icon(entry.kind === "dir" ? "folder" : entry.kind === "symlink" ? "link" : "file"), entry.name),
          el("td", { textContent: entry.kind === "file" ? size(entry.size) : sizes.has(entry.name) ? size(sizes.get(entry.name)!) : entry.kind === "dir" ? t("folder") : t("link") }),
          el("td", { textContent: date(entry.modified) }),
          el("td", { className: "files-mode" }, ...(entry.mode === null ? [] : [el("span", { textContent: symbolic(entry.mode, entry.kind) }), ` ${entry.mode.toString(8).padStart(3, "0")}`])),
        );
        row.dataset.kind = entry.kind;
        row.dataset.name = entry.name;
        row.addEventListener("pointerdown", (event) => {
          if (event.button !== 0 || PHONE) return;
          if (event.shiftKey) {
            const [from, to] = [Math.min(anchor, index), Math.max(anchor, index)];
            selected.clear();
            for (const between of entries.slice(from, to + 1)) selected.add(between.name);
          } else if (event.ctrlKey) {
            if (!selected.delete(entry.name)) selected.add(entry.name);
            anchor = index;
          } else {
            // A click on a row already selected keeps the selection: it may be about to be dragged.
            if (!selected.has(entry.name)) {
              selected.clear();
              selected.add(entry.name);
            }
            anchor = index;
            dragged = { from: view, send: (to) => send(to), out: dragOut };
          }
          showSelection();
        });
        // A link opens like a folder; if it leads to a file, the server will say so.
        if (!PHONE) row.addEventListener("dblclick", () => (entry.kind === "file" ? edit(entry.name) : load(view.join(entry.name))));
        // A tap opens a folder or picks a file. Once something is picked (a long press picks a folder), taps pick more.
        else
          row.addEventListener("click", () => {
            if (entry.kind !== "file" && selected.size === 0) return load(view.join(entry.name));
            if (!selected.delete(entry.name)) selected.add(entry.name);
            showSelection();
          });
        return row;
      }),
    );
  }

  function showSelection(): void {
    removeButton.textContent = t("Delete");
    for (const row of rows.children) row.ariaSelected = String(selected.has((row as HTMLElement).dataset.name!));
  }

  async function load(path: string): Promise<void> {
    if (view.fs === null) return;
    try {
      const listed = await invoke<Entry[]>("fs_list", { fs: view.fs, dir: path });
      entries = listed;
      sizes.clear();
      order();
      view.path = path;
      selected.clear();
      message.textContent = entries.length === 0 ? t("Empty folder") : "";
    } catch (error) {
      message.textContent = String(error);
    }
    pathInput.value = view.path;
    removeButton.textContent = t("Delete");
    renderRows();
    syncAllTargets();
  }

  /**
   * Asks for a value in a small panel: beside the context menu `anchor` is a line of, or under the button `anchor`.
   * Null when the user gives up. `initial` null: no field, a plain confirmation.
   */
  function ask(anchor: HTMLElement, label: string, initial: string | null, confirm = t("OK")): Promise<string | null> {
    return new Promise((resolve) => {
      const input = el("input", { spellcheck: false, value: initial ?? "", hidden: initial === null });
      const ok = el("button", { type: "submit", className: confirm === t("OK") ? "primary" : "danger", textContent: confirm });
      const cancel = el("button", { type: "button", textContent: t("Cancel") });
      const form = el("form", { className: "files-ask" }, el("label", {}, el("span", { textContent: label }), input), el("div", { className: "row" }, ok, cancel));
      const close = flyout(anchor, form, () => resolve(null));
      form.onsubmit = (event) => {
        event.preventDefault();
        resolve(initial === null ? "" : input.value.trim() || null);
        close();
      };
      cancel.onclick = close;
      if (initial === null) return ok.focus();
      input.focus();
      input.select();
    });
  }

  async function act(action: () => Promise<unknown>): Promise<void> {
    try {
      await action();
      await load(view.path);
    } catch (error) {
      message.textContent = String(error);
    }
  }

  async function makeDir(anchor: HTMLElement): Promise<void> {
    const name = await ask(anchor, t("Folder name"), "");
    if (name) await act(() => invoke("fs_mkdir", { fs: view.fs, path: view.join(name) }));
  }

  async function makeFile(anchor: HTMLElement): Promise<void> {
    const name = await ask(anchor, t("File name"), "");
    if (name) await act(() => invoke("fs_mkfile", { fs: view.fs, path: view.join(name) }));
  }

  // Right click: the row under the pointer becomes the selection unless it already belongs to it.
  list.addEventListener("contextmenu", (event) => {
    const name = (event.target as HTMLElement).closest("tr")?.dataset.name;
    const entry = entries.find((each) => each.name === name);
    if (entry && !selected.has(entry.name)) {
      selected.clear();
      selected.add(entry.name);
      anchor = entries.indexOf(entry);
    }
    if (!entry) selected.clear();
    showSelection();
    const count = selected.size;
    const items: MenuItem[] = [];
    if (entry && entry.kind !== "file" && count === 1) items.push([t("Open"), () => load(view.join(entry.name))]);
    if (entry?.kind === "file" && count === 1) items.push([t("Edit"), () => edit(entry.name)]);
    if (count === 1) items.push([t("Rename"), rename, { stays: true }]);
    if (count > 0) {
      const pick = (cut: boolean) => () => (clipboard = { fs: view.fs!, host: options.host?.id ?? null, paths: [...selected].map((each) => view.join(each)), cut });
      items.push([t("Copy"), pick(false)], [t("Cut"), pick(true)]);
    }
    if (clipboard) items.push([t("Paste"), paste]);
    if (entry?.kind === "dir" && count === 1) items.push([t("Calculate size"), () => measure(entry.name)]);
    if (count > 0) {
      if (posix) items.push([t("Permissions"), chmod, { stays: true }]);
      items.push([
        count === 1 ? t("Delete") : t("Delete {0} items", count),
        async (item) => {
          const question = count === 1 ? t("Delete {0}?", [...selected][0]) : t("Delete {0} items?", count);
          if ((await ask(item, question, null, t("Delete"))) !== null) await removeNow();
        },
        { stays: true, danger: true },
      ]);
    }
    items.push([t("New file"), makeFile, { stays: true }], [t("New folder"), makeDir, { stays: true }], [t("Refresh"), () => load(view.path)]);
    contextMenu(event, items);
  });

  /**
   * The selection was dragged out of the window: hands it to Windows, for File Explorer or any other drop target.
   * Local files go as they are. Remote ones are downloaded to a temporary folder first, then follow the pointer
   * if the button is still held.
   */
  // Limitation: nothing follows the pointer while a remote selection downloads; a drop made before the end is lost.
  // A data object rendered on drop (IDataObject with file contents) would remove that wait.
  async function dragOut(): Promise<void> {
    const names = [...selected];
    // Limitation: Windows only (see drag_out in lib.rs); elsewhere nothing is downloaded for a drop that cannot happen.
    if (!WINDOWS || names.length === 0 || view.fs === null || job !== null) return;
    let paths = names.map((name) => view.join(name));
    try {
      if (!local) {
        const folder = await invoke<string>("drag_folder");
        const there: View = { ...view, root: el("div"), label: t("the drop"), fs: { kind: "local" }, path: folder, join: (name) => `${folder}${LOCAL_SEPARATOR}${name}` };
        message.textContent = t("Downloading for the drop: keep the button down");
        await send(
          there,
          names.map((name) => [view.join(name), there.join(name)]),
        );
        paths = names.map((name) => there.join(name));
      }
      const held = dragged !== null;
      const taken = held && (await invoke<boolean>("drag_out", { paths }));
      message.textContent = taken ? "" : local ? t("Nothing dropped: the button was released") : t("Nothing dropped: the button was released before the download ended. Hold it until the files follow the pointer, or use Transfer.");
    } catch (error) {
      message.textContent = String(error);
    }
    // Windows had the mouse during the drag: the release never reached this page.
    dragged = null;
    document.body.classList.remove("dragging-files");
  }

  /**
   * Puts here what "Copy" or "Cut" picked. On the machine the files are on, a cut is a rename and a copy never
   * leaves it for this disk; from another machine, only a copy is possible, as a transfer.
   */
  // Limitation: SFTP has no copy command, so the bytes of a remote copy still travel through this app. Run `cp` in a terminal for huge trees.
  async function paste(): Promise<void> {
    const clip = clipboard;
    if (!clip || view.fs === null) return;
    const here = (options.host?.id ?? null) === clip.host;
    const base = (path: string) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop()!;
    if (clip.cut) {
      if (!here) return void (message.textContent = t("Cut and paste stays on one machine: use Copy, or Transfer"));
      clipboard = null;
      return act(async () => {
        for (const from of clip.paths) if (view.join(base(from)) !== from) await invoke("fs_rename", { fs: view.fs, from, to: view.join(base(from)) });
      });
    }
    const taken = new Set(entries.map((entry) => entry.name));
    const pairs = clip.paths.map((from): [string, string] => {
      let name = base(from);
      // Pasted where it already is: a copy beside the original, never over it.
      if (here && view.join(name) === from) name = freeName(name, taken);
      return [from, view.join(name)];
    });
    if (here && pairs.some(([from, to]) => to.startsWith(from + separator))) return void (message.textContent = t("A folder cannot be copied into itself"));
    // On the same machine, through this pane's own connection: the pane the copy came from may be closed by now.
    await send(view, pairs, here ? view.fs : clip.fs);
  }

  /**
   * Opens a text file in the built-in editor: a dialog over the window, saved back where the file is.
   * Ctrl+S saves. A file changed on disk since it was opened, or unsaved text, each ask for a second click.
   */
  async function edit(name: string): Promise<void> {
    const fs = view.fs;
    const path = view.join(name);
    let opened: { content: string; modified: number | null };
    try {
      opened = await invoke("fs_read_text", { fs, path });
    } catch (error) {
      return void (message.textContent = `${name}: ${String(error)}`);
    }
    // A textarea only knows "\n": Windows line endings are put back on save.
    // Limitation: a file mixing both kinds of line endings comes out with one kind.
    const windowsLines = opened.content.includes("\r\n");
    let { modified } = opened;
    let overwrite = false;
    let discard = false;
    const area = el("textarea", { className: "editor-text", spellcheck: false, ariaLabel: t("Content of {0}", name), value: opened.content });
    let saved = area.value;
    const note = el("p", { className: "editor-note", role: "status" });
    const save = async () => {
      note.textContent = t("Saving");
      try {
        const content = windowsLines ? area.value.replace(/\n/g, "\r\n") : area.value;
        const typed = area.value;
        const result = await invoke<{ conflict: boolean; modified: number | null }>("fs_write_text", { fs, path, content, modified, force: overwrite });
        overwrite = result.conflict;
        if (result.conflict) return void (note.textContent = t("This file changed on disk since it was opened. Save again to overwrite it."));
        modified = result.modified;
        saved = typed;
        note.textContent = t("Saved");
        if (view.fs === fs && view.join(name) === path) load(view.path);
      } catch (error) {
        note.textContent = String(error);
      }
    };
    const close = () => {
      if (area.value !== saved && !discard) {
        discard = true;
        return void (note.textContent = t("Unsaved changes. Close again to discard them."));
      }
      dialog.remove();
    };
    area.addEventListener("input", () => {
      discard = false;
      note.textContent = "";
    });
    area.addEventListener("keydown", (event) => {
      if (event.ctrlKey && !event.shiftKey && event.key.toLowerCase() === "s") {
        event.preventDefault();
        save();
      } else if (event.key === "Tab" && !event.ctrlKey && !event.altKey && !event.shiftKey) {
        // A tab character, as in a code editor. Escape then Tab leaves the field with the keyboard.
        event.preventDefault();
        area.setRangeText("\t", area.selectionStart, area.selectionEnd, "end");
        area.dispatchEvent(new Event("input"));
      }
    });
    const dialog = el(
      "dialog",
      { className: "editor" },
      el("h2", { textContent: `${view.label}: ${path}` }),
      area,
      el("div", { className: "row" }, note, el("button", { type: "button", className: "primary", textContent: t("Save"), title: "Ctrl+S", onclick: save }), el("button", { type: "button", textContent: t("Close"), onclick: close })),
    );
    // Escape goes through the same question about unsaved text.
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      close();
    });
    document.body.append(dialog);
    dialog.showModal();
    area.setSelectionRange(0, 0);
    area.focus();
  }

  /** Adds up a folder: the total replaces "folder" in its row until the list is loaded again. */
  async function measure(name: string): Promise<void> {
    const from = view.path;
    message.textContent = t("Calculating the size of {0}", name);
    try {
      const [bytes, files] = await invoke<[number, number]>("fs_size", { fs: view.fs, path: view.join(name) });
      if (view.path !== from) return;
      sizes.set(name, bytes);
      message.textContent = `${name}: ${plural(files, t("file"), t("files"))}, ${size(bytes)}`;
      order();
      renderRows();
    } catch (error) {
      message.textContent = String(error);
    }
  }

  async function rename(anchor: HTMLElement): Promise<void> {
    if (selected.size !== 1) return void (message.textContent = t("Select a single item to rename"));
    const [from] = selected;
    const name = await ask(anchor, t("New name"), from);
    if (name && name !== from) await act(() => invoke("fs_rename", { fs: view.fs, from: view.join(from), to: view.join(name) }));
  }

  async function chmod(anchor: HTMLElement): Promise<void> {
    if (selected.size === 0) return void (message.textContent = t("Select at least one item"));
    const current = entries.find((entry) => selected.has(entry.name))?.mode ?? 0o644;
    const typed = await ask(anchor, t("Octal permissions (e.g. 644, 755)"), current.toString(8));
    if (typed === null) return;
    if (!/^[0-7]{3,4}$/.test(typed)) return void (message.textContent = t("Invalid permissions: 3 or 4 digits from 0 to 7"));
    const names = [...selected];
    await act(async () => {
      for (const name of names) await invoke("fs_chmod", { fs: view.fs, path: view.join(name), mode: parseInt(typed, 8) });
    });
  }

  async function removeNow(): Promise<void> {
    const names = [...selected];
    try {
      // Counted first, so that the progress reads "done of total". A folder that cannot be read counts for one.
      message.textContent = t("Counting the files to delete");
      const counts = await Promise.all(
        names.map(async (name) =>
          entries.find((entry) => entry.name === name)?.kind === "dir"
            ? (await invoke<[number, number]>("fs_size", { fs: view.fs, path: view.join(name) }).catch((): [number, number] => [0, 1]))[1]
            : 1,
        ),
      );
      const total = counts.reduce((sum, count) => sum + count, 0);
      let done = 0;
      const show = (count: number) => (message.textContent = t("Deleting: {0} of {1} files", Math.min(count, total), total));
      show(0);
      for (const [index, name] of names.entries()) {
        // Inside a folder on a server, file by file; the bin of this computer takes a folder at once.
        const onProgress = new Channel<number>();
        onProgress.onmessage = (removed) => show(done + Math.min(removed, counts[index]));
        await invoke("fs_delete", { fs: view.fs, path: view.join(name), onProgress });
        done += counts[index];
        show(done);
      }
      await load(view.path);
      message.textContent = t("{0} of {1} files deleted", done, total);
    } catch (error) {
      message.textContent = String(error);
    }
  }

  // The Delete button of the bar takes two clicks: the first asks for confirmation.
  async function remove(): Promise<void> {
    if (selected.size === 0) return void (message.textContent = t("Select at least one item"));
    if (removeButton.textContent === t("Delete")) {
      removeButton.textContent = t("Confirm ({0})", selected.size);
      return;
    }
    await removeNow();
  }

  /** Files, or a folder, picked on the phone: copied to the folder shown. */
  async function sendPicked(folder: boolean): Promise<void> {
    try {
      const picked = await phonePick(folder ? "folder" : "files");
      // Two files picked in different folders may have the same name: one must not replace the other.
      const taken = new Set<string>();
      if (picked.length > 0) await send(view, picked.map(({ path, name }) => [path, view.join(freeName(name, taken))]), { kind: "phone" });
    } catch (error) {
      message.textContent = String(error);
    }
  }

  /** The selection, copied to a folder picked on the phone. */
  async function savePicked(): Promise<void> {
    if (selected.size === 0) return void (message.textContent = t("Select what to transfer"));
    const names = [...selected];
    const from = view.path;
    try {
      const [folder] = await phonePick("folder");
      if (!folder || view.path !== from) return;
      const there: View = { ...view, root: el("div"), label: folder.name, fs: { kind: "phone" }, path: folder.path, join: (name) => `${folder.path}/${name}` };
      await send(
        there,
        names.map((name) => [view.join(name), there.join(name)]),
      );
    } catch (error) {
      message.textContent = String(error);
    }
  }

  function showReport(result: Report, to: View, source: FsRef): void {
    const failures = result.failed.length;
    const parts = [
      plural(result.copied, t("file copied"), t("files copied")),
      ...(result.kept ? [plural(result.kept, t("kept"), t("kept"))] : []),
      ...(result.links.length ? [plural(result.links.length, t("link recreated"), t("links recreated"))] : []),
      ...(result.ignored.length ? [plural(result.ignored.length, t("link skipped"), t("links skipped"))] : []),
      ...(failures ? [plural(failures, t("failure"), t("failures"))] : []),
    ];
    const line = (className: string, path: string, detail: string) =>
      el("li", { className }, el("strong", { textContent: path }), ` ${detail}`);
    retry = failures ? { to, source, pairs: result.failed.map((failure) => [failure.source, failure.destination]) } : null;
    report.replaceChildren(
      el("p", { textContent: `${result.cancelled ? t("Cancelled") : t("Done")}: ${parts.join(", ")}.` }),
      el(
        "ul",
        {},
        ...result.failed.map((failure) => line("failed", failure.source.replace(/^content:.*\//, ""), tr(failure.error))),
        ...result.ignored.map((note) => line("ignored", note.path, tr(note.detail))),
        ...result.links.map((note) => line("linked", note.path, tr(note.detail))),
      ),
      el(
        "div",
        { className: "row" },
        ...(retry ? [el("button", { type: "button", textContent: t("Retry failures"), onclick: () => send(retry!.to, retry!.pairs, retry!.source) })] : []),
        el("button", { type: "button", textContent: t("Close report"), onclick: () => (report.hidden = true) }),
      ),
    );
    report.hidden = false;
  }

  /** Sends the selection (or `pairs`, to replay failures; `source` for files dropped from Windows) to `to`, by default the pane chosen in the list. */
  async function send(to: View | undefined = others()[target.selectedIndex], pairs?: [string, string][], source: FsRef | null = view.fs): Promise<void> {
    if (job !== null || source === null || !to?.fs) return;
    pairs ??= [...selected].map((name) => [view.join(name), to.join(name)]);
    if (pairs.length === 0) return void (message.textContent = t("Select what to transfer"));
    if (to.path === "" && to.fs.kind === "local") return void (message.textContent = t("Pick a destination folder, not the drive list"));

    job = nextJob++;
    keepAlive("transfers", ++transfers);
    cancelButton.hidden = false;
    report.hidden = true;
    message.textContent = "";
    progress.textContent = t("Preparing");
    syncTargets();
    const onProgress = new Channel<Progress>();
    onProgress.onmessage = (step) => {
      const share = step.currentSize > 0 ? ` ${Math.round((100 * step.currentBytes) / step.currentSize)} %` : "";
      const name = step.current.split(/[\\/]/).pop();
      progress.textContent = `${t("{0} of {1} files", step.done, Math.max(step.done, step.total))}, ${size(step.bytes)}${name ? `: ${name}${share}` : ""}`;
    };
    try {
      const options = { onConflict: onConflict.value, symlinks: symlinks.value };
      const result = await invoke<Report>("transfer_start", { job, source, destination: to.fs, pairs, options, onProgress });
      showReport(result, to, source);
    } catch (error) {
      message.textContent = String(error);
    }
    keepAlive("transfers", --transfers);
    job = null;
    cancelButton.hidden = true;
    progress.textContent = "";
    if (views.has(to)) await to.refresh();
    syncTargets();
  }

  pathInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") load(pathInput.value.trim());
  });

  async function connect(trustFingerprint: string | null = null, answers: string[] = []): Promise<void> {
    const known = view.fs;
    options.onState("connecting");
    message.textContent = "";
    try {
      if (options.host === null) {
        view.fs = { kind: "local" };
        view.path = await invoke<string>("fs_home", { fs: view.fs });
      } else {
        const onLost = new Channel<null>();
        const opened = await invoke<{ id: number; home: string }>("sftp_open", { hostId: options.host.id, trustFingerprint, answers, onLost });
        if (!views.has(view)) return void invoke("sftp_close", { id: opened.id }); // pane closed in the meantime
        onLost.onmessage = () => {
          if (!views.has(view)) return;
          invoke("sftp_close", { id: opened.id });
          options.onState("closed", t("Connection lost"), true);
        };
        // The same object, for all that holds it: an open editor, the clipboard, failures to retry.
        if (known?.kind === "remote") known.id = opened.id;
        else {
          view.fs = { kind: "remote", id: opened.id };
          view.path = opened.home;
        }
      }
      options.onState("connected");
      await load(known ? view.path : options.path || view.path);
    } catch (caught) {
      const error = caught as { kind?: string; fingerprint?: string; address?: string };
      if (error.kind === "unknownHost" && views.has(view) && (await options.askTrust(error.fingerprint!, error.address!))) {
        return connect(error.fingerprint, answers);
      }
      if (error.kind === "interactive" && views.has(view)) {
        const more = await options.askQuestions(caught);
        if (more !== null) return connect(null, [...answers, ...more]);
      }
      // Only a failure of the network is worth another try, and only where the connection has worked.
      options.onState("closed", options.describe(caught), known !== null && (typeof caught === "string" || error.kind === "other"));
      if (local) message.replaceChildren(`${options.describe(caught)} `, button(t("Retry"), () => connect()));
    }
  }
  connect();

  body.querySelectorAll("select").forEach(customSelect);
  return {
    path: () => view.path,
    reconnect: () => void connect(),
    dispose() {
      views.delete(view);
      if (view.fs?.kind === "remote") invoke("sftp_close", { id: view.fs.id });
      syncAllTargets();
    },
  };
}

// Dragging a selection from one file pane to another starts the transfer.
// Pointer events rather than HTML drag and drop: Tauri keeps the latter for files coming from Windows.
window.addEventListener("pointermove", (event) => {
  if (!dragged || event.buttons !== 1) return;
  document.body.classList.add("dragging-files");
  // Past the edge of the window: the selection is on its way to another application.
  const outside = event.clientX < 0 || event.clientY < 0 || event.clientX >= window.innerWidth || event.clientY >= window.innerHeight;
  if (outside && !dragged.gone) {
    dragged.gone = true;
    dragged.out();
  }
});
window.addEventListener("pointerup", (event) => {
  const moving = document.body.classList.contains("dragging-files");
  document.body.classList.remove("dragging-files");
  const drop = dragged;
  dragged = null;
  if (!drop || !moving) return;
  const under = document.elementFromPoint(event.clientX, event.clientY)?.closest(".files");
  const to = [...views].find((view) => view.root === under);
  if (to && to !== drop.from) drop.send(to);
});

// Files and folders dropped from Windows land in the file pane under the pointer.
getCurrentWebview().onDragDropEvent(({ payload }) => {
  if (payload.type !== "drop") return;
  const under = document.elementFromPoint(payload.position.x / devicePixelRatio, payload.position.y / devicePixelRatio)?.closest(".files");
  [...views].find((view) => view.root === under)?.receive(payload.paths);
});
