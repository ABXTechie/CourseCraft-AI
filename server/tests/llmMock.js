// Replaces utils/askLLM.js with a controllable fake for workflow and API
// tests, so they are fast, free and deterministic (no real LLM calls).
// Must be called BEFORE importing any module that imports askLLM.
// Requires: node --experimental-test-module-mocks

import { fakeLesson, fakeOutline } from "./helpers.js";

export async function installLLMMock(mock) {
  // Load the real module under a different URL to reuse its LLMError class.
  const real = await import(new URL("../utils/askLLM.js?real", import.meta.url).href);

  const control = {
    calls: [], // [{ label, prompt }]
    // Override per test: (label, prompt) => result | throws | Promise
    handler: (label) => (label.startsWith("outline") ? fakeOutline() : fakeLesson()),
    reset() {
      this.calls = [];
      this.handler = (label) => (label.startsWith("outline") ? fakeOutline() : fakeLesson());
    },
  };

  mock.module(new URL("../utils/askLLM.js", import.meta.url).href, {
    namedExports: {
      LLMError: real.LLMError,
      getLLMConfig: real.getLLMConfig,
      parseJSON: real.parseJSON,
      askLLM: async (prompt, { label }) => {
        control.calls.push({ label, prompt });
        return control.handler(label, prompt);
      },
    },
  });

  return { control, LLMError: real.LLMError };
}
