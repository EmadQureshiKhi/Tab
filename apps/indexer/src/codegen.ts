/**
 * Writes the SDK's types of the data API from the service's own schemas:
 * `pnpm --filter @tabai/indexer codegen`.
 */

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { sdkTypes } from "./v1/sdk-types.js";

const target = fileURLToPath(new URL("../../../packages/sdk/src/api/schema.ts", import.meta.url));
writeFileSync(target, sdkTypes());
console.log(`indexer: wrote ${target}`);
