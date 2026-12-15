// 把插件文件打包成 Git Data API 用的 {path, base64} 数组，写到 pack.json。
import { readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'

const ROOT = import.meta.dirname
const FILES = [
  'LICENSE',
  'README.md',
  'cordis.patch.yml',
  'docs/DETAIL.en.md',
  'docs/DETAIL.md',
  'docs/preview.svg',
  'icon.svg',
  'index.js',
  'lib/client.js',
  'lib/tools.js',
  'lib/turns.js',
  'locale/en.json',
  'locale/zh.json',
  'package.json',
  'test/smoke.mjs',
]

const entries = FILES.map((rel) => ({
  path: rel.replace(/\\/g, '/'),
  content: readFileSync(join(ROOT, rel)).toString('base64'),
}))
writeFileSync(join(ROOT, '..', '..', '.tmp-gh-pack.json'), JSON.stringify({ files: entries }))
console.log(`packed ${entries.length} files`)
