export const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

/**
 * Icon paths, 16-unit grid. Objects (server, folder, file, terminal, pencil) are solid;
 * gestures (arrows, crosses, splits) stay as strokes. The same paths are repeated in index.html.
 */
const SOLID = {
  server:
    "M3 2.5h10a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1z M4 4.25v1.5h1.5v-1.5z M3 8.5h10a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1z M4 10.25v1.5h1.5v-1.5z",
  terminal:
    "M3 2.5h10A1.5 1.5 0 0 1 14.5 4v8a1.5 1.5 0 0 1-1.5 1.5H3A1.5 1.5 0 0 1 1.5 12V4A1.5 1.5 0 0 1 3 2.5z M4 5.7 6.1 8 4 10.3l.9.8L7.8 8 4.9 4.9z M8.4 10h3.4v1.2H8.4z",
  folder: "M2 4a1 1 0 0 1 1-1h3.2l1.5 1.5H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z",
  grip: "M6 2.7a1.3 1.3 0 1 1 0 2.6 1.3 1.3 0 0 1 0-2.6z M10 2.7a1.3 1.3 0 1 1 0 2.6 1.3 1.3 0 0 1 0-2.6z M6 6.7a1.3 1.3 0 1 1 0 2.6 1.3 1.3 0 0 1 0-2.6z M10 6.7a1.3 1.3 0 1 1 0 2.6 1.3 1.3 0 0 1 0-2.6z M6 10.7a1.3 1.3 0 1 1 0 2.6 1.3 1.3 0 0 1 0-2.6z M10 10.7a1.3 1.3 0 1 1 0 2.6 1.3 1.3 0 0 1 0-2.6z",
  file: "M4 2h4.5L12 5.5V13a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1z M8 3v3h3z",
  key: "M5.5 5a3.5 3.5 0 1 0 3.3 4.6H10l.9-.9.9.9.9-.9.9.9.9-1.1-1.1-1.1H8.8A3.5 3.5 0 0 0 5.5 5z M4.6 7.5a1 1 0 1 0 0 2 1 1 0 0 0 0-2z",
  pencil: "M11.3 2.3a1 1 0 0 1 1.4 0l1 1a1 1 0 0 1 0 1.4L6 12.4 3 13l.6-3z",
};

const LINE = {
  link: "M6.5 9.5l3-3 M7 5l1-1a2.5 2.5 0 0 1 3.5 3.5l-1 1 M9 11l-1 1a2.5 2.5 0 0 1-3.5-3.5l1-1",
  up: "M8 13V3 M4 7l4-4 4 4",
  refresh: "M13 8a5 5 0 1 1-1.5-3.5 M13 3v2.5h-2.5",
  right: "M2 3h12v10H2z M8 3v10",
  down: "M2 3h12v10H2z M2 8h12",
  max: "M3 6V3h3 M10 3h3v3 M13 10v3h-3 M6 13H3v-3",
  swap: "M3 5.5h9 M9.5 3 12 5.5 9.5 8 M13 10.5H4 M6.5 8 4 10.5 6.5 13",
  close: "M4 4l8 8 M12 4l-8 8",
  chevron: "M4 6l4 4 4-4",
  previous: "M4 10l4-4 4 4",
  search: "M7 2.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9z M10.3 10.3l3.2 3.2",
  history: "M8 4.5V8l2.5 1.5 M2.6 8a5.4 5.4 0 1 0 1.6-3.8 M2.6 2.8v2.6h2.6",
  copy: "M6 6h7v7H6z M3 10V3h7",
  trash: "M3.5 4.5h9 M6.5 4.5V3h3v1.5 M4.5 4.5l.5 8.5h6l.5-8.5",
};

export type IconName = keyof typeof SOLID | keyof typeof LINE;

export function icon(name: IconName): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("i");
  const shape = document.createElementNS("http://www.w3.org/2000/svg", "path");
  if (name in SOLID) {
    svg.classList.add("solid");
    shape.setAttribute("fill-rule", "evenodd");
  }
  shape.setAttribute("d", { ...SOLID, ...LINE }[name]);
  svg.append(shape);
  return svg;
}

