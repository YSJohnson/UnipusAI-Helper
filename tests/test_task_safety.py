import contextlib
import io
import queue
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from selenium.common.exceptions import InvalidSessionIdException, NoSuchElementException, TimeoutException

import UnipusAI_Helper as m
from unipus_helper.accuracy_control import AccuracyController
from unipus_helper.course_catalog import CourseCatalogMixin, select_course_unit
from unipus_helper.workbench_controller import WorkbenchController


def solver_stub():
    solver = MagicMock(spec=m.AISolver)
    for name in ('driver', 'prompt_builder', 'video_handler', 'parser', 'executor', 'ai_client'):
        setattr(solver, name, MagicMock())
    solver.stop_requested = threading.Event()
    solver.stop_requested.wait = MagicMock(return_value=False)
    solver._should_stop.return_value = False
    solver.processed_hashes = set()
    solver.content_handlers = []
    solver._is_publish_page.return_value = False
    solver._is_skipped_record_only_page.return_value = False
    solver._ai_available.return_value = True
    solver._skip_record_mode.return_value = 'off'
    solver._accuracy_controller.return_value = AccuracyController(100.0, 100.0)
    solver._answer_api_covers_current_page.return_value = False
    solver._answer_api_page_answers.return_value = None
    solver._answer_api_publish_answers.return_value = None
    solver._ensure_reading_context_for_ai.return_value = False
    solver._ensure_active_window.return_value = True
    solver._last_tab_outcome = ''
    solver._tab_failure_status.side_effect = lambda: m.AISolver._tab_failure_status(solver)
    solver._leaf_verdicts.side_effect = lambda pending, url: [
        {'tab': tab, 'confirmed': True} for tab in pending]
    solver._read_row_statuses_from_platform.return_value = None
    solver._apply_leaf_completion.side_effect = lambda *args, **kwargs: (
        m.AISolver._apply_leaf_completion(solver, *args, **kwargs))
    solver._mark_leaf_unconfirmed.side_effect = lambda tab, cb, failed, reason: (
        m.AISolver._mark_leaf_unconfirmed(solver, tab, cb, failed, reason))
    solver._mark_leaves_unverified.side_effect = lambda tabs, cb, failed, reason: (
        m.AISolver._mark_leaves_unverified(solver, tabs, cb, failed, reason))
    solver._attach_unverified_leaf_summary.side_effect = lambda tab, reason: (
        m.AISolver._attach_unverified_leaf_summary(solver, tab, reason))
    solver._leaf_summary_payload.side_effect = lambda *args, **kwargs: (
        m.AISolver._leaf_summary_payload(*args, **kwargs))
    solver._generate_content_hash_from_direction.return_value = 'direction'
    solver._skip_transcription.return_value = False
    solver._preprocess_video_if_needed.return_value = True
    solver._preprocess_audio_if_needed.return_value = True
    solver._needs_vocabulary.return_value = False
    solver._generate_questions_signature.return_value = 'page-one'
    solver._retry_hint = ''
    solver._question_screenshot.return_value = None
    solver._requires_image_context.return_value = False
    solver._extract_single_answer.return_value = 'A'
    solver._find_next_question_button.return_value = None
    solver._wait_for_submit_complete.return_value = True
    solver._handle_confirm_dialog.return_value = False
    solver.ai_client.material_messages = []
    solver.ai_client.ask.return_value = '1. A'
    solver.executor.execute.return_value = True
    solver.executor.submit.return_value = True
    solver.parser.incomplete = False
    solver.parser.parse_all.return_value = (
        [m.Question(1, 'Choose', m.QuestionType.SINGLE_CHOICE, None)], '')
    return solver


class QuietTests(unittest.TestCase):
    def setUp(self):
        capture = contextlib.redirect_stdout(io.StringIO())
        capture.__enter__()
        self.addCleanup(capture.__exit__, None, None, None)
        sleep = patch.object(m.time, 'sleep')
        sleep.start()
        self.addCleanup(sleep.stop)


