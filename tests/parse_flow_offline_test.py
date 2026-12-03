"""离线全链路回归：解析器主流程（_parse_all_once / _parse_single / 解析缓存 / 批量JS）。

零依赖：stub 掉 selenium / openai 后导入真实主文件，用假 DOM 假驱动把
「发现容器 → 逐策略解析 → 缓存复用」整条链路在本地跑通。
背景：2026-11-30 两次线上事故（统计代码在 try 块内抛枚举异常吞掉解析结果、
_parse_single 重构后丢返回值恒为 None）都能被本文件拦住（变异验证过）。

隔离性：在缺 selenium 的环境里，stub 只在加载本模块时临时存在，
模块加载完成后立即从 sys.modules 摘除，避免影响其他需要真实 selenium
语义的测试模块（那些模块在缺依赖时照旧报 import error）。
"""
import importlib.util
import re
import sys
import types
import unittest
from pathlib import Path

REPO = Path(__file__).parents[1]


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
        'UnipusAI_Helper_offline', REPO / 'UnipusAI_Helper.py')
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
    # 剩余含未支持的语法（如 [class*=...] 残片）一律判不匹配，避免误放行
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

    # ---- 基础 ----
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

    # ---- 查找 ----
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

    def __init__(self, sig='100:6:12345'):
        self.sig = sig

    def find_element(self, by, selector):
        raise NoSuchElementException(f'no such element: {selector}')

    def find_elements(self, by, selector):
        return []

    @property
    def current_url(self):
        return 'https://ucampus.example/page'

    def execute_script(self, js, *args):
        js = str(js)
        if 'var h = 5381' in js:                       # _PAGE_SIG_JS
            return self.sig
        if '[class*="revise"]' in js:                  # 改错题检测
            return 0
        if 'if (!el.getClientRects()' in js:           # _is_element_visible
            return True
        if 'previousSibling' in js:                    # FillInStrategy._blank_meta_batch
            return self._fill_meta(args[0])
        if 'data-scoop-index' in js and 'const walk' in js:   # _container_segments
            el = args[0]
            return el.attrs.get('segments', [])
        if 'scoop-select-wrapper' in js and 'visibility: hidden' in js:
            return self._dropdown_batch(args[0])       # DropdownSelectStrategy 批量
        if '【空' in js:                                # _page_material
            return ''
        if 'getComputedStyle' in js:
            return 'block'
        return None

    def _fill_meta(self, inputs):
        out = []
        for inp in inputs:
            out.append({
                'idx': inp.attrs.get('data-scoop-index'),
                'leading': inp.attrs.get('leading', ''),
                'hint': inp.attrs.get('hint', ''),
                'trailing': inp.attrs.get('trailing', ''),
            })
        return out

    def _dropdown_batch(self, container):
        wrappers = container.find_elements('css selector', '.scoop-select-wrapper')
        return [{'context': w.attrs.get('ctx', ''),
                 'options': w.attrs.get('opts', []),
                 'element': w} for w in wrappers]


def _make_choice_container(number=1, stem='What is the largest planet?'):
    def opt(letter, word):
        return FakeEl('div', 'option', children=[
            FakeEl('span', 'caption', text=f'{letter}.'),
            FakeEl('div', 'content', text=word),
        ])

    return FakeEl('div', 'question-common-abs-choice', children=[
        FakeEl('div', 'ques-title', text=f'{number}. {stem}'),
        FakeEl('div', 'option-wrap', children=[opt('A', 'Jupiter'), opt('B', 'Mars')]),
    ])


def _new_parser(driver):
    parser = U.QuestionParser(driver)
    # 容器发现 / 页面判型等重环境交互替换为桩，保留 _parse_all_once 主逻辑
    parser._is_discussion_board_page = lambda: False
    parser._extract_directions_from_page = lambda: 'Choose the best answer.'
    parser._is_really_visible = lambda c: True
    parser._has_answer_widgets = lambda c: False
    return parser


