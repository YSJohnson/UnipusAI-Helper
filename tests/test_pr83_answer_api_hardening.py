# -*- coding: utf-8 -*-
"""Offline unit tests for PR #83 (unipus_helper.answer_api hardening & compatibility)."""
from __future__ import annotations

import json
import tempfile
import types
import unittest
import urllib.error
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

from unipus_helper import answer_api


def _make_item(answers_list):
    return {
        "answer": json.dumps(
            {"children": [{"answers": ans} for ans in answers_list]},
            ensure_ascii=False,
        )
    }


def _encrypt_items(items, k="20261130"):
    AES = answer_api.load_aes()
    raw = json.dumps(items, ensure_ascii=False).encode("utf-8")
    pad = (-len(raw)) % 16
    key = (answer_api.KEY_PREFIX + k).encode("utf-8")
    cipher = AES.new(key, AES.MODE_ECB).encrypt(raw + b"\x00" * pad)
    return answer_api.CIPHER_PREFIX + cipher.hex()


class _FakeResp:
    def __init__(self, status_code=200, payload=None):
        self.status_code = status_code
        self._payload = payload

    def json(self):
        if isinstance(self._payload, Exception):
            raise self._payload
        return self._payload


class _FakeSession:
    def __init__(self, response=None, exc=None):
        self.calls = []
        self._response = response
        self._exc = exc

    def get(self, url, *, headers=None, timeout=30.0, allow_redirects=False):
        self.calls.append((url, dict(headers or {}), timeout, allow_redirects))
        if self._exc is not None:
            raise self._exc
        return self._response


class HostValidationTests(unittest.TestCase):
    def test_allows_default_and_custom_https_hosts(self):
        self.assertEqual(
            answer_api.validate_answer_api_host("https://ucontent.unipus.cn/"),
            "https://ucontent.unipus.cn",
        )
        self.assertEqual(
            answer_api.validate_answer_api_host("https://example.test/"),
            "https://example.test",
        )
        self.assertEqual(
            answer_api.validate_answer_api_host("https://proxy.example.com:8443/"),
            "https://proxy.example.com:8443",
        )

    def test_optional_restrict_to_unipus(self):
        self.assertEqual(
            answer_api.validate_answer_api_host(
                "https://ucontent.unipus.cn/", restrict_to_unipus=True
            ),
            "https://ucontent.unipus.cn",
        )
        with self.assertRaises(ValueError):
            answer_api.validate_answer_api_host(
                "https://example.test/", restrict_to_unipus=True
            )
        with self.assertRaises(ValueError):
            answer_api.validate_answer_api_host(
                "https://127.0.0.1/", restrict_to_unipus=True
            )

    def test_rejects_unsafe_host_inputs(self):
        for bad in (
            "",
            "http://example.test",
            "https://user:pass@example.test",
            "https://example.test/custom/path",
            "https://example.test?x=1",
            "https://example.test#frag",
            "https://example.test\r\nX-Inject: 1",
            "https://bad host.test",
        ):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    answer_api.validate_answer_api_host(bad)


