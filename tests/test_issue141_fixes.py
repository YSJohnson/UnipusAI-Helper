"""Issue #141 离线回归测试：无题干听力多选、录音 stale 恢复、多录音小题切换与无条件提交重定位。"""

import base64
import contextlib
import io
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from selenium.common.exceptions import StaleElementReferenceException
from selenium.webdriver.common.by import By

import UnipusAI_Helper as helper
from UnipusAI_Helper import (
    AISolver,
    Option,
    PromptBuilder,
    PublishAnswerExecutor,
    PublishQuestionParser,
    Question,
    QuestionType,
)
from unipus_helper.accuracy_control import AccuracyController


class _QuietTest(unittest.TestCase):
    def setUp(self):
        capture = contextlib.redirect_stdout(io.StringIO())
        capture.__enter__()
        self.addCleanup(capture.__exit__, None, None, None)


class _FrameContext:
    entered = True

    def __init__(self, _driver):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        return False


class _StopEvent:
    def __init__(self):
        self._flag = False

    def is_set(self):
        return self._flag

    def set(self):
        self._flag = True

    def wait(self, _seconds):
        return self._flag


class PublishChoiceEmptyStemTests(_QuietTest):
    def test_multi_question_listening_choices_with_empty_stem_are_kept(self):
        parser = PublishQuestionParser(driver=None)
        node1 = SimpleNamespace(tag='q1')
        node2 = SimpleNamespace(tag='q2')
        node3_empty_opts = SimpleNamespace(tag='q3')
        group = SimpleNamespace(tag='group')

        parser._question_nodes = lambda _g: [node1, node2, node3_empty_opts]
        parser._stem_text = lambda _n, skip_class='': ''
        parser.group_direction = lambda _g: 'Part 1 News report'
        parser._question_type = lambda _n: 'single_choice'
        parser._choice_options = lambda n, group_type='': (
            [] if n is node3_empty_opts
            else [Option(letter='A', text='Opt A', element=None), Option(letter='B', text='Opt B', element=None)]
        )

        questions = parser._parse_choices(group, 'single_choice_group', start_number=1)

        self.assertEqual(len(questions), 2)
        self.assertEqual([q.number for q in questions], [1, 2])
        self.assertEqual([q.text for q in questions], ['Question 1', 'Question 2'])

    def test_single_question_empty_stem_still_prefers_group_direction(self):
        parser = PublishQuestionParser(driver=None)
        node1 = SimpleNamespace(tag='q1')
        group = SimpleNamespace(tag='group')

        parser._question_nodes = lambda _g: [node1]
        parser._stem_text = lambda _n, skip_class='': ''
        parser.group_direction = lambda _g: 'Listen and choose the best answer.'
        parser._question_type = lambda _n: 'single_choice'
        parser._choice_options = lambda _n, group_type='': [
            Option(letter='A', text='Yes', element=None),
            Option(letter='B', text='No', element=None),
        ]

        questions = parser._parse_choices(group, 'single_choice_group', start_number=1)

        self.assertEqual(len(questions), 1)
        self.assertEqual(questions[0].text, 'Listen and choose the best answer.')