class TaskCompletionTests(QuietTests):
    def process(self, solver):
        return m.AISolver._process_current_tab_content(solver, 'chapter', 'task', 0, 0)

    def test_failed_submit_stays_retryable(self):
        solver = solver_stub()
        solver.executor.submit.return_value = False
        self.assertFalse(self.process(solver))
        self.assertFalse(solver.processed_hashes)
        solver.executor.submit.return_value = True
        self.assertTrue(self.process(solver))
        self.assertTrue(solver.processed_hashes)

    def test_unconfirmed_submit_is_not_complete(self):
        solver = solver_stub()
        solver._wait_for_submit_complete.return_value = False
        self.assertFalse(self.process(solver))
        self.assertFalse(solver.processed_hashes)

    def test_failed_page_change_is_not_complete(self):
        for clicked in (False, True):
            with self.subTest(clicked=clicked):
                solver = solver_stub()
                solver._find_next_question_button.return_value = object()
                solver._wait_for_content_change.return_value = False
                with patch.object(m.WebDriverHelper, 'safe_click', return_value=clicked):
                    self.assertFalse(self.process(solver))
                self.assertFalse(solver.processed_hashes)
                solver.executor.submit.assert_not_called()

    def test_failed_special_handlers_are_not_complete(self):
        for kind in (m.QuestionType.DISCUSSION_BOARD, m.QuestionType.VIDEO,
                     m.QuestionType.VOCABULARY_FLASHCARD, m.QuestionType.AUDIO,
                     m.QuestionType.SELF_CHECK):
            with self.subTest(kind=kind):
                solver = solver_stub()
                solver.parser.parse_all.return_value = ([m.Question(1, 'Task', kind, None)], '')
                handler = MagicMock()
                handler.handle.return_value = False
                solver.content_handlers = [handler]
                self.assertFalse(self.process(solver))
                self.assertFalse(solver.processed_hashes)

    def test_empty_page_is_not_complete(self):
        solver = solver_stub()
        solver.parser.parse_all.return_value = ([], '')
        self.assertFalse(self.process(solver))

    def test_delayed_v2_first_page_is_retried_before_answering(self):
        solver = solver_stub()
        solver.driver.current_url = 'https://ucontent.unipus.cn/#/course-v2:book/courseware/task'
        solver.parser.non_answer_containers = 0
        ready = solver.parser.parse_all.return_value
        solver.parser.parse_all.side_effect = [([], ''), ready]
        self.assertTrue(self.process(solver))
        solver.stop_requested.wait.assert_called_once_with(0.5)
        solver.executor.submit.assert_called_once()

    def test_video_dubbing_uses_original_media_and_passes_the_cue_to_the_mic(self):
        driver = MagicMock()
        container = MagicMock()
        row = MagicMock()
        container.find_elements.return_value = [row]
        row.find_element.return_value.text = 'A cue from the original video.'
        url = 'https://ucontent.cdn.unipus.cn/video.mp4'
        cue = {'start': 11.474, 'end': 16.498}
        driver.execute_script.return_value = [{'url': url, **cue}]
        question = m.VideoDubStrategy().parse(container, driver, 1)
        self.assertFalse(question.needs_speech_script)
        executor = MagicMock(spec=m.AnswerExecutor)
        executor.driver = driver
        executor.RECORD_LEAD_PAD = 0.8
        executor.RECORD_RETRY_PAD = 1.3
        executor.RECORD_MIN_SCORE = 60
        executor.RECORD_MAX_SECONDS = 105.0
        executor.RECORD_SCORE_SETTLE = 0.0
        executor._record_score_seen = {}
        executor._download_record_audio.return_value = b'video'
        executor._wait_record_finish.return_value = {'score': 92}
        driver.execute_async_script.return_value = {'ok': True, 'dur': 5.8}
        with patch.object(m.WebDriverHelper, 'safe_click', return_value=True):
            self.assertTrue(m.AnswerExecutor._record_one_item(executor, question, 0))
        executor._download_record_audio.assert_called_once_with(url)
        executor._speech_audio.assert_not_called()
        driver.execute_async_script.assert_called_once_with(m.RECORD_MIC_JS, 'dmlkZW8=', 0.8, 0.0, cue)

    def test_record_item_with_visible_score_is_not_rerecorded(self):
        # 平台已经把分数存下来的行：再录一次会把成绩冲掉，必须直接沿用。
        executor = MagicMock(spec=m.AnswerExecutor)
        executor.RECORD_MIN_SCORE = 60
        executor.RECORD_SCORE_SETTLE = 0.0
        executor.RECORD_SAVE_CONFIRM = 0.0
        executor._record_score_seen = {}
        executor._row_state.return_value = {'score': 88, 'uploaded': 1}
        question = m.Question(1, 'Dub', m.QuestionType.RECORD, None,
                              record_items=[{'url': 'https://a.test/v.mp4', 'text': 'hi'}])
        self.assertTrue(m.AnswerExecutor._record_one_item(executor, question, 0))
        executor._download_record_audio.assert_not_called()
        executor._remember_score.assert_called_once_with(0, 88)

    def test_vanished_score_is_rerecorded_once(self):
        # 出了分又消失、且没有上传回执：补录一次，替用户把手动的重复做掉。
        executor = MagicMock(spec=m.AnswerExecutor)
        executor.driver = MagicMock()
        executor.driver.execute_async_script.return_value = {'ok': True}
        executor.RECORD_SCORE_SETTLE = 0.0
        executor._record_score_seen = {}
        executor._record_row_baseline = {}
        executor._latch_score.side_effect = lambda idx: 90
        executor._row_evidence.return_value = False
        executor._row_state.return_value = {}
        executor._record_speech_texts.return_value = ['']
        calls = []
        executor._record_one_item.side_effect = (
            lambda q, i, texts=None, force=False: calls.append((i, force)) or True)
        question = m.Question(1, 'Dub', m.QuestionType.RECORD, None,
                              record_items=[{'url': 'https://a.test/v.mp4', 'text': 'hi'}])
        with patch.object(m.time, 'sleep', return_value=None):
            self.assertTrue(m.AnswerExecutor._answer_record(executor, question, ''))
        self.assertIn((0, True), calls)

    def test_incomplete_parse_prevents_answering_and_submission(self):
        solver = solver_stub()
        solver.parser.incomplete = True
        self.assertFalse(self.process(solver))
        solver.ai_client.ask.assert_not_called()
        solver.executor.submit.assert_not_called()

    def test_submit_confirmation_success_and_timeout(self):
        solver = solver_stub()
        solver._find_visible_submit_button.return_value = object()
        solver.driver.find_element.return_value.text = 'Please try again'
        with patch.object(m.time, 'time', side_effect=[0, 0, 19]):
            self.assertFalse(m.AISolver._wait_for_submit_complete(solver))
        solver.driver.find_element.return_value.text = '提交成功'
        self.assertTrue(m.AISolver._wait_for_submit_complete(solver))
        solver._find_visible_submit_button.return_value = None
        self.assertTrue(m.AISolver._wait_for_submit_complete(solver))

    def test_submit_confirmation_checks_full_body_and_ignores_submitted_labels(self):
        solver = solver_stub()
        solver._find_visible_submit_button.return_value = object()
        solver.driver.find_element.return_value.text = ('passage ' * 100) + '提交成功'
        with patch.object(m.time, 'time', side_effect=[0, 12, 19]):
            self.assertTrue(m.AISolver._wait_for_submit_complete(solver))
        for text, expected in (('提交', True), ('Submit', True), ('已提交', False),
                               ('已完成', False), ('提交成功', False), ('Submitted', False)):
            elem = MagicMock()
            elem.text = text
            elem.tag_name = 'a'
            elem.get_attribute.return_value = ''
            self.assertEqual(m.AnswerExecutor._is_submit_button(elem), expected, msg=text)

    def test_confirmation_dialog_is_handled_before_completion_check(self):
        solver = solver_stub()
        solver._handle_confirm_dialog.side_effect = [True, False]
        solver._find_visible_submit_button.return_value = None
        def confirm():
            self.assertEqual(solver._handle_confirm_dialog.call_count, 2)
            return None
        solver._find_visible_submit_button.side_effect = confirm
        self.assertTrue(m.AISolver._wait_for_submit_complete(solver))

    def test_failure_messages_do_not_confirm_submission(self):
        for message in ('Unsuccessful. Not submitted.', '未提交成功', '未保存成功'):
            with self.subTest(message=message):
                solver = solver_stub()
                solver._find_visible_submit_button.return_value = object()
                solver.driver.find_element.return_value.text = message
                with patch.object(m.time, 'time', side_effect=[0, 0, 19]):
                    self.assertFalse(m.AISolver._wait_for_submit_complete(solver))

    def test_self_submitting_record_pages_complete_without_submit_button(self):
        cases = (
            m.Question(1, 'Vocab', m.QuestionType.RECORD, None,
                       record_items=[{'vocab': True, 'vocab_total': 61, 'url': 'https://a.test/w.mp3', 'text': 'word'}]),
            m.Question(1, 'Oral', m.QuestionType.ORAL_ALOUD, None,
                       record_items=[{'url': '', 'text': 'Read aloud paragraph.'}]),
            m.Question(1, 'Role', m.QuestionType.RECORD, None,
                       record_items=[{'role_play': True, 'url': 'https://a.test/r.mp3', 'text': 'line'}]),
        )
        for question in cases:
            with self.subTest(q=question.text):
                solver = solver_stub()
                solver._tts.return_value.enabled = True
                solver.parser.parse_all.return_value = ([question], '')
                solver.executor.submit.return_value = False
                self.assertTrue(self.process(solver))
                self.assertTrue(solver.processed_hashes)
                self.assertEqual(solver._last_tab_outcome, 'done')

    def test_display_only_sample_page_is_completed(self):
        parser = m.QuestionParser(MagicMock())
        parser._is_discussion_board_page = lambda: False
        sample_container = MagicMock()
        sample_container.find_elements.return_value = []
        parser._find_containers = lambda: [sample_container]
        parser._extract_directions_from_page = lambda: ''
        parser._is_really_visible = lambda _: True
        parser._parse_single = MagicMock(return_value=None)
        questions, _ = parser.parse_all()
        self.assertEqual(questions, [])
        self.assertFalse(parser.incomplete)
        self.assertEqual(parser.non_answer_containers, 1)

        solver = solver_stub()
        solver.parser = parser
        solver._page_needs_answer.return_value = False
        solver.presentation_dwell_seconds = 0
        # Learning objectives / Wrapping up 这类纯展示页无作答控件：先停留让平台
        # 记账（这里把停留设为 0），再按平台行状态收尾。
        self.assertTrue(self.process(solver))
        self.assertEqual(solver._last_tab_outcome, 'done')
        self.assertTrue(solver.processed_hashes)

        solver._process_tab_with_accumulation.return_value = True
        solver._get_level1_tabs.return_value = [{'title': 'Sample', 'element': object()}]
        with patch.object(m.WebDriverHelper, 'safe_click', return_value=True):
            status = m.AISolver._process_selected_tab(
                solver, {'l1_idx': 0, 'l2_idx': -1, 'l1_title': 'Sample'}, 0, 1, 'Ch', 'url')
        self.assertEqual(status, 'done')

    def test_talk_with_ai_titles_are_recognized(self):
        from unipus_helper.skip_rules import is_talk_with_ai_title
        for text in ('Talk with AI', 'TALK TO AI', 'talk-with-ai', 'Talk with A.I.',
                     '[必修] · Unit 1 · Talk with AI · 未开始 · 计分'):
            self.assertTrue(is_talk_with_ai_title(text), text)
        for text in ('Talk with Air', 'Talk about AI in class', 'My Voice', '', None,
                     'passage ' * 40 + 'talk with ai'):
            self.assertFalse(is_talk_with_ai_title(text), text)

    def test_talk_with_ai_task_is_not_selectable(self):
        from unipus_helper.task_grading import selectable_task
        self.assertFalse(selectable_task({'l1_title': 'Talk with AI', 'is_scored': True}))
        self.assertTrue(selectable_task({'l1_title': 'Viewing China', 'is_scored': True}))

    def test_talk_with_ai_task_is_skipped_without_opening(self):
        solver = solver_stub()
        tab = {'l1_idx': 0, 'l2_idx': -1, 'l1_title': 'Talk with AI',
               'display': '[必修] · Unit 1 · Talk with AI · 未开始 · 计分', 'status': 'todo'}
        status = m.AISolver._process_selected_tab(
            solver, tab, 0, 1, 'Unit 1', 'https://example.test/home')
        self.assertEqual(status, 'skipped_talk_with_ai')
        solver.driver.get.assert_not_called()

    def test_batch_marks_talk_with_ai_task_skipped(self):
        solver = solver_stub()
        solver.driver.current_url = 'https://example.test/course'
        solver._process_selected_tab.side_effect = (
            lambda *args, **kwargs: m.AISolver._process_selected_tab(solver, *args, **kwargs))
        solver._ensure_active_window.return_value = True
        tab = {'id': 'task-0', 'l1_title': 'Talk with AI', 'display': 'Talk with AI'}
        skipped = []
        m.AISolver.process_selected_tabs(solver, [tab], on_task_skipped=lambda t: skipped.append(t))
        self.assertEqual(len(skipped), 1)
        self.assertEqual(skipped[0]['skip_reason'], 'talk_with_ai')
        solver.driver.get.assert_not_called()

    def test_page_named_talk_with_ai_is_skipped(self):
        solver = solver_stub()
        solver.driver = MagicMock()
        solver.driver.current_url = 'https://ucontent.unipus.cn/#/course-v2:book/courseware/task'
        solver.parser.parse_all.return_value = ([], '')
        solver.parser.incomplete = False
        solver._answer_api_covers_current_page.return_value = True
        ok = m.AISolver._process_current_tab_content(solver, 'Unit 1', 'Talk with AI', 0, 0)
        self.assertFalse(ok)
        self.assertEqual(solver._last_tab_outcome, 'skipped_talk_with_ai')
        solver.parser.parse_all.assert_not_called()

    def test_presentation_dwell_respects_stop_and_default(self):
        solver = solver_stub()
        solver.presentation_dwell_seconds = 0
        self.assertEqual(m.AISolver._presentation_dwell_seconds(solver), 0.0)
        solver.presentation_dwell_seconds = None
        self.assertEqual(m.AISolver._presentation_dwell_seconds(solver),
                         m.PRESENTATION_DWELL_SECONDS)
        solver._should_stop.return_value = True
        solver.driver.execute_script = MagicMock()
        m.AISolver._dwell_presentation_page(solver, 5)
        solver.driver.execute_script.assert_not_called()

    def test_batch_continues_after_skipped_and_failed_tasks_and_unchecks_sample(self):
        solver = solver_stub()
        solver.driver.current_url = 'https://example.test/course'
        solver._read_task_score.return_value = None
        solver._score_is_abnormal.return_value = False
        solver._last_question_types = set()
        tabs = [
            {'id': 'task-0', 'l1_title': 'Sample', 'display': 'Sample'},
            {'id': 'task-1', 'l1_title': 'SlowQuiz', 'display': 'SlowQuiz'},
            {'id': 'task-2', 'l1_title': 'NextQuiz', 'display': 'NextQuiz'},
        ]
        solver._process_selected_tab.side_effect = ['skipped_no_answer', 'error', 'done']
        done_ids, skipped_ids = [], []
        m.AISolver.process_selected_tabs(
            solver, tabs,
            on_task_done=lambda tab: done_ids.append(tab['id']),
            on_task_skipped=lambda tab: skipped_ids.append(tab['id']),
        )
        self.assertEqual(skipped_ids, ['task-0'])
        self.assertEqual(done_ids, ['task-2'])
        self.assertEqual(solver._process_selected_tab.call_count, 3)

    def test_batch_aborts_on_fatal_driver_session_error(self):
        solver = solver_stub()
        solver.driver.current_url = 'https://example.test/course'
        tabs = [
            {'id': 'task-0', 'l1_title': 'First', 'display': 'First'},
            {'id': 'task-1', 'l1_title': 'Second', 'display': 'Second'},
        ]
        solver._process_selected_tab.side_effect = InvalidSessionIdException('session deleted')
        with self.assertLogs(m.logger, level='ERROR'):
            m.AISolver.process_selected_tabs(solver, tabs)
        self.assertEqual(solver._process_selected_tab.call_count, 1)

    def test_workbench_task_skipped_unchecks_without_marking_done(self):
        controller = object.__new__(WorkbenchController)
        controller._lock = threading.RLock()
        controller._selected = {'task-0', 'task-1'}
        controller._completed = 0
        controller._add_log = MagicMock()
        task = {'id': 'task-0', 'l1_title': 'Sample', 'status': 'todo'}
        controller._task_skipped(task)
        self.assertNotIn('task-0', controller._selected)
        self.assertIn('task-1', controller._selected)
        self.assertEqual(controller._completed, 1)

    def test_workbench_task_unconfirmed_uses_reason_specific_log(self):
        for reason, expected_substr in (
            ('stopped', '已停止'),
            ('error', '核对异常'),
            ('platform', '平台未确认完成'),
        ):
            with self.subTest(reason=reason):
                controller = object.__new__(WorkbenchController)
                controller._lock = threading.RLock()
                controller._selected = set()
                controller._completed = 1
                controller._add_log = MagicMock()
                task = {'id': 'task-0', 'l1_title': 'Sample', 'status': 'done',
                        'unverified_reason': reason}
                controller._task_unconfirmed(task)
                msg = controller._add_log.call_args[0][0]
                self.assertIn(expected_substr, msg)
                self.assertNotIn('叶子进度未全部达标', msg)
        self.assertEqual(task['status'], 'todo')

    def test_batch_marks_only_platform_confirmed_tasks_done(self):
        solver = solver_stub()
        solver.driver.current_url = 'https://example.test/course'
        solver._read_task_score.return_value = None
        solver._score_is_abnormal.return_value = False
        solver._last_question_types = set()
        solver._process_selected_tab.side_effect = ['done', 'done', 'done']
        tabs = [
            {'id': 'task-0', 'l1_title': 'Confirmed', 'display': 'Confirmed',
             '_leaf_nodes': [{'nodeId': 'a', 'tabType': 'task', 'finishProgress': 100}]},
            {'id': 'task-1', 'l1_title': 'Partial', 'display': 'Partial',
             '_leaf_nodes': [{'nodeId': 'b', 'tabType': 'text', 'finishProgress': None}]},
            {'id': 'task-2', 'l1_title': 'NoLeaf', 'display': 'NoLeaf', '_leaf_nodes': []},
        ]
        solver._leaf_verdicts.side_effect = None
        solver._leaf_verdicts.return_value = [
            {'tab': tabs[0], 'confirmed': True},
            {'tab': tabs[1], 'confirmed': False},
            {'tab': tabs[2], 'confirmed': True},
        ]
        done_ids, unconfirmed_ids = [], []
        m.AISolver.process_selected_tabs(
            solver, tabs,
            on_task_done=lambda tab: done_ids.append(tab['id']),
            on_task_unconfirmed=lambda tab: unconfirmed_ids.append(tab['id']),
        )
        self.assertEqual(done_ids, ['task-0', 'task-1', 'task-2'])
        self.assertEqual(unconfirmed_ids, ['task-1'])
        self.assertEqual(tabs[1]['status'], 'unknown')
        self.assertEqual(tabs[1]['status_text'], '待确认')
        self.assertEqual(tabs[1]['skip_reason'], 'unverified')
        self.assertEqual(tabs[0]['status'], 'done')
        self.assertEqual(tabs[2]['status'], 'done')

    def test_tab_failure_status_maps_needs_upload(self):
        solver = solver_stub()
        solver._last_tab_outcome = 'needs_upload'
        self.assertEqual(m.AISolver._tab_failure_status(solver), 'needs_upload')

    def test_batch_marks_upload_task_as_needs_upload_and_lists_it(self):
        solver = solver_stub()
        solver.driver.current_url = 'https://example.test/course'
        solver._read_task_score.return_value = None
        solver._score_is_abnormal.return_value = False
        solver._last_question_types = set()
        solver._last_tab_upload_notes = ['1 个跟读/录音题目组已按配置跳过']
        tabs = [
            {'id': 'task-0', 'l1_title': 'Live interview', 'display': 'Live interview',
             'section': 'Unit 1 / Speaking', 'unit_label': 'Unit 1'},
            {'id': 'task-1', 'l1_title': 'Reading', 'display': 'Reading',
             'section': 'Unit 1 / Reading', 'unit_label': 'Unit 1'},
        ]
        solver._process_selected_tab.side_effect = ['needs_upload', 'done']
        done_ids, skipped_ids = [], []
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            m.AISolver.process_selected_tabs(
                solver, tabs,
                on_task_done=lambda tab: done_ids.append(tab['id']),
                on_task_skipped=lambda tab: skipped_ids.append(tab['id']),
            )
        text = output.getvalue()
        self.assertEqual(tabs[0]['status'], 'needs_upload')
        self.assertEqual(tabs[0]['status_text'], '待上传')
        self.assertEqual(tabs[0]['skip_reason'], 'upload')
        self.assertEqual(tabs[0]['upload_notes'], ['1 个跟读/录音题目组已按配置跳过'])
        self.assertEqual(skipped_ids, ['task-0'])
        self.assertEqual(done_ids, ['task-1'])
        self.assertIn('需你手动上传：1 个任务', text)
        self.assertIn('Unit 1 / Live interview / Unit 1 / Speaking', text)
        self.assertIn('待上传 1 / 未确认 0', text)

    def test_workbench_task_skipped_upload_unchecks_and_logs(self):
        controller = object.__new__(WorkbenchController)
        controller._lock = threading.RLock()
        controller._selected = {'task-0'}
        controller._completed = 0
        controller._add_log = MagicMock()
        task = {'id': 'task-0', 'l1_title': 'Upload', 'skip_reason': 'upload'}
        controller._task_skipped(task)
        self.assertNotIn('task-0', controller._selected)
        controller._add_log.assert_called_once()
        self.assertIn('待你手动上传', controller._add_log.call_args[0][0])

    def test_leaf_verdicts_use_fresh_platform_progress_and_keep_no_leaf_path(self):
        solver = solver_stub()
        confirmed_leaf = [{'nodeId': 'a', 'tabType': 'task', 'finishProgress': 100}]
        stale_leaf = [{'nodeId': 'b', 'tabType': 'text', 'finishProgress': None}]
        tabs = [
            {'l1_title': 'Fresh', 'display': 'Fresh', 'section': 'Sec', '_unit_id': 'u1',
             '_leaf_nodes': stale_leaf},
            {'l1_title': 'StillEmpty', 'display': 'StillEmpty', 'section': 'Sec', '_unit_id': 'u1',
             '_leaf_nodes': confirmed_leaf},
            {'l1_title': 'NoLeaf', 'display': 'NoLeaf', 'section': 'Sec', '_unit_id': 'u1',
             '_leaf_nodes': []},
            {'l1_title': 'Unmapped', 'display': 'Unmapped', 'section': 'Sec', '_unit_id': 'u1',
             '_leaf_nodes': None},
        ]
        solver._read_leaf_progress_from_platform.return_value = {
            ('u1', ('sec',), 'fresh'): {'b': 100},
            ('u1', ('sec',), 'stillempty'): {'a': None},
        }
        verdicts = m.AISolver._leaf_verdicts(solver, tabs, 'https://ucloud.unipus.cn/app/cmgt/resource-detail/1')
        self.assertEqual([v['confirmed'] for v in verdicts], [True, False, True, True])

    def test_leaf_verdicts_fall_back_to_scan_snapshot_when_platform_unreadable(self):
        solver = solver_stub()
        tabs = [
            {'l1_title': 'AlreadyDone', 'display': 'AlreadyDone', 'section': 'Sec', '_unit_id': 'u1',
             '_leaf_nodes': [{'nodeId': 'a', 'tabType': 'text', 'finishProgress': 100}]},
            {'l1_title': 'NotRecorded', 'display': 'NotRecorded', 'section': 'Sec', '_unit_id': 'u1',
             '_leaf_nodes': [{'nodeId': 'b', 'tabType': 'text', 'finishProgress': None}]},
        ]
        solver._read_leaf_progress_from_platform.return_value = None
        verdicts = m.AISolver._leaf_verdicts(solver, tabs, 'https://ucloud.unipus.cn/app/cmgt/resource-detail/1')
        self.assertEqual([v['confirmed'] for v in verdicts], [True, False])

    def test_leaf_verdicts_prefer_platform_row_status(self):
        solver = solver_stub()
        tabs = [
            {'l1_title': 'PlatformDone', 'display': 'PlatformDone', 'section': 'Sec',
             '_unit_id': 'u1',
             '_leaf_nodes': [{'nodeId': 'a', 'tabType': 'discussion', 'finishProgress': None}]},
            {'l1_title': 'PlatformDoing', 'display': 'PlatformDoing', 'section': 'Sec',
             '_unit_id': 'u1',
             '_leaf_nodes': [{'nodeId': 'b', 'tabType': 'text', 'finishProgress': 100}]},
        ]
        solver._read_leaf_progress_from_platform.return_value = {
            ('u1', ('sec',), 'platformdone'): {'a': None},
            ('u1', ('sec',), 'platformdoing'): {'b': 100},
        }
        solver._read_row_statuses_from_platform.return_value = {
            ('u1', ('sec',), 'platformdone'): 'done',
            ('u1', ('sec',), 'platformdoing'): 'doing',
        }
        verdicts = m.AISolver._leaf_verdicts(
            solver, tabs, 'https://ucloud.unipus.cn/app/cmgt/resource-detail/1')
        self.assertEqual([v['confirmed'] for v in verdicts], [True, False])
        self.assertEqual(tabs[0]['_leaf_summary']['rowStatusText'], '已完成')
        self.assertEqual(tabs[1]['_leaf_summary']['rowStatusText'], '进行中')
        self.assertEqual(tabs[1]['_leaf_summary']['excludedCount'], 0)

    def test_relaxed_caliber_does_not_confirm_when_platform_still_in_progress(self):
        solver = solver_stub()
        tabs = [{
            'l1_title': 'OnlyDiscussion', 'display': 'OnlyDiscussion', 'section': 'Sec',
            '_unit_id': 'u1',
            '_leaf_nodes': [
                {'nodeId': 'a', 'tabType': 'text', 'finishProgress': 100},
                {'nodeId': 'b', 'tabType': 'discussion', 'finishProgress': None},
            ],
        }]
        solver._read_leaf_progress_from_platform.return_value = {
            ('u1', ('sec',), 'onlydiscussion'): {'a': 100, 'b': None},
        }
        solver._read_row_statuses_from_platform.return_value = {
            ('u1', ('sec',), 'onlydiscussion'): 'doing',
        }
        verdicts = m.AISolver._leaf_verdicts(
            solver, tabs, 'https://ucloud.unipus.cn/app/cmgt/resource-detail/1')
        self.assertFalse(verdicts[0]['confirmed'])
        summary = tabs[0]['_leaf_summary']
        self.assertTrue(summary['automatableComplete'])
        self.assertEqual(summary['excludedCount'], 1)
        self.assertEqual(summary['basisText'], '平台行状态：进行中')

    def test_leaf_verdicts_platform_status_wins_when_leaves_empty(self):
        solver = solver_stub()
        tabs = [
            {'l1_title': 'EmptyLeaves', 'display': 'EmptyLeaves', 'section': 'Sec',
             '_unit_id': 'u1', '_leaf_nodes': []},
            {'l1_title': 'NoMapping', 'display': 'NoMapping', 'section': 'Sec',
             '_unit_id': 'u1', '_leaf_nodes': None},
        ]
        solver._read_row_statuses_from_platform.return_value = {
            ('u1', ('sec',), 'emptyleaves'): 'doing',
            ('u1', ('sec',), 'nomapping'): 'done',
        }
        verdicts = m.AISolver._leaf_verdicts(
            solver, tabs, 'https://ucloud.unipus.cn/app/cmgt/resource-detail/1')
        self.assertEqual([v['confirmed'] for v in verdicts], [False, True])
        self.assertEqual(tabs[0]['_leaf_summary']['basis'], 'platform')
        self.assertEqual(tabs[0]['_leaf_summary']['rowStatusText'], '进行中')
        self.assertFalse(tabs[0]['_leaf_summary']['confirmed'])

    def test_leaf_verdicts_require_platform_confirmation_for_ungraded_pages(self):
        """不计分/访问即完成页（Exercise 1、Learning objectives 等）也要平台确认：
        平台仍是“未开始/进行中”时不能本地判完成，否则任务会消失、重扫又出现。"""
        solver = solver_stub()
        tabs = [
            # 平台行状态 todo -> 待确认（页面停留不够，平台没记账）
            {'l1_title': 'Exercise 1', 'display': 'Exercise 1', 'section': 'Sec',
             '_unit_id': 'u1', 'is_scored': False,
             '_leaf_nodes': [{'nodeId': 'a', 'tabType': 'text', 'finishProgress': None}]},
            # 平台状态取不到（unknown）-> 沿用本地判定
            {'l1_title': 'Learning objectives', 'display': 'Learning objectives',
             'section': 'Sec', '_unit_id': 'u1', 'is_scored': False,
             '_leaf_nodes': [{'nodeId': 'b', 'tabType': 'text', 'finishProgress': 0}]},
            # 平台明确 doing（进行中）：即使不计分也应保守拦下
            {'l1_title': 'Learning objectives 2', 'display': 'Learning objectives 2',
             'section': 'Sec', '_unit_id': 'u1', 'is_scored': False,
             '_leaf_nodes': [{'nodeId': 'c', 'tabType': 'text', 'finishProgress': None}]},
        ]
        solver._read_row_statuses_from_platform.return_value = {
            ('u1', ('sec',), 'exercise 1'): 'todo',
            ('u1', ('sec',), 'learning objectives'): 'unknown',
            ('u1', ('sec',), 'learning objectives 2'): 'doing',
        }
        solver._read_leaf_progress_from_platform.return_value = None
        verdicts = m.AISolver._leaf_verdicts(
            solver, tabs, 'https://ucloud.unipus.cn/app/cmgt/resource-detail/1')
        self.assertEqual([v['confirmed'] for v in verdicts], [False, True, False])
        self.assertEqual(tabs[0]['_leaf_summary']['basis'], 'platform')
        self.assertFalse(tabs[0]['_leaf_summary']['confirmed'])
        self.assertEqual(tabs[1]['_leaf_summary']['basis'], 'ungraded')
        self.assertTrue(tabs[2]['_leaf_summary']['confirmed'] is False)

    def test_stop_before_platform_check_marks_all_unconfirmed(self):
        solver = solver_stub()
        solver._should_stop.return_value = True
        tabs = [
            {'id': 'task-0', 'l1_title': 'First', 'display': 'First', 'status': 'done',
             '_leaf_nodes': [{'nodeId': 'a', 'tabType': 'text', 'finishProgress': 100}]},
            {'id': 'task-1', 'l1_title': 'Second', 'display': 'Second', 'status': 'done',
             '_leaf_nodes': None},
        ]
        failed, unconfirmed = [], []
        confirmed = m.AISolver._apply_leaf_completion(
            solver, tabs, 'https://ucloud.unipus.cn/app/cmgt/resource-detail/1',
            unconfirmed.append, failed)
        self.assertEqual(confirmed, 0)
        self.assertEqual(len(unconfirmed), 2)
        self.assertEqual(failed, ['First', 'Second'])
        for tab in tabs:
            self.assertEqual(tab['status'], 'unknown')
            self.assertEqual(tab['status_text'], '待确认')
            self.assertEqual(tab['skip_reason'], 'unverified')
            self.assertEqual(tab['unverified_reason'], 'stopped')
            self.assertFalse(tab['_leaf_summary']['confirmed'])
        self.assertIn('因停止', tabs[0]['_leaf_summary']['basisText'])

    def test_exception_in_platform_check_marks_all_unconfirmed(self):
        solver = solver_stub()
        solver._leaf_verdicts.side_effect = RuntimeError('probe failed')
        tabs = [
            {'id': 'task-0', 'l1_title': 'First', 'display': 'First', 'status': 'done',
             '_leaf_nodes': [{'nodeId': 'a', 'tabType': 'text', 'finishProgress': 100}]},
            {'id': 'task-1', 'l1_title': 'Second', 'display': 'Second', 'status': 'done',
             '_leaf_nodes': None},
        ]
        failed, unconfirmed = [], []
        confirmed = m.AISolver._apply_leaf_completion(
            solver, tabs, 'https://ucloud.unipus.cn/app/cmgt/resource-detail/1',
            unconfirmed.append, failed)
        self.assertEqual(confirmed, 0)
        self.assertEqual(len(unconfirmed), 2)
        self.assertEqual(failed, ['First', 'Second'])
        for tab in tabs:
            self.assertEqual(tab['status'], 'unknown')
            self.assertEqual(tab['status_text'], '待确认')
            self.assertEqual(tab['skip_reason'], 'unverified')
            self.assertEqual(tab['unverified_reason'], 'error')
            self.assertFalse(tab['_leaf_summary']['confirmed'])
        self.assertIn('因异常', tabs[0]['_leaf_summary']['basisText'])

    def test_workbench_task_skipped_upload_unchecks_and_logs(self):
        controller = object.__new__(WorkbenchController)
        controller._lock = threading.RLock()
        controller._selected = {'task-0'}
        controller._completed = 0
        controller._add_log = MagicMock()
        task = {'id': 'task-0', 'l1_title': 'Upload', 'skip_reason': 'upload'}
        controller._task_skipped(task)
        self.assertNotIn('task-0', controller._selected)
        controller._add_log.assert_called_once()
        self.assertIn('待你手动上传', controller._add_log.call_args[0][0])

    def test_leaf_verdicts_use_fresh_platform_progress_and_keep_no_leaf_path(self):
        solver = solver_stub()
        confirmed_leaf = [{'nodeId': 'a', 'tabType': 'task', 'finishProgress': 100}]
        stale_leaf = [{'nodeId': 'b', 'tabType': 'text', 'finishProgress': None}]
        tabs = [
            {'l1_title': 'Fresh', 'display': 'Fresh', 'section': 'Sec', '_unit_id': 'u1',
             '_leaf_nodes': stale_leaf},
            {'l1_title': 'StillEmpty', 'display': 'StillEmpty', 'section': 'Sec', '_unit_id': 'u1',
             '_leaf_nodes': confirmed_leaf},
            {'l1_title': 'NoLeaf', 'display': 'NoLeaf', 'section': 'Sec', '_unit_id': 'u1',
             '_leaf_nodes': []},
            {'l1_title': 'Unmapped', 'display': 'Unmapped', 'section': 'Sec', '_unit_id': 'u1',
             '_leaf_nodes': None},
        ]
        solver._read_leaf_progress_from_platform.return_value = {
            ('u1', ('sec',), 'fresh'): {'b': 100},
            ('u1', ('sec',), 'stillempty'): {'a': None},
        }
        verdicts = m.AISolver._leaf_verdicts(solver, tabs, 'https://ucloud.unipus.cn/app/cmgt/resource-detail/1')
        self.assertEqual([v['confirmed'] for v in verdicts], [True, False, True, True])

    def test_leaf_verdicts_fall_back_to_scan_snapshot_when_platform_unreadable(self):
        solver = solver_stub()
        tabs = [
            {'l1_title': 'AlreadyDone', 'display': 'AlreadyDone', 'section': 'Sec', '_unit_id': 'u1',
             '_leaf_nodes': [{'nodeId': 'a', 'tabType': 'text', 'finishProgress': 100}]},
            {'l1_title': 'NotRecorded', 'display': 'NotRecorded', 'section': 'Sec', '_unit_id': 'u1',
             '_leaf_nodes': [{'nodeId': 'b', 'tabType': 'text', 'finishProgress': None}]},
        ]
        solver._read_leaf_progress_from_platform.return_value = None
        verdicts = m.AISolver._leaf_verdicts(solver, tabs, 'https://ucloud.unipus.cn/app/cmgt/resource-detail/1')
        self.assertEqual([v['confirmed'] for v in verdicts], [True, False])

    def test_leaf_verdicts_prefer_platform_row_status(self):
        solver = solver_stub()
        tabs = [
            {'l1_title': 'PlatformDone', 'display': 'PlatformDone', 'section': 'Sec',
             '_unit_id': 'u1',
             '_leaf_nodes': [{'nodeId': 'a', 'tabType': 'discussion', 'finishProgress': None}]},
            {'l1_title': 'PlatformDoing', 'display': 'PlatformDoing', 'section': 'Sec',
             '_unit_id': 'u1',
             '_leaf_nodes': [{'nodeId': 'b', 'tabType': 'text', 'finishProgress': 100}]},
        ]
        solver._read_leaf_progress_from_platform.return_value = {
            ('u1', ('sec',), 'platformdone'): {'a': None},
            ('u1', ('sec',), 'platformdoing'): {'b': 100},
        }
        solver._read_row_statuses_from_platform.return_value = {
            ('u1', ('sec',), 'platformdone'): 'done',
            ('u1', ('sec',), 'platformdoing'): 'doing',
        }
        verdicts = m.AISolver._leaf_verdicts(
            solver, tabs, 'https://ucloud.unipus.cn/app/cmgt/resource-detail/1')
        self.assertEqual([v['confirmed'] for v in verdicts], [True, False])
        self.assertEqual(tabs[0]['_leaf_summary']['rowStatusText'], '已完成')
        self.assertEqual(tabs[1]['_leaf_summary']['rowStatusText'], '进行中')
        self.assertEqual(tabs[1]['_leaf_summary']['excludedCount'], 0)

    def test_relaxed_caliber_does_not_confirm_when_platform_still_in_progress(self):
        solver = solver_stub()
        tabs = [{
            'l1_title': 'OnlyDiscussion', 'display': 'OnlyDiscussion', 'section': 'Sec',
            '_unit_id': 'u1',
            '_leaf_nodes': [
                {'nodeId': 'a', 'tabType': 'text', 'finishProgress': 100},
                {'nodeId': 'b', 'tabType': 'discussion', 'finishProgress': None},
            ],
        }]
        solver._read_leaf_progress_from_platform.return_value = {
            ('u1', ('sec',), 'onlydiscussion'): {'a': 100, 'b': None},
        }
        solver._read_row_statuses_from_platform.return_value = {
            ('u1', ('sec',), 'onlydiscussion'): 'doing',
        }
        verdicts = m.AISolver._leaf_verdicts(
            solver, tabs, 'https://ucloud.unipus.cn/app/cmgt/resource-detail/1')
        self.assertFalse(verdicts[0]['confirmed'])
        summary = tabs[0]['_leaf_summary']
        self.assertTrue(summary['automatableComplete'])
        self.assertEqual(summary['excludedCount'], 1)
        self.assertEqual(summary['basisText'], '平台行状态：进行中')

    def test_stop_before_platform_check_marks_all_unconfirmed(self):
        solver = solver_stub()
        solver._should_stop.return_value = True
        tabs = [
            {'id': 'task-0', 'l1_title': 'First', 'display': 'First', 'status': 'done',
             '_leaf_nodes': [{'nodeId': 'a', 'tabType': 'text', 'finishProgress': 100}]},
            {'id': 'task-1', 'l1_title': 'Second', 'display': 'Second', 'status': 'done',
             '_leaf_nodes': None},
        ]
        failed, unconfirmed = [], []
        confirmed = m.AISolver._apply_leaf_completion(
            solver, tabs, 'https://ucloud.unipus.cn/app/cmgt/resource-detail/1',
            unconfirmed.append, failed)
        self.assertEqual(confirmed, 0)
        self.assertEqual(len(unconfirmed), 2)
        self.assertEqual(failed, ['First', 'Second'])
        for tab in tabs:
            self.assertEqual(tab['status'], 'unknown')
            self.assertEqual(tab['status_text'], '待确认')
            self.assertEqual(tab['skip_reason'], 'unverified')
            self.assertEqual(tab['unverified_reason'], 'stopped')
            self.assertFalse(tab['_leaf_summary']['confirmed'])
        self.assertIn('因停止', tabs[0]['_leaf_summary']['basisText'])

    def test_exception_in_platform_check_marks_all_unconfirmed(self):
        solver = solver_stub()
        solver._leaf_verdicts.side_effect = RuntimeError('probe failed')
        tabs = [
            {'id': 'task-0', 'l1_title': 'First', 'display': 'First', 'status': 'done',
             '_leaf_nodes': [{'nodeId': 'a', 'tabType': 'text', 'finishProgress': 100}]},
            {'id': 'task-1', 'l1_title': 'Second', 'display': 'Second', 'status': 'done',
             '_leaf_nodes': None},
        ]
        failed, unconfirmed = [], []
        confirmed = m.AISolver._apply_leaf_completion(
            solver, tabs, 'https://ucloud.unipus.cn/app/cmgt/resource-detail/1',
            unconfirmed.append, failed)
        self.assertEqual(confirmed, 0)
        self.assertEqual(len(unconfirmed), 2)
        self.assertEqual(failed, ['First', 'Second'])
        for tab in tabs:
            self.assertEqual(tab['status'], 'unknown')
            self.assertEqual(tab['status_text'], '待确认')
            self.assertEqual(tab['skip_reason'], 'unverified')
            self.assertEqual(tab['unverified_reason'], 'error')
            self.assertFalse(tab['_leaf_summary']['confirmed'])
        self.assertIn('因异常', tabs[0]['_leaf_summary']['basisText'])

    def test_workbench_task_unconfirmed_marks_unknown_and_keeps_selection(self):
        controller = object.__new__(WorkbenchController)
        controller._lock = threading.RLock()
        controller._selected = set()
        controller._completed = 1
        controller._add_log = MagicMock()
        task = {'id': 'task-0', 'l1_title': 'Sample', 'status': 'done'}
        controller._task_unconfirmed(task)
        self.assertEqual(task['status'], 'unknown')
        self.assertEqual(task['status_text'], '待确认')
        self.assertIn('task-0', controller._selected)
        self.assertEqual(controller._completed, 1)

    def test_workbench_task_unconfirmed_uses_reason_specific_log(self):
        for reason, expected_substr in (
            ('stopped', '已停止'),
            ('error', '核对异常'),
            ('platform', '平台未确认完成'),
        ):
            with self.subTest(reason=reason):
                controller = object.__new__(WorkbenchController)
                controller._lock = threading.RLock()
                controller._selected = set()
                controller._completed = 1
                controller._add_log = MagicMock()
                task = {'id': 'task-0', 'l1_title': 'Sample', 'status': 'done',
                        'unverified_reason': reason}
                controller._task_unconfirmed(task)
                msg = controller._add_log.call_args[0][0]
                self.assertIn(expected_substr, msg)
                self.assertNotIn('叶子进度未全部达标', msg)

    def test_high_scores_use_existing_retry_thresholds(self):
        solver = solver_stub()
        solver.config = SimpleNamespace(score_threshold=80, record_score_threshold=70)
        for kind, threshold in ((m.QuestionType.SINGLE_CHOICE, 80), (m.QuestionType.RECORD, 70)):
            solver._last_question_types = {kind}
            self.assertFalse(m.AISolver._score_is_abnormal(solver, 97))
            self.assertFalse(m.AISolver._score_is_abnormal(solver, threshold))
            self.assertTrue(m.AISolver._score_is_abnormal(solver, threshold - 1))


