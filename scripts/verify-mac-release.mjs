import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, existsSync, rmSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { _electron, chromium, expect } from "@playwright/test";
import { stageMacUpdate, MAC_INSTALL_SCRIPT } from "../apps/desktop/src/main/mac-update-installer.ts";

const execute = promisify(execFile);
const arch = process.argv[2];
assert.equal(process.platform, "darwin");
assert(["arm64", "x64"].includes(arch));
assert.equal(process.arch, arch);
const version = JSON.parse(readFileSync("apps/desktop/package.json", "utf8")).version;
const release = resolve("apps/desktop/release");
const packagedDirectory = join(release, arch === "arm64" ? "mac-arm64" : "mac");
const bundles = readdirSync(packagedDirectory).filter(name => name.endsWith(".app"));
assert.equal(bundles.length, 1);
const packagedBundle = join(packagedDirectory, bundles[0]);
async function verifyApp(path) {
  await execute("/usr/bin/lipo", [join(path, "Contents/MacOS/Rivnote"), "-verify_arch", arch === "arm64" ? "arm64" : "x86_64"]);
  await execute("/usr/bin/codesign", ["--verify", "--strict", "--deep", path]);
  const { stderr } = await execute("/usr/bin/codesign", ["-dv", "--verbose=4", path]);
  assert.match(stderr, /^Authority=Developer ID Application:/m);
  assert.match(stderr, /^Identifier=dev\.dock\.desktop$/m);
  const team = stderr.match(/^TeamIdentifier=([A-Z0-9]{10})$/m)?.[1];
  const cdHash = stderr.match(/^CDHash=([a-f0-9]{40})$/m)?.[1];
  assert(team && cdHash, "Expected a signed app with a team and code directory hash.");
  assert.match(stderr, /flags=.*\bruntime\b/);
  await execute("xcrun", ["stapler", "validate", path]);
  await execute("/usr/sbin/spctl", ["--assess", "--type", "execute", path]);
  return { team, cdHash };
}
const signature = await verifyApp(packagedBundle);
const root = resolve(`.validation/mac-release-${arch}`);
const previous = arch === "arm64"
  ? { version: "0.2.2", file: "Dock-0.2.2-arm64-mac.zip", sha256: "2e2a15fbac9c565274c580be6b875fe9e43b2f52aa6a08e01c096f21560d9cb5" }
  : { version: "0.3.8", file: "Rivnote-0.3.8-x64-mac.zip", sha256: "e79c6fcb8d015a0e73146fc5aa612d4c63480b7635d24b994660bbead1c85123" };
