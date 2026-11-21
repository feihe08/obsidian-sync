export default {
  worker: {
    name: "obsidian-personal-sync-test",
    entrypoint: "./worker/index.ts",
    compatibilityDate: "2026-11-18",
    workersDev: true,
    previewUrls: false,
    env: {
      SYNC_BUCKET: { type: "r2", name: "obsidian-personal-sync-test" },
      VAULT_ID: { type: "text", value: "personal-sync-test" },
      SYNC_TOKEN: { type: "secret" },
    },
  },
};