class QuestionIntegrityTests(QuietTests):
    def test_every_text_and_listening_input_must_be_filled(self):
        for kind in (m.QuestionType.TEXT, m.QuestionType.LISTENING_FILL_IN):
            for results, expected in (([True, False], False), ([True, True], True)):
                with self.subTest(kind=kind, results=results):
                    executor = m.AnswerExecutor(MagicMock())
                    executor._fill_text_input_verified = MagicMock(side_effect=results)
                    inputs = [object(), object()]
                    question = m.Question(1, 'Fill both', kind, None, inputs=inputs,
                                          banked_blanks=[{'input': element} for element in inputs])
                    self.assertEqual(executor.execute(question, '1. alpha\n2. beta'), expected)

    def test_missing_answers_do_not_complete_multi_input_question(self):
        executor = m.AnswerExecutor(MagicMock())
        executor._fill_text_input_verified = MagicMock(return_value=True)
        question = m.Question(1, 'Fill both', m.QuestionType.TEXT, None,
                              inputs=[object(), object()])
        self.assertFalse(executor.execute(question, '1. alpha'))

    def test_every_dropdown_blank_must_be_selected(self):
        for results, expected in (([True, False], False), ([True, True], True)):
            with self.subTest(results=results):
                executor = m.AnswerExecutor(MagicMock())
                executor._force_select_by_js = MagicMock(side_effect=results)
                question = m.Question(1, 'Select both', m.QuestionType.DROPDOWN_SELECT, None,
                                      banked_blanks=[{'element': MagicMock()} for _ in results])
                with patch.object(m, 'ActionChains'), patch.object(m, 'WebDriverWait') as wait:
                    wait.return_value.until.return_value = None
                    self.assertEqual(executor.execute(question, '1. alpha\n2. beta'), expected)

    def test_missing_dropdown_answer_prevents_selection(self):
        executor = m.AnswerExecutor(MagicMock())
        question = m.Question(1, 'Select both', m.QuestionType.DROPDOWN_SELECT, None,
                              banked_blanks=[{'element': object()}, {'element': object()}])
        self.assertFalse(executor.execute(question, '1. alpha'))
        executor.driver.execute_script.assert_not_called()

    def test_dropdown_verification_error_is_not_success(self):
        driver = MagicMock()
        wrapper = MagicMock()
        wrapper.find_element.side_effect = NoSuchElementException('answer missing')
        # D 组实现改用 execute_script 读显示文本做验证：统一返回空串模拟「选不上/读不到」。
        driver.execute_script.return_value = ''
        question = m.Question(1, 'Select', m.QuestionType.DROPDOWN_SELECT, None,
                              banked_blanks=[{'element': wrapper}])
        with patch.object(m, 'ActionChains'), patch.object(m, 'WebDriverWait'):
            self.assertFalse(m.AnswerExecutor(driver).execute(question, '1. alpha'))

    def test_dropdown_dom_text_alone_does_not_confirm_selection(self):
        driver, wrapper = MagicMock(), MagicMock()
        wrapper.find_element.return_value.text = 'alpha'
        executor = m.AnswerExecutor(driver)
        for result, expected in (('dom_updated', False), ('react_onChange_triggered', True)):
            with self.subTest(result=result):
                driver.execute_script.return_value = result
                self.assertEqual(executor._force_select_by_js(wrapper, 'alpha'), expected)

    def test_unparsed_interactive_container_marks_page_incomplete(self):
        parser = m.QuestionParser(MagicMock())
        parser._is_discussion_board_page = lambda: False
        containers = [MagicMock(), MagicMock()]
        widget = MagicMock()
        widget.is_displayed.return_value = True
        containers[1].find_elements.return_value = [widget]
        parser._find_containers = lambda: containers
        parser._extract_directions_from_page = lambda: ''
        parser._is_really_visible = lambda _: True
        parsed = m.Question(1, 'Choose', m.QuestionType.SINGLE_CHOICE, containers[0],
                            options=[m.Option('A', 'Answer', None)])
        parser._parse_single = MagicMock(side_effect=[parsed, None])
        self.assertEqual(len(parser.parse_all()[0]), 1)
        self.assertTrue(parser.incomplete)
        containers[1].find_elements.return_value = []
        parser._parse_single.side_effect = [parsed, None]
        parser.parse_all()
        self.assertFalse(parser.incomplete)

    def test_parse_exception_preserves_incomplete_state(self):
        parser = m.QuestionParser(MagicMock())
        parser._is_discussion_board_page = lambda: False
        container = MagicMock()
        widget = MagicMock()
        widget.is_displayed.return_value = True
        container.find_elements.return_value = [widget]
        parser._find_containers = lambda: [container]
        parser._extract_directions_from_page = lambda: ''
        parser._is_really_visible = lambda _: True
        parser._parse_single = MagicMock(side_effect=ValueError('unsupported question'))
        with self.assertLogs(m.logger, level='ERROR'):
            self.assertEqual(parser.parse_all()[0], [])
        self.assertTrue(parser.incomplete)


