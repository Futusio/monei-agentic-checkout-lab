// One self-contained file per Lambda: dist/<fn>/index.js. tsc only type-checks, esbuild builds.
import { rmSync } from 'node:fs'
import { build } from 'esbuild'

const functions = ['intent', 'approval', 'webhook', 'consumer', 'chat', 'gateway']

rmSync('dist', { recursive: true, force: true }) // a stale file would be zipped and shipped

await build({
  entryPoints: functions.map((fn) => ({ in: `src/handlers/${fn}.ts`, out: `${fn}/index` })),
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  target: 'node22',
  // CommonJS: the zip holds a bare index.js with no package.json, and Lambda loads that as CommonJS.
  format: 'cjs',
  minify: false, // readable stack traces matter more than bytes here
})
