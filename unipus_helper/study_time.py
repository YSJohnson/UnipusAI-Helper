# -*- coding: utf-8 -*-
"""必修学习时长刷取。

U校园的「必修学习时长」不按页面停留累计，而是按课件媒体的真实播放累计：
课件页播放音视频时，播放器把播放秒数写进课程进度，成绩项
UNIPUS_REQUIRED_DURATION 再按 `累计秒数 / 满分秒数` 折算百分制
（满分默认 20 小时，优先从 plan/item-detail 的 maxValue 动态读，
读不到才回落到 DEFAULT_FULL_SECONDS）。

实测结论（2026-12-09，新视野视听说教程2）：
- 课件页只在**前台活动标签**时累计；切到别的标签就停住；
- 累计是分档写入的，几十秒到一两分钟才落一次，所以轮询间隔不能太短；
- 成绩读取接口 user-score 只在 ucloud 域下可用，课件页（ucontent 域）跨域读不到；
- 纯文本 / 讨论页没有 audio/video，播放它们不涨时长，必须挑带媒体的任务；
- 只反复播同一个视频，后台会看到某个 unit 时长畸高、其他 unit 近乎为零。

因此本模块：按单元轮换播放（每个带媒体的任务播一段就换下一个单元），
轮询时用独立 CDP 连接在后台读分。只驱动播放与读取，不伪造任何秒数。

移植自 3.9.20 的实测版本，按《刷学习时长-实现说明》的痛点改过：
- rotate_minutes 真正生效（到点换单元，不再只等视频 ended）；
- 媒体索引按年龄自动刷新（课程加课/换课后不用手删 json）；
- 满分秒数动态读取，删掉了写死的 72000；
- 每轮同时打印新增秒数与墙钟耗时，便于核对倍率是否等比例计时；
- 读分页掉登录会先尝试重登，重登失败才带着可操作提示停下。
"""
from __future__ import annotations

import hashlib
import json
import os
import random
import re
import time
import urllib.request
from typing import Any, Dict, List, Optional
from .paths import PROJECT_ROOT

try:
    import websocket as _websocket  # websocket-client，后台 CDP 读分用；缺了就回退切换标签
except ImportError:
    _websocket = None

SCORE_JS = """
const done = arguments[arguments.length - 1];
fetch('/api/lsa-sc/student/score/user-score', {
  method: 'POST', credentials: 'include',
  headers: {'Content-Type': 'application/json'},
  body: JSON.stringify({courseInstanceId: __INSTANCE__, classId: __CLASS__})
}).then(function (r) { return r.text().then(function (t) { return {t: t, url: r.url}; }); })
  .then(function (o) {
    var t = (o.t || '').trim();
    // 会话失效/无权限时接口返回 HTML 登录页，直接 r.json() 会抛 SyntaxError。
    // 这里显式识别并返回可读错误，避免把整个任务干崩。
    if (!t || t.charAt(0) === '<')
      return {error: '读分接口返回登录页/HTML（会话可能失效或读分页不在 ucloud 域）'};
    try { done(JSON.parse(t)); } catch (e) { done({error: '读分响应不是 JSON: ' + String(e)}); }
  })
  .catch(function (e) { done({error: String(e)}); });
"""

COURSE_LIST_JS = """
const done = arguments[arguments.length - 1];
fetch('https://ucloud.unipus.cn/api/cmgt/course/getHomeCourseListByStudent', {credentials: 'include'})
  .then(function (r) { return r.json(); })
  .then(function (j) { done(j); })
  .catch(function (e) { done({error: String(e)}); });
"""

PLAY_JS = """
const opts = arguments[0] || {};
const out = [];
const nodes = document.querySelectorAll('audio,video');
nodes.forEach(function (m) {
  try {
    m.muted = !!opts.muted;
    m.loop = !!opts.loop;
    const rate = Number(opts.rate) || 1;
    m.playbackRate = rate;
    m.defaultPlaybackRate = rate;
    if (m.paused) {
      const p = m.play();
      if (p && p.catch) { p.catch(function () {}); }
    }
    out.push({tag: m.tagName, rate: m.playbackRate, loop: m.loop,
              dur: Number.isFinite(m.duration) ? Math.round(m.duration) : null,
              paused: m.paused});
  } catch (err) { out.push({error: String(err)}); }
});
return {count: nodes.length, media: out};
"""

MEDIA_STATE_JS = """
const nodes = document.querySelectorAll('audio,video');
return Array.prototype.map.call(nodes, function (m) {
  return {tag: m.tagName, t: Math.round(m.currentTime || 0),
          d: Number.isFinite(m.duration) ? Math.round(m.duration) : 0,
          paused: !!m.paused, ended: !!m.ended, rate: m.playbackRate};
});
"""

MEDIA_COUNT_JS = "return document.querySelectorAll('audio,video').length;"
IDLE_KEEPALIVE_JS = r"""
return (function(){
  // 页面级自锁：只在课件页干活，避免对主站误点
  try { if (location.href.indexOf('ucontent.unipus.cn') < 0) return 0; }
  catch (e) { return 0; }
  var KWS=['很久没点击','点击以继续','长时间没点击','长时间未点击','长时间没有点击','长时间未操作','长时间没有操作','请点确定继续使用','由于你长时间未操作','你已经很久没点击','点击恢复播放','点击继续播放'];
  var SEL='button,a,[role=button],.ant-btn,.iKnow,[class*=btn],[class*=Btn],[class*=ok],.system-info-cloud-ok-button';
  function clk(el){
    try{var w=el.ownerDocument.defaultView;['mouseover','mousedown','mouseup','click'].forEach(function(t){el.dispatchEvent(new w.MouseEvent(t,{bubbles:true}));});}catch(e){}
    try{el.click();}catch(e){}
  }
  function scan(w){
    var n=0,d;try{d=w.document;}catch(e){return 0;}
    var boxes=[];try{boxes=Array.prototype.slice.call(d.querySelectorAll('[role=dialog],[aria-modal=true],.ant-modal-root,.ant-modal,.ant-modal-confirm,.know-box,[class*=modal],[class*=Modal],[class*=odal],[class*=ialog],[class*=Tip],[class*=tip],[class*=ask]'));}catch(e){}
    for(var j=0;j<boxes.length;j++){
      var bx=boxes[j],bv=false;try{bv=!!bx.getClientRects().length;}catch(e){}
      if(!bv)continue;
      var bt='';try{bt=bx.innerText||bx.textContent||'';}catch(e){}
      var hit=false;for(var m=0;m<KWS.length;m++){if(bt.indexOf(KWS[m])>=0){hit=true;break;}}
      if(!hit)continue;
      var bs=[];try{bs=Array.prototype.slice.call(bx.querySelectorAll(SEL));}catch(e){}
      var acted=false;
      for(var q=0;q<bs.length;q++){
        var bt2='';try{bt2=(bs[q].innerText||bs[q].textContent||'').trim();}catch(e){}
        if(!bt2||bt2.length>12)continue;
        if(/知道|确\s*定|继续|恢复|点击|ok|confirm/i.test(bt2)){clk(bs[q]);n++;acted=true;}
      }
      if(!acted){clk(bx);n++;}
    }
    return n;
  }
  var hits=scan(window);
  try{for(var i=0;i<window.frames.length;i++){try{hits+=scan(window.frames[i]);}catch(e){}}}catch(e){}
  try{document.dispatchEvent(new MouseEvent('mousemove',{bubbles:true,clientX:120,clientY:120}));}catch(e){}
  return hits;
})();
"""

# 列目录页任务：带单元路径，轮换播放要靠它区分 unit
LIST_TASKS_JS = """
const clean = t => (t || '').replace(/\\s+/g, ' ').trim();
const nodes = [...document.querySelectorAll('[class*="taskTypeName"], [class*="nodeTypeName"]')]
  .filter(function (el) { return el.getClientRects().length; });
return nodes.map(function (el, i) {
  const row = el.closest('[class*="taskItemInnerLayout"], [class*="nodeItemInnerLayout"]');
  const tip = row ? row.querySelector('[class*="PassStateTip"], [class*="passStateTip"]') : null;
  const path = [];
  let p = el;
  while ((p = p.parentElement)) {
    const head = p.querySelector(':scope > .ant-collapse-header');
    if (head) {
      const text = clean(head.innerText).replace(/必修|选修/g, '').trim();
      if (text) path.unshift(text);
    }
  }
  return {i: i, name: clean(el.innerText), status: tip ? clean(tip.innerText) : '',
          path: path.join(' / ')};
});
"""

CLICK_TASK_JS = """
const nodes = [...document.querySelectorAll('[class*="taskTypeName"], [class*="nodeTypeName"]')]
  .filter(function (el) { return el.getClientRects().length; });
const el = nodes[arguments[0]];
if (!el) return false;
el.click();
return true;
"""

