#!/usr/bin/env python3
"""한국어 모음 음성 데이터 수집 — 로컬 업로드 서버.

프론트엔드는 GitHub Pages 가 서빙하므로 이 서버는 정적 파일을 제공하지 않는다.
역할은 세 가지다.

  1. WAV 및 세션 메타데이터를 실행 PC 의 로컬 디스크에 저장
  2. 수집 현황 대시보드 제공 (localhost 전용)
  3. GitHub Pages 오리진에 대한 CORS 허용

실행:
    ACCESS_CODE=... ALLOWED_ORIGIN=https://{user}.github.io \\
        python server.py --data-dir ./data
"""

from __future__ import annotations

import argparse
import html
import io
import json
import os
import re
import secrets
import statistics
import struct
import sys
import zipfile
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import Body, FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse, JSONResponse, Response

# ── 제약 ──

# {speakerId}_{gender}_{pitch}_{vowel}_{take}.wav
FILENAME_RE = re.compile(r"^spk_[a-z0-9]{1,8}_[MFX]_[NHL]_[a-z]{1,3}_\d{2}\.wav$")
#: 새 ID 는 서버가 매기는 순번(spk_1, spk_2 …).
#: 서버에 연결하지 못했을 때 쓰는 임시 랜덤 ID(spk_k7m2)와 예전 8자 형식도 함께 허용한다.
SPEAKER_ID_RE = re.compile(r"^spk_[a-z0-9]{1,8}$")
SPEAKER_SEQ_RE = re.compile(r"^spk_(\d+)$")
VOWEL_ORDER = ["a", "i", "u", "e", "o", "eu", "eo"]
#: 무음 토큰 — 발성 없이 3초. 화자별 noise floor 측정용이며 모음 집계에서 분리한다.
SILENCE_TOKEN = "sil"
VALID_VOWELS = set(VOWEL_ORDER) | {SILENCE_TOKEN}
PITCH_ORDER = ["N", "H", "L"]
PITCH_LABELS = {"N": "평상시", "H": "높음", "L": "낮음"}

MAX_FILE_BYTES = 20 * 1024 * 1024        # 파일당 20MB
MAX_SPEAKER_BYTES = 500 * 1024 * 1024    # 화자당 총 500MB
MAX_SESSION_JSON_BYTES = 2 * 1024 * 1024

INDEX_FILENAME = "_index.jsonl"

#: 학습 파이프라인(feature_utils.py)이 전제하는 샘플레이트.
#: 다른 값으로 들어온 WAV 는 오류 없이 인식률만 무너뜨리므로 여기서 거부한다.
#: 프론트에서 1차로 막지만, 구형 브라우저·직접 호출을 대비한 2차 방어선이다.
REQUIRED_SAMPLE_RATE = 48000

#: 수집 목표. /admin 진행률 카드에 쓴다.
TARGET_SPEAKERS = 25
MIN_SPEAKERS = 15
#: 남성 화자 목표. 오/우 판별의 병목이라 수집 중 실시간으로 확인해야 한다.
TARGET_MALE = 13

#: 고역 에너지 비율이 이보다 낮으면 대역 제한(내부 16kHz 처리 등)을 의심한다.
#: 프론트 QC_MIN_HF_RATIO 와 같은 값이어야 한다.
MIN_HF_RATIO = 1e-3

#: H/L 이 N 중앙 F0 대비 이 비율 안에 들면 피치가 분리되지 않은 것으로 본다.
#: verify_dataset.py 의 같은 이름 상수와 값을 맞춰야 한다.
F0_SEPARATION_RATIO = 0.1

#: 표 출력 순서용. 프론트 AGE_GROUPS 와 같은 순서.
AGE_ORDER = ["10s", "20s", "30s", "40s", "50s", "60s", "70s+"]

DEVICE_TYPE_LABELS = {
    "builtin": "내장",
    "usb": "USB",
    "headset": "헤드셋",
    "other": "기타",
}

app = FastAPI(title="Korean Vowel Collector", docs_url=None, redoc_url=None)


class Settings:
    """서버 시작 시 확정되는 실행 설정."""

    data_dir: Path = Path("./data")
    access_code: str = ""
    #: 설정하면 터널 밖에서도 대시보드를 열 수 있다(팀 공유용). 비어 있으면 localhost 전용.
    admin_token: str = ""


settings = Settings()


# ── 공통 헬퍼 ──


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace(
        "+00:00", "Z"
    )


def _fmt_ts(ts: float | None, with_year: bool = True) -> str:
    """업로드 시각(파일 mtime)을 로컬 시간 문자열로. 없으면 —."""
    if not ts:
        return "—"
    fmt = "%Y-%m-%d %H:%M:%S" if with_year else "%m-%d %H:%M:%S"
    return datetime.fromtimestamp(ts).strftime(fmt)


def _check_access_code(code: str | None) -> None:
    if not settings.access_code:
        # 코드 없이 서버를 띄우는 것은 사고이므로 시작 단계에서 막는다(main 참조).
        raise HTTPException(status_code=500, detail="서버에 접속 코드가 설정되지 않았습니다.")
    if code != settings.access_code:
        raise HTTPException(status_code=403, detail="접속 코드가 올바르지 않습니다.")


def _validate_speaker_id(speaker_id: str) -> str:
    if not SPEAKER_ID_RE.match(speaker_id or ""):
        raise HTTPException(status_code=400, detail="화자 ID 형식이 올바르지 않습니다.")
    return speaker_id


def _validate_filename(filename: str, speaker_id: str) -> str:
    # 경로 순회 차단 — 정규식이 이미 막지만 방어를 한 겹 더 둔다.
    if not filename or "/" in filename or "\\" in filename or ".." in filename:
        raise HTTPException(status_code=400, detail="파일명에 허용되지 않는 문자가 있습니다.")
    if not FILENAME_RE.match(filename):
        raise HTTPException(status_code=400, detail=f"파일명 규칙에 맞지 않습니다: {filename}")
    if not filename.startswith(f"{speaker_id}_"):
        raise HTTPException(status_code=400, detail="파일명과 화자 ID가 일치하지 않습니다.")
    vowel = filename[:-4].split("_")[4]
    if vowel not in VALID_VOWELS:
        raise HTTPException(status_code=400, detail=f"알 수 없는 모음 코드: {vowel}")
    return filename