mkdirSync(root, { recursive: true });
const run = mkdtempSync(join(root, "upgrade-"));
const installed = join(run, "installed", "dock.app");
const profile = join(run, "profile");
const base = join(release, "Rivnote-" + version + "-" + arch + "-mac");
const archive = base + ".zip";
const image = base + ".dmg";
mkdirSync(join(run, "installed"));
mkdirSync(profile);
const env = { ...process.env, RIVNOTE_DATA_DIR: profile, DOCK_DATA_DIR: profile };
delete env.ELECTRON_RUN_AS_NODE;
let app, browser, updatedPid, helper;
const descriptorPath = join(profile, "local-api.json");
try {
  const { stderr } = await execute("/usr/bin/codesign", ["-dv", "--verbose=4", image]);
  assert.match(stderr, /^Authority=Developer ID Application:/m);
  assert.equal(stderr.match(/^TeamIdentifier=(.+)$/m)?.[1], signature.team);
  const volume = join(run, "image");
  mkdirSync(volume);
  await execute("/usr/bin/hdiutil", ["attach", "-nobrowse", "-readonly", "-mountpoint", volume, image]);
  try {
    assert.deepEqual(await verifyApp(join(volume, "Rivnote.app")), signature, "The DMG contains a different application.");
  } finally {
    await execute("/usr/bin/hdiutil", ["detach", volume]);
  }
  const previousZip = join(run, previous.file);
  await execute("curl", ["--fail", "--location", "--silent", "--show-error", "--retry", "2", "--connect-timeout", "30",
    "--output", previousZip, `https://github.com/nassimna/dock/releases/download/v${previous.version}/${previous.file}`],
    { timeout: 15 * 60_000 });
  assert.equal(createHash("sha256").update(readFileSync(previousZip)).digest("hex"), previous.sha256);
  await execute("/usr/bin/ditto", ["-x", "-k", previousZip, join(run, "installed")]);
  const executablePath = join(installed, "Contents/MacOS/dock");
  await execute("/usr/bin/lipo", [executablePath, "-verify_arch", arch === "arm64" ? "arm64" : "x86_64"]);
  app = await _electron.launch({ executablePath, args: ["--mute-audio"], env, chromiumSandbox: true });
  const main = await app.firstWindow();
  await expect(main.getByRole("heading", { name: "Today", exact: true })).toBeVisible();
  await main.getByRole("button", { name: "New task", exact: true }).click();
  const task = main.getByRole("complementary", { name: "New task", exact: true });
  const body = "Preserve this task through the installer and database rename.";
  await task.getByRole("textbox", { name: "Title", exact: true }).fill("Mac release upgrade proof");
  await task.getByRole("textbox", { name: "Notes", exact: true }).fill(body);
  await task.getByRole("button", { name: "Save task", exact: true }).click();
  await expect(main.getByText("Mac release upgrade proof", { exact: true }).first()).toBeVisible();
  const before = await main.evaluate(() => (window.rivnote ?? window.dock).dispatch({ type: "snapshot" }));
  assert.equal(before.system.version, previous.version);
  assert.notEqual(before.system.version, version);
  const saved = before.items.find(item => item.title === "Mac release upgrade proof");
  assert(saved);
  assert.equal(saved.body, body);
  assert.equal(before.sync.pending, 1);
  const oldDescriptor = JSON.parse(readFileSync(descriptorPath, "utf8"));
  const sha512 = createHash("sha512").update(readFileSync(archive)).digest("base64");
  const staged = await stageMacUpdate(installed, archive, version, sha512);
  assert.deepEqual(await verifyApp(staged.replacement), signature, "The update ZIP contains a different application.");
  const server = createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  helper = spawn("/bin/sh", ["-c", MAC_INSTALL_SCRIPT, "rivnote-update", staged.stage, installed,
    staged.replacement, String(app.process().pid), profile, "--mute-audio", `--remote-debugging-port=${port}`],
    { detached: true, stdio: ["ignore", "pipe", "ignore"], env });
  await new Promise((resolve, reject) => {
    helper.once("error", reject);
    helper.once("exit", () => reject(new Error("Installer exited before handoff")));
    helper.stdout.once("data", resolve);
  });
  helper.stdout.destroy();
  writeFileSync(join(staged.stage, "commit"), "", { mode: 0o600 });
  await app.close();
  app = undefined;
  let snapshot;
  await expect.poll(async () => {
    try {
      const descriptor = JSON.parse(readFileSync(descriptorPath, "utf8"));
      if (descriptor.token === oldDescriptor.token) return "old process";
      const response = await fetch(`http://127.0.0.1:${descriptor.port}/commands`, {
        method: "POST", headers: { Authorization: `Bearer ${descriptor.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ type: "snapshot" }),
        signal: AbortSignal.timeout(3000),
      });
      snapshot = await response.json();
      return snapshot.system?.version;
    } catch { return "starting"; }
  }, { timeout: 60000 }).toBe(version);
  const descriptor = JSON.parse(readFileSync(descriptorPath, "utf8"));
  const listener = await execute("/usr/sbin/lsof", ["-nP", `-iTCP:${descriptor.port}`, "-sTCP:LISTEN", "-t"]);
  const pid = Number(listener.stdout.trim());
  assert(Number.isSafeInteger(pid) && pid > 1);
  const files = await execute("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "txt", "-Fn"]);
  assert(files.stdout.split("\n").includes("n" + join(installed, "Contents/MacOS/Rivnote")));
  updatedPid = pid;
  assert.equal(snapshot.system.name, "Rivnote");
  assert.equal(snapshot.items.find(item => item.id === saved.id)?.body, saved.body);
  assert.equal(snapshot.sync.pending, before.sync.pending);
  assert.equal(snapshot.system.dataPath, join(profile, "rivnote.sqlite"));
  assert.equal(existsSync(join(profile, "dock.sqlite")), false);
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  // The local API starts before the main renderer is ready.
  let page;
  await expect.poll(() => {
    page = browser.contexts().flatMap(context => context.pages())
      .find(candidate => new URL(candidate.url()).searchParams.get("window") === "main");
    return Boolean(page);
  }, { timeout: 60_000 }).toBe(true);
  await page.getByRole("button", { name: "All tasks", exact: true }).click({ timeout: 60_000 });
  await expect(page.getByText(saved.title, { exact: true })).toBeVisible();
  await page.screenshot({ path: join(root, "updated-mac.png") });
  writeFileSync(join(root, "result.json"), JSON.stringify({ arch, fromVersion: before.system.version, toVersion: version,
    checksum: sha512, ...signature, bundleId: "dev.dock.desktop", signature: "Developer ID Application", notarized: true, installerReplacedAndRelaunched: true,
    taskAndPendingQueuePreserved: true, database: "rivnote.sqlite", helperPid: helper.pid }, null, 2));
  console.log(`PASS ${arch}: packaged Mac installer replacement/relaunch, task persistence, database path and signature verified`);
} finally {
  helper?.kill("SIGTERM");
  if (app) await app.close();
  if (browser) await browser.close();
  if (!updatedPid && existsSync(descriptorPath)) {
    const descriptor = JSON.parse(readFileSync(descriptorPath, "utf8"));
    const listener = await execute("/usr/sbin/lsof", ["-nP", `-iTCP:${descriptor.port}`, "-sTCP:LISTEN", "-t"]).catch(() => null);
    if (listener) {
      const pid = Number(listener.stdout.trim());
      assert(Number.isSafeInteger(pid) && pid > 1);
      const files = await execute("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "txt", "-Fn"]);
      assert(files.stdout.split("\n").includes("n" + join(installed, "Contents/MacOS/Rivnote")));
      updatedPid = pid;
    }
  }
  if (updatedPid) {
    try { process.kill(updatedPid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    await expect.poll(() => {
      try { process.kill(updatedPid, 0); return false; }
      catch (error) { if (error.code === "ESRCH") return true; throw error; }
    }, { timeout: 10000 }).toBe(true);
  }
  rmSync(run, { recursive: true, force: true });
}
