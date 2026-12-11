import { NavidromeAPI } from './api.js';
import { AudioEngine } from './audio.js';
import { Scrobbler } from './scrobbler.js';
import { CopypartyUI } from './ui.js';

const api = new NavidromeAPI();
const audio = new AudioEngine(api);
const scrobbler = new Scrobbler(api, audio);
const ui = new CopypartyUI(api, audio, scrobbler);

ui.init();
