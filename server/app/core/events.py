"""进程内变更通知。只唤醒等待者，不携带数据，漏通知由增量拉取补齐。"""
import asyncio
from collections import defaultdict


class Hub:
    def __init__(self):
        self._waiters: dict[str, set[asyncio.Event]] = defaultdict(set)

    def subscribe(self, workspace_id: str) -> asyncio.Event:
        signal = asyncio.Event()
        self._waiters[workspace_id].add(signal)
        return signal

    def unsubscribe(self, workspace_id: str, signal: asyncio.Event):
        self._waiters[workspace_id].discard(signal)
        if not self._waiters[workspace_id]:
            del self._waiters[workspace_id]

    def wake(self, workspace_id: str):
        for signal in self._waiters.get(workspace_id, ()):
            signal.set()

    def wake_all(self):
        for signals in self._waiters.values():
            for signal in signals:
                signal.set()