class PublishRecordStaleRecoveryTests(_QuietTest):
    def test_answer_record_recovers_when_question_element_goes_stale(self):
        calls = {'count': 0, 'uploaded': [], 'clicks': 0}

        class RecordBtn:
            def __init__(self, owner):
                self.owner = owner

        class RecordNode:
            def __init__(self, qid, *, stale_on_state=False, stale_on_stop=False):
                self.qid = qid
                self.stale_on_state = stale_on_state
                self.stale_on_stop = stale_on_stop
                self.state_reads = 0
                self.button = RecordBtn(self)

            def get_attribute(self, name):
                if name == 'data-question-id':
                    return self.qid
                return ''

            def find_elements(self, by, selector):
                if by == By.CSS_SELECTOR and 'i-record_record-wave-wrapper' in selector:
                    if self.stale_on_stop and calls['clicks'] >= 1:
                        raise StaleElementReferenceException('stale stop button')
                    return [self.button]
                return []

        old_node = RecordNode('q-rec-1', stale_on_state=True, stale_on_stop=True)
        fresh_node = RecordNode('q-rec-1')
        group = MagicMock()
        group.find_elements.return_value = []

        driver = MagicMock()

        def find_elements_by_css(by, selector):
            if by == By.CSS_SELECTOR and 'q-rec-1' in selector:
                return [fresh_node]
            return []

        driver.find_elements.side_effect = find_elements_by_css

        def exec_script(script, *args):
            if 'window.__ucRec' in script:
                root = args[0]
                if getattr(root, 'stale_on_state', False) and calls['clicks'] >= 1:
                    raise StaleElementReferenceException('stale state root')
                return {'calls': calls['count'], 'uploaded': list(calls['uploaded'])}
            if 'data-ipublish-question-group-type' in script:
                return group
            if '准备时长' in script:
                return 0
            return None

        driver.execute_script.side_effect = exec_script
        driver.execute_async_script.return_value = {'ok': True, 'dur': 0.2}

        executor = PublishAnswerExecutor(driver, stop_requested=_StopEvent())
        executor._speech_audio = lambda _text, _idx=0: b'WAV_BYTES'

        q = Question(
            number=1,
            text='Share your thoughts.',
            q_type=QuestionType.RECORD,
            element=old_node,
            group=group,
            question_id='q-rec-1',
            group_key='oral_personal_state_group:g1:q-rec-1',
            record_items=[{'url': '', 'text': '', 'sample': None, 'group_type': 'oral_personal_state_group', 'question_id': 'q-rec-1'}],
        )

        def fake_safe_click(_drv, btn):
            calls['clicks'] += 1
            calls['count'] += 1
            if calls['clicks'] == 2:
                calls['uploaded'].append('https://cdn.unipus.cn/rec-1.mp3')
            return isinstance(btn, RecordBtn)

        with patch.object(helper.WebDriverHelper, 'safe_click', side_effect=fake_safe_click):
            ok = executor._answer_record(q, 'Hello everyone.')

        self.assertTrue(ok)
        self.assertIs(q.element, fresh_node)
        self.assertEqual(calls['clicks'], 2)


