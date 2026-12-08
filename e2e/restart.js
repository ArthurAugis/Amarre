// Second launch of the end-to-end scenario (see run.ps1): the app was killed with a grouped tab open,
// it must find it again, reconnect, then forget what is closed.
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
    await check("restart: theme found again", document.documentElement.style.getPropertyValue("--bg") === "#0e1014");
    await until("tab restored on restart", () => $$(".tab").length === 1 && leaves().length === 2);
    await check("restart: group, name and tab kind found again", $(".tab-group")?.textContent === "Kept" && getComputedStyle($(".tab-select"), "::before").content === '"SSH"' && $("#empty").hidden);
    await until("restart: terminal reconnected", () => leaves()[0].dataset.state === "connected" && screen().includes("Amarre test server"));
    await check("restart: terminal in the theme colours", leaves()[0].querySelector(".xterm").innerHTML.includes("#0e1014") || getComputedStyle(leaves()[0].querySelector(".xterm-viewport")).backgroundColor === "rgb(14, 16, 20)");
    await check("restart: new session, without the old screen", !screen().includes("remember"), screen());
    await until("restart: files reopened", () => leaves()[1].dataset.state === "connected" && leaves()[1].querySelector(".files-path").value !== "");
    await check("restart: same remote folder", leaves()[1].querySelector(".files-path").value === "/home/test/site", leaves()[1].querySelector(".files-path").value);

    $(".tab-close").click();
    await sleep(900);
    const saved = JSON.parse(await call("session_load"));
    await check("tab closed: nothing left to restore", saved.chunks.length === 0, JSON.stringify(saved));
    $("#nav-settings").click();
    $$(".theme-card").find((card) => card.lastElementChild?.textContent === "Slate").click();
    await check("back to the default theme", document.documentElement.style.getPropertyValue("--bg") === "#1d2033");
    $("#nav-hosts").click();
  } catch (error) {
    await report(`FAIL ${error.message}`);
  }
  await report("DONE");
})();
