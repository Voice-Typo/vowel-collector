#!/usr/bin/env python3
"""_index.jsonl 을 각 화자의 session.json 에서 다시 만든다.

    python scripts\\rebuild_index.py --data .\\data           # 미리보기
    python scripts\\rebuild_index.py --data .\\data --apply

쓰는 때
  · merge.py 로 zip 을 병합한 직후
  · 인덱스 줄 값이 앞 화자 값과 똑같아 보일 때(옛 merge.py 버그의 흔적)
  · 폴더는 비었는데 인덱스에는 줄이 남아 있는 유령 줄을 치울 때

session.json 이 진실이고 인덱스는 그 요약이다. 줄은 server.py 의
_update_index() 와 같은 방식으로 만들고, spk_1 · spk_2 · spk_11 번호순으로 쓴다.
updatedAt 은 기존 줄의 값을 살리고, 없을 때만 지금 시각을 넣는다.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

SPEAKER_ID_RE = re.compile(r"^spk_[a-z0-9]{1,8}$")
SPEAKER_SEQ_RE = re.compile(r"^spk_(\d+)$")
INDEX_FILENAME = "_index.jsonl"


def speaker_sort_key(name: str) -> tuple[int, int, str]:
    m = SPEAKER_SEQ_RE.match(name)
    if m:
        return (0, int(m.group(1)), "")
    return (1, 0, name)


def index_entry(session: dict[str, Any], updated_at: str) -> dict[str, Any]:
    """server.py 의 _update_index() 와 같은 방식."""
    audio = session.get("audio") or {}
    recordings = session.get("recordings") or []
    return {
        "speakerId": session["speakerId"],
        "gender": session.get("gender"),
        "ageGroup": session.get("ageGroup"),
        "region": session.get("region"),
        "isNativeKorean": session.get("isNativeKorean"),
        "consentAt": session.get("consentAt"),
        "speakerLabel": session.get("speakerLabel"),
        "capturePath": session.get("capturePath"),
        "recordingCount": len(recordings),
        "qcFailedCount": sum(1 for r in recordings if r.get("qcPassed") is False),
        "sampleRate": audio.get("sampleRate"),
        "settingsVerified": audio.get("settingsVerified"),
        "deviceLabel": audio.get("deviceLabel"),
        "deviceType": audio.get("deviceType"),
        "updatedAt": updated_at,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="_index.jsonl 재생성")
    parser.add_argument("--data", required=True, help="데이터 루트 (보통 .\\data)")
    parser.add_argument("--apply", action="store_true", help="실제로 덮어쓴다 (없으면 미리보기)")
    args = parser.parse_args()

    data_dir = Path(args.data)
    if not data_dir.is_dir():
        print(f"오류: {data_dir} 폴더가 없습니다.", file=sys.stderr)
        return 2

    index_path = data_dir / INDEX_FILENAME
    old: dict[str, dict[str, Any]] = {}
    if index_path.exists():
        for line in index_path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            try:
                row = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(row, dict) and row.get("speakerId"):
                old[row["speakerId"]] = row

    now_iso = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")

    rows: list[dict[str, Any]] = []
    seen: set[str] = set()
    no_session: list[str] = []

    for d in sorted((p for p in data_dir.iterdir() if p.is_dir()), key=lambda p: speaker_sort_key(p.name)):
        if not SPEAKER_ID_RE.match(d.name):
            continue
        wavs = sorted(d.glob("*.wav"))
        sp = d / "session.json"
        if not sp.exists():
            # 번호만 발급받고 그만둔 빈 폴더는 정상이다. 인덱스에 넣지 않는다.
            if wavs:
                no_session.append(f"{d.name} (wav {len(wavs)}개, session.json 없음)")
            continue
        try:
            session = json.loads(sp.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            print(f"  경고: {d.name}/session.json 을 읽지 못했습니다. 건너뜁니다.", file=sys.stderr)
            continue
        session.setdefault("speakerId", d.name)
        if session["speakerId"] != d.name:
            print(f"  경고: {d.name}/session.json 의 speakerId 가 "
                  f"{session['speakerId']} 입니다. 폴더 이름을 씁니다.", file=sys.stderr)
            session["speakerId"] = d.name
        prev = old.get(d.name) or {}
        entry = index_entry(session, str(prev.get("updatedAt") or now_iso))
        rows.append(entry)
        seen.add(d.name)

        changed = [k for k, v in entry.items()
                   if k != "updatedAt" and k in prev and prev[k] != v]
        mark = "새 줄" if d.name not in old else (f"수정: {', '.join(changed)}" if changed else "그대로")
        print(f"  {d.name:8} wav {len(wavs):2}개  녹음 {entry['recordingCount']:2}  "
              f"QC실패 {entry['qcFailedCount']}  {mark}")

    ghosts = sorted(set(old) - seen, key=speaker_sort_key)
    if ghosts:
        print("\n인덱스에만 있고 실제 데이터가 없는 유령 줄 (제거 대상):")
        for g in ghosts:
            print(f"  - {g}")
    if no_session:
        print("\nwav 는 있는데 session.json 이 없는 폴더 (인덱스에 넣지 못함):")
        for n in no_session:
            print(f"  - {n}")

    print(f"\n최종 {len(rows)}줄 (기존 {len(old)}줄)")

    if not args.apply:
        print("미리보기였습니다. 실제로 쓰려면 --apply 를 붙이십시오.")
        return 0

    if index_path.exists():
        stamp = datetime.now().strftime("%Y%m%d_%H%M")
        backup = index_path.with_name(f"{INDEX_FILENAME}.bak_{stamp}")
        backup.write_bytes(index_path.read_bytes())
        print(f"백업: {backup.name}")

    index_path.write_text(
        "\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n", encoding="utf-8"
    )
    print(f"{index_path} 를 새로 썼습니다.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
