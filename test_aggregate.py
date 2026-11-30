#!/usr/bin/env python3
"""
访问 llmproxy 汇聚点的端到端测试脚本。

零依赖：只用 Python 标准库（urllib / json），不需要 pip install。

## 它测什么

按「从配置到真实回答」的顺序，逐层验证：

  1. **管理接口**（不鉴权）——配置页读得到的，脚本也读得到
  2. **汇聚点清单**——/agg/<id>/v1/models 返回该汇聚点自己的模型名
  3. **鉴权隔离**——正确 key 通过；错误 key 401；拿 A 的 key 打 B 也 401
  4. **非流式推理**——POST /agg/<id>/v1/chat/completions 拿到完整回答
  5. **流式推理**——SSE 逐帧到达，以 [DONE] 收尾
  6. **粘滞与切换**——连发多次请求，确认始终落在同一个成员上（不是轮询）
  7. **兼容路径**——/v1/* 按 key 反查所属汇聚点

第 4~6 项会**真实消耗免费额度**，默认只跑 1~2 次；用 `--no-inference` 可全部跳过。

## 用法

    # 自动发现：读第一个启用的汇聚点，用它自己的 key
    python test_aggregate.py

    # 指定地址与汇聚点
    python test_aggregate.py --base-url http://127.0.0.1:18900 --aggregate fast

    # 加测推理，并连发 3 次确认粘滞
    python test_aggregate.py --aggregate Mytest --rounds 3

    # 只测配置层，不碰推理（不消耗额度）
    python test_aggregate.py --no-inference

    # 手工指定 key（覆盖从管理接口读到的值）
    python test_aggregate.py --aggregate fast --key agg-xxxx

退出码：0 = 全部通过，1 = 有失败项。
"""

from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Any

# ── 输出 ──────────────────────────────────────────────────────────────────────

# 某些 Windows 终端默认 GBK，中文标题会炸。这里显式声明可降级。
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:  # noqa: BLE001 - 老版本 Python 或非标准 stdout
    pass

GREEN = "\033[32m"
RED = "\033[31m"
YELLOW = "\033[33m"
DIM = "\033[2m"
RESET = "\033[0m"


def _supports_color() -> bool:
    """Windows 10+ 的控制台支持 ANSI，但重定向到文件时不该带颜色。"""
    return sys.stdout.isatty()


def _c(text: str, color: str) -> str:
    return f"{color}{text}{RESET}" if _supports_color() else text


def ok(message: str) -> None:
    print(f"  {_c('PASS', GREEN)}  {message}")


def fail(message: str) -> None:
    print(f"  {_c('FAIL', RED)}  {message}")


def skip(message: str) -> None:
    print(f"  {_c('SKIP', YELLOW)}  {message}")


def info(message: str) -> None:
    print(f"  {_c('   ', DIM)}  {message}")


def section(title: str) -> None:
    print(f"\n{title}")


# ── 结果累积 ──────────────────────────────────────────────────────────────────


@dataclass
class Results:
    """收集每项断言的结果，最后统一汇总。"""

    passed: int = 0
    failed: int = 0
    skipped: int = 0
    failures: list[str] = field(default_factory=list)

    def ok(self, message: str) -> None:
        ok(message)
        self.passed += 1

    def fail(self, message: str) -> None:
        fail(message)
        self.failed += 1
        self.failures.append(message)

    def skip(self, message: str) -> None:
        skip(message)
        self.skipped += 1

    def check(self, condition: bool, message: str, detail: str = "") -> bool:
        """条件为真记通过，否则记失败（可带补充说明）。"""
        if condition:
            self.ok(message)
            return True
        self.fail(f"{message}{f' — {detail}' if detail else ''}")
        return False


# ── HTTP ──────────────────────────────────────────────────────────────────────


