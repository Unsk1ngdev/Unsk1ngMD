# WM Audio Sticker Support Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Let `.wm` change the pack/author metadata of a quoted audio sticker while preserving its attached audio.

**Architecture:** Keep `.wm`'s existing processing and `sendMessage({ sticker })` behavior for ordinary stickers, images, and videos. Sound sticker replies can arrive with only the visual `stickerMessage`, so capture a short lived audio media reference from the original incoming/outgoing audio sticker, keyed by the sticker's `fileSha256`. For `.wm`, use inline audio first, then the fingerprint cache, then the existing stanza message cache. Apply the same `writeExif` metadata and call the existing `sendAudioSticker` helper with the sticker and audio buffers.

**Tech Stack:** CommonJS, Baileys 6.7.24, existing `lib/serialize.js`, `lib/audioSticker.js`, Node assert tests.

**Spec:** User request in conversation: `.wm` should preserve sound when changing the sticker's watermark and retain the existing `.wm` behavior.

## Global Constraints

- Do not change the current `.wm` flow for regular stickers, images, or videos.
- Reuse the existing sound-sticker download and send helpers; do not implement a second audio transport.
- Apply exactly the current `.wm` packname/author parsing to the sticker image before sending.
- Keep `ptt=false` and animated status from the original sticker's metadata.

## Review Focus

- Quoted `audioStickerMessage` wrapper: find the nested sticker and audio; verify audio reaches the existing sound-sticker sender.
- Regular quoted sticker: continue to call `sendMessage({ sticker })` with current EXIF metadata.
- Pack/author parsing: preserve default username, phrase, and `pack | author` behavior in the audio path.
- Animated sound sticker: carry its `isAnimated` flag into the new audio-sticker send.
- Visual-only quoted sticker: recover its audio reference by `fileSha256` or stanza ID; never persist audio bytes.
- Expired reference: do not retry stale media keys; use old `.wm` output and show the 20-minute notice.

### Task 1: Add the sound-sticker branch to `.wm`

**Files:**
- Modify: `commands/media/wm.js`
- Test: `test/wm.test.js`

**Interfaces:**
- Consume `downloadMediaMessage` from `lib/serialize.js` to download `{ audioMessage }`.
- Consume `sendAudioSticker` from `lib/audioSticker.js` with `{ stickerBuffer, audioBuffer, isAnimated }`.

- [x] Add a failing test with a quoted `audioStickerMessage`; assert the original audio is downloaded, the watermarked sticker contains the requested pack/author, and `sendAudioSticker` receives the audio and animation flag.
- [x] Run `rtk proxy node test/wm.test.js` and confirm the new case fails before implementation.
- [x] Add a narrow audio-sticker branch after `writeExif`; leave all other processing branches and ordinary send intact.
- [x] Run `rtk proxy node test/wm.test.js` and confirm all watermark cases pass.
- [x] Run `rtk proxy node test/stcaudio.test.js` and `rtk proxy npm test` to check the existing sound flow and full regression suite.

### Task 2: Capture sound references before quote normalization

**Files:**
- Add: `lib/audioStickerRefs.js`
- Modify: `index.js`, `lib/audioSticker.js`, `commands/media/wm.js`, `package.json`
- Test: `test/audioStickerRefs.test.js`, `test/wm.test.js`, `test/stcaudio.test.js`

- [x] Confirm the incoming proto decode preserves field 134 and nested field 26 with `proto.Message.decode`.
- [x] Add a focused store test for reference serialization, 20-minute expiry, and the 50-entry cap.
- [x] Capture only audio media references in `messages.upsert` before message normalization; capture bot-created stickers after sending.
- [x] Resolve audio in `.wm` from inline content, sticker fingerprint, then stanza ID/recent message cache.
- [x] Preserve the regular `.wm` send path and use its existing sticker-with-audio sender only when an audio reference is available.
- [x] Verify with focused WM/audio tests and the full `npm test` suite.
