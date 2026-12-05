# WhatsApp Voice Note Sender (Baileys)

Send OGG/Opus files as native WhatsApp voice notes, plus plain text, from the command line.

Uses [Baileys](https://github.com/WhiskeySockets/Baileys), which talks the WhatsApp Web protocol directly as a linked device. This is the same approach OpenClaw and Hermes Agent use. There is no browser, no display and no injected page scripts.

## Setup

Requires Node 20+ and ffmpeg (used for the voice-note waveform, durations and splitting large files).

```bash
npm install
```

## Link your WhatsApp (once)

Either scan a QR code shown in the terminal:

```bash
node send-whatsapp.mjs --login
```

or use a pairing code. This works over SSH or anywhere you can't scan:

```bash
node send-whatsapp.mjs --pair 919876543210
```

Then on your phone, go to WhatsApp → Linked devices → Link a device → *Link with phone number instead* and enter the code.

The session is stored in `~/.whatsapp-baileys-auth` (set `WA_AUTH_DIR` to change it). Anyone with that folder can use your WhatsApp, so keep it private.

## Send

```bash
node send-whatsapp.mjs 919876543210 audio.ogg
node send-whatsapp.mjs 919876543210 part1.ogg part2.ogg
node send-whatsapp.mjs audio.ogg --title "Surah Al-Kahf"   # default number
node send-whatsapp.mjs --text "Build finished ✅"           # text only
```

- Leave out the phone number to use the default (`WA_DEFAULT_PHONE`).
- To send to a group, use its ID (ending in `@g.us`) in place of the phone number. You must be a member of the group.
- 10-digit numbers get `91` added to the front.
- Each voice note comes after a label message: the `--title` you give, or a cleaned-up version of the filename.
- Files over WhatsApp's 16 MB limit are split into parts of about 14 MB, sized from the file's bitrate.
- Each message waits for WhatsApp's server to acknowledge it before the script exits. If any message gets no acknowledgement within 30 seconds, the script exits with code 3 (it may still arrive).

## Groups

List the groups you're in, with their IDs:

```bash
node send-whatsapp.mjs --groups
# 120363012345678901@g.us  Family  (12 members)
```

Then send to one:

```bash
node send-whatsapp.mjs 120363012345678901@g.us --text "Hello everyone"
node send-whatsapp.mjs 120363012345678901@g.us audio.ogg
```

Set `WA_LOG_LEVEL=debug` to troubleshoot. Run `--logout` to unlink the device.
