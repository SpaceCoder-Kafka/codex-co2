#!/usr/bin/env node
// Co² MCP server for Agents. An MCP client such as Claude Code launches it over
// stdio; see plugins/claude-code for the packaged plugin.
import { runStdio } from '../lib/agent-mcp.mjs';

runStdio();
