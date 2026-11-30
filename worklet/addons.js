// Static native addon registration for BareKit worklets (macOS/iOS JSC/QuickJS do not support dynamic `import()`).
import ubitAddon from 'peartube-ubit-bare'
import soulseekAddon from 'peartube-soulseek-bare'
import torrentAddon from 'peartube-torrent-bare'
import { registerUbitAddon } from '../src/ubit-addon.js'
import { registerSoulseekAddon } from '../src/providers/soulseek.js'
import { registerTorrentAddon } from '../src/external/embedded-torrent.js'

registerUbitAddon(ubitAddon)
registerSoulseekAddon(soulseekAddon)
registerTorrentAddon(torrentAddon)
