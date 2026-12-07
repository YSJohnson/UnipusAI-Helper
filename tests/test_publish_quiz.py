import contextlib
import io
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, call, patch

from UnipusAI_Helper import (
    AISolver,
    Option,
    PromptBuilder,
    PublishAnswerExecutor,
    PublishPlayer,
    PublishQuestionParser,
    PublishTaskScope,
    Question,
    QuestionType,
)
from unipus_helper.accuracy_control import AccuracyController


class QuietQuizTests(unittest.TestCase):
    def setUp(self):
        capture = contextlib.redirect_stdout(io.StringIO())
        capture.__enter__()
        self.addCleanup(capture.__exit__, None, None, None)


class PromptTextDirectionTests(QuietQuizTests):
    def _builder(self):
        return PromptBuilder(SimpleNamespace(accumulated_passages=[]))

    def test_chinese_to_english_translation_prompt(self):
        builder = self._builder()
        q = Question(
            number=1,
            text='中国在绿色能源领域取得了显著进展。',
            q_type=QuestionType.TEXT,
            element=None,
            directions='Translate the following passage into English.',
        )
        prompt = builder.build([q])
        self.assertIn('翻译成英文', prompt)
        self.assertIn('不要保留中文原文或题号', prompt)

    def test_english_to_chinese_ignores_into_english_in_stem(self):
        builder = self._builder()
        q = Question(
            number=1,
            text='The classic novel was first translated into English in 1920.',
            q_type=QuestionType.TEXT,
            element=None,
            directions='Translate the following passage into Chinese.',
        )
        prompt = builder.build([q])
        self.assertIn('翻译成中文', prompt)
        self.assertNotIn('翻译成英文', prompt)

    def test_non_translation_question_with_into_english_is_not_misclassified(self):
        builder = self._builder()
        q = Question(
            number=1,
            text='When was the classic novel translated into English?',
            q_type=QuestionType.TEXT,
            element=None,
            directions='Answer the following question briefly.',
        )
        prompt = builder.build([q])
        self.assertIn('如果不是翻译题，那么只用英文回答', prompt)
        self.assertNotIn('翻译题：', prompt)

    def test_generic_translation_direction_falls_back_by_cjk_presence(self):
        builder = self._builder()
        en_q = Question(
            number=1,
            text='Science advances through careful observation.',
            q_type=QuestionType.TEXT,
            element=None,
            directions='Translation',
        )
        zh_q = Question(
            number=1,
            text='请把这句话翻一下。',
            q_type=QuestionType.TEXT,
            element=None,
            directions='Translation',
        )
        self.assertIn('翻译成中文', builder.build([en_q]))
        self.assertIn('请按题目指示完成翻译', builder.build([zh_q]))

    def test_multi_item_translation_keeps_numbering_instruction(self):
        builder = self._builder()
        q1 = Question(number=1, text='第一句。', q_type=QuestionType.TEXT, element=None)
        q2 = Question(number=2, text='第二句。', q_type=QuestionType.TEXT, element=None)
        prompt = builder.build([q1, q2], global_directions='汉译英')
        self.assertIn('请按题号分别编号输出', prompt)
        self.assertNotIn('不要保留中文原文或题号', prompt)


class BlankSlicingAndGroupPromptTests(QuietQuizTests):
    def _solver(self):
        solver = object.__new__(AISolver)
        solver.stop_requested = threading.Event()
        solver.publish_executor = MagicMock(spec=PublishAnswerExecutor)
        solver.publish_parser = MagicMock(spec=PublishQuestionParser)
        solver.prompt_builder = PromptBuilder(SimpleNamespace(accumulated_passages=[]))
        solver.ai_client = MagicMock()
        solver._accuracy_controller = lambda: AccuracyController(100.0, 100.0)
        solver._question_screenshot = lambda questions: None
        solver._requires_image_context = lambda questions: False
        solver._publish_group_in_scope = lambda group: True
        solver._publish_prepare_media = lambda group, **kwargs: True
        solver._publish_wait_group_rendered = lambda group, **kwargs: True
        solver._publish_processed_groups = set()
        solver.driver = MagicMock()
        solver.publish_executor.reveal_group.return_value = True
        solver.publish_executor.dismiss_rules_popup.return_value = False
        solver.publish_executor.find_submit_button.return_value = SimpleNamespace(
            text='提交', is_displayed=lambda: True
        )
        solver.publish_executor.submit.return_value = True
        solver.publish_executor.execute.return_value = True
        return solver

    def test_first_question_slices_multi_question_blank_response(self):
        solver = self._solver()
        q1 = Question(
            number=1,
            text='(1) is important.',
            q_type=QuestionType.FILL_IN,
            element=None,
            blank_count=1,
        )
        q2 = Question(
            number=2,
            text='He has (1) and (2).',
            q_type=QuestionType.FILL_IN,
            element=None,
            blank_count=2,
        )
        self.assertEqual(
            solver._publish_answer_text(q1, '1.practice 2.patience 3.focus', 0, total_blanks=3),
            '1.practice',
        )
        prepared = solver._publish_prepare_answers([q1, q2], '1.practice 2.patience 3.focus')
        self.assertEqual(prepared, [(q1, '1.Practice'), (q2, '1.patience 2.focus')])

    def test_publish_answer_group_passes_total_blanks_for_first_question(self):
        solver = self._solver()
        group = MagicMock()
        q1 = Question(
            number=1,
            text='We need (1) today.',
            q_type=QuestionType.FILL_IN,
            element=MagicMock(),
            inputs=[MagicMock()],
            blank_count=1,
        )
        q2 = Question(
            number=2,
            text='She chose (1) and (2).',
            q_type=QuestionType.FILL_IN,
            element=MagicMock(),
            inputs=[MagicMock(), MagicMock()],
            blank_count=2,
        )
        solver.publish_parser.unsupported = []
        solver.publish_parser.group_direction.return_value = 'Choose words from the bank.'
        solver.publish_parser.parse_group.return_value = [q1, q2]
        solver.publish_parser._question_nodes.return_value = [q1.element, q2.element]
        solver._ai_available = lambda: True
        solver.ai_client.ask.return_value = '1.courage 2.wisdom 3.effort'
        solver._publish_submitted_count = lambda: 1
        solver._publish_group_index = lambda key: 0

        with patch('UnipusAI_Helper.PublishPlayer.reset'), \
                patch('UnipusAI_Helper.PublishFrameContext') as ctx:
            ctx.return_value.__enter__.return_value = SimpleNamespace(entered=True)
            outcome = solver._publish_answer_group(group, 'fill_blanks_choice_group', 'g1')

        self.assertEqual(outcome, 'submitted')
        self.assertEqual(
            solver.publish_executor.execute.call_args_list,
            [
                ((q1, '1.courage'),),
                ((q2, '1.wisdom 2.effort'),),
            ],
        )


class ExistingAnswerDetectionTests(QuietQuizTests):
    def _solver(self):
        solver = object.__new__(AISolver)
        solver.publish_executor = MagicMock(spec=PublishAnswerExecutor)
        return solver

    def test_detects_selected_options_and_inputs(self):
        solver = self._solver()
        q_choice = Question(
            number=1,
            text='Choose one',
            q_type=QuestionType.SINGLE_CHOICE,
            element=None,
            options=[Option('A', 'yes', None, is_selected=True)],
        )
        self.assertTrue(solver._publish_quiz_has_existing_answer([q_choice]))

        inp_empty = MagicMock()
        inp_empty.get_attribute.return_value = '   '
        q_empty = Question(number=1, text='Q', q_type=QuestionType.FILL_IN, element=None, inputs=[inp_empty])
        self.assertFalse(solver._publish_quiz_has_existing_answer([q_empty]))

        inp_filled = MagicMock()
        inp_filled.get_attribute.return_value = 'hello'
        q_filled = Question(number=1, text='Q', q_type=QuestionType.TEXT, element=None, inputs=[inp_filled])
        self.assertTrue(solver._publish_quiz_has_existing_answer([q_filled]))

    def test_dropdown_placeholders_do_not_false_positive_and_select_is_checked(self):
        solver = self._solver()
        for placeholder in ('请选择', '请选择...', 'Please select', 'Select one', '--- Choose ---'):
            with self.subTest(placeholder=placeholder):
                blank = MagicMock()
                blank.find_elements.return_value = []
                trigger = MagicMock()
                trigger.text = placeholder
                solver.publish_executor._dropdown_blanks.return_value = [blank]
                solver.publish_executor._dropdown_trigger.return_value = trigger
                q_dd = Question(number=1, text='(1)', q_type=QuestionType.DROPDOWN_SELECT, element=MagicMock())
                self.assertFalse(solver._publish_quiz_has_existing_answer([q_dd]))

        # Non-placeholder trigger value => True
        blank_answered = MagicMock()
        blank_answered.find_elements.return_value = []
        trigger_answered = MagicMock()
        trigger_answered.text = 'significant'
        solver.publish_executor._dropdown_blanks.return_value = [blank_answered]
        solver.publish_executor._dropdown_trigger.return_value = trigger_answered
        q_dd = Question(number=1, text='(1)', q_type=QuestionType.DROPDOWN_SELECT, element=MagicMock())
        self.assertTrue(solver._publish_quiz_has_existing_answer([q_dd]))

        # Native <select> value => True when non-placeholder
        sel = MagicMock()
        sel.get_attribute.return_value = 'optionA'
        blank_sel = MagicMock()
        blank_sel.find_elements.side_effect = lambda by, css: [sel] if css == 'select' else []
        solver.publish_executor._dropdown_blanks.return_value = [blank_sel]
        solver.publish_executor._dropdown_trigger.return_value = None
        self.assertTrue(solver._publish_quiz_has_existing_answer([q_dd]))

    def test_link_match_detects_existing_edges(self):
        solver = self._solver()
        group = MagicMock()
        q_link = Question(
            number=1,
            text='1. Left',
            q_type=QuestionType.LINK_MATCH,
            element=group,
            group=group,
        )
        solver.publish_executor._link_edge_count.return_value = 0
        self.assertFalse(solver._publish_quiz_has_existing_answer([q_link]))
        solver.publish_executor._link_edge_count.return_value = 2
        self.assertTrue(solver._publish_quiz_has_existing_answer([q_link]))


