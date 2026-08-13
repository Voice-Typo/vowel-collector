import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Banner, ProgressBar } from "../components/Banner";
import { CountdownRing } from "../components/CountdownRing";
import { Waveform } from "../components/Waveform";
import {
  analyze,
  checkPitchSeparation,
  checkQuality,
  checkSilenceQuality,
  referenceF0,
  type ClipStats,
  type QualityResult,
} from "../audio/analysis";
import { encodeWav } from "../audio/wav";
import type { MicRecorder } from "../audio/recorder";
import {
  COMMON_PROHIBITIONS,
  HOLD_MIN_SEC,
  RECORD_WINDOW_SEC,
  SILENCE_WINDOW_SEC,
  TARGET_NUCLEUS_SEC,
} from "../constants";
import { buildFilename, isSilence, pitchDef, vowelDef } from "../session/trials";
import { isAdmin } from "../config";
import type { RecordingMeta, SessionState, TriggerMode } from "../types";

/** 품질 검사를 이만큼 연속으로 실패하면 참가자가 갇히지 않도록 진행을 허용한다. */
const FORCE_ACCEPT_AFTER = 3;

/**
 * 피치가 분리되지 않았을 때 다시 받는 횟수.
 *
 * 품질 검사(3회)보다 짧게 잡았다. 낼 수 있는 음역이 좁은 사람은 두 번 해도
 * 안 되는 경우가 많고, 그런 사람을 계속 붙잡아 두면 세션이 끝나지 않는다.
 * 통과시키더라도 대시보드와 verify_dataset 이 그 화자를 표시하므로
 * 학습셋 포함 여부는 사후에 판단할 수 있다.
 */
const PITCH_RETRY_LIMIT = 2;

type Phase = "intro" | "ready" | "preroll" | "recording" | "checking" | "review";

interface Take {
  samples: Float32Array;
  blob: Blob;
  stats: ClipStats;
  quality: QualityResult;
  /** 피치 분리 진단. PITCH_RETRY_LIMIT 회까지는 이것만으로도 재녹음을 요구한다. */
  pitchNote: string | null;
  url: string;
}

interface Props {
  state: SessionState;
  recorder: MicRecorder;
  trigger: TriggerMode;
  onAccept: (meta: RecordingMeta, blob: Blob) => void;
  onFinished: () => void;
}

