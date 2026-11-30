# -*- coding: utf-8 -*-
"""Offline unit tests for PR #84 (parser, TF normalization, CSS selected state, catalog, executor, QML)."""
from __future__ import annotations

import threading
import types
import unittest
from pathlib import Path
from unittest import mock

from selenium.common.exceptions import NoSuchElementException, StaleElementReferenceException

import UnipusAI_Helper as helper
from unipus_helper.accuracy_control import AccuracyController, _normalize_tf
from unipus_helper.course_catalog import select_course_unit
from unipus_helper.record_skip import is_follow_aloud_question


class _FakeElement:
    def __init__(
        self,
        *,
        text: str = "",
        attrs=None,
        displayed: bool = True,
        children=None,
        click_exc=None,
    ):
        self.text = text
        self._attrs = dict(attrs or {})
        self._displayed = displayed
        self._children = dict(children or {})
        self._click_exc = click_exc
        self.clicks = 0

    def get_attribute(self, name):
        return self._attrs.get(name)

    def is_displayed(self):
        return self._displayed

    def click(self):
        if self._click_exc is not None:
            raise self._click_exc
        self.clicks += 1

    def find_elements(self, by, selector):
        return list(self._children.get(selector, []))

    def find_element(self, by, selector):
        items = self._children.get(selector, [])
        if not items:
            raise NoSuchElementException(selector)
        return items[0]


class NormalizeTrueFalseTests(unittest.TestCase):
    def test_preserves_newlines_and_tabs_and_parses_labeled_multiline(self):
        self.assertEqual(_normalize_tf("解析：干扰项是错误的\n答案：T"), "T")
        self.assertEqual(_normalize_tf("解析：这句话是正确的\nAnswer: False"), "F")
        self.assertEqual(_normalize_tf("It is\ttrue"), "T")
        self.assertEqual(_normalize_tf("It is\tnot\ttrue"), "F")

    def test_leading_answer_takes_precedence_over_parenthetical_note(self):
        self.assertEqual(_normalize_tf("True (not false)"), "T")
        self.assertEqual(_normalize_tf("False (not true)"), "F")
        self.assertEqual(_normalize_tf("正确（不是错误）"), "T")
        self.assertEqual(_normalize_tf("错误（并非正确）"), "F")

    def test_negation_and_invisible_zero_width_chars(self):
        for raw, expected in [
            ("不正确", "F"),
            ("并非正确", "F"),
            ("不是完全正确", "F"),
            ("Not true", "F"),
            ("It isn't true", "F"),
            ("untrue", "F"),
            ("incorrect", "F"),
            ("\ufeff\u200bT", "T"),
            ("\x00\u200b1. 正确", "T"),
            ("(2) F", "F"),
        ]:
            with self.subTest(raw=raw):
                self.assertEqual(_normalize_tf(raw), expected)


class SelectedCssClassesTests(unittest.TestCase):
    def test_sele_active_without_include_active_still_matches_sele(self):
        self.assertTrue(
            helper._is_selected_css_classes(
                "strongItem_seleActive__abc",
                include_active=False,
                include_sele_token=True,
            )
        )

    def test_standalone_select_token_and_negations(self):
        self.assertTrue(
            helper._is_selected_css_classes(
                "answer_option_select__xxx",
                include_active=True,
                include_select_token=True,
            )
        )
        self.assertTrue(
            helper._is_selected_css_classes(
                "strongItem_select__xxx",
                include_active=False,
                include_sele_token=True,
            )
        )
        for neg in (
            "option-unselected",
            "option-deselected",
            "not-selected",
            "non_selected",
            "item-selectable",
            "item-noselect",
            "option-inactive",
            "selectItem",
            "selectItem__abc",
            "selectOption",
            "ant-select-selector",
            "scoop-select-wrapper",
        ):
            with self.subTest(neg=neg):
                self.assertFalse(
                    helper._is_selected_css_classes(
                        neg,
                        include_active=True,
                        include_sele_token=True,
                        include_select_token=True,
                    )
                )

    def test_active_only_matches_when_enabled(self):
        self.assertFalse(helper._is_selected_css_classes("item-active", include_active=False))
        self.assertTrue(helper._is_selected_css_classes("item-active", include_active=True))


