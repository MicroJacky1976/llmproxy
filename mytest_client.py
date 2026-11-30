#!/usr/bin/env python3
"""
用 HTTP 访问汇聚点的客户端示例。

零依赖：只用 Python 标准库（urllib / json），不需要 pip install。

## 它演示什么

代理对外只有**一个**接入点：所有汇聚点共用同一个 BaseUrl 和同一把 API Key，
用请求体里的 `model` 区分具体用哪个。

    base_url = http://127.0.0.1:18900/v1
    api_key  = sk-llmproxy-…
    model    = fast / cheap / alt        ← 换成你的汇聚点 id

背后是一组免费渠道在自动切换：某个渠道额度用完了、被限流了，代理会换下一个，
客户端完全无感——你这边仍然只看到一次成功的回答。

## 三种用法

    # 1. 最简：自动挑第一个启用的汇聚点，问一句，打印回答
    python mytest_client.py

    # 2. 指定汇聚点与问题
    python mytest_client.py --model fast --prompt "用一句话解释什么是 DNS"

    # 3. 流式输出（逐字打印）
    python mytest_client.py --stream

    # 4. 连发多次，确认始终落在同一个成员上（粘滞，不是每请求轮换）
    python mytest_client.py --rounds 4

    # 5. 走显式路径（/agg/<id>/v1），适合「一个客户端只用一个模型」
    python mytest_client.py --explicit-path

## 也能当模块用

    from mytest_client import AggregateClient

    client = AggregateClient(model="fast")
    print(client.ask("你好"))
"""

from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Any, Iterator

# ── 默认配置 ──────────────────────────────────────────────────────────────────
#
# 只需要一个地址。key 和 model 都会自动从管理接口读出来（见 discover_*）。

DEFAULT_BASE_URL = "http://127.0.0.1:18900"

#: 兜底 key：正常情况下脚本会从 /api/admin/list 读，不需要改这里。
#: 留空表示「读不到就报错」，避免硬编码一把可能已经失效的 key。
DEFAULT_API_KEY = ""


# ── 客户端 ────────────────────────────────────────────────────────────────────


class ApiError(Exception):
    """代理返回了非 2xx。带上状态码与解析后的错误信息，便于程序判断。"""

    def __init__(self, status: int, payload: Any, raw: str) -> None:
        self.status = status
        self.payload = payload
        self.raw = raw
        message = raw.strip()
        if isinstance(payload, dict):
            error = payload.get("error")
            if isinstance(error, dict) and "message" in error:
                message = str(error["message"])
            elif "message" in payload:
                message = str(payload["message"])
        self.message = message
        super().__init__(f"HTTP {status}: {message}")


