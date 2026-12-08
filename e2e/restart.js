// Second launch of the end-to-end scenario (see run.ps1): the app was killed with a grouped SSH tab in the main window and a file tab in a second one,
// it must find them again, reconnect, then forget what is closed.
(async () => {
  const report = (line) => window.__TAURI_INTERNALS__.invoke("plugin:event|emit", { event: "e2e", payload: line });
  const call = (command, args) => window.__TAURI_INTERNALS__.invoke(command, args);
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
  const leaves = () => $$(".tab-root:not([hidden]) .leaf");
  const screen = () => leaves()[0]?.querySelector(".xterm-rows")?.textContent ?? "";

  try {
    // The second window, reopened by the main one with its file tab.
    if (window.__TAURI_INTERNALS__.metadata.currentWindow.label !== "main") {
      await until("restart, window 2: file tab reopened", () => $$(".tab").length === 1 && leaves()[1]?.dataset.state === "connected" && leaves()[1].querySelector(".files-path").value !== "");
      await check("restart, window 2: same remote folder", leaves()[1].querySelector(".files-path").value === "/home/test/site", leaves()[1].querySelector(".files-path").value);
      await sleep(1500);
      $("#win-close").click();
      return;
    }
    localStorage.removeItem("e2e.phase");
    // The scenario left the language on French: the page as written in index.html is translated.
    await check(
      "restart: page in French",
      document.documentElement.lang === "fr" && $("#f-name").closest("label").textContent.trim() === "Nom" && $("#f-address").placeholder === "example.com ou 203.0.113.10" && $("#f-auth").options[0].textContent === "Mot de passe",
      `${document.documentElement.lang} ${$("#f-name").closest("label").textContent.trim()} ${$("#f-address").placeholder}`,
    );
    // Physical pixels, as window.json (written by run.ps1 before this launch) says.
    const wide = Math.round(window.outerWidth * devicePixelRatio);
    await check("restart: main window at the saved size", Math.abs(wide - 1180) <= 2 && Math.abs(Math.round(window.outerHeight * devicePixelRatio) - 740) <= 2, `${wide}x${Math.round(window.outerHeight * devicePixelRatio)}`);
    $("#win-max").click();
    await sleep(800);
    await check("restart: main window maximized", window.outerWidth * devicePixelRatio > 1200, window.outerWidth);
    await check("restart: theme found again", document.documentElement.style.getPropertyValue("--bg") === "#0e1014");
    let started = [];
    for (let i = 0; i < 100 && started.length !== 1; i++) {
      started = await call("tunnel_running");
      await sleep(100);
    }
    await check("restart: the tunnel marked Auto started by itself", started.join() === "t-auto", started.join());
    await call("tunnel_stop", { id: "t-auto" });
    localStorage.removeItem("amarre.tunnels");
    await until("tab restored on restart", () => $$(".tab").length === 1 && leaves().length === 1);
    await check("restart: group, name and tab kind found again", $(".tab-group")?.textContent === "Kept" && getComputedStyle($(".tab-select"), "::before").content === '"SSH"' && $("#empty").hidden);
    await until("restart: terminal reconnected", () => leaves()[0].dataset.state === "connected" && screen().includes("Amarre test server"));
    await check("restart: terminal in the theme colours", leaves()[0].querySelector(".xterm").innerHTML.includes("#0e1014") || getComputedStyle(leaves()[0].querySelector(".xterm-viewport")).backgroundColor === "rgb(14, 16, 20)");
    await check("restart: new session, without the old screen", !screen().includes("remember"), screen());
    let open = 2;
    for (let i = 0; i < 200 && open !== 1; i++) {
      open = (await call("windows_list")).length;
      await sleep(100);
    }
    await check("restart: second window reopened, then closed by its button", open === 1, String(open));

    while ($(".tab-close")) $(".tab-close").click();
    await sleep(900);
    const saved = JSON.parse(await call("session_load"));
    await check("tab and second window closed: nothing left to restore", saved.own.chunks.length === 0 && saved.others.length === 0, JSON.stringify(saved));
    // Messages of the backend, written in English there, come out translated: as they are, with their values,
    // and one inside another.
    const { tr } = await import("/src/i18n.ts");
    const translated = [tr("Jump host: Cannot read key: boom"), tr("Cannot listen on local port 47615: taken"), tr("The jump host cannot reach a.b:22: no route"), tr("never written anywhere")];
    await check(
      "restart: backend messages translated, values kept",
      translated.join("|") === "H\u00f4te de rebond : Impossible de lire la cl\u00e9 : boom|Impossible d'\u00e9couter sur le port local 47615 : taken|L'h\u00f4te de rebond ne peut pas joindre a.b:22 : no route|never written anywhere",
      translated.join("|"),
    );
    $("#new-host").click();
    for (const [id, value] of Object.entries({ name: "x", address: "a", port: "22", user: "u", auth: "key", key: "", "key-path": "" })) $(`#f-${id}`).value = value;
    $("#host-dialog button[value=save]").click();
    await until("restart: refusal of the backend shown", () => $("#form-error").textContent !== "");
    await check("restart: error of the backend shown in French", $("#form-error").textContent === "Fichier de cl\u00e9 requis", $("#form-error").textContent);
    $("#host-dialog button[value=cancel]").click();
    $("#nav-settings").click();
    await check("restart: parts built by the code in French", $("#settings h2").textContent === "Langue" && $$("#settings .segmented button").some((node) => node.textContent === "Fran\u00e7ais" && node.ariaPressed === "true"), $("#settings h2").textContent);
    $$(".theme-card").find((card) => card.lastElementChild?.textContent === "Ardoise").click();
    await check("back to the default theme", document.documentElement.style.getPropertyValue("--bg") === "#1d2033");
    $("#nav-hosts").click();
  } catch (error) {
    await report(`FAIL ${error.message}`);
  }
  // English again for the next run, whatever happened above.
  if (window.__TAURI_INTERNALS__.metadata.currentWindow.label === "main") {
    const { language, ...english } = JSON.parse(localStorage.getItem("amarre.settings") ?? "{}");
    localStorage.setItem("amarre.settings", JSON.stringify(english));
  }
  await report("DONE");
})();
