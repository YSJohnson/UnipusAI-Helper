"""随机乱填功能回归测试（零依赖：ast 抽取 + mock）。"""
import ast
import copy
import io
import json
import random
import re
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

ROOT = Path(__file__).parents[1]
SRC = (ROOT / 'UnipusAI_Helper.py').read_text(encoding='utf-8')
TREE = ast.parse(SRC)


def extract_class(name, methods):
    node = next(n for n in TREE.body
                if isinstance(n, ast.ClassDef) and n.name == name)
    cls = copy.deepcopy(node)
    cls.body = [p for p in cls.body
                if (isinstance(p, ast.FunctionDef) and p.name in methods)
                or isinstance(p, ast.Assign)]
    cls.bases = []
    cls.keywords = []
    cls.decorator_list = []
    return cls


def question_type_names():
    """从源码的 QuestionType 枚举里取全部成员名，跟随上游新增题型自动扩展。"""
    node = next(n for n in TREE.body
                if isinstance(n, ast.ClassDef) and n.name == 'QuestionType')
    return [t.targets[0].id for t in node.body
            if isinstance(t, ast.Assign) and isinstance(t.targets[0], ast.Name)]


def load_solver():
    cls = extract_class('AISolver', {'set_random_questions', '_random_answers', '_ask', '_should_stop'})
    mod = ast.fix_missing_locations(ast.Module(body=[cls], type_ignores=[]))
    ns = {
        'random': random,
        'List': list,
        'Question': object,
        'QuestionType': SimpleNamespace(**{n: n for n in question_type_names()}),
    }
    exec(compile(mod, '<solver>', 'exec'), ns)
    return ns['AISolver']


Solver = load_solver()


def q(qtype='SINGLE_CHOICE', options=None, bank=None, number=1, count=None):
    return SimpleNamespace(
        q_type=qtype,
        options=[SimpleNamespace(letter=x) for x in (options or [])],
        banked_options=bank or [],
        number=number,
        answer_count=count,
    )


def solver_with(questions):
    obj = Solver.__new__(Solver)
    obj.random_fill_mode = True
    obj.random_questions = questions
    obj.stop_requested = Mock()
    obj.stop_requested.is_set = Mock(return_value=False)
    obj._should_stop = Mock(return_value=False)
    obj.ai_client = Mock()
    obj.ai_client.ask = Mock(return_value='REAL_AI')
    return obj


