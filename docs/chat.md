# Connect a chat app or coding workspace

## Connect a workspace

If your assistant already offers Dibs, ask “Which Dibs spaces can I use?” A
fresh session can use the existing connection whenever the platform makes those
tools available. Each app controls who can use its connections. Keep write
access out of untrusted projects and fork jobs.

If this workspace has no Dibs tools, start at step 1 below. The repo URL is not
an address for your private hub. If the app can't add a custom OAuth connector,
stop and use a compatible workspace; a local trial will not connect your list.

1. On the owner page, choose **Connect a workspace → Copy MCP address**. If the
   card is missing, [enable OAuth on the hub](beads-hub.md#chatgpt-and-claude).
2. In your app's connector or plugin settings, add **Dibs** as a remote MCP
   server with that address and OAuth. Use automatic registration. The app must
   be able to reach the server. No CLI, GitHub directory or machine token is
   required.
3. Match the code on the owner page. Choose the space and tools. Start with
   **show** and **ready** for reading work. For a coding agent, add **claim**,
   **heartbeat**, **comment** and **close** as needed. Return to the app and
   choose **Allow**. Refresh the tools if the app caches them.
4. Open a new session and ask for the ready list. If the connector isn't
   available, check the app's workspace policy and which tools it enabled for
   that session. An unrelated job can proceed without Dibs.

### Parallel agents

Check `list_spaces` for the deployed commit (null outside a versioned release).
Compare `contract.tools` and `contract.choices` with the tools, parameters and
choices your app offers. If the hub lists something your app lacks, refresh the
app’s tools and check again in a new session. `contract.revision` tracks this
connection’s tool names and input schemas across calls.

If `work__heartbeat` is missing from the hub’s list, or an older hub returns no
contract, ask the owner to check **heartbeat** under **Saved access** for this
connection in **work**. Claim and heartbeat are separate grants.

If creating a task first, pass `session_id: "new"` to `work__create` when
offered. This starts the session in the same call. For other first writes, call
`work__start_session` once. In both cases keep the returned `session_id` for
`work__claim`, `work__heartbeat`, comments and closing. In another task space
use its prefix instead of `work__`. The hub checks the connection's permissions
each time. The ID distinguishes runs sharing that connection. Anyone using the
same grant who knows the ID can reuse it. It cannot authenticate a request on
its own.

A session lasts 24 hours. An issue claim has its own shorter lease. Before
claiming, check the renewal guidance in `work__claim`. When available, use
`work__heartbeat` about once a minute with the same ID. If renewal fails or the
agent pauses, check ownership before continuing. Use the CLI for unattended work
that needs automatic heartbeats. If the session expires mid-task, check the
claim before starting another session. Owners can release a stranded claim on
the owner page.

Old clients that omit the ID still act as the connection. For separate trust
boundaries, approve separate connections. Under **Saved access**, revoke the
connection to cut off all its sessions. Disconnect it in the app too.

## Chat app checklist

**First, check your chat app.** In settings, look under **Apps** or
**Connectors**. Can you add a custom connection by pasting a server address and
sign in through a browser? The options may be called **remote MCP** and
**OAuth**. The [owner guide](beads-hub.md#chatgpt-and-claude) covers ChatGPT and
Claude on plans that offer those controls.

If you only see a fixed list of apps, or your bot has no connector settings,
stop here. Treat that app as unverified. Ask whoever manages the bot “Can you
add a remote MCP connector with OAuth for me?” A bot that can chat or open links
may still lack this feature. Check each app separately.

**Next, get the address.** Ask the person who runs Dibs for this.

> Can you send me the Dibs connector link and approve shopping, to-dos and
> reminders in my personal space?

No hub yet? There’s no hosted sign-up. Someone needs to
[set up a hub](core-setup.md) and
[enable chat connections](beads-hub.md#chatgpt-and-claude). The local trial only
supports the command line.

## Make the connection

1. Open your app’s connector settings. If it can’t add a custom connector, stop
   here and use a compatible app. A normal chat link won’t connect a list.
2. Name it **Dibs**, paste the exact link the owner sent (it ends in `/mcp`) and
   choose OAuth with automatic registration. Leave the tab open.
3. Match the 12-character code with the owner. The owner opens **Requests** and
   selects tools for each space. Only approve a connection you started.
4. Return to the app and choose **Allow**. Ask “Which Dibs spaces can I use?” If
   one is missing, check approval with the owner and refresh the app’s tools.

Connect once in each app. To share a list across two assistants, give both
access to the same space. For shopping, ask for **add_items**, **list_items**,
**update_items** and **shopping_list**. Add **plan_meal** for meals.

## Check the shared list

Use your own space name in place of **errands**.

- In one chat, ask “In errands, put milk on the shopping list twice and add
  eggs.”
- In the other, ask “Read my errands shopping list.” Expect two milks and one
  entry for eggs.
- Say “I bought the eggs.” Check the list again in the first chat. The milk
  should still be there.

## Deadlines and reminders

Try “In errands, make returning the books due tomorrow at 5 pm Dublin time.
Remind me in one minute in Dibs.” Ask the assistant to read back both times.

A deadline lets you ask what’s due this week. A reminder appears in the shared
**Dibs inbox**. After the minute, ask “Check my errands reminder inbox” or
refresh the owner page. Look for a delivery time. A scheduled time alone only
confirms the request. Dibs sends no phone notification.

Allow about ten seconds for the hub to check, or longer if it was offline.
Anyone with list access to that space can read the reminder.

You can change or cancel the reminder without changing the deadline. Completing
the task clears its reminder.
