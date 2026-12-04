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
            '1. practice',
        )
        prepared = solver._publish_prepare_answers([q1, q2], '1.practice 2.patience 3.focus')
        self.assertEqual(prepared, [(q1, '1. Practice'), (q2, '1. patience 2. focus')])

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
                ((q1, '1. courage'),),
                ((q2, '1. wisdom 2. effort'),),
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
                ((q_fill_1, '1. Trust'),),
                ((q_fill_2, '1. honesty'),),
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


if __name__ == '__main__':
    unittest.main()
