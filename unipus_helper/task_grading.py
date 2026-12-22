
import re
from collections import Counter, defaultdict

from .skip_rules import is_talk_with_ai_title


READ_GRADING_JS = """
    const resource = arguments[0], units = arguments[1];
    const done = arguments[arguments.length - 1];
    if (location.origin !== 'https://ucloud.unipus.cn' || !/^\\d+$/.test(resource)) {
        done({units: [], failed: units.length});
        return;
    }
    const read = key => {
        try { return JSON.parse(localStorage.getItem(key) || '{}') || {}; }
        catch (_) { return {}; }
    };
    const legacy = read('__token'), portal = read('PORTAL_STATE_PERSISTENT');
    const jwt = legacy.jwt || portal.Authorization || (portal.tokenInfo || {}).jwt;
    const headers = jwt ? {Authorization: jwt} : {};
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    const get = async path => {
        const response = await fetch(path, {
            headers, credentials: 'same-origin', signal: controller.signal
        });
        if (!response.ok) throw new Error('records unavailable');
        const body = await response.json();
        if (body.code !== 1 || body.success === false || !body.value)
            throw new Error('records unavailable');
        return body.value;
    };
    (async () => {
        try {
            const {userInfo: user} = await get('/api/account/user/info');
            if (!user || !user.appUserId || !user.ssoId) throw new Error('no user');
            const results = await Promise.all(units.map(async unit => {
                try {
                    const query = new URLSearchParams({
                        id: resource, nodeId: unit,
                        appUserId: user.appUserId, ssoId: user.ssoId
                    });
                    const value = await get(
                        '/api/tla/learningDetail/studyRecord/unitTaskSituation?' + query);
                    if (!Array.isArray(value.list)) throw new Error('no tree');
                    return {unit_id: unit, tree: value.list};
                } catch (_) { return null; }
            }));
            done({units: results.filter(Boolean), failed: results.filter(x => !x).length});
        } catch (_) {
            done({units: [], failed: units.length});
        } finally { clearTimeout(timer); }
    })();
"""


def _clean(text):
    return re.sub(r'\s+', ' ', str(text or '')).strip().casefold()


def _path(section):
    return tuple(_clean(part) for part in section.split('/') if _clean(part))


def _is_leaf_node(node):
    if not isinstance(node, dict) or node.get('role') in ('unit', 'section', 'node'):
        return False
    children = node.get('children')
    return not (isinstance(children, list) and children)


def _aggregate_leaf_children(children):
    if not children or not all(_is_leaf_node(child) for child in children):
        return None
    flags = [child.get('scoreTaskFlag') for child in children]
    if any(flag is True for flag in flags):
        scored = True
    elif all(flag is False for flag in flags):
        scored = False
    else:
        scored = None

    weighted_sum = 0.0
    weight_total = 0.0
    simple_scores = []
    scored_scores = []
    for child in children:
        raw_score = child.get('score')
        if type(raw_score) in (int, float) and 0 <= raw_score <= 100:
            val = float(raw_score)
            simple_scores.append(val)
            if child.get('scoreTaskFlag') is True:
                scored_scores.append(val)
                weight = child.get('taskQuesTotalScore')
                if type(weight) in (int, float) and weight > 0:
                    weighted_sum += val * float(weight)
                    weight_total += float(weight)
    if weight_total > 0:
        score = round(weighted_sum / weight_total, 1)
    elif scored_scores:
        score = round(sum(scored_scores) / len(scored_scores), 1)
    elif simple_scores:
        score = round(sum(simple_scores) / len(simple_scores), 1)
    else:
        score = None

    progresses = [child.get('finishProgress') for child in children]
    numeric = [float(p) for p in progresses if type(p) in (int, float)]
    if len(numeric) == len(children) and all(p >= 100 for p in numeric):
        progress = 100
    elif any(p > 0 for p in numeric):
        avg = sum(p for p in numeric) / len(children)
        progress = max(1, min(99, int(round(avg))))
    elif any(p == 0 for p in numeric):
        progress = 0
    else:
        progress = None

    return {'scored': scored, 'score': score, 'progress': progress}