class PublishMultiRecordFlowTests(_QuietTest):
    def _make_fake_record_dom(self):
        state = {'active': 0, 'rendered': 'old'}

        class HandleBtn:
            def __init__(self, text, disabled=False):
                self.text = text
                self.disabled = disabled

            def get_attribute(self, name):
                if name == 'class':
                    return 'disabled' if self.disabled else 'enabled'
                return ''

        class FakeNode:
            def __init__(self, qid, idx, version):
                self.qid = qid
                self.idx = idx
                self.version = version

            def _ensure_alive(self):
                if self.version != state['rendered']:
                    raise StaleElementReferenceException(f'stale node {self.qid} ({self.version})')

            def get_attribute(self, name):
                self._ensure_alive()
                if name == 'data-question-id':
                    return self.qid
                return ''

            def is_displayed(self):
                self._ensure_alive()
                return state['active'] == self.idx

        class FakeGroup:
            def __init__(self, version):
                self.version = version
                self.nodes = [FakeNode('q1', 0, version), FakeNode('q2', 1, version)]

            def _ensure_alive(self):
                if self.version != state['rendered']:
                    raise StaleElementReferenceException(f'stale group ({self.version})')

            def get_attribute(self, name):
                self._ensure_alive()
                if name == 'data-ipublish-question-group-type':
                    return 'oral_personal_state_group'
                return ''

            def find_elements(self, by, selector):
                self._ensure_alive()
                if by == By.CSS_SELECTOR and 'q-oral-header_handle-btn' in selector:
                    return [
                        HandleBtn('上一个', disabled=(state['active'] == 0)),
                        HandleBtn('下一个', disabled=(state['active'] == 1)),
                    ]
                if by == By.CSS_SELECTOR and 'insert-audio' in selector:
                    return []
                return []

        old_group = FakeGroup('old')
        fresh_group = FakeGroup('fresh')
        return state, old_group, fresh_group, HandleBtn

    def test_multi_record_group_completes_all_subquestions_and_relocates_submit_group(self):
        state, old_group, fresh_group, _HandleBtn = self._make_fake_record_dom()

        solver = object.__new__(AISolver)
        solver.stop_requested = _StopEvent()
        solver.driver = MagicMock()
        solver.prompt_builder = PromptBuilder(SimpleNamespace(accumulated_passages=[]))
        solver.ai_client = MagicMock()
        solver.ai_client.enabled = True
        solver.ai_client.ask.side_effect = ['Speech for Q1.', 'Speech for Q2.']
        solver._accuracy_controller = lambda: AccuracyController(100.0, 100.0)
        solver._question_screenshot = lambda _questions: None
        solver._requires_image_context = lambda _questions: False
        solver._publish_prepare_media = lambda _group, **kwargs: True
        solver._publish_wait_group_rendered = lambda g, **kwargs: g is fresh_group or g is old_group
        solver._publish_processed_groups = set()
        solver._skip_record_mode = lambda: 'off'
        solver._ai_available = lambda: True

        parser = MagicMock(spec=PublishQuestionParser)
        parser.unsupported = []
        parser.group_submitted.return_value = False
        parser.group_key.return_value = 'oral_personal_state_group:g1:q1,q2'
        parser.group_direction.return_value = 'Answer both questions.'
        parser._question_nodes.side_effect = lambda g: g.nodes
        solver.publish_parser = parser

        q1 = Question(
            number=1,
            text='1. First question?',
            q_type=QuestionType.RECORD,
            element=old_group.nodes[0],
            group=old_group,
            question_id='q1',
            group_key='oral_personal_state_group:g1:q1,q2',
            record_items=[{'url': '', 'text': '', 'sample': None, 'group_type': 'oral_personal_state_group', 'question_id': 'q1'}],
        )
        q2 = Question(
            number=2,
            text='2. Second question?',
            q_type=QuestionType.RECORD,
            element=old_group.nodes[1],
            group=old_group,
            question_id='q2',
            group_key='oral_personal_state_group:g1:q1,q2',
            record_items=[{'url': '', 'text': '', 'sample': None, 'group_type': 'oral_personal_state_group', 'question_id': 'q2'}],
        )
        parser.parse_group.return_value = [q1, q2]

        current_group = lambda: fresh_group if state['rendered'] == 'fresh' else old_group
        parser.collect_groups.side_effect = lambda: [{'element': current_group()}]
        solver._publish_scoped_groups = lambda items: [item for item in items if item['element'] is current_group()]
        solver._publish_find_group_by_key = lambda _key: current_group()
        solver._publish_group_index = lambda _key: 0

        executor = MagicMock(spec=PublishAnswerExecutor)
        executor.last_rejection = ''
        executor.reveal_group.return_value = True
        executor.dismiss_rules_popup.return_value = False  # No popup closed, still must relocate submit_group
        executor.publish_record_uploaded.return_value = False
        executor.find_submit_button.return_value = SimpleNamespace(text='提交', is_displayed=lambda: True)

        executed_qids = []

        def fake_execute(question, _answer):
            executed_qids.append(question.question_id)
            if question.question_id == 'q1':
                # Simulate React re-rendering DOM right after Q1 finishes
                state['rendered'] = 'fresh'
            return True

        executor.execute.side_effect = fake_execute

        submitted_groups = []

        def fake_submit(group, **_kwargs):
            submitted_groups.append(group)
            return True

        executor.submit.side_effect = fake_submit
        solver.publish_executor = executor

        def fake_safe_click(_drv, btn):
            if btn.text == '下一个' and not btn.disabled:
                state['active'] = 1
                return True
            if btn.text == '上一个' and not btn.disabled:
                state['active'] = 0
                return True
            return False

        with patch.object(helper, 'PublishFrameContext', _FrameContext), \
             patch.object(helper.PublishPlayer, 'reset'), \
             patch.object(helper.time, 'sleep'), \
             patch.object(helper.WebDriverHelper, 'safe_click', side_effect=fake_safe_click):
            outcome = solver._publish_answer_group(
                old_group,
                'oral_personal_state_group',
                'oral_personal_state_group:g1:q1,q2',
                answer_index=0,
            )

        self.assertEqual(outcome, 'submitted')
        self.assertEqual(executed_qids, ['q1', 'q2'])
        self.assertEqual(state['active'], 1)
        self.assertIs(submitted_groups[0], fresh_group)
        self.assertIs(q2.element, fresh_group.nodes[1])


class ScreenshotOverrideTests(_QuietTest):
    def test_skips_device_metrics_override_when_viewport_already_large_enough(self):
        solver = object.__new__(AISolver)
        solver.config = SimpleNamespace(screenshot=True)
        solver.driver = MagicMock()
        solver.driver.execute_script.side_effect = [
            [1600, 1250],
            False,
            {'x': 0, 'y': 0, 'w': 800, 'h': 500},
        ]
        png_bytes = b'\x89PNG_NO_OVERRIDE'
        solver.driver.execute_cdp_cmd.return_value = {'data': base64.b64encode(png_bytes).decode('ascii')}
        q = Question(number=1, text='Q1', q_type=QuestionType.RECORD, element=MagicMock(), group=MagicMock())

        with patch.object(helper.time, 'sleep'):
            shot = solver._question_screenshot([q])

        self.assertEqual(shot, png_bytes)
        cdp_cmds = [call.args[0] for call in solver.driver.execute_cdp_cmd.call_args_list]
        self.assertEqual(cdp_cmds, ['Page.captureScreenshot'])


if __name__ == '__main__':
    unittest.main()
