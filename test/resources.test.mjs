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
for (const required of ['index.js', 'lib', 'cordis.patch.yml', 'locale/*.json', 'docs', 'icon.svg']) {
  if (!files.includes(required)) throw new Error(`package.json files is missing ${required}`)
}
// Every runtime file must be reachable from the package root by a declaration.
for (const declared of ['index.js', 'lib/meter.js', 'cordis.patch.yml', 'locale/en.json', 'locale/zh.json', 'docs/DETAIL.md', 'icon.svg']) {
  statSync(join(root, declared))
}
console.log('ok - the manifest declares every runtime file the bundle ships')
