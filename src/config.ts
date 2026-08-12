/**
 * API 주소 / 접속 코드 런타임 주입.
 *
 * Cloudflare Quick Tunnel URL 은 재시작마다 바뀌므로 빌드에 하드코딩할 수 없다.
 * 참가자에게 아래 형태의 링크를 전달한다:
 *
 *   https://{user}.github.io/{repo}/?api=https://xxxx.trycloudflare.com&code=ACCESSCODE
 *
 * 첫 로드 시 쿼리 파라미터를 읽어 localStorage 에 저장하고, 이후 새로고침해도 유지한다.
 * 새 파라미터가 들어오면 덮어쓴다.
 */

import type { AppConfig, TriggerMode } from "./types";
import { TAKES_DEFAULT, TAKES_MAX, TRIGGER_DEFAULT } from "./constants";

const KEY_API = "vc.apiBase";
const KEY_CODE = "vc.accessCode";
const KEY_TRIGGER = "vc.trigger";
const KEY_TAKES = "vc.takes";
const KEY_ADMIN = "vc.admin";

/** 끝 슬래시를 제거해 `${base}/api/upload` 조합 시 중복 슬래시를 막는다. */
function normalizeBase(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/**
 * https 로 시작하는지 검증한다.
 * http 면 GitHub Pages(https) 에서 mixed content 로 브라우저가 차단하므로 거부한다.
 * 단, 로컬 개발 편의를 위해 http://localhost 계열만 예외로 허용한다.
 */
export function validateApiBase(url: string): string | null {
  const v = normalizeBase(url);
  if (!v) return "API 주소를 입력해 주세요.";
  let parsed: URL;
  try {
    parsed = new URL(v);
  } catch {
    return "올바른 URL 형식이 아닙니다. 예: https://xxxx.trycloudflare.com";
  }
  const isLocal =
    parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !isLocal) {
    return "API 주소는 https:// 로 시작해야 합니다. (http 는 브라우저가 차단합니다)";
  }
  return null;
}

/** URL 쿼리 파라미터를 읽어 localStorage 에 반영한 뒤, 주소창을 정리한다. */
export function ingestQueryParams(): void {
  const params = new URLSearchParams(window.location.search);
  const api = params.get("api");
  const code = params.get("code");
  const trigger = params.get("trigger");
  const takes = params.get("takes");
  const admin = params.get("admin");

  let touched = false;

  // ?admin=1 로 켜고 ?admin=0 으로 끈다. 참가자 링크에는 붙이지 않는다.
  if (admin !== null) {
    if (admin === "0" || admin === "false") localStorage.removeItem(KEY_ADMIN);
    else localStorage.setItem(KEY_ADMIN, "1");
    touched = true;
  }

  if (api && !validateApiBase(api)) {
    localStorage.setItem(KEY_API, normalizeBase(api));
    touched = true;
  }
  if (code) {
    localStorage.setItem(KEY_CODE, code.trim());
    touched = true;
  }
  if (trigger === "hold" || trigger === "countdown") {
    localStorage.setItem(KEY_TRIGGER, trigger);
    touched = true;
  }
  if (takes !== null) {
    const n = Number.parseInt(takes, 10);
    if (Number.isFinite(n)) {
      localStorage.setItem(KEY_TAKES, String(clampTakes(n)));
      touched = true;
    }
  }

  // 접속 코드가 주소창에 남아 어깨너머로 노출되는 것을 막는다.
  if (touched) {
    window.history.replaceState({}, "", window.location.pathname);
  }
}

/**
 * 빌드 시점에 주입되는 기본 서버 설정 (.env.local 의 VITE_API_BASE / VITE_ACCESS_CODE).
 *
 * 로컬 수집에서는 API 주소가 항상 http://localhost:8000 으로 고정이라,
 * 참가자에게 매번 쿼리 파라미터가 붙은 링크를 열게 할 이유가 없다. 기본값이
 * 있으면 http://localhost:5173 만 열어도 곧바로 동의 화면부터 시작한다.
 *
 * ⚠️ 이 값은 번들에 그대로 박힌다. **공개 배포(GitHub Pages) 빌드에서는 비워 두고**
 * 참가자 링크의 ?api=&code= 로만 넘겨야 한다. 저장소가 공개면 접속 코드가 노출된다.
 */
function envConfig(): AppConfig | null {
  const env = import.meta.env as Record<string, string | undefined>;
  const api = env.VITE_API_BASE?.trim();
  if (!api || validateApiBase(api)) return null;
  return {
    apiBase: normalizeBase(api),
    accessCode: (env.VITE_ACCESS_CODE ?? "").trim(),
  };
}

export function loadConfig(): AppConfig | null {
  const apiBase = localStorage.getItem(KEY_API);
  const accessCode = localStorage.getItem(KEY_CODE);
  // 저장된 값(링크로 들어온 값)이 항상 우선한다.
  if (apiBase) return { apiBase, accessCode: accessCode ?? "" };
  return envConfig();
}

export function saveConfig(cfg: AppConfig): void {
  localStorage.setItem(KEY_API, normalizeBase(cfg.apiBase));
  localStorage.setItem(KEY_CODE, cfg.accessCode.trim());
}

export function clearConfig(): void {
  localStorage.removeItem(KEY_API);
  localStorage.removeItem(KEY_CODE);
}

function clampTakes(n: number): number {
  return Math.min(TAKES_MAX, Math.max(1, Math.trunc(n)));
}

/**
 * 관리자 모드.
 *
 * 보안 장치가 아니라 **오조작 방지**가 목적이다. 참가자 화면에서 감춘 기술
 * 정보(샘플레이트·F0·진폭·파일명·서버 설정 버튼)를 다시 표시한다.
 * 현장에서 마이크를 점검할 때 `?admin=1` 로 켜고, 참가자에게 넘기기 전에
 * `?admin=0` 으로 끈다.
 */
export function isAdmin(): boolean {
  return localStorage.getItem(KEY_ADMIN) === "1";
}

/**
 * 녹음 트리거 방식.
 *   hold      — 스페이스바를 누르고 있는 동안 녹음 (원격 자율 참여)
 *   countdown — 3-2-1 카운트다운 후 고정 길이 녹음 (현장 수집)
 * 참가자 링크에 &trigger=countdown 을 붙이면 빌드 없이 바꿀 수 있다.
 *
 * 주의: 이건 tier 가 아니다. tier 는 장비 축(UFO GX 여부) 전용 용어다.
 */
export function getTrigger(): TriggerMode {
  const stored = localStorage.getItem(KEY_TRIGGER);
  return stored === "hold" || stored === "countdown" ? stored : TRIGGER_DEFAULT;
}

/** 모음당 반복 횟수. 링크에 &takes=2 를 붙이면 42토큰으로 늘어난다. */
export function getTakes(): number {
  const stored = Number.parseInt(localStorage.getItem(KEY_TAKES) ?? "", 10);
  return Number.isFinite(stored) ? clampTakes(stored) : TAKES_DEFAULT;
}
