#!/usr/bin/env python3
"""서버에 연결하지 못한 참가자가 보내온 zip 을 data/ 에 병합한다.

    python merge.py --zips .\\inbox --data .\\data            # 미리보기
    python merge.py --zips .\\inbox --data .\\data --apply     # 실제 반영

동작
  1. inbox 안의 *.zip 을 전부 읽는다. **처리 이력을 남기지 않으므로**, 이미
     병합한 zip 이 폴더에 남아 있으면 같은 사람이 새 번호로 또 들어간다.
     병합이 끝난 zip 은 inbox\\_merged_<날짜>\\ 로 옮길 것.
  2. zip 안 session.json 의 consentAt · 첫 recordedAt · 모음 순서(화자마다
     무작위)를 data/ 쪽 화자들과 대조해 이미 들어와 있는 참가자를 걸러낸다.
     파일 크기나 해시만으로는 부족하다 — 서버 업로드에 성공한 참가자가
     불안해서 zip 도 같이 보내는 경우가 있다.
  3. 새 화자면 번호를 새로 매기고 wav 이름과 session.json 안
     recordings[].filename 을 **같이** 바꾼다.
  4. _index.jsonl 줄을 server.py 의 _update_index() 와 같은 방식으로 만든다.

번호 매기기
  기본은 서버와 같은 max(기존 번호)+1 이다. 예전 구현은 "가장 낮은 빈 번호"를
  써서, 격리·삭제로 생긴 구멍에 다른 사람이 들어앉는 사고가 났다.
  옛 동작이 필요하면 --fill-gaps 를 준다.
"""

from __future__ import annotations

import argparse
import json
import re
import shutil
import sys
import zipfile
from pathlib import Path
from typing import Any

SPEAKER_ID_RE = re.compile(r"^spk_[a-z0-9]{1,8}$")
SPEAKER_SEQ_RE = re.compile(r"^spk_(\d+)$")
FILENAME_RE = re.compile(
    r"^(?P<spk>spk_[a-z0-9]{1,8})_(?P<gender>[MFX])_(?P<pitch>[NHL])_"
    r"(?P<vowel>[a-z]{1,3})_(?P<take>\d{2})(?P<dup>_dup\d+)?\.wav$"
)
INDEX_FILENAME = "_index.jsonl"


# ── server.py 와 맞춰야 하는 부분 ──────────────────────────────────────────


def index_entry(session: dict[str, Any], now_iso: str) -> dict[str, Any]:
    """server.py 의 _update_index() 와 **같은 방식으로** 인덱스 줄을 만든다.

    예전 구현은 인덱스 마지막 줄을 틀로 삼아 값을 베꼈다. deviceLabel 은
    session.json 에서 audio 아래에 있고 qcFailedCount 는 계산값이라, 둘 다 앞
    화자 값이 그대로 남아 잘못된 줄이 여러 개 생겼다 (2026-08-30 수정).
    """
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
        "updatedAt": now_iso,
    }


def write_index_line(index_path: Path, entry: dict[str, Any]) -> None:
    """화자 1명당 1줄. 같은 화자 줄이 있으면 갈아끼운다."""
    lines: list[str] = []
    if index_path.exists():
        for line in index_path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            try:
                if json.loads(line).get("speakerId") == entry["speakerId"]:
                    continue
            except json.JSONDecodeError:
                pass  # 손상된 줄은 그대로 보존
            lines.append(line)
    lines.append(json.dumps(entry, ensure_ascii=False))
    index_path.write_text("\n".join(lines) + "\n", encoding="utf-8")


# ── 화자 동일성 판정 ────────────────────────────────────────────────────────


def fingerprint(session: dict[str, Any]) -> tuple[str, str, tuple[str, ...]]:
    """같은 사람인지 가리는 지문.

    consentAt 은 브라우저가 동의 시각을 밀리초까지 찍고, recordedAt 도 마찬가지다.
    모음 제시 순서는 화자마다 무작위라 세 개가 다 같으면 같은 세션으로 본다.
    """
    recordings = session.get("recordings") or []
    first = recordings[0].get("recordedAt", "") if recordings else ""
    order = tuple(f"{r.get('pitch')}_{r.get('vowel')}" for r in recordings)
    return (str(session.get("consentAt") or ""), str(first or ""), order)


