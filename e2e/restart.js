// Second lancement du scénario de bout en bout (voir run.ps1) : l'app a été tuée avec un onglet groupé ouvert,
// elle doit le retrouver, se reconnecter, puis oublier ce qui est fermé.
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
    throw new Error(`attente dépassée : ${label}`);
  };
  const check = (label, ok, detail = "") => report(`${ok ? "OK  " : "FAIL"} ${label}${detail ? ` : ${detail}` : ""}`);
  const leaves = () => $$(".tab-root:not([hidden]) .leaf");
  const screen = () => leaves()[0]?.querySelector(".xterm-rows")?.textContent ?? "";

  try {
    await check("redémarrage : thème retrouvé", document.documentElement.style.getPropertyValue("--bg") === "#0e1014");
    await until("onglet restauré au redémarrage", () => $$(".tab").length === 1 && leaves().length === 2);
    await check("redémarrage : groupe, nom et type d'onglet retrouvés", $(".tab-group")?.textContent === "Reste" && getComputedStyle($(".tab-select"), "::before").content === '"SSH"' && $("#empty").hidden);
    await until("redémarrage : terminal reconnecté", () => leaves()[0].dataset.state === "connected" && screen().includes("Amarre test server"));
    await check("redémarrage : terminal aux couleurs du thème", leaves()[0].querySelector(".xterm").innerHTML.includes("#0e1014") || getComputedStyle(leaves()[0].querySelector(".xterm-viewport")).backgroundColor === "rgb(14, 16, 20)");
    await check("redémarrage : nouvelle session, sans l'ancien écran", !screen().includes("souvenir"), screen());
    await until("redémarrage : fichiers rouverts", () => leaves()[1].dataset.state === "connected" && leaves()[1].querySelector(".files-path").value !== "");
    await check("redémarrage : même dossier distant", leaves()[1].querySelector(".files-path").value === "/home/test/site", leaves()[1].querySelector(".files-path").value);

    $(".tab-close").click();
    await sleep(900);
    const saved = JSON.parse(await call("session_load"));
    await check("onglet fermé : plus rien à restaurer", saved.chunks.length === 0, JSON.stringify(saved));
    $("#nav-settings").click();
    $$(".theme-card").find((card) => card.lastElementChild?.textContent === "Slate").click();
    await check("retour au thème par défaut", document.documentElement.style.getPropertyValue("--bg") === "#1d2033");
    $("#nav-hosts").click();
  } catch (error) {
    await report(`FAIL ${error.message}`);
  }
  await report("FIN");
})();
