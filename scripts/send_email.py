#!/usr/bin/env python3
"""
Send alert emails via Gmail SMTP (or any configured SMTP server) using credentials
from .env / environment variables.

Env vars:
  ALERT_EMAIL_TO    Recipient address (default: jiaxu99.w@gmail.com)
  ALERT_EMAIL_FROM  Sender address (default: SMTP_USER or ALERT_EMAIL_TO)
  SMTP_HOST         SMTP host (default: smtp.gmail.com)
  SMTP_PORT         SMTP port (default: 465 for SSL, 587 for STARTTLS)
  SMTP_USER         SMTP login user (default: ALERT_EMAIL_TO)
  SMTP_PASS         SMTP password / Gmail App Password (required to actually send)

Usage:
  python3 scripts/send_email.py --subject "..." --body "..." [--html "..."]
  echo '{"subject":"...","text":"...","html":"..."}' | python3 scripts/send_email.py --json-stdin
  python3 scripts/send_email.py --test
"""
import argparse
import json
import os
import smtplib
import ssl
import sys
from email.message import EmailMessage
from pathlib import Path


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
    to_addr = os.environ.get("ALERT_EMAIL_TO", "jiaxu99.w@gmail.com").strip()
    smtp_user = os.environ.get("SMTP_USER", to_addr).strip()
    from_addr = os.environ.get("ALERT_EMAIL_FROM", smtp_user).strip()
    smtp_host = os.environ.get("SMTP_HOST", "smtp.gmail.com").strip()
    smtp_port = int(os.environ.get("SMTP_PORT", "465"))
    smtp_pass = os.environ.get("SMTP_PASS", "").strip()

    if not smtp_pass:
        msg = "[send_email] SMTP_PASS is not set in .env; skipping email delivery."
        if require_smtp:
            print(msg, file=sys.stderr)
            sys.exit(2)
        print(msg)
        return False

    email_msg = EmailMessage()
    email_msg["Subject"] = subject
    email_msg["From"] = from_addr
    email_msg["To"] = to_addr
    email_msg.set_content(text_body)
    if html_body:
        email_msg.add_alternative(html_body, subtype="html")

    context = ssl.create_default_context()
    if smtp_port == 465:
        with smtplib.SMTP_SSL(smtp_host, smtp_port, context=context, timeout=20) as server:
            server.login(smtp_user, smtp_pass)
            server.send_message(email_msg)
    else:
        with smtplib.SMTP(smtp_host, smtp_port, timeout=20) as server:
            server.ehlo()
            server.starttls(context=context)
            server.ehlo()
            server.login(smtp_user, smtp_pass)
            server.send_message(email_msg)

    print(f"[send_email] Sent email to {to_addr}: {subject}")
    return True


def main():
    root_dir = Path(__file__).resolve().parent.parent
    load_dotenv_file(root_dir / ".env")

    ap = argparse.ArgumentParser()
    ap.add_argument("--subject", default="")
    ap.add_argument("--body", default="")
    ap.add_argument("--html", default=None)
    ap.add_argument("--json-stdin", action="store_true")
    ap.add_argument("--test", action="store_true")
    ap.add_argument("--require-smtp", action="store_true")
    args = ap.parse_args()

    if args.test:
        send_mail(
            subject="[FRVP 测试邮件] Gmail SMTP 配置成功",
            text_body="这是一封来自 FRVP 诱多/诱空监控系统的测试邮件，说明 Gmail SMTP 已配置成功。",
            require_smtp=True,
        )
        return

    if args.json_stdin:
        payload = json.load(sys.stdin)
        sent = send_mail(
            subject=payload["subject"],
            text_body=payload["text"],
            html_body=payload.get("html"),
            require_smtp=args.require_smtp,
        )
    else:
        if not args.subject or not args.body:
            ap.error("--subject and --body are required unless --test or --json-stdin is used")
        sent = send_mail(args.subject, args.body, args.html, require_smtp=args.require_smtp)

    if not sent:
        sys.exit(3)


if __name__ == "__main__":
    main()