export function iconButton(label: string, name: IconName, onclick: () => void): HTMLButtonElement {
  return el("button", { type: "button", className: "icon", title: label, ariaLabel: label, onclick }, icon(name));
}

/** Puts an open popover list under its anchor, or above it when the window bottom is too close. */
function place(list: HTMLElement, anchor: HTMLElement): void {
  const box = anchor.getBoundingClientRect();
  list.style.minWidth = `${box.width}px`;
  list.style.left = `${Math.min(box.left, window.innerWidth - list.offsetWidth - 8)}px`;
  const below = box.bottom + 4 + list.offsetHeight <= window.innerHeight;
  list.style.top = `${below ? box.bottom + 4 : Math.max(8, box.top - 4 - list.offsetHeight)}px`;
}

/**
 * Swaps the native suggestions of an `<input list>` for an in-app list.
 * The `<datalist>` keeps holding the values; only its browser popup goes away.
 */
export function customSuggest(input: HTMLInputElement): void {
  const source = input.list!;
  input.removeAttribute("list");
  const list = el("div", { className: "select-list", role: "listbox" });
  list.popover = "manual";
  let active = -1;

  const options = () => [...list.querySelectorAll<HTMLElement>("[role=option]")];
  const close = () => {
    if (list.matches(":popover-open")) list.hidePopover();
    active = -1;
  };
  const pick = (value: string) => {
    input.value = value;
    close();
  };
  const show = () => {
    const typed = input.value.trim().toLowerCase();
    const values = [...source.options].map((option) => option.value).filter((value) => value.toLowerCase().includes(typed) && value !== input.value);
    if (values.length === 0) return close();
    list.replaceChildren(
      ...values.map((value) => {
        const option = el("button", { type: "button", role: "option", tabIndex: -1, textContent: value, onclick: () => pick(value) });
        // Keeps the focus in the field, so that leaving it is what closes the list.
        option.addEventListener("pointerdown", (event) => event.preventDefault());
        return option;
      }),
    );
    active = -1;
    if (!list.matches(":popover-open")) list.showPopover();
    place(list, input);
  };

  input.addEventListener("input", show);
  input.addEventListener("focus", show);
  input.addEventListener("blur", close);
  input.addEventListener("keydown", (event) => {
    const open = list.matches(":popover-open");
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) return show();
      const all = options();
      active = (active + (event.key === "ArrowDown" ? 1 : all.length - 1) + (active < 0 && event.key === "ArrowUp" ? 1 : 0)) % all.length;
      all.forEach((option, index) => (option.ariaSelected = String(index === active)));
      all[active].scrollIntoView({ block: "nearest" });
    } else if (open && event.key === "Enter" && active >= 0) {
      // Enter takes the highlighted suggestion instead of submitting the form.
      event.preventDefault();
      pick(options()[active].textContent!);
    } else if (open && event.key === "Escape") {
      event.preventDefault();
      close();
    }
  });
  input.after(list);
}

/**
 * Swaps the native popup of a `<select>` for an in-app list. The select stays in the document, hidden,
 * as the single source of truth: code keeps reading and writing `value`, and listening to `change`.
 */
