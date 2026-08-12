# 한국어 모음 음성 데이터 수집

한국어 단모음 7개(아·이·우·에·오·으·어)를 수집하는 웹 애플리케이션입니다.
SVM + MFCC 기반 모음 분류기 학습용 데이터를 모으는 것이 목적이며, 참가자가 자신의
PC 브라우저에서 접속해 스스로 녹음을 진행합니다.

| 구성 | 기술 | 배치 |
|---|---|---|
| 프론트엔드 | TypeScript + React + Vite | GitHub Pages (공개 HTTPS, 상시 가동) |
| 백엔드 | Python FastAPI | 연구용 PC 로컬 실행 (업로드 API 전용) |
| 연결 | Cloudflare Tunnel | 로컬 API를 HTTPS로 노출 |

**녹음 파일은 외부 클라우드가 아니라 서버를 실행한 PC의 로컬 디스크에 저장됩니다.**
페이지 자체는 GitHub Pages에 있으므로 PC가 꺼져 있어도 접속은 되며, 이때는 업로드만
실패하고 ZIP 다운로드 폴백이 작동합니다.

---

## 1. 음향 품질에 관한 설계 원칙

이 앱은 다음 다섯 가지를 강제합니다. 위반하면 수집한 데이터를 쓸 수 없습니다.

1. **MediaRecorder를 쓰지 않습니다.** WebM/Opus 손실 압축은 포먼트 구조를 훼손합니다.
   `AudioWorkletNode`로 Float32 raw PCM을 수집한 뒤 16-bit PCM WAV로 직접 인코딩합니다.
   ([public/recorder-worklet.js](public/recorder-worklet.js), [src/audio/wav.ts](src/audio/wav.ts))
2. **브라우저 오디오 전처리를 모두 끕니다.** `echoCancellation`·`noiseSuppression`·
   `autoGainControl`을 false로 요청한 뒤 `getSettings()`로 **실제로 꺼졌는지 검증**합니다.
   하나라도 켜져 있으면 화면 상단에 경고 배너를 띄우고 `settingsVerified: false`로 기록합니다.
3. **샘플레이트를 강제 리샘플링하지 않습니다.** 48000 Hz를 요청하되 실제
   `audioContext.sampleRate`를 WAV 헤더와 메타데이터 양쪽에 기록합니다.
   대신 **48000 Hz가 아니면 아예 수집하지 않습니다.** 요청은 브라우저가 무시할 수
   있고, 다른 샘플레이트로 받은 파일은 `feature_utils.py`(48kHz 전제)에서 프레임이
   어긋난 채 계산되어 **아무 오류 없이 인식률만 무너집니다.** 마이크 확인 화면에서
   진행을 막고(1차), 서버가 업로드를 400으로 거부하고(2차), `verify_dataset.py`가
   절대 기준으로 다시 검사합니다(3차).
4. **녹음 시작 신호 앞뒤에 여유를 둡니다.** push-to-talk 에서는 키를 누르는 것과
   소리를 내는 것이 사실상 동시라, 그 시점부터 모으면 모음의 어택이 잘립니다.
   레코더가 상시 300ms 링버퍼를 돌려 "누르기 직전" 구간을 앞에 붙이고, 손을 뗀 뒤
   200ms를 더 받습니다. ([src/audio/recorder.ts](src/audio/recorder.ts))
5. **업로드 실패 시 로컬 ZIP 다운로드로 폴백합니다.** 녹음본은 IndexedDB에 보관되므로
   새로고침이나 브라우저 재시작 후에도 남아 있습니다.

---

## 2. 수집 프로토콜

토큰 형식은 **isolated sustained vowel**입니다. 지속 모음은 방언·발화속도에 무관하고
시간 불변이며(arXiv 1812.05888), 전시에서의 발성 형태와 토큰 타입이 일치합니다.

