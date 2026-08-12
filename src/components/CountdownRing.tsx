interface Props {
  /** 0 = 시작, 1 = 완료 */
  progress: number;
  /** 링 가운데에 표시할 남은 시간 등 */
  label: string;
  size?: number;
  active?: boolean;
}

/** 지속 발화(3초) 녹음용 카운트다운 링. */
export function CountdownRing({ progress, label, size = 220, active = true }: Props) {
  const stroke = 10;
  const r = (size - stroke) / 2;
  const circumference = 2 * Math.PI * r;
  const offset = circumference * (1 - Math.max(0, Math.min(1, progress)));

  return (
    <svg className="countdown-ring" width={size} height={size}>
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        stroke="rgba(255,255,255,0.12)"
        strokeWidth={stroke}
      />
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        stroke={active ? "#ff5d5d" : "#4f9dde"}
        strokeWidth={stroke}
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={offset}
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
      />
      <text
        x="50%"
        y="50%"
        textAnchor="middle"
        dominantBaseline="central"
        className="countdown-label"
      >
        {label}
      </text>
    </svg>
  );
}
