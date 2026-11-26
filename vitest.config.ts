import path from "node:path";
import { defineConfig, type Plugin } from "vitest/config";

// ORACLE_SRC points the test files at another copy of src (used by the
// mutation test to run the whole battery against a patched copy).
const altSrc = process.env.ORACLE_SRC ? path.resolve(process.env.ORACLE_SRC) : null;
const testsDir = path.resolve("tests");

const redirectSrc: Plugin = {
  name: "redirect-src",
  enforce: "pre",
  resolveId(source, importer) {
    if (altSrc === null || importer === undefined || !importer.startsWith(testsDir)) return null;
    const target = path.resolve(path.dirname(importer), source);
    const srcDir = path.resolve("src");
    if (!target.startsWith(srcDir + path.sep)) return null;
    return path.join(altSrc, path.relative(srcDir, target)).replace(/\.js$/, ".ts");
  },
};

export default defineConfig({
  plugins: [redirectSrc],
  test: {
    include: ["tests/**/*.test.ts"],
    exclude: altSrc === null ? ["node_modules/**"] : ["node_modules/**", "tests/mutation.test.ts"],
    testTimeout: 120_000,
  },
});
