import { Channel } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open, save } from "@tauri-apps/plugin-dialog";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Terminal } from "@xterm/xterm";

import { invoke } from "./backend";
import { byId, contextMenu, customSelect, customSuggest, customTips, el, hideBrowser, icon, iconButton, type MenuItem } from "./dom";
import { type FilesView, mountFiles, phonePick } from "./files";
import { t, tr } from "./i18n";
import { autoReconnect, customThemes, importThemes, matchColours, mountSettings, onTheme, terminalOptions } from "./settings";
import { keepAlive, mountBackButton, mountKeyBar, PHONE, touchTerminal, withModifiers } from "./touch";
import { importTunnels, type Login, mountTunnels, savedTunnels, type Tunnel } from "./tunnels";

type HostAuth = { kind: "password" } | { kind: "key"; path: string } | { kind: "agent" };

interface KeyInfo {
  name: string;
  path: string;
  algorithm: string;
  public: string;
  fingerprint: string;
  encrypted: boolean;
}

interface Host {
  id: string;
  name: string;
  address: string;
  port: number;
  user: string;
  group: string;
  color: string;
  auth: HostAuth;
  /** Identifier of the host to connect through, if any. */
  jump?: string | null;
  /** Command typed in every terminal opened on the host. */
  startup?: string;
  /** Whether AI assistants may use the host (see mcp.rs). */
  ai?: boolean;
}

type ConnectError =
  | { kind: "unknownHost"; fingerprint: string; address: string }
  | { kind: "hostKeyChanged"; line: number }
  | { kind: "authFailed" }
  | { kind: "interactive"; name: string; instructions: string; questions: { prompt: string; echo: boolean }[] }
  | { kind: "other"; message: string };

/** A pane: a terminal, files (`files`), or a picker while both are null. */
interface Pane {
  tab: Tab;
  el: HTMLElement;
  title: HTMLElement;
  body: HTMLElement;
  host: Host | null;
  term: Terminal | null;
  files: FilesView | null;
  history: HTMLElement | null;
  observer: ResizeObserver | null;
  /** Opens the search bar of the terminal, when there is one. */
  find: (() => void) | null;
  /** Strip over the pane that says what its connection is doing, whenever it is not simply connected. */
  status: HTMLElement;
  /** Timer that keeps the strip current. */
  ticker: number | null;
  /** Timer of the next automatic reconnection, while one is waiting. */
  retry: number | null;
  /** Rank of the automatic reconnection under way or waiting; 0 when the user connects. */
  attempt: number;
  sessionId: number | null;
  connecting: boolean;
}

/** A tab: its root holds one pane, or a tree of splits of panes. */
interface Tab {
  /** An SFTP tab only ever offers files; an SSH tab offers terminals, and files beside them. */
  kind: "ssh" | "sftp";
  handle: HTMLElement;
  label: HTMLButtonElement;
  root: HTMLElement;
  focused: Pane | null;
  group: Group | null;
}

/** A named, coloured run of neighbouring tabs, as in a browser. Collapsed, it hides their handles. */
interface Group {
  name: string;
  color: string;
  collapsed: boolean;
}

// ---------------------------------------------------------------- hosts

const search = byId<HTMLInputElement>("search");
const hostList = byId("hosts");
let hosts: Host[] = [];
let hostsError = "";

async function refreshHosts(): Promise<void> {
  try {
    hosts = await invoke<Host[]>("hosts_list");
    hostsError = "";
  } catch (error) {
    hosts = [];
    hostsError = String(error);
  }
  renderHosts();
  renderKeys();
  // Open panes follow the list: pickers refreshed, hosts renamed.
  for (const pane of paneByEl.values()) {
    if (isEmpty(pane)) {
      showPicker(pane);
      continue;
    }
    if (pane.host === null) continue;
    const current = hosts.find((host) => host.id === pane.host!.id);
    if (current) {
      pane.host = current;
      pane.title.textContent = paneName(pane);
    }
  }
  tabs.forEach(updateTab);
}

/** Coloured tile; the colour is a key (`data-color`), never a CSS value taken from data. */
function tile(className: string, glyph: "server" | "terminal" | "key" | "folder", color: string): HTMLElement {
  const node = el("span", { className }, icon(glyph));
  node.dataset.color = color;
  return node;
}

/** What a click on a host opens from the home page: a terminal (Hosts) or its files (SFTP). */
let homeMode: "ssh" | "sftp" = "ssh";

function hostRow(host: Host): HTMLElement {
  const address = `${host.user}@${host.address}${host.port === 22 ? "" : `:${host.port}`}`;
  const sftp = homeMode === "sftp";
  const open = el(
    "button",
    { type: "button", className: "host-open", title: `${sftp ? t("Files") : t("Terminal")}: ${address}`, onclick: () => (sftp ? openFiles(host) : openHost(host)) },
    tile("host-tile", sftp ? "folder" : "server", host.color),
    el("strong", { textContent: host.name }),
    el("span", { className: "host-target", textContent: `${sftp ? "sftp" : "ssh"}, ${host.user}` }),
  );
  const row = el("div", { className: "host" }, open);
  row.dataset.id = host.id;
  const siblings = hostOrder().filter((other) => other.group === host.group);
  if (siblings.length > 1 && search.value.trim() === "")
    row.prepend(
      grip((down) =>
        followDrag(
          down,
          row,
          (under) => {
            const target = under.closest<HTMLElement>(".host");
            if (!target || target === row || target.parentElement !== row.parentElement) return;
            // Takes the place of the card under the pointer, which slides to the side the dragged one came from.
            if (target.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_PRECEDING) target.after(row);
            else target.before(row);
          },
          () => storeOrder(HOST_ORDER, [...row.parentElement!.children].map((card) => (card as HTMLElement).dataset.id!)),
        ),
      ),
    );
  row.addEventListener("contextmenu", (event) => moveMenu(event, HOST_ORDER, siblings.map((other) => other.id), host.id, PHONE ? t("Move up") : t("Move left"), PHONE ? t("Move down") : t("Move right")));
  if (sftp) return row;
  const edit = iconButton(t("Edit {0}", host.name), "pencil", () => editHost(host));
  edit.classList.add("host-edit");
  row.append(edit);
  return row;
}

/** SFTP page only: the local disk on both sides, to pick a server later from a pane. */
function localRow(): HTMLElement {
  return el(
    "div",
    { className: "host" },
    el(
      "button",
      { type: "button", className: "host-open", title: t("Local disk on the left, a server to pick on the right"), onclick: openLocalFiles },
      tile("host-tile", "folder", "grey"),
      el("strong", { textContent: t("Local files") }),
      el("span", { className: "host-target", textContent: t("this computer") }),
    ),
  );
}

// Orders chosen from the menus, in localStorage like the settings: group names, and host ids.
const GROUP_ORDER = "amarre.groups";
const HOST_ORDER = "amarre.hosts";

function chosenOrder(store: string): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(store) ?? "[]");
    return Array.isArray(stored) ? stored.map(String) : [];
  } catch {
    return [];
  }
}

/** In the chosen order; what was never moved comes after, by name. */
function inOrder<T>(store: string, items: T[], key: (item: T) => string, name: (item: T) => string): T[] {
  const chosen = chosenOrder(store);
  const rank = (item: T) => (chosen.includes(key(item)) ? chosen.indexOf(key(item)) : chosen.length);
  return [...items].sort((a, b) => rank(a) - rank(b) || name(a).localeCompare(name(b)));
}

const groupOrder = (): string[] => inOrder(GROUP_ORDER, [...new Set(hosts.map((host) => host.group).filter(Boolean))], String, String);
const hostOrder = (): Host[] => inOrder(HOST_ORDER, hosts, (host) => host.id, (host) => host.name);

/**
 * Menu moving `key` one place among `keys`, the list as shown. The whole list is stored after the keys of the other lists:
 * only the order inside one list matters.
 */
function moveMenu(event: MouseEvent, store: string, keys: string[], key: string, before: string, after: string): void {
  const at = keys.indexOf(key);
  const move = (to: number) => () => {
    const moved = [...keys];
    [moved[at], moved[to]] = [moved[to], moved[at]];
    storeOrder(store, moved);
  };
  const items: [string, () => void][] = [];
  if (at > 0) items.push([before, move(at - 1)]);
  if (at >= 0 && at < keys.length - 1) items.push([after, move(at + 1)]);
  if (items.length > 0) contextMenu(event, items);
}

function storeOrder(store: string, keys: string[]): void {
  localStorage.setItem(store, JSON.stringify([...chosenOrder(store).filter((other) => !keys.includes(other)), ...keys]));
  renderHosts();
}

/** The handle a card or a group is dragged by. */
function grip(start: (down: PointerEvent) => void): HTMLElement {
  const handle = el("button", { type: "button", className: "grip", title: t("Drag to reorder"), ariaLabel: t("Drag to reorder") }, icon("grip"));
  handle.addEventListener("pointerdown", start);
  return handle;
}

/** From a press on a grip to the release: `over` gets what is under the pointer and moves `moved` there at once, `drop` keeps the result. */
function followDrag(down: PointerEvent, moved: HTMLElement, over: (under: Element, y: number) => void, drop: () => void): void {
  if (down.button !== 0) return;
  down.preventDefault();
  moved.classList.add("moving");
  document.body.classList.add("dragging-order");
  const move = (event: PointerEvent) => {
    const under = document.elementFromPoint(event.clientX, event.clientY);
    if (under) over(under, event.clientY);
  };
  const stop = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", stop);
    window.removeEventListener("pointercancel", stop);
    document.body.classList.remove("dragging-order");
    drop();
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", stop);
  window.addEventListener("pointercancel", stop);
}

function groupTitle(name: string, order: string[]): HTMLElement {
  const title = el("h2", { textContent: name || t("Ungrouped") });
  if (name !== "") title.dataset.group = name;
  if (name !== "" && order.length > 1 && search.value.trim() === "")
    title.prepend(
      grip((down) =>
        followDrag(
          down,
          title,
          (under, y) => {
            // A group is its title and the cards that follow it.
            const part = under.closest<HTMLElement>("#hosts > h2, #hosts > .host-grid");
            const target = part?.matches("h2") ? part : (part?.previousElementSibling as HTMLElement | null | undefined);
            if (!target || target === title || target.dataset.group === undefined) return;
            const cards = target.nextElementSibling!;
            const below = Boolean(title.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING);
            // Past the middle of the other group only: groups of different heights would swap back and forth otherwise.
            const middle = (target.getBoundingClientRect().top + cards.getBoundingClientRect().bottom) / 2;
            if (below ? y < middle : y > middle) return;
            const own = title.nextElementSibling!;
            if (below) cards.after(title, own);
            else target.before(title, own);
          },
          () => storeOrder(GROUP_ORDER, [...hostList.querySelectorAll<HTMLElement>("h2[data-group]")].map((each) => each.dataset.group!)),
        ),
      ),
    );
  title.addEventListener("contextmenu", (event) => moveMenu(event, GROUP_ORDER, order, name, t("Move up"), t("Move down")));
  return title;
}