# 成绩项里「必修学习时长」的 itemCode
DURATION_ITEM = 'UNIPUS_REQUIRED_DURATION'
# 满分兜底：plan/item-detail 通常给 maxValue=20（小时），读不到时按 20 小时算
DEFAULT_FULL_HOURS = 20.0
DEFAULT_FULL_SECONDS = int(DEFAULT_FULL_HOURS * 3600)
# 兼容旧调用名（3.9.20 里写死的常量）
FULL_SECONDS = DEFAULT_FULL_SECONDS

# 读满分小时数：item-detail 的 maxValue 单位是小时，超过这个值显然不是小时
_MAX_REASONABLE_HOURS = 1000.0

ITEM_DETAIL_JS = """
const done = arguments[arguments.length - 1];
const payload = JSON.stringify({courseInstanceId: __INSTANCE__, classId: __CLASS__,
                                itemCode: __ITEM__});
fetch('/api/lsa-sc/student/plan/item-detail', {
  method: 'POST', credentials: 'include',
  headers: {'Content-Type': 'application/json'},
  body: payload
}).then(function (r) { return r.text(); })
  .then(function (t) { done({body: t}); })
  .catch(function (e) { done({error: String(e)}); });
"""


def parse_hms(text: Any) -> Optional[int]:
    """把 "07:42:17" / "42:17" 解析成秒；解析不了返回 None。"""
    if not text:
        return None
    parts = str(text).strip().split(':')
    if not all(p.strip().isdigit() for p in parts):
        return None
    nums = [int(p) for p in parts]
    while len(nums) < 3:
        nums.insert(0, 0)
    return nums[0] * 3600 + nums[1] * 60 + nums[2]


def format_hms(seconds: Optional[int]) -> str:
    if seconds is None:
        return ''
    seconds = max(0, int(seconds))
    return f'{seconds // 3600:02d}:{seconds % 3600 // 60:02d}:{seconds % 60:02d}'


def duration_from_score(payload: Any) -> Dict[str, Any]:
    """从 user-score 响应里取出必修学习时长项。"""
    result = {'seconds': None, 'text': '', 'origin': None, 'weighted': None, 'percent': None}
    try:
        for item in (payload['value'] or {})['templateScoreList']:
            if item.get('itemCode') != DURATION_ITEM:
                continue
            text = item.get('finishProcess') or ''
            result.update(seconds=parse_hms(text), text=text,
                          origin=item.get('originScore'), weighted=item.get('score'),
                          percent=item.get('percent'))
            break
    except (KeyError, TypeError, AttributeError):
        pass
    return result


def progress_percent(seconds: Optional[int], full_seconds: int = FULL_SECONDS) -> Optional[float]:
    """按平台口径折算百分制：秒数 / 满分秒数 * 100，封顶 100。"""
    if seconds is None or full_seconds <= 0:
        return None
    return round(min(100.0, seconds / full_seconds * 100.0), 1)


def full_seconds_from_hours(hours: Any) -> Optional[int]:
    """把 maxValue（小时）换成秒；数值不像小时就返回 None。"""
    try:
        value = float(hours)
    except (TypeError, ValueError):
        return None
    if value <= 0 or value > _MAX_REASONABLE_HOURS:
        return None
    return int(round(value * 3600))


def full_seconds_from_payload(payload: Any) -> Optional[int]:
    """从 user-score 响应的必修时长项里读 maxValue（小时）。

    平台在不同接口里都可能带 maxValue；有就按它算满分，没有返回 None 由调用方回落。
    """
    try:
        items = (payload['value'] or {})['templateScoreList']
    except (KeyError, TypeError, AttributeError):
        return None
    for item in items or []:
        if not isinstance(item, dict) or item.get('itemCode') != DURATION_ITEM:
            continue
        return full_seconds_from_hours(item.get('maxValue'))
    return None


def full_seconds_from_item_detail(payload: Any) -> Optional[int]:
    """从 plan/item-detail 响应里找必修时长项的 maxValue。"""
    found: List[Any] = []

    def walk(node, depth=0):
        if depth > 6:
            return
        if isinstance(node, dict):
            if node.get('itemCode') == DURATION_ITEM and 'maxValue' in node:
                found.append(node.get('maxValue'))
            for value in node.values():
                walk(value, depth + 1)
        elif isinstance(node, list):
            for value in node:
                walk(value, depth + 1)

    walk(payload)
    for value in found:
        seconds = full_seconds_from_hours(value)
        if seconds:
            return seconds
    return None


def seconds_needed(current: Optional[int], target_percent: float,
                   full_seconds: int = FULL_SECONDS) -> Optional[int]:
    """达到目标百分制得分还差多少秒（已达标返回 0）。"""
    if current is None:
        return None
    goal = int(round(full_seconds * max(0.0, min(100.0, float(target_percent))) / 100.0))
    return max(0, goal - current)


def parse_course_list(payload: Any, resource_id: Optional[int] = None) -> Dict[str, Any]:
    """从 getHomeCourseListByStudent 里取某本教材的 courseInstanceId / classId / 名称。

    resource_id 为 None 时取第一本；否则匹配 courseResourceList[].id。
    """
    result = {'courseInstanceId': None, 'classId': None, 'courseName': '',
              'courseResourceId': None, 'resourceInstanceId': '',
              'totalPointNum': None, 'finishPointNum': None,
              'aitutorialId': None, 'cloudCurriculaId': None}
    try:
        courses = (payload['value'] or {}).get('courseList') or []
    except (KeyError, TypeError, AttributeError):
        return result
    for course in courses:
        resources = course.get('courseResourceList') or []
        if resource_id is None:
            picked = resources[0] if resources else None
        else:
            picked = next((item for item in resources
                           if str(item.get('id')) == str(resource_id)), None)
        if picked is None:
            continue
        result.update(
            courseInstanceId=course.get('id'),
            classId=course.get('classId'),
            aitutorialId=course.get('schCourseId'),
            cloudCurriculaId=course.get('id'),
            courseName=(picked.get('name') or course.get('name') or '').strip(),
            courseResourceId=picked.get('id'),
            resourceInstanceId=(picked.get('instanceId') or '').strip(),
            totalPointNum=picked.get('totalPointNum'),
            finishPointNum=picked.get('finishPointNum'),
        )
        break
    return result


def discover_course(driver, resource_id: Optional[int] = None, wait: float = 20.0) -> Dict[str, Any]:
    """调课程列表接口，把资源 ID 换成成绩口径需要的实例 ID / 班级 ID。"""
    payload = None
    last_error = ''
    # ucloud 首页是 SPA：刚导航过去时接口可能返回 HTML 登录/加载页，
    # 返回 JSON 后再解析；最多重试 4 次等页面与会话就绪。
    for attempt in range(4):
        try:
            driver.set_script_timeout(wait)
            payload = driver.execute_async_script(COURSE_LIST_JS)
        except Exception as exc:
            last_error = str(exc)[:120]
            payload = None
        if isinstance(payload, dict) and payload.get('error'):
            last_error = str(payload['error'])[:120]
            payload = None
        if isinstance(payload, str):
            stripped = payload.lstrip()
            if stripped.startswith('<!DOCTYPE') or stripped.startswith('<html'):
                last_error = '接口返回登录页 HTML（会话或页面未就绪）'
                payload = None
        if payload is not None:
            break
        if attempt < 3:
            time.sleep(2.0)
    if payload is None:
        return {'error': last_error or '课程列表接口没有返回 JSON'}
    info = parse_course_list(payload, resource_id)
    if not info.get('courseInstanceId'):
        return {'error': '课程列表里没有这本教材，请先打开该教材的课程目录页'}
    return info


def normalize_ids(course_instance_id: Any, class_id: Any):
    """平台里 courseInstanceId 是数字，classId 是字符串，这里统一成接口要的类型。"""
    instance = None
    if course_instance_id is not None:
        try:
            instance = int(str(course_instance_id).strip())
        except (TypeError, ValueError):
            instance = None
    klass = None
    if class_id is not None:
        text = str(class_id).strip()
        klass = text or None
    return instance, klass


def parse_resource_id(route: str) -> Optional[int]:
    """从课程目录地址 /app/cmgt/resource-detail/<id> 里取资源 ID。"""
    match = re.search(r'/app/cmgt/resource-detail/(\d+)', str(route or ''))
    return int(match.group(1)) if match else None


def fetch_full_seconds(driver, course_instance_id, class_id, wait: float = 12.0) -> Optional[int]:
    """问一次 plan/item-detail，取必修时长项的 maxValue（小时）换成秒。

    满分只影响百分制折算口径：接口不可用、字段缺失都返回 None，
    由调用方回落到 DEFAULT_FULL_SECONDS，绝不因为读不到就中断刷时长。
    """
    instance, klass = normalize_ids(course_instance_id, class_id)
    if instance is None or not klass:
        return None
    script = (ITEM_DETAIL_JS
              .replace('__INSTANCE__', json.dumps(instance))
              .replace('__CLASS__', json.dumps(klass))
              .replace('__ITEM__', json.dumps(DURATION_ITEM)))
    try:
        driver.set_script_timeout(wait)
        payload = driver.execute_async_script(script)
    except Exception:
        return None
    if not isinstance(payload, dict):
        return None
    body = payload.get('body')
    if not isinstance(body, str) or not body.strip():
        return None
    try:
        data = json.loads(body)
    except (TypeError, ValueError):
        return None
    return full_seconds_from_item_detail(data)


