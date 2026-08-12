import { useCallback, useEffect, useRef, useState } from "react";
import { Banner, ProgressBar } from "../components/Banner";
import { uploadFile, uploadSession } from "../api/client";
import { downloadZip } from "../api/zipFallback";
import { getBlob } from "../session/store";
import { isAdmin } from "../config";
import type { AppConfig, SessionJson, SessionState } from "../types";

interface Props {
  state: SessionState;
  config: AppConfig;
  session: SessionJson;
  onUploaded: (filenames: string[], sessionDone: boolean) => void;
  onDone: () => void;
}

interface Failure {
  filename: string;
  reason: string;
}

export function UploadScreen({ state, config, session, onUploaded, onDone }: Props) {
  const admin = isAdmin();
  const [running, setRunning] = useState(false);
  const [doneCount, setDoneCount] = useState(state.uploaded.length);
  const [failures, setFailures] = useState<Failure[]>([]);
  const [sessionOk, setSessionOk] = useState(state.sessionUploaded);
  const [zipping, setZipping] = useState(false);
  const [finished, setFinished] = useState(false);
  const startedRef = useRef(false);

  const total = session.recordings.length;

  const run = useCallback(async () => {
    setRunning(true);
    setFailures([]);

    const uploadedNow: string[] = [];
    const fails: Failure[] = [];
    const alreadyUploaded = new Set(state.uploaded);

    for (const rec of session.recordings) {
      if (alreadyUploaded.has(rec.filename)) continue;
      try {
        const blob = await getBlob(rec.filename);
        if (!blob) {
          fails.push({ filename: rec.filename, reason: "로컬에 파일이 없습니다." });
          continue;
        }
        await uploadFile(config, session.speakerId, rec.filename, blob);
        uploadedNow.push(rec.filename);
        setDoneCount(alreadyUploaded.size + uploadedNow.length);
      } catch (err) {
        fails.push({
          filename: rec.filename,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    let sessionDone = sessionOk;
    if (fails.length === 0) {
      try {
        await uploadSession(config, session);
        sessionDone = true;
        setSessionOk(true);
      } catch (err) {
        fails.push({
          filename: "session.json",
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    setFailures(fails);
    onUploaded(uploadedNow, sessionDone);
    setRunning(false);
    setFinished(true);
  }, [config, onUploaded, session, sessionOk, state.uploaded]);

  // 화면에 들어오면 자동으로 한 번 시도한다.
  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    void run();
  }, [run]);

  const allUploaded = failures.length === 0 && sessionOk && finished;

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
      <h1>업로드</h1>

      <ProgressBar current={doneCount} total={total} />
      <p className="lead">
        {running
          ? "녹음 파일을 서버로 보내는 중입니다. 창을 닫지 말아 주세요."
          : allUploaded
            ? "모든 파일이 서버에 저장되었습니다."
            : "업로드가 끝나지 않았습니다. 아래 안내를 확인해 주세요."}
      </p>

      {!running && failures.length > 0 && (
        <Banner tone="error">
          <strong>{failures.length}개 항목을 보내지 못했습니다.</strong>
          <p>
            연구용 PC가 꺼져 있거나 인터넷 연결이 끊겼을 수 있습니다.
            <strong> 아래 “ZIP 파일로 저장” 버튼을 눌러 파일을 내려받은 뒤
            담당자에게 전달해 주세요.</strong> 녹음본은 브라우저에 그대로 남아
            있으므로 지금 창을 닫지 마세요.
          </p>
          {admin && (
            <ul className="issue-list">
              {failures.slice(0, 8).map((f) => (
                <li key={f.filename}>
                  {f.filename} — {f.reason}
                </li>
              ))}
              {failures.length > 8 && <li>… 외 {failures.length - 8}건</li>}
            </ul>
          )}
        </Banner>
      )}

      <div className="row">
        {!allUploaded && (
          <button className="btn" onClick={() => void run()} disabled={running}>
            {running ? "업로드 중…" : "다시 시도"}
          </button>
        )}
        {/* 업로드가 정상이면 ZIP 버튼은 참가자를 헷갈리게 할 뿐이다. */}
        {(!allUploaded || admin) && (
          <button
            className={`btn ${failures.length > 0 ? "btn-primary" : ""}`}
            onClick={() => void handleZip()}
            disabled={zipping}
          >
            {zipping ? "ZIP 만드는 중…" : "ZIP 파일로 저장"}
          </button>
        )}
        <button
          className={`btn ${allUploaded ? "btn-primary" : ""}`}
          onClick={onDone}
          disabled={running}
          title={
            allUploaded ? "" : "업로드에 실패했다면 먼저 ZIP 파일을 저장해 주세요."
          }
        >
          완료
        </button>
      </div>

      {admin && (
        <details className="details">
          <summary>보낼 파일 목록 ({total}개, 관리자)</summary>
          <ul className="file-list">
            {session.recordings.map((r) => (
              <li key={r.filename}>
                <span className="mono">{r.filename}</span>{" "}
                {state.uploaded.includes(r.filename) ? "✓" : "·"}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