function renderHosts(): void {
  const query = search.value.trim().toLowerCase();
  const shown = hostOrder().filter((host) => [host.name, host.address, host.user, host.group].some((text) => text.toLowerCase().includes(query)));
  byId("host-count").textContent = hosts.length > 0 ? String(hosts.length) : "";

  if (hostsError || (hosts.length > 0 && shown.length === 0)) {
    hostList.replaceChildren(el("p", { className: "hint", textContent: hostsError || t("No results.") }));
    return;
  }
  if (hosts.length === 0 && homeMode === "ssh") {
    hostList.replaceChildren(
      el(
        "div",
        { className: "blank" },
        el("strong", { textContent: t("No hosts yet") }),
        el("p", { textContent: t("Add your first server, or import the file exported from another machine.") }),
        el("button", { type: "button", textContent: t("New host"), onclick: () => editHost(null) }),
      ),
    );
    return;
  }

  const groups = new Map<string, Host[]>();
  for (const host of shown) groups.set(host.group, [...(groups.get(host.group) ?? []), host]);
  // Hosts without a group come last.
  const order = groupOrder();
  const names = [...order.filter((name) => groups.has(name)), ...(groups.has("") ? [""] : [])];
  const titled = names.some((name) => name !== "");
  hostList.replaceChildren(
    ...names.flatMap((name) => [
      titled ? groupTitle(name, order) : el("h2", { textContent: t("Hosts") }),
      el("div", { className: "host-grid" }, ...groups.get(name)!.map(hostRow)),
    ]),
    ...(homeMode === "sftp" && !PHONE ? [el("h2", { textContent: t("This computer") }), el("div", { className: "host-grid" }, localRow())] : []),
  );
}

// --------------------------------------------------------------- keychain

const keyList = byId("keys");
/**
 * Fills a file field from the dialog of the system; null when the user gives up. The files of a phone have no path to read
 * or type: the field shows the name, `chosenPath` gives what the Rust side opens.
 */
async function browse(input: HTMLInputElement, dialog: () => Promise<string | null>, what: "file" | "new" = "file", name = ""): Promise<string | null> {
  if (!PHONE) {
    const path = await dialog();
    if (path) input.value = path;
    return path;
  }
  const [picked] = await phonePick(what, name);
  if (!picked) return null;
  input.value = picked.name;
  input.dataset.path = picked.path;
  // It may have been asking for this file.
  input.form!.querySelector("[role=alert]")!.textContent = "";
  return picked.path;
}
const chosenPath = (input: HTMLInputElement) => (PHONE && input.value !== "" ? input.dataset.path! : input.value.trim());

const keyDialog = byId<HTMLDialogElement>("key-dialog");
const keyMessage = byId("key-message");
const keyKind = byId<HTMLSelectElement>("k-kind");
let keys: KeyInfo[] = [];
let keysError = "";
/** Outcome of the last deployment of a key, shown once. */
let keysNote = "";

const usersOf = (key: KeyInfo) => hosts.filter((host) => host.auth.kind === "key" && host.auth.path === key.path);

async function refreshKeys(): Promise<void> {
  try {
    keys = await invoke<KeyInfo[]>("keys_list");
    keysError = "";
  } catch (error) {
    keys = [];
    keysError = String(error);
  }
  renderKeys();
}

function keyRow(key: KeyInfo): HTMLElement {
  const users = usersOf(key);
  const kind = key.algorithm ? key.algorithm.replace("ssh-", "") + (key.encrypted ? t(" with passphrase") : "") : t("encrypted");
  const names = users.map((host) => host.name).join(", ");
  const usage = users.length === 0 ? t("not assigned") : users.length === 1 ? names : t("{0} hosts", users.length);
  const copy = iconButton(t("Copy the public key of {0}", key.name), "copy", async () => {
    await navigator.clipboard.writeText(key.public);
    copy.title = t("Public key copied");
    copy.classList.add("done");
  });
  copy.classList.add("host-files");
  // Like ssh-copy-id: the host's current login is used to authorise the key there.
  const deploy = el(
    "button",
    {
      type: "button",
      className: "icon host-deploy",
      title: t("Authorise {0} on a host", key.name),
      ariaLabel: t("Authorise {0} on a host", key.name),
      onclick: (event) =>
        contextMenu(
          event,
          hosts.map((host): MenuItem => [
            host.name,
            async () => {
              try {
                const added = await withLogin(host.id, (login) => invoke<boolean>("key_deploy", { name: key.name, hostId: host.id, ...login }));
                keysNote = added ? t("{0} is now authorised on {1}.", key.name, host.name) : t("{0} was already authorised on {1}.", key.name, host.name);
              } catch (error) {
                keysError = `${host.name}: ${describe(error as ConnectError)}`;
              }
              renderKeys();
              keysError = keysNote = "";
            },
          ]),
        ),
    },
    icon("up"),
  );
  deploy.disabled = key.public === "" || hosts.length === 0;
  copy.disabled = key.public === "";
  // Two clicks to delete: the first one asks for confirmation.
  const remove = iconButton(t("Delete {0}", key.name), "trash", async () => {
    if (!remove.classList.contains("confirm")) {
      remove.classList.add("confirm");
      remove.title = t("Click again to delete {0}", key.name);
      return;
    }
    try {
      await invoke("key_delete", { name: key.name });
      await refreshKeys();
    } catch (error) {
      keysError = String(error);
      renderKeys();
      keysError = "";
    }
  });
  remove.classList.add("host-edit");
  return el(
    "div",
    { className: "host key", title: [key.fingerprint, names].filter(Boolean).join("\n") },
    el(
      "div",
      { className: "host-open" },
      tile("host-tile", "key", "grey"),
      el("strong", { textContent: key.name }),
      el("span", { className: "host-target", textContent: `${kind}, ${usage}` }),
    ),
    deploy,
    copy,
    remove,
  );
}

function renderKeys(): void {
  const query = search.value.trim().toLowerCase();
  const shown = keys.filter((key) => key.name.toLowerCase().includes(query));
  byId("key-count").textContent = keys.length > 0 ? String(keys.length) : "";
  const nodes: HTMLElement[] = [];
  if (keysError) nodes.push(el("p", { className: "hint error", role: "alert", textContent: keysError }));
  if (keysNote) nodes.push(el("p", { className: "hint", role: "status", textContent: keysNote }));
  if (keys.length === 0) {
    nodes.push(
      el(
        "div",
        { className: "blank" },
        el("strong", { textContent: t("No keys yet") }),
        el("p", { textContent: t("Generate a key, paste one copied from Termius, or import a key file. Then pick it in a host.") }),
        el("button", { type: "button", textContent: t("New key"), onclick: newKey }),
      ),
    );
  } else if (shown.length === 0) {
    nodes.push(el("p", { className: "hint", textContent: t("No results.") }));
  } else {
    nodes.push(el("h2", { textContent: t("Keys") }), el("div", { className: "host-grid" }, ...shown.map(keyRow)));
  }
  keyList.replaceChildren(...nodes);
}

function syncKeyFields(): void {
  for (const node of keyDialog.querySelectorAll<HTMLElement>("[data-kind]")) node.hidden = node.dataset.kind !== keyKind.value;
}

function newKey(): void {
  for (const id of ["k-name", "k-text", "k-path", "k-pass", "k-pass2"]) byId<HTMLInputElement>(id).value = "";
  keyMessage.textContent = "";
  syncKeyFields();
  keyDialog.showModal();
}

keyKind.addEventListener("change", syncKeyFields);
byId("new-key").addEventListener("click", newKey);

byId("k-browse").addEventListener("click", async () => {
  const picked = await browse(byId("k-path"), () => open({ multiple: false, title: t("Private key file") }));
  if (picked === null) return;
  const name = byId<HTMLInputElement>("k-name");
  if (name.value === "") name.value = picked.split(/[\\/]/).pop()!;
});

byId("key-form").addEventListener("submit", async (event) => {
  if ((event.submitter as HTMLButtonElement | null)?.value !== "save") return;
  event.preventDefault();
  const name = byId<HTMLInputElement>("k-name").value.trim();
  try {
    const passphrase = byId<HTMLInputElement>("k-pass").value;
    if (keyKind.value === "generate" && passphrase !== byId<HTMLInputElement>("k-pass2").value) throw t("The two passphrases differ");
    if (keyKind.value === "generate") await invoke("key_generate", { name, passphrase });
    else if (PHONE && keyKind.value === "file" && !chosenPath(byId("k-path"))) return void (keyMessage.textContent = t("Choose a file"));
    else if (keyKind.value === "paste") await invoke("key_add", { name, text: byId<HTMLTextAreaElement>("k-text").value });
    else await invoke("key_add", { name, path: chosenPath(byId("k-path")) });
    keyDialog.close();
    await refreshKeys();
  } catch (error) {
    keyMessage.textContent = String(error);
  }
});

/** Sidebar: the home page shows the hosts, the keychain, the tunnels or the settings. */
type Section = "hosts" | "keys" | "tunnels" | "settings";
const SECTIONS: Section[] = ["hosts", "keys", "tunnels", "settings"];
function showSection(section: Section): void {
  const onKeys = section === "keys";
  hostList.hidden = byId("new-host").hidden = section !== "hosts";
  keyList.hidden = byId("new-key").hidden = !onKeys;
  byId("settings").hidden = section !== "settings";
  byId("tunnels").hidden = section !== "tunnels";
  byId("home-bar").hidden = section === "settings" || section === "tunnels";
  for (const each of SECTIONS) byId(`nav-${each}`).toggleAttribute("aria-current", each === section);
  search.placeholder = onKeys ? t("Search keys") : t("Search hosts, addresses, groups");
  search.value = "";
  renderHosts();
  renderKeys();
  renderTunnels();
}

for (const section of SECTIONS) byId(`nav-${section}`).addEventListener("click", () => showHomeAs("ssh", section));

// The sidebar stays beside sessions too; the menu button of the title bar hides it, and the choice is kept.
const sidebar = byId("sidebar");
const menuToggle = byId("menu-toggle");
function showSidebar(shown: boolean): void {
  sidebar.hidden = !shown;
  menuToggle.ariaExpanded = String(shown);
  menuToggle.ariaLabel = shown ? t("Hide sidebar") : t("Show sidebar");
  localStorage.setItem("amarre.sidebar", shown ? "shown" : "hidden");
}
menuToggle.addEventListener("click", () => showSidebar(sidebar.hidden !== false));
showSidebar(localStorage.getItem("amarre.sidebar") !== "hidden");
mountSettings(byId("settings"));
// The cards hold texts glued by the code, which the change of language cannot translate where they stand.
window.addEventListener("language", () => renderHosts());
// Only the main window starts the tunnels marked Auto: the other windows would start them a second time.
const renderTunnels = mountTunnels(
  byId("tunnels"),
  byId("tunnel-count"),
  () => hosts,
  (error) => describe(error as ConnectError),
  getCurrentWindow().label === "main",
  (hostId, attempt) => withLogin(hostId, attempt),
);

// ------------------------------------------------------------ host form

const hostDialog = byId<HTMLDialogElement>("host-dialog");
const hostForm = byId<HTMLFormElement>("host-form");
const formError = byId("form-error");
const deleteButton = byId<HTMLButtonElement>("delete-host");
const duplicateButton = byId<HTMLButtonElement>("duplicate-host");
const field = {
  name: byId<HTMLInputElement>("f-name"),
  address: byId<HTMLInputElement>("f-address"),
  port: byId<HTMLInputElement>("f-port"),
  user: byId<HTMLInputElement>("f-user"),
  group: byId<HTMLInputElement>("f-group"),
  auth: byId<HTMLSelectElement>("f-auth"),
  password: byId<HTMLInputElement>("f-password"),
  key: byId<HTMLSelectElement>("f-key"),
  keyPath: byId<HTMLInputElement>("f-key-path"),
  passphrase: byId<HTMLInputElement>("f-passphrase"),
  jump: byId<HTMLSelectElement>("f-jump"),
  startup: byId<HTMLInputElement>("f-startup"),
  ai: byId<HTMLInputElement>("f-ai"),
};
let editing: Host | null = null;
/** The host the form was filled from, when it creates a copy of it. */
let copied: Host | null = null;