def _validate_wav(data: bytes) -> dict[str, int]:
    """RIFF/WAVE 헤더와 16-bit PCM 여부를 확인하고 fmt 정보를 돌려준다."""
    if len(data) < 44:
        raise HTTPException(status_code=400, detail="WAV 파일이 너무 짧습니다.")
    if data[0:4] != b"RIFF" or data[8:12] != b"WAVE":
        raise HTTPException(status_code=400, detail="RIFF/WAVE 헤더가 아닙니다.")

    # fmt 청크를 찾아 파싱한다 (표준 44바이트 레이아웃이 아닐 수도 있으므로 순회).
    pos = 12
    while pos + 8 <= len(data):
        chunk_id = data[pos : pos + 4]
        (chunk_size,) = struct.unpack_from("<I", data, pos + 4)
        if chunk_id == b"fmt ":
            if chunk_size < 16:
                raise HTTPException(status_code=400, detail="fmt 청크가 손상되었습니다.")
            audio_format, channels, sample_rate = struct.unpack_from(
                "<HHI", data, pos + 8
            )
            (bits_per_sample,) = struct.unpack_from("<H", data, pos + 8 + 14)
            if audio_format != 1:
                raise HTTPException(
                    status_code=400,
                    detail=f"비압축 PCM 이 아닙니다 (audioFormat={audio_format}).",
                )
            if bits_per_sample != 16:
                raise HTTPException(
                    status_code=400,
                    detail=f"16-bit PCM 이 아닙니다 (bitsPerSample={bits_per_sample}).",
                )
            if sample_rate != REQUIRED_SAMPLE_RATE:
                raise HTTPException(
                    status_code=400,
                    detail=(
                        f"샘플레이트가 {sample_rate} Hz 입니다. "
                        f"이 연구는 {REQUIRED_SAMPLE_RATE} Hz 녹음만 사용할 수 있습니다."
                    ),
                )
            if channels != 1:
                raise HTTPException(
                    status_code=400,
                    detail=f"모노(1채널)가 아닙니다 (channels={channels}).",
                )
            return {
                "sampleRate": sample_rate,
                "channels": channels,
                "bitsPerSample": bits_per_sample,
            }
        pos += 8 + chunk_size + (chunk_size % 2)  # 청크는 짝수 바이트 정렬

    raise HTTPException(status_code=400, detail="fmt 청크를 찾을 수 없습니다.")


def speaker_sort_key(directory: Path) -> tuple[int, int, str]:
    """화자 폴더를 번호순으로 정렬한다.

    문자열 정렬이면 spk_1, spk_11, spk_2 순으로 나와 대시보드와 ZIP 순서가
    뒤섞인다. 서버에서 발급한 순번(spk_1 …)은 숫자로, 브라우저가 임시로 붙인
    ID(spk_ab12)는 그 뒤에 이름순으로 둔다.
    """
    m = SPEAKER_SEQ_RE.match(directory.name)
    if m:
        return (0, int(m.group(1)), "")
    return (1, 0, directory.name)


def _speaker_dir(speaker_id: str) -> Path:
    d = settings.data_dir / speaker_id
    d.mkdir(parents=True, exist_ok=True)
    return d


def _speaker_bytes(directory: Path) -> int:
    return sum(f.stat().st_size for f in directory.glob("*") if f.is_file())


def _unique_path(directory: Path, filename: str) -> Path:
    """이미 있는 파일은 덮어쓰지 않고 _dupN 접미사를 붙여 보존한다."""
    target = directory / filename
    if not target.exists():
        return target
    stem, suffix = filename[:-4], filename[-4:]
    n = 1
    while True:
        candidate = directory / f"{stem}_dup{n}{suffix}"
        if not candidate.exists():
            return candidate
        n += 1


#: 프록시를 거쳤음을 드러내는 헤더들. cloudflared 는 localhost 로 접속하므로
#: peer IP 만으로는 터널 경유 요청을 구분할 수 없다.
_PROXY_HEADERS = (
    "cf-connecting-ip",
    "cf-ray",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-proto",
)


ADMIN_COOKIE = "vc_admin"


def _is_localhost(request: Request) -> bool:
    """이 요청이 서버를 띄운 PC 자신에게서 온 것인가.

    cloudflared 는 이 서버에 127.0.0.1 로 접속하므로 peer IP 검사만으로는
    부족하다. 프록시 헤더와 Host 헤더까지 함께 확인한다.
    """
    peer = request.client.host if request.client else ""
    if peer not in {"127.0.0.1", "::1", "localhost"}:
        return False
    if any(h in request.headers for h in _PROXY_HEADERS):
        return False
    host_header = (request.headers.get("host") or "").rsplit(":", 1)[0].strip("[]")
    return host_header in {"127.0.0.1", "::1", "localhost", ""}


def _token_matches(supplied: str | None) -> bool:
    """토큰 비교. 상수 시간 비교를 쓰되 반드시 바이트로 넘긴다.

    `secrets.compare_digest` 는 str 을 받으면 ASCII 가 아닌 글자가 하나라도
    섞였을 때 TypeError 를 던진다. 토큰은 사람이 주소창에 붙여 넣는 값이라
    한글이나 공백이 딸려 들어올 수 있으므로, 인코딩해서 넘겨 예외 대신
    '불일치' 로 처리한다.
    """
    if not supplied or not settings.admin_token:
        return False
    return secrets.compare_digest(
        supplied.strip().encode("utf-8"), settings.admin_token.encode("utf-8")
    )


def _admin_authorized(request: Request) -> bool:
    """대시보드·다운로드·청취 접근 권한.

    기본은 localhost 전용이다. ADMIN_TOKEN 을 설정한 경우에만 터널 밖에서도
    토큰으로 열 수 있다 — 인식팀이 같은 화면을 보려면 이 방법을 쓴다.
    토큰이 없으면 예전과 똑같이 이 PC 에서만 열린다.
    """
    if _is_localhost(request):
        return True
    if not settings.admin_token:
        return False
    supplied = request.query_params.get("token") or request.cookies.get(ADMIN_COOKIE)
    return _token_matches(supplied)


def _require_admin(request: Request) -> None:
    if _admin_authorized(request):
        return
    if settings.admin_token:
        raise HTTPException(
            status_code=403,
            detail="접근 토큰이 필요합니다. 주소 끝에 ?token=... 을 붙이십시오.",
        )
    raise HTTPException(
        status_code=403,
        detail="대시보드는 서버를 실행한 PC 에서만 열 수 있습니다. "
        "팀과 공유하려면 ADMIN_TOKEN 환경변수를 설정하고 서버를 다시 시작하십시오.",
    )


# ── 엔드포인트 ──


