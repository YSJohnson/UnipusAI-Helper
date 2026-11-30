"""UnipusAI_Helper 配置解析、答案解析/匹配与官方答案对齐的离线单元测试。"""

from __future__ import annotations

import contextlib
import io
import json
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import MagicMock

import UnipusAI_Helper as m
from unipus_helper import accuracy_control as ac
from unipus_helper.answer_api import AnswerCache, OfficialAnswerProvider


class ConfigAndTokenTests(unittest.TestCase):
    def setUp(self):
        self._orig_debug = m.DEBUG_MODE
        self.addCleanup(self._restore_debug)

    def _restore_debug(self):
        m.DEBUG_MODE = self._orig_debug

    def test_config_from_json_defaults_clamping_and_validation(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "config.json"
            path.write_text(
                json.dumps(
                    {
                        "username": " alice ",
                        "password": "pw",
                        "api_key": "",
                        "base_url": "https://api.example/v1",
                        "model": "gpt-4o",
                        "answer_api_timeout": 999,
                        "answer_api_enabled": "false",
                        "debug_mode": False,
                    }
                ),
                encoding="utf-8",
            )
            cfg = m.Config.from_json(str(path))
            self.assertEqual(cfg.username, "alice")
            self.assertEqual(cfg.answer_api_timeout, 120.0)
            self.assertFalse(cfg.answer_api_enabled)
            self.assertFalse(cfg.ai_configured)

            path.write_text(
                json.dumps(
                    {
                        "username": "alice",
                        "password": "pw",
                        "api_key": "sk-1",
                        "base_url": "https://api.example/v1",
                        "model": "gpt-4o",
                        "answer_api_timeout": 1,
                    }
                ),
                encoding="utf-8",
            )
            cfg2 = m.Config.from_json(str(path))
            self.assertEqual(cfg2.answer_api_timeout, 5.0)
            self.assertTrue(cfg2.ai_configured)

            path.write_text(json.dumps({"score_threshold": 150}), encoding="utf-8")
            with self.assertRaises(ValueError):
                m.Config.from_json(str(path))

    def test_parse_auth_token_variants(self):
        jwt = "hdr.pay.sig"
        self.assertEqual(m._parse_auth_token(jwt), (None, jwt))
        self.assertEqual(m._parse_auth_token(f'"Bearer {jwt}"'), (None, jwt))
        self.assertEqual(
            m._parse_auth_token(json.dumps({"Authorization": f"Bearer {jwt}"})),
            (None, jwt),
        )
        self.assertEqual(
            m._parse_auth_token(json.dumps({"tokenInfo": {"jwt": jwt}})),
            (None, jwt),
        )
        legacy_obj = {"rt": "r", "jwt": jwt, "rtExpire": 1, "jwtExpire": 2}
        legacy_str, extracted = m._parse_auth_token(legacy_obj)
        self.assertEqual(extracted, jwt)
        self.assertEqual(json.loads(legacy_str), legacy_obj)
        self.assertEqual(m._parse_auth_token("not-a-jwt"), (None, None))


class AnswerExecutorParsingTests(unittest.TestCase):
    def setUp(self):
        self._stdout = io.StringIO()
        ctx = contextlib.redirect_stdout(self._stdout)
        ctx.__enter__()
        self.addCleanup(ctx.__exit__, None, None, None)

    def test_parse_choice_letters(self):
        self.assertEqual(m.AnswerExecutor._parse_choice_letters("单选题: B.", list("ABCD")), ["B"])
        self.assertEqual(m.AnswerExecutor._parse_choice_letters("多选题：A, C、D", list("ABCD")), ["A", "C", "D"])
        self.assertEqual(m.AnswerExecutor._parse_choice_letters("E", list("ABCD")), [])
        self.assertEqual(m.AnswerExecutor._parse_choice_letters("Option A is right", list("ABCD")), [])

    def test_parse_banked_answer_and_split_numbered_answers(self):
        self.assertEqual(
            m.AnswerExecutor._parse_banked_answer("1. alpha 2. beta 3. gamma", 3),
            ["alpha", "beta", "gamma"],
        )
        self.assertEqual(
            m.AnswerExecutor._parse_banked_answer("选词填空：空1：3.14\n空2：2.5", 2),
            ["3.14", "2.5"],
        )
        self.assertEqual(
            m.AnswerExecutor._parse_banked_answer("Blank 1: look up Blank 2: carry on", 2),
            ["look up", "carry on"],
        )
        self.assertEqual(
            m.AnswerExecutor._parse_banked_answer("first\nsecond", 2),
            ["first", "second"],
        )

    def test_resolve_dropdown_choice(self):
        blank = {"options": ["/s/", "/z/", "/ɪz/"]}
        self.assertEqual(m.AnswerExecutor._resolve_dropdown_choice("/z/", blank), ("/z/", 1))
        self.assertEqual(m.AnswerExecutor._resolve_dropdown_choice("A", blank), ("/s/", 0))
        self.assertEqual(m.AnswerExecutor._resolve_dropdown_choice("C. /ɪz/", blank), ("/ɪz/", 2))
        self.assertEqual(m.AnswerExecutor._resolve_dropdown_choice("Z", blank), ("", 25))
        self.assertEqual(m.AnswerExecutor._resolve_dropdown_choice("custom", {"options": []}), ("custom", -1))

    def test_parse_matching_letters(self):
        self.assertEqual(
            m.AnswerExecutor._parse_matching_letters("1.A 2.C 3.B", 3, list("ABCD")),
            ["A", "C", "B"],
        )
        self.assertEqual(
            m.AnswerExecutor._parse_matching_letters("1A 2B 3D", 3, list("ABCD")),
            ["A", "B", "D"],
        )
        self.assertEqual(
            m.AnswerExecutor._parse_matching_letters("ABCD", 3, list("ABCDEF")),
            ["A", "B", "C"],
        )

    def test_match_to_option_inflections_and_phrases(self):
        ex = object.__new__(m.AnswerExecutor)
        self.assertEqual(ex._match_to_option("Apple", ["apple", "banana"], False), "apple")
        self.assertEqual(
            ex._match_to_option("Apple", ["apple", "banana"], False, allow_rewrite=False),
            "Apple",
        )
        self.assertEqual(ex._match_to_option("studies", ["study", "work"], False), "studies")
        self.assertEqual(ex._match_to_option("stopped", ["stop", "go"], False), "stopped")
        self.assertEqual(ex._match_to_option("taking", ["take", "give"], False), "taking")
        self.assertEqual(ex._match_to_option("advantage of", ["take advantage of"], True), "take advantage of")
        self.assertEqual(
            ex._match_to_option("take advantage of it", ["take advantage of"], True),
            "take advantage of it",
        )
        self.assertEqual(
            ex._match_to_option("having something to do with", ["have ... to do with"], True),
            "having something to do with",
        )


class VocabularyStoreTests(unittest.TestCase):
    def test_add_lookup_and_clear(self):
        store = m.VocabularyStore()
        self.assertTrue(store.add("abandon", "放弃；抛弃"))
        self.assertFalse(store.add("abandon", "放弃；抛弃"))
        self.assertEqual(store.lookup("放弃；抛弃"), "abandon")
        self.assertEqual(store.lookup("放弃"), "abandon")

        added = store.add_rows([
            {"en": "resilient.mp3", "zh": "有弹性的"},
            ["vivid", "生动的"],
            ["invalid", "no_cjk"],
        ])
        self.assertEqual(added, 2)
        self.assertEqual(store.lookup("有弹性的"), "resilient")
        self.assertEqual(store.lookup("生动的"), "vivid")
        self.assertEqual(len(store.prompt_lines()), 3)

        store.clear()
        self.assertEqual(len(store), 0)
        self.assertIsNone(store.lookup("放弃"))


class PublishParsingTests(unittest.TestCase):
    def test_normalize_true_false_standard_inputs(self):
        for raw, expected in (
            ("T", "T"),
            ("True", "T"),
            ("1. True", "T"),
            ("正确", "T"),
            ("对", "T"),
            ("√", "T"),
            ("F", "F"),
            ("False", "F"),
            ("2. FALSE", "F"),
            ("错误", "F"),
            ("错", "F"),
            ("×", "F"),
            ("不对", "F"),
            ("unclear", ""),
        ):
            with self.subTest(raw=raw):
                self.assertEqual(m.PublishAnswerExecutor.normalize_true_false(raw), expected)
                self.assertEqual(ac._normalize_tf(raw), expected)

    def test_parse_link_and_sorting_orders(self):
        self.assertEqual(
            m.PublishAnswerExecutor._parse_link_answer("1. B 2-A 3: C 9. A 1. C", 3, 3),
            [(0, "B"), (1, "A"), (2, "C")],
        )
        ex = m.PublishAnswerExecutor(MagicMock(), stop_requested=threading.Event())
        self.assertEqual(ex._parse_sorting_order("1. D B A C", list("ABCD")), ["D", "B", "A", "C"])
        self.assertEqual(ex._parse_sorting_order("CBAD", list("ABCD")), ["C", "B", "A", "D"])
        self.assertEqual(ex._parse_sorting_order("A B", list("ABCD")), [])


class AnswerApiAlignmentTests(unittest.TestCase):
    def make_provider(self, items):
        with tempfile.TemporaryDirectory() as tmp:
            cache = AnswerCache(Path(tmp) / "cache.json", enabled=False)
            provider = OfficialAnswerProvider(cache=cache, log=lambda _msg: None)
        provider.items = items
        provider.active = True
        return provider

    def test_align_multi_blank_fill_and_dropdown(self):
        solver = object.__new__(m.AISolver)
        items = [
            {"answer": json.dumps({"children": [{"answers": ["alpha"]}, {"answers": ["beta"]}]})},
            {"answer": json.dumps({"children": [{"answers": ["B"]}, {"answers": ["A"]}]})},
        ]
        provider = self.make_provider(items)

        q_fill = m.Question(
            number=1,
            text="Fill",
            q_type=m.QuestionType.FILL_IN,
            element=None,
            inputs=[object(), object()],
            banked_blanks=[{"hint": ""}, {"hint": ""}],
        )
        matched = solver._answer_api_align(provider, [q_fill], group_index=0)
        self.assertEqual(matched, (0, ["1.alpha\n2.beta"]))

        q_dd = m.Question(
            number=1,
            text="Dropdown",
            q_type=m.QuestionType.DROPDOWN_SELECT,
            element=None,
            blank_count=2,
        )
        matched_dd = solver._answer_api_align(provider, [q_dd], group_index=1)
        self.assertEqual(matched_dd, (1, ["1.B\n2.A"]))

    def test_align_choice_sorting_and_link_match(self):
        solver = object.__new__(m.AISolver)
        items = [
            {"answer": json.dumps({"children": [{"answers": ["C"]}]})},
            {"answer": json.dumps({"children": [{"answers": ["A", "C"]}]})},
            {"answer": json.dumps({"children": [{"answers": ["B"]}, {"answers": ["A"]}, {"answers": ["C"]}]})},
            {"answer": json.dumps({"children": [{"answers": ["B"]}, {"answers": ["A"]}]})},
        ]
        provider = self.make_provider(items)

        q_single = m.Question(
            number=1, text="S", q_type=m.QuestionType.SINGLE_CHOICE, element=None,
            options=[m.Option("A", "x", None), m.Option("B", "y", None), m.Option("C", "z", None)],
        )
        self.assertEqual(solver._answer_api_align(provider, [q_single], group_index=0), (0, ["C"]))

        q_multi = m.Question(
            number=1, text="M", q_type=m.QuestionType.MULTIPLE_CHOICE, element=None,
            options=[m.Option("A", "x", None), m.Option("B", "y", None), m.Option("C", "z", None)],
        )
        self.assertEqual(solver._answer_api_align(provider, [q_multi], group_index=1), (1, ["A C"]))

        q_sort = m.Question(
            number=1, text="Sort", q_type=m.QuestionType.SORTING, element=None,
            options=[m.Option("A", "1", None), m.Option("B", "2", None), m.Option("C", "3", None)],
        )
        self.assertEqual(solver._answer_api_align(provider, [q_sort], group_index=2), (2, ["B A C"]))

        q_link = m.Question(
            number=1, text="Link", q_type=m.QuestionType.LINK_MATCH, element=None,
            link_items=[{"side": "right"}, {"side": "right"}, {"side": "left"}, {"side": "left"}],
        )
        self.assertEqual(solver._answer_api_align(provider, [q_link], group_index=3), (3, ["1.B 2.A"]))

    def test_align_rejects_subjective_group_and_mismatched_counts(self):
        solver = object.__new__(m.AISolver)
        items = [{"answer": json.dumps({"children": [{"answers": None}]})}]
        provider = self.make_provider(items)
        q_text = m.Question(
            number=1, text="Write", q_type=m.QuestionType.TEXT, element=None, inputs=[object()]
        )
        self.assertIsNone(solver._answer_api_align(provider, [q_text], group_index=0))
        self.assertIsNone(solver._answer_api_convert([q_text], [["a"], ["b"]]))


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
