/**
 * 업로드 폴백 — 서버에 못 올린 녹음본을 로컬 ZIP 으로 내려받는다.
 * 어떤 경우에도 녹음본이 유실되면 안 된다.
 */

import JSZip from "jszip";
import { getBlob } from "../session/store";
import type { SessionJson } from "../types";

export async function downloadZip(session: SessionJson): Promise<void> {
  const zip = new JSZip();
  const folder = zip.folder(session.speakerId);
  if (!folder) throw new Error("ZIP 폴더 생성에 실패했습니다.");

  folder.file("session.json", JSON.stringify(session, null, 2));

  const missing: string[] = [];
  for (const rec of session.recordings) {
    const blob = await getBlob(rec.filename);
    if (blob) {
      folder.file(rec.filename, blob);
    } else {
      missing.push(rec.filename);
    }
  }
  if (missing.length > 0) {
    folder.file("MISSING.txt", missing.join("\n"));
  }

  const out = await zip.generateAsync({ type: "blob" });
  triggerDownload(out, `${session.speakerId}.zip`);
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // revoke 를 즉시 하면 일부 브라우저에서 다운로드가 취소된다.
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
