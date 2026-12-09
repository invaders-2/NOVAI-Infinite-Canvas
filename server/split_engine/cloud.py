from __future__ import annotations

"""图层拆解的云端调用：积分模式走网关（begin → 子调用带头 → finish），自带 Key 走本机配置。

契约见 _verification-split-bundle-1209/接口.md（网关 v1209）：
- POST {gateway}/v1/split/begin   {width,height,text,fill,fill_ratio,prompt}
  → {bundle_id, vision_model, fill_model, fill, fill_degraded, expires_at}
- POST {gateway}/v1/chat/completions（识别）与 /v1/images/edits（云端补全）都带
  X-NOVAI-Split-Bundle: <bundle_id>，model 必须用 begin 返回的；
- POST {gateway}/v1/split/finish  {bundle_id}，幂等，成功失败都要调。
- GET  {gateway}/v1/split/quote?resolution=1K|2K&width=&height=&text=
  → {credits_typical, credits_reserve}，只读、不建单，和 begin 同一套算法求值。

错误口径：begin 402 → 积分不足（不发起任何一步）；begin 404 → 老网关没有拆解接口，
退回逐步普通调用（不带头）；其余错误带中文原因抛给上层，由 pipeline 写进 warnings。

密钥只从现有配置/环境读：令牌走 server.cloud.account，自带 Key 走 SPLIT_VISION_*，
从不打印、从不进响应。
"""

import base64
import binascii
import io
import logging
from typing import Any, Dict, List, Optional

import requests

from . import config

logger = logging.getLogger("novai.split")

BEGIN_PATH = "/v1/split/begin"
FINISH_PATH = "/v1/split/finish"
QUOTE_PATH = "/v1/split/quote"
CHAT_PATH = "/v1/chat/completions"
EDITS_PATH = "/v1/images/edits"
BUNDLE_HEADER = "X-NOVAI-Split-Bundle"
BEGIN_TIMEOUT = 20
CHAT_TIMEOUT = 120
EDITS_TIMEOUT = 180
FINISH_TIMEOUT = 10
MSG_INSUFFICIENT = "积分不足，请在「我的 → NOVAI 积分」充值后重试"


class SplitCloudError(Exception):
    def __init__(self, status: int, code: str, message: str, extra: Optional[Dict[str, Any]] = None):
        super().__init__(message)
        self.status = int(status)
        self.code = str(code or "cloud_error")
        self.message = str(message or "")
        self.extra = dict(extra or {})


def _account():
    from server.cloud import account

    return account


def credits_mode() -> bool:
    try:
        return bool(_account().is_credits_mode())
    except Exception:  # noqa: BLE001 - 账号模块异常按未登录处理
        return False


def credits_ready() -> bool:
    if not credits_mode():
        return False
    try:
        return bool(_account().token()) and bool(_account().gateway_base_url())
    except Exception:  # noqa: BLE001
        return False


def _gateway() -> str:
    return str(_account().gateway_base_url() or "").rstrip("/")


def _token() -> str:
    return str(_account().token() or "")


def gateway_base_url() -> str:
    """云端分层要自己拼上游地址（走网关时）用的公开入口。"""
    try:
        return _gateway()
    except Exception:  # noqa: BLE001
        return ""


def gateway_token() -> str:
    try:
        return _token()
    except Exception:  # noqa: BLE001
        return ""


def join_url(base: str, path: str) -> str:
    base = str(base or "").rstrip("/")
    if not base:
        return ""
    if base.endswith("/v1") and path.startswith("/v1/"):
        return base + path[len("/v1"):]
    return base + path


def _auth_headers(token: str = "") -> Dict[str, str]:
    headers = {"Accept": "application/json", "Content-Type": "application/json"}
    token = str(token or "").strip()
    if token:
        headers["Authorization"] = "Bearer " + token
    return headers


