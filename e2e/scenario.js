// Scénario de bout en bout, injecté dans la vraie fenêtre par le harnais debug (voir run.ps1).
// Il pilote l'interface comme un utilisateur, contre le serveur SSH de test local.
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
    throw new Error(`attente dépassée : ${label}`);
  };
  const check = (label, ok, detail = "") => report(`${ok ? "OK  " : "FAIL"} ${label}${detail ? ` : ${detail}` : ""}`);

  const hostDialog = $("#host-dialog");
  const trustDialog = $("#host-key");
  const hostNames = () => $$(".host-open strong").map((node) => node.textContent);

  // Panneaux de l'onglet affiché, dans l'ordre du document.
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
    await until("fermeture du formulaire", () => !hostDialog.open);
  };
  const editRow = (name) =>
    $$(".host")
      .find((row) => row.querySelector("strong").textContent === name)
      .querySelector(".host-edit")
      .click();

  try {
    // Une fenêtre ouverte par un déplacement d'onglet rejoue ce même script : elle vérifie ce qu'elle a reçu,
    // tape dans le terminal, puis renvoie le groupe à la fenêtre principale, qui conclut le scénario.
    if (window.__TAURI_INTERNALS__.metadata.currentWindow.label !== "main") {
      await until("fenêtre 2 : onglet adopté", () => $$(".tab").length === 1 && state(0) === "connected");
      await until("fenêtre 2 : sortie d'avant le déplacement rejouée", () => text(leaves()[0]).includes("avant"));
      await check("fenêtre 2 : groupe, disposition et type d'onglet conservés", $(".tab-group")?.textContent === "Prod" && leaves().length === 2 && leaves()[1].querySelector(".picker") !== null && getComputedStyle($(".tab-select"), "::before").content === '"SSH"');
      focus(leaves()[0]);
      type("apres");
      await until("fenêtre 2 : la session continue en direct", () => text(leaves()[0]).includes("apres"));
      for (const line of errors) await report(`FAIL page (fenêtre 2) : ${line}`);
      $(".tab-group").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 300, clientY: 20 }));
      const back = $$("[role=menuitem]").find((item) => item.textContent === "Send to main window");
      await check("fenêtre 2 : la fenêtre principale est proposée", back !== undefined);
      back.click();
      return;
    }
    await until("liste chargée", () => $("#hosts").textContent !== "");
    await check("liste vide au départ", $("#hosts").textContent.startsWith("No hosts"));
    await check("message d'accueil", !$("#empty").hidden);

    // --- création
    $("#new-host").click();
    await check("formulaire ouvert", hostDialog.open && $("#host-title").textContent === "New host");
    fillHost({ name: "Test local", address: "127.0.0.1", port: "2222", user: "test", group: "Tests", auth: "password" });
    hostDialog.querySelector("button[value=save]").click();
    await sleep(300);
    await check("mot de passe exigé à la création", hostDialog.open && $("#form-error").textContent === "Password required");
    fillHost({ password: "faux" });
    await save();
    await until("host listé", () => hostNames().includes("Test local"));
    await check("host créé sous son groupe", $("#hosts h2")?.textContent === "Tests");

    const stored = await call("hosts_list");
    await report(`ID ${stored[0].id}`);
    await check("aucun secret dans les données du host", !JSON.stringify(stored).includes("faux"), Object.keys(stored[0]).join(","));

    // --- second host, supprimé aussitôt
    $("#new-host").click();
    fillHost({ name: "Jetable", address: "192.0.2.1", port: "22", user: "root", group: "", auth: "key", "key-path": "C:\\cle" });
    await save();
    await until("second host listé", () => hostNames().includes("Jetable"));
    await check("groupe sans nom en dernier", $$("#hosts h2").map((n) => n.textContent).join("|") === "Tests|Ungrouped");
    editRow("Jetable");
    await check("clé pré-remplie à l'édition", $("#f-key-path").value === "C:\\cle" && !$("#delete-host").hidden);
    $("#delete-host").click();
    await check("suppression en deux temps", hostDialog.open && $("#delete-host").textContent === "Confirm deletion");
    $("#delete-host").click();
    await until("host supprimé", () => !hostNames().includes("Jetable"));
    await check("suppression persistée", (await call("hosts_list")).length === 1);

    // --- recherche
    $("#search").value = "zzz";
    $("#search").dispatchEvent(new Event("input"));
    await check("recherche sans résultat", $("#hosts").textContent === "No results.");
    $("#search").value = "127";
    $("#search").dispatchEvent(new Event("input"));
    await check("recherche par adresse", hostNames().join() === "Test local");
    $("#search").value = "";
    $("#search").dispatchEvent(new Event("input"));

    // --- premier onglet : empreinte refusée, puis acceptée, puis mauvais mot de passe
    $(".host-open").click();
    await until("dialogue d'empreinte", () => trustDialog.open);
    await check("onglet ouvert", $$(".tab").length === 1 && $("#empty").hidden && leaves().length === 1);
    await check("empreinte affichée", $("#fingerprint").textContent.startsWith("SHA256:") && $("#host-key-name").textContent === "Test local");
    trustDialog.querySelector("button[value=cancel]").click();
    await until("refus affiché", () => screen().includes("host not trusted"));
    await check("refus de l'empreinte", state(0) === "closed");

    type("\r");
    await until("dialogue d'empreinte (2)", () => trustDialog.open);
    trustDialog.querySelector("button[value=trust]").click();
    await until("mauvais mot de passe", () => screen().includes("Authentication refused"));
    await check("Entrée relance la connexion, mauvais mot de passe refusé", state(0) === "closed");

    // --- modification : nouveau mot de passe et nouveau nom
    editRow("Test local");
    await check("formulaire d'édition", $("#host-title").textContent === "Edit Test local" && $("#f-password").value === "");
    fillHost({ name: "Test renommé", password: "secret" });
    await save();
    await until("renommage listé", () => hostNames().includes("Test renommé"));
    await check("renommage persisté", (await call("hosts_list"))[0].name === "Test renommé");
    await check("renommage reporté sur le panneau et l'onglet ouverts", $(".leaf-title").textContent === "Test renommé" && $(".tab-select").textContent === "Test renommé");

    type("\r");
    await until("connexion", () => state(0) === "connected");
    await check("connecté avec le mot de passe du Gestionnaire d'identifiants", !trustDialog.open);
    await until("bannière", () => screen().includes("Amarre test server"));
    type("bonjour");
    await until("écho", () => screen().includes("bonjour"));
    await check("saisie renvoyée", true);

    // --- second onglet
    $(".host-open").click();
    await until("second onglet connecté", () => $$(".tab").length === 2 && state(0) === "connected");
    await check("deux onglets, le second affiché", $$(".tab")[1].classList.contains("active") && $$(".tab-root")[0].hidden);
    await until("bannière du second", () => screen().includes("Amarre test server"));
    type("deux");
    await until("écho du second", () => screen().includes("deux"));
    await check("sessions indépendantes", !screen().includes("bonjour"));
    $$(".tab-select")[0].click();
    await check("retour au premier onglet", screen().includes("bonjour") && !screen().includes("deux"));
    $$(".tab-close")[1].click();
    await check("fermeture du second onglet", $$(".tab").length === 1 && $$(".tab")[0].classList.contains("active"));

    // --- découpe à droite : panneau vide, rempli depuis la barre latérale
    const root = () => $(".tab-root:not([hidden])");
    press(leaves()[0], "Split right");
    await check("découpe à droite", leaves().length === 2 && root().firstElementChild.dataset.direction === "row");
    await check("nouveau panneau actif avec sélecteur de host", focused() === leaves()[1] && focused().querySelector(".picker .pick strong")?.textContent === "Test renommé");
    await check("largeurs égales", near(leaves()[0].offsetWidth, leaves()[1].offsetWidth), `${leaves()[0].offsetWidth} / ${leaves()[1].offsetWidth}`);
    $(".host-open").click();
    await until("panneau de droite connecté", () => state(1) === "connected");
    await check("le host remplit le panneau vide, sans nouvel onglet", $$(".tab").length === 1 && $(".tab-select").textContent === "Test renommé +1");
    await until("bannière à droite", () => screen().includes("Amarre test server"));
    type("droite");
    await until("écho à droite", () => screen().includes("droite"));
    await check("chaque panneau a sa session", !text(leaves()[0]).includes("droite") && text(leaves()[0]).includes("bonjour"));

    // --- découpe en bas du panneau de droite, rempli par le sélecteur
    press(leaves()[1], "Split down");
    await check("découpe imbriquée", leaves().length === 3 && leaves()[2].parentElement.dataset.direction === "column" && leaves()[2].parentElement.parentElement.dataset.direction === "row");
    leaves()[2].querySelector(".picker .pick").click();
    await until("troisième panneau connecté", () => state(2) === "connected");
    await check("hauteurs égales à droite", near(leaves()[1].offsetHeight, leaves()[2].offsetHeight), `${leaves()[1].offsetHeight} / ${leaves()[2].offsetHeight}`);

    // --- séparateur déplacé à la souris
    const bar = root().firstElementChild.querySelector(":scope > .gutter");
    const box = bar.getBoundingClientRect();
    const before = leaves()[0].offsetWidth;
    const termWidth = () => leaves()[0].querySelector(".xterm-screen").offsetWidth;
    const termBefore = termWidth();
    bar.dispatchEvent(new PointerEvent("pointerdown", { clientX: box.x + 2, clientY: box.y + 50, bubbles: true, cancelable: true }));
    window.dispatchEvent(new PointerEvent("pointermove", { clientX: box.x + 122, clientY: box.y + 50 }));
    window.dispatchEvent(new PointerEvent("pointerup", {}));
    await sleep(400);
    await check("séparateur déplacé de 120 px", near(leaves()[0].offsetWidth, before + 120), `${before} -> ${leaves()[0].offsetWidth}`);
    await check("terminal réajusté à sa nouvelle largeur", termWidth() > termBefore + 100, `${termBefore} -> ${termWidth()}`);
    await check("fin du glisser", !document.body.classList.contains("dragging"));

    // --- agrandir puis réduire
    press(leaves()[2], "Maximize or restore");
    await check(
      "panneau agrandi seul visible, sur toute la surface",
      shown().length === 1 && shown()[0] === leaves()[2] && near(shown()[0].offsetWidth, root().offsetWidth) && near(shown()[0].offsetHeight, root().offsetHeight),
      `${shown().length} visible, ${shown()[0].offsetWidth}x${shown()[0].offsetHeight} dans ${root().offsetWidth}x${root().offsetHeight}`,
    );
    press(leaves()[2], "Maximize or restore");
    await check("retour à la disposition", shown().length === 3 && near(leaves()[0].offsetWidth, before + 120));

    // --- fermeture d'un panneau : la découpe devenue inutile disparaît
    press(leaves()[1], "Close pane");
    await check("panneau fermé, découpe aplatie", leaves().length === 2 && root().querySelectorAll(".split").length === 1 && root().querySelectorAll(".gutter").length === 1);
    await check("le panneau restant garde sa session", state(1) === "connected" && near(leaves()[0].offsetWidth, before + 120));

    // --- dispositions prêtes
    $("#layout-grid").click();
    const sizes = () => shown().map((leaf) => `${leaf.offsetWidth}x${leaf.offsetHeight}`);
    await check("grille de 4", leaves().length === 4 && root().firstElementChild.dataset.direction === "column" && new Set(sizes()).size <= 2, sizes().join(" "));
    await check("panneaux ajoutés vides, sessions conservées", leaves().filter((leaf) => leaf.querySelector(".picker")).length === 2 && state(0) === "connected" && state(1) === "connected");
    $("#layout-columns").click();
    await check("colonnes", leaves().length === 4 && root().querySelectorAll(".split").length === 1 && root().firstElementChild.dataset.direction === "row");
    press(leaves()[3], "Close pane");
    press(leaves()[2], "Close pane");
    await check("panneaux vides fermés", leaves().length === 2);

    focus(leaves()[0]);
    await check("clic : panneau actif", focused() === leaves()[0] && $(".tab-select").textContent === "Test renommé +1");
    type("encore");
    await until("écho après réorganisation", () => screen().includes("encore"));
    await check("terminal toujours vivant après déplacements", !text(leaves()[1]).includes("encore"));

    // --- fermeture de l'onglet, puis disposition sans onglet
    $(".tab-close").click();
    await check("retour à l'accueil", $$(".tab").length === 0 && $$(".leaf").length === 0 && !$("#empty").hidden);
    $("#layout-columns").click();
    await check("disposition sans onglet : nouvel onglet à 2 panneaux vides", $$(".tab").length === 1 && leaves().length === 2 && $(".tab-select").textContent === "New tab +1");
    press(leaves()[0], "Close pane");
    press(leaves()[0], "Close pane");
    await check("dernier panneau fermé : onglet fermé", $$(".tab").length === 0);

    // --- fichiers : un panneau SFTP et un panneau local côte à côte
    const upRow = (leaf) => leaf.querySelector('.files-list tbody tr[data-name=".."]');
    const goUp = (leaf) => upRow(leaf).dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    // Sans la ligne "..", qui n'est pas une entrée du dossier.
    const rowsOf = (leaf) => [...leaf.querySelectorAll(".files-list tbody tr")].filter((node) => node.dataset.name !== "..");
    const names = (leaf) => rowsOf(leaf).map((row) => row.dataset.name).join(",");
    const row = (leaf, name) => rowsOf(leaf).find((node) => node.dataset.name === name);
    const rights = (leaf, name) => row(leaf, name)?.lastElementChild.textContent.split(" ").pop();
    const select = (leaf, name, ctrlKey = false) => {
      row(leaf, name).dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey }));
      row(leaf, name).dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    };
    const enter = (leaf, name) => row(leaf, name).dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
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

    $("#layout-columns").click();
    const [remote, local] = leaves();
    button(remote, "Files").click();
    remote.querySelector('[aria-label="Files of Test renommé"]').click();
    await until("SFTP connecté", () => remote.dataset.state === "connected" && names(remote) !== "");
    await check("SFTP ouvert sur le dossier de l'utilisateur", path(remote).value === "/home/test" && names(remote) === "site", `${path(remote).value} : ${names(remote)}`);
    button(local, "Files").click();
    local.querySelector('[aria-label="Local files"]').click();
    await until("panneau local prêt", () => local.dataset.state === "connected" && path(local).value !== "");
    const home = path(local).value;
    await check("panneau local sur le dossier utilisateur (isolé)", home.endsWith("amarre-e2e\\home") && names(local) === ".ssh", `${home} : ${names(local)}`);
    await check("titres des panneaux de fichiers", remote.querySelector(".leaf-title").textContent === "Test renommé: files" && local.querySelector(".leaf-title").textContent === "Local files" && $(".tab-select").textContent.endsWith("+1"), $(".tab-select").textContent);
    await check("destination proposée : l'autre panneau", remote.querySelector(".files-transfer select").textContent.startsWith("To Local files") && !button(remote, "Transfer").disabled);
    await check("pas de suppression ni de droits en local", button(local, "Delete").hidden && button(local, "Permissions").hidden && !button(remote, "Delete").hidden);

    // --- téléchargement d'un projet Laravel : le lien public/storage ne bloque rien
    select(remote, "site");
    await transfer(remote, "téléchargement");
    await check("téléchargement : 3 fichiers, lien recréé, lien externe ignoré", outcome(remote) === "Done: 3 files copied, 1 link recreated, 1 link skipped.", outcome(remote));
    await check("rapport : détail du lien ignoré", remote.querySelector(".files-report li.ignored")?.textContent.includes("/var/shared"), remote.querySelector(".files-report ul").textContent);
    await until("destination rafraîchie", () => names(local) === ".ssh,site");
    enter(local, "site");
    await until("dossier local site", () => names(local).includes("public"));
    await check("contenu téléchargé, sans le lien externe", names(local) === "public,storage,.env", names(local));
    enter(local, "public");
    await until("dossier local public", () => names(local).includes("index.php"));
    await check("public/storage recréé comme lien", row(local, "storage")?.dataset.kind === "symlink", names(local));
    enter(local, "storage");
    await until("lien traversé", () => names(local) === "logo.txt");
    await check("le lien local mène au contenu copié", path(local).value.endsWith("site\\public\\storage"));

    // --- envoi : fusion, permissions distantes intactes
    enter(remote, "site");
    await until("dossier distant site", () => names(remote).includes(".env"));
    await check("permissions en lettres et en octal", row(remote, "storage").lastElementChild.textContent === "drwxrwxr-x 775", row(remote, "storage").lastElementChild.textContent);
    await check("droits distants avant envoi", rights(remote, ".env") === "600" && rights(remote, "storage") === "775", `${rights(remote, ".env")} ${rights(remote, "storage")}`);
    go(local, `${home}\\site`);
    await until("retour au dossier local site", () => names(local).includes(".env"));
    select(local, ".env");
    select(local, "public", true);
    await check("sélection multiple", rowsOf(local).filter((node) => node.ariaSelected === "true").length === 2);
    await transfer(local, "envoi");
    await check("envoi : 2 fichiers, lien hors sélection ignoré", outcome(local) === "Done: 2 files copied, 1 link skipped.", outcome(local));
    await until("distant rafraîchi", () => names(remote).includes(".env"));
    await check("fusion : rien n'a disparu du dossier distant", names(remote) === "public,storage,.env,shared", names(remote));
    await check("permissions distantes inchangées après envoi", rights(remote, ".env") === "600" && rights(remote, "public") === "755" && rights(remote, "storage") === "775", `${rights(remote, ".env")} ${rights(remote, "public")}`);
    local.querySelector('[aria-label="If the file already exists"]').value = "skip";
    await transfer(local, "envoi sans remplacement");
    await check("existant gardé sur demande", outcome(local) === "Done: 0 files copied, 2 kept, 1 link skipped.", outcome(local));

    // --- opérations distantes
    button(remote, "New folder").click();
    answer(remote, "essai");
    await until("dossier créé", () => names(remote).includes("essai"));
    await check("nouveau dossier : droits décidés par le serveur", rights(remote, "essai") === "755", rights(remote, "essai"));
    select(remote, "essai");
    button(remote, "Rename").click();
    await check("renommage pré-rempli", $(".files-ask input").value === "essai");
    answer(remote, "essai2");
    await until("dossier renommé", () => names(remote).includes("essai2"));
    select(remote, "essai2");
    button(remote, "Permissions").click();
    answer(remote, "700");
    await until("droits modifiés", () => rights(remote, "essai2") === "700");
    await check("chmod à la demande uniquement", rights(remote, ".env") === "600");
    select(remote, "essai2");
    const eraser = button(remote, "Delete");
    eraser.click();
    await check("suppression en deux temps (fichiers)", eraser.textContent === "Confirm (1)" && names(remote).includes("essai2"));
    eraser.click();
    await until("dossier supprimé", () => !names(remote).includes("essai2"));
    await check("suppression distante", names(remote) === "public,storage,.env,shared", names(remote));

    // --- glisser d'un panneau à l'autre
    go(local, home);
    await until("retour au dossier local de départ", () => names(local) === ".ssh,site");
    const source = row(remote, ".env");
    const spot = local.querySelector(".files-list").getBoundingClientRect();
    source.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    window.dispatchEvent(new PointerEvent("pointermove", { buttons: 1, clientX: spot.x + 40, clientY: spot.y + 60 }));
    await check("glisser en cours", document.body.classList.contains("dragging-files"));
    window.dispatchEvent(new PointerEvent("pointerup", { clientX: spot.x + 40, clientY: spot.y + 60 }));
    await until("fichier glissé arrivé", () => names(local) === ".ssh,site,.env");
    await check("glisser-déposer entre panneaux", outcome(remote) === "Done: 1 file copied." && !document.body.classList.contains("dragging-files"), outcome(remote));

    press(remote, "Close pane");
    await check("panneau SFTP fermé : plus de destination", leaves().length === 1 && button(local, "Transfer").disabled);
    $(".tab-close").click();
    await check("onglet de fichiers fermé", $$(".tab").length === 0);

    // --- export puis import : le host et son mot de passe font l'aller-retour par un fichier chiffré
    const exportDialog = $("#export-dialog");
    const importDialog = $("#import-dialog");
    const run = (dialog) => dialog.querySelector("button[value=run]").click();
    const said = (dialog) => dialog.querySelector("[role=alert]").textContent;
    const set = (id, value) => ($(`#${id}`).value = value);

    $("#export-hosts").click();
    await check("dialogue d'export : chiffré par défaut", exportDialog.open && $("#x-kind").value === "full" && !$("#x-passphrase").closest("label").hidden);
    set("x-path", `${home}\\export.amarre`);
    set("x-passphrase", "une passphrase longue");
    set("x-confirm", "autre chose");
    run(exportDialog);
    await sleep(300);
    await check("passphrases différentes refusées", said(exportDialog) === "The two passphrases differ");
    set("x-passphrase", "court");
    set("x-confirm", "court");
    run(exportDialog);
    await until("refus de la passphrase courte", () => said(exportDialog).startsWith("Passphrase too short"));
    await check("passphrase trop courte refusée", true);
    set("x-passphrase", "une passphrase longue");
    set("x-confirm", "une passphrase longue");
    run(exportDialog);
    await until("export chiffré", () => said(exportDialog).startsWith("Exported"), 60000);
    await check("export chiffré : host et secret", said(exportDialog) === "Exported: 1 host, 1 secret, 0 keys.", said(exportDialog));

    set("x-kind", "plain");
    $("#x-kind").dispatchEvent(new Event("change"));
    await check("export en clair : pas de passphrase demandée", $("#x-passphrase").closest("label").hidden);
    set("x-path", `${home}\\hosts-clair.json`);
    run(exportDialog);
    await until("export en clair", () => said(exportDialog).includes("no secrets"));
    await check("export en clair : hosts seuls", said(exportDialog) === "Exported: 1 host, no secrets.", said(exportDialog));
    exportDialog.querySelector("button[value=cancel]").click();
    const written = (await call("fs_list", { fs: { kind: "local" }, dir: home })).map((entry) => entry.name);
    await check("les deux fichiers existent", written.includes("export.amarre") && written.includes("hosts-clair.json"), written.join(","));

    // Le host disparaît (son secret aussi), puis revient par l'import.
    editRow("Test renommé");
    $("#delete-host").click();
    $("#delete-host").click();
    await until("plus aucun host", () => hostNames().length === 0);

    $("#import-hosts").click();
    set("i-path", `${home}\\export.amarre`);
    run(importDialog);
    await until("passphrase demandée", () => said(importDialog) !== "" && said(importDialog) !== "Importing", 60000);
    await check("fichier chiffré : passphrase exigée", said(importDialog) === "This file is encrypted: enter its passphrase", said(importDialog));
    set("i-passphrase", "mauvaise passphrase");
    run(importDialog);
    await until("mauvaise passphrase", () => said(importDialog) === "Wrong passphrase", 60000);
    await check("mauvaise passphrase : rien d'importé", hostNames().length === 0);
    set("i-passphrase", "une passphrase longue");
    run(importDialog);
    await until("import", () => said(importDialog).startsWith("Imported"), 60000);
    await check("import : host et secret restaurés", said(importDialog) === "Imported: 1 host added, 0 updated, 1 secret, 0 keys." && hostNames().join() === "Test renommé", said(importDialog));

    set("i-path", `${home}\\hosts-clair.json`);
    set("i-passphrase", "");
    run(importDialog);
    await until("import en clair", () => said(importDialog).includes("0 hosts added"), 60000);
    await check("réimport : mise à jour sans doublon", said(importDialog) === "Imported: 0 hosts added, 1 updated, 0 secrets, 0 keys." && hostNames().length === 1, said(importDialog));
    importDialog.querySelector("button[value=cancel]").click();

    $(".host-open").click();
    await until("connexion avec le secret importé", () => state(0) === "connected");
    await check("le mot de passe importé permet de se connecter", !trustDialog.open);
    $(".tab-close").click();

    // --- couleur de tuile choisie dans le tiroir d'édition
    const tileColor = () => $(".host-tile").dataset.color;
    await check("tuile bleue par défaut", tileColor() === "blue" && getComputedStyle($(".host-tile")).backgroundColor === "rgb(0, 72, 120)", `${tileColor()} ${getComputedStyle($(".host-tile")).backgroundColor}`);
    editRow("Test renommé");
    await check("couleur par défaut cochée", $("[name=f-color]:checked").value === "blue");
    $("[name=f-color][value=pink]").click();
    await save();
    await until("tuile recolorée", () => tileColor() === "pink");
    await check("tuile rose affichée et enregistrée", getComputedStyle($(".host-tile")).backgroundColor === "rgb(206, 0, 86)" && (await call("hosts_list"))[0].color === "pink", getComputedStyle($(".host-tile")).backgroundColor);
    editRow("Test renommé");
    await check("couleur retrouvée à l'édition", $("[name=f-color]:checked").value === "pink");
    hostDialog.querySelector("button[value=cancel]").click();
    $(".host-open").click();
    await until("onglet du host coloré", () => $(".tab-tile")?.dataset.color === "pink");
    await check("l'onglet reprend la couleur du host", getComputedStyle($(".tab-tile")).backgroundColor === "rgb(206, 0, 86)");
    $(".tab-close").click();

    // --- keychain : générer, coller, lier à un host, suppression protégée
    $("#nav-keys").click();
    await check("keychain vide affiché à la place des hosts", !$("#keys").hidden && $("#hosts").hidden && $("#keys .blank") !== null && $("#new-host").hidden);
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
    await until("clé générée", () => $("#keys .host strong")?.textContent === "deploy");
    const [made] = await call("keys_list");
    await check("clé ed25519 listée, non attribuée", made.public.startsWith("ssh-ed25519 ") && keyLine() === "ed25519, not assigned" && $("#key-count").textContent === "1", keyLine());
    addKey("junk", "paste", "pas une clé");
    await until("texte collé invalide refusé", () => $("#key-message").textContent.startsWith("Not a private key"));
    $("#key-dialog button[value=cancel]").click();
    addKey("deploy", "generate");
    await until("doublon refusé", () => $("#key-message").textContent.includes("already exists"));
    $("#key-dialog button[value=cancel]").click();
    await check("une seule clé après les refus", (await call("keys_list")).length === 1);

    $("#nav-hosts").click();
    editRow("Test renommé");
    fillHost({ auth: "key" });
    await check("clé du keychain proposée, chemin libre masqué", $("#f-key").value === made.path && $("#f-key-path").closest("label").hidden && !$("#f-key").closest("label").hidden);
    await save();
    await check("host lié à la clé du keychain", (await call("hosts_list"))[0].auth.path === made.path);
    $("#nav-keys").click();
    await check("la clé nomme son host", keyLine() === "ed25519, Test renommé", keyLine());
    const trash = () => $("#keys .host-edit");
    trash().click();
    trash().click();
    await until("suppression refusée tant qu'un host l'utilise", () => $("#keys [role=alert]")?.textContent === "Still used by Test renommé");

    $("#nav-hosts").click();
    editRow("Test renommé");
    fillHost({ auth: "password", password: "secret" });
    await save();
    $("#nav-keys").click();
    trash().click();
    await check("premier clic : confirmation demandée", trash().classList.contains("confirm") && (await call("keys_list")).length === 1);
    trash().click();
    await until("clé supprimée", () => $("#keys .blank") !== null);
    await check("keychain vide après suppression", (await call("keys_list")).length === 0);
    $("#nav-hosts").click();
    await check("retour aux hosts", !$("#hosts").hidden && $("#keys").hidden && hostNames().join() === "Test renommé", hostNames().join());

    // --- import depuis une config OpenSSH : le bac à sable n'en a pas, l'erreur doit être dite
    $("#import-hosts").click();
    $("#i-kind").value = "config";
    $("#i-kind").dispatchEvent(new Event("change"));
    await check("config OpenSSH : passphrase masquée, fichier facultatif", $("#i-passphrase").closest("label").hidden && !$("#i-path").required);
    $("#import-dialog button[value=run]").click();
    await until("config absente signalée", () => $("#import-message").textContent.startsWith("Cannot read"));
    await check("rien d'importé sans config", (await call("hosts_list")).length === 1);
    $("#import-dialog button[value=cancel]").click();

    // --- listes déroulantes sur mesure, menu contextuel et raccourcis du navigateur coupés
    $("#new-host").click();
    const authButton = $("#f-auth + .select-button");
    const authList = $("#f-auth ~ .select-list");
    await check("select natif masqué, bouton à son image", $("#f-auth").hidden && authButton.textContent === "Password" && $$("select:not([hidden])").length === 0, authButton.textContent);
    authButton.click();
    await until("liste sur mesure ouverte", () => authList.matches(":popover-open") && authList.querySelectorAll("[role=option]").length === 2);
    await check("option courante marquée, curseur main", authList.querySelector("[aria-selected=true]").textContent === "Password" && getComputedStyle(authList.querySelector("[role=option]")).cursor === "pointer");
    authList.querySelectorAll("[role=option]")[1].click();
    await check("choix reporté sur le select et le formulaire", $("#f-auth").value === "key" && authButton.textContent === "SSH key" && !$("#f-key").closest("label").hidden && !authList.matches(":popover-open"), authButton.textContent);
    $("#f-auth").value = "password";
    await check("valeur posée par le code reflétée sur le bouton", authButton.textContent === "Password");
    hostDialog.querySelector("button[value=cancel]").click();
    const menu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    document.body.dispatchEvent(menu);
    const reload = new KeyboardEvent("keydown", { key: "r", ctrlKey: true, bubbles: true, cancelable: true });
    document.body.dispatchEvent(reload);
    const paste = new KeyboardEvent("keydown", { key: "v", ctrlKey: true, bubbles: true, cancelable: true });
    document.body.dispatchEvent(paste);
    await check("clic droit et Ctrl+R neutralisés, Ctrl+V intact", menu.defaultPrevented && reload.defaultPrevented && !paste.defaultPrevented);

    // --- suggestions de groupe sur mesure (plus de datalist du navigateur)
    $("#new-host").click();
    const groupInput = $("#f-group");
    const groupList = $("#f-group + .select-list");
    const typeGroup = (value) => {
      groupInput.value = value;
      groupInput.dispatchEvent(new Event("input", { bubbles: true }));
    };
    typeGroup("");
    await check("groupes connus proposés par l'app", !groupInput.hasAttribute("list") && groupList.matches(":popover-open") && groupList.textContent === "Tests", groupList.textContent);
    typeGroup("zz");
    await check("aucune suggestion : liste fermée", !groupList.matches(":popover-open"));
    typeGroup("te");
    groupInput.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    const takeIt = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    groupInput.dispatchEvent(takeIt);
    await check("flèche puis Entrée : suggestion prise sans valider le formulaire", groupInput.value === "Tests" && takeIt.defaultPrevented && !groupList.matches(":popover-open") && hostDialog.open, groupInput.value);
    typeGroup("t");
    groupList.querySelector("[role=option]").click();
    await check("suggestion choisie au clic", groupInput.value === "Tests" && !groupList.matches(":popover-open"));
    hostDialog.querySelector("button[value=cancel]").click();

    // --- page SFTP : rien ne s'ouvre avant le choix ; onglet SFTP sans terminal, libellé et icône distincts
    $("#sftp-tab").click();
    await check(
      "SFTP : page de choix, aucun onglet ouvert",
      $$(".tab").length === 0 && !$("#empty").hidden && $("#sftp-tab").classList.contains("active") && !$("#home-tab").classList.contains("active") && getComputedStyle($("#home-actions")).display === "none",
    );
    const targets = () => $$("#hosts .host-target").map((node) => node.textContent).join();
    await check("cartes SFTP : hosts sans crayon, puis disque local", targets() === "sftp, test,this computer" && $("#hosts .host-edit") === null && $("#hosts .host-files") === null, targets());
    $("#hosts .host-open").click();
    await until("fichiers ouverts depuis la page SFTP", () => $$(".tab").length === 1 && leaves()[1]?.dataset.state === "connected");
    const sftpTab = $(".tab");
    const kindOf = (tab) => getComputedStyle(tab.querySelector(".tab-select"), "::before").content;
    await check("onglet SFTP marqué et illustré d'un dossier", kindOf(sftpTab) === '"SFTP"' && sftpTab.querySelector(".tab-tile path").getAttribute("d").startsWith("M2 4a1"), kindOf(sftpTab));
    press(leaves()[1], "Split down");
    const sftpCards = () => [...leaves()[2].querySelectorAll(".picker .pick")].map((node) => node.getAttribute("aria-label")).join();
    await check("panneau ajouté dans l'onglet SFTP : fichiers seulement", leaves()[2].querySelector(".segmented") === null && sftpCards() === "Files of Test renommé,Local files" && $$(".tab-root:not([hidden]) .xterm").length === 0, sftpCards());
    sftpTab.querySelector(".tab-close").click();
    $("#home-tab").click();
    await check("retour à Hosts : gestion et crayon revenus", targets() === "ssh, test" && $("#hosts .host-edit") !== null && getComputedStyle($("#sidebar")).display !== "none", targets());

    // --- onglet SSH : choix terminal ou fichiers, historique des commandes du serveur
    $(".host-open").click();
    await until("onglet SSH ouvert", () => $$(".tab").length === 1 && state(0) === "connected");
    await check("onglet SSH marqué et illustré d'un terminal", kindOf($(".tab")) === '"SSH"' && !$(".tab-tile path").getAttribute("d").startsWith("M2 4a1"), kindOf($(".tab")));
    press(leaves()[0], "Split right");
    const sshCards = () => [...leaves()[1].querySelectorAll(".picker .pick")].map((node) => node.getAttribute("aria-label")).join();
    await check("onglet SSH : terminal proposé par défaut", leaves()[1].querySelector(".segmented [aria-pressed=true]").textContent === "Terminal" && sshCards() === "Terminal on Test renommé", sshCards());
    button(leaves()[1], "Files").click();
    await check("onglet SSH : bascule vers les fichiers", sshCards() === "Files of Test renommé,Local files", sshCards());
    press(leaves()[1], "Close pane");
    await check("pas d'historique hors terminal ouvert", leaves()[0].querySelector(".history") === null && !leaves()[0].querySelector(".leaf-history").hidden);
    press(leaves()[0], "Command history");
    const past = () => [...leaves()[0].querySelectorAll(".history-list button")].map((node) => node.textContent);
    await until("historique chargé", () => past().length === 3);
    await check("historique : récent d'abord, sans doublon", past().join("|") === "tail -f storage/logs/laravel.log|cd /var/www/site|php artisan migrate --force", past().join("|"));
    const historyFilter = leaves()[0].querySelector(".history input");
    historyFilter.value = "ARTISAN";
    historyFilter.dispatchEvent(new Event("input", { bubbles: true }));
    await check("historique filtré", past().join() === "php artisan migrate --force", past().join());
    leaves()[0].querySelector(".history-list button").click();
    await until("commande préparée dans le terminal", () => screen().includes("php artisan migrate --force"));
    press(leaves()[0], "Command history");
    await check("panneau d'historique refermé", leaves()[0].querySelector(".history") === null);
    $(".tab-close").click();

    // --- infobulles de l'app à la place de celles du navigateur
    const hovered = $("#layout-grid");
    hovered.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    await check("title retiré au survol, texte gardé pour l'app", !hovered.hasAttribute("title") && hovered.dataset.tip === "Grid of four panes" && !$(".tip").matches(":popover-open"));
    await until("infobulle affichée après un temps", () => $(".tip").matches(":popover-open") && $(".tip").textContent === "Grid of four panes", 3000);
    window.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    await check("infobulle masquée au clic", !$(".tip").matches(":popover-open"));

    // --- onglets : groupes à la façon d'un navigateur, ordre au glisser
    for (let i = 0; i < 3; i++) {
      $("#home-tab").click();
      $(".host-open").click();
    }
    await until("trois onglets ouverts", () => $$(".tab").length === 3 && state(0) === "connected");
    const tabLine = () => [...$("#tabs").children].map((node) => (node.classList.contains("tab-group") ? `[${node.textContent}]` : node.hidden ? "-" : "t")).join("");
    const menuOn = (node, label) => {
      node.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 300, clientY: 20 }));
      $$("[role=menuitem]").find((item) => item.textContent === label).click();
    };
    const grouped = (tab) => tab.style.getPropertyValue("--group") !== "transparent";
    const order = (...expected) => $$(".tab").every((tab, index) => tab === expected[index]);
    const [first, second, third] = $$(".tab");
    menuOn(second, "Add to new group");
    await check("groupe créé autour de l'onglet, menu refermé", tabLine() === "t[Group 1]tt" && grouped(second) && !grouped(third) && $$("[role=menu]").length === 0, tabLine());
    menuOn(third, "Move to Group 1");
    menuOn(first, "Move to Group 1");
    await check("onglets ajoutés au groupe, rangés à sa suite", tabLine() === "[Group 1]ttt" && order(second, third, first) && grouped(first), tabLine());
    $(".tab-group").click();
    await check("groupe replié : onglets masqués, compte affiché", tabLine() === "[Group 1 3]---" && !$("#roots").hidden, tabLine());
    $(".tab-group").click();
    menuOn($(".tab-group"), "Rename group");
    $(".tab-group-name").value = "Prod";
    $(".tab-group-name").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    menuOn(first, "Remove from group");
    await check("groupe renommé, onglet sorti du groupe", tabLine() === "[Prod]ttt" && order(second, third, first) && !grouped(first), tabLine());

    const drag = (tab, onto, share) => {
      const from = tab.getBoundingClientRect();
      const to = onto.getBoundingClientRect();
      tab.querySelector(".tab-select").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: from.left + from.width / 2, clientY: from.top + 10 }));
      window.dispatchEvent(new PointerEvent("pointermove", { clientX: to.left + to.width * share, clientY: to.top + 10 }));
      window.dispatchEvent(new PointerEvent("pointerup", {}));
    };
    drag(first, second, 0.25);
    await check("onglet glissé en tête, hors du groupe", tabLine() === "t[Prod]tt" && order(first, second, third) && !grouped(first), tabLine());
    drag(first, third, 0.25);
    await check("onglet glissé entre deux onglets du groupe : il le rejoint", tabLine() === "[Prod]ttt" && order(second, first, third) && grouped(first), tabLine());
    menuOn(first, "Remove from group");
    const chip = $(".tab-group").getBoundingClientRect();
    const lone = first.getBoundingClientRect();
    $(".tab-group").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: chip.left + 5, clientY: chip.top + 5 }));
    window.dispatchEvent(new PointerEvent("pointermove", { clientX: lone.left + lone.width * 0.75, clientY: lone.top + 10 }));
    window.dispatchEvent(new PointerEvent("pointerup", {}));
    await check("groupe entier glissé après un onglet", tabLine() === "t[Prod]tt" && order(first, second, third), tabLine());
    await sleep(50);
    menuOn($(".tab-group"), "Close group");
    await until("groupe fermé avec ses onglets", () => $$(".tab").length === 1 && tabLine() === "t");
    $(".tab-close").click();

    // --- déplacement à chaud vers une nouvelle fenêtre, qui renvoie ensuite l'onglet (voir le début du scénario)
    $("#home-tab").click();
    $(".host-open").click();
    await until("onglet à déplacer connecté", () => $$(".tab").length === 1 && state(0) === "connected");
    type("avant");
    await until("écho avant le déplacement", () => screen().includes("avant"));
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
    await until("onglet parti de la fenêtre principale", () => $$(".tab").length === 0 && !$("#empty").hidden);
    await check("une seconde fenêtre Amarre est ouverte", (await windowCount(2)) === 2);
    await until("onglet renvoyé par la seconde fenêtre", () => $$(".tab").length === 1 && state(0) === "connected", 60000);
    await until("retour : sortie des deux fenêtres rejouée", () => text(leaves()[0]).includes("avant") && text(leaves()[0]).includes("apres"));
    await check("retour : groupe et disposition conservés", $(".tab-group").textContent === "Prod" && leaves().length === 2 && leaves()[1].querySelector(".picker") !== null);
    focus(leaves()[0]);
    type("retour");
    await until("retour : la même session continue", () => text(leaves()[0]).includes("retour"));
    await check("la fenêtre vidée s'est refermée", (await windowCount(1)) === 1);
    $(".tab-close").click();

    // --- ligne ".." : remonte au dossier parent, absente à la racine
    $("#home-tab").click();
    $(".host-open").click();
    await until("onglet pour la ligne ..", () => $$(".tab").length === 1 && state(0) === "connected");
    press(leaves()[0], "Split right");
    button(leaves()[1], "Files").click();
    leaves()[1].querySelector('[aria-label="Files of Test renommé"]').click();
    await until("fichiers pour la ligne ..", () => leaves()[1].dataset.state === "connected" && row(leaves()[1], "site"));
    const here = path(leaves()[1]).value;
    enter(leaves()[1], "site");
    await until("dans le sous-dossier", () => path(leaves()[1]).value === here + "/site");
    await check("ligne .. en tête de liste", leaves()[1].querySelector("tbody tr")?.dataset.name === "..");
    goUp(leaves()[1]);
    await until("ligne .. : retour au parent", () => path(leaves()[1]).value === here);
    for (let i = 0; i < 4 && path(leaves()[1]).value !== "/"; i++) {
      const from = path(leaves()[1]).value;
      goUp(leaves()[1]);
      await until("remontée", () => path(leaves()[1]).value !== from);
    }
    await sleep(300);
    await check("racine : pas de ligne ..", path(leaves()[1]).value === "/" && !upRow(leaves()[1]), path(leaves()[1]).value);
    $(".tab-close").click();
    await sleep(300);

    // --- dépôt depuis Windows : l'événement de Tauri est rejoué, le dossier arrive dans le panneau visé
    $("#home-tab").click();
    $(".host-open").click();
    await until("onglet pour le dépôt", () => $$(".tab").length === 1 && state(0) === "connected");
    press(leaves()[0], "Split right");
    button(leaves()[1], "Files").click();
    leaves()[1].querySelector('[aria-label="Files of Test renommé"]').click();
    await until("fichiers pour le dépôt", () => leaves()[1].dataset.state === "connected" && row(leaves()[1], "site"));
    const localHome = await call("fs_home", { fs: { kind: "local" } });
    await call("fs_mkdir", { fs: { kind: "local" }, path: localHome + "\\depose" });
    await call("fs_mkdir", { fs: { kind: "local" }, path: localHome + "\\depose\\dedans" });
    const zone = leaves()[1].querySelector(".files").getBoundingClientRect();
    const dropAt = (x, y) =>
      call("plugin:event|emit_to", {
        target: { kind: "Webview", label: "main" },
        event: "tauri://drag-drop",
        payload: { paths: [localHome + "\\depose"], position: { x: x * devicePixelRatio, y: y * devicePixelRatio } },
      });
    await dropAt(zone.left / 2, zone.top + zone.height / 2);
    await sleep(600);
    await check("dépôt hors d'un panneau de fichiers : rien", !row(leaves()[1], "depose"));
    await dropAt(zone.left + zone.width / 2, zone.top + zone.height / 2);
    await until("dossier déposé depuis Windows arrivé sur le serveur", () => row(leaves()[1], "depose"));
    enter(leaves()[1], "depose");
    await until("contenu du dossier déposé", () => row(leaves()[1], "dedans"));
    $(".tab-close").click();
    await sleep(300);

    // --- clic droit dans les fichiers : créer, renommer, permissions, supprimer
    $("#home-tab").click();
    $(".host-open").click();
    await until("onglet pour le clic droit", () => $$(".tab").length === 1 && state(0) === "connected");
    press(leaves()[0], "Split right");
    button(leaves()[1], "Files").click();
    leaves()[1].querySelector('[aria-label="Files of Test renommé"]').click();
    await until("fichiers pour le clic droit", () => leaves()[1].dataset.state === "connected" && row(leaves()[1], "site"));
    const pane = leaves()[1];
    const items = () => $$("[role=menuitem]").map((item) => item.textContent).join("|");
    pane.querySelector(".files-list").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 300, clientY: 300 }));
    await check("clic droit dans le vide : création seulement", items() === "New file|New folder|Refresh", items());
    $$("[role=menuitem]")[0].click();
    answer(pane, "note.txt");
    await until("fichier créé par le menu", () => row(pane, "note.txt")?.dataset.kind === "file");
    $$("[role=menuitem]").length;
    menuOn(pane.querySelector(".files-list"), "New file");
    answer(pane, "note.txt");
    await until("création refusée sur un nom pris", () => pane.querySelector(".files-message").textContent.includes("already taken"));
    menuOn(pane.querySelector(".files-list"), "New folder");
    answer(pane, "boite");
    await until("dossier créé par le menu", () => row(pane, "boite")?.dataset.kind === "dir");
    row(pane, "boite").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 300, clientY: 300 }));
    await check("clic droit sur un dossier : il est choisi, menu complet", row(pane, "boite").ariaSelected === "true" && items() === "Open|Rename|Permissions|Delete|New file|New folder|Refresh", items());
    $$("[role=menuitem]")[1].click();
    answer(pane, "caisse");
    await until("renommé par le menu", () => row(pane, "caisse") && !row(pane, "boite"));
    menuOn(row(pane, "note.txt"), "Permissions");
    answer(pane, "600");
    await until("permissions changées par le menu", () => row(pane, "note.txt")?.lastElementChild.textContent === "-rw------- 600");
    menuOn(row(pane, "note.txt"), "Delete");
    const beside = () => $(".flyout").getBoundingClientRect().left >= $("[role=menu]").getBoundingClientRect().right;
    await check(
      "suppression : en rouge, confirmation à droite du menu, rien de supprimé",
      $$("[role=menuitem]").find((item) => item.textContent === "Delete").classList.contains("danger") && $(".flyout .files-ask").textContent.startsWith("Delete note.txt?") && beside() && row(pane, "note.txt") !== undefined,
    );
    button($(".flyout"), "Cancel").click();
    await check("suppression annulée : panneau et menu fermés", !$(".flyout") && !$("[role=menu]") && row(pane, "note.txt") !== undefined);
    row(pane, "note.txt").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: innerWidth - 20, clientY: 300 }));
    $$("[role=menuitem]").find((item) => item.textContent === "Rename").click();
    await check("pas de place à droite : panneau à gauche du menu", $(".flyout").getBoundingClientRect().right <= $("[role=menu]").getBoundingClientRect().left);
    button($(".flyout"), "Cancel").click();
    for (const name of ["note.txt", "caisse"]) {
      menuOn(row(pane, name), "Delete");
      button($(".flyout"), "Delete").click();
      await until(`supprimé par le menu : ${name}`, () => !row(pane, name));
    }
    button(pane, "New folder").click();
    await check("bouton de la barre : panneau sous le bouton", $(".flyout").getBoundingClientRect().top >= button(pane, "New folder").getBoundingClientRect().bottom);
    button($(".flyout"), "Cancel").click();
    $(".tab-close").click();
    await sleep(300);

    // --- réglages : thèmes fournis, thème personnel, taille de l'interface
    $("#home-tab").click();
    $("#nav-settings").click();
    await check("page des réglages à la place des hosts", !$("#settings").hidden && $("#home-bar").hidden && $("#hosts").hidden && $("#nav-settings").hasAttribute("aria-current"));
    const themeCard = (name) => $$(".theme-card").find((card) => (card.lastElementChild ?? card).textContent === name);
    const cssVar = (name) => document.documentElement.style.getPropertyValue(name);
    themeCard("Slate").click();
    themeCard("Paper").click();
    await check("thème clair appliqué", cssVar("--bg") === "#f6f7f9" && cssVar("color-scheme") === "light" && themeCard("Paper").ariaPressed === "true" && getComputedStyle(document.body).color === "rgb(22, 26, 34)", cssVar("--bg"));
    themeCard("New theme").click();
    await check("thème personnel : copie du thème en cours, éditeur ouvert", $('.theme-editor [name="bg"]')?.value === "#f6f7f9" && themeCard("Custom 1")?.ariaPressed === "true");
    const colour = $('.theme-editor [name="bg"]');
    colour.value = "#102030";
    colour.dispatchEvent(new Event("input", { bubbles: true }));
    await check("couleur modifiée : appliquée tout de suite, schéma sombre", cssVar("--bg") === "#102030" && cssVar("color-scheme") === "dark");
    const themeName = $('.theme-editor [aria-label="Theme name"]');
    themeName.value = "Abysse";
    themeName.dispatchEvent(new Event("change", { bubbles: true }));
    await check("thème renommé et enregistré", themeCard("Abysse") !== undefined && JSON.parse(localStorage.getItem("amarre.settings")).custom[0].colors.bg === "#102030");
    const ratio = devicePixelRatio;
    const sizeButton = (label) => $$("#settings .segmented button").find((node) => node.textContent === label);
    sizeButton("125 %").click();
    await sleep(500);
    await check("taille de l'interface : 125 %", Math.abs(devicePixelRatio / ratio - 1.25) < 0.02 && sizeButton("125 %").ariaPressed === "true", String(devicePixelRatio / ratio));
    sizeButton("100 %").click();
    await sleep(500);
    await check("taille de l'interface : retour à 100 %", Math.abs(devicePixelRatio / ratio - 1) < 0.02, String(devicePixelRatio / ratio));
    button($(".theme-editor"), "Delete theme").click();
    await check("thème personnel supprimé : retour au thème par défaut", cssVar("--bg") === "#1d2033" && !$(".theme-editor") && !themeCard("Abysse") && JSON.parse(localStorage.getItem("amarre.settings")).custom.length === 0);
    themeCard("Midnight").click();
    $("#nav-hosts").click();
    await check("retour aux hosts", $("#settings").hidden && !$("#home-bar").hidden && !$("#hosts").hidden);

    // --- barre latérale : présente à côté des sessions, masquable par le bouton de la barre de titre
    $("#home-tab").click();
    $(".host-open").click();
    await until("onglet pour la barre latérale", () => $$(".tab").length === 1 && state(0) === "connected");
    const sideWidth = () => $("#sidebar").getBoundingClientRect().width;
    await check("barre latérale à côté d'une session, sans page courante", sideWidth() > 100 && $("#empty").hidden && $("#sidebar").classList.contains("away"));
    const wide = leaves()[0].getBoundingClientRect().width;
    $("#menu-toggle").click();
    await sleep(200);
    await check(
      "bouton menu : barre masquée, la session prend la place, choix enregistré",
      sideWidth() === 0 && leaves()[0].getBoundingClientRect().width > wide + 100 && $("#menu-toggle").ariaExpanded === "false" && localStorage.getItem("amarre.sidebar") === "hidden",
    );
    $("#menu-toggle").click();
    await check("bouton menu : barre de retour", sideWidth() > 100 && $("#menu-toggle").ariaExpanded === "true" && localStorage.getItem("amarre.sidebar") === "shown");
    $("#nav-keys").click();
    await check("Keychain depuis une session : page d'accueil sur les clés", !$("#empty").hidden && !$("#keys").hidden && $("#nav-keys").hasAttribute("aria-current") && !$("#sidebar").classList.contains("away") && $$(".tab").length === 1);
    $(".tab-select").click();
    await check("retour à la session : toujours connectée", $("#empty").hidden && state(0) === "connected");
    $("#sftp-tab").click();
    await check("page SFTP : barre latérale toujours là", sideWidth() > 100 && $("#empty").dataset.mode === "sftp");
    $("#nav-hosts").click();
    await check("Hosts depuis la page SFTP : retour aux hosts SSH", $("#empty").dataset.mode === "ssh" && !$("#hosts").hidden);
    $(".tab-close").click();
    await sleep(300);

    // --- mises à jour : la version debug reçoit une réponse fixe, sans réseau
    $("#home-tab").click();
    $("#nav-settings").click();
    await check("mise à jour trouvée au lancement : signalée dans la barre latérale et les réglages", !$("#update-badge").hidden && $("#update-status").textContent.includes("9.9.9") && $("#update-auto").checked);
    $("#update-auto").click();
    await check("vérification au lancement désactivée et enregistrée", JSON.parse(localStorage.getItem("amarre.settings")).updates === false);
    $("#update-auto").click();
    await check("vérification au lancement réactivée", JSON.parse(localStorage.getItem("amarre.settings")).updates === true);
    button($("#settings"), "Check for updates").click();
    await until("vérification à la demande", () => $("#update-status").textContent === "Version 9.9.9 is available.");
    button($("#settings"), "Install and restart").click();
    await until("installation refusée en debug, message affiché", () => $("#update-status").textContent.includes("debug builds"));
    $("#nav-hosts").click();

    // --- beaucoup d'onglets : ils rétrécissent, la barre de titre garde ses boutons, la page ne dépasse pas la fenêtre
    for (let i = 0; i < 9; i++) {
      $("#home-tab").click();
      $(".host-open").click();
    }
    await until("neuf onglets ouverts", () => $$(".tab").length === 9);
    await sleep(300);
    const edge = $("#window-controls").getBoundingClientRect().right;
    await check(
      "barre de titre : onglets rétrécis, boutons de fenêtre visibles, rien ne dépasse",
      Math.round(edge) <= innerWidth && $(".tab").getBoundingClientRect().width < 150 && document.body.scrollWidth <= innerWidth && $("#tabbar").getBoundingClientRect().width <= innerWidth,
      `${edge} ${innerWidth} ${$(".tab").getBoundingClientRect().width}`,
    );
    const last = $$(".tab")[8].getBoundingClientRect();
    const tabsBox = $("#tabs").getBoundingClientRect();
    await check("onglet actif amené dans la partie visible de la barre", last.left >= tabsBox.left - 1 && last.right <= tabsBox.right + 1, `${last.left} ${last.right} ${tabsBox.left} ${tabsBox.right}`);
    while ($(".tab-close")) $(".tab-close").click();
    await sleep(400);

    // --- session enregistrée : l'app est tuée juste après, restart.js vérifie ce qu'elle retrouve
    await sleep(900);
    await check("tout fermé : session enregistrée vide", JSON.parse(await call("session_load")).chunks.length === 0);
    $("#home-tab").click();
    $(".host-open").click();
    await until("onglet à retrouver connecté", () => $$(".tab").length === 1 && state(0) === "connected");
    type("souvenir");
    await until("écho avant l'arrêt", () => screen().includes("souvenir"));
    press(leaves()[0], "Split right");
    button(leaves()[1], "Files").click();
    leaves()[1].querySelector('[aria-label="Files of Test renommé"]').click();
    await until("fichiers ouverts à côté du terminal", () => leaves()[1].dataset.state === "connected" && row(leaves()[1], "site"));
    enter(leaves()[1], "site");
    await until("dossier distant ouvert", () => path(leaves()[1]).value === "/home/test/site");
    menuOn($(".tab"), "Add to new group");
    menuOn($(".tab-group"), "Rename group");
    $(".tab-group-name").value = "Reste";
    $(".tab-group-name").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await sleep(900);
    const kept = JSON.parse(await call("session_load"));
    await check(
      "session enregistrée : groupe, terminal et dossier de fichiers, aucun secret",
      kept.chunks.length === 1 && kept.chunks[0].group.name === "Reste" && kept.active === 0 && JSON.stringify(kept).includes('"path":"/home/test/site"') && !JSON.stringify(kept).includes("secret"),
      JSON.stringify(kept),
    );
  } catch (error) {
    await report(`FAIL ${error.message}`);
  }
  await report(`ERREURS ${errors.length}`);
  for (const line of errors) await report(`FAIL page : ${line}`);
  await report("FIN");
})();
