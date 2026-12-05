import { describe, expect, it, vi } from "vitest";

vi.mock("vite", async (importOriginal) => {
  const actual = await importOriginal<typeof import("vite")>();
  return {
    ...actual,
    loadEnv: () => ({ VITEST_E2E_ENV_PRECEDENCE_TEST: ".env" }),
  };
});

describe("E2E Vitest environment", () => {
  it("lets shell environment values override .env values", async () => {
    const key = "VITEST_E2E_ENV_PRECEDENCE_TEST";
    const originalValue = process.env[key];
    process.env[key] = "shell";

    try {
      const configPath = new URL("../../../vitest.config.e2e.ts", import.meta.url).href;
      const { default: config } = await import(configPath);
      const resolved = config({
        command: "serve",
        mode: "test",
        isSsrBuild: false,
        isPreview: false,
      });

      expect(resolved.test?.env?.[key]).toBe("shell");
    } finally {
      if (originalValue === undefined) delete process.env[key];
      else process.env[key] = originalValue;
    }
  });
});
