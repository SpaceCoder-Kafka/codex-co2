#!/usr/bin/env node
// Entry point that Codex launches over stdio. The sibling modules are
// copies of lib/ kept in sync by scripts/sync-agent-plugin.mjs.
import { runStdio } from './agent-mcp.mjs';

runStdio();
