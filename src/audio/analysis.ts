/** 녹음 구간의 진폭·F0 통계 및 자동 품질 검사. */

import {
  F0_MAX_HZ,
  F0_MIN_HZ,
  F0_SEPARATION_RATIO,
  F0_VOICED_THRESHOLD,
  QC_LOW_RMS,
  QC_MIN_HF_RATIO,
  QC_MIN_NUCLEUS_SEC,
  QC_MIN_RMS,
  QC_PEAK_CLIP,
  SILENCE_MAX_PEAK,
  SILENCE_MAX_RMS,
  SPEECH_FLOOR_RMS,
  SPEECH_REL_THRESHOLD,
} from "../constants";
import type { PitchId } from "../types";

export interface ClipStats {
  /**
   * 고역 에너지 비율 = (9~12kHz 평균 파워) / (4~6kHz 평균 파워).
   *
   * 헤더가 48kHz 라고 해서 내용까지 48kHz 인 것은 아니다. 휴대폰과 일부 통화용
   * 오디오 경로는 내부적으로 16kHz 로 처리한 뒤 48kHz 로 되돌려 내보내는데,
   * 그러면 8kHz 위쪽이 완전히 비어 있으면서도 WAV 헤더는 48000 으로 찍힌다.
   * 그런 파일로 MFCC 를 뽑으면 상위 필터뱅크가 통째로 0 이 되어, 정상 녹음과
   * 체계적으로 다른 특징이 나온다. 헤더 검사로는 절대 못 잡는 종류의 오염이다.
   *
   * 기준을 4~6kHz 로 잡은 이유: 어떤 컷오프(보통 7~8kHz)보다도 아래라 항상
   * 실제 내용이 들어 있다. 1~4kHz 를 기준으로 쓰면 조용한 정상 녹음도 비율이
   * 1e-7 까지 떨어져 대역 제한과 구분되지 않았다.
   *
   * 합성 신호로 확인한 값: 정상 0.18~0.94, 브릭월 8kHz 차단 1e-9 수준.
   * 여덟 자릿수 차이라 임계값 1e-3 이면 오탐·미탐 여지가 거의 없다.
   * 유성 구간을 찾지 못하면 null.
   */
  hfRatio: number | null;
  /** 구간 최대 절대 진폭 (0~1) */
  peak: number;
  /** 구간 전체 RMS */
  rmsMean: number;
  /** 앞뒤 무음을 트림한 유효 발성 길이(초) */
  nucleusSec: number;
  /** 녹음 구간 전체 길이(초) */
  durationSec: number;
  /** 유효 발성 구간의 중앙 F0(Hz). 유성 프레임이 없으면 null */
  medianF0Hz: number | null;
}

const ENVELOPE_FRAME_SEC = 0.02;

export function analyze(samples: Float32Array, sampleRate: number): ClipStats {
  const durationSec = samples.length / sampleRate;
  if (samples.length === 0) {
    return {
      peak: 0, rmsMean: 0, nucleusSec: 0, durationSec: 0,
      medianF0Hz: null, hfRatio: null,
    };
  }

  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    sumSq += v * v;
    const a = v < 0 ? -v : v;
    if (a > peak) peak = a;
  }
  const rmsMean = Math.sqrt(sumSq / samples.length);

  // 20ms 프레임 RMS 포락선에서 "가장 긴 연속 유성 구간"을 발성 핵으로 본다.
  // 단순 트림(첫 유성~끝 유성)은 앞뒤 기침·잡음에 속고, 유성 프레임 총합은
  // 중간에 RMS 가 잠깐 꺼지면 과소평가된다. 최장 연속 구간이 둘 다 피한다.
  const frame = Math.max(1, Math.floor(sampleRate * ENVELOPE_FRAME_SEC));
  const frameRms: number[] = [];
  for (let start = 0; start + frame <= samples.length; start += frame) {
    let s = 0;
    for (let i = start; i < start + frame; i++) s += samples[i] * samples[i];
    frameRms.push(Math.sqrt(s / frame));
  }

  const maxFrame = frameRms.reduce((m, v) => (v > m ? v : m), 0);
  const threshold = Math.max(SPEECH_FLOOR_RMS, maxFrame * SPEECH_REL_THRESHOLD);

  let bestStart = 0;
  let bestLen = 0;
  let runStart = 0;
  let runLen = 0;
  for (let i = 0; i < frameRms.length; i++) {
    if (frameRms[i] >= threshold) {
      if (runLen === 0) runStart = i;
      runLen++;
      if (runLen > bestLen) {
        bestLen = runLen;
        bestStart = runStart;
      }
    } else {
      runLen = 0;
    }
  }

  const nucleusSec = (bestLen * frame) / sampleRate;
  const nucleus =
    bestLen > 0
      ? samples.subarray(bestStart * frame, (bestStart + bestLen) * frame)
      : null;
  const medianF0Hz = nucleus ? estimateMedianF0(nucleus, sampleRate) : null;
  // 대역폭은 발성 구간에서만 의미가 있다. 무음 구간은 잡음뿐이라 비율이 요동친다.
  const hfRatio = nucleus ? highFreqRatio(nucleus, sampleRate) : null;

  return { peak, rmsMean, nucleusSec, durationSec, medianF0Hz, hfRatio };
}

