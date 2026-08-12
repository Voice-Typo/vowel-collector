import { LEVEL_CLIP_PEAK, LEVEL_HIGH, LEVEL_LOW } from "../constants";

export type LevelZone = "low" | "good" | "high" | "clip";

export function classifyLevel(rms: number, peak: number): LevelZone {
  if (peak >= LEVEL_CLIP_PEAK) return "clip";
  if (rms < LEVEL_LOW) return "low";
  if (rms > LEVEL_HIGH) return "high";
  return "good";
}

const ZONE_LABEL: Record<LevelZone, string> = {
  low: "너무 작음",
  good: "적정",
  high: "너무 큼",
  clip: "클리핑 위험",
};

/** 화면 폭 대비 위치를 잡기 위한 로그 스케일 매핑 (RMS 0.001~1 → 0~1). */
function toRatio(rms: number): number {
  if (rms <= 0) return 0;
  const db = 20 * Math.log10(rms);
  return Math.max(0, Math.min(1, (db + 60) / 60)); // -60dB ~ 0dB
}

interface Props {
  rms: number;
  peak: number;
}

export function LevelMeter({ rms, peak }: Props) {
  const zone = classifyLevel(rms, peak);
  const ratio = toRatio(rms);

  return (
    <div className="level-meter">
      <div className="level-track">
        <div
          className="level-zone-mark level-zone-low"
          style={{ left: 0, width: `${toRatio(LEVEL_LOW) * 100}%` }}
        />
        <div
          className="level-zone-mark level-zone-good"
          style={{
            left: `${toRatio(LEVEL_LOW) * 100}%`,
            width: `${(toRatio(LEVEL_HIGH) - toRatio(LEVEL_LOW)) * 100}%`,
          }}
        />
        <div
          className="level-zone-mark level-zone-high"
          style={{
            left: `${toRatio(LEVEL_HIGH) * 100}%`,
            width: `${(1 - toRatio(LEVEL_HIGH)) * 100}%`,
          }}
        />
        <div
          className={`level-fill level-fill-${zone}`}
          style={{ width: `${ratio * 100}%` }}
        />
      </div>
      <div className="level-legend">
        <span>너무 작음</span>
        <span>적정</span>
        <span>너무 큼</span>
      </div>
      <div className={`level-status level-status-${zone}`}>
        {ZONE_LABEL[zone]}
      </div>
    </div>
  );
}
