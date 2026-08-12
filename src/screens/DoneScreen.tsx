import { useEffect, useState } from "react";
import { Banner } from "../components/Banner";
import { downloadZip } from "../api/zipFallback";
import { clearBlobs } from "../session/store";
import { isAdmin } from "../config";
import type { SessionJson } from "../types";

interface Props {
  session: SessionJson;
  uploadedCount: number;
  sessionUploaded: boolean;
  onReset: () => void;
}

export function DoneScreen({ session, uploadedCount, sessionUploaded, onReset }: Props) {
  const admin = isAdmin();
  const [zipping, setZipping] = useState(false);
  const [purged, setPurged] = useState(false);
  const totalSec = session.recordings.reduce((s, r) => s + r.durationSec, 0);
  const complete =
    sessionUploaded && uploadedCount === session.recordings.length;

  /**
   * 서버 저장이 전부 확정됐으면 브라우저에 남은 음성을 지운다.
   *
   * 현장에서 한 PC 로 여러 명을 연속으로 받으면 이전 참가자의 녹음이
   * IndexedDB 에 계속 남는다. 업로드가 하나라도 실패했으면 ZIP 폴백의 유일한
   * 원본이므로 절대 지우지 않는다.
   */
  useEffect(() => {
    if (!complete || purged) return;
    void clearBlobs()
      .then(() => setPurged(true))
      .catch(() => {
        /* 못 지워도 진행에는 지장이 없다 */
      });
  }, [complete, purged]);

  async function handleZip() {
    setZipping(true);
    try {
      await downloadZip(session);
    } finally {
      setZipping(false);
    }
  }

  return (
    <div className="screen screen-narrow">
      <h1>참여해 주셔서 감사합니다</h1>

      {!complete && (
        <Banner tone="warn">
          일부 파일이 서버에 저장되지 않았습니다({uploadedCount} /{" "}
          {session.recordings.length}). 아래 버튼으로 ZIP 파일을 내려받아
          담당자에게 전달해 주세요.
        </Banner>
      )}

      <section className="card">
        <h2>세션 요약</h2>
        <dl className="kv">
          <dt>녹음</dt>
          <dd>
            {session.recordings.length}개
            {complete ? " · 모두 저장되었습니다" : ` · ${uploadedCount}개 저장됨`}
          </dd>
          <dt>총 녹음 시간</dt>
          <dd>
            {Math.floor(totalSec / 60)}분 {Math.round(totalSec % 60)}초
          </dd>
          <dt>화자 번호</dt>
          <dd className="mono">{session.speakerId}</dd>
          {admin && (
            <>
              <dt>샘플레이트</dt>
              <dd>{session.audio.sampleRate} Hz</dd>
              <dt>마이크</dt>
              <dd>
                {session.audio.deviceLabel} ({session.audio.deviceType ?? "?"})
              </dd>
            </>
          )}
        </dl>
      </section>

      <div className="row">
        {/* 서버 저장이 확정됐으면 로컬 사본은 이미 지웠고, 백업도 필요 없다. */}
        {!complete && (
          <button
            className="btn btn-primary"
            onClick={() => void handleZip()}
            disabled={zipping}
          >
            {zipping ? "ZIP 만드는 중…" : "ZIP 파일로 저장"}
          </button>
        )}
        <button
          className="btn"
          onClick={() => {
            if (
              window.confirm(
                "이 브라우저에 남아 있는 녹음본과 진행 기록을 모두 지우고 새 참가자용으로 초기화합니다. 계속할까요?"
              )
            ) {
              onReset();
            }
          }}
        >
          다음 참가자에게 넘기기
        </button>
      </div>

      <p className="footnote">
        데이터 삭제를 원하시면 위 화자 번호를 담당자에게 알려 주세요.
      </p>
    </div>
  );
}