// ── 대역폭 검사 ──

const FFT_SIZE = 2048;

/**
 * 제자리 radix-2 FFT. 외부 라이브러리를 쓰지 않는다.
 * re/im 은 길이가 2의 거듭제곱이어야 한다.
 */
function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;

  // 비트 반전 정렬
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }

  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let curRe = 1;
      let curIm = 0;
      for (let k = 0; k < len / 2; k++) {
        const uRe = re[i + k];
        const uIm = im[i + k];
        const vRe = re[i + k + len / 2] * curRe - im[i + k + len / 2] * curIm;
        const vIm = re[i + k + len / 2] * curIm + im[i + k + len / 2] * curRe;
        re[i + k] = uRe + vRe;
        im[i + k] = uIm + vIm;
        re[i + k + len / 2] = uRe - vRe;
        im[i + k + len / 2] = uIm - vIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
}

/**
 * 유성 구간에서 고역 에너지 비율을 잰다.
 *
 * 여러 프레임의 파워 스펙트럼을 평균해 잡음의 영향을 줄인다.
 * 밴드는 4~6kHz(기준)와 9~12kHz(고역)다. 16kHz 처리 경로의 컷오프가 보통
 * 7~8kHz 부근이므로, 그 아래(4~6k)와 위(9~12k)를 비교하면 확실히 갈린다.
 */
export function highFreqRatio(
  samples: Float32Array,
  sampleRate: number
): number | null {
  if (samples.length < FFT_SIZE) return null;
  // 9~12kHz 를 보려면 나이퀴스트가 12kHz 를 넘어야 한다.
  if (sampleRate < 26000) return null;

  const hop = Math.max(FFT_SIZE, Math.floor((samples.length - FFT_SIZE) / 7));
  const power = new Float64Array(FFT_SIZE / 2);
  let frames = 0;

  for (let start = 0; start + FFT_SIZE <= samples.length; start += hop) {
    const re = new Float64Array(FFT_SIZE);
    const im = new Float64Array(FFT_SIZE);
    for (let i = 0; i < FFT_SIZE; i++) {
      // Hann 창 — 창을 씌우지 않으면 누설이 고역을 채워 검사가 무의미해진다.
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1));
      re[i] = samples[start + i] * w;
    }
    fft(re, im);
    for (let k = 0; k < FFT_SIZE / 2; k++) {
      power[k] += re[k] * re[k] + im[k] * im[k];
    }
    frames++;
    if (frames >= 8) break;
  }
  if (frames === 0) return null;

  const binHz = sampleRate / FFT_SIZE;
  const bandMean = (loHz: number, hiHz: number): number => {
    const lo = Math.max(1, Math.floor(loHz / binHz));
    const hi = Math.min(FFT_SIZE / 2 - 1, Math.ceil(hiHz / binHz));
    if (hi <= lo) return 0;
    let sum = 0;
    for (let k = lo; k <= hi; k++) sum += power[k];
    return sum / (hi - lo + 1);
  };

  const ref = bandMean(4000, 6000);
  if (ref <= 0) return null;
  return bandMean(9000, 12000) / ref;
}

/**
 * 자기상관 기반 F0 추정.
 *
 * 48kHz 원본에서 바로 자기상관을 돌리면 프레임당 백만 단위 곱셈이 되어
 * 브라우저에서 눈에 띄게 멈춘다. 12kHz 부근으로 데시메이션하면 F0 상한
 * 500Hz 에 대해 나이퀴스트 여유가 충분하면서 연산이 16배 줄어든다.
 */
export function estimateMedianF0(
  samples: Float32Array,
  sampleRate: number
): number | null {
  const { data, rate } = decimate(samples, sampleRate, 12000);

  const frameLen = Math.floor(rate * 0.04); // 40ms — 60Hz 주기를 2회 이상 담는다
  const hop = Math.floor(rate * 0.02);
  if (data.length < frameLen) return null;

  const minLag = Math.max(2, Math.floor(rate / F0_MAX_HZ));
  const maxLag = Math.min(frameLen - 1, Math.floor(rate / F0_MIN_HZ));
  if (maxLag <= minLag) return null;

  const values: number[] = [];
  for (let start = 0; start + frameLen <= data.length; start += hop) {
    const f0 = frameF0(data, start, frameLen, minLag, maxLag, rate);
    if (f0 !== null) values.push(f0);
  }
  if (values.length === 0) return null;

  values.sort((a, b) => a - b);
  const mid = values.length >> 1;
  return values.length % 2 === 1
    ? values[mid]
    : (values[mid - 1] + values[mid]) / 2;
}

