#!/usr/bin/env python3
"""참가자에게 전달할 링크를 만든다.

Cloudflare Quick Tunnel URL 은 cloudflared 를 재시작할 때마다 바뀌므로
그때마다 이 스크립트로 링크를 다시 만들어야 한다.

    python scripts/make_link.py https://xxxx-yyyy.trycloudflare.com

GitHub 사용자/저장소와 접속 코드는 아래 순서로 결정된다.
    1) 명령행 인자  --user / --repo / --code
    2) 환경변수     GH_USER / GH_REPO / ACCESS_CODE
"""

from __future__ import annotations

import argparse
import os
import sys
from urllib.parse import quote, urlparse


def main() -> int:
    parser = argparse.ArgumentParser(description="참가자 링크 생성")
    parser.add_argument("tunnel_url", help="cloudflared 가 발급한 https URL")
    parser.add_argument("--user", default=os.environ.get("GH_USER"), help="GitHub 사용자명")
    parser.add_argument("--repo", default=os.environ.get("GH_REPO"), help="저장소 이름")
    parser.add_argument("--code", default=os.environ.get("ACCESS_CODE"), help="접속 코드")
    parser.add_argument(
        "--trigger",
        choices=("hold", "countdown"),
        help="녹음 트리거. hold=스페이스바 홀드(원격 자율, 기본), countdown=카운트다운(현장 수집)",
    )
    parser.add_argument(
        "--takes",
        type=int,
        choices=(1, 2),
        help="모음·피치당 테이크 수. 1=21토큰(기본), 2=42토큰",
    )
    args = parser.parse_args()

    missing = [
        name
        for name, value in (("--user", args.user), ("--repo", args.repo), ("--code", args.code))
        if not value
    ]
    if missing:
        print(
            f"오류: {', '.join(missing)} 가 필요합니다. "
            "환경변수 GH_USER / GH_REPO / ACCESS_CODE 로도 지정할 수 있습니다.",
            file=sys.stderr,
        )
        return 2

    api = args.tunnel_url.strip().rstrip("/")
    parsed = urlparse(api)
    if parsed.scheme != "https":
        print(
            f"오류: 터널 주소는 https 여야 합니다 (받은 값: {api!r}).\n"
            "  http 주소는 GitHub Pages(https)에서 mixed content 로 차단됩니다.",
            file=sys.stderr,
        )
        return 2
    if not parsed.netloc:
        print(f"오류: URL 형식이 올바르지 않습니다: {api!r}", file=sys.stderr)
        return 2

    pages = f"https://{args.user}.github.io/{args.repo}/"
    link = f"{pages}?api={quote(api, safe=':/')}&code={quote(args.code)}"
    if args.trigger:
        link += f"&trigger={args.trigger}"
    if args.takes:
        link += f"&takes={args.takes}"

    trigger = args.trigger or "hold"
    takes = args.takes or 1
    tokens = 7 * 3 * takes

    print()
    print("─" * 72)
    print("참가자에게 아래 링크를 그대로 전달하십시오.")
    print("─" * 72)
    print(link)
    print("─" * 72)
    print()
    print("이 링크의 수집 조건")
    print(f"  · 토큰 수           7모음 × 3피치 × {takes}테이크 = {tokens}회")
    print(
        "  · 녹음 트리거       "
        + ("스페이스바를 누르고 있는 동안 녹음 (원격 자율)" if trigger == "hold"
           else "3-2-1 카운트다운 후 5초 녹음 (현장 수집)")
    )
    print()
    print("확인 사항")
    print(f"  · 대시보드          http://127.0.0.1:8000/admin")
    print(f"  · 서버 상태 확인    {api}/api/status")
    print("  · 터널을 다시 열면 링크가 무효가 되므로 새로 만들어 배포해야 합니다.")
    print("  · 수집 중 PC 가 절전되면 터널이 끊깁니다 (macOS: caffeinate -i 사용).")
    print()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