class MaterialTests(QuietTests):
    def media_solver(self):
        solver = solver_stub()
        solver.ai_client = object.__new__(m.OpenAICompatibleClient)
        solver.ai_client.force_reset('first')
        solver._processed_audio_tabs = set()
        solver._processed_audio_context = solver.ai_client.material_messages
        solver._processed_video_tabs = set()
        solver._skipped_video_tabs = set()
        solver._video_transcripts = {}
        return solver

    def test_empty_audio_is_retried_and_never_starts_prefetch(self):
        solver = self.media_solver()
        solver._has_video_on_page.return_value = False
        solver._has_audio_on_page.return_value = True
        solver._extract_audio_urls_from_page.return_value = ['https://example.test/audio.mp3']
        solver.video_handler.transcriber.transcribe.side_effect = ['', 'The interview.']
        notify = MagicMock()
        with patch.object(m, 'find_record_buttons', return_value=[]), \
                patch.object(m.AudioStrategy, 'is_audio_only_page', return_value=False):
            self.assertFalse(m.AISolver._preprocess_audio_if_needed(solver, 'Task', 0, 0, False, notify))
            notify.assert_not_called()
            self.assertFalse(solver._processed_audio_tabs)
            self.assertTrue(m.AISolver._preprocess_audio_if_needed(solver, 'Task', 0, 0, False, notify))
        notify.assert_called_once()
        self.assertIn('The interview.', str(solver.ai_client.material_messages))

    def test_failed_media_blocks_answering_in_both_entry_paths(self):
        for method in ('_preprocess_video_if_needed', '_preprocess_audio_if_needed'):
            for accumulation in (False, True):
                with self.subTest(method=method, accumulation=accumulation):
                    solver = solver_stub()
                    getattr(solver, method).return_value = False
                    solver._prepare_media_prefetch.return_value = None
                    if accumulation:
                        result = m.AISolver._process_tab_with_accumulation(solver, 'Task', 0, 0)
                        solver._process_current_tab_content.assert_not_called()
                    else:
                        result = m.AISolver._process_current_tab_content(solver, 'Chapter', 'Task', 0, 0)
                    self.assertFalse(result)
                    solver.ai_client.ask.assert_not_called()

    def test_whitespace_transcripts_are_not_cached_or_prefetched(self):
        for media in ('audio', 'video'):
            with self.subTest(media=media):
                solver = self.media_solver()
                solver._has_video_on_page.return_value = media == 'video'
                solver._has_audio_on_page.return_value = True
                solver._extract_audio_urls_from_page.return_value = ['https://example.test/audio.mp3']
                solver.video_handler.transcriber.transcribe.return_value = ' \n '
                solver.video_handler._get_video_info.return_value = {'url': 'https://example.test/video.mp4'}
                solver.video_handler.video_transcript = ' \n '
                solver.video_handler._play_video_and_handle_popups.return_value = True
                notify = MagicMock()
                with patch.object(m, 'find_record_buttons', return_value=[]), \
                        patch.object(m.AudioStrategy, 'is_audio_only_page', return_value=False):
                    result = getattr(m.AISolver, f'_preprocess_{media}_if_needed')(
                        solver, 'Task', 0, 0, False, notify)
                self.assertFalse(result)
                self.assertFalse(solver._processed_audio_tabs | solver._processed_video_tabs)
                self.assertFalse(solver.ai_client.material_messages)
                notify.assert_not_called()

    def test_video_material_is_restored_after_reset_without_replaying(self):
        solver = self.media_solver()
        solver._has_video_on_page.return_value = True
        solver.video_handler._get_video_info.return_value = {'url': 'https://example.test/video.mp4'}
        solver.video_handler.video_transcript = 'The train leaves at nine.'
        solver.video_handler._play_video_and_handle_popups.return_value = True
        self.assertTrue(m.AISolver._preprocess_video_if_needed(solver, 'Task', 0, 0, False))
        solver.ai_client.force_reset('second')
        self.assertTrue(m.AISolver._preprocess_video_if_needed(solver, 'Task', 0, 0, False))
        self.assertIn('The train leaves at nine.', str(solver.ai_client.material_messages))
        solver.video_handler._play_video_and_handle_popups.assert_called_once()

    def test_video_transcript_is_injected_before_prefetch(self):
        solver = self.media_solver()
        solver._has_video_on_page.return_value = True
        solver.video_handler._get_video_info.return_value = {'url': 'https://example.test/video.mp4'}
        solver.video_handler.video_transcript = 'The interview.'
        def play(on_transcript):
            on_transcript('The interview.')
            return True
        solver.video_handler._play_video_and_handle_popups.side_effect = play
        notify = MagicMock(side_effect=lambda _: self.assertIn(
            'The interview.', str(solver.ai_client.material_messages)))
        self.assertTrue(m.AISolver._preprocess_video_if_needed(solver, 'Task', 0, 0, False, notify))
        notify.assert_called_once()

    def test_empty_video_transcript_is_retried(self):
        solver = self.media_solver()
        solver._has_video_on_page.return_value = True
        solver.video_handler._get_video_info.return_value = {'url': 'https://example.test/video.mp4'}
        solver.video_handler.video_transcript = ''
        solver.video_handler._play_video_and_handle_popups.return_value = True
        self.assertFalse(m.AISolver._preprocess_video_if_needed(solver, 'Task', 0, 0, False))
        self.assertFalse(solver._processed_video_tabs)
        solver.video_handler.ensure_transcript.return_value = 'Recovered transcript.'
        self.assertTrue(m.AISolver._preprocess_video_if_needed(solver, 'Task', 0, 0, False))
        solver.video_handler.ensure_transcript.assert_called_once_with('https://example.test/video.mp4')

    def test_failed_playback_is_not_cached_as_completed(self):
        solver = self.media_solver()
        solver._has_video_on_page.return_value = True
        solver.video_handler._get_video_info.return_value = {'url': 'https://example.test/video.mp4'}
        solver.video_handler.video_transcript = 'Transcript.'
        solver.video_handler._play_video_and_handle_popups.return_value = False
        self.assertFalse(m.AISolver._preprocess_video_if_needed(solver, 'Task', 0, 0, False))
        self.assertFalse(solver._processed_video_tabs | solver._skipped_video_tabs)

    def test_reading_cache_expires_with_ai_context(self):
        solver = self.media_solver()
        solver._load_learning_inline.return_value = False
        solver._loaded_reading_units = {('directory', 0, '', '')}
        solver._loaded_reading_context = solver.ai_client.material_messages
        self.assertTrue(m.AISolver._load_reading_context(solver, 'directory', 0))
        solver.driver.switch_to.new_window.assert_not_called()
        solver.ai_client.force_reset('second')
        solver.driver.switch_to.new_window.side_effect = RuntimeError('offline read failure')
        self.assertFalse(m.AISolver._load_reading_context(solver, 'directory', 0))
        solver.driver.switch_to.new_window.assert_called_once()


