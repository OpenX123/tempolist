"""Run against a clean or previously tested local lab. Uses its own fresh UUIDs."""
import asyncio
import json
from uuid import uuid4

import httpx


async def watch(events):
    async for line in events.aiter_lines():
        if line.startswith("data: "):
            yield json.loads(line[6:])["cursor"]


async def main():
    async with httpx.AsyncClient(base_url="http://127.0.0.1:8765", trust_env=False, timeout=8) as client:
        def patch(tid, version, **changes):
            return dict(task_id=tid, operation_id=str(uuid4()), base_version=version, changes=changes)

        async def write(op):
            return await client.post("/api/operations", json=op)

        async def delta(cursor):
            return (await client.get("/api/changes", params={"after": cursor})).raise_for_status().json()

        tid = str(uuid4())
        create = patch(tid, 0, title="同步测试 · 复盘")
        async with client.stream("GET", "/api/events", timeout=6) as stream:
            stream.raise_for_status()
            events = watch(stream)
            start = await anext(events)
            assert (await delta(start))["items"] == []
            one, two = await asyncio.gather(write(create), write(create))
            assert one.status_code == two.status_code == 200, (one.text, two.text)
            assert one.json() == two.json()
            first = one.json()["cursor"]
            assert first == start + 1 and await anext(events) == first
            print("PASS reconnect cursor, SSE delivery, concurrent duplicate create")
            reused = await write({**create, "changes": {"title": "内容不同"}})
            assert reused.status_code == 409
            proposals = [patch(tid, 1, title=title) for title in ("窗口甲", "窗口乙")]
            edits = await asyncio.gather(*(write(op) for op in proposals))
            assert sorted(e.status_code for e in edits) == [200, 409], [e.text for e in edits]
            after = await anext(events)
            assert after == first + 1
            assert (await delta(first))["items"][0]["version"] == 2
            print("PASS idempotency-key mismatch, optimistic conflict, rollback sequence")
        op = patch(tid, 2, done=True)
        done = (await write(op)).raise_for_status().json()
        assert done["task"]["done"] is True
        assert (await write(op)).json() == done
        assert (await delta(after))["items"] == [done["task"]]
        async with client.stream("GET", "/api/events", timeout=6) as stream:
            assert await anext(watch(stream)) == done["cursor"]
        assert (await client.get("/api/changes?after=9007199254740991")).status_code == 409
        assert (await write(patch(tid, 3, title="     "))).status_code == 422
        print("PASS completion, missed-event catch-up, invalid cursor, validation")
        batch = [patch(str(uuid4()), 0, title=f"并发任务 {i}") for i in range(16)]
        results = await asyncio.gather(*(write(x) for x in batch))
        assert all(x.status_code == 200 for x in results), [r.text for r in results if r.status_code != 200]
        last = (await delta(done["cursor"]))
        assert len(last["items"]) == 16 and last["cursor"] == done["cursor"] + 16
        assert {x.json()["cursor"] for x in results} == set(range(done["cursor"] + 1, last["cursor"] + 1))
        snap = (await client.get("/api/tasks")).raise_for_status().json()
        assert done["task"] in snap["items"]
        print("PASS 16 concurrent independent writes, contiguous cursors, snapshot parity")


if __name__ == "__main__":
    asyncio.run(main())
