# Agent guide

Tab is post-paid billing and a credit line for AI agents on ME Network, keyed to each person's ME ID read on chain.
This file is for an agent that uses Tab to buy services.

Read [SKILL.md](SKILL.md): it covers the one-line MCP install, the four tools, what a 402 and a prepay mean, when to hand the owner a settle link, and what an agent may never do.
The short version: run `node packages/sdk/bin/tab.mjs mcp` from this checkout, with your own agent key in a mode 600 file named by `TAB_AGENT_MNEMONIC_FILE`, and `tab authorise <service> --max <base units>` once per service you buy from.

[llms.txt](llms.txt) is the map of the documentation, and the hosted docs are at https://tab-on-me-docs.vercel.app.
