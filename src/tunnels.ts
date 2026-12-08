/**
 * Tunnels page: local port forwarding, as `ssh -L`.
 * The definitions are kept in localStorage; which ones run is known by the Rust side, shared by every window.
 */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import { el, icon, iconButton } from "./dom";

export type Tunnel = { id: string; hostId: string; localPort: number; remoteHost: string; remotePort: number };
type HostRef = { id: string; name: string };

const KEY = "amarre.tunnels";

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

/** Builds the page in `root`; returns what redraws it (the hosts changed, the page is shown). */
export function mountTunnels(root: HTMLElement, count: HTMLElement, hosts: () => HostRef[], describe: (error: unknown) => string): () => void {
  let running = new Set<string>();
  const starting = new Set<string>();
  const list = el("div");
  const message = el("p", { className: "hint error", role: "alert" });

  const host = el("select", { ariaLabel: "Host" });
  const port = (label: string) => el("input", { type: "number", min: "1", max: "65535", required: true, ariaLabel: label });
  const localPort = port("Local port");
  const remoteHost = el("input", { required: true, value: "localhost", ariaLabel: "Destination address" });
  const remotePort = port("Destination port");
  const formTitle = el("h2", { textContent: "New tunnel" });
  const form = el(
    "form",
    { className: "fields tunnel-add", autocomplete: "off" },
    el("label", { className: "wide" }, "Through host ", host),
    el("label", { className: "wide" }, "Local port, on this computer ", localPort),
    el("label", {}, "Destination, as seen from the host ", remoteHost),
    el("label", {}, "Destination port ", remotePort),
    el("button", { type: "submit", className: "wide", textContent: "Add tunnel" }),
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const tunnel: Tunnel = {
      id: crypto.randomUUID(),
      hostId: host.value,
      localPort: localPort.valueAsNumber,
      remoteHost: remoteHost.value.trim(),
      remotePort: remotePort.valueAsNumber,
    };
    localStorage.setItem(KEY, JSON.stringify([...stored(), tunnel]));
    localPort.value = remotePort.value = "";
    remoteHost.value = "localhost";
    render();
  });

  async function toggle(tunnel: Tunnel): Promise<void> {
    message.textContent = "";
    if (running.has(tunnel.id)) return invoke<void>("tunnel_stop", { id: tunnel.id });
    starting.add(tunnel.id);
    render();
    try {
      await invoke("tunnel_start", tunnel);
    } catch (error) {
      const reason = (error as { kind?: string }).kind === "unknownHost" ? "host not trusted yet. Open a terminal on it once, then start the tunnel" : describe(error);
      message.textContent = `Port ${tunnel.localPort}: ${reason}.`;
    }
    starting.delete(tunnel.id);
    render();
  }

  function row(tunnel: Tunnel): HTMLElement {
    const on = running.has(tunnel.id);
    const via = hosts().find((each) => each.id === tunnel.hostId)?.name ?? "deleted host";
    const tile = el("span", { className: "host-tile" }, icon("link"));
    tile.dataset.color = on ? "green" : "grey";
    const state = starting.has(tunnel.id) ? "connecting" : on ? "running" : "stopped";
    const switcher = el("button", { type: "button", className: "tunnel-toggle", textContent: on ? "Stop" : "Start", onclick: () => toggle(tunnel) });
    switcher.disabled = starting.has(tunnel.id);
    // Two clicks to delete: the first one asks for confirmation.
    const remove = iconButton(`Delete the tunnel on port ${tunnel.localPort}`, "trash", async () => {
      if (!remove.classList.contains("confirm")) {
        remove.classList.add("confirm");
        remove.title = "Click again to delete this tunnel";
        return;
      }
      await invoke("tunnel_stop", { id: tunnel.id });
      localStorage.setItem(KEY, JSON.stringify(stored().filter((each) => each.id !== tunnel.id)));
      render();
    });
    return el(
      "div",
      { className: "host tunnel" },
      el(
        "div",
        { className: "host-open" },
        tile,
        el("strong", { textContent: `localhost:${tunnel.localPort}` }),
        el("span", { className: "host-target", textContent: `to ${tunnel.remoteHost}:${tunnel.remotePort} via ${via}, ${state}` }),
      ),
      switcher,
      remove,
    );
  }

  function render(): void {
    const tunnels = stored();
    count.textContent = running.size > 0 ? String(running.size) : "";
    list.className = tunnels.length > 0 ? "host-grid" : "";
    list.replaceChildren(...(tunnels.length > 0 ? tunnels.map(row) : [el("p", { className: "hint", textContent: "No tunnels yet." })]));

    const known = hosts();
    const kept = host.value;
    host.replaceChildren(...known.map((each) => el("option", { value: each.id, textContent: each.name })));
    if (known.some((each) => each.id === kept)) host.value = kept;
    formTitle.hidden = form.hidden = known.length === 0;
  }

  root.replaceChildren(
    el("h2", { textContent: "Tunnels" }),
    el("p", {
      className: "hint",
      textContent: "A tunnel opens a port on this computer and forwards it through a host, like ssh -L. It stays open until stopped or until Amarre closes.",
    }),
    message,
    list,
    formTitle,
    form,
  );

  listen<{ running: string[]; lost: string | null }>("tunnels", ({ payload }) => {
    running = new Set(payload.running);
    const lost = stored().find((each) => each.id === payload.lost);
    if (lost) message.textContent = `Port ${lost.localPort}: connection lost, tunnel stopped.`;
    render();
  });
  // Another window added or deleted a tunnel.
  window.addEventListener("storage", (event) => event.key === KEY && render());
  invoke<string[]>("tunnel_running").then((ids) => {
    running = new Set(ids);
    render();
  });
  render();
  return render;
}
