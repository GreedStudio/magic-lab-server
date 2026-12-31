import { defineWorkersConfig, readD1Migrations } from "@cloudflare/vitest-pool-workers/config";
import { unstable_readConfig } from "wrangler";
import { readFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";

// 测试用 Ed25519 商户密钥（仅本地测试，非真实密钥）
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const preview = generateKeyPairSync("ed25519");
const pkcs8 = privateKey.export({ type: "pkcs8", format: "der" });
const seed = pkcs8.subarray(pkcs8.length - 32);
const merchantSeedB64 = Buffer.from(seed).toString("base64");
const spki = publicKey.export({ type: "spki", format: "der" });
const merchantPublicB64 = Buffer.from(spki.subarray(spki.length - 32)).toString("base64");

export default defineWorkersConfig(async () => {
  const config = unstable_readConfig({config: "./wrangler.example.jsonc"});
  const migrations = await readD1Migrations("./migrations");
  return {
    // Wrangler loads prompt files as text modules. Vite otherwise gives
    // workerd a public asset URL instead of the actual system message.
    plugins: [{
      name: "magic-prompt-text",
      enforce: "pre" as const,
      load(id: string) {
        if (/\/prompts\/(graph(?:-\d+\.\d+)?|flow|inspiration)\.txt$/.test(id))
          return "export default " + JSON.stringify(readFileSync(id, "utf8"));
      },
    }],
    test: {
      include: ["test/**/*.test.ts"],
      setupFiles: ["./test/apply-migrations.ts"],
      poolOptions: {
        workers: {
          // Exercise API requests directly in workerd. Static assets are checked against the exported ZIP.
          main: "./src/index.ts",
          miniflare: {
            compatibilityDate: config.compatibility_date,
            d1Databases: ["DB", "SANDBOX_DB"],
            bindings: {
              ...config.vars,
              PLAYTEST_ISSUER: "https://preview.example.test",
              PLAYTEST_SUBJECT: "tester",
              PLAYTEST_SIGNUP_GRANT: "120",
              TELEMETRY_EXCLUDE_USERNAME: "observer",
              LLM_URL: "https://llm.example.test/v1/chat/completions",
              PLAYTEST_PUBLIC_KEY: preview.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
              TEST_PLAYTEST_KEY: preview.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
              TEST_MIGRATIONS: migrations,
              PUBLIC_ORIGIN: "https://magic-lab.test",
              APP_ID: "00000000-0000-4000-8000-000000000001",
              BIFROST_API_KEY: "test-llm-key",
              PAYMENTS_ENABLED: "true",
              LDC_CLIENT_ID: "1001",
              LDC_CLIENT_SECRET: "test-client-secret",
              LDC_MERCHANT_PRIVATE_KEY: merchantSeedB64,
              TEST_LDC_PUBLIC_KEY_B64: merchantPublicB64,
              SPELL_LEASE_SECONDS: "120",
              LLM_TIMEOUT_MS: "2000",
            },
          },
        },
      },
    },
  };
});