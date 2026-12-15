#!/usr/bin/env python3
"""
Send alerts via Telegram Bot API using credentials from .env / environment.

Env vars:
  TELEGRAM_TOKEN    Bot token from @BotFather (required)
  TELEGRAM_CHAT_ID  Target chat id (required)

Usage:
  python3 scripts/send_telegram.py --subject "..." --body "..."
  python3 scripts/send_telegram.py --test
"""
import argparse
import json
import os
import sys
import urllib.request
from pathlib import Path

MAX_LEN = 4000


def load_dotenv_file(env_path: Path):
    if not env_path.exists():
        return
    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = val


def send_mail(subject: str, text_body: str, html_body: str = None, require_smtp: bool = False) -> bool:
    """Kept the old name/signature so callers don't change. html_body is ignored."""
    token = os.environ.get("TELEGRAM_TOKEN", "").strip()
    chat_id = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
    if not token or not chat_id:
        msg = "[send_telegram] TELEGRAM_TOKEN or TELEGRAM_CHAT_ID not set; skipping."
        if require_smtp:
            print(msg, file=sys.stderr)
            sys.exit(2)
        print(msg)
        return False

    body = f"{subject}\n\n{text_body or ''}".strip()
    chunks = [body[i:i + MAX_LEN] for i in range(0, len(body), MAX_LEN)] or [""]
    for chunk in chunks:
        data = json.dumps({"chat_id": chat_id, "text": chunk, "disable_web_page_preview": True}).encode()
        req = urllib.request.Request(
            f"https://api.telegram.org/bot{token}/sendMessage",
            data=data, headers={"Content-Type": "application/json"}, method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                resp.read()
        except Exception as e:
            print(f"[send_telegram] Failed: {e}", file=sys.stderr)
            return False

    print(f"[send_telegram] Sent: {subject}")
    return True


def main():
    root_dir = Path(__file__).resolve().parent.parent
    load_dotenv_file(root_dir / ".env")
    ap = argparse.ArgumentParser()
    ap.add_argument("--subject", default="")
    ap.add_argument("--body", default="")
    ap.add_argument("--test", action="store_true")
    args = ap.parse_args()
    if args.test:
        ok = send_mail("[FRVP 测试] Telegram 配置成功", "这是一条来自 FRVP 告警系统的测试消息。", require_smtp=True)
    else:
        if not args.subject:
            ap.error("--subject is required unless --test is used")
        ok = send_mail(args.subject, args.body)
    sys.exit(0 if ok else 3)


if __name__ == "__main__":
    main()
