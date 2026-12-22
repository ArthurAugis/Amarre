/**
 * Tunnels page: port forwarding, as `ssh -L`, `ssh -R` and `ssh -D`.
 * The definitions are kept in localStorage; which ones run is known by the Rust side, shared by every window.
 */
import { listen } from "@tauri-apps/api/event";

import { invoke } from "./backend";
import { el, icon, iconButton } from "./dom";
import { t } from "./i18n";
import { keepAlive } from "./touch";

type Kind = "local" | "remote" | "dynamic";

/**
 * `localPort` is always on this computer, `remotePort` always on the host's side:
 * - local: `localPort` listens here and leads to `remoteHost:remotePort`, reached from the host;
 * - remote: `remotePort` listens on the host and leads to `localPort` here;
 * - dynamic: `localPort` is a SOCKS proxy, the rest is unused.
 */
export type Tunnel = {
  id: string;
  hostId: string;
  localPort: number;
  remoteHost: string;
  remotePort: number;
  /** Absent in tunnels saved before the other kinds existed: local. */
  kind?: Kind;
  /** Started with the application. */
  auto?: boolean;
};
type HostRef = { id: string; name: string };

const KEY = "amarre.tunnels";

const KINDS: [Kind, string][] = [
  ["local", t("Local: a port here leads to the host's side (-L)")],
  ["remote", t("Remote: a port of the host leads here (-R)")],
  ["dynamic", t("SOCKS proxy: a port here, any destination (-D)")],
];

