import contextlib
import io
import itertools
import json
import os
import tempfile
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from UnipusAI_Helper import AISolver


class DiscussionAutoCommentTests(unittest.TestCase):
    def setUp(self):
        self._capture = io.StringIO()
        capture = contextlib.redirect_stdout(self._capture)
        capture.__enter__()
        self.addCleanup(capture.__exit__, None, None, None)
        self.solver = self._new_solver()
        self.iframe = MagicMock()
        self.iframe.get_attribute.return_value = 'https://bbs.unipus.cn/topic?quesId=q-1'
        self.textarea = MagicMock()
        self.textarea.is_displayed.return_value = True
        self.submit = MagicMock()
        self.submit.is_displayed.return_value = True
        self.submit.get_attribute.return_value = None
        self.submit.text = '发布'
        self.own_comment = {'total': 0, 'hasDelete': False, 'own': False}
        self.counts = ['全部评论(2)']
        self.verify_state = {'cleared': True, 'snippetShown': True, 'toast': ''}

    def _new_solver(self, username='alice'):
        solver = object.__new__(AISolver)
        solver.driver = MagicMock()
        solver.ai_client = MagicMock()
        solver.ai_client.ask.return_value = (
            'Online discussions benefit from a clear position and a concrete example.')
        solver.stop_requested = MagicMock()
        solver.stop_requested.wait.return_value = False
        solver._discussion_cache = {}
        solver.config = SimpleNamespace(
            discussion_auto_comment=True, username=username)
        return solver

    def _wire_driver(self, solver=None, *, iframe=True, textarea=True, submit=True,
                     discussion_group=True):
        solver = solver or self.solver
        iframe_src = self.iframe.get_attribute.return_value
        self.group = MagicMock()
        self.group.find_elements.side_effect = (
            lambda by, selector: [self.iframe] if iframe and 'bbs.unipus.cn' in selector else [])

        def find_elements(by, selector):
            if 'bbs.unipus.cn' in selector:
                return [self.iframe] if iframe else []
            if 'discussion_group' in selector:
                return [self.group] if discussion_group else []
            if 'textarea' in selector:
                return [self.textarea] if textarea else []
            if 'submit-btn' in selector:
                return [self.submit] if submit else []
            return []

        def execute_script(script, *args):
            if 'const ifr = document.querySelector' in script:
                return 'Discussing online learning benefits'
            if 'snippetShown' in script:
                return self.verify_state
            if 'getClientRects' in script:
                return self.own_comment
            if 'slice(0, 20000)' in script:
                return self._next_count()
            return None

        solver.driver.find_elements.side_effect = find_elements
        solver.driver.execute_script.side_effect = execute_script
        if not iframe:
            self.iframe.get_attribute.return_value = iframe_src

    def _next_count(self):
        if len(self.counts) > 1:
            return self.counts.pop(0)
        return self.counts[0] if self.counts else None

    def _clock_patch(self):
        counter = itertools.count()
        return patch('UnipusAI_Helper.time.monotonic',
                     side_effect=lambda: next(counter) * 0.5)

    def _run(self, solver=None):
        solver = solver or self.solver
        with patch('UnipusAI_Helper.PublishPlayer.find_frame', return_value=MagicMock()):
            return solver._publish_post_discussion()

    def _cache_keys(self, path):
        with open(path, encoding='utf-8') as f:
            return list(json.load(f))

    def test_disabled_switch_never_enters_iframe_or_calls_ai(self):
        self.solver.config = SimpleNamespace(discussion_auto_comment=False)
        with patch('UnipusAI_Helper.PublishPlayer.find_frame') as find_frame:
            status = self.solver._publish_post_discussion()

        self.assertEqual(status, 'disabled')
        find_frame.assert_not_called()
        self.solver.driver.find_elements.assert_not_called()
        self.solver.ai_client.ask.assert_not_called()

    def test_missing_config_defaults_to_disabled(self):
        del self.solver.config
        with patch('UnipusAI_Helper.PublishPlayer.find_frame') as find_frame:
            self.assertEqual(self.solver._publish_post_discussion(), 'disabled')
        find_frame.assert_not_called()

    def test_legacy_cache_entry_ignored_after_account_partition(self):
        # 旧格式裸 quesId 没有账号前缀，配置了账号后不能再全局命中
        solver = self._new_solver(username='alice')
        solver._discussion_cache = {'q-1': '2026-12-07 10:00:00'}
        self.assertFalse(solver._discussion_seen('alicehash|quesId:q-1', legacy_id='q-1'))

    def test_legacy_cache_entry_used_without_account(self):
        solver = self._new_solver(username='')
        solver._discussion_cache = {'q-1': '2026-12-07 10:00:00'}
        self.assertTrue(solver._discussion_seen('quesId:q-1', legacy_id='q-1'))

    def test_missing_comment_box_logs_failure_and_does_not_generate(self):
        self._wire_driver(textarea=False)
        with self._clock_patch():
            status = self._run()

        self.assertEqual(status, 'failed')
        self.solver.ai_client.ask.assert_not_called()
        self.assertIn('未找到评论输入框', self._stdout())

    def test_missing_unique_id_fails_and_writes_no_cache(self):
        self.iframe.get_attribute.return_value = 'https://bbs.unipus.cn/'
        self._wire_driver()
        with tempfile.TemporaryDirectory() as tmp:
            cache_path = os.path.join(tmp, '.cache', 'discussion_posted.json')
            with patch.object(AISolver, 'DISCUSSION_CACHE', cache_path), self._clock_patch():
                status = self._run()

            self.assertEqual(status, 'failed')
            self.assertFalse(os.path.exists(cache_path))
        self.solver.ai_client.ask.assert_not_called()
        self.assertIn('无法确定任务唯一标识，跳过发帖以避免重复', self._stdout())

    def test_unconfirmed_submission_does_not_write_cache(self):
        # 正文仍残留在输入框（cleared=False）时不能当作发布成功
        self.verify_state = {'cleared': False, 'snippetShown': True, 'toast': ''}
        self._wire_driver()
        with tempfile.TemporaryDirectory() as tmp:
            cache_path = os.path.join(tmp, '.cache', 'discussion_posted.json')
            with patch.object(AISolver, 'DISCUSSION_CACHE', cache_path), self._clock_patch():
                status = self._run()

            self.assertEqual(status, 'failed')
            self.assertFalse(os.path.exists(cache_path))
        self.assertIn('提交结果未确认', self._stdout())

    def test_comment_count_increase_confirms_post_and_second_run_skips(self):
        self.counts = ['全部评论(2)', '全部评论(3)']
        self._wire_driver()
        with tempfile.TemporaryDirectory() as tmp:
            cache_path = os.path.join(tmp, '.cache', 'discussion_posted.json')
            with patch.object(AISolver, 'DISCUSSION_CACHE', cache_path), self._clock_patch():
                status = self._run()

                self.assertEqual(status, 'posted')
                keys = self._cache_keys(cache_path)
                self.assertEqual(len(keys), 1)
                self.assertTrue(keys[0].endswith('|quesId:q-1') or 'quesId:q-1' in keys[0])

                second = self._new_solver()
                second._discussion_cache = None
                self._wire_driver(second)
                with patch('UnipusAI_Helper.PublishPlayer.find_frame',
                           return_value=MagicMock()):
                    status2 = second._publish_post_discussion()

            self.assertEqual(status2, 'already_posted')
            second.ai_client.ask.assert_not_called()
        self.solver.ai_client.ask.assert_called_once()

    def test_cleared_and_visible_comment_confirms_without_count(self):
        self.counts = ['全部评论(2)', '全部评论(2)']
        self.verify_state = {'cleared': True, 'snippetShown': True, 'toast': ''}
        self._wire_driver()
        with tempfile.TemporaryDirectory() as tmp:
            cache_path = os.path.join(tmp, '.cache', 'discussion_posted.json')
            with patch.object(AISolver, 'DISCUSSION_CACHE', cache_path), self._clock_patch():
                status = self._run()

            self.assertEqual(status, 'posted')
            self.assertEqual(len(self._cache_keys(cache_path)), 1)

    def test_success_toast_confirms_post(self):
        self.counts = ['全部评论(2)', '全部评论(2)']
        self.verify_state = {'cleared': False, 'snippetShown': False, 'toast': '发布成功'}
        self._wire_driver()
        with tempfile.TemporaryDirectory() as tmp:
            cache_path = os.path.join(tmp, '.cache', 'discussion_posted.json')
            with patch.object(AISolver, 'DISCUSSION_CACHE', cache_path), self._clock_patch():
                status = self._run()

            self.assertEqual(status, 'posted')

    def test_atomic_write_failure_logs_and_still_skips_in_process(self):
        self.counts = ['全部评论(2)', '全部评论(3)']
        self._wire_driver()
        with tempfile.TemporaryDirectory() as tmp:
            cache_path = os.path.join(tmp, '.cache', 'discussion_posted.json')
            with patch.object(AISolver, 'DISCUSSION_CACHE', cache_path), self._clock_patch():
                with patch('UnipusAI_Helper.os.replace', side_effect=OSError('disk full')):
                    with self.assertLogs('UCampusBot', level='WARNING') as logs:
                        status = self._run()

                self.assertEqual(status, 'posted')
                self.assertFalse(os.path.exists(cache_path))
                self.assertTrue(any('缓存写入失败' in line for line in logs.output))

                with patch('UnipusAI_Helper.PublishPlayer.find_frame',
                           return_value=MagicMock()):
                    status2 = self.solver._publish_post_discussion()

            self.assertEqual(status2, 'already_posted')
        self.solver.ai_client.ask.assert_called_once()

    def test_own_comment_detected_marks_posted_without_ai(self):
        self.own_comment = {'total': 1, 'hasDelete': True, 'own': True, 'ownBy': 'self-marker'}
        self._wire_driver()
        with tempfile.TemporaryDirectory() as tmp:
            cache_path = os.path.join(tmp, '.cache', 'discussion_posted.json')
            with patch.object(AISolver, 'DISCUSSION_CACHE', cache_path), self._clock_patch():
                status = self._run()

            self.assertEqual(status, 'already_posted')
            self.assertEqual(len(self._cache_keys(cache_path)), 1)
        self.solver.ai_client.ask.assert_not_called()
        self.assertIn('讨论区已有本账号的评论', self._stdout())

    def test_other_users_delete_does_not_count_as_own_comment(self):
        self.own_comment = {'total': 1, 'hasDelete': True, 'own': False}
        self.counts = ['全部评论(2)', '全部评论(3)']
        self._wire_driver()
        with tempfile.TemporaryDirectory() as tmp:
            cache_path = os.path.join(tmp, '.cache', 'discussion_posted.json')
            with patch.object(AISolver, 'DISCUSSION_CACHE', cache_path), self._clock_patch():
                status = self._run()

            self.assertEqual(status, 'posted')
        self.solver.ai_client.ask.assert_called_once()

    def test_different_accounts_do_not_share_cache_keys(self):
        self.counts = ['全部评论(2)', '全部评论(3)']
        self._wire_driver()
        with tempfile.TemporaryDirectory() as tmp:
            cache_path = os.path.join(tmp, '.cache', 'discussion_posted.json')
            with patch.object(AISolver, 'DISCUSSION_CACHE', cache_path), self._clock_patch():
                self.assertEqual(self._run(), 'posted')

                bob = self._new_solver(username='bob')
                bob._discussion_cache = None
                bob.ai_client.ask.return_value = 'Bob reply about online learning.'
                self.counts = ['全部评论(2)', '全部评论(3)']
                self._wire_driver(bob)
                with patch('UnipusAI_Helper.PublishPlayer.find_frame',
                           return_value=MagicMock()):
                    status = bob._publish_post_discussion()

                self.assertEqual(status, 'posted')
                keys = self._cache_keys(cache_path)
                self.assertEqual(len(keys), 2)
            bob.ai_client.ask.assert_called_once()

    def test_iframe_not_loaded_logs_failure(self):
        self._wire_driver(iframe=False, discussion_group=True)
        with self._clock_patch():
            status = self._run()

        self.assertEqual(status, 'failed')
        self.solver.ai_client.ask.assert_not_called()
        self.assertIn('讨论区 iframe 未加载', self._stdout())

    def test_no_scoped_discussion_group_returns_not_present_without_iframe_wait(self):
        self._wire_driver(discussion_group=False)
        with self._clock_patch():
            status = self._run()

        self.assertEqual(status, 'not_present')
        self.solver.ai_client.ask.assert_not_called()
        self.assertIn('当前任务不包含讨论区', self._stdout())

    def test_scope_filter_excludes_neighbour_section_discussion(self):
        # 同文档隔壁小节的讨论区不在当前任务作用域内：不进入 iframe、不调用 AI
        self.solver._publish_scope = MagicMock()
        self.solver._publish_scope.select.return_value = []
        self._wire_driver(discussion_group=True)
        with self._clock_patch():
            status = self._run()

        self.assertEqual(status, 'not_present')
        self.solver.ai_client.ask.assert_not_called()
        selectors = [c.args[1] for c in self.solver.driver.find_elements.call_args_list]
        self.assertNotIn(AISolver.DISCUSSION_IFRAME_CSS, selectors)

    def test_static_route_words_are_not_unique_ids(self):
        self.assertEqual(
            self.solver._discussion_unique_id('', 'https://bbs.unipus.cn/course-discussion'), '')
        self.assertEqual(
            self.solver._discussion_unique_id('', 'https://bbs.unipus.cn/discussion-board'), '')
        self.assertTrue(
            self.solver._discussion_unique_id(
                '', 'https://bbs.unipus.cn/t/abc123def456ghi7').startswith('id:'))
        self.assertTrue(
            self.solver._discussion_unique_id(
                '', 'https://bbs.unipus.cn/t/123456789').startswith('id:'))
        self.assertTrue(
            self.solver._discussion_unique_id(
                '', 'https://bbs.unipus.cn/t/'
                    '123e4567-e89b-12d3-a456-426614174000').startswith('id:'))

    def test_old_discussion_board_not_gated_by_new_switch(self):
        import inspect
        source = inspect.getsource(AISolver._process_current_tab_content)
        self.assertNotIn('_discussion_auto_comment_enabled', source)

    def test_discussion_group_without_iframe_is_failure(self):
        self._wire_driver(iframe=False, discussion_group=True)
        with self._clock_patch():
            status = self._run()

        self.assertEqual(status, 'failed')
        self.solver.ai_client.ask.assert_not_called()
        self.assertIn('讨论区 iframe 未加载', self._stdout())

    def _stdout(self):
        return self._capture.getvalue()

    def test_failed_discussion_keeps_task_incomplete(self):
        solver = self._process_solver(discussion='failed', reading=1, has_group=False)
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            ok = solver._process_publish_content('Pre-viewing')

        self.assertFalse(ok)
        self.assertIn('讨论区评论未完成，本任务保留未完成', buf.getvalue())

    def test_no_ai_keeps_task_incomplete_when_discussion_group_present(self):
        solver = self._process_solver(discussion='no_ai', reading=1, has_group=True)
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            ok = solver._process_publish_content('Pre-viewing')

        self.assertFalse(ok)
        output = buf.getvalue()
        self.assertIn('讨论区需要 AI 生成评论，但未配置 AI 接口，本任务保留未完成', output)
        self.assertNotIn('本任务正文已浏览', output)

    def test_only_discussion_posted_marks_task_complete(self):
        solver = self._process_solver(discussion='posted', reading=0, has_group=True)
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            ok = solver._process_publish_content('Pre-viewing')

        self.assertTrue(ok)
        self.assertIn('本任务仅有讨论区内容，讨论区评论已完成', buf.getvalue())

    def test_text_only_task_ignores_out_of_scope_discussion_failure(self):
        # 实跑日志：任务自身只有 text 叶子，页面其它分节的 discussion_group 发不出去
        # 不应把本任务判为未完成
        solver = self._process_solver(
            discussion='failed', reading=1, has_group=True,
            leaves=[{'nodeId': 'u3g261', 'tabType': 'text'}])
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            ok = solver._process_publish_content(
                'Constantino Aucca Chutas: Inspiration and action')

        self.assertTrue(ok)
        self.assertNotIn('讨论区评论未发布成功', buf.getvalue())

    def _process_solver(self, *, discussion, reading, has_group=False, leaves=None):
        solver = object.__new__(AISolver)
        solver.driver = MagicMock()
        solver._current_tab = {'_leaf_nodes': leaves} if leaves is not None else {}
        solver.publish_executor = MagicMock()
        solver.stop_requested = threading.Event()
        solver._last_tab_outcome = ''
        solver._pending_reading_context = None
        solver._publish_media_failed = False
        solver._publish_diag_reset = MagicMock()
        solver._publish_prepare_scope = MagicMock(return_value=True)
        solver._answer_api_prepare = MagicMock(return_value=False)
        solver._publish_expand_task_content = MagicMock(return_value=False)
        solver._publish_process_quiz = MagicMock(return_value=None)
        solver._publish_play_task_media = MagicMock(return_value=0)
        solver._publish_read_task = MagicMock(return_value=reading)
        solver._publish_post_discussion = MagicMock(return_value=discussion)
        solver._publish_has_discussion_group = MagicMock(return_value=has_group)
        solver._publish_log_task_snapshot = MagicMock()
        solver._publish_process_next_group = MagicMock(return_value='')
        solver._publish_reveal_more_groups = MagicMock(return_value=False)
        solver._answer_api_report = MagicMock()
        solver._publish_print_skip_diagnostics = MagicMock()
        return solver


if __name__ == '__main__':
    unittest.main()
