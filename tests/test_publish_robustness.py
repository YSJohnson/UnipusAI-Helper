# -*- coding: utf-8 -*-
"""新版 ipublish 题组识别的回归用例：静默成功与范围为空。"""
from __future__ import annotations

import contextlib
import io
import json
import unittest
from collections import Counter
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import UnipusAI_Helper as helper
from UnipusAI_Helper import AISolver, PublishQuestionParser

from selenium.common.exceptions import NoSuchElementException

DEBUG_DOM = Path(__file__).resolve().parents[1] / '.debug_dom'

GROUP_SELECTOR = '[data-ipublish-question-group-type]'
CONTAINER_SELECTOR = '[class*="i-question_i-question-container"]'


class FakeElement:
    def __init__(self, attrs=None, text='', children=None, displayed=True,
                 fail_selectors=()):
        self.attrs = dict(attrs or {})
        self.text = text
        self.children = {key: list(value) for key, value in (children or {}).items()}
        self.displayed = displayed
        self.fail_selectors = set(fail_selectors)
        self.clicks = 0

    def get_attribute(self, name):
        return self.attrs.get(name)

    def is_displayed(self):
        return self.displayed

    def find_elements(self, _by, selector):
        if selector in self.fail_selectors:
            raise RuntimeError(f'selector failed: {selector}')
        return list(self.children.get(selector, []))

    def find_element(self, _by, selector):
        items = self.find_elements(_by, selector)
        if not items:
            raise NoSuchElementException(selector)
        return items[0]

    def click(self):
        self.clicks += 1


class FakeDriver:
    def __init__(self, elements=None, orphans=None):
        self.elements = list(elements or [])
        self.orphans = list(orphans or [])

    def find_elements(self, _by, selector):
        if selector == GROUP_SELECTOR:
            return [el for el in self.elements
                    if 'data-ipublish-question-group-type' in el.attrs]
        if selector == CONTAINER_SELECTOR:
            return list(self.elements)
        if selector == '[data-question-id]':
            return list(self.orphans)
        return []

    def execute_script(self, *_args, **_kwargs):
        return ''

    def execute_async_script(self, *_args, **_kwargs):
        return None


class Quiet(unittest.TestCase):
    def setUp(self):
        capture = contextlib.redirect_stdout(io.StringIO())
        self.stdout = capture.__enter__()
        self.addCleanup(capture.__exit__, None, None, None)


class SnapshotGroupRecognitionTests(Quiet):
    """用 .debug_dom 的真实快照做基线：改动后识别数量不得少于改动前。"""

    def _load(self, name):
        path = DEBUG_DOM / name
        if not path.exists():
            self.skipTest(f'缺少快照 {path}')
        data = json.loads(path.read_text(encoding='utf-8'))
        elements = [
            FakeElement(attrs=group.get('group_attrs') or {},
                        text=group.get('group_type') or '')
            for group in data.get('groups', [])
        ]
        return data, elements

    def _assert_not_less_than_baseline(self, filename):
        data, elements = self._load(filename)
        parser = PublishQuestionParser(FakeDriver(elements))
        groups = parser.collect_groups()
        baseline_count = int(data.get('group_count') or len(elements))
        baseline_types = Counter(
            group.get('group_type') for group in data.get('groups', []))
        actual_types = Counter(state['type'] for state in groups)
        # 基线写死：只允许新逻辑多认出，不允许少认出
        self.assertGreaterEqual(len(groups), baseline_count)
        for group_type, count in baseline_types.items():
            self.assertGreaterEqual(actual_types[group_type], count,
                                    f'{group_type} 识别数量少于基线')
        self.assertEqual(parser.missing_group_type_count, 0)

    def test_multi_choice_snapshot_keeps_three_groups(self):
        self._assert_not_less_than_baseline(
            'unit2_activity2_multi_choice_group_groups.json')

    def test_upload_page_snapshot_keeps_all_groups(self):
        self._assert_not_less_than_baseline(
            'unit2_where_knowledge_multi_media_upload_group_groups.json')


