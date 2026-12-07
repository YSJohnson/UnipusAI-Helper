# -*- coding: utf-8 -*-
"""新版 ipublish 题型覆盖与选择器回退：拖拽选词、判断/量表/排序/混排。"""
from __future__ import annotations

import contextlib
import io
import unittest
from types import SimpleNamespace
from unittest import mock

import UnipusAI_Helper as helper
from UnipusAI_Helper import (
    Option,
    PublishAnswerExecutor,
    PublishQuestionParser,
    PublishV3Selectors,
    Question,
    QuestionType,
    _find_first_css,
)
from selenium.common.exceptions import NoSuchElementException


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
        if selector == PublishV3Selectors.GROUP_CONTAINERS[0]:
            return [el for el in self.elements
                    if 'data-ipublish-question-group-type' in el.attrs]
        if selector == PublishV3Selectors.GROUP_CONTAINERS[1]:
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


class FillBlanksChoiceTests(Quiet):
    def _parse_question(self):
        blanks = [FakeElement(attrs={'data-dig-empty-id': 'b1'}),
                  FakeElement(attrs={'data-dig-empty-id': 'b2'})]
        chips = [
            FakeElement(attrs={'data-option-value': 'one', 'draggable': 'true'}),
            FakeElement(attrs={'data-option-value': 'two', 'draggable': 'true'}),
        ]
        node = FakeElement(
            attrs={'data-question-id': 'q1'},
            children={
                '.editor-content': [FakeElement(text='Fill (1) and (2).')],
                'span[data-dig-empty-id]': blanks,
                '[data-option-value][draggable="true"]': chips,
            },
        )
        group = FakeElement(children={'[data-question-id]': [node]})
        parser = PublishQuestionParser(FakeDriver())
        questions = parser._parse_fill_blanks(group, 1)
        self.assertEqual(len(questions), 1)
        return questions[0], chips

    def test_parser_marks_drag_blanks_and_bank_words(self):
        question, _ = self._parse_question()
        self.assertEqual(question.blank_count, 2)
        self.assertEqual(len(question.drag_blanks), 2)
        self.assertEqual(question.banked_options, ['one', 'two'])

    def test_executor_fills_each_blank_in_order(self):
        question, chips = self._parse_question()
        executor = PublishAnswerExecutor(driver=mock.MagicMock())
        placed = []

        def place(chip, blank, word):
            placed.append((chip, blank, word))
            return True

        executor._bank_chips = lambda q: chips
        executor._place_bank_chip = place
        self.assertTrue(executor._fill_blanks_choice_group(question, '1.one 2.two'))
        self.assertEqual([item[2] for item in placed], ['one', 'two'])

    def test_answer_count_mismatch_keeps_unconfirmed(self):
        question, chips = self._parse_question()
        executor = PublishAnswerExecutor(driver=mock.MagicMock())
        executor._bank_chips = lambda q: chips
        self.assertFalse(executor._fill_blanks_choice_group(question, '1.one'))
        self.assertIn('不匹配', self.stdout.getvalue())

    def test_answer_not_in_bank_keeps_unconfirmed(self):
        question, chips = self._parse_question()
        executor = PublishAnswerExecutor(driver=mock.MagicMock())
        executor._bank_chips = lambda q: chips
        placed = []
        executor._place_bank_chip = lambda chip, blank, word: placed.append(word) or True
        self.assertFalse(executor._fill_blanks_choice_group(question, '1.one 2.three'))
        self.assertIn('不在候选词池', self.stdout.getvalue())
        self.assertEqual(placed, [])

    def test_phrase_blank_filled_ignores_whitespace(self):
        blank = FakeElement(text='in advance')
        executor = PublishAnswerExecutor(driver=mock.MagicMock())
        with mock.patch.object(helper.PublishPlayer, 'button_text',
                               return_value='inadvance'):
            self.assertTrue(executor._blank_filled(blank, 'in advance'))


