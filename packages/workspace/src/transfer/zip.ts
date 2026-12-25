// 最小 zip 读写。写出不压缩，读入支持不压缩和 deflate，不支持加密和 zip64。
import { RuleError } from '@tempolist/domain'

const MAX_BYTES = 200_000_000 // 展开后的总量上限，防止小文件展开成占满内存的内容
const broken = (why = '文件已损坏或不是时序清单备份') => new RuleError('broken_file', why)

const TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = n & 1 ? (n >>> 1) ^ 0xedb88320 : n >>> 1
  return n
})
export function crc32(data: Uint8Array): number {
  let c = -1
  for (const b of data) c = TABLE[(c ^ b) & 255] ^ (c >>> 8)
  return ~c >>> 0
}

export function writeZip(files: Map<string, Uint8Array>): Uint8Array<ArrayBuffer> {
  const entries = [...files].map(([name, data]) => ({ name: new TextEncoder().encode(name), data, crc: crc32(data) }))
  const size = entries.reduce((n, e) => n + 76 + e.name.length * 2 + e.data.length, 22)
  const out = new Uint8Array(size)
  const view = new DataView(out.buffer)
  let at = 0
  // 本地头与目录项从「所需版本」起的 26 字节相同：版本、UTF-8 标记、不压缩、固定日期 1980-01-01。
  const common = (e: (typeof entries)[number]) => {
    view.setUint16(at, 20, true); view.setUint16(at + 2, 0x800, true); view.setUint16(at + 8, 0x21, true)
    view.setUint32(at + 10, e.crc, true); view.setUint32(at + 14, e.data.length, true); view.setUint32(at + 18, e.data.length, true)
    view.setUint16(at + 22, e.name.length, true)
    at += 26
  }
  const offsets = entries.map((e) => {
    const start = at
    view.setUint32(at, 0x04034b50, true); at += 4
    common(e)
    out.set(e.name, at); out.set(e.data, at + e.name.length)
    at += e.name.length + e.data.length
    return start
  })
  const dir = at
  entries.forEach((e, i) => {
    view.setUint32(at, 0x02014b50, true); view.setUint16(at + 4, 20, true); at += 6
    common(e)
    view.setUint32(at + 10, offsets[i], true); at += 14
    out.set(e.name, at); at += e.name.length
  })
  view.setUint32(at, 0x06054b50, true)
  view.setUint16(at + 8, entries.length, true); view.setUint16(at + 10, entries.length, true)
  view.setUint32(at + 12, at - dir, true); view.setUint32(at + 16, dir, true)
  return out
}

export async function readZip(bytes: Uint8Array): Promise<Map<string, Uint8Array>> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const files = new Map<string, Uint8Array>()
  try {
    let end = bytes.length - 22
    while (view.getUint32(end, true) !== 0x06054b50) end-- // 越界即不是 zip，由下面统一转成「已损坏」
    let at = view.getUint32(end + 16, true)
    let total = 0
    for (let left = view.getUint16(end + 10, true); left; left--) {
      if (view.getUint32(at, true) !== 0x02014b50) throw broken()
      const [flags, method] = [view.getUint16(at + 8, true), view.getUint16(at + 10, true)]
      const [crc, packed, size] = [view.getUint32(at + 16, true), view.getUint32(at + 20, true), view.getUint32(at + 24, true)]
      const [nameLength, extra, comment, local] = [view.getUint16(at + 28, true), view.getUint16(at + 30, true), view.getUint16(at + 32, true), view.getUint32(at + 42, true)]
      const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength))
      at += 46 + nameLength + extra + comment
      if ((total += size) > MAX_BYTES) throw broken('备份文件过大，无法在浏览器中恢复')
      const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true)
      const raw = bytes.subarray(start, start + packed)
      if (flags & 1 || (method !== 0 && method !== 8)) throw broken()
      const data = method ? await inflate(raw, size) : raw
      if (data.length !== size || crc32(data) !== crc) throw broken()
      files.set(name, data)
    }
  } catch (e) {
    throw e instanceof RuleError ? e : broken()
  }
  return files
}
async function inflate(raw: Uint8Array, size: number): Promise<Uint8Array> {
  const out = new Uint8Array(size)
  let at = 0
  const reader = new Blob([raw as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return out.subarray(0, at)
    if (at + value.length > size) throw broken()
    out.set(value, at)
    at += value.length
  }
}
