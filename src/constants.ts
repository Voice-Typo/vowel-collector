import type {
  AgeGroup,
  CapturePath,
  DeviceType,
  PitchId,
  Region,
  TriggerMode,
  VowelDef,
} from "./types";

/** 한국어 단모음 7개. vowel 코드는 ASCII 로마자 (파일명에 한글 금지). */
export const VOWELS: VowelDef[] = [
  { id: "a", glyph: "아" },
  { id: "i", glyph: "이" },
  { id: "u", glyph: "우" },
  { id: "e", glyph: "에" },
  { id: "o", glyph: "오" },
  { id: "eu", glyph: "으" },
  { id: "eo", glyph: "어" },
];

export interface PitchDef {
  id: PitchId;
  /** 블록 제목 */
  title: string;
  /** 시행 화면에 뱃지로 띄우는 짧은 라벨 */
  badge: string;
  /** 참가자에게 상시 노출되는 발음 지시 문구 */
  instruction: string;
  /** 블록 시작 안내 화면용 개요 */
  overview: string;
}

/**
 * 피치 조건은 N → H → L 로 블록화한다.
 * 매 토큰마다 피치를 바꾸면 참가자가 기준 피치를 잃기 때문이다.
 * (모음 순서는 각 블록 안에서 무작위화한다 — trials.ts 참조)
 */
export const PITCHES: PitchDef[] = [
  {
    id: "N",
    title: "1단계 — 평소 높이",
    badge: "평소 높이로",
    instruction:
      "평소 말하는 높이로, 입 모양을 바꾸지 말고 3초 이상 쭉 소리 내 주세요",
    overview:
      "화면에 나오는 모음을 평소 말하는 높이로 3초 이상 길게 이어서 발음합니다. 이 단계의 높이가 다음 두 단계의 기준이 되므로 편안한 높이로 해 주세요.",
  },
  {
    id: "H",
    title: "2단계 — 높은 음",
    badge: "높은 음으로",
    instruction: "평소보다 높은 음으로, 같은 높이를 유지하며 3초 이상",
    overview:
      "같은 모음을 평소보다 높은 음으로 발음합니다. 시작부터 끝까지 같은 높이를 유지하세요. 노래하듯 음을 올렸다 내리면 안 됩니다.",
  },
  {
    id: "L",
    title: "3단계 — 낮은 음",
    badge: "낮은 음으로",
    instruction: "평소보다 낮은 음으로, 같은 높이를 유지하며 3초 이상",
    overview:
      "같은 모음을 평소보다 낮은 음으로 발음합니다. 시작부터 끝까지 같은 높이를 유지하세요. 목을 긁는 소리가 나지 않을 정도까지만 낮추면 됩니다.",
  },
];

/** 모든 피치 조건에 공통으로 적용되는 금지 사항. */
export const COMMON_PROHIBITIONS = [
  "음을 미끄러뜨리지 마세요 (도입부에서 올리거나 끝에서 내리지 않기)",
  "노래하듯 억양을 넣지 마세요",
];

// ── 시행 계획 ──
/** 모음당 반복 횟수 기본값. 7모음 × 3피치 × 1테이크 = 21토큰. */
export const TAKES_DEFAULT = 1;
/** 여유가 있을 때만 2테이크(42토큰)까지 허용한다. */
export const TAKES_MAX = 2;

/** 녹음 트리거 기본값. 원격/자율 참여는 push-to-talk. */
export const TRIGGER_DEFAULT: TriggerMode = "hold";

// ── 녹음 창 ──
/** 녹음 버퍼 길이(초). "최소 3초" 지시에 반응 지연을 더한 여유분. */
export const RECORD_WINDOW_SEC = 5.0;

/**
 * 프리롤(초) — 녹음 시작 신호 "이전" 구간을 링버퍼에서 앞에 붙인다.
 *
 * push-to-talk 에서는 스페이스바를 누르는 것과 소리를 내는 것이 사실상 동시라
 * 프리롤이 없으면 모음의 어택 앞부분이 잘린다. 학습은 안정 구간(nucleus)만
 * 쓰므로 당장은 무해하지만, 잘린 어택은 나중에 되살릴 수 없다.
 */
export const PREROLL_SEC = 0.3;
/** 포스트롤(ms) — 손을 뗀 뒤 이만큼 더 받아 릴리즈를 보존한다. */
export const POSTROLL_MS = 200;
/** 목표 발성 길이(초) — 화면 안내와 품질 검사 기준이 같은 값을 쓴다. */
export const TARGET_NUCLEUS_SEC = 3.0;
/** push-to-talk 에서 이보다 짧게 뗀 입력은 오조작으로 보고 버린다. */
export const HOLD_MIN_SEC = 0.5;

// ── 무음 토큰 (noise floor 측정) ──
/** 무음 녹음 길이(초). 트리거 설정과 무관하게 고정 길이로 받는다. */
export const SILENCE_WINDOW_SEC = 3.5;
/**
 * 무음 구간에 이보다 큰 소리가 들어오면 재녹음을 요구한다.
 * noise floor 측정이 목적이므로 발성·기침·문 닫는 소리가 섞이면 쓸 수 없다.
 */
export const SILENCE_MAX_RMS = 0.02;
export const SILENCE_MAX_PEAK = 0.25;

// ── 레벨 미터 구간 (실시간 RMS 기준) ──
export const LEVEL_LOW = 0.012; // 이 아래는 "너무 작음"
export const LEVEL_HIGH = 0.35; // 이 위는 "너무 큼"
export const LEVEL_CLIP_PEAK = 0.98; // 순간 피크가 이 위면 클리핑 위험
/** 적정 구간에 누적으로 머물러야 하는 시간(ms) */
export const LEVEL_GOOD_REQUIRED_MS = 3000;

