#!/usr/bin/env python3
"""수집 완료 후 데이터셋 검증.

    python scripts/verify_dataset.py --data-dir ./data
    python scripts/verify_dataset.py --data-dir ./data --takes 2

검사 항목
  1. 화자별 파일 수 검사 (피치·모음·take 단위 누락/중복 탐지)
  2. 샘플레이트 일관성 검사 (WAV 헤더 실측 + session.json 기록 대조)
  3. settingsVerified: false 인 화자 목록 출력
  4. 모음별·성별별 / 모음별·피치별 수집 현황 요약 테이블 출력
  5. 피치 분리 검사 (H/L 이 N 중앙 F0 대비 충분히 벌어졌는가)

종료 코드: 문제가 하나도 없으면 0, 하나라도 있으면 1.
"""

from __future__ import annotations

import argparse
import json
import re
import statistics
import struct
import sys
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

SPEAKER_ID_RE = re.compile(r"^spk_[a-z0-9]{1,8}$")
SPEAKER_SEQ_RE = re.compile(r"^spk_(\d+)$")


def speaker_sort_key(directory) -> tuple:
    """spk_1, spk_11, spk_2 문자열 정렬을 막고 번호순으로 정렬한다."""
    m = SPEAKER_SEQ_RE.match(directory.name)
    if m:
        return (0, int(m.group(1)), "")
    return (1, 0, directory.name)
FILENAME_RE = re.compile(
    r"^(?P<spk>spk_[a-z0-9]{1,8})_(?P<gender>[MFX])_(?P<pitch>[NHL])_"
    r"(?P<vowel>[a-z]{1,3})_(?P<take>\d{2})(?P<dup>_dup\d+)?\.wav$"
)

VOWELS = ["a", "i", "u", "e", "o", "eu", "eo"]
#: 무음 토큰 (발성 없이 3초, noise floor 측정용). 모음 집계에서 제외한다.
SILENCE_TOKEN = "sil"
PITCHES = ["N", "H", "L"]
PITCH_LABELS = {"N": "평상시", "H": "높음", "L": "낮음"}

#: 트림 후 유효 발성 길이 하한(초). 프론트의 QC_MIN_NUCLEUS_SEC 과 같은 값.
MIN_NUCLEUS_SEC = 3.0
#: 학습 파이프라인(feature_utils.py)이 전제하는 샘플레이트. 절대 기준이다.
#: "화자 안에서 일관됨"만으로는 부족하다 — 전원이 44.1kHz 면 일관되지만 못 쓴다.
REQUIRED_SAMPLE_RATE = 48000
#: 고역 에너지 비율 하한. 프론트 QC_MIN_HF_RATIO 와 같은 값이어야 한다.
MIN_HF_RATIO = 1e-3
#: H/L 이 N 중앙 F0 대비 이 비율 안에 들면 피치가 분리되지 않은 것으로 본다.
F0_SEPARATION_RATIO = 0.1


def read_wav_header(path: Path) -> dict[str, Any]:
    """WAV 헤더에서 실제 포맷 정보를 읽는다."""
    data = path.read_bytes()
    if len(data) < 44 or data[0:4] != b"RIFF" or data[8:12] != b"WAVE":
        raise ValueError("RIFF/WAVE 헤더가 아님")

    info: dict[str, Any] = {"bytes": len(data)}
    pos = 12
    while pos + 8 <= len(data):
        chunk_id = data[pos : pos + 4]
        (size,) = struct.unpack_from("<I", data, pos + 4)
        if chunk_id == b"fmt " and size >= 16:
            fmt, channels, rate = struct.unpack_from("<HHI", data, pos + 8)
            (bits,) = struct.unpack_from("<H", data, pos + 8 + 14)
            info.update(
                audioFormat=fmt, channels=channels, sampleRate=rate, bitsPerSample=bits
            )
        elif chunk_id == b"data":
            info["dataBytes"] = size
        pos += 8 + size + (size % 2)

    if "sampleRate" not in info:
        raise ValueError("fmt 청크 없음")
    if "dataBytes" in info and info.get("channels") and info.get("bitsPerSample"):
        frame = info["channels"] * info["bitsPerSample"] // 8
        info["durationSec"] = info["dataBytes"] / (frame * info["sampleRate"])
    return info


