/**
 * Register one MCP tool whose handler returns a JSON-serializable result.
 * Owns the `content: [{type:'text', ...}]` envelope and the single
 * `as any` cast (the SDK's `tool` overloads don't model our zod-less
 * schemas). The handler's `signal` aborts when the CLI cancels the call, which
 * it does when the turn is interrupted.
 */
export function registerJsonTool(
  server: unknown,
  name: string,
  description: string,
  schema: Record<string, unknown>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handler: (args: any, signal?: AbortSignal) => Promise<unknown>,
): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (server as any).tool(name, description, schema, async (args: unknown, extra?: { signal?: AbortSignal }) => ({
    content: [{ type: 'text', text: JSON.stringify(await handler(args, extra?.signal)) }],
  }));
}
