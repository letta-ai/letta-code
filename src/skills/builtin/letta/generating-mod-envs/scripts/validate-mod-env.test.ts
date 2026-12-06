import { strict as assert } from "node:assert";
import { test } from "node:test";
import { validateEnv } from "./validate-mod-env";

const baseEnv = {
  name: "Assertion-only mod",
  objective: "Load a trusted mod without a model call.",
  requirements: ["Load without diagnostics."],
};

test("accepts a standalone assertion evaluation without a slug or markers", () => {
  assert.deepEqual(
    validateEnv({
      ...baseEnv,
      evaluation: { assertions: [{ type: "mod_loads" }] },
    }),
    [],
  );
});

test("accepts scenario assertions inherited from the evaluation or set locally", () => {
  assert.deepEqual(
    validateEnv({
      ...baseEnv,
      evaluation: {
        assertions: [{ type: "mod_loads" }],
        scenarios: [{ name: "inherited" }, { name: "also-inherited" }],
      },
    }),
    [],
  );
  assert.deepEqual(
    validateEnv({
      ...baseEnv,
      evaluation: {
        scenarios: [
          { assertions: [{ type: "mod_loads" }] },
          { prompt: "Say OK", requiredResultMarkers: ["OK"] },
        ],
      },
    }),
    [],
  );
});

test("rejects evaluations with neither a prompt nor executable assertions", () => {
  for (const evaluation of [{}, { assertions: [] }]) {
    assert.throws(
      () => validateEnv({ ...baseEnv, evaluation }),
      /evaluation.prompt or evaluation.assertions is required/,
    );
  }
  assert.throws(
    () =>
      validateEnv({
        ...baseEnv,
        evaluation: { scenarios: [{ assertions: [] }] },
      }),
    /evaluation.scenarios\[0\].prompt or evaluation.scenarios\[0\].assertions is required/,
  );
});
