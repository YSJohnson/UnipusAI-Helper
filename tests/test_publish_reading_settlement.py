import contextlib
import io
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, call, patch

import UnipusAI_Helper as m


class _Node:
    def __init__(self, text='', visible=True):
        self.text = text
        self._visible = visible

    def get_attribute(self, name):
        if name == 'textContent':
            return self.text
        return ''

    def is_displayed(self):
        return self._visible


class _ReadDriver:
    """最小化阅读器 DOM：只实现本用例需要的 find_elements / execute_script。"""

    def __init__(self, nodes, entry=None, panel=None, toc=None, progress=None):
        self.nodes = list(nodes)
        self.entry = entry
        self.panel = panel
        self.toc = toc or {'found': False}
        self.progress = progress or []
        self.scrolled = []
        self.clicked = []
        self.scripts = []

    def find_elements(self, by, selector):
        if selector == m.AISolver.PUBLISH_READ_NODE_CSS:
            return list(self.nodes)
        if selector in (m.AISolver.PUBLISH_READ_INTENSIVE_ENTRY_CSS,
                        m.AISolver.PUBLISH_READ_INTENSIVE_ENTRY_FALLBACK_CSS):
            return [self.entry] if self.entry is not None else []
        if selector == m.AISolver.PUBLISH_READ_INTENSIVE_PANEL_CSS:
            return [self.panel] if self.panel is not None else []
        return []

    def execute_script(self, script, *args):
        self.scripts.append((script, args))
        if script.startswith('arguments[0].scrollIntoView'):
            self.scrolled.append(args[0])
            if getattr(self, 'fail_scroll', False):
                raise RuntimeError('scroll failed')
            return None
        if script == 'arguments[0].click();':
            self.clicked.append(args[0])
            if args[0] is self.entry:
                self.panel = _Node('精读面板', True)
            return None
        if 'data-marker-progress-node' in script:
            return list(self.progress)
        if 'data-ipublish-question-group-type' in script:
            return ''
        if 'data-marker-id' in script:
            return self.toc
        return None


