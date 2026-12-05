# -*- coding: utf-8 -*-
"""Offline unit tests for Issue #82 (banked-cloze choice splitting, fast element lookup, stop check, and video->next->questions flow)."""
from __future__ import annotations

import threading
import unittest
from unittest import mock

from selenium.common.exceptions import NoSuchElementException

import UnipusAI_Helper as helper


class _FakeElement:
    def __init__(
        self,
        *,
        tag_name: str = "div",
        text: str = "",
        cls: str = "",
        attrs=None,
        displayed: bool = True,
        children=None,
        parent=None,
    ):
        self.tag_name = tag_name
        self.text = text
        self._attrs = dict(attrs or {})
        if cls:
            self._attrs["class"] = cls
        self._displayed = displayed
        self._children = dict(children or {})
        self._parent = parent

    def get_attribute(self, name):
        return self._attrs.get(name)

    def is_displayed(self):
        return self._displayed

    def is_enabled(self):
        return True

    def click(self):
        return None

    def find_elements(self, by, selector):
        return list(self._children.get(selector, []))

    def find_element(self, by, selector):
        if selector == ".." and self._parent is not None:
            return self._parent
        if "ancestor-or-self" in selector and self._parent is not None:
            return self._parent
        items = self._children.get(selector, [])
        if not items:
            raise NoSuchElementException(selector)
        return items[0]


class _FakeDriver:
    def __init__(self, children=None):
        self._children = dict(children or {})

    def find_elements(self, by, selector):
        return list(self._children.get(selector, []))

    def find_element(self, by, selector):
        items = self._children.get(selector, [])
        if not items:
            raise NoSuchElementException(selector)
        return items[0]

    def execute_script(self, script, *args):
        if "getComputedStyle" in script:
            return "block"
        if "scrollIntoView" in script:
            return None
        return ""


class SafeFindElementTests(unittest.TestCase):
    def test_safe_find_element_defaults_to_immediate_lookup_without_wait(self):
        target = _FakeElement(text="word", displayed=True)
        parent = _FakeElement(children={".content": [target]})

        with mock.patch.object(helper, "WebDriverWait", side_effect=AssertionError("should not wait")):
            found = helper.WebDriverHelper.safe_find_element(
                driver=None,
                selectors=[".component-htmlview.content", "div.html-view[class*='content']", ".html-view", ".content"],
                parent=parent,
            )
        self.assertIs(found, target)

    def test_safe_find_element_skips_hidden_and_returns_none_immediately_on_miss(self):
        hidden = _FakeElement(text="hidden", displayed=False)
        parent = _FakeElement(children={".content": [hidden]})

        with mock.patch.object(helper, "WebDriverWait", side_effect=AssertionError("should not wait")):
            found = helper.WebDriverHelper.safe_find_element(
                driver=None,
                selectors=[".missing", ".content"],
                parent=parent,
            )
        self.assertIsNone(found)