def _error_text(payload: Any) -> str:
    if isinstance(payload, dict):
        error = payload.get("error")
        if isinstance(error, dict) and error.get("message"):
            return str(error["message"])[:300]
        if payload.get("message"):
            return str(payload["message"])[:300]
        if payload.get("detail"):
            return str(payload["detail"])[:300]
    return ""


def _json(response) -> Any:
    try:
        return response.json()
    except ValueError:
        return {}


def _safe_json(response) -> Dict[str, Any]:
    data = _json(response)
    return data if isinstance(data, dict) else {}


def _split_error(status: int, payload: Any, fallback: str) -> SplitCloudError:
    detail = _error_text(payload) or fallback
    data = payload if isinstance(payload, dict) else {}
    code = str(data.get("code") or "")
    if status == 402:
        extra = {"recharge_required": True}
        for key in ("estimate", "balance"):
            value = data.get(key)
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                extra[key] = float(value)
        text = detail if detail else MSG_INSUFFICIENT
        if not detail:
            if "estimate" in extra and "balance" in extra:
                text = "%s：本次需要 %s 积分，当前余额 %s 积分" % (
                    MSG_INSUFFICIENT, extra["estimate"], extra["balance"])
            elif "balance" in extra:
                text = "%s：当前余额 %s 积分" % (MSG_INSUFFICIENT, extra["balance"])
        return SplitCloudError(402, code or "INSUFFICIENT_CREDITS", text, extra)
    if status == 401:
        return SplitCloudError(401, code or "CLOUD_SESSION_EXPIRED", "登录已过期，请重新登录 NOVAI 账号")
    if status == 404:
        return SplitCloudError(404, code or "cloud_not_found", detail or "NOVAI 云服务没有这个接口")
    return SplitCloudError(status or 502, code or "cloud_error", detail or "NOVAI 云服务暂时不可用，请稍后重试")


def begin_split(
    width: int,
    height: int,
    text: bool,
    fill: str,
    fill_ratio: float,
    prompt: str = "",
    model: str = "",
    resolution: str = "",
    layers_cap: int = 0,
    engine: str = "",
) -> Optional[Dict[str, Any]]:
    """建拆解单。返回 None = 网关还没上新接口（404），调用方退回普通调用。"""
    base = _gateway()
    token = _token()
    if not base or not token:
        raise SplitCloudError(401, "CLOUD_NOT_LOGGED_IN", "还没有登录 NOVAI 账号")
    body: Dict[str, Any] = {
        "width": int(width),
        "height": int(height),
        "text": bool(text),
        "fill": "cloud" if fill == "cloud" else "local",
        "fill_ratio": round(max(0.0, min(1.0, float(fill_ratio))), 4),
        "prompt": (prompt or "")[:2000],
    }
    # 云端分层（网关同批在改）：带上模型/档位/层数上限，老网关忽略多余字段
    if model:
        body["model"] = str(model)[:80]
    if resolution:
        body["resolution"] = str(resolution)[:8]
    if layers_cap:
        body["layers_cap"] = int(layers_cap)
    if engine:
        body["engine"] = str(engine)[:32]
    try:
        response = requests.post(
            join_url(base, BEGIN_PATH),
            headers=_auth_headers(token),
            json=body,
            timeout=BEGIN_TIMEOUT,
        )
    except requests.RequestException as exc:
        raise SplitCloudError(503, "cloud_unreachable", "连不上 NOVAI 云服务（%s）" % type(exc).__name__)
    payload = _safe_json(response)
    if response.status_code == 404:
        return None
    if response.status_code >= 400:
        raise _split_error(response.status_code, payload, "NOVAI 云服务暂时不可用，请稍后重试")
    bundle_id = str(payload.get("bundle_id") or "").strip()
    if not bundle_id:
        raise SplitCloudError(502, "split_bundle_invalid", "NOVAI 云服务没有返回拆解单号")
    result = {
        "bundle_id": bundle_id,
        "vision_model": str(payload.get("vision_model") or "").strip(),
        "fill_model": str(payload.get("fill_model") or "").strip(),
        "fill": str(payload.get("fill") or body["fill"]).strip(),
        "fill_degraded": bool(payload.get("fill_degraded")),
        "expires_at": payload.get("expires_at") or 0,
    }
    # 报价相关字段原样带回：网关给多少信多少，拿不到再由调用方按公式估算
    for key in ("credits", "reserve", "estimate", "price", "unit_price"):
        value = payload.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            result[key] = value
    return result


