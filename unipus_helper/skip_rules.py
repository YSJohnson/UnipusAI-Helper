"""刷题时直接跳过的任务/题目规则。

目前只有一条：**Talk with AI**（平台的 AI 口语对话练习）。它需要实时跟 AI 对答、
边聊边评分，脚本既接不上对话也提交不了，识别到名字就直接跳过、保留未完成状态。
"""

from __future__ import annotations

import re
from typing import Any

# talk with AI / Talk To A.I. / talk-with-ai 之类的写法都算
TALK_WITH_AI_PATTERN = re.compile(
    r'talk[\s\-_]*(?:with|to)[\s\-_]*a\.?[\s\-_]*i\.?(?!\w)', re.I
)
TALK_WITH_AI_LABEL = 'Talk with AI'
SKIP_REASON_TALK_WITH_AI = 'talk_with_ai'

# 标题都很短；超长的文本多半是正文里恰好出现了这几个词，不能据此跳过整页
MAX_TITLE_LENGTH = 120


def is_talk_with_ai_title(value: Any) -> bool:
    """判断一个任务名/题目名/标题是不是 Talk with AI。"""
    text = ' '.join(str(value or '').split())
    if not text or len(text) > MAX_TITLE_LENGTH:
        return False
    return bool(TALK_WITH_AI_PATTERN.search(text))


def is_talk_with_ai_task(task: Any) -> bool:
    """任务字典（扫描结果）是否属于 Talk with AI。"""
    data = task if isinstance(task, dict) else {}
    return any(is_talk_with_ai_title(data.get(key))
               for key in ('l1_title', 'l2_title', 'display'))