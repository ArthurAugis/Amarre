// End-to-end scenario, injected into the real window by the debug harness (see run.ps1).
// It drives the interface like a user, against the local test SSH server.
(async () => {
  const report = (line) => window.__TAURI_INTERNALS__.invoke("plugin:event|emit", { event: "e2e", payload: line });
  const call = (command, args) => window.__TAURI_INTERNALS__.invoke(command, args);

  const errors = [];
  window.addEventListener("error", (e) => errors.push(`error: ${e.message}`));
  window.addEventListener("unhandledrejection", (e) => errors.push(`rejection: ${JSON.stringify(e.reason)}`));
  document.addEventListener("securitypolicyviolation", (e) => errors.push(`csp: ${e.violatedDirective} ${e.blockedURI}`));
  new ReportingObserver((reports) => reports.forEach((r) => errors.push(`report: ${r.type} ${JSON.stringify(r.body)}`)), {
    buffered: true,
  }).observe();

  const $ = (selector) => document.querySelector(selector);
  const $$ = (selector) => [...document.querySelectorAll(selector)];
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const until = async (label, predicate, timeout = 20000) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (predicate()) return;
      await sleep(100);
    }
    throw new Error(`timed out: ${label}`);
  };
  const check = (label, ok, detail = "") => report(`${ok ? "OK  " : "FAIL"} ${label}${detail ? ` : ${detail}` : ""}`);

  const hostDialog = $("#host-dialog");
  const trustDialog = $("#host-key");
  const hostNames = () => $$("#hosts .host-open strong").map((node) => node.textContent);

  // Panes of the displayed tab, in document order.
  const leaves = () => $$(".tab-root:not([hidden]) .leaf");
  const shown = () => leaves().filter((leaf) => leaf.offsetParent !== null);
  const focused = () => $(".tab-root:not([hidden]) .leaf.focused");
  const text = (leaf) => leaf.querySelector(".xterm-rows")?.textContent ?? "";
  const screen = () => text(focused());
  const state = (index) => leaves()[index]?.dataset.state;
  const type = (value) =>
    focused().querySelector(".xterm-helper-textarea").dispatchEvent(new InputEvent("input", { data: value, inputType: "insertText" }));
  const press = (leaf, label) => leaf.querySelector(`[aria-label="${label}"]`).click();
  const focus = (leaf) => leaf.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  const near = (a, b, tolerance = 3) => Math.abs(a - b) <= tolerance;

  const fillHost = (values) => {
    for (const [id, value] of Object.entries(values)) $(`#f-${id}`).value = value;
    $("#f-auth").dispatchEvent(new Event("change"));
  };
  const save = async () => {
    hostDialog.querySelector("button[value=save]").click();
    await until("form closed", () => !hostDialog.open);
  };
  const editRow = (name) =>
    $$(".host")
      .find((row) => row.querySelector("strong").textContent === name)
      .querySelector(".host-edit")
      .click();

  try {
    // A window opened by moving a tab replays this same script: it checks what it received,
    // types in the terminal, then sends the group back to the main window, which concludes the scenario.
    if (window.__TAURI_INTERNALS__.metadata.currentWindow.label !== "main") {
      // Last section of the scenario: this window only has to hold its tab until the app is killed.
      if (localStorage.getItem("e2e.phase") === "restart") {
        await until("window 2, before the shutdown: file tab adopted", () => $$(".tab").length === 1 && leaves()[1]?.dataset.state === "connected");
        return;
      }
      await until("window 2: tab adopted", () => $$(".tab").length === 1 && state(0) === "connected");
      await until("window 2: output from before the move replayed", () => text(leaves()[0]).includes("before"));
      await check("window 2: group, layout and tab kind kept", $(".tab-group")?.textContent === "Prod" && leaves().length === 2 && leaves()[1].querySelector(".picker") !== null && getComputedStyle($(".tab-select"), "::before").content === '"SSH"');
      focus(leaves()[0]);
      type("after");
      await until("window 2: the session goes on live", () => text(leaves()[0]).includes("after"));
      for (const line of errors) await report(`FAIL page (window 2): ${line}`);
      $(".tab-group").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 300, clientY: 20 }));
      const back = $$("[role=menuitem]").find((item) => item.textContent === "Send to main window");
      await check("window 2: the main window is offered", back !== undefined);
      back.click();
      return;
    }
    // A run stopped while the interface was in French (see restart.js) would start this one in French.
    if (document.documentElement.lang === "fr") {
      const { language, ...english } = JSON.parse(localStorage.getItem("amarre.settings"));
      localStorage.setItem("amarre.settings", JSON.stringify(english));
      location.reload();
      return;
    }
    localStorage.removeItem("e2e.phase");
    localStorage.removeItem("amarre.tunnels");
    await until("list loaded", () => $("#hosts").textContent !== "");
    await check("list empty at start", $("#hosts").textContent.startsWith("No hosts"));
    await check("welcome message", !$("#empty").hidden);

    // --- creation
    $("#new-host").click();
    await check("form open", hostDialog.open && $("#host-title").textContent === "New host");
    fillHost({ name: "Local test", address: "127.0.0.1", port: "2222", user: "test", group: "Tests", auth: "password" });
    hostDialog.querySelector("button[value=save]").click();
    await sleep(300);
    await check("password required on creation", hostDialog.open && $("#form-error").textContent === "Password required");
    fillHost({ password: "faux" });
    await save();
    await until("host listed", () => hostNames().includes("Local test"));
    await check("host created under its group", $("#hosts h2")?.textContent === "Tests");

    const stored = await call("hosts_list");
    await report(`ID ${stored[0].id}`);
    await check("no secret in the host data", !JSON.stringify(stored).includes("faux"), Object.keys(stored[0]).join(","));
    editRow("Local test");
    await check("AI access: off by default", $("#f-ai").checked === false && stored[0].ai === undefined);
    $("#f-ai").checked = true;
    await save();
    await check("AI access saved with the host", (await call("hosts_list")).find((each) => each.name === "Local test")?.ai === true);

    // --- second host, deleted right away
    $("#new-host").click();
    fillHost({ name: "Throwaway", address: "192.0.2.1", port: "22", user: "root", group: "", auth: "key", "key-path": "C:\\key" });
    await save();
    await until("second host listed", () => hostNames().includes("Throwaway"));
    await check("unnamed group last", $$("#hosts h2").map((n) => n.textContent).join("|") === "Tests|Ungrouped");
    // --- order of the groups: by name, then as moved from the menu of their title
    const groupTitles = () => $$("#hosts h2").map((n) => n.textContent).join("|");
    editRow("Throwaway");
    fillHost({ group: "Alpha" });
    await save();
    await until("groups by name", () => groupTitles() === "Alpha|Tests");
    $$("#hosts h2")[1].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await check("group menu: only the possible move", $$("[role=menuitem]").map((item) => item.textContent).join("|") === "Move up");
    $$("[role=menuitem]")[0].click();
    await check("group moved up, order stored", groupTitles() === "Tests|Alpha" && localStorage.getItem("amarre.groups") === '["Tests","Alpha"]', groupTitles());
    localStorage.setItem("amarre.groups", "[]");
    // The same for the hosts of one group.
    editRow("Throwaway");
    fillHost({ group: "Tests" });
    await save();
    await until("hosts by name", () => hostNames().join("|") === "Local test|Throwaway");
    $$("#hosts .host")[1].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await check("host menu: only the possible move", $$("[role=menuitem]").map((item) => item.textContent).join("|") === "Move left");
    $$("[role=menuitem]")[0].click();
    await check("host moved before the other", hostNames().join("|") === "Throwaway|Local test", hostNames().join("|"));
    localStorage.setItem("amarre.hosts", "[]");
    // The same by dragging a card by its grip onto the other one.
    $("#search").dispatchEvent(new Event("input"));
    await until("hosts by name again", () => hostNames().join("|") === "Local test|Throwaway" && $$("#hosts .host .grip").length === 2);
    const onto = $$("#hosts .host")[0].getBoundingClientRect();
    $$("#hosts .host .grip")[1].dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
    window.dispatchEvent(new PointerEvent("pointermove", { clientX: onto.x + onto.width / 2, clientY: onto.y + onto.height / 2 }));
    await check("host dragged: the cards follow the pointer", hostNames().join("|") === "Throwaway|Local test", hostNames().join("|"));
    window.dispatchEvent(new PointerEvent("pointerup", {}));
    const hostIds = JSON.parse(localStorage.getItem("amarre.hosts"));
    await check("host dropped: order stored, grips back", hostIds.length === 2 && hostNames().join("|") === "Throwaway|Local test" && !$("#hosts .moving") && $$("#hosts .host .grip").length === 2, JSON.stringify(hostIds));
    localStorage.setItem("amarre.hosts", "[]");
    editRow("Throwaway");
    await check("key pre-filled on edit", $("#f-key-path").value === "C:\\key" && !$("#delete-host").hidden);
    $("#delete-host").click();
    await check("two-step deletion", hostDialog.open && $("#delete-host").textContent === "Confirm deletion");
    $("#delete-host").click();
    await until("host deleted", () => !hostNames().includes("Throwaway"));
    await check("deletion persisted", (await call("hosts_list")).length === 1);

    // --- search
    $("#search").value = "zzz";
    $("#search").dispatchEvent(new Event("input"));
    await check("search without result", $("#hosts").textContent === "No results.");
    $("#search").value = "127";
    $("#search").dispatchEvent(new Event("input"));
    await check("search by address", hostNames().join() === "Local test");
    $("#search").value = "";
    $("#search").dispatchEvent(new Event("input"));

    // --- first tab: fingerprint refused, then accepted, then wrong password
    $(".host-open").click();
    await until("fingerprint dialog", () => trustDialog.open);
    await check("tab open", $$(".tab").length === 1 && $("#empty").hidden && leaves().length === 1);
    await check("fingerprint shown", $("#fingerprint").textContent.startsWith("SHA256:") && $("#host-key-name").textContent === "Local test");
    trustDialog.querySelector("button[value=cancel]").click();
    await until("refusal shown", () => screen().includes("host not trusted"));
    await check("fingerprint refused", state(0) === "closed");

    type("\r");
    await until("fingerprint dialog (2)", () => trustDialog.open);
    trustDialog.querySelector("button[value=trust]").click();
    await until("wrong password", () => screen().includes("Authentication refused"));
    await check("Enter retries the connection, wrong password refused", state(0) === "closed");

    // --- edit: new password and new name
    editRow("Local test");
    await check("edit form", $("#host-title").textContent === "Edit Local test" && $("#f-password").value === "");
    fillHost({ name: "Renamed test", password: "secret" });
    await save();
    await until("rename listed", () => hostNames().includes("Renamed test"));
    await check("rename persisted", (await call("hosts_list"))[0].name === "Renamed test");
    await check("rename carried over to the open pane and tab", $(".leaf-title").textContent === "Renamed test" && $(".tab-select").textContent === "Renamed test");

    type("\r");
    await until("connection", () => state(0) === "connected");
    await check("connected with the password from the Credential Manager", !trustDialog.open);
    await until("banner", () => screen().includes("Amarre test server"));
    type("hello");
    await until("echo", () => screen().includes("hello"));
    await check("input sent back", true);

    // --- SSH agent as the login method: nothing to type, nothing stored
    $("#home-tab").click();
    $("#new-host").click();
    fillHost({ name: "With agent", address: "192.0.2.7", port: "22", user: "root", group: "", auth: "agent", passphrase: "typed then hidden" });
    await check("agent: no password, key or passphrase field", ["f-password", "f-key", "f-passphrase"].every((id) => $(`#${id}`).closest("label").hidden) && !hostDialog.querySelector("p[data-auth=agent]").hidden);
    await save();
    await until("host with an agent listed", () => hostNames().includes("With agent"));
    const agentHost = (await call("hosts_list")).find((host) => host.name === "With agent");
    await check("agent saved as the login method, without a path", JSON.stringify(agentHost.auth) === '{"kind":"agent"}');
    editRow("With agent");
    await check("agent pre-selected on edit", $("#f-auth").value === "agent");
    $("#delete-host").click();
    $("#delete-host").click();
    await until("host with an agent deleted", () => !hostNames().includes("With agent"));

    // --- jump host: a host reached through another one (here the same test server, twice)
    $("#home-tab").click();
    $("#new-host").click();
    await check("jump host: the other hosts are offered, none by default", [...$("#f-jump").options].map((option) => option.textContent).join("|") === "None: direct connection|Renamed test" && $("#f-jump").value === "");
    fillHost({ name: "Behind bastion", address: "127.0.0.1", port: "2222", user: "test", group: "", auth: "password", password: "secret", jump: (await call("hosts_list"))[0].id });
    await save();
    await until("host behind a jump host listed", () => hostNames().includes("Behind bastion"));
    const behind = (await call("hosts_list")).find((host) => host.name === "Behind bastion");
    await check("jump host saved with the host", behind.jump === (await call("hosts_list"))[0].id);
    $$(".host-open").find((row) => row.textContent.includes("Behind bastion")).click();
    await until("connected through the jump host", () => state(0) === "connected");
    await until("banner through the jump host", () => screen().includes("Amarre test server"));
    type("via");
    await until("echo through the jump host", () => screen().includes("via"));
    await check("terminal open through the jump host", true);
    $$(".tab-close").at(-1).click();
    $("#home-tab").click();
    editRow("Behind bastion");
    await check("jump host pre-selected on edit, the host itself not offered", $("#f-jump").value === behind.jump && $("#f-jump").options.length === 2);
    $("#delete-host").click();
    $("#delete-host").click();
    await until("host behind a jump host deleted", () => !hostNames().includes("Behind bastion"));

    // --- duplicated host: same settings and password under another name; startup command typed once connected
    $("#home-tab").click();
    $("#new-host").click();
    await check("new host: nothing to duplicate, no startup command", $("#duplicate-host").hidden && $("#f-startup").value === "");
    hostDialog.querySelector("button[value=cancel]").click();
    editRow("Renamed test");
    await check("edited host: can be duplicated", !$("#duplicate-host").hidden);
    $("#f-startup").value = "cd /srv && ls";
    $("#duplicate-host").click();
    await check("duplicate: the form goes on as a new host", $("#host-title").textContent === "New host" && $("#f-name").value === "Renamed test copy" && $("#delete-host").hidden && $("#duplicate-host").hidden && $("#f-password").value === "");
    await save();
    await until("copy listed", () => hostNames().includes("Renamed test copy"));
    const [model, copy] = await call("hosts_list").then((list) => ["Renamed test", "Renamed test copy"].map((name) => list.find((host) => host.name === name)));
    await check("copy: its own identifier, the same settings, the model untouched", copy.id !== model.id && copy.address === model.address && copy.user === model.user && copy.startup === "cd /srv && ls" && model.startup === undefined, JSON.stringify(copy));
    $$(".host-open").find((row) => row.textContent.includes("Renamed test copy")).click();
    await until("copy connected with the password of its model", () => state(0) === "connected");
    await until("startup command typed in the terminal", () => screen().includes("cd /srv && ls"));
    await check("startup command sent once connected", true);
    $$(".tab-close").at(-1).click();
    $("#home-tab").click();
    editRow("Renamed test copy");
    await check("startup command shown on edit", $("#f-startup").value === "cd /srv && ls");
    $("#delete-host").click();
    $("#delete-host").click();
    await until("copy deleted", () => !hostNames().includes("Renamed test copy"));

    // --- two-factor login: the server asks a code after the password, a dialog passes the question on
    $("#home-tab").click();
    $("#new-host").click();
    fillHost({ name: "Two factor", address: "127.0.0.1", port: "2222", user: "otp", group: "", auth: "password", password: "secret" });
    await save();
    await until("two-factor host listed", () => hostNames().includes("Two factor"));
    const questions = $("#questions");
    const answerCode = async (code) => {
      await until("question dialog", () => questions.open);
      questions.querySelector("input").value = code;
      questions.querySelector("button[value=answer]").click();
    };
    $$(".host-open").find((row) => row.textContent.includes("Two factor")).click();
    await until("question dialog", () => questions.open);
    await check("the question of the server is shown", $("#questions-title").textContent === "Two factor asks" && questions.querySelector("label").textContent.trim() === "Verification code:" && questions.querySelector("input").type === "text", questions.textContent);
    await answerCode("000000");
    await until("wrong code refused", () => screen().includes("Authentication refused"));
    type("\r");
    await answerCode("123456");
    await until("connected with the code", () => state(0) === "connected");
    await check("two-factor login: terminal open", screen().includes("Amarre test server"));
    $$(".tab-close").at(-1).click();
    $("#home-tab").click();
    editRow("Two factor");
    $("#delete-host").click();
    $("#delete-host").click();
    await until("two-factor host deleted", () => !hostNames().includes("Two factor"));
    $(".tab-select").click();

    // --- second tab
    $(".host-open").click();
    await until("second tab connected", () => $$(".tab").length === 2 && state(0) === "connected");
    await check("two tabs, the second one shown", $$(".tab")[1].classList.contains("active") && $$(".tab-root")[0].hidden);
    await until("banner of the second", () => screen().includes("Amarre test server"));
    type("second");
    await until("echo of the second", () => screen().includes("second"));
    await check("independent sessions", !screen().includes("hello"));
    $$(".tab-select")[0].click();
    await check("back to the first tab", screen().includes("hello") && !screen().includes("second"));
    $$(".tab-close")[1].click();
    await check("second tab closed", $$(".tab").length === 1 && $$(".tab")[0].classList.contains("active"));

    // --- split to the right: empty pane, filled from the sidebar
    const root = () => $(".tab-root:not([hidden])");
    press(leaves()[0], "Split right");
    await check("split to the right", leaves().length === 2 && root().firstElementChild.dataset.direction === "row");
    await check("new pane active with a host picker", focused() === leaves()[1] && focused().querySelector(".picker .pick strong")?.textContent === "Renamed test");
    await check("equal widths", near(leaves()[0].offsetWidth, leaves()[1].offsetWidth), `${leaves()[0].offsetWidth} / ${leaves()[1].offsetWidth}`);
    $(".host-open").click();
    await until("right pane connected", () => state(1) === "connected");
    await check("the host fills the empty pane, without a new tab", $$(".tab").length === 1 && $(".tab-select").textContent === "Renamed test +1");
    await until("banner on the right", () => screen().includes("Amarre test server"));
    type("right");
    await until("echo on the right", () => screen().includes("right"));
    await check("each pane has its own session", !text(leaves()[0]).includes("right") && text(leaves()[0]).includes("hello"));

    // --- split below the right pane, filled by the picker
    press(leaves()[1], "Split down");
    await check("nested split", leaves().length === 3 && leaves()[2].parentElement.dataset.direction === "column" && leaves()[2].parentElement.parentElement.dataset.direction === "row");
    leaves()[2].querySelector(".picker .pick").click();
    await until("third pane connected", () => state(2) === "connected");
    await check("equal heights on the right", near(leaves()[1].offsetHeight, leaves()[2].offsetHeight), `${leaves()[1].offsetHeight} / ${leaves()[2].offsetHeight}`);

    // --- divider moved with the mouse
    const bar = root().firstElementChild.querySelector(":scope > .gutter");
    const box = bar.getBoundingClientRect();
    const before = leaves()[0].offsetWidth;
    const termWidth = () => leaves()[0].querySelector(".xterm-screen").offsetWidth;
    const termBefore = termWidth();
    bar.dispatchEvent(new PointerEvent("pointerdown", { clientX: box.x + 2, clientY: box.y + 50, bubbles: true, cancelable: true }));
    window.dispatchEvent(new PointerEvent("pointermove", { clientX: box.x + 122, clientY: box.y + 50 }));
    window.dispatchEvent(new PointerEvent("pointerup", {}));
    await sleep(400);
    await check("divider moved by 120 px", near(leaves()[0].offsetWidth, before + 120), `${before} -> ${leaves()[0].offsetWidth}`);
    await check("terminal refitted to its new width", termWidth() > termBefore + 100, `${termBefore} -> ${termWidth()}`);
    await check("end of the drag", !document.body.classList.contains("dragging"));

    // --- maximise then restore
    press(leaves()[2], "Maximize or restore");
    await check(
      "maximised pane alone visible, over the whole area",
      shown().length === 1 && shown()[0] === leaves()[2] && near(shown()[0].offsetWidth, root().offsetWidth) && near(shown()[0].offsetHeight, root().offsetHeight),
      `${shown().length} visible, ${shown()[0].offsetWidth}x${shown()[0].offsetHeight} dans ${root().offsetWidth}x${root().offsetHeight}`,
    );
    press(leaves()[2], "Maximize or restore");
    await check("back to the layout", shown().length === 3 && near(leaves()[0].offsetWidth, before + 120));

    // --- closing a pane: the split that became useless disappears
    press(leaves()[1], "Close pane");
    await check("pane closed, split flattened", leaves().length === 2 && root().querySelectorAll(".split").length === 1 && root().querySelectorAll(".gutter").length === 1);
    await check("the remaining pane keeps its session", state(1) === "connected" && near(leaves()[0].offsetWidth, before + 120));

    // --- preset layouts
    $("#layout-grid").click();
    const sizes = () => shown().map((leaf) => `${leaf.offsetWidth}x${leaf.offsetHeight}`);
    await check("grid of 4", leaves().length === 4 && root().firstElementChild.dataset.direction === "column" && new Set(sizes()).size <= 2, sizes().join(" "));
    await check("added panes empty, sessions kept", leaves().filter((leaf) => leaf.querySelector(".picker")).length === 2 && state(0) === "connected" && state(1) === "connected");
    $("#layout-columns").click();
    await check("columns", leaves().length === 4 && root().querySelectorAll(".split").length === 1 && root().firstElementChild.dataset.direction === "row");
    press(leaves()[3], "Close pane");
    press(leaves()[2], "Close pane");
    await check("empty panes closed", leaves().length === 2);

    focus(leaves()[0]);
    await check("click: active pane", focused() === leaves()[0] && $(".tab-select").textContent === "Renamed test +1");
    type("encore");
    await until("echo after rearranging", () => screen().includes("encore"));
    await check("terminal still alive after the moves", !text(leaves()[1]).includes("encore"));

    // --- closing the tab, then a layout without a tab
    $(".tab-close").click();
    await check("back to the home page", $$(".tab").length === 0 && $$(".leaf").length === 0 && !$("#empty").hidden);
    $("#layout-columns").click();
    await check("layout without a tab: new tab with 2 empty panes", $$(".tab").length === 1 && leaves().length === 2 && $(".tab-select").textContent === "New tab +1");
    press(leaves()[0], "Close pane");
    press(leaves()[0], "Close pane");
    await check("last pane closed: tab closed", $$(".tab").length === 0);

    // --- files: an SFTP pane and a local pane side by side
    const upRow = (leaf) => leaf.querySelector('.files-list tbody tr[data-name=".."]');
    const goUp = (leaf) => upRow(leaf).dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    // Without the ".." row, which is not an entry of the folder.
    const rowsOf = (leaf) => [...leaf.querySelectorAll(".files-list tbody tr")].filter((node) => node.dataset.name !== "..");
    const names = (leaf) => rowsOf(leaf).map((row) => row.dataset.name).join(",");
    const row = (leaf, name) => rowsOf(leaf).find((node) => node.dataset.name === name);
    const rights = (leaf, name) => row(leaf, name)?.lastElementChild.textContent.split(" ").pop();
    const select = (leaf, name, ctrlKey = false) => {
      row(leaf, name).dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey }));
      row(leaf, name).dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    };
    const enter = (leaf, name) => row(leaf, name).dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    const strip = (leaf = focused()) => (leaf.querySelector(".leaf-status").hidden ? "" : leaf.querySelector(".leaf-status").textContent);
    const button = (leaf, label) => [...leaf.querySelectorAll("button")].find((node) => node.textContent.startsWith(label));
    const path = (leaf) => leaf.querySelector(".files-path");
    const go = (leaf, where) => {
      path(leaf).value = where;
      path(leaf).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    };
    const answer = (leaf, value) => {
      $(".files-ask input").value = value;
      $(".files-ask").requestSubmit();
    };
    const outcome = (leaf) => (leaf.querySelector(".files-report").hidden ? "" : leaf.querySelector(".files-report p").textContent);
    const transfer = async (leaf, label) => {
      leaf.querySelector(".files-report").hidden = true;
      button(leaf, "Transfer").click();
      await until(label, () => outcome(leaf) !== "");
    };

    $("#sftp-tab").click();
    $("#hosts .host-open").click();
    const [local, remote] = leaves();
    await until("SFTP connected", () => remote.dataset.state === "connected" && names(remote) !== "");
    await check("SFTP opened on the user's folder", path(remote).value === "/home/test" && names(remote) === "site", `${path(remote).value} : ${names(remote)}`);
    row(remote, "site").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 300, clientY: 300 }));
    $$("[role=menuitem]").find((item) => item.textContent === "Calculate size").click();
    await until("folder size computed", () => row(remote, "site").children[1].textContent !== "folder");
    await check("folder size: files added up, links left out", row(remote, "site").children[1].textContent === "18 B" && remote.querySelector(".files-message").textContent === "site: 3 files, 18 B", remote.querySelector(".files-message").textContent);
    await until("local pane ready", () => local.dataset.state === "connected" && path(local).value !== "");
    const home = path(local).value;
    await check("local pane on the user folder (sandboxed)", home.endsWith("amarre-e2e\\home") && names(local) === ".ssh", `${home} : ${names(local)}`);
    await check("titles of the file panes", remote.querySelector(".leaf-title").textContent === "Renamed test: files" && local.querySelector(".leaf-title").textContent === "Local files" && $(".tab-select").textContent.endsWith("+1"), $(".tab-select").textContent);
    await check("destination offered: the other pane", remote.querySelector(".files-transfer select").textContent.startsWith("To Local files") && !button(remote, "Transfer").disabled);
    await check("local pane: deletion offered, no permissions", !button(local, "Delete").hidden && button(local, "Permissions").hidden && !button(remote, "Permissions").hidden);

    // --- download of a Laravel project: the public/storage link blocks nothing
    select(remote, "site");
    await transfer(remote, "download");
    await check("download: 3 files, link recreated, outside link skipped", outcome(remote) === "Done: 3 files copied, 1 link recreated, 1 link skipped.", outcome(remote));
    await check("report: detail of the skipped link", remote.querySelector(".files-report li.ignored")?.textContent.includes("/var/shared"), remote.querySelector(".files-report ul").textContent);
    await until("destination refreshed", () => names(local) === ".ssh,site");
    enter(local, "site");
    await until("local folder site", () => names(local).includes("public"));
    await check("content downloaded, without the outside link", names(local) === "public,storage,.env", names(local));
    enter(local, "public");
    await until("local folder public", () => names(local).includes("index.php"));
    await check("public/storage recreated as a link", row(local, "storage")?.dataset.kind === "symlink", names(local));
    enter(local, "storage");
    await until("link followed", () => names(local) === "logo.txt");
    await check("the local link leads to the copied content", path(local).value.endsWith("site\\public\\storage"));

    // --- upload: merge, remote permissions intact
    enter(remote, "site");
    await until("remote folder site", () => names(remote).includes(".env"));
    await check("permissions as letters and octal", row(remote, "storage").lastElementChild.textContent === "drwxrwxr-x 775", row(remote, "storage").lastElementChild.textContent);
    const head = (label) => [...remote.querySelectorAll("th")].find((node) => node.textContent === label);
    await check("sorted by name at first, folders ahead", names(remote) === "public,storage,.env,shared" && head("Name").ariaSort === "ascending" && head("Size").ariaSort === "none", names(remote));
    head("Name").querySelector("button").click();
    await check("header clicked again: reverse order, folders still ahead", names(remote) === "storage,public,shared,.env" && head("Name").ariaSort === "descending", names(remote));
    head("Size").querySelector("button").click();
    await check("sorted by size", names(remote) === "public,storage,shared,.env" && head("Size").ariaSort === "ascending" && head("Name").ariaSort === "none", names(remote));
    head("Name").querySelector("button").click();
    await check("remote permissions before upload", rights(remote, ".env") === "600" && rights(remote, "storage") === "775", `${rights(remote, ".env")} ${rights(remote, "storage")}`);
    go(local, `${home}\\site`);
    await until("back to the local folder site", () => names(local).includes(".env"));
    select(local, ".env");
    select(local, "public", true);
    await check("multiple selection", rowsOf(local).filter((node) => node.ariaSelected === "true").length === 2);
    await transfer(local, "upload");
    await check("upload: 2 files, link outside the selection skipped", outcome(local) === "Done: 2 files copied, 1 link skipped.", outcome(local));
    await until("remote refreshed", () => names(remote).includes(".env"));
    await check("merge: nothing vanished from the remote folder", names(remote) === "public,storage,.env,shared", names(remote));
    await check("remote permissions unchanged after upload", rights(remote, ".env") === "600" && rights(remote, "public") === "755" && rights(remote, "storage") === "775", `${rights(remote, ".env")} ${rights(remote, "public")}`);
    local.querySelector('[aria-label="If the file already exists"]').value = "skip";
    await transfer(local, "upload without overwriting");
    await check("existing file kept on request", outcome(local) === "Done: 0 files copied, 2 kept, 1 link skipped.", outcome(local));

    // --- remote operations
    button(remote, "New folder").click();
    answer(remote, "trial");
    await until("folder created", () => names(remote).includes("trial"));
    await check("new folder: permissions decided by the server", rights(remote, "trial") === "755", rights(remote, "trial"));
    select(remote, "trial");
    button(remote, "Rename").click();
    await check("rename pre-filled", $(".files-ask input").value === "trial");
    answer(remote, "trial2");
    await until("folder renamed", () => names(remote).includes("trial2"));
    select(remote, "trial2");
    button(remote, "Permissions").click();
    answer(remote, "700");
    await until("permissions changed", () => rights(remote, "trial2") === "700");
    await check("chmod on request only", rights(remote, ".env") === "600");
    select(remote, "trial2");
    const eraser = button(remote, "Delete");
    eraser.click();
    await check("two-step deletion (files)", eraser.textContent === "Confirm (1)" && names(remote).includes("trial2"));
    eraser.click();
    await until("folder deleted", () => !names(remote).includes("trial2"));
    await check("remote deletion", names(remote) === "public,storage,.env,shared", names(remote));
    const deleted = remote.querySelector(".files-message").textContent;
    await check("deletion: files done out of the total", /^(\d+) of \1 files deleted$/.test(deleted), deleted);

    // --- drag from one pane to the other
    go(local, home);
    await until("back to the starting local folder", () => names(local) === ".ssh,site");
    const source = row(remote, ".env");
    const spot = local.querySelector(".files-list").getBoundingClientRect();
    source.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    window.dispatchEvent(new PointerEvent("pointermove", { buttons: 1, clientX: spot.x + 40, clientY: spot.y + 60 }));
    await check("drag in progress", document.body.classList.contains("dragging-files"));
    window.dispatchEvent(new PointerEvent("pointerup", { clientX: spot.x + 40, clientY: spot.y + 60 }));
    await until("dragged file arrived", () => names(local) === ".ssh,site,.env");
    await check("drag and drop between panes", outcome(remote) === "Done: 1 file copied." && !document.body.classList.contains("dragging-files"), outcome(remote));

    // --- drag out of the window, towards File Explorer: without a held button, nothing is handed to Windows
    const dragAway = (leaf, name) => {
      row(leaf, name).dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
      window.dispatchEvent(new PointerEvent("pointermove", { buttons: 1, clientX: -20, clientY: 200 }));
    };
    const dropNote = (leaf) => leaf.querySelector(".files-message").textContent;
    dragAway(local, ".env");
    await until("local file dragged out: handed over as it is", () => dropNote(local).startsWith("Nothing dropped"));
    remote.querySelector(".files-report").hidden = true;
    dragAway(remote, ".env");
    await until("remote file dragged out: downloaded first", () => dropNote(remote).startsWith("Nothing dropped: the button was released before"), 15000);
    await check("drag out: download reported, drag state cleared", outcome(remote) === "Done: 1 file copied." && !document.body.classList.contains("dragging-files"), outcome(remote));
    window.dispatchEvent(new PointerEvent("pointerup"));

    // --- local deletion: same two steps as on the server
    select(local, ".env");
    const localEraser = button(local, "Delete");
    localEraser.click();
    await check("local deletion: confirmation first", localEraser.textContent === "Confirm (1)" && names(local).includes(".env"));
    localEraser.click();
    await until("local file deleted", () => names(local) === ".ssh,site");

    press(remote, "Close pane");
    await check("SFTP pane closed: no destination left", leaves().length === 1 && button(local, "Transfer").disabled);
    $(".tab-close").click();
    await check("file tab closed", $$(".tab").length === 0);
    $("#home-tab").click();

    // --- export then import: the host and its password make the round trip through an encrypted file
    const exportDialog = $("#export-dialog");
    const importDialog = $("#import-dialog");
    const run = (dialog) => dialog.querySelector("button[value=run]").click();
    const said = (dialog) => dialog.querySelector("[role=alert]").textContent;
    const set = (id, value) => ($(`#${id}`).value = value);

    $("#export-hosts").click();
    await check("export dialog: encrypted by default", exportDialog.open && $("#x-kind").value === "full" && !$("#x-passphrase").closest("label").hidden);
    set("x-path", `${home}\\export.amarre`);
    set("x-passphrase", "a long passphrase");
    set("x-confirm", "something else");
    run(exportDialog);
    await sleep(300);
    await check("different passphrases refused", said(exportDialog) === "The two passphrases differ");
    set("x-passphrase", "court");
    set("x-confirm", "court");
    run(exportDialog);
    await until("short passphrase refusal", () => said(exportDialog).startsWith("Passphrase too short"));
    await check("passphrase too short refused", true);
    set("x-passphrase", "a long passphrase");
    set("x-confirm", "a long passphrase");
    run(exportDialog);
    await until("encrypted export", () => said(exportDialog).startsWith("Exported"), 60000);
    await check("encrypted export: host and secret", said(exportDialog) === "Exported: 1 host, 1 secret, 0 keys.", said(exportDialog));

    set("x-kind", "plain");
    $("#x-kind").dispatchEvent(new Event("change"));
    await check("plain export: no passphrase asked", $("#x-passphrase").closest("label").hidden);
    set("x-path", `${home}\\hosts-clair.json`);
    run(exportDialog);
    await until("plain export", () => said(exportDialog).includes("no secrets"));
    await check("plain export: hosts only", said(exportDialog) === "Exported: 1 host, no secrets.", said(exportDialog));
    exportDialog.querySelector("button[value=cancel]").click();
    const written = (await call("fs_list", { fs: { kind: "local" }, dir: home })).map((entry) => entry.name);
    await check("both files exist", written.includes("export.amarre") && written.includes("hosts-clair.json"), written.join(","));

    // The host disappears (its secret too), then comes back through the import.
    editRow("Renamed test");
    $("#delete-host").click();
    $("#delete-host").click();
    await until("no host left", () => hostNames().length === 0);

    $("#import-hosts").click();
    set("i-path", `${home}\\export.amarre`);
    run(importDialog);
    await until("passphrase asked", () => said(importDialog) !== "" && said(importDialog) !== "Importing", 60000);
    await check("encrypted file: passphrase required", said(importDialog) === "This file is encrypted: enter its passphrase", said(importDialog));
    set("i-passphrase", "wrong passphrase");
    run(importDialog);
    await until("wrong passphrase", () => said(importDialog) === "Wrong passphrase", 60000);
    await check("wrong passphrase: nothing imported", hostNames().length === 0);
    set("i-passphrase", "a long passphrase");
    run(importDialog);
    await until("import", () => said(importDialog).startsWith("Imported"), 60000);
    await check("import: host and secret restored", said(importDialog) === "Imported: 1 host added, 0 updated, 1 secret, 0 keys." && hostNames().join() === "Renamed test", said(importDialog));

    set("i-path", `${home}\\hosts-clair.json`);
    set("i-passphrase", "");
    run(importDialog);
    await until("plain import", () => said(importDialog).includes("0 hosts added"), 60000);
    await check("reimport: update without duplicate", said(importDialog) === "Imported: 0 hosts added, 1 updated, 0 secrets, 0 keys." && hostNames().length === 1, said(importDialog));
    importDialog.querySelector("button[value=cancel]").click();

    $(".host-open").click();
    await until("connection with the imported secret", () => state(0) === "connected");
    await check("the imported password allows connecting", !trustDialog.open);
    $(".tab-close").click();

    // --- tile colour chosen in the edit drawer
    const tileColor = () => $(".host-tile").dataset.color;
    await check("blue tile by default", tileColor() === "blue" && getComputedStyle($(".host-tile")).backgroundColor === "rgb(0, 72, 120)", `${tileColor()} ${getComputedStyle($(".host-tile")).backgroundColor}`);
    editRow("Renamed test");
    await check("default colour checked", $("[name=f-color]:checked").value === "blue");
    $("[name=f-color][value=pink]").click();
    await save();
    await until("tile recoloured", () => tileColor() === "pink");
    await check("pink tile shown and saved", getComputedStyle($(".host-tile")).backgroundColor === "rgb(206, 0, 86)" && (await call("hosts_list"))[0].color === "pink", getComputedStyle($(".host-tile")).backgroundColor);
    editRow("Renamed test");
    await check("colour found again on edit", $("[name=f-color]:checked").value === "pink");
    hostDialog.querySelector("button[value=cancel]").click();
    $(".host-open").click();
    await until("host tab coloured", () => $(".tab-tile")?.dataset.color === "pink");
    await check("the tab takes the colour of the host", getComputedStyle($(".tab-tile")).backgroundColor === "rgb(206, 0, 86)");
    $(".tab-close").click();

    // --- keychain: generate, paste, link to a host, protected deletion
    $("#nav-keys").click();
    await check("empty keychain shown in place of the hosts", !$("#keys").hidden && $("#hosts").hidden && $("#keys .blank") !== null && $("#new-host").hidden);
    const addKey = (name, kind, pasted = "") => {
      $("#new-key").click();
      $("#k-name").value = name;
      $("#k-kind").value = kind;
      $("#k-kind").dispatchEvent(new Event("change"));
      $("#k-text").value = pasted;
      $("#key-dialog button[value=save]").click();
    };
    const keyLine = () => $("#keys .host-target")?.textContent;
    addKey("deploy", "generate");
    await until("key generated", () => $("#keys .host strong")?.textContent === "deploy");
    const [made] = await call("keys_list");
    await check("ed25519 key listed, unassigned", made.public.startsWith("ssh-ed25519 ") && keyLine() === "ed25519, not assigned" && $("#key-count").textContent === "1", keyLine());
    addKey("junk", "paste", "not a key");
    await until("invalid pasted text refused", () => $("#key-message").textContent.startsWith("Not a private key"));
    $("#key-dialog button[value=cancel]").click();
    addKey("deploy", "generate");
    await until("duplicate refused", () => $("#key-message").textContent.includes("already exists"));
    $("#key-dialog button[value=cancel]").click();
    await check("a single key after the refusals", (await call("keys_list")).length === 1);
    const lockKey = (again) => {
      $("#new-key").click();
      $("#k-name").value = "locked";
      $("#k-pass").value = "correct horse";
      $("#k-pass2").value = again;
      $("#key-dialog button[value=save]").click();
    };
    lockKey("correct hose");
    await check("passphrase fields shown for a generated key only", !$("#k-pass").closest("label").hidden && $("#k-text").closest("label").hidden);
    await until("mismatched passphrases refused", () => $("#key-message").textContent === "The two passphrases differ");
    $("#key-dialog button[value=cancel]").click();
    lockKey("correct horse");
    await until("encrypted key generated", () => $$("#keys .host strong").some((node) => node.textContent === "locked"));
    const locked = (await call("keys_list")).find((key) => key.name === "locked");
    await check("key with a passphrase: encrypted, public half listed", locked.encrypted && locked.public.startsWith("ssh-ed25519 ") && $$("#keys .host-target")[1].textContent === "ed25519 with passphrase, not assigned", $$("#keys .host-target")[1].textContent);
    $$("#keys .host-edit")[1].click();
    $$("#keys .host-edit")[1].click();
    await until("back to a single key", () => $$("#keys .host").length === 1);
    // Public test key of the ssh-key crate, in PuTTY format.
    addKey("putty", "paste", "PuTTY-User-Key-File-3: ssh-ed25519\r\nEncryption: none\r\nComment: user@example.com\r\nPublic-Lines: 2\r\nAAAAC3NzaC1lZDI1NTE5AAAAILM+rvN+ot98qgEN796jTiQfZfG1KaT0PtFDJ/XF\r\nSqti\r\nPrivate-Lines: 1\r\nAAAAILYGwiLRDBba4WxwpNRRc0cuxhfgXGVpINJuVsCPtZHt\r\nPrivate-MAC: 94140d0344fad6aa1bf7b71e9c93db11ccac8a232f8a51e11c024869d608c82d\r\n");
    await until("PuTTY key added", () => $$("#keys .host").length === 2);
    await check("PuTTY .ppk key accepted and read", $$("#keys .host-target")[1].textContent === "ed25519, not assigned" && (await call("keys_list"))[1].public.startsWith("ssh-ed25519 "), $$("#keys .host-target")[1].textContent);
    $$("#keys .host-edit")[1].click();
    $$("#keys .host-edit")[1].click();
    await until("PuTTY key deleted", () => $$("#keys .host").length === 1);

    // --- key authorised on a host, like ssh-copy-id: added once, recognised the second time
    const deployKey = async () => {
      $("#keys [role=status]")?.remove();
      $("#keys .host-deploy").click();
      await until("hosts offered for the key", () => $$("[role=menuitem]").some((item) => item.textContent === "Renamed test"));
      $$("[role=menuitem]").find((item) => item.textContent === "Renamed test").click();
      await until("deployment answered", () => $("#keys [role=status], #keys [role=alert]") !== null);
      return $("#keys [role=status]")?.textContent;
    };
    await check("key authorised on the host", (await deployKey()) === "deploy is now authorised on Renamed test.");
    await check("key already authorised: nothing added twice", (await deployKey()) === "deploy was already authorised on Renamed test.");

    $("#nav-hosts").click();
    editRow("Renamed test");
    fillHost({ auth: "key" });
    await check("keychain key offered, free path hidden", $("#f-key").value === made.path && $("#f-key-path").closest("label").hidden && !$("#f-key").closest("label").hidden);
    await save();
    await check("host linked to the keychain key", (await call("hosts_list"))[0].auth.path === made.path);
    $("#nav-keys").click();
    await check("the key names its host", keyLine() === "ed25519, Renamed test", keyLine());
    const trash = () => $("#keys .host-edit");
    trash().click();
    trash().click();
    await until("deletion refused while a host uses it", () => $("#keys [role=alert]")?.textContent === "Still used by Renamed test");

    $("#nav-hosts").click();
    editRow("Renamed test");
    fillHost({ auth: "password", password: "secret" });
    await save();
    $("#nav-keys").click();
    trash().click();
    await check("first click: confirmation asked", trash().classList.contains("confirm") && (await call("keys_list")).length === 1);
    trash().click();
    await until("key deleted", () => $("#keys .blank") !== null);
    await check("empty keychain after deletion", (await call("keys_list")).length === 0);
    $("#nav-hosts").click();
    await check("back to the hosts", !$("#hosts").hidden && $("#keys").hidden && hostNames().join() === "Renamed test", hostNames().join());

    // --- import from an OpenSSH config: the sandbox has none, the error must be reported
    $("#import-hosts").click();
    $("#i-kind").value = "config";
    $("#i-kind").dispatchEvent(new Event("change"));
    await check("OpenSSH config: passphrase hidden, file optional", $("#i-passphrase").closest("label").hidden && !$("#i-path").required);
    $("#import-dialog button[value=run]").click();
    await until("missing config reported", () => $("#import-message").textContent.startsWith("Cannot read"));
    await check("nothing imported without a config", (await call("hosts_list")).length === 1);
    $("#import-dialog button[value=cancel]").click();

    // --- custom dropdowns, browser context menu and shortcuts disabled
    $("#new-host").click();
    const authButton = $("#f-auth + .select-button");
    const authList = $("#f-auth ~ .select-list");
    await check("native select hidden, button in its image", $("#f-auth").hidden && authButton.textContent === "Password" && $$("select:not([hidden])").length === 0, authButton.textContent);
    authButton.click();
    await until("custom list open", () => authList.matches(":popover-open") && authList.querySelectorAll("[role=option]").length === 3);
    await check("current option marked, pointer cursor", authList.querySelector("[aria-selected=true]").textContent === "Password" && getComputedStyle(authList.querySelector("[role=option]")).cursor === "pointer");
    authList.querySelectorAll("[role=option]")[1].click();
    await check("choice carried over to the select and the form", $("#f-auth").value === "key" && authButton.textContent === "SSH key" && !$("#f-key").closest("label").hidden && !authList.matches(":popover-open"), authButton.textContent);
    $("#f-auth").value = "password";
    await check("value set by code reflected on the button", authButton.textContent === "Password");
    hostDialog.querySelector("button[value=cancel]").click();
    const menu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    document.body.dispatchEvent(menu);
    const reload = new KeyboardEvent("keydown", { key: "r", ctrlKey: true, bubbles: true, cancelable: true });
    document.body.dispatchEvent(reload);
    const paste = new KeyboardEvent("keydown", { key: "v", ctrlKey: true, bubbles: true, cancelable: true });
    document.body.dispatchEvent(paste);
    await check("right click and Ctrl+R disabled, Ctrl+V intact", menu.defaultPrevented && reload.defaultPrevented && !paste.defaultPrevented);

    // --- custom group suggestions (no browser datalist)
    $("#new-host").click();
    const groupInput = $("#f-group");
    const groupList = $("#f-group + .select-list");
    const typeGroup = (value) => {
      groupInput.value = value;
      groupInput.dispatchEvent(new Event("input", { bubbles: true }));
    };
    typeGroup("");
    await check("known groups offered by the app", !groupInput.hasAttribute("list") && groupList.matches(":popover-open") && groupList.textContent === "Tests", groupList.textContent);
    typeGroup("zz");
    await check("no suggestion: list closed", !groupList.matches(":popover-open"));
    typeGroup("te");
    groupInput.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    const takeIt = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    groupInput.dispatchEvent(takeIt);
    await check("arrow then Enter: suggestion taken without submitting the form", groupInput.value === "Tests" && takeIt.defaultPrevented && !groupList.matches(":popover-open") && hostDialog.open, groupInput.value);
    typeGroup("t");
    groupList.querySelector("[role=option]").click();
    await check("suggestion chosen by click", groupInput.value === "Tests" && !groupList.matches(":popover-open"));
    hostDialog.querySelector("button[value=cancel]").click();

    // --- SFTP page: nothing opens before the choice; SFTP tab without a terminal, distinct label and icon
    $("#sftp-tab").click();
    await check(
      "SFTP: choice page, no tab opened",
      $$(".tab").length === 0 && !$("#empty").hidden && $("#sftp-tab").classList.contains("active") && !$("#home-tab").classList.contains("active") && getComputedStyle($("#home-actions")).display === "none",
    );
    const targets = () => $$("#hosts .host-target").map((node) => node.textContent).join();
    await check("SFTP cards: hosts without a pencil, then local disk", targets() === "sftp, test,this computer" && $("#hosts .host-edit") === null && $("#hosts .host-files") === null, targets());
    $("#hosts .host-open").click();
    await until("files opened from the SFTP page", () => $$(".tab").length === 1 && leaves()[1]?.dataset.state === "connected");
    const sftpTab = $(".tab");
    const kindOf = (tab) => getComputedStyle(tab.querySelector(".tab-select"), "::before").content;
    await check("SFTP tab labelled and shown with a folder icon", kindOf(sftpTab) === '"SFTP"' && sftpTab.querySelector(".tab-tile path").getAttribute("d").startsWith("M2 4a1"), kindOf(sftpTab));
    press(leaves()[1], "Split down");
    const sftpCards = () => [...leaves()[2].querySelectorAll(".picker .pick")].map((node) => node.getAttribute("aria-label")).join();
    await check("pane added in the SFTP tab: files only", leaves()[2].querySelector(".segmented") === null && sftpCards() === "Files of Renamed test,Local files" && $$(".tab-root:not([hidden]) .xterm").length === 0, sftpCards());
    sftpTab.querySelector(".tab-close").click();
    $("#home-tab").click();
    await check("back to Hosts: management and pencil are back", targets() === "ssh, test" && $("#hosts .host-edit") !== null && getComputedStyle($("#sidebar")).display !== "none", targets());

    // --- SSH tab: terminals only, server command history
    $(".host-open").click();
    await until("SSH tab open", () => $$(".tab").length === 1 && state(0) === "connected");
    await check("SSH tab labelled and shown with a terminal icon", kindOf($(".tab")) === '"SSH"' && !$(".tab-tile path").getAttribute("d").startsWith("M2 4a1"), kindOf($(".tab")));
    press(leaves()[0], "Split right");
    const sshCards = () => [...leaves()[1].querySelectorAll(".picker .pick")].map((node) => node.getAttribute("aria-label")).join();
    await check("SSH tab: terminals only, no switch to files", leaves()[1].querySelector(".segmented") === null && sshCards() === "Terminal on Renamed test", sshCards());
    press(leaves()[1], "Close pane");
    await check("no history outside an open terminal", leaves()[0].querySelector(".history") === null && !leaves()[0].querySelector(".leaf-history").hidden);
    press(leaves()[0], "History and snippets");
    const past = () => [...leaves()[0].querySelectorAll(".history-list button")].map((node) => node.textContent);
    await until("history loaded", () => past().length === 3);
    await check("history: recent first, without duplicate", past().join("|") === "tail -f storage/logs/laravel.log|cd /var/www/site|php artisan migrate --force", past().join("|"));
    const historyFilter = leaves()[0].querySelector(".history input");
    historyFilter.value = "ARTISAN";
    historyFilter.dispatchEvent(new Event("input", { bubbles: true }));
    await check("history filtered", past().join() === "php artisan migrate --force", past().join());
    leaves()[0].querySelector(".history-list button").click();
    await until("command placed in the terminal", () => screen().includes("php artisan migrate --force"));
    // Typed in this terminal: listed first at once, without waiting for the shell to write its history file.
    historyFilter.value = "";
    historyFilter.dispatchEvent(new Event("input", { bubbles: true }));
    leaves()[0].querySelector(".xterm-helper-textarea").focus();
    type("\r");
    await sleep(300);
    await check("history: a line without a prompt is not a command", past().length === 3, past().join("|"));
    type("user@host:~$ git status > out.txt");
    await until("typed command echoed", () => screen().includes("git status > out.txt"));
    type("\r");
    await until("history: command of the open session listed first", () => past()[0] === "git status > out.txt", 5000);
    await check("history: typed command added once, remote ones kept", past().length === 4 && past()[1] === "tail -f storage/logs/laravel.log", past().join("|"));

    // --- snippets: saved commands in the same panel, sent to one terminal or to all of the tab
    const side = () => leaves()[0].querySelector(".history");
    const listMode = (label) => [...side().querySelectorAll(".segmented button")].find((node) => node.textContent === label).click();
    const saved = () => [...side().querySelectorAll(".snippet-row > button:first-child")].map((node) => node.textContent);
    listMode("Snippets");
    await check("snippets: empty at first, form shown", saved().length === 0 && !side().querySelector(".snippet-add").hidden && side().querySelector(".hint") !== null);
    side().querySelector('[aria-label="Snippet name"]').value = "Load";
    side().querySelector('[aria-label="Snippet command"]').value = "uptime";
    side().querySelector(".snippet-add").requestSubmit();
    listMode("History");
    [...side().querySelectorAll(".history-list button")].find((node) => node.textContent === "cd /var/www/site").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 300, clientY: 300 }));
    $$("[role=menuitem]").find((item) => item.textContent === "Save as snippet").click();
    listMode("Snippets");
    const bin = side().querySelector(".snippet-row .icon").getBoundingClientRect();
    await check(
      "snippets: saved from the form and from the history, kept in storage",
      saved().join("|") === "Load|cd /var/www/site" && JSON.parse(localStorage.getItem("amarre.snippets")).length === 2 && bin.width === 28 && side().querySelector(".snippet-row").getBoundingClientRect().height === 28,
      saved().join("|"),
    );
    side().querySelector(".snippet-row button").click();
    await until("snippet placed at the prompt", () => text(leaves()[0]).includes("uptime"));
    press(leaves()[0], "Split right");
    leaves()[1].querySelector('[aria-label="Terminal on Renamed test"]').click();
    await until("second terminal for the snippets", () => state(1) === "connected" && text(leaves()[1]).includes("Amarre test server"));
    for (const node of side().querySelectorAll(".history-option input")) node.click();
    side().querySelectorAll(".snippet-row > button:first-child")[1].click();
    await until("snippet run in every terminal of the tab", () => text(leaves()[0]).includes("cd /var/www/site") && text(leaves()[1]).includes("cd /var/www/site"));
    listMode("History");
    await check("snippet run at once: counted as a command of the session", past()[0] === "cd /var/www/site" && past().length === 4, past().join("|"));
    listMode("Snippets");
    // Edited in place: the name and the command change, the rank stays, nothing is duplicated.
    const snippetForm = side().querySelector(".snippet-add");
    await check("snippet form: adds by default, nothing to cancel", button(snippetForm, "Save snippet") !== undefined && button(snippetForm, "Cancel").hidden);
    side().querySelector('[aria-label="Edit snippet Load"]').click();
    await check("snippet edit: form filled with the snippet", side().querySelector('[aria-label="Snippet name"]').value === "Load" && side().querySelector('[aria-label="Snippet command"]').value === "uptime" && button(snippetForm, "Save changes") !== undefined && !button(snippetForm, "Cancel").hidden);
    button(snippetForm, "Cancel").click();
    await check("snippet edit cancelled: form emptied, nothing changed", side().querySelector('[aria-label="Snippet command"]').value === "" && saved().join("|") === "Load|cd /var/www/site");
    side().querySelector('[aria-label="Edit snippet Load"]').click();
    side().querySelector('[aria-label="Snippet name"]').value = "Disk";
    side().querySelector('[aria-label="Snippet command"]').value = "df -h";
    snippetForm.requestSubmit();
    await check("snippet edited in place", saved().join("|") === "Disk|cd /var/www/site" && localStorage.getItem("amarre.snippets") === '[{"name":"Disk","command":"df -h"},{"name":"","command":"cd /var/www/site"}]' && button(snippetForm, "Save snippet") !== undefined, localStorage.getItem("amarre.snippets"));
    for (const node of side().querySelectorAll('.snippet-row [aria-label^="Delete snippet"]')) node.click();
    await check("snippets deleted", saved().length === 0 && localStorage.getItem("amarre.snippets") === "[]");
    press(leaves()[1], "Close pane");
    press(leaves()[0], "History and snippets");
    await check("history panel closed", leaves()[0].querySelector(".history") === null);
    $(".tab-close").click();

    // --- app tooltips in place of the browser ones
    const hovered = $("#layout-grid");
    // The real pointer, when it rests on the window, hovers too as the page changes under it: that would move the tip away.
    let realHovers = 0;
    const ignoreReal = (event) => {
      if (!event.isTrusted) return;
      realHovers += 1;
      event.stopImmediatePropagation();
    };
    window.addEventListener("pointerover", ignoreReal, true);
    hovered.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    await check("title removed on hover, text kept for the app", !hovered.hasAttribute("title") && hovered.dataset.tip === "Grid of four panes" && !$(".tip").matches(":popover-open"));
    await until("tooltip shown after a delay", () => $(".tip").matches(":popover-open") && $(".tip").textContent === "Grid of four panes", 3000);
    window.removeEventListener("pointerover", ignoreReal, true);
    await check("real pointer kept out of the tooltip step", true, `${realHovers} hovers ignored`);
    window.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    await check("tooltip hidden on click", !$(".tip").matches(":popover-open"));

    // --- tabs: browser-like groups, order by drag
    for (let i = 0; i < 3; i++) {
      $("#home-tab").click();
      $(".host-open").click();
    }
    await until("three tabs open", () => $$(".tab").length === 3 && state(0) === "connected");
    const tabLine = () => [...$("#tabs").children].map((node) => (node.classList.contains("tab-group") ? `[${node.textContent}]` : node.hidden ? "-" : "t")).join("");
    const menuOn = (node, label) => {
      node.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 300, clientY: 20 }));
      $$("[role=menuitem]").find((item) => item.textContent === label).click();
    };
    const grouped = (tab) => tab.style.getPropertyValue("--group") !== "transparent";
    const order = (...expected) => $$(".tab").every((tab, index) => tab === expected[index]);
    const [first, second, third] = $$(".tab");
    menuOn(second, "Add to new group");
    await check("group created around the tab, menu closed", tabLine() === "t[Group 1]tt" && grouped(second) && !grouped(third) && $$("[role=menu]").length === 0, tabLine());
    menuOn(third, "Move to Group 1");
    menuOn(first, "Move to Group 1");
    await check("tabs added to the group, placed right after it", tabLine() === "[Group 1]ttt" && order(second, third, first) && grouped(first), tabLine());
    $(".tab-group").click();
    await check("group collapsed: tabs hidden, count shown", tabLine() === "[Group 1 3]---" && !$("#roots").hidden, tabLine());
    $(".tab-group").click();
    menuOn($(".tab-group"), "Rename group");
    $(".tab-group-name").value = "Prod";
    $(".tab-group-name").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    menuOn(first, "Remove from group");
    await check("group renamed, tab taken out of the group", tabLine() === "[Prod]ttt" && order(second, third, first) && !grouped(first), tabLine());

    const drag = (tab, onto, share) => {
      const from = tab.getBoundingClientRect();
      const to = onto.getBoundingClientRect();
      tab.querySelector(".tab-select").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: from.left + from.width / 2, clientY: from.top + 10 }));
      window.dispatchEvent(new PointerEvent("pointermove", { clientX: to.left + to.width * share, clientY: to.top + 10 }));
      window.dispatchEvent(new PointerEvent("pointerup", {}));
    };
    drag(first, second, 0.25);
    await check("tab dragged to the front, out of the group", tabLine() === "t[Prod]tt" && order(first, second, third) && !grouped(first), tabLine());
    drag(first, third, 0.25);
    await check("tab dragged between two tabs of the group: it joins it", tabLine() === "[Prod]ttt" && order(second, first, third) && grouped(first), tabLine());
    menuOn(first, "Remove from group");
    const chip = $(".tab-group").getBoundingClientRect();
    const lone = first.getBoundingClientRect();
    $(".tab-group").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: chip.left + 5, clientY: chip.top + 5 }));
    window.dispatchEvent(new PointerEvent("pointermove", { clientX: lone.left + lone.width * 0.75, clientY: lone.top + 10 }));
    window.dispatchEvent(new PointerEvent("pointerup", {}));
    await check("whole group dragged after a tab", tabLine() === "t[Prod]tt" && order(first, second, third), tabLine());
    await sleep(50);
    menuOn($(".tab-group"), "Close group");
    await until("group closed with its tabs", () => $$(".tab").length === 1 && tabLine() === "t");
    $(".tab-close").click();

    // --- live move to a new window, which then sends the tab back (see the start of the scenario)
    $("#home-tab").click();
    $(".host-open").click();
    await until("tab to move connected", () => $$(".tab").length === 1 && state(0) === "connected");
    type("before");
    await until("echo before the move", () => screen().includes("before"));
    press(leaves()[0], "Split right");
    menuOn($(".tab"), "Add to new group");
    menuOn($(".tab-group"), "Rename group");
    $(".tab-group-name").value = "Prod";
    $(".tab-group-name").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    const windowCount = async (wanted) => {
      let count = 0;
      for (let i = 0; i < 150 && count !== wanted; i++) {
        count = (await call("windows_list")).length;
        await sleep(100);
      }
      return count;
    };
    menuOn($(".tab-group"), "Send to new window");
    await until("tab gone from the main window", () => $$(".tab").length === 0 && !$("#empty").hidden);
    await check("a second Amarre window is open", (await windowCount(2)) === 2);
    await until("tab sent back by the second window", () => $$(".tab").length === 1 && state(0) === "connected", 60000);
    await until("return: output of both windows replayed", () => text(leaves()[0]).includes("before") && text(leaves()[0]).includes("after"));
    await check("return: group and layout kept", $(".tab-group").textContent === "Prod" && leaves().length === 2 && leaves()[1].querySelector(".picker") !== null);
    focus(leaves()[0]);
    type("again");
    await until("return: the same session goes on", () => text(leaves()[0]).includes("again"));
    await check("the emptied window closed itself", (await windowCount(1)) === 1);
    $(".tab-close").click();

    // --- ".." row: goes up to the parent folder, absent at the root
    $("#sftp-tab").click();
    $("#hosts .host-open").click();
    await until("tab for the .. row", () => $$(".tab").length === 1 && state(0) === "connected");
    await until("files for the .. row", () => leaves()[1].dataset.state === "connected" && row(leaves()[1], "site"));
    const here = path(leaves()[1]).value;
    enter(leaves()[1], "site");
    await until("in the subfolder", () => path(leaves()[1]).value === here + "/site");
    await check(".. row at the top of the list", leaves()[1].querySelector("tbody tr")?.dataset.name === "..");
    goUp(leaves()[1]);
    await until(".. row: back to the parent", () => path(leaves()[1]).value === here);
    for (let i = 0; i < 4 && path(leaves()[1]).value !== "/"; i++) {
      const from = path(leaves()[1]).value;
      goUp(leaves()[1]);
      await until("going up", () => path(leaves()[1]).value !== from);
    }
    await sleep(300);
    await check("root: no .. row", path(leaves()[1]).value === "/" && !upRow(leaves()[1]), path(leaves()[1]).value);
    $(".tab-close").click();
    await sleep(300);

    // --- drop from Windows: the Tauri event is replayed, the folder arrives in the targeted pane
    $("#sftp-tab").click();
    $("#hosts .host-open").click();
    await until("tab for the drop", () => $$(".tab").length === 1 && state(0) === "connected");
    await until("files for the drop", () => leaves()[1].dataset.state === "connected" && row(leaves()[1], "site"));
    const localHome = await call("fs_home", { fs: { kind: "local" } });
    await call("fs_mkdir", { fs: { kind: "local" }, path: localHome + "\\dropped" });
    await call("fs_mkdir", { fs: { kind: "local" }, path: localHome + "\\dropped\\inside" });
    const zone = leaves()[1].querySelector(".files").getBoundingClientRect();
    const dropAt = (x, y) =>
      call("plugin:event|emit_to", {
        target: { kind: "Webview", label: "main" },
        event: "tauri://drag-drop",
        payload: { paths: [localHome + "\\dropped"], position: { x: x * devicePixelRatio, y: y * devicePixelRatio } },
      });
    await dropAt(zone.left + zone.width / 2, 10);
    await sleep(600);
    await check("drop outside a file pane: nothing", !row(leaves()[1], "dropped"));
    await dropAt(zone.left + zone.width / 2, zone.top + zone.height / 2);
    await until("folder dropped from Windows arrived on the server", () => row(leaves()[1], "dropped"));
    enter(leaves()[1], "dropped");
    await until("content of the dropped folder", () => row(leaves()[1], "inside"));
    $(".tab-close").click();
    await sleep(300);

    // --- right click in the files: create, rename, permissions, delete
    $("#sftp-tab").click();
    $("#hosts .host-open").click();
    await until("tab for the right click", () => $$(".tab").length === 1 && state(0) === "connected");
    await until("files for the right click", () => leaves()[1].dataset.state === "connected" && row(leaves()[1], "site"));
    const pane = leaves()[1];
    const items = () => $$("[role=menuitem]").map((item) => item.textContent).join("|");
    pane.querySelector(".files-list").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 300, clientY: 300 }));
    await check("right click on empty space: creation only", items() === "New file|New folder|Refresh", items());
    $$("[role=menuitem]")[0].click();
    answer(pane, "note.txt");
    await until("file created from the menu", () => row(pane, "note.txt")?.dataset.kind === "file");
    // --- built-in editor: double click on a file, text saved on the server
    row(pane, "note.txt").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await until("editor opened on the file", () => $("dialog.editor")?.open && document.activeElement === $(".editor-text"));
    const editor = $("dialog.editor");
    const editorNote = () => editor.querySelector(".editor-note").textContent;
    await check("editor: empty file, its path as title", $(".editor-text").value === "" && editor.querySelector("h2").textContent.endsWith("/home/test/note.txt"), editor.querySelector("h2").textContent);
    $(".editor-text").value = "line one\nline two";
    $(".editor-text").dispatchEvent(new Event("input", { bubbles: true }));
    button(editor, "Close").click();
    await check("editor: unsaved text is not thrown away at the first Close", editor.open && editorNote().startsWith("Unsaved changes"), editorNote());
    $(".editor-text").dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true }));
    await until("editor: saved with Ctrl+S", () => editorNote() === "Saved");
    await until("file list refreshed behind the editor", () => row(pane, "note.txt").children[1].textContent === "17 B");
    button(editor, "Close").click();
    await check("editor closed once saved", $("dialog.editor") === null);
    menuOn(row(pane, "note.txt"), "Edit");
    await until("editor reopened from the menu, with the saved text", () => $(".editor-text")?.value === "line one\nline two");
    button($("dialog.editor"), "Close").click();
    menuOn(pane.querySelector(".files-list"), "New file");
    answer(pane, "note.txt");
    await until("creation refused on a taken name", () => pane.querySelector(".files-message").textContent.includes("already taken"));

    // The connection of an idle file pane ends: seen without a click, then back in the same folder.
    const folderBefore = path(pane).value;
    menuOn(row(pane, "note.txt"), "Edit");
    await until("editor open before the connection drops", () => $(".editor-text")?.value === "line one\nline two");
    // Test hook of the server: this name ends the connection.
    menuOn(pane.querySelector(".files-list"), "New folder");
    answer(pane, "!drop");
    await until("files: lost connection seen by itself", () => pane.dataset.state === "closed" && /^Connection lostReconnecting in [12] s \(attempt 1\)Reconnect nowStop$/.test(strip(pane)));
    await until("files: reconnected by itself", () => pane.dataset.state === "connected" && strip(pane) === "", 8000);
    await until("files: same folder after the reconnection", () => path(pane).value === folderBefore && Boolean(row(pane, "note.txt")));
    $(".editor-text").value = "line one\nline 2";
    $(".editor-text").dispatchEvent(new Event("input", { bubbles: true }));
    button($("dialog.editor"), "Save").click();
    await until("files: an editor left open saves after the reconnection", () => $(".editor-note").textContent === "Saved");
    button($("dialog.editor"), "Close").click();
    menuOn(pane.querySelector(".files-list"), "New folder");
    answer(pane, "box");
    await until("folder created from the menu", () => row(pane, "box")?.dataset.kind === "dir");
    row(pane, "box").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 300, clientY: 300 }));
    await check("right click on a folder: it is selected, full menu", row(pane, "box").ariaSelected === "true" && items() === "Open|Rename|Copy|Cut|Calculate size|Permissions|Delete|New file|New folder|Refresh", items());
    $$("[role=menuitem]")[1].click();
    answer(pane, "crate");
    await until("renamed from the menu", () => row(pane, "crate") && !row(pane, "box"));
    menuOn(row(pane, "note.txt"), "Permissions");
    answer(pane, "600");
    await until("permissions changed from the menu", () => row(pane, "note.txt")?.lastElementChild.textContent === "-rw------- 600");
    // Copy, cut and paste: on the server itself, without going through a second pane.
    menuOn(row(pane, "note.txt"), "Copy");
    menuOn(pane.querySelector(".files-list"), "Paste");
    await until("copy pasted beside the original, under another name", () => row(pane, "note copy.txt"));
    await check("copy on the server: original kept, report shown", row(pane, "note.txt") !== undefined && outcome(pane) === "Done: 1 file copied.", outcome(pane));
    pane.querySelector(".files-report").hidden = true;
    menuOn(row(pane, "note copy.txt"), "Cut");
    enter(pane, "crate");
    await until("in the folder to paste into", () => path(pane).value.endsWith("/crate"));
    menuOn(pane.querySelector(".files-list"), "Paste");
    await until("cut file moved into the folder", () => row(pane, "note copy.txt"));
    goUp(pane);
    await until("back from the folder", () => row(pane, "crate"));
    pane.querySelector(".files-list").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 300, clientY: 300 }));
    await check("move on the server: gone from where it was, nothing left to paste", !row(pane, "note copy.txt") && items() === "New file|New folder|Refresh", items());
    $("[role=menu]").remove();
    menuOn(row(pane, "note.txt"), "Delete");
    const beside = () => $(".flyout").getBoundingClientRect().left >= $("[role=menu]").getBoundingClientRect().right;
    await check(
      "deletion: in red, confirmation to the right of the menu, nothing deleted",
      $$("[role=menuitem]").find((item) => item.textContent === "Delete").classList.contains("danger") && $(".flyout .files-ask").textContent.startsWith("Delete note.txt?") && beside() && row(pane, "note.txt") !== undefined,
    );
    button($(".flyout"), "Cancel").click();
    await check("deletion cancelled: panel and menu closed", !$(".flyout") && !$("[role=menu]") && row(pane, "note.txt") !== undefined);
    row(pane, "note.txt").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: innerWidth - 20, clientY: 300 }));
    $$("[role=menuitem]").find((item) => item.textContent === "Rename").click();
    await check("no room on the right: panel to the left of the menu", $(".flyout").getBoundingClientRect().right <= $("[role=menu]").getBoundingClientRect().left);
    button($(".flyout"), "Cancel").click();
    for (const name of ["note.txt", "crate"]) {
      menuOn(row(pane, name), "Delete");
      button($(".flyout"), "Delete").click();
      await until(`deleted from the menu: ${name}`, () => !row(pane, name));
    }
    button(pane, "New folder").click();
    await check("bar button: panel under the button", $(".flyout").getBoundingClientRect().top >= button(pane, "New folder").getBoundingClientRect().bottom);
    button($(".flyout"), "Cancel").click();
    $(".tab-close").click();
    await sleep(300);

    // --- settings: built-in themes, custom theme, interface size
    $("#home-tab").click();
    $("#nav-settings").click();
    await check("settings page in place of the hosts", !$("#settings").hidden && $("#home-bar").hidden && $("#hosts").hidden && $("#nav-settings").hasAttribute("aria-current"));
    const themeCard = (name) => $$(".theme-card").find((card) => (card.lastElementChild ?? card).textContent === name);
    const cssVar = (name) => document.documentElement.style.getPropertyValue(name);
    themeCard("Slate").click();
    themeCard("Paper").click();
    await check("light theme applied", cssVar("--bg") === "#f6f7f9" && cssVar("color-scheme") === "light" && themeCard("Paper").ariaPressed === "true" && getComputedStyle(document.body).color === "rgb(22, 26, 34)", cssVar("--bg"));
    themeCard("New theme").click();
    await check("custom theme: copy of the current theme, editor open", $('.theme-editor [name="bg"]')?.value === "#f6f7f9" && themeCard("Custom 1")?.ariaPressed === "true");
    const colour = $('.theme-editor [name="bg"]');
    colour.click();
    const area = $(".flyout .picker-area");
    await check("colour picker: app panel in place of the browser's", area !== null && $("input[type=color]") === null && $(".picker-hex").value === "#f6f7f9", $(".picker-hex")?.value);
    const areaBox = area.getBoundingClientRect();
    area.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: areaBox.right, clientY: areaBox.top }));
    window.dispatchEvent(new PointerEvent("pointerup"));
    $(".picker-hue").value = "0";
    $(".picker-hue").dispatchEvent(new Event("input", { bubbles: true }));
    await check("colour picker: area corner and hue slider give pure red, applied live", cssVar("--bg") === "#ff0000" && $(".picker-hex").value === "#ff0000" && colour.value === "#ff0000", cssVar("--bg"));
    $(".picker-hex").value = "#102030";
    $(".picker-hex").dispatchEvent(new Event("input", { bubbles: true }));
    await check("colour picker: hex code moves the area", Math.abs(parseFloat($(".picker-thumb").style.left) - 66.7) < 1, $(".picker-thumb").style.left);
    await check("colour changed: applied at once, dark scheme", cssVar("--bg") === "#102030" && cssVar("color-scheme") === "dark");
    $(".flyout").hidePopover();
    await sleep(200);
    const themeName = $('.theme-editor [aria-label="Theme name"]');
    themeName.value = "Abysse";
    themeName.dispatchEvent(new Event("change", { bubbles: true }));
    await check("theme renamed and saved", themeCard("Abysse") !== undefined && JSON.parse(localStorage.getItem("amarre.settings")).custom[0].colors.bg === "#102030");
    // A snippet and a tunnel travel in the same file as the theme.
    localStorage.setItem("amarre.snippets", JSON.stringify([{ name: "Deploy", command: "php artisan migrate" }]));
    const carried = { id: "t-1", hostId: (await call("hosts_list"))[0].id, localPort: 47616, remoteHost: "localhost", remotePort: 5432, kind: "local", auto: false };
    localStorage.setItem("amarre.tunnels", JSON.stringify([carried]));
    $("#export-hosts").click();
    set("x-kind", "plain");
    $("#x-kind").dispatchEvent(new Event("change"));
    set("x-path", `${home}\\themes.json`);
    run(exportDialog);
    await until("export with a custom theme", () => said(exportDialog).startsWith("Exported"));
    await check("export: custom theme, snippet and tunnel included", said(exportDialog) === "Exported: 1 host, no secrets, 1 theme, 1 snippet, 1 tunnel.", said(exportDialog));
    exportDialog.querySelector("button[value=cancel]").click();
    localStorage.removeItem("amarre.snippets");
    localStorage.removeItem("amarre.tunnels");
    const ratio = devicePixelRatio;
    const sizeButton = (label) => $$("#settings .segmented button").find((node) => node.textContent === label);
    sizeButton("125 %").click();
    await sleep(500);
    await check("interface size: 125 %", Math.abs(devicePixelRatio / ratio - 1.25) < 0.02 && sizeButton("125 %").ariaPressed === "true", String(devicePixelRatio / ratio));
    sizeButton("100 %").click();
    // Languages: one per file of src/locales; the choice is saved and applies at once, without a restart.
    await check("language: English in use, French offered", sizeButton("English")?.ariaPressed === "true" && sizeButton("Fran\u00e7ais")?.ariaPressed === "false");
    sizeButton("Fran\u00e7ais").click();
    const texts = () => [document.documentElement.lang, $("#settings h2").textContent, $("#new-host").textContent.trim(), $("#search").placeholder].join("|");
    await check(
      "language saved, interface in French at once",
      JSON.parse(localStorage.getItem("amarre.settings")).language === "fr" && sizeButton("Fran\u00e7ais").ariaPressed === "true" && texts() === "fr|Langue|Nouvel h\u00f4te|Rechercher des h\u00f4tes, adresses, groupes",
      texts(),
    );
    sizeButton("English").click();
    // AI assistants: off by default; the switch writes the file the MCP server reads.
    await until("AI section drawn", () => $("#mcp-enabled") !== null);
    await check("AI assistants: off by default, no command shown", !$("#mcp-enabled").checked && !$(".mcp-command") && (await call("mcp_status")).enabled === false);
    $("#mcp-enabled").click();
    await until("AI assistants switched on", () => $(".mcp-command") !== null);
    await check("AI assistants: switched on, command to add it shown", (await call("mcp_status")).enabled && / mcp$/.test($(".mcp-command code").textContent), $(".mcp-command code").textContent);
    $("#mcp-enabled").click();
    await until("AI assistants switched off", () => $(".mcp-command") === null);
    await check("AI assistants: switched off again", (await call("mcp_status")).enabled === false);
    await check("language set back, interface in English again", JSON.parse(localStorage.getItem("amarre.settings")).language === "en" && texts() === "en|Language|New host|Search hosts, addresses, groups", texts());
    await sleep(500);
    await check("interface size: back to 100 %", Math.abs(devicePixelRatio / ratio - 1) < 0.02, String(devicePixelRatio / ratio));
    button($(".theme-editor"), "Delete theme").click();
    await check("custom theme deleted: back to the default theme", cssVar("--bg") === "#1d2033" && !$(".theme-editor") && !themeCard("Abysse") && JSON.parse(localStorage.getItem("amarre.settings")).custom.length === 0);
    $("#import-hosts").click();
    set("i-kind", "amarre");
    $("#i-kind").dispatchEvent(new Event("change"));
    set("i-path", `${home}\\themes.json`);
    run(importDialog);
    await until("import with a custom theme", () => said(importDialog).startsWith("Imported"), 60000);
    await check(
      "import: custom theme back, not applied by itself",
      said(importDialog) === "Imported: 0 hosts added, 1 updated, 0 secrets, 0 keys, 1 theme, 1 snippet, 1 tunnel." && themeCard("Abysse") !== undefined && cssVar("--bg") === "#1d2033" && JSON.parse(localStorage.getItem("amarre.settings")).custom[0].colors.bg === "#102030",
      said(importDialog),
    );
    await check(
      "import: snippet and tunnel back",
      localStorage.getItem("amarre.snippets") === '[{"name":"Deploy","command":"php artisan migrate"}]' && localStorage.getItem("amarre.tunnels") === JSON.stringify([carried]),
      `${localStorage.getItem("amarre.snippets")} ${localStorage.getItem("amarre.tunnels")}`,
    );
    localStorage.removeItem("amarre.snippets");
    localStorage.removeItem("amarre.tunnels");
    importDialog.querySelector("button[value=cancel]").click();
    themeCard("Abysse").click();
    button($(".theme-editor"), "Delete theme").click();
    themeCard("Midnight").click();
    $("#nav-hosts").click();
    await check("back to the hosts", $("#settings").hidden && !$("#home-bar").hidden && !$("#hosts").hidden);

    // --- tunnels: a local port forwarded through a host, started, refused when the port is taken, stopped, deleted
    localStorage.removeItem("amarre.tunnels");
    $("#nav-tunnels").click();
    await check("tunnels page in place of the hosts", !$("#tunnels").hidden && $("#home-bar").hidden && $("#hosts").hidden && $("#nav-tunnels").hasAttribute("aria-current"));
    const tunnelForm = $(".tunnel-add");
    const [tunnelPort, tunnelTarget, tunnelTargetPort] = tunnelForm.querySelectorAll("input");
    const tunnelRows = () => $$(".tunnel");
    const addTunnel = (targetPort) => {
      tunnelPort.value = "47615";
      tunnelTargetPort.value = targetPort;
      tunnelForm.requestSubmit();
    };
    await check("tunnel form: a host to go through, localhost as the destination", tunnelForm.querySelector("select").options.length > 0 && tunnelTarget.value === "localhost" && tunnelRows().length === 0);
    tunnelForm.requestSubmit();
    await check("tunnel form: no tunnel without a port", tunnelRows().length === 0);
    addTunnel("5432");
    await check("tunnel added, stopped", tunnelRows().length === 1 && ["localhost:47615", "to localhost:5432", "stopped"].every((part) => tunnelRows()[0].textContent.includes(part)), tunnelRows()[0]?.textContent);
    button(tunnelRows()[0], "Start").click();
    await until("tunnel running", () => tunnelRows()[0].textContent.includes("running"));
    await check("running tunnel counted in the sidebar", $("#tunnel-count").textContent === "1" && (await call("tunnel_running")).length === 1);
    addTunnel("80");
    button(tunnelRows()[1], "Start").click();
    await until("taken port reported", () => $("#tunnels [role=alert]").textContent !== "");
    await check("a local port already taken is reported", $("#tunnels [role=alert]").textContent.includes("Cannot listen on local port 47615") && tunnelRows()[1].textContent.includes("stopped"), $("#tunnels [role=alert]").textContent);
    button(tunnelRows()[0], "Stop").click();
    await until("tunnel stopped", () => tunnelRows()[0].textContent.includes("stopped"));
    await check("stopped tunnel no longer counted", $("#tunnel-count").textContent === "" && (await call("tunnel_running")).length === 0);
    // The other kinds: a SOCKS proxy (-D), then a port of the host that leads here (-R).
    const tunnelKind = (value) => {
      const kinds = tunnelForm.querySelectorAll("select")[1];
      kinds.value = value;
      kinds.dispatchEvent(new Event("change"));
    };
    const runTunnel = async (index) => {
      button(tunnelRows()[index], "Start").click();
      await until("tunnel of another kind running", () => tunnelRows()[index].textContent.includes("running"));
      button(tunnelRows()[index], "Stop").click();
      await until("tunnel of another kind stopped", () => tunnelRows()[index].textContent.includes("stopped"));
    };
    tunnelKind("dynamic");
    await check("SOCKS proxy: only a port of this computer is asked", tunnelTarget.closest("label").hidden && tunnelTargetPort.closest("label").hidden && !tunnelPort.closest("label").hidden);
    tunnelPort.value = "47618";
    tunnelForm.requestSubmit();
    await check("SOCKS proxy added", tunnelRows().length === 3 && tunnelRows()[2].textContent.includes("localhost:47618SOCKS proxy via"), tunnelRows()[2]?.textContent);
    await runTunnel(2);
    await check("SOCKS proxy started and stopped", $("#tunnels [role=alert]").textContent === "", $("#tunnels [role=alert]").textContent);
    tunnelKind("remote");
    await check("remote tunnel: no destination address, a port on each side", tunnelTarget.closest("label").hidden && !tunnelTargetPort.closest("label").hidden && tunnelTargetPort.closest("label").textContent.startsWith("Port opened on the host"));
    tunnelPort.value = "47619";
    tunnelTargetPort.value = "47620";
    tunnelForm.requestSubmit();
    await check("remote tunnel added: named by the port of the host", tunnelRows().length === 4 && tunnelRows()[3].textContent.includes(":47620to localhost:47619 on this computer"), tunnelRows()[3]?.textContent);
    await runTunnel(3);
    await check("remote tunnel started and stopped", $("#tunnels [role=alert]").textContent === "", $("#tunnels [role=alert]").textContent);
    // A host never opened in a terminal: the tunnel asks to trust it, as a terminal would.
    $("#nav-hosts").click();
    $("#new-host").click();
    fillHost({ name: "Alias", address: "localhost", port: "2222", user: "test", group: "", auth: "password", password: "secret", jump: "" });
    await save();
    await until("host under another name listed", () => hostNames().includes("Alias"));
    $("#nav-tunnels").click();
    tunnelForm.querySelector("select").value = (await call("hosts_list")).find((host) => host.name === "Alias").id;
    tunnelKind("local");
    tunnelPort.value = "47622";
    tunnelTargetPort.value = "5432";
    tunnelForm.requestSubmit();
    tunnelForm.querySelector("select").selectedIndex = 0;
    await check("tunnel through the unknown host added", tunnelRows().length === 5 && tunnelRows()[4].textContent.includes("Alias"), tunnelRows()[4]?.textContent);
    button(tunnelRows()[4], "Start").click();
    await until("tunnel asks to trust the host", () => trustDialog.open);
    await check("trust question names the host of the tunnel", $("#host-key-name").textContent === "Alias" && $("#fingerprint").textContent.startsWith("SHA256:"));
    trustDialog.querySelector("button[value=cancel]").click();
    await until("refused trust reported", () => $("#tunnels [role=alert]").textContent !== "");
    await check("tunnel not started without trust", $("#tunnels [role=alert]").textContent.includes("host not trusted") && tunnelRows()[4].textContent.includes("stopped"), $("#tunnels [role=alert]").textContent);
    button(tunnelRows()[4], "Start").click();
    await until("tunnel asks to trust the host (2)", () => trustDialog.open);
    trustDialog.querySelector("button[value=trust]").click();
    await until("tunnel running once the host is trusted", () => tunnelRows()[4].textContent.includes("running"));
    button(tunnelRows()[4], "Stop").click();
    await until("tunnel through the trusted host stopped", () => tunnelRows()[4].textContent.includes("stopped"));
    button(tunnelRows()[4], "Start").click();
    await until("trusted host: an outcome the second time", () => tunnelRows()[4].textContent.includes("running") || trustDialog.open || $("#tunnels [role=alert]").textContent !== "");
    await check("trust kept for the next tunnels", !trustDialog.open && tunnelRows()[4].textContent.includes("running"), `${trustDialog.open} ${$("#tunnels [role=alert]").textContent}`);
    button(tunnelRows()[4], "Stop").click();
    await until("tunnel through the trusted host stopped (2)", () => tunnelRows()[4].textContent.includes("stopped"));
    $("#nav-hosts").click();
    editRow("Alias");
    $("#delete-host").click();
    $("#delete-host").click();
    await until("host under another name deleted", () => !hostNames().includes("Alias"));
    $("#nav-tunnels").click();
    button(tunnelRows()[3], "Auto").click();
    await check("tunnel marked to start with the app", button(tunnelRows()[3], "Auto").ariaPressed === "true" && JSON.parse(localStorage.getItem("amarre.tunnels"))[3].auto === true);
    tunnelKind("local");
    while (tunnelRows().length > 0) {
      const left = tunnelRows().length;
      const cross = tunnelRows()[0].querySelector(".icon");
      cross.click();
      await check("tunnel deletion asks for a second click", tunnelRows().length === left && cross.classList.contains("confirm"));
      cross.click();
      await until("tunnel deleted", () => tunnelRows().length < left);
    }
    await check("tunnels deleted", localStorage.getItem("amarre.tunnels") === "[]");
    $("#nav-hosts").click();
    await check("back to the hosts from the tunnels", $("#tunnels").hidden && !$("#home-bar").hidden && !$("#hosts").hidden);

    // --- sidebar: present next to the sessions, hideable with the title bar button
    $("#home-tab").click();
    $(".host-open").click();
    await until("tab for the sidebar", () => $$(".tab").length === 1 && state(0) === "connected");
    const sideWidth = () => $("#sidebar").getBoundingClientRect().width;
    await check("sidebar next to a session, without a current page", sideWidth() > 100 && $("#empty").hidden && $("#sidebar").classList.contains("away"));
    const wide = leaves()[0].getBoundingClientRect().width;
    $("#menu-toggle").click();
    await sleep(200);
    await check(
      "menu button: sidebar hidden, the session takes the room, choice saved",
      sideWidth() === 0 && leaves()[0].getBoundingClientRect().width > wide + 100 && $("#menu-toggle").ariaExpanded === "false" && localStorage.getItem("amarre.sidebar") === "hidden",
    );
    $("#menu-toggle").click();
    await check("menu button: sidebar back", sideWidth() > 100 && $("#menu-toggle").ariaExpanded === "true" && localStorage.getItem("amarre.sidebar") === "shown");
    $("#nav-keys").click();
    await check("Keychain from a session: home page on the keys", !$("#empty").hidden && !$("#keys").hidden && $("#nav-keys").hasAttribute("aria-current") && !$("#sidebar").classList.contains("away") && $$(".tab").length === 1);
    $(".tab-select").click();
    await check("back to the session: still connected", $("#empty").hidden && state(0) === "connected");

    // --- reconnection: by itself after a dropped connection, never after the shell exited
    const lastLine = () => [...focused().querySelectorAll(".xterm-rows > div")].map((node) => node.textContent.trim()).filter(Boolean).pop();
    type("!exit");
    await until("shell exit reported", () => state(0) === "closed" && screen().includes("Session ended (code 0)"));
    await check("shell exit: no automatic reconnection", lastLine() === "Press Enter to reconnect", lastLine());
    type("\r");
    await until("Enter reconnects after an exit", () => state(0) === "connected");
    type("!drop");
    await until("dropped connection: retry announced", () => state(0) === "closed" && lastLine() === "Reconnecting by itself. Press Enter to retry now.");
    await check("dropped connection: strip with the reason and the countdown", /^Connection closed by server.*Reconnecting in [12] s \(attempt 1\)Reconnect nowStop$/.test(strip()), strip());
    await check("dropped connection: shown on the tab", $(".tab").dataset.state === "closed");
    await until("dropped connection: reconnected by itself", () => state(0) === "connected" && lastLine().startsWith("Amarre test server"), 8000);
    await check("reconnected: no strip, no mark on the tab", strip() === "" && $(".tab").dataset.state === "");
    type("!drop");
    await until("drop before Stop", () => strip().endsWith("Stop"));
    button(focused(), "Stop").click();
    await sleep(2500);
    await check("Stop: no more retry, a button to reconnect", state(0) === "closed" && /^Connection closed by server.*Reconnect$/.test(strip()) && lastLine() === "Press Enter to reconnect", strip());
    button(focused(), "Reconnect").click();
    await until("the button of the strip reconnects", () => state(0) === "connected");
    type("!drop");
    await until("second drop announced", () => state(0) === "closed" && lastLine().startsWith("Reconnecting by itself"));
    type("\r");
    await until("Enter retries without waiting", () => state(0) === "connected", 1500);
    await sleep(2500);
    await check("retry cancelled by the manual one: a single session", state(0) === "connected" && lastLine().startsWith("Amarre test server"), lastLine());
    $("#nav-settings").click();
    $("#auto-reconnect").click();
    $(".tab-select").click();
    type("!drop");
    await until("reconnection turned off: waits for Enter", () => state(0) === "closed" && lastLine() === "Press Enter to reconnect");
    $("#nav-settings").click();
    $("#auto-reconnect").click();
    await check("reconnection setting saved", JSON.parse(localStorage.getItem("amarre.settings")).terminal.reconnect === true && $("#auto-reconnect").checked);
    $(".tab-select").click();
    type("\r");
    await until("reconnected for the next sections", () => state(0) === "connected");

    // --- keyboard shortcuts: tabs and panes without the mouse, and nothing typed in the shell
    const chord = (key, shift = true) => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey: true, shiftKey: shift, bubbles: true, cancelable: true }));
    const shellScreen = screen();
    chord("D");
    await check("Ctrl+Shift+D: split to the right", leaves().length === 2 && getComputedStyle(leaves()[0].parentElement).flexDirection === "row");
    chord("W");
    await check("Ctrl+Shift+W: focused pane closed", leaves().length === 1 && state(0) === "connected");
    chord("E");
    await check("Ctrl+Shift+E: split down", leaves().length === 2 && getComputedStyle(leaves()[0].parentElement).flexDirection === "column");
    chord("W");
    leaves()[0].querySelector(".xterm-helper-textarea").focus();
    chord("T");
    await check("Ctrl+Shift+T: hosts page, search focused", !$("#empty").hidden && !$("#hosts").hidden && document.activeElement === $("#search"));
    $(".host-open").click();
    await until("second tab for the shortcuts", () => $$(".tab").length === 2 && state(0) === "connected");
    const activeTab = () => $$(".tab").findIndex((tab) => tab.classList.contains("active"));
    chord("Tab", false);
    const afterNext = activeTab();
    chord("Tab", false);
    const afterWrap = activeTab();
    chord("Tab");
    await check("Ctrl+Tab and Ctrl+Shift+Tab: next tab, wrapping, and back", afterNext === 0 && afterWrap === 1 && activeTab() === 0, `${afterNext} ${afterWrap} ${activeTab()}`);
    $$(".tab-close")[1].click();
    await sleep(300);
    await check("shortcuts: nothing sent to the shell, one tab left", screen() === shellScreen && $$(".tab").length === 1 && state(0) === "connected");

    // --- search in the terminal: Ctrl+Shift+F or the pane button, matches counted and walked
    await check("search: button on a terminal pane, bar closed", !leaves()[0].querySelector(".leaf-find").hidden && $(".term-search") === null);
    leaves()[0].querySelector(".xterm-helper-textarea").dispatchEvent(new KeyboardEvent("keydown", { key: "F", code: "KeyF", keyCode: 70, ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    await until("search: bar opened by Ctrl+Shift+F", () => document.activeElement === $(".term-search input"));
    const findBox = $(".term-search input");
    const found = () => $(".term-search-count").textContent;
    const seek = async (word) => {
      findBox.value = word;
      findBox.dispatchEvent(new Event("input", { bubbles: true }));
      await sleep(400);
    };
    await seek("Amarre");
    const total = Number(found().split(" of ")[1]);
    await check("search: matches counted", total >= 1 && found().endsWith(` of ${total}`) && leaves()[0].querySelector(".xterm-decoration-container").childElementCount >= 1, found());
    await seek("zzzz-nothing");
    await check("search: no result said", found() === "No results", found());
    findBox.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await check("search: Escape closes and returns to the terminal", $(".term-search") === null && document.activeElement.classList.contains("xterm-helper-textarea") && state(0) === "connected");
    press(leaves()[0], "Find in terminal (Ctrl+Shift+F)");
    await check("search: bar opened by the pane button", document.activeElement === $(".term-search input"));
    press(leaves()[0], "Close search (Escape)");

    // --- terminal settings: font, size, scrollback and an ANSI palette that follows the theme, applied to open terminals
    const rows = () => getComputedStyle($(".xterm-rows"));
    const palette = () => [...leaves()[0].querySelectorAll("style")].map((node) => node.textContent).join();
    await check("terminal: default size, palette for dark backgrounds", rows().fontSize === "14px" && palette().includes("#e06c75"), rows().fontSize);
    $("#nav-settings").click();
    for (const label of ["Consolas", "16 px", "5,000 lines"]) sizeButton(label).click();
    themeCard("Paper").click();
    const termSet = JSON.parse(localStorage.getItem("amarre.settings")).terminal;
    await check("terminal settings saved", termSet.font === "Consolas" && termSet.size === 16 && termSet.scrollback === 5000 && sizeButton("16 px").ariaPressed === "true", JSON.stringify(termSet));
    $(".tab-select").click();
    await sleep(300);
    await check(
      "open terminal: new font and size, palette for light backgrounds",
      rows().fontSize === "16px" && rows().fontFamily.startsWith("Consolas") && palette().includes("#c62828") && !palette().includes("#e06c75") && state(0) === "connected",
      `${rows().fontSize} ${rows().fontFamily}`,
    );
    $("#nav-settings").click();
    for (const label of ["Cascadia Mono", "14 px", "1,000 lines"]) sizeButton(label).click();
    themeCard("Midnight").click();
    $(".tab-select").click();
    await sleep(300);
    await check("terminal settings back to the defaults", rows().fontSize === "14px" && palette().includes("#e06c75"), rows().fontSize);

    $("#sftp-tab").click();
    await check("SFTP page: sidebar still there", sideWidth() > 100 && $("#empty").dataset.mode === "sftp");
    $("#nav-hosts").click();
    await check("Hosts from the SFTP page: back to the SSH hosts", $("#empty").dataset.mode === "ssh" && !$("#hosts").hidden);
    $(".tab-close").click();
    await sleep(300);

    // --- updates: the debug build gets a fixed answer, without network
    $("#home-tab").click();
    $("#nav-settings").click();
    await check("update found at launch: flagged in the sidebar and the settings", !$("#update-badge").hidden && $("#update-status").textContent.includes("9.9.9") && $("#update-auto").checked);
    $("#update-auto").click();
    await check("check at launch turned off and saved", JSON.parse(localStorage.getItem("amarre.settings")).updates === false);
    $("#update-auto").click();
    await check("check at launch turned back on", JSON.parse(localStorage.getItem("amarre.settings")).updates === true);
    button($("#settings"), "Check for updates").click();
    await until("check on demand", () => $("#update-status").textContent === "Version 9.9.9 is available.");
    button($("#settings"), "Install and restart").click();
    await until("installation refused in debug, message shown", () => $("#update-status").textContent.includes("debug builds"));
    $("#nav-hosts").click();

    // --- many tabs: they shrink, the title bar keeps its buttons, the page does not overflow the window
    for (let i = 0; i < 9; i++) {
      $("#home-tab").click();
      $(".host-open").click();
    }
    await until("nine tabs open", () => $$(".tab").length === 9);
    await sleep(300);
    const edge = $("#window-controls").getBoundingClientRect().right;
    await check(
      "title bar: tabs shrunk, window buttons visible, nothing overflows",
      Math.round(edge) <= innerWidth && $(".tab").getBoundingClientRect().width < 150 && document.body.scrollWidth <= innerWidth && $("#tabbar").getBoundingClientRect().width <= innerWidth,
      `${edge} ${innerWidth} ${$(".tab").getBoundingClientRect().width}`,
    );
    const last = $$(".tab")[8].getBoundingClientRect();
    const tabsBox = $("#tabs").getBoundingClientRect();
    await check("active tab brought into the visible part of the bar", last.left >= tabsBox.left - 1 && last.right <= tabsBox.right + 1, `${last.left} ${last.right} ${tabsBox.left} ${tabsBox.right}`);
    while ($(".tab-close")) $(".tab-close").click();
    await sleep(400);

    // --- saved session: the app is killed right after, restart.js checks what it finds again
    await sleep(900);
    await check("everything closed: saved session empty", JSON.parse(await call("session_load")).own.chunks.length === 0);
    $("#home-tab").click();
    $(".host-open").click();
    await until("tab to find again connected", () => $$(".tab").length === 1 && state(0) === "connected");
    type("remember");
    await until("echo before the shutdown", () => screen().includes("remember"));
    $("#sftp-tab").click();
    $("#hosts .host-open").click();
    await until("files opened in a second tab", () => leaves()[1].dataset.state === "connected" && row(leaves()[1], "site"));
    enter(leaves()[1], "site");
    await until("remote folder open", () => path(leaves()[1]).value === "/home/test/site");
    menuOn($(".tab"), "Add to new group");
    menuOn($(".tab-group"), "Rename group");
    $(".tab-group-name").value = "Kept";
    $(".tab-group-name").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    // A tunnel marked Auto: the next launch must start it by itself.
    localStorage.setItem("amarre.tunnels", JSON.stringify([{ id: "t-auto", hostId: (await call("hosts_list"))[0].id, kind: "dynamic", localPort: 47621, remoteHost: "", remotePort: 0, auto: true }]));
    localStorage.setItem("e2e.phase", "restart");
    menuOn($$(".tab")[1], "Send to new window");
    await check("file tab sent to a second window", (await windowCount(2)) === 2 && $$(".tab").length === 1);
    await sleep(1500);
    const kept = JSON.parse(await call("session_load"));
    await check(
      "saved session: grouped terminal in the main window, file folder in the second one, no secret",
      kept.own.chunks.length === 1 && kept.own.chunks[0].group.name === "Kept" && kept.others.length === 1 && JSON.stringify(kept.others[0]).includes('"path":"/home/test/site"') && !JSON.stringify(kept).includes("secret"),
      JSON.stringify(kept),
    );
    // The next launch is in French: restart.js checks the translated interface, then puts English back.
    localStorage.setItem("amarre.settings", JSON.stringify({ ...JSON.parse(localStorage.getItem("amarre.settings")), language: "fr" }));
  } catch (error) {
    await report(`FAIL ${error.message}`);
  }
  await report(`ERRORS ${errors.length}`);
  for (const line of errors) await report(`FAIL page: ${line}`);
  await report("DONE");
})();