class TestStatic(unittest.TestCase):
    def test_config_flag_declared_and_loaded(self):
        self.assertIn('retry_low_score: bool = True', SRC)
        self.assertIn('retry_low_score=bool(data.get("retry_low_score", True))', SRC)

    def test_config_example_has_flag(self):
        data = json.loads((ROOT / 'config.example.json').read_text(encoding='utf-8'))
        self.assertIs(data.get('retry_low_score'), True)

    def test_config_editor_checkbox(self):
        qml = (ROOT / 'unipus_helper' / 'qml' / 'ConfigEditor.qml').read_text(encoding='utf-8')
        self.assertIn('field_retry_low_score', qml)
        self.assertIn('"retry_low_score": retryCheck.checked', qml)

    def test_select_button_wiring(self):
        qml = (ROOT / 'unipus_helper' / 'qml' / 'Main.qml').read_text(encoding='utf-8')
        self.assertIn('objectName: "selectUngraded"', qml)
        self.assertIn('summary.ungraded > 0', qml)
        ctl = (ROOT / 'unipus_helper' / 'workbench_controller.py').read_text(encoding='utf-8')
        self.assertIn('"ungraded"', ctl)
        ui = (ROOT / 'unipus_helper' / 'native_ui.py').read_text(encoding='utf-8')
        self.assertIn('def selectUngraded', ui)

    def test_visual_split(self):
        qml = (ROOT / 'unipus_helper' / 'qml' / 'Main.qml').read_text(encoding='utf-8')
        # 快速乱填开关在顶部扫描栏，选不计分在底部排除开关旁
        self.assertIn('objectName: "randomFillCheck"', qml)
        self.assertLess(qml.index('objectName: "randomFillCheck"'),
                        qml.index('objectName: "scanUnit"') + 1500)
        self.assertLess(qml.index('objectName: "excludeUngraded"'),
                        qml.index('objectName: "selectUngraded"'))
        self.assertLess(qml.index('objectName: "selectUngraded"'),
                        qml.index('objectName: "startTasks"'))

    def test_random_toggle_controller(self):
        ctl = (ROOT / 'unipus_helper' / 'workbench_controller.py').read_text(encoding='utf-8')
        self.assertIn('def set_random_fill', ctl)
        self.assertIn('"randomFill": self._random_fill', ctl)
        self.assertIn('self.solver.random_fill_mode = self._random_fill', ctl)
        self.assertNotIn('task["random_fill"] = True', ctl)
        ui = (ROOT / 'unipus_helper' / 'native_ui.py').read_text(encoding='utf-8')
        self.assertIn('def setRandomFill', ui)

    def test_no_ai_leak_in_prefetch_or_discussion(self):
        # 预取在随机模式直接返回，不构造 AnswerPrefetch
        i = SRC.index('def _start_answer_prefetch')
        self.assertIn("if getattr(self, 'random_fill_mode', False):", SRC[i:i + 300])
        # 讨论板随机模式给固定文本，不调 ai_client
        j = SRC.index('def _compose(self, topic: str) -> str:', SRC.index('class DiscussionBoardHandler'))
        self.assertIn("getattr(self, 'random_mode', False)", SRC[j:j + 200])

    def test_retry_gated_by_config_and_random_mode(self):
        # 读取都用 getattr 兜底，避免 Mock/旧调用路径缺属性直接炸
        self.assertIn("'retry_low_score', True)", SRC)
        self.assertIn("and not getattr(self, 'random_fill_mode', False)", SRC)

    def test_all_solver_ai_calls_go_through_ask(self):
        # AISolver 类体内不应残留直接 ai_client.ask 调用
        node = next(n for n in TREE.body
                    if isinstance(n, ast.ClassDef) and n.name == 'AISolver')
        lines = SRC.splitlines()
        body = '\n'.join(lines[node.lineno - 1:node.end_lineno])
        # _ask 内部那一行转发是唯一允许的调用
        self.assertEqual(body.count('self.ai_client.ask('), 1)
        self.assertIn('def _ask(self', body)


class TestRandomAnswers(unittest.TestCase):
    def test_choice_uses_option_letters(self):
        s = solver_with([q(options=['A', 'B', 'C', 'D'], number=3)])
        a = s._random_answers()
        # 单题单空：空号从 1 开始（与正常 AI 回答一致）
        self.assertTrue(a.startswith('1.'))
        self.assertIn(a.strip().split('.', 1)[1].strip(), ('A', 'B', 'C', 'D'))

    def test_true_false_uses_tf_not_ab(self):
        s = solver_with([q('TRUE_FALSE', options=['A', 'B'], number=1)])
        self.assertIn(s._random_answers().strip().split('.', 1)[1].strip(), ('T', 'F'))

    def test_banked_fill_emits_all_blanks(self):
        s = solver_with([q('BANKED_CLOZE', bank=['dug up', 'took up'],
                           number=2, count=3)])
        a = s._random_answers()
        self.assertTrue(a.startswith('1.'))
        # 短语本身含空格；用编号分割判断空数，而不是按空格切词
        # 7 个空必须输出 7 个独立编号，不能把多个词塞进同一个编号
        self.assertIn('1.', a)
        self.assertIn('2.', a)
        self.assertIn('3.', a)
        self.assertEqual(len(re.findall(r'(?:^|\s)\d+\.', ' ' + a)), 3)

    def test_blank_number_starts_at_one(self):
        s = solver_with([q(options=['A', 'B'], number=7)])
        self.assertTrue(s._random_answers().startswith('1.'))

    def test_ask_never_calls_ai_in_random_mode(self):
        s = solver_with([q(options=['A', 'B'])])
        answer = s._ask('anything')
        s.ai_client.ask.assert_not_called()
        self.assertNotEqual(answer, 'REAL_AI')

    def test_ask_passes_through_when_disabled(self):
        s = solver_with([])
        s.random_fill_mode = False
        self.assertEqual(s._ask('hi'), 'REAL_AI')
        s.ai_client.ask.assert_called_once()

    def test_speech_prompt_gets_readable_script(self):
        s = solver_with([q(options=['A', 'B'])])
        answer = s._ask('【口语录音题】请写一段口语稿')
        self.assertIn(answer, (
            'I think this is a good question.',
            'Let me think about it for a moment.',
            'This is an interesting topic to discuss.'))

    def test_hook_sets_questions_only_in_random_mode(self):
        obj = Solver.__new__(Solver)
        obj.random_fill_mode = False
        obj.random_questions = []
        obj.set_random_questions([q()])
        self.assertEqual(obj.random_questions, [])
        obj.random_fill_mode = True
        obj.set_random_questions([q(number=5)])
        self.assertEqual(obj.random_questions[0].number, 5)


