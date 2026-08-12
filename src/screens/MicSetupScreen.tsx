import { useCallback, useEffect, useRef, useState } from "react";
import { Banner } from "../components/Banner";
import { LevelMeter, classifyLevel } from "../components/LevelMeter";
import {
  DEVICE_TYPES,
  LEVEL_GOOD_REQUIRED_MS,
  REQUIRED_SAMPLE_RATE,
} from "../constants";
import { isAdmin } from "../config";
import { MicRecorder, listMicrophones } from "../audio/recorder";
import type { AudioInfo, DeviceType } from "../types";

interface Props {
  recorder: MicRecorder;
  /** 이미 녹음을 시작한 세션이면 이전 오디오 설정과 비교해 경고한다. */
  previousAudio: AudioInfo | null;
  resuming: boolean;
  onReady: (info: AudioInfo) => void;
}

export function MicSetupScreen({ recorder, previousAudio, resuming, onReady }: Props) {
  const admin = isAdmin();
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [deviceId, setDeviceId] = useState<string>("");
  const [info, setInfo] = useState<AudioInfo | null>(null);
  const [deviceType, setDeviceType] = useState<DeviceType | "">(
    previousAudio?.deviceType ?? ""
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [level, setLevel] = useState({ rms: 0, peak: 0 });
  const [goodMs, setGoodMs] = useState(0);

  const lastTickRef = useRef<number | null>(null);

  // 레벨 콜백에서 "적정 구간 누적 체류시간"을 잰다.
  useEffect(() => {
    recorder.onLevel = ({ rms, peak }) => {
      setLevel({ rms, peak });
      const now = performance.now();
      const prev = lastTickRef.current;
      lastTickRef.current = now;
      if (prev === null) return;
      const dt = Math.min(200, now - prev);
      if (classifyLevel(rms, peak) === "good") {
        setGoodMs((v) => Math.min(LEVEL_GOOD_REQUIRED_MS, v + dt));
      }
    };
    return () => {
      recorder.onLevel = null;
    };
  }, [recorder]);

  const connect = useCallback(
    async (id?: string) => {
      setBusy(true);
      setError(null);
      setGoodMs(0);
      lastTickRef.current = null;
      try {
        const next = await recorder.init(id);
        setInfo(next);
        const mics = await listMicrophones();
        setDevices(mics);
        if (!id) {
          // 실제로 열린 장치를 드롭다운 선택값에 반영한다.
          const match = mics.find((m) => m.label === next.deviceLabel);
          setDeviceId(match?.deviceId ?? "");
        } else {
          setDeviceId(id);
        }
      } catch (err) {
        setInfo(null);
        setError(describeMicError(err));
      } finally {
        setBusy(false);
      }
    },
    [recorder]
  );

  /**
   * 48kHz 가 아니면 진행을 막는다.
   *
   * 학습 파이프라인이 48kHz 를 전제하므로 다른 샘플레이트로 받은 파일은
   * 오류 없이 인식률만 떨어뜨린다. 여기서 막는 게 가장 싸다.
   * 관리자 모드에서는(장비 점검 등) 강행할 수 있게 둔다.
   */
  const rateWrong = info !== null && info.sampleRate !== REQUIRED_SAMPLE_RATE;

  const ready =
    info !== null &&
    goodMs >= LEVEL_GOOD_REQUIRED_MS &&
    deviceType !== "" &&
    (!rateWrong || admin);
  const preprocessOn =
    info !== null &&
    (info.echoCancellation || info.noiseSuppression || info.autoGainControl);
  const rateChanged =
    info !== null &&
    previousAudio !== null &&
    previousAudio.sampleRate !== info.sampleRate;
  const deviceChanged =
    info !== null &&
    previousAudio !== null &&
    previousAudio.deviceLabel !== info.deviceLabel;

  return (
    <div className="screen screen-narrow">
      <h1>마이크 설정</h1>

      {resuming && (
        <Banner tone="info">
          이전에 진행하던 세션을 이어서 진행합니다. 마이크를 다시 연결한 뒤
          계속해 주세요.
        </Banner>
      )}

      {rateWrong && (
        <Banner tone="error">
          <strong>이 마이크는 연구에 필요한 음질 설정으로 열리지 않았습니다.</strong>
          <p>
            브라우저가 {info!.sampleRate.toLocaleString()} Hz로 마이크를 열었는데,
            이 연구는 {REQUIRED_SAMPLE_RATE.toLocaleString()} Hz로 녹음된 소리만
            쓸 수 있습니다. 아래를 차례로 시도해 주세요.
          </p>
          <ul className="issue-list">
            <li>다른 마이크가 있다면 위 목록에서 바꿔 선택</li>
            <li>데스크톱 Chrome 최신 버전에서 다시 열기</li>
            <li>
              (Windows) 소리 설정 → 입력 장치 속성에서 형식을 48000 Hz로 변경
            </li>
          </ul>
          <p>계속 같은 화면이 나오면 담당자에게 알려 주세요.</p>
          {admin && (
            <p className="footnote">
              관리자 모드: 이 상태로도 진행할 수 있지만, 수집된 데이터는 학습셋에
              쓸 수 없습니다.
            </p>
          )}
        </Banner>
      )}

      {info && preprocessOn && (
        <Banner tone="warn">
          <strong>브라우저 오디오 전처리가 꺼지지 않았습니다.</strong>
          <br />
          {info.echoCancellation && "에코 제거 "}
          {info.noiseSuppression && "노이즈 억제 "}
          {info.autoGainControl && "자동 게인 "}
          이(가) 켜져 있어 모음의 음향 특성이 왜곡될 수 있습니다. 이 상태도
          기록되며, 가능하면 Chrome 최신 버전 또는 다른 마이크로 다시 시도해
          주세요.
        </Banner>
      )}

      {rateChanged && (
        <Banner tone="warn">
          샘플레이트가 이전({previousAudio!.sampleRate} Hz)과 다릅니다(
          {info!.sampleRate} Hz). 같은 조건으로 맞추는 것이 좋습니다.
        </Banner>
      )}
      {deviceChanged && !rateChanged && (
        <Banner tone="warn">
          이전과 다른 마이크입니다. 한 세션은 같은 마이크로 진행해 주세요.
        </Banner>
      )}

      <section className="card">
        <h2>녹음 환경 안내</h2>
        <ul>
          <li>
            <strong>마이크와 입 사이를 15~20cm로 유지</strong>하고, 조용한 곳에서
            진행해 주세요.
          </li>
          <li>에어컨·선풍기·음악 등 지속적인 소음을 꺼 주세요.</li>
          <li>헤드셋 마이크를 쓰는 경우 입 바로 앞이 아니라 입가 옆에 두세요.</li>
        </ul>
      </section>

      {!info && (
        <button
          className="btn btn-primary btn-lg"
          onClick={() => connect()}
          disabled={busy}
        >
          {busy ? "마이크 연결 중…" : "마이크 사용 허용하기"}
        </button>
      )}

      {error && <Banner tone="error">{error}</Banner>}

      {info && (
        <>
          <label className="field">
            <span className="field-label">마이크 장치</span>
            <select
              value={deviceId}
              onChange={(e) => connect(e.target.value)}
              disabled={busy}
            >
              {devices.length === 0 && <option value="">기본 장치</option>}
              {devices.map((d, i) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.label || `마이크 ${i + 1}`}
                </option>
              ))}
            </select>
          </label>

          <section className="card">
            <h2>어떤 마이크를 쓰고 계신가요?</h2>
            <p>
              소리의 특성이 장비마다 달라서, 나중에 데이터를 비교할 때 꼭
              필요한 정보입니다.
            </p>
            <div className="device-type-list">
              {DEVICE_TYPES.map((d) => (
                <label key={d.value} className="radio-row">
                  <input
                    type="radio"
                    name="deviceType"
                    value={d.value}
                    checked={deviceType === d.value}
                    onChange={() => setDeviceType(d.value)}
                  />
                  <span>
                    <strong>{d.label}</strong>
                    {d.hint && <em className="radio-hint"> — {d.hint}</em>}
                  </span>
                </label>
              ))}
            </div>
          </section>

          <section className="card">
            <h2>입력 레벨 확인</h2>
            <p>
              평소 말하는 크기로 <strong>“아—”</strong> 하고 소리를 내 보세요.
              막대가 가운데 <strong>적정</strong> 구간에 3초 이상 머무르면 다음
              단계로 넘어갈 수 있습니다. 적정 구간의{" "}
              <strong>위쪽 절반</strong>에 오도록 하면 가장 좋습니다.
            </p>
            <LevelMeter rms={level.rms} peak={level.peak} />
            <div className="hold-progress">
              <div className="progress-track">
                <div
                  className="progress-fill"
                  style={{ width: `${(goodMs / LEVEL_GOOD_REQUIRED_MS) * 100}%` }}
                />
              </div>
              <div className="progress-text">
                적정 구간 유지 {(goodMs / 1000).toFixed(1)} / 3.0초
              </div>
            </div>
          </section>

          {/* 기술 수치는 참가자에게 의미가 없고 오해만 만든다. 관리자 모드에서만. */}
          {admin && (
            <details className="details">
              <summary>인식된 오디오 설정 (관리자)</summary>
              <dl className="kv">
                <dt>장치</dt>
                <dd>{info.deviceLabel}</dd>
                <dt>샘플레이트</dt>
                <dd>
                  {info.sampleRate} Hz (요청 {info.requestedSampleRate} Hz)
                </dd>
                <dt>채널</dt>
                <dd>{info.channelCount}</dd>
                <dt>에코 제거</dt>
                <dd>{String(info.echoCancellation)}</dd>
                <dt>노이즈 억제</dt>
                <dd>{String(info.noiseSuppression)}</dd>
                <dt>자동 게인</dt>
                <dd>{String(info.autoGainControl)}</dd>
                <dt>전처리 해제 검증</dt>
                <dd>{info.settingsVerified ? "확인됨" : "실패"}</dd>
              </dl>
            </details>
          )}

          <button
            className="btn btn-primary btn-lg"
            disabled={!ready}
            onClick={() =>
              onReady({
                ...info,
                deviceType: (deviceType || "other") as DeviceType,
              })
            }
          >
            {ready
              ? "녹음 시작하기"
              : rateWrong && !admin
                ? "이 마이크로는 진행할 수 없습니다"
                : deviceType === ""
                  ? "마이크 종류를 선택해 주세요"
                  : "적정 구간에서 3초를 유지해 주세요"}
          </button>
        </>
      )}
    </div>
  );
}

function describeMicError(err: unknown): string {
  const name = err instanceof DOMException ? err.name : "";
  switch (name) {
    case "NotAllowedError":
      return "마이크 권한이 거부되었습니다. 주소창 왼쪽의 자물쇠 아이콘에서 마이크를 허용한 뒤 다시 시도해 주세요.";
    case "NotFoundError":
      return "사용 가능한 마이크를 찾지 못했습니다. 마이크를 연결한 뒤 다시 시도해 주세요.";
    case "NotReadableError":
      return "다른 프로그램이 마이크를 사용 중입니다. 화상회의 앱 등을 종료한 뒤 다시 시도해 주세요.";
    default:
      return `마이크를 열지 못했습니다: ${
        err instanceof Error ? err.message : String(err)
      }`;
  }
}
