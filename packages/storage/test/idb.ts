// 测试共用的 IndexedDB 替身，以及在指定对象仓库上注入写入故障。
import 'fake-indexeddb/auto'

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