export function RecordScreen({
  state,
  recorder,
  trigger,
  onAccept,
  onFinished,
}: Props) {
  const admin = isAdmin();
  const trial = state.plan[state.cursor];
  const total = state.plan.length;

  const silence = isSilence(trial);
  const pitch = useMemo(() => (trial ? pitchDef(trial.pitch) : null), [trial]);
  const vowel = useMemo(
    () => (trial && !isSilence(trial) ? vowelDef(trial.vowel) : null),
    [trial]
  );

  /** 무음 토큰은 트리거 설정과 무관하게 고정 길이로 받는다. */
  const effTrigger: TriggerMode = silence ? "countdown" : trigger;
  const windowSec = silence ? SILENCE_WINDOW_SEC : RECORD_WINDOW_SEC;

  /** 화자의 평상시(N) 중앙 F0 — H/L 토큰의 피치 분리 판정 기준. */
  const refF0 = useMemo(
    () =>
      referenceF0(
        state.recordings.filter((r) => r.pitch === "N").map((r) => r.medianF0Hz)
      ),
    [state.recordings]
  );

  const isPitchStart =
    trial !== undefined &&
    (state.cursor === 0 ||
      state.plan[state.cursor - 1].pitch !== trial.pitch ||
      // 무음 토큰은 피치가 N 이지만 블록의 일부가 아니다.
      // 이 처리가 없으면 무음 바로 뒤 N 블록의 안내 화면이 통째로 건너뛰어진다.
      isSilence(state.plan[state.cursor - 1]));

  const [phase, setPhase] = useState<Phase>(isPitchStart ? "intro" : "ready");
  const [prerollNum, setPrerollNum] = useState(3);
  const [elapsed, setElapsed] = useState(0);
  const [take, setTake] = useState<Take | null>(null);
  const [attempts, setAttempts] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [hint, setHint] = useState<string | null>(null);

  const rafRef = useRef<number | null>(null);
  const timerRef = useRef<number | null>(null);
  const startedAtRef = useRef(0);
  const holdingRef = useRef(false);
  const phaseRef = useRef<Phase>(phase);
  phaseRef.current = phase;

  // 시행이 바뀌면 상태를 초기화한다.
  useEffect(() => {
    setTake((prev) => {
      if (prev) URL.revokeObjectURL(prev.url);
      return null;
    });
    setAttempts(0);
    setElapsed(0);
    setError(null);
    setHint(null);
    setPhase(isPitchStart ? "intro" : "ready");
  }, [state.cursor, isPitchStart]);

  const clearTimers = useCallback(() => {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    rafRef.current = null;
    timerRef.current = null;
  }, []);

  useEffect(() => clearTimers, [clearTimers]);

  const finishRecording = useCallback(async () => {
    if (phaseRef.current !== "recording") return;
    clearTimers();
    holdingRef.current = false;

    const heldSec = (performance.now() - startedAtRef.current) / 1000;
    setPhase("checking");
    try {
      const samples = await recorder.stop();

      // push-to-talk 오조작(살짝 눌렀다 뗌)은 분석하지 않고 되돌린다.
      if (effTrigger === "hold" && heldSec < HOLD_MIN_SEC) {
        setHint(
          `너무 짧게 눌렀습니다. 스페이스바를 누른 채로 ${TARGET_NUCLEUS_SEC.toFixed(
            0
          )}초 이상 소리 내고 떼 주세요.`
        );
        setElapsed(0);
        setPhase("ready");
        return;
      }

      const sampleRate = recorder.sampleRate;
      const stats = analyze(samples, sampleRate);
      const blob = encodeWav(samples, sampleRate);
      setTake((prev) => {
        if (prev) URL.revokeObjectURL(prev.url);
        return {
          samples,
          blob,
          stats,
          quality: silence ? checkSilenceQuality(stats) : checkQuality(stats),
          pitchNote:
            trial && !silence
              ? checkPitchSeparation(trial.pitch, stats.medianF0Hz, refF0)
              : null,
          url: URL.createObjectURL(blob),
        };
      });
      setAttempts((v) => v + 1);
      setPhase("review");
    } catch (err) {
      setError(
        `녹음 처리 중 문제가 발생했습니다: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      setPhase("ready");
    }
  }, [clearTimers, effTrigger, recorder, refF0, silence, trial]);

  /** 녹음을 시작하고 버퍼 상한(RECORD_WINDOW_SEC)에서 자동 종료한다. */
  const beginRecording = useCallback(() => {
    setError(null);
    setHint(null);
    setElapsed(0);
    recorder.start();
    setPhase("recording");
    startedAtRef.current = performance.now();
    const windowMs = windowSec * 1000;

    const tick = () => {
      const dt = performance.now() - startedAtRef.current;
      setElapsed(Math.min(windowMs, dt));
      if (dt >= windowMs) {
        void finishRecording();
        return;
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  }, [finishRecording, recorder, windowSec]);

  const startTrial = useCallback(() => {
    if (phaseRef.current !== "ready") return;
    if (!recorder.ready) {
      setError("마이크 연결이 끊어졌습니다. 페이지를 새로고침해 주세요.");
      return;
    }
    if (effTrigger === "hold") {
      holdingRef.current = true;
      beginRecording();
      return;
    }
    // 소리 신호를 쓰면 녹음에 섞이므로 시각 카운트다운만 쓴다.
    setPhase("preroll");
    setPrerollNum(3);
    let n = 3;
    const step = () => {
      n -= 1;
      if (n <= 0) {
        beginRecording();
        return;
      }
      setPrerollNum(n);
      timerRef.current = window.setTimeout(step, 700);
    };
    timerRef.current = window.setTimeout(step, 700);
  }, [beginRecording, effTrigger, recorder]);

  /** push-to-talk 에서 손을 뗐을 때. */
  const releaseTrial = useCallback(() => {
    if (effTrigger !== "hold") return;
    if (!holdingRef.current) return;
    holdingRef.current = false;
    if (phaseRef.current === "recording") void finishRecording();
  }, [effTrigger, finishRecording]);

  const accept = useCallback(() => {
    if (!take || !trial || !state.profile) return;
    const filename = buildFilename(
      state.speakerId,
      state.profile.gender,
      trial.pitch,
      trial.vowel,
      trial.take
    );
    const meta: RecordingMeta = {
      filename,
      pitch: trial.pitch,
      vowel: trial.vowel,
      take: trial.take,
      durationSec: round(take.stats.durationSec, 3),
      trimmedNucleusSec: round(take.stats.nucleusSec, 3),
      medianF0Hz:
        take.stats.medianF0Hz === null ? null : round(take.stats.medianF0Hz, 1),
      peakAmplitude: round(take.stats.peak, 4),
      rmsMean: round(take.stats.rmsMean, 5),
      hfRatio:
        take.stats.hfRatio === null ? null : Number(take.stats.hfRatio.toPrecision(3)),
      recordedAt: new Date().toISOString(),
      qcPassed: take.quality.ok,
    };
    onAccept(meta, take.blob);
  }, [onAccept, state.profile, state.speakerId, take, trial]);

  const retry = useCallback(() => {
    setTake((prev) => {
      if (prev) URL.revokeObjectURL(prev.url);
      return null;
    });
    setElapsed(0);
    setHint(null);
    setPhase("ready");
  }, []);

  // 스페이스바 조작.
  // hold 모드에서는 keydown = 녹음 시작, keyup = 종료.
  // review 단계에서는 두 모드 모두 keydown 으로 다음/재녹음을 고른다.
  useEffect(() => {
    function isFormControl(target: EventTarget | null): boolean {
      const el = target as HTMLElement | null;
      return !!el && /^(INPUT|SELECT|TEXTAREA|BUTTON)$/.test(el.tagName);
    }

    function onKeyDown(e: KeyboardEvent) {
      if (e.code !== "Space" || isFormControl(e.target)) return;
      e.preventDefault();
      if (e.repeat) return; // 길게 누르는 동안의 반복 이벤트는 무시
      const p = phaseRef.current;
      if (p === "ready") startTrial();
      else if (p === "review") {
        // 피치 미분리로 막힌 상태에서 스페이스바로 넘어가지 못하게 한다.
        const blocked =
          take !== null && take.pitchNote !== null && attempts < PITCH_RETRY_LIMIT;
        if (take && !blocked && (take.quality.ok || attempts >= FORCE_ACCEPT_AFTER))
          accept();
        else retry();
      }
    }

    function onKeyUp(e: KeyboardEvent) {
      if (e.code !== "Space" || isFormControl(e.target)) return;
      releaseTrial();
    }

    // 창 포커스를 잃으면 keyup 이 오지 않아 녹음이 상한까지 늘어진다.
    function onBlur() {
      releaseTrial();
    }

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [accept, attempts, releaseTrial, retry, startTrial, take]);

  // 세션 도중 이탈 경고
  useEffect(() => {
    function onBeforeUnload(e: BeforeUnloadEvent) {
      e.preventDefault();
      e.returnValue = "";
    }
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  if (!trial || !pitch || (!vowel && !silence)) {
    // 계획을 모두 소진했다 — 업로드 단계로 넘긴다.
    return (
      <div className="screen screen-center">
        <p>모든 녹음이 끝났습니다.</p>
        <button className="btn btn-primary btn-lg" onClick={onFinished}>
          업로드 단계로
        </button>
      </div>
    );
  }

  if (phase === "intro" && silence) {
    return (
      <div className="screen screen-narrow">
        <ProgressBar current={state.cursor} total={total} />
        <h1>먼저, 조용한 상태를 3초 녹음합니다</h1>
        <section className="card">
          <p className="lead">
            아무 소리도 내지 않은 상태를 3초 동안 녹음합니다. 이 방의 배경 소음을
            재어 두는 단계로, 나중에 녹음을 분석할 때 기준이 됩니다.
          </p>
          <ul>
            <li>버튼을 누르면 3-2-1 뒤에 자동으로 3초간 녹음됩니다.</li>
            <li>
              그동안 <strong>말하지 말고, 움직이지 말고</strong> 그대로 계셔
              주세요. 키보드·마우스 소리도 들어가지 않게 해 주세요.
            </li>
            <li>에어컨·선풍기·음악을 끌 수 있으면 지금 꺼 주세요.</li>
          </ul>
        </section>
        <button
          className="btn btn-primary btn-lg"
          onClick={() => setPhase("ready")}
        >
          시작
        </button>
      </div>
    );
  }

  if (phase === "intro") {
    const blockTrials = state.plan.filter(
      (t) => t.pitch === trial.pitch && !isSilence(t)
    ).length;
    return (
      <div className="screen screen-narrow">
        <ProgressBar current={state.cursor} total={total} />
        <h1>{pitch.title}</h1>
        <section className="card">
          <p className="lead">{pitch.overview}</p>
          <p>
            이 단계는 총 <strong>{blockTrials}회</strong>입니다.{" "}
            {trigger === "hold" ? (
              <>
                화면 가운데 글자를 보고 <strong>스페이스바를 누른 채로</strong>{" "}
                소리 내고, 끝나면 손을 떼세요.
              </>
            ) : (
              <>
                화면 가운데 글자를 보고 <strong>스페이스바</strong> 또는 버튼을
                누르면 3-2-1 뒤에 녹음이 시작됩니다.
              </>
            )}
          </p>
          <p className="instruction-preview">“{pitch.instruction}”</p>
          <ul className="footnote">
            {COMMON_PROHIBITIONS.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </section>
        <button
          className="btn btn-primary btn-lg"
          onClick={() => setPhase("ready")}
        >
          {pitch.title} 시작
        </button>
      </div>
    );
  }

  const windowMs = windowSec * 1000;
  const progress = phase === "recording" ? elapsed / windowMs : 0;
  const elapsedSec = elapsed / 1000;
  // 피치가 안 벌어졌으면 처음 몇 번은 다시 받는다.
  // 22개를 다 부르고 나서 "낮은 음이 구분 안 됐습니다" 라고 하면 되돌릴 방법이 없다.
  const pitchBlocking =
    take !== null && take.pitchNote !== null && attempts < PITCH_RETRY_LIMIT;
  const canProceed =
    take !== null &&
    ((take.quality.ok && !pitchBlocking) || attempts >= FORCE_ACCEPT_AFTER);

  return (
    <div className={`screen record-screen phase-${phase}`}>
      <ProgressBar current={state.cursor} total={total} />

      <div className="record-meta">
        {silence ? (
          <span className="tag tag-muted">배경 소음 측정</span>
        ) : (
          <>
            <span className={`tag tag-pitch tag-pitch-${trial.pitch}`}>
              {pitch.badge}
            </span>
            <span className="tag tag-muted">{pitch.title}</span>
          </>
        )}
        {admin && !silence && refF0 !== null && trial.pitch !== "N" && (
          <span className="tag tag-muted">평소 약 {Math.round(refF0)}Hz</span>
        )}
      </div>

      {error && <Banner tone="error">{error}</Banner>}
      {hint && <Banner tone="info">{hint}</Banner>}

      <div className="stage">
        {phase === "preroll" && (
          <div className="preroll">
            <div className="preroll-num">{prerollNum}</div>
            <div className="preroll-hint">준비하세요</div>
          </div>
        )}

        {phase !== "preroll" && (
          <>
            {phase === "recording" ? (
              <div className="ring-wrap">
                <CountdownRing
                  progress={progress}
                  label={elapsedSec.toFixed(1)}
                  active
                />
                <div className="glyph glyph-in-ring">
                  {silence ? "…" : vowel!.glyph}
                </div>
              </div>
            ) : (
              <div className="glyph">{silence ? "…" : vowel!.glyph}</div>
            )}
            <p className="instruction">
              {silence
                ? "아무 소리도 내지 마세요"
                : pitch.instruction}
            </p>
          </>
        )}
      </div>

      <div className="status-line">
        {phase === "ready" && <span className="status status-idle">대기 중</span>}
        {phase === "recording" && (
          <span className="status status-recording">
            ● 녹음 중 · {elapsedSec.toFixed(1)}초
            {!silence && elapsedSec >= TARGET_NUCLEUS_SEC ? " (충분합니다)" : ""}
          </span>
        )}
        {phase === "checking" && (
          <span className="status status-checking">검사 중…</span>
        )}
        {phase === "review" && (
          <span
            className={`status ${
              take?.quality.ok && !pitchBlocking ? "status-ok" : "status-fail"
            }`}
          >
            {!take?.quality.ok || pitchBlocking
              ? "다시 녹음이 필요합니다"
              : silence
                ? "조용합니다"
                : "품질 검사 통과"}
          </span>
        )}
      </div>

      {phase === "ready" &&
        (effTrigger === "hold" ? (
          <>
            <button
              className="btn btn-primary btn-lg"
              onPointerDown={(e) => {
                // 포커스가 버튼에 남으면 이후 스페이스바가 버튼의 기본 동작으로
                // 먹혀 hold 조작이 되지 않는다.
                e.preventDefault();
                e.currentTarget.blur();
                startTrial();
              }}
              onPointerUp={releaseTrial}
              onPointerLeave={releaseTrial}
              onPointerCancel={releaseTrial}
            >
              누르고 있는 동안 녹음 (스페이스바)
            </button>
            <p className="hold-hint">
              스페이스바를 <strong>누른 채로</strong>{" "}
              {TARGET_NUCLEUS_SEC.toFixed(0)}초 이상 소리 내고, 끝나면 떼세요.
              최대 {RECORD_WINDOW_SEC.toFixed(0)}초까지 녹음됩니다.
            </p>
          </>
        ) : (
          <>
            <button className="btn btn-primary btn-lg" onClick={startTrial}>
              {silence ? "조용히 3초 녹음 시작" : "녹음 시작 (스페이스바)"}
            </button>
            {silence && (
              <p className="hold-hint">
                버튼을 누르면 3-2-1 뒤에 자동으로 녹음됩니다. 그동안 아무 소리도
                내지 마세요.
              </p>
            )}
          </>
        ))}

      {phase === "recording" && effTrigger === "hold" && (
        <p className="hold-hint">손을 떼면 녹음이 끝납니다.</p>
      )}

      {phase === "review" && take && (
        <div className="review">
          <Waveform samples={take.samples} />
          <audio controls src={take.url} className="player" />

          {/* 수치는 참가자가 해석할 수 없고, 잘못 읽으면 불필요한 재녹음을 만든다. */}
          {admin && (
            <dl className="stat-row">
              <div>
                <dt>녹음 길이</dt>
                <dd>{take.stats.durationSec.toFixed(2)}초</dd>
              </div>
              <div>
                <dt>유효 발성</dt>
                <dd>{take.stats.nucleusSec.toFixed(2)}초</dd>
              </div>
              <div>
                <dt>중앙 F0</dt>
                <dd>
                  {take.stats.medianF0Hz === null
                    ? "—"
                    : `${Math.round(take.stats.medianF0Hz)}Hz`}
                </dd>
              </div>
              <div>
                <dt>최대 진폭</dt>
                <dd>{take.stats.peak.toFixed(3)}</dd>
              </div>
            </dl>
          )}

          {!take.quality.ok && (
            <Banner tone="warn">
              <ul className="issue-list">
                {take.quality.issues.map((issue) => (
                  <li key={issue}>{issue}</li>
                ))}
              </ul>
              {attempts >= FORCE_ACCEPT_AFTER && (
                <p className="issue-escape">
                  {attempts}회 시도했습니다. 계속 실패한다면 그대로 진행할 수
                  있습니다. (검증 실패 표시가 함께 저장됩니다)
                </p>
              )}
            </Banner>
          )}

          {take.quality.ok && take.quality.warnings.length > 0 && (
            <Banner tone="info">
              <ul className="issue-list">
                {take.quality.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </Banner>
          )}

          {take.quality.ok && take.pitchNote && (
            <Banner tone={pitchBlocking ? "warn" : "info"}>
              <strong>{take.pitchNote}</strong>
              {!pitchBlocking && (
                <p className="footnote">
                  두 번 시도하셨으니 이대로 진행하셔도 됩니다.
                </p>
              )}
            </Banner>
          )}

          <div className="row">
            <button className="btn" onClick={retry}>
              다시 녹음
            </button>
            <button
              className="btn btn-primary"
              onClick={accept}
              disabled={!canProceed}
            >
              다음 (스페이스바)
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function round(v: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}