class SilentSuccessGuardTests(Quiet):
    def _solver(self, parser):
        solver = object.__new__(AISolver)
        solver.driver = FakeDriver()
        solver.publish_parser = parser
        solver.publish_executor = SimpleNamespace(dismiss_rules_popup=lambda: False)
        solver.ai_client = mock.MagicMock()
        solver._publish_diag_reset()
        return solver

    def _run(self, solver):
        with mock.patch('UnipusAI_Helper.PublishFrameContext') as ctx:
            ctx.return_value.__enter__.return_value = SimpleNamespace(entered=True)
            return solver._publish_process_next_group()

    def test_container_without_type_is_blocked_and_warned(self):
        container = FakeElement(
            attrs={'class': 'i-question_i-question-container__abc'},
            children={
                '[class*="strongListView"]': [FakeElement(text='A')],
            },
        )
        parser = PublishQuestionParser(FakeDriver([container]))
        solver = self._solver(parser)
        self.assertEqual(self._run(solver), 'blocked_unrecognized')
        output = self.stdout.getvalue()
        self.assertIn('检测到 1 个题组容器', output)
        self.assertIn('类型无法识别', output)
        self.assertIn('选项节点=有', output)

    def test_question_nodes_without_group_container_are_blocked(self):
        orphan = FakeElement(
            attrs={'data-question-id': 'q1'},
            children={'[role="radio"]': [FakeElement(text='A')]},
        )
        parser = PublishQuestionParser(FakeDriver(orphans=[orphan]))
        solver = self._solver(parser)
        self.assertEqual(self._run(solver), 'blocked_unrecognized')
        self.assertIn('检测到 1 个题组容器', self.stdout.getvalue())

    def test_partial_recognized_groups_still_mark_unconfirmed(self):
        parser = mock.MagicMock()
        parser.collect_groups.return_value = [
            {'element': FakeElement(), 'type': 'rich_text_read_group', 'kind': 'skip'}
        ]
        parser.missing_group_type_count = 1
        parser.group_type_unknown_count = 0
        parser.group_container_total = 2
        parser.unrecognized_containers = [{
            'reason': '属性缺失', 'type': '', 'class': 'i-question_i-question-container__x',
            'has_options': True, 'text': 'sample'}]
        parser.collect_passages.return_value = []
        solver = self._solver(parser)
        solver._publish_scoped_groups = lambda groups: groups
        self.assertEqual(self._run(solver), 'done')
        self.assertTrue(solver._publish_unrecognized_seen)
        self.assertIn('检测到 2 个题组容器', self.stdout.getvalue())

    def test_body_only_page_is_completable(self):
        parser = PublishQuestionParser(FakeDriver([]))
        solver = self._solver(parser)
        solver._publish_frame_body_rendered = lambda: True
        self.assertEqual(self._run(solver), 'done')
        self.assertIn('正文已渲染，但页面里没有任何题组', self.stdout.getvalue())

    def test_unrendered_page_returns_retry(self):
        parser = PublishQuestionParser(FakeDriver([]))
        solver = self._solver(parser)
        solver._publish_frame_body_rendered = lambda: False
        self.assertEqual(self._run(solver), 'retry')

    def test_scope_empty_on_non_reading_task_is_blocked(self):
        element = FakeElement()
        parser = mock.MagicMock()
        parser.collect_groups.return_value = [
            {'element': element, 'type': 'single_choice_group', 'kind': 'choice'}
        ]
        parser.missing_group_type_count = 0
        parser.group_type_unknown_count = 0
        parser.group_container_total = 1
        parser.describe_container.return_value = {
            'class': '', 'has_options': True, 'text': '', 'reason': '', 'type': ''}
        solver = self._solver(parser)
        solver._current_publish_task_name = 'Vocabulary'
        solver._publish_scoped_groups = lambda groups: []
        solver._publish_recover_scope = lambda groups: []
        self.assertEqual(self._run(solver), 'blocked_scope')


if __name__ == '__main__':
    unittest.main()
