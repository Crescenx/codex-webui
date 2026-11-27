import type { IncomingMessage, ServerResponse } from 'node:http';
import { object } from '../shared/protocol.ts';
import type { Obj } from '../shared/protocol.ts';
import type { RuntimeId } from '../shared/runtime.ts';
import { bytes, equal, HttpError } from './security.ts';

type Service = 'watchdogs' | 'references' | 'context';
type McpSpec = {
  runtime: RuntimeId;
  token: string;
  name: string;
  instructions?: string;
  tools: unknown[];
  call: (params: Obj) => unknown;
};

export function mcpLaunch(service: Service, runtime: RuntimeId, origin: string, tokenEnv: string, token: string) {
  return {
    args: [
      '-c', `mcp_servers.viewer_${service}.url=${JSON.stringify(`${origin}/internal/mcp/${runtime}/${service}`)}`,
      '-c', `mcp_servers.viewer_${service}.bearer_token_env_var=${JSON.stringify(tokenEnv)}`,
      '-c', `mcp_servers.viewer_${service}.default_tools_approval_mode="approve"`,
    ],
    env: { [tokenEnv]: token },
  };
}

export function authorizeMcp(req: IncomingMessage, token: string) {
  if (req.socket.remoteAddress !== '127.0.0.1' || !equal(req.headers.authorization || '', 'Bearer ' + token))
    throw new HttpError(401, '无效工具凭据');
}

export async function handleMcpHttp(req: IncomingMessage, res: ServerResponse, spec: McpSpec) {
  if (req.method !== 'POST' && req.method !== 'DELETE') {
    res.writeHead(405, { Allow: 'POST, DELETE' });
    return res.end();
  }
  authorizeMcp(req, spec.token);
  const send = (value: Obj, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(value));
  };
  if (req.method === 'DELETE') return send({});
  if (!req.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, '需要 JSON 请求');

  const body = await bytes(req, 1_048_576);
  let raw: unknown;
  try { raw = JSON.parse(body.toString()); }
  catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }, 400);
  const { jsonrpc, id, method, params } = object(raw);
  if (jsonrpc !== '2.0' || typeof method !== 'string' ||
      (id !== undefined && id !== null && typeof id !== 'string' && typeof id !== 'number'))
    return send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }, 400);
  if (id === undefined) {
    res.writeHead(202);
    return res.end();
  }

  const result = (value: Obj) => send({ jsonrpc: '2.0', id, result: value });
  switch (method) {
    case 'initialize': {
      const requestedVersion = (params as Obj | undefined)?.protocolVersion;
      return result({
        protocolVersion: typeof requestedVersion === 'string' && requestedVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: spec.name, version: '1.0.0' },
        ...(spec.instructions ? { instructions: spec.instructions } : {}),
      });
    }
    case 'ping': return result({});
    case 'tools/list': return result({ tools: spec.tools });
    case 'tools/call': {
      try {
        const args = object(params ?? {});
        const meta = object(args._meta ?? {});
        if (spec.runtime === 'antigravity' && typeof meta.threadId === 'string' && !meta.threadId.startsWith('agy:'))
          args._meta = { ...meta, threadId: 'agy:' + meta.threadId };
        return result({ content: [{ type: 'text', text: JSON.stringify(await spec.call(args)) }] });
      } catch (error) {
        return result({ isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] });
      }
    }
    default: return send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unsupported method' } });
  }
}