def resolve_full_seconds(driver, course_instance_id, class_id,
                         score_payload: Any = None) -> Dict[str, Any]:
    """按「读分响应 → item-detail 接口 → 20 小时兜底」的顺序定满分秒数。"""
    seconds = full_seconds_from_payload(score_payload)
    if seconds:
        return {'seconds': seconds, 'source': 'user-score'}
    seconds = fetch_full_seconds(driver, course_instance_id, class_id)
    if seconds:
        return {'seconds': seconds, 'source': 'item-detail'}
    return {'seconds': DEFAULT_FULL_SECONDS, 'source': 'default'}


LIST_UNIT_TABS_JS = """
const c = document.querySelector('[class*="unitTabScrollContainer"]');
if (!c) return [];
return [...c.children].map(function (el, i) {
  const node = el.querySelector('[class*="unitName"], [class*="richName"], [class*="name-item"]');
  const name = node ? (node.getAttribute('title') || node.innerText || '') : (el.innerText || '');
  return {i: i, id: el.id || '', name: String(name).replace(/\\s+/g, ' ').trim()};
}).filter(function (t) { return t.name && !/preview|intro|预备|预习/i.test(t.name); });
"""

CLICK_UNIT_TAB_JS = """
const c = document.querySelector('[class*="unitTabScrollContainer"]');
if (!c) return false;
const el = c.children[arguments[0]];
if (!el) return false;
el.click();
return true;
"""


def unit_of(task: Dict[str, Any]) -> str:
    """取任务所属 section（仅作展示用；真正的 Unit 归属看 unit tab）。"""
    path = str((task or {}).get('path') or '')
    head = path.split('/')[0].strip()
    return head or '未分组'


def list_unit_tabs(driver) -> List[Dict[str, Any]]:
    """列出目录页的 Unit tab（已过滤 Course preview）。"""
    try:
        return list(driver.execute_script(LIST_UNIT_TABS_JS) or [])
    except Exception:
        return []


def click_unit_tab(driver, index: int) -> bool:
    try:
        return bool(driver.execute_script(CLICK_UNIT_TAB_JS, int(index)))
    except Exception:
        return False


def list_tasks(driver) -> List[Dict[str, Any]]:
    """列出当前 Unit 下可见的任务（名称 + 状态 + 路径）。"""
    try:
        return list(driver.execute_script(LIST_TASKS_JS) or [])
    except Exception:
        return []


def click_task(driver, index: int) -> bool:
    try:
        return bool(driver.execute_script(CLICK_TASK_JS, int(index)))
    except Exception:
        return False


def wait_courseware(driver, timeout: float = 25.0) -> str:
    """等页面跳进课件页，返回地址；超时返回空串。"""
    deadline = time.time() + max(0.0, timeout)
    while time.time() < deadline:
        try:
            route = driver.current_url or ''
        except Exception:
            return ''
        if 'ucontent.unipus.cn' in route and 'courseware' in route:
            return route
        time.sleep(1.0)
    return ''


def media_count(driver) -> int:
    try:
        return int(driver.execute_script(MEDIA_COUNT_JS) or 0)
    except Exception:
        return 0


def open_task(driver, directory_url: str, task_index: int,
              unit_index: Optional[int] = None, per_try: float = 8.0,
              media_wait: float = 18.0) -> Dict[str, Any]:
    """打开目录里的任务：必要时先切到对应 Unit tab，再点任务。"""
    try:
        driver.get(directory_url)
    except Exception as exc:
        return {'ok': False, 'media': 0, 'error': str(exc)[:80]}
    time.sleep(max(0.0, per_try) * 0.4)
    if unit_index is not None:
        if not click_unit_tab(driver, unit_index):
            return {'ok': False, 'media': 0, 'note': 'unit tab click failed'}
        time.sleep(max(0.0, per_try) * 0.3)
    if not click_task(driver, task_index):
        return {'ok': False, 'media': 0, 'note': 'task click failed'}
    route = wait_courseware(driver, timeout=20.0)
    if not route:
        return {'ok': False, 'media': 0, 'note': 'no courseware'}
    count = 0
    deadline = time.time() + max(0.0, media_wait)
    while True:
        count = media_count(driver)
        if count or time.time() >= deadline:
            break
        time.sleep(1.0)
    return {'ok': bool(count), 'media': count, 'url': route}


def open_media_task(driver, directory_url: str, media_count_js: str = MEDIA_COUNT_JS,
                    tries: int = 12, per_try: float = 8.0, media_wait: float = 18.0,
                    stop=None) -> Dict[str, Any]:
    """在当前 Unit 里找第一个带媒体的任务（兼容旧调用）。"""
    tasks = list_tasks(driver)
    if not tasks:
        return {'ok': False, 'error': '课程目录页没有读到任务，请等列表加载完再试'}
    tried = []
    for task in tasks[:tries]:
        if stop is not None and stop.is_set():
            return {'ok': False, 'stopped': True, 'tried': tried}
        name = task.get('name') or ''
        result = open_task(driver, directory_url, task.get('i'),
                           per_try=per_try, media_wait=media_wait)
        tried.append({'name': name, 'media': result.get('media', 0),
                      'note': result.get('note') or result.get('error') or ''})
        if result.get('media'):
            return {'ok': True, 'name': name, 'url': result.get('url', ''),
                    'media': result.get('media', 0), 'tried': tried}
    return {'ok': False, 'error': '目录里的任务都没带可播放媒体', 'tried': tried}


def find_media_per_unit(driver, directory_url: str, on_found=None,
                        max_tabs: int = 10, max_per_unit: int = 8,
                        per_try: float = 8.0, media_wait: float = 18.0,
                        stop=None, initial_wait: float = 8.0) -> List[Dict[str, Any]]:
    """逐个 Unit tab 各找一个带媒体的任务，用于轮换播放。

    目录页一次只显示一个 Unit，必须先点 Unit tab 才能看到它的任务。
    只反复播同一个视频会让后台某个 unit 时长畸高、其他 unit 近乎为零。
    """
    try:
        driver.get(directory_url)
    except Exception:
        return []
    time.sleep(max(0.0, initial_wait))
    tabs = list_unit_tabs(driver)
    found: List[Dict[str, Any]] = []
    for tab in tabs[:max_tabs]:
        if stop is not None and stop.is_set():
            break
        unit_name = tab.get('name') or '未命名'
        unit_index = tab.get('i')
        try:
            driver.get(directory_url)
            time.sleep(max(0.0, per_try) * 0.4)
            if not click_unit_tab(driver, unit_index):
                continue
            time.sleep(max(0.0, per_try) * 0.4)
            tasks = list_tasks(driver)
        except Exception:
            continue
        for task in tasks[:max_per_unit]:
            if stop is not None and stop.is_set():
                break
            result = open_task(driver, directory_url, task.get('i'),
                               unit_index=unit_index, per_try=per_try,
                               media_wait=media_wait)
            if not result.get('media'):
                continue
            item = {'unit': unit_name, 'unit_index': unit_index,
                    'name': task.get('name') or '', 'task_index': task.get('i'),
                    'media': result.get('media', 0)}
            found.append(item)
            if on_found:
                try:
                    on_found(item)
                except Exception:
                    pass
            break
    return found


# ───────────────────────── 本地索引：按课程隔离 ─────────────────────────
# 同一门课的媒体任务固定，与哪个账户刷无关；只按课程隔离即可。
MEDIA_INDEX_PATH = PROJECT_ROOT / ".cache" / "study_media_index.json"
# 索引多少小时后自动重新拉一次课程结构：课程加课/换课时不用手删 json
MEDIA_INDEX_MAX_AGE_HOURS = 72.0
# 索引结构版本：改了任务字段/媒体判定后必须让旧缓存失效重建
MEDIA_INDEX_SCHEMA = 2


def course_key(resource_id: Any, instance_id: Any = '') -> str:
    """课程稳定标识：资源 ID 为主，实例 ID 兜底。"""
    return str(resource_id or '').strip() or str(instance_id or '').strip()


def _index_scope(course: str) -> str:
    """索引命名空间 = 课程标识。"""
    return hashlib.md5(str(course or 'unknown').strip().encode('utf-8', 'ignore')).hexdigest()[:16]


def load_media_index(course: str) -> Dict[str, Any]:
    """读某门课的媒体任务索引；没有或损坏返回空。"""
    try:
        with open(MEDIA_INDEX_PATH, 'r', encoding='utf-8') as f:
            data = json.load(f) or {}
    except (OSError, ValueError):
        return {}
    scope = _index_scope(course)
    entry = data.get(scope) or {}
    # 旧版索引没有 schema 字段，视为失效，等同无缓存（仍返回统一结构）
    if entry and entry.get('schema') != MEDIA_INDEX_SCHEMA:
        entry = {}
    tasks = entry.get('tasks') or []
    return {'tasks': tasks, 'by_unit': media_tasks_by_unit(tasks),
            'updated_at': entry.get('updated_at'), 'scope': scope}