def build_unit_names(units):
    names = {}
    for unit in units:
        unit_id = unit.get('unit_id')
        if not unit_id:
            continue
        for root in unit.get('tree', []):
            if isinstance(root, dict) and root.get('nodeId') == unit_id and root.get('role') == 'unit':
                label = str(root.get('name') or root.get('caption') or '').strip()
                if label:
                    names[unit_id] = re.sub(r'\s+', ' ', label)
                break
    return names


def build_record_index(units):
    candidates = defaultdict(list)
    container_candidates = defaultdict(list)

    def visit(node, unit_id, parents):
        if not isinstance(node, dict):
            return
        name = ' '.join(str(node.get(k) or '').strip() for k in ('caption', 'name')).strip()
        children = node.get('children')
        if isinstance(children, list) and children:
            if node.get('role') == 'node' and name:
                record = _aggregate_leaf_children(children)
                if record is not None:
                    key = (unit_id, tuple(_clean(p) for p in parents), _clean(name))
                    container_candidates[key].append(record)
            for child in children:
                visit(child, unit_id, parents + ([name] if name else []))
        elif node.get('role') not in ('unit', 'section', 'node') and name:
            flag = node.get('scoreTaskFlag')
            score = node.get('score')
            progress = node.get('finishProgress')
            key = (unit_id, tuple(_clean(p) for p in parents), _clean(name))
            candidates[key].append({
                'scored': flag if type(flag) is bool else None,
                'score': round(float(score), 1)
                if type(score) in (int, float) and 0 <= score <= 100 else None,
                'progress': int(progress) if type(progress) in (int, float) else None,
            })

    for unit in units:
        unit_id = unit.get('unit_id')
        if not unit_id:
            continue
        for root in unit.get('tree', []):
            if isinstance(root, dict) and root.get('nodeId') == unit_id and root.get('role') == 'unit':
                for child in root.get('children', []):
                    visit(child, unit_id, [])
    merged = {key: records[0] if len(records) == 1 else None
              for key, records in candidates.items()}
    for key, records in container_candidates.items():
        if key not in merged:
            merged[key] = records[0] if len(records) == 1 else None
    return merged


def build_grading_index(units):
    return {key: record['scored']
            for key, record in build_record_index(units).items()
            if record is not None}


def score_text(score):
    return f"{score:g}" if isinstance(score, (int, float)) else ""


def task_scoring(index, unit_id, section, name):
    return index.get((unit_id, _path(section), _clean(name)))


def _task_keys(tasks):
    keys = [task_key(t.get('_unit_id'), t.get('section') or '', t.get('l1_title'))
            for t in tasks]
    return keys, Counter(keys)


def task_key(unit_id, section, name):
    """目录行/容器节点的统一键：(单元, 分节路径, 行名)。"""
    return (unit_id, _path(section or ''), _clean(name))


def _leaf_record(node):
    progress = node.get('finishProgress')
    return {
        'nodeId': str(node.get('nodeId') or ''),
        'tabType': str(node.get('tabType') or ''),
        'name': str(node.get('name') or node.get('caption') or '').strip(),
        'finishProgress': int(progress) if type(progress) in (int, float) else None,
    }


def build_leaf_index(units):
    """目录行键 → 该行容器节点下全部叶子（递归，含嵌套容器）。

    与 `build_record_index` 的容器键完全一致；同一路径同名容器出现多次时
    置为 None，交给调用方沿用旧判定，避免把任务挂到错误的行上。
    """
    found = defaultdict(list)

    def collect_leaves(node):
        children = node.get('children')
        if not isinstance(children, list) or not children:
            return [_leaf_record(node)] if _is_leaf_node(node) else []
        leaves = []
        for child in children:
            leaves.extend(collect_leaves(child))
        return leaves

    def visit(node, unit_id, parents):
        if not isinstance(node, dict):
            return
        name = ' '.join(str(node.get(k) or '').strip() for k in ('caption', 'name')).strip()
        children = node.get('children')
        if isinstance(children, list) and children:
            if node.get('role') == 'node' and name:
                key = (unit_id, tuple(_clean(p) for p in parents), _clean(name))
                found[key].append(collect_leaves(node))
            for child in children:
                visit(child, unit_id, parents + ([name] if name else []))

    for unit in units:
        unit_id = unit.get('unit_id')
        if not unit_id:
            continue
        for root in unit.get('tree', []):
            if isinstance(root, dict) and root.get('nodeId') == unit_id and root.get('role') == 'unit':
                for child in root.get('children', []):
                    visit(child, unit_id, [])
    return {key: values[0] if len(values) == 1 else None
            for key, values in found.items()}


