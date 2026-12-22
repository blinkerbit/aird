# Web app releases and their fingerprints

Each production web build gets one fingerprint: a SHA-256 over every file's hash
(`aird/static/app/manifest.json`, written by `scripts/build-web.mjs`). Anyone can check
that a server is sending exactly that build:

```bash
node scripts/verify-build.mjs https://example.net <fingerprint>
```

Source maps are kept behind sign-in on example.net, so the check skips them and counts them.
Browsers never run source maps.

| When (UTC) | Build | Fingerprint | Notes |
| --- | --- | --- | --- |
| 2026-12-21 04:24 | `b7e8e66888cf` | `8dd907e757fa4d6fe2728bd45bfec08f521ece4c83e8f5ad9d59dbf52b89c421` | End-to-end encryption release (flag off at publish). 920 files; the 464 public ones match, 456 source maps skipped. Backups: `~/backups/2026-12-21-0422-e2ee`. |
| 2026-12-21 15:51 | `05ce15222183` | `a30bab0818e6f1176bd0f1a98bf27398533ba55c57f83e2e0ceb12fef8928044` | Calls: when the other person's connection drops, wait 20 s for them to come back instead of 3 s (`chat-calls.js` `remoteDropWait`); a hang-up still ends at once. 920 files; the 464 public ones match, 456 source maps skipped. Backup of the old engine: scratchpad `chat-calls.before-dropwait.js`. |
| 2026-12-21 17:34 | `38f1bb2b2c71` | `7cd343055529c06aed6c08ed9b29781a3149b53802d7e0e09528168c20134231` | Admin recovery for managed accounts (`docs/e2ee-admin-recovery.md`), with the deploy setting `AIRD_E2EE_ADMIN_RECOVERY` **off**. Neutral wording for managed accounts; a guard on the keys screen's redirect in the tiled workspace. 926 files; every public one matches, 459 source maps skipped. Aird restarted 17:33:01. Backups: `~/backups/2026-12-21-1732-e2ee`. |
| 2026-12-22 07:44 | `03171194094a` | `1e226a599609c0b9b132015ae0b6fb5c4dd4fc639f7f48924f8576f53eb2cf7f` | Lists: "Copy reference" in a line's menu (`$$<list>/<line>`); in chat, `$$` plus 2 or more characters also finds lines. Picking a line no longer sends its words with the name request, so an end-to-end line's words stay on the device. 926 files; every public one matches, 459 source maps skipped. Web only, no restart. |
