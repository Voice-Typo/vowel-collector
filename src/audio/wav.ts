/**
 * Float32 raw PCM → 16-bit PCM WAV 인코딩 (외부 라이브러리 없음).
 *
 * 44바이트 표준 RIFF 헤더 + mono + 실측 sampleRate + 16-bit signed little-endian.
 */

/** Float32 [-1, 1] 샘플을 16-bit PCM WAV Blob 으로 인코딩한다. */
export function encodeWav(samples: Float32Array, sampleRate: number): Blob {
  const numChannels = 1;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = samples.length * bytesPerSample;

  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  // ── RIFF chunk descriptor ──
  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataSize, true); // 이후 전체 바이트 수
  writeAscii(view, 8, "WAVE");

  // ── fmt subchunk ──
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true); // PCM 이므로 subchunk 크기 16
  view.setUint16(20, 1, true); // audioFormat: 1 = PCM(비압축)
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true); // 요청값이 아니라 실측값을 기록
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);

  // ── data subchunk ──
  writeAscii(view, 36, "data");
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    // 클램핑 후 정수 변환. 음수는 32768, 양수는 32767 로 스케일해 비대칭 범위를 맞춘다.
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  return new Blob([buffer], { type: "audio/wav" });
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}
