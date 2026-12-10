from __future__ import annotations

"""APIMart 云端分层调用（gemini-nano-banana-3 原生 layer_decomposition）。

实测口径见 _verification-split-cloud-1209/第0节-实测.md：
- 一次 POST /v1/images/generations（model=gemini-nano-banana-3、image_urls=[参考图]、
  layer_decomposition=true、resolution=1K|2K、n=1、nsfw_check=true）→ task_id；
- GET /v1/tasks/{id} 轮询到 completed；data.result.images[] 第 1 张是不透明背景，
  之后每张是与原画布同尺寸、带 alpha、已对齐的前景 PNG（位移 0px）；
- 接口也接受 data URI（≤20MB/张），没有公网 URL 时直接发 data URI；
- 上游若以 400 拒绝 layer_decomposition，自动退回 B（背景/主体/文字三次固定调用）。

同一套代码也用于积分模式：base_url 换成网关、请求带 X-NOVAI-Split-Bundle 头，
路径与提交/轮询形状不变（网关同批在改）。
"""

import logging
import threading
import time
from typing import Any, Callable, Dict, List, Optional, Sequence

import requests

logger = logging.getLogger("novai.split")

GENERATIONS_PATH = "/v1/images/generations"
TASKS_PATH = "/v1/tasks/%s"
CANCEL_PATH = "/v1/tasks/%s/cancel"
BUNDLE_HEADER = "X-NOVAI-Split-Bundle"
SUBMIT_TIMEOUT = 120
POLL_TIMEOUT_SECONDS = 60
DOWNLOAD_TIMEOUT = 180
POLL_SLICE = 0.2

SUCCEEDED = {"completed", "succeeded", "success", "finished", "done", "ready"}
FAILED = {"failed", "error", "cancelled", "canceled", "timeout", "expired"}

# 官方口径（Google AI Studio 文档 Layer decomposition + APIMart gemini-nano-banana-3：
# https://aistudio.google.com/docs/image-generation#layer-decomposition 与
# https://docs.apimart.ai/en/api-reference/images/gemini-nano-banana-3/generation）：
#   第 0 张 = 抹掉主体与文字后补全的不透明背景，之后每张 = 同画布对齐、原位置原尺寸的透明前景；
#   分层模式下 thinking_level 默认就是 high，background 必须省略，分辨率只收 1K/2K。
# 官方提示词是逐个点名要拆的元素；我们不知道用户图里有什么，所以保留它的句式与要求，
# 把「点名」换成通用的主体/物件/文字块三类，避免写死在某个具体场景上。
NATIVE_PROMPT = (
    "Decompose this image into separate full-canvas registered layers, keeping every element "
    "at its EXACT original pixel coordinates and scale (do not re-center, enlarge or crop any layer): "
    "(1) the clean, fully inpainted background with all foreground subjects and text removed, "
    "(2) each foreground subject, prop and graphic element isolated at its exact original position "
    "and size on a transparent background, and (3) each text block isolated at its exact original "
    "position and size on a transparent background. Return one layer per subject, prop or text block "
    "— never split a single object or a single text block across layers — and do not add, redraw "
    "or beauty-retouch anything that is not in the original image. "
    "Text belongs only in its own text layer: if typography is printed on or crosses a subject "
    "(clothing, a face, a product), still return all of it as a separate text layer, keep the subject "
    "layer free of text pixels, and inpaint what the text covered."
)
FALLBACK_PROMPTS = {
    "background": "移除画面里的所有主体和文字，补全背景，保持画面风格、光影、透视一致，不要新增文字或物体。",
    "subject": "只保留画面里的主体（人物/商品），其余全部透明；主体像素和位置不要改，不要重画。",
    "text": "只保留画面里的文字，其余全部透明；文字像素和位置不要改，不要重绘。",
}
FALLBACK_STEPS = ("background", "subject", "text")


class UpstreamError(Exception):
    """上游错误：status 是 HTTP 码（本地判定的错误用 4xx/5xx 语义填），code 给前端看。"""

    def __init__(self, status: int, code: str, message: str, extra: Optional[Dict[str, Any]] = None):
        super().__init__(message)
        self.status = int(status or 0)
        self.code = str(code or "upstream_error")
        self.message = str(message or "")
        self.extra = dict(extra or {})

    @property
    def rejected(self) -> bool:
        """参数被上游拒绝（400/422）：调用方才允许退到 B 方案。"""
        return self.status in (400, 422)


def join_url(base: str, path: str) -> str:
    base = str(base or "").rstrip("/")
    if not base:
        return ""
    if base.endswith("/v1") and path.startswith("/v1/"):
        return base + path[len("/v1"):]
    return base + path


def _error_text(payload: Any) -> str:
    if isinstance(payload, dict):
        error = payload.get("error")
        if isinstance(error, dict) and error.get("message"):
            return str(error["message"])[:300]
        if isinstance(error, str) and error:
            return error[:300]
        for key in ("message", "detail", "msg"):
            if payload.get(key):
                return str(payload[key])[:300]
    return ""


def _json(response) -> Dict[str, Any]:
    try:
        data = response.json()
    except ValueError:
        return {}
    return data if isinstance(data, dict) else {}