function syncAuthFields(): void {
  for (const label of hostForm.querySelectorAll<HTMLElement>("[data-auth]")) {
    // The file path only shows for a key kept outside the keychain.
    label.hidden = label.dataset.auth !== field.auth.value || (label.dataset.custom !== undefined && field.key.value !== "");
  }
}

function editHost(host: Host | null): void {
  editing = host;
  copied = null;
  field.startup.value = host?.startup ?? "";
  field.ai.checked = host?.ai ?? false;
  byId("host-title").textContent = host ? t("Edit {0}", host.name) : t("New host");
  field.name.value = host?.name ?? "";
  field.address.value = host?.address ?? "";
  field.port.value = String(host?.port ?? 22);
  field.user.value = host?.user ?? "";
  field.group.value = host?.group ?? "";
  const colors = [...hostForm.querySelectorAll<HTMLInputElement>("[name=f-color]")];
  (colors.find((radio) => radio.value === host?.color) ?? colors[0]).checked = true;
  field.jump.replaceChildren(
    el("option", { value: "", textContent: t("None: direct connection") }),
    ...hosts.filter((known) => known.id !== host?.id).map((known) => el("option", { value: known.id, textContent: known.name })),
  );
  field.jump.value = hosts.some((known) => known.id === host?.jump) ? host!.jump! : "";
  field.auth.value = host?.auth.kind ?? "password";
  const path = host?.auth.kind === "key" ? host.auth.path : "";
  field.key.replaceChildren(
    ...keys.map((key) => el("option", { value: key.path, textContent: key.name })),
    el("option", { value: "", textContent: t("Other file...") }),
  );
  const stored = keys.some((key) => key.path === path);
  // Without a key yet, the first one of the keychain is proposed; a key kept elsewhere stays as a file.
  field.key.value = stored ? path : path === "" ? (keys[0]?.path ?? "") : "";
  field.keyPath.value = stored ? "" : path;
  field.password.value = "";
  field.passphrase.value = "";
  field.password.placeholder = host?.auth.kind === "password" ? t("unchanged if empty") : "";
  field.passphrase.placeholder = host?.auth.kind === "key" ? t("unchanged if empty") : t("if the key has one");
  byId("groups").replaceChildren(
    ...[...new Set(hosts.map((known) => known.group).filter(Boolean))].map((group) => el("option", { value: group })),
  );
  deleteButton.hidden = duplicateButton.hidden = host === null;
  deleteButton.textContent = t("Delete");
  formError.textContent = "";
  syncAuthFields();
  hostDialog.showModal();
}

hostForm.addEventListener("submit", async (event) => {
  // "Cancel" closes the dialog by itself (method="dialog").
  if ((event.submitter as HTMLButtonElement | null)?.value !== "save") return;
  event.preventDefault();

  const kind = field.auth.value as HostAuth["kind"];
  const secretField = kind === "password" ? field.password : field.passphrase;
  // A copy keeps the secret of its model the way an edited host keeps its own.
  const model = editing ?? copied;
  const kindChanged = model !== null && model.auth.kind !== kind;
  if (kind === "password" && secretField.value === "" && (model === null || kindChanged)) {
    formError.textContent = t("Password required");
    return;
  }
  // Empty field: secret unchanged, unless the authentication type changes (the old one is then erased).
  // An agent keeps its own secrets: whatever was typed in a field now hidden is not saved.
  const secret = secretField.value !== "" && kind !== "agent" ? secretField.value : kindChanged ? "" : null;
  const host: Host = {
    id: editing?.id ?? crypto.randomUUID(),
    name: field.name.value.trim(),
    address: field.address.value.trim(),
    port: Number(field.port.value),
    user: field.user.value.trim(),
    group: field.group.value.trim(),
    color: hostForm.querySelector<HTMLInputElement>("[name=f-color]:checked")!.value,
    auth: kind === "key" ? { kind, path: field.key.value || field.keyPath.value.trim() } : { kind },
    jump: field.jump.value || null,
    startup: field.startup.value.trim(),
    ai: field.ai.checked,
  };
  try {
    await invoke("host_save", { host, secret, secretFrom: secret === null && !kindChanged ? (copied?.id ?? null) : null });
    hostDialog.close();
    await refreshHosts();
  } catch (error) {
    formError.textContent = String(error);
  }
});

// The form goes on as a new host, with what it shows: only the name must differ.
duplicateButton.addEventListener("click", () => {
  copied = editing;
  editing = null;
  byId("host-title").textContent = t("New host");
  field.name.value = t("{0} copy", field.name.value);
  deleteButton.hidden = duplicateButton.hidden = true;
  for (const secret of [field.password, field.passphrase]) if (secret.placeholder === t("unchanged if empty")) secret.placeholder = t("same as the copied host if empty");
  field.name.select();
});

// Two clicks to delete: the first one asks for confirmation.
deleteButton.addEventListener("click", async () => {
  if (editing === null) return;
  if (deleteButton.textContent === t("Delete")) {
    deleteButton.textContent = t("Confirm deletion");
    return;
  }
  try {
    await invoke("host_delete", { id: editing.id });
    hostDialog.close();
    await refreshHosts();
  } catch (error) {
    formError.textContent = String(error);
  }
});

byId("browse").addEventListener("click", async () => {
  const picked = await open({ multiple: false, title: t("Private key file") });
  if (typeof picked === "string") field.keyPath.value = picked;
});

field.auth.addEventListener("change", syncAuthFields);
field.key.addEventListener("change", syncAuthFields);
byId("new-host").addEventListener("click", () => editHost(null));
search.addEventListener("input", () => {
  renderHosts();
  renderKeys();
});

// ------------------------------------------------------ import and export

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
const AMARRE_FILES = [{ name: t("Amarre export"), extensions: ["amarre", "json"] }];

const exportDialog = byId<HTMLDialogElement>("export-dialog");
const exportMessage = byId("export-message");
const exportKind = byId<HTMLSelectElement>("x-kind");
const exportPath = byId<HTMLInputElement>("x-path");

function say(target: HTMLElement, text: string, done = false): void {
  target.textContent = text;
  target.classList.toggle("done", done);
}

function syncExportFields(): void {
  for (const node of exportDialog.querySelectorAll<HTMLElement>("[data-kind]")) node.hidden = node.dataset.kind !== exportKind.value;
}

byId("export-hosts").addEventListener("click", () => {
  for (const id of ["x-passphrase", "x-confirm", "x-path"]) byId<HTMLInputElement>(id).value = "";
  say(exportMessage, "");
  syncExportFields();
  exportDialog.showModal();
});
exportKind.addEventListener("change", syncExportFields);

byId("x-browse").addEventListener("click", async () => {
  const full = exportKind.value === "full";
  const defaultPath = full ? "hosts.amarre" : "hosts.json";
  const filters = [{ name: t("Amarre export"), extensions: [full ? "amarre" : "json"] }];
  await browse(exportPath, () => save({ title: t("Export file"), defaultPath, filters }), "new", defaultPath);
});

byId("export-form").addEventListener("submit", async (event) => {
  if ((event.submitter as HTMLButtonElement | null)?.value !== "run") return;
  event.preventDefault();
  const full = exportKind.value === "full";
  const passphrase = byId<HTMLInputElement>("x-passphrase").value;
  if (full && passphrase !== byId<HTMLInputElement>("x-confirm").value) return say(exportMessage, t("The two passphrases differ"));
  if (PHONE && !chosenPath(exportPath)) return say(exportMessage, t("Choose a file"));
  say(exportMessage, t("Exporting"), true);
  try {
    const result = await invoke<{ hosts: number; secrets: number; keys: number; themes: number; snippets: number; tunnels: number; missing: string[] }>("bundle_export", {
      path: chosenPath(exportPath),
      passphrase: full ? passphrase : null,
      extras: { themes: customThemes(), snippets: snippets(), tunnels: savedTunnels() },
    });
    const content = full ? `, ${plural(result.secrets, t("secret"), t("secrets"))}, ${plural(result.keys, t("key"), t("keys"))}` : t(", no secrets");
    const extras = [
      [result.themes, t("theme"), t("themes")],
      [result.snippets, t("snippet"), t("snippets")],
      [result.tunnels, t("tunnel"), t("tunnels")],
    ] as const;
    const more = extras.filter(([count]) => count > 0).map(([count, one, many]) => `, ${plural(count, one, many)}`).join("");
    say(exportMessage, t("Exported: {0}{1}{2}. {3}", plural(result.hosts, t("host"), t("hosts")), content, more, result.missing.map(tr).join("; ")).trim(), result.missing.length === 0);
  } catch (error) {
    say(exportMessage, String(error));
  }
});

const importDialog = byId<HTMLDialogElement>("import-dialog");
const importMessage = byId("import-message");
const importPath = byId<HTMLInputElement>("i-path");
const importPassphrase = byId<HTMLInputElement>("i-passphrase");
const importKind = byId<HTMLSelectElement>("i-kind");

function syncImportFields(): void {
  for (const node of importDialog.querySelectorAll<HTMLElement>("[data-kind]")) node.hidden = node.dataset.kind !== importKind.value;
  importPath.required = importKind.value === "amarre";
  if (!PHONE) importPath.placeholder = importKind.value === "amarre" ? "" : "~/.ssh/config";
}
importKind.addEventListener("change", syncImportFields);

byId("import-hosts").addEventListener("click", () => {
  importPath.value = importPassphrase.value = "";
  say(importMessage, "");
  syncImportFields();
  importDialog.showModal();
});

byId("i-browse").addEventListener("click", async () => {
  await browse(importPath, () => open({ multiple: false, title: t("File to import"), filters: importKind.value === "amarre" ? AMARRE_FILES : [] }));
});

if (PHONE) {
  for (const [input, button] of [["k-path", "k-browse"], ["x-path", "x-browse"], ["i-path", "i-browse"]]) {
    const field = byId<HTMLInputElement>(input);
    field.readOnly = true;
    field.placeholder = t("Choose a file");
    field.addEventListener("click", () => byId(button).click());
  }
  // A host needs its key at each connection, and Android lends a picked file once: such a key goes through the keychain.
  byId("browse").hidden = true;
  byId<HTMLInputElement>("f-key-path").placeholder = "";
}

