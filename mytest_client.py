#!/usr/bin/env python3
"""
用 HTTP 访问 MyTest 汇聚点的客户端示例。

零依赖：只用 Python 标准库（urllib / json），不需要 pip install。

## 它演示什么

把「一个汇聚点」当成**一个普通的 OpenAI 兼容服务**来用。你的代码里只需要：

    base_url = http://127.0.0.1:18900/agg/Mytest/v1
    api_key  = agg-xK-hyPF9JowvclzMOl4tH0z8tCYc8NML
    model    = Mytest

背后是 buddy 与 qodercn 两个免费渠道在轮换，客户端完全无感——
渠道挂了、额度用完了，代理会自动换下一个，你这边仍然只看到一次成功的回答。

## 四种用法

    # 1. 最简：问一句，打印回答
    python mytest_client.py

    # 2. 自定义问题
    python mytest_client.py --prompt "用一句话解释什么是 DNS"

    # 3. 流式输出（逐字打印）
    python mytest_client.py --stream

    # 4. 连发多次，确认始终落在同一个成员上（粘滞，不是每请求轮换）
    python mytest_client.py --rounds 4

## 也能当模块用

    from mytest_client import MyTestClient

    client = MyTestClient()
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
# 这三个值就是配置页上那张卡片显示的三要素。换成你自己的即可。

DEFAULT_BASE_URL = "http://127.0.0.1:18900"
DEFAULT_AGGREGATE = "Mytest"

#: 从管理接口读不到 key 时用的兜底值。
#: 正常情况下脚本会自己从 /api/admin/list 读，不需要改这里。
DEFAULT_API_KEY = "agg-xK-hyPF9JowvclzMOl4tH0z8tCYc8NML"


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
class MyTestClient:
    """
    一个最小的 OpenAI 兼容客户端，固定访问某个汇聚点。

    只实现两个方法，因为这是「用起来」真正需要的全部：

      - `models()`    —— 看这个汇聚点对外是什么模型名
      - `chat()`      —— 发一轮对话，拿回答
      - `chat_stream()` —— 同上，但逐块返回

    Attributes:
        base_url: 代理根地址，例如 http://127.0.0.1:18900
        aggregate: 汇聚点 id（= 客户端填的 model 名）
        api_key: 该汇聚点的 API Key
        timeout: 单次请求超时秒数
    """

    base_url: str = DEFAULT_BASE_URL
    aggregate: str = DEFAULT_AGGREGATE
    api_key: str = DEFAULT_API_KEY
    timeout: float = 180.0

    # ── 内部 ──

    @property
    def endpoint(self) -> str:
        """这个汇聚点的 BaseUrl。"""
        return f"{self.base_url.rstrip('/')}/agg/{self.aggregate}/v1"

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
        if stream:
            headers["accept"] = "text/event-stream"
        else:
            headers["accept"] = "application/json"
        if self.api_key:
            headers["authorization"] = f"Bearer {self.api_key}"

        request = urllib.request.Request(url, data=data, headers=headers, method="POST" if data else "GET")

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

    def models(self) -> list[str]:
        """列出这个汇聚点对外暴露的模型名（正常情况下只有一个，就是它的 id）。"""
        payload = self._request("/models")
        return [item.get("id") for item in payload.get("data") or []]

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

        `model` 字段填汇聚点 id。实际上代理**以路径为准**——即使这里填了别的名字，
        也会走 `/agg/Mytest/` 对应的汇聚点。这么设计是为了防止「拿 A 的 key 用 B」。
        """
        body: dict[str, Any] = {
            "model": self.aggregate,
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
            "model": self.aggregate,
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


# ── 从管理接口自动读取 key ────────────────────────────────────────────────────


def discover_key(base_url: str, aggregate: str, timeout: float = 15.0) -> str | None:
    """
    从管理接口读出该汇聚点的 API Key。

    管理接口不鉴权（服务只绑回环地址），所以这不需要任何凭据。
    读不到就返回 None，由调用方决定退回默认值还是报错。
    """
    url = f"{base_url.rstrip('/')}/api/admin/list"
    try:
        with urllib.request.urlopen(urllib.request.Request(url), timeout=timeout) as response:
            payload = json.loads(response.read())
    except (urllib.error.URLError, urllib.error.HTTPError, json.JSONDecodeError):
        return None

    data = payload.get("data") if isinstance(payload, dict) else None
    for entry in (data or {}).get("aggregates") or []:
        if entry.get("id") == aggregate:
            return entry.get("apiKey")
    return None


def discover_decisions(base_url: str, aggregate: str, limit: int = 20) -> list[dict[str, Any]]:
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
        if row.get("aggregateId") == aggregate or row.get("groupId") == aggregate
    ]
    return mine[:limit]


# ── 命令行 ────────────────────────────────────────────────────────────────────


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="用 HTTP 访问 MyTest 汇聚点的示例客户端",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__,
    )
    parser.add_argument("--base-url", default=DEFAULT_BASE_URL, help="代理地址（默认 %(default)s）")
    parser.add_argument("--aggregate", default=DEFAULT_AGGREGATE, help="汇聚点 id（默认 %(default)s）")
    parser.add_argument("--key", default=None, help="API Key；省略则自动从管理接口读取")
    parser.add_argument("--prompt", default="用一句话说明你是谁", help="要问的问题")
    parser.add_argument("--system", default=None, help="system 提示词")
    parser.add_argument("--stream", action="store_true", help="用流式输出")
    parser.add_argument("--rounds", type=int, default=1, help="连发几次（默认 1）")
    parser.add_argument("--timeout", type=float, default=180.0, help="单次超时秒数")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)

    # 1. 定 key：命令行 > 管理接口 > 内置默认值
    key = args.key
    source = "命令行 --key"
    if not key:
        key = discover_key(args.base_url, args.aggregate)
        source = "管理接口 /api/admin/list"
    if not key:
        key = DEFAULT_API_KEY
        source = "脚本内置默认值"

    client = MyTestClient(
        base_url=args.base_url,
        aggregate=args.aggregate,
        api_key=key,
        timeout=args.timeout,
    )

    print("─" * 62)
    print(f"  汇聚点    {client.aggregate}")
    print(f"  BaseUrl   {client.endpoint}")
    print(f"  API Key   {key[:12]}…{key[-6:]}（来自{source}）")
    print("─" * 62)

    # 2. 确认模型名
    try:
        names = client.models()
        print(f"  模型名    {', '.join(str(n) for n in names)}")
    except ApiError as error:
        print(f"  ✗ 读取模型清单失败：{error.message}", file=sys.stderr)
        return 1
    print()

    # 3. 提问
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

        # 4. 从选路日志看这次落在哪个成员上（只有连发多次才显示）
        if args.rounds > 1:
            decisions = discover_decisions(args.base_url, args.aggregate)
            if decisions:
                latest = decisions[0]
                print(f"     成员 {latest.get('provider')}/{latest.get('model')}")
        print()

    # 5. 汇总
    if args.rounds > 1:
        decisions = discover_decisions(args.base_url, args.aggregate, limit=args.rounds * 3)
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