class PublishQuizFlowTests(QuietQuizTests):
    def _build_solver(self):
        solver = object.__new__(AISolver)
        solver.driver = MagicMock()
        solver.publish_parser = MagicMock(spec=PublishQuestionParser)
        solver.publish_executor = MagicMock(spec=PublishAnswerExecutor)
        solver.ai_client = MagicMock()
        solver.prompt_builder = PromptBuilder(SimpleNamespace(accumulated_passages=[]))
        solver.stop_requested = threading.Event()
        solver._last_tab_outcome = ''
        solver._publish_scoped_groups = lambda groups: groups
        solver._publish_prepare_media = lambda element: True
        solver._accuracy_controller = lambda: AccuracyController(100.0, 100.0)
        solver._question_screenshot = lambda questions: None
        solver._requires_image_context = lambda questions: False
        solver._ai_available = lambda: True
        solver.publish_executor.execute.return_value = True
        solver.publish_executor._link_edge_count.return_value = 0
        return solver

    def _setup_quiz_entry_mocks(self, solver, body_texts):
        link = MagicMock()
        cover = MagicMock()
        link.find_elements.return_value = [cover]
        frame = MagicMock()
        submit_btn = MagicMock()
        confirm_btn = MagicMock()

        def driver_find_elements(by, value):
            if value == '[data-lexical-node-type="quiz-paper-link"]':
                return [link]
            if value == '[class*="acknowledge_btn__"]':
                return []
            if value == "//span[normalize-space(.)='提交']":
                return [submit_btn]
            return []

        solver.driver.find_elements.side_effect = driver_find_elements
        body_iter = iter(body_texts)
        solver.driver.find_element.side_effect = lambda by, value: SimpleNamespace(
            text=next(body_iter)
        )
        return frame, confirm_btn

    def test_quiz_skips_early_when_ai_unavailable(self):
        solver = self._build_solver()
        solver._ai_available = lambda: False
        link = MagicMock()
        solver.driver.find_elements.return_value = [link]

        with patch('UnipusAI_Helper.PublishFrameContext') as ctx, \
                patch('UnipusAI_Helper.WebDriverHelper.safe_click') as safe_click:
            ctx.return_value.__enter__.return_value = SimpleNamespace(entered=True)
            result = solver._publish_process_quiz()

        self.assertFalse(result)
        self.assertEqual(solver._last_tab_outcome, 'skipped_no_ai')
        safe_click.assert_not_called()

    def test_mixed_quiz_passages_scoping_and_submission(self):
        solver = self._build_solver()
        frame, confirm_btn = self._setup_quiz_entry_mocks(
            solver,
            ['未作答', '答题卡共计 5 题 5 / 5', '最终得分：100'],
        )

        read_1 = {'type': 'rich_text_read_group', 'kind': 'skip', 'element': MagicMock()}
        choice_state = {'type': 'single_choice_group', 'kind': 'choice', 'element': MagicMock()}
        read_2 = {'type': 'rich_text_read_group', 'kind': 'skip', 'element': MagicMock()}
        fill_state = {'type': 'fill_blanks_choice_group', 'kind': 'fill', 'element': MagicMock()}
        dd_state = {'type': 'fill_blanks_dropdown_group', 'kind': 'dropdown', 'element': MagicMock()}
        tf_state = {'type': 'true_false_group', 'kind': 'true_false', 'element': MagicMock()}
        trans_state = {'type': 'translation_group', 'kind': 'text', 'element': MagicMock()}

        groups = [read_1, choice_state, read_2, fill_state, dd_state, tf_state, trans_state]
        solver.publish_parser.collect_groups.return_value = groups

        def collect_passages(gs):
            out = []
            for item in gs:
                if item is read_1:
                    out.append('Passage One ' * 10)
                elif item is read_2:
                    out.append('Passage Two ' * 10)
            return out

        solver.publish_parser.collect_passages.side_effect = collect_passages

        q_choice = Question(
            number=1, text='Q1', q_type=QuestionType.SINGLE_CHOICE, element=MagicMock(),
            options=[Option('A', 'optA', MagicMock()), Option('B', 'optB', MagicMock())],
        )
        inp_fill_1, inp_fill_2 = MagicMock(), MagicMock()
        inp_fill_1.get_attribute.return_value = ''
        inp_fill_2.get_attribute.return_value = ''
        q_fill_1 = Question(
            number=1, text='(1) is key.', q_type=QuestionType.FILL_IN, element=MagicMock(),
            inputs=[inp_fill_1], blank_count=1,
        )
        q_fill_2 = Question(
            number=2, text='We value (1).', q_type=QuestionType.FILL_IN, element=MagicMock(),
            inputs=[inp_fill_2], blank_count=1,
        )
        dd_blank = MagicMock()
        dd_blank.find_elements.return_value = []
        dd_trigger = MagicMock()
        dd_trigger.text = 'Please select'
        solver.publish_executor._dropdown_blanks.return_value = [dd_blank]
        solver.publish_executor._dropdown_trigger.return_value = dd_trigger
        solver.publish_executor.collect_dropdown_options.return_value = ['alpha', 'beta']
        q_dd = Question(
            number=1, text='Pick (1).', q_type=QuestionType.DROPDOWN_SELECT,
            element=MagicMock(), blank_count=1,
        )
        q_tf = Question(
            number=1, text='TF stem', q_type=QuestionType.TRUE_FALSE, element=MagicMock(),
            options=[Option('T', 'True', MagicMock()), Option('F', 'False', MagicMock())],
        )
        area = MagicMock()
        area.get_attribute.return_value = ''
        q_trans = Question(
            number=1, text='人工智能正在改变世界。', q_type=QuestionType.TEXT,
            element=MagicMock(), inputs=[area],
        )

        group_questions = {
            choice_state['element']: [q_choice],
            fill_state['element']: [q_fill_1, q_fill_2],
            dd_state['element']: [q_dd],
            tf_state['element']: [q_tf],
            trans_state['element']: [q_trans],
        }
        solver.publish_parser.parse_group.side_effect = lambda el, gtype, start: group_questions[el]
        solver.publish_parser._question_nodes.side_effect = lambda el: [q.element for q in group_questions[el]]
        solver.publish_parser.group_direction.side_effect = lambda el: (
            'Translate into English.' if el is trans_state['element'] else 'Directions'
        )

        passages_per_ask = []
        current_passages = []

        def fake_reset(label=''):
            current_passages.clear()

        def fake_add_passage(text):
            current_passages.append(text)

        answers_iter = iter([
            '1.A',
            '1.trust 2.honesty',
            '1.alpha',
            '1.T',
            'Artificial intelligence is changing the world.',
        ])

        def fake_ask(prompt, **kwargs):
            passages_per_ask.append(list(current_passages))
            return next(answers_iter)

        solver.ai_client.force_reset.side_effect = fake_reset
        solver.ai_client.add_passage_if_new.side_effect = fake_add_passage
        solver.ai_client.ask.side_effect = fake_ask

        wait_results = iter([True, frame, True, confirm_btn, True])
        with patch('UnipusAI_Helper.PublishFrameContext') as ctx, \
                patch('UnipusAI_Helper.WebDriverHelper.safe_click', return_value=True), \
                patch('UnipusAI_Helper.WebDriverWait') as wait_cls:
            ctx.return_value.__enter__.return_value = SimpleNamespace(entered=True)
            wait_cls.return_value.until.side_effect = lambda pred: next(wait_results)
            result = solver._publish_process_quiz()

        self.assertTrue(result)
        # 5 question groups asked; passage 1 scoped to choice, passage 2 to fill/dd/tf, none to translation
        self.assertEqual(
            passages_per_ask,
            [
                ['Passage One ' * 10],
                ['Passage Two ' * 10],
                ['Passage Two ' * 10],
                ['Passage Two ' * 10],
                [],
            ],
        )
        # Dropdown prompt included collected candidate options
        dd_prompt = solver.ai_client.ask.call_args_list[2].args[0]
        self.assertIn('alpha / beta', dd_prompt)
        # Fill group sliced question 1 and normalized sentence-initial capitalization
        self.assertEqual(
            solver.publish_executor.execute.call_args_list,
            [
                ((q_choice, 'A'),),
                ((q_fill_1, '1.Trust'),),
                ((q_fill_2, '1.honesty'),),
                ((q_dd, '1.alpha'),),
                ((q_tf, 'T'),),
                ((q_trans, 'Artificial intelligence is changing the world.'),),
            ],
        )

    def test_prescan_rejects_unsupported_and_mismatched_fill_without_ai_calls(self):
        for scenario in ('unsupported', 'mismatched_fill'):
            with self.subTest(scenario=scenario):
                solver = self._build_solver()
                frame, _ = self._setup_quiz_entry_mocks(solver, ['未作答'])
                if scenario == 'unsupported':
                    groups = [{'type': 'custom_unknown_group', 'kind': 'unknown', 'element': MagicMock()}]
                    solver.publish_parser.collect_groups.return_value = groups
                    solver.publish_parser._kind_from_questions.return_value = 'unknown'
                else:
                    el = MagicMock()
                    groups = [{'type': 'fill_blanks_group', 'kind': 'fill', 'element': el}]
                    solver.publish_parser.collect_groups.return_value = groups
                    inp = MagicMock()
                    inp.get_attribute.return_value = ''
                    q_bad = Question(
                        number=1, text='(1) and (2)', q_type=QuestionType.FILL_IN,
                        element=MagicMock(), inputs=[inp], blank_count=2,
                    )
                    solver.publish_parser.parse_group.return_value = [q_bad]
                    solver.publish_parser._question_nodes.return_value = [q_bad.element]

                wait_results = iter([True, frame, True])
                with patch('UnipusAI_Helper.PublishFrameContext') as ctx, \
                        patch('UnipusAI_Helper.WebDriverHelper.safe_click', return_value=True), \
                        patch('UnipusAI_Helper.WebDriverWait') as wait_cls:
                    ctx.return_value.__enter__.return_value = SimpleNamespace(entered=True)
                    wait_cls.return_value.until.side_effect = lambda pred: next(wait_results)
                    result = solver._publish_process_quiz()

                self.assertFalse(result)
                solver.ai_client.ask.assert_not_called()
                solver.publish_executor.execute.assert_not_called()

    def test_link_match_with_multiple_nodes_does_not_fail_node_count_check(self):
        solver = self._build_solver()
        frame, confirm_btn = self._setup_quiz_entry_mocks(
            solver,
            ['未作答', '答题卡共计 1 题 1 / 1', '最终得分：100'],
        )
        el = MagicMock()
        solver.publish_parser.collect_groups.return_value = [
            {'type': 'text_match_group', 'kind': 'link_match', 'element': el}
        ]
        q_link = Question(
            number=1, text='1. Item', q_type=QuestionType.LINK_MATCH,
            element=el, group=el,
        )
        solver.publish_parser.parse_group.return_value = [q_link]
        solver.publish_parser._question_nodes.return_value = [MagicMock(), MagicMock()]
        solver.publish_parser.group_direction.return_value = 'Match items'
        solver.ai_client.ask.return_value = '1.A'

        wait_results = iter([True, frame, True, confirm_btn, True])
        with patch('UnipusAI_Helper.PublishFrameContext') as ctx, \
                patch('UnipusAI_Helper.WebDriverHelper.safe_click', return_value=True), \
                patch('UnipusAI_Helper.WebDriverWait') as wait_cls:
            ctx.return_value.__enter__.return_value = SimpleNamespace(entered=True)
            wait_cls.return_value.until.side_effect = lambda pred: next(wait_results)
            result = solver._publish_process_quiz()

        self.assertTrue(result)
        solver.publish_executor.execute.assert_called_once_with(q_link, '1.A')

    def test_scope_select_dynamically_computes_lazy_heading_upper_bound(self):
        driver = MagicMock()
        driver.execute_script.return_value = [True, False]
        scope = PublishTaskScope(
            document_url='https://ipub.unipus.cn/learner/textbook/1',
            start_anchor='anchor-vocab',
            end_anchor='',
            title='Vocabulary',
        )
        groups = [{'element': MagicMock()}, {'element': MagicMock()}]
        selected = scope.select(driver, groups)
        self.assertEqual(len(selected), 1)
        js = driver.execute_script.call_args.args[0]
        self.assertIn('!end && start && !blockOnly', js)
        self.assertIn("querySelectorAll('h1,h2,h3,h4,h5,h6')", js)
        self.assertEqual(
            driver.execute_script.call_args.args[1:],
            ('https://ipub.unipus.cn/learner/textbook/1', 'anchor-vocab', '', False,
             [groups[0]['element'], groups[1]['element']]),
        )

    def test_process_quiz_blocks_quiz_link_owned_by_next_heading(self):
        solver = self._build_solver()
        solver._publish_scope = PublishTaskScope(
            document_url='https://ipub.unipus.cn/learner/textbook/1',
            start_anchor='anchor-vocab',
            end_anchor='',
            title='Vocabulary',
        )
        quiz_link = MagicMock()
        solver.driver.find_elements.side_effect = lambda by, sel: (
            [quiz_link] if sel == '[data-lexical-node-type="quiz-paper-link"]' else []
        )
        solver._publish_scoped_groups = MagicMock(return_value=[{'element': quiz_link}])
        solver.driver.execute_script.return_value = {'belongs': False, 'ownerTitle': 'Unit test'}

        with patch('UnipusAI_Helper.PublishFrameContext') as ctx, \
                patch('UnipusAI_Helper.WebDriverHelper.safe_click') as safe_click:
            ctx.return_value.__enter__.return_value = SimpleNamespace(entered=True)
            result = solver._publish_process_quiz()

        self.assertIsNone(result)
        safe_click.assert_not_called()
        solver.ai_client.ask.assert_not_called()

    @staticmethod
    def _build_link_match_question():
        return Question(
            number=1,
            text='1. Item',
            q_type=QuestionType.LINK_MATCH,
            element=MagicMock(),
            group=MagicMock(),
            link_items=[
                {'side': 'right', 'id': 'p1', 'text': 'Item 1'},
                {'side': 'left', 'id': 'o1', 'text': 'Opt A'},
            ],
        )

    def test_link_match_polls_edge_growth_without_unnecessary_retry(self):
        self.assertIn("getAttribute('data-id') || '') === id", PublishAnswerExecutor.LINK_ONCE_JS)
        self.assertNotIn('scrollIntoView', PublishAnswerExecutor.LINK_ONCE_JS)

        driver = MagicMock()
        drag_calls = []
        # initial before=0; after drag 1: immediate=0, poll1=0, poll2=0, poll3=1; final after=1
        edge_counts = iter([0, 0, 0, 0, 1, 1])

        def fake_exec(script, *args):
            if script == PublishAnswerExecutor.LINK_ONCE_JS:
                drag_calls.append((args[1], args[2]))
                return 'ok'
            if script == PublishAnswerExecutor.LINK_EDGES_JS:
                return next(edge_counts)
            return True

        driver.execute_script.side_effect = fake_exec
        executor = PublishAnswerExecutor(driver, stop_requested=threading.Event())
        q_link = self._build_link_match_question()
        with patch.object(executor.stop_requested, 'wait', return_value=False) as mock_wait:
            ok = executor._fill_link_match(q_link, '1.A')

        self.assertTrue(ok)
        self.assertEqual(drag_calls, [('p1', 'o1')])
        self.assertEqual(mock_wait.call_count, 3)
        for call in mock_wait.call_args_list:
            self.assertGreater(call.args[0], 0)
            self.assertLessEqual(call.args[0], PublishAnswerExecutor.LINK_EDGE_POLL_INTERVAL)

    def test_link_match_same_direction_retry_and_logs_every_attempt_exception(self):
        driver = MagicMock()
        drag_calls = []
        edge_counts = iter([0, 1, 1])

        def fake_exec(script, *args):
            if script == PublishAnswerExecutor.LINK_ONCE_JS:
                drag_calls.append((args[1], args[2]))
                if len(drag_calls) == 1:
                    raise RuntimeError('transient drag failure')
                return 'ok'
            if script == PublishAnswerExecutor.LINK_EDGES_JS:
                return next(edge_counts)
            return True

        driver.execute_script.side_effect = fake_exec
        executor = PublishAnswerExecutor(driver, stop_requested=threading.Event())
        q_link = self._build_link_match_question()
        out = io.StringIO()
        with contextlib.redirect_stdout(out), \
                patch.object(executor.stop_requested, 'wait', return_value=False):
            ok = executor._fill_link_match(q_link, '1.A')

        self.assertTrue(ok)
        self.assertEqual(drag_calls, [('p1', 'o1'), ('p1', 'o1')])
        self.assertIn('RuntimeError', out.getvalue())

    def test_link_match_returns_false_when_all_attempts_produce_no_edge(self):
        driver = MagicMock()
        drag_calls = []

        def fake_exec(script, *args):
            if script == PublishAnswerExecutor.LINK_ONCE_JS:
                drag_calls.append((args[1], args[2]))
                return 'ok'
            if script == PublishAnswerExecutor.LINK_EDGES_JS:
                return 0
            return True

        driver.execute_script.side_effect = fake_exec
        executor = PublishAnswerExecutor(driver, stop_requested=threading.Event())
        q_link = self._build_link_match_question()
        out = io.StringIO()
        with contextlib.redirect_stdout(out), \
                patch.object(executor.stop_requested, 'wait', return_value=False):
            ok = executor._fill_link_match(q_link, '1.A')

        self.assertFalse(ok)
        self.assertEqual(drag_calls, [('p1', 'o1')] * PublishAnswerExecutor.LINK_MAX_ATTEMPTS)
        self.assertNotIn(('o1', 'p1'), drag_calls)
        self.assertIn('未生成连线（ok）', out.getvalue())

    def test_link_match_aborts_polling_when_stop_requested(self):
        driver = MagicMock()
        drag_calls = []

        def fake_exec(script, *args):
            if script == PublishAnswerExecutor.LINK_ONCE_JS:
                drag_calls.append((args[1], args[2]))
                return 'ok'
            if script == PublishAnswerExecutor.LINK_EDGES_JS:
                return 0
            return True

        driver.execute_script.side_effect = fake_exec
        executor = PublishAnswerExecutor(driver, stop_requested=threading.Event())
        q_link = self._build_link_match_question()
        with patch.object(executor.stop_requested, 'wait', return_value=True) as mock_wait:
            ok = executor._fill_link_match(q_link, '1.A')

        self.assertFalse(ok)
        self.assertEqual(drag_calls, [('p1', 'o1')])
        mock_wait.assert_called_once()

    def test_no_groups_reports_final_hint(self):
        solver = self._build_solver()
        solver._publish_diag_reset()
        solver.publish_parser.collect_groups.return_value = []
        solver._publish_frame_body_rendered = MagicMock(return_value=True)

        with patch('UnipusAI_Helper.PublishFrameContext') as ctx:
            ctx.return_value.__enter__.return_value = SimpleNamespace(entered=True)
            result = solver._publish_process_next_group()

        self.assertEqual(result, 'done')
        self.assertTrue(solver._publish_diag['no_groups'])
        self.assertIn('没有任何题组', solver._publish_no_content_reason())

    def test_parse_empty_reports_final_hint(self):
        solver = self._build_solver()
        solver._publish_diag_reset()
        el = MagicMock()
        groups = [{'type': 'single_choice_group', 'kind': 'choice', 'element': el}]
        solver.publish_parser.collect_groups.return_value = groups
        solver.publish_parser.collect_passages.return_value = []
        solver.publish_parser.group_submitted.return_value = False
        solver.publish_parser.group_key.return_value = 'g1'
        solver.publish_parser.unsupported = []
        solver.publish_parser.group_direction.return_value = ''
        solver.publish_parser.parse_group.return_value = []
        solver._publish_processed_groups = set()
        solver._publish_group_in_scope = MagicMock(return_value=True)
        solver._publish_wait_group_rendered = MagicMock(return_value=True)
        solver.publish_executor.reveal_group.return_value = True

        with patch('UnipusAI_Helper.PublishFrameContext') as ctx:
            ctx.return_value.__enter__.return_value = SimpleNamespace(entered=True)
            result = solver._publish_process_next_group()

        self.assertEqual(result, 'skipped')
        self.assertTrue(solver._publish_diag['parse_empty'])
        self.assertIn('解析出 0 道题', solver._publish_no_content_reason())

    def test_carousel_mini_quiz_slides_offscreen_group_and_finalizes_score_submit(self):
        # element_text falls back to visible text nodes for off-screen carousel slides
        drv = MagicMock()
        drv.execute_script.return_value = 'Off-screen question stem'
        parser = PublishQuestionParser(drv)
        off_el = MagicMock()
        off_el.text = ''
        self.assertEqual(parser.element_text(off_el), 'Off-screen question stem')

        # Carousel slide helper clicks 下一题 until group enters viewport
        solver = self._build_solver()
        next_btn = MagicMock()
        next_btn.is_displayed.return_value = True
        next_btn.is_enabled.return_value = True
        slide_checks = iter([
            {'offRight': True, 'left': 800},
            {'offRight': False, 'left': 20},
        ])
        solver.driver.execute_script.side_effect = lambda script, *args: next(slide_checks)
        solver.driver.find_elements.return_value = [next_btn]
        with patch('UnipusAI_Helper.WebDriverHelper.safe_click', return_value=True) as click_mock, \
                patch.object(solver.stop_requested, 'wait', return_value=False):
            solver._publish_slide_carousel_to_group(MagicMock())
        click_mock.assert_called_once_with(solver.driver, next_btn)

        # Full carousel quiz without 答题卡共计 & without parent confirm modal, followed by 成绩提交
        solver2 = self._build_solver()
        frame = MagicMock()
        cover = MagicMock()
        quiz_link = MagicMock()
        quiz_link.find_elements.return_value = [cover]
        submit_btn = MagicMock()
        score_submit_btn = MagicMock()
        score_submit_btn.is_displayed.return_value = True
        score_submit_btn.is_enabled.return_value = True
        body_texts = iter([
            '第 1 轮 问题 0 / 1',
            '第 1 轮 问题 1 / 1',
            '本轮得分 100 成绩提交 继续挑战',
            '最终得分：100',
        ])
        body = MagicMock()
        type(body).text = property(lambda self: next(body_texts, '最终得分：100'))
        solver2.driver.find_element.return_value = body
        score_btn_visible = [True]

        def fake_find_elements(by, sel):
            if sel == '[data-lexical-node-type="quiz-paper-link"]':
                return [quiz_link]
            if '提交' in sel and '成绩提交' not in sel:
                return [submit_btn]
            if '成绩提交' in sel:
                return [score_submit_btn] if score_btn_visible[0] else []
            return []

        solver2.driver.find_elements.side_effect = fake_find_elements
        solver2.driver.execute_script.return_value = {'offRight': False, 'left': 0}
        solver2._publish_scoped_groups = MagicMock(return_value=[{'element': quiz_link}])
        grp_el = MagicMock()
        solver2.publish_parser.collect_groups.return_value = [
            {'type': 'single_choice_group', 'kind': 'choice', 'element': grp_el}
        ]
        q1 = Question(
            number=1, text='Q1', q_type=QuestionType.SINGLE_CHOICE,
            element=grp_el, group=grp_el,
            options=[Option(letter='A', text='Alpha', element=MagicMock(), is_selected=False)],
        )
        solver2.publish_parser.parse_group.return_value = [q1]
        solver2.publish_parser._question_nodes.return_value = [grp_el]
        solver2.publish_parser.group_direction.return_value = 'Pick one'
        solver2.ai_client.ask.return_value = 'A'

        clicked = []
        def fake_click(_d, el):
            clicked.append(el)
            if el is score_submit_btn:
                score_btn_visible[0] = False
            return True

        wait_results = iter([True, frame, True, True])
        with patch('UnipusAI_Helper.PublishFrameContext') as ctx, \
                patch('UnipusAI_Helper.WebDriverHelper.safe_click', side_effect=fake_click), \
                patch('UnipusAI_Helper.WebDriverWait') as wait_cls, \
                patch.object(solver2.stop_requested, 'wait', return_value=False):
            ctx.return_value.__enter__.return_value = SimpleNamespace(entered=True)
            wait_cls.return_value.until.side_effect = lambda pred: next(wait_results)
            ok = solver2._publish_process_quiz()

        self.assertTrue(ok)
        self.assertEqual(clicked, [cover, submit_btn, score_submit_btn])

    def test_element_text_fallback_skips_hidden_subtrees(self):
        drv = MagicMock()
        drv.execute_script.return_value = ''
        parser = PublishQuestionParser(drv)
        hidden_el = MagicMock()
        hidden_el.text = ''

        self.assertEqual(parser.element_text(hidden_el), '')
        js = drv.execute_script.call_args.args[0]
        self.assertIn("hasAttribute('hidden')", js)
        self.assertIn("getAttribute('aria-hidden')", js)
        self.assertIn("display === 'none'", js)
        self.assertIn('cur.parentElement', js)
        self.assertIn("tag === 'SCRIPT' || tag === 'STYLE'", js)

        # Already-visible element.text skips execute_script entirely
        drv.execute_script.reset_mock()
        visible_el = MagicMock()
        visible_el.text = 'Visible stem'
        self.assertEqual(parser.element_text(visible_el), 'Visible stem')
        drv.execute_script.assert_not_called()

    def test_carousel_slide_breaks_early_when_left_unchanged(self):
        solver = self._build_solver()
        next_btn = MagicMock()
        next_btn.is_displayed.return_value = True
        next_btn.is_enabled.return_value = True
        solver.driver.execute_script.return_value = {'offRight': True, 'left': 640}
        solver.driver.find_elements.return_value = [next_btn]

        with patch('UnipusAI_Helper.WebDriverHelper.safe_click', return_value=True) as click_mock, \
                patch.object(solver.stop_requested, 'wait', return_value=False):
            solver._publish_slide_carousel_to_group(MagicMock())

        # Clicks once, sees left stayed at 640, and stops instead of 6 empty clicks
        click_mock.assert_called_once_with(solver.driver, next_btn)

    def test_quiz_result_text_narrowing_and_pre_submit_distractors_keep_confirm_dialog(self):
        for positive in ('最终得分：100', '本轮得分 80', '本次成绩: 90.5', '共答对 4 题', '答对 3/5', '正确率：85%'):
            with self.subTest(positive=positive):
                self.assertTrue(AISolver._is_quiz_result_text(positive))
        for distractor in (
            '答案解析', '查看解析', '答题报告', '答题结果', '成绩提交',
            '提交后可查看答案解析与答题报告，完成后点击成绩提交',
            '成绩 60 分及格',
            '上轮得分 85',
            '本次测验要求正确率 60%',
            '上次得分：85',
            '历史得分 90',
            '要求正确率 60%',
            '本次测验要求：正确率 60%',
            '正确率达到 60%',
            '正确率 60% 及以上',
            '正确率 60% 合格',
            '正确率 60% 达标',
            '上轮答对 4 题',
            '要求答对 3 题',
        ):
            with self.subTest(distractor=distractor):
                self.assertFalse(AISolver._is_quiz_result_text(distractor))
        self.assertEqual(
            AISolver._extract_quiz_result_tokens('上轮得分 85\n本轮得分 90'),
            ('本轮得分 90',),
        )
        self.assertEqual(
            AISolver._extract_quiz_result_tokens('本次测验要求正确率 60%\n正确率：85%'),
            ('正确率：85%',),
        )

        # Distractor text on pre-submit page must NOT trigger already_graded or skip parent confirm
        solver = self._build_solver()
        frame = MagicMock()
        submit_btn = MagicMock()
        submit_btn.is_displayed.return_value = True
        parent_confirm = MagicMock()
        submit_visible = [True]
        body_text = ['第 1 轮 答案解析 答题报告 答题结果 成绩提交']
        solver.driver.find_element.side_effect = lambda by, sel: SimpleNamespace(text=body_text[0])

        def fake_find_elements(by, sel):
            if '提交' in sel and '成绩提交' not in sel:
                return [submit_btn] if submit_visible[0] else []
            return []

        solver.driver.find_elements.side_effect = fake_find_elements
        graded_pred_holder = []

        def fake_until(pred):
            if not graded_pred_holder:
                graded_pred_holder.append('confirm')
                return parent_confirm
            graded_pred_holder.append(pred)
            return True

        with patch('UnipusAI_Helper.WebDriverWait') as wait_cls, \
                patch('UnipusAI_Helper.WebDriverHelper.safe_click', return_value=True) as click_mock:
            wait_cls.return_value.until.side_effect = fake_until
            ok = solver._publish_confirm_and_wait_quiz_graded(frame, pre_submit_round=1)

        self.assertTrue(ok)
        click_mock.assert_called_once_with(solver.driver, parent_confirm)
        graded_pred = graded_pred_holder[-1]
        self.assertFalse(graded_pred(solver.driver))
        submit_visible[0] = False
        self.assertTrue(graded_pred(solver.driver))

        # If a visible confirm dialog already exists right after submit, click it first even with score text
        solver2 = self._build_solver()
        immediate_confirm = MagicMock()
        immediate_confirm.is_displayed.return_value = True
        immediate_confirm.is_enabled.return_value = True
        solver2.driver.find_element.return_value = SimpleNamespace(text='本轮得分 80')
        solver2.driver.find_elements.side_effect = lambda by, sel: (
            [immediate_confirm] if '确定' in sel else []
        )
        with patch('UnipusAI_Helper.WebDriverWait') as wait_cls, \
                patch('UnipusAI_Helper.WebDriverHelper.safe_click', return_value=True) as click_mock:
            wait_cls.return_value.until.return_value = True
            ok2 = solver2._publish_confirm_and_wait_quiz_graded(frame, pre_submit_round=1)

        self.assertTrue(ok2)
        click_mock.assert_called_once_with(solver2.driver, immediate_confirm)

    def test_pre_submit_history_and_requirement_text_wait_for_delayed_confirm_and_detect_change(self):
        # 1) Counterexamples 「上轮得分 85」 and 「本次测验要求正确率 60%」 must NOT trigger already_graded
        #    before a delayed confirm dialog appears, and must wait for genuine post-submit change.
        for label, pre_text, post_graded_text in (
            ('prev_round_score', '第 2 轮 上轮得分 85 问题 1 / 1', '第 2 轮 上轮得分 85 本轮得分 92 成绩提交'),
            ('required_accuracy', '第 1 轮 本次测验要求正确率 60% 问题 1 / 1', '第 1 轮 本次测验要求正确率 60% 正确率：85%'),
            (
                'combined_counterexamples',
                '第 2 轮 上轮得分 85 本次测验要求正确率 60% 成绩提交',
                '第 2 轮 上轮得分 85 本次测验要求正确率 60% 本轮得分 90 成绩提交',
            ),
        ):
            with self.subTest(case=label):
                self.assertFalse(AISolver._is_quiz_result_text(pre_text))
                solver = self._build_solver()
                frame = MagicMock()
                submit_btn = MagicMock()
                submit_btn.is_displayed.return_value = True
                delayed_confirm = MagicMock()
                body_text = [pre_text]
                solver.driver.find_element.side_effect = lambda by, sel: SimpleNamespace(text=body_text[0])
                solver.driver.find_elements.side_effect = lambda by, sel: (
                    [submit_btn] if ('提交' in sel and '成绩提交' not in sel) else []
                )
                wait_calls = []

                def fake_until(pred):
                    wait_calls.append(pred)
                    if len(wait_calls) == 1:
                        return delayed_confirm
                    return True

                with patch('UnipusAI_Helper.WebDriverWait') as wait_cls, \
                        patch('UnipusAI_Helper.WebDriverHelper.safe_click', return_value=True) as click_mock:
                    wait_cls.return_value.until.side_effect = fake_until
                    ok = solver._publish_confirm_and_wait_quiz_graded(
                        frame,
                        AISolver._extract_quiz_round(pre_text),
                        pre_submit_text=pre_text,
                    )

                self.assertTrue(ok)
                self.assertEqual(len(wait_calls), 2)
                click_mock.assert_called_once_with(solver.driver, delayed_confirm)
                graded_pred = wait_calls[-1]
                self.assertFalse(graded_pred(solver.driver))
                body_text[0] = post_graded_text
                self.assertTrue(graded_pred(solver.driver))

        # 2) Even if pre-submit text already contains a score-like token, unchanged state must NOT
        #    skip delayed confirm; genuine score change, round increment, or post-confirm submit removal succeeds.
        solver_diff = self._build_solver()
        frame = MagicMock()
        submit_btn = MagicMock()
        submit_btn.is_displayed.return_value = True
        submit_visible = [True]
        delayed_confirm = MagicMock()
        pre_score_text = '第 1 轮 得分 70\n第 2 轮 本轮得分 80 成绩提交'
        body_text = [pre_score_text]
        solver_diff.driver.find_element.side_effect = lambda by, sel: SimpleNamespace(text=body_text[0])
        solver_diff.driver.find_elements.side_effect = lambda by, sel: (
            ([submit_btn] if submit_visible[0] else []) if ('提交' in sel and '成绩提交' not in sel) else []
        )
        wait_calls = []

        def fake_until_diff(pred):
            wait_calls.append(pred)
            return delayed_confirm if len(wait_calls) == 1 else True

        with patch('UnipusAI_Helper.WebDriverWait') as wait_cls, \
                patch('UnipusAI_Helper.WebDriverHelper.safe_click', return_value=True) as click_mock:
            wait_cls.return_value.until.side_effect = fake_until_diff
            ok = solver_diff._publish_confirm_and_wait_quiz_graded(
                frame,
                pre_submit_round=None,
                pre_submit_text=pre_score_text,
            )

        self.assertTrue(ok)
        self.assertEqual(len(wait_calls), 2)
        click_mock.assert_called_once_with(solver_diff.driver, delayed_confirm)
        graded_pred = wait_calls[-1]
        # Unchanged pre-submit score text -> False
        self.assertFalse(graded_pred(solver_diff.driver))
        # Genuine score change -> True
        body_text[0] = '第 1 轮 得分 70\n第 2 轮 本轮得分 95 成绩提交'
        self.assertTrue(graded_pred(solver_diff.driver))
        # Genuine round increment (even with multiple historical round markers) -> True
        body_text[0] = '第 1 轮 得分 70\n第 2 轮 得分 80\n第 3 轮 进行中'
        self.assertTrue(graded_pred(solver_diff.driver))
        # Same score after confirm + submit button removed -> True
        body_text[0] = pre_score_text
        submit_visible[0] = False
        self.assertTrue(graded_pred(solver_diff.driver))

        # 3) End-to-end _publish_process_quiz captures pre_submit_text and still clicks delayed confirm
        solver_e2e = self._build_solver()
        e2e_pre = '第 2 轮 上轮得分 85 本次测验要求正确率 60% 答题卡共计 1 题 1 / 1'
        e2e_frame, e2e_confirm = self._setup_quiz_entry_mocks(
            solver_e2e,
            [
                '第 2 轮 上轮得分 85 本次测验要求正确率 60%',
                e2e_pre,
                e2e_pre,
                '第 2 轮 上轮得分 85 本轮得分 95 最终得分：95',
            ],
        )
        grp_el = MagicMock()
        solver_e2e.publish_parser.collect_groups.return_value = [
            {'type': 'single_choice_group', 'kind': 'choice', 'element': grp_el}
        ]
        q1 = Question(
            number=1, text='Q1', q_type=QuestionType.SINGLE_CHOICE,
            element=grp_el, group=grp_el,
            options=[Option(letter='A', text='Alpha', element=MagicMock(), is_selected=False)],
        )
        solver_e2e.publish_parser.parse_group.return_value = [q1]
        solver_e2e.publish_parser._question_nodes.return_value = [grp_el]
        solver_e2e.publish_parser.group_direction.return_value = 'Pick one'
        solver_e2e.ai_client.ask.return_value = 'A'

        clicked = []
        e2e_waits = iter([True, e2e_frame, True, e2e_confirm])

        def e2e_until(pred):
            nxt = next(e2e_waits, None)
            if nxt is not None:
                return nxt
            return pred(solver_e2e.driver)

        with patch('UnipusAI_Helper.PublishFrameContext') as ctx, \
                patch('UnipusAI_Helper.WebDriverHelper.safe_click', side_effect=lambda _d, el: (clicked.append(el), True)[1]), \
                patch('UnipusAI_Helper.WebDriverWait') as wait_cls:
            ctx.return_value.__enter__.return_value = SimpleNamespace(entered=True)
            wait_cls.return_value.until.side_effect = e2e_until
            ok_e2e = solver_e2e._publish_process_quiz()

        self.assertTrue(ok_e2e)
        self.assertIn(e2e_confirm, clicked)

    def test_quiz_answer_card_progress_path_complete_and_incomplete(self):
        for scenario, progress_text, expected_ok in (
            ('incomplete', '答题卡共计 2 题 1 / 2', False),
            ('complete', '答题卡共计 1 题 1 / 1', True),
        ):
            with self.subTest(scenario=scenario):
                solver = self._build_solver()
                frame, confirm_btn = self._setup_quiz_entry_mocks(
                    solver,
                    ['未作答', progress_text, '未出分 答案解析'],
                )
                grp_el = MagicMock()
                solver.publish_parser.collect_groups.return_value = [
                    {'type': 'single_choice_group', 'kind': 'choice', 'element': grp_el}
                ]
                q1 = Question(
                    number=1, text='Q1', q_type=QuestionType.SINGLE_CHOICE,
                    element=grp_el, group=grp_el,
                    options=[Option(letter='A', text='Alpha', element=MagicMock(), is_selected=False)],
                )
                solver.publish_parser.parse_group.return_value = [q1]
                solver.publish_parser._question_nodes.return_value = [grp_el]
                solver.publish_parser.group_direction.return_value = 'Pick one'
                solver.ai_client.ask.return_value = 'A'

                clicked = []
                wait_results = iter([True, frame, True, confirm_btn, True])
                with patch('UnipusAI_Helper.PublishFrameContext') as ctx, \
                        patch('UnipusAI_Helper.WebDriverHelper.safe_click', side_effect=lambda _d, el: (clicked.append(el), True)[1]), \
                        patch('UnipusAI_Helper.WebDriverWait') as wait_cls:
                    ctx.return_value.__enter__.return_value = SimpleNamespace(entered=True)
                    wait_cls.return_value.until.side_effect = lambda pred: next(wait_results)
                    ok = solver._publish_process_quiz()

                self.assertEqual(ok, expected_ok)
                if expected_ok:
                    self.assertIn(confirm_btn, clicked)
                else:
                    # Only clicked quiz cover, never clicked submit or confirm
                    self.assertEqual(len(clicked), 1)

    def test_finalize_quiz_score_submit_states_and_failure_returns_false(self):
        frame = MagicMock()

        # 1) No 成绩提交 button present => returns None (distinguished from failure)
        solver_none = self._build_solver()
        solver_none.driver.find_elements.return_value = []
        self.assertIsNone(solver_none._finalize_quiz_score_submit(frame))

        # 2) Button present, click fails => _publish_process_quiz returns False without false success log
        solver_fail = self._build_solver()
        cover = MagicMock()
        quiz_link = MagicMock()
        quiz_link.find_elements.return_value = [cover]
        submit_btn = MagicMock()
        score_submit_btn = MagicMock()
        score_submit_btn.is_displayed.return_value = True
        score_submit_btn.is_enabled.return_value = True
        body_texts = iter(['第 1 轮 问题 0 / 1', '第 1 轮 问题 1 / 1', '本轮得分 100 成绩提交'])
        solver_fail.driver.find_element.side_effect = lambda by, sel: SimpleNamespace(
            text=next(body_texts, '本轮得分 100 成绩提交')
        )

        def fail_find_elements(by, sel):
            if sel == '[data-lexical-node-type="quiz-paper-link"]':
                return [quiz_link]
            if '提交' in sel and '成绩提交' not in sel:
                return [submit_btn]
            if '成绩提交' in sel:
                return [score_submit_btn]
            return []

        solver_fail.driver.find_elements.side_effect = fail_find_elements
        solver_fail.driver.execute_script.return_value = {'offRight': False, 'left': 0}
        solver_fail._publish_scoped_groups = MagicMock(return_value=[{'element': quiz_link}])
        grp_el = MagicMock()
        solver_fail.publish_parser.collect_groups.return_value = [
            {'type': 'single_choice_group', 'kind': 'choice', 'element': grp_el}
        ]
        q1 = Question(
            number=1, text='Q1', q_type=QuestionType.SINGLE_CHOICE,
            element=grp_el, group=grp_el,
            options=[Option(letter='A', text='Alpha', element=MagicMock(), is_selected=False)],
        )
        solver_fail.publish_parser.parse_group.return_value = [q1]
        solver_fail.publish_parser._question_nodes.return_value = [grp_el]
        solver_fail.publish_parser.group_direction.return_value = 'Pick one'
        solver_fail.ai_client.ask.return_value = 'A'

        buf = io.StringIO()
        wait_results = iter([True, frame, True, True])
        with contextlib.redirect_stdout(buf), \
                patch('UnipusAI_Helper.PublishFrameContext') as ctx, \
                patch('UnipusAI_Helper.WebDriverHelper.safe_click', side_effect=lambda _d, el: el is not score_submit_btn), \
                patch('UnipusAI_Helper.WebDriverWait') as wait_cls:
            ctx.return_value.__enter__.return_value = SimpleNamespace(entered=True)
            wait_cls.return_value.until.side_effect = lambda pred: next(wait_results)
            ok = solver_fail._publish_process_quiz()

        out = buf.getvalue()
        self.assertFalse(ok)
        self.assertNotIn('单元测试已提交并生成成绩', out)
        self.assertIn('成绩提交', out)

        # 3) Confirm button click fails => returns False
        solver_confirm_fail = self._build_solver()
        confirm_btn = MagicMock()
        confirm_btn.is_displayed.return_value = True
        confirm_btn.is_enabled.return_value = True
        solver_confirm_fail.driver.find_elements.side_effect = lambda by, sel: (
            [score_submit_btn] if '成绩提交' in sel else ([confirm_btn] if '确定' in sel else [])
        )
        with patch('UnipusAI_Helper.WebDriverHelper.safe_click', side_effect=lambda _d, el: el is score_submit_btn):
            self.assertFalse(solver_confirm_fail._finalize_quiz_score_submit(frame))

        # 4) Timeout with 成绩提交 still visible & no 最终得分 => returns False (not silent True)
        solver_timeout = self._build_solver()
        solver_timeout.driver.find_elements.side_effect = lambda by, sel: (
            [score_submit_btn] if '成绩提交' in sel else []
        )
        solver_timeout.driver.find_element.return_value = SimpleNamespace(text='本轮得分 100 成绩提交')
        ticks = iter([0.0, 0.5, 9.0])
        with patch('UnipusAI_Helper.WebDriverHelper.safe_click', return_value=True), \
                patch('UnipusAI_Helper.time.monotonic', side_effect=lambda: next(ticks, 9.0)), \
                patch.object(solver_timeout.stop_requested, 'wait', return_value=False):
            self.assertFalse(solver_timeout._finalize_quiz_score_submit(frame))

        # 5) target_accuracy < 100 logs clear note before irreversible 成绩提交
        solver_acc = self._build_solver()
        solver_acc._accuracy_controller = lambda: AccuracyController(80.0, 90.0)
        visible = [True]
        solver_acc.driver.find_elements.side_effect = lambda by, sel: (
            [score_submit_btn] if ('成绩提交' in sel and visible[0]) else []
        )
        solver_acc.driver.find_element.return_value = SimpleNamespace(text='最终得分：85')
        acc_buf = io.StringIO()
        with contextlib.redirect_stdout(acc_buf), \
                patch('UnipusAI_Helper.WebDriverHelper.safe_click', side_effect=lambda _d, el: (visible.__setitem__(0, False), True)[1]):
            res = solver_acc._finalize_quiz_score_submit(frame)
        self.assertTrue(res)
        self.assertIn('80–90%', acc_buf.getvalue())
        self.assertIn('成绩提交', acc_buf.getvalue())

    def test_vtt_subtitle_extraction_and_glossary_inline_audio_skip(self):
        vtt = (
            "WEBVTT\n"
            "Kind: captions\n"
            "Language: en\n\n"
            "NOTE comment line\n"
            "00:00:00.100 --> 00:00:00.500\n"
            "ignored note body\n\n"
            "STYLE\n"
            "::cue { color: white; }\n\n"
            "intro-cue-1\n"
            "00:00:01.000 --> 00:00:04.000\n"
            "<i>Only&nbsp;about 60% &amp; &lt;more&gt;</i>\n\n"
            "cue_alpha\n"
            "00:00:04.000 --> 00:00:07.000\n"
            "recognized AI in daily tools.\n"
        )
        self.assertEqual(
            AISolver._parse_vtt_subtitles(vtt),
            "Only about 60% & <more> recognized AI in daily tools.",
        )

        # Vocabulary page skips inline span[data-lexical-node-type="insert-audio"] icons
        solver = self._build_solver()
        solver._publish_scope = SimpleNamespace(title='Vocabulary')
        solver._publish_expand_task_content = MagicMock(return_value=True)
        inline_spans = []
        for idx in range(8):
            sp = MagicMock()
            sp.tag_name = 'span'
            sp.get_attribute.side_effect = lambda attr, i=idx: (
                'insert-audio' if attr == 'data-lexical-node-type'
                else f'vocab-{i}' if attr == 'data-lexical-node-anchor'
                else ''
            )
            inline_spans.append(sp)
        solver.driver.find_elements.return_value = inline_spans
        solver._publish_scoped_groups = MagicMock(
            return_value=[{'element': sp} for sp in inline_spans]
        )
        with patch('UnipusAI_Helper.PublishFrameContext') as ctx:
            ctx.return_value.__enter__.return_value = SimpleNamespace(entered=True)
            played = solver._publish_play_task_media()
        self.assertEqual(played, 0)

        # Task video extracts official VTT subtitle from data-subtitle-array without Whisper
        solver2 = self._build_solver()
        solver2._publish_expand_task_content = MagicMock(return_value=True)
        video_wrapper = MagicMock()
        video_wrapper.tag_name = 'div'
        video_wrapper.get_attribute.side_effect = lambda attr: (
            'insert-video' if attr == 'data-lexical-node-type'
            else 'vid-1' if attr == 'data-lexical-node-anchor'
            else '[{"fileUrl":"https://static.unipus.cn/u6.vtt"}]' if attr == 'data-subtitle-array'
            else ''
        )
        video_el = MagicMock()
        video_wrapper.find_elements.side_effect = [[], [video_el]]
        solver2.driver.find_elements.return_value = [video_wrapper]
        solver2.publish_parser.collect_groups.return_value = [
            {'element': MagicMock(), 'kind': 'fill', 'type': 'fill_blanks_group'}
        ]
        solver2._publish_scoped_groups = MagicMock(side_effect=lambda items: items)
        solver2.driver.execute_script.side_effect = [
            None,  # closest group check -> task-level video
            None,  # scrollIntoView
            None,  # lazy cover click
            None,  # video readyState===0 load
            {'ended': True, 'paused': False, 't': 12.0, 'error': False, 'code': 0, 'ready': 4, 'hasPopup': False},
            None,  # mark media seen
        ]
        solver2.driver.execute_async_script.side_effect = [
            {'ok': True, 'text': vtt, 'url': 'https://static.unipus.cn/u6.vtt'},
            'ok',
        ]

        wait_vals = iter([[video_el], 12.0])
        with patch('UnipusAI_Helper.PublishFrameContext') as ctx, \
                patch('UnipusAI_Helper.urllib.request.urlopen') as mock_urlopen, \
                patch('UnipusAI_Helper.WebDriverWait') as wait_cls:
            ctx.return_value.__enter__.return_value = SimpleNamespace(entered=True)
            wait_cls.return_value.until.side_effect = lambda pred: next(wait_vals)
            played2 = solver2._publish_play_task_media()

        self.assertEqual(played2, 1)
        mock_urlopen.assert_not_called()
        solver2.ai_client.add_video_transcript_if_new.assert_called_once_with(
            "Only about 60% & <more> recognized AI in daily tools."
        )

    def test_subtitle_multitrack_prefers_english_and_rejects_untrusted_hosts(self):
        solver = self._build_solver()
        solver.driver.current_url = 'https://ipub.unipus.cn/learner/textbook/1'
        en_vtt = (
            "WEBVTT\n\n"
            "00:00:01.000 --> 00:00:05.000\n"
            "English subtitle track should always win over Chinese.\n"
        )
        zh_vtt = (
            "WEBVTT\n\n"
            "00:00:01.000 --> 00:00:05.000\n"
            "这是中文字幕，不应优先于英文字幕被选入英文题。\n"
        )
        wrapper = MagicMock()
        tracks = (
            '['
            '{"lang":"zh-CN","name":"中文","fileUrl":"https://static.unipus.cn/zh.vtt"},'
            '{"label":"中英双语","fileUrl":"https://static.unipus.cn/bi.vtt"},'
            '{"lang":"en-US","name":"English","fileUrl":"https://static.unipus.cn/en.vtt"}'
            ']'
        )
        wrapper.get_attribute.side_effect = lambda attr: (
            tracks if attr == 'data-subtitle-array' else ''
        )
        fetched_urls = []

        def fake_async(_script, url, _max_chars):
            fetched_urls.append(url)
            if url.endswith('/en.vtt'):
                return {'ok': True, 'text': en_vtt, 'url': url}
            return {'ok': True, 'text': zh_vtt, 'url': url}

        solver.driver.execute_async_script.side_effect = fake_async
        with patch('UnipusAI_Helper.urllib.request.urlopen') as mock_urlopen:
            transcript = solver._fetch_publish_subtitle_transcript(wrapper)

        self.assertEqual(transcript, "English subtitle track should always win over Chinese.")
        self.assertEqual(fetched_urls, ['https://static.unipus.cn/en.vtt'])
        mock_urlopen.assert_not_called()

        # Verify invalid / external / private / loopback hosts are strictly rejected
        bad_urls = (
            '['
            '{"lang":"en","fileUrl":"http://127.0.0.1:8080/secret.vtt"},'
            '{"lang":"en","fileUrl":"http://169.254.169.254/latest/meta-data/"},'
            '{"lang":"en","fileUrl":"http://localhost/internal.vtt"},'
            '{"lang":"en","fileUrl":"https://evil.example/sub.vtt"},'
            '{"lang":"en","fileUrl":"https://unipus.cn.evil.com/sub.vtt"},'
            '{"lang":"en","fileUrl":"https://user:pass@static.unipus.cn/sub.vtt"},'
            '{"lang":"en","fileUrl":"https://evil-bucket.oss-cn-beijing.aliyuncs.com/sub.vtt"}'
            ']'
        )
        bad_wrapper = MagicMock()
        bad_wrapper.get_attribute.side_effect = lambda attr: (
            bad_urls if attr == 'data-subtitle-array'
            else 'https://legit-bucket.oss-cn-beijing.aliyuncs.com/video.mp4' if attr == 'data-video-url'
            else ''
        )
        solver.driver.execute_async_script.reset_mock()
        with patch('UnipusAI_Helper.urllib.request.urlopen') as mock_urlopen:
            rejected = solver._fetch_publish_subtitle_transcript(bad_wrapper)
        self.assertEqual(rejected, '')
        solver.driver.execute_async_script.assert_not_called()
        mock_urlopen.assert_not_called()

        # Exact host match with data-video-url is allowed; different host on same cloud suffix is rejected
        self.assertTrue(
            AISolver._is_trusted_subtitle_url(
                'https://legit-bucket.oss-cn-beijing.aliyuncs.com/en.vtt',
                ('https://legit-bucket.oss-cn-beijing.aliyuncs.com/video.mp4',),
            )
        )
        self.assertFalse(
            AISolver._is_trusted_subtitle_url(
                'https://other-bucket.oss-cn-beijing.aliyuncs.com/en.vtt',
                ('https://legit-bucket.oss-cn-beijing.aliyuncs.com/video.mp4',),
            )
        )

    def test_subtitle_fetch_failure_logs_diagnostic_and_prepare_media_transcribes_once(self):
        solver = self._build_solver()
        solver.video_handler = SimpleNamespace(transcriber=MagicMock())
        solver.video_handler.transcriber.transcribe.return_value = 'Fallback whisper transcript text.'
        solver._publish_prepare_media = AISolver._publish_prepare_media.__get__(solver, AISolver)
        solver.publish_executor.play_material.return_value = True

        video_el = MagicMock()
        wrapper = MagicMock()
        wrapper.get_attribute.side_effect = lambda attr: (
            'insert-video' if attr == 'data-lexical-node-type'
            else '[{"lang":"en","fileUrl":"https://static.unipus.cn/u6.vtt?token=secret123"}]'
            if attr == 'data-subtitle-array'
            else 'https://static.unipus.cn/u6.mp4' if attr == 'data-video-url'
            else ''
        )
        wrapper.find_elements.return_value = [video_el]
        group = MagicMock()
        group.find_elements.return_value = [wrapper]

        solver.driver.execute_async_script.return_value = {'ok': False, 'error': 'HTTP 403'}
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), \
                patch('UnipusAI_Helper.urllib.request.urlopen', side_effect=OSError('network down')):
            ok = solver._publish_prepare_media(group)

        self.assertTrue(ok)
        # VTT failure must fall back to transcriber ONCE and only ONCE
        solver.video_handler.transcriber.transcribe.assert_called_once_with(
            'https://static.unipus.cn/u6.mp4', language='en'
        )
        solver.ai_client.add_video_transcript_if_new.assert_called_once_with(
            'Fallback whisper transcript text.'
        )
        log_output = buf.getvalue()
        self.assertIn('官方字幕获取失败', log_output)
        self.assertIn('static.unipus.cn', log_output)
        self.assertNotIn('secret123', log_output)

        # Redirect to untrusted host from in-page fetch must be rejected without calling urllib
        solver.driver.execute_async_script.return_value = {
            'ok': True,
            'text': 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nPrivate internal payload text here.\n',
            'url': 'http://127.0.0.1/secret.vtt',
        }
        with patch('UnipusAI_Helper.urllib.request.urlopen') as mock_urlopen:
            self.assertEqual(solver._fetch_publish_subtitle_transcript(wrapper), '')
        mock_urlopen.assert_not_called()

        # When in-page fetch fails (e.g. CORS) but urllib fallback succeeds, prepare_media skips transcriber
        solver.video_handler.transcriber.transcribe.reset_mock()
        solver.ai_client.add_video_transcript_if_new.reset_mock()
        solver.driver.execute_async_script.return_value = {'ok': False, 'error': 'Failed to fetch'}

        class _FakeVttResp:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def geturl(self):
                return 'https://static.unipus.cn/u6.vtt'

            def read(self, _limit=None):
                return (
                    b"WEBVTT\n\n00:00:01.000 --> 00:00:04.000\n"
                    b"Official subtitle fetched cleanly via urllib fallback.\n"
                )

        with patch('UnipusAI_Helper.urllib.request.urlopen', return_value=_FakeVttResp()):
            ok_vtt = solver._publish_prepare_media(group)
        self.assertTrue(ok_vtt)
        solver.video_handler.transcriber.transcribe.assert_not_called()
        solver.ai_client.add_video_transcript_if_new.assert_called_once_with(
            'Official subtitle fetched cleanly via urllib fallback.'
        )

    def test_play_one_media_audio_ingests_once_and_popup_pauses_auto_resume(self):
        # 1) insert-audio (is_video=False) must only call _ingest_publish_media_transcript once
        solver = self._build_solver()
        audio_wrapper = MagicMock()
        audio_wrapper.get_attribute.side_effect = lambda attr: (
            'insert-audio' if attr == 'data-lexical-node-type' else ''
        )
        audio_el = MagicMock()
        audio_wrapper.find_elements.return_value = [audio_el]
        solver._ingest_publish_media_transcript = MagicMock(return_value=True)
        solver.driver.execute_async_script.return_value = 'ok'
        solver.driver.execute_script.side_effect = [
            None,   # scrollIntoView
            False,  # _publish_media_is_vocab_audio
            {'ended': True, 'paused': False, 't': 5.0, 'error': False, 'code': 0, 'ready': 4, 'hasPopup': False},
            None,   # mark media seen
        ]
        wait_vals = iter([[audio_el], 5.0])
        with patch('UnipusAI_Helper.WebDriverWait') as wait_cls:
            wait_cls.return_value.until.side_effect = lambda pred: next(wait_vals)
            played = solver._publish_play_one_media(
                audio_wrapper, 'aud-1', 1, 1, need_transcript=True
            )

        self.assertEqual(played, 1)
        solver._ingest_publish_media_transcript.assert_called_once_with(
            audio_wrapper, audio_el, is_video=False
        )

        # 2) While a visible popup dialog is shown (hasPopup=True), paused auto-resume must NOT force play()
        solver2 = self._build_solver()
        video_wrapper = MagicMock()
        video_wrapper.get_attribute.side_effect = lambda attr: (
            'insert-video' if attr == 'data-lexical-node-type' else ''
        )
        video_el = MagicMock()
        video_wrapper.find_elements.return_value = [video_el]
        solver2.driver.execute_async_script.return_value = 'ok'
        solver2._publish_click_media_play = MagicMock()
        solver2.driver.execute_script.side_effect = [
            None,  # scrollIntoView
            None,  # video readyState===0 load
            {'ended': False, 'paused': True, 't': 2.0, 'error': False, 'code': 0, 'ready': 4, 'hasPopup': True},
            {'ended': False, 'paused': True, 't': 2.0, 'error': False, 'code': 0, 'ready': 4, 'hasPopup': True},
            {'ended': True, 'paused': False, 't': 10.0, 'error': False, 'code': 0, 'ready': 4, 'hasPopup': False},
            None,  # mark media seen
        ]
        mono_vals = iter([100.0, 100.0, 112.0, 112.0, 125.0, 125.0, 130.0])
        wait_vals2 = iter([[video_el], 10.0])
        with patch('UnipusAI_Helper.WebDriverWait') as wait_cls, \
                patch('UnipusAI_Helper.time.monotonic', side_effect=lambda: next(mono_vals)), \
                patch.object(solver2.stop_requested, 'wait', return_value=False):
            wait_cls.return_value.until.side_effect = lambda pred: next(wait_vals2)
            played2 = solver2._publish_play_one_media(
                video_wrapper, 'vid-popup', 1, 1, need_transcript=False
            )

        self.assertEqual(played2, 1)
        solver2._publish_click_media_play.assert_not_called()

    def test_play_one_media_waits_near_end_until_ended_true(self):
        # Near-end timestamps (duration - currentTime <= 0.15) with ended=False must keep waiting
        # and NOT return early or pause media before ended=True arrives.
        solver = self._build_solver()
        solver._publish_media_failed = False
        video_wrapper = MagicMock()
        video_wrapper.get_attribute.side_effect = lambda attr: (
            'insert-video' if attr == 'data-lexical-node-type' else ''
        )
        video_el = MagicMock()
        video_wrapper.find_elements.return_value = [video_el]
        solver.driver.execute_async_script.return_value = 'ok'

        polls = iter([
            {'ended': False, 'paused': False, 't': 9.86, 'error': False, 'code': 0, 'ready': 4, 'hasPopup': False},
            {'ended': False, 'paused': False, 't': 9.92, 'error': False, 'code': 0, 'ready': 4, 'hasPopup': False},
            {'ended': False, 'paused': False, 't': 9.98, 'error': False, 'code': 0, 'ready': 4, 'hasPopup': False},
            {'ended': False, 'paused': False, 't': 10.0, 'error': False, 'code': 0, 'ready': 4, 'hasPopup': False},
            {'ended': True, 'paused': True, 't': 10.0, 'error': False, 'code': 0, 'ready': 4, 'hasPopup': False},
        ])
        scripts_run = []
        progress_polls = 0

        def fake_exec(script, *args):
            nonlocal progress_polls
            scripts_run.append(script)
            if 'v.ended' in script:
                progress_polls += 1
                return next(polls)
            return None

        solver.driver.execute_script.side_effect = fake_exec
        clock = {'now': 100.0}

        def tick():
            clock['now'] += 0.5
            return clock['now']

        wait_vals = iter([[video_el], 10.0])
        with patch('UnipusAI_Helper.WebDriverWait') as wait_cls, \
                patch('UnipusAI_Helper.time.monotonic', side_effect=tick), \
                patch.object(solver.stop_requested, 'wait', return_value=False) as mock_wait:
            wait_cls.return_value.until.side_effect = lambda pred: next(wait_vals)
            played = solver._publish_play_one_media(
                video_wrapper, 'vid-near-end', 1, 1, need_transcript=False
            )

        self.assertEqual(played, 1)
        self.assertEqual(progress_polls, 5)
        self.assertEqual(mock_wait.call_count, 4)
        self.assertFalse(solver._publish_media_failed)
        self.assertFalse(any('pause()' in s for s in scripts_run))

        # If ended stays False forever near the end (e.g. t=9.95 of 10.0), it must NOT report success
        solver2 = self._build_solver()
        solver2._publish_media_failed = False
        solver2.driver.execute_async_script.return_value = 'ok'
        scripts_run2 = []

        def fake_exec_stuck(script, *args):
            scripts_run2.append(script)
            if 'v.ended' in script:
                return {'ended': False, 'paused': True, 't': 9.95, 'error': False, 'code': 0, 'ready': 4, 'hasPopup': False}
            return None

        solver2.driver.execute_script.side_effect = fake_exec_stuck
        clock2 = {'now': 0.0}

        def tick2():
            clock2['now'] += 1.0
            return clock2['now']

        wait_vals2 = iter([[video_el], 10.0])
        with patch('UnipusAI_Helper.WebDriverWait') as wait_cls, \
                patch('UnipusAI_Helper.time.monotonic', side_effect=tick2), \
                patch.object(solver2.stop_requested, 'wait', return_value=False):
            wait_cls.return_value.until.side_effect = lambda pred: next(wait_vals2)
            played2 = solver2._publish_play_one_media(
                video_wrapper, 'vid-stuck-end', 1, 1, need_transcript=False
            )

        self.assertEqual(played2, 0)
        self.assertTrue(solver2._publish_media_failed)
        self.assertTrue(any('pause()' in s for s in scripts_run2))

    def test_non_vocab_page_inline_audio_not_skipped_while_structural_vocab_is_skipped(self):
        # 1) Non-vocab listening page with 8 inline span[insert-audio] MUST NOT be skipped
        solver = self._build_solver()
        solver._publish_scope = SimpleNamespace(title='Listening comprehension')
        solver._publish_expand_task_content = MagicMock(return_value=True)
        sentence_spans = []
        for idx in range(8):
            sp = MagicMock()
            sp.tag_name = 'span'
            sp.get_attribute.side_effect = lambda attr, i=idx: (
                'insert-audio' if attr == 'data-lexical-node-type'
                else f'listen-{i}' if attr == 'data-lexical-node-anchor'
                else ''
            )
            sentence_spans.append(sp)
        solver.driver.find_elements.return_value = sentence_spans
        solver._publish_scoped_groups = MagicMock(
            return_value=[{'element': sp} for sp in sentence_spans]
        )
        solver.publish_parser.collect_groups.return_value = []
        solver.driver.execute_script.side_effect = (
            [
                {
                    'in_question_group': False,
                    'media_inline': False,
                    'in_vocab_container': False,
                    'in_collapsible': False,
                    'heading': 'Listening comprehension',
                },
                None,  # closest question group check for each played wrapper
            ] * 8
        )

        def fake_play_one(wrapper, key, index, total, *, need_transcript=False):
            solver._publish_played_media_keys.add(key)
            return 1

        solver._publish_play_one_media = MagicMock(side_effect=fake_play_one)

        with patch('UnipusAI_Helper.PublishFrameContext') as ctx:
            ctx.return_value.__enter__.return_value = SimpleNamespace(entered=True)
            played = solver._publish_play_task_media()

        self.assertEqual(played, 8)
        self.assertEqual(solver._publish_play_one_media.call_count, 8)

        # 2) Non-vocab page containing a collapsible inline glossary word audio + one normal audio:
        #    ONLY the glossary inline audio is skipped, normal audio is still played.
        solver2 = self._build_solver()
        solver2._publish_scope = SimpleNamespace(title='Text A')
        solver2._publish_expand_task_content = MagicMock(return_value=True)
        glossary_sp = MagicMock()
        glossary_sp.tag_name = 'span'
        glossary_sp.get_attribute.side_effect = lambda attr: (
            'insert-audio' if attr == 'data-lexical-node-type'
            else 'gloss-1' if attr == 'data-lexical-node-anchor'
            else 'true' if attr == 'data-media-inline'
            else ''
        )
        normal_audio = MagicMock()
        normal_audio.tag_name = 'div'
        normal_audio.get_attribute.side_effect = lambda attr: (
            'insert-audio' if attr == 'data-lexical-node-type'
            else 'norm-1' if attr == 'data-lexical-node-anchor'
            else ''
        )
        solver2.driver.find_elements.return_value = [glossary_sp, normal_audio]
        solver2._publish_scoped_groups = MagicMock(
            return_value=[{'element': glossary_sp}, {'element': normal_audio}]
        )
        solver2.publish_parser.collect_groups.return_value = []
        solver2.driver.execute_script.side_effect = [
            {
                'in_question_group': False,
                'media_inline': True,
                'in_vocab_container': False,
                'in_collapsible': True,
                'heading': 'New words',
            },
            None,  # mark glossary_sp seen
            None,  # closest question group check for normal_audio
        ]

        def fake_play_one2(wrapper, key, index, total, *, need_transcript=False):
            solver2._publish_played_media_keys.add(key)
            return 1

        solver2._publish_play_one_media = MagicMock(side_effect=fake_play_one2)

        with patch('UnipusAI_Helper.PublishFrameContext') as ctx:
            ctx.return_value.__enter__.return_value = SimpleNamespace(entered=True)
            played2 = solver2._publish_play_task_media()

        self.assertEqual(played2, 1)
        solver2._publish_play_one_media.assert_called_once_with(
            normal_audio, 'norm-1', 1, 1, need_transcript=False
        )

        # 3) Mixed "Listening and Vocabulary" scope MUST NOT blindly skip ordinary inline audio,
        #    while an element explicitly inside a vocab container IS still skipped.
        mixed_solver = self._build_solver()
        mixed_sp = MagicMock()
        mixed_sp.tag_name = 'span'
        mixed_sp.get_attribute.side_effect = lambda attr: (
            'insert-audio' if attr == 'data-lexical-node-type' else ''
        )
        mixed_solver.driver.execute_script.return_value = {
            'in_question_group': False,
            'media_inline': False,
            'in_vocab_container': False,
            'in_collapsible': False,
            'heading': 'Listening and Vocabulary',
        }
        self.assertFalse(
            mixed_solver._is_inline_glossary_audio_wrapper(mixed_sp, scope_title='Listening and Vocabulary')
        )
        mixed_solver.driver.execute_script.return_value = {
            'in_question_group': False,
            'media_inline': True,
            'in_vocab_container': True,
            'in_collapsible': False,
            'heading': 'Listening and Vocabulary',
        }
        self.assertTrue(
            mixed_solver._is_inline_glossary_audio_wrapper(mixed_sp, scope_title='Listening and Vocabulary')
        )

    def test_publish_complete_jingdu_mode_opens_and_verifies_close(self):
        solver = self._build_solver()
        grp = MagicMock()
        grp.get_attribute.return_value = 'rich_text_read_group'
        jingdu_btn = MagicMock()
        close_btn = MagicMock()
        solver.driver.find_elements.return_value = [grp]
        solver._publish_scoped_groups = MagicMock(return_value=[{'element': grp}])
        exec_results = iter([
            None,        # scrollIntoView(grp)
            None,        # poll attempt 1 -> not rendered yet
            jingdu_btn,  # poll attempt 2 -> found open button
            0,           # count_overlays before open
            close_btn,   # find_text -> primary text close button
            True,        # verify -> closed
        ])
        solver.driver.execute_script.side_effect = lambda *a: next(exec_results)
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), \
                patch('UnipusAI_Helper.WebDriverHelper.safe_click', return_value=True) as click_mock, \
                patch.object(solver.stop_requested, 'wait', return_value=False):
            done = solver._publish_complete_jingdu_mode()

        self.assertEqual(done, 1)
        self.assertEqual(
            click_mock.call_args_list,
            [call(solver.driver, jingdu_btn), call(solver.driver, close_btn)],
        )
        open_js = solver.driver.execute_script.call_args_list[1].args[0]
        self.assertLess(open_js.index('button, [role="button"]'), open_js.index('div, span'))
        # Close/verify JS receives only primitive args (no live WebElements across clicks)
        verify_args = solver.driver.execute_script.call_args_list[-1].args
        self.assertEqual(verify_args[1], 'verify')
        self.assertEqual(verify_args[3], 0)
        output = buf.getvalue()
        self.assertIn('已点击「打开精读模式」完成精读课文', output)
        self.assertNotIn('Warning', output)

    def test_publish_complete_jingdu_mode_fallback_icon_close_verified(self):
        solver = self._build_solver()
        grp = MagicMock()
        grp.get_attribute.return_value = 'rich_text_read_group'
        jingdu_btn = MagicMock()
        icon_close_btn = MagicMock()
        solver.driver.find_elements.return_value = [grp]
        solver._publish_scoped_groups = MagicMock(return_value=[{'element': grp}])
        exec_results = iter([
            None,            # scrollIntoView(grp)
            jingdu_btn,      # find open button
            1,               # count_overlays -> 1 pre-existing drawer (plain int)
            None,            # find_text -> icon-only close button missed
            False,           # verify -> overlay still open
            icon_close_btn,  # find_fallback -> icon close button inside newly opened overlay
            True,            # verify -> closed
        ])
        solver.driver.execute_script.side_effect = lambda *a: next(exec_results)
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), \
                patch('UnipusAI_Helper.WebDriverHelper.safe_click', return_value=True) as click_mock, \
                patch.object(solver.stop_requested, 'wait', return_value=False):
            done = solver._publish_complete_jingdu_mode()

        self.assertEqual(done, 1)
        self.assertEqual(
            click_mock.call_args_list,
            [call(solver.driver, jingdu_btn), call(solver.driver, icon_close_btn)],
        )
        fallback_args = solver.driver.execute_script.call_args_list[-2].args
        verify_args = solver.driver.execute_script.call_args_list[-1].args
        self.assertEqual((fallback_args[1], fallback_args[3]), ('find_fallback', 1))
        self.assertEqual((verify_args[1], verify_args[3]), ('verify', 1))
        self.assertIn('已点击「打开精读模式」完成精读课文', buf.getvalue())
        self.assertNotIn('Warning', buf.getvalue())

    def test_publish_complete_jingdu_mode_returns_none_when_close_not_verified(self):
        cases = (
            ('icon_close_missed', None, [None, False, None]),
            ('text_close_ineffective', MagicMock(), [False, None, False]),
        )
        for name, close_btn, tail_results in cases:
            with self.subTest(case=name):
                solver = self._build_solver()
                grp = MagicMock()
                grp.get_attribute.return_value = 'rich_text_read_group'
                second_grp = MagicMock()
                second_grp.get_attribute.return_value = 'rich_text_read_group'
                jingdu_btn = MagicMock()
                solver.driver.find_elements.return_value = [grp, second_grp]
                solver._publish_scoped_groups = MagicMock(
                    return_value=[{'element': grp}, {'element': second_grp}]
                )
                exec_results = iter([
                    None,        # scrollIntoView(grp)
                    jingdu_btn,  # find open button
                    0,           # count_overlays
                    *([close_btn, *tail_results] if close_btn is not None else tail_results),
                ])
                solver.driver.execute_script.side_effect = lambda *a: next(exec_results)
                buf = io.StringIO()
                with contextlib.redirect_stdout(buf), \
                        patch('UnipusAI_Helper.WebDriverHelper.safe_click', return_value=True) as click_mock, \
                        patch.object(solver.stop_requested, 'wait', return_value=False):
                    done = solver._publish_complete_jingdu_mode()

                self.assertIsNone(done)
                second_grp.get_attribute.assert_not_called()
                expected_clicks = [call(solver.driver, jingdu_btn)]
                if close_btn is not None:
                    expected_clicks.append(call(solver.driver, close_btn))
                self.assertEqual(click_mock.call_args_list, expected_clicks)
                output = buf.getvalue()
                self.assertIn('[Warning]', output)
                self.assertIn('未能确认精读遮罩已关闭', output)
        self.assertIn('elementFromPoint', AISolver._PUBLISH_JINGDU_JS)
        self.assertIn('打开精读模式', AISolver._PUBLISH_JINGDU_JS)
        self.assertIn('for (let i = overlays.length - 1; i >= preOverlays; i--)', AISolver._PUBLISH_JINGDU_JS)
        self.assertIn('cy > window.innerHeight) return false;', AISolver._PUBLISH_JINGDU_JS)
        self.assertIn('return !!topEl && (', AISolver._PUBLISH_JINGDU_JS)

    def test_publish_process_content_aborts_before_question_groups_when_jingdu_close_fails(self):
        solver = self._build_solver()
        solver._publish_prepare_scope = MagicMock(return_value=True)
        solver._answer_api_prepare = MagicMock(return_value=False)
        solver._publish_expand_task_content = MagicMock(return_value=False)
        solver._publish_process_quiz = MagicMock(return_value=None)
        solver._publish_play_task_media = MagicMock(return_value=0)
        solver._publish_processed_groups = set()
        solver._publish_group_in_scope = MagicMock(return_value=True)
        solver._publish_wait_group_rendered = MagicMock(return_value=True)

        # Mixed page: a rich_text_read_group whose jingdu close fails + readable paragraph + answerable question group
        jingdu_grp = MagicMock()
        jingdu_grp.get_attribute.return_value = 'rich_text_read_group'
        jingdu_btn = MagicMock()
        para_node = MagicMock()
        para_node.get_attribute.return_value = 'Reading passage paragraph'

        q_group_el = MagicMock()
        q_item = Question(
            number=1,
            text='1. Choose the best answer.',
            q_type=QuestionType.SINGLE_CHOICE,
            element=q_group_el,
            group=q_group_el,
            options=[Option(letter='A', text='Option A', element=MagicMock())],
        )
        solver.publish_parser.collect_groups.return_value = [
            {'type': 'single_choice_group', 'kind': 'choice', 'element': q_group_el},
        ]
        solver.publish_parser.collect_passages.return_value = []
        solver.publish_parser.group_submitted.return_value = False
        solver.publish_parser.group_key.return_value = 'q1'
        solver.publish_parser.unsupported = []
        solver.publish_parser.group_direction.return_value = ''
        solver.publish_parser.parse_group.return_value = [q_item]
        solver.ai_client.ask.return_value = 'A'

        def fake_find_elements(by, sel):
            if sel == '[data-ipublish-question-group-type="rich_text_read_group"]':
                return [jingdu_grp]
            if sel == AISolver.PUBLISH_READ_NODE_CSS:
                return [para_node]
            return []

        solver.driver.find_elements.side_effect = fake_find_elements
        exec_results = iter([
            None,        # scrollIntoView(jingdu_grp)
            jingdu_btn,  # find open button
            0,           # count_overlays
            None,        # find_text -> missed
            False,       # verify -> still open
            None,        # find_fallback -> missed -> close returns False
        ])
        solver.driver.execute_script.side_effect = lambda *a: next(exec_results)

        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), \
                patch('UnipusAI_Helper.PublishFrameContext') as ctx, \
                patch('UnipusAI_Helper.WebDriverHelper.safe_click', return_value=True) as click_mock, \
                patch.object(solver.stop_requested, 'wait', return_value=False), \
                patch.object(
                    solver, '_publish_process_next_group',
                    wraps=solver._publish_process_next_group,
                ) as next_group_spy:
            ctx.return_value.__enter__.return_value = SimpleNamespace(entered=True)
            ok = solver._process_publish_content('Reading in detail')

        self.assertFalse(ok)
        ctx.return_value.__enter__.assert_called_once()
        ctx.return_value.__exit__.assert_called_once()
        self.assertEqual(click_mock.call_args_list, [call(solver.driver, jingdu_btn)])
        find_selectors = [c.args[1] for c in solver.driver.find_elements.call_args_list]
        self.assertEqual(find_selectors, ['[data-ipublish-question-group-type="rich_text_read_group"]'])
        next_group_spy.assert_not_called()
        solver.publish_parser.collect_groups.assert_not_called()
        solver.publish_parser.parse_group.assert_not_called()
        solver.ai_client.ask.assert_not_called()
        solver.publish_executor.execute.assert_not_called()
        solver.publish_executor.submit.assert_not_called()
        solver._publish_play_task_media.assert_called_once()
        output = buf.getvalue()
        self.assertIn('[Warning]', output)
        self.assertIn('未能确认精读遮罩已关闭', output)

    def test_publish_read_task_selects_collapsible_block_and_list_nodes(self):
        solver = self._build_solver()
        collapsible = MagicMock()
        collapsible.get_attribute.return_value = 'Vocabulary list item'
        ul_node = MagicMock()
        ul_node.get_attribute.return_value = 'Bullet point'
        ol_node = MagicMock()
        ol_node.get_attribute.return_value = 'Numbered point'
        empty_node = MagicMock()
        empty_node.get_attribute.return_value = '   '
        question_node = MagicMock()
        question_node.get_attribute.return_value = 'Inside question group'
        all_nodes = [collapsible, ul_node, ol_node, empty_node, question_node]

        solver.driver.find_elements.return_value = all_nodes
        solver._publish_scoped_groups = MagicMock(
            side_effect=lambda items: items
        )
        scrolled = []

        def fake_exec(script, *args):
            if 'data-ipublish-question-group-type' in script:
                return 'single_choice_group' if args[0] is question_node else ''
            if 'scrollIntoView' in script:
                scrolled.append(args[0])
            return None

        solver.driver.execute_script.side_effect = fake_exec
        with patch('UnipusAI_Helper.PublishFrameContext') as ctx, \
                patch.object(solver, '_publish_complete_jingdu_mode', return_value=1), \
                patch.object(solver.stop_requested, 'wait', return_value=False):
            ctx.return_value.__enter__.return_value = SimpleNamespace(entered=True)
            total = solver._publish_read_task()

        self.assertEqual(total, 4)
        self.assertEqual(scrolled, [collapsible, ul_node, ol_node])
        selector = solver.driver.find_elements.call_args.args[1]
        for expected in (
            '.editor-content [data-lexical-node-type="base-paragraph"]',
            '.editor-content [data-lexical-node-type="highlight-block"]',
            '.editor-content [data-lexical-node-type="collapsible-block"]',
            '.editor-content ul.editor-unordered-list > li',
            '.editor-content ol.editor-ordered-list > li',
            '.editor-content > ul:not(.editor-unordered-list)',
            '.editor-content > ol:not(.editor-ordered-list)',
        ):
            self.assertIn(expected, selector)

        # When jingdu close fails, _publish_read_task returns None without querying reading nodes
        solver.driver.find_elements.reset_mock()
        with patch('UnipusAI_Helper.PublishFrameContext') as ctx, \
                patch.object(solver, '_publish_complete_jingdu_mode', return_value=None):
            ctx.return_value.__enter__.return_value = SimpleNamespace(entered=True)
            aborted = solver._publish_read_task()
        self.assertIsNone(aborted)
        solver.driver.find_elements.assert_not_called()


