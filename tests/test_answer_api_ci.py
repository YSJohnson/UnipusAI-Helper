"""``unipus_helper/answer_api.py`` 的脱敏离线单元测试（供 CI 与本地公开运行）。"""

from __future__ import annotations

import base64
import contextlib
import hashlib
import hmac
import io
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

try:
    from Crypto.Cipher import AES
except Exception:  # pragma: no cover
    AES = None  # type: ignore[assignment]

from unipus_helper import answer_api as a

INSTANCE = "course-v2:demo+book+20260101"
NODE = "abcdef0123456789"
OPEN_ID = "a" * 32
SECRET = "test-signing-secret"
ANSWER_PATH = f"/course/api/v3/answer/{INSTANCE}/{NODE}/default"
PLAYER_URL = (
    "https://ucontent.unipus.cn/pc.html"
    "#/course-v2:demo+book+20260101/courseware/111111111111/abcdef0123456789"
)

requires_aes = unittest.skipUnless(AES is not None, "需要 pycryptodome 才能构造密文")


def _decode_segment(segment: str) -> str:
    padded = segment + "=" * (-len(segment) % 4)
    return base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8")


def _sign(secret: str, signing: str) -> str:
    digest = hmac.new(secret.encode("utf-8"), signing.encode("utf-8"), hashlib.sha256).digest()
    return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")


def _make_jwt(claims: dict) -> str:
    header = base64.urlsafe_b64encode(
        json.dumps({"alg": "RS256", "typ": "JWT"}).encode("utf-8")
    ).decode().rstrip("=")
    body = base64.urlsafe_b64encode(json.dumps(claims).encode("utf-8")).decode().rstrip("=")
    return f"{header}.{body}.sig"


def _encrypt_items(items, k: str) -> str:
    plain = json.dumps(items, ensure_ascii=False).encode("utf-8")
    padding = (-len(plain)) % 16
    cipher = AES.new((a.KEY_PREFIX + k).encode("utf-8"), AES.MODE_ECB)
    return a.CIPHER_PREFIX + cipher.encrypt(plain + b"\x00" * padding).hex()


def _answer_item(*answers, item_id: int = 1) -> dict:
    return {
        "id": item_id,
        "quesId": str(item_id),
        "content": "",
        "answer": json.dumps({"children": [{"answers": value} for value in answers]}),
    }


class FakeResponse:
    def __init__(self, status_code: int = 200, body=None):
        self.status_code = status_code
        self.body = body

    def json(self):
        if isinstance(self.body, Exception):
            raise self.body
        return self.body


class FakeSession:
    def __init__(self, responses):
        self._responses = list(responses)
        self.calls = []

    def get(self, url, headers=None, timeout=None):
        self.calls.append((url, dict(headers or {}), timeout))
        item = self._responses.pop(0)
        if isinstance(item, Exception):
            raise item
        return item


class FakeDriver:
    def __init__(self, *, current_url=None, jwt=None):
        self.current_url = current_url
        self._jwt = jwt

    def get_cookie(self, name):
        if name != "jwt" or not self._jwt:
            return None
        return {"name": "jwt", "value": self._jwt}


class AnswerApiCiBase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmpdir = Path(self._tmp.name)
        self.cache_path = self.tmpdir / "cache.json"
        patcher = patch.object(a, "default_cache_path", return_value=self.tmpdir / "default.json")
        patcher.start()
        self.addCleanup(patcher.stop)
        self.sleeps = []
        self.logs = []
        buf = io.StringIO()
        ctx = contextlib.redirect_stdout(buf)
        ctx.__enter__()
        self.addCleanup(ctx.__exit__, None, None, None)


