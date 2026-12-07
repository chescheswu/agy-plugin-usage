import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = join(__dirname, '..');
const distDir = join(rootDir, 'dist');

const result = await esbuild.build({
  entryPoints: [join(__dirname, 'app.ts')],
  bundle: true,
  write: false,
  format: 'iife',
  target: 'es2022',
  minify: true,
});

const js = result.outputFiles[0].text;
const css = readFileSync(join(__dirname, 'app.css'), 'utf-8');

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
<title>Usage</title>
<style>
${css}
</style>
</head>
<body>
<div id="app"></div>
<script>
${js}
</script>
</body>
</html>
`;

mkdirSync(distDir, { recursive: true });
const outPath = join(distDir, 'app.html');
writeFileSync(outPath, html, 'utf-8');
console.log(`Built ${outPath} (${Buffer.byteLength(html, 'utf-8')} bytes)`);
