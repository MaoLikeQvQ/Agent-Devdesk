import { expect, it } from "vitest";
import { checkGitVersion, minimumGitVersion } from "../src/engine/git-executor.js";

it("checks the documented minimum including native Windows version suffixes", () => {
  expect(() => checkGitVersion("git version " + minimumGitVersion)).not.toThrow();
  expect(() => checkGitVersion("git version 2.43.0.windows.1\r\n")).not.toThrow();
  expect(() => checkGitVersion("git version 2.100.1")).not.toThrow();
  expect(() => checkGitVersion("git version 3.0.0")).not.toThrow();
  expect(() => checkGitVersion("git version 2.42.99")).toThrow("低于要求");
  expect(() => checkGitVersion("not git")).toThrow("无法识别");
});