def _as_number(value) -> Optional[float]:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value)
    try:
        return float(str(value))
    except (TypeError, ValueError):
        return None


def _image_refs(data: Dict[str, Any]) -> List[str]:
    """data.result.images[] → url 列表（兼容 images 在顶层、url 是字符串或数组）。"""
    result = data.get("result")
    result = result if isinstance(result, dict) else {}
    images = result.get("images")
    if not isinstance(images, list):
        images = data.get("images")
    urls: List[str] = []
    for item in images or []:
        if isinstance(item, str):
            urls.append(item)
            continue
        if not isinstance(item, dict):
            continue
        raw = item.get("url")
        if isinstance(raw, str) and raw:
            urls.append(raw)
        elif isinstance(raw, list):
            urls.extend(str(part) for part in raw if isinstance(part, str) and part)
    return urls


def _image_names(data: Dict[str, Any]) -> List[str]:
    """data.result.images[] 里模型给的图层名（name/label），与 images 等长（没有就是空串）。"""
    result = data.get("result")
    result = result if isinstance(result, dict) else {}
    images = result.get("images")
    if not isinstance(images, list):
        images = data.get("images")
    names: List[str] = []
    for item in images or []:
        if isinstance(item, dict):
            names.append(str(item.get("name") or item.get("label") or "").strip()[:64])
        else:
            names.append("")
    return names


def normalize_task(payload: Dict[str, Any]) -> Dict[str, Any]:
    data = payload.get("data")
    data = data if isinstance(data, dict) else {}
    status = str(data.get("status") or payload.get("status") or "").lower()
    error = data.get("error") if data.get("error") is not None else payload.get("error")
    message = _error_text({"error": error}) if isinstance(error, (dict, str)) else ""
    return {
        "status": status,
        "images": _image_refs(data) or _image_refs(payload),
        "names": _image_names(data) or _image_names(payload),
        "cost": _as_number(data.get("cost")) if data.get("cost") is not None else _as_number(payload.get("cost")),
        "message": message or str(data.get("message") or "")[:300],
        "progress": _as_number(data.get("progress")),
    }


class Client:
    """一个上游连接：自带 Key 直连 APIMart，或积分模式经网关（带 bundle 头）。"""

    def __init__(
        self,
        base_url: str,
        api_key: str = "",
        bundle_id: str = "",
        session: Optional[requests.Session] = None,
        gateway: bool = False,
    ):
        self.base_url = str(base_url or "").rstrip("/")
        self.api_key = str(api_key or "")
        self.bundle_id = str(bundle_id or "")
        self.gateway = bool(gateway)
        self._session = session or requests.Session()

    def headers(self) -> Dict[str, str]:
        headers = {"Accept": "application/json", "Content-Type": "application/json"}
        if self.bundle_id:
            headers[BUNDLE_HEADER] = self.bundle_id
        if self.api_key:
            headers["Authorization"] = "Bearer " + self.api_key
        return headers

    def url(self, path: str) -> str:
        return join_url(self.base_url, path)

    def submit(self, body: Dict[str, Any]) -> str:
        url = self.url(GENERATIONS_PATH)
        if not url:
            raise UpstreamError(503, "split_upstream_missing", "没有可用的云端拆分地址")
        try:
            response = self._session.post(url, headers=self.headers(), json=body, timeout=SUBMIT_TIMEOUT)
        except requests.RequestException as exc:
            raise UpstreamError(503, "split_upstream_unreachable",
                                "连不上拆分服务（%s）" % type(exc).__name__) from exc
        payload = _json(response)
        if response.status_code >= 400:
            detail = _error_text(payload) or "拆分服务返回了错误（HTTP %d）" % response.status_code
            code = str(payload.get("code") or ("split_rejected" if response.status_code in (400, 422)
                                              else "split_upstream_error"))
            raise UpstreamError(response.status_code, code, detail)
        items = payload.get("data")
        task_id = ""
        if isinstance(items, list) and items:
            first = items[0]
            if isinstance(first, dict):
                task_id = str(first.get("task_id") or first.get("id") or "").strip()
        if not task_id and isinstance(payload.get("data"), dict):
            task_id = str(payload["data"].get("task_id") or "").strip()
        if not task_id:
            raise UpstreamError(502, "split_task_missing", "拆分服务没有返回任务号")
        return task_id

    def fetch(self, task_id: str) -> Dict[str, Any]:
        url = self.url(TASKS_PATH % task_id)
        try:
            response = self._session.get(url, headers=self.headers(), timeout=POLL_TIMEOUT_SECONDS)
        except requests.RequestException as exc:
            raise UpstreamError(503, "split_upstream_unreachable",
                                "连不上拆分服务（%s）" % type(exc).__name__) from exc
        payload = _json(response)
        if response.status_code >= 400:
            detail = _error_text(payload) or "查询任务失败（HTTP %d）" % response.status_code
            raise UpstreamError(response.status_code, "split_task_query_failed", detail)
        return normalize_task(payload)

    def poll(
        self,
        task_id: str,
        interval: float,
        timeout_s: float,
        should_cancel: Optional[Callable[[], bool]] = None,
        on_tick: Optional[Callable[[Dict[str, Any], float], None]] = None,
    ) -> Dict[str, Any]:
        """轮询到终态。取消时立刻返回（不再发下一次查询），由调用方决定怎么收尾。"""
        started = time.time()
        last: Dict[str, Any] = {"status": "pending", "images": [], "cost": None, "message": ""}
        polls = 0
        while True:
            if should_cancel is not None and should_cancel():
                return {**last, "status": "cancelled", "cancelled": True, "elapsed": time.time() - started,
                        "polls": polls}
            last = self.fetch(task_id)
            polls += 1
            status = str(last.get("status") or "").lower()
            if on_tick is not None:
                on_tick(last, time.time() - started)
            if status in FAILED:
                return {**last, "failed": True, "elapsed": time.time() - started, "polls": polls}
            if status in SUCCEEDED or (not status and last.get("images")):
                return {**last, "elapsed": time.time() - started, "polls": polls}
            if time.time() - started >= timeout_s:
                return {**last, "status": "timeout", "failed": True,
                        "elapsed": time.time() - started, "polls": polls}
            waited = 0.0
            while waited < interval:
                if should_cancel is not None and should_cancel():
                    return {**last, "status": "cancelled", "cancelled": True,
                            "elapsed": time.time() - started, "polls": polls}
                time.sleep(min(POLL_SLICE, interval - waited))
                waited += min(POLL_SLICE, interval - waited)

    def download(self, url: str) -> bytes:
        url = str(url or "").strip()
        if not url:
            raise UpstreamError(502, "split_image_missing", "拆分服务没有返回图片地址")
        if url.startswith("data:"):
            import base64

            try:
                return base64.b64decode(url.split(",", 1)[-1])
            except (ValueError, TypeError) as exc:
                raise UpstreamError(502, "split_image_bad", "结果图片解码失败") from exc
        try:
            response = self._session.get(url, timeout=DOWNLOAD_TIMEOUT)
        except requests.RequestException as exc:
            raise UpstreamError(503, "split_download_failed",
                                "下载结果图片失败（%s）" % type(exc).__name__) from exc
        if response.status_code >= 400:
            raise UpstreamError(response.status_code, "split_download_failed",
                                "结果图片已过期或下载失败（HTTP %d）" % response.status_code)
        return response.content or b""

    def cancel(self, task_id: str) -> bool:
        """尽力取消上游任务（接口没有文档化的取消路径，失败只记日志，不影响本地收尾）。"""
        url = self.url(CANCEL_PATH % task_id)
        try:
            response = self._session.post(url, headers=self.headers(), json={}, timeout=15)
        except requests.RequestException as exc:
            logger.info("取消上游任务失败（%s）：%s", type(exc).__name__, task_id)
            return False
        return 200 <= response.status_code < 300


