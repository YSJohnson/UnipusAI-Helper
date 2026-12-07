# -*- coding: utf-8 -*-
"""新版 ipublish 题组识别的回归用例：静默成功与范围为空。"""
from __future__ import annotations

import contextlib
import io
import json
import re
import unittest
from collections import Counter
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import UnipusAI_Helper as helper
from UnipusAI_Helper import AISolver, PublishQuestionParser

from selenium.common.exceptions import NoSuchElementException

FIXTURES = Path(__file__).resolve().parents[1] / 'tests' / 'fixtures'

GROUP_SELECTOR = '[data-ipublish-question-group-type]'
CONTAINER_SELECTOR = '[class*="i-question_i-question-container"]'

# 基线写死：fixture 识别数量与类型分布不得低于真机快照的识别结果
SNAPSHOT_BASELINES = {
    'publish_multi_choice_groups.json': (
        3,
        {'discussion_group': 2, 'multi_choice_group': 1},
    ),
    'publish_mixed_types_groups.json': (
        16,
        {
            'discussion_group': 4,
            'multi_choice_group': 2,
            'rich_text_read_group': 2,
            'fill_blanks_group': 2,
            'translation_group': 2,
            'fill_blanks_dropdown_group': 1,
            'short_answer_group': 1,
            'single_choice_group': 1,
            'fill_blanks_choice_group': 1,
        },
    ),
}


class FakeElement:
    def __init__(self, attrs=None, text='', children=None, displayed=True,
                 fail_selectors=(), tag='div', dom_children=None):
        self.attrs = dict(attrs or {})
        self.text = text
        self.children = {key: list(value) for key, value in (children or {}).items()}
        self.displayed = displayed
        self.fail_selectors = set(fail_selectors)
        self.tag = tag
        self.dom_children = list(dom_children or [])
        self.clicks = 0

    def get_attribute(self, name):
        return self.attrs.get(name)

    def is_displayed(self):
        return self.displayed

    def find_elements(self, _by, selector):
        if selector in self.fail_selectors:
            raise RuntimeError(f'selector failed: {selector}')
        if selector in self.children:
            return list(self.children[selector])
        matches = []
        for child in self.dom_children:
            if child.matches(selector):
                matches.append(child)
            matches.extend(child.find_elements(_by, selector))
        return matches

    def matches(self, selector):
        """只支持 fixture 用到的 CSS 子集：tag、[attr]、[attr="v"]、[attr*="v"]。"""
        tag_match = re.match(r'^([a-zA-Z][\w-]*)', selector)
        if tag_match:
            if self.tag != tag_match.group(1).lower():
                return False
            selector = selector[tag_match.end():]
            if not selector.strip():
                return True
        conditions = re.findall(r'\[([^\]]+)\]', selector)
        if not conditions:
            return False
        for condition in conditions:
            if '*=' in condition:
                name, expected = condition.split('*=', 1)
                expected = expected.strip().strip('"\'')
                actual = self.attrs.get(name.strip()) or ''
                if expected not in actual:
                    return False
            elif '=' in condition:
                name, expected = condition.split('=', 1)
                expected = expected.strip().strip('"\'')
                if (self.attrs.get(name.strip()) or '') != expected:
                    return False
            elif self.attrs.get(condition.strip()) is None:
                return False
        return True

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


def _build_element(node):
    return FakeElement(
        attrs=node.get('attrs') or {},
        tag=node.get('tag') or 'div',
        dom_children=[_build_element(child) for child in node.get('children') or []],
    )


class SolverHelpers:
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


class SnapshotGroupRecognitionTests(SolverHelpers, Quiet):
    """用仓库内脱敏 fixture 做基线：改动后识别数量不得少于真机快照。"""

    def _load(self, name):
        path = FIXTURES / name
        data = json.loads(path.read_text(encoding='utf-8'))
        return data, [_build_element(node) for node in data['containers']]

    def _assert_not_less_than_baseline(self, filename):
        expected_count, baseline_types = SNAPSHOT_BASELINES[filename]
        _, elements = self._load(filename)
        parser = PublishQuestionParser(FakeDriver(elements))
        groups = parser.collect_groups()
        actual_types = Counter(state['type'] for state in groups)
        # 基线写死：只允许新逻辑多认出，不允许少认出
        self.assertGreaterEqual(len(groups), expected_count)
        for group_type, count in baseline_types.items():
            self.assertGreaterEqual(actual_types[group_type], count,
                                    f'{group_type} 识别数量少于基线')
        self.assertEqual(parser.missing_group_type_count, 0)

    def test_multi_choice_snapshot_keeps_three_groups(self):
        self._assert_not_less_than_baseline(
            'publish_multi_choice_groups.json')

    def test_upload_page_snapshot_keeps_all_groups(self):
        self._assert_not_less_than_baseline(
            'publish_mixed_types_groups.json')

    def test_fixture_container_without_type_is_blocked(self):
        _, elements = self._load('publish_multi_choice_groups.json')
        target = next(el for el in elements
                      if el.attrs.get('data-ipublish-question-group-type')
                      == 'multi_choice_group')
        # 只在内存里摘掉类型属性，模拟模板改名/丢属性，不另存 fixture
        target.attrs.pop('data-ipublish-question-group-type')
        parser = PublishQuestionParser(FakeDriver([target]))
        self.assertEqual(parser.collect_groups(), [])
        self.assertEqual(parser.missing_group_type_count, 1)
        self.assertEqual(parser.group_type_unknown_count, 0)
        solver = self._solver(parser)
        self.assertEqual(self._run(solver), 'blocked_unrecognized')
        self.assertTrue(solver._publish_diag.get('group_type_unrecognized'))


