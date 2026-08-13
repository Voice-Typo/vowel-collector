import { UPLOAD_BACKOFF_BASE_MS, UPLOAD_MAX_ATTEMPTS } from "../constants";
import type { AppConfig, SessionJson } from "../types";

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 터널 서비스가 끼워 넣는 경고 페이지를 우회한다.
 *
 * ngrok 무료 플랜은 브라우저로 보이는 요청에 "이 사이트를 방문하시겠습니까"
 * 안내 페이지를 먼저 돌려줄 수 있다. 그러면 API 응답 대신 HTML 이 와서
 * 업로드가 조용히 실패한다. 이 헤더가 있으면 건너뛴다.
 * Cloudflare 터널에서는 그냥 무시되는 값이라 붙여 두어도 해가 없다.
 */
const TUNNEL_HEADERS = { "ngrok-skip-browser-warning": "true" };

export class UploadError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "UploadError";
  }
}

/** 4xx 는 재시도해도 결과가 같다 — 즉시 포기하고 폴백으로 넘긴다. */
function isFatal(status?: number): boolean {
  return status !== undefined && status >= 400 && status < 500;
}

async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= UPLOAD_MAX_ATTEMPTS; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (err instanceof UploadError && isFatal(err.status)) throw err;
      if (attempt === UPLOAD_MAX_ATTEMPTS) break;
      // 지수 백오프: 0.8s → 1.6s → 3.2s
      await sleep(UPLOAD_BACKOFF_BASE_MS * 2 ** (attempt - 1));
    }
  }
  throw lastError;
}

/** 서버 생존 확인. 네트워크 실패는 예외가 아니라 false 로 돌려준다. */
export async function checkStatus(cfg: AppConfig): Promise<boolean> {
  try {
    const res = await fetch(`${cfg.apiBase}/api/status`, {
      method: "GET",
      headers: TUNNEL_HEADERS,
      // 터널이 죽어 있으면 fetch 가 오래 걸릴 수 있으므로 8초에 끊는다.
      signal: AbortSignal.timeout(8000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * 다음 화자 순번을 서버에서 받아온다 (`spk_1`, `spk_2` …).
 *
 * 브라우저는 다른 참가자가 몇 번까지 왔는지 알 수 없으므로 번호는 서버가 매긴다.
 * 서버가 꺼져 있으면 null 을 돌려주고, 호출한 쪽이 임시 랜덤 ID 를 그대로 쓴다
 * (ZIP 폴백 경로에서도 파일명이 있어야 하므로 절대 실패로 막지 않는다).
 */
export async function reserveSpeakerId(cfg: AppConfig): Promise<string | null> {
  try {
    const url = `${cfg.apiBase}/api/next-id?accessCode=${encodeURIComponent(
      cfg.accessCode
    )}`;
    const res = await fetch(url, {
      headers: TUNNEL_HEADERS,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { speakerId?: string };
    return typeof body.speakerId === "string" ? body.speakerId : null;
  } catch {
    return null;
  }
}

/**
 * WAV 1건 업로드.
 * multipart/form-data 는 CORS safelisted content-type 이라 preflight 없이 나간다.
 */
export async function uploadFile(
  cfg: AppConfig,
  speakerId: string,
  filename: string,
  blob: Blob
): Promise<void> {
  await withRetry(async () => {
    const form = new FormData();
    form.append("file", blob, filename);
    form.append("speakerId", speakerId);
    form.append("filename", filename);
    form.append("accessCode", cfg.accessCode);

    const res = await fetch(`${cfg.apiBase}/api/upload`, {
      method: "POST",
      headers: TUNNEL_HEADERS,
      body: form,
      signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) {
      throw new UploadError(await describe(res), res.status);
    }
  });
}

/** session.json 저장 (세션 종료 시 1회). JSON 이므로 preflight(OPTIONS) 가 선행된다. */
export async function uploadSession(
  cfg: AppConfig,
  session: SessionJson
): Promise<void> {
  await withRetry(async () => {
    const res = await fetch(`${cfg.apiBase}/api/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...TUNNEL_HEADERS },
      body: JSON.stringify({ accessCode: cfg.accessCode, session }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) {
      throw new UploadError(await describe(res), res.status);
    }
  });
}

async function describe(res: Response): Promise<string> {
  let detail = "";
  try {
    const body = await res.json();
    detail = typeof body?.detail === "string" ? body.detail : "";
  } catch {
    /* 본문이 JSON 이 아니면 상태 코드만 쓴다 */
  }
  if (res.status === 403) {
    return detail || "접속 코드가 올바르지 않습니다.";
  }
  return detail ? `${res.status} ${detail}` : `서버 오류 (HTTP ${res.status})`;
}
