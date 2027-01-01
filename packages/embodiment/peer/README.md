# An example controller

A program outside the page that directs the figure: it greets, says a line with its own sound, sits down, and tries
again when something is in the way. It shows how to write one of your own, for example one with a language model behind it.
It is not part of the package.

```sh
node peer.mjs --port 18455 --origin http://127.0.0.1:18441
```

It prints an address and a token. The page needs both, and the person enters them there. A token works once, for five
minutes. The controller listens on this computer only, and only the page named by `--origin` gets in. It prints how each
action ended, and never the token it was given, nor text or sound.

| File | |
| --- | --- |
| `server.mjs` | The protocol: who gets in, numbering, limits, sending sound a little before it is due |
| `director.mjs` | What it does: each step waits for the outcome of the one before, and only uses what `ready` offers |
| `line.mjs` | Calculates the test line `line.wav` and `line.json`, which says which vowel is heard at which sample. Its timing is exact, so the mouth is measured with it |
| `line.spoken.wav`, `line.spoken.json` | The line the controller says, in a human voice, in the same format |
| `spoken/` | How the spoken line was made |
| `rude.mjs` | A controller that breaks each rule on request, for tests |
| `browser.mjs` | Checks all of it in a browser and measures when the mouth moves |

```sh
node --test peer.test.mjs
CHROME=/usr/bin/google-chrome node browser.mjs 18455
```

## The spoken line

"Hello! It's good to see you." was synthesised by [Piper](https://github.com/OHF-voice/piper1-gpl) 1.9.3 with its voice
`en_US-ljspeech-high`. That voice was trained from nothing on [LJ Speech](https://keithito.com/LJ-Speech-Dataset/): recordings
of public domain books for LibriVox, which are in the public domain themselves. Piper is under the GPL-3.0-or-later and the
voice's repository under the MIT licence; neither is part of this repository, and the line may be used and passed on like it.

```sh
docker build -t spoken-line spoken        # fetches the program and the voice, and refuses another voice
docker run --network none --name spoken-line spoken-line
docker cp spoken-line:/out/. .
```

The cues come from the lengths that the voice itself gives each sound. Every run speaks a little differently, so listen before
you replace the line.

## The protocol

The page opens the connection and sends `hello` with the token. The controller answers `welcome`, and the page `ready`.
Every message is one JSON text of at most 16 KiB with exactly `v` (1), `session`, `seq`, `kind` and `body`. Each side counts
its own messages from 1.

| To the page | `body` |
| --- | --- |
| `welcome`, `getState` | `{}` |
| `command` | `id`, `action` and the fields of that action |
| `cancel` | `id` |
| `audio` | `id` of the line, `offset`, `pcm`, `final`, `cues` |

| From the page | `body` |
| --- | --- |
| `hello` | `token` |
| `ready` | `capabilities`, `state` and `shares`. Comes again when something changes |
| `result` | `id`, `tick`, `status`, and `reason` unless it went well |
| `state` | What is going on and where she can go |
| `input` | `text`, only if the person shares it |
| `contact` | `phase` (`begin` or `end`), `source`, `region`, `tick`, `intensity`, and `durationMs` at the end. Only if the person shares it; when `shares` no longer names it, every contact is over |
| `problem` | `refSeq`, and `reason`: `invalid`, or `denied` when the person does not allow it |

**Sound.** Send `say` with `mode: "sound"` and wait for `accepted`. Then send the line in pieces of 100 ms: `pcm` is base64
of mono samples, 16 bits, little endian, 24,000 a second. `offset` is the number of samples before the piece, `final` is
true for the last one. Each cue, `{ "at": 4410, "vowel": "ee", "weight": 0.6 }`, lies in its own piece. Keep 0.3 to 0.5
seconds ahead. More than one second ahead, a hole, or 250 ms without sound end the line with `streamError`.

**Limits.** 30 messages and 20 pieces of sound a second, and 4096 ids a session. Who exceeds a rate or breaks a rule is hung up
on. A browser cannot send the codes 1002, 1008 and 1009, so the page closes with 4002, 4008 and 4009.
