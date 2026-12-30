// Checks the Android version on a running emulator or a phone plugged in, with real taps:
//
//   npm run tauri android build -- --debug --apk --target x86_64      (aarch64 for a phone)
//   cargo run --manifest-path src-tauri/Cargo.toml --example echo_server      (in another terminal)
//   node e2e/android.mjs [folder for the screenshots]
//
// It erases the data of the debug app on that device first, and leaves a folder "amarre-e2e" in its Downloads. Debug builds only: it drives the web view by its developer tools.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const shots = process.argv[2];
const ADB = `${process.env.ANDROID_HOME ?? `${process.env.LOCALAPPDATA}/Android/Sdk`}/platform-tools/adb`;
const adb = (...args) => execFileSync(ADB, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const shell = (...args) => adb("shell", ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const APP = "local.amarre";

let failed = 0;
const check = (label, ok, detail = "") => {
  if (!ok) failed += 1;
  console.log(`${ok ? "OK  " : "FAIL"} ${label}${!ok && detail !== "" ? ` : ${JSON.stringify(detail)}` : ""}`);
};
const shot = (name) => shots && writeFileSync(`${shots}/${name}.png`, execFileSync(ADB, ["exec-out", "screencap", "-p"], { maxBuffer: 1 << 26 }));

// ---- the page, through the developer tools of the web view

let socket;
let calls = 0;
async function attach() {
  for (let tries = 0; ; tries++) {
    try {
      adb("forward", "tcp:9333", `localabstract:webview_devtools_remote_${shell("pidof", APP)}`);
      const [page] = await (await fetch("http://127.0.0.1:9333/json")).json();
      socket = new WebSocket(page.webSocketDebuggerUrl);
      await new Promise((resolve, reject) => ((socket.onopen = resolve), (socket.onerror = reject)));
      return;
    } catch (error) {
      if (tries > 30) throw error;
      await sleep(500);
    }
  }
}
const HELPERS = `const $ = (s) => document.querySelector(s), $$ = (s) => [...document.querySelectorAll(s)];
  const seen = (n) => Boolean(n) && n.checkVisibility() && n.getBoundingClientRect().width > 0;
  const shown = () => $$(".tab-root:not([hidden]) .leaf").filter(seen);
  const screen = () => $(".tab-root:not([hidden]) .leaf.focused .xterm-rows")?.textContent.replaceAll("\\u00a0", " ").trim() ?? "";
  const row = (name) => shown()[0]?.querySelector('tr[data-name="' + name + '"]');
  const named = (s, text) => $$(s).find((n) => n.textContent === text && seen(n));`;
/** Value of an expression in the page; `$`, `seen`, `screen`... are the helpers above. */
const page = (expression) =>
  new Promise((resolve, reject) => {
    const id = ++calls;
    const listen = ({ data }) => {
      const message = JSON.parse(data);
      if (message.id !== id) return;
      socket.removeEventListener("message", listen);
      const { result, exceptionDetails } = message.result;
      if (exceptionDetails) reject(new Error(`${exceptionDetails.exception?.description} in ${expression}`));
      else resolve(result.value);
    };
    socket.addEventListener("message", listen);
    socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression: `(async () => { ${HELPERS} return (${expression}); })()`, awaitPromise: true, returnByValue: true } }));
  });
async function until(label, expression) {
  for (let tries = 0; tries < 60; tries++) {
    if (await page(expression)) return;
    await sleep(200);
  }
  shot("timeout");
  throw new Error(`timed out: ${label}`);
}

// ---- fingers

/** Device pixels of the top left corner of the page, and per CSS pixel: measured by a tap. */
let origin;
async function locate() {
  await page(`void addEventListener("pointerdown", (e) => (window.tapped = [e.clientX, e.clientY]), { capture: true, once: true })`);
  const scale = await page("devicePixelRatio");
  const [width, height] = shell("wm", "size").match(/(\d+)x(\d+)/).slice(1).map(Number);
  shell("input", "tap", String(width / 2), String(height / 2));
  await until("tap seen", "Boolean(window.tapped)");
  const [x, y] = await page("window.tapped");
  origin = { x: width / 2 - x * scale, y: height / 2 - y * scale, scale };
}
async function spot(expression) {
  await until(`visible: ${expression}`, `seen(${expression})`);
  const [x, y] = await page(
    `(() => { const n = ${expression}; n.scrollIntoView({ block: "nearest", inline: "nearest" }); const b = n.getBoundingClientRect(); return [b.left + b.width / 2, b.top + b.height / 2]; })()`,
  );
  return [origin.x + x * origin.scale, origin.y + y * origin.scale].map((value) => String(Math.round(value)));
}
const tap = async (expression) => {
  shell("input", "tap", ...(await spot(expression)));
  await sleep(250);
};
const longPress = async (expression) => {
  const at = await spot(expression);
  shell("input", "swipe", ...at, ...at, "900");
  await sleep(300);
};
const back = async () => {
  shell("input", "keyevent", "4");
  await sleep(500);
};
const keyboardShown = () => /mInputShown=true/.test(shell("dumpsys", "input_method"));
const service = () => shell("dumpsys", "activity", "services", APP).includes("isForeground=true");
/** Text of the notification of the app, if any. */
const notified = () => shell("dumpsys", "notification", "--noredact").match(/pkg=local\.amarre[\s\S]*?android\.text=\w+ \((.*?)\)/)?.[1] ?? "";