class HttpError(Exception):
    """非 2xx 响应。保留状态码与响应体，让测试能断言具体错误。"""

    def __init__(self, status: int, body: str) -> None:
        super().__init__(f"HTTP {status}: {body[:200]}")
        self.status = status
        self.body = body

    def json(self) -> Any:
        try:
            return json.loads(self.body)
        except json.JSONDecodeError:
            return None

    def message(self) -> str:
        """尽量从错误体里挖出可读的一句话。"""
        payload = self.json()
        if isinstance(payload, dict):
            error = payload.get("error")
            if isinstance(error, dict) and "message" in error:
                return str(error["message"])
            if "message" in payload:
                return str(payload["message"])
        return self.body.strip() or f"HTTP {self.status}"


def request(
    url: str,
    *,
    method: str = "GET",
    body: dict[str, Any] | None = None,
    key: str | None = None,
    timeout: float = 120.0,
) -> tuple[int, bytes, dict[str, str]]:
    """
    发一个请求，返回 (status, raw_body, headers)。

    urllib 在非 2xx 时抛 HTTPError，这里统一转成返回值 + 自己的异常，
    以便测试区分「预期内的 401」和「真的挂了」。
    """
    data = None
    headers: dict[str, str] = {"accept": "application/json"}
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["content-type"] = "application/json; charset=utf-8"
    if key:
        headers["authorization"] = f"Bearer {key}"

    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as response:
            return response.status, response.read(), dict(response.headers)
    except urllib.error.HTTPError as error:
        return error.code, error.read(), dict(error.headers or {})
    except urllib.error.URLError as error:
        raise HttpError(0, f"无法连接 {url}：{error.reason}") from error


def get_json(url: str, *, key: str | None = None, timeout: float = 60.0) -> Any:
    """GET 并解析 JSON；非 2xx 抛 HttpError。"""
    status, raw, _ = request(url, key=key, timeout=timeout)
    text = raw.decode("utf-8", errors="replace")
    if status < 200 or status >= 300:
        raise HttpError(status, text)
    return json.loads(text)


def post_json(
    url: str,
    body: dict[str, Any],
    *,
    key: str | None = None,
    timeout: float = 180.0,
) -> Any:
    """POST 并解析 JSON；非 2xx 抛 HttpError。"""
    status, raw, _ = request(url, method="POST", body=body, key=key, timeout=timeout)
    text = raw.decode("utf-8", errors="replace")
    if status < 200 or status >= 300:
        raise HttpError(status, text)
    return json.loads(text)


def post_stream(
    url: str,
    body: dict[str, Any],
    *,
    key: str,
    timeout: float = 180.0,
) -> tuple[int, list[dict[str, Any]], list[str], bool]:
    """
    跑一次 SSE 流式请求。

    返回 (status, 解析出的 JSON 帧列表, 原始行, 是否收到 [DONE])。

    这里不用第三方 SSE 库：协议就三行有效规则——`data: ` 前缀、空行分隔、
    `[DONE]` 结束。自己解析比引依赖更省事，也便于断言「有没有收到 DONE」。
    """
    data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        headers={
            "content-type": "application/json; charset=utf-8",
            "accept": "text/event-stream",
            "authorization": f"Bearer {key}",
        },
        method="POST",
    )

    frames: list[dict[str, Any]] = []
    raw_lines: list[str] = []
    done = False

    try:
        response = urllib.request.urlopen(req, timeout=timeout)
    except urllib.error.HTTPError as error:
        return error.code, frames, [], False
    except urllib.error.URLError as error:
        raise HttpError(0, f"无法连接 {url}：{error.reason}") from error

    with response:
        status = response.status
        for raw in response:
            line = raw.decode("utf-8", errors="replace").rstrip("\r\n")
            raw_lines.append(line)
            if not line.startswith("data:"):
                continue
            payload = line[len("data:"):].strip()
            if payload == "[DONE]":
                done = True
                continue
            if payload == "":
                continue
            try:
                frames.append(json.loads(payload))
            except json.JSONDecodeError:
                # 半个帧或非 JSON 数据：留着原始行，断言时会用上
                continue

    return status, frames, raw_lines, done


# ── 测试步骤 ──────────────────────────────────────────────────────────────────