@app.get("/api/status")
def api_status() -> dict[str, Any]:
    """프론트의 주기적 헬스체크 대상. 데이터는 노출하지 않는다."""
    return {"ok": True, "time": _now_iso()}


@app.get("/api/next-id")
def api_next_id(accessCode: str = "") -> dict[str, str]:
    """다음 화자 순번을 발급하고 폴더를 만들어 선점한다.

    브라우저는 다른 참가자가 몇 번까지 왔는지 알 수 없으므로 번호는 서버가
    매긴다. 폴더 생성 자체가 예약이라, 두 명이 동시에 시작해도 번호가 겹치지
    않는다. 중간에 그만둔 참가자의 빈 폴더는 대시보드 집계에서 제외된다.
    """
    _check_access_code(accessCode)

    used = 0
    if settings.data_dir.exists():
        for d in settings.data_dir.iterdir():
            if not d.is_dir():
                continue
            m = SPEAKER_SEQ_RE.match(d.name)
            if m:
                used = max(used, int(m.group(1)))

    speaker_id = f"spk_{used + 1}"
    (settings.data_dir / speaker_id).mkdir(parents=True, exist_ok=True)
    print(f"[{_now_iso()}] 화자 번호 발급 {speaker_id}", flush=True)
    return {"speakerId": speaker_id}


@app.post("/api/upload")
async def api_upload(
    file: UploadFile = File(...),
    speakerId: str = Form(...),
    filename: str = Form(...),
    accessCode: str = Form(...),
) -> JSONResponse:
    _check_access_code(accessCode)
    speaker_id = _validate_speaker_id(speakerId)
    safe_name = _validate_filename(filename, speaker_id)

    data = await file.read()
    if len(data) > MAX_FILE_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"파일이 너무 큽니다 ({len(data)} bytes, 최대 {MAX_FILE_BYTES}).",
        )

    fmt = _validate_wav(data)

    directory = _speaker_dir(speaker_id)
    if _speaker_bytes(directory) + len(data) > MAX_SPEAKER_BYTES:
        raise HTTPException(status_code=413, detail="화자당 저장 용량 한도를 초과했습니다.")

    path = _unique_path(directory, safe_name)
    path.write_bytes(data)

    print(
        f"[{_now_iso()}] saved {path.relative_to(settings.data_dir)} "
        f"({len(data)} bytes, {fmt['sampleRate']} Hz)",
        flush=True,
    )
    return JSONResponse(
        {
            "ok": True,
            "path": str(path.relative_to(settings.data_dir)),
            "bytes": len(data),
            "audio": fmt,
        }
    )


@app.post("/api/session")
def api_session(payload: dict[str, Any] = Body(...)) -> JSONResponse:
    _check_access_code(payload.get("accessCode"))

    session = payload.get("session")
    if not isinstance(session, dict):
        raise HTTPException(status_code=400, detail="session 객체가 필요합니다.")

    speaker_id = _validate_speaker_id(str(session.get("speakerId", "")))

    blob = json.dumps(session, ensure_ascii=False, indent=2)
    if len(blob.encode("utf-8")) > MAX_SESSION_JSON_BYTES:
        raise HTTPException(status_code=413, detail="session.json 이 너무 큽니다.")

    directory = _speaker_dir(speaker_id)
    (directory / "session.json").write_text(blob, encoding="utf-8")

    _update_index(session)

    print(
        f"[{_now_iso()}] session {speaker_id} "
        f"({len(session.get('recordings') or [])} recordings)",
        flush=True,
    )
    return JSONResponse({"ok": True, "speakerId": speaker_id})


def _update_index(session: dict[str, Any]) -> None:
    """_index.jsonl — 화자 1명당 1줄. 재제출 시 해당 줄을 갱신한다."""
    index_path = settings.data_dir / INDEX_FILENAME
    speaker_id = session["speakerId"]
    audio = session.get("audio") or {}
    recordings = session.get("recordings") or []
    entry = {
        "speakerId": speaker_id,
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
        "updatedAt": _now_iso(),
    }

    lines: list[str] = []
    if index_path.exists():
        for line in index_path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            try:
                if json.loads(line).get("speakerId") == speaker_id:
                    continue  # 옛 줄은 버리고 새 줄로 대체
            except json.JSONDecodeError:
                pass  # 손상된 줄은 그대로 보존한다
            lines.append(line)
    lines.append(json.dumps(entry, ensure_ascii=False))
    index_path.write_text("\n".join(lines) + "\n", encoding="utf-8")

@app.get("/admin", response_class=HTMLResponse)
def admin(request: Request) -> HTMLResponse:
    _require_admin(request)
    response = HTMLResponse(_render_admin(_collect()))
    # ?token=... 으로 들어왔으면 쿠키로 옮긴다. 그래야 페이지 안의 <audio> 와
    # ZIP 링크에 매번 토큰을 붙이지 않아도 되고, 주소창에서도 사라진다.
    token = request.query_params.get("token")
    if _token_matches(token):
        response.set_cookie(
            ADMIN_COOKIE, token, httponly=True, samesite="lax", max_age=12 * 3600
        )
    return response