class PublishReadingSettlementTests(unittest.TestCase):
    def setUp(self):
        capture = contextlib.redirect_stdout(io.StringIO())
        capture.__enter__()
        self.addCleanup(capture.__exit__, None, None, None)

    def _solver(self, driver, dwell=1.5, timeout=1200.0, leaves=None):
        solver = object.__new__(m.AISolver)
        solver.driver = driver
        solver.config = SimpleNamespace(
            read_dwell_seconds=dwell, read_total_timeout=timeout)
        solver.stop_requested = MagicMock()
        solver.stop_requested.wait.return_value = False
        solver._current_tab = {'_leaf_nodes': leaves} if leaves is not None else {}
        solver._current_task_section = ''
        solver._publish_scoped_groups = lambda groups: groups
        return solver

    def _run(self, solver, task_name):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), \
                patch('UnipusAI_Helper.PublishFrameContext') as ctx:
            ctx.return_value.__enter__.return_value = SimpleNamespace(entered=True)
            result = solver._publish_read_task(task_name)
        return result, buf.getvalue()

    def test_scrolls_and_dwells_each_readable_node(self):
        nodes = [_Node('Paragraph one'), _Node('Paragraph two'), _Node('Heading')]
        driver = _ReadDriver(
            nodes, toc={'found': True, 'state': '已完成', 'finishedIcon': True})
        solver = self._solver(driver)

        result, _ = self._run(solver, 'Learning objectives')

        self.assertEqual(result.count, 3)
        self.assertEqual(result.total, 3)
        self.assertTrue(result.complete)
        self.assertEqual(driver.scrolled, nodes)
        self.assertEqual(solver.stop_requested.wait.call_args_list,
                         [call(1.5), call(1.5), call(1.5), call(1.0)])
        # 不主动上报：只滚动/停留/读页面状态，没有 finishNode 或 fetch
        self.assertFalse(any(
            'finishNode' in script or 'fetch(' in script
            for script, _args in driver.scripts))

    def test_clicks_intensive_reading_entry_before_scrolling(self):
        entry = _Node('打开精读模式', True)
        nodes = [_Node('Sentence one'), _Node('Sentence two')]
        driver = _ReadDriver(
            nodes, entry=entry,
            toc={'found': True, 'state': '已完成', 'finishedIcon': True})
        solver = self._solver(driver)

        result, output = self._run(solver, 'Reading')

        self.assertEqual(result.count, 2)
        self.assertTrue(result.complete)
        self.assertEqual(driver.clicked, [entry])
        # 入口先滚动到视口并点击，随后才逐段滚动正文
        self.assertIs(driver.scrolled[0], entry)
        self.assertEqual(driver.scrolled[1:], nodes)
        self.assertIn('已打开精读模式', output)

    def test_missing_intensive_entry_falls_back_to_normal_reading(self):
        nodes = [_Node('Paragraph one'), _Node('Paragraph two')]
        driver = _ReadDriver(
            nodes, entry=None, panel=None,
            toc={'found': True, 'state': '已完成', 'finishedIcon': True})
        solver = self._solver(driver)

        result, output = self._run(solver, 'Reading')

        self.assertEqual(result.count, 2)
        self.assertTrue(result.complete)
        self.assertEqual(driver.scrolled, nodes)
        self.assertIn('未找到“打开精读模式”入口，按普通正文处理', output)

    def test_vocabulary_unsettled_nodes_are_logged(self):
        nodes = [_Node('New words accessible')]
        driver = _ReadDriver(
            nodes,
            progress=[
                {'nodeId': 'u3g299', 'name': 'New words aggregate',
                 'state': '已完成', 'finished': True},
                {'nodeId': 'u3g300', 'name': 'New words accessible',
                 'state': '未完成', 'finished': False},
                {'nodeId': 'u3g301', 'name': 'New words Andean',
                 'state': '未完成', 'finished': False},
            ],
            toc={'found': True, 'state': '当前学习进度：33.3%',
                 'finishedIcon': False})
        solver = self._solver(driver)

        result, output = self._run(solver, 'Vocabulary')

        self.assertEqual(result.count, 1)
        self.assertFalse(result.complete)
        self.assertIn('词表节点未结算（nodeId u3g300, u3g301）', output)

    def test_stale_directory_progress_uses_finished_leaf_progress(self):
        nodes = [_Node('Paragraph one'), _Node('Paragraph two')]
        driver = _ReadDriver(
            nodes,
            progress=[{'nodeId': 'u3g892', 'name': 'Work in groups',
                       'state': '已完成', 'finished': True}],
            toc={'found': True, 'state': '当前学习进度：50%', 'finishedIcon': False})
        leaves = [{'nodeId': 'u3g892', 'tabType': 'text', 'finishProgress': None}]
        solver = self._solver(driver, leaves=leaves)

        result, output = self._run(solver, 'Critical thinking')

        self.assertTrue(result.complete)
        self.assertIn('页面任务进度未刷新，但目标正文叶子均已完成', output)

    def test_vocabulary_pending_nodes_only_include_task_leaves(self):
        nodes = [_Node('New words')]
        driver = _ReadDriver(
            nodes,
            progress=[
                {'nodeId': 'u3g299', 'name': 'New words aggregate',
                 'state': '已完成', 'finished': True},
                {'nodeId': 'u3g300', 'name': 'New words accessible',
                 'state': '未完成', 'finished': False},
                {'nodeId': 'u3g301', 'name': 'New words Andean',
                 'state': '未完成', 'finished': False},
                {'nodeId': 'discussion_group-L3S9', 'name': '讨论',
                 'state': '未完成', 'finished': False},
            ],
            toc={'found': True, 'state': '当前学习进度：33.3%', 'finishedIcon': False})
        leaves = [
            {'nodeId': 'u3g299', 'tabType': 'text', 'finishProgress': 100},
            {'nodeId': 'u3g300', 'tabType': 'text', 'finishProgress': None},
            {'nodeId': 'u3g301', 'tabType': 'text', 'finishProgress': None},
        ]
        solver = self._solver(driver, leaves=leaves)

        result, output = self._run(solver, 'Vocabulary')

        self.assertFalse(result.complete)
        self.assertIn('u3g300, u3g301', output)
        self.assertNotIn('discussion_group-L3S9', output)

    def test_partial_timeout_reports_incomplete_without_counting_unread_nodes(self):
        nodes = [_Node('Paragraph one'), _Node('Paragraph two')]
        driver = _ReadDriver(
            nodes, toc={'found': True, 'state': '已完成', 'finishedIcon': True})
        solver = self._solver(driver)

        # deadline / last_check / 节点1 / 停留 / now / 节点2 / settle
        with patch.object(m.time, 'monotonic',
                          side_effect=[0.0, 0.0, 0.0, 0.0, 0.0, 1000.0, 1000.0]):
            result, output = self._run(solver, 'Learning objectives')

        self.assertEqual(result.count, 1)
        self.assertEqual(result.total, 2)
        self.assertFalse(result.complete)
        self.assertIn('达到总时长上限 180 秒', result.reason)
        self.assertIn('已处理 1/2 个节点', output)

    def test_task_limit_scales_with_nodes_and_caps_at_1200(self):
        solver = self._solver(_ReadDriver([]))

        self.assertEqual(solver._publish_read_task_limit(3, 1.5), 180.0)
        self.assertEqual(solver._publish_read_task_limit(100, 1.5), 210.0)
        self.assertEqual(solver._publish_read_task_limit(500, 1.5), 930.0)
        self.assertEqual(solver._publish_read_task_limit(1000, 1.5), 1200.0)

    def test_configured_timeout_is_clamped_to_180_1200(self):
        self.assertEqual(
            self._solver(_ReadDriver([]), timeout=5000)._publish_read_total_timeout(),
            1200.0)
        self.assertEqual(
            self._solver(_ReadDriver([]), timeout=10)._publish_read_total_timeout(),
            180.0)
        capped = self._solver(_ReadDriver([]), timeout=600)
        self.assertEqual(capped._publish_read_task_limit(1000, 1.5), 600.0)

    def test_skips_scrolling_when_all_text_leaves_already_completed(self):
        nodes = [_Node('Paragraph one')]
        driver = _ReadDriver(
            nodes, toc={'found': True, 'state': '已完成', 'finishedIcon': True})
        leaves = [{'nodeId': 'u1g2', 'tabType': 'text', 'finishProgress': 100}]
        solver = self._solver(driver, leaves=leaves)

        result, output = self._run(solver, 'Key facts')

        self.assertEqual(driver.scrolled, [])
        self.assertEqual(result.count, 0)
        self.assertEqual(result.total, 1)
        self.assertTrue(result.complete)
        self.assertIn('本任务节点 1、预计上限 180 秒', output)
        self.assertIn('目标叶子均已完成', output)

    def test_scrolls_when_text_leaf_is_still_pending(self):
        nodes = [_Node('Paragraph one'), _Node('Paragraph two')]
        driver = _ReadDriver(
            nodes, toc={'found': True, 'state': '已完成', 'finishedIcon': True})
        leaves = [
            {'nodeId': 'u1g2', 'tabType': 'text', 'finishProgress': 100},
            {'nodeId': 'u1g5', 'tabType': 'text', 'finishProgress': None},
        ]
        solver = self._solver(driver, leaves=leaves)

        result, _ = self._run(solver, 'Learning objectives')

        self.assertEqual(driver.scrolled, nodes)
        self.assertEqual(result.count, 2)
        self.assertTrue(result.complete)

    def test_early_stop_when_target_leaves_reach_100(self):
        nodes = [_Node(f'Paragraph {idx}') for idx in range(25)]
        driver = _ReadDriver(
            nodes, toc={'found': True, 'state': '已完成', 'finishedIcon': True})
        leaves = [{'nodeId': 'u1g2', 'tabType': 'text', 'finishProgress': None}]
        solver = self._solver(driver, leaves=leaves)
        # 每 10 个节点回读一次：第 10 个仍 False，第 20 个达到 100
        solver._publish_read_targets_complete = MagicMock(
            side_effect=[False, True])

        result, output = self._run(solver, 'Key facts')

        self.assertEqual(len(driver.scrolled), 20)
        self.assertEqual(result.count, 20)
        self.assertEqual(result.total, 25)
        self.assertTrue(result.complete)
        self.assertIn('提前结束：目标叶子均已完成', output)
        self.assertNotIn('仅浏览', result.reason)

    def test_scroll_failure_is_not_counted_as_read(self):
        nodes = [_Node('Paragraph one'), _Node('Paragraph two')]
        driver = _ReadDriver(
            nodes, toc={'found': True, 'state': '已完成', 'finishedIcon': True})
        driver.fail_scroll = True
        solver = self._solver(driver)

        result, _ = self._run(solver, 'Learning objectives')

        self.assertEqual(result.count, 0)
        self.assertEqual(result.total, 2)
        self.assertFalse(result.complete)
        self.assertIn('滚动', result.reason)

    def test_platform_incomplete_marks_browse_incomplete_even_when_all_scrolled(self):
        nodes = [_Node('Paragraph one'), _Node('Paragraph two')]
        driver = _ReadDriver(
            nodes, toc={'found': True, 'state': '当前学习进度：50%', 'finishedIcon': False})
        solver = self._solver(driver)

        result, _ = self._run(solver, 'Learning objectives')

        self.assertEqual(result.count, 2)
        self.assertFalse(result.complete)
        self.assertIn('页面任务进度显示未完成', result.reason)

    def test_no_body_nodes_marks_no_reading_requirement(self):
        driver = _ReadDriver([], toc={'found': False})
        solver = self._solver(driver)

        result, _ = self._run(solver, 'Video task')

        self.assertEqual(result.total, 0)
        self.assertFalse(result.required)
        self.assertFalse(result.complete)

    def _content_solver(self, videos, reading):
        solver = object.__new__(m.AISolver)
        solver.driver = MagicMock()
        solver.publish_executor = MagicMock()
        solver._publish_prepare_scope = lambda task_name='': True
        solver._answer_api_prepare = lambda task_name='': False
        solver._ai_available = lambda: False
        solver._pending_reading_context = None
        solver._publish_process_quiz = lambda: None
        solver._publish_play_task_media = lambda: list(videos)
        solver._publish_read_task = lambda task_name='': reading
        solver._publish_process_next_group = lambda: 'done'
        solver._publish_reveal_more_groups = lambda: False
        solver._answer_api_report = lambda: None
        solver._should_stop = lambda: False
        solver._last_question_types = set()
        return solver

    def test_pure_video_without_body_completes(self):
        solver = self._content_solver(
            [2], m.PublishReadResult(0, 0, False, '页面没有正文节点', required=False))

        with contextlib.redirect_stdout(io.StringIO()) as buf:
            self.assertTrue(solver._process_publish_content('Video task'))
        self.assertIn('仅包含视频', buf.getvalue())

    def test_video_with_unsettled_reading_keeps_unconfirmed(self):
        solver = self._content_solver(
            [2], m.PublishReadResult(1, 2, False, '仅浏览 1/2 个节点'))

        with contextlib.redirect_stdout(io.StringIO()) as buf:
            self.assertFalse(solver._process_publish_content('Video and reading'))
        self.assertIn('正文未完成结算', buf.getvalue())

    def test_incomplete_reading_makes_publish_content_unconfirmed(self):
        solver = object.__new__(m.AISolver)
        solver.driver = MagicMock()
        solver.publish_executor = MagicMock()
        solver._publish_prepare_scope = lambda task_name='': True
        solver._answer_api_prepare = lambda task_name='': False
        solver._ai_available = lambda: False
        solver._pending_reading_context = None
        solver._publish_process_quiz = lambda: None
        solver._publish_play_task_media = lambda: []
        solver._publish_read_task = lambda task_name='': m.PublishReadResult(
            1, 2, False, '达到总时长上限 10 秒，已浏览 1/2')
        solver._publish_process_next_group = lambda: 'done'
        solver._publish_reveal_more_groups = lambda: False
        solver._answer_api_report = lambda: None
        solver._should_stop = lambda: False
        solver._last_question_types = set()

        with contextlib.redirect_stdout(io.StringIO()) as buf:
            result = solver._process_publish_content('Reading')

        self.assertFalse(result)
        self.assertIn('正文未完成结算', buf.getvalue())


if __name__ == '__main__':
    unittest.main()