def discover(base: str, results: Results) -> dict[str, Any] | None:
    """
    从管理接口读配置。顺带验证「管理页不鉴权」这个设计。

    返回完整 snapshot（含 aggregates 与各自的 key）。
    """
    section("1. 管理接口（应为免鉴权）")

    try:
        payload = get_json(f"{base}/api/admin/list")
    except HttpError as error:
        results.fail(f"GET /api/admin/list 失败：{error.message()}")
        return None

    results.check(
        isinstance(payload, dict) and payload.get("ok") is True,
        "管理接口返回 ok:true（未带任何凭据）",
        f"实际：{str(payload)[:120]}",
    )

    data = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(data, dict):
        results.fail("响应缺少 data 对象")
        return None

    aggregates = data.get("aggregates")
    results.check(isinstance(aggregates, list), "data.aggregates 是数组")

    # 策略不该出现在顶层了——它属于每个汇聚点
    results.check(
        "strategy" not in data,
        "顶层没有全局 strategy 字段（策略属于汇聚点）",
        f"发现顶层 strategy={data.get('strategy')!r}",
    )
    results.check(
        "entries" not in data and "groups" not in data,
        "没有 v1/v2 的遗留字段（entries / groups）",
    )

    if isinstance(aggregates, list) and aggregates:
        for entry in aggregates[:3]:
            info(
                f"{entry.get('id')}: {len(entry.get('members', []))} 个成员 · "
                f"strategy={entry.get('strategy')} · maxAttempts={entry.get('maxAttempts')}"
            )

    return data


def pick_aggregate(data: dict[str, Any], wanted: str | None) -> dict[str, Any] | None:
    """选出要测的汇聚点：优先命令行指定，否则取第一个启用的。"""
    aggregates = data.get("aggregates") or []
    if wanted:
        for entry in aggregates:
            if entry.get("id") == wanted:
                return entry
        return None
    for entry in aggregates:
        if entry.get("enabled") is not False:
            return entry
    return aggregates[0] if aggregates else None


def test_models(base: str, aggregate: dict[str, Any], results: Results) -> None:
    """2. 模型清单：每个汇聚点只广播自己。"""
    section("2. 汇聚点清单（/v1/models）")

    aggregate_id = aggregate["id"]
    key = aggregate.get("apiKey") or ""
    url = f"{base}/agg/{aggregate_id}/v1/models"

    try:
        payload = get_json(url, key=key)
    except HttpError as error:
        results.fail(f"GET {url} 失败：{error.message()}")
        return

    data = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(data, list):
        results.fail("响应缺少 data 数组")
        return

    results.check(len(data) == 1, "只返回这一个汇聚点", f"返回 {len(data)} 条")
    if data:
        results.check(
            data[0].get("id") == aggregate_id,
            f"模型 id 是 {aggregate_id}",
            f"实际 {data[0].get('id')!r}",
        )
        info(f"模型名 = {data[0].get('id')}")

    # ?detail=1 应带上成员清单
    try:
        detailed = get_json(f"{url}?detail=1", key=key)
        members = (detailed.get("data") or [{}])[0].get("members")
        results.check(
            isinstance(members, list) and len(members) == len(aggregate.get("members", [])),
            "?detail=1 返回的成员数与配置一致",
            f"接口 {len(members or [])} vs 配置 {len(aggregate.get('members', []))}",
        )
        if members:
            info(f"成员 = {', '.join(members)}")
    except HttpError as error:
        results.fail(f"GET {url}?detail=1 失败：{error.message()}")