class SilentSuccessGuardTests(SolverHelpers, Quiet):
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

    def test_scope_empty_on_text_only_task_is_not_blocked(self):
        # 实跑日志：Key facts about China / Vocabulary 的范围 0 属于纯正文/讨论任务，
        # 页面其它分节的题组不应连坐判未确认
        element = FakeElement()
        parser = mock.MagicMock()
        parser.collect_groups.return_value = [
            {'element': element, 'type': 'single_choice_group', 'kind': 'choice'}
        ]
        parser.missing_group_type_count = 0
        parser.group_type_unknown_count = 0
        parser.group_container_total = 1
        parser.unrecognized_containers = []
        parser.collect_passages.return_value = []
        solver = self._solver(parser)
        solver._current_publish_task_name = 'Key facts about China'
        solver._current_tab = {
            '_leaf_nodes': [{'nodeId': 'u3g211', 'tabType': 'text'}]}
        solver._publish_scoped_groups = lambda groups: []
        solver._publish_recover_scope = lambda groups: []
        self.assertEqual(self._run(solver), 'done')

    def test_scope_empty_after_reading_is_allowed(self):
        # 当前任务已完成正文/音视频时，隔壁小节的题组不能连坐判失败
        element = FakeElement()
        parser = mock.MagicMock()
        parser.collect_groups.return_value = [
            {'element': element, 'type': 'single_choice_group', 'kind': 'choice'}
        ]
        parser.missing_group_type_count = 0
        parser.group_type_unknown_count = 0
        parser.group_container_total = 1
        parser.unrecognized_containers = []
        parser.collect_passages.return_value = []
        solver = self._solver(parser)
        solver._publish_task_reading_done = True
        solver._publish_task_media_done = False
        solver._publish_scoped_groups = lambda groups: []
        solver._publish_recover_scope = lambda groups: []
        self.assertEqual(self._run(solver), 'done')

    def test_unrecognized_container_outside_scope_does_not_block(self):
        current = FakeElement()
        outside_a = FakeElement()
        outside_b = FakeElement()
        parser = mock.MagicMock()
        parser.collect_groups.return_value = []
        parser.missing_group_type_count = 2
        parser.group_type_unknown_count = 0
        parser.group_container_total = 2
        parser.unrecognized_containers = [
            {'element': outside_a, 'reason': '属性缺失', 'type': '',
             'class': '', 'has_options': True, 'text': ''},
            {'element': outside_b, 'reason': '属性缺失', 'type': '',
             'class': '', 'has_options': True, 'text': ''},
        ]
        solver = self._solver(parser)
        solver._publish_scoped_groups = lambda groups: [
            item for item in groups if item['element'] is current]
        solver._publish_frame_body_rendered = lambda: True
        self.assertEqual(self._run(solver), 'done')
        self.assertFalse(solver._publish_diag.get('group_type_unrecognized'))

    def test_unknown_kind_uses_question_type_fallback(self):
        element = FakeElement()
        parser = mock.MagicMock()
        parser.collect_groups.return_value = [
            {'element': element, 'type': 'new_group_type', 'kind': 'unknown'}
        ]
        parser.missing_group_type_count = 0
        parser.group_type_unknown_count = 1
        parser.group_container_total = 1
        parser.unrecognized_containers = []
        parser.collect_passages.return_value = []
        parser.group_submitted.return_value = False
        parser.parse_group.return_value = [object()]
        parser._kind_from_questions.return_value = 'choice'
        parser.group_key.return_value = 'k1'
        solver = self._solver(parser)
        solver._publish_processed_groups = set()
        solver._publish_scoped_groups = lambda groups: groups
        solver._publish_answer_group = mock.MagicMock(return_value='submitted')
        self.assertEqual(self._run(solver), 'answered')
        solver._publish_answer_group.assert_called_once()

    def test_unknown_kind_without_any_subquestion_is_unrecognized(self):
        element = FakeElement()
        parser = mock.MagicMock()
        parser.collect_groups.return_value = [
            {'element': element, 'type': 'new_group_type', 'kind': 'unknown'}
        ]
        parser.missing_group_type_count = 0
        parser.group_type_unknown_count = 1
        parser.group_container_total = 1
        parser.unrecognized_containers = []
        parser.collect_passages.return_value = []
        parser.group_submitted.return_value = False
        parser.parse_group.return_value = []
        parser.describe_container.return_value = {
            'class': '', 'has_options': False, 'text': '', 'reason': '未知值', 'type': 'new_group_type'}
        solver = self._solver(parser)
        solver._publish_processed_groups = set()
        solver._publish_scoped_groups = lambda groups: groups
        self.assertEqual(self._run(solver), 'done')
        self.assertTrue(solver._publish_unrecognized_seen)


if __name__ == '__main__':
    unittest.main()