export function customSelect(select: HTMLSelectElement): void {
  const label = el("span");
  const button = el("button", { type: "button", className: "select-button", ariaHasPopup: "listbox" }, label, icon("chevron"));
  const list = el("div", { className: "select-list", role: "listbox" });
  list.popover = "auto";
  button.popoverTargetElement = list;
  if (select.ariaLabel) button.title = select.ariaLabel;

  const sync = () => {
    label.textContent = select.selectedOptions[0]?.textContent ?? "";
    button.disabled = select.disabled;
  };
  // A value set by code fires no event: wrap the setters so the button always shows the truth.
  for (const name of ["value", "selectedIndex"] as const) {
    const native = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, name)!;
    Object.defineProperty(select, name, {
      get: () => native.get!.call(select),
      set(value) {
        native.set!.call(select, value);
        sync();
      },
    });
  }
  new MutationObserver(sync).observe(select, { childList: true, subtree: true, characterData: true, attributes: true });
  select.addEventListener("change", sync);

  const pick = (index: number) => {
    if (index < 0 || index >= select.options.length) return;
    const changed = index !== select.selectedIndex;
    select.selectedIndex = index;
    if (changed) select.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const step = (event: KeyboardEvent) => (event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0);

  list.addEventListener("beforetoggle", (event) => {
    if ((event as ToggleEvent).newState !== "open") return;
    list.replaceChildren(
      ...[...select.options].map((option, index) =>
        el("button", {
          type: "button",
          role: "option",
          ariaSelected: String(option.selected),
          textContent: option.textContent,
          onclick: () => {
            pick(index);
            list.hidePopover();
            button.focus();
          },
        }),
      ),
    );
  });
  list.addEventListener("toggle", (event) => {
    if ((event as ToggleEvent).newState !== "open") return;
    place(list, button);
    list.querySelector<HTMLElement>('[aria-selected="true"]')?.focus();
  });
  list.addEventListener("keydown", (event) => {
    const options = [...list.querySelectorAll<HTMLElement>("[role=option]")];
    const next = options[options.indexOf(document.activeElement as HTMLElement) + step(event)];
    if (step(event) === 0) return;
    event.preventDefault();
    next?.focus();
  });
  // Closed, the arrows change the value directly, as a native Windows list does.
  button.addEventListener("keydown", (event) => {
    if (step(event) === 0 || list.matches(":popover-open")) return;
    event.preventDefault();
    pick(select.selectedIndex + step(event));
  });

  select.hidden = true;
  select.after(button, list);
  sync();
}

/** Hides what gives the web view away: its context menu and the browser shortcuts (reload, print, find, save). */
export function hideBrowser(): void {
  window.addEventListener("contextmenu", (event) => event.preventDefault());
  window.addEventListener(
    "keydown",
    (event) => {
      const browserKey = ["F3", "F5", "F7", "F12"].includes(event.key) || (event.ctrlKey && "rpfgjusoh".includes(event.key.toLowerCase()) && event.key.length === 1);
      // The terminal still receives the key (Ctrl+R searches the shell history): only the browser default is cancelled.
      if (browserKey) event.preventDefault();
    },
    true,
  );
}

/**
 * In-app tooltips: the browser's own `title` bubble never shows. On hover, a `title` is moved to
 * `data-tip` (and to `aria-label` when the element has none), then drawn by the app after a short rest.
 */
export function customTips(): void {
  const tip = el("div", { className: "tip", role: "tooltip" });
  tip.popover = "manual";
  document.body.append(tip);
  let timer = 0;
  let shownFor: HTMLElement | null = null;

  const hide = () => {
    clearTimeout(timer);
    shownFor = null;
    if (tip.matches(":popover-open")) tip.hidePopover();
  };
  const show = (target: HTMLElement) => {
    if (!target.isConnected || !target.dataset.tip) return;
    tip.textContent = target.dataset.tip;
    // Shown again so that it sits above a dialog opened in the meantime.
    if (tip.matches(":popover-open")) tip.hidePopover();
    tip.showPopover();
    const box = target.getBoundingClientRect();
    const left = box.left + box.width / 2 - tip.offsetWidth / 2;
    tip.style.left = `${Math.max(6, Math.min(left, window.innerWidth - tip.offsetWidth - 6))}px`;
    const below = box.bottom + 6 + tip.offsetHeight <= window.innerHeight;
    tip.style.top = `${below ? box.bottom + 6 : box.top - 6 - tip.offsetHeight}px`;
  };

  document.addEventListener("pointerover", (event) => {
    const target = (event.target as Element).closest<HTMLElement>("[title], [data-tip]");
    if (target?.title) {
      target.dataset.tip = target.title;
      if (!target.ariaLabel && target.textContent!.trim() === "") target.ariaLabel = target.title;
      target.removeAttribute("title");
    }
    if (target === shownFor) return;
    hide();
    // A finger does not hover: the tip would pop up under it.
    if (!target || event.pointerType === "touch") return;
    shownFor = target;
    timer = window.setTimeout(() => show(target), 500);
  });
  for (const gone of ["pointerdown", "keydown", "wheel", "blur"]) window.addEventListener(gone, hide, true);
  document.addEventListener("pointerleave", hide);
}

