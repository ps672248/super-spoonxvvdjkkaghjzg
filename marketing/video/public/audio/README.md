Drop these files here (see `marketing/video/README.md` "Audio" section for sourcing + length guidance):

- `quiz.mp3` — QuizCard background bed (plays once, no loop)
- `bgm.mp3` — NewsRecap background bed (loops)
- `tick.mp3` — countdown sound, ~3s
- `reveal.mp3` — answer-reveal chime, ≤1s
- `outro.mp3` — plays once at the start of the CTA outro, shared by both QuizCard and NewsRecap

All optional — `render.ts` only wires in whichever files actually exist.

Mood beds (also optional — each falls back to `bgm.mp3` when missing):

- `bgm_motivation.mp3` — NewsRecap `bgmMood: 'motivation'`. "Dreaming Big" by Ahjay Stelino (Mixkit, track 31).
- `bgm_corporate.mp3` — NewsRecap `bgmMood: 'corporate'`. "Close Up" by Michael Ramir C. (Mixkit, track 1167).
- `bgm_insta_trending.mp3` — 6s single-frame Instagram reel bed. "Sleepy Cat" by Alejandro Magaña (A. M.) (Mixkit, track 135, lo-fi chillout).

All three: Mixkit Stock Music Free License (https://mixkit.co/license/#musicFree), downloaded 2026-12-25 from assets.mixkit.co.
