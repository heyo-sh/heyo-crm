import { test as teardown } from "@playwright/test";

import { tearDown } from "./helpers/starter";

/** Stops both Workers with their process groups; the logs stay for the report. */
teardown("the Workers are stopped", async () => {
  await tearDown();
});
