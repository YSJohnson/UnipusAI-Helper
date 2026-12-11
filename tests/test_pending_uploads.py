"""待上传清单持久化的离线单元测试。"""

from __future__ import annotations

import json
import tempfile
import time
import unittest
from pathlib import Path

from unipus_helper import pending_uploads as pu


def make_tab(name="Live interview", occurrence=0, status="doing",
             unit_id="unit-1", section="Unit 1 / Speaking", resource="12345"):
    return {
        "_directory_url": f"https://ucloud.unipus.cn/app/cmgt/resource-detail/{resource}",
        "_unit_id": unit_id,
        "_section_title": section,
        "section": section,
        "l1_title": name,
        "_name_occurrence": occurrence,
        "unit_label": "Unit 1",
        "status": status,
    }


class PendingUploadStoreTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.path = Path(self._tmp.name) / "pending_uploads.json"
        self.store = pu.PendingUploadStore(self.path)

    def test_mark_and_lookup_records_first_and_last_seen(self):
        entry = self.store.mark(make_tab(), ["1 个跟读/录音题目组已按配置跳过"], now=1_800_000_000)
        self.assertIsNotNone(entry)
        self.assertEqual(entry["first_seen"], 1_800_000_000)
        self.assertEqual(entry["last_seen"], 1_800_000_000)
        self.assertTrue(entry["first_seen_text"])
        self.assertTrue(entry["last_seen_text"])

        key = pu.pending_key(make_tab())
        self.assertIn("12345", key)
        self.assertIn("live interview", key)
        hit = self.store.get(key)
        self.assertIsNotNone(hit)
        self.assertEqual(hit["notes"], ["1 个跟读/录音题目组已按配置跳过"])
        self.assertIn("跟读", hit["reason"])

        raw = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertEqual(raw["version"], pu.VERSION)
        self.assertIn(key, raw["entries"])

    def test_mark_without_resource_is_not_persisted(self):
        tab = make_tab()
        tab.pop("_directory_url")
        self.assertIsNone(self.store.mark(tab))
        self.assertEqual(self.store.entries(), {})

    def test_ttl_expiry_prunes_entry(self):
        store = pu.PendingUploadStore(self.path, ttl_seconds=10)
        store.mark(make_tab(), ["需要上传"], now=1000)
        self.assertEqual(store.prune(now=1011), 1)
        self.assertEqual(store.entries(), {})

    def test_platform_done_removes_cached_entry(self):
        tab = make_tab(status="doing")
        self.store.mark(tab, ["需要上传"], now=1000)
        done_tab = dict(tab, status="done")
        result = pu.merge_pending_uploads([done_tab], store=self.store, now=1001)
        self.assertEqual(result["removed"], 1)
        self.assertEqual(done_tab["status"], "done")
        self.assertEqual(self.store.entries(), {})

    def test_merge_only_scanned_tasks_and_distinguishes_same_name(self):
        first = make_tab(occurrence=0, status="doing")
        second = make_tab(occurrence=1, status="todo")
        other = make_tab(name="Other task", unit_id="unit-2", status="todo")
        self.assertNotEqual(pu.pending_key(first), pu.pending_key(second))
        base = int(time.time())
        self.store.mark(first, ["上传录音"], now=base)
        self.store.mark(second, ["上传附件"], now=base + 1)
        self.store.mark(other, ["上传附件"], now=base + 2)

        # 本次只扫描到 first 和另一个没有缓存的普通任务；second/other 不应凭空出现。
        scanned_plain = make_tab(name="No cache", unit_id="unit-9", status="doing")
        result = pu.merge_pending_uploads([first, scanned_plain], store=self.store, now=base + 3)
        self.assertEqual(result["hit"], 1)
        self.assertEqual(first["status"], "needs_upload")
        self.assertEqual(first["upload_notes"], ["上传录音"])
        self.assertEqual(first["_platform_status"], "doing")
        self.assertTrue(first["upload_last_seen_text"])
        self.assertEqual(scanned_plain["status"], "doing")
        self.assertNotIn("upload_cached", scanned_plain)

        keys = self.store.entries()
        self.assertIn(pu.pending_key(second), keys)
        self.assertIn(pu.pending_key(other), keys)

    def test_clear_removes_all_entries(self):
        self.store.mark(make_tab(), ["a"], now=1000)
        self.store.mark(make_tab(name="Second"), ["b"], now=1001)
        self.assertTrue(self.store.clear())
        self.assertEqual(self.store.entries(), {})


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