class VideoPlaybackTests(QuietTests):
    def handler(self):
        handler = object.__new__(m.VideoHandler)
        handler.driver = MagicMock()
        handler.stop_requested = threading.Event()
        handler.stop_monitoring = threading.Event()
        return handler

    def test_missing_video_returns_failure(self):
        handler = self.handler()
        handler.driver.find_element.side_effect = NoSuchElementException('video missing')
        self.assertFalse(handler._play_video(10))

    def test_only_ended_playback_returns_success(self):
        handler = self.handler()
        handler.driver.execute_script.side_effect = [{'current': 10, 'ended': True, 'duration': 10}]
        self.assertTrue(handler._wait_for_video_complete(object(), 10))
        handler.driver.execute_script.side_effect = [{'current': 9.9, 'ended': False, 'duration': 10}]
        with patch.object(m.time, 'time', side_effect=[0, 0, 0, 40]):
            self.assertFalse(handler._wait_for_video_complete(object(), 10))

    def test_handle_propagates_playback_result(self):
        handler = self.handler()
        handler._check_video_completed = lambda: False
        handler._play_video_and_handle_popups = lambda: False
        self.assertFalse(handler.handle(m.Question(1, 'Watch', m.QuestionType.VIDEO, None)))

    def test_popup_handling_pause_extends_video_timeout(self):
        handler = self.handler()
        handler._handling_popup = threading.Event()
        handler._handling_popup.set()
        handler.stop_requested.wait = MagicMock(side_effect=lambda _: (handler._handling_popup.clear(), False)[1])
        handler.driver.execute_script.side_effect = [{'current': 320, 'ended': True, 'duration': 320}]
        # start=0, popup_start=150, popup_end=240 (90s paused -> effective elapsed 150 < max_wait 190)
        with patch.object(m.time, 'time', side_effect=[0, 150, 240]):
            self.assertTrue(handler._wait_for_video_complete(object(), 320))

    def test_stalled_video_auto_resumes_when_no_popup(self):
        handler = self.handler()
        handler._handling_popup = threading.Event()
        handler.stop_requested.wait = MagicMock(return_value=False)
        handler._find_popup_question = MagicMock(return_value=None)
        handler._resume_video_if_paused = MagicMock(return_value=True)
        handler.driver.execute_script.side_effect = [
            {'current': 297, 'ended': False, 'duration': 320},
            {'current': 297, 'ended': False, 'duration': 320},
            {'current': 320, 'ended': True, 'duration': 320},
        ]
        with patch.object(m.time, 'time', side_effect=[0, 0, 0, 4, 4, 6]):
            self.assertTrue(handler._wait_for_video_complete(object(), 320))
        handler._resume_video_if_paused.assert_called_once()

    def test_popup_monitor_resumes_video_and_clears_handling_flag(self):
        handler = self.handler()
        handler._handling_popup = threading.Event()
        handler.video_transcript = 'Video transcript.'
        handler.stop_requested.wait = MagicMock(return_value=False)
        popup = MagicMock()
        popup.is_displayed.return_value = True
        popup.text = 'Question 1'
        handler._find_popup_question = MagicMock(side_effect=[popup, None])
        handler._parse_popup_question = MagicMock(return_value={
            'question': 'Q?',
            'options': [{'letter': 'A', 'text': 'One'}, {'letter': 'B', 'text': 'Two'}],
        })
        seen_handling = []
        def select_answer(_):
            seen_handling.append(handler._handling_popup.is_set())
            return 'A'
        handler._intelligent_select_answer = MagicMock(side_effect=select_answer)
        handler._click_option = MagicMock(return_value=True)
        handler._click_submit_if_exists = MagicMock(return_value=True)
        handler._resume_video_if_paused = MagicMock(side_effect=lambda: (handler.stop_monitoring.set(), True)[1])
        handler._monitor_popup_questions()
        self.assertEqual(seen_handling, [True])
        self.assertFalse(handler._handling_popup.is_set())
        handler._resume_video_if_paused.assert_called_once()

    def test_popup_ai_uses_configured_model_budget_and_exact_letter(self):
        handler = self.handler()
        handler.config = SimpleNamespace(model='deepseek-reasoner', temperature=0.3, max_tokens=32768)
        handler.video_transcript = 'The speaker mentions solar energy as the main solution.'
        handler.analyzer_client = MagicMock()
        handler.analyzer_client.chat.completions.create.return_value = SimpleNamespace(
            choices=[SimpleNamespace(message=SimpleNamespace(content='Based on the video, the answer is C.'))]
        )
        question_data = {
            'question': 'What is the main solution?',
            'options': [
                {'letter': 'A', 'text': 'Coal power'},
                {'letter': 'B', 'text': 'Wind turbines'},
                {'letter': 'C', 'text': 'Solar energy'},
            ],
        }
        chosen = handler._intelligent_select_answer(question_data)
        self.assertEqual(chosen, 'C')
        kwargs = handler.analyzer_client.chat.completions.create.call_args.kwargs
        self.assertEqual(kwargs['model'], 'deepseek-reasoner')
        self.assertGreaterEqual(kwargs['max_tokens'], 512)

    def test_popup_ai_handles_none_content_from_reasoning_model(self):
        handler = self.handler()
        handler.config = SimpleNamespace(model='deepseek-reasoner', temperature=0.3, max_tokens=2048)
        handler.video_transcript = 'Solar energy is highlighted throughout the clip.'
        handler.analyzer_client = MagicMock()
        handler.analyzer_client.chat.completions.create.return_value = SimpleNamespace(
            choices=[SimpleNamespace(message=SimpleNamespace(content=None))]
        )
        question_data = {
            'question': 'What is highlighted?',
            'options': [
                {'letter': 'A', 'text': 'Coal power'},
                {'letter': 'B', 'text': 'Solar energy'},
            ],
        }
        self.assertEqual(handler._intelligent_select_answer(question_data), 'B')


