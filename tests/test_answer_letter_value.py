# -*- coding: utf-8 -*-
"""官方答案字母归一化公共 helper（_answer_api_letter_value）的离线单测。

覆盖评审意见要求的：
- 三类值的归一化（纯字母 / 「字母. 文本」/ 选项原文）
- option_map 精确匹配与最长词边界匹配（拒绝裸子串误配：to 不应配进 into）
- SORTING / LINK_MATCH / MATCHING 分支统一走同一 helper
"""

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import UnipusAI_Helper as U  # noqa: E402


def _mk_option(letter, text):
    return U.Option(letter=letter, text=text, element=None)


def _mk_question(q_type, options):
    return U.Question(number=1, text='stem', q_type=q_type, element=None,
                      options=options)


class LetterValueTests(unittest.TestCase):
    """_answer_api_letter_value 单值归一化。"""

    def test_pure_letter_variants(self):
        f = U.AISolver._answer_api_letter_value
        self.assertEqual(f('A'), 'A')
        self.assertEqual(f(' a '), 'A')
        self.assertEqual(f('1. B'), 'B')
        self.assertEqual(f('2、C'), 'C')
        self.assertEqual(f('(D)'), 'D')
        self.assertEqual(f('3）E'), 'E')

    def test_letter_with_text(self):
        f = U.AISolver._answer_api_letter_value
        self.assertEqual(f('A. the environment'), 'A')
        self.assertEqual(f('B) into the wild'), 'B')

    def test_number_then_letter_then_text(self):
        f = U.AISolver._answer_api_letter_value
        self.assertEqual(f('1、A poverty'), 'A')

    def test_option_text_exact_match(self):
        omap = {'the environment': 'A', 'poverty': 'B'}
        self.assertEqual(U.AISolver._answer_api_letter_value('The Environment', omap), 'A')
        self.assertEqual(U.AISolver._answer_api_letter_value('poverty.', omap), 'B')

    def test_word_boundary_no_substring_mismatch(self):
        """候选词 to 不得通过裸子串误配进 into。"""
        omap = {'to': 'B', 'into the wild': 'C'}
        self.assertEqual(U.AISolver._answer_api_letter_value('into the wild', omap), 'C')

    def test_longest_match_wins(self):
        omap = {'to': 'B', 'go to school': 'C'}
        self.assertEqual(U.AISolver._answer_api_letter_value('GO TO SCHOOL', omap), 'C')

    def test_unmatched_returns_empty(self):
        self.assertEqual(U.AISolver._answer_api_letter_value('no map', {}), '')


class OfficialAnswerBranchTests(unittest.TestCase):
    """SORTING / LINK_MATCH / MATCHING 分支统一走 helper。"""

    def _solver(self):
        solver = U.AISolver.__new__(U.AISolver)
        return solver

    def test_sorting_branch_accepts_option_text(self):
        q = _mk_question(U.QuestionType.SORTING,
                         [_mk_option('A', 'the environment'),
                          _mk_option('B', 'poverty'),
                          _mk_option('C', 'education')])
        answer = self._solver()._answer_api_question_answer(
            q, ['the environment', 'poverty', 'education'])
        self.assertEqual(answer, 'A B C')

    def test_sorting_branch_strict_still_works(self):
        q = _mk_question(U.QuestionType.SORTING,
                         [_mk_option('A', 'x'), _mk_option('B', 'y')])
        answer = self._solver()._answer_api_question_answer(q, ['B', 'A'])
        self.assertEqual(answer, 'B A')

    def test_sorting_branch_rejects_bad_length(self):
        q = _mk_question(U.QuestionType.SORTING,
                         [_mk_option('A', 'x'), _mk_option('B', 'y')])
        self.assertEqual(self._solver()._answer_api_question_answer(q, ['A']), '')

    def test_link_match_branch(self):
        q = _mk_question(U.QuestionType.LINK_MATCH,
                         [_mk_option('A', 'first prompt'),
                          _mk_option('B', 'second prompt')])
        answer = self._solver()._answer_api_question_answer(q, ['1. B', 'A'])
        self.assertEqual(answer, '1.B 2.A')

    def test_matching_branch_with_numbered_text(self):
        q = _mk_question(U.QuestionType.MATCHING,
                         [_mk_option('A', 'Alice'),
                          _mk_option('B', 'Bob')])
        answer = self._solver()._answer_api_question_answer(q, ['1、A Alice', 'B. Bob'])
        self.assertEqual(answer, '1.A 2.B')


if __name__ == '__main__':
    unittest.main()