| 항목 | 사양 | 근거 |
|---|---|---|
| 발화 길이 | "최소 3초 쭉" 지시, **녹음 버퍼 5초**. 길이 강제 없음 | 반응 지연을 고려하면 2초 창은 유효 구간이 1초 미만. 임상 2초·LSM 실험 3초 기준을 상회 |
| 피치 조건 | 평상시(N) / 높음(H) / 낮음(L) 3단계, gliding 제외 | Saarbruecken 4조건에서 활공만 제외. 설치에서 피치가 궤적에 매핑되므로 입력 피치 변동이 큼 |
| 녹음 트리거 | push-to-talk(스페이스바 홀드, 원격 자율) / 카운트다운 UI(현장). 링크로 전환 | 시작 타이밍 문제를 원천 제거 |
| 토큰 수 | 무음 1 + 7모음 × 3피치 × 1테이크 = **22토큰** (여유 시 2테이크 = 43) | 화자당 40~80초 발성, 총 3~5분 — 이동 수집 가능 |
| 무음 토큰 | 발성 전 **3.5초 무음 1개**. 트리거 설정과 무관하게 고정 길이 | 화자별 noise floor 실측 → SNR 계산, 채널 불일치 원인 분리, noise augmentation 참조 |

**제시 순서**: 맨 앞에 무음 토큰 1개를 받고, 그다음 피치를 N 전체 → H 전체 → L 전체로
블록화합니다(매 토큰마다 피치를 바꾸면 참가자가 기준 피치를 잃습니다).

**모음 순서는 화자마다 한 번만 무작위로 정하고 세 블록에서 동일하게 씁니다.** 블록마다
다시 섞으면 참가자가 매번 화면을 새로 읽어야 하고, 같은 모음의 N·H·L 이 서로 다른
피로도 지점에서 녹음됩니다. 화자 간에는 순서가 달라 순서 효과가 상쇄됩니다.

무음 토큰은 검사 기준이 정반대입니다 — 소리가 "들어가면" 실패입니다(RMS 0.02 또는
피크 0.25 초과 시 재녹음 요구).

### 링크로 바꿀 수 있는 것

빌드 없이 참가자 링크의 쿼리 파라미터로 전환합니다. 기본값은
[src/constants.ts](src/constants.ts)의 `TRIGGER_DEFAULT` · `TAKES_DEFAULT`입니다.

| 파라미터 | 값 | 기본 | 의미 |
|---|---|---|---|
| `trigger` | `hold` / `countdown` | `hold` | 스페이스바 홀드 / 3-2-1 카운트다운 후 5초 |
| `takes` | `1` / `2` | `1` | 22토큰 / 43토큰 (무음 1개 포함) |
| `admin` | `1` / `0` | 꺼짐 | 관리자 모드 — 아래 참조. **참가자 링크에 붙이지 마십시오** |

> **`tier` 는 트리거와 다른 축입니다.** Tier1 = UFO GX 고정 장비, Tier2 = 잡다한
> 브라우저 장치를 뜻하며, 사후에 `capturePath` + `deviceType` 조합으로 계산합니다.
> `trigger`(hold/countdown)와 섞어 부르지 마십시오.

### 관리자 모드

참가자 화면은 기술 정보를 일절 보여주지 않습니다(수치·파일명·샘플레이트·전처리
설정·서버 설정 버튼). 파형과 오디오 재생만 남겨 본인이 제대로 녹음됐는지 확인할 수
있게 합니다.

주소에 `?admin=1` 을 붙이면 감춘 항목이 다시 보입니다. 현장에서 마이크를 점검할 때
쓰고, 참가자에게 넘기기 전에 `?admin=0` 으로 끄십시오. 보안 장치가 아니라
**오조작 방지**가 목적입니다 — 특히 `설정 초기화` 버튼은 참가자가 잘못 누르면
세션이 통째로 날아갑니다.

`make_link.py --trigger countdown --takes 2` 로 생성하십시오. 2테이크로 수집했다면
검증도 `verify_dataset.py --takes 2` 로 실행해야 합니다.

### 자동 품질 검사

각 녹음 직후 다음을 검사하고, 위반 시 재녹음을 요구합니다.

재녹음을 요구하는 항목(차단):

- 피크 진폭 > 0.99 (클리핑)
- 구간 평균 RMS < 0.005 (사실상 무음)
- **트림 후 유효 발성 길이 < 3.0초** — 앞뒤 무음을 제외한 최장 연속 발성 구간 기준

