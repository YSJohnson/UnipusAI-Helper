# -*- coding: utf-8 -*-
"""解析提速（批量 JS 往返）与排序/配对提示词修复的离线单测。

覆盖：
- FillInStrategy._blank_meta_batch：批量元数据提取（空列表 / 驱动异常降级）
- FillInStrategy.parse：批元数据驱动的空位上下文构建
- DropdownSelectStrategy.parse：批量快路径 / 候选词为空回退慢路径 / 元素数不匹配回退
- AnswerExecutor._parse_sorting_order：明确答案行优先解析
- PromptBuilder._build_sorting：配对题（match people/statements）与排序题提示词区分

隔离加载：有真依赖（selenium/openai）则直接导入，否则装 stub 沙箱并加载后摘除。
"""

import importlib.util
import re
import sys
import types
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent


def _install_stubs():
    def _cls(name):
        return type(name, (Exception,), {})

    exc = types.ModuleType('selenium.common.exceptions')
    for n in ['InvalidSessionIdException', 'NoSuchDriverException', 'NoSuchElementException',
              'NoSuchWindowException', 'TimeoutException', 'StaleElementReferenceException',
              'SessionNotCreatedException', 'WebDriverException',
              'ElementClickInterceptedException', 'ElementNotInteractableException',
              'UnexpectedAlertPresentException', 'NoAlertPresentException',
              'JavascriptException', 'MoveTargetOutOfBoundsException']:
        setattr(exc, n, _cls(n))

    ac = types.ModuleType('selenium.webdriver.common.action_chains')

    class ActionChains:
        def __init__(self, *a, **k):
            pass

        def move_to_element(self, *a):
            return self

        def click(self, *a):
            return self

        def double_click(self, *a):
            return self

        def send_keys(self, *a):
            return self

        def pause(self, *a):
            return self

        def perform(self, *a):
            return self

    ac.ActionChains = ActionChains

    by = types.ModuleType('selenium.webdriver.common.by')

    class By:
        CSS_SELECTOR = 'css selector'
        XPATH = 'xpath'
        TAG_NAME = 'tag name'
        ID = 'id'

    by.By = By

    keys = types.ModuleType('selenium.webdriver.common.keys')

    class Keys:
        ESCAPE = 'esc'
        ENTER = 'enter'
        TAB = 'tab'

    keys.Keys = Keys

    ec = types.ModuleType('selenium.webdriver.support.expected_conditions')

    def _located(locator):
        return lambda d: d.find_element(*locator)

    ec.presence_of_element_located = _located
    ec.element_to_be_clickable = _located
    ec.visibility_of_element_located = _located

    ui = types.ModuleType('selenium.webdriver.support.ui')

    class WebDriverWait:
        def __init__(self, ctx, timeout=None):
            self.ctx = ctx

        def until(self, method):
            return method(self.ctx)

    ui.WebDriverWait = WebDriverWait

    support = types.ModuleType('selenium.webdriver.support')
    support.expected_conditions = ec
    support.ui = ui

    wdc = types.ModuleType('selenium.webdriver.common')
    wdc.action_chains = ac
    wdc.by = by
    wdc.keys = keys

    wd = types.ModuleType('selenium.webdriver')
    wd.common = wdc
    wd.support = support

    common = types.ModuleType('selenium.common')
    common.exceptions = exc

    sel = types.ModuleType('selenium')
    sel.common = common
    sel.webdriver = wd

    openai = types.ModuleType('openai')

    class OpenAI:
        def __init__(self, **kw):
            pass

    openai.OpenAI = OpenAI

    for name, mod in [
        ('selenium', sel), ('selenium.common', common), ('selenium.common.exceptions', exc),
        ('selenium.webdriver', wd), ('selenium.webdriver.common', wdc),
        ('selenium.webdriver.common.action_chains', ac),
        ('selenium.webdriver.common.by', by), ('selenium.webdriver.common.keys', keys),
        ('selenium.webdriver.support', support),
        ('selenium.webdriver.support.expected_conditions', ec),
        ('selenium.webdriver.support.ui', ui),
        ('openai', openai),
    ]:
        sys.modules.setdefault(name, mod)


sys.path.insert(0, str(REPO))
try:
    import UnipusAI_Helper as U  # noqa: E402  真环境（有 selenium）直接共享导入
    from selenium.common.exceptions import NoSuchElementException  # noqa: E402