def test_auth(base: str, data: dict[str, Any], aggregate: dict[str, Any], results: Results) -> None:
    """3. 鉴权隔离：这是「一个汇聚点一个 key」的核心保证。"""
    section("3. 鉴权与隔离")

    aggregate_id = aggregate["id"]
    key = aggregate.get("apiKey") or ""
    url = f"{base}/agg/{aggregate_id}/v1/models"

    # a) 正确 key
    status, _, _ = request(url, key=key)
    results.check(status == 200, "正确 key → 200", f"实际 {status}")

    # b) 错误 key —— 注意：显式路径（/agg/<id>/）下清单仍是免鉴权的，
    #    所以这里不该断言 401，而是断言「仍然能拿到清单」。
    status, _, _ = request(url, key="agg-definitely-not-a-real-key")
    results.check(
        status == 200,
        "显式路径的清单免鉴权（错误 key 也能拿到）",
        f"实际 {status}",
    )

    # c) 推理必须带 key：这才是真正花额度的动作
    completion = f"{base}/agg/{aggregate_id}/v1/chat/completions"
    payload = {
        "model": aggregate_id,
        "messages": [{"role": "user", "content": "hi"}],
        "stream": False,
    }
    status, raw, _ = request(completion, method="POST", body=payload)
    results.check(status == 401, "推理不带 key → 401", f"实际 {status}")
    if status == 401:
        try:
            info(f"错误信息：{HttpError(status, raw.decode()).message()}")
        except Exception:  # noqa: BLE001
            pass

    status, _, _ = request(completion, method="POST", body=payload, key="agg-wrong")
    results.check(status == 401, "推理带错误 key → 401", f"实际 {status}")

    # d) 拿别的汇聚点的 key 打这个（真正的隔离验证）
    others = [
        entry for entry in (data.get("aggregates") or [])
        if entry.get("id") != aggregate_id and entry.get("apiKey")
    ]
    if others:
        other = others[0]
        status, _, _ = request(completion, method="POST", body=payload, key=other["apiKey"])
        results.check(
            status == 401,
            f"用「{other['id']}」的 key 推理「{aggregate_id}」→ 401",
            f"实际 {status}",
        )
    else:
        results.skip("只有一个汇聚点，跳过跨点隔离验证")

    # e) 未知汇聚点
    status, raw, _ = request(f"{base}/agg/no-such-aggregate/v1/models", key=key)
    results.check(status == 404, "未知汇聚点 → 404", f"实际 {status}")
    if status == 404:
        try:
            info(f"错误信息：{HttpError(status, raw.decode()).message()}")
        except Exception:  # noqa: BLE001
            pass


def test_models_tier(base: str, data: dict[str, Any], aggregate: dict[str, Any], results: Results) -> None:
    """
    2b. `/v1/models` 的分级行为。

    不带 key（或 key 无法识别）→ 所有启用的汇聚点；
    带有效 key → 只有那一个。
    """
    section("2b. /v1/models 分级行为（兼容路径）")

    key = aggregate.get("apiKey") or ""

    # 不带 key
    try:
        payload = get_json(f"{base}/v1/models")
        ids = [item.get("id") for item in payload.get("data") or []]
        enabled_ids = [
            entry.get("id") for entry in (data.get("aggregates") or [])
            if entry.get("enabled") is not False
        ]
        results.check(
            sorted(ids) == sorted(enabled_ids),
            "不带 key → 返回所有启用的汇聚点",
            f"接口 {ids} vs 配置 {enabled_ids}",
        )
        info(f"不带 key 时列出：{', '.join(str(i) for i in ids)}")
    except HttpError as error:
        results.fail(f"GET /v1/models（不带 key）失败：{error.message()}")

    # 带有效 key
    try:
        payload = get_json(f"{base}/v1/models", key=key)
        ids = [item.get("id") for item in payload.get("data") or []]
        results.check(
            ids == [aggregate["id"]],
            f"带「{aggregate['id']}」的 key → 只返回它",
            f"实际 {ids}",
        )
    except HttpError as error:
        results.fail(f"GET /v1/models（带 key）失败：{error.message()}")

    # 错误 key 等同不带
    try:
        payload = get_json(f"{base}/v1/models", key="agg-definitely-not-real")
        count = len(payload.get("data") or [])
        results.check(count >= 1, "错误 key → 仍返回清单（按未带处理）", f"返回 {count} 条")
    except HttpError as error:
        results.fail(f"GET /v1/models（错误 key）失败：{error.message()}")