경고만 하는 항목(진행 가능):

- 구간 평균 RMS < 0.02 — 무음은 아니지만 입력이 낮습니다. 노트북 내장 마이크는
  기본 게인이 낮아 흔하며, 막을 정도는 아니지만 다음 녹음에서 개선을 유도합니다.

H/L 토큰이 해당 화자의 N 중앙 F0 대비 ±10% 이내이거나 방향이 반대이면
**경고만** 표시합니다(재녹음을 강제하지 않음). 참가자가 낼 수 있는 음역이 좁을 수
있고, 여기서 막으면 세션이 끝나지 않기 때문입니다. `verify_dataset.py`가 같은 검사를
데이터셋 전체에 다시 수행하므로 사후 판단이 가능합니다.

> 같은 시행에서 3회 연속 실패하면 참가자가 갇히지 않도록 진행을 허용하되,
> 해당 녹음의 메타데이터에 `qcPassed: false`를 남깁니다. `verify_dataset.py`가 이
> 목록을 출력하므로 학습셋에서 제외할지 사후에 판단할 수 있습니다.

F0는 브라우저에서 자기상관으로 추정합니다(12kHz 데시메이션 + 최대치 90% 이상인
첫 국소 피크 + 포물선 보간). 옥타브 오류를 피하기 위한 구성이며, 합성 모음 신호
85~330Hz 구간에서 오차 0.1% 이내입니다. ([src/audio/analysis.ts](src/audio/analysis.ts))

---

## 3. 데이터 형식

### 파일명

```
{speakerId}_{gender}_{pitch}_{vowel}_{take}.wav
예) spk_a3f9k2m1_F_N_a_01.wav
```

- `gender`: `M` / `F` / `X`
- `pitch`: `N`(평상시) / `H`(높음) / `L`(낮음)
- `vowel`: `a` `i` `u` `e` `o` `eu` `eo` (ASCII 로마자 — 한글 파일명 금지)
  · `sil` = 무음 토큰 (`{speakerId}_{gender}_N_sil_01.wav`). 모음 집계에서 분리됩니다
- `take`: 2자리 zero-pad

### 저장 구조

```
data/
├── spk_a3f9k2m1/
│   ├── session.json
│   ├── spk_a3f9k2m1_F_N_a_01.wav
│   └── ...
├── spk_b7c2n4p8/
└── _index.jsonl        # 화자 1명당 1줄, 전체 현황 추적용
```

### session.json

```json
{
  "speakerId": "spk_a3f9k2m1",
  "gender": "F",
  "ageGroup": "20s",
  "region": "seoul",
  "isNativeKorean": true,
  "consentAt": "2026-08-08T14:22:31.000Z",
  "capturePath": "web",
  "audio": {
    "sampleRate": 48000,
    "requestedSampleRate": 48000,
    "channelCount": 1,
    "echoCancellation": false,
    "noiseSuppression": false,
    "autoGainControl": false,
    "settingsVerified": true,
    "deviceLabel": "MacBook Pro Microphone",
    "deviceType": "builtin"
  },
  "client": { "userAgent": "...", "platform": "macOS" },
  "recordings": [
    {
      "filename": "spk_a3f9k2m1_F_N_a_01.wav",
      "pitch": "N", "vowel": "a", "take": 1,
      "durationSec": 5.0,
      "trimmedNucleusSec": 3.42,
      "medianF0Hz": 182.5,
      "peakAmplitude": 0.71,
      "rmsMean": 0.084,
      "recordedAt": "2026-08-08T14:31:02.000Z",
      "qcPassed": true
    }
  ]
}
```

`audio` 블록은 **채널 불일치 분석에 필수**입니다. 서로 다른 마이크·샘플레이트로 수집된
데이터가 섞이면 분류기 성능이 급락하며, 이 메타데이터가 있어야 사후에 원인을 추적하고
필요 시 해당 화자를 제외할 수 있습니다.

특히 다음 두 필드는 **첫 화자를 받기 전에** 반드시 들어가 있어야 합니다. 나중에
추가하면 이미 수집한 화자에는 값이 없어 소급이 불가능합니다.