TAB_TYPE_TEXT = {
    'text': '文本',
    'task': '任务',
    'video': '视频',
    'discussion': '讨论',
    'ut': '单元测试',
}

# 助手不处理的叶子：讨论区需要人工参与，task 中的附件/上传类需要手动上传。
# 只按明确的附件/上传语义识别，避免“听音频后选择”这类普通听力客观题被误判。
# 这组叶子只用于“可自动化”口径的诊断与展示，不改变平台行状态的最终判定。
NON_AUTOMATABLE_TAB_TYPES = frozenset({'discussion'})
MANUAL_UPLOAD_TASK_PATTERN = re.compile(r'上传|附件|拍照')


def leaf_type_text(tab_type):
    value = str(tab_type or '')
    return TAB_TYPE_TEXT.get(value, value or '未知')


def leaf_is_automatable(leaf):
    """助手是否能实际推进该叶子。discussion 与需手动上传的 task 返回 False。"""
    tab_type = str(leaf.get('tabType') or '')
    if tab_type in NON_AUTOMATABLE_TAB_TYPES:
        return False
    if tab_type == 'task' and MANUAL_UPLOAD_TASK_PATTERN.search(str(leaf.get('name') or '')):
        return False
    return True


def leaf_exclusion_reason(leaf):
    tab_type = str(leaf.get('tabType') or '')
    if tab_type == 'discussion':
        return '讨论区需人工参与'
    if tab_type == 'task' and MANUAL_UPLOAD_TASK_PATTERN.search(str(leaf.get('name') or '')):
        return '需手动上传附件'
    return ''


def _leaf_progress(leaf, fresh_progress=None):
    node_id = str(leaf.get('nodeId') or '')
    if fresh_progress is not None:
        return fresh_progress.get(node_id)
    return leaf.get('finishProgress')


def _leaf_complete(progress):
    return type(progress) in (int, float) and progress >= 100


def summarize_leaf_completion(leaves, fresh_progress=None):
    """按叶子判定完成：finishProgress 为数值且 >=100 才算完成。

    平台总进度以全部叶子为分母（325/508=63.98%≈63.9%），空进度不计完成；
    实测 138 个目录行状态与该规则 138/138 一致，因此空进度按“未完成”处理。
    fresh_progress 为 {nodeId: finishProgress} 的新读数；未提供时用扫描快照。
    """
    leaves = leaves or []
    completed = 0
    pending = []
    for leaf in leaves:
        progress = _leaf_progress(leaf, fresh_progress)
        if _leaf_complete(progress):
            completed += 1
        else:
            pending.append({
                'nodeId': str(leaf.get('nodeId') or ''),
                'tabType': str(leaf.get('tabType') or ''),
                'name': str(leaf.get('name') or ''),
            })
    return {
        'total': len(leaves),
        'completed': completed,
        'pending': pending,
        'complete': bool(leaves) and not pending,
    }