byId("import-form").addEventListener("submit", async (event) => {
  if ((event.submitter as HTMLButtonElement | null)?.value !== "run") return;
  event.preventDefault();
  if (PHONE && !chosenPath(importPath)) return say(importMessage, t("Choose a file"));
  say(importMessage, t("Importing"), true);
  if (importKind.value === "config") {
    try {
      const result = await invoke<{ added: number; skipped: number; passwords: number }>("ssh_config_import", { path: chosenPath(importPath) || null });
      const todo = result.passwords > 0 ? t(" {0} a password: edit to set it.", plural(result.passwords, t("host needs"), t("hosts need"))) : "";
      await refreshHosts();
      say(importMessage, t("Imported: {0}, {1} already known.{2}", plural(result.added, t("host added"), t("hosts added")), result.skipped, todo), true);
    } catch (error) {
      say(importMessage, String(error));
    }
    return;
  }
  try {
    const result = await invoke<{ added: number; updated: number; secrets: number; keys: number; themes: Parameters<typeof importThemes>[0]; snippets: Snippet[]; tunnels: Tunnel[] }>("bundle_import", {
      path: chosenPath(importPath),
      passphrase: importPassphrase.value || null,
    });
    const parts = [
      plural(result.added, t("host added"), t("hosts added")),
      plural(result.updated, t("updated"), t("updated")),
      plural(result.secrets, t("secret"), t("secrets")),
      plural(result.keys, t("key"), t("keys")),
    ];
    const themes = importThemes(result.themes);
    if (themes > 0) parts.push(plural(themes, t("theme"), t("themes")));
    for (const snippet of result.snippets) saveSnippet(snippet.name, snippet.command);
    if (result.snippets.length > 0) parts.push(plural(result.snippets.length, t("snippet"), t("snippets")));
    if (importTunnels(result.tunnels) > 0) parts.push(plural(result.tunnels.length, t("tunnel"), t("tunnels")));
    await refreshKeys();
    await refreshHosts();
    say(importMessage, t("Imported: {0}.", parts.join(", ")), true);
  } catch (caught) {
    const error = caught as { kind: string; message?: string };
    const text =
      error.kind === "passphraseRequired"
        ? t("This file is encrypted: enter its passphrase")
        : error.kind === "wrongPassphrase"
          ? t("Wrong passphrase")
          : (error.message ?? String(caught));
    say(importMessage, text);
    if (error.kind !== "other") importPassphrase.focus();
  }
});

// --------------------------------------------------- unknown fingerprint

const hostKeyDialog = byId<HTMLDialogElement>("host-key");
let trustQueue: Promise<unknown> = Promise.resolve();

/** One question at a time, even when several panes connect together. */
function askTrust(host: Host, fingerprint: string, address: string): Promise<boolean> {
  const answer = trustQueue.then(
    () =>
      new Promise<boolean>((resolve) => {
        // A jump host shows its own key: it is named by its address, the only thing the key is tied to.
        byId("host-key-name").textContent = address === `${host.address}:${host.port}` ? host.name : t("{0}, on the way to {1},", address, host.name);
        byId("fingerprint").textContent = fingerprint;
        hostKeyDialog.returnValue = "cancel";
        hostKeyDialog.addEventListener("close", () => resolve(hostKeyDialog.returnValue === "trust"), { once: true });
        hostKeyDialog.showModal();
      }),
  );
  trustQueue = answer;
  return answer;
}

const questionsDialog = byId<HTMLDialogElement>("questions");

/** Questions the server asks at login (one-time code and the like). `null`: the user gave up. Queued like the trust question. */
function askQuestions(host: Host, asked: Extract<ConnectError, { kind: "interactive" }>): Promise<string[] | null> {
  const answer = trustQueue.then(
    () =>
      new Promise<string[] | null>((resolve) => {
        const inputs = asked.questions.map((question) => el("input", { type: question.echo ? "text" : "password", required: true }));
        byId("questions-title").textContent = t("{0} asks", host.name);
        byId("questions-note").textContent = [asked.name, asked.instructions].filter(Boolean).join(": ");
        byId("questions-fields").replaceChildren(...asked.questions.map((question, index) => el("label", { className: "wide" }, `${question.prompt.trim()} `, inputs[index])));
        questionsDialog.returnValue = "cancel";
        questionsDialog.addEventListener("close", () => resolve(questionsDialog.returnValue === "answer" ? inputs.map((input) => input.value) : null), { once: true });
        questionsDialog.showModal();
        inputs[0]?.focus();
      }),
  );
  trustQueue = answer;
  return answer;
}

/**
 * A connection made outside a terminal (tunnel, history, key deployment): asks to trust the host
 * and passes on the questions of its login, as a terminal does, then tries again.
 */
async function withLogin<T>(hostId: string, attempt: (login: Login) => Promise<T>): Promise<T> {
  const host = hosts.find((each) => each.id === hostId);
  const login: Login = { trustFingerprint: null, answers: [] };
  for (;;) {
    try {
      return await attempt(login);
    } catch (caught) {
      const error = caught as ConnectError;
      if (!host || typeof error === "string") throw error;
      if (error.kind === "unknownHost" && (await askTrust(host, error.fingerprint, error.address))) {
        login.trustFingerprint = error.fingerprint;
      } else if (error.kind === "interactive") {
        const more = await askQuestions(host, error);
        if (more === null) throw error;
        login.answers.push(...more);
      } else {
        throw error;
      }
    }
  }
}

// ---------------------------------------------------------------- panes

type Direction = "row" | "column";

/** Smallest size of a pane while resizing, in pixels. */
const MIN_PANE = 80;

const tabBar = byId("tabs");
// Too many tabs for the bar: they shrink, then the wheel scrolls them.
tabBar.addEventListener("wheel", (event) => (tabBar.scrollLeft += event.deltaY || event.deltaX), { passive: true });
const roots = byId("roots");
const tabs: Tab[] = [];
const paneByEl = new Map<HTMLElement, Pane>();
let active: Tab | null = null;

const panesOf = (tab: Tab) => [...tab.root.querySelectorAll<HTMLElement>(".leaf")].map((node) => paneByEl.get(node)!);

function describe(error: ConnectError): string {
  if (typeof error === "string") return error;
  switch (error.kind) {
    case "authFailed":
      return t("Authentication refused");
    case "hostKeyChanged":
      return t("Server key changed (known_hosts line {0}): connection refused", error.line);
    case "unknownHost":
      return t("Connection cancelled: host not trusted");
    case "interactive":
      return t("Connection cancelled: the server asks for a code at login");
    case "other":
      return error.message;
  }
}

/** `why`: the reason of a "closed", for the strip of the pane. */
function setState(pane: Pane, state: "connecting" | "connected" | "closed", why = t("Disconnected")): void {
  if (!paneByEl.has(pane.el)) return;
  stopRetry(pane);
  pane.el.dataset.state = state;
  if (pane.ticker !== null) clearTimeout(pane.ticker);
  pane.ticker = null;
  pane.status.hidden = true;
  if (state === "closed" && pane.host) showStatus(pane, why, el("button", { type: "button", textContent: t("Reconnect"), onclick: () => reconnect(pane) }));
  // Most connections take less than that: the strip would only flash.
  else if (state === "connecting" && pane.host) {
    const text = pane.attempt > 0 ? t("Reconnecting to {0}", pane.host.name) : t("Connecting to {0}", pane.host.name);
    pane.ticker = window.setTimeout(() => showStatus(pane, text), 400);
  }
  updateTab(pane.tab);
  countSessions();
}

function showStatus(pane: Pane, text: string, ...more: HTMLElement[]): void {
  pane.status.replaceChildren(el("span", { role: "status", textContent: text }), ...more);
  pane.status.hidden = false;
}

function stopRetry(pane: Pane): void {
  if (pane.retry !== null) clearTimeout(pane.retry);
  pane.retry = null;
}

/** `attempt`: see `Pane`. */
function reconnect(pane: Pane, attempt = 0): void {
  if (pane.connecting) return;
  if (pane.term) return void connect(pane, null, attempt);
  pane.attempt = attempt;
  pane.files?.reconnect();
}

/** Sessions open, opening or about to reconnect: what the notification of Android stands for. */
function countSessions(): void {
  const open = [...paneByEl.values()].filter(({ host, retry, el }) => host !== null && (retry !== null || ["connecting", "connected"].includes(el.dataset.state ?? "")));
  keepAlive("sessions", open.length);
}

function note(pane: Pane, text: string): void {
  pane.term?.write(`\r\n\x1b[33m${text}\x1b[0m\r\n\x1b[2m${t("Press Enter to reconnect")}\x1b[0m\r\n`);
}

// Seconds before each automatic reconnection; after the last one, about half an hour later, the pane waits for the user.
const RETRY_DELAYS = [2, 5, 10, 30, ...Array<number>(30).fill(60)];

/** After a dropped connection or a failed retry: announces the next attempt, or gives up and waits for Enter. */
function retrySoon(pane: Pane, attempt: number, why: string): void {
  if (!paneByEl.has(pane.el)) return;
  setState(pane, "closed", why);
  if (!autoReconnect() || attempt >= RETRY_DELAYS.length) return note(pane, why);
  // Once in the terminal, among its output; the strip then follows each attempt.
  if (attempt === 0) pane.term?.write(`\r\n\x1b[33m${why}\x1b[0m\r\n\x1b[2m${t("Reconnecting by itself. Press Enter to retry now.")}\x1b[0m\r\n`);
  const due = Date.now() + RETRY_DELAYS[attempt] * 1000;
  pane.attempt = attempt + 1;
  pane.retry = window.setTimeout(() => reconnect(pane, attempt + 1), RETRY_DELAYS[attempt] * 1000);
  const left = el("span", { className: "leaf-status-left" });
  const button = (textContent: string, onclick: () => void) => el("button", { type: "button", textContent, onclick });
  showStatus(
    pane,
    why,
    left,
    button(t("Reconnect now"), () => reconnect(pane, attempt + 1)),
    button(t("Stop"), () => {
      setState(pane, "closed", why);
      note(pane, why);
    }),
  );
  const tick = () => {
    left.textContent = t("Reconnecting in {0} s (attempt {1})", Math.max(0, Math.ceil((due - Date.now()) / 1000)), attempt + 1);
    pane.ticker = window.setTimeout(tick, 1000);
  };
  tick();
  countSessions();
}

/** The network is back, or the user is: no reason to wait for the end of the countdown. */
function retryNow(): void {
  for (const pane of paneByEl.values()) if (pane.retry !== null) reconnect(pane, pane.attempt);
}
window.addEventListener("online", retryNow);
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && retryNow());

/** Where the output of a session lands in this window. */
function sessionChannel(pane: Pane, term: Terminal): Channel<ArrayBuffer | { closed: string; lost: boolean }> {
  const onEvent = new Channel<ArrayBuffer | { closed: string; lost: boolean }>();
  onEvent.onmessage = (message) => {
    if (message instanceof ArrayBuffer) {
      term.write(new Uint8Array(message));
    } else {
      pane.sessionId = null;
      if (message.lost) return retrySoon(pane, 0, tr(message.closed));
      setState(pane, "closed", tr(message.closed));
      note(pane, tr(message.closed));
    }
  };
  return onEvent;
}

/** Takes over a session opened by another window: its recent output is replayed, then it goes on live. */
async function attach(pane: Pane, sessionId: number): Promise<void> {
  const term = pane.term!;
  try {
    await invoke("ssh_attach", { id: sessionId, onEvent: sessionChannel(pane, term) });
    pane.sessionId = sessionId;
    setState(pane, "connected");
    // This terminal may not have the size of the one left behind.
    invoke("ssh_resize", { id: sessionId, cols: term.cols, rows: term.rows });
  } catch (error) {
    setState(pane, "closed", String(error));
    note(pane, String(error));
  }
}