- **`capturePath`** (`web` / `vscode`) — 이 사이트를 거치면 항상 `web`. 값 자체보다,
  VSCode 수집분과 한 폴더에 섞였을 때 파일 안에서 출처를 되짚을 수 있다는 점이
  중요합니다. 사후 tier 재배정의 전제입니다.
- **`deviceType`** (`builtin` / `usb` / `headset` / `other`) — 마이크 확인 화면에서
  참가자가 직접 고릅니다. `deviceLabel` 은 브라우저가 주는 자유 문자열이라
  유형 추론이 불가능합니다(macOS는 `"MacBook Air 마이크 (Built-in)"` 처럼 친절하지만
  Windows Chrome은 `"마이크 (Realtek(R) Audio)"` 같은 값이 나옵니다).

---

## 4. 최초 1회 설정 — 프론트엔드 배포

1. 이 저장소를 GitHub에 올립니다. **저장소 이름은 자유롭게 정해도 됩니다** —
   [.github/workflows/deploy.yml](.github/workflows/deploy.yml)이 저장소 이름을 읽어
   `BASE_PATH=/{repo}/`를 Vite에 주입하므로 `vite.config.ts`를 고칠 필요가 없습니다.

2. GitHub 저장소 **Settings → Pages → Source**를 **GitHub Actions**로 설정합니다.

3. `main` 브랜치에 push하면 자동 빌드·배포됩니다.
   Actions 탭에서 결과와 `https://{username}.github.io/{repo}/` 주소를 확인하십시오.

로컬에서 확인하려면:

```bash
npm install
npm run dev              # http://localhost:5173
```

---

## 4-1. 현장 수집 — 로컬만으로 돌리기 (권장)

GitHub Pages 배포를 아직 연결하지 않았거나, 대면으로 받는 날이라면 **터널 없이
로컬에서만** 돌리는 편이 안전합니다. Cloudflare Quick Tunnel URL은 재시작마다 바뀌고
PC가 절전에 들어가면 끊깁니다 — 수집 당일에 감당할 변수가 아닙니다.

```bash
# 터미널 1 — 업로드 서버
ACCESS_CODE=soridt2026 .venv/bin/python server.py --data-dir ./data

# 터미널 2 — 프론트엔드
npm install
npm run dev            # http://localhost:5173
```

브라우저에서 `http://localhost:5173` 을 열면 **곧바로 동의 화면부터 시작합니다.**
서버 주소는 [.env.local](.env.local) 에 들어 있어 참가자가 아무것도 입력하지 않습니다.

```ini
# .env.local
VITE_API_BASE=http://localhost:8000
VITE_ACCESS_CODE=soridt2026
```

> ⚠️ 이 값은 **빌드 결과물에 그대로 박힙니다.** GitHub Pages 같은 공개 배포
> 빌드에서는 `.env.local` 을 쓰지 말고 참가자 링크의 `?api=&code=` 로만 넘기십시오.
> 저장소가 공개면 접속 코드가 노출됩니다. (`.gitignore` 에 포함되어 있습니다)

- 링크(`?api=`)로 들어온 값이 있으면 그쪽이 우선합니다. 둘 다 없을 때만 수동 입력
  화면이 뜹니다.
- `ALLOWED_ORIGIN` 은 필요 없습니다. `http://localhost:5173` 은 기본 허용입니다.
- `http://localhost` 계열은 mixed content 예외라 https가 아니어도 동작합니다.
- 현장에서 마이크를 점검할 때는 `&admin=1` 을 붙였다가, 참가자에게 넘기기 전에
  `&admin=0` 으로 끄십시오.

Pages 배포(§4)와 터널(§5)은 원격 참여자가 실제로 생겼을 때 연결하면 됩니다.

---

## 5. 원격 수집 — 백엔드 + 터널 실행

### 준비 (최초 1회)

```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
brew install cloudflared          # 또는 https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/
```

### 실행