function stored(): Tunnel[] {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/** Tunnels as they go into an export file. */
export const savedTunnels = stored;

/** Adds the tunnels of an import file; one already here (same identifier) is replaced. Returns how many came in. */
export function importTunnels(incoming: Tunnel[]): number {
  const kept = stored().filter((each) => !incoming.some((other) => other.id === each.id));
  if (incoming.length > 0) localStorage.setItem(KEY, JSON.stringify([...kept, ...incoming]));
  return incoming.length;
}

/** What a connection is tried again with, once the user trusted the host or answered its questions. */
export interface Login {
  trustFingerprint: string | null;
  answers: string[];
}

/**
 * Builds the page in `root`; returns what redraws it (the hosts changed, the page is shown).
 * `autoStart`: this window starts the tunnels marked for it (one window only must, the main one).
 * `login`: runs a connection to a host, asking the user what the host requires (trust, codes).
 */
export function mountTunnels(
  root: HTMLElement,
  count: HTMLElement,
  hosts: () => HostRef[],
  describe: (error: unknown) => string,
  autoStart: boolean,
  login: <T>(hostId: string, attempt: (login: Login) => Promise<T>) => Promise<T>,
): () => void {
  let running = new Set<string>();
  const starting = new Set<string>();
  const list = el("div");
  const message = el("p", { className: "hint error", role: "alert" });

  const host = el("select", { ariaLabel: t("Host") });
  const kind = el("select", { ariaLabel: t("Kind of tunnel") }, ...KINDS.map(([value, textContent]) => el("option", { value, textContent })));
  const port = () => el("input", { type: "number", min: "1", max: "65535", required: true });
  const localPort = port();
  const remoteHost = el("input", { value: "localhost" });
  const remotePort = port();
  const auto = el("input", { type: "checkbox" });
  // The wording follows the kind: the same three fields do not mean the same thing for each.
  const localText = el("span");
  const remoteText = el("span");
  const remoteHostLabel = el("label", {}, t("Destination, as seen from the host "), remoteHost);
  const remotePortLabel = el("label", {}, remoteText, remotePort);
  const formTitle = el("h2", { textContent: t("New tunnel") });
  const form = el(
    "form",
    { className: "fields tunnel-add", autocomplete: "off" },
    el("label", { className: "wide" }, t("Through host "), host),
    el("label", { className: "wide" }, t("Kind "), kind),
    el("label", { className: "wide" }, localText, localPort),
    remoteHostLabel,
    remotePortLabel,
    el("label", { className: "wide tunnel-auto" }, auto, t("Start with Amarre")),
    el("button", { type: "submit", className: "wide", textContent: t("Add tunnel") }),
  );
  function syncKind(): void {
    const chosen = kind.value as Kind;
    localText.textContent = { local: t("Local port, on this computer "), remote: t("Port of this computer that receives "), dynamic: t("SOCKS port, on this computer ") }[chosen];
    remoteText.textContent = chosen === "remote" ? t("Port opened on the host ") : t("Destination port ");
    remoteHostLabel.hidden = chosen !== "local";
    remotePortLabel.hidden = chosen === "dynamic";
    remotePortLabel.className = chosen === "remote" ? "wide" : "";
    remoteHost.required = chosen === "local";
    remotePort.required = chosen !== "dynamic";
  }
  kind.addEventListener("change", syncKind);
  syncKind();

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const chosen = kind.value as Kind;
    const tunnel: Tunnel = {
      id: crypto.randomUUID(),
      hostId: host.value,
      kind: chosen,
      localPort: localPort.valueAsNumber,
      remoteHost: chosen === "local" ? remoteHost.value.trim() : "",
      remotePort: chosen === "dynamic" ? 0 : remotePort.valueAsNumber,
      auto: auto.checked,
    };
    localStorage.setItem(KEY, JSON.stringify([...stored(), tunnel]));
    localPort.value = remotePort.value = "";
    remoteHost.value = "localhost";
    auto.checked = false;
    render();
  });

  /** The port a tunnel is known by: the one that listens. */
  const listening = (tunnel: Tunnel) => (tunnel.kind === "remote" ? tunnel.remotePort : tunnel.localPort);

  /** `asking`: false for the tunnels started with the app, which must not open a dialog nobody asked for. */
  async function start(tunnel: Tunnel, asking = true): Promise<void> {
    starting.add(tunnel.id);
    render();
    const run = (extra?: Login) => invoke<void>("tunnel_start", { ...tunnel, ...extra });
    try {
      await (asking ? login(tunnel.hostId, run) : run());
    } catch (error) {
      message.textContent = t("Port {0}: {1}.", listening(tunnel), describe(error));
    }
    starting.delete(tunnel.id);
    render();
  }

  function toggle(tunnel: Tunnel): Promise<void> {
    message.textContent = "";
    return running.has(tunnel.id) ? invoke<void>("tunnel_stop", { id: tunnel.id }) : start(tunnel);
  }

  function row(tunnel: Tunnel): HTMLElement {
    const on = running.has(tunnel.id);
    const via = hosts().find((each) => each.id === tunnel.hostId)?.name ?? t("deleted host");
    const tile = el("span", { className: "host-tile" }, icon("link"));
    tile.dataset.color = on ? "green" : "grey";
    const state = starting.has(tunnel.id) ? t("connecting") : on ? t("running") : t("stopped");
    const [name, route] =
      tunnel.kind === "remote"
        ? [`${via}:${tunnel.remotePort}`, t("to localhost:{0} on this computer", tunnel.localPort)]
        : tunnel.kind === "dynamic"
          ? [`localhost:${tunnel.localPort}`, t("SOCKS proxy via {0}", via)]
          : [`localhost:${tunnel.localPort}`, t("to {0}:{1} via {2}", tunnel.remoteHost, tunnel.remotePort, via)];
    const switcher = el("button", { type: "button", className: "tunnel-toggle", textContent: on ? t("Stop") : t("Start"), onclick: () => toggle(tunnel) });
    switcher.disabled = starting.has(tunnel.id);
    const autoSwitch = el("button", {
      type: "button",
      className: "tunnel-toggle",
      textContent: t("Auto"),
      title: tunnel.auto ? t("Starts with Amarre: click to start it by hand only") : t("Click to start this tunnel with Amarre"),
      ariaPressed: String(tunnel.auto === true),
      onclick: () => {
        localStorage.setItem(KEY, JSON.stringify(stored().map((each) => (each.id === tunnel.id ? { ...each, auto: !tunnel.auto } : each))));
        render();
      },
    });
    // Two clicks to delete: the first one asks for confirmation.
    const remove = iconButton(t("Delete the tunnel on port {0}", listening(tunnel)), "trash", async () => {
      if (!remove.classList.contains("confirm")) {
        remove.classList.add("confirm");
        remove.title = t("Click again to delete this tunnel");
        return;
      }
      await invoke("tunnel_stop", { id: tunnel.id });
      localStorage.setItem(KEY, JSON.stringify(stored().filter((each) => each.id !== tunnel.id)));
      render();
    });
    return el(
      "div",
      { className: "host tunnel" },
      el("div", { className: "host-open" }, tile, el("strong", { textContent: name }), el("span", { className: "host-target", textContent: `${route}, ${state}` })),
      switcher,
      autoSwitch,
      remove,
    );
  }

  function render(): void {
    const tunnels = stored();
    keepAlive("tunnels", running.size);
    count.textContent = running.size > 0 ? String(running.size) : "";
    list.className = tunnels.length > 0 ? "host-grid" : "";
    list.replaceChildren(...(tunnels.length > 0 ? tunnels.map(row) : [el("p", { className: "hint", textContent: t("No tunnels yet.") })]));

    const known = hosts();
    const kept = host.value;
    host.replaceChildren(...known.map((each) => el("option", { value: each.id, textContent: each.name })));
    if (known.some((each) => each.id === kept)) host.value = kept;
    formTitle.hidden = form.hidden = known.length === 0;
  }

  root.replaceChildren(
    el("h2", { textContent: t("Tunnels") }),
    el("p", {
      className: "hint",
      textContent:
        t("A tunnel forwards a port through a host, like ssh -L, -R and -D. It stays open until stopped or until Amarre closes; marked Auto, it starts again with Amarre."),
    }),
    message,
    list,
    formTitle,
    form,
  );

  listen<{ running: string[]; lost: string | null }>("tunnels", ({ payload }) => {
    running = new Set(payload.running);
    const lost = stored().find((each) => each.id === payload.lost);
    if (lost) message.textContent = t("Port {0}: connection lost, tunnel stopped.", listening(lost));
    render();
  });
  // Another window added or deleted a tunnel.
  window.addEventListener("storage", (event) => event.key === KEY && render());
  invoke<string[]>("tunnel_running").then((ids) => {
    running = new Set(ids);
    render();
    if (autoStart) for (const tunnel of stored()) if (tunnel.auto && !running.has(tunnel.id)) start(tunnel, false);
  });
  render();
  return render;
}