/** `attempt`: 0 when the user asked, otherwise the rank of this automatic reconnection. */
async function connect(pane: Pane, trustFingerprint: string | null = null, attempt = 0, answers: string[] = []): Promise<void> {
  const { host, term } = pane;
  if (host === null || term === null) return;
  pane.connecting = true;
  pane.attempt = attempt;
  setState(pane, "connecting");

  const onEvent = sessionChannel(pane, term);

  try {
    const sessionId = await invoke<number>("ssh_connect", {
      hostId: host.id,
      cols: term.cols,
      rows: term.rows,
      trustFingerprint,
      answers,
      onEvent,
    });
    if (!paneByEl.has(pane.el)) {
      // Pane closed while connecting.
      invoke("ssh_close", { id: sessionId });
      return;
    }
    pane.sessionId = sessionId;
    setState(pane, "connected");
    // Typed as the user would: it runs in the shell of the session, and shows in the terminal.
    if (host.startup) invoke("ssh_write", { id: sessionId, data: `${host.startup}\r` });
  } catch (caught) {
    const error = caught as ConnectError;
    if (error.kind === "unknownHost" && paneByEl.has(pane.el) && (await askTrust(host, error.fingerprint, error.address))) {
      return connect(pane, error.fingerprint, attempt, answers);
    }
    if (error.kind === "interactive" && paneByEl.has(pane.el)) {
      const more = await askQuestions(host, error);
      if (more !== null) return connect(pane, null, attempt, [...answers, ...more]);
    }
    // Only a failure of the network is worth another try: a refused password or key would be refused again.
    if (attempt > 0 && (typeof error === "string" || error.kind === "other")) return retrySoon(pane, attempt, describe(error));
    setState(pane, "closed", describe(error));
    note(pane, describe(error));
  } finally {
    pane.connecting = false;
  }
}

function updateTab(tab: Tab): void {
  const all = panesOf(tab);
  const others = all.length - 1;
  // Name of the focused pane, or failing that of the tab's first terminal.
  const named = [tab.focused, ...all].find((pane) => pane && !isEmpty(pane));
  const name = named ? paneName(named) : t("New tab");
  tab.label.textContent = others > 0 ? `${name} +${others}` : name;
  tab.handle.querySelector<HTMLElement>(".tab-tile")!.dataset.color = named?.host?.color ?? "";
  // The worst of its panes shows on the tab, which may be behind another.
  const states = all.filter((pane) => pane?.host).map((pane) => pane.el.dataset.state);
  tab.handle.dataset.state = ["closed", "connecting"].find((state) => states.includes(state)) ?? "";
}

function focusPane(pane: Pane): void {
  const tab = pane.tab;
  if (tab.focused === pane) return;
  tab.focused = pane;
  for (const other of panesOf(tab)) other.el.classList.toggle("focused", other === pane);
  updateTab(tab);
}

/** Creates an empty pane, outside the document: the caller inserts it, then calls `showPicker` or `startTerminal`. */
function createPane(tab: Tab): Pane {
  const title = el("span", { className: "leaf-title" });
  const body = el("div", { className: "leaf-body" });
  const status = el("div", { className: "leaf-status", hidden: true });
  const pane: Pane = { tab, el: null!, title, body, host: null, term: null, files: null, history: null, observer: null, find: null, status, ticker: null, retry: null, attempt: 0, sessionId: null, connecting: false };
  const historyButton = iconButton(t("History and snippets"), "history", () => toggleHistory(pane));
  historyButton.classList.add("leaf-history");
  historyButton.hidden = true;
  const findButton = iconButton(t("Find in terminal (Ctrl+Shift+F)"), "search", () => pane.find?.());
  findButton.classList.add("leaf-find");
  findButton.hidden = true;
  // On a phone, one pane shows at a time: this button takes the place of the splits (styles.css).
  const swapButton = iconButton(t("Next pane"), "swap", () => {
    const all = panesOf(tab);
    const next = all[(all.indexOf(pane) + 1) % all.length];
    focusPane(next);
    next.term?.focus();
  });
  swapButton.classList.add("leaf-swap");
  const splitButtons = [
    iconButton(t("Split right"), "right", () => splitPane(pane, "row")),
    iconButton(t("Split down"), "down", () => splitPane(pane, "column")),
    iconButton(t("Maximize or restore"), "max", () => toggleMax(pane)),
  ];
  for (const button of splitButtons) button.classList.add("leaf-split");
  pane.el = el(
    "section",
    { className: "leaf" },
    el(
      "header",
      {},
      title,
      findButton,
      historyButton,
      swapButton,
      ...splitButtons,
      iconButton(t("Close pane"), "close", () => closePane(pane)),
    ),
    status,
    body,
  );
  pane.el.style.flexGrow = "1";
  pane.el.addEventListener("pointerdown", () => focusPane(pane), true);
  pane.el.addEventListener("focusin", () => focusPane(pane));
  paneByEl.set(pane.el, pane);
  return pane;
}

const isEmpty = (pane: Pane) => pane.host === null && pane.files === null;

function paneName(pane: Pane): string {
  if (pane.files === null) return pane.host?.name ?? t("New pane");
  return pane.host ? t("{0}: files", pane.host.name) : t("Local files");
}

/** Empty pane: host cards. An SSH tab opens terminals, an SFTP tab opens files. */
function showPicker(pane: Pane): void {
  pane.title.textContent = t("New pane");
  const files = pane.tab.kind === "sftp";
  const card = (label: string, glyph: "server" | "folder", color: string, name: string, detail: string, onclick: () => void) =>
    el(
      "button",
      { type: "button", className: "host-open pick", ariaLabel: label, onclick },
      tile("host-tile", glyph, color),
      el("strong", { textContent: name }),
      el("span", { className: "host-target", textContent: detail }),
    );
  const cards = [...hosts]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((host) =>
      files
        ? card(t("Files of {0}", host.name), "folder", host.color, host.name, `sftp, ${host.user}`, () => startFiles(pane, host))
        : card(t("Terminal on {0}", host.name), "server", host.color, host.name, `ssh, ${host.user}`, () => startTerminal(pane, host)),
    );
  if (files && !PHONE) cards.push(card(t("Local files"), "folder", "grey", t("Local files"), t("this computer"), () => startFiles(pane, null)));
  pane.body.replaceChildren(
    el(
      "div",
      { className: "picker" },
      cards.length > 0 ? el("div", { className: "pick-grid" }, ...cards) : el("p", { className: "hint", textContent: t("No hosts yet.") }),
    ),
  );
}

// ------------------------------------------------------------- history

/** Commands run from this window's terminals, most recent first, by host identifier. Kept in memory only. */
const typedCommands = new Map<string, string[]>();

function remember(hostId: string, command: string): void {
  const known = typedCommands.get(hostId) ?? [];
  typedCommands.set(hostId, [command, ...known.filter((each) => each !== command)].slice(0, 500));
  for (const tab of tabs) for (const other of panesOf(tab)) if (other.host?.id === hostId) other.history?.dispatchEvent(new Event("typed"));
}

/**
 * Called when Enter is pressed: notes the command on the line of the cursor, read from the screen so that
 * completed and recalled commands are seen as run. The remote history file only gets them when the shell exits.
 */
// Limitation: the command is what follows the first `$`, `#`, `%`, `>` or `❯` and a space. A line without such a prompt
// (a password, a program's own input) is ignored; an unusual prompt hides its commands until the shell writes its history.
function noteCommand(pane: Pane): void {
  const buffer = pane.term?.buffer.active;
  if (!buffer || !pane.host || buffer.type !== "normal") return;
  let row = buffer.baseY + buffer.cursorY;
  while (row > 0 && buffer.getLine(row)?.isWrapped) row--;
  let line = buffer.getLine(row)?.translateToString(true) ?? "";
  while (buffer.getLine(++row)?.isWrapped) line += buffer.getLine(row)!.translateToString(true);
  const command = /^[^$#%>❯]*[$#%>❯]\s(.*)$/.exec(line)?.[1].trim();
  if (command) remember(pane.host.id, command);
}

/** A saved command. `name` may be empty: the command is then its own label. */
interface Snippet {
  name: string;
  command: string;
}
// In localStorage, like the settings: shared by every window, whatever the host.
const SNIPPETS = "amarre.snippets";

function snippets(): Snippet[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(SNIPPETS) ?? "[]");
    return Array.isArray(stored) ? stored.filter((each) => typeof each?.name === "string" && typeof each?.command === "string" && each.command !== "") : [];
  } catch {
    return [];
  }
}

/** Saves `command` as a snippet; one with the same command is replaced. */
function saveSnippet(name: string, command: string): void {
  localStorage.setItem(SNIPPETS, JSON.stringify([...snippets().filter((each) => each.command !== command), { name, command }]));
}

/**
 * Side panel of a terminal, in two lists: the history (commands run in this window's terminals, then the account's
 * past ones) and the snippets. A click types a command at the prompt; the options below run it at once, or send it
 * to every terminal of the tab.
 */
async function toggleHistory(pane: Pane): Promise<void> {
  if (pane.history) {
    pane.history.remove();
    pane.history = null;
    pane.term?.focus();
    return;
  }
  if (pane.host === null || pane.term === null) return;
  const hostId = pane.host.id;
  let mode: "history" | "snippets" = "history";
  let commands: string[] = [];
  let note = t("Loading history");

  const filter = el("input", { type: "search", placeholder: t("Filter"), ariaLabel: t("Filter commands") });
  const list = el("div", { className: "history-list" });
  const option = (text: string) => {
    const input = el("input", { type: "checkbox", className: "switch" });
    return [input, el("label", { className: "history-option" }, input, text)] as const;
  };
  const [runNow, runLabel] = option(t("Run at once"));
  const [everywhere, everywhereLabel] = option(t("All terminals of this tab"));
  const send = (command: string) => {
    for (const target of everywhere.checked ? panesOf(pane.tab) : [pane]) {
      if (target.sessionId === null || target.term === null) continue;
      // Without "Run at once", no line ending: the command waits at the prompt to be edited or run.
      invoke("ssh_write", { id: target.sessionId, data: runNow.checked ? `${command}\r` : command });
      if (runNow.checked && target.host) remember(target.host.id, command);
    }
    pane.term?.focus();
  };

  const name = el("input", { placeholder: t("Name (optional)"), ariaLabel: t("Snippet name"), maxLength: 60 });
  const command = el("input", { placeholder: t("Command"), ariaLabel: t("Snippet command"), required: true, spellcheck: false });
  const submit = el("button", { type: "submit" });
  const cancel = el("button", { type: "button", textContent: t("Cancel") });
  const add = el("form", { className: "snippet-add" }, name, command, submit, cancel);
  /** Command of the snippet being edited in the form; `null` when the form adds a new one. */
  let editing: string | null = null;
  const edit = (snippet: Snippet | null) => {
    editing = snippet?.command ?? null;
    name.value = snippet?.name ?? "";
    command.value = snippet?.command ?? "";
    submit.textContent = snippet ? t("Save changes") : t("Save snippet");
    cancel.hidden = snippet === null;
    if (snippet) command.focus();
  };
  cancel.addEventListener("click", () => edit(null));
  edit(null);
  add.addEventListener("submit", (event) => {
    event.preventDefault();
    const changed = { name: name.value.trim(), command: command.value.trim() };
    if (changed.command === "") return;
    if (editing === null) {
      saveSnippet(changed.name, changed.command);
    } else {
      // Edited in place: it keeps its rank, and takes the place of another snippet that had the new command.
      const others = snippets().filter((each) => each.command !== changed.command || each.command === editing);
      localStorage.setItem(SNIPPETS, JSON.stringify(others.map((each) => (each.command === editing ? changed : each))));
    }
    edit(null);
    render();
  });

  const modes = el("div", { className: "segmented", role: "group", ariaLabel: t("List") });
  const render = () => {
    modes.replaceChildren(
      ...(["history", "snippets"] as const).map((each) =>
        el("button", {
          type: "button",
          textContent: each === "history" ? t("History") : t("Snippets"),
          ariaPressed: String(mode === each),
          onclick: () => {
            mode = each;
            render();
          },
        }),
      ),
    );
    add.hidden = mode === "history";
    const typed = filter.value.trim().toLowerCase();
    const empty = (text: string) => list.replaceChildren(el("p", { className: "hint", textContent: text }));
    if (mode === "snippets") {
      const shown = snippets().filter((each) => `${each.name}\n${each.command}`.toLowerCase().includes(typed));
      if (shown.length === 0) return empty(typed ? t("No snippet matches.") : t("No snippets yet. Save a command below, or right-click one in the history."));
      return list.replaceChildren(
        ...shown.map((each) =>
          el(
            "div",
            { className: "snippet-row" },
            el("button", { type: "button", textContent: each.name || each.command, title: each.command, onclick: () => send(each.command) }),
            iconButton(t("Edit snippet {0}", each.name || each.command), "pencil", () => edit(each)),
            iconButton(t("Delete snippet {0}", each.name || each.command), "trash", () => {
              localStorage.setItem(SNIPPETS, JSON.stringify(snippets().filter((other) => other.command !== each.command)));
              if (editing === each.command) edit(null);
              render();
            }),
          ),
        ),
      );
    }
    const recent = typedCommands.get(hostId) ?? [];
    const shown = [...recent, ...commands.filter((each) => !recent.includes(each))].filter((each) => each.toLowerCase().includes(typed));
    if (note || shown.length === 0) return empty(note || t("No commands."));
    list.replaceChildren(
      ...shown.map((each) =>
        el("button", {
          type: "button",
          textContent: each,
          title: each,
          onclick: () => send(each),
          oncontextmenu: (event: MouseEvent) => contextMenu(event, [[t("Save as snippet"), () => saveSnippet("", each)]]),
        }),
      ),
    );
  };

  const panel = (pane.history = el("aside", { className: "history" }, modes, filter, list, add, runLabel, everywhereLabel));
  pane.body.append(panel);
  filter.addEventListener("input", render);
  panel.addEventListener("typed", render);
  render();
  try {
    commands = await withLogin(hostId, (login) => invoke<string[]>("ssh_history", { hostId, ...login }));
    note = "";
  } catch (error) {
    // The commands of this window stay available without the remote file.
    note = typedCommands.has(hostId) ? "" : describe(error as ConnectError);
  }
  render();
}

