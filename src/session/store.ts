/**
 * 세션 상태 저장소.
 *
 *  - 진행 상황/메타데이터(작은 JSON) → localStorage
 *  - WAV 블롭(화자당 수십 MB)       → IndexedDB
 *
 * 새로고침이나 브라우저 재시작 후에도 이어서 진행하고, 업로드 실패 시
 * 로컬 ZIP 으로 되살릴 수 있어야 하므로 오디오까지 영속화한다.
 */

import type { SessionState } from "../types";

const STATE_KEY = "vc.session";
const DB_NAME = "vowel-collector";
const DB_VERSION = 1;
const STORE = "recordings";

/**
 * 저장 형식 버전.
 *
 * 3 = 무음 토큰 + speakerLabel 추가. 예전 plan 에는 무음 시행이 없어서
 *     이어서 진행하면 그 화자만 무음 토큰이 빠진 채 끝난다.
 * 2 = 피치 조건(N/H/L) 프로토콜. 1 은 블록(A/B/C) 프로토콜이었다.
 *
 * 프로토콜이 바뀌면 예전 세션의 plan 을 그대로 복원할 수 없으므로
 * (모르는 시행 형식이라 화면이 죽는다) 버전이 다르면 버리고 새로 시작한다.
 */
const STATE_VERSION = 3;

interface StoredState {
  version: number;
  state: SessionState;
}

// ── 진행 상태 (localStorage) ──

export function loadState(): SessionState | null {
  const raw = localStorage.getItem(STATE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredState>;
    const plan = parsed?.state?.plan;
    const usable =
      parsed?.version === STATE_VERSION &&
      Array.isArray(plan) &&
      plan.every((t) => t && t.pitch);
    if (!usable) {
      // 남겨 두면 다음 로드에서 또 걸리고, IndexedDB 의 옛 오디오도 영영 남는다.
      discardIncompatible();
      return null;
    }
    return parsed.state as SessionState;
  } catch {
    discardIncompatible();
    return null;
  }
}

function discardIncompatible(): void {
  localStorage.removeItem(STATE_KEY);
  void clearBlobs().catch(() => {
    /* 지우지 못해도 진행에는 지장이 없다 */
  });
}

export function saveState(state: SessionState): void {
  const stored: StoredState = { version: STATE_VERSION, state };
  localStorage.setItem(STATE_KEY, JSON.stringify(stored));
}

export function clearState(): void {
  localStorage.removeItem(STATE_KEY);
}

// ── 오디오 블롭 (IndexedDB) ──

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE); // key = filename
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(STORE, mode);
        const req = run(t.objectStore(STORE));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      })
  );
}

export function putBlob(filename: string, blob: Blob): Promise<void> {
  return tx("readwrite", (s) => s.put(blob, filename)).then(() => undefined);
}

export function getBlob(filename: string): Promise<Blob | undefined> {
  return tx<Blob | undefined>("readonly", (s) => s.get(filename));
}

export function deleteBlob(filename: string): Promise<void> {
  return tx("readwrite", (s) => s.delete(filename)).then(() => undefined);
}

export function clearBlobs(): Promise<void> {
  return tx("readwrite", (s) => s.clear()).then(() => undefined);
}
