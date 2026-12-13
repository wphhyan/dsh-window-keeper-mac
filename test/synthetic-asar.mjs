/**
 * Build a minimal, valid asar archive for tests.
 *
 * Layout: [magic][pickle size][pickle payload length][JSON length][JSON][padding][data].
 * Entries are laid out in the order given, offsets relative to the data section.
 */

import fs from 'node:fs'
import { createHash } from 'node:crypto'

/**
 * Write one archive.
 * @param {string} dest - output archive path, ending in `.asar`.
 * @param {Record<string, string | Buffer | { link: string }>} files - archive path → contents.
 * @param {object} [options] - archive layout options (`slack`, `integrity`).
 * @returns {{ header: object, dataOffset: number }} layout facts.
 */
export function buildArchive(dest, files, options = {}) {
  const { slack = 512, integrity = false } = options
  const header = { files: {} }
  const payloads = []
  let offset = 0
  for (const name of Object.keys(files)) {
    const raw = files[name]
    const segments = name.split('/').filter(Boolean)
    if (segments.length === 0) throw new Error(`invalid archive path: ${name}`)
    let node = header
    for (const segment of segments.slice(0, -1)) {
      node.files[segment] ??= { files: {} }
      node = node.files[segment]
    }
    if (raw !== null && typeof raw === 'object' && !Buffer.isBuffer(raw) && typeof raw.link === 'string') {
      node.files[segments[segments.length - 1]] = { link: raw.link }
      continue
    }
    const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8')
    const entry = { size: bytes.length, offset: String(offset) }
    if (integrity) {
      const digest = createHash('sha256').update(bytes).digest('hex')
      entry.integrity = { algorithm: 'SHA256', hash: digest, blockSize: 4194304, blocks: [digest] }
    }
    node.files[segments[segments.length - 1]] = entry
    payloads.push(bytes)
    offset += bytes.length
  }

  const slackText = slack > 0 ? ' '.repeat(slack) : ''
  const json = Buffer.from(`${JSON.stringify(header)}${slackText}`, 'utf8')
  const alignedJsonLen = (json.length + 3) & ~3
  const pickleSize = alignedJsonLen + 8
  const tailPad = Buffer.alloc(alignedJsonLen - json.length)
  const prefix = Buffer.alloc(16)
  prefix.writeUInt32LE(4, 0)
  prefix.writeUInt32LE(pickleSize, 4)
  prefix.writeUInt32LE(pickleSize - 4, 8)
  prefix.writeUInt32LE(json.length, 12)
  const previous = process.noAsar
  process.noAsar = true
  try {
    fs.writeFileSync(dest, Buffer.concat([prefix, json, tailPad, ...payloads]))
  } finally {
    process.noAsar = previous
  }
  return { header, dataOffset: 8 + pickleSize }
}

/** A `lib/main.js` with the anchors the patch engine expects. */
export const PRISTINE_MAIN = `import { app, BrowserWindow } from "electron";

function createWindow(preload, show = false, primary = false) {
	const window = new BrowserWindow({
		width: 1280,
		height: 820,
		show
	});
	return window;
}

export { createWindow };
`

/** A `lib/main.js` the engine must refuse: no createWindow. */
export const UNPATCHABLE_MAIN = `import { app } from "electron";

function main() {
	return app;
}

export { main };
`
