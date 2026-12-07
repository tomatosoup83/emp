Here is a summary of the architecture and plan we put together for your Navidrome web client:

* **Overall Architecture:** Instead of building a custom backend, your app will be a lightweight, static frontend hosted on your Raspberry Pi using **Caddy**. Caddy serves your files and reverse-proxies Navidrome's **OpenSubsonic API**, keeping everything on one port and preventing browser CORS issues. Requesting raw audio streams (`format=raw`) ensures the Pi serves files directly from disk without burning CPU on transcoding.
* **Tech Stack:** You are going with pure **HTML, CSS, and vanilla JavaScript** using native ES modules. Skipping frameworks like React eliminates build steps, keeps load times instant, and naturally fits a fast, retro Winamp/Foobar2000-style interface.
* **Code Organization:** You will separate the app into three independent modules—`api.js` (Navidrome data), `audio.js` (playback and Web Audio), and `ui.js` (DOM updates)—communicating via custom `EventTarget` events. Keeping the logic separate from the UI means you can easily build a **10-foot TV interface** later (with D-pad spatial navigation and a full-screen "Now Playing" view) that reuses the exact same core code.
* **Audio Engine & Quality:** Streaming through HTML5 `<audio>` wired into the **Web Audio API** keeps playback lossless (decoded to 32-bit float PCM, though resampled by the OS mixer rather than strictly bit-perfect) and runs entirely on the listener's device rather than the Pi.
* **Roadmap:**
* **MVP (Start here):** OpenSubsonic authentication, fast Artist → Album → Track browsing with sized cover art thumbnails (`size=300`), and basic play/pause/seek/volume controls.
* **Future Upgrades:** Dual-deck `<audio>` preloading for gapless playback, native Web Audio DSP nodes (EQ, reverb, limiter), linked pitch/speed control, and **WebAssembly** modules (like Signalsmith Stretch) inside an `AudioWorklet` for independent pitch and tempo shifting.