def check_pitch_separation(
    speaker_id: str, recordings: list[dict[str, Any]]
) -> list[str]:
    """H/L 토큰이 그 화자의 N 중앙 F0 대비 충분히 벌어졌는지 본다.

    수집 단계에서는 경고만 띄우고 통과시키므로, 학습셋에서 제외할지는
    여기서 나온 목록을 보고 사후에 판단한다.
    """
    n_values = [
        r["medianF0Hz"]
        for r in recordings
        if r.get("pitch") == "N"
        and r.get("vowel") != SILENCE_TOKEN
        and isinstance(r.get("medianF0Hz"), (int, float))
    ]
    if not n_values:
        return [f"[{speaker_id}] N 토큰의 F0 추정값이 없어 피치 분리를 검사할 수 없습니다."]

    ref = statistics.median(n_values)
    if ref <= 0:
        return []

    notes: list[str] = []
    for pitch in ("H", "L"):
        values = [
            r["medianF0Hz"]
            for r in recordings
            if r.get("pitch") == pitch and isinstance(r.get("medianF0Hz"), (int, float))
        ]
        if not values:
            continue
        median = statistics.median(values)
        diff = (median - ref) / ref
        if abs(diff) <= F0_SEPARATION_RATIO:
            notes.append(
                f"[{speaker_id}] {pitch} 가 N 과 분리되지 않음 "
                f"(N {ref:.0f}Hz vs {pitch} {median:.0f}Hz, {diff * 100:+.1f}%)"
            )
        elif (pitch == "H" and diff < 0) or (pitch == "L" and diff > 0):
            notes.append(
                f"[{speaker_id}] {pitch} 가 요청과 반대 방향 "
                f"(N {ref:.0f}Hz vs {pitch} {median:.0f}Hz, {diff * 100:+.1f}%)"
            )
    return notes