def _collect() -> dict[str, Any]:
    """data/ 를 한 번 훑어 대시보드가 쓰는 모든 집계를 만든다."""
    speakers: list[dict[str, Any]] = []
    vowel_counts: Counter[str] = Counter()
    gender_counts: Counter[str] = Counter()
    pitch_counts: Counter[str] = Counter()
    age_counts: Counter[str] = Counter()
    region_counts: Counter[str] = Counter()
    device_counts: Counter[str] = Counter()
    age_gender: dict[tuple[str, str], int] = defaultdict(int)
    vowel_by_gender: dict[tuple[str, str], int] = defaultdict(int)
    vowel_by_pitch: dict[tuple[str, str], int] = defaultdict(int)
    recent: list[tuple[float, str]] = []
    qc_failed: list[tuple[str, str]] = []
    total_files = 0
    silence_total = 0

    # 모음 21 + 무음 1
    expected_per_speaker = len(VOWEL_ORDER) * len(PITCH_ORDER) + 1

    if settings.data_dir.exists():
        for directory in sorted(settings.data_dir.iterdir(), key=speaker_sort_key):
            if not directory.is_dir() or not SPEAKER_ID_RE.match(directory.name):
                continue
            wavs = sorted(directory.glob("*.wav"))
            session_exists = (directory / "session.json").exists()
            # 번호만 발급받고 그만둔 참가자의 빈 폴더는 화자로 세지 않는다.
            if not wavs and not session_exists:
                continue
            total_files += len(wavs)

            meta: dict[str, Any] = {}
            session_path = directory / "session.json"
            if session_path.exists():
                try:
                    meta = json.loads(session_path.read_text(encoding="utf-8"))
                except json.JSONDecodeError:
                    meta = {}

            gender = str(meta.get("gender") or "?")
            age = str(meta.get("ageGroup") or "?")
            region = str(meta.get("region") or "?")
            has_silence = False

            wav_mtimes: list[float] = []
            for wav in wavs:
                parts = wav.stem.split("_")
                if len(parts) >= 6:
                    pitch, vowel = parts[3], parts[4]
                    if vowel == SILENCE_TOKEN:
                        has_silence = True
                        silence_total += 1
                    else:
                        vowel_counts[vowel] += 1
                        pitch_counts[pitch] += 1
                        gender_counts[gender] += 1
                        vowel_by_gender[(vowel, gender)] += 1
                        vowel_by_pitch[(vowel, pitch)] += 1
                mtime = wav.stat().st_mtime
                wav_mtimes.append(mtime)
                recent.append(
                    (mtime, str(wav.relative_to(settings.data_dir)))
                )

            # 파일 mtime = 서버 디스크에 저장된 시각(≈업로드 시각). zip 병합으로
            # 들어온 데이터는 병합 시점으로 찍히므로 정확도는 그쪽이 떨어진다.
            first_upload = min(wav_mtimes) if wav_mtimes else None
            last_upload = max(wav_mtimes) if wav_mtimes else None

            audio = meta.get("audio") or {}
            device_type = str(audio.get("deviceType") or "?")
            recordings = meta.get("recordings") or []

            for rec in recordings:
                if rec.get("qcPassed") is False:
                    qc_failed.append((directory.name, str(rec.get("filename"))))

            # ── 화자별 F0: 피치 조건이 실제로 분리됐는가 ──
            # verify_dataset.py 를 돌려야만 보이던 값이라, 참가자가 아직 앞에
            # 있을 때 재녹음을 요청할 기회가 없었다. 여기서 바로 보여준다.
            f0: dict[str, float | None] = {}
            for p_id in PITCH_ORDER:
                values = [
                    r["medianF0Hz"]
                    for r in recordings
                    if r.get("pitch") == p_id
                    and r.get("vowel") != SILENCE_TOKEN
                    and isinstance(r.get("medianF0Hz"), (int, float))
                ]
                f0[p_id] = statistics.median(values) if values else None

            pitch_issue = ""
            ref = f0.get("N")
            if ref:
                for p_id, want in (("H", 1), ("L", -1)):
                    value = f0.get(p_id)
                    if value is None:
                        continue
                    diff = (value - ref) / ref
                    if abs(diff) <= F0_SEPARATION_RATIO:
                        pitch_issue = f"{p_id} 미분리"
                    elif (want > 0 and diff < 0) or (want < 0 and diff > 0):
                        pitch_issue = f"{p_id} 역방향"

            # ── 배경 소음 / 입력 레벨 ──
            noise_rms = next(
                (
                    r.get("rmsMean")
                    for r in recordings
                    if r.get("vowel") == SILENCE_TOKEN
                ),
                None,
            )
            hfs = [
                r["hfRatio"]
                for r in recordings
                if r.get("vowel") != SILENCE_TOKEN
                and isinstance(r.get("hfRatio"), (int, float))
            ]
            median_hf = statistics.median(hfs) if hfs else None

            peaks = [
                r["peakAmplitude"]
                for r in recordings
                if r.get("vowel") != SILENCE_TOKEN
                and isinstance(r.get("peakAmplitude"), (int, float))
            ]
            mean_peak = statistics.mean(peaks) if peaks else None

            age_counts[age] += 1
            region_counts[region] += 1
            device_counts[device_type] += 1
            age_gender[(age, gender)] += 1

            speakers.append(
                {
                    "id": directory.name,
                    "label": meta.get("speakerLabel") or "",
                    "files": len(wavs),
                    "gender": gender,
                    "ageGroup": age,
                    "region": region,
                    "sampleRate": audio.get("sampleRate", "?"),
                    "verified": audio.get("settingsVerified"),
                    "device": audio.get("deviceLabel") or "?",
                    "deviceType": device_type,
                    "capturePath": meta.get("capturePath") or "?",
                    "hasSession": session_path.exists(),
                    "hasSilence": has_silence,
                    "bytes": _speaker_bytes(directory),
                    "complete": len(wavs) >= expected_per_speaker
                    and session_path.exists(),
                    "rateOk": audio.get("sampleRate") == REQUIRED_SAMPLE_RATE,
                    "f0": f0,
                    "pitchIssue": pitch_issue,
                    "noiseRms": noise_rms,
                    "meanPeak": mean_peak,
                    "hfRatio": median_hf,
                    "firstUpload": first_upload,
                    "lastUpload": last_upload,
                    "files_list": [w.name for w in wavs],
                }
            )

    recent.sort(reverse=True)
    return {
        "speakers": speakers,
        "vowel_counts": vowel_counts,
        "gender_counts": gender_counts,
        "pitch_counts": pitch_counts,
        "age_counts": age_counts,
        "region_counts": region_counts,
        "device_counts": device_counts,
        "age_gender": age_gender,
        "vowel_by_gender": vowel_by_gender,
        "vowel_by_pitch": vowel_by_pitch,
        "recent": recent[:20],
        "qc_failed": qc_failed,
        "total_files": total_files,
        "silence_total": silence_total,
        "expected_per_speaker": expected_per_speaker,
    }


def _zip_bytes(paths: list[tuple[Path, str]]) -> bytes:
    """(실제 경로, ZIP 안 경로) 목록을 메모리 ZIP 으로 묶는다."""
    buffer = io.BytesIO()
    # WAV 는 압축이 거의 되지 않는다. 시간만 쓰므로 ZIP_STORED 를 쓴다.
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_STORED) as zf:
        for source, arcname in paths:
            zf.write(source, arcname)
    return buffer.getvalue()


@app.get("/admin/download/{speaker_id}.zip")
def admin_download_speaker(speaker_id: str, request: Request) -> Response:
    """화자 1명 폴더를 ZIP 으로 내려받는다. localhost 전용."""
    _require_admin(request)
    _validate_speaker_id(speaker_id)

    directory = settings.data_dir / speaker_id
    if not directory.is_dir():
        raise HTTPException(status_code=404, detail="해당 화자 폴더가 없습니다.")

    files = [
        (f, f"{speaker_id}/{f.name}") for f in sorted(directory.iterdir()) if f.is_file()
    ]
    return Response(
        content=_zip_bytes(files),
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{speaker_id}.zip"'},
    )