// ── 자동 품질 검사 임계값 ──
export const QC_PEAK_CLIP = 0.99;
/** 이 아래는 사실상 무음 — 재녹음을 강제한다. */
export const QC_MIN_RMS = 0.005;
/**
 * 무음은 아니지만 입력이 낮은 구간 — 경고만 한다.
 * 노트북 내장 마이크는 기본 게인이 낮아 peak 0.1(≈ −20dBFS) 근처가 흔한데,
 * 16-bit 로 저장하면 유효 비트가 13bit 수준으로 떨어진다. 막을 정도는 아니지만
 * 참가자에게 조금 더 크게/가까이 요청할 가치는 있다.
 */
export const QC_LOW_RMS = 0.02;

/**
 * 고역 에너지 비율(9~12kHz / 4~6kHz) 하한.
 * 이보다 낮으면 대역 제한(내부 16kHz 처리 등)을 의심한다.
 *
 * 합성 신호 검증: 정상 녹음 0.18~0.94(방 소음 수준에 따라), 8kHz 브릭월 차단
 * 1e-9 수준. 여덟 자릿수가 벌어지므로 1e-3 이면 양쪽 모두 여유가 크다.
 */
export const QC_MIN_HF_RATIO = 1e-3;
/** 트림 후 유효 발성 길이가 이보다 짧으면 재녹음을 요구한다(절대 기준). */
export const QC_MIN_NUCLEUS_SEC = TARGET_NUCLEUS_SEC;
export const SPEECH_FLOOR_RMS = 0.01; // 유효 발성 판정 절대 하한
export const SPEECH_REL_THRESHOLD = 0.15; // 최대 프레임 RMS 대비 상대 하한

// ── F0 추정 ──
export const F0_MIN_HZ = 60;
export const F0_MAX_HZ = 500;
/** 자기상관 정규화값이 이 아래인 프레임은 무성으로 본다. */
export const F0_VOICED_THRESHOLD = 0.35;
/** H/L 토큰이 N 중앙 F0 대비 이 비율 안에 들면 경고(재녹음 강제는 하지 않음). */
export const F0_SEPARATION_RATIO = 0.1;

// ── 오디오 요청값 ──
export const REQUESTED_SAMPLE_RATE = 48000;

/**
 * 학습 파이프라인이 전제하는 샘플레이트. feature_utils.py 의 SAMPLE_RATE 와 같아야 한다.
 *
 * AudioContext 의 sampleRate 요청은 브라우저가 무시할 수 있고, 이 앱은 강제
 * 리샘플링을 하지 않으므로(그게 옳다) 44.1kHz 녹음이 그대로 만들어질 수 있다.
 * 그런 파일로 MFCC 를 뽑으면 프레임이 어긋난 채 계산되어 아무 오류 없이
 * 인식률만 무너진다 — 정규화 미스매치 때와 같은 종류의 무증상 오염이다.
 * 그래서 여기서 절대 기준으로 막는다.
 */
export const REQUIRED_SAMPLE_RATE = 48000;

/** 수집 경로 — 이 앱을 거친 데이터는 전부 "web". */
export const CAPTURE_PATH: CapturePath = "web";

/**
 * 마이크 장치 유형 선택지 (필수 입력).
 * deviceLabel 문자열로는 내장/외장 구분이 불가능하므로 참가자에게 직접 묻는다.
 */
export const DEVICE_TYPES: { value: DeviceType; label: string; hint: string }[] = [
  {
    value: "builtin",
    label: "노트북·PC 내장 마이크",
    hint: "화면이나 본체에 붙어 있는 마이크",
  },
  {
    value: "usb",
    label: "USB 마이크 · 오디오 인터페이스",
    hint: "따로 연결한 마이크 장비",
  },
  {
    value: "headset",
    label: "헤드셋 · 이어폰 마이크",
    hint: "무선 이어폰, 게이밍 헤드셋 등",
  },
  { value: "other", label: "기타 · 잘 모르겠음", hint: "" },
];

// ── 업로드 재시도 ──
export const UPLOAD_MAX_ATTEMPTS = 3;
export const UPLOAD_BACKOFF_BASE_MS = 800;

export const AGE_GROUPS: { value: AgeGroup; label: string }[] = [
  { value: "10s", label: "10대" },
  { value: "20s", label: "20대" },
  { value: "30s", label: "30대" },
  { value: "40s", label: "40대" },
  { value: "50s", label: "50대" },
  { value: "60s", label: "60대" },
  { value: "70s+", label: "70대 이상" },
];

export const REGIONS: { value: Region; label: string }[] = [
  { value: "seoul", label: "서울" },
  { value: "busan", label: "부산" },
  { value: "daegu", label: "대구" },
  { value: "incheon", label: "인천" },
  { value: "gwangju", label: "광주" },
  { value: "daejeon", label: "대전" },
  { value: "ulsan", label: "울산" },
  { value: "sejong", label: "세종" },
  { value: "gyeonggi", label: "경기" },
  { value: "gangwon", label: "강원" },
  { value: "chungbuk", label: "충북" },
  { value: "chungnam", label: "충남" },
  { value: "jeonbuk", label: "전북" },
  { value: "jeonnam", label: "전남" },
  { value: "gyeongbuk", label: "경북" },
  { value: "gyeongnam", label: "경남" },
  { value: "jeju", label: "제주" },
  { value: "overseas", label: "국외" },
];