function startFiles(pane: Pane, host: Host | null, path?: string): void {
  pane.host = host;
  pane.files = mountFiles(pane.body, {
    host,
    path,
    askTrust: (fingerprint, address) => askTrust(host!, fingerprint, address),
    askQuestions: (asked) => askQuestions(host!, asked as Extract<ConnectError, { kind: "interactive" }>),
    describe: (error) => describe(error as ConnectError),
    onState: (state, why, again) => {
      if (again) return retrySoon(pane, pane.attempt, why!);
      if (state === "connected") pane.attempt = 0;
      setState(pane, state, why);
    },
  });
  pane.title.textContent = paneName(pane);
  updateTab(pane.tab);
}

/** To refit a terminal whose font changed. */
const fits = new WeakMap<Terminal, FitAddon>();

/** `session`: absent connects; a number takes over that live session; null shows a terminal already disconnected. */
function startTerminal(pane: Pane, host: Host, session?: number | null): void {
  // allowProposedApi: the search addon marks its matches with decorations.
  const term = new Terminal({ cursorBlink: true, allowProposedApi: true, ...terminalOptions() });
  const fit = new FitAddon();
  const search = new SearchAddon();
  term.loadAddon(fit);
  term.loadAddon(search);
  fits.set(term, fit);
  const screen = el("div", { className: "screen" });
  pane.body.replaceChildren(screen);
  pane.el.querySelector<HTMLElement>(".leaf-history")!.hidden = false;
  pane.el.querySelector<HTMLElement>(".leaf-find")!.hidden = false;
  pane.find = () => openSearch(term, search, screen);
  term.open(screen);
  touchTerminal(term, screen);
  if (screen.offsetParent !== null) fit.fit();

  pane.host = host;
  pane.term = term;
  pane.title.textContent = host.name;
  // Follows any size change: window, moved divider, tab shown again.
  pane.observer = new ResizeObserver(() => {
    if (screen.offsetParent !== null) fit.fit();
  });
  pane.observer.observe(screen);

  term.onData((typed) => {
    const data = withModifiers(typed);
    if (data === "\r") noteCommand(pane);
    if (pane.sessionId !== null) invoke("ssh_write", { id: pane.sessionId, data });
    else if (data === "\r" && !pane.connecting) connect(pane);
  });
  term.onResize(({ cols, rows }) => {
    if (pane.sessionId !== null) invoke("ssh_resize", { id: pane.sessionId, cols, rows });
  });
  term.attachCustomKeyEventHandler((event) => {
    if (event.type !== "keydown" || !event.ctrlKey) return true;
    const key = event.key.toLowerCase();
    if (key === "f" && event.shiftKey) {
      event.preventDefault();
      pane.find?.();
      return false;
    }
    // Ctrl+C copies when there is a selection, otherwise it goes to the server (interrupt).
    if (key === "c" && term.hasSelection()) {
      navigator.clipboard.writeText(term.getSelection());
      term.clearSelection();
      return false;
    }
    // Ctrl+V: xterm leaves it alone, the web view's native paste does the rest.
    return key !== "v";
  });

  updateTab(pane.tab);
  term.focus();
  if (session === undefined) connect(pane);
  else if (session !== null) attach(pane, session);
  else {
    setState(pane, "closed");
    note(pane, t("Disconnected"));
  }
}

/** Search bar over the top right corner of a terminal. Enter and Shift+Enter walk the matches, Escape closes. */
function openSearch(term: Terminal, search: SearchAddon, screen: HTMLElement): void {
  const open = screen.querySelector<HTMLInputElement>(".term-search input");
  if (open) return open.select();
  const input = el("input", { placeholder: t("Find"), ariaLabel: t("Find in terminal"), spellcheck: false });
  const count = el("span", { className: "term-search-count", role: "status" });
  const options = () => {
    const [match, active] = matchColours();
    return { decorations: { matchBackground: match, matchOverviewRuler: match, activeMatchBackground: active, activeMatchColorOverviewRuler: active } };
  };
  const find = (back: boolean) => (back ? search.findPrevious(input.value, options()) : search.findNext(input.value, options()));
  const results = search.onDidChangeResults(({ resultIndex, resultCount }) => {
    count.textContent = input.value === "" ? "" : resultCount === 0 ? t("No results") : t("{0} of {1}", resultIndex + 1, resultCount);
  });
  const close = () => {
    results.dispose();
    search.clearDecorations();
    bar.remove();
    term.focus();
  };
  input.addEventListener("input", () => search.findNext(input.value, { ...options(), incremental: true }));
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") find(event.shiftKey);
    else if (event.key === "Escape") close();
    else return;
    event.preventDefault();
  });
  const bar = el(
    "div",
    { className: "term-search", role: "search" },
    input,
    count,
    iconButton(t("Previous match (Shift+Enter)"), "previous", () => find(true)),
    iconButton(t("Next match (Enter)"), "chevron", () => find(false)),
    iconButton(t("Close search (Escape)"), "close", close),
  );
  screen.append(bar);
  input.focus();
}

function disposePane(pane: Pane): void {
  stopRetry(pane);
  if (pane.ticker !== null) clearTimeout(pane.ticker);
  if (pane.sessionId !== null) invoke("ssh_close", { id: pane.sessionId });
  pane.files?.dispose();
  pane.observer?.disconnect();
  pane.term?.dispose();
  paneByEl.delete(pane.el);
  countSessions();
}

// --------------------------------------------------------------- splits

function gutter(): HTMLElement {
  const bar = el("div", { className: "gutter" });
  bar.addEventListener("pointerdown", (down) => {
    const before = bar.previousElementSibling as HTMLElement;
    const after = bar.nextElementSibling as HTMLElement;
    const horizontal = bar.parentElement!.dataset.direction === "row";
    const size = (node: HTMLElement) => (horizontal ? node.offsetWidth : node.offsetHeight);
    const position = (event: PointerEvent) => (horizontal ? event.clientX : event.clientY);
    const start = size(before);
    const total = start + size(after);
    const grow = Number(before.style.flexGrow) + Number(after.style.flexGrow);
    const origin = position(down);

    const move = (event: PointerEvent) => {
      const wanted = start + position(event) - origin;
      const share = Math.min(Math.max(wanted, MIN_PANE), total - MIN_PANE) / total;
      before.style.flexGrow = String(grow * share);
      after.style.flexGrow = String(grow * (1 - share));
    };
    const stop = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
      document.body.classList.remove("dragging");
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
    document.body.classList.add("dragging");
    down.preventDefault();
  });
  return bar;
}

/** Lines up nodes (panes or splits) in equal shares, separated by draggable dividers. */
function splitOf(direction: Direction, nodes: HTMLElement[]): HTMLElement {
  const split = el("div", { className: "split" });
  split.dataset.direction = direction;
  split.style.flexGrow = "1";
  for (const [index, node] of nodes.entries()) {
    node.style.flexGrow = "1";
    if (index > 0) split.append(gutter());
    split.append(node);
  }
  return split;
}

function clearMax(tab: Tab): void {
  tab.root.classList.remove("maximized");
  for (const pane of panesOf(tab)) pane.el.classList.remove("max");
}

function toggleMax(pane: Pane): void {
  const enlarge = !pane.el.classList.contains("max");
  clearMax(pane.tab);
  pane.el.classList.toggle("max", enlarge);
  pane.tab.root.classList.toggle("maximized", enlarge);
  pane.term?.focus();
}

function splitPane(pane: Pane, direction: Direction): void {
  clearMax(pane.tab);
  const fresh = createPane(pane.tab);
  const parent = pane.el.parentElement!;
  if (parent.dataset.direction === direction) {
    // Same direction as the parent split: the pane shares its place with the new one.
    const half = String(Number(pane.el.style.flexGrow) / 2);
    pane.el.style.flexGrow = fresh.el.style.flexGrow = half;
    pane.el.after(gutter(), fresh.el);
  } else {
    const split = splitOf(direction, []);
    split.style.flexGrow = pane.el.style.flexGrow;
    pane.el.replaceWith(split);
    pane.el.style.flexGrow = "1";
    split.append(pane.el, gutter(), fresh.el);
  }
  showPicker(fresh);
  focusPane(fresh);
}

function closePane(pane: Pane): void {
  const tab = pane.tab;
  const parent = pane.el.parentElement!;
  if (parent === tab.root) return closeTab(tab);

  if (pane.el.classList.contains("max")) clearMax(tab);
  disposePane(pane);
  (pane.el.previousElementSibling ?? pane.el.nextElementSibling)!.remove(); // the neighbouring divider
  pane.el.remove();
  if (parent.children.length === 1) {
    // A split with a single occupant has no reason to stay: the occupant takes its place.
    const only = parent.firstElementChild as HTMLElement;
    only.style.flexGrow = parent.style.flexGrow;
    parent.replaceWith(only);
  }
  if (tab.focused === pane) {
    tab.focused = null;
    const next = panesOf(tab)[0];
    focusPane(next);
    next.term?.focus();
  }
  updateTab(tab);
}

