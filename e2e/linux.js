// Smoke test of the Linux build (see linux.sh): the real window, against the test SSH server.
// It covers what differs from Windows: the keyring, known_hosts, the local disk. The full scenario stays scenario.js.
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
  const errors = [];
  window.addEventListener("error", (event) => errors.push(event.message));
  window.addEventListener("unhandledrejection", (event) => errors.push(String(event.reason)));

  try {
    await until("list loaded", () => $("#hosts").textContent !== "");
    await check("window drawn, no host yet", $("#hosts").textContent.startsWith("No hosts"), $("#hosts").textContent.slice(0, 60));

    // The password goes to the Secret Service.
    $("#new-host").click();
    for (const [id, value] of Object.entries({ name: "Linux test", address: "127.0.0.1", port: "2222", user: "test", auth: "password", password: "secret" })) $(`#f-${id}`).value = value;
    $("#host-dialog button[value=save]").click();
    await until("host saved with its password", () => !$("#host-dialog").open || $("#form-error").textContent !== "");
    await check("host and secret saved", !$("#host-dialog").open, $("#form-error").textContent);
    const [host] = await call("hosts_list");

    // Unknown host: trusted, written to ~/.ssh/known_hosts; then the password comes back from the keyring.
    $("#hosts .host-open").click();
    await until("fingerprint asked", () => $("#host-key").open);
    $("#host-key button[value=trust]").click();
    await until("terminal connected", () => leaves()[0]?.dataset.state === "connected");
    await until("banner of the server", () => leaves()[0].querySelector(".xterm-rows").textContent.includes("Amarre test server"));
    await check("terminal: connected with the password of the keyring", true);
    $(".tab-close").click();

    // Files: the local pane starts in the home folder, with slashes and POSIX permissions.
    $("#sftp-tab").click();
    $("#hosts .host-open").click();
    await until("file panes ready", () => leaves().length === 2 && leaves()[1].dataset.state === "connected" && leaves()[0].querySelector(".files-path").value !== "");
    const here = leaves()[0].querySelector(".files-path").value;
    await check("local pane: a path with slashes", here.startsWith("/") && !here.includes("\\"), here);
    await check("local pane: permissions shown and editable", [...leaves()[0].querySelectorAll("button")].some((node) => node.textContent === "Permissions" && !node.hidden));
    const folder = await call("fs_home", { fs: { kind: "local" } });
    await call("fs_mkfile", { fs: { kind: "local" }, path: `${folder}/amarre-smoke.txt` }).catch((error) => errors.push(`fs_mkfile: ${error}`));
    await call("fs_chmod", { fs: { kind: "local" }, path: `${folder}/amarre-smoke.txt`, mode: 0o640 });
    const made = (await call("fs_list", { fs: { kind: "local" }, dir: folder })).find((entry) => entry.name === "amarre-smoke.txt");
    await check("local file: created, permissions changed", made?.mode === 0o640, JSON.stringify(made));
    // To the trash of the desktop, not erased.
    // A channel as @tauri-apps/api builds it, for the progress nobody reads here.
    const onProgress = `__CHANNEL__:${window.__TAURI_INTERNALS__.transformCallback(() => {})}`;
    await call("fs_delete", { fs: { kind: "local" }, path: `${folder}/amarre-smoke.txt`, onProgress });
    const left = (await call("fs_list", { fs: { kind: "local" }, dir: folder })).some((entry) => entry.name === "amarre-smoke.txt");
    await check("local file: deleted", !left);
    $(".tab-close").click();

    await call("host_delete", { id: host.id });
    await check("host and secret removed", (await call("hosts_list")).length === 0);
  } catch (error) {
    await report(`FAIL ${error.message ?? error}`);
  }
  for (const line of errors) await report(`FAIL page: ${line}`);
  await report("DONE");
})();