class TokenAndUrlTests(AnswerApiCiBase):
    def test_build_token_structure_and_signature(self):
        token = a.build_token(OPEN_ID, secret=SECRET, now=1700000000.0)
        parts = token.split(".")
        self.assertEqual(len(parts), 3)
        self.assertEqual(json.loads(_decode_segment(parts[0])), {"typ": "JWT", "alg": "HS256"})
        payload = json.loads(_decode_segment(parts[1]))
        self.assertEqual(payload["open_id"], OPEN_ID)
        self.assertEqual(payload["iss"], a.ISSUER)
        self.assertEqual(parts[2], _sign(SECRET, f"{parts[0]}.{parts[1]}"))

        bad_payload = json.loads(_decode_segment(a.build_token("invalid", secret=SECRET).split(".")[1]))
        self.assertEqual(bad_payload["open_id"], a.PLACEHOLDER_OPEN_ID)

        with self.assertRaises(a.AnswerApiError):
            a.build_token(OPEN_ID, secret="")

    def test_parse_player_url_variants(self):
        self.assertEqual(a.parse_player_url(PLAYER_URL), (INSTANCE, NODE))
        cw_url = f"https://ucontent.unipus.cn/pc.html#/{INSTANCE}/courseware/n100"
        self.assertEqual(a.parse_player_url(cw_url), (INSTANCE, "n100"))
        q_url = f"https://ucontent.unipus.cn/pc.html?courseInstanceId=course-v2:fromquery#/courseware/{NODE}"
        self.assertEqual(a.parse_player_url(q_url), ("course-v2:fromquery", NODE))

        for bad in ("", "https://ucontent.unipus.cn/pc.html#/courseware/abcdef0123456789", f"https://ucontent.unipus.cn/pc.html#/{INSTANCE}"):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    a.parse_player_url(bad)

    def test_open_id_and_mask_helpers(self):
        jwt = _make_jwt({"openId": OPEN_ID})
        self.assertEqual(a.open_id_from_token(f"Bearer {jwt}"), OPEN_ID)
        self.assertIsNone(a.open_id_from_token("broken"))
        self.assertEqual(a.read_open_id(FakeDriver(jwt=jwt)), OPEN_ID)
        self.assertIsNone(a.read_open_id(None))
        self.assertEqual(a.mask_open_id(OPEN_ID), "aaaa…")
        self.assertEqual(a.mask_open_id(""), "(空)")


@requires_aes
class DecryptAndStructureTests(AnswerApiCiBase):
    def test_decrypt_roundtrip_and_errors(self):
        items = [_answer_item(["D"], ["C"], item_id=1), _answer_item(None, item_id=2)]
        k = "20261130"
        cipher = _encrypt_items(items, k)
        self.assertEqual(a.decrypt_answers(cipher, k), items)

        with self.assertRaises(a.AnswerApiError):
            a.decrypt_answers(cipher, "20260101")
        with self.assertRaises(a.AnswerApiError):
            a.decrypt_answers("no_prefix", k)
        with self.assertRaises(a.AnswerApiError):
            a.decrypt_answers(a.CIPHER_PREFIX + "zz", k)
        with self.assertRaises(a.AnswerApiError):
            # 非数组明文
            raw = AES.new((a.KEY_PREFIX + k).encode("utf-8"), AES.MODE_ECB).encrypt(
                json.dumps({"a": 1}).encode("utf-8").ljust(16, b"\x00")
            )
            a.decrypt_answers(a.CIPHER_PREFIX + raw.hex(), k)

    def test_child_answers_flatten_and_objective_check(self):
        obj = _answer_item(["D"], ["C"])
        subj = _answer_item(None, None)
        self.assertEqual(a.child_answers(obj), [["D"], ["C"]])
        self.assertEqual(a.child_answers(subj), [[], []])
        self.assertIsNone(a.child_answers({"answer": "{broken"}))
        self.assertEqual(a.flatten_items([obj, subj]), ["D", "C", None, None])
        self.assertTrue(a.is_objective_answers([["D"], ["C"]]))
        self.assertFalse(a.is_objective_answers([[], ["C"]]))
        self.assertFalse(a.is_objective_answers([]))


class CacheTests(AnswerApiCiBase):
    def test_cache_put_get_corruption_disabled_and_clear(self):
        cache = a.AnswerCache(self.cache_path)
        items = [_answer_item(["A"])]
        cache.put(INSTANCE, NODE, k="20261130", items=items, publish_version="v1")
        hit = cache.get(INSTANCE, NODE, k="20261130")
        self.assertIsNotNone(hit)
        self.assertEqual(hit["items"], items)
        self.assertIsNone(cache.get(INSTANCE, NODE, k="20260101"))

        self.assertTrue(cache.clear())
        self.assertIsNone(cache.get(INSTANCE, NODE, k="20261130"))

        self.cache_path.write_text("{corrupt", encoding="utf-8")
        self.assertIsNone(cache.get(INSTANCE, NODE, k="20261130"))

        disabled_path = self.tmpdir / "disabled.json"
        disabled = a.AnswerCache(disabled_path, enabled=False)
        disabled.put(INSTANCE, NODE, k="20261130", items=items)
        self.assertFalse(disabled_path.exists())
        self.assertFalse(disabled.clear())