class CourseCatalogSelectUnitTests(unittest.TestCase):
    def test_non_dict_state_resets_stability_and_returns_false(self):
        driver = mock.MagicMock()
        target = mock.MagicMock()
        driver.find_elements.return_value = []
        # Initial before snapshot is None; poll sequence returns truthy non-dict then valid dict
        states = [
            None,          # before
            "not-a-dict",  # poll 1 (must NOT be treated as True!)
            None,          # poll 2
            {"active": True, "ready": True, "linked": True, "signature": "u2"},
        ]
        driver.execute_script.side_effect = (
            lambda script, *args: None if "click()" in script else states.pop(0)
        )
        with mock.patch("unipus_helper.course_catalog._wait_unit_statuses_settled"):
            select_course_unit(driver, target, timeout=2.0)
        self.assertEqual(states, [])


class MatchingLettersParserTests(unittest.TestCase):
    def test_compact_colon_ideographic_and_answer_prefix_formats(self):
        pool = list("ABCDEFGH")
        self.assertEqual(
            helper.AnswerExecutor._parse_matching_letters("ABCD", 4, pool),
            ["A", "B", "C", "D"],
        )
        self.assertEqual(
            helper.AnswerExecutor._parse_matching_letters("1. A：说明\n2. B：说明", 2, pool),
            ["A", "B"],
        )
        self.assertEqual(
            helper.AnswerExecutor._parse_matching_letters("1.A、2.B、3.C", 3, pool),
            ["A", "B", "C"],
        )
        self.assertEqual(
            helper.AnswerExecutor._parse_matching_letters("Answer: A, B, C", 3, pool),
            ["A", "B", "C"],
        )
        self.assertEqual(
            helper.AnswerExecutor._parse_matching_letters("答案：B, D, A", 3, pool),
            ["B", "D", "A"],
        )

    def test_rejects_english_article_and_prose_false_positives(self):
        pool = list("ABCDEFGH")
        self.assertEqual(
            helper.AnswerExecutor._parse_matching_letters(
                "1. a big house\n2. an old bridge", 2, pool
            ),
            [],
        )
        self.assertEqual(
            helper.AnswerExecutor._parse_matching_letters(
                "This is a good example.", 1, pool
            ),
            [],
        )
        self.assertEqual(
            helper.AnswerExecutor._parse_matching_letters("1. a\n2. b", 2, pool),
            ["A", "B"],
        )


class PublishFrameContextTests(unittest.TestCase):
    def _make_driver(self):
        class _FakeDriver:
            def __init__(self):
                self.in_iframe = False
                self.resets = 0
                self.frame_switches = 0
                self.fail_js = False
                self.switch_to = self

            def default_content(self):
                self.in_iframe = False
                self.resets += 1

            def frame(self, _frame):
                self.in_iframe = True
                self.frame_switches += 1

            def execute_script(self, script, *args):
                if self.fail_js:
                    raise RuntimeError("driver dead")
                if "window !== window.top" in script:
                    return self.in_iframe
                return None

        return _FakeDriver()

    def test_per_driver_isolation_and_nested_reentry(self):
        d1 = self._make_driver()
        d2 = self._make_driver()
        with mock.patch.object(helper.PublishPlayer, "find_frame", return_value=object()):
            with helper.PublishFrameContext(d1) as c1:
                self.assertTrue(c1.entered)
                self.assertTrue(d1.in_iframe)
                self.assertEqual(helper._get_publish_iframe_depth(d1), 1)
                self.assertEqual(helper._get_publish_iframe_depth(d2), 0)

                # Independent second driver must enter cleanly on its own
                with helper.PublishFrameContext(d2) as c2:
                    self.assertTrue(c2.entered)
                    self.assertTrue(d2.in_iframe)
                    self.assertEqual(helper._get_publish_iframe_depth(d2), 1)
                self.assertFalse(d2.in_iframe)
                self.assertTrue(d1.in_iframe)

                # Nested context on d1 must NOT reset d1 on inner exit
                with helper.PublishFrameContext(d1) as inner:
                    self.assertTrue(inner.entered)
                    self.assertEqual(helper._get_publish_iframe_depth(d1), 2)
                self.assertTrue(d1.in_iframe)
                self.assertEqual(d1.resets, 0)
            self.assertFalse(d1.in_iframe)
            self.assertEqual(d1.resets, 1)

    def test_currently_in_iframe_returns_false_on_driver_exception(self):
        d = self._make_driver()
        d.in_iframe = True
        d.fail_js = True
        self.assertFalse(helper.PublishFrameContext._currently_in_iframe(d))

    def test_direct_enter_updates_depth_so_following_with_preserves_iframe(self):
        d = self._make_driver()
        with mock.patch.object(helper.PublishPlayer, "find_frame", return_value=object()):
            self.assertTrue(helper.PublishFrameContext(d).enter())
            self.assertEqual(helper._get_publish_iframe_depth(d), 1)
            with helper.PublishFrameContext(d) as nested:
                self.assertTrue(nested.entered)
                self.assertEqual(helper._get_publish_iframe_depth(d), 2)
            # Exiting nested context must keep d inside iframe
            self.assertTrue(d.in_iframe)
            self.assertEqual(helper._get_publish_iframe_depth(d), 1)
        helper.PublishPlayer.reset(d)
        self.assertEqual(helper._get_publish_iframe_depth(d), 0)

    def test_rejection_message_preserves_outer_nested_iframe_depth(self):
        d = self._make_driver()
        ex = helper.PublishAnswerExecutor(driver=d)
        with mock.patch.object(helper.PublishPlayer, "find_frame", return_value=object()):
            with helper.PublishFrameContext(d):
                with helper.PublishFrameContext(d):
                    self.assertEqual(helper._get_publish_iframe_depth(d), 2)
                    msg = ex.rejection_message()
                    self.assertEqual(msg, "")
                    self.assertTrue(d.in_iframe)
                    self.assertEqual(helper._get_publish_iframe_depth(d), 2)
                self.assertTrue(d.in_iframe)
                self.assertEqual(helper._get_publish_iframe_depth(d), 1)
            self.assertFalse(d.in_iframe)
            self.assertEqual(helper._get_publish_iframe_depth(d), 0)


