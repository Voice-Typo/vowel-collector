import { useState } from "react";
import { saveConfig, validateApiBase } from "../config";
import type { AppConfig } from "../types";

interface Props {
  initial: AppConfig | null;
  onSaved: (cfg: AppConfig) => void;
  onCancel?: () => void;
}

/** api/code 파라미터가 없고 저장된 값도 없을 때의 수동 입력 화면. */
export function ManualConfigScreen({ initial, onSaved, onCancel }: Props) {
  const [apiBase, setApiBase] = useState(initial?.apiBase ?? "");
  const [accessCode, setAccessCode] = useState(initial?.accessCode ?? "");
  const [error, setError] = useState<string | null>(null);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const problem = validateApiBase(apiBase);
    if (problem) {
      setError(problem);
      return;
    }
    if (!accessCode.trim()) {
      setError("접속 코드를 입력해 주세요.");
      return;
    }
    const cfg: AppConfig = { apiBase: apiBase.trim(), accessCode: accessCode.trim() };
    saveConfig(cfg);
    onSaved(cfg);
  }

  return (
    <div className="screen screen-narrow">
      <h1>서버 연결 설정</h1>
      <p className="lead">
        연구 담당자에게 받은 링크로 접속하면 이 화면은 나오지 않습니다. 링크가 아닌
        주소로 들어오셨다면 아래에 직접 입력해 주세요.
      </p>

      <form onSubmit={submit} className="form">
        <label className="field">
          <span className="field-label">API 주소</span>
          <input
            type="text"
            value={apiBase}
            onChange={(e) => setApiBase(e.target.value)}
            placeholder="https://xxxx-yyyy.trycloudflare.com"
            autoComplete="off"
            spellCheck={false}
          />
          <span className="field-hint">
            반드시 https:// 로 시작해야 합니다. http 주소는 브라우저가 차단합니다.
          </span>
        </label>

        <label className="field">
          <span className="field-label">접속 코드</span>
          <input
            type="text"
            value={accessCode}
            onChange={(e) => setAccessCode(e.target.value)}
            placeholder="담당자에게 받은 코드"
            autoComplete="off"
            spellCheck={false}
          />
        </label>

        {error && <div className="banner banner-error">{error}</div>}

        <div className="row">
          <button type="submit" className="btn btn-primary">
            저장하고 시작
          </button>
          {onCancel && (
            <button type="button" className="btn" onClick={onCancel}>
              취소
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
