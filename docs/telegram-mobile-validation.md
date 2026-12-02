# Native Telegram mobile workspace — local candidate and acceptance

This fork uses the existing desktop session store, durable outbox and browser bridge. Telegram is a second interface, not a second chat engine. Native private topics are opt-in. The desktop app and its browser connection must remain available.

## Headless

For the Node daemon use the [Headless setup and offline migration](headless.md#offline-migration-from-the-desktop-fork-r3), not the Electron/Guix launcher below. The same Telegram backend and phone acceptance scenarios apply. Keep only one live bot poller.

## Install the local Guix candidate without replacing the installed package

Use the fork checkout containing the Telegram recovery changes. Run:

```sh
npm run typecheck
npm run build
node scripts/package-local-telegram-guix.mjs /gnu/store/<installed-chat-on-steroids-package> telegram-ready
```

Pass the root of the installed Guix package, not its executable. The packager expects a compatible same-version runtime and this fork's Guix wrapper layout. It refuses to overwrite an existing candidate directory. It copies the Electron runtime and resources, replaces the compiled main/preload/renderer files and the matching bundled browser extension, checks unchanged ASAR files and unpacked native entries byte-for-byte, verifies the extension stamp, and removes the updater/profile redirection from the local launcher. It does not update Guix or the installed package.

Launcher: `out/telegram-ready/bin/chat-on-steroids` in the fork. The copied runtime still depends on the Guix store paths for its libraries and environment. This is a local candidate, not an independently portable distribution.

Before launching, finish or safely stop active work, exit the currently running CoS completely and make sure no other CoS polls the linked bot. Do not start the candidate in parallel with the installed application or against the same profile. The candidate normally uses the existing CoS user data: do not copy, expose or overwrite that data, the token or the browser profile. With the old app closed, start the candidate:

```sh
./out/telegram-ready/bin/chat-on-steroids
```

For rollback, exit the candidate completely before using the existing Guix launcher. This does not roll back changes made to shared application data or Telegram history while running the candidate. Keep a safe local backup of user data before migrating if needed; never share it.

A runtime-only smoke test (no GUI or bot polling) is available through the copied launcher:

```sh
ELECTRON_RUN_AS_NODE=1 ./out/telegram-ready/bin/chat-on-steroids -p 'process.versions.electron'
```

## Enable and use

1. Keep the existing linked bot and token. If no bot is linked yet, use CoS settings and the displayed pairing code in that bot's private chat. The token stays in secure storage. Do not paste it into a chat or test log.
2. In General, tap **Topics** or send `/topics`. CoS requests private topic mode, sidebar and ordinary callback delivery; older API deployments may require enabling topic mode in BotFather. The phone client's layout is not controlled by CoS. Use **Chats** if the sidebar is unavailable.
3. Enable **Let replies send messages to chats** to admit tasks, and **Include chat names and answers** only if you want to disclose these details to Telegram. Select **New chat**, choose a project or **Without project**, open the topic, choose Model and its supported reasoning level, choose Automation (Off/Goal/Loop), then send the first task. The draft's reserved ID becomes the real outbox opening; topic creation alone does not open a ChatGPT chat.
   In Telegram clients that show **All** rather than General, simply send your first task from All: CoS adopts the newly created private topic and opens a new chat without a project, using Automatic model selection. Alternatively send `/new` to choose a project inside that new topic before sending a task. A command alone reserves a draft, not an empty ChatGPT conversation. If Telegram supplies a thread-less opener immediately after its own topic-creation service event, CoS correlates only the exact adjacent recent message from the linked user. Without such evidence a genuinely thread-less ordinary task gets a separate CoS-created topic; it never goes to the last active chat. Explicit replies retain their existing reply routing. These shortcuts require Topics and Telegram message admission to be enabled.
4. Send ordinary text or one photo/document/voice message with an optional caption in that exact topic. Voice is an OGG audio attachment, not guaranteed transcription. Refresh the pinned panel for live status, queue, model and activity. Plan reads recorded steps; Last answer reads the most recent recorded final; Files exports retained answer text and recorded native/tool images. History browses retained user/final messages in the pinned panel, with older pages and an explicit export of up to 100 recent messages. Activity shows compact tool names, outcomes and durations. Last answer and History edit only the stored control panel. General also uses its own stored panel. History navigation keeps a sequence boundary even when new answers arrive. Workers lists the prime's own workers; Stop targets an exact observed turn and Send message gives a one-use /worker command (replace the ellipsis with the task; expires after ten minutes or restart) to use the real broker. Automation changes the existing mode. Pause/Resume control Goal/Loop, not the current generation. Stop targets the exact observed turn. Approval is deny-only.
   The bot replies silently in the same topic with `✓ Accepted.` after durable task admission, or `✓ Queued.` when it must wait for another turn. Neither confirms that ChatGPT has started generating; use Refresh for the current browser/outbox state. An acknowledgement can be lost during a network failure. Do not resend solely because it is missing.
5. For existing chats, open **Chats**, choose the chat and then **Open topic**. This verifies the existing topic and repairs its panel. A definite missing-thread response permits a replacement topic with the same local session/model/admission state. CoS never deletes Telegram topics automatically.
6. If a button expired, use the refreshed controls. If the panel was removed, select the chat again from General. Use **Discard unused draft** only for a never-submitted draft you no longer need; its confirmed topic or remote orphan remains untouched and cannot admit tasks. If an opening or send is uncertain, check CoS and Refresh before taking further action. Do not resend just because a request timed out. Use Last answer for a retained final. If a delivery is uncertain, the topic title shows a warning and Delivery recovery (or /recovery) lists the exact unresolved fragments. Open the retained record, optionally export it, and mark the issue reviewed after checking Telegram. This never repeats an answer in the transcript automatically.
7. `/topics off` disables the native interface without deleting its topic history. Changing Include chat names and answers also disables the native interface; explicitly run /topics with the new privacy setting. Ordinary notification mode remains available.

## Android/iOS acceptance checklist (isolated test bot recommended)

The automated integration uses a mock Bot API transport and real local durable storage, outbox, attachment staging, browser bridge and recorded-answer retrieval. It does not demonstrate live Telegram client behavior. No production bot token, polling or user data is needed for automated tests. A read-only migration check may use a private in-memory copy of the actual topic ledger; never run two pollers against the paired bot. For exhaustive or destructive acceptance use a dedicated disposable bot, isolated CoS profile and browser profile, not the working bot or active chats. For a normal smoke test with the existing bot, keep the existing pairing, run only one CoS instance and use a harmless new chat. Use harmless tasks and small test files; stop if an action targets an unexpected chat. Record results separately for Android and iOS.

| Step | Expected result |
| --- | --- |
| Pair a new test bot from General | The displayed code links only the intended private account; other accounts cannot act. |
| Enable Topics | Native private topics become available; sidebar if supported. General has Chats and New chat even when there are no active chats. |
| Open a project draft and a no-project draft | Separate topics and pinned controls; no real chat until first submission. |
| Send ordinary text from All; then send /new from All | First task opens a new no-project chat in its own topic; /new offers project selection there and waits for the first task. Neither sends to an existing session or creates a second topic when the incoming topic is identified. |
| Select model and reasoning, send a harmless text task | The same topic receives a short English admission acknowledgement; exact catalog selection is used by the browser; Refresh and the outbox show correct opening state. |
| Send a document/photo/voice message with caption | One attachment and its caption reach the intended chat; no cross-topic delivery; oversized files/albums refused. |
| Ask for a short response, then a long response | No streaming draft; final arrives in full, split into messages, without automatic duplicates. Test an answer over 15,600 characters and Markdown formatting. |
| Generate a plan, view status and use Goal/Loop, Pause, Resume, Stop | Actual recorded steps and progress; Pause/Resume only automation; Stop affects only its guarded turn; approvals never offer Allow. |
| Work in two topics simultaneously | Each task, model and final stays in its own session. Keep both browser tabs in the background without selecting them. Both recorded finals arrive in the corresponding Telegram topics; verify the browser actually recorded both finals. |
| Browse older history, receive a new answer, then tap Telegram's down-chevron on the phone | Previous ordinary messages remain unchanged; navigation and control refreshes only edit the recorded panel. |
| Restart only the test instance | Bindings and selection survive; old mutation buttons do not repeat actions; Refresh restores controls. |
| Remove a pinned panel, then remove an idle topic | Chats/open repairs the panel or recreates the definitely missing topic; old topic cannot admit tasks. |
| Disconnect/reconnect test network around a send | No automatic duplicate on ambiguous send; the untouched suffix remains pending, and Delivery recovery retains the exact issue across restart. Refresh reflects outbox state; retained answer available explicitly. |
| Toggle details/steering and disable topics | No new private detail delivery when details off, no new admission when steering off, legacy notifications still work. |

Do not deliberately flood Telegram to obtain 429 or create a competing poller. Automated tests cover definite 429, network/5xx ambiguity and bounded queues without disturbing a live bot.

## API limits and known boundaries

- [Bot API](https://core.telegram.org/bots/api): private topic settings, create/edit topic, message links, pin/edit message, standard callbacks are documented. CoS does not require an undocumented list-topics endpoint. Exact server error wording and client rendering still need live acceptance.
- CoS sends only recorded final answers, without streaming drafts. An ambiguous send is not replayed; the untouched suffix remains eligible for delivery. Recover any missing fragment from Delivery recovery, History or Last answer. Recovery lists unresolved exact message references, not private copies of their text. If the underlying recording has been withdrawn or its overflow asset is missing or incomplete, CoS retains a recovery issue rather than sending the preview as a complete answer. History marks the retained preview incomplete; Recovery and Last answer do not present it as a complete recovered message. If the full asset becomes available later, open Recovery explicitly; no automatic replay. Older builds may not understand the new unavailable issue in the durable ledger; do not roll back by clearing the journal.
- Ordinary messages are bounded by Telegram's 4096-character limit; topic titles by 128 characters and callback data by 64 bytes. CoS splits retained final text at 3900 UTF-16 units. Supported Markdown uses Telegram entities; unsupported syntax stays readable as text.
- The [Telegram FAQ](https://core.telegram.org/bots/faq) documents cloud download up to 20 MB, upload up to 50 MB and recommends not exceeding about one message per second in a single chat. CoS uses a bounded paced write queue and honours definite 429 retry delays. It does not guarantee delivery while disconnected. Native ordinary tasks can be admitted from a retained update if their current opt-in binding and durable receipt allow it; commands and legacy replies older than two minutes are ignored.
- No arbitrary local-file browser, album/video-specific workflow, guaranteed voice transcription, remote approval Allow, automatic history replay or complete secret/image DLP. History has older pages; explicit text export is bounded to 100 recent messages; image export to 8 MB. A worker message is admitted by the actual broker, not a direct chat send. Worker spawning/removal from Telegram is not implemented. Turning details off cannot retract already delivered data.