class VocabularyDropdownAndHandlersTests(unittest.TestCase):
    def test_vocabulary_store_matches_polysemous_gloss_but_ignores_single_char(self):
        store = helper.VocabularyStore()
        store.add("abandon", "放弃；抛弃；沉溺于；放纵")
        store.add("single", "的")
        self.assertEqual(store.lookup("放弃"), "abandon")
        self.assertIsNone(store.lookup("我的"))

    def test_dropdown_placeholder_does_not_filter_real_verbs_select_or_choose(self):
        popup = _FakeElement(
            children={
                '[class*="optionItem"]': [
                    _FakeElement(text="请选择"),
                    _FakeElement(text="Please select"),
                    _FakeElement(text="select"),
                    _FakeElement(text="choose"),
                    _FakeElement(text="A"),
                ]
            }
        )
        ex = helper.PublishAnswerExecutor(driver=mock.MagicMock())
        with mock.patch.object(ex, "_visible_dropdown_popup", return_value=popup):
            opts = ex._dropdown_options_from_popup()
        self.assertEqual(opts, ["select", "choose", "A"])

    def test_discussion_board_stale_textarea_falls_through_to_query_selector(self):
        driver = mock.MagicMock()

        def exec_js(script, *args):
            if "document.body" in script:
                return "全部评论（5）"
            if args:
                raise StaleElementReferenceException("re-rendered after post")
            if "querySelector" in script:
                return True
            return False

        driver.execute_script.side_effect = exec_js
        handler = helper.DiscussionBoardHandler(driver, ai_client=None, stop_requested=threading.Event())
        self.assertTrue(handler._posted_successfully(before_count=5, textarea=object()))

    def test_discussion_board_returns_false_when_textarea_missing(self):
        handler = helper.DiscussionBoardHandler(mock.MagicMock(), ai_client=None, stop_requested=threading.Event())
        with mock.patch.object(handler, "_find_textarea", return_value=None):
            q = helper.Question(
                number=1, text="", q_type=helper.QuestionType.DISCUSSION_BOARD, element=_FakeElement()
            )
            self.assertFalse(handler.handle(q))

    def test_vocabulary_test_strategy_regex_and_selected_class(self):
        opt = _FakeElement(
            text="A. apple",
            attrs={"class": "option-item option-unselected"},
            children={
                helper.Selectors.OPTION_CAPTION[0]: [_FakeElement(text="A")],
            },
        )
        container = _FakeElement(
            children={
                helper.Selectors.QUESTION_TITLE[0]: [_FakeElement(text="Q1")],
                helper.Selectors.CHOICE_OPTIONS[0]: [opt],
            }
        )

        def _fast_find(driver, selectors, parent=None):
            ctx = parent or driver
            for sel in selectors:
                items = ctx.find_elements("css selector", sel)
                if items:
                    return items[0]
            return None

        with mock.patch.object(helper.WebDriverHelper, "safe_find_element", side_effect=_fast_find):
            q = helper.VocabularyTestStrategy().parse(container, driver=None, question_number=1)
        self.assertIsNotNone(q)
        self.assertEqual(len(q.options), 1)
        self.assertEqual(q.options[0].text, "apple")
        self.assertFalse(q.options[0].is_selected)

    def test_my_voice_text_strategy_collects_body_without_driver_dot_text(self):
        container = _FakeElement(text="Local prompt")
        driver = mock.MagicMock()
        driver.find_element.return_value = _FakeElement(text="Page body material")
        collected = helper.MyVoiceTextStrategy()._collect_page_text(container, driver)
        self.assertIn("Local prompt", collected)
        self.assertIn("Page body material", collected)

    def test_vocabulary_flashcard_parse_accepts_directions_kwarg(self):
        q = helper.VocabularyFlashcardStrategy().parse(
            _FakeElement(), driver=None, question_number=1, directions="Read aloud"
        )
        self.assertEqual(q.directions, "Read aloud")

    def test_match_to_option_handles_empty_and_single_char_options_safely(self):
        ex = helper.AnswerExecutor(driver=mock.MagicMock())
        self.assertIsNone(ex._match_to_option("   ", ["apple"], is_phrase_mode=False))
        self.assertIsNone(ex._match_to_option("apple", ["", "a"], is_phrase_mode=False))
        self.assertEqual(ex._match_to_option("apples", ["", "apple"], is_phrase_mode=False), "apples")

    def test_self_check_js_fallback_clicks_only_once(self):
        import inspect
        src = inspect.getsource(helper.SelfCheckHandler.handle)
        self.assertIn('self.driver.execute_script("arguments[0].click();", icon)', src)
        self.assertNotIn("dispatchEvent(new MouseEvent('click'", src)

    def test_fill_in_strategy_visible_helper_and_text_input_rows_guard(self):
        hidden = _FakeElement(displayed=False)
        shown = _FakeElement(displayed=True)
        self.assertFalse(helper._is_element_visible(None, hidden))
        self.assertTrue(helper._is_element_visible(None, shown))

        # Non-numeric rows attribute must not raise ValueError
        ta = _FakeElement(attrs={"rows": "auto"})
        container = _FakeElement(
            children={
                "textarea": [ta],
                ".fe-scoop, .question-common-abs-scoop": [object()],
            }
        )
        self.assertFalse(helper.TextInputStrategy().can_parse(container, driver=None))

    def test_oral_personal_state_without_url_is_subjective_not_follow_aloud(self):
        q = types.SimpleNamespace(
            q_type=helper.QuestionType.RECORD,
            record_items=[{"url": "", "text": "", "group_type": "oral_personal_state_group"}],
            needs_speech_script=True,
        )
        self.assertFalse(is_follow_aloud_question(q))
        # Non-dict malformed record item must not crash
        q_bad = types.SimpleNamespace(
            q_type=helper.QuestionType.RECORD,
            record_items=["bad-entry", {"url": "", "text": ""}],
            needs_speech_script=None,
        )
        self.assertFalse(is_follow_aloud_question(q_bad))

    def test_accuracy_controller_link_match_ignores_non_dict_entries(self):
        ctrl = AccuracyController(50.0, 50.0)
        q = helper.Question(
            number=1,
            text="Link match",
            q_type=helper.QuestionType.LINK_MATCH,
            element=_FakeElement(),
            link_items=[
                "malformed",
                {"side": "left", "letter": "A"},
                {"side": "left", "letter": "B"},
                {"side": "right", "number": 1},
            ],
        )
        state = ctrl._inspect_item(q, "1.A")
        self.assertIsNotNone(state)
        self.assertEqual(state["kind"], "link_match")

    def test_config_editor_qml_uses_sequences_list_for_standard_key(self):
        qml_path = Path(helper.__file__).resolve().parent / "unipus_helper" / "qml" / "ConfigEditor.qml"
        content = qml_path.read_text(encoding="utf-8")
        self.assertIn("sequences: [StandardKey.Save]", content)
        self.assertIn("sequences: [StandardKey.Close]", content)
        self.assertNotIn("sequence: StandardKey.Save", content)
        self.assertNotIn("sequence: StandardKey.Close", content)


if __name__ == "__main__":
    unittest.main()
