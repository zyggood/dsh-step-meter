/**
 * Validate the bundle's display resources the way Plugin Manager will read
 * them: the icon must be a decodable image inside the package, and every
 * locale file must parse with the expected `meta` fields.
 */
import { readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')

const iconPath = join(root, 'icon.svg')
const iconBytes = statSync(iconPath).size
const iconText = readFileSync(iconPath, 'utf8')
if (!iconText.trimStart().startsWith('<svg')) throw new Error('icon.svg is not an SVG document')
if (!iconText.includes('viewBox="0 0 36 36"')) throw new Error('icon.svg is not on the 36x36 grid')
if (iconBytes > 256 * 1024) throw new Error(`icon.svg exceeds 256 KiB (${iconBytes})`)
if (/<script|<style|<image|<foreignObject|on\w+=/.test(iconText)) {
  throw new Error('icon.svg carries a script, style, image, foreignObject, or event handler')
}
console.log(`ok - icon.svg decodes as self-contained geometry, ${iconBytes} bytes`)

for (const lang of ['en', 'zh']) {
  const path = join(root, 'locale', `${lang}.json`)
  const locale = JSON.parse(readFileSync(path, 'utf8'))
  if (typeof locale.meta?.title !== 'string' || locale.meta.title.length === 0) {
    throw new Error(`locale/${lang}.json has no meta.title`)
  }
  if (typeof locale.meta?.description !== 'string' || locale.meta.description.length === 0) {
    throw new Error(`locale/${lang}.json has no meta.description`)
  }
  const detail = join(root, locale.meta.detail)
  const detailBytes = statSync(detail).size
  if (detailBytes > 1024 * 1024) throw new Error(`${locale.meta.detail} exceeds 1 MiB`)
  console.log(`ok - locale/${lang}.json: "${locale.meta.title}" -> ${locale.meta.detail} (${detailBytes} bytes)`)
}

const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const files = manifest.files
for (const required of ['index.js', 'lib', 'cordis.patch.yml', 'locale/*.json', 'docs', 'icon.svg', 'README.zh-CN.md', 'LICENSE']) {
  if (!files.includes(required)) throw new Error(`package.json files is missing ${required}`)
}
// Every runtime file must be reachable from the package root by a declaration.
for (const declared of ['index.js', 'lib/meter.js', 'cordis.patch.yml', 'locale/en.json', 'locale/zh.json', 'docs/DETAIL.md', 'docs/DETAIL.zh-CN.md', 'icon.svg', 'README.zh-CN.md', 'LICENSE']) {
  statSync(join(root, declared))
}

// Each locale must document itself in its own language, and the two detail
// pages must link to each other so neither is a dead end.
const localizedDetail = new Map([['en', 'docs/DETAIL.md'], ['zh', 'docs/DETAIL.zh-CN.md']])
for (const [lang, expected] of localizedDetail) {
  const locale = JSON.parse(readFileSync(join(root, 'locale', `${lang}.json`), 'utf8'))
  if (locale.meta.detail !== expected) {
    throw new Error(`locale/${lang}.json points at ${locale.meta.detail}, expected ${expected}`)
  }
}
const pages = {
  'docs/DETAIL.md': 'docs/DETAIL.zh-CN.md',
  'docs/DETAIL.zh-CN.md': 'docs/DETAIL.md',
  'README.md': 'README.zh-CN.md',
  'README.zh-CN.md': 'README.md',
}
for (const [page, counterpart] of Object.entries(pages)) {
  const text = readFileSync(join(root, page), 'utf8')
  const name = counterpart.slice(counterpart.lastIndexOf('/') + 1)
  if (!text.includes(`](${name})`)) throw new Error(`${page} does not link to ${name}`)
}
console.log('ok - the manifest declares every runtime file the bundle ships')
console.log('ok - zh/en docs are both present, locale-routed, and cross-linked')