def quote_split(
    width: int,
    height: int,
    text: bool,
    model: str,
    resolution: str,
    layers_cap: int,
) -> Optional[Dict[str, Any]]:
    """问网关这次拆分要多少积分（只读）。

    返回 {"credits": 典型「约 N 积分」, "reserve": 「需余额 ≥ M 积分」}；
    老网关没有这个接口（404）→ None，调用方只显示「拆分」，不自己估数。
    """
    base = _gateway()
    token = _token()
    if not base or not token:
        return None
    params = {
        "width": int(width),
        "height": int(height),
        "text": "1" if text else "0",
        "resolution": str(resolution or "")[:8],
        "engine": "cloud-layers",
    }
    try:
        response = requests.get(join_url(base, QUOTE_PATH), headers=_auth_headers(token),
                                params=params, timeout=BEGIN_TIMEOUT)
    except requests.RequestException:
        return None
    if response.status_code >= 400:
        return None
    payload = _safe_json(response)
    if not payload:
        return None
    result: Dict[str, Any] = {}
    for key, source in (("credits", "credits_typical"), ("reserve", "credits_reserve")):
        value = payload.get(source)
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            result[key] = int(round(float(value)))
    # 还没升到新版报价接口的老网关只回 credits / reserve，照读不报错
    for key in ("credits", "reserve"):
        if key in result:
            continue
        value = payload.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            result[key] = int(round(float(value)))
    return result or None


def finish_split(bundle_id: str) -> None:
    """结束拆解单（幂等）。失败只记日志：网关 30 分钟自动过期，不能影响已出结果。"""
    bundle_id = str(bundle_id or "").strip()
    if not bundle_id:
        return
    base = _gateway()
    token = _token()
    if not base or not token:
        return
    try:
        requests.post(
            join_url(base, FINISH_PATH),
            headers=_auth_headers(token),
            json={"bundle_id": bundle_id},
            timeout=FINISH_TIMEOUT,
        )
    except requests.RequestException as exc:
        logger.info("拆解单 finish 没发出去（%s），等网关自动过期", type(exc).__name__)


