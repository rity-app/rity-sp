#!/usr/bin/env node
/**
 * Package the Rity plugin into a distributable .zip.
 *
 * Zero runtime dependencies — uses only Node.js built-ins, so it works
 * immediately after `git clone` with no `npm install` and no system `zip`
 * binary or Python required.
 *
 * Usage:
 *   just zip
 *   pnpm run package
 *   pnpm run package -- --output build/plugin.zip --level 9 --verbose
 *   node scripts/package.js --list
 *
 * Run `pnpm run package -- --help` for the full option list.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { deflateRawSync } from "node:zlib";

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Files bundled into the plugin package, in packaging order. */
export const DEFAULT_FILES = [
  "manifest.json",
  "index.html",
  "plugin.js",
  "icon.svg",
  "README.md",
  "LICENSE",
  "THIRD_PARTY_LICENSES.txt",
];

const DEFAULT_OUTPUT = "rity-sp.zip";

// ---------------------------------------------------------------------------
// Minimal ZIP writer (deflate or store, UTF-8 names, CRC-32, DOS timestamps)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date) {
  const year = Math.max(1980, date.getFullYear());
  return {
    time:
      ((date.getHours() & 0x1f) << 11) |
      ((date.getMinutes() & 0x3f) << 5) |
      ((date.getSeconds() / 2) & 0x1f),
    date:
      (((year - 1980) & 0x7f) << 9) |
      (((date.getMonth() + 1) & 0x0f) << 5) |
      (date.getDate() & 0x1f),
  };
}

/**
 * Build a ZIP archive buffer.
 * @param {{name: string, data: Buffer, mtime: Date}[]} entries
 * @param {{level?: number, store?: boolean}} [options]
 * @returns {Buffer}
 */
export function createZip(entries, { level = 6, store = false } = {}) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const data = entry.data;
    const crc = crc32(data);
    const { time, date } = dosDateTime(entry.mtime);

    const method = store ? 0 : 8;
    const payload = store ? data : deflateRawSync(data, { level });

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header signature
    local.writeUInt16LE(20, 4); // version needed to extract
    local.writeUInt16LE(0x0800, 6); // general purpose flag: UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra field length

    localParts.push(local, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // central directory signature
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed to extract
    central.writeUInt16LE(0x0800, 8); // general purpose flag: UTF-8 names
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra field length
    central.writeUInt16LE(0, 32); // file comment length
    central.writeUInt16LE(0, 34); // disk number start
    central.writeUInt16LE(0, 36); // internal attributes
    central.writeUInt32LE(0, 38); // external attributes
    central.writeUInt32LE(offset, 42); // relative offset of local header

    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // end of central directory signature
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // disk with central directory
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const HELP = `Package the Rity plugin into a distributable .zip.

Usage:
  just zip
  pnpm run package [-- options]
  node scripts/package.js [options] [extra-file...]

Options:
  -o, --output <file>   Output archive path (default: ${DEFAULT_OUTPUT})
  -l, --level <0-9>     Deflate compression level (default: 6)
  -s, --store           Store files without compression
      --list            List the files that would be packaged, then exit
      --dry-run         Validate inputs without writing an archive
  -v, --verbose         Print per-file details
  -h, --help            Show this help

Examples:
  just zip
  pnpm run package
  pnpm run package -- --output dist/plugin.zip --level 9
  pnpm run package -- --list
  node scripts/package.js --verbose extra/notes.txt`;

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

function parseOptions(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      output: { type: "string", short: "o", default: DEFAULT_OUTPUT },
      level: { type: "string", short: "l", default: "6" },
      store: { type: "boolean", short: "s", default: false },
      list: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      verbose: { type: "boolean", short: "v", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  return { values, positionals };
}

async function main() {
  let options;
  try {
    options = parseOptions(process.argv.slice(2));
  } catch (error) {
    console.error(`error: ${error.message}`);
    console.error('Run "pnpm run package -- --help" for usage.');
    process.exit(2);
  }

  const { values, positionals } = options;

  if (values.help) {
    console.log(HELP);
    return;
  }

  const level = Number.parseInt(values.level, 10);
  if (Number.isNaN(level) || level < 0 || level > 9) {
    console.error(
      `error: --level must be an integer between 0 and 9 (got "${values.level}")`,
    );
    process.exit(2);
  }

  // Resolve the file list: defaults plus any extra positional files.
  const files = [...new Set([...DEFAULT_FILES, ...positionals])];

  // Validate every input before doing any work.
  const missing = [];
  const entries = [];
  for (const file of files) {
    const filePath = join(ROOT_DIR, file);
    try {
      const stat = statSync(filePath);
      if (!stat.isFile()) {
        missing.push(`${file} (not a file)`);
        continue;
      }
      entries.push({
        name: file,
        data: readFileSync(filePath),
        mtime: stat.mtime,
        size: stat.size,
      });
    } catch {
      missing.push(file);
    }
  }

  if (missing.length > 0) {
    console.error("error: missing required file(s):");
    for (const file of missing) console.error(`  - ${file}`);
    process.exit(1);
  }

  const totalSize = entries.reduce((sum, entry) => sum + entry.size, 0);

  if (values.list || values.verbose) {
    for (const entry of entries) {
      console.log(`  ${entry.name} (${formatBytes(entry.size)})`);
    }
  }

  if (values.list) {
    console.log(
      `${entries.length} file(s), ${formatBytes(totalSize)} uncompressed`,
    );
    return;
  }

  if (values["dry-run"]) {
    console.log(`dry run: ${entries.length} file(s) valid, nothing written`);
    return;
  }

  const outputPath = resolve(ROOT_DIR, values.output);
  mkdirSync(dirname(outputPath), { recursive: true });

  const zipBuffer = createZip(entries, { level, store: values.store });
  writeFileSync(outputPath, zipBuffer);

  const sha256 = createHash("sha256").update(zipBuffer).digest("hex");
  const mode = values.store ? "stored" : `deflate level ${level}`;
  console.log(
    `wrote ${values.output} (${formatBytes(zipBuffer.length)}, ${entries.length} files, ${mode})`,
  );
  console.log(`sha256: ${sha256}`);
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  await main();
}
