import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// Relative asset URLs resolve against the <base href> injected by the Go server (base_path).
export default defineConfig({
  base: "./",
  plugins: [react(), tailwindcss()],
  build: { chunkSizeWarningLimit: 2000 },
  // Terminal WebSockets must look same-origin to the backend.
  server: { proxy: { "/api": { target: "http://127.0.0.1:1618", ws: true, changeOrigin: true, headers: { origin: "http://127.0.0.1:1618" } } } },
});