class TrueFalseEvaluationSortingMixedTests(Quiet):
    def test_true_false_does_not_treat_false_as_true(self):
        node = FakeElement(
            children={
                '[role="radio"]': [
                    FakeElement(text='Select False'),
                    FakeElement(text='Statement is not true'),
                ]
            })
        parser = PublishQuestionParser(FakeDriver())
        options = parser._true_false_options(node)
        self.assertEqual([option.letter for option in options], ['F'])

    def test_option_checked_honors_explicit_checked_false(self):
        radio = FakeElement(attrs={'checked': 'false'})
        option = Option('A', 'A', radio)
        self.assertFalse(PublishAnswerExecutor._option_checked(option))
        radio.attrs['checked'] = 'true'
        self.assertTrue(PublishAnswerExecutor._option_checked(option))

    def test_true_false_uses_second_selector_when_first_missing(self):
        node = FakeElement(
            children={
                '[role="radio"]': [
                    FakeElement(text='True'), FakeElement(text='False'),
                ]
            })
        parser = PublishQuestionParser(FakeDriver())
        options = parser._true_false_options(node)
        self.assertEqual([option.letter for option in options], ['T', 'F'])

    def test_evaluation_scale_matches_numeric_answer(self):
        class Radio(FakeElement):
            def click(self):
                self.clicks += 1
                self.attrs['aria-checked'] = 'true'

        radios = [
            Radio(attrs={'aria-posinset': '1'}),
            Radio(attrs={'aria-posinset': '5'}),
        ]
        node = FakeElement(
            children={'[role="radio"][aria-posinset]': radios})
        parser = PublishQuestionParser(FakeDriver())
        options = parser._choice_options(node, 'evaluation_group')
        self.assertEqual([option.text for option in options], ['1', '5'])

        question = Question(number=1, text='Rate', q_type=QuestionType.SINGLE_CHOICE,
                            element=FakeElement(), options=options, is_evaluation=True)
        executor = PublishAnswerExecutor(driver=mock.MagicMock())
        with mock.patch.object(helper.WebDriverHelper, 'safe_click',
                               side_effect=lambda _d, el: (el.click(), True)[1]):
            self.assertTrue(executor._fill_single_choice(question, '5'))
        self.assertEqual(radios[1].clicks, 1)

    def test_sorting_falls_back_to_move_buttons(self):
        order = ['B', 'A']
        rows = {}

        class RowButton:
            def __init__(self, action):
                self.action = action
                self.text = ''
                self.attrs = {}
                self.clicks = 0

            def get_attribute(self, name):
                return self.attrs.get(name)

            def click(self):
                self.clicks += 1
                self.action()

        def make_row(row_id):
            row = FakeElement(attrs={'data-optionid': row_id})

            def move_up():
                index = order.index(row_id)
                if index > 0:
                    order[index - 1], order[index] = order[index], order[index - 1]

            def move_down():
                index = order.index(row_id)
                if index < len(order) - 1:
                    order[index + 1], order[index] = order[index], order[index + 1]

            up = RowButton(move_up)
            up.attrs = {'aria-label': '上移'}
            down = RowButton(move_down)
            down.attrs = {'aria-label': '下移'}
            row.children[
                'button, [role="button"], [class*="move"], [class*="arrow"], '
                '[data-ipark-icon]'] = [up, down]
            rows[row_id] = row
            return row

        make_row('A')
        make_row('B')
        group = FakeElement()

        def group_find(_by, selector):
            if selector == PublishV3Selectors.SORT_ROWS[0]:
                return [rows[item] for item in order]
            return []

        group.find_elements = group_find
        question = Question(
            number=1, text='Sort', q_type=QuestionType.SORTING, element=group,
            options=[Option('A', 'A', rows['A']), Option('B', 'B', rows['B'])])
        executor = PublishAnswerExecutor(driver=mock.MagicMock())
        with mock.patch.object(helper.WebDriverHelper, 'safe_click',
                               side_effect=lambda _d, el: (el.click(), True)[1]):
            self.assertTrue(executor._reorder_sorting_with_buttons(question, ['A', 'B']))
        self.assertEqual(order, ['A', 'B'])

    def test_multi_choice_question_type_enables_kind_fallback(self):
        node = FakeElement(attrs={
            'data-question-id': 'q1', 'data-ipublish-question-type': 'multi_choice'})
        group = FakeElement(children={'[data-question-id]': [node]})
        parser = object.__new__(PublishQuestionParser)
        parser.driver = FakeDriver()
        parser.unsupported = []
        self.assertEqual(parser._kind_from_questions(group), 'choice')


class SelectorFallbackTests(Quiet):
    def test_find_first_css_uses_second_selector(self):
        element = FakeElement(
            fail_selectors={PublishV3Selectors.TRUE_FALSE_ROWS[0]},
            children={PublishV3Selectors.TRUE_FALSE_ROWS[1]: [FakeElement(text='T')]})
        self.assertEqual(len(_find_first_css(element, PublishV3Selectors.TRUE_FALSE_ROWS)), 1)

    def test_blank_inputs_falls_back_to_second_blank_selector(self):
        input_el = FakeElement()
        blank = FakeElement(children={'input': [input_el]})
        node = FakeElement(
            fail_selectors={PublishV3Selectors.BLANK_NODES[0]},
            children={PublishV3Selectors.BLANK_NODES[1]: [blank]})
        parser = PublishQuestionParser(FakeDriver())
        self.assertEqual(parser._blank_inputs(node), [input_el])

    def test_dropdown_trigger_uses_second_selector(self):
        trigger = FakeElement(displayed=True)
        blank = FakeElement(
            fail_selectors={PublishV3Selectors.DROPDOWN_TRIGGERS[0]},
            children={PublishV3Selectors.DROPDOWN_TRIGGERS[1]: [trigger]})
        self.assertIs(PublishAnswerExecutor._dropdown_trigger(blank), trigger)


if __name__ == '__main__':
    unittest.main()
