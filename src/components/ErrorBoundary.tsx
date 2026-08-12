import { Component, type ErrorInfo, type ReactNode } from "react";

/**
 * 렌더 중 예외가 나면 흰 화면 대신 원인을 보여준다.
 *
 * 수집 당일 참가자 앞에서 화면이 하얗게 죽는 것이 최악이다. 무슨 일이 났는지
 * 읽을 수 있어야 담당자가 판단할 수 있고, 무엇보다 **녹음본은 IndexedDB 에
 * 그대로 남아 있다**는 사실을 알려야 참가자가 창을 닫아 버리지 않는다.
 */
interface State {
  error: Error | null;
  info: string;
}

export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null, info: "" };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // 콘솔에도 남긴다 — F12 로 스택 전체를 볼 수 있어야 한다.
    console.error("[ErrorBoundary]", error, info);
    this.setState({ info: info.componentStack ?? "" });
  }

  render(): ReactNode {
    const { error, info } = this.state;
    if (!error) return this.props.children;

    return (
      <div className="screen screen-narrow">
        <h1>화면을 그리는 중 문제가 생겼습니다</h1>

        <div className="banner banner-error">
          <strong>지금까지 녹음한 파일은 이 브라우저에 그대로 남아 있습니다.</strong>{" "}
          창을 닫지 마시고 담당자에게 알려 주세요.
        </div>

        <section className="card">
          <h2>오류 내용</h2>
          <p className="mono" style={{ wordBreak: "break-all" }}>
            {error.name}: {error.message}
          </p>
          <details className="details">
            <summary>자세히 (담당자용)</summary>
            <pre
              className="mono"
              style={{ whiteSpace: "pre-wrap", fontSize: 12, lineHeight: 1.5 }}
            >
              {(error.stack ?? "") + "\n" + info}
            </pre>
          </details>
        </section>

        <div className="row">
          <button className="btn btn-primary" onClick={() => location.reload()}>
            새로고침
          </button>
          <button
            className="btn"
            onClick={() => {
              if (
                window.confirm(
                  "저장된 진행 상태를 지우고 처음부터 다시 시작합니다. 이미 녹음한 파일도 함께 지워집니다. 계속할까요?"
                )
              ) {
                localStorage.removeItem("vc.session");
                location.reload();
              }
            }}
          >
            진행 상태 지우고 처음부터
          </button>
        </div>
      </div>
    );
  }
}
