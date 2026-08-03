import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // Local dev without docker: proxy API + websocket to the gateway/realtime.
    proxy: {
      "/api": "http://localhost:4000",
      "/socket.io": { target: "http://localhost:4005", ws: true },
    },
  },
});