class LoginTests(QuietTests):
    def test_failed_login_input_never_prints_credentials(self):
        for exception in (False, True):
            with self.subTest(exception=exception):
                element = MagicMock()
                element.parent.execute_script.return_value = 'OLD_SECRET'
                element.get_attribute.return_value = 'OLD_SECRET'
                if exception:
                    element.parent.execute_script.side_effect = ValueError('NEW_SECRET')
                    element.send_keys.side_effect = ValueError('NEW_SECRET')
                output = io.StringIO()
                with contextlib.redirect_stdout(output):
                    self.assertFalse(m.UCampusBot._fill_login_input(element, 'NEW_SECRET', '密码'))
                self.assertNotIn('NEW_SECRET', output.getvalue())
                self.assertNotIn('OLD_SECRET', output.getvalue())


class PublishImageTests(QuietTests):
    def test_publish_choice_passes_required_image(self):
        solver = solver_stub()
        node = MagicMock()
        question = m.Question(1, 'Which picture?', m.QuestionType.SINGLE_CHOICE, node)
        solver.publish_parser = MagicMock()
        solver.publish_parser.unsupported = []
        solver.publish_parser.parse_group.return_value = [question]
        solver.publish_parser._question_nodes.return_value = [node]
        solver.publish_executor = MagicMock()
        solver.publish_executor.execute.return_value = False
        solver._publish_fill_format_hint.return_value = ''
        solver._requires_image_context = lambda questions: m.AISolver._requires_image_context(solver, questions)
        solver._question_screenshot.return_value = b'image'
        self.assertFalse(m.AISolver._publish_answer_group(solver, node, 'single_choice_group', 'key'))
        self.assertEqual(solver.ai_client.ask.call_args.kwargs['screenshot'], b'image')
        self.assertTrue(solver.ai_client.ask.call_args.kwargs['require_image'])

    def test_required_image_unavailable_prevents_api_request(self):
        client = object.__new__(m.OpenAICompatibleClient)
        client.client = MagicMock()
        self.assertIsNone(client.ask('Look at the picture', require_image=True))
        client.client.chat.completions.create.assert_not_called()