```bash
# 1. 업로드 서버 (터미널 1)
ACCESS_CODE=soridt2026 \
ALLOWED_ORIGIN=https://{username}.github.io \
.venv/bin/python server.py --data-dir ./data

# 2. 터널 개설 (터미널 2)
cloudflared tunnel --url http://localhost:8000
# → https://xxxx-yyyy.trycloudflare.com 발급

# 3. 참가자 링크 생성 (터미널 3)
GH_USER={username} GH_REPO={repo} ACCESS_CODE=soridt2026 \
python scripts/make_link.py https://xxxx-yyyy.trycloudflare.com

#    현장 수집(카운트다운 UI) / 2테이크로 늘리려면
#    ... make_link.py https://xxxx.trycloudflare.com --trigger countdown --takes 2
```

생성된 링크는 다음 형태이며, 참가자에게 그대로 전달합니다.

```
https://{username}.github.io/{repo}/?api=https://xxxx-yyyy.trycloudflare.com&code=soridt2026
```

첫 로드 시 `api`와 `code`가 localStorage에 저장되고 주소창에서 지워집니다. 이후
새로고침해도 유지되며, 새 파라미터가 들어오면 덮어씁니다. 파라미터도 저장값도 없으면
수동 입력 화면이 뜹니다.

### 수집 현황 보기

```
http://127.0.0.1:8000/admin
```

**localhost 전용**이며 터널을 경유한 요청은 차단됩니다
(peer IP + 프록시 헤더 + Host 헤더 3중 확인).

**30초마다 자동 새로고침**되므로 수집하는 동안 띄워 두면 됩니다.

- **목표 대비 진행률** — 완료 화자 n/25(최소 15)와 **남성 화자 n/13**을 막대로.
  남성은 오/우 판별의 병목이므로 수집 중 실시간으로 보면서 모집 방향을 조정합니다.
- **확인이 필요한 것** — 샘플레이트 이상 / **피치 분리 실패** / 미완료 화자 /
  무음 토큰 없음 / 장치 유형 미기록 / 품질검사 미통과 녹음
- **화자별 F0 · 소음 · 입력 레벨** — N/H/L 중앙 F0 를 나란히 놓고 분리 여부를
  판정합니다. 지금까지는 `verify_dataset.py` 를 돌려야 보이던 값이라 참가자가
  이미 돌아간 뒤에야 알 수 있었습니다. **여기서 보면 그 자리에서 다시 받을 수
  있습니다.** 배경 소음 RMS > 0.01, 평균 피크 < 0.15 는 색으로 표시됩니다.
- **녹음 들어보기** — 화자 행의 "녹음 N개 들어보기"를 펼치면 브라우저에서 바로
  재생됩니다. 청취 검수가 가장 중요한 품질 관문인데 탐색기를 열 필요가 없습니다.
- **분포 그래프** — 연령대 / 지역 / 장치 유형별 화자 수를 막대로.
- **연령대 × 성별 표**, **모음 × 성별 히트맵**(셀 목표 대비 색), 모음 × 피치 표
- **ZIP 내려받기** — 화자 목록의 화자 ID를 누르면 그 폴더만, 아래 버튼을 누르면
  전체를 ZIP으로 받습니다. localhost 전용 경로입니다.

### 서버 옵션

| 항목 | 지정 방법 | 기본값 |
|---|---|---|
| 접속 코드 | 환경변수 `ACCESS_CODE` (**필수**) | 없으면 시작 거부 |
| 허용 오리진 | 환경변수 `ALLOWED_ORIGIN` (쉼표 구분) | `http://localhost:5173`만 |
| 저장 루트 | `--data-dir` 또는 환경변수 `DATA_DIR` | `./data` |
| 포트 | `--port` | 8000 |

> `python server.py`로 실행하십시오. `uvicorn server:app`으로 띄우면 CORS와 접속 코드
> 설정이 적용되지 않습니다.

---

## 6. 수집 후 검증

```bash
.venv/bin/python scripts/verify_dataset.py --data-dir ./data
# 2테이크로 수집했다면 (링크에 &takes=2 를 준 경우)
.venv/bin/python scripts/verify_dataset.py --data-dir ./data --takes 2
```

검사 항목:

1. 화자별 파일 수 검사 (피치·모음·take 단위 누락 탐지)
2. 샘플레이트 일관성 검사 (WAV 헤더 실측 + session.json 대조)
3. `settingsVerified: false`인 화자 목록 출력
4. 모음별·성별별 / 모음별·피치별 수집 현황 요약 테이블 출력
5. 피치 분리 검사 — 화자별 H·L 중앙 F0가 N 중앙 F0 대비 ±10% 안에 있거나 방향이
   반대인 경우를 보고

부수적으로 파일명 규칙 위반, 16-bit PCM 여부, 모노 여부, 중복 업로드(`_dup*`),
`qcPassed: false` 녹음, 유효 발성 3초 미만, F0 추정 실패도 함께 보고합니다.
문제가 하나도 없으면 종료 코드 0입니다.

---

## 7. 운영 시 주의사항

- **터널 URL은 `cloudflared`를 재시작할 때마다 바뀝니다.** 바뀌면 참가자 링크를 새로
  만들어 다시 배포해야 합니다. 고정 주소가 필요하면 도메인을 연결한 named tunnel을
  사용하십시오.
- **수집 시간 동안 PC가 절전 모드로 들어가면 터널이 끊깁니다.** macOS에서는
  `caffeinate -i .venv/bin/python server.py ...`로 실행하거나 전원 설정을 조정하십시오.
- **서버가 꺼져 있어도 페이지는 열립니다.** 이때는 업로드가 실패하고 ZIP 폴백이
  작동하므로, 참가자에게 *"저장 버튼이 뜨면 파일을 내려받아 전달해 달라"*는 안내를
  반드시 포함하십시오.
- **구 프로토콜(블록 A/B/C) 데이터와 섞지 마십시오.** 파일명 규칙이
  `_B_`·`_A_`·`_C_`에서 `_N_`·`_H_`·`_L_`로 바뀌었습니다. 예전 형식으로 수집한
  화자 폴더가 `data/` 안에 남아 있으면 서버는 그대로 두지만
  `verify_dataset.py`가 "파일명 규칙 위반"으로 보고합니다. 별도 폴더로 옮기십시오.
  참가자 브라우저에 남은 예전 진행 상태는 자동으로 폐기되고 새 세션이 시작됩니다
  (localStorage 저장 형식 버전 2).
- **`data/`는 `.gitignore`에 있습니다.** 음성 데이터가 공개 저장소에 커밋되면 안 됩니다.
  저장소를 처음 만들 때 `git status` 에 `data/` 가 뜨지 않는지 반드시 확인하십시오.
  이미 추적 중이라면 `git rm -r --cached data` 로 먼저 빼야 합니다.
- **`ACCESS_CODE`를 소스에 하드코딩하지 마십시오.** 저장소가 공개이므로 환경변수로만
  다뤄야 합니다. 링크에 코드가 들어가므로 참가자 모집 채널도 공개 게시판은 피하십시오.
- 터널 URL은 공개 주소입니다. 방어선은 ① CORS 오리진 제한 ② 접속 코드 ③ 파일명 정규식
  ④ 용량 제한(파일당 20MB, 화자당 500MB) ⑤ WAV 헤더 검증 순입니다.
- 참가자에게는 **데스크톱 Chrome**을 권장하십시오. 모바일은 대응하지 않습니다.
  Safari는 `AudioContext` 샘플레이트 요청을 무시할 수 있으나, 실측값이 기록되므로
  데이터 자체는 유효합니다.

---

## 8. 참가자 안내문 템플릿

> 아래를 복사해 메신저·메일로 전달하십시오. `{ }` 부분만 채우면 됩니다.