@dataclass
class AggregateClient:
    """
    一个最小的 OpenAI 兼容客户端。

    默认走**统一接入点** `/v1`：所有汇聚点共用一把 key，用 `model` 选。
    `explicit_path=True` 时改走 `/agg/<model>/v1`——把汇聚点写进路径，
    适合「一个客户端只用一个模型」的场景。

    Attributes:
        base_url: 代理根地址，例如 http://127.0.0.1:18900
        api_key: 服务级 API Key（所有汇聚点共用）
        model: 汇聚点 id，填进请求体的 `model`
        explicit_path: 是否用 `/agg/<model>/v1` 显式路径
        timeout: 单次请求超时秒数
    """

    base_url: str = DEFAULT_BASE_URL
    api_key: str = DEFAULT_API_KEY
    model: str = ""
    explicit_path: bool = False
    timeout: float = 180.0

    # ── 内部 ──

    @property
    def endpoint(self) -> str:
        """
        实际要用的 BaseUrl。

        - 统一接入点：`{base}/v1`
        - 显式路径：  `{base}/agg/{model}/v1`
        """
        root = self.base_url.rstrip("/")
        if self.explicit_path:
            return f"{root}/agg/{urllib.request.quote(self.model, safe='')}/v1"
        return f"{root}/v1"

    def _request(
        self,
        path: str,
        *,
        body: dict[str, Any] | None = None,
        stream: bool = False,
    ) -> Any:
        """
        发一个请求。

        `stream=True` 时返回响应对象本身（调用方负责逐行读），
        否则返回解析后的 JSON。
        """
        url = f"{self.endpoint}{path}"
        data = None
        headers: dict[str, str] = {}

        if body is not None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
            headers["content-type"] = "application/json; charset=utf-8"
        headers["accept"] = "text/event-stream" if stream else "application/json"
        if self.api_key:
            headers["authorization"] = f"Bearer {self.api_key}"

        request = urllib.request.Request(
            url, data=data, headers=headers, method="POST" if data else "GET",
        )

        try:
            response = urllib.request.urlopen(request, timeout=self.timeout)
        except urllib.error.HTTPError as error:
            raw = error.read().decode("utf-8", errors="replace")
            try:
                payload = json.loads(raw)
            except json.JSONDecodeError:
                payload = None
            raise ApiError(error.code, payload, raw) from error
        except urllib.error.URLError as error:
            raise ApiError(0, None, f"无法连接 {url}：{error.reason}") from error

        if stream:
            return response

        with response:
            return json.loads(response.read())

    # ── 公开 API ──

    def models(self) -> list[dict[str, Any]]:
        """
        列出可用的模型（= 汇聚点）。

        返回完整对象（含 `id` / `name`），因为界面上显示的是 name，
        而请求里要填的是 id——两者不同，脚本要能同时给出。
        """
        payload = self._request("/models")
        return payload.get("data") or []

    def chat(
        self,
        prompt: str,
        *,
        system: str | None = None,
        temperature: float | None = None,
        max_tokens: int | None = None,
    ) -> str:
        """
        发一轮对话，返回助手的回答文本。

        `model` 填汇聚点 id。走统一接入点时它是**选路依据**（代理靠它决定走哪个
        汇聚点）；走显式路径时路径已经确定了汇聚点，这里填什么都会被忽略。
        """
        body: dict[str, Any] = {
            "model": self.model,
            "messages": self._messages(prompt, system),
            "stream": False,
        }
        if temperature is not None:
            body["temperature"] = temperature
        if max_tokens is not None:
            body["max_tokens"] = max_tokens

        payload = self._request("/chat/completions", body=body)
        choices = payload.get("choices") or []
        if not choices:
            raise ApiError(200, payload, f"响应里没有 choices：{json.dumps(payload)[:200]}")
        return (choices[0].get("message") or {}).get("content") or ""

    def chat_stream(
        self,
        prompt: str,
        *,
        system: str | None = None,
    ) -> Iterator[str]:
        """
        流式对话，逐个返回文本增量。

        代理的 SSE 用 `data: {json}` 帧 + `data: [DONE]` 结束，与 OpenAI 一致。
        这里只取 `choices[0].delta.content`；思考内容走 `reasoning_content`，
        这个示例不展示它。
        """
        body: dict[str, Any] = {
            "model": self.model,
            "messages": self._messages(prompt, system),
            "stream": True,
        }
        response = self._request("/chat/completions", body=body, stream=True)

        with response:
            for raw in response:
                line = raw.decode("utf-8", errors="replace").rstrip("\r\n")
                if not line.startswith("data:"):
                    continue
                data = line[len("data:"):].strip()
                if data == "[DONE]":
                    return
                if not data:
                    continue
                try:
                    frame = json.loads(data)
                except json.JSONDecodeError:
                    continue
                # 代理在失败时会推一个带 error 的帧
                if isinstance(frame, dict) and "error" in frame:
                    raise ApiError(502, frame, json.dumps(frame, ensure_ascii=False))
                for choice in frame.get("choices") or []:
                    piece = (choice.get("delta") or {}).get("content")
                    if isinstance(piece, str) and piece:
                        yield piece

    @staticmethod
    def _messages(prompt: str, system: str | None) -> list[dict[str, str]]:
        """拼消息数组。"""
        messages: list[dict[str, str]] = []
        if system:
            messages.append({"role": "system", "content": system})
        messages.append({"role": "user", "content": prompt})
        return messages


# ── 从管理接口自动读取配置 ────────────────────────────────────────────────────


def read_admin_list(base_url: str, timeout: float = 15.0) -> dict[str, Any] | None:
    """
    读 `/api/admin/list`。

    管理接口不鉴权（服务只绑回环地址），所以这不需要任何凭据。
    读不到返回 None，由调用方决定是否报错。
    """
    url = f"{base_url.rstrip('/')}/api/admin/list"
    try:
        with urllib.request.urlopen(urllib.request.Request(url), timeout=timeout) as response:
            payload = json.loads(response.read())
    except (urllib.error.URLError, urllib.error.HTTPError, json.JSONDecodeError):
        return None
    data = payload.get("data") if isinstance(payload, dict) else None
    return data if isinstance(data, dict) else None


def discover_key(base_url: str, timeout: float = 15.0) -> tuple[str | None, str]:
    """
    读出**服务级** API Key（所有汇聚点共用那一把）。

    新版本的 `/api/admin/list` 在顶层给 `apiKey`。老版本只有每个汇聚点各自的
    `agg-…`，那种情况退回读第一个——脚本仍能跑，只是用的是旧机制。

    @returns (key, 来源说明)
    """
    data = read_admin_list(base_url, timeout)
    if data is None:
        return None, '管理接口不可读'

    shared = data.get("apiKey")
    if isinstance(shared, str) and shared != "":
        return shared, '统一 key（/api/admin/list 顶层）'

    for entry in data.get("aggregates") or []:
        legacy = entry.get("apiKey")
        if isinstance(legacy, str) and legacy != "":
            return legacy, f'旧版 per-aggregate key（{entry.get("id")}）'
    return None, '管理接口里没有可用的 key'


def discover_models(base_url: str, timeout: float = 15.0) -> list[dict[str, Any]]:
    """列出所有启用的汇聚点（id + name）。"""
    data = read_admin_list(base_url, timeout)
    if data is None:
        return []
    return [
        {"id": entry.get("id"), "name": entry.get("name") or entry.get("id")}
        for entry in data.get("aggregates") or []
        if entry.get("enabled") is not False
    ]


