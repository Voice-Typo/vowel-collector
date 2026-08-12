import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Banner } from "./components/Banner";
import { MicRecorder } from "./audio/recorder";
import { checkStatus, reserveSpeakerId } from "./api/client";
import { clearConfig, getTakes, getTrigger, isAdmin, loadConfig } from "./config";
import { CAPTURE_PATH } from "./constants";
import {
  clearBlobs,
  clearState,
  loadState,
  putBlob,
  saveState,
} from "./session/store";
import { buildPlan, generateSpeakerId } from "./session/trials";
import { ConsentScreen } from "./screens/ConsentScreen";
import { DoneScreen } from "./screens/DoneScreen";
import { ManualConfigScreen } from "./screens/ManualConfigScreen";
import { MicSetupScreen } from "./screens/MicSetupScreen";
import { RecordScreen } from "./screens/RecordScreen";
import { UploadScreen } from "./screens/UploadScreen";
import type {
  AppConfig,
  AudioInfo,
  RecordingMeta,
  SessionJson,
  SessionState,
  SpeakerProfile,
} from "./types";

function freshState(): SessionState {
  return {
    speakerId: generateSpeakerId(),
    speakerLabel: "",
    step: "consent",
    profile: null,
    consentAt: null,
    audio: null,
    plan: buildPlan(getTakes()),
    cursor: 0,
    recordings: [],
    uploaded: [],
    sessionUploaded: false,
  };
}

/** 새로고침 직후에는 AudioContext 가 사라졌으므로 마이크 단계부터 다시 잡는다. */
function rehydrate(stored: SessionState): SessionState {
  if (stored.step === "record") return { ...stored, step: "mic" };
  return stored;
}

