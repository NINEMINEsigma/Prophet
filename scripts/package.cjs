const { spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { parseArgs } = require("node:util");

const root = join(__dirname, "..");
const output = join(root, "output");
const integer = /^(?:0|[1-9]\d*)$/;
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/;

function validModifier(value) {
  return value.split(".").every(part => /^[0-9A-Za-z-]+$/.test(part) && !/^0\d+$/.test(part));
}

function nextVersion(current, options) {
  const parts = versionPattern.exec(current);
  if (!parts) throw new Error(`Expected a version like 0.1.10 or 0.1.10-beta.1, got ${current}.`);
  const major = options.major ?? parts[1];
  const minor = options.minor ?? parts[2];
  if (!integer.test(major) || !integer.test(minor)) throw new Error("Major and minor versions must be non-negative integers.");
  if (options.stable && options.modifier !== undefined) throw new Error("Choose either --stable or --modifier.");
  const modifier = options.stable ? undefined : options.modifier ?? parts[4];
  if (modifier !== undefined && !validModifier(modifier)) throw new Error("Use a modifier like beta.1 or rc.2.");
  const patch = options.patch ?? (major !== parts[1] || minor !== parts[2] ? "0" : String(BigInt(parts[3]) + 1n));
  if (!integer.test(patch)) throw new Error("Patch version must be a non-negative integer.");
  return `${major}.${minor}.${patch}${modifier ? `-${modifier}` : ""}`;
}

function versionUpdate(path, previous, next, count) {
  const before = readFileSync(path, "utf8");
  let changed = 0;
  const after = before.replace(/^([ \t]*"version"[ \t]*:[ \t]*)"([^"\r\n]+)"/gm, (field, prefix, value) => {
    if (changed === count) return field;
    if (value !== previous) throw new Error(`Version does not match ${previous} in ${path}.`);
    changed++;
    return `${prefix}"${next}"`;
  });
  if (changed !== count) throw new Error(`Could not update the version in ${path}.`);
  return { path, before, after };
}

function packageExtension(options) {
  const vsce = require.resolve("@vscode/vsce/vsce");
  mkdirSync(output, { recursive: true });
  const lockPath = join(output, ".package.lock");
  const lock = openSync(lockPath, "wx");
  const temporary = join(output, `.prophet-${randomUUID()}.vsix`);
  const written = [];
  try {
    const manifestPath = join(root, "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const next = nextVersion(manifest.version, options);
    const destination = join(output, `prophet-${next}.vsix`);
    if (existsSync(destination)) throw new Error(`This version already has an installer: ${destination}`);
    const files = [
      versionUpdate(manifestPath, manifest.version, next, 1),
      versionUpdate(join(root, "package-lock.json"), manifest.version, next, 2),
    ];
    for (const file of files) {
      writeFileSync(file.path, file.after);
      written.push(file);
    }
    console.log(`Packaging Prophet ${manifest.version} → ${next}`);
    const result = spawnSync(process.execPath, [vsce, "package", "--allow-missing-repository", "--out", temporary], {
      cwd: root, stdio: "inherit",
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`VSCE packaging failed (${result.signal ?? `exit code ${result.status}`}).`);
    renameSync(temporary, destination);
    console.log(`Prophet ${next} packaged: ${destination}`);
  } catch (error) {
    for (const file of written) {
      if (readFileSync(file.path, "utf8") === file.after) writeFileSync(file.path, file.before);
      else console.error(`Kept concurrent edits to ${file.path}. Check its version before retrying.`);
    }
    throw error;
  } finally {
    try {
      rmSync(temporary, { force: true });
    } finally {
      closeSync(lock);
      rmSync(lockPath);
    }
  }
}

try {
  const { values } = parseArgs({ options: {
    major: { type: "string" }, minor: { type: "string" }, patch: { type: "string" }, modifier: { type: "string" }, stable: { type: "boolean" },
  } });
  packageExtension(values);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