class RetakeAnswerExtractionTests(QuietQuizTests):
    """低分重做：答案按题目容器逐题抽取，不依赖页面题号。"""

    @staticmethod
    def _choice_options():
        return [Option(letter, letter.lower(), MagicMock()) for letter in 'ABCD']

    @staticmethod
    def _group(group_type='multi_choice_group'):
        group = MagicMock()

        def get_attribute(name):
            if name == 'data-ipublish-question-group-type':
                return group_type
            if name == 'id':
                return 'group-1'
            return ''

        group.get_attribute.side_effect = get_attribute
        return group

    def _solver(self, group_type, questions, answer_texts):
        solver = object.__new__(AISolver)
        solver.driver = MagicMock()
        solver.driver.execute_script.return_value = True
        solver.executor = MagicMock()
        solver.executor._parse_choice_letters.side_effect = (
            lambda answer, valid: [char for char in (answer or '').upper() if char in valid])
        solver.publish_parser = MagicMock()
        solver.publish_parser.classify_group.side_effect = (
            lambda value: PublishQuestionParser.classify_group(value))
        solver.publish_parser._parse_choices.return_value = questions
        group = self._group(group_type)
        solver._publish_retake_group_in = lambda container: group
        solver._publish_revealed_answer_text = (
            lambda element: answer_texts.get(element, ''))
        return solver

    def test_parse_revealed_answers_supports_labelled_and_fill_blocks(self):
        choice_text = '答案\n你的答案: B\n正确答案: BC'
        self.assertEqual(AISolver._parse_revealed_answers(choice_text), ['BC'])
        fill_text = ('答案\n(1)\nrisk-taking\n(2)\nentrepreneurship-friendly\n'
                     '(3)\nproblem-solving')
        self.assertEqual(
            AISolver._parse_revealed_answers(fill_text),
            ['risk-taking', 'entrepreneurship-friendly', 'problem-solving'],
        )

    def test_missing_blank_retry_discards_number_mismatch_and_fills_unnumbered(self):
        parse = AISolver._publish_parse_missing_blanks_response
        self.assertEqual(parse('1. apple', [2]), {})
        self.assertEqual(parse('3. apple', [2]), {2: 'apple'})
        self.assertEqual(parse('apple', [2]), {2: 'apple'})

    def test_choice_plan_reads_each_question_answer_in_dom_order(self):
        q1_element, q2_element = object(), object()
        q1 = Question(1, 'Q1', QuestionType.MULTIPLE_CHOICE, q1_element,
                      options=self._choice_options())
        q2 = Question(2, 'Q2', QuestionType.MULTIPLE_CHOICE, q2_element,
                      options=self._choice_options())
        solver = self._solver(
            'multi_choice_group', [q1, q2],
            {q1_element: '答案\n你的答案: A\n正确答案: CD',
             q2_element: '答案\n你的答案: D\n正确答案: BC'})
        is_choice, plan, reason = AISolver._publish_retake_choice_plan(
            solver, MagicMock())
        self.assertTrue(is_choice)
        self.assertEqual(reason, '')
        self.assertEqual(plan['expected'], [['C', 'D'], ['B', 'C']])

    def test_fill_plan_reads_each_question_answer_in_dom_order(self):
        q1_element, q2_element = object(), object()
        q1 = Question(1, '(1)', QuestionType.FILL_IN, q1_element, blank_count=1)
        q2 = Question(2, '(1) and (2)', QuestionType.FILL_IN, q2_element, blank_count=2)
        solver = self._solver('fill_blanks_group', [], {})
        solver.publish_parser._parse_fill_blanks.return_value = [q1, q2]
        solver._publish_revealed_answer_text = lambda element: {
            q1_element: '答案\n(1)\nrisk-taking',
            q2_element: '答案\n(1)\nproblem-solving\n(2)\nworld-class',
        }[element]
        answers = AISolver._publish_retake_fill_answers(solver, MagicMock())
        self.assertEqual(
            answers, ['risk-taking', 'problem-solving', 'world-class'])

    def test_missing_answer_on_one_question_does_not_shift_next_answer(self):
        q1_element, q2_element = object(), object()
        q1 = Question(1, 'Q1', QuestionType.MULTIPLE_CHOICE, q1_element,
                      options=self._choice_options())
        q2 = Question(2, 'Q2', QuestionType.MULTIPLE_CHOICE, q2_element,
                      options=self._choice_options())
        solver = self._solver(
            'multi_choice_group', [q1, q2],
            {q1_element: '答案\n你的答案: A',
             q2_element: '答案\n正确答案: BC'})
        is_choice, plan, reason = AISolver._publish_retake_choice_plan(
            solver, MagicMock())
        self.assertTrue(is_choice)
        self.assertIsNone(plan)
        self.assertEqual(reason, AISolver.REDO_REASON_NO_ANSWER)

    def test_single_choice_with_multiple_letters_is_option_mismatch(self):
        element = object()
        question = Question(1, 'Q1', QuestionType.SINGLE_CHOICE, element,
                            options=self._choice_options())
        solver = self._solver(
            'single_choice_group', [question],
            {element: '答案\n你的答案: B\n正确答案: BC'})
        is_choice, plan, reason = AISolver._publish_retake_choice_plan(
            solver, MagicMock())
        self.assertTrue(is_choice)
        self.assertIsNone(plan)
        self.assertEqual(reason, AISolver.REDO_REASON_OPTION_MISMATCH)

    def test_submitted_group_is_skipped_but_question_types_are_retained(self):
        solver = object.__new__(AISolver)
        solver.driver = MagicMock()
        solver._publish_diag = {}
        solver._publish_processed_groups = set()
        solver._publish_submitted_type_scans = set()
        solver._last_question_types = set()
        solver.publish_executor = MagicMock()
        solver.publish_parser = MagicMock()
        group = MagicMock()
        state = {'element': group, 'type': 'multi_choice_group', 'kind': 'choice'}
        solver.publish_parser.collect_groups.return_value = [state]
        solver.publish_parser.collect_passages.return_value = []
        solver.publish_parser.group_submitted.return_value = True
        solver.publish_parser.group_key.return_value = 'group-key'
        solver.publish_parser.classify_group.side_effect = (
            lambda value: PublishQuestionParser.classify_group(value))
        solver.publish_parser.parse_group.return_value = [
            Question(1, 'Q1', QuestionType.MULTIPLE_CHOICE, MagicMock())]
        solver._publish_scoped_groups = lambda groups: groups
        solver._publish_log_group_event = MagicMock()

        with patch('UnipusAI_Helper.PublishFrameContext') as ctx:
            ctx.return_value.__enter__.return_value = SimpleNamespace(entered=True)
            first = solver._publish_process_next_group()
            second = solver._publish_process_next_group()

        self.assertEqual((first, second), ('done', 'done'))
        self.assertEqual(solver._last_question_types, {QuestionType.MULTIPLE_CHOICE})
        self.assertTrue(AISolver._low_score_redo_supported(solver))
        solver.publish_executor.execute.assert_not_called()
        # 同一已提交题组只解析一次题型
        self.assertEqual(solver.publish_parser.parse_group.call_count, 1)