def summarize_automatable_completion(leaves, fresh_progress=None):
    """只统计助手可推进的叶子，并单列被排除的不可自动化叶子。

    这是放宽口径的诊断结果。基于 138 行快照实测：
    - 全叶子必须 100：138/138 与平台行状态一致；
    - 排除 discussion 20 个 + 多媒体上传 7 个（共 27 个叶子、涉及 27 行）：
      121/138，17 行会在平台仍为“进行中”时被误判完成；
    - 只算 task/video/ut：120/138（13 行误判完成、5 行漏判）。
    因此该口径只用于展示/日志，不用于最终确认。
    """
    leaves = leaves or []
    required = [leaf for leaf in leaves if leaf_is_automatable(leaf)]
    excluded = []
    for leaf in leaves:
        if leaf_is_automatable(leaf):
            continue
        progress = _leaf_progress(leaf, fresh_progress)
        excluded.append({
            'nodeId': str(leaf.get('nodeId') or ''),
            'tabType': str(leaf.get('tabType') or ''),
            'name': str(leaf.get('name') or ''),
            'finishProgress': int(progress) if type(progress) in (int, float) else None,
            'excludedReason': leaf_exclusion_reason(leaf),
        })
    summary = summarize_leaf_completion(required, fresh_progress)
    summary['excluded'] = excluded
    summary['excludedCount'] = len(excluded)
    return summary


def leaf_detail_rows(leaves, fresh_progress=None):
    """生成界面/日志用的逐叶子明细。"""
    rows = []
    for leaf in leaves or []:
        progress = _leaf_progress(leaf, fresh_progress)
        complete = _leaf_complete(progress)
        automatable = leaf_is_automatable(leaf)
        reason = leaf_exclusion_reason(leaf)
        if automatable:
            if complete:
                state_text = '已完成'
            elif progress is None:
                state_text = '未完成：平台未返回进度'
            else:
                state_text = f'未完成：{int(progress)}%'
        else:
            state_text = f'未计入：{reason}' + ('（已完成）' if complete else '')
        rows.append({
            'nodeId': str(leaf.get('nodeId') or ''),
            'tabType': str(leaf.get('tabType') or ''),
            'typeText': leaf_type_text(leaf.get('tabType')),
            'name': str(leaf.get('name') or leaf.get('nodeId') or ''),
            'finishProgress': int(progress) if type(progress) in (int, float) else None,
            'progressText': str(int(progress)) if type(progress) in (int, float) else '—',
            'counted': automatable,
            'countedText': '计入' if automatable else '未计入',
            'excludedReason': reason,
            'complete': complete,
            'reason': '' if complete else state_text,
            'stateText': state_text,
        })
    return rows


STATUS_TEXT = {'done': '已完成', 'doing': '进行中', 'todo': '未开始', 'unknown': '未知'}


def row_status_text(status):
    return STATUS_TEXT.get(status, '未知')


def leaf_excluded_text(excluded, limit=3):
    parts = [f"{item.get('tabType') or '?'}:{item.get('nodeId') or '?'}"
             for item in excluded or []]
    text = '、'.join(parts[:limit])
    if len(parts) > limit:
        text += f' …(+{len(parts) - limit})'
    return text


def leaf_pending_text(pending, limit=5):
    parts = [f"{item.get('tabType') or '?'}:{item.get('nodeId') or '?'}"
             for item in pending or []]
    text = '、'.join(parts[:limit])
    if len(parts) > limit:
        text += f' …(+{len(parts) - limit})'
    return text


def attach_task_leaves(tasks, index):
    """把目录行对应的叶子清单挂到任务上，供处理结束后核对平台完成度。"""
    keys, counts = _task_keys(tasks)
    for task, key in zip(tasks, keys):
        leaves = index.get(key) if key[0] and counts[key] == 1 else None
        task['_leaf_nodes'] = [dict(leaf) for leaf in leaves] if leaves is not None else None


def assign_task_scoring(tasks, index):
    keys, counts = _task_keys(tasks)
    for task, key in zip(tasks, keys):
        task['is_scored'] = index.get(key) if key[0] and counts[key] == 1 else None