class FetchAndDependencyTests(unittest.TestCase):
    def test_custom_host_and_secret_succeeds(self):
        items = [_make_item([["A"], ["B"]])]
        k = "20261130"
        sess = _FakeSession(
            _FakeResp(200, {"code": 0, "k": k, "data": _encrypt_items(items, k)})
        )
        res = answer_api.fetch_answers(
            "course-v2:demo+101",
            "abcdef123456",
            secret="custom-secret",
            host="https://example.test/",
            session=sess,
        )
        self.assertTrue(res["ok"])
        self.assertEqual(res["flat"], ["A", "B"])
        self.assertEqual(len(sess.calls), 1)
        self.assertTrue(sess.calls[0][0].startswith("https://example.test/course/api/v3/answer/"))
        self.assertFalse(sess.calls[0][3])

    def test_missing_requests_without_session_raises_answer_api_error_offline(self):
        with mock.patch.object(answer_api, "requests", None):
            with self.assertRaises(answer_api.AnswerApiError) as ctx:
                answer_api.fetch_answers("course-v2:demo+101", "abcdef123456", session=None)
            self.assertIsInstance(ctx.exception, answer_api.AnswerApiDependencyError)

    def test_missing_pycryptodome_sets_explicit_flag_via_exception_subclass(self):
        sess = _FakeSession(
            _FakeResp(200, {"code": 0, "k": "20261130", "data": "unipus." + "00" * 16})
        )
        with mock.patch.object(
            answer_api,
            "load_aes",
            side_effect=answer_api.AnswerApiDependencyError("missing crypto"),
        ):
            res = answer_api.fetch_answers(
                "course-v2:demo+101",
                "abcdef123456",
                host="https://example.test/",
                session=sess,
            )
        self.assertFalse(res["ok"])
        self.assertTrue(res.get("missing_dependency"))

    def test_decrypt_rejects_bad_aes_block_length(self):
        with self.assertRaises(answer_api.AnswerApiError):
            answer_api.decrypt_answers("unipus.abcd", "20261130")

    def test_urllib_session_closes_http_error_handle(self):
        closed = {"flag": False}

        class _FakeHttpError(urllib.error.HTTPError):
            def __init__(self):
                super().__init__(
                    "https://example.test/", 403, "Forbidden", hdrs=None, fp=None
                )

            def read(self, *args, **kwargs):
                return b'{"code":403}'

            def close(self):
                closed["flag"] = True

        fake_opener = mock.MagicMock()
        fake_opener.open.side_effect = _FakeHttpError()
        with mock.patch.object(urllib.request, "build_opener", return_value=fake_opener):
            resp = answer_api._UrllibSession().get("https://example.test/")
        self.assertEqual(resp.status_code, 403)
        self.assertTrue(closed["flag"])

    def test_redirect_3xx_is_rejected_without_retry(self):
        sess = _FakeSession(_FakeResp(302, {}))
        res = answer_api.fetch_answers(
            "course-v2:demo+101",
            "abcdef123456",
            host="https://example.test/",
            session=sess,
            retries=2,
            sleep=lambda _: None,
        )
        self.assertFalse(res["ok"])
        self.assertEqual(res["code"], 302)
        self.assertEqual(len(sess.calls), 1)


class CachePruningTests(unittest.TestCase):
    def test_put_only_prunes_strictly_older_date_stamps(self):
        cn_tz = timezone(timedelta(hours=8))
        moment = datetime(2026, 11, 30, 0, 1, 0, tzinfo=cn_tz).timestamp()
        with tempfile.TemporaryDirectory() as tmp:
            cache = answer_api.AnswerCache(Path(tmp) / "cache.json")
            # Today's valid entry
            cache.put(
                "course-v2:a", "node_today", k="20261130",
                items=[_make_item([["A"]])], moment=moment,
            )
            # An old historical entry
            cache.put(
                "course-v2:a", "node_old", k="20261128",
                items=[_make_item([["B"]])], moment=moment,
            )
            # Midnight boundary write with yesterday's k must NOT wipe today's entry
            cache.put(
                "course-v2:a", "node_midnight", k="20261129",
                items=[_make_item([["C"]])], moment=moment,
            )
            self.assertIsNotNone(cache.get("course-v2:a", "node_today", k="20261130"))
            self.assertIsNone(cache.get("course-v2:a", "node_old", k="20261128"))
            self.assertIsNotNone(cache.get("course-v2:a", "node_midnight", k="20261129"))


