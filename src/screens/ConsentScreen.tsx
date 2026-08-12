import { useState } from "react";
import { AGE_GROUPS, REGIONS } from "../constants";
import { isAdmin } from "../config";
import type { AgeGroup, Gender, Region, SpeakerProfile } from "../types";

/**
 * 숫자 없는 한글 2~4자는 실명일 가능성이 높다.
 * 막지는 않고 안내만 한다 — 동의문의 익명 보장과 어긋나는 입력을 줄이기 위해서다.
 */
function looksLikeRealName(value: string): boolean {
  return /^[가-힣]{2,4}$/.test(value.trim());
}

interface Props {
  totalTrials: number;
  speakerId: string;
  speakerLabel: string;
  onLabelChange: (label: string) => void;
  onSubmit: (profile: SpeakerProfile, consentAt: string) => void;
}

export function ConsentScreen({
  totalTrials,
  speakerId,
  speakerLabel,
  onLabelChange,
  onSubmit,
}: Props) {
  const admin = isAdmin();
  // 시행당 녹음 5초 + 확인·재시도 여유를 12초로 잡은 어림값.
  const estimatedMinutes = Math.max(3, Math.round((totalTrials * 12) / 60));
  const [agreed, setAgreed] = useState(false);
  const [gender, setGender] = useState<Gender | "">("");
  const [ageGroup, setAgeGroup] = useState<AgeGroup | "">("");
  const [region, setRegion] = useState<Region | "">("");
  const [isNativeKorean, setIsNativeKorean] = useState<"yes" | "no" | "">("");
  const [error, setError] = useState<string | null>(null);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!agreed) return setError("참여 동의에 체크해 주세요.");
    if (!gender) return setError("성별을 선택해 주세요.");
    if (!ageGroup) return setError("연령대를 선택해 주세요.");
    if (!region) return setError("출신 지역을 선택해 주세요.");
    if (!isNativeKorean) return setError("모국어 여부를 선택해 주세요.");

    onSubmit(
      {
        gender,
        ageGroup,
        region,
        isNativeKorean: isNativeKorean === "yes",
      },
      new Date().toISOString()
    );
  }

  return (
    <div className="screen screen-narrow">
      <h1>한국어 모음 음성 데이터 수집</h1>

      {/*
        담당자용 라벨. 참가자 화면에는 나오지 않는다(?admin=1 전용).
        파일명에는 들어가지 않으므로 음성 파일 자체는 여전히 익명이다.
      */}
      {admin && (
        <section className="card">
          <h2>녹음자 순번 (담당자용)</h2>
          <label className="field">
            <span className="field-label">순번</span>
            <input
              type="text"
              value={speakerLabel}
              placeholder="화자01"
              onChange={(e) => onLabelChange(e.target.value)}
            />
            <span className="field-hint">
              <span className="mono">{speakerId}</span> 와 함께 session.json 에
              저장되며 파일명에는 들어가지 않습니다. 비워 두어도 됩니다.
            </span>
            {looksLikeRealName(speakerLabel) && (
              <span className="field-hint warn-text">
                실명으로 보입니다. 동의문에 “이름을 수집하지 않는다”고 적혀
                있으니 <strong>화자01</strong> 같은 순번으로 적어 주세요.
              </span>
            )}
          </label>
        </section>
      )}

      <section className="card">
        <h2>연구 목적</h2>
        <p>
          한국어 단모음 7개(아·어·오·우·으·이·에)를 자동으로 구별하는 음성 인식
          모델을 만들기 위한 학습 데이터를 모읍니다.
        </p>

        <h2>수집 내용</h2>
        <ul>
          <li>
            모음 발음 녹음 {totalTrials}회 (약 {estimatedMinutes}분 소요). 한
            번에 3초 이상 길게 소리를 내며, 평소 높이 · 높은 음 · 낮은 음
            세 단계로 진행합니다. 단어나 문장은 읽지 않습니다.
          </li>
          <li>성별, 연령대, 출신 지역, 모국어 여부</li>
        </ul>

        <h2>수집하지 않는 것</h2>
        <p>
          <strong>이름·이메일·연락처 등 개인을 식별할 수 있는 정보는 일절 받지
          않습니다.</strong> 참가자는 자동 생성된 익명 번호로만 구분됩니다.
        </p>
        <p>
          참가자는 자동으로 만들어진 익명 번호로만 구분되며, 이 번호는 마지막
          화면에서 확인하실 수 있습니다.
        </p>

        <h2>데이터 사용 범위</h2>
        <ul>
          <li>본 연구의 모음 분류 모델 학습 및 성능 검증에만 사용합니다.</li>
          <li>
            녹음 파일은 연구용 PC의 로컬 디스크에 저장되며, 외부 클라우드에
            업로드하지 않습니다.
          </li>
          <li>제3자에게 제공하거나 상업적 목적으로 사용하지 않습니다.</li>
        </ul>

        <h2>참여 철회</h2>
        <p>
          진행 중 언제든 브라우저를 닫아 중단할 수 있으며, 불이익은 없습니다.
          이미 보낸 데이터의 삭제를 원하시면 위 화자 번호를 담당자에게 알려 주세요.
        </p>
      </section>

      <form onSubmit={submit} className="form">
        <label className="checkbox">
          <input
            type="checkbox"
            checked={agreed}
            onChange={(e) => setAgreed(e.target.checked)}
          />
          <span>위 내용을 모두 읽고 이해했으며, 연구 참여에 동의합니다.</span>
        </label>

        <div className="grid-2">
          <label className="field">
            <span className="field-label">성별</span>
            <select
              value={gender}
              onChange={(e) => setGender(e.target.value as Gender)}
            >
              <option value="">선택</option>
              <option value="F">여성</option>
              <option value="M">남성</option>
              <option value="X">응답하지 않음 / 기타</option>
            </select>
          </label>

          <label className="field">
            <span className="field-label">연령대</span>
            <select
              value={ageGroup}
              onChange={(e) => setAgeGroup(e.target.value as AgeGroup)}
            >
              <option value="">선택</option>
              {AGE_GROUPS.map((a) => (
                <option key={a.value} value={a.value}>
                  {a.label}
                </option>
              ))}
            </select>
          </label>

          <label className="field">
            <span className="field-label">출신 지역 (자란 곳 기준)</span>
            <select
              value={region}
              onChange={(e) => setRegion(e.target.value as Region)}
            >
              <option value="">선택</option>
              {REGIONS.map((r) => (
                <option key={r.value} value={r.value}>
                  {r.label}
                </option>
              ))}
            </select>
          </label>

          <label className="field">
            <span className="field-label">한국어가 모국어입니까?</span>
            <select
              value={isNativeKorean}
              onChange={(e) => setIsNativeKorean(e.target.value as "yes" | "no")}
            >
              <option value="">선택</option>
              <option value="yes">예</option>
              <option value="no">아니오</option>
            </select>
          </label>
        </div>

        {error && <div className="banner banner-error">{error}</div>}

        <button type="submit" className="btn btn-primary btn-lg">
          동의하고 다음 단계로
        </button>
      </form>
    </div>
  );
}
