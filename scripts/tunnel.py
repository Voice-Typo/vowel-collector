#!/usr/bin/env python3
"""ngrok 터널을 연다 (ngrok.exe 없이, 파이썬 패키지로).

    python scripts/tunnel.py                 # 기본 포트 8000, 예약 도메인
    python scripts/tunnel.py --port 8000 --domain xxx.ngrok-free.dev

전제
  · pip install ngrok   (requirements.txt 에 들어 있다)
  · 환경변수 NGROK_AUTHTOKEN 이 있어야 한다. 없으면 ERR_NGROK_4018.
        setx NGROK_AUTHTOKEN "<토큰>"      ← 새 터미널부터 적용

주의
  · start_collector.ps1 이 이 스크립트를 백그라운드로 띄운다. 그때는 stdin 이
    터미널이 아니므로 input() 을 부르면 EOFError 로 죽어 터널까지 내려간다.
    그래서 stdin 이 터미널일 때만 Enter 를 기다리고, 아니면 그냥 잠든다.
"""

from __future__ import annotations

import argparse
import os
import sys
import time

DEFAULT_DOMAIN = "dreamless-unaired-boxcar.ngrok-free.dev"


def main() -> int:
    parser = argparse.ArgumentParser(description="ngrok 터널 열기")
    parser.add_argument("--port", type=int, default=8000, help="로컬 서버 포트 (기본 8000)")
    parser.add_argument(
        "--domain",
        default=os.environ.get("NGROK_DOMAIN", DEFAULT_DOMAIN),
        help="예약된 고정 도메인. 비우면 임시 주소가 발급된다.",
    )
    args = parser.parse_args()

    if not os.environ.get("NGROK_AUTHTOKEN"):
        print(
            "오류: NGROK_AUTHTOKEN 환경변수가 없습니다.\n"
            '  setx NGROK_AUTHTOKEN "<토큰>"  으로 등록한 뒤 터미널을 새로 여십시오.',
            file=sys.stderr,
        )
        return 2

    try:
        import ngrok  # type: ignore
    except ImportError:
        print(
            "오류: ngrok 패키지가 없습니다.  .\\.venv\\Scripts\\pip install ngrok",
            file=sys.stderr,
        )
        return 2

    kwargs = {"authtoken_from_env": True}
    if args.domain:
        kwargs["domain"] = args.domain

    try:
        listener = ngrok.forward(f"http://localhost:{args.port}", **kwargs)
    except Exception as exc:  # ngrok 쪽 예외 타입이 버전마다 달라 넓게 잡는다
        print(f"오류: 터널을 열지 못했습니다 — {exc}", file=sys.stderr)
        return 1

    url = listener.url() if callable(getattr(listener, "url", None)) else str(listener)
    print(f"터널 연결됨: {url}  →  http://localhost:{args.port}", flush=True)

    # 백그라운드 실행에서는 stdin 이 터미널이 아니다. 여기서 input() 을 부르면
    # EOFError 로 즉시 죽어 터널이 닫힌다 (2026-08-30에 실제로 겪은 버그).
    if sys.stdin is not None and sys.stdin.isatty():
        try:
            input("Enter 를 누르면 터널을 닫습니다...\n")
        except (EOFError, KeyboardInterrupt):
            pass
    else:
        try:
            while True:
                time.sleep(3600)
        except KeyboardInterrupt:
            pass

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
