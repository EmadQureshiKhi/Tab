# Agent guide

Tab is post-paid billing and a credit line for AI agents on ME Network, keyed to each person's ME ID read on chain.
This file is for an agent that uses Tab to buy services.
If you are writing code for somebody who builds on ME Network, start at the "Build with it" part of [llms.txt](llms.txt) instead.

Read [SKILL.md](SKILL.md): it covers the one-line MCP install, the four tools, what a 402 and a prepay mean, when to hand the owner a settle link, and what an agent may never do.
The short version: run `npx -y @trytabai/sdk mcp` (or `node packages/sdk/bin/tab.mjs mcp` from this checkout), with your own agent key in a mode 600 file named by `TAB_AGENT_MNEMONIC_FILE`, and `tab authorise <service> --max <base units>` once per service you buy from.
On tab-book 0.6.0 (contract version 2, which testnet runs) your owner may limit you to a list of services: `tab_status` shows it, a call to any other is refused with `SERVICE_NOT_ALLOWED`, which only your owner can change, and `tab_status` with `serviceId` names every reason a call would be refused.

[llms.txt](llms.txt) is the map of the documentation, and the hosted docs are at https://docs.tabai.tech.