@app.get("/admin/download-all.zip")
def admin_download_all(request: Request) -> Response:
    """전체 데이터셋을 ZIP 으로 내려받는다. localhost 전용."""
    _require_admin(request)

    files: list[tuple[Path, str]] = []
    for directory in sorted(settings.data_dir.iterdir(), key=speaker_sort_key):
        if directory.is_dir() and SPEAKER_ID_RE.match(directory.name):
            for f in sorted(directory.iterdir()):
                if f.is_file():
                    files.append((f, f"{directory.name}/{f.name}"))
    index_path = settings.data_dir / INDEX_FILENAME
    if index_path.exists():
        files.append((index_path, INDEX_FILENAME))

    if not files:
        raise HTTPException(status_code=404, detail="내려받을 데이터가 없습니다.")

    stamp = datetime.now().strftime("%Y%m%d_%H%M")
    return Response(
        content=_zip_bytes(files),
        media_type="application/zip",
        headers={
            "Content-Disposition": f'attachment; filename="vowel_dataset_{stamp}.zip"'
        },
    )


@app.get("/admin/audio/{speaker_id}/{filename}")
def admin_audio(speaker_id: str, filename: str, request: Request) -> Response:
    """대시보드에서 바로 들어보기 위한 WAV 스트림. localhost 전용.

    청취 검수가 사실상 가장 중요한 품질 관문인데, 이게 없으면 탐색기를 열어
    폴더를 뒤져야 한다. 파일명 검증을 그대로 재사용해 경로 순회를 막는다.
    """
    _require_admin(request)
    _validate_speaker_id(speaker_id)
    if "/" in filename or "\\" in filename or ".." in filename:
        raise HTTPException(status_code=400, detail="잘못된 파일명입니다.")

    path = settings.data_dir / speaker_id / filename
    if not path.is_file() or path.suffix != ".wav":
        raise HTTPException(status_code=404, detail="파일이 없습니다.")
    return Response(content=path.read_bytes(), media_type="audio/wav")


# ── 대시보드 렌더링 ──


def _bar_chart(counts: Counter[str], labels: dict[str, str] | None = None) -> str:
    """가로 막대 그래프. 외부 라이브러리 없이 CSS 폭만으로 그린다."""
    if not counts:
        return "<div class=dim>데이터 없음</div>"
    top = max(counts.values())
    rows = []
    for key, value in counts.most_common():
        label = (labels or {}).get(key, key)
        pct = round(value / top * 100) if top else 0
        rows.append(
            f"<div class=hrow><span class=hlabel>{html.escape(str(label))}</span>"
            f"<span class=hbar><span style='width:{pct}%'></span></span>"
            f"<span class=hval>{value}</span></div>"
        )
    return "".join(rows)


def _heat_cell(value: int, target: int) -> str:
    """목표 대비 채움 정도를 색으로. 0=빨강 … 100%=초록."""
    ratio = min(1.0, value / target) if target else 0
    if value == 0:
        cls = "h0"
    elif ratio < 0.34:
        cls = "h1"
    elif ratio < 0.67:
        cls = "h2"
    elif ratio < 1.0:
        cls = "h3"
    else:
        cls = "h4"
    return f"<td class='heat {cls}'>{value}</td>"