```text
안녕하세요. {연구/전시명} 음성 데이터 수집에 참여해 주셔서 감사합니다.

■ 무엇을 하나요
  화면에 나오는 모음(아·이·우·에·오·으·어)을 한 번에 3초 이상 길게
  "아———" 하고 소리 내 주시면 됩니다. 총 21회, 약 4분 걸립니다.
  맨 처음에는 아무 소리도 내지 않고 3초를 녹음합니다(방의 배경 소음 측정).
  같은 모음을 평소 높이 → 높은 음 → 낮은 음, 세 단계로 진행합니다.
  단어나 문장은 읽지 않습니다.

■ 준비해 주실 것
  · 데스크톱/노트북 + Chrome 브라우저 (스마트폰은 지원하지 않습니다)
  · 조용한 방. 에어컨·선풍기·음악은 꺼 주세요.
  · 마이크와 입 사이 15~20cm 유지
  · 헤드셋 마이크라면 입 바로 앞이 아니라 입가 옆에 두세요.

■ 참여 링크
  {여기에 make_link.py가 출력한 링크}

  ※ 이 링크는 {날짜}까지만 유효합니다. 열리지 않으면 알려 주세요.
  ※ 링크를 열면 마이크 권한을 물어봅니다. "허용"을 눌러 주세요.

■ 진행 순서
  1) 안내문을 읽고 동의 → 성별·연령대·지역 선택
  2) 마이크 확인 (막대가 가운데 '적정'에 3초 머물면 통과)
  3) 조용한 상태 3초 녹음 1회 (아무 소리도 내지 않습니다)
  4) 녹음 21회 — 스페이스바를 누르고 있는 동안 녹음됩니다.
     누른 채로 3초 이상 소리 내고, 끝나면 손을 떼세요.
     각 녹음 후 다시 듣고 마음에 안 들면 "다시 녹음"
  5) 자동 업로드 후 완료

■ 소리 낼 때 주의
  · 시작부터 끝까지 같은 높이로 쭉 (음을 올렸다 내리지 마세요)
  · 노래하듯 억양을 넣지 마세요
  · 높은 음/낮은 음 단계에서도 무리하지 말고 편한 범위에서만

■ 중요
  마지막 화면에 "ZIP 파일로 저장" 버튼이 뜨고 업로드 실패 안내가 보이면,
  그 버튼을 눌러 파일을 내려받은 뒤 저에게 보내 주세요.
  (연구용 PC가 잠시 꺼져 있을 때 생기는 상황입니다. 다시 녹음하실 필요는 없습니다.)

■ 개인정보
  이름·이메일·연락처는 수집하지 않습니다. 자동 생성된 익명 번호로만 구분되며,
  녹음은 연구용 PC에만 저장되고 외부 클라우드에 올리지 않습니다.
  중간에 그만두셔도 아무 불이익이 없습니다.
  삭제를 원하시면 완료 화면에 표시된 화자 번호(spk_로 시작)를 알려 주세요.

문의: {담당자 연락처}
```

---

## 9. 프로젝트 구조

```
.
├── index.html
├── vite.config.ts                 # base 는 CI의 BASE_PATH 로 주입
├── public/
│   └── recorder-worklet.js        # raw PCM 수집 (AudioWorkletProcessor)
├── src/
│   ├── main.tsx                   # ?api/?code 흡수 후 렌더
│   ├── App.tsx                    # 단계 라우팅 · 세션 상태 · 헬스체크
│   ├── config.ts                  # API 주소·트리거·테이크 수 런타임 주입
│   ├── constants.ts               # 피치 정의 · 임계값 · 기본 트리거/테이크
│   ├── types.ts
│   ├── audio/
│   │   ├── recorder.ts            # getUserMedia + AudioWorklet, 설정 검증
│   │   ├── wav.ts                 # 16-bit PCM WAV 인코더 (외부 라이브러리 없음)
│   │   └── analysis.ts            # RMS/피크/유효발성 + F0 추정 + 품질 검사
│   ├── session/
│   │   ├── trials.ts              # 시행 계획 · 피치 블록화 · 파일명 규칙
│   │   └── store.ts               # localStorage(진행, 버전 2) + IndexedDB(오디오)
│   ├── api/
│   │   ├── client.ts              # 업로드 (3회 지수 백오프) · 헬스체크
│   │   └── zipFallback.ts         # JSZip 폴백 다운로드
│   ├── components/
│   └── screens/                   # 동의 / 마이크 / 녹음 / 업로드 / 완료
├── .github/workflows/deploy.yml
├── server.py                      # FastAPI 업로드 서버 + /admin 대시보드
├── requirements.txt
└── scripts/
    ├── make_link.py               # 터널 URL → 참가자 링크
    └── verify_dataset.py          # 수집 후 검증
```