function frameF0(
  data: Float32Array,
  start: number,
  frameLen: number,
  minLag: number,
  maxLag: number,
  rate: number
): number | null {
  // DC 제거 — 오프셋이 남으면 자기상관 최대점이 lag 0 쪽으로 끌린다.
  let mean = 0;
  for (let i = 0; i < frameLen; i++) mean += data[start + i];
  mean /= frameLen;

  let energy = 0;
  for (let i = 0; i < frameLen; i++) {
    const v = data[start + i] - mean;
    energy += v * v;
  }
  if (energy <= 0) return null;

  const corr = new Float64Array(maxLag - minLag + 1);
  let maxCorr = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0;
    const n = frameLen - lag;
    for (let i = 0; i < n; i++) {
      sum += (data[start + i] - mean) * (data[start + i + lag] - mean);
    }
    // 겹치는 구간이 짧아질수록 값이 작아지므로 길이로 보정한다.
    const value = (sum / energy) * (frameLen / n);
    corr[lag - minLag] = value;
    if (value > maxCorr) maxCorr = value;
  }

  if (maxCorr < F0_VOICED_THRESHOLD) return null;

  // 주기 신호는 주기의 정수배 lag 에서도 자기상관이 높다. 전역 최댓값을 그냥
  // 집으면 2배·3배 주기를 골라 F0 가 옥타브 아래로 떨어진다(옥타브 오류).
  // 최댓값의 90% 이상인 "첫" 국소 피크를 고르면 기본 주기가 잡힌다.
  const accept = maxCorr * 0.9;
  let bestIdx = -1;
  for (let i = 1; i < corr.length - 1; i++) {
    if (corr[i] >= accept && corr[i] >= corr[i - 1] && corr[i] >= corr[i + 1]) {
      bestIdx = i;
      break;
    }
  }
  if (bestIdx < 0) return null;

  // 포물선 보간 — lag 가 정수라 고음일수록 양자화 오차가 커진다(12kHz 에서
  // 330Hz 는 lag 36 vs 37 로 3% 차이). 이웃 세 점으로 소수 lag 를 추정한다.
  const y0 = corr[bestIdx - 1];
  const y1 = corr[bestIdx];
  const y2 = corr[bestIdx + 1];
  const denom = 2 * (2 * y1 - y0 - y2);
  const offset = denom !== 0 ? (y2 - y0) / denom : 0;
  const lag = minLag + bestIdx + Math.max(-0.5, Math.min(0.5, offset));

  const f0 = rate / lag;
  if (f0 < F0_MIN_HZ || f0 > F0_MAX_HZ) return null;
  return f0;
}

/** 이동평균으로 앨리어싱을 눌러 준 뒤 정수배로 솎아 낸다. */
function decimate(
  samples: Float32Array,
  sampleRate: number,
  targetRate: number
): { data: Float32Array; rate: number } {
  const factor = Math.max(1, Math.floor(sampleRate / targetRate));
  if (factor === 1) return { data: samples, rate: sampleRate };

  const outLen = Math.floor(samples.length / factor);
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    let sum = 0;
    const base = i * factor;
    for (let k = 0; k < factor; k++) sum += samples[base + k];
    out[i] = sum / factor;
  }
  return { data: out, rate: sampleRate / factor };
}

export interface QualityResult {
  ok: boolean;
  /** 재녹음을 요구하는 사유 */
  issues: string[];
  /** 그대로 진행해도 되지만 다음 녹음에서 개선하면 좋은 점 */
  warnings: string[];
}

/**
 * 자동 품질 검사.
 *
 * issues(차단)와 warnings(경고)를 분리한다. 참가자를 막을수록 세션이 끝나지
 * 않으므로, 데이터를 못 쓰게 만드는 것만 차단하고 나머지는 안내에 그친다.
 */