def test_completion(
    base: str,
    aggregate: dict[str, Any],
    results: Results,
    *,
    prompt: str,
    timeout: float,
) -> None:
    """4. 非流式推理。"""
    section("4. 非流式推理")

    aggregate_id = aggregate["id"]
    key = aggregate.get("apiKey") or ""
    url = f"{base}/agg/{aggregate_id}/v1/chat/completions"

    payload = {
        "model": aggregate_id,
        "messages": [{"role": "user", "content": prompt}],
        "stream": False,
    }

    started = time.monotonic()
    try:
        response = post_json(url, payload, key=key, timeout=timeout)
    except HttpError as error:
        results.fail(f"POST 失败：{error.message()}")
        return
    elapsed = time.monotonic() - started

    choices = response.get("choices") or []
    if not results.check(bool(choices), "响应含 choices"):
        return

    message = (choices[0] or {}).get("message") or {}
    content = message.get("content")
    results.check(
        isinstance(content, str) and content.strip() != "",
        "回答非空",
        f"content={content!r}",
    )
    results.check(
        response.get("model") == aggregate_id,
        f"model 字段回显 {aggregate_id}",
        f"实际 {response.get('model')!r}",
    )
    results.check(
        (choices[0] or {}).get("finish_reason") in {"stop", "length", "tool_calls"},
        "finish_reason 是终态",
        f"实际 {(choices[0] or {}).get('finish_reason')!r}",
    )

    info(f"耗时 {elapsed:.1f}s")
    info(f"回答：{str(content).strip()[:120]}")


def test_stream(
    base: str,
    aggregate: dict[str, Any],
    results: Results,
    *,
    prompt: str,
    timeout: float,
) -> None:
    """5. 流式推理（SSE）。"""
    section("5. 流式推理（SSE）")

    aggregate_id = aggregate["id"]
    key = aggregate.get("apiKey") or ""
    url = f"{base}/agg/{aggregate_id}/v1/chat/completions"

    payload = {
        "model": aggregate_id,
        "messages": [{"role": "user", "content": prompt}],
        "stream": True,
    }

    started = time.monotonic()
    try:
        status, frames, raw_lines, done = post_stream(url, payload, key=key, timeout=timeout)
    except HttpError as error:
        results.fail(f"POST 失败：{error.message()}")
        return
    elapsed = time.monotonic() - started

    if not results.check(status == 200, "HTTP 200", f"实际 {status}"):
        return

    results.check(bool(frames), "收到至少一个数据帧", f"{len(frames)} 帧")
    results.check(done, "收到 [DONE] 结束标记")

    # 至少有一个帧带内容增量
    texts = []
    for frame in frames:
        for choice in frame.get("choices") or []:
            delta = choice.get("delta") or {}
            piece = delta.get("content")
            if isinstance(piece, str) and piece:
                texts.append(piece)
    results.check(bool(texts), "至少一个帧含 content 增量", f"共 {len(texts)} 个")

    # 第一帧通常带 role
    if frames:
        first_choices = frames[0].get("choices") or []
        if first_choices:
            results.check(
                (first_choices[0].get("delta") or {}).get("role") == "assistant",
                "首帧声明 role=assistant",
            )

    info(f"耗时 {elapsed:.1f}s，{len(frames)} 帧，{len(raw_lines)} 行原始输出")
    if texts:
        info(f"拼出的回答：{''.join(texts).strip()[:120]}")


