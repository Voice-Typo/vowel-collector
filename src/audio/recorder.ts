/**
 * AudioWorklet 기반 raw PCM 마이크 레코더.
 *
 * 절대 규칙:
 *  1. MediaRecorder 를 쓰지 않는다 (손실 압축이 포먼트를 훼손).
 *  2. echoCancellation / noiseSuppression / autoGainControl 을 모두 끄고,
 *     getSettings() 로 실제로 꺼졌는지 검증한다.
 *  3. 샘플레이트를 강제 리샘플링하지 않는다. 실측값을 그대로 기록한다.
 */

import { POSTROLL_MS, PREROLL_SEC, REQUESTED_SAMPLE_RATE } from "../constants";
import type { AudioInfo } from "../types";

export interface LevelSample {
  rms: number;
  peak: number;
}

interface WorkletMessage {
  samples: Float32Array;
  rms: number;
  peak: number;
  final: boolean;
}

export class MicRecorder {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private node: AudioWorkletNode | null = null;
  private sink: GainNode | null = null;

  private capturing = false;
  private chunks: Float32Array[] = [];
  private pendingStop: ((samples: Float32Array) => void) | null = null;

  /**
   * 프리롤 링버퍼 — 녹음 중이 아닐 때도 최근 PREROLL_SEC 만큼을 계속 보관한다.
   *
   * push-to-talk 에서는 키를 누르는 것과 소리를 내는 것이 사실상 동시라,
   * start() 시점부터 모으면 모음의 어택 앞부분이 잘린다. 워크릿이 아니라
   * 메인 스레드에서 버퍼링하는 이유는 start 명령과 오디오 블록 사이의
   * 메시지 순서 경합을 피하기 위해서다(블록 단위 ≈ 42.7ms 로 충분히 촘촘하다).
   */
  private preBuf: Float32Array[] = [];
  private preSamples = 0;

  /** 실시간 레벨 미터용 콜백 */
  onLevel: ((level: LevelSample) => void) | null = null;

  audioInfo: AudioInfo | null = null;

  get sampleRate(): number {
    return this.ctx?.sampleRate ?? REQUESTED_SAMPLE_RATE;
  }

  get ready(): boolean {
    return this.node !== null;
  }

  /**
   * 마이크 권한을 얻고 오디오 그래프를 구성한다.
   * deviceId 를 주면 해당 장치로, 없으면 기본 장치로 연다.
   */
  async init(deviceId?: string): Promise<AudioInfo> {
    await this.close();

    const audioConstraints: MediaTrackConstraints = {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: 1,
    };
    if (deviceId) {
      audioConstraints.deviceId = { exact: deviceId };
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: audioConstraints,
    });
    this.stream = stream;

    const track = stream.getAudioTracks()[0];
    const settings = track.getSettings();

    // 요청만으로는 부족하다 — 실제로 꺼졌는지 확인한다.
    // 브라우저가 해당 키를 보고하지 않으면(undefined) 검증 실패로 간주해 기록에 남긴다.
    const ec = settings.echoCancellation;
    const ns = settings.noiseSuppression;
    const agc = settings.autoGainControl;
    const settingsVerified = ec === false && ns === false && agc === false;

    // sampleRate 는 요청하되 브라우저가 무시할 수 있다. 실측값을 쓴다.
    const ctx = new AudioContext({ sampleRate: REQUESTED_SAMPLE_RATE });
    this.ctx = ctx;
    if (ctx.state === "suspended") await ctx.resume();

    // public/ 에 둔 워크릿은 base 경로 아래로 서빙된다.
    // (import.meta.url 은 번들된 JS 위치 기준이라 public 자산에는 맞지 않으므로
    //  Vite 가 주입하는 BASE_URL 로 절대 경로를 만든다.)
    const workletUrl = new URL(
      `${import.meta.env.BASE_URL}recorder-worklet.js`,
      window.location.origin
    ).href;
    await ctx.audioWorklet.addModule(workletUrl);