if __name__ == '__main__':
    unittest.main()


class TestFastMediaSeek(unittest.TestCase):
    def test_flag_defaults_false(self):
        self.assertIn('FAST_MEDIA_SEEK = False', SRC)

    def test_seek_helper_exists(self):
        self.assertIn('def seek_media_to_end', SRC)
        self.assertIn("Math.max(0, duration - 0.2)", SRC)
        self.assertIn("dispatchEvent(new Event('ended'", SRC)

    def test_three_play_paths_guarded(self):
        # 视频 handler / 音频 handler / 发布页媒体，三处都要先检查快进开关
        self.assertGreaterEqual(SRC.count('if FAST_MEDIA_SEEK'), 3)

    def test_toggle_syncs_global_flag(self):
        ctl = (ROOT / 'unipus_helper' / 'workbench_controller.py').read_text(encoding='utf-8')
        # 必须写进主模块 globals()，不能 import 出第二份模块副本
        self.assertNotIn('import UnipusAI_Helper as app', ctl)
        self.assertEqual(ctl.count('self._globals["FAST_MEDIA_SEEK"] = self._random_fill'), 2)


class TestIssue1121Regressions(unittest.TestCase):
    def test_multi_question_each_gets_own_number(self):
        # 3 道题各 1 输入框 -> 1.x 2.x 3.x，不能全是 1.x
        solver = solver_with([q(options=['A', 'B'], number=1) for _ in range(3)])
        answer = solver._random_answers()
        nums = re.findall(r'(?:^|\s)(\d+)\.', ' ' + answer)
        self.assertEqual(nums, ['1', '2', '3'])

    def test_one_question_many_inputs(self):
        # 1 道题 4 个输入框（TEXT 题）-> 4 个编号
        solver = solver_with([q('TEXT', number=1, count=4)])
        answer = solver._random_answers()
        nums = re.findall(r'(?:^|\s)(\d+)\.', ' ' + answer)
        self.assertEqual(nums, ['1', '2', '3', '4'])

    def test_select_ungraded_scoped_to_current_unit(self):
        ui = (ROOT / 'unipus_helper' / 'native_ui.py').read_text(encoding='utf-8')
        self.assertIn('self._unit == "all" or t["unit"] == self._unit', ui)


class TestNoTranscribeInRandomMode(unittest.TestCase):
    """快速乱填模式不应下载/识别任何音视频。"""

    def test_audio_preprocess_skipped(self):
        i = SRC.index('def _preprocess_audio_if_needed')
        block = SRC[i:i + 700]
        self.assertIn('if FAST_MEDIA_SEEK:', block)
        self.assertIn('跳过音频下载与转写', block)

    def test_video_preprocess_forces_skip(self):
        i = SRC.index('def _preprocess_video_if_needed')
        block = SRC[i:i + 900]
        self.assertIn('if FAST_MEDIA_SEEK:', block)
        self.assertIn('跳过视频下载与转写', block)
        self.assertIn('skip_transcription = True', block)

    def test_transcribe_helpers_guarded(self):
        i = SRC.index('def _transcribe_video')
        self.assertIn('if FAST_MEDIA_SEEK or not video_url:', SRC[i:i + 160])
        j = SRC.index('def ensure_transcript')
        self.assertIn('if FAST_MEDIA_SEEK:', SRC[j:j + 160])

    def test_play_video_popup_no_transcribe(self):
        i = SRC.index('def _play_video_and_handle_popups')
        block = SRC[i:i + 1200]
        self.assertIn('not FAST_MEDIA_SEEK', block)

    def test_flag_reaches_main_module_globals(self):
        # GUI 把主模块 globals() 传给 controller；标志必须写进这个字典，
        # 否则作为 __main__ 运行的主程序看不到 import 副本上的修改。
        self.assertIn('NativeModernGUI(self.driver, solver, self, globals())', SRC)
        ctl = (ROOT / 'unipus_helper' / 'workbench_controller.py').read_text(encoding='utf-8')
        self.assertIn('self._globals = app_globals or {}', ctl)


