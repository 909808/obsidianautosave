import { defineConfig } from "vitest/config";
import path from "path";

export default defineConfig({
	resolve: { alias: { obsidian: path.resolve(__dirname, "tests/obsidian-node-shim.ts") } },
	test: { include: ["tests/**/*.test.ts"] },
});