// ---- screens of Android itself: the file picker

/** Taps what Android shows with this text, or this description. The last one: a side panel comes after the page it covers. */
async function tapNative(pattern) {
  for (let tries = 0; tries < 15; tries++) {
    let nodes = "";
    try {
      nodes = shell("uiautomator dump /sdcard/amarre-ui.xml >/dev/null && cat /sdcard/amarre-ui.xml");
    } catch {
      // The screen was still moving.
    }
    for (const [node] of [...nodes.matchAll(/<node [^>]*>/g)].reverse()) {
      const said = [node.match(/ text="([^"]*)"/)?.[1], node.match(/ content-desc="([^"]*)"/)?.[1]];
      const box = node.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/)?.slice(1).map(Number);
      if (!box || !said.some((text) => text && pattern.test(text))) continue;
      shell("input", "tap", String((box[0] + box[2]) >> 1), String((box[1] + box[3]) >> 1));
      await sleep(900);
      return;
    }
    await sleep(400);
  }
  shot("picker");
  throw new Error(`the picker does not show ${pattern}`);
}

/** Takes a recent file. The picker reopens where it was left: its side panel leads there, and each screen slides in. */
async function pickRecent(name) {
  await tapNative(/^Show roots$/);
  await sleep(1000);
  await tapNative(/^Recent$/);
  await sleep(1000);
  await tapNative(new RegExp(`^${name.replace(/[.()]/g, "\\$&")}$`));
}

const PHONE_DIR = "/sdcard/Download/amarre-e2e";
const onPhone = (file) => {
  try {
    return shell(`cat '${PHONE_DIR}/${file}'`);
  } catch {
    return null;
  }
};
/** The folder picker reopens where it was left: from the storage of the phone, named after its model, down to a folder of the test. */
async function pickFolder(name) {
  await tapNative(new RegExp(`^${shell("getprop", "ro.product.model")}$`));
  for (const folder of ["Download", "amarre-e2e", name]) await tapNative(new RegExp(`^${folder}$`));
  await tapNative(/^use this folder$/i);
  await tapNative(/^allow$/i);
}

const start = async () => {
  shell("am", "start", "-W", "-n", `${APP}/.MainActivity`);
  await attach();
  await until("page ready", `Boolean($("#hosts")?.textContent)`);
};

