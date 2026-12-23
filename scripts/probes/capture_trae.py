"""mitmproxy addon: 只记录 Trae 官方客户端域名请求/响应概要，写入 JSONL。

用法:
  mitmdump -s capture_trae.py --listen-host 127.0.0.1 --listen-port 8899
环境变量:
  TRAE_CAPTURE  输出文件（默认 logs/trae-capture.jsonl）
  TRAE_CAPTURE_KEYWORDS  JSON 数组，额外主机关键字（默认匹配 trae/mchost/coreva/coresg）
"""
import json
import os
import re
import time

OUT = os.environ.get(
    "TRAE_CAPTURE",
    r"C:\opt\workstations\project\web\RelayGate\logs\trae-capture.jsonl",
)
_H = os.path.join(os.path.dirname(OUT), "_headers-to-capture.txt")
EXTRA = os.environ.get("TRAE_CAPTURE_KEYWORDS", "")
KEYWORDS = ["trae", "mchost", "coreva", "coresg"]
if EXTRA:
    try:
        KEYWORDS += [k for k in json.loads(EXTRA) if k]
    except Exception:
        pass

MASK_HEADERS = {"authorization", "cookie", "set-cookie", "x-ide-token", "x-cloudide-token"}
SECRET_RE = re.compile(
    r'"(token|access_token|refresh_token|accessToken|refreshToken|authorization|password|secret)"\s*:\s*"[^"]*"',
    re.I,
)


def _mask(name, value):
    low = name.lower()
    if low in ("authorization", "x-ide-token", "x-cloudide-token"):
        return value[:22] + "…(len=%d)" % len(value)
    if low in ("cookie", "set-cookie"):
        return "(%d chars)" % len(value)
    return value


def _record(row):
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(row, ensure_ascii=False) + "\n")


def _hit(host):
    h = (host or "").lower()
    return any(k.lower() in h for k in KEYWORDS)


def request(flow):
    # 每类请求只记录一次头集合，避免重复噪声（按 path 归档到单独文件便于查看）
    host = flow.request.host or ""
    if not _hit(host):
        return
    try:
        with open(_H, "a", encoding="utf-8") as fh:
            fh.write(json.dumps({
                "ts": round(time.time(), 3),
                "host": host,
                "path": flow.request.path,
                "headers": {k: _mask(k, v) for k, v in flow.request.headers.items()},
            }, ensure_ascii=False) + "\n")
    except Exception:
        pass


def response(flow):
    host = flow.request.host or ""
    if not _hit(host):
        return
    req = flow.request
    body = req.get_content()
    text = body.decode("utf-8", "replace") if body else ""
    if SECRET_RE.search(text):
        text = SECRET_RE.sub(r'"\1":"***"', text)
    resp = flow.response
    rbody = resp.get_content()
    rtext = rbody.decode("utf-8", "replace") if rbody else ""
    # SSE 流式响应保留前 12KB（含 error 事件头）
    _record({
        "ts": round(time.time(), 3),
        "host": host,
        "method": req.method,
        "scheme": req.scheme,
        "path": req.path,
        "req_headers": {k: _mask(k, v) for k, v in req.headers.items()},
        "req_body": text[:4000],
        "status": resp.status_code,
        "resp_headers": {k: _mask(k, v) for k, v in resp.headers.items()},
        "resp_body": rtext[:12000],
        "resp_len": len(rbody or b""),
        "req_len": len(body or b""),
    })