def save_media_index(course: str, tasks: List[Dict[str, Any]]) -> bool:
    """把媒体任务索引写到本地；只按课程分命名空间，原子落盘。"""
    try:
        os.makedirs(os.path.dirname(MEDIA_INDEX_PATH), exist_ok=True)
        try:
            with open(MEDIA_INDEX_PATH, 'r', encoding='utf-8') as f:
                data = json.load(f) or {}
        except (OSError, ValueError):
            data = {}
        scope = _index_scope(course)
        data[scope] = {
            'course': str(course or ''),
            'schema': MEDIA_INDEX_SCHEMA,
            'tasks': tasks,
            'updated_at': time.strftime('%Y-%m-%d %H:%M:%S'),
        }
        tmp = str(MEDIA_INDEX_PATH) + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(data, f, ensure_ascii=False, indent=1)
        os.replace(tmp, MEDIA_INDEX_PATH)
        return True
    except (OSError, ValueError):
        return False


def list_index_scopes() -> List[Dict[str, Any]]:
    """列出索引里所有课程（供界面/排障查看）。"""
    try:
        with open(MEDIA_INDEX_PATH, 'r', encoding='utf-8') as f:
            data = json.load(f) or {}
    except (OSError, ValueError):
        return []
    return [{'scope': k, 'course': v.get('course', ''),
             'count': len(v.get('tasks') or []),
             'updated_at': v.get('updated_at', '')}
            for k, v in data.items() if isinstance(v, dict)]

# ───────────────────────── 智能发现：一次请求拿到全课程媒体任务 ─────────────────────────
# course tree 接口在 ucontent 域，必须在该域下 fetch（ucloud 域有 CORS）
COURSE_TREE_FETCH_JS = r"""
const done = arguments[arguments.length - 1];
const instanceId = arguments[0];
fetch('https://ucontent.unipus.cn/course/api/course/' + encodeURIComponent(instanceId) + '/default',
      {credentials: 'include'})
  .then(function (r) { return r.text(); })
  .then(function (t) { done({body: t}); })
  .catch(function (e) { done({error: String(e)}); });
"""

# base 类型里真正带音视频的。注意 scoop（basic-scoop-content / oral-sentence）
# 是口语练习任务，课件页不渲染音视频播放器，打开只会白等一轮，不计必修时长。
MEDIA_BASE_TOKENS = ('video', 'audio')
VIDEO_TAB_TYPES = ('video',)
# 课程树节点上标记必修/计分的字段（平台不同版本字段名不一，按优先级取第一个）
COMPULSORY_KEYS = ('required', 'isRequired', 'scoreTaskFlag', 'compulsory')


def _parse_compulsory(node: Dict[str, Any]) -> Optional[bool]:
    """从课程树节点读必修标记：True/False/None（None=字段缺失）。"""
    for key in COMPULSORY_KEYS:
        if key not in node:
            continue
        value = node.get(key)
        if value is None:
            continue
        if isinstance(value, bool):
            return value
        if isinstance(value, (int, float)):
            return bool(value)
        text = str(value).strip().lower()
        if text in ('true', '1', 'yes', 'y'):
            return True
        if text in ('false', '0', 'no', 'n'):
            return False
    return None


def _is_true_media(task: Dict[str, Any]) -> bool:
    """只认真正会渲染播放器的音视频任务（不信任缓存里可能过期的 media 字段）。"""
    tab_type = str(task.get('tab_type') or '').strip().lower()
    base = str(task.get('base') or '').strip().lower()
    return (tab_type in VIDEO_TAB_TYPES
            or any(tok in base for tok in MEDIA_BASE_TOKENS))


def parse_course_tree(payload: Any) -> List[Dict[str, Any]]:
    """解析 course tree，返回每个任务 {unit, name, tab_type, base, path, media, compulsory}。

    path 是课件页 hash 路由要用的 unit/node/group 完整路径。
    media=True 表示该任务带音视频（tab_type=video 或 base 含媒体 token）。
    compulsory=True/False 来自节点必修标记，None 表示课程树没给该字段。
    """
    out: List[Dict[str, Any]] = []
    try:
        text = payload.get('body') if isinstance(payload, dict) else None
        if not text:
            return out
        j = json.loads(text)
        data = j.get('course')
        if isinstance(data, str):
            data = json.loads(data)
        if not isinstance(data, dict):
            return out
    except (ValueError, TypeError, AttributeError, KeyError):
        return out

    def walk(node, unit, path):
        if not isinstance(node, dict):
            return
        role = node.get('role') or ''
        name = str(node.get('name') or node.get('caption') or '').strip()
        url = str(node.get('url') or node.get('id') or '').strip()
        cur_unit = (node.get('caption') or name) if role == 'unit' else unit
        tab_type = str(node.get('tab_type') or '').strip()
        base = str(node.get('base') or '').strip()
        if role == 'group':
            media = _is_true_media(node)
            out.append({'unit': cur_unit or '未分组', 'name': name,
                        'tab_type': tab_type, 'base': base,
                        'path': '/'.join(path + [url]) if url else '/'.join(path),
                        'url': url, 'media': bool(media),
                        'compulsory': _parse_compulsory(node)})
            return
        next_path = path if role == 'unit' else (path + [url] if url else path)
        for child in node.get('children') or []:
            walk(child, cur_unit, next_path)

    for unit in data.get('units') or []:
        walk(unit, '', [])
    return out


def media_tasks_by_unit(tasks: List[Dict[str, Any]],
                        required_only: bool = False) -> Dict[str, List[Dict[str, Any]]]:
    """按 unit 分组，只保留真正带音视频的任务。

    required_only=True 时再排除明确标为选修的任务；必修标记缺失的任务
    仍保留（课程树不一定给该字段，缺失就回退到「真音视频」判定）。
    """
    grouped: Dict[str, List[Dict[str, Any]]] = {}
    for task in tasks:
        if not _is_true_media(task):
            continue
        if required_only and task.get('compulsory') is False:
            continue
        unit = task.get('unit') or '未分组'
        grouped.setdefault(unit, []).append(task)
    return grouped


def task_key(task: Dict[str, Any]) -> str:
    """任务稳定标识：课件路径最可靠，没有就用 name 兜底。"""
    return str((task or {}).get('path') or (task or {}).get('name') or '').strip()


# ───────────────────────── 无媒体任务黑名单 ─────────────────────────
# course tree 里标了 media、实际课件页却不渲染音视频的任务确实存在（实测），
# 打开它会白等一整轮。记下来下次跳过；但页面偶发加载慢也会空 30 秒，
# 所以条目带时间戳，超过 NO_MEDIA_MAX_AGE_HOURS 自动失效重新试。
NO_MEDIA_PATH = PROJECT_ROOT / ".cache" / "study_no_media.json"
NO_MEDIA_MAX_AGE_HOURS = 48.0


def _read_no_media_data() -> Dict[str, Any]:
    try:
        with open(NO_MEDIA_PATH, 'r', encoding='utf-8') as f:
            data = json.load(f) or {}
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _write_no_media_data(data: Dict[str, Any]) -> bool:
    try:
        os.makedirs(os.path.dirname(NO_MEDIA_PATH), exist_ok=True)
        tmp = str(NO_MEDIA_PATH) + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(data, f, ensure_ascii=False, indent=1)
        os.replace(tmp, NO_MEDIA_PATH)
        return True
    except (OSError, ValueError):
        return False


def _prune_no_media(data: Dict[str, Any],
                    max_age_hours: Optional[float]) -> Dict[str, Any]:
    """丢掉过期黑名单条目，返回干净副本。"""
    out: Dict[str, Any] = {}
    now = time.time()
    for scope, entry in (data or {}).items():
        items = entry.get('tasks') if isinstance(entry, dict) else None
        if not isinstance(items, dict):
            continue
        alive = {}
        for key, stamp in items.items():
            try:
                age = (now - float(stamp)) / 3600.0
            except (TypeError, ValueError):
                continue
            if max_age_hours and max_age_hours > 0 and age > max_age_hours:
                continue
            alive[key] = stamp
        if alive:
            out[scope] = {'tasks': alive}
    return out


def load_no_media(course: str,
                  max_age_hours: Optional[float] = NO_MEDIA_MAX_AGE_HOURS) -> List[str]:
    """读某门课「标了媒体但实际没有」的任务 path 列表（过期条目顺手清掉）。"""
    raw = _read_no_media_data()
    pruned = _prune_no_media(raw, max_age_hours)
    if pruned != raw:
        _write_no_media_data(pruned)
    return list(((pruned.get(_index_scope(course)) or {}).get('tasks') or {}).keys())