try {
  adb("reverse", "tcp:2222", "tcp:2222");
  shell("settings", "put", "secure", "show_ime_with_hard_keyboard", "1");
  // A picker left open by a run that failed.
  shell("am", "force-stop", "com.android.documentsui");
  shell("pm", "clear", APP);
  // Android ends what was running a little later: started at once, the new app would go with it.
  await sleep(1500);
  // The question of Android would cover the page.
  shell("pm", "grant", APP, "android.permission.POST_NOTIFICATIONS");
  await start();
  await locate();

  // ---- layout
  check("no window buttons", await page(`!["#window-controls", "#layouts", "#menu-toggle"].some((s) => seen($(s)))`));
  check("navigation at the bottom", await page(`$("#sidebar").getBoundingClientRect().top > innerHeight - 80 && $$(".nav-item").every(seen)`));
  check("nothing wider than the screen", await page(`document.documentElement.scrollWidth <= innerWidth && $("#sidebar").scrollWidth <= innerWidth`));
  shot("1-home");

  // ---- host form, typed with the keyboard
  await tap(`$("#new-host")`);
  for (const [id, value] of [["name", "Phone"], ["address", "127.0.0.1"], ["port", "2222"], ["user", "test"], ["password", "secret"]]) {
    if (id === "port") await page(`void ($("#f-port").value = "")`);
    await tap(`$("#f-${id}")`);
    shell("input", "text", value);
  }
  shot("2-form");
  check("Save reachable with the keyboard open", await page(`(() => { const b = $("#host-dialog button[value=save]"); b.scrollIntoView(); const r = b.getBoundingClientRect(); return r.bottom <= innerHeight + 1; })()`));
  await tap(`$("#host-dialog button[value=save]")`);
  await until("host saved", `!$("#host-dialog").open`);
  // A second host, to order them.
  await page(`window.__TAURI_INTERNALS__.invoke("hosts_list").then(([h]) => window.__TAURI_INTERNALS__.invoke("host_save", { host: { ...h, id: "second", name: "Second" }, secret: "secret", secretFrom: null }))`);
  await page(`void location.reload()`);
  await sleep(1500);
  await attach();
  await until("two hosts", `$$(".host").length === 2`);
  const names = () => page(`$$(".host strong").map((n) => n.textContent)`);
  const before = await names();
  await longPress(`$$(".host .host-open")[0]`);
  check("long press on a host opens its menu, which stays", await page(`seen($(".select-list[role=menu]"))`));
  shot("3-menu");
  await back();
  check("back closes the menu, not the page", await page(`!$(".select-list[role=menu]") && $$(".host").length === 2`));
  await longPress(`$$(".host .host-open")[0]`);
  await tap(`$(".select-list[role=menu] button")`);
  check("the menu orders the hosts", (await names()).join() === [...before].reverse().join(), await names());
  const [from, to] = [await spot(`$$(".host .grip")[0]`), await spot(`$$(".host .grip")[1]`)];
  shell("input", "draganddrop", ...from, ...to, "900");
  await sleep(500);
  check("a grip dragged by a finger orders them back", (await names()).join() === before.join(), await names());

  // ---- terminal
  await tap(`$$(".host .host-open")[0]`);
  await until("fingerprint", `$("#host-key").open`);
  await tap(`$("#host-key button[value=trust]")`);
  await until("connected", `screen().includes("Amarre test server")`);
  check("a session open: kept alive, with its notification", service() && notified() === "Sessions: 1", notified());
  check("navigation gone during a session", await page(`!seen($("#sidebar"))`));
  await tap(`$(".leaf.focused .screen")`);
  await sleep(800);
  check("keyboard open", keyboardShown());
  check("key bar on screen, above the keyboard", await page(`seen($("#keybar")) && $("#keybar").getBoundingClientRect().bottom <= innerHeight + 1 && innerHeight < 700`), await page(`[innerHeight, $("#keybar").getBoundingClientRect().bottom]`));
  // What reaches the server, as sent: Tauri's own objects are frozen, but it serializes each call with JSON.stringify.
  await page(`void (window.sent = [], ((real) => (JSON.stringify = (value, ...rest) => (value?.cmd === "ssh_write" && sent.push(value.payload.data), real(value, ...rest))))(JSON.stringify))`);
  const sent = async () => {
    await sleep(300);
    return page(`window.sent.splice(0)`);
  };
  shell("input", "text", "ls");
  check("typed text sent", (await sent()).join("") === "ls");
  const key = (name) => tap(`named("#keybar button", ${JSON.stringify(name)})`);
  for (const [name, bytes] of [["Esc", "\x1b"], ["Tab", "\t"], ["↑", "\x1b[A"], ["←", "\x1b[D"], ["|", "|"], ["PgUp", "\x1b[5~"]]) {
    await key(name);
    const got = (await sent()).join("");
    check(`key ${name}`, got === bytes, got);
  }
  await key("Ctrl");
  check("Ctrl shown as held", await page(`named("#keybar button", "Ctrl").ariaPressed === "true"`));
  shot("4-terminal");
  shell("input", "text", "c");
  let got = (await sent()).join("");
  check("Ctrl then c: interrupt", got === "\x03", got);
  shell("input", "text", "c");
  got = (await sent()).join("");
  check("Ctrl released after one key", got === "c", got);
  await key("Ctrl");
  await key("→");
  got = (await sent()).join("");
  check("Ctrl then an arrow", got === "\x1b[1;5C", got);
  await key("Alt");
  shell("input", "text", "b");
  got = (await sent()).join("");
  check("Alt then b", got === "\x1bb", got);
  check("keyboard still open after the key bar", keyboardShown());

  // ---- letters of the on-screen keyboard: a letter must not wait for the end of the word
  const [width, height] = shell("wm", "size").match(/(\d+)x(\d+)/).slice(1).map(Number);
  await page(`void (window.typedAt = innerHeight)`);
  const keyTop = origin.y + (await page("innerHeight")) * origin.scale;
  // Limitation: aims at the middle of the letter rows, whatever the keyboard: any letter will do.
  shell("input", "tap", String(Math.round(width * 0.45)), String(Math.round(keyTop + (height - keyTop) * 0.45)));
  got = (await sent()).join("");
  check("on-screen letter sent at once", /^[a-z]$/i.test(got), got);
  shot("5-letter");

  // ---- scrolling the terminal
  await page(`(() => { for (let line = 0; line < 60; line++) $(".leaf.focused .xterm-helper-textarea").dispatchEvent(new InputEvent("input", { data: "line " + line + "\\r\\n", inputType: "insertText" })); })()`);
  await until("lines echoed", `screen().includes("line 59")`);
  await sleep(500);
  const bottom = await page("screen()");
  const [x, y] = (await spot(`$(".leaf.focused .screen")`)).map(Number);
  shell("input", "swipe", String(x), String(y - 200), String(x), String(y + 200), "300");
  await sleep(500);
  const above = await page("screen()");
  check("a finger scrolls the terminal", bottom.includes("line 59") && above.includes("line") && !above.includes("line 59"), above.slice(-60));

  // Full screen programs get arrow keys instead.
  const typeRaw = (data) => page(`void $(".leaf.focused .xterm-helper-textarea").dispatchEvent(new InputEvent("input", { data: ${JSON.stringify(data)}, inputType: "insertText" }))`);
  await typeRaw("\x1b[?1049h");
  await sent();
  shell("input", "swipe", String(x), String(y - 200), String(x), String(y + 200), "300");
  got = (await sent()).join("");
  check("in a full screen program, a finger sends arrows up", /^(\x1b[[O]A)+$/.test(got), got);
  await typeRaw("\x1b[?1049l");

  // ---- selection: a long press takes the word, dragging takes more, a button copies
  await typeRaw("\r\npick/this-word and the rest\r\n");
  await until("line to select", `screen().includes("pick/this-word")`);
  const line = await page(`(() => { const n = $$(".leaf.focused .xterm-rows > div").find((n) => n.textContent.replaceAll("\\u00a0", " ").startsWith("pick/this-word")).getBoundingClientRect(); return [n.left, n.top + n.height / 2]; })()`);
  const cell = await page(`(() => { const n = document.createElement("canvas").getContext("2d"); const s = getComputedStyle($(".leaf.focused .xterm-rows")); n.font = s.fontSize + " " + s.fontFamily; return n.measureText("m").width; })()`);
  const word = [origin.x + (line[0] + cell * 3) * origin.scale, origin.y + line[1] * origin.scale].map((value) => String(Math.round(value)));
  shell("input", "swipe", ...word, ...word, "900");
  await sleep(300);
  shot("5-selection");
  await tap(`named(".term-selection button", "Copy")`);
  check("the bar leaves with the selection", await page(`!seen($(".leaf.focused .term-selection"))`));
  await sent();
  await key("Paste");
  got = (await sent()).join("");
  check("a long press selects the word, Copy copies it", got.includes("pick/this-word") && !got.includes("rest"), got);

  // ---- clipboard
  await sent();
  await page(`navigator.clipboard.writeText("from the clipboard").catch(() => {})`);
  await key("Paste");
  got = (await sent()).join("");
  check("Paste key", got.includes("from the clipboard"), got);

  // ---- back button
  await back();
  check("back closes the keyboard first", !keyboardShown() && (await page(`!seen($("#sidebar"))`)));
  await back();
  check("back leaves the session for the home page", await page(`seen($("#sidebar")) && $$(".tab").length === 1`));
  await back();
  check("back on the home page leaves the app, still running", shell("pidof", APP) !== "" && !/mCurrentFocus.*local\.amarre/.test(shell("dumpsys", "window")));
  // What Android does when it lacks memory: kills the apps in the background, unless a service keeps them.
  const pid = shell("pidof", APP);
  shell("am", "kill", APP);
  await sleep(1500);
  check("Android does not kill the app in the background", shell("pidof", APP) === pid);
  await start();
  check("the session survived", await page(`$$(".tab").length === 1 && $(".leaf").dataset.state === "connected"`));

  // ---- files
  await tap(`$("#sftp-tab")`);
  await tap(`$$(".host .host-open")[0]`);
  await until("server files", `shown()[0]?.dataset.state === "connected" && row("..")`);
  check("the server alone", await page(`shown().length === 1 && shown()[0].querySelector(".files-path").value.startsWith("/home/test")`));
  if (!(await page(`Boolean(row("public"))`))) await tap(`row("site")`);
  await until("folder of the site", `Boolean(row("public"))`);
  shot("6-files");
  await tap(`row("public")`);
  await until("a tap opens a folder", `Boolean(row("index.php"))`);
  check("a tap opens a folder", true);
  await tap(`row("index.php")`);
  check("a tap picks a file", await page(`row("index.php").ariaSelected === "true"`));
  await tap(`row("..")`);
  await until("parent folder", `Boolean(row("public"))`);
  await longPress(`row("public")`);
  check("long press on a folder: menu open, folder picked", await page(`seen($(".select-list[role=menu]")) && row("public").ariaSelected === "true"`));
  shot("7-files-menu");
  await back();
  await tap(`row(".env")`);
  check("then a tap picks one more", await page(`$$('tr[aria-selected="true"]').filter(seen).length === 2`));

  // ---- files of the phone, by the picker of Android
  const stamp = String(Date.now());
  // A new name each time: the recent files of the picker also show the copies saved by the runs before.
  const oneFile = `one file ${stamp}.txt`;
  shell(`mkdir -p '${PHONE_DIR}/folder/sub' '${PHONE_DIR}/saved' && echo one-${stamp} > '${PHONE_DIR}/${oneFile}' && echo deep-${stamp} > '${PHONE_DIR}/folder/sub/deep.txt'`);
  // The picker only shows what Android has indexed.
  shell("content", "call", "--uri", "content://media", "--method", "scan_volume", "--arg", "external_primary");
  const done = async (label) => {
    await until(label, `seen(shown()[0].querySelector(".files-report")) && !named(".files-transfer button", "Cancel")`);
    await sleep(500);
    const text = await page(`shown()[0].querySelector(".files-report").textContent`);
    await page(`void named(".files-report button", "Close report").click()`);
    return text;
  };
  const unpick = () => page(`void $$('tr[aria-selected="true"]').filter(seen).forEach((n) => n.click())`);
  await unpick();
  shot("8-files-buttons");
  await tap(`named(".files-transfer button", "Send files")`);
  await pickRecent(oneFile);
  let told = await done("file sent");
  check("a file of the phone is sent", told.includes("1 file copied") && (await page(`Boolean(row("${oneFile}"))`)), told);
  await tap(`named(".files-transfer button", "Send a folder")`);
  await pickFolder("folder");
  told = await done("folder sent");
  check("a folder of the phone is sent", told.includes("1 file copied") && (await page(`Boolean(row("folder"))`)), told);

  // Back to the phone, in another folder: what comes back must be what left.
  await unpick();
  await tap(`row("${oneFile}")`);
  // Once something is picked, a tap picks a folder too.
  await tap(`row("folder")`);
  await tap(`named(".files-transfer button", "Save to the phone")`);
  await pickFolder("saved");
  told = await done("saved");
  const back1 = [onPhone(`saved/${oneFile}`), onPhone("saved/folder/sub/deep.txt")];
  check("both are saved to the phone, content intact", back1[0] === `one-${stamp}` && back1[1] === `deep-${stamp}`, [told, ...back1]);
  shot("9-saved");
  await tap(`named(".files-transfer button", "Send files")`);
  await sleep(1500);
  // The picker opens in the last folder: back goes up the folders before it leaves.
  const inPicker = () => /topResumedActivity=.*documentsui/.test(shell("dumpsys", "activity", "activities"));
  const opened = inPicker();
  for (let tries = 0; tries < 8 && inPicker(); tries++) await back();
  await sleep(800);
  check("nothing happens when the picker is left", opened && !inPicker() && await page(`!seen(shown()[0].querySelector(".files-report")) && !named(".files-transfer button", "Send files").disabled`));
  check("two sessions counted", notified() === "Sessions: 2", notified());

  // ---- export and import, by the same picker
  const said = (dialog) => page(`$("#${dialog}-message").textContent`);
  // The exports of the runs before would push the new one off the screen of the picker.
  shell(`rm -f '${PHONE_DIR}'/saved/hosts*.amarre`);
  await back();
  await until("home page", `seen($("#sidebar"))`);
  await tap(`$("#export-hosts")`);
  await page(`void ($("#x-passphrase").value = $("#x-confirm").value = "correct horse battery")`);
  await tap(`$("#x-browse")`);
  await tapNative(/^save$/i);
  await until("place chosen", `$("#x-path").value !== ""`);
  const exported = await page(`$("#x-path").value`);
  await tap(`$("#export-dialog button[value=run]")`);
  await until("exported", `$("#export-message").textContent.startsWith("Exported")`);
  check("hosts exported to a file of the phone", /^hosts.*\.amarre$/.test(exported) && (await said("export")).includes("2 hosts, 2 secrets"), [exported, await said("export")]);
  await tap(`$("#export-dialog button[value=cancel]")`);
  // No host left: the import has to bring one back. The two of this test are the same server, which it keeps once.
  await page(`window.__TAURI_INTERNALS__.invoke("hosts_list").then((all) => Promise.all(all.map(({ id }) => window.__TAURI_INTERNALS__.invoke("host_delete", { id }))))`);
  await tap(`$("#import-hosts")`);
  const heights = await page(`["#i-path", "#i-browse", "#i-passphrase", "#import-dialog .select-button", "#import-dialog button[value=run]"].map((s) => $(s).offsetHeight)`);
  check("fields and buttons have one height", new Set(heights).size === 1, heights);
  await tap(`$("#import-dialog button[value=run]")`);
  check("import without a file asks for one", (await said("import")) === "Choose a file", await said("import"));
  await tap(`$("#i-browse")`);
  // Android leaves the types it does not know out of the recent files; the picker reopens in the folder of the export.
  await tapNative(new RegExp(`^${exported.replace(/[.()]/g, "\\$&")}$`));
  await until("export chosen", `$("#i-path").value === ${JSON.stringify(exported)}`);
  check("the message is gone once a file is chosen", (await said("import")) === "");
  shot("10-import");
  await page(`void ($("#i-passphrase").value = "correct horse battery")`);
  await tap(`$("#import-dialog button[value=run]")`);
  await until("imported", `$("#import-message").textContent.startsWith("Imported")`);
  check("the .amarre file is imported back", (await said("import")).startsWith("Imported: 1 host added, 1 updated, 2 secrets"), await said("import"));
  const config = `config ${stamp}.txt`;
  shell(`printf 'Host from-config\\n  HostName 10.9.9.9\\n  User me\\n' > '${PHONE_DIR}/${config}'`);
  shell("content", "call", "--uri", "content://media", "--method", "scan_volume", "--arg", "external_primary");
  await page(`void ($("#i-kind").value = "config", $("#i-kind").dispatchEvent(new Event("change")), $("#import-message").textContent = "")`);
  await tap(`$("#i-browse")`);
  await pickRecent(config);
  await until("config chosen", `$("#i-path").value === ${JSON.stringify(config)}`);
  await tap(`$("#import-dialog button[value=run]")`);
  await until("config read", `$("#import-message").textContent.startsWith("Imported")`);
  check("an OpenSSH config is imported", await page(`$$(".host strong").some((n) => n.textContent === "from-config")`), await said("import"));
  await tap(`$("#import-dialog button[value=cancel]")`);
  const keyFile = `key-${stamp}.txt`;
  shell(`echo '-----BEGIN PRIVATE KEY----- test' > '${PHONE_DIR}/${keyFile}'`);
  shell("content", "call", "--uri", "content://media", "--method", "scan_volume", "--arg", "external_primary");
  await tap(`$("#nav-keys")`);
  await tap(`$("#new-key")`);
  await page(`void ($("#k-kind").value = "file", $("#k-kind").dispatchEvent(new Event("change")))`);
  await tap(`$("#k-browse")`);
  await pickRecent(keyFile);
  await until("key chosen", `$("#k-path").value === ${JSON.stringify(keyFile)}`);
  check("the key is named after its file", (await page(`$("#k-name").value`)) === keyFile, await page(`$("#k-name").value`));
  await tap(`$("#key-dialog button[value=save]")`);
  await until("key saved", `!$("#key-dialog").open || $("#key-message").textContent !== ""`);
  check("a private key of the phone goes to the keychain", await page(`$("#keys").textContent.includes(${JSON.stringify(keyFile)})`), await page(`$("#key-message").textContent`));

  // ---- nothing open any more
  await page(`$$(".tab-close").forEach((n) => n.click())`);
  await sleep(500);
  check("every tab closed: service and notification gone", !service() && notified() === "", notified());
} catch (error) {
  failed += 1;
  console.log(`FAIL ${error.message}`);
}
console.log(`--- ${failed} FAIL`);
process.exit(failed ? 1 : 0);
