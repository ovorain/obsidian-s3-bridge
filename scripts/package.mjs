import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { deflateRawSync } from 'node:zlib';

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value;
});
function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// ZIP32 with deterministic metadata. Bundling uses no extra packaging dependency.
async function zip(destination, paths, folder) {
  const entries = [];
  const directory = [];
  let offset = 0;
  let directorySize = 0;
  for (const file of [...paths].sort()) {
    const name = Buffer.from(`${folder}/${file}`, 'utf8');
    const raw = await readFile(file);
    const compressed = deflateRawSync(raw, { level: 9 });
    const hash = crc32(raw);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6);
    header.writeUInt16LE(8, 8);
    header.writeUInt16LE(33, 12); // January 1, 1980 in DOS date format.
    header.writeUInt32LE(hash, 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(raw.length, 22);
    header.writeUInt16LE(name.length, 26);
    entries.push(header, name, compressed);

    const index = Buffer.alloc(46);
    index.writeUInt32LE(0x02014b50, 0);
    index.writeUInt16LE(20, 4);
    header.copy(index, 6, 4, 28);
    index.writeUInt32LE(offset, 42);
    directory.push(index, name);
    offset += header.length + name.length + compressed.length;
    directorySize += index.length + name.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(paths.length, 8);
  end.writeUInt16LE(paths.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  await writeFile(destination, Buffer.concat([...entries, ...directory, end]));
  console.log(`${destination} (${paths.length} files)`);
}

async function matchingFiles(dir, extension) {
  const paths = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) paths.push(...await matchingFiles(file, extension));
    else if (entry.isFile() && file.endsWith(extension)) paths.push(file);
  }
  return paths;
}

const manifest = JSON.parse(await readFile('manifest.json', 'utf8'));
const { id, version } = manifest;
if (id !== 's3-bridge' || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid release manifest');
const install = ['main.js', 'manifest.json', 'styles.css', 'README.md', 'LICENSE', 'THIRD-PARTY-NOTICES.txt', 'docs/ACCEPTANCE.zh-CN.md'];
const source = ['.gitignore', 'package.json', 'package-lock.json', 'tsconfig.json', 'esbuild.config.mjs', 'manifest.json', 'versions.json', 'styles.css',
  'README.md', 'LICENSE', 'THIRD-PARTY-NOTICES.txt', 'scripts/package.mjs', ...await matchingFiles('docs', '.md'),
  ...await matchingFiles('src', '.ts'), ...await matchingFiles('tests', '.ts')];
await mkdir('dist', { recursive: true });
await zip(`dist/${id}-${version}-install.zip`, install, id);
await zip(`dist/${id}-${version}-source.zip`, source, 'obsidian-s3-bridge-source');
