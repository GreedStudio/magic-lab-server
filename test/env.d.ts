import type { D1Migration } from "@cloudflare/vitest-pool-workers";
import type { Env } from "../src/env";

declare module "cloudflare:test" {
  interface ProvidedEnv extends Env {
    TEST_PLAYTEST_KEY: string;
    TEST_MIGRATIONS: D1Migration[];
    TEST_LDC_PUBLIC_KEY_B64: string;
  }
}