def native_body(model: str, data_uri: str, resolution: str, prompt: str = "",
                max_images: int = 0) -> Dict[str, Any]:
    text = NATIVE_PROMPT
    if max_images > 1:
        text += " Return at most %d images." % int(max_images)
    if prompt:
        text += " Additional requirement from the user: %s." % str(prompt)[:300]
    return {
        "model": model,
        "prompt": text,
        "image_urls": [data_uri],
        "layer_decomposition": True,
        "resolution": resolution,
        "n": 1,
        "nsfw_check": True,
    }


def fallback_body(step: str, model: str, data_uri: str, resolution: str) -> Dict[str, Any]:
    if step not in FALLBACK_PROMPTS:
        raise ValueError("未知的兜底步骤：%s" % step)
    body: Dict[str, Any] = {
        "model": model,
        "prompt": FALLBACK_PROMPTS[step],
        "image_urls": [data_uri],
        "size": "auto",
        "resolution": resolution,
        "n": 1,
        "nsfw_check": True,
    }
    if step == "background":
        body["background"] = "opaque"
    else:
        body["background"] = "transparent"
        body["output_format"] = "png"
    return body


def poll_many(
    tasks: Sequence[Dict[str, Any]],
    *,
    interval: float,
    timeout_s: float,
    should_cancel: Optional[Callable[[], bool]] = None,
) -> Dict[str, Dict[str, Any]]:
    """并发轮询多个任务（B 方案三次调用）：每个任务一条线程，取消时整组一起停。"""
    results: Dict[str, Dict[str, Any]] = {}
    lock = threading.Lock()

    def worker(entry: Dict[str, Any]) -> None:
        step = str(entry.get("step") or "")
        client: Client = entry["client"]
        task_id = str(entry.get("task_id") or "")
        try:
            result = client.poll(task_id, interval=interval, timeout_s=timeout_s, should_cancel=should_cancel)
        except UpstreamError as exc:
            result = {"status": "error", "failed": True, "message": exc.message, "images": [], "cost": None}
        with lock:
            results[step] = result

    threads = []
    for entry in tasks:
        thread = threading.Thread(target=worker, args=(entry,), name="split-poll-%s" % entry.get("step"), daemon=True)
        thread.start()
        threads.append(thread)
    for thread in threads:
        thread.join()
    return results
