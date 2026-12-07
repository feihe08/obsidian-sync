import { defineConfig } from "@cloudflare/config";

export default defineConfig(({ mode }) => {
  const live = mode === "live";
  const name = live ? "obsidian-personal-sync" : "obsidian-personal-sync-test";
  return {
    worker: {
      name,
      entrypoint: "./worker/index.ts",
      compatibilityDate: "2026-11-18",
      workersDev: true,
      domains: [live ? "obsidian-sync.figsky.com" : "obsidian-sync-test.figsky.com"],
      previewUrls: false,
      triggers: live ? [{ type: "scheduled", schedule: "55 15 * * *" }] : [],
      env: {
        SYNC_BUCKET: { type: "r2", name },
        VAULT_ID: { type: "text", value: live ? "personal-notes" : "personal-sync-test" },
        SYNC_TOKEN: { type: "secret" },
      },
    },
  };
});
