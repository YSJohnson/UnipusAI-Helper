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

    def test_carousel_mini_quiz_slides_offscreen_group_and_finalizes_score_submit(self):
        # element_text falls back to textContent for off-screen carousel slides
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
        slide_checks = iter([True, False])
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
        solver2.driver.execute_script.return_value = False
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
        self.assertIn(submit_btn, clicked)
        self.assertIn(score_submit_btn, clicked)


if __name__ == '__main__':
    unittest.main()