/**
 * Small panel beside the menu `anchor` belongs to (on its right, or its left when there is no room),
 * or under `anchor` when it is not in a menu. Returns what closes it, menu included.
 * `onClose` runs however it ends: the returned function, Escape or a click elsewhere.
 */
export function flyout(anchor: HTMLElement, content: HTMLElement, onClose: () => void): () => void {
  const menu = anchor.closest<HTMLElement>("[popover]");
  menu?.querySelector(".flyout")?.remove();
  const panel = el("div", { className: "flyout" }, content);
  panel.popover = "auto";
  // Inside the menu: the browser then treats it as a nested popover and keeps the menu open.
  (menu ?? document.body).append(panel);
  panel.showPopover();
  const box = anchor.getBoundingClientRect();
  const edge = (menu ?? anchor).getBoundingClientRect();
  let left = menu ? edge.right + 6 : box.left;
  if (left + panel.offsetWidth > window.innerWidth - 8) left = menu ? edge.left - panel.offsetWidth - 6 : window.innerWidth - panel.offsetWidth - 8;
  panel.style.left = `${Math.max(8, left)}px`;
  panel.style.top = `${Math.max(8, Math.min(menu ? box.top - 12 : box.bottom + 6, window.innerHeight - panel.offsetHeight - 8))}px`;
  let over = false;
  const end = (withMenu: boolean) => {
    if (over) return;
    over = true;
    panel.remove();
    if (withMenu) menu?.remove();
    onClose();
  };
  panel.addEventListener("toggle", (toggled) => {
    if ((toggled as ToggleEvent).newState === "closed") end(false);
  });
  menu?.addEventListener("toggle", (toggled) => {
    if ((toggled as ToggleEvent).newState === "closed") end(false);
  });
  return () => end(true);
}

/** A line of a context menu. `stays`: the menu is kept open, for an action that opens a `flyout` beside it. */
export type MenuItem = [label: string, run: (item: HTMLElement) => void, options?: { danger?: boolean; stays?: boolean }];

/** In-app menu at the pointer, in place of the browser's context menu. */
export function contextMenu(event: MouseEvent, items: MenuItem[]): void {
  event.preventDefault();
  const list = el("div", { className: "select-list", role: "menu" });
  // A long press opens the menu under a finger still down, whose release would close an "auto" popover at once.
  const touch = (event as PointerEvent).pointerType === "touch";
  list.popover = touch ? "manual" : "auto";
  if (touch) {
    const away = (down: PointerEvent) => {
      if (list.contains(down.target as Node)) return;
      window.removeEventListener("pointerdown", away, true);
      if (list.isConnected) list.hidePopover();
    };
    window.addEventListener("pointerdown", away, true);
  }
  list.append(
    ...items.map(([label, run, options]) => {
      const item = el("button", { type: "button", role: "menuitem", className: options?.danger ? "danger" : "", textContent: label });
      item.onclick = () => {
        // Removed at once: closing alone would leave it in the page until the toggle event.
        if (!options?.stays) list.remove();
        run(item);
      };
      return item;
    }),
  );
  list.addEventListener("toggle", (toggled) => {
    if ((toggled as ToggleEvent).newState === "closed") list.remove();
  });
  document.body.append(list);
  list.showPopover();
  list.style.left = `${Math.min(event.clientX, window.innerWidth - list.offsetWidth - 8)}px`;
  list.style.top = `${Math.min(event.clientY, window.innerHeight - list.offsetHeight - 8)}px`;
  (list.firstElementChild as HTMLElement).focus();
}
