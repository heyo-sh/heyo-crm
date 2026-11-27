import { test as setup } from "@playwright/test";

import { setUp } from "./helpers/starter";

/**
 * Builds, generates, installs, type-checks, migrates, builds and starts.
 *
 * One test, so the report has one line that says how long the project a
 * reader gets took to come up — and so a failure here is reported as the
 * harness failing, not as every scenario failing at once.
 */
setup("the generated project builds and both Workers answer", async () => {
  const harness = await setUp((line) => console.log(`  harness: ${line}`));
  console.log(
    `  harness: shared installation at ${harness.mainUrl}, empty installation at ${harness.freshUrl}`,
  );
});