    const source = ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(ctx, "recorder-processor", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: "explicit",
      channelInterpretation: "speakers",
    });

    node.port.onmessage = (event: MessageEvent<WorkletMessage>) => {
      this.handleWorkletMessage(event.data);
    };

    // Chrome 은 destination 까지 연결되어야 그래프를 구동한다.
    // 게인 0 으로 물려서 스피커로는 아무 소리도 나가지 않게 한다(하울링 방지).
    const sink = ctx.createGain();
    sink.gain.value = 0;
    source.connect(node);
    node.connect(sink);
    sink.connect(ctx.destination);

    this.source = source;
    this.node = node;
    this.sink = sink;

    const info: AudioInfo = {
      sampleRate: ctx.sampleRate,
      requestedSampleRate: REQUESTED_SAMPLE_RATE,
      channelCount: settings.channelCount ?? 1,
      echoCancellation: ec ?? true,
      noiseSuppression: ns ?? true,
      autoGainControl: agc ?? true,
      settingsVerified,
      deviceLabel: track.label || "(장치 이름 없음)",
      // 자동 판별이 불가능한 값이다. 마이크 확인 화면에서 참가자가 직접 고른다.
      deviceType: null,
    };
    this.audioInfo = info;
    return info;
  }

  private handleWorkletMessage(msg: WorkletMessage): void {
    if (this.onLevel) {
      this.onLevel({ rms: msg.rms, peak: msg.peak });
    }
    if (this.capturing && msg.samples.length > 0) {
      this.chunks.push(msg.samples);
    } else if (!this.capturing && msg.samples.length > 0) {
      this.pushPreroll(msg.samples);
    }
    if (msg.final && this.pendingStop) {
      const resolve = this.pendingStop;
      this.pendingStop = null;
      this.capturing = false;
      const merged = mergeChunks(this.chunks);
      this.chunks = [];
      resolve(merged);
    }
  }

  /** 링버퍼에 넣고 PREROLL_SEC 를 넘는 앞쪽 블록을 버린다. */
  private pushPreroll(samples: Float32Array): void {
    const target = Math.floor(this.sampleRate * PREROLL_SEC);
    this.preBuf.push(samples);
    this.preSamples += samples.length;
    while (this.preBuf.length > 1 && this.preSamples - this.preBuf[0].length >= target) {
      this.preSamples -= this.preBuf[0].length;
      this.preBuf.shift();
    }
  }

  start(): void {
    if (!this.node) throw new Error("레코더가 초기화되지 않았습니다.");
    // 링버퍼에 쌓아 둔 "누르기 직전" 구간을 앞에 붙인다.
    this.chunks = this.preBuf;
    this.preBuf = [];
    this.preSamples = 0;
    this.capturing = true;
  }

  /**
   * 워크릿의 잔여 버퍼까지 비운 뒤 병합된 Float32 PCM 을 돌려준다.
   * 릴리즈 보존을 위해 POSTROLL_MS 만큼 더 받고 나서 flush 한다.
   */
  stop(): Promise<Float32Array> {
    if (!this.node) return Promise.resolve(new Float32Array(0));
    if (!this.capturing) return Promise.resolve(new Float32Array(0));
    return new Promise((resolve) => {
      this.pendingStop = resolve;
      setTimeout(() => {
        // close() 등으로 그 사이 노드가 사라졌을 수 있다.
        if (!this.node || !this.pendingStop) return;
        this.node.port.postMessage({ cmd: "flush" });
      }, POSTROLL_MS);
    });
  }

  async close(): Promise<void> {
    this.capturing = false;
    this.pendingStop = null;
    this.chunks = [];
    this.preBuf = [];
    this.preSamples = 0;
    if (this.node) {
      this.node.port.onmessage = null;
      this.node.disconnect();
      this.node = null;
    }
    this.source?.disconnect();
    this.source = null;
    this.sink?.disconnect();
    this.sink = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    if (this.ctx) {
      try {
        await this.ctx.close();
      } catch {
        /* 이미 닫힌 컨텍스트는 무시 */
      }
      this.ctx = null;
    }
  }
}

function mergeChunks(chunks: Float32Array[]): Float32Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Float32Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/** 마이크 권한 획득 후에만 장치 label 이 채워진다. */
export async function listMicrophones(): Promise<MediaDeviceInfo[]> {
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices.filter((d) => d.kind === "audioinput");
}