class BankedClozeChoiceTests(unittest.TestCase):
    def _build_banked_cloze_reply(self, idx: int) -> _FakeElement:
        options = []
        for offset in range(15):
            letter = chr(65 + offset)
            cap = _FakeElement(cls="caption", text=letter)
            content = _FakeElement(cls="content", text=f"word_{letter}")
            opt = _FakeElement(
                cls="option",
                children={
                    ".caption": [cap],
                    ".content": [content],
                },
            )
            options.append(opt)
        title = _FakeElement(tag_name="div", cls="component-htmlview ques-title", text=f"({idx})")
        block = _FakeElement(
            tag_name="div",
            cls="question-common-abs-banked-cloze",
            children={
                ".ques-title": [title],
                ".option-wrap .option, .option.isNotReview": options,
                ".option.isNotReview": [],
                "div.option": options,
            },
        )
        reply = _FakeElement(
            tag_name="div",
            cls="question-common-abs-reply",
            children={
                ".question-common-abs-choice, .question-common-abs-banked-cloze": [block],
            },
        )
        block._parent = reply
        return reply, block

    def test_parser_splits_10_banked_cloze_blocks_and_aligns_official_answers(self):
        pairs = [self._build_banked_cloze_reply(i) for i in range(1, 11)]
        replies = [p[0] for p in pairs]
        blocks = [p[1] for p in pairs]
        driver = _FakeDriver(
            children={
                ".question-common-abs-reply > .question-common-abs-choice, "
                ".question-common-abs-reply > .question-common-abs-banked-cloze": blocks,
            }
        )
        parser = helper.QuestionParser(driver)
        questions, _ = parser.parse_all()
        self.assertEqual(len(questions), 10)
        for idx, q in enumerate(questions, 1):
            self.assertEqual(q.q_type, helper.QuestionType.SINGLE_CHOICE)
            self.assertEqual(q.text, f"({idx})")
            self.assertEqual([o.letter for o in q.options], [chr(65 + k) for k in range(15)])

        solver = object.__new__(helper.AISolver)
        solver.executor = helper.AnswerExecutor(driver)
        values = [[letter] for letter in ["N", "H", "L", "E", "A", "G", "B", "C", "J", "F"]]
        converted = solver._answer_api_convert(questions, values)
        self.assertEqual(converted, ["N", "H", "L", "E", "A", "G", "B", "C", "J", "F"])

    def test_parser_respects_stop_requested(self):
        stop_event = threading.Event()
        stop_event.set()
        reply, block = self._build_banked_cloze_reply(1)
        driver = _FakeDriver()
        parser = helper.QuestionParser(driver, stop_requested=stop_event)

        with mock.patch.object(parser, "_find_containers", return_value=[reply]):
            questions, _ = parser.parse_all()
        self.assertEqual(questions, [])
        self.assertIsNone(parser._parse_single(block, 1))

    def test_video_and_discussion_strategies_reject_banked_cloze_block(self):
        _, block = self._build_banked_cloze_reply(1)
        container = _FakeElement(
            children={
                "video": [_FakeElement(tag_name="video")],
                ".question-common-abs-choice:not(.popupBox *), "
                ".question-common-abs-banked-cloze:not(.popupBox *), "
                ".question-inputbox:not(.popupBox *), "
                ".option-wrap:not(.popupBox *), "
                ".fe-scoop": [block],
                ".discussion-course-page-sdk": [_FakeElement()],
                ".question-common-abs-banked-cloze": [block],
            }
        )
        self.assertFalse(helper.VideoStrategy().can_parse(container, driver=None))
        self.assertFalse(helper.DiscussionBoardStrategy().can_parse(container, driver=None))

    def test_find_containers_ignores_video_box_when_enclosing_layout_container_has_fe_scoop(self):
        scoop = _FakeElement(cls="fe-scoop")
        layout_scope = _FakeElement(
            cls="layout-container",
            children={
                ".question-common-abs-choice, .question-common-abs-banked-cloze, "
                ".question-inputbox, .option, .fe-scoop, textarea, input[type=\"text\"], "
                ".scoop-select-wrapper": [scoop],
            },
        )
        video_box = _FakeElement(cls="video-box")
        video_box._parent = layout_scope
        layout_container = _FakeElement(
            cls="layout-container",
            children={
                '.question-inputbox, .option, .fe-scoop, textarea': [scoop],
            },
        )
        driver = _FakeDriver(
            children={
                ".video-box": [video_box],
                ".layout-container": [layout_container],
            }
        )
        parser = helper.QuestionParser(driver)
        with mock.patch.object(helper, "has_visible_dropdown", return_value=False):
            containers = parser._find_containers()
        self.assertEqual(containers, [layout_container])


