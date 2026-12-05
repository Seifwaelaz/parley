import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: "web",
  plugins: [react(), tailwindcss()],
  build: { outDir: "../dist", emptyOutDir: true },
  server: {
    port: 5173,
    // The API (REST + WebSockets) runs separately in dev; proxy it so the app is same-origin.
    proxy: { "/api": { target: "http://localhost:3001", ws: true } },
  },
});
