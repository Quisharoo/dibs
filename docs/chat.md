# Connect a chat app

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
confirms the request.

Allow about ten seconds for the hub to check, or longer if it was offline.
Anyone with list access to that space can read the reminder. If the hub’s first
decision channel is Telegram or Matrix, Dibs also sends one alert to that chat,
which may be shared. The alert leaves out the space and task names. Phone
notifications depend on your chat settings. If the send fails, Dibs keeps the
inbox reminder and won’t retry the alert.

You can change or cancel the reminder without changing the deadline. Completing
the task clears its reminder.