def existing_speakers(data_dir: Path) -> dict[tuple, str]:
    out: dict[tuple, str] = {}
    if not data_dir.exists():
        return out
    for d in sorted(data_dir.iterdir()):
        if not d.is_dir() or not SPEAKER_ID_RE.match(d.name):
            continue
        sp = d / "session.json"
        if not sp.exists():
            continue
        try:
            session = json.loads(sp.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            print(f"  경고: {d.name}/session.json 을 읽지 못했습니다.", file=sys.stderr)
            continue
        out[fingerprint(session)] = d.name
    return out


def taken_numbers(data_dir: Path) -> set[int]:
    nums: set[int] = set()
    if data_dir.exists():
        for d in data_dir.iterdir():
            if d.is_dir():
                m = SPEAKER_SEQ_RE.match(d.name)
                if m:
                    nums.add(int(m.group(1)))
    return nums


def next_id(taken: set[int], fill_gaps: bool) -> str:
    if fill_gaps:
        n = 1
        while n in taken:
            n += 1
    else:
        n = (max(taken) + 1) if taken else 1
    taken.add(n)
    return f"spk_{n}"


# ── zip 읽기 ────────────────────────────────────────────────────────────────


def read_zip(zf: zipfile.ZipFile) -> tuple[dict[str, Any] | None, dict[str, str]]:
    """(session, {wav 파일명: zip 내부 경로}) 를 돌려준다. 폴더 깊이는 무시한다."""
    session = None
    wavs: dict[str, str] = {}
    for name in zf.namelist():
        if name.endswith("/"):
            continue
        base = name.rsplit("/", 1)[-1]
        if base == "session.json":
            try:
                session = json.loads(zf.read(name).decode("utf-8"))
            except (json.JSONDecodeError, UnicodeDecodeError):
                session = None
        elif base.lower().endswith(".wav"):
            wavs[base] = name
    return session, wavs


def rename_wav(old: str, old_id: str, new_id: str) -> str | None:
    m = FILENAME_RE.match(old)
    if not m:
        return None
    if m.group("spk") != old_id:
        return None
    return new_id + old[len(old_id):]


# ── 본체 ────────────────────────────────────────────────────────────────────


def main() -> int:
    parser = argparse.ArgumentParser(description="zip 을 data/ 에 병합")
    parser.add_argument("--zips", required=True, help="zip 이 든 폴더 (보통 .\\inbox)")
    parser.add_argument("--data", required=True, help="데이터 루트 (보통 .\\data)")
    parser.add_argument("--apply", action="store_true", help="실제로 반영 (없으면 미리보기)")
    parser.add_argument(
        "--fill-gaps",
        action="store_true",
        help="빈 번호를 재사용한다(옛 동작). 기본은 서버와 같은 max+1.",
    )
    args = parser.parse_args()

    zips_dir = Path(args.zips)
    data_dir = Path(args.data)
    if not zips_dir.is_dir():
        print(f"오류: {zips_dir} 폴더가 없습니다.", file=sys.stderr)
        return 2
    data_dir.mkdir(parents=True, exist_ok=True)

    from datetime import datetime, timezone

    now_iso = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")

    known = existing_speakers(data_dir)
    taken = taken_numbers(data_dir)

    zip_paths = sorted(p for p in zips_dir.glob("*.zip") if p.is_file())
    if not zip_paths:
        print(f"{zips_dir} 안에 zip 이 없습니다.")
        return 0

    print(f"{'반영' if args.apply else '미리보기'} — zip {len(zip_paths)}개, "
          f"기존 화자 {len(known)}명\n")

    added = skipped = failed = 0

    for zp in zip_paths:
        print(f"■ {zp.name}")
        try:
            with zipfile.ZipFile(zp) as zf:
                session, wavs = read_zip(zf)
                if session is None:
                    print("   건너뜀: session.json 이 없거나 깨졌습니다.")
                    failed += 1
                    continue

                old_id = str(session.get("speakerId") or "")
                if not SPEAKER_ID_RE.match(old_id):
                    print(f"   건너뜀: speakerId 형식이 이상합니다 ({old_id!r}).")
                    failed += 1
                    continue

                fp = fingerprint(session)
                if fp in known:
                    print(f"   건너뜀: 이미 들어와 있는 참가자입니다 → {known[fp]}")
                    print(f"           (consentAt {fp[0]}, 첫 녹음 {fp[1]})")
                    skipped += 1
                    continue

                new_id = next_id(taken, args.fill_gaps)
                target = data_dir / new_id

                mapping: dict[str, str] = {}
                bad: list[str] = []
                for base in sorted(wavs):
                    renamed = rename_wav(base, old_id, new_id)
                    if renamed is None:
                        bad.append(base)
                    else:
                        mapping[base] = renamed

                print(f"   {old_id} → {new_id}   wav {len(mapping)}개"
                      f"{'  (이름 규칙 불일치 ' + str(len(bad)) + '개)' if bad else ''}")
                for b in bad:
                    print(f"     ! {b}")
                if not mapping:
                    print("   건너뜀: 옮길 wav 가 없습니다.")
                    failed += 1
                    taken.discard(int(new_id.split('_')[1]))
                    continue

                if not args.apply:
                    known[fp] = new_id
                    added += 1
                    continue

                target.mkdir(parents=True, exist_ok=True)
                for base, renamed in mapping.items():
                    with zf.open(wavs[base]) as src, (target / renamed).open("wb") as dst:
                        shutil.copyfileobj(src, dst)

                # session.json 도 같이 고친다. 예전에는 wav 이름만 바꾸고
                # recordings[].filename 은 옛 ID 그대로 둬서 짝이 어긋났다.
                session["speakerId"] = new_id
                for rec in session.get("recordings") or []:
                    fn = rec.get("filename")
                    if isinstance(fn, str) and fn in mapping:
                        rec["filename"] = mapping[fn]
                (target / "session.json").write_text(
                    json.dumps(session, ensure_ascii=False, indent=2), encoding="utf-8"
                )

                write_index_line(data_dir / INDEX_FILENAME, index_entry(session, now_iso))
                known[fp] = new_id
                added += 1
                print(f"   반영 완료 → {target}")
        except zipfile.BadZipFile:
            print("   건너뜀: zip 파일이 깨졌습니다.")
            failed += 1

    print(f"\n새로 들어옴 {added}  /  이미 있어 건너뜀 {skipped}  /  실패 {failed}")
    if not args.apply:
        print("미리보기였습니다. 실제로 넣으려면 --apply 를 붙이십시오.")
    else:
        print("다음: scripts\\rebuild_index.py → scripts\\check_dupes.py → "
              "scripts\\verify_dataset.py 순으로 확인하십시오.")
        print("처리 끝난 zip 은 inbox\\_merged_<날짜>\\ 로 옮기십시오.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