def assign_task_records(tasks, index):
    keys, counts = _task_keys(tasks)
    for task, key in zip(tasks, keys):
        record = index.get(key) if key[0] and counts[key] == 1 else None
        task['is_scored'] = record['scored'] if record else None
        task['score'] = record['score'] if record else None
        task['progress'] = record['progress'] if record else None
        if task.get('status') == 'unknown' and isinstance(task['progress'], int):
            status_text = (task.get('status_text') or '').strip()
            is_placeholder = not status_text or bool(
                re.fullmatch(r'已锁定|加载中\.{0,3}|loading\.{0,3}|locked', status_text, re.I)
            )
            if task['progress'] >= 100:
                task['status'] = 'done'
                if is_placeholder:
                    task['status_text'] = '已完成'
            elif task['progress'] > 0:
                task['status'] = 'doing'
                if is_placeholder:
                    task['status_text'] = '进行中'


def grading_text(scored):
    return '计分' if scored is True else '不计分' if scored is False else '计分未知'


def selectable_task(task, exclude_ungraded=False):
    # Talk with AI 是 AI 口语对话练习，脚本做不了：不参与勾选、不让进入刷题队列。
    if is_talk_with_ai_title(task.get('l1_title')) or is_talk_with_ai_title(task.get('display')):
        return False
    return not (exclude_ungraded and task.get('is_scored') is False)


def find_unlinked_study_records(units, tasks, unit_names=None):
    """找出学习记录里未完成且计分/必修、但网页目录无对应入口的任务，按单元与顶层模块聚合。"""
    if not units or not tasks:
        return []
    scanned_units = {t.get('_unit_id') for t in tasks if t.get('_unit_id')}
    if not scanned_units:
        return []
    linked_keys = {
        task_key(t.get('_unit_id'), t.get('section') or '', t.get('l1_title'))
        for t in tasks if t.get('_unit_id')
    }
    unit_labels = {}
    for t in tasks:
        uid = t.get('_unit_id')
        label = str(t.get('unit_label') or '').strip()
        if uid and label and uid not in unit_labels:
            unit_labels[uid] = label
    api_names = unit_names or {}

    grouped = defaultdict(list)
    group_order = []

    def visit(node, unit_id, parents, top_module):
        if not isinstance(node, dict):
            return
        name = ' '.join(str(node.get(k) or '').strip() for k in ('caption', 'name')).strip()
        key = (unit_id, tuple(_clean(p) for p in parents), _clean(name))
        if name and key in linked_keys:
            return
        module_name = top_module or name
        children = node.get('children')
        if isinstance(children, list) and children:
            next_parents = parents + ([name] if name else [])
            for child in children:
                visit(child, unit_id, next_parents, module_name)
            return
        if not (_is_leaf_node(node) and name):
            return
        is_important = (
            node.get('scoreTaskFlag') is True
            or node.get('required') is True
            or node.get('isRequired') is True
        )
        progress = node.get('finishProgress')
        is_done = type(progress) in (int, float) and progress >= 100
        if not is_important or is_done:
            return
        group_key = (unit_id, module_name or name)
        if group_key not in grouped:
            group_order.append(group_key)
        grouped[group_key].append(name)

    for unit in units:
        unit_id = unit.get('unit_id')
        if not unit_id or unit_id not in scanned_units:
            continue
        for root in unit.get('tree', []):
            if isinstance(root, dict) and root.get('nodeId') == unit_id and root.get('role') == 'unit':
                for child in root.get('children', []):
                    visit(child, unit_id, [], '')
                break

    results = []
    for unit_id, module_name in group_order:
        items = grouped[(unit_id, module_name)]
        results.append({
            'unit_id': unit_id,
            'unit_name': unit_labels.get(unit_id) or api_names.get(unit_id) or str(unit_id),
            'module': module_name,
            'count': len(items),
            'items': items,
        })
    return results


def format_unlinked_study_record_warnings(groups, sample_limit=2):
    warnings = []
    for group in groups or []:
        items = group.get('items') or []
        sample = '、'.join(items[:sample_limit])
        if len(items) > sample_limit:
            sample += ' 等'
        sample_part = f'（{sample}）' if sample else ''
        warnings.append(
            f"[警告] {group['unit_name']} 学习记录中有 {group['count']} 项「{group['module']}」"
            f"必修/计分任务未完成{sample_part}，「教程目录」中无对应入口，"
            f"请前往对应模块（如手机端 App）单独完成"
        )
    return warnings
