#!/usr/bin/env node
// Entry point that Claude Code launches over stdio. The sibling modules are
// copies of lib/ kept in sync by scripts/sync-agent-plugin.mjs.
//
// The same process serves two roles: the co2_* tools for joining someone
// else's share, and the host provider that lets the local Co² share this very
// session (it connects only when Co² is running; set CO2_HOST=off to disable).
import { runStdio } from './agent-mcp.mjs';
import { startSessionHost } from './claude-code-host.mjs';

runStdio();
try { startSessionHost(process.env); } catch { /* Sharing this session stays unavailable; the tools still work. */ }
