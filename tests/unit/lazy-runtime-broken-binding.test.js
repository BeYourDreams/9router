import { describe, expect, it } from "vitest";
import { __test__ } from "../../open-sse/services/lazyRuntime.js";

const { isModuleMissing, isBrokenNativeBinding } = __test__;

describe("lazyRuntime import-failure classification", () => {
  it("treats a JS-only install (missing .node binding) as recoverable", () => {
    const error = new Error(
      "Failed to load native module for win32-x64-msvc. Tried: ../rust/wreq-js.win32-x64-msvc.node, @wreq-js/binding-win32-x64-msvc, ../rust/wreq-js.node."
    );
    expect(isBrokenNativeBinding(error)).toBe(true);
    expect(isModuleMissing(error)).toBe(false);
  });

  it("keeps treating absent packages as module-missing", () => {
    const error = new Error("Cannot find package 'wreq-js'");
    error.code = "ERR_MODULE_NOT_FOUND";
    expect(isModuleMissing(error)).toBe(true);
    expect(isBrokenNativeBinding(error)).toBe(false);
  });

  it("lets unrelated import errors fail fast", () => {
    expect(isBrokenNativeBinding(new Error("SyntaxError: unexpected token"))).toBe(false);
    expect(isBrokenNativeBinding(null)).toBe(false);
  });
});
