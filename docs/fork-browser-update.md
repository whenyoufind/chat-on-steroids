# Local fork: coordinated browser update

The installed profile and the running desktop executable are different authorities.
A Guix profile can advance without changing an already running process. Compare
both the browser-reported build and the `build-stamp.txt` in the exact running
application's `resources/extension` directory. Equal version numbers alone are
not evidence of an equal build. A different stamp is not necessarily a protocol
incompatibility; the bridge reports the mismatch separately.

## Prepare without interrupting work

From the repository, run:

```sh
node scripts/prepare-fork-firefox.mjs /absolute/path/to/app/resources/extension
```

This verifies the canonical bundled extension against its stamp, creates a new
`release/firefox-builds/<stamp>/` directory, and verifies all staged bytes. An
existing directory is reused only when every file matches; it is never repaired
or overwritten in place. The Firefox manifest preserves the add-on ID but
omits the upstream update URL for this manually staged fork. The script does not
install, reload, sign, publish, or restart anything.

Keep the old app and add-on directories until the replacement is verified. For
Linux/Guix, identify the actual main process and use `readlink -f /proc/<pid>/exe`
to locate its executable; do not assume the profile symlink denotes that process.

## Apply only in an idle maintenance window

Finish active generations, sends, commands, workers, tool calls and pending
receipts. Close the app normally, select the intended matching app build, and
load its staged Firefox manifest using the browser's supported add-on loading
mechanism. A temporary unsigned add-on may need loading again after restarting
Firefox; this is not a permanent signed distribution. Verify both build stamps
and bridge connection before sending a test message or starting new workers.
If the update fails, restore the previous matching pair at another idle boundary.
Do not overwrite a directory currently loaded by the browser. Do not copy or
reset the browser profile or session database to perform an update.

Chromium's managed reload now waits for positive idle replies from all relevant
non-discarded tabs; an unanswered tab is not idle. The app checks live sends,
tool calls and pending commands again before preparing the update. Firefox
remains browser-managed/manual; Chromium folder-update requests are not accepted
for Gecko. This does not constitute a transactional hot swap of two processes.

## Reproduce isolated worker stress

Use `scripts/verify-gecko-chat-opening.mjs` with `COS_GECKO_WORKER_BATCH=8`
and `COS_GECKO_LOSE_ACK=1` to exercise waves of worker placements and retry an
accepted receipt whose first HTTP response is intentionally lost. The fixture
uses an isolated Gecko profile and synthetic provider/bridge, not the user's
account. See the script for arguments and environment settings. Native desktop
focus behavior and authenticated ChatGPT delivery need separate verification.
