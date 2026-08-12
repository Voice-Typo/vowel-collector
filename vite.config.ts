import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// GitHub Pages 는 https://{user}.github.io/{repo}/ 하위 경로로 서빙되므로
// base 를 저장소 이름으로 맞추지 않으면 자산 경로가 전부 깨진다.
//
// CI(.github/workflows/deploy.yml)가 BASE_PATH=/${repo}/ 를 자동 주입하므로
// 저장소 이름을 바꿔도 이 파일을 고칠 필요가 없다.
// 로컬 개발(`npm run dev`)에서는 "/" 가 쓰인다.
const base = process.env.BASE_PATH ?? "/";

export default defineConfig({
  base,
  plugins: [react()],
  server: {
    port: 5173,
  },
  build: {
    outDir: "dist",
    sourcemap: false,
  },
});
