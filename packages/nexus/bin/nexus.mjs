#!/usr/bin/env node
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
await import(require.resolve("@nexus-orm/cli/bin/nexus.mjs"));