def _render_admin(d: dict[str, Any]) -> str:
    e = html.escape
    speakers = d["speakers"]
    vowel_order = VOWEL_ORDER
    genders = ["F", "M", "X", "?"]

    done = sum(1 for s in speakers if s["complete"])
    male_done = sum(1 for s in speakers if s["complete"] and s["gender"] == "M")
    incomplete = [s["id"] for s in speakers if not s["complete"]]
    no_session = [s["id"] for s in speakers if not s["hasSession"]]
    # session.json 이 없으면 샘플레이트를 알 수 없을 뿐 "이상"은 아니다.
    # 둘을 섞으면 중도 이탈 화자가 매번 샘플레이트 경고로도 뜬다.
    rate_bad = [s["id"] for s in speakers if s["hasSession"] and not s["rateOk"]]
    no_device_type = [s["id"] for s in speakers if s["deviceType"] == "?"]
    no_silence = [s["id"] for s in speakers if not s["hasSilence"]]
    band_limited = [
        s["id"]
        for s in speakers
        if isinstance(s["hfRatio"], (int, float)) and s["hfRatio"] < MIN_HF_RATIO
    ]
    pitch_bad = [f"{s['id']}({s['pitchIssue']})" for s in speakers if s["pitchIssue"]]

    # ── 목표 진행률 ──
    def bar(current: int, target: int, label: str, minimum: int | None = None) -> str:
        pct = min(100, round(current / target * 100)) if target else 0
        note = f" · 최소 {minimum}" if minimum is not None else ""
        tone = (
            "ok"
            if current >= target
            else ("warn" if minimum is None or current >= minimum else "")
        )
        return (
            f"<div class='goal'><div class=goal-top><span>{label}</span>"
            f"<strong class={tone}>{current} / {target}{note}</strong></div>"
            f"<div class=bar><div class='fill {tone}' style='width:{pct}%'></div></div></div>"
        )

    goals = bar(done, TARGET_SPEAKERS, "완료 화자", MIN_SPEAKERS) + bar(
        male_done, TARGET_MALE, "남성 화자 (오/우 판별 병목)"
    )

    # ── 경고 ──
    def alert(title: str, items: list[str], hint: str) -> str:
        if not items:
            return ""
        shown = ", ".join(items[:12]) + (" …" if len(items) > 12 else "")
        return (
            f"<div class=alert><strong>{e(title)} ({len(items)})</strong>"
            f"<div class=mono>{e(shown)}</div><div class=hint>{e(hint)}</div></div>"
        )

    alerts = (
        alert("샘플레이트 이상", rate_bad, "48000 Hz 가 아닙니다. 학습셋에서 제외하십시오.")
        + alert(
            "피치 분리 실패",
            pitch_bad,
            "H/L 이 N 과 벌어지지 않았습니다. 참가자가 아직 있다면 그 자리에서 다시 받으십시오.",
        )
        + alert(
            "session.json 없음",
            no_session,
            "업로드가 끝까지 가지 못한 화자입니다. 참가자 화면에서 '다시 시도'를 누르거나, "
            "ZIP 으로 받아 수동 병합하십시오. 메타데이터가 없으면 이 화자는 쓸 수 없습니다.",
        )
        + alert(
            "미완료 화자",
            incomplete,
            f"파일이 {d['expected_per_speaker']}개(무음 1 + 모음 21) 미만입니다.",
        )
        + alert("무음 토큰 없음", no_silence, "배경 소음 기준이 없어 SNR 을 계산할 수 없습니다.")
        + alert(
            "대역 제한 의심",
            band_limited,
            "헤더는 48kHz 지만 8kHz 위쪽이 비어 있습니다. 휴대폰이나 통화용 오디오 "
            "경로로 녹음된 것으로 보이며, MFCC 상위 필터뱅크가 0 이 되어 정상 녹음과 "
            "체계적으로 달라집니다. 학습셋에서 제외하십시오.",
        )
        + alert("장치 유형 미기록", no_device_type, "구버전 사이트로 수집된 화자입니다.")
        + alert(
            "품질검사 미통과 녹음",
            [name for _, name in d["qc_failed"]],
            "청취 후 학습셋 포함 여부를 판단하십시오.",
        )
    ) or "<div class=alert-ok>이상 없음</div>"

    # ── 모음 × 성별 히트맵 (목표: 화자 25명 × 피치 3 = 셀당 75) ──
    cell_target = TARGET_SPEAKERS * len(PITCH_ORDER)
    heat_head = "".join(f"<th>{v}</th>" for v in vowel_order)
    heat_rows = "".join(
        f"<tr><th>{g}</th>"
        + "".join(
            _heat_cell(d["vowel_by_gender"].get((v, g), 0), cell_target)
            for v in vowel_order
        )
        + f"<td><strong>{d['gender_counts'].get(g, 0)}</strong></td></tr>"
        for g in genders
        if d["gender_counts"].get(g, 0) > 0
    ) or f"<tr><td colspan={len(vowel_order) + 2}>데이터 없음</td></tr>"

    totals_row = (
        "<tr><th>합계</th>"
        + "".join(
            f"<td><strong>{d['vowel_counts'].get(v, 0)}</strong></td>"
            for v in vowel_order
        )
        + f"<td><strong>{sum(d['vowel_counts'].values())}</strong></td></tr>"
    )

    pitch_rows = "".join(
        f"<tr><th>{p} · {PITCH_LABELS[p]}</th>"
        + "".join(f"<td>{d['vowel_by_pitch'].get((v, p), 0)}</td>" for v in vowel_order)
        + f"<td><strong>{d['pitch_counts'].get(p, 0)}</strong></td></tr>"
        for p in PITCH_ORDER
    )

    # ── 연령대 × 성별 ──
    ages = [a for a in AGE_ORDER if d["age_counts"].get(a)] + [
        a for a in d["age_counts"] if a not in AGE_ORDER
    ]
    ag_rows = "".join(
        f"<tr><th>{e(a)}</th>"
        + "".join(f"<td>{d['age_gender'].get((a, g), 0)}</td>" for g in ["F", "M", "X", "?"])
        + f"<td><strong>{d['age_counts'].get(a, 0)}</strong></td></tr>"
        for a in ages
    ) or "<tr><td colspan=6>데이터 없음</td></tr>"

    # ── 화자별 F0 · 소음 · 레벨 + 청취 ──
    def f0_cell(value: float | None) -> str:
        return f"{value:.0f}" if value else "—"

    detail_rows = []
    for s in speakers:
        players = "".join(
            f"<div class=clip><span class=mono>{e(name)}</span>"
            f"<audio controls preload=none src='/admin/audio/{e(s['id'])}/{e(name)}'></audio></div>"
            for name in s["files_list"]
        ) or "<div class=dim>파일 없음</div>"
        noise = (
            f"{s['noiseRms']:.4f}"
            if isinstance(s["noiseRms"], (int, float))
            else "—"
        )
        noise_cls = (
            "bad"
            if isinstance(s["noiseRms"], (int, float)) and s["noiseRms"] > 0.01
            else ""
        )
        peak = f"{s['meanPeak']:.3f}" if isinstance(s["meanPeak"], (int, float)) else "—"
        if isinstance(s["hfRatio"], (int, float)):
            hf = f"{s['hfRatio']:.3f}" if s["hfRatio"] >= 0.001 else f"{s['hfRatio']:.1e}"
            hf_cls = "bad" if s["hfRatio"] < MIN_HF_RATIO else ""
        else:
            hf, hf_cls = "—", ""
        peak_cls = (
            "warn"
            if isinstance(s["meanPeak"], (int, float)) and s["meanPeak"] < 0.15
            else ""
        )
        detail_rows.append(
            f"<tr>"
            f"<td class=mono>{e(s['id'])}</td>"
            f"<td>{e(str(s['label'])) or '—'}</td>"
            f"<td>{f0_cell(s['f0'].get('N'))}</td>"
            f"<td>{f0_cell(s['f0'].get('H'))}</td>"
            f"<td>{f0_cell(s['f0'].get('L'))}</td>"
            f"<td class='{'bad' if s['pitchIssue'] else 'ok'}'>"
            f"{e(s['pitchIssue']) if s['pitchIssue'] else '분리됨'}</td>"
            f"<td class='{noise_cls}'>{noise}</td>"
            f"<td class='{peak_cls}'>{peak}</td>"
            f"<td class='{hf_cls}'>{hf}</td>"
            f"</tr>"
            f"<tr class=cliprow><td colspan=9>"
            f"<details><summary>녹음 {len(s['files_list'])}개 들어보기</summary>"
            f"<div class=clips>{players}</div></details></td></tr>"
        )
    detail_table = "".join(detail_rows) or "<tr><td colspan=9>데이터 없음</td></tr>"

    speaker_rows = "".join(
        f"<tr>"
        f"<td class=mono><a href='/admin/download/{e(s['id'])}.zip'>{e(s['id'])}</a></td>"
        f"<td>{e(str(s['label'])) or '—'}</td>"
        f"<td class='{'' if s['complete'] else 'warn'}'>{s['files']}</td>"
        f"<td>{e(str(s['gender']))}</td>"
        f"<td>{e(str(s['ageGroup']))}</td>"
        f"<td>{e(str(s['region']))}</td>"
        f"<td class='{'' if s['rateOk'] else 'bad'}'>{e(str(s['sampleRate']))}</td>"
        f"<td class='{'bad' if s['verified'] is False else ''}'>"
        f"{'—' if s['verified'] is None else ('OK' if s['verified'] else 'FAIL')}</td>"
        f"<td class='{'' if s['deviceType'] != '?' else 'warn'}'>"
        f"{e(DEVICE_TYPE_LABELS.get(str(s['deviceType']), str(s['deviceType'])))}</td>"
        f"<td>{e(str(s['device']))}</td>"
        f"<td class='{'' if s['hasSilence'] else 'warn'}'>{'있음' if s['hasSilence'] else '없음'}</td>"
        f"<td>{s['bytes'] / 1_048_576:.1f} MB</td>"
        f"<td class=mono>{_fmt_ts(s['lastUpload'])}</td>"
        f"</tr>"
        for s in speakers
    ) or "<tr><td colspan=13>아직 수집된 화자가 없습니다.</td></tr>"

    recent_rows = "".join(
        f"<tr><td class=mono>{_fmt_ts(ts)}</td>"
        f"<td class=mono>{e(name)}</td></tr>"
        for ts, name in d["recent"]
    ) or "<tr><td colspan=2>없음</td></tr>"

    pitch_cards = "".join(
        f"<div class=card><div class=n>{d['pitch_counts'].get(p, 0)}</div>"
        f"<div class=l>{p} · {PITCH_LABELS[p]}</div></div>"
        for p in PITCH_ORDER
    )

    return f"""<!doctype html>
<html lang=ko><head><meta charset=utf-8>
<title>수집 현황</title>
<style>
 body {{ font-family: -apple-system, "Apple SD Gothic Neo", "Malgun Gothic", sans-serif;
        background:#12161c; color:#e8edf3; margin:0; padding:32px; }}
 h1 {{ margin:0 0 6px; font-size:26px; }}
 h2 {{ margin:34px 0 10px; font-size:18px; color:#6fb6f0; }}
 .sub {{ color:#93a2b3; margin-bottom:24px; font-size:14px; }}
 .cards {{ display:flex; gap:16px; flex-wrap:wrap; }}
 .card {{ background:#1a212b; border:1px solid #2c3744; border-radius:10px;
          padding:16px 22px; min-width:140px; }}
 .card .n {{ font-size:30px; font-weight:600; }}
 .card .l {{ color:#93a2b3; font-size:14px; }}
 table {{ border-collapse:collapse; width:100%; font-size:14px; }}
 th, td {{ border:1px solid #2c3744; padding:7px 11px; text-align:left; }}
 th {{ background:#1a212b; color:#93a2b3; font-weight:500; }}
 td.bad, .bad {{ color:#ff7b7b; font-weight:600; }}
 td.warn, .warn {{ color:#ffc46b; font-weight:600; }}
 .ok {{ color:#7bd88f; font-weight:600; }}
 .dim {{ color:#93a2b3; font-size:14px; }}
 .mono {{ font-family: ui-monospace, Menlo, Consolas, monospace; }}
 .mono a {{ color:#6fb6f0; }}
 .cols {{ display:flex; gap:24px; flex-wrap:wrap; align-items:flex-start; }}
 .col {{ flex:1; min-width:280px; }}
 .goals {{ display:flex; gap:20px; flex-wrap:wrap; margin:8px 0 4px; }}
 .goal {{ flex:1; min-width:280px; }}
 .goal-top {{ display:flex; justify-content:space-between; font-size:14px;
              color:#93a2b3; margin-bottom:6px; }}
 .bar {{ height:10px; background:#1a212b; border:1px solid #2c3744;
         border-radius:5px; overflow:hidden; }}
 .bar .fill {{ height:100%; background:#4f9dde; }}
 .bar .fill.ok {{ background:#7bd88f; }}
 .bar .fill.warn {{ background:#ffc46b; }}
 .alert {{ background:#2a1f22; border:1px solid #5c3238; border-left:4px solid #ff7b7b;
           border-radius:8px; padding:12px 16px; margin-bottom:10px; font-size:14px; }}
 .alert .mono {{ color:#e8edf3; margin:6px 0 4px; word-break:break-all; }}
 .alert .hint {{ color:#93a2b3; font-size:13px; }}
 .alert-ok {{ color:#7bd88f; font-size:14px; }}
 .dl {{ display:inline-block; background:#1a212b; border:1px solid #2c3744;
        border-radius:8px; padding:9px 16px; color:#6fb6f0; text-decoration:none;
        font-size:14px; margin-top:10px; }}
 .dl:hover {{ border-color:#6fb6f0; }}
 .hrow {{ display:flex; align-items:center; gap:10px; margin-bottom:5px; font-size:13px; }}
 .hlabel {{ width:90px; color:#93a2b3; flex:none; text-align:right; }}
 .hbar {{ flex:1; height:14px; background:#1a212b; border:1px solid #2c3744;
          border-radius:3px; overflow:hidden; }}
 .hbar span {{ display:block; height:100%; background:#4f9dde; }}
 .hval {{ width:34px; flex:none; text-align:right; }}
 td.heat {{ text-align:center; font-weight:600; }}
 .h0 {{ background:#3a1f22; color:#ff9b9b; }}
 .h1 {{ background:#3a2a1c; color:#ffc46b; }}
 .h2 {{ background:#34321c; color:#ffe08a; }}
 .h3 {{ background:#233520; color:#b6e08a; }}
 .h4 {{ background:#1e3a26; color:#7bd88f; }}
 .cliprow td {{ background:#151b23; }}
 .clips {{ display:flex; flex-wrap:wrap; gap:10px; margin-top:10px; }}
 .clip {{ background:#1a212b; border:1px solid #2c3744; border-radius:8px;
          padding:8px 10px; font-size:12px; }}
 .clip audio {{ display:block; height:32px; margin-top:5px; width:230px; }}
 summary {{ cursor:pointer; color:#6fb6f0; font-size:13px; }}
</style></head><body>
<h1>모음 데이터 수집 현황</h1>
<div class=sub>갱신 {_now_iso()} · 화면에 보일 때만 60초마다 갱신 ·
  <span class=mono>{e(str(settings.data_dir.resolve()))}</span></div>

<h2>목표 대비 진행률</h2>
<div class=goals>{goals}</div>

<h2>확인이 필요한 것</h2>
{alerts}

<h2>집계</h2>
<div class=cards>
  <div class=card><div class=n>{len(speakers)}</div><div class=l>화자 수</div></div>
  <div class=card><div class=n>{d['total_files']}</div><div class=l>WAV 파일</div></div>
  <div class=card><div class=n>{d['silence_total']}</div><div class=l>무음 토큰</div></div>
  <div class=card><div class=n>{sum(1 for s in speakers if s['hasSession'])}</div>
    <div class=l>session.json</div></div>
  <div class=card><div class=n>{sum(1 for s in speakers if s['verified'] is False)}</div>
    <div class=l>전처리 검증 실패</div></div>
  {pitch_cards}
</div>

<h2>화자별 F0 · 소음 · 입력 레벨</h2>
<div class=sub>N/H/L 중앙 F0(Hz)가 실제로 벌어졌는지 봅니다.
  참가자가 아직 앞에 있을 때 다시 받는 것이 사후 배제보다 훨씬 쌉니다.
  배경 소음 RMS가 0.01을 넘거나 평균 피크가 0.15 미만이면 색으로 표시됩니다.
  <strong>고역비</strong>는 9~12kHz 대비 4~6kHz 에너지로, 0.001 미만이면 헤더만
  48kHz 이고 실제로는 8kHz 에서 잘린 녹음입니다(휴대폰·통화용 경로).</div>
<table><thead><tr>
<th>화자 ID</th><th>표시</th><th>N</th><th>H</th><th>L</th><th>피치 분리</th>
<th>배경 소음</th><th>평균 피크</th><th>고역비</th>
</tr></thead><tbody>{detail_table}</tbody></table>

<div class=cols>
  <div class=col>
    <h2>연령대 분포</h2>
    {_bar_chart(d['age_counts'])}
  </div>
  <div class=col>
    <h2>지역 분포</h2>
    {_bar_chart(d['region_counts'])}
  </div>
  <div class=col>
    <h2>장치 유형</h2>
    {_bar_chart(d['device_counts'], DEVICE_TYPE_LABELS)}
  </div>
</div>

<h2>연령대 × 성별</h2>
<table style="max-width:520px"><thead><tr>
<th>연령대</th><th>여성</th><th>남성</th><th>기타</th><th>미상</th><th>합계</th>
</tr></thead><tbody>{ag_rows}</tbody></table>

<h2>모음 × 성별 (셀 목표 {cell_target}개 대비)</h2>
<table><thead><tr><th>성별</th>{heat_head}<th>합계</th></tr></thead>
<tbody>{heat_rows}{totals_row}</tbody></table>

<h2>모음 × 피치</h2>
<table><thead><tr><th>피치</th>{heat_head}<th>합계</th></tr></thead>
<tbody>{pitch_rows}</tbody></table>

<h2>화자 목록 <span class=sub>(화자 ID를 누르면 그 폴더를 ZIP으로 내려받습니다)</span></h2>
<table><thead><tr>
<th>화자 ID</th><th>표시</th><th>파일</th><th>성별</th><th>연령</th><th>지역</th>
<th>SR</th><th>전처리</th><th>유형</th><th>장치</th><th>무음</th><th>용량</th><th>마지막 업로드</th>
</tr></thead><tbody>{speaker_rows}</tbody></table>
<a class=dl href="/admin/download-all.zip">전체 데이터셋 ZIP 내려받기</a>

<h2>최근 업로드</h2>
<table style="max-width:520px"><thead><tr><th>시각</th><th>파일</th></tr></thead>
<tbody>{recent_rows}</tbody></table>

<script>
// 화면에 보일 때만 새로고침한다.
//
// meta refresh 로 무조건 30초마다 다시 불러오면, 팀원이 이 페이지를 배경 탭에
// 열어둔 채 잊어버렸을 때 터널로 하루 수천 건이 나간다(무료 플랜 한도를 갉아먹음).
// 탭을 실제로 보고 있을 때만 갱신하고, 다시 돌아왔을 때 오래됐으면 즉시 불러온다.
(function () {{
  var PERIOD = 60000;
  var loadedAt = Date.now();
  setInterval(function () {{
    if (document.visibilityState === "visible") location.reload();
  }}, PERIOD);
  document.addEventListener("visibilitychange", function () {{
    if (document.visibilityState === "visible" && Date.now() - loadedAt > PERIOD) {{
      location.reload();
    }}
  }});
}})();
</script>
</body></html>"""


