import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const desktop = join(root, "apps/desktop");
const version = JSON.parse(readFileSync(join(desktop, "package.json"), "utf8")).version;
assert.equal(process.platform, "darwin", "Build the Mac release on macOS.");
assert.ok(["arm64", "x64"].includes(process.arch));
assert.equal(version, JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version, "Desktop and workspace versions must match.");
if (process.env.GITHUB_REF_TYPE === "tag")
  assert.equal(process.env.GITHUB_REF_NAME, "v" + version, "The release tag must match the app version.");

const { CSC_LINK, CSC_KEYCHAIN, APPLE_KEYCHAIN_PROFILE, APPLE_KEYCHAIN, APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER } = process.env;
if (!CSC_LINK && !execFileSync("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning", ...(CSC_KEYCHAIN ? [CSC_KEYCHAIN] : [])], { encoding: "utf8" }).includes("Developer ID Application:"))
  throw new Error("A Developer ID Application signing identity is required for public releases.");
const apiKey = APPLE_API_KEY && APPLE_API_KEY_ID && APPLE_API_ISSUER;
const credentials = apiKey
  ? ["--key", APPLE_API_KEY, "--key-id", APPLE_API_KEY_ID, "--issuer", APPLE_API_ISSUER]
  : APPLE_KEYCHAIN_PROFILE ? ["--keychain-profile", APPLE_KEYCHAIN_PROFILE, ...(APPLE_KEYCHAIN ? ["--keychain", APPLE_KEYCHAIN] : [])] : null;
if (!credentials) throw new Error("Configure an Apple notarization keychain profile or App Store Connect API key before packaging.");

// Keep electron-builder and the subsequent DMG submission on the same notarization account.
const env = { ...process.env };
delete env.APPLE_ID;
delete env.APPLE_APP_SPECIFIC_PASSWORD;
if (!apiKey) {
  delete env.APPLE_API_KEY;
  delete env.APPLE_API_KEY_ID;
  delete env.APPLE_API_ISSUER;
}
const run = (exe, args) => execFileSync(exe, args, { cwd: desktop, stdio: "inherit", env });
run("pnpm", ["build"]);
run("pnpm", ["exec", "electron-builder", "--mac", "dmg", "zip", "--" + process.arch, "--publish", "never",
  "--config.forceCodeSigning=true", "--config.mac.notarize=true", "--config.dmg.sign=true", "--config.dmg.writeUpdateInfo=false"]);

// The updater uses the ZIP. Stapling the separate disk image changes its checksum.
const image = join(desktop, "release", "Rivnote-" + version + "-" + process.arch + "-mac.dmg");
run("xcrun", ["notarytool", "submit", image, ...credentials, "--wait"]);
run("xcrun", ["stapler", "staple", image]);
run("xcrun", ["stapler", "validate", image]);
run("/usr/bin/codesign", ["--verify", "--strict", image]);
run("/usr/sbin/spctl", ["--assess", "--type", "open", "--context", "context:primary-signature", image]);