/** Arranges all the panes of the tab in columns, or in two rows; fills up with empty panes. */
function arrange(tab: Tab, layout: "columns" | "grid"): void {
  clearMax(tab);
  const existing = panesOf(tab);
  const fresh: Pane[] = [];
  while (existing.length + fresh.length < (layout === "grid" ? 4 : 2)) fresh.push(createPane(tab));
  const nodes = [...existing, ...fresh].map((pane) => pane.el);
  const perRow = layout === "grid" ? Math.ceil(nodes.length / 2) : nodes.length;
  const rows = [nodes.slice(0, perRow), nodes.slice(perRow)]
    .filter((row) => row.length > 0)
    .map((row) => splitOf("row", row));
  tab.root.replaceChildren(rows.length === 1 ? rows[0] : splitOf("column", rows));
  for (const pane of fresh) showPicker(pane);
  updateTab(tab);
}

// ------------------------------------------------------------------ tabs

// ------------------------------------------------- tab order and groups

/** Same hues as the host tiles: dark enough for white text on the group chip. */
const GROUP_COLORS = ["#1a73b8", "#ce0056", "#0b6e4a", "#a85400", "#512da8", "#006d7d", "#b3261e", "#565a72"];
const tabByHandle = new Map<HTMLElement, Tab>();
let groupsMade = 0;
/** True from the first real move of a drag until just after its release: the release must not count as a click. */
let dragged = false;

const membersOf = (group: Group) => tabs.filter((tab) => tab.group === group);

/** The tab bar is rebuilt from `tabs`: a chip opens each group, whose tabs always sit side by side. */
function renderTabBar(): void {
  const nodes: HTMLElement[] = [];
  let previous: Group | null = null;
  for (const tab of tabs) {
    if (tab.group !== null && tab.group !== previous) nodes.push(groupChip(tab.group));
    previous = tab.group;
    tab.handle.hidden = tab.group?.collapsed ?? false;
    tab.handle.style.setProperty("--group", tab.group?.color ?? "transparent");
    nodes.push(tab.handle);
  }
  tabBar.replaceChildren(...nodes);
  saveSoon();
}

function groupChip(group: Group): HTMLElement {
  const members = membersOf(group);
  const chip = el("button", {
    type: "button",
    className: "tab-group",
    textContent: group.collapsed ? `${group.name} ${members.length}` : group.name,
    title: group.collapsed ? t("Show the tabs of this group") : t("Hide the tabs of this group"),
    onclick: () => {
      if (dragged) return;
      group.collapsed = !group.collapsed;
      renderTabBar();
    },
  });
  chip.style.setProperty("--group", group.color);
  chip.addEventListener("pointerdown", (down) => startDrag(down, members, true));
  chip.addEventListener("contextmenu", (event) =>
    contextMenu(event, [
      [t("Rename group"), () => renameGroup(group, chip)],
      [t("Ungroup"), () => regroup(members, null)],
      ...sendItems(members),
      [t("Close group"), () => members.forEach(closeTab)],
    ]),
  );
  return chip;
}

function renameGroup(group: Group, chip: HTMLElement): void {
  const input = el("input", { className: "tab-group-name", value: group.name, ariaLabel: t("Group name") });
  chip.replaceWith(input);
  input.select();
  // Rebuilding the bar removes the field, which blurs it: the second call finds it gone.
  const commit = () => {
    if (!input.isConnected) return;
    group.name = input.value.trim() || group.name;
    renderTabBar();
  };
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === "Escape") commit();
  });
  input.addEventListener("blur", commit);
}

/** Last tab of a group, leaving one tab aside. */
function lastOf(group: Group, except?: Tab): Tab | undefined {
  const members = membersOf(group).filter((tab) => tab !== except);
  return members[members.length - 1];
}

/** Puts tabs in a group, after its last tab; or out of theirs, just after it. A group stays in one piece. */
function regroup(moving: Tab[], group: Group | null): void {
  for (const tab of moving) {
    if (tab.group === group) continue;
    const anchor = lastOf(group ?? tab.group!, tab);
    tab.group = group;
    if (anchor === undefined) continue;
    tabs.splice(tabs.indexOf(tab), 1);
    tabs.splice(tabs.indexOf(anchor) + 1, 0, tab);
  }
  renderTabBar();
}

function tabMenu(event: MouseEvent, tab: Tab): void {
  const others = [...new Set(tabs.map((other) => other.group))].filter((group): group is Group => group !== null && group !== tab.group);
  contextMenu(event, [
    [
      t("Add to new group"),
      () => {
        const group: Group = { name: t("Group {0}", groupsMade + 1), color: GROUP_COLORS[groupsMade % GROUP_COLORS.length], collapsed: false };
        groupsMade += 1;
        const at = tabs.indexOf(tab);
        tab.group = group;
        // Stays where it is, unless that would cut another group in two.
        const cut = tabs[at - 1]?.group ?? null;
        if (cut !== null && cut === (tabs[at + 1]?.group ?? null)) {
          tabs.splice(at, 1);
          tabs.splice(tabs.indexOf(lastOf(cut)!) + 1, 0, tab);
        }
        renderTabBar();
      },
    ],
    ...others.map((group): [string, () => void] => [t("Move to {0}", group.name), () => regroup([tab], group)]),
    ...(tab.group !== null ? ([[t("Remove from group"), () => regroup([tab], null)]] as [string, () => void][]) : []),
    ...sendItems([tab]),
    [t("Close tab"), () => closeTab(tab)],
  ]);
}

/**
 * Drags tabs along the bar: one tab, or a whole group by its chip. The order follows the pointer live.
 * A lone tab dropped between two tabs of a group joins it; dragged away from its own group, it leaves it.
 */
function startDrag(down: PointerEvent, moving: Tab[], asGroup: boolean): void {
  // A finger scrolls the bar; its long press opens the menu.
  if (down.button !== 0 || down.pointerType === "touch") return;
  const origin = down.clientX;
  const move = (event: PointerEvent) => {
    if (!dragged && Math.abs(event.clientX - origin) < 6) return;
    if (!dragged) {
      // Keeps receiving the pointer outside the window, to drop tabs on another one.
      try {
        tabBar.setPointerCapture(event.pointerId);
      } catch {
        // No such pointer: the drag simply stays inside the window.
      }
      refreshWindows();
    }
    dragged = true;
    document.body.classList.add("dragging-tabs");
    const over = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>(".tab");
    const target = over ? tabByHandle.get(over) : undefined;
    if (!over || !target || moving.includes(target)) return;
    const box = over.getBoundingClientRect();
    const before = event.clientX < box.left + box.width / 2;
    for (const tab of moving) tabs.splice(tabs.indexOf(tab), 1);
    let at = tabs.indexOf(target) + (before ? 0 : 1);
    if (asGroup && target.group !== null) {
      // A group never lands inside another one: it goes to that group's edge.
      const mates = membersOf(target.group);
      at = before ? tabs.indexOf(mates[0]) : tabs.indexOf(mates[mates.length - 1]) + 1;
    }
    tabs.splice(at, 0, ...moving);
    if (!asGroup) {
      const tab = moving[0];
      const [left, right] = [tabs[at - 1]?.group ?? null, tabs[at + 1]?.group ?? null];
      tab.group = left !== null && left === right ? left : tab.group !== null && (tab.group === left || tab.group === right) ? tab.group : null;
    }
    renderTabBar();
  };
  const stop = (up: PointerEvent) => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", stop);
    document.body.classList.remove("dragging-tabs");
    const outside = up.clientX < 0 || up.clientY < 0 || up.clientX > window.innerWidth || up.clientY > window.innerHeight;
    if (dragged && outside) {
      // Released over another Amarre window: the tabs go there. Anywhere else: a new window opens there.
      const [x, y] = [up.screenX * devicePixelRatio, up.screenY * devicePixelRatio];
      const over = otherWindows.find((other) => x >= other.x && x < other.x + other.width && y >= other.y && y < other.y + other.height);
      sendTabs(moving, over?.label ?? null, { x: up.screenX - 120, y: up.screenY - 16 });
    }
    setTimeout(() => (dragged = false));
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", stop);
}

// ------------------------------------------- moving tabs to another window

/** A tab as another window can rebuild it: its panes and splits, and the live sessions to take over. */
type Shape = { grow: string } & (
  | { direction: Direction; children: Shape[] }
  | { pane: "empty" }
  | { pane: "terminal"; hostId: string; sessionId: number | null }
  | { pane: "files"; hostId: string | null; path: string }
);

interface Moved {
  tabs: { kind: Tab["kind"]; shape: Shape }[];
  group: { name: string; color: string; collapsed?: boolean } | null;
}

