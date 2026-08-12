import { PITCHES, VOWELS } from "../constants";
import { SILENCE_ID } from "../types";
import type { Gender, PitchId, TokenId, Trial } from "../types";

/** 무음 토큰인가. 화면 안내와 품질 검사 기준이 모음과 완전히 다르다. */
export function isSilence(trial: Trial | undefined): boolean {
  return trial?.vowel === SILENCE_ID;
}

/**
 * 화자 ID 알파벳 — 헷갈리는 글자를 뺀 31자.
 *
 * 0/o, 1/l/i 는 눈으로 구분이 안 되고 받아 적을 때 틀린다. 삭제 요청을 받거나
 * 담당자에게 번호를 불러 줄 때 실제로 문제가 되므로 아예 후보에서 뺀다.
 */
const ID_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const ID_LENGTH = 4;

/**
 * 서버에 연결하지 못했을 때만 쓰는 **임시** ID (예: `spk_k7m2`).
 *
 * 정상 경로에서는 동의 시점에 서버가 `spk_1`, `spk_2` … 순번을 발급한다
 * (`reserveSpeakerId`). 다만 서버가 꺼져 있어도 녹음은 진행되고 ZIP 폴백으로
 * 건져야 하므로, 그때 쓸 파일명이 필요하다. 헷갈리는 0/o·1/l/i 는 뺐다.
 */
export function generateSpeakerId(): string {
  let out = "";
  while (out.length < ID_LENGTH) {
    const bytes = new Uint8Array(ID_LENGTH);
    crypto.getRandomValues(bytes);
    for (const b of bytes) {
      // 모듈로 편향 제거 — 알파벳 길이의 배수를 넘는 값은 버린다.
      const limit = 256 - (256 % ID_ALPHABET.length);
      if (b >= limit) continue;
      out += ID_ALPHABET[b % ID_ALPHABET.length];
      if (out.length === ID_LENGTH) break;
    }
  }
  return `spk_${out}`;
}

function shuffle<T>(items: T[]): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const r = new Uint32Array(1);
    crypto.getRandomValues(r);
    const j = r[0] % (i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * 시행 계획을 만든다.
 *
 * 피치는 블록화한다 (N 전체 → H 전체 → L 전체).
 * 매 토큰마다 피치를 바꾸면 참가자가 기준 피치를 잃기 때문이다.
 *
 * 모음 순서는 **화자마다 한 번만 무작위로 정하고, 세 피치 블록에서 동일하게**
 * 쓴다. 블록마다 순서를 다시 섞으면 참가자가 다음에 뭐가 나올지 예측할 수 없어
 * 매번 화면을 새로 읽어야 하고, 같은 모음의 N·H·L 이 서로 다른 피로도 지점에서
 * 녹음된다. 화자 간에는 여전히 순서가 달라 순서 효과가 상쇄된다.
 */
export function buildPlan(takes: number): Trial[] {
  // 맨 앞에 무음 토큰 1개 — 발성 전 조용한 상태의 noise floor 를 잡는다.
  // 뒤에 두면 이미 말을 한 뒤라 호흡·자세가 흐트러진 상태가 섞인다.
  const plan: Trial[] = [{ pitch: "N", vowel: SILENCE_ID, take: 1 }];
  const order = shuffle(VOWELS);
  for (const pitch of PITCHES) {
    for (let take = 1; take <= takes; take++) {
      for (const vowel of order) {
        plan.push({ pitch: pitch.id, vowel: vowel.id, take });
      }
    }
  }
  return plan;
}

/** {speakerId}_{gender}_{pitch}_{vowel}_{take}.wav — take 는 2자리 zero-pad */
export function buildFilename(
  speakerId: string,
  gender: Gender,
  pitch: PitchId,
  vowel: TokenId,
  take: number
): string {
  const t = String(take).padStart(2, "0");
  return `${speakerId}_${gender}_${pitch}_${vowel}_${t}.wav`;
}

export function vowelDef(id: TokenId) {
  const found = VOWELS.find((v) => v.id === id);
  if (!found) throw new Error(`알 수 없는 모음: ${id}`);
  return found;
}

export function pitchDef(id: PitchId) {
  const found = PITCHES.find((p) => p.id === id);
  if (!found) throw new Error(`알 수 없는 피치 조건: ${id}`);
  return found;
}