except ImportError:
    # 缺依赖的环境：临时 stub 加载为独立模块名，加载完成后摘除 stub
    _install_stubs()
    spec = importlib.util.spec_from_file_location(
        'UnipusAI_Helper_offline_batching', REPO / 'UnipusAI_Helper.py')
    U = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = U
    spec.loader.exec_module(U)
    NoSuchElementException = U.NoSuchElementException
    for _name in [n for n in list(sys.modules)
                  if n == 'openai' or n == 'selenium' or n.startswith('selenium.')]:
        del sys.modules[_name]


# ---------------------------------------------------------------- 假 DOM ----

_ATTR_RE = re.compile(r'\[([A-Za-z-]+)(?:="([^"]*)")?\]')
_TOKEN_RE = re.compile(r'^([A-Za-z][A-Za-z0-9_-]*)?((?:\.[A-Za-z0-9_-]+)*)')


def _match_token(el, token):
    """支持 tag / .class / [attr] / [attr="v"] / :not(其余) 的最小匹配器。"""
    token = token.strip()
    if not token or token == '>':
        return True

    not_m = re.search(r':not\(([^)]+)\)', token)
    if not_m and _match_token(el, not_m.group(1)):
        return False
    token = re.sub(r':not\([^)]+\)', '', token)

    attrs = _ATTR_RE.findall(token)
    for name, val in attrs:
        got = el.get_attribute(name)
        if got is None or (val and got != val):
            return False
    token = _ATTR_RE.sub('', token)

    token = token.strip()
    if not token:
        return True
    if not (token[0].isalpha() or token[0] in '.*'):
        return False
    m = _TOKEN_RE.match(token)
    if not m:
        return False
    tag, classes = m.group(1), m.group(2)
    if tag and el.tag_name != tag:
        return False
    for cls in [c for c in classes.split('.') if c]:
        if cls not in el.classes:
            return False
    return True


def _match_part(el, part):
    tokens = [t for t in part.strip().split() if t and t != '>']
    if not tokens:
        return False
    if not _match_token(el, tokens[-1]):
        return False
    rest = tokens[:-1]
    if not rest:
        return True
    for anc in el.iter_ancestors():
        if _match_part(anc, ' '.join(rest)):
            return True
    return False


class FakeEl:
    """最小 WebElement：tag/class/text/attrs/children + CSS 查找。"""

    def __init__(self, tag='div', cls='', text='', attrs=None, children=None,
                 displayed=True, parent=None):
        self.tag_name = tag
        self.classes = set(cls.split())
        self.attrs = dict(attrs or {})
        self._text = text
        self._children = list(children or [])
        self.displayed = displayed
        self.parent_el = parent
        for c in self._children:
            c.parent_el = self

    def get_attribute(self, name):
        if name == 'class':
            return ' '.join(sorted(self.classes))
        return self.attrs.get(name)

    @property
    def text(self):
        parts = []
        if self._text:
            parts.append(self._text)
        for c in self._children:
            parts.append(c.text)
        return ' '.join(p for p in parts if p).strip()

    def is_displayed(self):
        return self.displayed

    def iter_ancestors(self):
        p = self.parent_el
        while p is not None:
            yield p
            p = p.parent_el

    def _iter_descendants(self):
        for c in self._children:
            yield c
            yield from c._iter_descendants()

    def find_elements(self, by, selector):
        if by == 'css selector':
            return [e for e in self._iter_descendants()
                    if any(_match_part(e, p) for p in selector.split(','))]
        if by == 'tag name':
            return [e for e in self._iter_descendants() if e.tag_name == selector]
        return []

    def find_element(self, by, selector):
        found = self.find_elements(by, selector)
        if found:
            return found[0]
        raise NoSuchElementException(f'no such element: {selector}')


class FakeDriver:
    """最小 WebDriver：execute_script 按脚本特征分发到预置数据。"""

    def __init__(self, dropdown_batch=None):
        self.dropdown_batch = dropdown_batch

    def find_element(self, by, selector):
        raise NoSuchElementException(f'no such element: {selector}')

    def find_elements(self, by, selector):
        return []

    @property
    def current_url(self):
        return 'https://ucampus.example/page'

    def execute_script(self, js, *args):
        js = str(js)
        if 'if (!el.getClientRects()' in js:            # _is_element_visible
            return True
        if 'previousSibling' in js:                     # FillInStrategy._blank_meta_batch
            return self._fill_meta(args[0])
        if 'data-scoop-index' in js and 'const walk' in js:   # _container_segments
            el = args[0]
            return el.attrs.get('segments', [])
        if 'scoop-select-wrapper' in js and 'visibility: hidden' in js:
            return self.dropdown_batch                  # DropdownSelectStrategy 批量
        if '【空' in js:                                 # _page_material
            return ''
        return None

    @staticmethod
    def _fill_meta(inputs):
        out = []
        for inp in inputs:
            out.append({
                'idx': inp.attrs.get('data-scoop-index'),
                'leading': inp.attrs.get('leading', ''),
                'hint': inp.attrs.get('hint', ''),
                'trailing': inp.attrs.get('trailing', ''),
            })
        return out


