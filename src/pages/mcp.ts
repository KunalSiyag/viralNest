import type { APIRoute } from 'astro';
import { runtimeEnv } from '../lib/api-guard';
import { handleMcpRequest } from '../lib/mcp/http';

/** Remote MCP server (Streamable HTTP). Docs: /pinterest-mcp-server */
export const prerender = false;

export const ALL: APIRoute = ({ request }) => handleMcpRequest(request, runtimeEnv());