class ParseSingleReturnTest(unittest.TestCase):
    """事故回归：_parse_single 解析成功后必须返回 Question，而不是 None。"""

    def test_parse_single_returns_question(self):
        parser = U.QuestionParser(FakeDriver())
        q = parser._parse_single(_make_choice_container(), 1, 'Choose the best answer.')
        self.assertIsNotNone(q, '_parse_single 丢了返回值（历史事故：恒 return None）')
        self.assertEqual(q.q_type, U.QuestionType.SINGLE_CHOICE)
        self.assertTrue(q.is_interactive())

    def test_stats_never_break_parsing(self):
        """事故回归：计时统计异常不允许吞掉解析结果（枚举无 __name__）。"""
        parser = U.QuestionParser(FakeDriver())
        q = parser._parse_single(_make_choice_container(), 2, 'Choose the best answer.')
        self.assertIsNotNone(q)
        self.assertIsInstance(parser.last_parse_report, list)
        steps = parser.last_parse_report[-1]['steps']
        self.assertTrue(any(s.get('ok') for s in steps))


class ParseAllAndCacheTest(unittest.TestCase):
    """主流程 + 页面签名缓存。"""

    def setUp(self):
        self.driver = FakeDriver()
        self.parser = _new_parser(self.driver)
        self.calls = {'n': 0}
        self.containers = [_make_choice_container(1), _make_choice_container(2, 'Second stem?')]

        def _find_containers():
            self.calls['n'] += 1
            return list(self.containers)

        self.parser._find_containers = _find_containers

    def test_parse_all_returns_questions(self):
        questions, directions = self.parser.parse_all()
        self.assertEqual(len(questions), 2)
        self.assertEqual(questions[0].q_type, U.QuestionType.SINGLE_CHOICE)
        self.assertFalse(self.parser.incomplete)
        self.assertIn('Choose', directions)

    def test_cache_hit_skips_container_discovery(self):
        self.parser.parse_all()
        self.assertEqual(self.calls['n'], 1)
        again, _ = self.parser.parse_all()
        self.assertEqual(self.calls['n'], 1, '同签名页面应命中缓存，不再重新发现容器')
        self.assertIs(again[0], self.parser._cache_questions[0])

    def test_cache_miss_when_signature_changes(self):
        self.parser.parse_all()
        self.driver.sig = '200:6:99999'
        self.parser.parse_all()
        self.assertEqual(self.calls['n'], 2, '签名变化必须重新解析')

    def test_incomplete_parse_not_cached(self):
        self.parser._has_answer_widgets = lambda c: True
        # 让容器解析为 None：清空选项后没有策略能吃下它
        empty = FakeEl('div', 'question-common-abs-choice')
        self.containers = [empty]
        questions, _ = self.parser.parse_all()
        self.assertEqual(questions, [])
        self.assertTrue(self.parser.incomplete)
        self.assertIsNone(self.parser._cache_sig, 'incomplete 结果不允许进缓存')


class DropdownBatchTest(unittest.TestCase):
    """DropdownSelectStrategy 批量快路径。"""

    def setUp(self):
        self.driver = FakeDriver()
        self.wraps = [
            FakeEl('div', 'scoop-select-wrapper', attrs={
                'ctx': 'The sun rises in the east.', 'opts': ['rises', 'sets']}),
            FakeEl('div', 'scoop-select-wrapper', attrs={
                'ctx': 'The moon rises at night.', 'opts': ['rises', 'sets']}),
        ]
        self.container = FakeEl('div', 'layout-container', children=self.wraps)

    def test_batch_blanks_built(self):
        q = U.DropdownSelectStrategy().parse(self.container, self.driver, 1, 'Fill in the blanks.')
        self.assertEqual(q.q_type, U.QuestionType.DROPDOWN_SELECT)
        self.assertEqual(len(q.banked_blanks), 2)
        b0 = q.banked_blanks[0]
        self.assertIs(b0['element'], self.wraps[0])
        self.assertEqual(b0['options'], ['rises', 'sets'])
        self.assertIn('sun', b0['context'])
        self.assertEqual(q.banked_options, ['rises', 'sets'])