# ---------------------------------------------------------------- 用例 ----

class BlankMetaBatchTest(unittest.TestCase):
    """FillInStrategy._blank_meta_batch：一次往返替代逐空多次往返。"""

    def test_returns_aligned_metas(self):
        inputs = [FakeEl('input', attrs={'data-scoop-index': '0', 'leading': 'In the morning',
                                         'hint': 'm', 'trailing': 'the sun rises'})
                  for _ in range(3)]
        metas = U.FillInStrategy._blank_meta_batch(FakeDriver(), inputs)
        self.assertEqual(len(metas), 3)
        self.assertEqual(metas[1]['leading'], 'In the morning')
        self.assertEqual(metas[2]['hint'], 'm')

    def test_empty_inputs_short_circuit(self):
        self.assertEqual(U.FillInStrategy._blank_meta_batch(FakeDriver(), []), [])

    def test_driver_error_degrades_to_empty(self):
        class BoomDriver:
            def execute_script(self, *a):
                raise RuntimeError('boom')

        self.assertEqual(U.FillInStrategy._blank_meta_batch(BoomDriver(), [FakeEl('input')]), [])


class FillInParseBatchedTest(unittest.TestCase):
    """FillInStrategy.parse：批元数据驱动的空位上下文。"""

    def _container(self, n=2):
        inputs = [FakeEl('input', cls='fe-scoop-input',
                         attrs={'data-scoop-index': str(i), 'leading': f'ctx-{i}',
                                'hint': '', 'trailing': ''})
                  for i in range(n)]
        scoops = [FakeEl('div', 'fe-scoop', children=[inp], attrs={'data-scoop-index': str(i)})
                  for i, inp in enumerate(inputs)]
        return FakeEl('div', 'question-inputbox', children=scoops), inputs

    def test_blanks_from_batch_meta(self):
        container, inputs = self._container(3)
        q = U.FillInStrategy().parse(container, FakeDriver(), 1, '')
        self.assertIsNotNone(q)
        self.assertEqual(q.q_type, U.QuestionType.FILL_IN)
        self.assertEqual(len(q.banked_blanks), 3)
        for i, blank in enumerate(q.banked_blanks):
            self.assertEqual(blank['context'], f'ctx-{i}')