interface WindowInfo {
  label: string;
  current: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The other Amarre windows, as of the last look: enough to fill a menu without waiting. */
let otherWindows: WindowInfo[] = [];

async function refreshWindows(): Promise<void> {
  otherWindows = (await invoke<WindowInfo[]>("windows_list")).filter((other) => !other.current);
}

const windowName = (label: string) => (label === "main" ? t("main window") : t("window {0}", label.slice(2)));

function sendItems(moving: Tab[]): [string, () => void][] {
  return [
    [t("Send to new window"), () => sendTabs(moving, null)],
    ...otherWindows.map((other): [string, () => void] => [t("Send to {0}", windowName(other.label)), () => sendTabs(moving, other.label)]),
  ];
}

function shapeOf(node: HTMLElement): Shape {
  const grow = node.style.flexGrow || "1";
  if (node.classList.contains("split")) {
    const children = [...node.children].filter((child) => !child.classList.contains("gutter")).map((child) => shapeOf(child as HTMLElement));
    return { grow, direction: node.dataset.direction as Direction, children };
  }
  const pane = paneByEl.get(node)!;
  if (pane.term !== null && pane.host !== null) return { grow, pane: "terminal", hostId: pane.host.id, sessionId: pane.sessionId };
  if (pane.files !== null) return { grow, pane: "files", hostId: pane.host?.id ?? null, path: pane.files.path() };
  return { grow, pane: "empty" };
}

/** Rebuilds the panes of a moved tab. `after` collects what must wait until they are in the page. */
function build(shape: Shape, tab: Tab, after: (() => void)[], fresh: boolean): HTMLElement {
  if ("direction" in shape) {
    const split = splitOf(
      shape.direction,
      shape.children.map((child) => build(child, tab, after, fresh)),
    );
    after.push(() => (split.style.flexGrow = shape.grow));
    return split;
  }
  const pane = createPane(tab);
  after.push(() => {
    pane.el.style.flexGrow = shape.grow;
    const host = "hostId" in shape ? (hosts.find((known) => known.id === shape.hostId) ?? null) : null;
    if (shape.pane === "terminal" && host !== null) startTerminal(pane, host, fresh ? undefined : shape.sessionId);
    else if (shape.pane === "files" && (host !== null || shape.hostId === null)) startFiles(pane, host, shape.path);
    else showPicker(pane);
  });
  return pane.el;
}

/**
 * Moves tabs to another window (`target`), or to a new one. Terminals keep their session: the other
 * window takes it over, with its recent output. File panes reconnect there, in the same folder.
 */
async function sendTabs(moving: Tab[], target: string | null, at?: { x: number; y: number }): Promise<void> {
  const whole = moving[0].group;
  const keepsGroup = whole !== null && membersOf(whole).length === moving.length && moving.every((tab) => tab.group === whole);
  const moved: Moved = {
    tabs: moving.map((tab) => ({ kind: tab.kind, shape: shapeOf(tab.root.firstElementChild as HTMLElement) })),
    group: keepsGroup ? { name: whole.name, color: whole.color } : null,
  };
  const payload = JSON.stringify(moved);
  if (target === null) await invoke("window_open", { payload, x: at?.x ?? null, y: at?.y ?? null });
  else await invoke("move_offer", { label: target, payload });
  for (const tab of moving) {
    // The sessions now belong to the other window: closing the tab here must not end them.
    for (const pane of panesOf(tab)) pane.sessionId = null;
    closeTab(tab);
  }
  refreshWindows();
  // A secondary window left without tabs has no reason to stay, nor to come back at the next launch.
  if (tabs.length === 0 && !isMain) {
    saving = false;
    clearTimeout(saveTimer);
    await saveNow(true);
    getCurrentWindow().close();
  }
}

/** Opens tabs described by another window, or by the saved session (`fresh`: terminals connect anew). */
function openMoved(moved: Moved, fresh: boolean): void {
  const group: Group | null = moved.group ? { name: moved.group.name, color: moved.group.color, collapsed: moved.group.collapsed ?? false } : null;
  for (const each of moved.tabs) {
    const tab = openTab(null, each.kind);
    for (const pane of panesOf(tab)) disposePane(pane);
    const after: (() => void)[] = [];
    tab.root.replaceChildren(build(each.shape, tab, after, fresh));
    tab.focused = null;
    for (const run of after) run();
    (tab.root.firstElementChild as HTMLElement).style.flexGrow = "1";
    tab.group = group;
    focusPane(panesOf(tab)[0]);
    updateTab(tab);
  }
}

/** Opens here the tabs other windows sent. */
async function adopt(): Promise<void> {
  for (const payload of await invoke<string[]>("move_take")) openMoved(JSON.parse(payload) as Moved, false);
  renderTabBar();
  refreshWindows();
}

// ------------------------------------------- session kept across restarts

const isMain = getCurrentWindow().label === "main";

/** A window's tabs: runs of neighbouring tabs sharing a group (or none), and the tab shown. */
interface Saved {
  chunks: Moved[];
  active: number;
}

/** Nothing is saved before the startup restore is over, nor while the window closes its tabs to quit. */
let saving = false;
let saveTimer = 0;

function snapshot(): Saved {
  const chunks: Moved[] = [];
  let previous: Group | null | undefined;
  for (const tab of tabs) {
    const entry = { kind: tab.kind, shape: shapeOf(tab.root.firstElementChild as HTMLElement) };
    if (tab.group !== null && tab.group === previous) chunks[chunks.length - 1].tabs.push(entry);
    else chunks.push({ tabs: [entry], group: tab.group });
    previous = tab.group;
  }
  return { chunks, active: active === null ? -1 : tabs.indexOf(active) };
}

/** `forget`: this window has nothing to find again at the next launch. */
const saveNow = (forget = false) => invoke("session_save", { state: forget ? null : JSON.stringify(snapshot()) }).catch(() => {});

/** Saved a moment after each change, not only on a clean exit: a killed app still finds its tabs again. */
function saveSoon(): void {
  if (!saving) return;
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => saveNow(!isMain && tabs.length === 0), 400);
}

/** At launch: this window's saved tabs, then (from the main window) the secondary windows that were open. */
async function restore(): Promise<void> {
  try {
    const { own, others } = JSON.parse(await invoke<string>("session_load")) as { own: Saved | null; others: Saved[] };
    for (const chunk of own?.chunks ?? []) openMoved(chunk, true);
    renderTabBar();
    if (own && tabs[own.active]) activate(tabs[own.active]);
    for (const other of others) if (other?.chunks?.length) invoke("window_restore", { state: JSON.stringify(other) }).catch(() => {});
  } catch {
    // Unreadable session file: start without tabs rather than not start.
  }
  saving = true;
}
// Any click or key may have changed tabs, groups, splits or folders.
for (const sign of ["click", "keyup", "pointerup"]) window.addEventListener(sign, saveSoon);

const home = byId("empty");
const homeTab = byId<HTMLButtonElement>("home-tab");

/** Shows the home page (`on`) or the active session. Without an open session, it is always the home page. */
function showHome(on: boolean): void {
  const shown = on || active === null;
  home.hidden = !shown;
  roots.hidden = shown;
  sidebar.classList.toggle("away", !shown);
  homeTab.classList.toggle("active", shown && homeMode === "ssh");
  byId("sftp-tab").classList.toggle("active", shown && homeMode === "sftp");
  for (const tab of tabs) tab.handle.classList.toggle("active", !shown && tab === active);
}

function activate(tab: Tab | null): void {
  active = tab;
  for (const other of tabs) {
    other.root.hidden = other !== tab;
    other.label.ariaSelected = String(other === tab);
  }
  showHome(false);
  tab?.handle.scrollIntoView({ block: "nearest", inline: "nearest" });
  tab?.focused?.term?.focus();
}

function closeTab(tab: Tab): void {
  const index = tabs.indexOf(tab);
  for (const pane of panesOf(tab)) disposePane(pane);
  tabs.splice(index, 1);
  tab.root.remove();
  tabByHandle.delete(tab.handle);
  renderTabBar();
  activate(active === tab ? (tabs[Math.min(index, tabs.length - 1)] ?? null) : active);
}

function openTab(host: Host | null, kind: Tab["kind"] = "ssh"): Tab {
  const label = el("button", { type: "button", className: "tab-select", role: "tab", onclick: () => activate(tab) });
  const close = el("button", { type: "button", className: "tab-close", ariaLabel: t("Close tab"), onclick: () => closeTab(tab) }, icon("close"));
  label.dataset.kind = kind.toUpperCase();
  const tab: Tab = { kind, handle: el("div", { className: "tab" }, tile("tab-tile", kind === "sftp" ? "folder" : "terminal", ""), label, close), label, root: el("div", { className: "tab-root" }), focused: null, group: null };
  tabByHandle.set(tab.handle, tab);
  tab.handle.addEventListener("pointerdown", (down) => {
    if (!(down.target as Element).closest(".tab-close")) startDrag(down, [tab], false);
  });
  tab.handle.addEventListener("contextmenu", (event) => tabMenu(event, tab));
  roots.append(tab.root);
  tabs.push(tab);
  renderTabBar();

  const pane = createPane(tab);
  tab.root.append(pane.el);
  activate(tab);
  focusPane(pane);
  if (host) startTerminal(pane, host);
  else showPicker(pane);
  return tab;
}

/** From the home page: fills the focused empty pane, otherwise opens a new tab. */
function openHost(host: Host): void {
  const target = active?.focused;
  if (target && isEmpty(target)) {
    activate(active);
    startTerminal(target, host);
  } else openTab(host);
}

/** New two-pane tab: the local disk on the left, the host's files on the right. */
function openFiles(host: Host): void {
  const tab = openTab(null, "sftp");
  // The files of a phone are reached by the picker of Android (files.ts), not by a pane.
  if (PHONE) return startFiles(panesOf(tab)[0], host);
  arrange(tab, "columns");
  const [left, right] = panesOf(tab);
  startFiles(left, null);
  startFiles(right, host);
}

function layout(kind: "columns" | "grid"): void {
  const tab = active ?? openTab(null);
  activate(tab);
  arrange(tab, kind);
}

/** SFTP tab: the local disk on the left, a server to pick on the right. */
function openLocalFiles(): void {
  const tab = openTab(null, "sftp");
  arrange(tab, "columns");
  startFiles(panesOf(tab)[0], null);
}

/** Hosts and SFTP share the home page; only what a click on a host opens differs. Nothing opens until then. */
function showHomeAs(mode: "ssh" | "sftp", section: Section = "hosts"): void {
  homeMode = mode;
  home.dataset.mode = mode;
  showSection(section);
  showHome(true);
}

homeTab.addEventListener("click", () => showHomeAs("ssh"));

/** Next (1) or previous (-1) tab in the order of the bar, wrapping around. From the home page: the first or the last. */
function cycleTab(step: 1 | -1): void {
  const shown = [...tabBar.querySelectorAll<HTMLElement>(".tab")].filter((handle) => handle.offsetParent !== null);
  if (shown.length === 0) return;
  const at = home.hidden && active ? shown.indexOf(active.handle) : -1;
  activate(tabByHandle.get(shown[at < 0 ? (step > 0 ? 0 : shown.length - 1) : (at + step + shown.length) % shown.length]) ?? null);
}

// Keyboard shortcuts, wherever the focus is. Ctrl+Shift and Ctrl+Tab: combinations a shell does not use.
// Caught before the terminal, so that none of them reaches the server. The list shown in Settings is in settings.ts.
window.addEventListener(
  "keydown",
  (event) => {
    if (!event.ctrlKey || event.altKey || document.querySelector("dialog[open]")) return;
    const key = event.key.toLowerCase();
    const pane = home.hidden ? (active?.focused ?? null) : null;
    const run =
      key === "tab"
        ? () => cycleTab(event.shiftKey ? -1 : 1)
        : !event.shiftKey
          ? null
          : key === "t"
            ? () => {
                showHomeAs("ssh");
                byId("search").focus();
              }
            : !pane
              ? null
              : key === "d"
                ? () => splitPane(pane, "row")
                : key === "e"
                  ? () => splitPane(pane, "column")
                  : key === "w"
                    ? () => closePane(pane)
                    : null;
    if (!run) return;
    event.preventDefault();
    event.stopPropagation();
    run();
  },
  true,
);
byId("sftp-tab").addEventListener("click", () => showHomeAs("sftp"));
byId("win-min").addEventListener("click", () => getCurrentWindow().minimize());
byId("win-max").addEventListener("click", () => getCurrentWindow().toggleMaximize());
byId("win-close").addEventListener("click", async () => {
  if (saving) {
    clearTimeout(saveTimer);
    // The last window closing is the app quitting: its tabs come back. A secondary window closed while others stay is gone for good.
    const last = (await invoke<WindowInfo[]>("windows_list")).length === 1;
    await saveNow(!isMain && !last);
    saving = false;
  }
  // With several windows the app lives on: this window's sessions must not be left running.
  for (const tab of [...tabs]) closeTab(tab);
  getCurrentWindow().close();
});
window.addEventListener("focus", refreshWindows);
listen("adopt", adopt);

byId("layout-columns").addEventListener("click", () => layout("columns"));
byId("layout-grid").addEventListener("click", () => layout("grid"));

mountKeyBar(() => active?.focused?.term);
mountBackButton(() => {
  const inSession = home.hidden === true;
  if (inSession) showHome(true);
  return inSession;
});
hideBrowser();
customTips();
document.querySelectorAll("select").forEach(customSelect);
customSuggest(field.group);
// Tabs sent to this window are opened once its hosts are known.
onTheme(() => {
  for (const tab of tabs) {
    for (const { term } of panesOf(tab)) {
      if (!term) continue;
      Object.assign(term.options, terminalOptions());
      // A hidden terminal is refitted by its observer when it shows again.
      if (term.element?.offsetParent) fits.get(term)?.fit();
    }
  }
});
refreshKeys().then(refreshHosts).then(restore).then(adopt);
