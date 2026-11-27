import { Database } from "bun:sqlite";

import { sqlite } from "../src/db/sqlite";
import { databaseAdapterContract } from "./contract/database-adapter";

databaseAdapterContract("sqlite (bun:sqlite)", () => sqlite(new Database(":memory:")));