class VideoThenNextPageQuestionsTests(unittest.TestCase):
    def _make_solver(self, driver):
        solver = object.__new__(helper.AISolver)
        solver.driver = driver
        solver.stop_requested = threading.Event()
        solver.processed_hashes = set()
        solver.config = mock.MagicMock(api_key="", base_url="", model="", skip_record_mode="never")
        solver.ai_client = mock.MagicMock()
        solver.ai_client.material_messages = []
        solver.prompt_builder = mock.MagicMock()
        solver.prompt_builder.build.return_value = "prompt"
        solver._retry_hint = ""
        solver.executor = mock.MagicMock()
        solver.executor.execute.return_value = True
        solver.executor.submit.return_value = True
        solver.parser = mock.MagicMock()
        solver.parser.incomplete = False
        solver.answer_api = None
        solver._last_tab_outcome = ""
        solver._last_question_types = set()
        solver._is_publish_page = mock.MagicMock(return_value=False)
        solver._generate_content_hash_from_direction = mock.MagicMock(return_value="dirhash")
        solver._answer_api_reset_tab = mock.MagicMock()
        solver._is_skipped_record_only_page = mock.MagicMock(return_value=False)
        solver._answer_api_covers_current_page = mock.MagicMock(return_value=False)
        solver._has_video_on_page = mock.MagicMock(return_value=False)
        solver._has_audio_on_page = mock.MagicMock(return_value=False)
        solver._preprocess_video_if_needed = mock.MagicMock(return_value=True)
        solver._preprocess_audio_if_needed = mock.MagicMock(return_value=True)
        solver._harvest_vocabulary = mock.MagicMock()
        solver._skip_record_mode = mock.MagicMock(return_value="never")
        solver._ai_available = mock.MagicMock(return_value=True)
        solver._ensure_reading_context_for_ai = mock.MagicMock(return_value=False)
        solver._needs_vocabulary = mock.MagicMock(return_value=False)
        solver._extract_passage = mock.MagicMock(return_value="")
        solver._question_screenshot = mock.MagicMock(return_value=None)
        solver._requires_image_context = mock.MagicMock(return_value=False)
        solver._wait_for_submit_complete = mock.MagicMock(return_value=True)
        solver._answer_api_report = mock.MagicMock()
        solver._accuracy_controller = mock.MagicMock()
        solver._accuracy_controller.return_value.apply_to_items.side_effect = (
            lambda items, enforce_submit_floor=False: ([ans for _, ans in items], [])
        )
        return solver

    def test_video_page_with_next_button_continues_to_questions_and_submits(self):
        driver = _FakeDriver()
        solver = self._make_solver(driver)
        video_q = helper.Question(number=1, text="视频观看页面", q_type=helper.QuestionType.VIDEO, element=None)
        fill_q = helper.Question(
            number=1,
            text="填空题（共2个空）",
            q_type=helper.QuestionType.FILL_IN,
            element=None,
            inputs=[_FakeElement(tag_name="input"), _FakeElement(tag_name="input")],
        )
        solver.parser.parse_all.side_effect = [([video_q], ""), ([fill_q], "")]
        video_handler = mock.MagicMock()
        video_handler.can_handle.side_effect = lambda q: q.q_type == helper.QuestionType.VIDEO
        video_handler.handle.return_value = True
        solver.content_handlers = [video_handler]

        next_btn = _FakeElement(tag_name="a", text="下一步")
        solver._find_next_question_button = mock.MagicMock(side_effect=[next_btn, next_btn, None])
        solver._wait_for_content_change = mock.MagicMock(return_value=True)
        solver.ai_client.ask.return_value = "1.T 2.F"

        with mock.patch.object(helper.WebDriverHelper, "safe_click", return_value=True) as click_mock, \
                mock.patch.object(helper, "_dismiss_known_info_overlays"), \
                mock.patch.object(helper, "_install_submit_network_hook"):
            ok = solver._process_current_tab_content("ch", "Viewing", 0, 0)

        self.assertTrue(ok)
        video_handler.handle.assert_called_once_with(video_q)
        click_mock.assert_called_once_with(driver, next_btn)
        solver.executor.execute.assert_called_once_with(fill_q, "1.T 2.F")
        solver.executor.submit.assert_called_once()

    def test_standalone_video_page_without_next_button_still_completes_early(self):
        driver = _FakeDriver()
        solver = self._make_solver(driver)
        video_q = helper.Question(number=1, text="视频观看页面", q_type=helper.QuestionType.VIDEO, element=None)
        solver.parser.parse_all.return_value = ([video_q], "")
        video_handler = mock.MagicMock()
        video_handler.can_handle.side_effect = lambda q: q.q_type == helper.QuestionType.VIDEO
        video_handler.handle.return_value = True
        solver.content_handlers = [video_handler]
        solver._find_next_question_button = mock.MagicMock(return_value=None)

        ok = solver._process_current_tab_content("ch", "Setting the scene", 0, 0)
        self.assertTrue(ok)
        video_handler.handle.assert_called_once_with(video_q)
        solver.executor.submit.assert_not_called()

    def test_find_next_question_button_recognizes_xiayibu(self):
        xiayibu = _FakeElement(tag_name="a", text="下一步")
        driver = _FakeDriver(children={"a.btn": [xiayibu]})
        solver = object.__new__(helper.AISolver)
        solver.driver = driver
        self.assertIs(solver._find_next_question_button(), xiayibu)


if __name__ == "__main__":
    unittest.main()