def mark_no_media(course: str, task: Dict[str, Any]) -> bool:
    """把一个「打开后没渲染出媒体」的任务记进黑名单，下次轮换跳过。"""
    key = task_key(task)
    if not key:
        return False
    data = _prune_no_media(_read_no_media_data(), NO_MEDIA_MAX_AGE_HOURS)
    scope = _index_scope(course)
    entry = data.setdefault(scope, {'tasks': {}})
    entry.setdefault('tasks', {})[key] = time.time()
    return _write_no_media_data(data)


def clear_no_media(course: str, task: Dict[str, Any]) -> bool:
    """任务这次正常渲染出媒体了：从黑名单摘掉（目录可能修好了）。"""
    key = task_key(task)
    if not key:
        return False
    data = _read_no_media_data()
    scope = _index_scope(course)
    entry = data.get(scope) or {}
    items = entry.get('tasks') if isinstance(entry, dict) else None
    if not isinstance(items, dict) or key not in items:
        return False
    items.pop(key, None)
    if not items:
        data.pop(scope, None)
    return _write_no_media_data(data)


def build_rotation(by_unit: Dict[str, List[Dict[str, Any]]],
                   units: Optional[List[str]] = None,
                   exclude: Optional[List[str]] = None,
                   rng=None) -> List[Dict[str, Any]]:
    """把各 unit 的带媒体任务拼成随机播放池。

    旧实现按「unit 顺序 × 第 N 个」机械拼池，重启后永远从 Unit 1 第一条开始，
    时长全压在开头几个任务上。这里改为：
    1) 丢掉「标了媒体但实际没媒体」的黑名单任务；
    2) 每个 unit 内部先打乱（同一 unit 别总播第一条）；
    3) 整体再打乱一次（unit 顺序随机，跨 unit 仍均匀铺开）。
    """
    picker = rng or random
    skip = {str(x).strip() for x in (exclude or []) if str(x or '').strip()}
    order = list(units) if units is not None else list(by_unit.keys())
    pool: List[Dict[str, Any]] = []
    for unit in order:
        tasks = [t for t in (by_unit.get(unit) or [])
                 if task_key(t) not in skip]
        if len(tasks) > 1:
            picker.shuffle(tasks)
        for task in tasks:
            pool.append({'unit': unit, 'task': task})
    if len(pool) > 1:
        picker.shuffle(pool)
    return pool


def courseware_url(instance_id: Any, resource_id: Any, task: Dict[str, Any],
                   cid: Any = '', aitutorial_id: Any = None,
                   cloud_curricula_id: Any = None, rv: Any = None) -> str:
    """用 course tree 的 path 拼出可直接打开的课件页地址（同源，无需点窗口）。

    cid 是当前登录账号的 classId（不同账户不同），必须按当前账户传，不能写死。
    实测（2026-12-09）：只带 appid/courseResourceId 的简化 URL 虽然能渲染视频，
    但播放器心跳不启动，平台不记时长；必须带点击任务时的完整参数
    （theme/aitutorialId/cloudCurriculaId/schoolId/source）才会正常上报。
    """
    path = str((task or {}).get('path') or '').strip()
    if not path:
        return ''
    instance = str(instance_id or '').strip()
    resource = str(resource_id or '').strip()
    class_id = str(cid or '').strip()
    # 完整查询串——平台据此初始化播放器的计时上报
    params = []
    if class_id:
        params.append(f'cid={class_id}')
    if aitutorial_id:
        params.append(f'theme=3264FA')
        params.append(f'aitutorialId={aitutorial_id}')
    if cloud_curricula_id:
        params.append(f'cloudCurriculaId={cloud_curricula_id}')
    params.append('schoolId=10069')
    params.append('source=cloud')
    params.append(f'courseResourceId={resource}')
    # 关键：轮换必须让 URL 的 query 部分每次都不同，否则只有 hash 变化时
    # CDP Page.navigate / 浏览器会当成页内跳转，课件 SPA 不响应，视频不换、
    # 一直循环播第一个（实测 unit1 被刷 14 小时、其他 unit 仅 1 小时）。
    # 加一个纯占位参数强制整页重载；平台忽略未知参数。
    if rv is not None:
        params.append(f'_rv={rv}')
    query = '&'.join(params)
    return ('https://ucontent.unipus.cn/_explorationpc_default/pc.html'
            f'?{query}'
            f'#/{instance}/courseware/{path}')

def index_age_hours(entry: Dict[str, Any]) -> Optional[float]:
    """索引条目的年龄（小时）；时间戳缺失或解析不了返回 None。"""
    stamp = str((entry or {}).get('updated_at') or '').strip()
    if not stamp:
        return None
    for fmt in ('%Y-%m-%d %H:%M:%S', '%Y-%m-%d %H:%M'):
        try:
            then = time.mktime(time.strptime(stamp, fmt))
        except (ValueError, OverflowError):
            continue
        return max(0.0, (time.time() - then) / 3600.0)
    return None


def discover_media_tasks(driver, instance_id: Any, resource_id: Any,
                         wait: float = 30.0, refresh: bool = False,
                         max_age_hours: Optional[float] = MEDIA_INDEX_MAX_AGE_HOURS) -> Dict[str, Any]:
    """发现全课程带媒体的任务，按 unit 分组。

    先读本地索引（按课程隔离），命中就直接返回；索引超过 max_age_hours 时
    自动联网刷新一次（课程加课/换课/改单元后不用再手删 json）。
    course tree 接口必须同源读取（driver.get 到 API URL 读 body），ucloud 域 CORS 会挡。
    """
    course = course_key(resource_id, instance_id)
    if not refresh:
        cached = load_media_index(course)
        if cached.get('tasks'):
            age = index_age_hours(cached)
            stale = (max_age_hours is not None and max_age_hours > 0
                     and age is not None and age > max_age_hours)
            if not stale:
                # 必修过滤不依赖缓存里可能过期的 by_unit，按当前判定重算
                all_media = media_tasks_by_unit(cached['tasks'])
                by_unit = media_tasks_by_unit(cached['tasks'], required_only=True)
                return {'tasks': cached['tasks'], 'by_unit': by_unit,
                        'total': len(cached['tasks']),
                        'media_total': sum(len(v) for v in by_unit.values()),
                        'dropped_elective': (sum(len(v) for v in all_media.values())
                                             - sum(len(v) for v in by_unit.values())),
                        'from_cache': True, 'updated_at': cached.get('updated_at'),
                        'age_hours': age}
            refresh_reason = f'索引已 {age:.1f} 小时未更新，自动刷新'
        else:
            refresh_reason = ''
    else:
        refresh_reason = '手动刷新索引'
    api = ('https://ucontent.unipus.cn/course/api/course/'
           + str(instance_id).strip() + '/default')
    current = ''
    try:
        current = driver.current_url or ''
        driver.get(api)
        time.sleep(2.5)
        raw = driver.find_element('tag name', 'body').text
    except Exception as exc:
        return {'error': str(exc)[:120]}
    finally:
        try:
            if current:
                driver.get(current)
        except Exception:
            pass
    payload = {'body': raw}
    tasks = parse_course_tree(payload)
    if not tasks:
        return {'error': '课程结构为空，可能未登录或实例 ID 不对'}
    all_media = media_tasks_by_unit(tasks)
    grouped = media_tasks_by_unit(tasks, required_only=True)
    save_media_index(course, tasks)
    return {'tasks': tasks, 'by_unit': grouped, 'total': len(tasks),
            'media_total': sum(len(v) for v in grouped.values()),
            'dropped_elective': (sum(len(v) for v in all_media.values())
                                 - sum(len(v) for v in grouped.values())),
            'from_cache': False, 'refresh_reason': refresh_reason}