class PublishRetakeScoreGateTests(QuietQuizTests):
    """页内重做：按目标正确率判定阈值，目标 100 时保持原有非满分重做。"""

    class _FrameContext:
        def __init__(self, _driver):
            self.entered = True

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

    def _solver(self, target_accuracy, score):
        solver = object.__new__(AISolver)
        solver.config = SimpleNamespace(
            score_threshold=80, record_score_threshold=70, low_score_retry=True)
        solver._last_question_types = {QuestionType.SINGLE_CHOICE}
        solver.accuracy_controller = AccuracyController(
            target_accuracy, target_accuracy)
        solver.driver = MagicMock()
        solver.driver.find_element.return_value.text = f'得分：{score}'
        solver.stop_requested = MagicMock()
        solver.stop_requested.wait.return_value = False
        solver._publish_scope = None
        solver._publish_scope_url = ''
        solver._publish_retake_done = False
        solver._current_task_key = 'task-1'
        solver._redo_attempted_tasks = set()
        solver._publish_find_question_actions = MagicMock(return_value=[])
        return solver

    def _retake(self, solver):
        with patch('UnipusAI_Helper.PublishFrameContext', self._FrameContext):
            AISolver._publish_retake_with_revealed_answers(solver)

    def test_target_85_score_90_does_not_retake(self):
        solver = self._solver(85, 90)
        self._retake(solver)
        solver._publish_find_question_actions.assert_not_called()

    def test_target_85_score_60_retakes(self):
        solver = self._solver(85, 60)
        self._retake(solver)
        solver._publish_find_question_actions.assert_called_once_with('重新作答')

    def test_target_100_keeps_legacy_non_full_score_retake(self):
        solver = self._solver(100, 90)
        self._retake(solver)
        solver._publish_find_question_actions.assert_called_once_with('重新作答')

    def test_target_100_full_score_does_not_retake(self):
        solver = self._solver(100, 100)
        self._retake(solver)
        solver._publish_find_question_actions.assert_not_called()


