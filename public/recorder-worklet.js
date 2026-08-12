/**
 * recorder-worklet.js — raw Float32 PCM 수집용 AudioWorkletProcessor
 *
 * MediaRecorder(WebM/Opus)는 손실 압축으로 포먼트 구조를 훼손하므로 사용하지 않는다.
 * 이 프로세서는 입력 버스의 원본 Float32 샘플을 그대로 복사해 메인 스레드로 넘긴다.
 * 어떤 필터링·게인·정규화도 적용하지 않는다.
 *
 * 렌더 쿼텀(128 샘플)마다 postMessage 하면 48kHz에서 초당 375회가 되어 과하므로
 * BLOCK_SIZE 만큼 모아서 한 번에 보낸다. 버퍼는 transfer(zero-copy) 로 넘긴다.
 */

const BLOCK_SIZE = 2048; // 48kHz 기준 약 42.7ms

class RecorderProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buf = new Float32Array(BLOCK_SIZE);
    this._n = 0;
    this.port.onmessage = (event) => {
      if (event.data && event.data.cmd === "flush") {
        // 녹음 종료 시 남은 꼬리 샘플까지 비우고 final 마커를 보낸다.
        this._flush(true);
      }
    };
  }

  _flush(final) {
    const chunk = this._buf.slice(0, this._n);
    this._n = 0;

    let sumSq = 0;
    let peak = 0;
    for (let i = 0; i < chunk.length; i++) {
      const v = chunk[i];
      sumSq += v * v;
      const a = v < 0 ? -v : v;
      if (a > peak) peak = a;
    }
    const rms = chunk.length > 0 ? Math.sqrt(sumSq / chunk.length) : 0;

    this.port.postMessage(
      { samples: chunk, rms, peak, final: !!final },
      [chunk.buffer]
    );
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const channel = input[0];
    if (!channel) return true;

    for (let i = 0; i < channel.length; i++) {
      this._buf[this._n++] = channel[i];
      if (this._n === BLOCK_SIZE) this._flush(false);
    }
    return true;
  }
}

registerProcessor("recorder-processor", RecorderProcessor);
