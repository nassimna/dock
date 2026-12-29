import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { parse, stringify } from "yaml";

const [source, output] = process.argv.slice(2);
assert(source && output, "Provide the two Mac build folders' parent and a new output directory.");
const { version } = JSON.parse(await readFile(new URL("../apps/desktop/package.json", import.meta.url), "utf8"));
const files = [];
const assets = [];
for (const arch of ["x64", "arm64"]) {
  const from = join(source, "mac-release-" + arch);
  const metadata = parse(await readFile(join(from, "latest-mac.yml"), "utf8"));
  assert.equal(metadata.version, version);
  const base = "Rivnote-" + version + "-" + arch + "-mac";
  const zip = base + ".zip";
  const [file] = metadata.files;
  assert.equal(metadata.files.length, 1);
  assert.equal(file.url, zip);
  const digest = createHash("sha512");
  await pipeline(createReadStream(join(from, zip)), digest);
  assert.equal(file.sha512, digest.digest("base64"), "Incorrect update checksum for " + zip);
  if (file.size !== undefined) assert.equal(file.size, (await stat(join(from, zip))).size);
  files.push(file);
  for (const name of [zip, zip + ".blockmap", base + ".dmg"]) {
    const path = join(from, name);
    assert((await stat(path)).size > 0, "Empty release artifact " + name);
    assets.push({ path, name });
  }
}

// Both architectures consume the same update manifest.
await mkdir(output);
for (const asset of assets) await copyFile(asset.path, join(output, asset.name));
await writeFile(join(output, "latest-mac.yml"), stringify({
  version, files, path: files[0].url, sha512: files[0].sha512, releaseDate: new Date().toISOString(),
}));
