import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { ingestQueryParams } from "./config";
import "./styles.css";

// 렌더 전에 ?api=...&code=... 를 흡수해 localStorage 로 옮기고 주소창을 정리한다.
ingestQueryParams();

const rootEl = document.getElementById("root");
if (!rootEl) throw new Error("#root 를 찾을 수 없습니다.");

createRoot(rootEl).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>
);