def chat_completion(
    model: str,
    messages: List[Dict[str, Any]],
    bundle_id: str = "",
    max_tokens: int = 2000,
    gateway: Optional[bool] = None,
) -> str:
    """识别：积分模式走网关（带 bundle 头），自带 Key 走本机配置（不带头）。

    gateway=None 时按 bundle_id 推断（有单号就是积分模式）；begin 404 退回普通调用时
    bundle_id 为空但仍要走网关 + 账号令牌（gateway=True），不能掉到自带 Key 配置。"""
    use_gateway = bool(bundle_id) if gateway is None else bool(gateway)
    if use_gateway:
        base = _gateway()
        token = _token()
        headers = _auth_headers(token)
        if bundle_id:
            headers[BUNDLE_HEADER] = bundle_id
        url = join_url(base, CHAT_PATH)
    else:
        cfg = config.vision_config()
        base = str(cfg["base_url"] or "").rstrip("/")
        if not (base and cfg["api_key"] and model):
            raise SplitCloudError(400, "vision_not_configured", "没有配置可用的识别模型")
        url = base + "/chat/completions"
        headers = _auth_headers(str(cfg["api_key"]))
        try:
            from server import upstream_user

            headers = upstream_user.apply_upstream_user_header(headers, url)
        except Exception:  # noqa: BLE001 - 可选模块缺失不影响调用
            pass
    if not url:
        raise SplitCloudError(503, "cloud_unreachable", "连不上 NOVAI 云服务")
    body = {
        "model": model,
        "temperature": 0.2,
        "stream": False,
        "max_tokens": int(max_tokens),
        "response_format": {"type": "json_object"},
        "messages": messages,
    }
    try:
        response = requests.post(url, headers=headers, json=body, timeout=CHAT_TIMEOUT)
    except requests.RequestException as exc:
        raise SplitCloudError(503, "cloud_unreachable", "连不上识别服务（%s）" % type(exc).__name__)
    payload = _safe_json(response)
    if response.status_code >= 400:
        raise _split_error(response.status_code, payload, "识别服务返回了错误")
    try:
        content = payload["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError):
        raise SplitCloudError(502, "vision_bad_response", "识别服务没有返回内容")
    if isinstance(content, list):
        content = "".join(str(part.get("text") or "") for part in content if isinstance(part, dict))
    content = str(content or "").strip()
    if not content:
        raise SplitCloudError(502, "vision_empty", "识别服务返回了空内容")
    return content


def _decode_image(data: Dict[str, Any]) -> Optional[bytes]:
    raw_b64 = data.get("b64_json") or data.get("b64")
    if raw_b64:
        try:
            return base64.b64decode(str(raw_b64))
        except (binascii.Error, ValueError):
            return None
    url = str(data.get("url") or "").strip()
    if not url:
        return None
    if url.startswith("data:"):
        try:
            return base64.b64decode(url.split(",", 1)[-1])
        except (binascii.Error, ValueError):
            return None
    if not (url.startswith("http://") or url.startswith("https://")):
        return None
    try:
        response = requests.get(url, timeout=EDITS_TIMEOUT)
    except requests.RequestException:
        return None
    if response.status_code >= 400:
        return None
    return response.content or None


def image_edit(
    model: str,
    prompt: str,
    size: str,
    image: str,
    bundle_id: str = "",
    mask: Optional[str] = None,
    gateway: Optional[bool] = None,
) -> bytes:
    """云端高清补全：积分模式带 bundle 头走网关，自带 Key 走 SPLIT_FILL_*。"""
    use_gateway = bool(bundle_id) if gateway is None else bool(gateway)
    if use_gateway:
        base = _gateway()
        token = _token()
        headers = _auth_headers(token)
        if bundle_id:
            headers[BUNDLE_HEADER] = bundle_id
        url = join_url(base, EDITS_PATH)
    else:
        cfg = config.fill_config()
        base = str(cfg["base_url"] or "").rstrip("/")
        if not (base and cfg["api_key"]):
            raise SplitCloudError(400, "fill_not_configured", "没有配置可用的图片编辑模型")
        url = base + "/images/edits" if base.endswith("/v1") else base + "/v1/images/edits"
        headers = _auth_headers(str(cfg["api_key"]))
    body: Dict[str, Any] = {"model": model, "prompt": prompt, "size": size, "image": image}
    if mask:
        body["mask"] = mask
    try:
        response = requests.post(url, headers=headers, json=body, timeout=EDITS_TIMEOUT)
    except requests.RequestException as exc:
        raise SplitCloudError(503, "cloud_unreachable", "连不上图片编辑服务（%s）" % type(exc).__name__)
    payload = _safe_json(response)
    if response.status_code >= 400:
        raise _split_error(response.status_code, payload, "图片编辑服务返回了错误")
    items = payload.get("data")
    if isinstance(items, list) and items:
        data = items[0] if isinstance(items[0], dict) else {}
        raw = _decode_image(data)
        if raw:
            return raw
    raise SplitCloudError(502, "fill_bad_response", "图片编辑服务没有返回图片")


def self_key_fill_ready() -> bool:
    """自带 Key 模式有没有可用的图片编辑模型（没配就只跑本地）。"""
    cfg = config.fill_config()
    return bool(cfg["base_url"] and cfg["api_key"] and cfg["model"])


def self_key_vision_ready() -> bool:
    return bool(config.vision_ready())