// Offline source contract only: this test never invokes NSIS or reads the registry.
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const config = JSON.parse(read("src-tauri/tauri.conf.json"));
const hooks = read("src-tauri/installer-hooks.nsh");
const main = read("src-tauri/src/main.rs");

test("installer retains application identity and configured updater key", () => {
  assert.equal(config.identifier, "com.ratelimits.desktop");
  assert.equal(config.productName, "LimitScope");
  assert.equal(config.mainBinaryName, "LimitScope");
  assert.equal(config.bundle.windows.nsis.installerHooks, "./installer-hooks.nsh");
  assert.equal(config.plugins.updater.pubkey, "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDAyNUZGMzZERTNGRjQ0RUIKUldUclJQL2piZk5mQWdhQ0FtNVNUSHRoNURJNER6UDVQQmZMeHk4NS9MYjlRYkFyMG0vcHFFOVoK");
});

test("pre-rename migration is removed; same-brand autostart reconcile is kept", () => {
  const legacyName = ["Rate", "Limits"].join(" ");
  // The v0.8.58 hook set removed the in-place migration of a pre-rename
  // install: no old uninstall key, no install-location redirect, no
  // taskkill, no silent uninstall, no old Run value.
  assert.ok(!hooks.includes(`!macro NSIS_HOOK_PREINSTALL`), "no PREINSTALL hook remains");
  assert.ok(!hooks.includes("LIMITSCOPE_OLD"), "no legacy defines remain");
  assert.ok(!hooks.includes(`Uninstall\\${legacyName}`), "no old uninstall key");
  assert.ok(!hooks.includes("InstallLocation"), "no install-location redirect");
  assert.ok(!hooks.includes("UninstallString"), "no silent uninstall");
  assert.ok(!hooks.includes("taskkill"), "no process kill");
  assert.ok(!hooks.includes("ExecWait"), "no uninstaller execution");
  assert.ok(!hooks.includes(`"${legacyName}"`), "no old Run value name");
  // What remains: the same-brand Run entry is reconciled with the new
  // install directory on update, and stays disabled when absent.
  assert.match(hooks, /!define LIMITSCOPE_RUN_NAME "LimitScope"/);
  const post = hooks.match(/!macro NSIS_HOOK_POSTINSTALL\b([\s\S]*?)!macroend/);
  assert.ok(post, "POSTINSTALL hook remains");
  assert.match(post[1], /ReadRegStr \$R0 HKCU "\$\{LIMITSCOPE_RUN_KEY\}" "\$\{LIMITSCOPE_RUN_NAME\}"/);
  assert.match(post[1], /\$\{If\} \$R0 != ""[\s\S]*WriteRegStr HKCU "\$\{LIMITSCOPE_RUN_KEY\}" "\$\{LIMITSCOPE_RUN_NAME\}" '\"\$INSTDIR\\LimitScope\.exe\" --hidden'[\s\S]*\$\{EndIf\}/);
  assert.match(main, /const AUTOSTART_ARG: &str = "--hidden";/);
  assert.match(main, /\.app_name\("LimitScope"\)\s*\.arg\(AUTOSTART_ARG\)/);
});

// Deliberately limited synthetic interpreter of the actual POSTINSTALL source.
// Only Run-value reads/writes and If/EndIf are supported; unknown syntax
// fails closed. This is not NSIS execution or Windows registry evidence.
const runKey = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const currentName = "LimitScope";
const post = hooks.match(/!macro NSIS_HOOK_POSTINSTALL\b([\s\S]*?)!macroend/)[1];
const instructions = (source) => source.split(/\r?\n/)
  .map((line) => line.trim()).filter((line) => line && !line.startsWith(";"));
const definitions = Object.fromEntries(
  [...hooks.matchAll(/^!define (\w+) "([^"]*)"/gm)].map((match) => match.slice(1)),
);

function syntheticPost(values, { installDir = "C:\\Synthetic Install\\LimitScope" } = {}) {
  const registry = new Map(Object.entries(values));
  const registers = { $INSTDIR: installDir };
  const frames = [];
  const active = () => frames.every((frame) => frame.enabled);
  const expand = (value) => value
    .replace(/\$\{(\w+)\}/g, (_, name) => {
      assert.ok(Object.hasOwn(definitions, name), `unknown define: ${name}`);
      return definitions[name];
    })
    .replace(/\$(?:INSTDIR|R\d+)\b/g, (name) => {
      assert.ok(Object.hasOwn(registers, name), `uninitialized register: ${name}`);
      return registers[name];
    });

  function registryInstruction(line) {
    const tokens = line.match(/"[^"]*"|'[^']*'|\S+/g);
    const [command, ...args] = tokens.map((token) => /^[\"']/.test(token) ? token.slice(1, -1) : token);
    assert.ok(["ReadRegStr", "WriteRegStr"].includes(command), `unsupported instruction: ${line}`);
    assert.equal(args.length, 4);
    const [root, key, name] = (command === "ReadRegStr" ? args.slice(1) : args).map(expand);
    assert.equal(root, "HKCU");
    assert.equal(key, runKey);
    if (!active()) return;
    if (command === "ReadRegStr") registers[args[0]] = registry.get(name) ?? "";
    if (command === "WriteRegStr") registry.set(name, expand(args[3]));
  }

  for (const line of instructions(post)) {
    const condition = /^\$\{If\} (\$R\d+) != ""$/.exec(line);
    if (condition) {
      const [, register] = condition;
      frames.push({ enabled: expand(register) !== "", bodyStarted: false });
    } else if (line === "${EndIf}") {
      assert.ok(frames.length, "EndIf without If");
      frames.pop();
    } else {
      for (const frame of frames) frame.bodyStarted = true;
      registryInstruction(line);
    }
  }
  assert.equal(frames.length, 0, "unclosed If");
  return registry;
}

const unrelated = { "Other App": '"C:\\Other\\app.exe"' };
const stale = '"C:\\Obsolete\\LimitScope.exe" --hidden';
for (const [name, values, enabled, options = {}] of [
  ["fresh/no keys", {}, false],
  ["stale same-brand key is repointed at the new install directory", { [currentName]: stale }, true],
  ["disabled/opted-out (Run value absent)", {}, false],
  ["empty value does not enable autostart", { [currentName]: "" }, false],
  ["same-brand target follows selected install directory", { [currentName]: stale }, true, { installDir: "D:\\Selected Path\\LimitScope" }],
]) {
  test(`synthetic POSTINSTALL control flow: ${name}`, () => {
    const initial = { ...unrelated, ...values };
    const expected = new Map(Object.entries(initial));
    if (enabled) {
      expected.set(currentName, `"${options.installDir ?? "C:\\Synthetic Install\\LimitScope"}\\${config.mainBinaryName}.exe" --hidden`);
    }
    const actual = syntheticPost(initial, options);
    assert.deepEqual(actual, expected);
    assert.deepEqual(syntheticPost(Object.fromEntries(actual), options), expected, "reconciliation is idempotent");
  });
}

test("static scope: no custom uninstall or rollback hook is introduced", () => {
  assert.doesNotMatch(hooks, /!macro NSIS_HOOK_(?:PRE|POST)UNINSTALL\b/);
  // Rollback to a historical installer and Tauri's generated uninstaller are
  // outside this parser; this assertion does not establish their behavior.
});