class UnitSelectionTests(QuietTests):
    def state(self, active=False, ready=True, linked=False, signature='old'):
        return dict(active=active, ready=ready, linked=linked, signature=signature)

    def until_once(self, predicate):
        if not predicate(None):
            raise TimeoutException('unit did not change')
        return True

    def test_inactive_or_stale_task_panel_blocks_unit_selection(self):
        for after in (self.state(), self.state(active=True), self.state(active=True, ready=False)):
            with self.subTest(after=after):
                driver = MagicMock()
                driver.find_elements.return_value = [MagicMock()]
                driver.execute_script.side_effect = [self.state(), None, after]
                with patch('unipus_helper.course_catalog.WebDriverWait') as wait:
                    wait.return_value.until.side_effect = self.until_once
                    with self.assertRaises(TimeoutException):
                        select_course_unit(driver, object())

    def test_confirmed_unit_panel_can_be_used(self):
        for after in (self.state(active=True, linked=True), self.state(active=True, signature='new')):
            with self.subTest(after=after):
                driver = MagicMock()
                driver.execute_script.side_effect = [self.state(), None, after]
                with patch('unipus_helper.course_catalog.WebDriverWait') as wait:
                    wait.return_value.until.side_effect = self.until_once
                    select_course_unit(driver, object())

    def test_delayed_unit_panel_waits_until_content_changes(self):
        driver = MagicMock()
        previous_task = MagicMock()
        previous_task.is_displayed.return_value = True
        driver.find_elements.return_value = [previous_task]
        driver.execute_script.side_effect = [
            self.state(), None, self.state(), self.state(active=True, ready=False),
            self.state(active=True), self.state(active=True, signature='new')]
        def until_ready(predicate):
            for _ in range(3):
                self.assertFalse(predicate(None))
            self.assertTrue(predicate(None))
        with patch('unipus_helper.course_catalog.WebDriverWait') as wait:
            wait.return_value.until.side_effect = until_ready
            select_course_unit(driver, object())

    def test_stopped_unit_selection_never_clicks(self):
        driver = MagicMock()
        stop = threading.Event()
        stop.set()
        with self.assertRaises(TimeoutException):
            select_course_unit(driver, object(), stop)
        driver.execute_script.assert_not_called()

    def selected_solver(self):
        solver = solver_stub()
        solver.driver.current_url = 'directory'
        solver.driver.execute_script.return_value = [{'index': 0, 'name': 'Practicing', 'section': 'Collocation'}]
        unit = MagicMock()
        unit.get_attribute.return_value = 'id-unit2-tab'
        container = MagicMock()
        container.find_elements.return_value = [unit]
        task = MagicMock()
        task.find_element.return_value.text = 'Practicing'
        solver.driver.find_elements.return_value = [task]
        tab = {'l1_title': 'Practicing', '_element': object(), '_unit_idx': 1,
               '_unit_id': 'unit2', 'section': 'Collocation', '_section_title': 'Collocation'}
        return solver, container, tab

    def test_failed_unit_switch_never_opens_same_named_task(self):
        solver, container, tab = self.selected_solver()
        with patch.object(m, 'WebDriverWait') as wait, \
                patch.object(m, 'select_course_unit', side_effect=TimeoutException('locked')):
            wait.return_value.until.return_value = container
            self.assertEqual(m.AISolver._process_selected_tab(solver, tab, 1, 2, 'Chapter', 'directory'), 'skipped')
        solver._process_tab_with_accumulation.assert_not_called()

    def test_context_is_reset_before_reading_materials_are_loaded(self):
        solver, container, tab = self.selected_solver()
        solver.ai_client = object.__new__(m.OpenAICompatibleClient)
        solver.ai_client.force_reset('previous')
        passage = 'Reference text with enough detail to provide the reading context for this task.'
        solver._load_reading_context.side_effect = lambda *args, **kwargs: solver.ai_client.add_passage_if_new(passage)
        def process_tab(*_args):
            m.AISolver._ensure_reading_context_for_ai(solver)
            return bool(solver.ai_client.material_messages)
        solver._process_tab_with_accumulation.side_effect = process_tab
        with patch.object(m, 'WebDriverWait') as wait, patch.object(m, 'select_course_unit'):
            wait.return_value.until.return_value = container
            self.assertEqual(m.AISolver._process_selected_tab(solver, tab, 1, 2, 'Chapter', 'directory'), 'done')
        self.assertIn(passage, str(solver.ai_client.material_messages))

    def test_section_mismatch_blocks_same_named_task(self):
        solver, container, tab = self.selected_solver()
        solver.driver.execute_script.return_value = [{'index': 0, 'name': 'Practicing', 'section': 'Other section'}]
        # 点击逻辑已收敛到 _click_publish_task_by_name；MagicMock 会把它替换成恒真桩，
        # 这里委托真实实现，确保“分节索引不一致就跳过”的判断真的被执行。
        solver._click_publish_task_by_name.side_effect = (
            lambda *args, **kwargs: m.AISolver._click_publish_task_by_name(solver, *args, **kwargs))
        with patch.object(m, 'WebDriverWait') as wait, patch.object(m, 'select_course_unit'):
            wait.return_value.until.return_value = container
            self.assertEqual(m.AISolver._process_selected_tab(solver, tab, 1, 2, 'Chapter', 'directory'), 'skipped')
        solver._process_tab_with_accumulation.assert_not_called()

    def test_task_page_not_opened_after_click_reloads_and_retries_once(self):
        solver, container, tab = self.selected_solver()
        solver._click_publish_task_by_name.return_value = True
        solver._wait_task_page_opened.side_effect = [False, True]
        solver._process_selected_tab.side_effect = (
            lambda *args, **kwargs: m.AISolver._process_selected_tab(solver, *args, **kwargs))
        with patch.object(m, 'WebDriverWait') as wait, patch.object(m, 'select_course_unit'):
            wait.return_value.until.return_value = container
            status = m.AISolver._process_selected_tab(solver, tab, 1, 2, 'Chapter', 'directory')
        self.assertEqual(status, 'done')
        self.assertEqual(solver._click_publish_task_by_name.call_count, 2)
        timeouts = [call.kwargs.get('timeout')
                    for call in solver._wait_task_page_opened.call_args_list]
        self.assertEqual(timeouts, [12.0, 8.0])
        self.assertEqual(solver.driver.get.call_count, 3)

    def test_task_click_not_found_skips_without_reload(self):
        solver, container, tab = self.selected_solver()
        solver._click_publish_task_by_name.return_value = False
        with patch.object(m, 'WebDriverWait') as wait, patch.object(m, 'select_course_unit'):
            wait.return_value.until.return_value = container
            status = m.AISolver._process_selected_tab(solver, tab, 1, 2, 'Chapter', 'directory')
        self.assertEqual(status, 'skipped')
        self.assertEqual(solver.driver.get.call_count, 1)
        solver._wait_task_page_opened.assert_not_called()

    def test_current_locked_task_never_opens_player(self):
        solver, container, tab = self.selected_solver()
        solver.driver.execute_script.return_value = [
            {'index': 0, 'name': 'Practicing', 'section': 'Collocation', 'status': '已锁定'}]
        with patch.object(m, 'WebDriverWait') as wait, patch.object(m, 'select_course_unit'):
            wait.return_value.until.return_value = container
            self.assertEqual(m.AISolver._process_selected_tab(solver, tab, 1, 2, 'Chapter', 'directory'), 'error')
        solver._process_tab_with_accumulation.assert_not_called()

    def test_process_selected_tab_passes_settle_timeout_and_waits_for_placeholder_locked_status(self):
        solver, container, tab = self.selected_solver()
        tab['status'] = 'todo'
        solver.driver.execute_script.side_effect = [
            [{'index': 0, 'name': 'Practicing', 'section': 'Collocation', 'status': '已锁定'}],
            [{'index': 0, 'name': 'Practicing', 'section': 'Collocation', 'status': '未开始'}],
            None,
        ]
        with patch.object(m, 'WebDriverWait') as wait, \
                patch.object(m, 'select_course_unit') as select_unit:
            wait.return_value.until.return_value = container
            status = m.AISolver._process_selected_tab(solver, tab, 1, 2, 'Chapter', 'directory')
        self.assertEqual(status, 'done')
        self.assertGreater(select_unit.call_args.kwargs.get('settle_timeout', 0), 0)

    def test_scan_does_not_label_old_tasks_as_locked_unit(self):
        catalog = CourseCatalogMixin()
        catalog.driver = MagicMock()
        catalog.driver.current_url = 'https://example.test/directory'
        catalog.solver = SimpleNamespace(_is_publish_page=lambda: False)
        catalog.gui_log_queue = queue.Queue()
        catalog.logger = MagicMock()
        catalog.WebDriverWait = MagicMock()
        catalog.EC = m.EC
        catalog.By = m.By
        unit = MagicMock()
        unit.get_attribute.return_value = 'id-unit2-tab'
        catalog.WebDriverWait.return_value.until.return_value.find_elements.return_value = [unit]
        catalog.driver.execute_script.side_effect = ['Unit 2', False]
        with patch('unipus_helper.course_catalog.select_course_unit', side_effect=TimeoutException('locked')):
            self.assertEqual(catalog._scan_course_directory(), [])
        self.assertEqual(catalog.driver.execute_script.call_count, 2)


class PublishTaskNavigationTests(QuietTests):
    class _Anchor:
        def __init__(self, target):
            self.target = target

        def get_attribute(self, name):
            return self.target if name == 'target' else None

    class _NameElement:
        def __init__(self, text, anchor):
            self.text = text
            self.anchor = anchor

        def find_element(self, by, value):
            if by == m.By.XPATH and self.anchor is not None:
                return self.anchor
            raise NoSuchElementException('no anchor')

    class _Row:
        def __init__(self, name_element, anchor):
            self.name_element = name_element
            self.anchor = anchor

        def is_displayed(self):
            return True

        def find_element(self, by, value):
            if by == m.By.CSS_SELECTOR and 'taskTypeName' in value:
                return self.name_element
            if by == m.By.CSS_SELECTOR and value == 'a[href]' and self.anchor is not None:
                return self.anchor
            raise NoSuchElementException('no anchor')

    class _Driver:
        def __init__(self, rows, url, marker=False, body_name=None,
                     content=False, player=False, intro_video=False):
            self.rows = rows
            self.current_url = url
            self.marker = marker
            self.body_name = body_name
            self.content = content
            self.player = player
            self.intro_video = intro_video
            self.calls = []

        def find_elements(self, _by, _value):
            return self.rows

        def execute_script(self, script, *args):
            self.calls.append((script, args))
            if 'data-question-id' in script:
                name = args[0] if args else ''
                if self.marker or self.content:
                    return True
                if self.player:
                    return (not name) or bool(
                        self.body_name and name == self.body_name)
                return False
            if 'setAttribute' in script:
                args[0].target = '_self'
            elif '.click()' in script:
                self.current_url = 'https://example.test/task'

    def _solver(self, driver):
        solver = object.__new__(m.AISolver)
        solver.driver = driver
        solver.stop_requested = threading.Event()
        return solver

    def test_click_normalizes_blank_target_before_clicking(self):
        anchor = self._Anchor('_blank')
        name = self._NameElement('Practicing', anchor)
        row = self._Row(name, anchor)
        driver = self._Driver([row], 'https://example.test/directory')
        solver = self._solver(driver)
        with patch.object(m.PublishPlayer, 'find_frame', return_value=None):
            self.assertTrue(m.AISolver._click_publish_task_by_name(
                solver, 'Practicing', {0}, 'https://example.test/directory'))
        self.assertEqual(anchor.target, '_self')
        normalized = [i for i, (script, _args) in enumerate(driver.calls)
                      if 'setAttribute' in script]
        clicked = [i for i, (script, _args) in enumerate(driver.calls) if '.click()' in script]
        self.assertTrue(normalized and clicked)
        self.assertLess(normalized[0], clicked[0])

    def test_click_returns_true_when_page_has_not_opened_yet(self):
        anchor = self._Anchor('_self')
        name = self._NameElement('Practicing', anchor)
        row = self._Row(name, anchor)
        driver = self._Driver([row], 'https://example.test/directory')
        solver = self._solver(driver)
        solver._wait_task_page_opened = MagicMock(return_value=False)
        self.assertTrue(m.AISolver._click_publish_task_by_name(
            solver, 'Practicing', {0}, 'https://example.test/directory'))
        self.assertEqual(solver._wait_task_page_opened.call_count, 2)

    def test_wait_task_page_opened_detects_same_tab_navigation(self):
        driver = self._Driver([], 'https://example.test/task', marker=True)
        solver = self._solver(driver)
        with patch.object(m.PublishPlayer, 'find_frame', return_value=None):
            self.assertTrue(m.AISolver._wait_task_page_opened(
                solver, 'https://example.test/directory'))

    def test_wait_task_page_opened_returns_false_on_unchanged_directory(self):
        driver = self._Driver([], 'https://example.test/directory')
        solver = self._solver(driver)
        with patch.object(m.PublishPlayer, 'find_frame', return_value=None), \
                patch.object(m.time, 'monotonic', side_effect=[0.0, 0.0, 100.0]):
            self.assertFalse(m.AISolver._wait_task_page_opened(
                solver, 'https://example.test/directory'))

    def test_wait_task_page_opened_detects_player_frame(self):
        driver = self._Driver([], 'https://example.test/directory')
        solver = self._solver(driver)
        with patch.object(m.PublishPlayer, 'find_frame', return_value=object()):
            self.assertTrue(m.AISolver._wait_task_page_opened(
                solver, 'https://example.test/directory'))

    def test_wait_task_page_opened_returns_false_on_login_redirect(self):
        driver = self._Driver([], 'https://uai.unipus.cn/sso/index.html?service=ucloud')
        solver = self._solver(driver)
        with patch.object(m.PublishPlayer, 'find_frame', return_value=None), \
                patch.object(m.time, 'monotonic', side_effect=[0.0, 0.0, 100.0]):
            self.assertFalse(m.AISolver._wait_task_page_opened(
                solver, 'https://example.test/directory'))

    def test_wait_task_page_opened_detects_task_name_marker(self):
        # 视频任务页：有实际播放器容器，且页面标题（此处用 heading 文本模拟）含目标任务名
        driver = self._Driver([], 'https://example.test/reader', player=True,
                              body_name='Unit Reading')
        solver = self._solver(driver)
        with patch.object(m.PublishPlayer, 'find_frame', return_value=None):
            self.assertTrue(m.AISolver._wait_task_page_opened(
                solver, 'https://example.test/directory', task_name='Unit Reading'))

    def test_wait_task_page_opened_returns_false_on_intro_video_page(self):
        # 过渡页只有课程介绍视频（裸 <video>），没有题面/正文容器/播放器标记
        driver = self._Driver([], 'https://example.test/intro', intro_video=True)
        solver = self._solver(driver)
        with patch.object(m.PublishPlayer, 'find_frame', return_value=None), \
                patch.object(m.time, 'monotonic', side_effect=[0.0, 0.0, 100.0]):
            self.assertFalse(m.AISolver._wait_task_page_opened(
                solver, 'https://example.test/directory', task_name='Unit Reading'))

    def test_task_page_marker_rejects_bare_media_and_body_text(self):
        script = m.AISolver.TASK_PAGE_MARKER_JS
        self.assertNotIn('audio, video', script)
        self.assertIn('.video-js', script)
        self.assertIn('data-question-id', script)

    def test_task_page_marker_recognizes_course_v2_containers(self):
        script = m.AISolver.TASK_PAGE_MARKER_JS
        for selector in ('.question-common-course-page', '.pc-header-tabs-container',
                         '.layout-container', '.layoutBody-container',
                         '.question-common-abs-choice', '.itest-section'):
            self.assertIn(selector, script)

    def test_wait_task_page_opened_accepts_hash_route_change_with_marker(self):
        driver = self._Driver(
            [], 'https://ucontent.unipus.cn/_pc_default/pc.html#/courseware/u1/t1', marker=True)
        solver = self._solver(driver)
        with patch.object(m.PublishPlayer, 'find_frame', return_value=None):
            self.assertTrue(m.AISolver._wait_task_page_opened(
                solver, 'https://ucontent.unipus.cn/_pc_default/pc.html#/courseware/home',
                task_name='Exercise 1'))