# ── 시작 ──


def main() -> None:
    parser = argparse.ArgumentParser(description="모음 데이터 수집 업로드 서버")
    parser.add_argument(
        "--data-dir",
        default=os.environ.get("DATA_DIR", "./data"),
        help="저장 루트 (기본값 ./data, 환경변수 DATA_DIR 로도 지정 가능)",
    )
    parser.add_argument("--host", default="127.0.0.1", help="바인드 주소 (기본 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8000)
    args = parser.parse_args()

    access_code = os.environ.get("ACCESS_CODE", "").strip()
    if not access_code:
        sys.exit(
            "ACCESS_CODE 환경변수가 필요합니다.\n"
            "  예) ACCESS_CODE=soridt2026 ALLOWED_ORIGIN=https://USER.github.io "
            "python server.py --data-dir ./data\n"
            "코드를 소스에 하드코딩하지 마십시오."
        )

    settings.access_code = access_code
    settings.admin_token = os.environ.get("ADMIN_TOKEN", "").strip()
    settings.data_dir = Path(args.data_dir).expanduser().resolve()
    settings.data_dir.mkdir(parents=True, exist_ok=True)

    # 터널 URL 은 공개 주소이므로 오리진 제한이 1차 방어선이다.
    # allow_origins=["*"] 는 쓰지 않는다.
    origins = [
        o.strip().rstrip("/")
        for o in os.environ.get("ALLOWED_ORIGIN", "").split(",")
        if o.strip()
    ]
    origins.append("http://localhost:5173")  # 개발용
    if not any(o.startswith("https://") for o in origins):
        print(
            "경고: ALLOWED_ORIGIN 이 설정되지 않았습니다. "
            "GitHub Pages 에서의 업로드가 CORS 로 차단됩니다.\n"
            "  ALLOWED_ORIGIN=https://USER.github.io 를 지정하십시오.",
            file=sys.stderr,
        )

    app.add_middleware(
        CORSMiddleware,
        allow_origins=origins,
        allow_methods=["POST", "GET", "OPTIONS"],
        allow_headers=["*"],
    )

    print(f"데이터 저장 위치 : {settings.data_dir}")
    print(f"허용 오리진      : {', '.join(origins)}")
    if settings.admin_token:
        print(f"대시보드         : http://127.0.0.1:{args.port}/admin")
        print(
            "                   팀 공유: {터널주소}/admin?token=" + settings.admin_token
        )
        print("                   ※ 이 주소를 아는 사람은 음성 파일을 듣고 내려받을 수 있습니다.")
    else:
        print(f"대시보드         : http://127.0.0.1:{args.port}/admin (이 PC 전용)")
        print("                   팀과 공유하려면 ADMIN_TOKEN 환경변수를 설정하십시오.")

    import uvicorn

    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
