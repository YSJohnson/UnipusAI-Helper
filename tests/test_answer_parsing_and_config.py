"""UnipusAI_Helper 配置解析、答案解析/匹配与官方答案对齐的离线单元测试。"""

from __future__ import annotations

import base64
import contextlib
import io
import json
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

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

    def test_login_prefers_configured_token_over_account_form(self):
        bot = m.UCampusBot.__new__(m.UCampusBot)
        bot.config = SimpleNamespace(
            token_full="hdr.pay.sig", url="https://example.invalid/sso",
            username="alice", password="pw",
        )
        bot.driver = MagicMock()
        bot._shutdown_event = MagicMock()
        bot._shutdown_event.is_set.return_value = False
        bot.anti_anti_cheat = MagicMock()
        bot._token_login = MagicMock(return_value=True)
        bot._open_login_form = MagicMock(return_value=True)
        bot._submit_login_form = MagicMock()

        # 跳过登录成功后的两个可选公告弹窗等待
        with patch.object(m, "WebDriverWait", side_effect=Exception("skip optional popups")), \
                patch.object(m.gui_log_queue, "put"):
            self.assertTrue(bot._login())

        # 配了 Token 就先走 Token，成功时不再提交账号密码表单
        bot._token_login.assert_called_once_with(None, "hdr.pay.sig")
        bot._open_login_form.assert_not_called()
        bot._submit_login_form.assert_not_called()
        bot.anti_anti_cheat.assert_called_once_with(True)

    def test_login_falls_back_to_account_form_when_token_fails(self):
        bot = m.UCampusBot.__new__(m.UCampusBot)
        bot.config = SimpleNamespace(
            token_full="hdr.pay.sig", url="https://example.invalid/sso",
            username="alice", password="pw",
        )
        bot.driver = MagicMock()
        bot._shutdown_event = MagicMock()
        bot._shutdown_event.is_set.return_value = False
        bot.anti_anti_cheat = MagicMock()
        bot._token_login = MagicMock(return_value=False)
        bot._open_login_form = MagicMock(return_value=True)
        bot._submit_login_form = MagicMock()

        with patch.object(m, "WebDriverWait", side_effect=Exception("skip optional popups")), \
                patch.object(m.gui_log_queue, "put"):
            self.assertTrue(bot._login())

        bot._token_login.assert_called_once()
        bot._open_login_form.assert_called_once_with()
        bot._submit_login_form.assert_called_once_with()
        bot.anti_anti_cheat.assert_called_once_with(False)

    def test_login_uses_account_form_when_token_missing(self):
        bot = m.UCampusBot.__new__(m.UCampusBot)
        bot.config = SimpleNamespace(
            token_full="", url="https://example.invalid/sso",
            username="alice", password="pw",
        )
        bot.driver = MagicMock()
        bot._shutdown_event = MagicMock()
        bot._shutdown_event.is_set.return_value = False
        bot.anti_anti_cheat = MagicMock()
        bot._token_login = MagicMock(return_value=False)
        bot._open_login_form = MagicMock(return_value=True)
        bot._submit_login_form = MagicMock()

        with patch.object(m, "WebDriverWait", side_effect=Exception("skip optional popups")), \
                patch.object(m.gui_log_queue, "put"):
            self.assertTrue(bot._login())

        bot._token_login.assert_not_called()
        bot._open_login_form.assert_called_once_with()
        bot._submit_login_form.assert_called_once_with()
        bot.anti_anti_cheat.assert_called_once_with(False)

    def test_login_waits_for_manual_login_when_nothing_configured(self):
        bot = m.UCampusBot.__new__(m.UCampusBot)
        bot.config = SimpleNamespace(token_full="", url="", username="", password="")
        bot.driver = MagicMock()
        bot._shutdown_event = MagicMock()
        bot._shutdown_event.is_set.return_value = False
        bot.anti_anti_cheat = MagicMock()
        bot._manual_login_fallback = MagicMock(return_value=False)

        with patch.object(m, "WebDriverWait", side_effect=Exception("skip optional popups")), \
                patch.object(m.gui_log_queue, "put"):
            self.assertFalse(bot._login())

        bot._manual_login_fallback.assert_called_once()
        bot.anti_anti_cheat.assert_not_called()

    def test_submit_login_form_requires_login_button(self):
        bot = m.UCampusBot.__new__(m.UCampusBot)
        bot.config = SimpleNamespace(username="alice", password="pw")
        bot.driver = MagicMock()
        bot.driver.find_element.return_value = MagicMock()

        with patch.object(m, "WebDriverWait") as wait_cls, \
                patch.object(m.gui_log_queue, "put"):
            wait_cls.return_value.until.return_value = MagicMock(is_selected=lambda: True)
            with self.assertRaises(RuntimeError):
                bot._submit_login_form()

    def test_token_auth_writes_cookie_then_localstorage_on_ucloud_origin(self):
        bot = m.UCampusBot.__new__(m.UCampusBot)
        bot.config = SimpleNamespace(token_full="hdr.pay.sig")
        bot.driver = MagicMock()
        bot._sync_auth_state = MagicMock(return_value={"source": "configured"})

        with patch.object(m, "WebDriverWait") as wait_cls:
            wait_cls.return_value.until.side_effect = [True]
            self.assertTrue(bot._token_login(None, "hdr.pay.sig"))

        # Cookie 必须先落到 .unipus.cn，localStorage 只能在 ucloud 源写入
        bot.driver.add_cookie.assert_called_once()
        cookie = bot.driver.add_cookie.call_args.args[0]
        self.assertEqual((cookie["name"], cookie["domain"]), ("jwt", ".unipus.cn"))
        urls = [call.args[0] for call in bot.driver.get.call_args_list]
        self.assertEqual(urls, [m.UCLOUD_HOME_URL, m.UCLOUD_HOME_URL])
        self.assertEqual(bot._sync_auth_state.call_count, 1)

    def test_token_login_restores_previous_session_when_home_never_ready(self):
        bot = m.UCampusBot.__new__(m.UCampusBot)
        bot.config = SimpleNamespace(token_full="hdr.pay.sig")
        bot.driver = MagicMock()
        bot.driver.get_cookie.return_value = {}
        bot._sync_auth_state = MagicMock(return_value={"source": "configured"})

        with patch.object(m, "WebDriverWait") as wait_cls, \
                patch.object(m.gui_log_queue, "put"):
            wait_cls.return_value.until.side_effect = [
                m.TimeoutException("home not ready"),
                m.TimeoutException("home not ready"),
            ]
            self.assertFalse(bot._token_login(None, "hdr.pay.sig"))

        # 失败要退回登录页，并把原来没有 Cookie 的状态还原（清掉注入的 jwt）
        bot.driver.delete_cookie.assert_called_once_with("jwt")

    def test_config_editor_keeps_account_required_and_token_optional(self):
        qml_path = Path(m.__file__).resolve().parent / "unipus_helper" / "qml" / "ConfigEditor.qml"
        content = qml_path.read_text(encoding="utf-8")
        self.assertIn("Token（优先登录）", content)
        self.assertIn("账号 *", content)
        self.assertLess(content.index('{ key: "username"'), content.index("id: tokenInput"))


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

    def test_strip_trailing_ai_notes_in_fill_parsers(self):
        # 实跑复现：Viewing and synthesizing（10 空）末尾附带「注：……」说明行
        raw_10 = (
            "1. depleted\n"
            "2. available when and where it's needed\n"
            "3. solar, wind\n"
            "4. transport electricity\n"
            "5. grid\n"
            "6. infrastructure\n"
            "7. rechargeable\n"
            "8. adding weight\n"
            "9. chemical energy\n"
            "10. optimistic\n\n"
            "注：题目未提供完整原文或音视频转写，以上为根据上下文推测，无法逐空核对原词。"
        )
        parsed = m.AnswerExecutor._split_numbered_answers(raw_10, 10)
        self.assertEqual(len(parsed), 10)
        self.assertEqual(parsed[-1], "optimistic")
        self.assertEqual(m.AnswerExecutor._parse_banked_answer(raw_10, 10)[-1], "optimistic")

        # 常见中英文尾注形式（含分隔线、Markdown 加粗/引用/列表、括号内联注、多行编号尾注）
        for raw, expected in (
            ("1. a\n2. optimistic\n注：同上", ["a", "optimistic"]),
            ("1. a\n2. optimistic\r\n\r\nNote: guessed from context.", ["a", "optimistic"]),
            ("1. a\n2. optimistic\n---\n说明：以上仅供参考", ["a", "optimistic"]),
            ("1. a\n2. optimistic\n\n**注：**根据上下文推测", ["a", "optimistic"]),
            ("1. a\n2. optimistic\n> **Note**: inferred", ["a", "optimistic"]),
            ("1. a\n2. optimistic\n* 备注：无法核对原词", ["a", "optimistic"]),
            ("1. a\n2. optimistic\n\nP.S. inferred from context", ["a", "optimistic"]),
            ("1. a\n2. optimistic\n\n注：\n1. 第1空推测\n2. 第2空推测", ["a", "optimistic"]),
            ("1. a\n2. optimistic（注：仅供参考）", ["a", "optimistic"]),
            ("1. a\n2. optimistic (Note: guessed)", ["a", "optimistic"]),
            ("first\nsecond\n\n备注：第2空不确定", ["first", "second"]),
        ):
            with self.subTest(raw=raw):
                self.assertEqual(m.AnswerExecutor._parse_banked_answer(raw, 2), expected)

        # 前置说明行不得误删后续编号答案；正常包含 note / ps 的答案也不得误删
        prefaced = "选词填空\n说明：以下为各空答案\n1. alpha\n2. beta\n\n注：第2空推测"
        self.assertEqual(m.AnswerExecutor._parse_banked_answer(prefaced, 2), ["alpha", "beta"])
        self.assertEqual(
            m.AnswerExecutor._parse_banked_answer("1. take a note\n2. Note: important", 2),
            ["take a note", "Note: important"],
        )
        self.assertEqual(
            m.AnswerExecutor._parse_banked_answer("first\nps value", 2),
            ["first", "ps value"],
        )

        # 单空与 _sanitize_fill_answer / _normalize_fill_answer_capitalization 端到端链路同样剥离尾注
        self.assertEqual(
            m.AISolver._sanitize_fill_answer("optimistic\n\n注：根据上下文推测"),
            "optimistic",
        )
        self.assertEqual(
            m.AISolver._sanitize_fill_answer("1. (1) optimistic\n\nNote: inferred"),
            "1. optimistic",
        )
        solver = object.__new__(m.AISolver)
        q_fill = m.Question(
            number=1,
            text="Focus on (1) and stay (2) about it.",
            q_type=m.QuestionType.FILL_IN,
            element=None,
            blank_count=2,
        )
        sanitized = solver._publish_answer_text(
            q_fill, "1. clean energy\n2. optimistic\n\n注：根据上下文推测", blank_offset=0, total_blanks=2
        )
        normalized = solver._normalize_fill_answer_capitalization(q_fill, sanitized)
        self.assertEqual(
            m.AnswerExecutor._parse_banked_answer(normalized, 2),
            ["clean energy", "optimistic"],
        )

    def test_compact_numbered_answers_are_not_blank_markers(self):
        # `\.(?!\d)` 收紧后，无空格的 `1.24` 不再被当作空位号，避免把小数答案拆坏。
        self.assertEqual(m.AnswerExecutor._split_numbered_answers("1.24", 1), [])
        self.assertEqual(m.AnswerExecutor._split_numbered_answers("1.24 2.36", 2), [])
        # 单个小数答案仍按字面值保留，不会被误拆成空位 3 + 答案 14
        self.assertEqual(m.AnswerExecutor._parse_banked_answer("3.14", 1), ["3.14"])

    def test_spaced_numbered_answers_keep_numeric_values(self):
        self.assertEqual(
            m.AnswerExecutor._split_numbered_answers("1. 24 2. 36", 2), ["24", "36"]
        )
        self.assertEqual(
            m.AnswerExecutor._split_numbered_answers("1. 3.14 2. 2.5", 2), ["3.14", "2.5"]
        )
        self.assertEqual(
            m.AnswerExecutor._parse_banked_answer("1. 24 2. 36", 2), ["24", "36"]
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

    def test_strip_markdown_emphasis_from_text_answer(self):
        # 纯文本 textarea 不能渲染 Markdown：加粗/斜体/代码/标题标记必须还原为正文
        raw = ('简答题: 1. **"Top Methods to Help Tomasz Improve His English Fast"**\n\n'
               '**Introduction**\n- Tomasz wants *fast* progress.\n- Use `apps` and **media**.\n\n'
               '## Method 1\n> quoted line\n2. 14.5 million / 9:30 / 16:9 / 99%')
        out = m.AnswerExecutor._strip_text_markdown(raw)
        self.assertNotIn('**', out)
        self.assertNotIn('*fast*', out)
        self.assertNotIn('`', out)
        self.assertNotIn('##', out)
        self.assertNotIn('> ', out)
        self.assertIn('"Top Methods to Help Tomasz Improve His English Fast"', out)
        self.assertIn('Introduction', out)
        self.assertIn('Tomasz wants fast progress.', out)
        self.assertIn('Use apps and media.', out)
        self.assertIn('Method 1', out)
        self.assertIn('quoted line', out)
        # 小数/时钟/比例/百分号不能被误伤
        self.assertIn('14.5 million / 9:30 / 16:9 / 99%', out)
        self.assertEqual(m.AnswerExecutor._strip_text_markdown(''), '')
        self.assertEqual(m.AnswerExecutor._strip_text_markdown('plain answer'), 'plain answer')


class PromptNumberingFormatTests(unittest.TestCase):
    def _builder(self):
        return m.PromptBuilder(SimpleNamespace(accumulated_passages=[]))

    def test_format_instructions_use_spaced_numbering(self):
        text = "\n".join(self._builder()._format_instructions({
            m.QuestionType.BANKED_CLOZE: 1,
            m.QuestionType.DROPDOWN_SELECT: 1,
            m.QuestionType.TEXT: 1,
        }))
        self.assertIn("1. 答案1", text)
        self.assertIn("1. 答案内容", text)
        self.assertNotIn("1.答案", text)

    def test_dropdown_prompt_uses_spaced_numbering(self):
        q = m.Question(
            number=1,
            text="Choose (1) and (2)",
            q_type=m.QuestionType.DROPDOWN_SELECT,
            element=None,
            blank_count=2,
        )
        text = "\n".join(self._builder()._build_dropdown_select(q))
        self.assertIn("1. 答案1", text)
        self.assertNotIn("1.答案", text)

    def test_chunked_fill_prompt_uses_spaced_numbering(self):
        asked = []

        def ask(prompt, **_kwargs):
            asked.append(prompt)
            return "1. 24 2. 36"

        solver = object.__new__(m.AISolver)
        solver.ai_client = SimpleNamespace(accumulated_passages=[], material_messages=[], ask=ask)
        solver.prompt_builder = self._builder()
        solver.vocab_store = None
        solver.stop_requested = threading.Event()
        solver._should_stop = lambda: False
        solver._question_screenshot = lambda _questions: None
        solver._accuracy_controller = lambda: SimpleNamespace(
            apply_to_blank_list=lambda answers, **_kwargs: (list(answers), 0)
        )
        solver.executor = SimpleNamespace(
            _strip_given_prefix=lambda _hint, answer: answer,
            _fill_text_input_verified=lambda _inp, _answer: True,
        )
        q = m.Question(
            number=1,
            text="Fill (1) and (2)",
            q_type=m.QuestionType.FILL_IN,
            element=None,
            inputs=[object(), object()],
            banked_blanks=[
                {"index": 0, "hint": "", "context": ""},
                {"index": 1, "hint": "", "context": ""},
            ],
        )
        self.assertTrue(m.AISolver._answer_chunked_fill(solver, q))
        self.assertIn("格式：1. 答案 2. 答案 ...", asked[0])
        self.assertNotIn("1.答案", asked[0])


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

    def test_capitalize_sentence_initial_answers_excludes_colons_semicolons_and_abbrevs(self):
        # 实跑复现：Unit 3 Banked cloze 空 3 位于英文冒号后，原词 harnessing 不应被强行改大写
        passage = (
            "Nuclear fusion is the power source of the stars. "
            "Not only is fusion much more powerful than (1) energy sources such as fossil fuels, "
            "it produces (2) waste. For more than 60 years, scientists have pursued one of the "
            "toughest scientific challenges ever conceived: (3) nuclear fusion to generate "
            "abundant clean energy here on the earth."
        )
        self.assertEqual(
            m.AISolver._capitalize_sentence_initial_answers(
                passage, ["conventional", "minimal", "harnessing"]
            ),
            ["conventional", "minimal", "harnessing"],
        )

        # 中英文冒号、分号与常见非句末缩写后均不强制大写；若 AI 自身已大写则保持原样
        for text, vals, expected in (
            ("Focus on this: (1) energy.", ["harnessing"], ["harnessing"]),
            ("Focus on this: (1) energy.", ["Harnessing"], ["Harnessing"]),
            ("It is clean; (1) it is safe.", ["however"], ["however"]),
            ("注意：(1) 方向；(2) 目标", ["clean", "fast"], ["clean", "fast"]),
            ("Clean sources, e.g. (1) fusion.", ["harnessing"], ["harnessing"]),
            ("A new method, i.e. (1) plasma.", ["heating"], ["heating"]),
            ("Fission vs. (1) energy.", ["fusion"], ["fusion"]),
            ("Take approx. (1) liters.", ["ten"], ["ten"]),
        ):
            with self.subTest(text=text, vals=vals):
                self.assertEqual(m.AISolver._capitalize_sentence_initial_answers(text, vals), expected)

        # 真正的段首、句末终止标点（.!?。！？）后以及像 no. / fig. / etc. 这类可能结句的词后仍正常大写
        for text, vals, expected in (
            ("(1) is important.", ["fusion"], ["Fusion"]),
            ("   (1) is important.", ["fusion"], ["Fusion"]),
            ("It failed. (1) we tried again.", ["however"], ["However"]),
            ("Really? (1) is true! (2) matters.", ["that", "it"], ["That", "It"]),
            ("结束了。(1) 开始！ (2) 呢？(3) 好了。", ["new", "next", "all"], ["New", "Next", "All"]),
            ("The answer is no. (1) is required.", ["action"], ["Action"]),
            ("Coal, oil, etc. (1) caused pollution.", ["they"], ["They"]),
        ):
            with self.subTest(text=text, vals=vals):
                self.assertEqual(m.AISolver._capitalize_sentence_initial_answers(text, vals), expected)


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

    def test_issue92_digit_leading_official_and_decimal_listening_fill(self):
        # 复现 issue #92：官方答案含小数/数字开头空位，以及 AI 返回 14.5 million / 9.6 million
        official_values = [
            "illegal parking",
            "crowds",
            "14.5 million",
            "24 million",
            "pay utility bills",
            "99 percent",
            "9.6 million",
        ]
        solver = object.__new__(m.AISolver)
        solver.executor = m.AnswerExecutor(None)
        items = [{"answer": json.dumps({"children": [{"answers": [v]} for v in official_values]})}]
        provider = self.make_provider(items)

        inputs = [f"in_{i}" for i in range(7)]
        blanks = [{"hint": "", "input": inp, "left_context": "", "right_context": ""} for inp in inputs]
        q_listening = m.Question(
            number=1,
            text="Listening fill",
            q_type=m.QuestionType.LISTENING_FILL_IN,
            element=None,
            inputs=inputs,
            banked_blanks=blanks,
        )

        matched = solver._answer_api_align(provider, [q_listening], group_index=0)
        self.assertEqual(
            matched,
            (
                0,
                [
                    "1.illegal parking\n"
                    "2.crowds\n"
                    "3. 14.5 million\n"
                    "4. 24 million\n"
                    "5.pay utility bills\n"
                    "6. 99 percent\n"
                    "7. 9.6 million"
                ],
            ),
        )

        # 未加空格的多行官方/AI 编号格式（如 4.24 million / 6.99 percent）也能正确拆分
        unspaced = "\n".join(f"{i + 1}.{v}" for i, v in enumerate(official_values))
        self.assertEqual(m.AnswerExecutor._split_numbered_answers(unspaced, 7), official_values)
        self.assertEqual(m.AnswerExecutor._parse_banked_answer(unspaced, 7), official_values)

        # 精确官方模式 & 普通规范化模式都不得把 14.5 million / 9.6 million 截成 5 million / 6 million
        for exact_mode in (True, False):
            recorded = []
            executor = m.AnswerExecutor(None)
            executor._exact_official_mode = exact_mode
            executor._fill_text_input_verified = lambda inp, val: recorded.append((inp, val)) or True
            with contextlib.redirect_stdout(io.StringIO()):
                ok = executor._fill_listening_fill_in(q_listening, matched[1][0])
            self.assertTrue(ok)
            self.assertEqual([val for _, val in recorded], official_values)

        # AI 返回（含 99%）经 _parse_banked_answer + _normalize_listening_blank_answer 后完整保留
        ai_answer = (
            "1. illegal parking\n"
            "2. crowds\n"
            "3. 14.5 million\n"
            "4. 24 million\n"
            "5. pay utility bills\n"
            "6. 99%\n"
            "7. 9.6 million"
        )
        expected_ai = [
            "illegal parking",
            "crowds",
            "14.5 million",
            "24 million",
            "pay utility bills",
            "99%",
            "9.6 million",
        ]
        recorded_ai = []
        executor_ai = m.AnswerExecutor(None)
        executor_ai._exact_official_mode = False
        executor_ai._fill_text_input_verified = lambda inp, val: recorded_ai.append(val) or True
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertTrue(executor_ai._fill_listening_fill_in(q_listening, ai_answer))
        self.assertEqual(recorded_ai, expected_ai)

    def test_issue92_preserves_decimals_and_times_in_cleaners(self):
        # 小数与时钟/比例不被当成题号前缀误删
        for raw in ("14.5 million", "9.6 million", "0.75", "9:30 a.m.", "16:9"):
            self.assertEqual(m.AnswerExecutor._clean_extracted_answer(raw), raw)
            self.assertEqual(m.AnswerExecutor._clean_direct_text_answer(raw), raw)

        # 真正的编号前缀仍应正常剥离
        self.assertEqual(m.AnswerExecutor._clean_extracted_answer("1. 14.5 million"), "14.5 million")
        self.assertEqual(m.AnswerExecutor._clean_extracted_answer("Blank 3: 9.6 million"), "9.6 million")
        self.assertEqual(m.AnswerExecutor._clean_extracted_answer("3) 24 million"), "24 million")
        self.assertEqual(m.AnswerExecutor._clean_extracted_answer("3、9:30 a.m."), "9:30 a.m.")

        # _extract_answer_by_number 在小数/时间混合列表中不应被 14. / 9. 截断
        mixed = "1. 14.5 million 2. 9:30 a.m. 3. 9.6 million"
        self.assertEqual(m.AnswerExecutor._extract_answer_by_number(mixed, 1), "14.5 million")
        self.assertEqual(m.AnswerExecutor._extract_answer_by_number(mixed, 2), "9:30 a.m.")
        self.assertEqual(m.AnswerExecutor._extract_answer_by_number(mixed, 3), "9.6 million")

        # 纯小数多行无题号文本不得误判为连续编号题
        self.assertEqual(m.AnswerExecutor._split_numbered_answers("1.5 meters\n2.5 meters", 2), [])
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(
                m.AnswerExecutor._parse_banked_answer("1.5 meters\n2.5 meters", 2),
                ["1.5 meters", "2.5 meters"],
            )

        # _parse_numbered_map 同样不得被小数或时间截断
        self.assertEqual(
            m.AISolver._parse_numbered_map("1. 14.5 million 2. 9:30 am 3. 9.6 million"),
            {1: "14.5 million", 2: "9:30 am", 3: "9.6 million"},
        )
        self.assertEqual(
            m.AISolver._parse_numbered_map("14.5 million\n9:30 am"),
            {1: "14.5 million", 2: "9:30 am"},
        )

    def test_single_line_digit_leading_fill_reformatting_avoids_decimal_collision(self):
        from unipus_helper.accuracy_control import _format_numbered

        solver = object.__new__(m.AISolver)
        cases = [
            (
                "Putting on a (1), only about (2) and (3) remain an (4).",
                "1. suggested playlist\n2. 60%\n3. 90%\n4. umbrella term",
                "1.suggested playlist 2. 60% 3. 90% 4.umbrella term",
                ["suggested playlist", "60%", "90%", "umbrella term"],
            ),
            (
                "Need (1) to capture (2) tons (3).",
                "1. direct air capture (DAC) plants\n2. 40 billion to 80 billion\n3. dramatically",
                "1.direct air capture (DAC) plants 2. 40 billion to 80 billion 3.dramatically",
                ["direct air capture (DAC) plants", "40 billion to 80 billion", "dramatically"],
            ),
            (
                "Ratio is (1) and value is (2).",
                "1. 3.14\n2. 2.5",
                "1. 3.14 2. 2.5",
                ["3.14", "2.5"],
            ),
        ]
        for stem, raw, expected_formatted, expected_values in cases:
            with self.subTest(expected=expected_values):
                q = m.Question(
                    number=1,
                    text=stem,
                    q_type=m.QuestionType.FILL_IN,
                    element=None,
                    blank_count=len(expected_values),
                )
                normalized = solver._normalize_fill_answer_capitalization(q, raw)
                self.assertEqual(normalized, expected_formatted)
                self.assertEqual(
                    m.AnswerExecutor._parse_banked_answer(normalized, len(expected_values)),
                    expected_values,
                )

        shifted = m.AISolver._shift_blank_answer(
            "1. visibility\n2. 13 billion\n3. intelligent",
            offset=1,
            count=2,
            total_blanks=3,
        )
        self.assertEqual(shifted, "1. 13 billion 2.intelligent")
        self.assertEqual(
            m.AnswerExecutor._parse_banked_answer(shifted, 2),
            ["13 billion", "intelligent"],
        )

        formatted = _format_numbered(["suggested playlist", "60%", "14.5 million", "umbrella term"])
        self.assertEqual(formatted, "1.suggested playlist 2. 60% 3. 14.5 million 4.umbrella term")
        self.assertEqual(
            m.AnswerExecutor._parse_banked_answer(formatted, 4),
            ["suggested playlist", "60%", "14.5 million", "umbrella term"],
        )

        # 前导空格不应绕过数字判断（应为 ". "），纯空白/None 项直接跳过但保留原 1-based 序号
        self.assertEqual(
            _format_numbered(["suggested playlist", " 60%", "   ", "", None, "umbrella term"]),
            "1.suggested playlist 2. 60% 6.umbrella term",
        )
        self.assertEqual(
            m.AISolver._format_numbered_blank_answers(
                ["suggested playlist", " 60%", "   ", "", None, "umbrella term"]
            ),
            "1.suggested playlist 2. 60% 6.umbrella term",
        )

        # 经 _shift_blank_answer 走同一格式化路径：空项跳过但保留原序号（这里是 2）
        shifted_with_spaces = m.AISolver._shift_blank_answer(
            "1. visibility\n2.   \n3.  13 billion\n4. intelligent",
            offset=1,
            count=2,
            total_blanks=4,
        )
        self.assertEqual(shifted_with_spaces, "2. 13 billion")


class ImageContextAndFallbackTests(unittest.TestCase):
    @staticmethod
    def _make_solver(screenshot: bool = False):
        solver = object.__new__(m.AISolver)
        solver.config = MagicMock(screenshot=screenshot)
        solver.driver = MagicMock()
        return solver

    @staticmethod
    def _make_client():
        client = object.__new__(m.OpenAICompatibleClient)
        client.enabled = True
        client.config = SimpleNamespace(
            base_url="https://api.example.invalid/v1",
            model="deepseek-chat",
            temperature=0.0,
            max_tokens=4096,
        )
        client.conversation_history = []
        client.material_messages = []
        client.client = MagicMock()
        return client

    def test_required_image_filtering_short_side_and_unreadable_dims(self):
        solver = self._make_solver(screenshot=False)
        q_el = MagicMock()
        q_el.find_elements.return_value = []

        # Tiny icon (<40x40) and narrow banners/dividers (short side <40) must NOT trigger
        for dims in ({"width": 18, "height": 18}, {"width": 800, "height": 16}, {"width": 12, "height": 300}):
            with self.subTest(img_dims=dims):
                img = MagicMock()
                img.size = dims
                el = MagicMock()
                el.find_elements.side_effect = lambda by, sel, _i=img: [_i] if "img" in sel else []
                q_fill = m.Question(number=1, text="Fill (1)", q_type=m.QuestionType.FILL_IN, element=el)
                q_choice = m.Question(number=1, text="Choose", q_type=m.QuestionType.SINGLE_CHOICE, element=el)
                self.assertFalse(solver._requires_image_context([q_fill]))
                self.assertFalse(solver._requires_image_context([q_choice]))

        # Unreadable dimensions (dims is None) must NOT fail-open into image requirement
        unknown_img = MagicMock()
        unknown_img.size = None
        unknown_img.rect = None
        el_unknown = MagicMock()
        el_unknown.find_elements.side_effect = lambda by, sel: [unknown_img] if "img" in sel else []
        q_unknown_choice = m.Question(
            number=1, text="Choose", q_type=m.QuestionType.SINGLE_CHOICE, element=el_unknown,
        )
        q_unknown_fill = m.Question(
            number=1, text="Fill (1)", q_type=m.QuestionType.FILL_IN, element=el_unknown,
        )
        self.assertFalse(solver._requires_image_context([q_unknown_choice]))
        self.assertFalse(solver._requires_image_context([q_unknown_fill]))

        # Non-choice group diagram/chart must NOT trigger require_image=True
        diagram_img = MagicMock()
        diagram_img.size = {"width": 460, "height": 130}
        group_img = MagicMock()
        group_img.find_elements.side_effect = lambda by, sel: [diagram_img] if "img" in sel else []
        q_fill_diagram = m.Question(
            number=1, text="Complete diagram (1)", q_type=m.QuestionType.FILL_IN,
            element=q_el, group=group_img,
        )
        self.assertFalse(solver._requires_image_context([q_fill_diagram]))

        # Genuine image-choice question keeps require_image=True contract
        choice_img = MagicMock()
        choice_img.size = {"width": 200, "height": 150}
        opt_el = MagicMock()
        opt_el.find_elements.side_effect = lambda by, sel: [choice_img] if "img" in sel else []
        q_img_choice = m.Question(
            number=1, text="Which picture?", q_type=m.QuestionType.SINGLE_CHOICE,
            element=q_el, options=[m.Option("A", "", opt_el)],
        )
        self.assertTrue(solver._requires_image_context([q_img_choice]))

    def test_screenshot_false_non_choice_diagram_sends_plain_text_only_first_request(self):
        solver = self._make_solver(screenshot=False)
        diagram_img = MagicMock()
        diagram_img.size = {"width": 460, "height": 130}
        group_el = MagicMock()
        group_el.find_elements.side_effect = lambda by, sel: [diagram_img] if "img" in sel else []
        q_el = MagicMock()
        q_el.find_elements.return_value = []
        q_fill = m.Question(
            number=1, text="Complete diagram (1)", q_type=m.QuestionType.FILL_IN,
            element=q_el, group=group_el,
        )

        shot = solver._question_screenshot([q_fill])
        require_image = solver._requires_image_context([q_fill])

        self.assertIsNone(shot)
        self.assertFalse(require_image)
        solver.driver.execute_script.assert_not_called()
        solver.driver.execute_cdp_cmd.assert_not_called()

        client = self._make_client()
        ok_resp = SimpleNamespace(
            choices=[SimpleNamespace(finish_reason="stop", message=SimpleNamespace(content="1. photosynthesis"))],
            model="deepseek-chat",
            usage=None,
        )
        client.client.chat.completions.create.return_value = ok_resp

        with contextlib.redirect_stdout(io.StringIO()):
            answer = client.ask(
                "Complete diagram (1)",
                retry_count=1,
                screenshot=shot,
                require_image=require_image,
            )

        self.assertEqual(answer, "1. photosynthesis")
        self.assertEqual(client.client.chat.completions.create.call_count, 1)
        first_user_msg = client.client.chat.completions.create.call_args_list[0].kwargs["messages"][-1]
        self.assertEqual(first_user_msg, {"role": "user", "content": "Complete diagram (1)"})
        self.assertIsInstance(first_user_msg["content"], str)

        # Contrast: required image-choice question still captures screenshot and hard-blocks on rejection
        choice_img = MagicMock()
        choice_img.size = {"width": 200, "height": 150}
        opt_el = MagicMock()
        opt_el.find_elements.side_effect = lambda by, sel: [choice_img] if "img" in sel else []
        q_choice = m.Question(
            number=1, text="Which picture?", q_type=m.QuestionType.SINGLE_CHOICE,
            element=q_el, options=[m.Option("A", "", opt_el)],
        )
        png_bytes = b"\x89PNG_REQUIRED_CHOICE"
        solver.driver.execute_script.side_effect = [
            True,
            [1440, 900],
            False,
            {"x": 10, "y": 20, "w": 400, "h": 240},
        ]
        solver.driver.execute_cdp_cmd.side_effect = [
            {},
            {"data": base64.b64encode(png_bytes).decode("ascii")},
            {},
        ]
        with patch.object(m.time, "sleep"), contextlib.redirect_stdout(io.StringIO()):
            choice_shot = solver._question_screenshot([q_choice])
            choice_require_image = solver._requires_image_context([q_choice])

        self.assertEqual(choice_shot, png_bytes)
        self.assertTrue(choice_require_image)

        err = Exception("Error code: 400 - unknown variant `image_url`, expected `text`")
        err.status_code = 400
        client_strict = self._make_client()
        client_strict.client.chat.completions.create.side_effect = [err, ok_resp]
        with contextlib.redirect_stdout(io.StringIO()):
            blocked = client_strict.ask(
                "Which picture?", retry_count=3, screenshot=choice_shot, require_image=choice_require_image,
            )
        self.assertIsNone(blocked)
        self.assertEqual(client_strict.client.chat.completions.create.call_count, 1)

    def test_screenshot_true_non_choice_diagram_attaches_image_and_falls_back_on_rejection(self):
        solver = self._make_solver(screenshot=True)
        diagram_img = MagicMock()
        diagram_img.size = {"width": 460, "height": 130}
        group_el = MagicMock()
        group_el.find_elements.side_effect = lambda by, sel: [diagram_img] if "img" in sel else []
        q_el = MagicMock()
        q_el.find_elements.return_value = []
        q_fill = m.Question(
            number=1, text="Complete diagram (1)", q_type=m.QuestionType.FILL_IN,
            element=q_el, group=group_el,
        )

        png_bytes = b"\x89PNG_OPTIONAL_DIAGRAM"
        encoded_png = base64.b64encode(png_bytes).decode("ascii")
        solver.driver.execute_script.side_effect = [
            [1440, 900],
            False,
            {"x": 10, "y": 20, "w": 520, "h": 260},
        ]
        solver.driver.execute_cdp_cmd.side_effect = [
            {},
            {"data": encoded_png},
            {},
        ]

        with patch.object(m.time, "sleep"), contextlib.redirect_stdout(io.StringIO()):
            shot = solver._question_screenshot([q_fill])
            require_image = solver._requires_image_context([q_fill])

        self.assertEqual(shot, png_bytes)
        self.assertFalse(require_image)
        rect_call_elements = solver.driver.execute_script.call_args_list[2].args[1]
        self.assertEqual(rect_call_elements, [group_el, q_el])

        ok_resp = SimpleNamespace(
            choices=[SimpleNamespace(finish_reason="stop", message=SimpleNamespace(content="1. photosynthesis"))],
            model="deepseek-chat",
            usage=None,
        )
        for err_msg in (
            "Error code: 400 - unknown variant `image_url`, expected `text`",
            "Error code: 400 - messages[1].content must be a string",
        ):
            with self.subTest(err_msg=err_msg):
                client = self._make_client()
                err = Exception(err_msg)
                err.status_code = 400
                client.client.chat.completions.create.side_effect = [err, ok_resp]

                with patch.object(m.time, "sleep") as mock_sleep, contextlib.redirect_stdout(io.StringIO()):
                    answer = client.ask(
                        "Complete diagram (1)",
                        retry_count=1,
                        screenshot=shot,
                        require_image=require_image,
                    )

                self.assertEqual(answer, "1. photosynthesis")
                self.assertEqual(client.client.chat.completions.create.call_count, 2)
                mock_sleep.assert_not_called()
                first_user_msg = client.client.chat.completions.create.call_args_list[0].kwargs["messages"][-1]
                second_user_msg = client.client.chat.completions.create.call_args_list[1].kwargs["messages"][-1]
                self.assertIsInstance(first_user_msg["content"], list)
                self.assertTrue(any(part.get("type") == "image_url" for part in first_user_msg["content"]))
                self.assertEqual(second_user_msg, {"role": "user", "content": "Complete diagram (1)"})

        # If optional screenshot capture fails (None), non-choice question still answers in plain text
        client_no_shot = self._make_client()
        client_no_shot.client.chat.completions.create.return_value = ok_resp
        with contextlib.redirect_stdout(io.StringIO()):
            plain_answer = client_no_shot.ask(
                "Complete diagram (1)", retry_count=1, screenshot=None, require_image=False,
            )
        self.assertEqual(plain_answer, "1. photosynthesis")

    def test_single_execute_script_inspection_cache_reuse_and_cdp_union_elements(self):
        solver = self._make_solver(screenshot=False)
        shared_group = MagicMock()
        q1_el = MagicMock()
        opt1_el = MagicMock()
        q2_el = MagicMock()
        q1 = m.Question(
            number=1, text="Choose (1)", q_type=m.QuestionType.SINGLE_CHOICE,
            element=q1_el, options=[m.Option("A", "", opt1_el)], group=shared_group,
        )
        q2 = m.Question(
            number=2, text="Choose (2)", q_type=m.QuestionType.SINGLE_CHOICE,
            element=q2_el, group=shared_group,
        )

        # Case 1: screenshot=False, no required images -> 1 execute_script total across paired checks
        solver.driver.execute_script.return_value = False
        self.assertIsNone(solver._question_screenshot([q1, q2]))
        self.assertFalse(solver._requires_image_context([q1, q2]))
        self.assertEqual(solver.driver.execute_script.call_count, 1)
        shared_group.find_elements.assert_not_called()
        q1_el.find_elements.assert_not_called()

        # Case 2: screenshot=False, required choice image -> single inspection reused + CDP union includes group & options
        solver.driver.execute_script.reset_mock()
        png_bytes = b"\x89PNG_CDP_UNION"
        solver.driver.execute_script.side_effect = [
            True,
            [1440, 900],
            False,
            {"x": 0, "y": 0, "w": 640, "h": 420},
        ]
        solver.driver.execute_cdp_cmd.side_effect = [
            {},
            {"data": base64.b64encode(png_bytes).decode("ascii")},
            {},
        ]
        with patch.object(m.time, "sleep"), contextlib.redirect_stdout(io.StringIO()):
            shot = solver._question_screenshot([q1, q2])
            req = solver._requires_image_context([q1, q2])

        self.assertEqual(shot, png_bytes)
        self.assertTrue(req)
        inspect_calls = [
            call for call in solver.driver.execute_script.call_args_list
            if call.args and call.args[0] == m.AISolver._HAS_REQUIRED_IMAGE_JS
        ]
        self.assertEqual(len(inspect_calls), 1)
        # Rect script receives deduplicated union: [shared_group, q1_el, opt1_el, q2_el]
        rect_call_elements = solver.driver.execute_script.call_args_list[3].args[1]
        self.assertEqual(rect_call_elements, [shared_group, q1_el, opt1_el, q2_el])
        cdp_cmds = [call.args[0] for call in solver.driver.execute_cdp_cmd.call_args_list]
        self.assertEqual(
            cdp_cmds,
            [
                "Emulation.setDeviceMetricsOverride",
                "Page.captureScreenshot",
                "Emulation.clearDeviceMetricsOverride",
            ],
        )

        # Case 3: screenshot=True on multi-blank fill-in group -> skips choice JS inspection, captures group union
        solver_on = self._make_solver(screenshot=True)
        f1 = m.Question(number=1, text="Fill (1)", q_type=m.QuestionType.FILL_IN, element=q1_el, group=shared_group)
        f2 = m.Question(number=2, text="Fill (2)", q_type=m.QuestionType.FILL_IN, element=q2_el, group=shared_group)
        solver_on.driver.execute_script.side_effect = [
            [1440, 900],
            False,
            {"x": 0, "y": 0, "w": 640, "h": 420},
        ]
        solver_on.driver.execute_cdp_cmd.side_effect = [
            {},
            {"data": base64.b64encode(png_bytes).decode("ascii")},
            {},
        ]
        with patch.object(m.time, "sleep"), contextlib.redirect_stdout(io.StringIO()):
            fill_shot = solver_on._question_screenshot([f1, f2])
            fill_req = solver_on._requires_image_context([f1, f2])

        self.assertEqual(fill_shot, png_bytes)
        self.assertFalse(fill_req)
        fill_inspect_calls = [
            call for call in solver_on.driver.execute_script.call_args_list
            if call.args and call.args[0] == m.AISolver._HAS_REQUIRED_IMAGE_JS
        ]
        self.assertEqual(len(fill_inspect_calls), 0)
        self.assertEqual(solver_on.driver.execute_script.call_args_list[2].args[1], [shared_group, q1_el, q2_el])


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
