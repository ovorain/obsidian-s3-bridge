import { mkdir, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { build } from 'esbuild';

const results = await build({
  entryPoints: ['src/main.ts'],
  outfile: 'main.js',
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2018',
  external: ['obsidian'],
  metafile: true,
  write: false,
  logLevel: 'info',
});

const output = results.metafile.outputs['main.js'];
const external = [...new Set(output.imports.filter((entry) => entry.external).map((entry) => entry.path))];
const forbidden = (path) => isBuiltin(path) || path === 'electron' || path.startsWith('electron/') || path.startsWith('node:');
const inputs = Object.values(results.metafile.inputs);
if (external.length !== 1 || external[0] !== 'obsidian' || inputs.some((input) => input.imports.some(({ path }) => forbidden(path)))) {
  throw new Error(`Unexpected browser bundle dependencies: ${external.join(', ')}`);
}
const script = results.outputFiles[0].text;
const requirePaths = [...script.matchAll(/\brequire\(["']([^"']+)["']\)/g)].map((match) => match[1]);
if (requirePaths.some((path) => path !== 'obsidian')) throw new Error('Runtime bundle includes an unexpected require() dependency');
await mkdir('dist', { recursive: true });
await writeFile('main.js', results.outputFiles[0].contents);
await writeFile('dist/esbuild-meta.json', `${JSON.stringify(results.metafile, null, 2)}\n`);
console.log(`main.js ${results.outputFiles[0].contents.length} bytes, external dependency: obsidian`);