class Issue73ReliabilityTests(QuietTests):
    def _selected_unit_solver(self):
        solver = solver_stub()
        solver.driver.current_url = 'https://ucloud.unipus.cn/app/cmgt/resource-detail/20001217174'
        solver.driver.title = 'U校园'
        unit = MagicMock()
        unit.get_attribute.return_value = 'id-unit5-tab'
        container = MagicMock()
        container.find_elements.return_value = [unit]
        task = MagicMock()
        task.is_displayed.return_value = True
        task.find_element.return_value.text = 'Reading'
        solver.driver.find_elements.return_value = [task]
        tab = {
            'l1_title': 'Reading',
            '_element': object(),
            '_unit_idx': 4,
            '_unit_id': 'unit5',
            'section': 'Unit test',
            '_section_title': 'Unit test',
        }
        return solver, container, tab

    def test_directory_reload_recovers_from_spa_timeout(self):
        solver, container, tab = self._selected_unit_solver()
        solver.driver.execute_script.side_effect = [
            {'url': solver.driver.current_url, 'title': 'U校园', 'body_head': '加载中'},
            {'url': solver.driver.current_url, 'title': 'U校园', 'body_head': '正在加载菜单…'},
            [{'index': 0, 'name': 'Reading', 'section': 'Unit test'}],
            None,
        ]
        with patch.object(m, 'WebDriverWait') as wait, patch.object(m, 'select_course_unit'):
            wait.return_value.until.side_effect = [
                TimeoutException('spa slow 1'),
                TimeoutException('spa slow 2'),
                container,
            ]
            status = m.AISolver._process_selected_tab(
                solver, tab, 1, 2, 'Ch', solver.driver.current_url
            )
        self.assertEqual(status, 'done')
        self.assertEqual(solver.driver.get.call_count, 3)

    def test_unit_switch_error_log_strips_stacktrace_and_includes_page_state(self):
        solver, container, tab = self._selected_unit_solver()
        solver.driver.execute_script.return_value = {
            'url': 'https://ucloud.unipus.cn/app/cmgt/resource-detail/123',
            'title': 'U校园',
            'body_head': '正在加载菜单…',
        }
        buf = io.StringIO()
        with patch.object(m, 'WebDriverWait') as wait, \
                patch.object(m, 'select_course_unit',
                             side_effect=TimeoutException('Message: \nStacktrace:\n\tGetHandleVerifier [0x00007F]')), \
                contextlib.redirect_stdout(buf):
            wait.return_value.until.return_value = container
            status = m.AISolver._process_selected_tab(
                solver, tab, 1, 2, 'Ch', solver.driver.current_url
            )
        self.assertEqual(status, 'skipped')
        out = buf.getvalue()
        self.assertNotIn('GetHandleVerifier', out)
        self.assertIn('TimeoutException', out)
        self.assertIn('正在加载菜单…', out)
        self.assertIn('https://ucloud.unipus.cn/app/cmgt/resource-detail/123', out)

    def test_select_course_unit_handles_identical_signature_after_settle(self):
        driver = MagicMock()
        previous_task = MagicMock()
        previous_task.is_displayed.return_value = True
        driver.find_elements.return_value = [previous_task]
        same_before = {'active': False, 'ready': True, 'linked': False, 'signature': 'same', 'taskCount': 45}
        same_active = {'active': True, 'ready': True, 'linked': False, 'signature': 'same', 'taskCount': 45}
        not_ready = {'active': True, 'ready': False, 'linked': False, 'signature': 'same', 'taskCount': 0}
        driver.execute_script.side_effect = [
            same_before, None, same_active, not_ready, same_active, same_active, same_active
        ]

        def until_loop(predicate):
            self.assertFalse(predicate(None))  # active -> starts timer
            self.assertFalse(predicate(None))  # not_ready -> resets timer
            self.assertFalse(predicate(None))  # active again -> starts timer at t=2.0
            self.assertFalse(predicate(None))  # t=3.0 -> < 2.5s
            self.assertTrue(predicate(None))   # t=4.6 -> >= 2.5s

        with patch('unipus_helper.course_catalog.WebDriverWait') as wait, \
                patch('unipus_helper.course_catalog.time.monotonic', side_effect=[0.0, 2.0, 3.0, 4.6]):
            wait.return_value.until.side_effect = until_loop
            select_course_unit(driver, object(), stable_same_signature_sec=2.5)

    def test_my_voice_upload_waits_until_uploading_finishes_or_toast_succeeds(self):
        executor = m.AnswerExecutor(MagicMock())
        question = m.Question(1, 'Project', m.QuestionType.MY_VOICE_TEXT, MagicMock())

        executor.driver.execute_script.side_effect = [
            {'has_item': True, 'uploading': True, 'toast_success': False, 'toast_fail': False, 'fallback': False},
            {'has_item': True, 'uploading': True, 'toast_success': False, 'toast_fail': False, 'fallback': False},
            {'has_item': True, 'uploading': False, 'toast_success': True, 'toast_fail': False, 'fallback': False},
        ]
        with patch.object(m.time, 'monotonic', side_effect=[0.0, 0.2, 0.6, 1.0]):
            self.assertTrue(executor._wait_my_voice_upload_ready(question, timeout=20))

        js_code = executor.driver.execute_script.call_args[0][0]
        self.assertIn('.media-status-done', js_code)
        self.assertIn('.media-status-uploading', js_code)

        executor.driver.execute_script.side_effect = [
            {'has_item': True, 'uploading': False, 'toast_success': False, 'toast_fail': True, 'fallback': False},
        ]
        with patch.object(m.time, 'monotonic', side_effect=[0.0, 0.2]):
            self.assertFalse(executor._wait_my_voice_upload_ready(question, timeout=20))

        executor.driver.execute_script.return_value = {
            'has_item': True, 'uploading': True, 'toast_success': False, 'toast_fail': False, 'fallback': False
        }
        executor.driver.execute_script.side_effect = None
        with patch.object(m.time, 'monotonic', side_effect=[0.0, 0.5, 21.0]):
            self.assertFalse(executor._wait_my_voice_upload_ready(question, timeout=20))

    def test_submit_wait_extends_timeout_during_icorrect_grading_without_resubmit(self):
        solver = solver_stub()
        btn = object()
        solver._find_visible_submit_button.side_effect = [btn, btn, None]
        solver.driver.find_element.return_value.text = 'Please wait'
        solver.driver.execute_script.side_effect = [
            {'reqCount': 1, 'inFlight': 0, 'gradingPending': True, 'submitSucceeded': False, 'lastError': ''},
            '',
            {'reqCount': 2, 'inFlight': 0, 'gradingPending': True, 'submitSucceeded': False, 'lastError': ''},
            '评测中',
        ]
        with patch.object(m.time, 'time', side_effect=[0, 10, 22, 25]):
            self.assertTrue(m.AISolver._wait_for_submit_complete(solver, timeout=18, grading_timeout=60))
        solver.executor.submit.assert_not_called()

    def test_submit_wait_retries_submit_after_info_overlay_dismissed_and_aborts_on_validation_error(self):
        solver = solver_stub()
        calls = {'n': 0}
        def dialog_side_effect():
            calls['n'] += 1
            if calls['n'] == 1:
                solver._last_dialog_kind = 'info_overlay'
                return True
            solver._last_dialog_kind = None
            return False
        solver._handle_confirm_dialog.side_effect = dialog_side_effect
        solver.driver.execute_script.return_value = {
            'reqCount': 0, 'inFlight': 0, 'gradingPending': False, 'submitSucceeded': False, 'lastError': ''
        }
        solver._find_visible_submit_button.return_value = None
        with patch.object(m.time, 'time', side_effect=[0, 1, 2]):
            self.assertTrue(m.AISolver._wait_for_submit_complete(solver))
        solver.executor.submit.assert_called_once()

        solver2 = solver_stub()
        def validation_dialog():
            solver2._last_dialog_kind = 'validation_error'
            solver2._last_dialog_text = '还有3道题没有作答'
            return True
        solver2._handle_confirm_dialog.side_effect = validation_dialog
        with patch.object(m.time, 'time', side_effect=[0, 1]):
            self.assertFalse(m.AISolver._wait_for_submit_complete(solver2))
        solver2.executor.submit.assert_not_called()

    def test_confirm_dialog_scoped_to_modals_and_supports_submit_button(self):
        solver = solver_stub()
        solver.driver.execute_script.return_value = {'kind': 'confirm', 'text': '确认提交?'}
        self.assertTrue(m.AISolver._handle_confirm_dialog(solver))
        self.assertEqual(solver._last_dialog_kind, 'confirm')
        js_code = solver.driver.execute_script.call_args[0][0]
        self.assertIn('[role="dialog"]', js_code)
        self.assertIn('确认提交', js_code)
        self.assertIn('提交', js_code)
        self.assertIn('取消', js_code)


if __name__ == '__main__':
    unittest.main()
