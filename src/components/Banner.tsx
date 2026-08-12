import type { ReactNode } from "react";

interface Props {
  tone: "warn" | "error" | "info";
  children: ReactNode;
}

export function Banner({ tone, children }: Props) {
  return <div className={`banner banner-${tone}`}>{children}</div>;
}

interface ProgressProps {
  current: number;
  total: number;
}

export function ProgressBar({ current, total }: ProgressProps) {
  const ratio = total > 0 ? current / total : 0;
  return (
    <div className="progress">
      <div className="progress-track">
        <div className="progress-fill" style={{ width: `${ratio * 100}%` }} />
      </div>
      <div className="progress-text">
        {current} / {total}
      </div>
    </div>
  );
}
