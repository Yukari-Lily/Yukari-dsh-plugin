/**
 * The sidebar icon is a binary asset served byte for byte.
 *
 * A text-mode line-ending pass over the repository turns one 0x0d inside the
 * PNG into nothing, and the browser then cannot decode the image: the sidebar
 * silently falls back to a letter, and a cached response keeps it that way.
 * These assertions fail on any transformation that is not PNG-safe.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { inflateSync } from 'node:zlib'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const icon = readFileSync(new URL('../icon.png', import.meta.url))

/** Walk the chunk list and collect the IDAT payloads. */
function chunks(buffer) {
  const out = []
  let offset = 8
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset)
    const type = buffer.toString('latin1', offset + 4, offset + 8)
    out.push({ type, data: buffer.subarray(offset + 8, offset + 8 + length) })
    offset += 12 + length
    if (type === 'IEND') break
  }
  return { chunks: out, trailing: buffer.length - offset }
}

test('icon.png starts with the exact PNG signature', () => {
  assert.deepEqual(icon.subarray(0, 8), PNG_SIGNATURE)
})

test('icon.png is a decodable image, not text that looks like one', () => {
  const { chunks: list, trailing } = chunks(icon)
  assert.equal(list[0].type, 'IHDR', 'the first chunk is the header')
  assert.equal(list.at(-1).type, 'IEND', 'the file ends with IEND')
  assert.equal(trailing, 0, 'nothing follows IEND')
  const width = list[0].data.readUInt32BE(0)
  const height = list[0].data.readUInt32BE(4)
  const [depth, color] = [list[0].data[8], list[0].data[9]]
  assert.ok(width > 0 && height > 0, `${width}x${height}`)
  const pixels = inflateSync(Buffer.concat(list.filter((chunk) => chunk.type === 'IDAT').map((chunk) => chunk.data)))
  const stride = width * (color === 6 ? 4 : color === 2 ? 3 : 1) + 1
  assert.equal(pixels.length, height * stride, `${depth}-bit colour type ${color} decodes to whole rows`)
})