class PublishRetakeRestoreTests(QuietQuizTests):
    """重做失败后退回原提交：必须核实原提交/成绩，否则保留待确认。"""

    class _FrameContext:
        def __init__(self, _driver):
            self.entered = True

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

    def _solver(self):
        solver = object.__new__(AISolver)
        solver.driver = MagicMock()
        solver.driver.execute_script.return_value = 'complete'
        solver.stop_requested = MagicMock()
        solver.stop_requested.is_set.return_value = False
        solver.stop_requested.wait.return_value = False
        solver._publish_retake_unverified = False
        return solver

    def test_restore_reports_verified_when_platform_submission_confirmed(self):
        solver = self._solver()
        solver._publish_restored_submission_verified = MagicMock(return_value=True)
        self.assertTrue(AISolver._publish_restore_after_failed_retake(solver))
        self.assertFalse(solver._publish_retake_unverified)

    def test_restored_submission_verified_reads_group_state(self):
        solver = self._solver()
        element = object()
        solver.publish_parser = MagicMock()
        solver.publish_parser.collect_groups.return_value = [{'element': element}]
        solver.publish_parser.group_key.return_value = 'group-key'
        solver.publish_parser.group_submitted.return_value = False
        with patch('UnipusAI_Helper.PublishFrameContext', self._FrameContext):
            self.assertFalse(AISolver._publish_restored_submission_verified(
                solver, 'group-key'))
            solver.publish_parser.group_submitted.return_value = True
            self.assertTrue(AISolver._publish_restored_submission_verified(
                solver, 'group-key'))

    def test_restore_marks_unverified_when_submission_cannot_be_confirmed(self):
        solver = self._solver()
        solver._publish_restored_submission_verified = MagicMock(return_value=False)
        with patch('UnipusAI_Helper.time.time', side_effect=[0.0, 0.0, 100.0]):
            self.assertFalse(AISolver._publish_restore_after_failed_retake(solver))
        self.assertTrue(solver._publish_retake_unverified)


if __name__ == '__main__':
    unittest.main()