class ProviderAlignmentAndStateTests(unittest.TestCase):
    def _make_provider(self, items, *, config=None, session=None):
        cfg = config or types.SimpleNamespace(
            answer_api_enabled=True,
            answer_api_cache=False,
            answer_api_host="https://example.test/",
            answer_api_secret="custom-secret",
            answer_api_timeout=15,
            answer_api_open_id="",
        )
        p = answer_api.OfficialAnswerProvider(
            cfg,
            cache=answer_api.AnswerCache(enabled=False),
            session=session,
            log=lambda _: None,
            sleep=lambda _: None,
        )
        p.items = list(items)
        p.flat = answer_api.flatten_items(p.items)
        p.active = True
        p.k = "20261130"
        p.instance = "course-v2:demo+101"
        p.node = "abcdef123456"
        return p

    def test_remaining_preserves_flat_contract_and_remaining_items_counts_groups(self):
        items = [_make_item([["A"], ["B"]]), _make_item([["C"], ["D"], ["E"]])]
        p = self._make_provider(items)
        self.assertEqual(p.remaining, 5)
        self.assertEqual(p.remaining_items, 2)
        p.consume(0)
        self.assertEqual(p.remaining, 4)
        self.assertEqual(p.remaining_items, 1)

    def test_peek_aligned_respects_lookahead_including_subjective_item(self):
        items = [
            _make_item([["A"]]),
            _make_item([["B"]]),
            _make_item([[], []]),  # subjective group of 2 at index 2
        ]
        p = self._make_provider(items)
        p._cursor = 1
        self.assertEqual(p.peek_aligned(2, lookahead=1), (2, [[], []]))
        self.assertIsNone(p.peek_aligned(2, lookahead=0))

    def test_answers_for_does_not_steal_next_objective_group_for_subjective_group(self):
        items = [
            _make_item([[], []]),           # group 0: 2-slot subjective TEXT
            _make_item([["foo"], ["bar"]]),  # group 1: 2-slot objective
        ]
        p = self._make_provider(items)
        # Explicit group 0 is subjective -> must return None instead of falling back to group 1
        self.assertIsNone(p.answers_for(0, 2))
        # Group 1 still resolves cleanly
        self.assertEqual(p.answers_for(1, 2), (1, [["foo"], ["bar"]]))

    def test_prepare_custom_host_and_describe_distinguishes_disabled_vs_missing_dep(self):
        disabled_cfg = types.SimpleNamespace(answer_api_enabled=False, answer_api_cache=False)
        p_off = answer_api.OfficialAnswerProvider(
            disabled_cfg, cache=answer_api.AnswerCache(enabled=False), log=lambda _: None
        )
        self.assertEqual(p_off.describe(), "官方答案接口已关闭")

        items = [_make_item([["A"]])]
        k = "20261130"
        sess = _FakeSession(
            _FakeResp(200, {"code": 0, "k": k, "data": _encrypt_items(items, k)})
        )
        cfg = types.SimpleNamespace(
            answer_api_enabled=True,
            answer_api_cache=False,
            answer_api_host="https://example.test/",
            answer_api_secret="custom-secret",
            answer_api_timeout=15,
            answer_api_open_id="",
        )
        p_ok = answer_api.OfficialAnswerProvider(
            cfg, cache=answer_api.AnswerCache(enabled=False), session=sess, log=lambda _: None, sleep=lambda _: None
        )
        url = "https://ucontent.unipus.cn/_pc_default/pc.html#/course-v2:demo+101/abcdef123456"
        self.assertTrue(p_ok.prepare(url))
        self.assertTrue(sess.calls[0][0].startswith("https://example.test/"))

        # Missing pycryptodome disables provider and describe() reports the dependency reason
        p_dep = answer_api.OfficialAnswerProvider(
            cfg, cache=answer_api.AnswerCache(enabled=False), session=sess, log=lambda _: None, sleep=lambda _: None
        )
        with mock.patch.object(
            answer_api,
            "load_aes",
            side_effect=answer_api.AnswerApiDependencyError("缺少 pycryptodome 依赖"),
        ):
            self.assertFalse(p_dep.prepare(url))
        self.assertFalse(p_dep.enabled)
        self.assertIn("已停用", p_dep.describe())
        self.assertIn("pycryptodome", p_dep.describe())

        # Missing requests disables provider via AnswerApiDependencyError without crashing prepare()
        p_req = answer_api.OfficialAnswerProvider(
            cfg, cache=answer_api.AnswerCache(enabled=False), session=None, log=lambda _: None, sleep=lambda _: None
        )
        with mock.patch.object(answer_api, "requests", None):
            self.assertFalse(p_req.prepare(url))
        self.assertFalse(p_req.enabled)
        self.assertIn("已停用", p_req.describe())
        self.assertIn("requests", p_req.describe())


if __name__ == "__main__":
    unittest.main()