class DropdownBatchFallbackTest(unittest.TestCase):
    """DropdownSelectStrategy.parse：快路径与慢路径回退。"""

    def _container(self, n=2):
        wrappers = [FakeEl('div', 'scoop-select-wrapper',
                           attrs={'ctx': f'sentence {i}', 'opts': ['Alice', 'Bob', 'Cindy']})
                    for i in range(n)]
        return FakeEl('div', 'question-inputbox', children=wrappers), wrappers

    def test_fast_path_used_when_options_present(self):
        container, wrappers = self._container(2)
        driver = FakeDriver(dropdown_batch=[
            {'context': w.attrs['ctx'], 'options': w.attrs['opts'], 'element': w}
            for w in wrappers])
        slow_calls = []
        orig = U.DropdownSelectStrategy._parse_dropdown_blanks_slow

        def _spy(_driver, _selects, blanks):
            slow_calls.append(1)

        U.DropdownSelectStrategy._parse_dropdown_blanks_slow = staticmethod(_spy)
        try:
            q = U.DropdownSelectStrategy().parse(container, driver, 1, '')
        finally:
            U.DropdownSelectStrategy._parse_dropdown_blanks_slow = orig
        self.assertEqual(slow_calls, [])
        self.assertEqual(len(q.banked_blanks), 2)
        self.assertEqual(q.banked_blanks[0]['context'], 'sentence 0')
        self.assertEqual(q.banked_options, ['Alice', 'Bob', 'Cindy'])

    def test_fallback_when_options_empty(self):
        """批量 JS 拿到空候选词时必须回退慢路径（避免 AI 无候选词盲答）。"""
        container, wrappers = self._container(2)
        driver = FakeDriver(dropdown_batch=[
            {'context': w.attrs['ctx'], 'options': [], 'element': w}
            for w in wrappers])
        slow_calls = []
        orig = U.DropdownSelectStrategy._parse_dropdown_blanks_slow

        def _fake_slow(_driver, selects, blanks):
            slow_calls.append(len(selects))
            for i, el in enumerate(selects):
                blanks.append({'index': i, 'context': f'slow {i}', 'element': el,
                               'options': ['Alice', 'Bob']})

        U.DropdownSelectStrategy._parse_dropdown_blanks_slow = staticmethod(_fake_slow)
        try:
            q = U.DropdownSelectStrategy().parse(container, driver, 1, '')
        finally:
            U.DropdownSelectStrategy._parse_dropdown_blanks_slow = orig
        self.assertEqual(slow_calls, [2])
        self.assertEqual(q.banked_blanks[0]['context'], 'slow 0')
        self.assertEqual(q.banked_options, ['Alice', 'Bob'])

    def test_fallback_when_batch_mismatch(self):
        container, _ = self._container(2)
        driver = FakeDriver(dropdown_batch=[
            {'context': 'only one', 'options': ['A'], 'element': FakeEl('div')}])
        slow_calls = []
        orig = U.DropdownSelectStrategy._parse_dropdown_blanks_slow

        def _spy(_driver, _selects, _blanks):
            slow_calls.append(1)

        U.DropdownSelectStrategy._parse_dropdown_blanks_slow = staticmethod(_spy)
        try:
            U.DropdownSelectStrategy().parse(container, driver, 1, '')
        finally:
            U.DropdownSelectStrategy._parse_dropdown_blanks_slow = orig
        self.assertEqual(len(slow_calls), 1)


class SortingOrderParseTest(unittest.TestCase):
    """AnswerExecutor._parse_sorting_order：明确答案行优先。"""

    def test_explicit_answer_line_wins(self):
        answer = ('排序题: 1.C D E B A\n'
                  '核对说明：根据材料，C 出现在第二段开头……E 随后……')
        order = U.AnswerExecutor._parse_sorting_order(None, answer, ['A', 'B', 'C', 'D', 'E'])
        self.assertEqual(order, ['C', 'D', 'E', 'B', 'A'])

    def test_full_text_fallback(self):
        order = U.AnswerExecutor._parse_sorting_order(None, 'B E A D C F', ['A', 'B', 'C', 'D', 'E', 'F'])
        self.assertEqual(order, ['B', 'E', 'A', 'D', 'C', 'F'])

    def test_invalid_length_rejected(self):
        order = U.AnswerExecutor._parse_sorting_order(None, '1.C D E', ['A', 'B', 'C', 'D', 'E'])
        self.assertEqual(order, [])


class SortingPromptMatchTest(unittest.TestCase):
    """PromptBuilder._build_sorting：配对题与排序题提示词区分。"""

    def _question(self, directions):
        return U.Question(
            number=3, text='Choose the correct order', q_type=U.QuestionType.SORTING,
            element=None,
            options=[U.Option(letter='A', text='Alice', element=None),
                     U.Option(letter='B', text='Bob', element=None)],
            directions=directions)

    def test_match_directions_use_pairing_prompt(self):
        pb = U.PromptBuilder(ai_client=None)
        lines = pb._build_sorting(self._question('Match the people to the statements below.'))
        text = '\n'.join(lines)
        self.assertIn('匹配题', text)
        self.assertNotIn('按原句首次出现的先后排序。', text)

    def test_plain_sorting_directions(self):
        pb = U.PromptBuilder(ai_client=None)
        lines = pb._build_sorting(self._question('Put the events in the order they happened.'))
        text = '\n'.join(lines)
        self.assertIn('排序题', text)
        self.assertIn('按原句首次出现的先后排序。', text)

    def test_stem_text_alone_does_not_trigger_match(self):
        """题干正文出现 match 一词不应误触发配对提示（仅按 directions 判定）。"""
        pb = U.PromptBuilder(ai_client=None)
        q = self._question('Listen and sort the items.')
        q.text = 'Match each photo with the correct description.'
        text = '\n'.join(pb._build_sorting(q))
        self.assertIn('排序题', text)


if __name__ == '__main__':
    unittest.main()