export function checkQuality(stats: ClipStats): QualityResult {
  const issues: string[] = [];
  const warnings: string[] = [];

  if (stats.peak > QC_PEAK_CLIP) {
    issues.push(
      "소리가 너무 커서 파형이 깨졌습니다(클리핑). 마이크에서 조금 더 떨어지거나 더 작게 발음해 주세요."
    );
  }
  if (stats.rmsMean < QC_MIN_RMS) {
    issues.push(
      "소리가 너무 작거나 녹음되지 않았습니다. 마이크와 입 사이를 15~20cm로 유지하고 다시 시도해 주세요."
    );
  } else if (stats.rmsMean < QC_LOW_RMS) {
    // 무음은 아니지만 입력이 낮다. 막지는 않되 다음 녹음에서 개선을 유도한다.
    warnings.push(
      "소리가 조금 작게 들어왔습니다. 이대로 진행해도 되지만, 다음 녹음에서는 마이크에 조금 더 가까이 또는 조금 더 크게 소리 내 주시면 좋습니다."
    );
  }
  if (stats.nucleusSec < QC_MIN_NUCLEUS_SEC) {
    issues.push(
      `발성이 짧습니다(약 ${stats.nucleusSec.toFixed(1)}초). ` +
        `끊지 말고 ${QC_MIN_NUCLEUS_SEC.toFixed(0)}초 이상 쭉 이어서 소리 내 주세요.`
    );
  }

  // 대역 제한 — 기기나 드라이버가 소리를 좁은 대역으로 처리해 넘기고 있다.
  // 재녹음해도 같은 결과가 나오므로 막지 않고 안내만 한다(기기를 바꿔야 한다).
  if (stats.hfRatio !== null && stats.hfRatio < QC_MIN_HF_RATIO) {
    warnings.push(
      "이 기기는 소리를 좁은 범위로 줄여서 저장하고 있습니다. 녹음은 계속하셔도 되지만, 가능하면 다른 마이크나 다른 컴퓨터로 다시 해 주시면 큰 도움이 됩니다."
    );
  }

  return { ok: issues.length === 0, issues, warnings };
}

/**
 * 무음 토큰 전용 품질 검사 — 모음과 기준이 정반대다.
 *
 * 목적이 noise floor 측정이므로 소리가 "들어가면" 실패다. 발성·기침·의자
 * 삐걱거림이 섞인 구간은 그 화자의 배경 소음을 대표하지 못한다.
 */
export function checkSilenceQuality(stats: ClipStats): QualityResult {
  const issues: string[] = [];
  const warnings: string[] = [];

  if (stats.peak > SILENCE_MAX_PEAK || stats.rmsMean > SILENCE_MAX_RMS) {
    issues.push(
      "소리가 섞여 들어갔습니다. 이 단계는 아무 소리도 내지 않은 상태를 담아야 합니다. 숨소리도 마이크에 직접 닿지 않게 하고 다시 시도해 주세요."
    );
  } else if (stats.rmsMean > SILENCE_MAX_RMS * 0.5) {
    warnings.push(
      "주변 소음이 조금 있습니다. 에어컨·선풍기·창문 밖 소리를 줄일 수 있으면 줄여 주세요. 이대로 진행해도 됩니다."
    );
  }

  return { ok: issues.length === 0, issues, warnings };
}

/** 화자의 N 토큰들에서 기준 F0(중앙값)를 구한다. 유성 추정이 없으면 null. */
export function referenceF0(values: (number | null)[]): number | null {
  const nums = values.filter((v): v is number => typeof v === "number");
  if (nums.length === 0) return null;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * H/L 토큰이 기준(N) 피치와 충분히 벌어졌는지 본다.
 * 재녹음을 강제하지는 않는다 — 참가자가 낼 수 있는 음역이 좁을 수 있고,
 * 여기서 막으면 세션이 끝나지 않기 때문이다. 경고만 띄우고 기록에 남긴다.
 */
export function checkPitchSeparation(
  pitch: PitchId,
  medianF0Hz: number | null,
  refF0Hz: number | null
): string | null {
  if (pitch === "N") return null;
  if (medianF0Hz === null || refF0Hz === null || refF0Hz <= 0) return null;

  const diff = (medianF0Hz - refF0Hz) / refF0Hz;
  if (Math.abs(diff) <= F0_SEPARATION_RATIO) {
    return (
      `평소 높이(약 ${Math.round(refF0Hz)}Hz)와 차이가 거의 없습니다` +
      `(약 ${Math.round(medianF0Hz)}Hz). ` +
      (pitch === "H" ? "조금 더 높게" : "조금 더 낮게") +
      " 내 보시면 좋습니다. 이대로 진행해도 됩니다."
    );
  }
  if ((pitch === "H" && diff < 0) || (pitch === "L" && diff > 0)) {
    return (
      `요청한 방향과 반대로 나왔습니다(평소 약 ${Math.round(refF0Hz)}Hz → ` +
      `이번 약 ${Math.round(medianF0Hz)}Hz). ` +
      (pitch === "H" ? "평소보다 높은" : "평소보다 낮은") +
      " 음으로 다시 해 보시겠어요?"
    );
  }
  return null;
}
