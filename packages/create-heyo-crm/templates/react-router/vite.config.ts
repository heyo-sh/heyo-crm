import { reactRouter } from "@react-router/dev/vite";
import { defineConfig } from "vite";

import { platformPlugins } from "./platform.vite.ts";

export default defineConfig({
  plugins: [...platformPlugins, reactRouter()],
});
