import contextlib
import io
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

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


if __name__ == '__main__':
    unittest.main()