class TestFastSeekNoFallbackWait(unittest.TestCase):
    def test_no_normal_playback_fallback_in_random_mode(self):
        self.assertIn('【快进】跳转失败，跳过等待（快速乱填模式）', SRC)
        self.assertNotIn('【快进】跳转失败，回退到正常播放', SRC)
        # 三处媒体分支 seek 失败也都 continue/return，不落回正常播放
        self.assertNotIn('FAST_MEDIA_SEEK and seek_media_to_end', SRC)


class TestUnmatchedContainerDiagnostics(unittest.TestCase):
    def test_generic_fallback_accepts_plain_text_inputs(self):
        i = SRC.index('def _scoop_inputs')
        block = SRC[i:i + 400]
        self.assertIn('input.textbox', block)
        self.assertIn('input[type="text"]', block)
        self.assertIn('[contenteditable="true"]', block)

    def test_unmatched_dumps_to_file_not_log(self):
        i = SRC.index('没有匹配的策略')
        block = SRC[i:i + 700]
        self.assertIn("get_attribute('outerHTML')", block)
        self.assertIn('unmatched_dom.html', block)
        # 不再把 HTML 打进运行日志刷屏
        self.assertNotIn("[失配DOM]", block)


class TestReadOnlyPage(unittest.TestCase):
    def test_read_only_selector_strict(self):
        self.assertIn("has-material:not(.has-reply)", SRC)
        self.assertIn("def _handle_read_only_page", SRC)

    def test_called_when_zero_answered(self):
        i = SRC.index('print(f"    总共回答 {total_answered} 题")')
        block = SRC[i:i + 180]
        self.assertIn('if total_answered == 0:', block)
        self.assertIn('self._handle_read_only_page()', block)

    def test_still_waits_in_random_mode(self):
        i = SRC.index('def _handle_read_only_page')
        block = SRC[i:i + 1500]
        self.assertIn('window.scrollTo', block)
        self.assertIn('self.stop_requested.wait(seconds)', block)


class TestSortingWithExplanation(unittest.TestCase):
    """AI 在排序答案后附大段核对说明时，解析器应只取答案行。"""
    def test_explicit_answer_line_wins(self):
        i = SRC.index('def _parse_sorting_order')
        block = SRC[i:i + 1100]
        self.assertIn('explicit = re.search', block)
        self.assertIn('排序题', block)

    def test_sorting_prompt_requires_brief_answer(self):
        self.assertIn('排序题: 按题号返回排序后的字母', SRC)
        self.assertIn('不要输出推理过程', SRC)


class TestSortingSpeed(unittest.TestCase):
    def test_system_prompt_forbids_explanation(self):
        i = SRC.index('SYSTEM_PROMPT = ')
        block = SRC[i:i + 700]
        self.assertIn('不要输出推理过程、核对说明、解释或总结', block)
        self.assertIn('1.C D E B A', block)

    def test_sorting_prefetch_keeps_screenshot(self):
        # 人物排序题选项是图片，必须带截图
        i = SRC.index('def _start_answer_prefetch')
        block = SRC[i:i + 700]
        self.assertIn('shot = self._question_screenshot(questions)', block)
        self.assertNotIn('shot = None', block)
        self.assertIn('选项是图片', block)

    def test_sorting_prompt_describes_image_options(self):
        i = SRC.index('def _build_sorting')
        block = SRC[i:i + 2600]
        self.assertIn('（人物照片，见截图）', block)
        self.assertIn('has_image_opt', block)
        self.assertIn('必须先看截图辨认每张脸', block)

    def test_match_direction_is_not_treated_as_ordering(self):
        # match the people to the statements：U校园复用排序组件，但答案不是出场顺序
        i = SRC.index('def _build_sorting')
        block = SRC[i:i + 2600]
        self.assertIn(r"\bmatch\b", block)
        self.assertIn('【匹配题·人物 ↔ 陈述】', block)
        self.assertIn('本题不是按出场顺序排序', block)
        self.assertIn('只返回按陈述顺序排列的字母', block)


class TestSortingOptionTextFallback(unittest.TestCase):
    def test_empty_span_does_not_blank_option(self):
        i = SRC.index('class SortingStrategy')
        block = SRC[i:i + 4200]
        self.assertIn('arguments[0].innerText', block)
        self.assertIn('if inner:', block)
        self.assertIn('if not text:', block)
        self.assertIn('text = full_text', block)