class StudyTimeRunner:
    """让必修课件页保持前台播放，把必修学习时长刷到目标分。

    只驱动播放与读分，不改任何成绩字段；时长由平台按真实播放累计。
    """

    def __init__(self, driver, log=None, stop_requested=None, read_handle=None,
                 full_seconds: int = DEFAULT_FULL_SECONDS, on_session_lost=None):
        self.driver = driver
        self._log = log or (lambda message, level='info': None)
        self._stop = stop_requested
        self._read_handle = read_handle
        self._last_rotate_ts = 0.0  # 上次轮换时间，避免同一视频播完被重复触发
        self._no_media_streak = 0   # 连续「打开后没媒体」的次数
        self.full_seconds = int(full_seconds or DEFAULT_FULL_SECONDS)
        self.full_seconds_source = 'default'
        # 读分页掉登录时的自愈回调：返回 True 表示已重新登录，可继续刷
        self._on_session_lost = on_session_lost

    def _stopped(self) -> bool:
        return bool(self._stop is not None and self._stop.is_set())

    @staticmethod
    def _is_disconnect(exc: Exception) -> bool:
        """判断是不是浏览器断连（会话失效/连接关闭），用于自动重试而非直接崩退。"""
        msg = str(exc).lower()
        return any(token in msg for token in (
            'invalid session id', 'session deleted', 'disconnected',
            'not connected to devtools', 'chrome not reachable',
            'unable to connect', 'connection refused', 'connection aborted',
            'remote end closed connection', 'no such window',
            'target window already closed', 'max retries exceeded',
        ))

    def _switch(self, handle) -> bool:
        if not handle:
            return False
        try:
            if self.driver.current_window_handle != handle:
                self.driver.switch_to.window(handle)
            return True
        except Exception:
            return False

    def _cdp_debug_address(self):
        """取浏览器 CDP 调试地址，例如 localhost:54022。"""
        try:
            caps = self.driver.capabilities or {}
        except Exception:
            return None
        for key in ('ms:edgeOptions', 'goog:chromeOptions'):
            try:
                opts = caps.get(key) or {}
                addr = opts.get('debuggerAddress')
                if isinstance(addr, str) and addr:
                    return addr
            except Exception:
                continue
        return None

    def _read_duration_cdp(self, instance, klass, target_id, wait: float = 20.0):
        """用独立 CDP 连接在后台读分标签执行 fetch，全程不切前台标签、不抢焦点。

        Selenium 的 switch_to.window 会把目标窗口 raise + focus，刷时长每轮读分
        都切一次，用户用电脑就被反复抢前台。CDP 直接对读分标签求值，无此副作用。
        成功返回 record；任何环节失败返回 None，由 sample 回退到老的切换方式。
        """
        if _websocket is None or not target_id:
            return None
        addr = self._cdp_debug_address()
        if not addr:
            return None
        base = 'http://' + addr
        try:
            targets = json.load(urllib.request.urlopen(base + '/json/list', timeout=5))
        except Exception:
            return None
        # Selenium 的 window handle 就是 CDP targetId；精确匹配 + 前缀兜底
        ws_url = None
        for t in targets:
            tid = str(t.get('id', ''))
            if (tid == target_id or tid.startswith(str(target_id)[:16])
                    or str(target_id).startswith(tid[:16])):
                ws_url = t.get('webSocketDebuggerUrl')
                break
        if not ws_url:
            return None
        expr = ("(async()=>{try{"
                "var r=await fetch('/api/lsa-sc/student/score/user-score',"
                "{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},"
                "body:JSON.stringify({courseInstanceId:%s,classId:%s})});"
                "var t=await r.text();t=(t||'').trim();"
                "if(!t||t.charAt(0)==='<')return JSON.stringify({error:'读分接口返回登录页/HTML（会话可能失效）'});"
                "var j=JSON.parse(t);return JSON.stringify({payload:j});"
                "}catch(e){return JSON.stringify({error:String(e)});}})()"
                % (json.dumps(instance), json.dumps(klass)))
        ws = None
        try:
            # Edge 对 WebSocket 有 origin 白名单校验，必须不带 origin 头直连
            try:
                ws = _websocket.create_connection(ws_url, timeout=wait + 5, suppress_origin=True)
            except TypeError:
                # 老版本 websocket-client 没有 suppress_origin 参数
                ws = _websocket.create_connection(ws_url, timeout=wait + 5)
            ws.send(json.dumps({'id': 1, 'method': 'Runtime.evaluate',
                                'params': {'expression': expr, 'awaitPromise': True,
                                           'returnByValue': True}}))
            value = None
            deadline = time.time() + wait + 5
            while time.time() < deadline:
                msg = json.loads(ws.recv())
                if msg.get('id') != 1:
                    continue
                result = msg.get('result') or {}
                if 'exceptionDetails' in result:
                    return None
                value = (result.get('result') or {}).get('value')
                break
            if not value:
                return None
            resp = json.loads(value)
            if resp.get('error'):
                return {'seconds': None, 'text': '', 'error': str(resp['error'])[:120]}
            record = duration_from_score(resp.get('payload'))
            if record.get('seconds') is None:
                record['error'] = 'CDP 读分接口没有返回必修学习时长'
            return record
        except Exception:
            return None
        finally:
            if ws is not None:
                try:
                    ws.close()
                except Exception:
                    pass

    def read_duration(self, course_instance_id, class_id, wait: float = 20.0) -> Dict[str, Any]:
        instance, klass = normalize_ids(course_instance_id, class_id)
        if instance is None or not klass:
            return {'seconds': None, 'text': '', 'error': '缺少教材实例 ID 或班级 ID'}
        script = (SCORE_JS.replace('__INSTANCE__', json.dumps(instance))
                  .replace('__CLASS__', json.dumps(klass)))
        try:
            self.driver.set_script_timeout(wait)
        except Exception:
            pass
        try:
            payload = self.driver.execute_async_script(script)
        except Exception as exc:
            return {'seconds': None, 'text': '', 'error': str(exc)[:120]}
        if isinstance(payload, dict) and payload.get('error'):
            return {'seconds': None, 'text': '', 'error': str(payload['error'])[:120]}
        record = duration_from_score(payload)
        if record.get('seconds') is None:
            record['error'] = '接口没有返回必修学习时长'
        return record

    def ensure_playing(self, rate: float = 1.0, muted: bool = True,
                       loop: bool = False, target_id=None) -> Dict[str, Any]:
        opts = {'rate': rate, 'muted': muted, 'loop': loop}
        if target_id:
            value = self._cdp_eval(
                target_id, PLAY_JS.replace('arguments[0]', json.dumps(opts), 1))
            if value is not None:
                return value
        try:
            return self.driver.execute_script(PLAY_JS, opts) or {}
        except Exception as exc:
            return {'error': str(exc)[:120]}

    def media_state(self, target_id=None) -> List[Dict[str, Any]]:
        if target_id:
            value = self._cdp_eval(target_id, MEDIA_STATE_JS)
            if isinstance(value, list):
                return value
        try:
            return self.driver.execute_script(MEDIA_STATE_JS) or []
        except Exception:
            return []

    def media_count(self, target_id=None) -> int:
        if target_id:
            value = self._cdp_eval(target_id, MEDIA_COUNT_JS)
            if value is not None:
                try:
                    return int(value)
                except Exception:
                    pass
        return media_count(self.driver)

    def wait_media(self, timeout: float = 30.0, target_id=None) -> int:
        """等课件页把媒体渲染出来。"""
        deadline = time.time() + max(0.0, timeout)
        while time.time() < deadline:
            if self._stopped():
                return 0
            count = self.media_count(target_id)
            if count:
                return count
            time.sleep(1.0)
        return 0

    def sample(self, course_instance_id, class_id, media_handle, read_handle) -> Dict[str, Any]:
        """读一次时长：优先用 CDP 在后台读分标签读取（不切前台、不抢焦点），
        失败才回退到切换标签的老方式，保证兼容与健壮。"""
        instance, klass = normalize_ids(course_instance_id, class_id)
        if read_handle:
            record = self._read_duration_cdp(instance, klass, read_handle)
            if record is not None and record.get('seconds') is not None:
                return record
        if read_handle and not self._switch(read_handle):
            return {'seconds': None, 'text': '', 'error': '找不到读分标签页'}
        record = self.read_duration(course_instance_id, class_id)
        if read_handle:
            self._switch(media_handle)
        return record

    def _cdp_target_ws(self, target_id):
        """拿到某个标签(CDP target)的 websocket，供 Input 域注入真实事件。"""
        if _websocket is None or not target_id:
            return None
        addr = self._cdp_debug_address()
        if not addr:
            return None
        base = 'http://' + addr
        try:
            targets = json.load(urllib.request.urlopen(base + '/json/list', timeout=5))
        except Exception:
            return None
        ws_url = None
        for t in targets:
            tid = str(t.get('id', ''))
            if (tid == target_id or tid.startswith(str(target_id)[:16])
                    or str(target_id).startswith(tid[:16])):
                ws_url = t.get('webSocketDebuggerUrl')
                break
        if not ws_url:
            return None
        try:
            try:
                return _websocket.create_connection(ws_url, timeout=8, suppress_origin=True)
            except TypeError:
                return _websocket.create_connection(ws_url, timeout=8)
        except Exception:
            return None

    def _cdp_eval(self, target_id, expression, wait: float = 8.0):
        # 把脚本当函数体执行：在指定标签经 CDP 后台求值，不切标签、不 raise 窗口。失败返回 None。
        if _websocket is None or not target_id:
            return None
        ws = self._cdp_target_ws(target_id)
        if ws is None:
            return None
        try:
            wrapped = "(function(){%s})()" % expression
            ws.send(json.dumps({
                'id': 1, 'method': 'Runtime.evaluate',
                'params': {'expression': wrapped, 'returnByValue': True,
                           'awaitPromise': False},
            }))
            deadline = time.time() + wait
            while time.time() < deadline:
                try:
                    msg = json.loads(ws.recv())
                except Exception:
                    break
                if msg.get('id') != 1:
                    continue
                result = msg.get('result') or {}
                if 'exceptionDetails' in result:
                    return None
                return (result.get('result') or {}).get('value')
            return None
        except Exception:
            return None
        finally:
            try:
                ws.close()
            except Exception:
                pass

    def cdp_navigate(self, target_id, url, wait: float = 8.0) -> bool:
        # 让指定标签经 CDP 后台导航：不激活标签、不把浏览器窗口 raise 到前台。
        if _websocket is None or not target_id:
            return False
        ws = self._cdp_target_ws(target_id)
        if ws is None:
            return False
        try:
            ws.send(json.dumps({'id': 1, 'method': 'Page.navigate',
                                'params': {'url': url}}))
            deadline = time.time() + wait
            while time.time() < deadline:
                try:
                    msg = json.loads(ws.recv())
                except Exception:
                    break
                if msg.get('id') != 1:
                    continue
                return 'errorText' not in (msg.get('result') or {})
            return False
        except Exception:
            return False
        finally:
            try:
                ws.close()
            except Exception:
                pass

    def _arm_focus(self, target_id) -> bool:
        """把课件标签钉成「前台 + 可见 + 有焦点 + 不节流」。

        平台反挂机看的是 document.hasFocus()/visibilitychange：
        标签被切后台后，光发点击救不回来，必须先钉住焦点状态。
        """
        ws = self._cdp_target_ws(target_id or getattr(self, '_media_target_id', None))
        if ws is None:
            return False
        try:
            for mid, method, params in (
                (1, 'Page.enable', {}),
                (2, 'Emulation.setFocusEmulationEnabled', {'enabled': True}),
                (3, 'Page.setWebLifecycleState', {'state': 'active'}),
            ):
                try:
                    ws.send(json.dumps({'id': mid, 'method': method,
                                        'params': params}))
                except Exception:
                    pass
            ws.send(json.dumps({
                'id': 4, 'method': 'Runtime.evaluate',
                'params': {'expression': (
                    "(function(){try{document.hasFocus=function(){return true;};}"
                    "catch(e){}return 1;})()"
                ), 'returnByValue': True}}))
            return True
        except Exception:
            return False
        finally:
            try:
                ws.close()
            except Exception:
                pass

    def _resume_media(self, target_id) -> int:
        """播放器被反挂机暂停时自动续播，保证时长真的在涨。"""
        value = self._cdp_eval(target_id, (
            "(function(){var n=0;var vs=document.querySelectorAll('video,audio');"
            "for(var i=0;i<vs.length;i++){var v=vs[i];"
            "try{if(v.paused&&!v.ended&&v.readyState>0){"
            "var p=v.play();if(p&&p.catch)p.catch(function(){});n++;}}catch(e){}}"
            "return n;})()"
        ), wait=1.5)
        return int(value) if isinstance(value, (int, float)) else 0

    def keepalive_real(self, target_id=None) -> bool:
        """用 CDP Input 注入 isTrusted=true 的真实点击维持平台活跃度，从源头防弹窗。

        实测（2026-12-10）：平台反挂机看的是 video.js 的 vjs-user-active 状态。
        单纯 mouseMoved 翻不动它，且旧坐标 (120,120) 落在播放器外面，等于没发；
        必须是落在播放器内的真实 mousedown/mouseup 才会翻成 active。
        安全点取播放器左上 +40,+40，避开中心 big-play 按钮，连点不会暂停视频。
        """
        ws = self._cdp_target_ws(target_id or getattr(self, '_media_target_id', None))
        if ws is None:
            return False
        try:
            n = getattr(self, '_ka_tick', 0) + 1
            self._ka_tick = n
            # 先读播放器位置算安全点击点；拿不到就退回无害的 mouseMoved
            ws.send(json.dumps({
                'id': 1, 'method': 'Runtime.evaluate',
                'params': {'expression': (
                    "(()=>{var v=document.querySelector('.video-js')||document.querySelector('video');"
                    "if(!v)return '';var b=v.getBoundingClientRect();"
                    "if(!b.width||!b.height)return '';"
                    "return JSON.stringify({x:Math.round(b.x+40),y:Math.round(b.y+40)});})()"
                ), 'returnByValue': True}}))
            point = None
            deadline = time.time() + 3.0
            while time.time() < deadline:
                try:
                    msg = json.loads(ws.recv())
                except Exception:
                    break
                if msg.get('id') != 1:
                    continue
                raw = (msg.get('result') or {}).get('result', {}).get('value')
                if raw:
                    try:
                        point = json.loads(raw)
                    except Exception:
                        point = None
                break
            if point and isinstance(point.get('x'), (int, float)) \
                    and isinstance(point.get('y'), (int, float)):
                x, y = float(point['x']), float(point['y'])
                for typ in ('mousePressed', 'mouseReleased'):
                    ws.send(json.dumps({'id': 2, 'method': 'Input.dispatchMouseEvent',
                                        'params': {'type': typ, 'x': x, 'y': y,
                                                   'button': 'left', 'clickCount': 1}}))
            else:
                x = 120 + (n % 5) * 3
                ws.send(json.dumps({'id': 2, 'method': 'Input.dispatchMouseEvent',
                                    'params': {'type': 'mouseMoved', 'x': float(x),
                                               'y': 120.0, 'button': 'none', 'buttons': 0}}))
            if n % 6 == 0:
                for typ in ('keyDown', 'keyUp'):
                    ws.send(json.dumps({'id': 3, 'method': 'Input.dispatchKeyEvent',
                                        'params': {'type': typ, 'key': 'Shift',
                                                   'code': 'ShiftLeft',
                                                   'windowsVirtualKeyCode': 16}}))
            return True
        except Exception:
            return False
        finally:
            try:
                ws.close()
            except Exception:
                pass

    def dismiss_idle_prompt(self, target_id=None) -> int:
        # 点掉「很久没点击，点击以继续」这类反挂机提醒并续活跃度；
        # 优先经 CDP 在媒体标签后台执行，不切标签不抢前台，任何异常都吞掉。
        if target_id:
            value = self._cdp_eval(target_id, IDLE_KEEPALIVE_JS)
            if isinstance(value, (int, float)):
                return int(value)
        try:
            hit = self.driver.execute_script(IDLE_KEEPALIVE_JS)
            return int(hit) if isinstance(hit, (int, float)) else 0
        except Exception:
            return 0

    def _sleep(self, seconds: float, keepalive: bool = True) -> None:
        wait = max(0.0, seconds)
        while wait > 0 and not self._stopped():
            step = min(5.0 if keepalive else 10.0, wait)
            time.sleep(step)
            if keepalive:
                tid = getattr(self, '_media_target_id', None)
                self._arm_focus(tid)
                self._resume_media(tid)
                if not self.keepalive_real(tid):
                    self.dismiss_idle_prompt()
            wait -= step

    def run(self, course_instance_id, class_id, target_percent: float = 100.0,
            rate: float = 1.0, poll_seconds: float = 120.0, max_hours: float = 0.0,
            media_handle=None, read_handle=None, on_progress=None,
            rotate=None, rotate_minutes: float = 20.0) -> Dict[str, Any]:
        """循环播放并核对，直到达标 / 超时 / 被停止。

        target_percent 目标百分制得分（100 即刷满，满分小时数见 self.full_seconds）。
        max_hours > 0 时按墙钟时间兜底，避免无限挂机。
        rotate 是 rotate(minutes) -> str 的回调：到点换一个单元的课件，
        避免只播同一个视频导致某个 unit 时长畸高。

        轮换有两种触发：视频播完（即时），或 rotate_minutes 到点（墙钟兜底）。
        后者是为「视频太长、一集半小时」准备的，否则某个 unit 会被刷到畸高。
        """
        started = time.time()
        deadline = started + max_hours * 3600 if max_hours > 0 else None
        media_handle = media_handle or read_handle
        read_handle = read_handle or media_handle
        self._media_target_id = media_handle
        # 轮换计时从「开始刷」算起（墙钟兜底用），冷却只约束「两次轮换之间」，
        # 所以第一次播完就该切，不能被冷却挡掉。
        self._rotate_base_ts = started
        self._last_rotate_ts = 0.0
        rotate_seconds = max(0.0, float(rotate_minutes or 0)) * 60.0

        before = self.sample(course_instance_id, class_id, media_handle, read_handle)
        current = before.get('seconds')
        self._log(f'必修学习时长起始：{before.get("text") or "读取失败"}'
                  f'（折算 {progress_percent(current, self.full_seconds)}）')
        if current is None:
            return {'ok': False, 'error': before.get('error') or '读不到必修学习时长',
                    'start': before}

        last = current
        last_sample_ts = time.time()
        stagnant = 0
        rotations = 0
        consecutive_disconnects = 0
        session_lost_hits = 0
        relogin_tried = False
        while True:
            if self._stopped():
                self._log('刷时长已停止', 'warning')
                return {'ok': False, 'stopped': True, 'start': before,
                        'end': {'seconds': last}}
            need = seconds_needed(last, target_percent, self.full_seconds)
            if need is not None and need <= 0:
                self._log(f'必修学习时长已达标：{format_hms(last)}', 'success')
                return {'ok': True, 'start': before, 'end': {'seconds': last}}
            if deadline and time.time() >= deadline:
                self._log(f'达到时间上限，停止刷时长：{format_hms(last)}', 'warning')
                return {'ok': True, 'timeout': True, 'start': before,
                        'end': {'seconds': last}}

            # 浏览器会话探活：断连时不要直接崩退，等待重试；连续多次才放弃。
            try:
                handles = getattr(self.driver, 'window_handles', None)
                if handles is not None:
                    _ = list(handles)
                consecutive_disconnects = 0
            except Exception as exc:
                if not self._is_disconnect(exc):
                    consecutive_disconnects = 0
                else:
                    consecutive_disconnects += 1
                self._log(f'浏览器断连，第 {consecutive_disconnects} 次等待恢复...', 'warning')
                if consecutive_disconnects >= 12:
                    return {'ok': False, 'error': '浏览器持续断连，已停止刷时长',
                            'start': before, 'end': {'seconds': last}}
                self._sleep(10.0, keepalive=False)
                continue

            # 仿 OCS：高频探媒体状态，视频播完立即跳下一个（秒级响应），
            # 不再死等整轮 poll(120s) 或要求「所有」媒体都 ended。
            # 媒体标签的播放/状态/续活跃度全部走 CDP 后台操作：不 switch、
            # 不把浏览器窗口 raise 到前台抢焦点。
            self.dismiss_idle_prompt(media_handle)
            media_states = self.media_state(media_handle)
            ended_flags = [bool(m.get('ended')) for m in media_states
                           if isinstance(m, dict)]
            any_ended = bool(ended_flags) and any(ended_flags)
            now_ts = time.time()
            cooled = (not self._last_rotate_ts) or (now_ts - self._last_rotate_ts >= 12.0)
            overdue = bool(rotate_seconds) and (now_ts - self._rotate_base_ts) >= rotate_seconds
            # 页面根本没媒体时，顶部这段不用轮换（下面空媒体分支会处理），
            # 否则同一轮里会对同一批候选重复开两次。
            if rotate and media_states and cooled and (any_ended or overdue):
                reason = '视频播完' if any_ended else f'已播满 {rotate_minutes:g} 分钟'
                self._log(f'触发轮换：{reason}（{len(media_states)} 个媒体，'
                          f'ended={ended_flags}）')
                try:
                    label = rotate(rotate_minutes) or ''
                except Exception as exc:
                    label = ''
                    self._log(f'切换课件失败：{str(exc)[:80]}', 'warning')
                if label:
                    rotations += 1
                    self._last_rotate_ts = now_ts
                    self._rotate_base_ts = now_ts
                    self._log(f'轮换到下一个单元：{label}（第 {rotations} 次）')

            current_states = self.media_state(media_handle)
            if not current_states:
                # 没有媒体：先等页面渲染。30 秒还没音视频，基本就是「目录标了
                # 媒体、实际是纯文本页」那种任务，立刻换下一个，绝不在这里
                # 空等到 rotate_minutes（旧行为会卡 20 分钟一轮白刷）。
                self._log('课件页没有可播放的媒体，等待页面加载', 'warning')
                if self.wait_media(30.0, media_handle):
                    self._no_media_streak = 0
                    self.ensure_playing(rate=rate, loop=False, target_id=media_handle)
                else:
                    self._no_media_streak = getattr(self, '_no_media_streak', 0) + 1
                    label = ''
                    if rotate:
                        self._log('等待 30 秒仍无音视频，判定该任务没有媒体，换下一个', 'warning')
                        try:
                            label = rotate(rotate_minutes) or ''
                        except Exception as exc:
                            self._log(f'切换课件失败：{str(exc)[:80]}', 'warning')
                    if label:
                        rotations += 1
                        self._last_rotate_ts = time.time()
                        self._rotate_base_ts = time.time()
                        self._log(f'已换到有媒体的课件：{label}（第 {rotations} 次）')
                    else:
                        # 候选池全试空了：别疯狂重开，歇一分钟再来一遍
                        self._rotate_base_ts = time.time()
                        self._log(f'连续 {self._no_media_streak} 次没找到带媒体的任务，'
                                  '60 秒后重新试一遍', 'warning')
                        self._sleep(60.0, keepalive=False)
                    continue
            else:
                self._no_media_streak = 0
                # 只补救「暂停且未播完」的媒体；播完的保持 ended，
                # 让下一轮检测到后切下一个任务，绝不在这里重播抹掉 ended。
                need_replay = any(
                    isinstance(m, dict) and m.get('paused') and not m.get('ended')
                    for m in current_states)
                if need_replay:
                    self.ensure_playing(rate=rate, loop=False, target_id=media_handle)

            # 分段睡眠 + 即时轮换（仿 OCS onended）：每 10 秒探一次媒体，
            # 一旦视频播完立刻就地 rotate 到下一个，不再干等 poll_seconds，
            # 也不必等到下一轮循环开头。这是「自动跳其他媒体」的关键。
            remaining = max(0.0, poll_seconds)
            interval = 10.0
            jumped = False
            while remaining > 0 and not self._stopped():
                chunk = min(interval, remaining)
                self._sleep(chunk)
                remaining -= chunk
                probe = self.media_state(media_handle)
                probe_ended = any(bool(m.get('ended')) for m in probe if isinstance(m, dict))
                now_ts = time.time()
                cooled = (not self._last_rotate_ts) or (now_ts - self._last_rotate_ts >= 12.0)
                overdue = bool(rotate_seconds) and (now_ts - self._rotate_base_ts) >= rotate_seconds
                if rotate and cooled and (probe_ended or overdue):
                    reason = '视频播完' if probe_ended else f'已播满 {rotate_minutes:g} 分钟'
                    self._log(f'{reason}，切换下一个媒体（本段已等 {int(poll_seconds-remaining)}s）')
                    try:
                        label = rotate(rotate_minutes) or ''
                    except Exception as exc:
                        label = ''
                        self._log(f'切换课件失败：{str(exc)[:80]}', 'warning')
                    if label:
                        rotations += 1
                        self._last_rotate_ts = now_ts
                        self._rotate_base_ts = now_ts
                        self._log(f'已轮换到：{label}（第 {rotations} 次）')
                        jumped = True
                        break
            if self._stopped():
                continue
            # 刚跳过的新页面给一点时间渲染媒体，再进入读分
            if jumped:
                self.wait_media(10.0, media_handle)

            # 注意：这里不要无条件重播。若视频已播完，重播会把 ended 抹掉，
            # 下一轮就检测不到、切不了下一个。让它保持 ended 状态，
            # 由下一轮循环开头检测到 ended 后调 rotate 切下一个任务。
            sample_ts = time.time()
            now = self.sample(course_instance_id, class_id, media_handle, read_handle)
            fresh = now.get('seconds')
            if fresh is None:
                error = str(now.get('error') or '未知原因')
                self._log(f'本轮读取时长失败：{error}', 'warning')
                # 读分页掉登录（接口返回登录页 HTML）不是靠重试能好的，
                # 这里给一次重新登录的机会，再失败就带着可操作提示停下。
                if any(token in error for token in ('登录页', 'HTML', '会话')):
                    session_lost_hits += 1
                    if session_lost_hits >= 3 and not relogin_tried:
                        relogin_tried = True
                        self._log('读分连续 3 次因会话失效失败，尝试自动重新登录…', 'warning')
                        recovered = False
                        if self._on_session_lost is not None:
                            try:
                                recovered = bool(self._on_session_lost())
                            except Exception as exc:
                                self._log(f'自动重新登录失败：{str(exc)[:80]}', 'warning')
                        if recovered:
                            session_lost_hits = 0
                            self._log('已重新登录，继续刷时长', 'success')
                        else:
                            return {'ok': False, 'start': before,
                                    'error': '登录凭据已失效：请在浏览器里重新登录，'
                                             '或重跑「刷新登录凭据」后重启程序',
                                    'end': {'seconds': last}}
                continue
            session_lost_hits = 0
            wall = max(0.0, sample_ts - last_sample_ts)
            last_sample_ts = sample_ts
            gained = fresh - last
            if gained <= 0:
                stagnant += 1
                if stagnant >= 3:
                    self._log('连续 3 轮没有新增时长，检查课件是否还在播放', 'warning')
                    stagnant = 0
            else:
                stagnant = 0
            last = fresh
            self._log(f'必修学习时长 {now.get("text")}（折算 '
                      f'{progress_percent(fresh, self.full_seconds)}，'
                      f'本轮 +{gained}s / 墙钟 {wall:.0f}s，'
                      f'还差 {format_hms(seconds_needed(fresh, target_percent, self.full_seconds))}）')
            if on_progress:
                try:
                    on_progress({'seconds': fresh, 'text': now.get('text'),
                                 'percent': progress_percent(fresh, self.full_seconds),
                                 'gained': gained, 'wall': wall})
                except Exception:
                    pass
