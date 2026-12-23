# @estebanforge/pi-tool-loop-guard

Advisory loop breaker for Pi. When the model repeats the exact same tool call with identical arguments, the extension appends a reminder to the tool result at 3, 5, and 8 consecutive repeats.

The model still sees the real tool output. The reminder is advisory: it never blocks or delays the call. The first reminder is short. Later reminders name the tool, the run length, and the canonical arguments.

## Behavior

- Chain key: tool name plus deep key-sorted JSON arguments. Property order does not matter; array order does.
- Tracked after execution, so failing or denied repeats still count.
- `todo` calls are transparent: they neither count nor reset the chain.
- A successful `ask_user_question` call ends the chain.
- A new user message ends the chain.
- Nested calls (`parentToolCallId`) are ignored.

The reminder is appended as a new text block on the tool result, so only the request tail changes and the provider prefix cache stays warm.

## Install

```sh
pi install npm:@estebanforge/pi-tool-loop-guard
```

No configuration, commands, or tools.

## Develop

```bash
# from the monorepo root
npm install
npm run check
```
