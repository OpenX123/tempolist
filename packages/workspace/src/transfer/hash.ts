// crypto.subtle 只在 https 和 localhost 可用，局域网 http 自部署时没有，因此自带一份同步实现。
const primes: number[] = []
for (let n = 2; primes.length < 64; n++) if (primes.every((p) => n % p)) primes.push(n)
const frac = (x: number) => ((x - Math.floor(x)) * 2 ** 32) | 0
const K = primes.map((p) => frac(Math.cbrt(p)))
const H = primes.slice(0, 8).map((p) => frac(Math.sqrt(p)))

export function sha256Bytes(input: string | Uint8Array): Uint8Array {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input
  const padded = new Uint8Array(((bytes.length + 72) >> 6) << 6)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(padded.length - 8, Math.floor(bytes.length / 2 ** 29))
  view.setUint32(padded.length - 4, bytes.length << 3)
  const h = Int32Array.from(H)
  const w = new Int32Array(64)
  const rot = (x: number, n: number) => (x >>> n) | (x << (32 - n))
  for (let at = 0; at < padded.length; at += 64) {
    for (let i = 0; i < 64; i++) {
      if (i < 16) { w[i] = view.getInt32(at + i * 4); continue }
      const [a, b] = [w[i - 15], w[i - 2]]
      w[i] = w[i - 16] + w[i - 7] + (rot(a, 7) ^ rot(a, 18) ^ (a >>> 3)) + (rot(b, 17) ^ rot(b, 19) ^ (b >>> 10))
    }
    let [a, b, c, d, e, f, g, x] = h
    for (let i = 0; i < 64; i++) {
      const t = (x + (rot(e, 6) ^ rot(e, 11) ^ rot(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0
      const u = ((rot(a, 2) ^ rot(a, 13) ^ rot(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0
      x = g; g = f; f = e; e = (d + t) | 0; d = c; c = b; b = a; a = (t + u) | 0
    }
    ;[a, b, c, d, e, f, g, x].forEach((v, i) => { h[i] += v })
  }
  const out = new DataView(new ArrayBuffer(32))
  h.forEach((v, i) => out.setInt32(i * 4, v))
  return new Uint8Array(out.buffer)
}
export const sha256 = (input: string | Uint8Array): string => [...sha256Bytes(input)].map((b) => b.toString(16).padStart(2, '0')).join('')

/** 与服务端 core.util.canonical 逐字节一致，两端摘要才能互相核对。 */
export const canonical = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(canonical)}]`
    : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)}}`
      : JSON.stringify(v)
