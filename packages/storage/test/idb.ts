// 测试共用的 IndexedDB 替身，以及在指定对象仓库上注入写入故障。安装版的同名替换见 apps/client/test/native.ts。
import 'fake-indexeddb/auto'

export const native = false
/** 设备访问服务器的地址。网页的断网等故障直接加在 fetch 上，不需要代理。 */
export const relay = async (url: string): Promise<string> => url

/** 让下一次写入 store 失败，如同空间不足。返回恢复函数。 */
export function failWrites(store: string): () => void {
  const saved = { add: IDBObjectStore.prototype.add, put: IDBObjectStore.prototype.put }
  for (const k of ['add', 'put'] as const) {
    IDBObjectStore.prototype[k] = function (this: IDBObjectStore, ...args: [unknown, IDBValidKey?]) {
      if (this.name === store) throw new DOMException('空间不足', 'QuotaExceededError')
      return saved[k].apply(this, args)
    }
  }
  return () => Object.assign(IDBObjectStore.prototype, saved)
}
