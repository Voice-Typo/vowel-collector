export type Gender = "M" | "F" | "X";

/**
 * 피치 조건. N = 평상시, H = 높음, L = 낮음.
 * gliding(활공)은 제외한다 — 설치에서 피치가 궤적에 매핑되므로 정적 3단계만 쓴다.
 */
export type PitchId = "N" | "H" | "L";

export type VowelId = "a" | "i" | "u" | "e" | "o" | "eu" | "eo";

/**
 * 무음 토큰 — 발성 없이 3초. 화자별 noise floor 실측용이다.
 *
 * 이게 있어야 SNR 을 계산할 수 있고, 채널 불일치가 의심될 때 원인이 마이크인지
 * 방 환경인지 구분할 수 있다. 나중에 noise augmentation 의 참조 분포로도 쓴다.
 */
export const SILENCE_ID = "sil";

/** 파일명·메타데이터에 들어가는 토큰 식별자. 모음 7개 + 무음. */
export type TokenId = VowelId | typeof SILENCE_ID;

export interface VowelDef {
  id: VowelId;
  /** 화면에 크게 표시할 한글 글자 */
  glyph: string;
}

/**
 * 녹음 트리거 방식. hold = push-to-talk(원격 자율 참여), countdown = 카운트다운 UI(현장 수집).
 *
 * 주의: 이것은 "tier" 가 아니다. tier 는 장비/채널 축 전용 용어이며
 * (Tier1 = UFO GX 고정 장비, Tier2 = 잡다한 브라우저 장치) 사후에
 * capturePath + deviceType 조합으로 계산한다. 트리거와 섞어 쓰지 말 것.
 */
export type TriggerMode = "hold" | "countdown";

/**
 * 마이크 장치 유형 — 참가자가 직접 고른다.
 *
 * deviceLabel(브라우저가 주는 자유 문자열)로는 내장/외장 구분이 불가능하다.
 * macOS 는 "MacBook Air 마이크 (Built-in)" 처럼 친절하지만 Windows Chrome 은
 * "마이크 (Realtek(R) Audio)" 같은 값이라 유형을 추론할 수 없다.
 * 채널 불일치 사후 분석과 tier 재배정의 근거가 되므로 필수 항목이다.
 */
export type DeviceType = "builtin" | "usb" | "headset" | "other";

/** 수집 경로. 이 사이트를 거친 데이터는 항상 "web". VSCode 직접 수집분은 "vscode". */
export type CapturePath = "web" | "vscode";

export type AgeGroup = "10s" | "20s" | "30s" | "40s" | "50s" | "60s" | "70s+";

export type Region =
  | "seoul" | "busan" | "daegu" | "incheon" | "gwangju" | "daejeon"
  | "ulsan" | "sejong" | "gyeonggi" | "gangwon" | "chungbuk" | "chungnam"
  | "jeonbuk" | "jeonnam" | "gyeongbuk" | "gyeongnam" | "jeju" | "overseas";

export interface SpeakerProfile {
  gender: Gender;
  ageGroup: AgeGroup;
  region: Region;
  isNativeKorean: boolean;
}

/** getUserMedia 실측 설정 — 채널 불일치 사후 분석에 필수. */
export interface AudioInfo {
  sampleRate: number;
  requestedSampleRate: number;
  channelCount: number;
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
  /** 세 전처리 값이 모두 실제로 false 로 확인되었는가 */
  settingsVerified: boolean;
  deviceLabel: string;
  /** 참가자가 고른 장치 유형 (필수). 마이크 확인 화면에서 선택하기 전에는 null. */
  deviceType: DeviceType | null;
}

export interface RecordingMeta {
  filename: string;
  pitch: PitchId;
  /** 모음 코드 또는 `"sil"`(무음 토큰) */
  vowel: TokenId;
  take: number;
  /** 녹음 창 전체 길이(초) */
  durationSec: number;
  /** 앞뒤 무음을 트림한 유효 발성 길이(초) — 품질 검사 기준 */
  trimmedNucleusSec: number;
  /** 유효 발성 구간의 중앙 F0(Hz). 유성 프레임을 찾지 못하면 null */
  medianF0Hz: number | null;
  peakAmplitude: number;
  rmsMean: number;
  /**
   * 고역 에너지 비율(9~12kHz / 1~4kHz). 대역 제한 탐지용.
   * 헤더가 48kHz 여도 내용이 8kHz 에서 잘려 있으면 1e-6 이하로 떨어진다.
   */
  hfRatio: number | null;
  recordedAt: string;
  /**
   * 자동 품질 검사 통과 여부.
   * 참가자가 같은 시행에서 3회 연속 실패하면 진행이 막히지 않도록 통과시키되,
   * 이 플래그를 false 로 남겨 학습 데이터에서 걸러낼 수 있게 한다.
   */
  qcPassed: boolean;
}

export interface SessionJson {
  speakerId: string;
  /**
   * 담당자가 붙이는 식별용 이름/별칭 (선택).
   *
   * 관리자 모드(?admin=1)에서만 입력할 수 있다. 참가자 화면에는 나오지 않는다.
   * 파일명에는 들어가지 않으므로 음성 파일 자체는 여전히 익명이다.
   *
   * ⚠️ 값을 채우면 그 세션은 더 이상 익명이 아니다. 실제로 이름을 적을 거라면
   * 동의문의 "이름을 수집하지 않는다" 문구를 반드시 함께 고쳐야 한다.
   */
  speakerLabel?: string;
  gender: Gender;
  ageGroup: AgeGroup;
  region: Region;
  isNativeKorean: boolean;
  consentAt: string;
  /**
   * 수집 경로 — 이 사이트에서는 항상 "web".
   * 값 자체보다, VSCode 수집분과 한 폴더에 섞였을 때 파일 안에서 출처를
   * 되짚을 수 있다는 점이 중요하다 (사후 tier 재배정의 전제).
   */
  capturePath: CapturePath;
  audio: AudioInfo;
  client: {
    userAgent: string;
    platform: string;
  };
  recordings: RecordingMeta[];
}

/** 한 번의 녹음 시행. `vowel === "sil"` 이면 무음 토큰이다. */
export interface Trial {
  pitch: PitchId;
  vowel: TokenId;
  take: number;
}

export type Step = "consent" | "mic" | "record" | "upload" | "done";

export interface SessionState {
  speakerId: string;
  /** 담당자용 라벨. 관리자 모드에서만 입력한다. */
  speakerLabel: string;
  step: Step;
  profile: SpeakerProfile | null;
  consentAt: string | null;
  audio: AudioInfo | null;
  plan: Trial[];
  /** 다음에 녹음할 plan 인덱스 */
  cursor: number;
  recordings: RecordingMeta[];
  /** 업로드가 확정된 파일명 */
  uploaded: string[];
  sessionUploaded: boolean;
}

export interface AppConfig {
  apiBase: string;
  accessCode: string;
}
