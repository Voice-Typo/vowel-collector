#!/usr/bin/env python3
"""중복 녹음을 찾아낸다 (읽기만 한다 — 아무것도 지우지 않는다).

    python scripts\\check_dupes.py --data .\\data

검사 항목
  1. 화자 통째로 중복      — 두 폴더의 wav 집합이 SHA-256 까지 같은 경우
                             (2026-08-30 에 spk_7 = spk_2 가 이렇게 잡혔다)
  2. 화자 안 _dup 중복     — 같은 토큰이 두 번 업로드돼 서버가 _dup1 을 붙인 것.
                             원본과 바이트가 같으면 지워도 되는 쓰레기다.
  3. 폴더 사이 파일 중복   — 화자는 다른데 같은 바이트인 wav
  4. 같은 세션 재제출      — consentAt · 첫 recordedAt · 모음 순서가 같은 화자

지울 때는 바로 삭제하지 말고 data_quarantine\\ 으로 옮겨 격리할 것.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from collections import defaultdict
from pathlib import Path
from typing import Any

SPEAKER_ID_RE = re.compile(r"^spk_[a-z0-9]{1,8}$")
SPEAKER_SEQ_RE = re.compile(r"^spk_(\d+)$")
DUP_RE = re.compile(r"^(?P<stem>.+?)_dup\d+\.wav$")


def speaker_sort_key(name: str) -> tuple[int, int, str]:
    m = SPEAKER_SEQ_RE.match(name)
    if m:
        return (0, int(m.group(1)), "")
    return (1, 0, name)


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main() -> int:
    parser = argparse.ArgumentParser(description="중복 녹음 점검")
    parser.add_argument("--data", required=True, help="데이터 루트 (보통 .\\data)")
    args = parser.parse_args()

    data_dir = Path(args.data)
    if not data_dir.is_dir():
        print(f"오류: {data_dir} 폴더가 없습니다.", file=sys.stderr)
        return 2

    speakers = sorted(
        (d for d in data_dir.iterdir() if d.is_dir() and SPEAKER_ID_RE.match(d.name)),
        key=lambda p: speaker_sort_key(p.name),
    )

    hashes: dict[str, dict[str, str]] = {}   # 화자 → {파일명: 해시}
    by_hash: dict[str, list[str]] = defaultdict(list)
    for d in speakers:
        wavs = sorted(d.glob("*.wav"))
        if not wavs:
            continue
        hashes[d.name] = {}
        for w in wavs:
            h = sha256(w)
            hashes[d.name][w.name] = h
            by_hash[h].append(f"{d.name}/{w.name}")

    if not hashes:
        print("wav 가 있는 화자 폴더가 없습니다.")
        return 0

    problems = 0

    # 1. 화자 통째로 중복
    print("── 1. 화자 통째로 중복 ─────────────────────────────")
    sets = {name: frozenset(h.values()) for name, h in hashes.items()}
    names = sorted(sets, key=speaker_sort_key)
    reported: set[tuple[str, str]] = set()
    for i, a in enumerate(names):
        for b in names[i + 1:]:
            if not sets[a] or not sets[b]:
                continue
            if sets[a] == sets[b]:
                print(f"  {a} 와 {b} 의 wav 가 완전히 같습니다 "
                      f"({len(sets[a])}개, SHA-256 일치)")
                reported.add((a, b))
                problems += 1
            elif sets[a] < sets[b] or sets[b] < sets[a]:
                small, big = (a, b) if sets[a] < sets[b] else (b, a)
                print(f"  {small} 의 wav 가 전부 {big} 안에 들어 있습니다 "
                      f"({len(sets[small])}/{len(sets[big])})")
                reported.add((small, big))
                problems += 1
    if not reported:
        print("  없음")

    # 2. 화자 안 _dup 중복
    print("\n── 2. 화자 안 _dup 파일 ────────────────────────────")
    found = False
    for name in names:
        for fn, h in sorted(hashes[name].items()):
            m = DUP_RE.match(fn)
            if not m:
                continue
            found = True
            origin = m.group("stem") + ".wav"
            oh = hashes[name].get(origin)
            if oh is None:
                print(f"  {name}/{fn}  — 원본 {origin} 이 없습니다 (확인 필요)")
            elif oh == h:
                print(f"  {name}/{fn}  — 원본과 바이트 동일 (격리해도 됨)")
            else:
                print(f"  {name}/{fn}  — 원본과 내용이 다릅니다 (둘 다 들어보고 고를 것)")
            problems += 1
    if not found:
        print("  없음")

    # 3. 폴더 사이 파일 중복
    print("\n── 3. 화자가 다른데 바이트가 같은 wav ──────────────")
    cross = False
    for h, paths in sorted(by_hash.items()):
        owners = {p.split("/")[0] for p in paths}
        if len(owners) > 1:
            cross = True
            print(f"  {', '.join(sorted(paths))}")
            problems += 1
    if not cross:
        print("  없음")

    # 4. 같은 세션 재제출
    print("\n── 4. 같은 세션으로 보이는 화자 ────────────────────")
    fps: dict[tuple, list[str]] = defaultdict(list)
    for d in speakers:
        sp = d / "session.json"
        if not sp.exists():
            continue
        try:
            s: dict[str, Any] = json.loads(sp.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            continue
        recs = s.get("recordings") or []
        first = recs[0].get("recordedAt", "") if recs else ""
        order = tuple(f"{r.get('pitch')}_{r.get('vowel')}" for r in recs)
        fps[(str(s.get("consentAt") or ""), str(first or ""), order)].append(d.name)
    same = False
    for fp, owners in fps.items():
        if len(owners) > 1:
            same = True
            print(f"  {', '.join(sorted(owners, key=speaker_sort_key))} "
                  f"— consentAt {fp[0]}, 첫 녹음 {fp[1]}")
            problems += 1
    if not same:
        print("  없음")

    print(f"\n검사한 화자 {len(hashes)}명, wav {sum(len(v) for v in hashes.values())}개, "
          f"문제 {problems}건")
    print("지울 때는 삭제하지 말고 data_quarantine\\ 으로 옮기십시오.")
    return 1 if problems else 0


if __name__ == "__main__":
    raise SystemExit(main())