def main() -> int:
    parser = argparse.ArgumentParser(description="수집 데이터셋 검증")
    parser.add_argument("--data-dir", default="./data", help="저장 루트 (기본 ./data)")
    parser.add_argument(
        "--takes",
        type=int,
        default=1,
        help="모음·피치당 테이크 수 (기본 1 = 화자당 21토큰, 2 면 42토큰)",
    )
    args = parser.parse_args()

    if args.takes < 1:
        print("오류: --takes 는 1 이상이어야 합니다.", file=sys.stderr)
        return 2

    root = Path(args.data_dir).expanduser().resolve()
    if not root.is_dir():
        print(f"오류: 데이터 폴더가 없습니다: {root}", file=sys.stderr)
        return 2

    problems: list[str] = []
    warnings: list[str] = []
    unverified: list[str] = []

    vowel_gender: dict[tuple[str, str], int] = defaultdict(int)
    vowel_pitch: dict[tuple[str, str], int] = defaultdict(int)
    pitch_counts: Counter[str] = Counter()
    gender_counts: Counter[str] = Counter()
    sample_rates: Counter[int] = Counter()
    speaker_rows: list[dict[str, Any]] = []

    # 번호만 발급받고 그만둔 빈 폴더는 검증 대상이 아니다.
    speaker_dirs = sorted(
        (
            d
            for d in root.iterdir()
            if d.is_dir()
            and SPEAKER_ID_RE.match(d.name)
            and (any(d.glob("*.wav")) or (d / "session.json").exists())
        ),
        key=speaker_sort_key,
    )
    if not speaker_dirs:
        print(f"오류: {root} 안에 화자 폴더가 없습니다.", file=sys.stderr)
        return 2

    # 모음 토큰 + 무음 토큰 1개 (noise floor 측정용)
    expected_vowel_total = len(PITCHES) * len(VOWELS) * args.takes
    expected_total = expected_vowel_total + 1

    for directory in speaker_dirs:
        speaker_id = directory.name
        session_path = directory / "session.json"
        session: dict[str, Any] | None = None
        if session_path.exists():
            try:
                session = json.loads(session_path.read_text(encoding="utf-8"))
            except json.JSONDecodeError as exc:
                problems.append(f"[{speaker_id}] session.json 파싱 실패: {exc}")
        else:
            problems.append(f"[{speaker_id}] session.json 이 없습니다.")

        audio = (session or {}).get("audio") or {}
        declared_rate = audio.get("sampleRate")

        # 필수 메타 — 없으면 사후 tier 재배정과 채널 불일치 분석이 불가능하다.
        if session is not None:
            if not audio.get("deviceType"):
                warnings.append(
                    f"[{speaker_id}] deviceType 이 없습니다 "
                    f"(device={audio.get('deviceLabel')!r}) — 구버전 사이트 수집분"
                )
            if not session.get("capturePath"):
                warnings.append(
                    f"[{speaker_id}] capturePath 가 없습니다 — 구버전 사이트 수집분"
                )

        if session is not None and audio.get("settingsVerified") is not True:
            unverified.append(
                f"{speaker_id}  (ec={audio.get('echoCancellation')}, "
                f"ns={audio.get('noiseSuppression')}, agc={audio.get('autoGainControl')}, "
                f"device={audio.get('deviceLabel')!r})"
            )

        gender = (session or {}).get("gender") or "?"
        wavs = sorted(directory.glob("*.wav"))
        if not wavs:
            problems.append(f"[{speaker_id}] WAV 파일이 하나도 없습니다.")

        seen: set[tuple[str, str, int]] = set()
        silence_count = 0
        dup_files: list[str] = []
        rates_here: Counter[int] = Counter()

        for wav in wavs:
            m = FILENAME_RE.match(wav.name)
            if not m:
                problems.append(f"[{speaker_id}] 파일명 규칙 위반: {wav.name}")
                continue
            if m.group("spk") != speaker_id:
                problems.append(f"[{speaker_id}] 폴더와 다른 화자 ID: {wav.name}")
            if m.group("dup"):
                dup_files.append(wav.name)
                continue  # 중복 보존본은 개수 집계에서 제외
            if gender != "?" and m.group("gender") != gender:
                problems.append(
                    f"[{speaker_id}] 파일명 성별({m.group('gender')})이 "
                    f"session.json({gender})과 다릅니다: {wav.name}"
                )

            key = (m.group("pitch"), m.group("vowel"), int(m.group("take")))
            if key in seen:
                problems.append(f"[{speaker_id}] 시행 중복: {wav.name}")
            seen.add(key)

            if m.group("vowel") not in VOWELS and m.group("vowel") != SILENCE_TOKEN:
                problems.append(f"[{speaker_id}] 알 수 없는 모음 코드: {wav.name}")

            try:
                header = read_wav_header(wav)
            except ValueError as exc:
                problems.append(f"[{speaker_id}] WAV 헤더 오류 {wav.name}: {exc}")
                continue

            if header.get("bitsPerSample") != 16 or header.get("audioFormat") != 1:
                problems.append(
                    f"[{speaker_id}] 16-bit PCM 이 아님: {wav.name} "
                    f"(fmt={header.get('audioFormat')}, bits={header.get('bitsPerSample')})"
                )
            if header.get("channels") != 1:
                warnings.append(
                    f"[{speaker_id}] 모노가 아님: {wav.name} (channels={header.get('channels')})"
                )

            rate = header["sampleRate"]
            rates_here[rate] += 1
            sample_rates[rate] += 1
            if rate != REQUIRED_SAMPLE_RATE:
                problems.append(
                    f"[{speaker_id}] 샘플레이트가 {REQUIRED_SAMPLE_RATE} Hz 가 아님: "
                    f"{wav.name} ({rate} Hz) — 학습셋에서 제외 필요"
                )
            if declared_rate is not None and rate != declared_rate:
                problems.append(
                    f"[{speaker_id}] 샘플레이트 불일치: {wav.name} 헤더 {rate} Hz "
                    f"vs session.json {declared_rate} Hz"
                )

            if m.group("vowel") == SILENCE_TOKEN:
                silence_count += 1
            else:
                vowel_gender[(m.group("vowel"), gender)] += 1
                vowel_pitch[(m.group("vowel"), m.group("pitch"))] += 1
                pitch_counts[m.group("pitch")] += 1
                gender_counts[gender] += 1

        if dup_files:
            warnings.append(
                f"[{speaker_id}] 중복 업로드 보존본 {len(dup_files)}개: "
                + ", ".join(dup_files[:5])
                + (" …" if len(dup_files) > 5 else "")
            )

        if len(rates_here) > 1:
            problems.append(
                f"[{speaker_id}] 한 화자 안에서 샘플레이트가 섞였습니다: "
                + ", ".join(f"{r} Hz×{n}" for r, n in sorted(rates_here.items()))
            )

        # 피치·모음·take 단위 누락 검사
        missing: list[str] = []
        for pitch in PITCHES:
            for vowel in VOWELS:
                for take in range(1, args.takes + 1):
                    if (pitch, vowel, take) not in seen:
                        missing.append(f"{pitch}_{vowel}_{take:02d}")
        if missing:
            problems.append(
                f"[{speaker_id}] 누락 {len(missing)}건: "
                + ", ".join(missing[:10])
                + (" …" if len(missing) > 10 else "")
            )

        # 무음 토큰 — 화자별 noise floor 의 유일한 근거라 없으면 SNR 계산이 불가능하다.
        if silence_count == 0:
            warnings.append(
                f"[{speaker_id}] 무음 토큰(_{SILENCE_TOKEN}_)이 없습니다 — "
                "구버전 사이트 수집분이거나 건너뛴 화자입니다. SNR 계산 불가."
            )
        elif silence_count > 1:
            warnings.append(f"[{speaker_id}] 무음 토큰이 {silence_count}개입니다.")

        # session.json 에 적힌 녹음 목록과 실제 파일 대조 + 발성 길이/피치 분리
        if session is not None:
            recordings = session.get("recordings") or []
            declared = {r.get("filename") for r in recordings}
            actual = {w.name for w in wavs}
            only_declared = sorted(declared - actual)
            if only_declared:
                problems.append(
                    f"[{speaker_id}] session.json 에는 있으나 디스크에 없는 파일 "
                    f"{len(only_declared)}건: " + ", ".join(only_declared[:5])
                )

            failed_qc = [r.get("filename") for r in recordings if r.get("qcPassed") is False]
            if failed_qc:
                warnings.append(
                    f"[{speaker_id}] 품질검사 미통과 {len(failed_qc)}건 "
                    "(학습셋에서 제외 검토): " + ", ".join(str(f) for f in failed_qc[:5])
                )

            short = [
                r.get("filename")
                for r in recordings
                if r.get("vowel") != SILENCE_TOKEN
                and isinstance(r.get("trimmedNucleusSec"), (int, float))
                and r["trimmedNucleusSec"] < MIN_NUCLEUS_SEC
            ]
            if short:
                warnings.append(
                    f"[{speaker_id}] 유효 발성 {MIN_NUCLEUS_SEC:.0f}초 미만 {len(short)}건: "
                    + ", ".join(str(f) for f in short[:5])
                )

            hf = [
                r["hfRatio"]
                for r in recordings
                if r.get("vowel") != SILENCE_TOKEN
                and isinstance(r.get("hfRatio"), (int, float))
            ]
            if hf:
                median_hf = statistics.median(hf)
                if median_hf < MIN_HF_RATIO:
                    problems.append(
                        f"[{speaker_id}] 대역 제한 의심 (고역비 {median_hf:.1e}) — "
                        "헤더는 48kHz 지만 8kHz 위가 비어 있습니다. 학습셋에서 제외하십시오."
                    )
            elif recordings:
                warnings.append(
                    f"[{speaker_id}] hfRatio 가 없습니다 — 구버전 사이트 수집분"
                )

            no_f0 = [
                r.get("filename")
                for r in recordings
                if r.get("vowel") != SILENCE_TOKEN
                and not isinstance(r.get("medianF0Hz"), (int, float))
            ]
            if no_f0:
                warnings.append(
                    f"[{speaker_id}] F0 추정 실패 {len(no_f0)}건 (무성·잡음 가능성): "
                    + ", ".join(str(f) for f in no_f0[:5])
                )

            warnings.extend(check_pitch_separation(speaker_id, recordings))

            # 배경 소음 레벨 — 이 값이 크면 그 화자의 전체 녹음 SNR 이 낮다.
            noise = next(
                (r for r in recordings if r.get("vowel") == SILENCE_TOKEN), None
            )
            if noise and isinstance(noise.get("rmsMean"), (int, float)):
                if noise["rmsMean"] > 0.01:
                    warnings.append(
                        f"[{speaker_id}] 배경 소음이 큽니다 "
                        f"(무음 구간 RMS {noise['rmsMean']:.4f}) — 조용한 환경이 아니었습니다."
                    )

        speaker_rows.append(
            {
                "id": speaker_id,
                "gender": gender,
                "age": (session or {}).get("ageGroup") or "?",
                "region": (session or {}).get("region") or "?",
                "files": len(seen),
                "expected": expected_total,
                "rate": declared_rate or (rates_here.most_common(1)[0][0] if rates_here else "?"),
                "verified": audio.get("settingsVerified"),
            }
        )

    # ── 출력 ──
    print("=" * 78)
    print(f"데이터셋 검증 — {root}")
    print(f"기대 구성 — 7모음 × 3피치 × {args.takes}테이크 = 화자당 {expected_total}토큰")
    print("=" * 78)

    print("\n[1] 화자별 파일 수")
    print(f"{'화자 ID':<16}{'성별':<6}{'연령':<7}{'지역':<11}{'파일/기대':<14}{'SR':<9}{'전처리'}")
    print("-" * 78)
    for row in speaker_rows:
        flag = "OK" if row["verified"] is True else ("FAIL" if row["verified"] is False else "—")
        count = f"{row['files']}/{row['expected']}"
        if row["files"] != row["expected"]:
            count += " (누락)"
        print(
            f"{row['id']:<16}{row['gender']:<6}{str(row['age']):<7}{str(row['region']):<11}"
            f"{count:<13}{str(row['rate']):<9}{flag}"
        )

    print("\n[2] 샘플레이트 분포")
    if len(sample_rates) == 1:
        rate, count = next(iter(sample_rates.items()))
        if rate == REQUIRED_SAMPLE_RATE:
            print(f"  일관됨 — 전체 {count}개 파일이 {rate} Hz")
        else:
            print(f"  전체 {count}개 파일이 {rate} Hz — 기준 {REQUIRED_SAMPLE_RATE} Hz 와 다릅니다.")
    else:
        print("  경고: 샘플레이트가 섞여 있습니다. 분류기 성능에 영향을 줄 수 있습니다.")
        for rate, count in sorted(sample_rates.items()):
            print(f"    {rate:>7} Hz : {count}개")
        problems.append("데이터셋 전체 샘플레이트가 일관되지 않습니다.")

    print("\n[3] 전처리 해제 검증 실패 화자 (settingsVerified != true)")
    if unverified:
        for line in unverified:
            print(f"  · {line}")
        print("  → 위 화자는 분석 시 제외 여부를 검토하십시오.")
    else:
        print("  없음 — 모든 화자가 전처리 해제 검증을 통과했습니다.")

    print("\n[4] 모음별 · 성별별 수집 현황")
    genders = [g for g in ["F", "M", "X", "?"] if gender_counts.get(g)]
    header = f"{'성별':<8}" + "".join(f"{v:>7}" for v in VOWELS) + f"{'합계':>9}"
    print(header)
    print("-" * len(header))
    for gender in genders:
        row = f"{gender:<8}" + "".join(f"{vowel_gender.get((v, gender), 0):>7}" for v in VOWELS)
        print(row + f"{gender_counts[gender]:>9}")
    print("-" * len(header))
    totals = f"{'합계':<7}" + "".join(
        f"{sum(vowel_gender.get((v, g), 0) for g in genders):>7}" for v in VOWELS
    )
    print(totals + f"{sum(gender_counts.values()):>9}")

    print("\n[5] 모음별 · 피치별 수집 현황")
    print(header.replace("성별", "피치", 1))
    print("-" * len(header))
    for pitch in PITCHES:
        label = f"{pitch}·{PITCH_LABELS[pitch]}"
        row = f"{label:<7}" + "".join(f"{vowel_pitch.get((v, pitch), 0):>7}" for v in VOWELS)
        print(row + f"{pitch_counts.get(pitch, 0):>9}")

    print("\n[6] 결과")
    for warning in warnings:
        print(f"  경고  {warning}")
    for problem in problems:
        print(f"  문제  {problem}")
    if not problems:
        print(f"  통과 — 화자 {len(speaker_rows)}명, 문제 없음"
              + (f" (경고 {len(warnings)}건)" if warnings else ""))
        return 0
    print(f"\n  문제 {len(problems)}건, 경고 {len(warnings)}건")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
