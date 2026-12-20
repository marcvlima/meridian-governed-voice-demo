import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const DEMO = "http://localhost:8787";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    outDir: "dist",
    target: "es2022",
  },
  server: {
    port: 5273,
    proxy: {
      "/session": { target: DEMO, ws: true },
      "/monitor": { target: DEMO, ws: true },
      "/audit-trails": DEMO,
      "/audit": DEMO,
      "/eval-report": DEMO,
    },
  },
});
