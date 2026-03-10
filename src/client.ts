import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

async function main() {
  const toolName = process.argv[2] || "list_epics";
  const toolArgs = process.argv[3] ? JSON.parse(process.argv[3]) : {};

  console.log(`\n--- Shortcut MCP Client ---`);
  console.log(`Tool: ${toolName}`);
  console.log(`Args: ${JSON.stringify(toolArgs)}\n`);

  const transport = new StdioClientTransport({
    command: "node",
    args: ["dist/index.js"],
    env: {
      ...process.env,
      SHORTCUT_API_TOKEN: process.env.SHORTCUT_API_TOKEN ?? "",
    } as Record<string, string>,
  });

  const client = new Client({
    name: "shortcut-mcp-client",
    version: "1.0.0",
  });

  await client.connect(transport);
  console.log("Connected to MCP server.\n");

  // List available tools
  const { tools } = await client.listTools();
  console.log(`Available tools (${tools.length}):`);
  for (const tool of tools) {
    console.log(`  - ${tool.name}: ${tool.description}`);
  }
  console.log();

  // Call the requested tool
  console.log(`--- Calling ${toolName} ---\n`);
  const result = await client.callTool({ name: toolName, arguments: toolArgs });

  for (const item of result.content as Array<{ type: string; text: string }>) {
    if (item.type === "text") {
      console.log(item.text);
    }
  }

  await client.close();
}

main().catch((err) => {
  console.error("Error:", err);
  process.exit(1);
});