def test_sticky(
    base: str,
    aggregate: dict[str, Any],
    results: Results,
    *,
    rounds: int,
    prompt: str,
    timeout: float,
) -> None:
    """
    6. 粘滞与故障切换：连发几次，确认**始终落在同一个成员上**。

    这是与「轮询」相反的证据——白嫖渠道每天只有固定积分，每请求换一家会
    迅速烧光各家额度。正确行为是一直用同一个，直到它被额度/限流挡住。

    同时读 /api/admin/list 的 health，确认「当前使用 / 已挡住 / 恢复时间」
    都能看到——没有这些信息，用户无法理解为什么突然换了模型。
    """
    section(f"6. 粘滞与故障切换（连发 {rounds} 次）")

    aggregate_id = aggregate["id"]
    key = aggregate.get("apiKey") or ""
    members = aggregate.get("members") or []
    enabled_members = [m for m in members if m.get("enabled") is not False]
    strategy = aggregate.get("strategy") or "sticky"

    info(f"策略 = {strategy}")
    if strategy != "sticky":
        results.skip(f"「{aggregate_id}」的策略是 {strategy}，粘滞断言不适用")
        return
    if len(enabled_members) < 2:
        results.skip(f"「{aggregate_id}」只有 {len(enabled_members)} 个启用成员，切换无从观察")
        return

    url = f"{base}/agg/{aggregate_id}/v1/chat/completions"
    payload = {
        "model": aggregate_id,
        "messages": [{"role": "user", "content": prompt}],
        "stream": False,
    }

    successes = 0
    for index in range(rounds):
        try:
            post_json(url, payload, key=key, timeout=timeout)
            successes += 1
        except HttpError as error:
            # 失败是允许的（成员可能刚好耗尽，代理会切下一个），只记录
            info(f"第 {index + 1} 次：{error.message()[:100]}")

    results.check(successes > 0, f"{rounds} 次请求里至少 1 次成功", f"成功 {successes} 次")
    if successes == 0:
        return

    # 读决策日志：粘滞意味着每次都落在同一个成员，且通常是第 1 次尝试就成功
    try:
        decisions = get_json(f"{base}/admin/decisions")
    except HttpError as error:
        results.fail(f"GET /admin/decisions 失败：{error.message()}")
        return

    rows = decisions.get("data") or []
    mine = [
        row for row in rows
        if row.get("aggregateId") == aggregate_id or row.get("groupId") == aggregate_id
    ]
    results.check(bool(mine), "决策日志里有这个汇聚点的记录", f"共 {len(rows)} 条，属于它的 {len(mine)} 条")

    picked = [
        f"{row.get('provider')}/{row.get('model')}"
        for row in mine[: rounds * 3]
        if row.get("provider")
    ]
    if picked:
        info("最近选路：")
        for item in picked[:8]:
            info(f"  → {item}")

    # 粘滞的核心断言：成功那几次不该散落在多个成员上
    distinct = set(picked)
    results.check(
        len(distinct) <= 1,
        f"始终固定在 1 个成员上（实际 {len(distinct)} 个）" if len(distinct) <= 1
        else f"出现了 {len(distinct)} 个成员，说明还在轮换",
        f"用到：{', '.join(sorted(distinct))}",
    )

    # health 必须能反映运行时状态
    try:
        listing = get_json(f"{base}/api/admin/list")
        entry = next(
            (a for a in (listing.get("data") or {}).get("aggregates") or [] if a.get("id") == aggregate_id),
            None,
        )
        health = (entry or {}).get("health")
        results.check(isinstance(health, list) and len(health) > 0, "配置页能读到成员健康状态")
        if isinstance(health, list):
            for row in health:
                if row.get("active"):
                    info(f"当前使用：{row['provider']}/{row['model']}")
                elif row.get("blocked"):
                    info(
                        f"已挡住：{row['provider']}/{row['model']} "
                        f"（{row.get('blockedKind')}）恢复时刻 {row.get('blockedUntil')}"
                    )
            # 成功过就应该有一个被标成 current
            results.check(
                any(row.get("active") is True for row in health),
                "有成员被标记为「当前使用」",
            )
    except HttpError as error:
        results.fail(f"GET /api/admin/list 失败：{error.message()}")


def test_compat_path(
    base: str,
    aggregate: dict[str, Any],
    results: Results,
) -> None:
    """7. 兼容路径：/v1/* 按 key 反查所属汇聚点。"""
    section("7. 兼容路径（/v1/*）")

    aggregate_id = aggregate["id"]
    key = aggregate.get("apiKey") or ""

    try:
        payload = get_json(f"{base}/v1/models", key=key)
    except HttpError as error:
        results.fail(f"GET /v1/models 失败：{error.message()}")
        return

    data = payload.get("data") or []
    if not results.check(bool(data), "返回了模型清单"):
        return

    results.check(
        data[0].get("id") == aggregate_id,
        f"按 key 反查到「{aggregate_id}」",
        f"实际 {data[0].get('id')!r}",
    )