@requires_aes
class FetchAndProviderTests(AnswerApiCiBase):
    def _ok_resp(self, items=None, k=None):
        k = k or a.today_stamp()
        items = items if items is not None else [_answer_item(["D"], ["C"]), _answer_item(["word"]), _answer_item(None, None)]
        return FakeResponse(
            200,
            {"code": 0, "k": k, "data": _encrypt_items(items, k), "publish_version": "v1"},
        )

    def test_fetch_answers_success_custom_host_and_error_handling(self):
        session = FakeSession([self._ok_resp(k="20261130")])
        res = a.fetch_answers(
            INSTANCE, NODE, OPEN_ID,
            secret=SECRET, host="https://example.test/", session=session, sleep=self.sleeps.append,
        )
        self.assertTrue(res["ok"])
        self.assertEqual(session.calls[0][0], f"https://example.test{ANSWER_PATH}")
        self.assertEqual(res["flat"], ["D", "C", "word", None, None])

        # 业务错误与 4xx 不重试
        s_biz = FakeSession([FakeResponse(200, {"code": 2})])
        self.assertFalse(a.fetch_answers(INSTANCE, NODE, session=s_biz, sleep=self.sleeps.append)["ok"])
        self.assertEqual(len(s_biz.calls), 1)

        s_auth = FakeSession([FakeResponse(401, {})])
        self.assertFalse(a.fetch_answers(INSTANCE, NODE, session=s_auth, sleep=self.sleeps.append)["ok"])
        self.assertEqual(len(s_auth.calls), 1)

        # 5xx 与网络异常重试
        s_retry = FakeSession([FakeResponse(502, {}), ConnectionError("net"), self._ok_resp(k="20261130")])
        res_retry = a.fetch_answers(INSTANCE, NODE, session=s_retry, sleep=self.sleeps.append)
        self.assertTrue(res_retry["ok"])
        self.assertEqual(len(s_retry.calls), 3)
        self.assertEqual(self.sleeps, [1.0, 3.0])

        # 非法 JSON
        s_bad_json = FakeSession([FakeResponse(200, ValueError("bad json"))])
        self.assertFalse(a.fetch_answers(INSTANCE, NODE, session=s_bad_json, sleep=self.sleeps.append)["ok"])

    def test_provider_lifecycle_open_id_priority_and_throttling(self):
        now = [100.0]
        session = FakeSession([self._ok_resp()])
        cache = a.AnswerCache(self.cache_path)
        provider = a.OfficialAnswerProvider(
            SimpleNamespace(answer_api_open_id=OPEN_ID),
            cache=cache,
            session=session,
            log=self.logs.append,
            sleep=self.sleeps.append,
            clock=lambda: now[0],
        )
        self.assertTrue(provider.prepare(PLAYER_URL))
        self.assertEqual(provider.open_id_source, "config")
        self.assertEqual(provider.stats["requests"], 1)

        # 命中缓存不再请求
        self.assertTrue(provider.prepare(PLAYER_URL))
        self.assertEqual(provider.stats["cache_hits"], 1)
        self.assertEqual(len(session.calls), 1)

        # cookie 与 placeholder 优先级
        p_cookie = a.OfficialAnswerProvider(
            cache=a.AnswerCache(self.tmpdir / "c2.json", enabled=False),
            session=FakeSession([self._ok_resp()]),
            log=self.logs.append,
            sleep=self.sleeps.append,
            clock=lambda: now[0],
        )
        self.assertTrue(p_cookie.prepare(PLAYER_URL, FakeDriver(jwt=_make_jwt({"openId": OPEN_ID}))))
        self.assertEqual(p_cookie.open_id_source, "cookie")

        # 对齐、消费、停用与节流
        p_cookie.consume(0)
        self.assertEqual(p_cookie.answers_for(1, 1), (1, [["word"]]))
        p_cookie.abandon("mismatch")
        self.assertIsNone(p_cookie.peek_aligned(1))
        p_cookie.reset()
        self.assertFalse(p_cookie.active)

        # 节流测试
        p_throttle = a.OfficialAnswerProvider(
            cache=a.AnswerCache(self.tmpdir / "c3.json", enabled=False),
            session=FakeSession([self._ok_resp(), self._ok_resp()]),
            log=self.logs.append,
            sleep=self.sleeps.append,
            clock=lambda: now[0],
        )
        self.assertTrue(p_throttle.prepare(PLAYER_URL))
        now[0] += 0.2
        self.assertTrue(p_throttle.prepare(PLAYER_URL))
        self.assertEqual(len(self.sleeps), 1)
        self.assertAlmostEqual(self.sleeps[0], a.MIN_REQUEST_INTERVAL - 0.2, places=6)


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
