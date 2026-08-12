import { useEffect, useRef } from "react";

interface Props {
  samples: Float32Array;
  height?: number;
}

/** 녹음 직후 파형 미리보기 (min/max 포락선). */
export function Waveform({ samples, height = 96 }: Props) {
  const ref = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const width = canvas.clientWidth;
    canvas.width = Math.max(1, Math.floor(width * dpr));
    canvas.height = Math.max(1, Math.floor(height * dpr));

    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, height);

    // 0 기준선
    ctx.strokeStyle = "rgba(255,255,255,0.15)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, height / 2);
    ctx.lineTo(width, height / 2);
    ctx.stroke();

    if (samples.length === 0) return;

    const bucket = Math.max(1, Math.floor(samples.length / width));
    ctx.strokeStyle = "#5ec8f2";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0; x < width; x++) {
      const start = x * bucket;
      const end = Math.min(samples.length, start + bucket);
      if (start >= end) break;
      let min = 1;
      let max = -1;
      for (let i = start; i < end; i++) {
        const v = samples[i];
        if (v < min) min = v;
        if (v > max) max = v;
      }
      const y1 = (1 - max) * (height / 2);
      const y2 = (1 - min) * (height / 2);
      ctx.moveTo(x + 0.5, y1);
      ctx.lineTo(x + 0.5, y2);
    }
    ctx.stroke();
  }, [samples, height]);

  return <canvas className="waveform" ref={ref} style={{ height }} />;
}