# ── 入口 ──────────────────────────────────────────────────────────────────────


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="测试 llmproxy 汇聚点的接入、鉴权与粘滞切换",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__,
    )
    parser.add_argument(
        "--base-url",
        default="http://127.0.0.1:18900",
        help="代理地址（默认 %(default)s）",
    )
    parser.add_argument(
        "--aggregate",
        default=None,
        help="要测的汇聚点 id；省略则取第一个启用的",
    )
    parser.add_argument(
        "--key",
        default=None,
        help="手工指定 API Key；省略则从管理接口读",
    )
    parser.add_argument(
        "--prompt",
        default="只回复两个字：通过",
        help="推理用的问题（默认 %(default)s）",
    )
    parser.add_argument(
        "--rounds",
        type=int,
        default=3,
        help="粘滞测试连发几次（默认 %(default)s）",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=180.0,
        help="单次推理超时秒数（默认 %(default)s）",
    )
    parser.add_argument(
        "--no-inference",
        action="store_true",
        help="跳过推理与粘滞测试（不消耗免费额度）",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    base = args.base_url.rstrip("/")
    results = Results()

    print(_c("llmproxy 汇聚点测试", GREEN))
    print(f"  地址  {base}")

    # 1. 发现配置
    data = discover(base, results)
    if data is None:
        print(f"\n{_c('无法读取管理接口，后续测试中止', RED)}")
        return 1

    aggregate = pick_aggregate(data, args.aggregate)
    if aggregate is None:
        print(f"\n{_c(f'找不到汇聚点「{args.aggregate}」', RED)}")
        available = [entry.get("id") for entry in (data.get("aggregates") or [])]
        print(f"  现有：{', '.join(available) if available else '（无）'}")
        return 1

    # 允许用命令行覆盖 key
    if args.key:
        aggregate = {**aggregate, "apiKey": args.key}

    print(f"  汇聚点 {aggregate['id']}（{len(aggregate.get('members') or [])} 个成员）")

    if not aggregate.get("apiKey"):
        print(f"\n{_c('该汇聚点没有 API Key，无法继续', RED)}")
        return 1

    # 2. 清单
    test_models(base, aggregate, results)

    # 2b. 清单的分级行为
    test_models_tier(base, data, aggregate, results)

    # 3. 鉴权
    test_auth(base, data, aggregate, results)

    # 4~6. 推理（会消耗额度）
    if args.no_inference:
        section("4~6. 推理与粘滞")
        results.skip("--no-inference：跳过推理、流式与粘滞测试")
    else:
        test_completion(
            base, aggregate, results,
            prompt=args.prompt, timeout=args.timeout,
        )
        test_stream(
            base, aggregate, results,
            prompt=args.prompt, timeout=args.timeout,
        )
        if args.rounds > 1:
            test_sticky(
                base, aggregate, results,
                rounds=args.rounds, prompt=args.prompt, timeout=args.timeout,
            )
        else:
            section("6. 粘滞与切换")
            results.skip("--rounds 1：不足以观察粘滞")

    # 7. 兼容路径
    test_compat_path(base, aggregate, results)

    # 汇总
    total = results.passed + results.failed
    print()
    print("─" * 60)
    if results.failed == 0:
        print(_c(f"全部通过：{results.passed} 项", GREEN), end="")
        if results.skipped:
            print(f"，跳过 {results.skipped} 项")
        else:
            print()
        return 0

    print(_c(f"{results.failed} 项失败", RED) + f"，{results.passed} 项通过", end="")
    if results.skipped:
        print(f"，跳过 {results.skipped} 项")
    else:
        print()
    print()
    for message in results.failures:
        print(f"  {_c('·', RED)} {message}")
    return 1


if __name__ == "__main__":
    sys.exit(main())