def discover_decisions(base_url: str, model: str, limit: int = 20) -> list[dict[str, Any]]:
    """
    读代理的选路日志，用来观察实际落在了哪个成员。

    这是诊断用的：普通客户端不需要它。
    """
    url = f"{base_url.rstrip('/')}/admin/decisions"
    try:
        with urllib.request.urlopen(urllib.request.Request(url), timeout=15) as response:
            payload = json.loads(response.read())
    except (urllib.error.URLError, urllib.error.HTTPError, json.JSONDecodeError):
        return []

    rows = payload.get("data") or []
    mine = [
        row for row in rows
        if row.get("aggregateId") == model or row.get("groupId") == model
    ]
    return mine[:limit]


# ── 命令行 ────────────────────────────────────────────────────────────────────


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="用 HTTP 访问汇聚点的示例客户端",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__,
    )
    parser.add_argument("--base-url", default=DEFAULT_BASE_URL, help="代理地址（默认 %(default)s）")
    parser.add_argument("--model", default=None,
                        help="汇聚点 id（客户端填的 model）；省略则取第一个启用的")
    parser.add_argument("--key", default=None, help="API Key；省略则自动从管理接口读取")
    parser.add_argument("--explicit-path", action="store_true",
                        help="走 /agg/<id>/v1 显式路径，而不是统一的 /v1")
    parser.add_argument("--prompt", default="用一句话说明你是谁", help="要问的问题")
    parser.add_argument("--system", default=None, help="system 提示词")
    parser.add_argument("--stream", action="store_true", help="用流式输出")
    parser.add_argument("--rounds", type=int, default=1, help="连发几次（默认 1）")
    parser.add_argument("--timeout", type=float, default=180.0, help="单次超时秒数")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)

    # 1. 定 key：命令行 > 管理接口
    if args.key:
        key, source = args.key, '命令行 --key'
    else:
        key, source = discover_key(args.base_url)
    if not key:
        print(f"✗ 拿不到 API Key：{source}", file=sys.stderr)
        print("  确认服务在跑，或显式传 --key", file=sys.stderr)
        return 1

    # 2. 定 model：命令行 > 第一个启用的汇聚点
    available = discover_models(args.base_url)
    if args.model:
        model = args.model
    elif available:
        model = available[0]["id"]
    else:
        print("✗ 服务里没有任何启用的汇聚点，先在配置页建一个", file=sys.stderr)
        return 1

    client = AggregateClient(
        base_url=args.base_url,
        api_key=key,
        model=model,
        explicit_path=args.explicit_path,
        timeout=args.timeout,
    )

    display = next((m["name"] for m in available if m["id"] == model), model)
    print("─" * 62)
    print(f"  BaseUrl   {client.endpoint}")
    print(f"  API Key   {key[:12]}…{key[-6:]}（来自{source}）")
    print(f"  model     {model}" + (f"  （名称：{display}）" if display != model else ""))
    print("─" * 62)

    # 3. 确认模型清单
    try:
        rows = client.models()
        ids = [row.get("id") for row in rows]
        print(f"  可用模型  {', '.join(str(i) for i in ids)}")
        if model not in ids:
            print(f"  ⚠ 「{model}」不在清单里，请求可能会失败", file=sys.stderr)
    except ApiError as error:
        print(f"  ✗ 读取模型清单失败：{error.message}", file=sys.stderr)
        return 1
    print()

    # 4. 提问
    failures = 0
    for round_index in range(max(1, args.rounds)):
        label = f"第 {round_index + 1} 次" if args.rounds > 1 else "提问"
        print(f"[{label}] {args.prompt}")

        started = time.monotonic()
        try:
            if args.stream:
                print("回答：", end="", flush=True)
                chunks: list[str] = []
                for piece in client.chat_stream(args.prompt, system=args.system):
                    print(piece, end="", flush=True)
                    chunks.append(piece)
                print()
                answer = "".join(chunks)
            else:
                answer = client.chat(args.prompt, system=args.system)
                print(f"回答：{answer.strip()}")
        except ApiError as error:
            failures += 1
            print(f"  ✗ 失败（HTTP {error.status}）：{error.message}", file=sys.stderr)
            continue

        elapsed = time.monotonic() - started
        print(f"     耗时 {elapsed:.2f}s，{len(answer)} 字")

        # 5. 从选路日志看这次落在哪个成员上（只有连发多次才显示）
        if args.rounds > 1:
            decisions = discover_decisions(args.base_url, model)
            if decisions:
                latest = decisions[0]
                print(f"     成员 {latest.get('provider')}/{latest.get('model')}")
        print()

    # 6. 汇总
    if args.rounds > 1:
        decisions = discover_decisions(args.base_url, model, limit=args.rounds * 3)
        picked = [
            f"{row.get('provider')}/{row.get('model')}"
            for row in decisions
            if row.get("provider")
        ]
        if picked:
            print("─" * 62)
            print("最近选路（粘滞时应始终是同一个）：")
            for item in dict.fromkeys(picked):
                count = picked.count(item)
                print(f"  {item}  ×{count}")

    if failures:
        print(f"\n{failures} 次失败", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