export default function App() {
  const admin = isAdmin();
  const [config, setConfig] = useState<AppConfig | null>(() => loadConfig());
  const [editingConfig, setEditingConfig] = useState(false);
  const [state, setState] = useState<SessionState>(() => {
    const stored = loadState();
    return stored ? rehydrate(stored) : freshState();
  });
  const [serverUp, setServerUp] = useState<boolean | null>(null);
  const [resuming] = useState(() => {
    const stored = loadState();
    return stored !== null && stored.step === "record";
  });

  const recorderRef = useRef<MicRecorder | null>(null);
  if (recorderRef.current === null) recorderRef.current = new MicRecorder();
  const recorder = recorderRef.current;

  useEffect(() => {
    saveState(state);
  }, [state]);

  // 서버 헬스체크 — 꺼져 있으면 배너로 알리고 ZIP 폴백을 안내한다.
  useEffect(() => {
    if (!config) return;
    let cancelled = false;
    const ping = async () => {
      const up = await checkStatus(config);
      if (!cancelled) setServerUp(up);
    };
    void ping();
    const id = window.setInterval(() => void ping(), 30000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [config]);

  useEffect(() => {
    return () => {
      void recorder.close();
    };
  }, [recorder]);

  const session: SessionJson | null = useMemo(() => {
    if (!state.profile || !state.consentAt || !state.audio) return null;
    return {
      speakerId: state.speakerId,
      // 비어 있으면 아예 키를 넣지 않는다 — 익명 세션에 빈 문자열을 남기지 않는다.
      // (?? "" 는 옛 버전 localStorage 상태가 남아 있을 때의 방어)
      ...((state.speakerLabel ?? "").trim()
        ? { speakerLabel: state.speakerLabel.trim() }
        : {}),
      gender: state.profile.gender,
      ageGroup: state.profile.ageGroup,
      region: state.profile.region,
      isNativeKorean: state.profile.isNativeKorean,
      consentAt: state.consentAt,
      capturePath: CAPTURE_PATH,
      audio: state.audio,
      client: {
        userAgent: navigator.userAgent,
        platform:
          (navigator as Navigator & { userAgentData?: { platform?: string } })
            .userAgentData?.platform ?? navigator.platform ?? "unknown",
      },
      recordings: state.recordings,
    };
  }, [state]);

  /**
   * 동의 시점에 서버에서 화자 번호를 받아 온다.
   *
   * 여기서 받는 이유: 페이지를 열어만 보고 나간 사람에게까지 번호를 주면
   * 빈 번호가 계속 생긴다. 서버가 꺼져 있으면 임시 랜덤 ID 를 그대로 쓰고
   * 진행을 막지 않는다 — ZIP 폴백으로라도 녹음은 건져야 한다.
   */
  const handleConsent = useCallback(
    async (profile: SpeakerProfile, consentAt: string) => {
      const assigned = config ? await reserveSpeakerId(config) : null;
      setState((s) => ({
        ...s,
        speakerId: assigned ?? s.speakerId,
        profile,
        consentAt,
        step: "mic",
      }));
    },
    [config]
  );

  const handleMicReady = useCallback((audio: AudioInfo) => {
    setState((s) => ({ ...s, audio, step: "record" }));
  }, []);

  const handleAccept = useCallback(
    async (meta: RecordingMeta, blob: Blob) => {
      // 블롭을 먼저 확실히 저장한 뒤에 커서를 옮긴다 —
      // 저장 실패 시 시행이 건너뛰어지면 안 된다.
      await putBlob(meta.filename, blob);
      setState((s) => {
        const recordings = [
          ...s.recordings.filter((r) => r.filename !== meta.filename),
          meta,
        ];
        const cursor = s.cursor + 1;
        return {
          ...s,
          recordings,
          cursor,
          step: cursor >= s.plan.length ? "upload" : s.step,
        };
      });
    },
    []
  );

  const handleUploaded = useCallback(
    (filenames: string[], sessionDone: boolean) => {
      setState((s) => ({
        ...s,
        uploaded: Array.from(new Set([...s.uploaded, ...filenames])),
        sessionUploaded: s.sessionUploaded || sessionDone,
      }));
    },
    []
  );

  const handleReset = useCallback(async () => {
    await recorder.close();
    await clearBlobs();
    clearState();
    setState(freshState());
    setServerUp(null);
  }, [recorder]);

  // ── 설정이 없으면 수동 입력 화면 ──
  if (!config || editingConfig) {
    return (
      <ManualConfigScreen
        initial={config}
        onSaved={(cfg) => {
          setConfig(cfg);
          setEditingConfig(false);
          setServerUp(null);
        }}
        onCancel={config ? () => setEditingConfig(false) : undefined}
      />
    );
  }

  return (
    <div className="app">
      {serverUp === false && (
        <Banner tone="warn">
          <strong>연구용 서버에 연결할 수 없습니다.</strong> 녹음은 그대로
          진행할 수 있으며, 녹음본은 이 브라우저에 안전하게 보관됩니다. 마지막
          단계에서 <strong>ZIP 파일로 저장</strong> 버튼을 눌러 파일을 내려받아
          담당자에게 전달해 주세요.
        </Banner>
      )}

      {state.step === "consent" && (
        <ConsentScreen
          totalTrials={state.plan.length}
          speakerId={state.speakerId}
          speakerLabel={state.speakerLabel ?? ""}
          onLabelChange={(speakerLabel) =>
            setState((s) => ({ ...s, speakerLabel }))
          }
          onSubmit={(profile, consentAt) =>
            void handleConsent(profile, consentAt)
          }
        />
      )}

      {state.step === "mic" && (
        <MicSetupScreen
          recorder={recorder}
          previousAudio={state.audio}
          resuming={resuming}
          onReady={handleMicReady}
        />
      )}

      {state.step === "record" && (
        <RecordScreen
          state={state}
          recorder={recorder}
          trigger={getTrigger()}
          onAccept={(meta, blob) => void handleAccept(meta, blob)}
          onFinished={() => setState((s) => ({ ...s, step: "upload" }))}
        />
      )}

      {state.step === "upload" && session && (
        <UploadScreen
          state={state}
          config={config}
          session={session}
          onUploaded={handleUploaded}
          onDone={() => setState((s) => ({ ...s, step: "done" }))}
        />
      )}

      {state.step === "done" && session && (
        <DoneScreen
          session={session}
          uploadedCount={state.uploaded.length}
          sessionUploaded={state.sessionUploaded}
          onReset={() => void handleReset()}
        />
      )}

      {/*
        푸터의 서버 설정·초기화는 참가자가 잘못 누르면 세션이 통째로 날아간다.
        관리자 모드(?admin=1)에서만 노출한다.
      */}
      {admin && (
        <footer className="app-footer">
          <span className="mono">{state.speakerId}</span>
          <span className="mono">관리자 모드</span>
          <button
            className="link-btn"
            onClick={() => setEditingConfig(true)}
            title="연구 담당자용"
          >
            서버 설정
          </button>
          <button
            className="link-btn"
            onClick={() => {
              if (window.confirm("서버 설정을 지우고 처음부터 다시 입력할까요?")) {
                clearConfig();
                setConfig(null);
              }
            }}
          >
            설정 초기화
          </button>
        </footer>
      )}
    </div>
  );
}