class FillInBatchTest(unittest.TestCase):
    """FillInStrategy 批量取上下文快路径。"""

    def setUp(self):
        self.driver = FakeDriver()
        self.inputs = [
            FakeEl('input', '', attrs={'data-scoop-index': 0, 'leading': 'The sun ',
                                       'hint': '', 'trailing': 'bright.'}),
            FakeEl('input', '', attrs={'data-scoop-index': 1, 'leading': 'She sings ',
                                       'hint': 'wel', 'trailing': ''}),
        ]
        scoops = [
            FakeEl('span', 'fe-scoop', attrs={'data-scoop-index': 0}, children=[self.inputs[0]]),
            FakeEl('span', 'fe-scoop', attrs={'data-scoop-index': 1}, children=[self.inputs[1]]),
        ]
        segments = [{'text': 'The sun ', 'idx': 0}, {'text': 'She sings ', 'idx': 1}]
        self.container = FakeEl('div', 'layout-container', children=scoops,
                                attrs={'segments': segments})

    def test_batch_meta_context(self):
        q = U.FillInStrategy().parse(self.container, self.driver, 1,
                                     'Fill in the blanks with the words given.')
        self.assertEqual(q.q_type, U.QuestionType.FILL_IN)
        self.assertEqual(len(q.banked_blanks), 2)
        self.assertEqual(q.banked_blanks[0]['context'], 'The sun')
        self.assertEqual(q.banked_blanks[1]['context'], 'She sings')
        self.assertEqual(q.banked_blanks[0]['right_context'], 'bright.')
        self.assertEqual(q.banked_blanks[1]['hint'],
                         'wel' if U.looks_like_given_prefix('wel') else '')

    def test_segment_context_preferred(self):
        """有 segments 时优先用分片文本（含空位后文），与旧行为一致。"""
        self.container.attrs['segments'] = [
            {'text': 'In the morning the sun', 'idx': 0},
            {'text': 'Every night she sings', 'idx': 1},
        ]
        q = U.FillInStrategy().parse(self.container, self.driver, 1,
                                     'Fill in the blanks with the words given.')
        self.assertEqual(q.banked_blanks[0]['context'], 'In the morning the sun')


class ReviseMistakeTest(unittest.TestCase):
    """改错题（revise-mistake）：解析、策略优先级、答案解析全链路。"""

    def _container(self):
        mk1 = FakeEl('span', cls='mistake-marker', attrs={'data-id': 'a'},
                     text="At first, it isn't difficult.")
        mk2 = FakeEl('span', cls='mistake-marker', attrs={'data-id': 'b'},
                     text="I noticed the mask.")
        reply = FakeEl('div', cls='revise-mistake-reply-content', children=[mk1, mk2])
        return FakeEl('div', cls='question-revise-mistake question-abs-question',
                      children=[reply]), mk1, mk2

    def test_strategy_parses_statements(self):
        container, _, _ = self._container()
        s = U.ReviseMistakeStrategy()
        self.assertTrue(s.can_parse(container, FakeDriver()))
        q = s.parse(container, FakeDriver(), 7,
                    'Read the statements. Then watch the video clip again and correct the mistakes.')
        self.assertIsNotNone(q)
        self.assertEqual(q.q_type, U.QuestionType.REVISE_MISTAKE)
        self.assertEqual(len(q.record_items), 2)
        self.assertEqual(q.blank_count, 2)
        self.assertTrue(q.is_interactive())

    def test_revise_strategy_beats_video_strategy(self):
        """改错容器里嵌着视频，必须由 ReviseMistakeStrategy 抢在 VideoStrategy 之前解析。"""
        names = [type(s).__name__ for s in U.QuestionParser(FakeDriver()).strategies]
        self.assertLess(names.index('ReviseMistakeStrategy'), names.index('VideoStrategy'))

    def test_dispatch_includes_revise_mistake(self):
        ex = U.AnswerExecutor(FakeDriver())
        container, _, _ = self._container()
        q = U.ReviseMistakeStrategy().parse(container, FakeDriver(), 1, '')
        # 空答案 → 解析不出编号列表 → 走到 _fill_revise_mistake 且不炸
        self.assertFalse(ex.execute(q, ''))

    def test_answer_parsing_formats(self):
        parse = U.AnswerExecutor._parse_numbered_corrections
        self.assertEqual(parse("1. At first, it was difficult.\n2. I noticed the mask.", 2),
                         {1: 'At first, it was difficult.', 2: 'I noticed the mask.'})
        self.assertEqual(parse("1. It was difficult. 2. He noticed the mask.", 2),
                         {1: 'It was difficult.', 2: 'He noticed the mask.'})
        self.assertEqual(parse("At first, it was difficult.", 1),
                         {1: 'At first, it was difficult.'})
        self.assertEqual(parse('', 2), {})


if __name__ == '__main__':
    unittest.main()
