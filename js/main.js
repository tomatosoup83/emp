import { NavidromeAPI } from './api.js';
import { AudioEngine } from './audio.js';
import { CopypartyUI } from './ui.js';

const api = new NavidromeAPI();
const audio = new AudioEngine(api);
const ui = new CopypartyUI(api, audio);

ui.init();
