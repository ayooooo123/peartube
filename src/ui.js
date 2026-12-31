import { readFileSync } from 'node:fs'
import { rankKit } from './search-rank.js'

const ASSET_VER = (() => {
  try {
    const lock = readFileSync(new URL('../web/assets/peartube_web.inputs.sha256', import.meta.url), 'utf8').trim()
    const wrk = readFileSync(new URL('../web/assets/player-worker.js', import.meta.url))
    let h = 0x811c9dc5
    for (let i = 0; i < wrk.length; i++) h = Math.imul(h ^ wrk[i], 0x01000193) >>> 0
    for (const rel of [
    '../web/assets/peartube_web.wasm',
    '../web/assets/peartube_web_lite.wasm',
    '../web/assets/peartube_web_h264.wasm',
    '../web/assets/peartube_web_h265.wasm',
    '../web/assets/peartube_web_vp9.wasm',
    '../web/assets/peartube_web_av1.wasm'
  ]) {
      try {
        const b = readFileSync(new URL(rel, import.meta.url))
        h = Math.imul(h ^ (b.length >>> 0), 0x01000193) >>> 0
        const step = Math.max(1, (b.length / 1024) | 0)
        for (let i = 0; i < b.length; i += step) h = Math.imul(h ^ b[i], 0x01000193) >>> 0
      } catch (err) {
        void err
      }
    }
    return lock ? '?v=' + lock.slice(0, 12) + h.toString(16).padStart(8, '0') : ''
  } catch (err) {
    void err
  }
  return ''
})()

// Single-page dashboard for relays & local client daemons; textContent guards every peer string.
export const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>PearTube</title>
<script>try{document.documentElement.dataset.theme=localStorage.getItem('peartube-theme')||'system'}catch(e){document.documentElement.dataset.theme='system'}</script>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%239b7bff'/%3E%3Cpath d='M12 9l12 7-12 7z' fill='white'/%3E%3C/svg%3E">
<style>
  /* design/tokens.json (LUMEN Cinema v2), kept inline because the relay ships without a build step
     and checked in CI by npm run tokens:check. */
  :root { color-scheme: dark; --bg:#06070a; --surface:#11141c; --raised:#1c2030; --line:#222634; --text:#f4f5f7; --dim:#959cb0;
    --pearl:#eae6dd; --pearl-ink:#0b0c10;
    --brand:#9b7bff; --brand-hover:#b096ff; --brand-soft:rgba(155,123,255,.16); --ring:#c2adff; --on-brand:#0b0c10;
    --ok:#45d08a; --warn:#e8b45c; --bad:#ff7d7d; --focus:var(--ring);
    --divider:rgba(244,245,247,.10); --field-edge:#666c80; --art-edge:rgba(140,145,160,.18); --float-edge:rgba(255,255,255,.12); --over-video-edge:rgba(255,255,255,.20);
    --on-media:#f7f8fb; --on-media-dim:rgba(247,248,251,.74); --on-media-line:rgba(255,255,255,.3); --on-media-accent:#c2adff;
    --wash: color-mix(in srgb, var(--text) 5%, transparent);
    --wash-hover: color-mix(in srgb, var(--text) 10%, transparent);
    --s1:4px; --s2:8px; --s3:12px; --s4:16px; --s5:24px; --s6:32px; --s7:48px;
    --r-control:10px; --r-card:14px; --r-panel:18px; --r-pill:999px;
    --t-fast:120ms; --t-base:160ms; --ease:cubic-bezier(.2,.8,.2,1); }
  html[data-theme='light'] { color-scheme: light; --bg:#f1f3f6; --surface:#fff; --raised:#e7ebf1; --line:#e3e7ee; --text:#0d1016; --dim:#5b6475;
    --brand:#7c3aed; --brand-hover:#6d28d9; --brand-soft:rgba(124,58,237,.12); --ring:#7c3aed; --on-brand:#fff;
    --ok:#107846; --warn:#8a5200; --bad:#b3261e;
    --divider:rgba(13,16,22,.12); --field-edge:#7d8597; --art-edge:rgba(13,16,22,.10); --float-edge:rgba(13,16,22,.12); --over-video-edge:rgba(255,255,255,.20);
    --elevation-card:0 1px 2px rgba(13,16,22,.06), 0 2px 8px rgba(13,16,22,.04); }
  @media (prefers-color-scheme: light) { html[data-theme='system'], html:not([data-theme]) { color-scheme: light; --bg:#f1f3f6; --surface:#fff; --raised:#e7ebf1; --line:#e3e7ee; --text:#0d1016; --dim:#5b6475;
    --brand:#7c3aed; --brand-hover:#6d28d9; --brand-soft:rgba(124,58,237,.12); --ring:#7c3aed; --on-brand:#fff;
    --ok:#107846; --warn:#8a5200; --bad:#b3261e;
    --divider:rgba(13,16,22,.12); --field-edge:#7d8597; --art-edge:rgba(13,16,22,.10); --float-edge:rgba(13,16,22,.12); --over-video-edge:rgba(255,255,255,.20);
    --elevation-card:0 1px 2px rgba(13,16,22,.06), 0 2px 8px rgba(13,16,22,.04); } }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body { margin: 0; font: 15px/1.5 Inter, -apple-system, system-ui, 'Segoe UI', sans-serif; letter-spacing: -0.005em; -webkit-font-smoothing: antialiased; background: var(--bg); color: var(--text); }
  .stat .v, .p2p-v, .facts, .clock { font-variant-numeric: tabular-nums; }
  a { color: var(--brand); }
  /* ==== Places: the top bar with the rooms and the search field; on a narrow screen the rooms are the row at the
     bottom. One nav element per group serves both layouts. No blur and no shadow on the page's own chrome.
     Each width range gives up one more thing (design/unified-library.md, section 2): 1399 px folds the relay's
     pages into More, 1099 px drops the words of PearTube and Add and tightens spacing so the search field stays
     visible and usable down to 701 px, and 700 px moves the rooms to the bottom. ==== */
  :root { --nav-h: 0px; }
  .top { position: sticky; top: 0; z-index: 20; background: var(--bg); }
  @media (min-width: 701px) { .top { background: color-mix(in srgb, var(--bg) 86%, transparent); backdrop-filter: blur(18px); } }
  .bar { max-width: 1440px; margin: 0 auto; padding: 0 28px; min-height: 60px; display: flex; align-items: center; gap: 14px; }
  .brand { flex: none; display: flex; align-items: center; gap: 10px; font-weight: 800; font-size: 16.5px; letter-spacing: -0.025em; color: var(--text); text-decoration: none; }
  .brand svg { width: 28px; height: 28px; border-radius: 8px; background: linear-gradient(135deg, var(--brand-hover), var(--brand)); border: 1px solid transparent; box-shadow: 0 2px 10px rgba(155,123,255,.28); transition: transform var(--t-fast) var(--ease), filter var(--t-fast) var(--ease); }
  .brand:hover svg { filter: brightness(1.08); }
  .brand svg rect { fill: transparent; }
  .brand svg path { fill: #fff; }
  .place-name { position: absolute; width: 1px; height: 1px; margin: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; font-size: 20px; font-weight: 700; letter-spacing: -0.015em; }
  .tabs { display: flex; align-items: center; }
  .tabs a { position: relative; color: var(--dim); text-decoration: none; font-weight: 600; white-space: nowrap; transition: color var(--t-fast) var(--ease), background var(--t-fast) var(--ease); }
  .tabs a:hover, .tabs a[aria-current='page'] { color: var(--text); }
  .rooms { gap: 2px; margin-left: 12px; }
  .rooms a { font-size: 14.5px; line-height: 20px; height: 38px; padding: 0 12px; display: inline-flex; align-items: center; border-radius: 8px; }
  .rooms a:hover { color: var(--text); background: var(--wash); }
  .rooms a:active { opacity: .75; }
  .rooms a[aria-current='page'] { color: var(--text); background: transparent; }
  .rooms a[aria-current='page']::after { content: ''; position: absolute; left: 12px; right: 12px; bottom: 2px; height: 2px; border-radius: 2px; background: var(--text); }
  .rooms .ti, .rooms .narrow-only { display: none; }
  .ti { fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }
  .find-box { position: relative; flex: 1 1 260px; min-width: 160px; max-width: 380px; margin-left: auto; }
  .find-box svg { position: absolute; left: 13px; top: 50%; width: 15px; height: 15px; margin-top: -7.5px; color: var(--dim); pointer-events: none; fill: none; stroke: currentColor; stroke-width: 1.75; stroke-linecap: round; }
  .find-box input[type=search] { min-height: 36px; padding-left: 36px; border-radius: var(--r-pill); background: var(--wash); font-size: 14px; }
  .find-box input[type=search]:hover { background: var(--wash-hover); }
  .find-box input[type=search]:focus-visible { background: var(--surface); }
  .net-pill { display: inline-flex; align-items: center; gap: 7px; height: 36px; padding: 0 11px; border-radius: var(--r-pill); border: 1px solid transparent; background: var(--wash); color: var(--dim); text-decoration: none; font-size: 12.5px; font-weight: 600; white-space: nowrap; font-variant-numeric: tabular-nums; transition: color var(--t-fast) var(--ease), background var(--t-fast) var(--ease); }
  .net-pill:hover { color: var(--text); background: var(--wash-hover); }
  .net-pill[aria-current='page'] { color: var(--text); background: var(--wash-hover); }
  .net-pill .state-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--ok); flex: none; }
  .net-pill[data-peers='0'] .state-dot { background: var(--dim); opacity: .6; }
  .net-pill-spark { width: 42px; height: 15px; flex: none; overflow: visible; }
  .net-pill-spark path { fill: none; stroke: var(--brand); stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }
  .net-pill-rate { color: var(--dim); text-align: right; }
  .net-pill-rate:empty { display: none; }
  @media (max-width: 1279px) { .net-pill-rate { display: none; } }
  @media (max-width: 1099px) { .net-pill-spark { display: none; } }
  @media (max-width: 700px) { .net-pill { height: 40px; padding: 0 10px; gap: 6px; font-size: 12.5px; } }
  .pills { display: flex; gap: 6px; align-items: center; }
  .bar-right { flex: none; display: flex; align-items: center; gap: 6px; }
  .btn.icon-btn { position: relative; width: 36px; padding: 0; justify-content: center; }
  .bar .icon-btn, .bar .add-link, .bar .more-btn { min-height: 36px; background: transparent; border-color: transparent; color: var(--dim); }
  .bar .icon-btn:hover:not(:disabled), .bar .add-link:hover:not(:disabled), .bar .more-btn:hover:not(:disabled) { background: var(--wash); border-color: transparent; color: var(--text); }
  .icon-btn svg { flex: none; width: 19px; height: 19px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }
  .tv-dot { position: absolute; top: 6px; right: 6px; width: 7px; height: 7px; border-radius: 50%; background: var(--ok); box-shadow: 0 0 0 2px var(--bg); }
  .bar .add-link { gap: 6px; padding: 0 10px; }
  .add-link svg { flex: none; width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.75; stroke-linecap: round; }
  .bar .add-link[aria-current='page'] { color: var(--text); background: var(--wash); }
  .more-wrap { position: relative; display: flex; align-items: center; }
  .bar .more-btn { display: none; min-height: 38px; padding: 0 10px; }
  .owner { gap: 18px; }
  .owner a { font-size: 13.5px; line-height: 20px; padding: 8px 0; }
  .owner a[aria-current='page']::after { content: ''; position: absolute; left: 0; right: 0; bottom: 3px; height: 2px; background: var(--text); }
  .bar .theme-toggle { min-height: 34px; padding: 0 8px; gap: 10px; color: var(--dim); }
  .bar .theme-toggle:hover:not(:disabled) { color: var(--text); }
  @media (max-width: 1399px) {
    .bar .more-btn { display: inline-flex; }
    .owner { display: none; }
  }
  @media (max-width: 1099px) {
    .bar .add-link { width: 40px; padding: 0; justify-content: center; }
    .add-link span, .brand-name { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  }
  @media (max-width: 1099px) and (min-width: 701px) {
    .bar { padding: 0 14px; gap: 7px; flex-wrap: nowrap; }
    .bar:has(.pills:not(:empty)) { flex-wrap: wrap; padding-top: 12px; padding-bottom: 10px; row-gap: 8px; }
    .rooms { margin-left: 4px; gap: 2px; }
    .rooms a { padding: 0 8px; font-size: 13.5px; }
    .find-box { flex: 1 1 0; min-width: 120px; }
    .bar-right { display: contents; }
    .bar .pills { order: 10; flex: 0 0 100%; justify-content: center; flex-wrap: wrap; }
    .bar .pills:empty { display: none; }
    .net-pill, .bar .add-link, #tvBtn, #settingsBtn, .bar .more-wrap { flex: none; }
    .net-pill { padding: 0 10px; gap: 6px; font-size: 12.5px; }
    .bar .more-btn { padding: 0 9px; }
  }
  @media (max-width: 860px) and (min-width: 701px) {
    .bar { padding: 0 8px; gap: 4px; }
    .rooms { margin-left: 2px; gap: 0; }
    .rooms a { padding: 0 5px; font-size: 12.5px; }
    .find-box { flex: 1 1 0; min-width: 120px; }
    .find-box svg { left: 10px; }
    .find-box input[type=search] { padding-left: 31px; font-size: 13px; }
    .net-pill { padding: 0 6px; gap: 4px; font-size: 11.5px; }
    .bar .add-link, #tvBtn, #settingsBtn { width: 32px; }
    .bar .more-btn { padding: 0 6px; font-size: 12.5px; }
  }
  .pill { font-size: 12px; font-weight: 500; padding: 4px 10px; border-radius: var(--r-pill); background: var(--raised); color: var(--dim); white-space: nowrap; }
  .pill b { color: var(--text); font-weight: 600; font-variant-numeric: tabular-nums; }
  .pill.warn { color: var(--warn); }
  button.pill { border: 0; font-family: inherit; cursor: pointer; }
  button.pill:disabled { opacity: .6; cursor: default; }
  .pill.ok::before { content: ''; display: inline-block; width: 7px; height: 7px; border-radius: 50%; background: var(--ok); margin-right: 6px; vertical-align: 1px; box-shadow: 0 0 0 3px color-mix(in srgb, var(--ok) 16%, transparent); }
  .page-title { font-size: 24px; font-weight: 700; letter-spacing: -0.02em; line-height: 1.2; margin: 8px 0 20px; }
  .room-ctl { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; min-height: 34px; margin-bottom: 24px; }
  .room-ctl > .count { margin-left: auto; color: var(--dim); font-size: 13px; font-variant-numeric: tabular-nums; }
  .kinds { display: flex; gap: 8px; flex-wrap: wrap; margin-right: auto; }
  /* Albums, artists or tracks: one of the three, and always one. */
  .seg { display: inline-flex; gap: 2px; padding: 3px; border: 0; border-radius: var(--r-pill); background: var(--wash); }
  .seg-btn { min-height: 30px; padding: 0 13px; border: 0; border-radius: var(--r-pill); background: transparent; color: var(--dim); font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; transition: background var(--t-fast) var(--ease), color var(--t-fast) var(--ease); }
  .seg-btn:hover { color: var(--text); }
  .seg-btn[aria-pressed='true'] { background: var(--pearl); color: var(--pearl-ink); }
  .seg-btn[aria-pressed='true']:hover { background: #fff; }
  .seg-btn:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
  .field.filter { max-width: 420px; margin: -8px 0 18px; }
  .row-head { display: flex; align-items: baseline; gap: 12px; margin: 0 0 14px; }
  .row-head h2, .row-head h3 { margin: 0; }
  .row-head h3 { font-size: 17px; font-weight: 700; letter-spacing: -0.01em; }
  .row-head .count { color: var(--dim); font-size: 13px; font-variant-numeric: tabular-nums; }
  .row-all { margin-left: auto; padding: 6px 0; color: var(--dim); font-size: 13px; font-weight: 600; text-decoration: none; }
  .row-all:hover { color: var(--text); }
  .home-row { margin-bottom: 24px; }
  .find-idle { color: var(--dim); margin: 8px 0 0; }
  #findLib > h2:first-child { margin-top: 8px; }
  .find-group { margin-bottom: 28px; }
  .find-link { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; padding: 14px; margin-bottom: 20px; background: var(--card-fill); box-shadow: var(--elevation-card, none); border-radius: var(--r-card); }
  .find-link span { flex: 1; min-width: 0; }
  .find-tracks { display: flex; flex-direction: column; }
  .find-track { display: flex; align-items: baseline; gap: 12px; min-height: 44px; padding: 10px; border: 0; border-bottom: 1px solid var(--divider); background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; }
  .find-track:hover { background: var(--surface); }
  .ft-name { min-width: 0; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ft-of { flex: 0 1 50%; min-width: 0; margin-left: auto; color: var(--dim); font-size: 13px; text-align: right; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .src-in > .btn { margin-left: auto; }
  /* ==== end Places ==== */
  main { max-width: 1440px; margin: 0 auto; padding: 24px 28px 96px; }
  /* Until the library answers, the page shows only its note: the rooms reveal themselves in their final place,
     so nothing the reader can see moves when the data lands. */
  .boot { max-width: 1440px; margin: 0 auto; min-height: 60vh; color: var(--dim); font-size: 15px; }
  .boot-msg { margin: 24px 0 16px; }
  .boot.err .boot-msg { color: var(--text); }
  .boot-skel { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 16px; }
  .boot-skel > i { aspect-ratio: 2 / 3; border-radius: 10px; background: var(--raised); background-image: linear-gradient(90deg, transparent, var(--surface), transparent); background-size: 200% 100%; animation: srcSheen 1.4s linear infinite; }
  .boot.err .boot-skel { display: none; }
  @media (prefers-reduced-motion: reduce) { .boot-skel > i { animation: none; background-image: none; } }
  body:not(.loaded) [data-panel] { visibility: hidden; }
  h2 { font-size: 20px; font-weight: 700; letter-spacing: -0.015em; margin: 40px 0 16px; display: flex; align-items: baseline; gap: 10px; }
  h2 .count { color: var(--dim); font-weight: 500; font-size: 13px; font-variant-numeric: tabular-nums; }
  h3 { font-size: 15px; font-weight: 600; margin: 0 0 4px; }
  /* Lifted surfaces (cards, panels, sheets, menus) have no resting border (design/ui-contract.json "borders").
     In dark they sit one tone up, on --raised; in light they stay white --surface and add --elevation-card.
     --card-step is the next tone up, for hover. Inside a lifted surface, --surface and --raised move up one tone
     too, so rows, tags, tiles and hovers keep the contrast they had on the old --surface fill.
     A lifted surface nested inside another one gets the same fill; no shipped DOM nests them.
     --hero-end is the last stop of the hero scrim: --raised in dark, so the hero bottom reads on --bg; light keeps the dark scrim.
     --hero-lip is the top hero scrim layer: in dark it fades to --raised over the bottom fifth, so the left scrim does not hide the bottom edge; light has none. */
  :root { --card-fill: var(--raised); --card-step: color-mix(in srgb, var(--text) 4%, var(--raised)); --hero-end: var(--raised); --hero-lip: linear-gradient(180deg, transparent 80%, var(--raised) 100%); }
  html[data-theme='light'] { --card-fill: var(--surface); --card-step: var(--raised); --hero-end: rgba(6,7,10,.96); --hero-lip: none; }
  @media (prefers-color-scheme: light) { html[data-theme='system'], html:not([data-theme]) { --card-fill: var(--surface); --card-step: var(--raised); --hero-end: rgba(6,7,10,.96); --hero-lip: none; } }
  .card, .find-link, .disc-follow-wrap, .person, .disc-bcreator, .tracks-tbl, .guide, .p2p-panel, .net-scene, .liked-pin, .prov-panel, .porch-slot, .yt-pick, #ytSave, dialog.sheet, dialog.menu, #castBar { --surface: var(--card-fill); --raised: var(--card-step); }
  .card { background: var(--card-fill); border: 0; box-shadow: var(--elevation-card, none); border-radius: var(--r-panel); padding: 18px; margin-bottom: 14px; }
  .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .grow { flex: 1; min-width: 0; }
  .label, label { font-weight: 600; font-size: 14px; }
  .field { display: flex; flex-direction: column; gap: 6px; margin-bottom: 14px; }
  .hint { color: var(--dim); font-size: 12.5px; }
  input[type=text], input[type=url], input[type=number], input[type=password], input[type=search], select { min-height: 40px; width: 100%; background: var(--wash); color: var(--text); border: 1px solid var(--field-edge); border-radius: var(--r-control); padding: 8px 12px; font: inherit; transition: border-color var(--t-fast) var(--ease), background var(--t-fast) var(--ease); }
  input::placeholder { color: var(--dim); }
  input:focus-visible, select:focus-visible, button:focus-visible, a:focus-visible, [tabindex]:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
  .btn { min-height: 36px; padding: 0 14px; border-radius: var(--r-control); border: 1px solid transparent; background: var(--wash); color: var(--text); font: inherit; font-size: 13.5px; font-weight: 600; cursor: pointer; white-space: nowrap; text-decoration: none; display: inline-flex; align-items: center; justify-content: center; gap: 7px; transition: background var(--t-fast) var(--ease), border-color var(--t-fast) var(--ease), transform var(--t-fast) var(--ease); }
  .btn:hover:not(:disabled) { background: var(--wash-hover); }
  .btn.primary { background: var(--pearl); border-color: transparent; color: var(--pearl-ink); }
  .btn.primary:hover:not(:disabled) { background: #fff; border-color: transparent; }
  :is(#tab-home, #tab-listen, #tab-watch, #tab-search, #tab-discover, #tab-add, #detail) .btn.primary { background: var(--pearl); border-color: transparent; color: var(--pearl-ink); }
  :is(#tab-home, #tab-listen, #tab-watch, #tab-search, #tab-discover, #tab-add, #detail) .btn.primary:hover:not(:disabled) { background: #fff; border-color: transparent; }
  .btn.quiet { background: transparent; border-color: transparent; color: var(--dim); }
  .btn.quiet:hover:not(:disabled) { color: var(--text); background: var(--wash); border-color: transparent; }
  .btn:disabled { opacity: .45; cursor: default; }
  /* A press shows at once, before the click lands. */
  .btn:active:not(:disabled), .np-btn:active:not(:disabled), .seg-btn:active, .chip:active:not([aria-disabled='true']), .track-play:active, .person:active, .brand:active svg, .np-art:active, .album-open:active .sleeve { transform: scale(.96); }
  .tabs a:active, .row-all:active, .page-by:active, .track-of:active, .np-title:active, .np-sub a:active, .music-link:active, .np-action:active { opacity: .7; }
  .chips { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 14px; }
  .chip { min-height: 32px; padding: 0 13px; border-radius: var(--r-pill); border: 1px solid transparent; background: var(--wash); color: var(--dim); font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; transition: color var(--t-fast) var(--ease), background var(--t-fast) var(--ease), border-color var(--t-fast) var(--ease); }
  .chip:hover { color: var(--text); background: var(--wash-hover); }
  .chip[aria-expanded='true'] { background: var(--wash-hover); color: var(--text); }
  .panel { margin-top: 14px; padding-top: 14px; }
  .list { display: flex; flex-direction: column; gap: 6px; }
  /* Jobs are ephemeral: keep them from pushing the library below the fold. */
  #jobs { max-height: 268px; overflow-y: auto; scrollbar-width: thin; padding-right: 4px; }
  .item.job { padding: 10px 14px; }
  .item.job .name { font-size: 14px; }
  .item { background: var(--surface); border: 1px solid transparent; border-radius: var(--r-card); padding: 12px 14px; display: flex; gap: 14px; align-items: center; transition: background var(--t-fast) var(--ease); }
  .item:hover { background: var(--raised); }
  .item .info { flex: 1; min-width: 0; }
  .item .name { font-weight: 600; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow-wrap: anywhere; }
  .meta { color: var(--dim); font-size: 12.5px; margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .acts { display: flex; gap: 6px; flex-wrap: wrap; justify-content: flex-end; }
  .poster { width: 48px; height: 72px; border-radius: 8px; flex: none; background: var(--raised); object-fit: cover; display: flex; align-items: center; justify-content: center; color: var(--dim); font-weight: 700; font-size: 18px; overflow: hidden; }
  .thumb { width: 128px; height: 72px; }
  .chip[aria-pressed='true'] { background: var(--pearl); color: var(--pearl-ink); border-color: transparent; }
  .chip .count { opacity: .65; font-size: 12px; font-variant-numeric: tabular-nums; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(168px, 1fr)); gap: 24px 16px; }
  .tile { display: flex; flex-direction: column; gap: 2px; padding: 0; border: 0; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; min-width: 0; }
  .tile .poster { width: 100%; height: auto; aspect-ratio: 2 / 3; border-radius: 10px; font-size: 40px; margin-bottom: 8px; background: var(--surface); box-shadow: none; transition: box-shadow var(--t-fast) var(--ease), opacity var(--t-fast) var(--ease); }
  .grid > .empty { grid-column: 1 / -1; }
  .tile:hover .poster { box-shadow: 0 0 0 1.5px color-mix(in srgb, var(--text) 85%, transparent); }
  .tile:focus-visible { outline: none; }
  .tile:focus-visible .poster { box-shadow: 0 0 0 2px var(--text); }
  .tile-title { font-weight: 600; font-size: 14px; line-height: 1.3; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
  .tile-meta { color: var(--dim); font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .tile-meta.ok { color: var(--ok); }
  .tile-art { position: relative; }
  .tile-progress { position: absolute; left: 0; right: 0; bottom: 0; height: 3px; border-radius: 0; background: rgba(255,255,255,.22); overflow: hidden; }
  .tile-progress > span { display: block; height: 100%; background: var(--brand); }
  .more { grid-column: 1 / -1; display: flex; justify-content: center; padding: 12px; }
  /* ==== Keep playing: the newest unfinished thing large, the others beside it ==== */
  #keepWrap { margin-bottom: 40px; }
  .keep { display: grid; grid-template-columns: minmax(0, 620px) minmax(0, 1fr); gap: 24px; align-items: start; }
  .keep.alone { grid-template-columns: minmax(0, 620px); }
  .keep-big { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
  .keep-face { display: block; padding: 0; border: 0; background: none; cursor: pointer; border-radius: var(--r-panel); overflow: hidden; box-shadow: 0 0 0 1px var(--art-edge); transition: box-shadow var(--t-base) var(--ease); }
  .keep-face:hover { box-shadow: 0 22px 44px rgba(0,0,0,.45), 0 0 0 1px color-mix(in srgb, var(--ring) 40%, transparent); }
  .keep-art { position: relative; display: block; width: 100%; aspect-ratio: 16 / 9; overflow: hidden; background: var(--raised); }
  .keep-art.square { aspect-ratio: 1; }
  .keep-art > img, .keep-art > .sleeve, .keep-art > .wide-art { position: absolute; inset: 0; width: 100%; height: 100%; border-radius: 0; }
  .keep-big .sleeve-mono { font-size: 64px; }
  .keep-foot { display: flex; align-items: center; gap: 12px; min-width: 0; }
  .keep-name { font-weight: 650; font-size: 15px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .keep-sub { color: var(--dim); font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .keep-rows { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
  .keep-row { display: flex; align-items: center; gap: 12px; padding: 8px; border: 1px solid transparent; border-radius: var(--r-card); background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; }
  .keep-row:hover { background: var(--raised); }
  .keep-row:active { background: var(--brand-soft); }
  .keep-row .keep-art { flex: none; width: 128px; border-radius: 10px; }
  .keep-row .keep-art.square { width: 72px; }
  .keep-row .sleeve-mono { font-size: 24px; }
  .keep-row .grow { display: flex; flex-direction: column; gap: 2px; }
  /* ==== A page of its own: one album, one artist, one title. The art stays in view beside what it is about. ==== */
  .page-bar { display: flex; margin: 0 0 10px -8px; }
  .page { display: grid; grid-template-columns: 300px minmax(0, 860px); column-gap: 32px; align-items: start; }
  .page-art { grid-column: 1; grid-row: 1 / span 4; position: sticky; top: 88px; }
  .page-head, .page-acts, .prov-wrap, .page-body { grid-column: 2; min-width: 0; }
  .page.wide { grid-template-columns: minmax(0, 1fr); }
  .page.wide .page-head, .page.wide .page-acts, .page.wide .prov-wrap, .page.wide .page-body { grid-column: 1; }
  .page-acts { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin: 18px 0 6px; }
  .page-acts .btn.primary { min-width: 128px; }
  .page-body { padding-top: 14px; }
  .eyebrow { font-size: 12px; font-weight: 700; color: var(--dim); margin-bottom: 6px; }
  .page-title.big { font-size: 32px; line-height: 1.15; margin: 0 0 6px; }
  .page-by { display: inline-block; margin-bottom: 6px; color: var(--text); font-weight: 600; font-size: 15px; text-decoration: none; }
  .page-by:hover { text-decoration: underline; }
  .page-by.dim { color: var(--dim); font-weight: 500; }
  .facts { color: var(--dim); font-size: 13px; line-height: 1.5; }
  .facts.quiet { font-size: 12.5px; }
  .facts:empty { display: none; }
  .tag-row { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
  .sec-head { font-size: 15px; font-weight: 700; margin: 26px 0 8px; }
  .page-body > .sec-head:first-child { margin-top: 0; }
  .seasons { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 14px; }
  .ep-name { color: var(--dim); font-weight: 500; margin-left: 10px; }
  .btn.dots { min-width: 38px; padding: 0; font-size: 19px; line-height: 1; }
  .title-page .page-art .poster { width: 100%; height: auto; aspect-ratio: 2 / 3; font-size: 56px; border-radius: var(--r-panel); }
  .wide-art { position: relative; display: flex; align-items: center; justify-content: center; width: 100%; aspect-ratio: 16 / 9; overflow: hidden; border-radius: var(--r-card); background: linear-gradient(160deg, var(--raised), var(--line)); }
  .wide-art > img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
  .wide-art .letter { font-weight: 800; font-size: 34px; color: var(--dim); }
  .wide-grid { grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); }
  .tile.wide .wide-art { margin-bottom: 8px; box-shadow: var(--frame-optical); transition: transform var(--t-base) var(--ease), box-shadow var(--t-base) var(--ease); }
  .tile.wide:hover .wide-art { transform: translateY(-3px); box-shadow: var(--frame-optical), 0 0 0 1px color-mix(in srgb, var(--ring) 45%, transparent); }
  .tile.wide:focus-visible { outline: 2px solid var(--ring); outline-offset: 3px; border-radius: var(--r-card); }
  .tile.wide:focus-visible .wide-art { transform: translateY(-4px); }
  a.tile { color: inherit; text-decoration: none; }
  #ytSave { width: min(760px, calc(100% - 24px)); max-height: calc(100% - 48px); padding: 0; border: 0; border-radius: var(--r-panel); background: var(--card-fill); color: var(--text); box-shadow: 0 40px 90px rgba(0,0,0,.5); }
  #ytSave::backdrop { background: color-mix(in srgb, #05060a 72%, transparent); backdrop-filter: blur(6px); }
  /* The TVs dialog and the other sheets: a lifted surface over a dimmed, blurred page, with no edge. */
  dialog.sheet { width: min(440px, calc(100% - 24px)); max-height: calc(100% - 48px); padding: 0; border: 0; border-radius: 20px; background: var(--card-fill); color: var(--text); box-shadow: 0 32px 80px rgba(0,0,0,.68); }
  dialog.sheet::backdrop { background: color-mix(in srgb, #05060a 76%, transparent); backdrop-filter: blur(8px); }
  .sheet-body { position: relative; padding: 22px; }
  .sheet-body h3 { font-size: 18px; font-weight: 700; letter-spacing: -0.015em; margin: 0 72px 16px 0; }
  .sheet-body h3:focus { outline: none; }
  .sheet-close { position: absolute; top: 14px; right: 14px; }
  .tv-row { display: flex; align-items: center; gap: 12px; padding: 10px 0; border-top: 1px solid var(--divider); min-height: 44px; }
  .tv-row:first-child { border-top: 0; }
  .tv-row .text { flex: 1; min-width: 0; display: flex; flex-direction: column; }
  .tv-row strong { font-size: 14px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tv-row small { color: var(--dim); font-size: 12.5px; }
  .tv-state { width: 8px; height: 8px; border-radius: 50%; border: 1.5px solid var(--dim); flex: none; box-sizing: border-box; }
  .tv-state.ready { background: var(--ok); border-color: var(--ok); }
  .tv-state.playing { background: var(--brand); border-color: var(--brand); }
  #castNow { padding: 16px; border-radius: 16px; background: var(--bg); margin-bottom: 14px; display: flex; flex-direction: column; gap: 14px; }
  .cast-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
  .cast-head-meta { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .cast-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--ok); flex: none; }
  .cast-dot.handoff { background: var(--brand); }
  .cast-dot.paused { background: var(--dim); }
  .cast-where { font-size: 12px; font-weight: 600; color: var(--dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cast-stop-ic { width: 30px; height: 30px; padding: 0; border-radius: 50%; border: 0; background: transparent; color: var(--dim); display: inline-flex; align-items: center; justify-content: center; cursor: pointer; }
  .cast-stop-ic:hover { background: var(--wash-hover); color: var(--text); }
  .cast-now-title { font-size: 16px; font-weight: 700; letter-spacing: -0.015em; line-height: 1.25; }
  .cast-scrub { display: flex; flex-direction: column; gap: 6px; }
  .cast-scrub input[type=range] { -webkit-appearance: none; appearance: none; width: 100%; height: 3px; border-radius: 99px; background: var(--wash-hover); accent-color: var(--pearl); margin: 4px 0; cursor: pointer; border: 0; padding: 0; min-height: 0; }
  .cast-scrub input[type=range]::-webkit-slider-thumb { -webkit-appearance: none; width: 11px; height: 11px; border-radius: 50%; background: var(--pearl); border: 0; }
  .cast-times { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; font-size: 11.5px; color: var(--dim); font-variant-numeric: tabular-nums; }
  .cast-times strong { color: var(--text); font-weight: 600; }
  .cast-transport { display: flex; align-items: center; justify-content: space-between; gap: 4px; padding: 2px 4px; }
  .cast-ic { border: 0; background: transparent; color: var(--text); border-radius: 10px; min-width: 44px; min-height: 44px; padding: 4px 6px; display: inline-flex; flex-direction: column; align-items: center; justify-content: center; gap: 3px; cursor: pointer; font: inherit; font-size: 10.5px; color: var(--dim); transition: background var(--t-fast) var(--ease), color var(--t-fast) var(--ease); }
  .cast-ic:hover { background: var(--wash); color: var(--text); }
  .cast-ic svg { width: 19px; height: 19px; color: var(--text); }
  .cast-ic span { max-width: 64px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cast-play-disc { width: 46px; height: 46px; border-radius: 50%; border: 0; background: var(--pearl); color: var(--pearl-ink); display: inline-flex; align-items: center; justify-content: center; cursor: pointer; flex: none; transition: transform var(--t-fast) var(--ease), background var(--t-fast) var(--ease); }
  .cast-play-disc:hover { background: #fff; transform: scale(1.04); }
  .cast-play-disc:active { transform: scale(.95); }
  .cast-play-disc svg { width: 19px; height: 19px; }
  #pairForm { margin-top: 14px; padding-top: 14px; }
  #pairForm .field { margin: 0; }
  .cc-sec { margin-top: 16px; padding-top: 14px; }
  .cc-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
  .cc-head h4 { margin: 0; font-size: 14px; }
  .cc-badge { display: inline-block; padding: 2px 7px; border-radius: 999px; font-size: 11px; background: var(--raised); color: var(--dim); margin-left: 6px; vertical-align: middle; }
  #ccNow { padding: 12px; border-radius: var(--r-card); background: var(--raised); margin-bottom: 10px; }
  .cc-bar { height: 4px; border-radius: 999px; background: var(--line); overflow: hidden; margin-top: 8px; }
  .cc-bar > i { display: block; height: 100%; background: var(--brand); }
  .cc-err { padding: 10px 12px; border-radius: var(--r-card); border: 1px solid var(--bad); background: color-mix(in srgb, var(--bad) 12%, transparent); margin: 8px 0 10px; font-size: 13px; }
  .cc-err ul { margin: 6px 0 0; padding-left: 18px; color: var(--dim); font-size: 12px; }
  #ccHostForm { margin-top: 10px; }
  #ccHostForm .field { margin: 0; }
  .disc-top { display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap; margin: 8px 0 0; }
  .disc-top .page-title { margin: 0; }
  .disc-top-acts { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .disc-top .btn svg { width: 17px; height: 17px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; margin-right: 7px; }
  .disc-follow-wrap { margin-top: 14px; padding: 12px 14px; border-radius: var(--r-card); background: var(--card-fill); box-shadow: var(--elevation-card, none); }
  .disc-follow-wrap[hidden] { display: none; }
  .disc-follow-wrap .msg:empty { display: none; }
  .disc-topics { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-top: 16px; padding-bottom: 16px; }
  .disc-topics-label { color: var(--dim); font-size: 12.5px; font-weight: 650; margin-right: 2px; }
  .disc-sec { margin-top: 28px; padding-top: 24px; }
  .disc-sec > h2 { margin: 0 0 14px; font-size: 18px; letter-spacing: -.01em; }
  .disc-sec-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; margin-bottom: 12px; }
  .disc-sec-head h2 { margin: 0; font-size: 18px; letter-spacing: -.01em; }
  .disc-sec-chips { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  #extBrowseMsg:empty { display: none; }
  #extBrowseList .item { background: var(--surface); border-radius: var(--r-card); padding: 12px 14px; }
  .people { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(260px, 100%), 1fr)); gap: 12px; }
  .people > p.meta { grid-column: 1 / -1; white-space: normal; margin: 0; }
  .person { display: flex; align-items: center; gap: 12px; min-height: 44px; padding: 12px 14px; border: 0; box-shadow: var(--elevation-card, none); border-radius: var(--r-card); background: var(--card-fill); color: var(--text); text-decoration: none; min-width: 0; transition: transform var(--t-fast) var(--ease), background var(--t-fast) var(--ease); }
  .person:hover { background: var(--card-step); transform: translateY(-2px); }
  .person .who { width: 44px; height: 44px; border-radius: 50%; flex: none; display: grid; place-items: center; font-weight: 700; color: #fff; background: hsl(var(--hue, 260) 42% 40%); }
  .person .text { display: flex; flex-direction: column; min-width: 0; }
  .person strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .person small { color: var(--dim); }
  .disc-follow { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .disc-follow input { flex: 1 1 260px; width: auto; min-width: 0; }
  .disc-controls { display: flex; flex-direction: column; gap: 10px; margin: 14px 0 8px; }
  .disc-controls:empty { display: none; }
  .disc-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .disc-creator { display: inline-flex; align-items: center; gap: 4px; min-height: 34px; padding: 3px 6px 3px 4px; border-radius: var(--r-pill); border: 1px solid transparent; background: var(--raised); color: var(--text); font-size: 13px; max-width: 100%; }
  .disc-creator[data-active='true'] { background: var(--text); color: var(--bg); border-color: var(--text); }
  .disc-creator-btn { display: inline-flex; align-items: center; gap: 7px; border: 0; background: transparent; color: inherit; font: inherit; font-weight: 600; padding: 0 4px 0 0; cursor: pointer; min-height: 26px; min-width: 0; max-width: 240px; }
  .disc-creator-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .disc-creator-src { font-size: 11px; font-weight: 500; opacity: .72; flex: none; }
  .disc-creator-x { width: 22px; height: 22px; flex: none; border-radius: 50%; border: 0; background: transparent; color: inherit; opacity: .65; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; font: inherit; font-size: 15px; line-height: 1; padding: 0; }
  .disc-creator-x:hover { opacity: 1; background: color-mix(in srgb, currentColor 14%, transparent); }
  .disc-ava { width: 24px; height: 24px; border-radius: 50%; flex: none; overflow: hidden; display: grid; place-items: center; font-size: 11px; font-weight: 700; color: #fff; background: hsl(var(--hue, 260) 42% 40%); position: relative; }
  .disc-ava img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
  .disc-browse-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin: 14px 0 10px; }
  .disc-browse-head h3 { margin: 0; font-size: 16px; }
  .disc-browse-creators { display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 14px; }
  .disc-bcreator { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border: 0; box-shadow: var(--elevation-card, none); border-radius: var(--r-card); background: var(--card-fill); min-width: 0; max-width: 300px; }
  .disc-bcreator .disc-ava { width: 32px; height: 32px; font-size: 13px; }
  .disc-bcreator .info { flex: 1; min-width: 0; }
  .disc-bcreator .name { font-size: 13.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .disc-bcreator .btn { min-height: 30px; padding: 0 10px; font-size: 12.5px; }
  .disc-errs { margin: 10px 0; padding: 10px 12px; border-radius: var(--r-control); background: var(--raised); border-left: 3px solid var(--warn); color: var(--dim); font-size: 13px; overflow-wrap: anywhere; }
  .disc-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(272px, 100%), 1fr)); gap: 22px 16px; margin-top: 14px; }
  .disc-card { display: flex; flex-direction: column; background: transparent; border: 0; min-width: 0; }
  .disc-thumb { position: relative; width: 100%; aspect-ratio: 16 / 9; border-radius: var(--r-card); background: linear-gradient(160deg, var(--raised), var(--line)); box-shadow: var(--frame-optical); overflow: hidden; display: flex; align-items: center; justify-content: center; cursor: pointer; transition: transform var(--t-base) var(--ease), box-shadow var(--t-base) var(--ease); }
  .disc-card:hover .disc-thumb { transform: translateY(-2px); box-shadow: var(--frame-optical), 0 0 0 1px color-mix(in srgb, var(--ring) 42%, transparent); }
  .disc-thumb img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; z-index: 1; }
  .disc-badge-src { position: absolute; z-index: 2; top: 8px; left: 8px; padding: 2px 8px; border-radius: var(--r-pill); background: rgba(8,9,12,.76); color: var(--on-media); font-size: 11px; font-weight: 600; letter-spacing: .01em; }
  .disc-badge-dur { position: absolute; z-index: 2; right: 8px; bottom: 8px; padding: 2px 6px; border-radius: 5px; background: rgba(8,9,12,.78); color: var(--on-media); font-size: 11.5px; font-weight: 600; font-variant-numeric: tabular-nums; }
  .disc-body { display: flex; flex-direction: column; gap: 3px; padding: 10px 2px 0; flex: 1; min-width: 0; }
  .disc-title { font-weight: 600; font-size: 14.5px; line-height: 1.35; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow-wrap: anywhere; cursor: pointer; }
  .disc-title:hover { text-decoration: underline; }
  .disc-meta { color: var(--dim); font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .disc-acts { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 8px 2px 0; }
  .disc-acts .btn { min-height: 34px; padding: 0 12px; font-size: 13px; }
  .disc-acts .btn.in-lib { color: var(--ok); border-color: color-mix(in srgb, var(--ok) 35%, transparent); background: transparent; cursor: pointer; }
  .disc-acts .btn.in-lib:hover { background: color-mix(in srgb, var(--ok) 12%, transparent); }
  .disc-empty { color: var(--dim); font-size: 13.5px; padding: 12px 0 0; margin: 0; }
  .rows { display: flex; flex-direction: column; }
  .row-item { display: flex; gap: 12px; align-items: center; padding: 12px 0; border-top: 1px solid var(--divider); }
  #detail .meta, #ytSave .meta { white-space: normal; font-size: 13px; line-height: 1.5; }
  .file-info { display: grid; gap: 6px; margin-top: 16px; padding-top: 12px; font-size: 13px; line-height: 1.5; }
  .rows .file-info { margin-top: 0; padding: 0 0 12px; }
  .info-row { display: grid; grid-template-columns: 88px minmax(0, 1fr); gap: 12px; }
  .info-row > :first-child { color: var(--dim); }
  .info-row > :last-child { overflow-wrap: anywhere; }
  .info-peer { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .info-peer code { font-family: ui-monospace, Menlo, monospace; font-size: 12px; color: var(--dim); }
  .bar-track { height: 3px; background: var(--raised); border-radius: 2px; margin-top: 10px; overflow: hidden; }
  .bar-track > div { height: 100%; background: var(--brand); border-radius: 2px; transition: width var(--t-base) var(--ease); }
  .tag { font-size: 11.5px; padding: 3px 9px; border-radius: var(--r-pill); background: var(--raised); color: var(--dim); white-space: nowrap; font-weight: 600; letter-spacing: .01em; }
  .tag.warn { color: var(--warn); }
  .tag.ok { color: var(--ok); }
  .tag.bad { color: var(--bad); }
  .err { color: var(--bad); }
  .msg { margin-top: 10px; font-size: 14px; min-height: 1px; }
  .empty { color: var(--dim); padding: 24px 0; text-align: center; }
  .switch { position: relative; display: inline-flex; align-items: center; gap: 10px; cursor: pointer; min-height: 40px; }
  .switch input { appearance: none; width: 44px; height: 26px; border-radius: 13px; background: var(--wash-hover); position: relative; cursor: pointer; flex: none; margin: 0; transition: background .2s; }
  .switch input::after { content: ''; position: absolute; top: 3px; left: 3px; width: 20px; height: 20px; border-radius: 50%; background: var(--on-media); transition: transform .2s; box-shadow: 0 1px 2px #0004; }
  .switch input:checked { background: var(--brand); }
  /* The checked knob is content on the brand track: --on-media there is 2.96:1 on the dark brand, --on-brand 6.21:1. */
  .switch input:checked::after { transform: translateX(18px); background: var(--on-brand); }
  .switch input:disabled { opacity: .5; cursor: default; }
  .switch input:hover:not(:disabled) { box-shadow: 0 0 0 4px var(--brand-soft); }
  .switch input:active:not(:disabled)::after { transform: scale(.85); }
  .switch input:checked:active:not(:disabled)::after { transform: translateX(18px) scale(.85); }
  .setting { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 13px 0; border-top: 1px solid var(--divider); flex-wrap: wrap; }
  #tab-settings { max-width: 880px; }
  .setting:first-of-type { border-top: 0; }
  .setting .what { display: flex; flex-direction: column; gap: 4px; min-width: 200px; flex: 1; }
  .setting .control { flex: 1; min-width: 220px; max-width: 420px; }
  .setting .control.narrow { flex: none; min-width: 0; }
  .listedit .entry { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 4px 0; overflow-wrap: anywhere; }
  .stats { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 10px; margin-top: 12px; }
  .stat { background: var(--raised); border-radius: 10px; padding: 10px 12px; }
  .stat .v { font-size: 18px; font-weight: 700; }
  .stat .k { color: var(--dim); font-size: 13px; }
  .banner { background: var(--raised); border-left: 4px solid var(--warn); border-radius: 8px; padding: 12px 14px; margin-bottom: 14px; }
  #offlineBar { max-width: 1440px; margin: 12px auto 0; padding: 10px 16px; border-left: 4px solid var(--warn); border-radius: 10px; background: var(--raised); color: var(--warn); font-size: 13.5px; }
  .cands { display: flex; flex-direction: column; gap: 6px; border: 0; padding: 0; margin: 12px 0; }
  .cands legend { font-weight: 600; font-size: 14px; margin-bottom: 6px; padding: 0; }
  .cand { display: flex; align-items: center; gap: 10px; padding: 8px; border: 1px solid transparent; border-radius: 10px; background: var(--raised); cursor: pointer; font-weight: 500; }
  .cand:has(input:checked) { border-color: var(--brand); background: var(--raised); }
  .cand .poster { width: 32px; height: 48px; font-size: 14px; }
  .qr { width: 160px; height: 160px; background: #fff; border-radius: 8px; padding: 8px; }
  /* A menu is a modal dialog beside its control (placeMenu); on a narrow screen it is a sheet at the bottom. */
  html.has-overlay { overflow: hidden; }
  dialog.menu { position: fixed; inset: auto; margin: 0; width: 260px; max-width: calc(100vw - 16px); max-height: calc(100dvh - 16px); overflow-y: auto; overscroll-behavior: contain; padding: 6px; background: var(--card-fill); color: var(--text); border: 1px solid var(--float-edge); border-radius: var(--r-card); box-shadow: 0 18px 50px rgb(0 0 0 / .45); }
  dialog.menu::backdrop { background: transparent; }
  dialog.menu[open] { display: flex; flex-direction: column; }
  .menu .btn, .menu .mi { display: flex; align-items: center; justify-content: flex-start; gap: 12px; width: 100%; min-height: 44px; padding: 0 12px; border-radius: 9px; border: 1px solid transparent; background: transparent; color: var(--text); font: inherit; font-size: 15px; font-weight: 600; text-align: left; text-decoration: none; cursor: pointer; }
  .menu .btn:hover, .menu .mi:hover { background: var(--raised); }
  .menu .btn:active, .menu .mi:active { background: color-mix(in srgb, var(--text) 2%, var(--raised)); }
  .menu .mi[aria-current='page'] { color: var(--ring); }
  .menu hr { border: 0; border-top: 1px solid var(--divider); margin: 6px 0; }
  .ask { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 12px 20px; position: sticky; bottom: 0; background: var(--raised); font-weight: 650; }
  .ask span { flex: 1 1 160px; }
  @media (max-width: 700px) {
    dialog.menu { left: 0; right: 0; top: auto; bottom: 0; width: 100%; max-width: none; max-height: calc(100dvh - 28px); border-radius: 20px 20px 0 0; border: 0; padding: 8px 8px calc(10px + env(safe-area-inset-bottom, 0px)); }
    dialog.menu::backdrop { background: rgb(0 0 0 / .5); }
  }
  #castBar { position: fixed; left: 50%; transform: translateX(-50%); bottom: calc(16px + var(--nav-h)); z-index: 40; background: color-mix(in srgb, var(--card-fill) 92%, transparent); backdrop-filter: blur(18px); border: 1px solid var(--float-edge); border-radius: 14px; padding: 8px 10px 8px 14px; box-shadow: 0 12px 36px rgba(0,0,0,.48); display: flex; align-items: center; gap: 8px; max-width: calc(100% - 24px); }
  #castBar .name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  #toast { position: fixed; left: 50%; transform: translateX(-50%); bottom: calc(84px + var(--nav-h)); z-index: 50; display: inline-flex; align-items: center; gap: 10px; background: var(--text); color: var(--bg); padding: 10px 14px 10px 16px; border-radius: 10px; font-size: 14px; max-width: calc(100% - 24px); cursor: pointer; }
  #toast[hidden] { display: none; }
  .toast-close { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; padding: 0; border: 0; border-radius: 50%; background: transparent; color: inherit; opacity: .72; cursor: pointer; }
  .toast-close:hover { opacity: 1; background: color-mix(in srgb, currentColor 14%, transparent); }
  .toast-close svg { width: 13px; height: 13px; stroke: currentColor; stroke-width: 2.2; stroke-linecap: round; fill: none; }
  .vh { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  @media (max-width: 700px) {
    /* A thumb needs 44 px: the bar's buttons, chips, fields and rows all reach it. */
    .bar .btn, .bar .add-link, .bar .icon-btn, .bar .brand, .bar .more-btn, .bar .net-pill, .btn, .chip, select, input:not([type='checkbox'], [type='radio'], [type='range'], [type='hidden']), .seg-btn, .track-play, .album-play, .np-art, .np-btn, .track-del, .ic-btn, .person, .album-open, .row-all, .page-by, .track-of { min-height: 44px; }
    .bar .add-link, .bar .icon-btn, .bar .brand, .album-play, .np-art, .np-btn, .track-play, .track-del, .ic-btn { min-width: 44px; }
    .btn.dots { min-width: 44px; }
    .np-title, #detail .page-head a, #detail .track-by a, .track-of { display: inline-flex; align-items: center; min-height: 44px; }
    :root { --nav-h: calc(56px + env(safe-area-inset-bottom, 0px)); }
    .bar { padding: 0 8px 0 10px; min-height: 56px; gap: 4px; }
    .bar .brand { justify-content: center; }
    .bar .net-pill { padding: 0 8px; gap: 5px; font-size: 12px; }
    .bar .more-btn { padding: 0 8px; font-size: 13px; }
    .brand-name { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
    .place-name { position: static; width: auto; height: auto; clip: auto; flex: 1 1 0; min-width: 0; font-size: 17px; overflow: hidden; text-overflow: ellipsis; }
    .find-box { display: none; max-width: none; margin: 0; }
    /* On Search the field takes the first row, so what the bar has to say (a stopped relay, an album being added)
       goes under it. */
    body.at-search .find-box { display: block; order: 0; flex: 1 1 0; margin: 0; }
    body.at-search .bar { flex-wrap: wrap; padding-top: 6px; padding-bottom: 6px; }
    body.at-search .bar-right { display: contents; }
    body.at-search .pills { order: 10; flex: 0 0 100%; justify-content: center; overflow-x: visible; }
    body.at-search .pills:empty, body.at-search .place-name, body.at-search .add-link, body.at-search #tvBtn, body.at-search #settingsBtn, body.at-search #netPill { display: none; }
    .rooms { position: fixed; left: 0; right: 0; bottom: 0; z-index: 29; margin: 0; gap: 0; align-items: stretch; padding-bottom: env(safe-area-inset-bottom, 0px); background: var(--bg); border-top: 1px solid var(--float-edge); }
    .rooms a { flex: 1; min-height: 56px; padding: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 3px; font-size: 11px; line-height: 14px; }
    .rooms a[aria-current='page']::after { display: none; }
    .rooms .ti { display: block; width: 22px; height: 22px; }
    .rooms .narrow-only { display: flex; }
    .keep { grid-template-columns: minmax(0, 1fr); gap: 14px; }
    .keep-row .keep-art { width: 112px; }
    .keep-row .keep-art.square { width: 64px; }
    .page { grid-template-columns: 112px minmax(0, 1fr); column-gap: 14px; }
    .page-art { grid-row: 1; position: static; }
    .page-acts, .prov-wrap, .page-body { grid-column: 1 / -1; }
    .page-acts .btn.primary { flex: 1; }
    .page-title.big { font-size: 22px; }
    .wide-grid { grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); }
    .bar-right { flex: 0 0 auto; gap: 2px; justify-content: flex-end; }
    .pills { flex: 0 1 auto; min-width: 0; overflow-x: auto; scrollbar-width: none; }
    .pills::-webkit-scrollbar { display: none; }
    .pill { flex: none; }
    main { padding: 16px 16px calc(96px + var(--nav-h)); }
    h2 { font-size: 18px; margin: 28px 0 12px; }
    .item { flex-wrap: wrap; }
    .item.job { flex-wrap: nowrap; }
    .item:not(.job) .acts { width: 100%; justify-content: flex-start; }
    .thumb { width: 96px; height: 54px; }
    .setting .control { max-width: none; }
    .grid { grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: 20px 10px; }
    .tile .poster { font-size: 28px; }
    .title-page .page-art .poster { font-size: 34px; }
    .p-top { flex-wrap: wrap; }
    #playerModal .p-head { flex-basis: 100%; }
    #playerModal .p-title { white-space: normal; }
  }
  /* The browser cinema HUD borrows the Mac player's over-picture chrome and quiet violet controls. */
  #playerModal { --p-bg:#08090c; --p-surface:#101218; --p-raised:#171a22; --p-line:#232733; --p-text:#f2f4f8; --p-dim:#98a0b3;
    position: fixed; inset: 0; background: var(--p-bg); color: var(--p-text); z-index: 100; display: none; flex-direction: column; overflow: hidden; }
  #playerModal.open { display: flex; }
  body.player-fs-active > header.top, body.player-fs-active > main, body.player-fs-active > #np, body.player-fs-active > #castBar, body.player-fs-active > #offlineBar { display: none !important; }
  #playerModal .btn { background: rgba(255,255,255,.08); border-color: var(--over-video-edge); color: var(--p-text); min-height: 34px; padding: 0 12px; backdrop-filter: blur(12px); }
  #playerModal .btn:hover:not(:disabled) { background: rgba(255,255,255,.15); }
  #playerModal .btn.primary { background: var(--pearl); border-color: transparent; color: var(--pearl-ink); }
  #playerModal .btn.primary:hover:not(:disabled) { background: #fff; border-color: transparent; }
  #playerModal select { appearance: none; -webkit-appearance: none; background: rgba(23,26,34,.88) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12'%3E%3Cpath d='M3 4.5 6 7.5 9 4.5' fill='none' stroke='%23e5e7eb' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E") no-repeat right 10px center; color: var(--p-text); border-color: var(--over-video-edge); min-height: 34px; width: auto; max-width: 220px; padding: 0 28px 0 12px; font-size: 13.5px; font-weight: 600; text-overflow: ellipsis; cursor: pointer; }
  #playerModal select[hidden] { display: none; }
  #playerModal select:hover:not(:disabled) { background-color: rgba(34,39,52,.94); }
  .p-top { position: absolute; z-index: 2; top: 0; left: 0; right: 0; display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 16px 22px 32px; background: linear-gradient(180deg,rgba(0,0,0,.82),transparent); transition: opacity .2s; }
  .p-head { min-width: 0; flex: 1; }
  .p-title { font-size: 18px; font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .p-subline { display: flex; align-items: center; gap: 7px; margin-top: 2px; font-size: 12.5px; color: var(--p-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .p-subline[hidden] { display: none; }
  .p-subline .p-src-badge { padding: 1px 7px; border-radius: var(--r-pill); background: rgba(255,255,255,.11); color: var(--p-text); font-size: 11px; font-weight: 600; flex: none; }
  .p-file-info { width: fit-content; font-size: 12px; color: var(--p-dim); font-variant-numeric: tabular-nums; }
  .p-file-info summary { cursor: pointer; }
  .p-stage { position: relative; flex: 1; min-height: 0; display: flex; align-items: center; justify-content: center; background: #000; overflow: hidden; cursor: pointer; }
  #pBackdrop { position: absolute; inset: -32px; background: center / cover no-repeat; filter: blur(28px) brightness(.36); transform: scale(1.06); opacity: 0; transition: opacity .35s ease; pointer-events: none; }
  #pBackdrop.vis { opacity: 1; }
  #pVideo, #pGlCanvas, #pCanvas { position: relative; z-index: 1; max-width: 100%; max-height: 100%; width: 100%; height: 100%; object-fit: contain; display: none; }
  #pDoviCanvas, #pDoviHdrCanvas { position: absolute; z-index: 1; inset: 0; width: 100%; height: 100%; object-fit: contain; display: none; pointer-events: none; }
  #pSubCanvas { position: absolute; z-index: 2; inset: 0; width: 100%; height: 100%; object-fit: contain; pointer-events: none; }
  #pSubText { position: absolute; z-index: 2; left: 8%; right: 8%; bottom: 13%; text-align: center; font-size: clamp(16px, 2.2vw, 28px); font-weight: 600; color: var(--on-media); text-shadow: 0 2px 6px #000, 0 0 3px #000, 1px 1px 0 #000, -1px -1px 0 #000; white-space: pre-wrap; pointer-events: none; }
  @keyframes pSpin { to { transform: rotate(360deg); } }
  #pStatus { position: absolute; z-index: 3; display: inline-flex; align-items: center; gap: 10px; padding: 10px 18px; border-radius: 999px; background: rgba(16,18,24,.84); backdrop-filter: blur(14px); border: 1px solid var(--over-video-edge); box-shadow: 0 12px 32px rgba(0,0,0,.55); font-size: 13px; font-weight: 500; color: var(--p-text); pointer-events: none; }
  #pStatus:not(.err)::before { content: ''; width: 14px; height: 14px; border-radius: 50%; border: 2px solid var(--over-video-edge); border-top-color: var(--brand); animation: pSpin .7s linear infinite; flex-shrink: 0; }
  #pStatus.err { border-color: rgba(255,95,95,.45); border-radius: var(--r-control); }
  #pSkipPrompt, #pUpNext { position: absolute; right: 22px; bottom: 108px; display: inline-flex; align-items: center; pointer-events: auto; backdrop-filter: blur(14px); border: 1px solid var(--over-video-edge); box-shadow: 0 12px 32px rgba(0,0,0,.58); color: var(--p-text); transition: bottom .2s ease; }
  #pSkipPrompt { z-index: 4; gap: 6px; padding: 5px 6px 5px 7px; border-radius: 999px; background: rgba(16,18,24,.88); }
  #pUpNext { z-index: 5; gap: 10px; max-width: min(520px, calc(100% - 44px)); padding: 10px 14px; border-radius: 14px; background: rgba(16,18,24,.92); font-size: 13.5px; font-weight: 500; }
  #pSkipPrompt[hidden], #pUpNext[hidden] { display: none; }
  #pAudioUnlockBtn { position: absolute; z-index: 4; top: 72px; left: 50%; transform: translateX(-50%); border-radius: 999px; box-shadow: 0 12px 32px rgba(0,0,0,.58); pointer-events: auto; }
  #pAudioUnlockBtn[hidden] { display: none; }
  #playerModal.chrome-hidden #pSkipPrompt { bottom: 28px; }
  .p-up-next-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  #pSkipPrompt .btn, #pUpNext .btn { min-height: 32px; padding: 0 12px; font-size: 13px; white-space: nowrap; }
  #pSkipPrompt .p-skip-act { border-radius: 999px; }
  #pSkipPrompt .p-skip-dismiss { width: 30px; min-width: 30px; padding: 0; border-radius: 50%; font-size: 16px; line-height: 1; }
  .p-bar { position: absolute; z-index: 2; bottom: 0; left: 0; right: 0; padding: 32px 20px 16px; background: linear-gradient(0deg,rgba(0,0,0,.88),rgba(0,0,0,.60) 52%,transparent); transition: opacity .2s; }
  .p-bar .row { justify-content: space-between; }
  .p-bar .row .row { justify-content: flex-start; }
  #pSeek { width: 100%; accent-color: var(--brand); padding: 0; cursor: pointer; }
  /* Chapters: gaps cut the seek bar at chapter starts; Now card, filmstrip, and See all sheet sit above it. */
  .p-seek-wrap { position: relative; }
  .p-seek-segs { position: absolute; inset: 0; pointer-events: none; overflow: hidden; }
  .p-seek-segs span { position: absolute; top: 50%; width: 2px; height: 5px; margin: -2.5px 0 0 -1px; background: rgba(0,0,0,.62); border-radius: 1px; }
  .p-chapters { display: grid; grid-template-columns: minmax(220px, 300px) minmax(0, 1fr); gap: var(--s3); margin-bottom: var(--s3); color: var(--on-media); }
  .p-ch-now { display: grid; grid-template-columns: 112px minmax(0,1fr) auto; gap: var(--s2) var(--s3); align-items: center; padding: var(--s2); border-radius: var(--r-card); background: color-mix(in srgb, var(--p-surface) 78%, transparent); border: 1px solid var(--over-video-edge); }
  .p-ch-pill { display: inline-block; font-size: 11px; font-weight: 700; letter-spacing: .04em; padding: 2px 8px; border-radius: var(--r-pill); background: var(--pearl); color: var(--pearl-ink); }
  .p-ch-title { font-size: 13px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .p-ch-sub { font-size: 12px; color: var(--on-media-dim); font-variant-numeric: tabular-nums; }
  .p-ch-next { display: flex; flex-direction: column; align-items: center; gap: 2px; font-size: 12px; color: var(--on-media-dim); background: none; border: 0; cursor: pointer; }
  .p-ch-next b { color: var(--on-media); font-variant-numeric: tabular-nums; }
  .p-ch-prog { height: 3px; border-radius: 2px; background: var(--on-media-line); overflow: hidden; }
  .p-ch-prog i { display: block; height: 100%; background: var(--brand); }
  .p-ch-strip { display: flex; gap: var(--s2); overflow-x: auto; scrollbar-width: thin; padding-bottom: 2px; align-items: stretch; }
  .p-ch-card { flex: 0 0 148px; display: flex; flex-direction: column; gap: 4px; padding: 0; border: 0; background: none; color: inherit; text-align: left; cursor: pointer; border-radius: var(--r-control); }
  .p-ch-card:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
  .p-ch-card.cur .p-ch-frame { box-shadow: 0 0 0 2px var(--pearl); }
  .p-ch-card.done { opacity: .62; }
  .p-ch-card .p-ch-title { font-size: 12px; }
  .p-ch-frame { position: relative; aspect-ratio: 16 / 9; border-radius: var(--r-control); overflow: hidden; background: color-mix(in srgb, var(--brand) 22%, var(--surface)); background-repeat: no-repeat; }
  .p-ch-frame .p-ch-num { position: absolute; inset: 0; display: grid; place-items: center; font-size: 22px; font-weight: 800; color: var(--on-media-dim); }
  .p-ch-frame .p-ch-at { position: absolute; left: 4px; bottom: 4px; font-size: 11px; font-weight: 600; padding: 1px 5px; border-radius: 6px; background: rgba(0,0,0,.72); font-variant-numeric: tabular-nums; }
  .p-ch-frame .p-ch-check { position: absolute; right: 4px; top: 4px; width: 18px; height: 18px; border-radius: 50%; display: grid; place-items: center; font-size: 11px; font-weight: 800; background: var(--ok); color: var(--pearl-ink); }
  .p-ch-tag { font-size: 10px; font-weight: 700; padding: 1px 6px; border-radius: var(--r-pill); border: 1px solid var(--over-video-edge); color: var(--on-media-dim); margin-left: 4px; }
  .p-ch-all { align-self: center; }
  .p-chapter-sheet { position: absolute; z-index: 4; top: 0; right: 0; bottom: 0; width: min(420px, 100%); display: flex; flex-direction: column; gap: var(--s2); padding: var(--s4); background: color-mix(in srgb, var(--p-surface) 96%, transparent); border-left: 1px solid var(--over-video-edge); color: var(--on-media); overflow-y: auto; }
  .p-chapter-sheet header { display: flex; justify-content: space-between; align-items: center; gap: var(--s2); }
  .p-chapter-sheet h3 { margin: 0; font-size: 15px; }
  .p-cs-row { display: grid; grid-template-columns: 96px minmax(0,1fr); gap: var(--s3); align-items: center; padding: var(--s2); border-radius: var(--r-card); border: 0; background: none; color: inherit; text-align: left; cursor: pointer; }
  .p-cs-row:hover { background: rgba(255,255,255,.06); }
  .p-cs-row.cur { background: var(--brand-soft); box-shadow: inset 0 0 0 1px var(--brand); }
  .p-cs-row.done { opacity: .62; }
  .p-cs-len { height: 3px; margin-top: 4px; border-radius: 2px; background: var(--on-media-line); }
  .p-cs-len i { display: block; height: 100%; border-radius: 2px; background: var(--on-media-dim); }
  .p-cs-fold { display: flex; justify-content: space-between; align-items: center; padding: var(--s2); border-radius: var(--r-card); border: 1px dashed var(--over-video-edge); font-size: 13px; color: var(--on-media-dim); }
  .clock { font-variant-numeric: tabular-nums; font-size: 12.5px; color: var(--p-dim); min-width: 96px; }
  #playerModal.chrome-hidden .p-top, #playerModal.chrome-hidden .p-bar { opacity: 0; pointer-events: none; }
  /* Music: a dock above the room links and a full view of the same track and list. */
  :root { --np-h: 72px; --np-band: 22px; }
  .np { position: fixed; inset: auto 0 var(--nav-h); height: calc(var(--np-h) + var(--np-band)); z-index: 30; display: grid; grid-template-columns: minmax(0,1fr) auto minmax(0,1fr); align-items: center; gap: 16px; padding: calc(6px + var(--np-band)) clamp(16px,3vw,48px) 4px; background: color-mix(in srgb, var(--surface) 88%, transparent); backdrop-filter: blur(20px); border-top: 1px solid var(--float-edge); box-shadow: 0 -10px 36px rgba(0,0,0,.42); }
  body.np-on main { padding-bottom: calc(var(--np-h) + var(--np-band) + var(--nav-h) + 36px); }
  body.np-on #toast, body.np-on #castBar { bottom: calc(var(--np-h) + var(--np-band) + var(--nav-h) + 12px); }
  body.np-on #playerModal.mini { bottom: calc(var(--np-h) + var(--np-band) + var(--nav-h) + 12px); }
  .np-progress { position: absolute; inset: calc(-1 * var(--np-band)) 0 auto; height: 44px; display: flex; align-items: center; }
  .np-progress::before, .np-progress::after { content: ''; position: absolute; left: 0; right: 0; top: 21px; height: 3px; pointer-events: none; background: var(--line); }
  .np-progress::after { background: var(--brand); transform: scaleX(var(--played,0)); transform-origin: left; }
  #npSeek { z-index: 1; appearance: none; width: 100%; height: 44px; margin: 0; padding: 0; background: transparent; cursor: pointer; accent-color: var(--brand); }
  #npSeek::-webkit-slider-runnable-track { height: 3px; background: transparent; }
  #npSeek::-webkit-slider-thumb { appearance: none; width: 10px; height: 10px; border-radius: 50%; margin-top: -4px; background: var(--ring); opacity: 0; }
  #npSeek:hover::-webkit-slider-thumb, #npSeek:focus-visible::-webkit-slider-thumb { opacity: 1; }
  .np-info, .np-ctl, .np-centre, .np-side, .np-vol, .nq-head, .fp-times { display: flex; align-items: center; }
  .np-info { min-width: 0; gap: 12px; }
  .np-art { position: relative; display: block; flex: none; width: 46px; height: 46px; border-radius: 6px; overflow: hidden; box-shadow: var(--frame-optical); }
  .np-art:hover { filter: brightness(1.08); }
  .np-art .sleeve, .fp-art .sleeve { width: 100%; height: 100%; border-radius: inherit; box-shadow: none; }
  .np-art .sleeve::after, .fp-art .sleeve::after { display: none; }
  .np-art .sleeve-mono { font-size: 18px; }
  .np-text, .fp-caption, .fp-record, .fp-list { min-width: 0; }
  .np-title, .np-sub { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .np-title, .music-link, .np-sub a, .np-action { color: inherit; text-decoration: none; }
  .np-title { font-weight: 650; }
  .music-link[href]:hover, .np-title:hover, .np-sub a:hover, .np-action:hover { text-decoration: underline; }
  .np-sub, .np-times, .np-action, .np-vol, .fp-times, .fp-eyebrow, .nq-dur, .nq-num { color: var(--dim); font-size: 13px; }
  .np-sub.bad { color: var(--bad); }
  .np-centre { flex-direction: column; }
  .np-times, .fp-times, .nq-dur { font-variant-numeric: tabular-nums; }
  .np-times { font-size: 11px; }
  .np-ctl, .np-vol { gap: 6px; }
  .np-btn { width: 40px; height: 40px; display: inline-flex; flex: none; justify-content: center; align-items: center; border: 0; border-radius: 50%; color: var(--text); background: transparent; cursor: pointer; }
  .np-btn:hover:not(:disabled) { background: var(--raised); }
  .np-btn[aria-pressed=true] { color: var(--ring); }
  .np-btn:disabled { opacity: .4; cursor: default; }
  .np-btn.np-play { background: var(--pearl); color: var(--pearl-ink); }
  .np-btn.np-play:hover:not(:disabled) { background: #fff; }
  .np-btn svg, .track-play svg { width: 20px; height: 20px; fill: currentColor; }
  .i-pause, .on > .i-play { display: none; }
  .on > .i-pause { display: block; }
  .btn-ic { display: inline-flex; }
  .btn-ic svg { width: 16px; height: 16px; fill: currentColor; }
  .np-side { justify-content: end; gap: 6px; }
  .np-action { padding: 8px; white-space: nowrap; }
  #npQText { display: block; font-size: 11px; text-align: center; }
  .np-vol input { width: 68px; padding: 0; accent-color: var(--text); }
  .fp-close { margin: 0 0 16px; }
  .fp-layout { display: grid; grid-template-columns: minmax(240px, min(34%,420px)) minmax(0,1fr); gap: clamp(24px,5vw,72px); }
  .fp-record { align-self: start; }
  .fp-art { position: relative; aspect-ratio: 1; width: 100%; max-width: 480px; overflow: hidden; border-radius: var(--r-control); box-shadow: var(--frame-optical); }
  .fp-art .sleeve-mono { font-size: clamp(32px,9vw,120px); }
  .fp-caption { margin: 16px 0; }
  .fp-caption h2, .fp-head h2 { margin: 4px 0; line-height: 1.15; overflow-wrap: anywhere; }
  .fp-head h2 { font-size: clamp(26px,4vw,48px); }
  .fp-caption .meta:empty { display: none; }
  #fpSeek { width: 100%; margin: 8px 0 0; accent-color: var(--text); }
  .fp-times { justify-content: space-between; }
  #fpControls { margin: 12px 0; justify-content: center; gap: clamp(4px,1vw,16px); }
  #fpPlay { width: 54px; height: 54px; }
  .nq-head { margin: 20px 0 6px; gap: 8px; flex-wrap: wrap; }
  .nq-head h3 { margin: 0 auto 0 0; }
  .nq-list { list-style: none; margin: 0; padding: 0; }
  .nq-list li { display: flex; align-items: center; border-bottom: 1px solid var(--divider); }
  .nq-list li.now { background: var(--raised); }
  .nq-list li.now .nq-name { color: var(--ring); font-weight: 650; }
  .nq-list li.done { color: var(--dim); }
  .nq-choice { min-width: 0; flex: 1; display: grid; grid-template-columns: 26px minmax(0,1fr) auto; gap: 8px; align-items: center; min-height: 46px; padding: 6px 12px; text-align: left; color: inherit; font: inherit; background: none; border: 0; cursor: pointer; }
  .nq-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .nq-then { padding: 20px 12px 6px; color: var(--dim); font-size: 13px; }
  .nq-remove { margin-right: 4px; font-size: 18px; }
  @media (max-width: 980px) { .np-side .np-vol { display: none; } }
  @media (min-width: 701px) { .fp-record { position: sticky; top: 82px; } }
  @media (max-width: 700px) {
    :root { --np-h: 64px; }
    .np { grid-template-columns: minmax(0,1fr) auto; padding: calc(6px + var(--np-band)) 12px 4px; gap: 6px; }
    .np .np-side, .np-times, #npPrev { display: none; }
    .np-art { width: 44px; height: 44px; }
    .np-ctl .np-btn { width: 44px; height: 44px; }
    body.at-playing .top { display: none; }
    body.at-playing main { padding: 16px 16px calc(24px + env(safe-area-inset-bottom,0px)); }
    .fp-layout { grid-template-columns: minmax(0,1fr); gap: 16px; }
    .fp-record { display: grid; grid-template-columns: minmax(90px,36%) minmax(0,1fr); gap: 12px; align-items: center; }
    .fp-caption { margin: 0; }
    .fp-caption h2 { font-size: 22px; }
    .fp-transport { grid-column: 1 / -1; }
    .fp-times { font-size: 12px; }
    .fp-head { margin-top: 8px; }
    .fp-head h2 { font-size: 22px; }
  }
  .rows .row-item.now { background: var(--brand-soft); border-radius: var(--r-control); padding-left: 10px; padding-right: 10px; }
  .rows .row-item.now + .row-item { border-top-color: transparent; }
  /* A row plays or opens from anywhere in it: one real button spans the row, and the row's own controls sit above it. */
  .row-item { position: relative; }
  .row-hit { position: absolute; inset: 0; z-index: 0; width: 100%; padding: 0; border: 0; border-radius: inherit; background: transparent; cursor: pointer; }
  .row-hit:hover { background: var(--raised); }
  .row-hit:active { background: var(--brand-soft); }
  .row-hit:focus-visible { outline: 2px solid var(--ring); outline-offset: -2px; }
  .row-item > :not(.row-hit) { position: relative; z-index: 1; pointer-events: none; }
  .row-item a, .row-item button:not(.row-hit), .row-item .acts { pointer-events: auto; }
  .row-item .acts > * { pointer-events: auto; }
  .tile:active { box-shadow: inset 0 0 0 2px var(--ring); }
  .rooms a:hover { color: var(--text); background: var(--raised); }
  .row-item.now .label { color: var(--ring); }
  .tag.now { color: var(--ring); background: transparent; border: 1px solid currentColor; margin-left: 8px; vertical-align: 1px; }
  /* Light --ring (the brand violet) on the brand-soft row over the page renders at 4.49:1, below 4.5, so the light theme uses the darker violet
     for the playing row's label, its tag, and its play button with the song title inside it. */
  html[data-theme='light'] .row-item.now .label, html[data-theme='light'] .tag.now, html[data-theme='light'] .rows.tracks .row-item.now .track-play { color: var(--brand-hover); }
  @media (prefers-color-scheme: light) { html[data-theme='system'] .row-item.now .label, html[data-theme='system'] .tag.now, html[data-theme='system'] .rows.tracks .row-item.now .track-play, html:not([data-theme]) .row-item.now .label, html:not([data-theme]) .tag.now, html:not([data-theme]) .rows.tracks .row-item.now .track-play { color: var(--brand-hover); } }
  .track-play { flex: none; width: 36px; height: 36px; padding: 0; border-radius: 50%; border: 1px solid transparent; background: var(--wash); color: var(--text); display: inline-flex; align-items: center; justify-content: center; cursor: pointer; }
  .track-play svg { width: 14px; height: 14px; }
  .track-play:hover { border-color: var(--brand); }
  .row-item.now .track-play { background: var(--brand); border-color: var(--brand); color: var(--on-brand); }
  .pill.busy::before { content: ''; display: inline-block; width: 7px; height: 7px; border-radius: 50%; background: var(--brand); margin-right: 6px; vertical-align: 1px; animation: npPulse 1.2s ease-in-out infinite; }
  @keyframes npPulse { 50% { opacity: .25; } }
  @media (prefers-reduced-motion: reduce) { .pill.busy::before { animation: none; } }
.p-mini-controls, #pMiniRestore { display: none; }
  #playerModal.mini { inset: auto 18px 18px auto; width: min(380px, calc(100vw - 24px)); height: 248px; border-radius: 16px; background: #000; overflow: hidden;
    border: 1px solid var(--float-edge); box-shadow: 0 20px 64px rgba(0,0,0,.78); }
  #playerModal.mini .p-stage { flex: 1; }
  #playerModal.mini .p-top { padding: 10px 12px 24px; background: linear-gradient(180deg,rgba(0,0,0,.72),transparent); }
  #playerModal.mini .p-title { font-size: 13.5px; }
  #playerModal.mini .p-file-info, #playerModal.mini #pRawLink, #playerModal.mini #pFsBtn, #playerModal.mini #pMiniBtn, #playerModal.mini .p-bar > .p-seek-wrap, #playerModal.mini .p-bar > .row, #playerModal.mini .p-chapters, #playerModal.mini .p-chapter-sheet, #playerModal.mini .p-seek-segs { display: none; }
  #playerModal.mini #pMiniRestore, #playerModal.mini .p-mini-controls { display: flex; }
  #playerModal.mini .p-bar { padding: 24px 12px 10px; }
  #playerModal.mini .p-mini-controls { flex-direction: column; gap: 3px; }
  #playerModal.mini .p-mini-controls .row { display: flex; align-items: center; gap: 6px; }
  #playerModal.mini .p-mini-controls .btn { min-height: 30px; padding: 0 8px; font-size: 12px; }
  #playerModal.mini .p-mini-controls .clock { margin-left: auto; min-width: 0; }
  #pMiniSeek { width: 100%; accent-color: var(--brand); cursor: pointer; }
  #playerModal.mini #pSubText { bottom: 25%; font-size: 13px; }
  #playerModal.mini #pSkipPrompt { display: none; }
  #playerModal.mini #pAudioUnlockBtn { top: 44px; font-size: 12px; min-height: 28px; padding: 0 10px; }
  #playerModal.mini #pUpNext { left: 10px; right: 10px; bottom: 56px; padding: 6px 10px; gap: 6px; font-size: 12px; }
  @media (max-width: 650px) {
    #playerModal:not(.mini) .p-top { padding: 10px 12px 25px; }
    #playerModal:not(.mini) .p-bar { padding: 24px 12px 10px; }
    #playerModal:not(.mini) .p-bar .row { gap: 5px; }
    #playerModal:not(.mini) #pRawLink, #playerModal:not(.mini) #pDownloadBtn, #playerModal:not(.mini) #pVol { display: none; }
    #playerModal:not(.mini) .p-bar > .row { flex-wrap: wrap; }
    #playerModal:not(.mini) .p-bar select { max-width: 42vw; }
    .p-chapters { grid-template-columns: minmax(0, 1fr); }
    .p-ch-card { flex-basis: 120px; }
    #playerModal.mini { right: 12px; bottom: calc(12px + var(--nav-h)); }
  }
  /* ==== Music: sleeves, the album grid, artists and track rows ==== */
  .sleeve { position: relative; flex: none; width: 64px; height: 64px; border-radius: 8px; display: flex; align-items: center; justify-content: center; overflow: hidden; color: rgba(255,255,255,.95); box-shadow: var(--frame-optical); }
  .sleeve-mono { font-weight: 800; font-size: 24px; letter-spacing: -0.03em; line-height: 1; text-shadow: 0 2px 12px rgba(0,0,0,.28); }
  .sleeve-img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
  .shelf { display: flex; flex-direction: column; gap: 28px; }
  .shelf > .empty { padding: 24px 0; }
  .album-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(168px, 1fr)); gap: 24px 16px; }
  .album-card { position: relative; display: flex; flex-direction: column; min-width: 0; }
  .album-open { display: flex; flex-direction: column; gap: 2px; min-width: 0; color: inherit; text-decoration: none; }
  .album-open .sleeve { width: 100%; height: auto; aspect-ratio: 1; border-radius: var(--r-card); margin-bottom: 8px; transition: transform var(--t-base) var(--ease), box-shadow var(--t-base) var(--ease); }
  .album-open .sleeve-mono { font-size: 44px; }
  .album-open:hover .sleeve { transform: translateY(-3px); box-shadow: var(--frame-optical), 0 0 0 1px color-mix(in srgb, var(--ring) 45%, transparent); }
  .album-open:focus-visible { outline: 2px solid var(--ring); outline-offset: 4px; border-radius: var(--r-card); }
  .album-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .album-name { font-weight: 600; font-size: 14px; line-height: 1.3; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .album-artist { color: var(--dim); font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  /* Law 1: bare optical framing with no resting corner play badges over artwork. */
  .artist-card { display: flex; flex-direction: column; gap: 2px; min-width: 0; color: inherit; text-decoration: none; }
  .stack { position: relative; display: block; width: 100%; aspect-ratio: 1; margin-bottom: 8px; }
  .stack .sleeve { position: absolute; width: 84%; height: 84%; border-radius: var(--r-card); transition: transform var(--t-base) var(--ease); }
  .stack .sleeve-mono { font-size: 34px; }
  .stack .l0 { left: 0; bottom: 0; z-index: 3; }
  .stack .l1 { left: 8%; bottom: 8%; z-index: 2; opacity: .78; }
  .stack .l2 { left: 16%; bottom: 16%; z-index: 1; opacity: .56; }
  .artist-card:hover .l0 { transform: translateY(-4px); }
  .artist-card:focus-visible { outline: 2px solid var(--ring); outline-offset: 3px; border-radius: var(--r-card); }
  .artist-card:focus-visible .stack { transform: translateY(-4px); }
  .sleeve.xl { width: 100%; height: auto; aspect-ratio: 1; border-radius: var(--r-panel); box-shadow: var(--frame-optical); }
  .sleeve.xl .sleeve-mono { font-size: 84px; }
  .disc-head { font-size: 12px; font-weight: 700; color: var(--dim); margin: 18px 0 6px; }
  .rows.tracks .row-item { gap: 12px; padding: 6px 8px; border-top: 0; border-radius: var(--r-control); cursor: pointer; }
  .rows.tracks .row-item:hover { background: var(--raised); }
  .rows.tracks .row-item.now { background: var(--brand-soft); padding: 6px 8px; }
  .rows.tracks .label { font-weight: 500; font-size: 14.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #detail .rows.tracks .meta { font-size: 12.5px; line-height: 1.4; }
  .rows.tracks .meta:empty { display: none; }
  .rows.tracks .track-play { width: 32px; height: 32px; border: 0; border-radius: 8px; background: transparent; color: var(--dim); font-size: 13.5px; font-variant-numeric: tabular-nums; }
  .rows.tracks .track-play svg { display: none; width: 14px; height: 14px; }
  .rows.tracks .row-item:hover .track-play .tn, .rows.tracks .row-item.now .track-play .tn, .rows.tracks .track-play:focus-visible .tn { display: none; }
  .rows.tracks .row-item:hover .track-play:not(.on) .i-play, .rows.tracks .row-item.now .track-play:not(.on) .i-play, .rows.tracks .track-play:focus-visible:not(.on) .i-play { display: block; }
  .rows.tracks .track-play.on .i-pause { display: block; }
  .rows.tracks .row-item:hover .track-play, .rows.tracks .row-item.now .track-play { color: var(--text); background: transparent; }
  .rows.tracks .row-item.now .track-play { color: var(--ring); }
  /* A track away from its album: the name is the button, and the play sign stands quietly in front of it. */
  .rows.tracks.flat .row-item { display: grid; grid-template-columns: minmax(0, 2.2fr) minmax(0, 1fr) minmax(0, 1.2fr) 36px auto; gap: 12px; align-items: center; padding: 0 8px; }
  .rows.tracks .track-play.flat { width: auto; height: auto; min-height: 42px; justify-content: flex-start; gap: 10px; padding: 0; color: var(--text); font-size: 14.5px; }
  .rows.tracks .track-play.flat svg { flex: none; }
  .rows.tracks.flat .track-play .i-play { display: block; opacity: .5; }
  .rows.tracks.flat .row-item:hover .track-play .i-play, .rows.tracks.flat .row-item.now .track-play .i-play { opacity: 1; }
  .rows.tracks.flat .track-play.on .i-play { display: none; }
  .rows.tracks.flat .track-play.on .i-pause { display: block; }
  .track-name { min-width: 0; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .track-by { color: var(--dim); font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .track-of { color: var(--dim); font-size: 13px; text-decoration: none; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .track-of:hover { color: var(--text); text-decoration: underline; }
  .track-dur { flex: none; min-width: 42px; text-align: right; color: var(--dim); font-size: 13px; font-variant-numeric: tabular-nums; }
  .track-dl { flex: none; width: 32px; height: 32px; display: inline-flex; align-items: center; justify-content: center; border-radius: 8px; color: var(--dim); opacity: 0; transition: opacity var(--t-fast) var(--ease); }
  .track-dl svg { width: 18px; height: 18px; }
  .row-item:hover .track-dl, .track-dl:focus-visible { opacity: 1; }
  .track-dl:hover { color: var(--text); background: var(--surface); }
  @media (hover: none) { .track-dl { opacity: 1; } }
  @media (max-width: 640px) {
    .album-grid { grid-template-columns: repeat(auto-fill, minmax(132px, 1fr)); gap: 18px 10px; }
    .album-open .sleeve-mono { font-size: 34px; }
    .sleeve.xl { border-radius: var(--r-card); }
    .sleeve.xl .sleeve-mono { font-size: 40px; }
    .rows.tracks .row-item { gap: 8px; padding: 6px 4px; }
    .rows.tracks.flat .row-item { grid-template-columns: minmax(0, 1fr) minmax(0, .8fr) 36px auto; padding: 0 4px; }
    .rows.tracks.flat .track-by { display: none; }
  }
  /* Home shows one line of each room: the tiles that do not fit are left out, not wrapped or cut. These rules
     come after every grid they narrow, and name both classes, so neither order nor weight can undo them. */
  .grid.row-grid, .album-grid.row-grid { grid-template-columns: repeat(7, minmax(0, 1fr)); }
  .row-grid > :nth-child(n+8) { display: none; }
  .wide-grid.row-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .wide-grid.row-grid > :nth-child(n+5) { display: none; }
  @media (max-width: 1279px) {
    .grid.row-grid, .album-grid.row-grid { grid-template-columns: repeat(6, minmax(0, 1fr)); }
    .row-grid > :nth-child(n+7) { display: none; }
  }
  @media (max-width: 1023px) {
    .grid.row-grid, .album-grid.row-grid { grid-template-columns: repeat(5, minmax(0, 1fr)); }
    .row-grid > :nth-child(n+6) { display: none; }
    .wide-grid.row-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .wide-grid.row-grid > :nth-child(n+4) { display: none; }
  }
  @media (max-width: 799px) {
    .grid.row-grid, .album-grid.row-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); }
    .row-grid > :nth-child(n+5) { display: none; }
    .wide-grid.row-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .wide-grid.row-grid > :nth-child(n+3) { display: none; }
  }
  /* Narrow: the row scrolls sideways instead, and every tile of it stays. */
  @media (max-width: 640px) {
    .home-row { margin-bottom: 28px; }
    .grid.row-grid, .album-grid.row-grid, .wide-grid.row-grid { grid-template-columns: none; grid-auto-flow: column; grid-auto-columns: 132px; margin: 0 -16px; padding: 0 16px; scroll-padding-left: 16px; overflow-x: auto; scrollbar-width: none; scroll-snap-type: x proximity; }
    .wide-grid.row-grid { grid-auto-columns: 220px; }
    .row-grid::-webkit-scrollbar { display: none; }
    .row-grid > :nth-child(n) { display: flex; scroll-snap-align: start; }
  }
  /* ==== Sources: Soulseek and YouTube search, save and progress ==== */
  .slsk-port { margin-top: 12px; font-size: 13px; color: var(--dim); line-height: 1.45; overflow-wrap: anywhere; }
  .slsk-port.alert { background: var(--raised); border-left: 4px solid var(--warn); border-radius: 8px; padding: 10px 12px; color: var(--text); }
  .slsk-port code { font-size: 12.5px; background: var(--surface); padding: 1px 5px; border-radius: 4px; }
  .meta.wrap { white-space: normal; overflow-wrap: anywhere; }
  .src-jobs { margin-top: 12px; }
  .src-jobs .item.job { align-items: flex-start; }
  .slsk-state { font-size: 13.5px; font-weight: 600; margin-top: 2px; overflow-wrap: anywhere; }
  .slsk-state.ok { color: var(--ok); }
  .slsk-state .what { color: var(--dim); font-weight: 500; }
  .slsk-state.bad { color: var(--bad); }
  .slsk-state.warn { color: var(--warn); }
  .slsk-amount { font-variant-numeric: tabular-nums; }
  .src-jobs .bar-track { height: 5px; }
  .src-jobs .bar-track.wait > div { background: var(--dim); }
  .slsk-fix { color: var(--text); }
  .slsk-fix code { font-size: 12px; background: var(--raised); padding: 1px 5px; border-radius: 4px; }
  .slsk-tools { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; margin: 10px 0; }
  .slsk-tools select { width: auto; min-width: 200px; }
  .slsk-browse h3 { margin: 0; font-size: 17px; overflow-wrap: anywhere; }
  .slsk-head { display: flex; gap: 8px; align-items: flex-start; margin-bottom: 12px; }
  .slsk-head .grow { flex: 1; min-width: 0; }
  .slsk-browse input[type=search] { margin-bottom: 10px; }
  .slsk-wait { display: flex; gap: 10px; align-items: center; color: var(--dim); font-size: 14px; padding: 18px 0; }
  .slsk-spin { width: 16px; height: 16px; flex: none; border: 2px solid var(--wash-hover); border-top-color: var(--brand); border-radius: 50%; animation: slskSpin .8s linear infinite; }
  @keyframes slskSpin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .slsk-spin { animation-duration: 3s; } }
  .item.slsk-folder { flex-direction: column; flex-wrap: nowrap; align-items: stretch; gap: 0; }
  .item.slsk-folder.focus { border-color: var(--brand); }
  .slsk-row { display: flex; gap: 14px; align-items: center; flex-wrap: wrap; }
  .slsk-row .info { flex: 1 1 240px; min-width: 0; }
  .slsk-files { margin-top: 10px; border-top: 1px solid var(--divider); }
  .slsk-file { display: flex; gap: 10px; align-items: center; padding: 8px 2px; border-bottom: 1px solid var(--divider); font-size: 13.5px; cursor: pointer; min-width: 0; }
  .slsk-file:last-child { border-bottom: 0; }
  .slsk-file input { width: 18px; height: 18px; flex: none; margin: 0; accent-color: var(--brand); }
  .slsk-file .grow { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  .slsk-file .meta { margin: 0; flex: none; max-width: 48%; }
  @media (max-width: 640px) {
    .slsk-file { flex-wrap: wrap; }
    .slsk-file .meta { max-width: none; flex-basis: 100%; padding-left: 28px; }
    .slsk-tools select { width: 100%; }
    .src-jobs .item.job { flex-wrap: wrap; }
    .src-jobs .item.job .acts { width: 100%; justify-content: flex-start; }
  }
  .src-in { display: flex; gap: 6px 10px; align-items: center; flex-wrap: wrap; }
  .src-in .chips { margin-top: 0; }
  .chip .st { font-weight: 500; opacity: .85; }
  .chip.setup { border-style: dashed; }
  .chip[aria-disabled='true'] { opacity: .6; cursor: default; }
  .chip .warn-ic { color: var(--warn); }
  .src-summary { display: flex; flex-wrap: wrap; gap: 4px 10px; margin-top: 12px; font-size: 13.5px; color: var(--dim); }
  .src-summary a { color: var(--text); font-weight: 600; text-decoration: underline; text-underline-offset: 3px; min-height: 24px; display: inline-flex; align-items: center; }
  .src-summary a:hover { text-decoration-thickness: 2px; }
  #srcMsg:not(.err) { position: absolute; width: 1px; height: 1px; margin: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  #srcGroups { overflow-anchor: none; }
  .src-summary .sep { opacity: .55; }
  .src-group { margin-top: 22px; }
  .src-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 10px; }
  .src-head h3 { margin: 0; font-size: 16px; display: inline-flex; align-items: baseline; gap: 8px; }
  .src-head h3:focus { outline: none; }
  .src-head h3:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
  .src-head .count { margin-left: auto; color: var(--dim); font-size: 13px; font-variant-numeric: tabular-nums; display: inline-flex; align-items: center; gap: 8px; }
  .src-note { color: var(--dim); font-size: 13px; margin-top: 4px; overflow-wrap: anywhere; display: flex; flex-wrap: wrap; gap: 6px 10px; align-items: center; }
  .src-note .btn { min-height: 32px; padding: 0 12px; font-size: 13px; }
  .src-group > .list { margin-top: 10px; }
  .src-group .msg { display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: center; }
  .src-tag { margin-right: 6px; }
  .src-glyph { width: 40px; height: 40px; flex: none; border-radius: 10px; background: var(--raised); color: var(--dim); display: flex; align-items: center; justify-content: center; }
  .src-glyph svg { width: 20px; height: 20px; }
  .item.src-row { align-items: flex-start; }
  .yt-pick-row { flex: 1 1 320px; min-width: 0; min-height: 72px; display: flex; gap: 12px; align-items: center; cursor: pointer; font-weight: inherit; font-size: inherit; }
  .yt-pick-row > input { width: 20px; height: 20px; flex: none; margin: 0; accent-color: var(--brand); }
  .yt-pick-row .info { flex: 1; min-width: 0; }
  .yt-pick-row .meta { display: block; }
  .yt-pick-row .meta .tag { margin-right: 2px; display: inline-block; margin-bottom: 2px; }
  .yt-thumb { position: relative; border-radius: 8px; }
  .yt-thumb.sm { width: 48px; height: 27px; border-radius: 4px; }
  .yt-ph { width: 0; height: 0; border-left: 16px solid var(--dim); border-top: 10px solid transparent; border-bottom: 10px solid transparent; opacity: .7; }
  .yt-thumb.sm .yt-ph { border-left-width: 9px; border-top-width: 6px; border-bottom-width: 6px; }
  .yt-thumb img { z-index: 1; }
  .yt-dur { position: absolute; z-index: 2; right: 4px; bottom: 4px; padding: 1px 5px; border-radius: 4px; background: rgba(0,0,0,.72); color: var(--on-media); font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums; }
  .yt-pick { position: sticky; bottom: calc(12px + var(--nav-h)); z-index: 5; display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: center; margin-top: 12px; padding: 10px 12px; background: var(--card-fill); border: 1px solid var(--float-edge); border-radius: var(--r-card); box-shadow: 0 10px 30px rgba(0,0,0,.25); }
  body.np-on .yt-pick { bottom: calc(var(--np-h) + var(--np-band) + 12px + var(--nav-h)); }
  .yt-pick .grow { flex: 1 1 140px; min-width: 0; font-weight: 600; font-size: 14px; overflow-wrap: anywhere; }
  #ytSaveClose { position: absolute; top: 14px; right: 14px; }
  .yt-save { padding: 22px; }
  .yt-save h3 { font-size: 20px; margin: 0 96px 4px 0; }
  .yt-save h3:focus { outline: none; }
  #ytSaveNote { margin: 12px 0 0; }
  #ytSaveNote div + div { margin-top: 4px; }
  #ytSaveHint { display: block; margin: -6px 0 14px; }
  #ytSaveSub { margin-bottom: 16px; }
  #ytSaveNote { margin-bottom: 16px; }
  .yt-tracks { border: 0; padding: 0; margin: 0 0 6px; min-width: 0; }
  .yt-tracks legend { font-weight: 600; font-size: 14px; padding: 0; margin-bottom: 8px; }
  .yt-tracks ol { list-style: none; margin: 0 0 8px; padding: 0; display: flex; flex-direction: column; gap: 8px; }
  .yt-tracks li { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .yt-tracks .tn { width: 22px; flex: none; text-align: right; color: var(--dim); font-variant-numeric: tabular-nums; font-weight: 600; }
  .yt-tracks li > input { flex: 1 1 200px; width: auto; min-width: 0; }
  .yt-tracks .dur { color: var(--dim); font-size: 13px; font-variant-numeric: tabular-nums; min-width: 36px; }
  .yt-tracks .mv { display: inline-flex; gap: 4px; }
  .ic-btn { width: 32px; height: 32px; padding: 0; border-radius: 8px; border: 1px solid transparent; background: var(--wash); color: var(--text); font: inherit; font-size: 14px; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
  .ic-btn[aria-disabled='true'] { opacity: .4; cursor: default; }
  .yt-tracks .yt-dup { flex-basis: 100%; margin-left: 30px; display: flex; flex-wrap: wrap; gap: 4px 12px; align-items: center; font-size: 13px; color: var(--dim); }
  .yt-tracks .yt-dup[hidden] { display: none; }
  .yt-dup label { display: inline-flex; gap: 6px; align-items: center; color: var(--text); cursor: pointer; }
  .why summary { cursor: pointer; width: max-content; max-width: 100%; }
  .why > div { margin-top: 4px; overflow-wrap: anywhere; }
  .yt-save-acts { position: sticky; bottom: 0; z-index: 2; margin: 12px -22px -22px; padding: 12px 22px 22px; background: var(--surface); }
  .track-alt-del { display: inline-block; margin-top: 2px; padding: 2px 0; border: 0; background: transparent; color: var(--dim); font: inherit; font-size: 12.5px; text-decoration: underline; text-underline-offset: 2px; cursor: pointer; }
  .track-alt-del:hover { color: var(--text); }
  .track-alt-del.armed { color: var(--bad); }
  .empty .btn { margin-top: 12px; }
  .bar-steps { display: flex; gap: 3px; margin-top: 10px; }
  .bar-steps > i { flex: 1; height: 5px; border-radius: 2px; background: var(--raised); }
  .bar-steps > i.done { background: var(--brand); }
  .bar-steps > i.now { background: var(--brand-soft); background-image: linear-gradient(90deg, transparent, var(--brand), transparent); background-size: 200% 100%; animation: srcSheen 1.4s linear infinite; }
  .bar-track.indef { position: relative; }
  .bar-track.indef > div { width: 30%; animation: srcSlide 1.4s ease-in-out infinite; }
  @keyframes srcSheen { from { background-position: 100% 0; } to { background-position: -100% 0; } }
  @keyframes srcSlide { from { transform: translateX(-100%); } to { transform: translateX(340%); } }
  @media (prefers-reduced-motion: reduce) {
    .bar-steps > i.now { animation: none; background: var(--dim); }
    .bar-track.indef > div { animation: none; width: 100%; background: var(--dim); }
  }
  @media (pointer: coarse) {
    .chip { min-height: 44px; }
    .ic-btn { width: 44px; height: 44px; }
    .src-summary a { min-height: 44px; }
  }
  @media (max-width: 640px) {
    .yt-pick .btn { flex: 1; }
    .yt-pick .grow { flex-basis: 100%; }
    .yt-save { padding: 18px 16px; }
    .yt-save-acts { margin: 12px -16px -18px; padding: 12px 16px 18px; }
    .yt-tracks li > input { flex-basis: calc(100% - 30px); }
    .yt-tracks .dur { margin-left: 30px; }
    .yt-tracks .mv { margin-left: auto; }
  }
  /* ==== end Sources ==== */
  /* ==== Delete (DeleteAndSingleMirror) ==== */
  .track-del { flex: none; min-width: 32px; height: 32px; padding: 0 6px; display: inline-flex; align-items: center; justify-content: center; border: 0; border-radius: 8px; background: transparent; color: var(--dim); font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; opacity: 0; transition: opacity var(--t-fast) var(--ease); }
  .track-del svg { width: 18px; height: 18px; }
  .row-item:hover .track-del, .track-del:focus-visible, .track-del.armed { opacity: 1; }
  .track-del:hover { color: var(--text); background: var(--surface); }
  @media (hover: none) { .track-del { opacity: 1; } }
  .btn.armed, .track-del.armed { color: var(--bad); border-color: var(--bad); }
  .del-ask { align-self: center; color: var(--bad); overflow-wrap: anywhere; }
  .slsk-file > label { display: flex; gap: 10px; align-items: center; flex: 1 1 auto; min-width: 0; cursor: pointer; }
  .slsk-file .slsk-one { flex: none; min-height: 32px; padding: 0 10px; font-size: 13px; }
  @media (max-width: 640px) { .slsk-file .meta { order: 2; } }
  /* ==== end Delete ==== */
  /* ==== Sketch sync: Home quick-start cards, geometric posters, Watch views, Tracks table, Network ==== */
  .view-head { display: flex; flex-wrap: wrap; align-items: center; gap: 14px 18px; margin-bottom: 20px; }
  .view-head h2.view-title { margin: 0; font-size: 32px; line-height: 1.08; letter-spacing: -.025em; font-weight: 800; }
  .view-head .view-end { margin-left: auto; display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
  .poster.gen { position: relative; display: flex; flex-direction: column; align-items: flex-start; justify-content: space-between; aspect-ratio: 2 / 3; width: 100%; height: auto; padding: 14px 15px; border-radius: 10px; overflow: hidden; isolation: isolate; color: #f4f5f7; container-type: inline-size; text-align: left; font-size: inherit; background: linear-gradient(165deg, hsl(var(--h, 258) 20% 18%), hsl(var(--h, 258) 18% 9%)); }
  .poster.gen::before { display: none; }
  .poster.gen.v0::before { inset: -18% -42% 44% 22%; border-radius: 50%; background: hsl(calc(var(--h, 258) + 170) 78% 62% / .62); }
  .poster.gen.v1::before { inset: 0; background: repeating-linear-gradient(118deg, transparent 0 16px, hsl(0 0% 100% / .09) 16px 18px); }
  .poster.gen.v2::before { left: -30%; right: -30%; top: 26%; height: 34%; transform: rotate(-16deg); background: hsl(calc(var(--h, 258) + 140) 78% 56% / .62); }
  .poster.gen.v3::before { right: -22%; top: -12%; width: 92%; aspect-ratio: 1; border: 16px solid hsl(calc(var(--h, 258) + 200) 82% 72% / .5); border-radius: 50%; }
  .poster.gen.wide { aspect-ratio: 16 / 9; padding: 12px 14px; }
  .poster.gen.thumb { width: 48px; height: 72px; padding: 4px; border-radius: 8px; }
  .poster.gen.thumb .poster-kind { display: none; }
  .poster.gen.thumb .poster-title { font-size: 9px; -webkit-line-clamp: 3; }
  .poster-kind { font-size: max(9px, 6cqi); font-weight: 700; letter-spacing: .16em; text-transform: uppercase; opacity: .86; }
  .poster-title { font-size: 15cqi; font-weight: 800; line-height: .98; letter-spacing: -.02em; text-transform: uppercase; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 5; overflow: hidden; overflow-wrap: anywhere; text-wrap: balance; }
  .poster.gen.long .poster-title { font-size: 10cqi; -webkit-line-clamp: 6; }
  .poster.gen.wide .poster-kind { font-size: max(9px, 3.4cqi); }
  .poster.gen.wide .poster-title { font-size: 9.5cqi; -webkit-line-clamp: 3; max-width: 82%; }
  .poster.gen.wide.long .poster-title { font-size: 7cqi; }
  .home-pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 18px; margin-bottom: 28px; }
  .home-pair.single { grid-template-columns: 1fr; }
  .home-hero, .watch-hero, .tonight-card { position: relative; overflow: hidden; isolation: isolate; display: flex; flex-direction: column; justify-content: flex-end; gap: 10px; min-height: 256px; padding: 26px 28px; border-radius: 18px; color: #fff; background: linear-gradient(135deg, #15171e 0%, #090a0e 100%); }
  .watch-hero { min-height: 316px; margin-bottom: 22px; }
  .tonight-card { min-height: 240px; padding: 22px 24px; border-radius: 16px; }
  .home-hero::before, .watch-hero::before, .tonight-card::before { display: none; }
  /* ==== Velvet Cinema Stage & Horizontal Curated Discovery Rails ==== */
  .cinema-stage { position: relative; overflow: hidden; isolation: isolate; min-height: 390px; padding: 36px 38px 32px; margin: 0 0 32px; border-radius: 20px; background: #090a0e; color: #f4f5f7; display: flex; flex-direction: column; justify-content: flex-end; gap: 10px; }
  .cinema-stage-bg { position: absolute; inset: 0; z-index: -2; width: 100%; height: 100%; object-fit: cover; object-position: center 22%; transition: opacity .35s var(--ease); }
  .cinema-stage::after { content: ''; position: absolute; inset: 0; z-index: -1; pointer-events: none; background: linear-gradient(90deg, rgba(6,7,10,.94) 0%, rgba(6,7,10,.72) 32%, rgba(6,7,10,.18) 62%, transparent 82%), linear-gradient(180deg, rgba(6,7,10,.35) 0%, transparent 22%, rgba(6,7,10,.25) 55%, rgba(6,7,10,.92) 86%, #06070a 100%); }
  .cinema-stage-body { max-width: 540px; display: flex; flex-direction: column; gap: 8px; }
  .cinema-stage-logo { max-width: min(340px, 78%); max-height: 76px; width: auto; height: auto; object-fit: contain; object-position: left bottom; filter: drop-shadow(0 4px 16px rgba(0,0,0,.85)); display: block; margin-bottom: 4px; }
  .cinema-stage-title { margin: 0; font-size: clamp(28px, 3.6vw, 44px); font-weight: 800; line-height: 1.04; letter-spacing: -.03em; color: #fff; }
  .cinema-stage-facts { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; font-size: 13.5px; font-weight: 500; color: rgba(244,245,247,.78); font-variant-numeric: tabular-nums; }
  .cinema-stage-facts strong { color: #fff; font-weight: 700; }
  .cinema-stage-desc { margin: 2px 0 0; font-size: 14px; line-height: 1.48; color: rgba(244,245,247,.74); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; max-width: 52ch; }
  .cinema-stage-acts { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-top: 8px; }
  .cinema-stage-acts .btn { min-height: 40px; padding: 0 18px; border-radius: 999px; background: rgba(255,255,255,.10); border: 1px solid var(--over-video-edge); color: #fff; backdrop-filter: blur(10px); }
  .cinema-stage-acts .btn:hover { background: rgba(255,255,255,.18); }
  .cinema-stage-acts .btn.primary { background: var(--pearl); color: var(--pearl-ink); border-color: transparent; font-weight: 700; }
  .cinema-stage-acts .btn.primary:hover { background: #fff; }
  .cinema-shelf { margin-bottom: 22px; }
  .cinema-shelf-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin: 0 0 8px; }
  .cinema-shelf-head h2 { margin: 0; font-size: 17px; font-weight: 700; letter-spacing: -.015em; }
  .cinema-shelf-all { border: 0; background: transparent; color: var(--dim); font: inherit; font-size: 12.5px; font-weight: 600; cursor: pointer; padding: 2px 0; }
  .cinema-shelf-all:hover { color: var(--text); }
  .cinema-rail { display: flex; align-items: flex-start; gap: 12px; overflow-x: auto; padding: 2px 2px 4px; scrollbar-width: none; scroll-snap-type: x proximity; }
  .cinema-rail::-webkit-scrollbar { display: none; }
  .cinema-card { flex: 0 0 156px; width: 156px; min-width: 156px; max-width: 156px; display: flex; flex-direction: column; align-items: stretch; gap: 6px; border: 0; padding: 0; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; scroll-snap-align: start; }
  .cinema-card-art { position: relative; display: block; width: 100%; aspect-ratio: 2 / 3; border-radius: 9px; overflow: hidden; background: var(--surface); transition: box-shadow var(--t-fast) var(--ease), transform var(--t-fast) var(--ease); }
  .cinema-card-art > img, .cinema-card-art > .poster { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; display: block; border-radius: 0; margin: 0; }
  .cinema-card:hover .cinema-card-art, .cinema-card:focus-visible .cinema-card-art { box-shadow: 0 0 0 1.5px color-mix(in srgb, var(--text) 92%, transparent); transform: translateY(-2px); }
  .cinema-card:focus-visible { outline: none; }
  .cinema-card-title { display: block; width: 100%; min-width: 0; font-size: 13px; font-weight: 600; line-height: 1.28; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cinema-card-sub { display: block; width: 100%; min-width: 0; font-size: 12px; color: var(--dim); font-variant-numeric: tabular-nums; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cinema-skel { flex: 0 0 156px; width: 156px; min-width: 156px; aspect-ratio: 2 / 3; border-radius: 9px; background: var(--surface); opacity: .6; }
  dialog.sheet.wide-sheet { width: min(820px, calc(100% - 24px)); }
  .cat-hero { position: relative; overflow: hidden; min-height: 240px; margin: -22px -22px 18px; padding: 24px 22px 20px; display: flex; flex-direction: column; justify-content: flex-end; gap: 6px; background: #090a0e; color: #fff; }
  .cat-hero img.bg { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; object-position: center 22%; opacity: .72; }
  .cat-hero::after { content: ''; position: absolute; inset: 0; background: linear-gradient(180deg, rgba(6,7,10,.25) 0%, rgba(6,7,10,.78) 68%, var(--surface) 100%); }
  .cat-hero > :not(img.bg) { position: relative; z-index: 1; }
  .cat-hero h3 { margin: 0; font-size: 26px; font-weight: 800; letter-spacing: -.025em; }
  .cat-meta { font-size: 13px; color: rgba(244,245,247,.78); font-variant-numeric: tabular-nums; }
  .cat-desc { font-size: 14px; line-height: 1.55; color: var(--dim); margin: 0 0 14px; }
  .cat-cast { font-size: 12.5px; color: var(--dim); margin: 0 0 16px; }
  .cat-cast strong { color: var(--text); font-weight: 600; }
  .page-similar { grid-column: 1 / -1; width: 100%; min-width: 0; margin-top: 28px; }
  .cat-similar { margin-top: 22px; padding-top: 16px; width: 100%; min-width: 0; }
  .page-similar .cat-similar { margin-top: 0; padding-top: 22px; }
  .cat-similar-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin: 0 0 12px; }
  .cat-similar-head h3, .cat-similar-head h4 { margin: 0; font-size: 16px; font-weight: 700; letter-spacing: -.015em; color: var(--text); }
  dialog.sheet .cat-similar-head h4 { font-size: 14px; }
  .similar-all-btn { min-height: 34px; padding: 0 14px; font-size: 13px; font-weight: 600; border-radius: var(--r-pill); flex: none; }
  .cat-similar .cinema-card, .cat-similar .cinema-skel { flex: 0 0 132px; width: 132px; min-width: 132px; max-width: 132px; }
  .page-similar .cat-similar .cinema-card, .page-similar .cat-similar .cinema-skel { flex: 0 0 156px; width: 156px; min-width: 156px; max-width: 156px; }
  .shelf-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: 18px 14px; margin-top: 12px; }
  .shelf-grid .cinema-card { flex: none; width: 100%; min-width: 0; max-width: none; }
  .similar-page-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; flex-wrap: wrap; margin: 4px 0 18px; }
  .similar-grid { grid-template-columns: repeat(auto-fill, minmax(156px, 1fr)); gap: 22px 16px; margin-top: 8px; }
  .similar-grid .cinema-skel { flex: none; width: 100%; min-width: 0; max-width: none; }
  .similar-footer { display: flex; flex-direction: column; align-items: center; gap: 12px; padding: 24px 0 12px; }
  .similar-status { color: var(--dim); font-size: 13.5px; font-variant-numeric: tabular-nums; display: flex; align-items: center; gap: 10px; }
  .similar-sentinel { width: 100%; height: 2px; pointer-events: none; }
  @media (max-width: 700px) {
    .cinema-stage { min-height: 290px; padding: 22px 20px 20px; border-radius: 16px; }
    .cinema-card, .cinema-skel, .page-similar .cat-similar .cinema-card, .page-similar .cat-similar .cinema-skel { flex: 0 0 124px; width: 124px; min-width: 124px; max-width: 124px; }
    .similar-grid { grid-template-columns: repeat(auto-fill, minmax(120px, 1fr)); gap: 16px 12px; }
  }
  .home-hero.music::before { display: none; }
  .home-hero::after, .watch-hero::after, .tonight-card::after { content: ''; position: absolute; z-index: -1; inset: 0; pointer-events: none; background: var(--hero-lip), linear-gradient(90deg, rgba(6,7,10,.92) 0%, rgba(6,7,10,.84) 36%, rgba(6,7,10,.46) 62%, transparent 86%), linear-gradient(180deg, rgba(6,7,10,0) 0%, rgba(6,7,10,.02) 12%, rgba(6,7,10,.12) 28%, rgba(6,7,10,.58) 58%, rgba(6,7,10,.86) 82%, var(--hero-end) 100%); }
  .hero-backdrop { position: absolute; z-index: -2; inset: 0; width: 100%; height: 100%; object-fit: cover; pointer-events: none; }
  .hero-logo { max-width: min(320px, 72%); max-height: 76px; width: auto; height: auto; object-fit: contain; object-position: left bottom; filter: drop-shadow(0 2px 10px rgba(0,0,0,.85)); display: block; }
  .hero-logo.dark-ink { filter: brightness(0) invert(1) drop-shadow(0 2px 14px rgba(0,0,0,.72)); }
  .home-hero .eyebrow, .watch-hero .eyebrow, .tonight-card .eyebrow { font-size: 11px; font-weight: 700; letter-spacing: .13em; text-transform: uppercase; color: color-mix(in srgb, var(--pearl) 84%, transparent); }
  .home-hero .hero-title, .watch-hero .hero-title { margin: 0; font-size: clamp(30px, 4.2vw, 56px); font-weight: 800; line-height: .95; letter-spacing: -.03em; text-transform: uppercase; max-width: 15ch; text-wrap: balance; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
  .home-hero .hero-title.long, .watch-hero .hero-title.long { font-size: clamp(22px, 2.8vw, 36px); max-width: 24ch; }
  .tonight-card h3 { margin: 0; font-size: clamp(22px, 2.4vw, 30px); font-weight: 800; line-height: 1.02; letter-spacing: -.025em; text-transform: uppercase; max-width: 18ch; }
  .home-hero .hero-facts, .watch-hero .hero-facts, .tonight-card .hero-facts { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; color: rgb(255 255 255 / .9); font-size: 14.5px; font-weight: 600; }
  .home-hero .meta, .watch-hero .meta, .tonight-card .meta { color: var(--on-media-dim); }
  .hero-saved-dot { display: inline-block; width: 10px; height: 10px; border-radius: 50%; background: var(--ok); flex: none; }
  .hero-saved-dot.away { background: transparent; box-shadow: inset 0 0 0 2px rgb(255 255 255 / .65); }
  .home-hero .hero-prog, .watch-hero .hero-prog, .tonight-card .hero-prog { display: block; width: min(380px, 80%); height: 4px; border-radius: 99px; background: rgb(255 255 255 / .28); overflow: hidden; }
  .home-hero .hero-prog > i, .watch-hero .hero-prog > i, .tonight-card .hero-prog > i { display: block; height: 100%; background: var(--on-media-accent); }
  .home-hero :focus-visible, .watch-hero :focus-visible, .tonight-card :focus-visible { outline-color: var(--on-media-accent); }
  .home-hero .hero-acts, .watch-hero .hero-acts, .tonight-card .hero-acts { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 6px; }
  .home-hero .btn, .watch-hero .btn, .tonight-card .btn { min-height: 44px; padding: 0 20px; border-radius: 12px; background: rgb(255 255 255 / .16); border-color: var(--over-video-edge); color: #fff; backdrop-filter: blur(6px); font-weight: 650; }
  .home-hero .btn:hover:not(:disabled), .watch-hero .btn:hover:not(:disabled), .tonight-card .btn:hover:not(:disabled) { background: rgb(255 255 255 / .26); }
  .home-hero .btn.primary, .watch-hero .btn.primary, .tonight-card .btn.primary { background: var(--pearl); color: var(--pearl-ink); border-color: transparent; }
  .home-hero .btn.primary:hover:not(:disabled), .watch-hero .btn.primary:hover:not(:disabled), .tonight-card .btn.primary:hover:not(:disabled) { background: #fff; }
  .btn .h-ic { width: 17px; height: 17px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; flex: none; }
  .home-collage { position: absolute; z-index: -1; right: 18px; top: 18px; display: grid; grid-template-columns: repeat(2, 84px); gap: 8px; transform: rotate(6deg); opacity: .95; pointer-events: none; }
  .home-collage .sleeve, .home-collage img { width: 84px; height: 84px; border-radius: 10px; object-fit: cover; box-shadow: 0 8px 22px rgb(0 0 0 / .42); }
  .top-acts { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 10px; }
  .top-acts .btn { min-height: 42px; padding: 0 18px; border-radius: 12px; }
  .listen-row { display: flex; align-items: center; gap: 14px; margin-bottom: 20px; }
  .listen-row .count { color: var(--dim); font-size: 13px; font-variant-numeric: tabular-nums; white-space: nowrap; }
  #shuffleAll { min-height: 44px; padding: 0 22px; border-radius: var(--r-pill); }
  @media (max-width: 599.98px) {
    #shuffleAll { flex: 1; min-height: 48px; }
    /* Room for a five-digit count, so the pill keeps its width while the filter changes the number. */
    .listen-row .count { min-width: 90px; text-align: right; }
  }
  .tracks-tbl { border-radius: var(--r-card); background: var(--card-fill); box-shadow: var(--elevation-card, none); overflow: hidden; }
  .tracks-thead, .tracks-trow { display: grid; grid-template-columns: 44px minmax(180px, 2.2fr) minmax(120px, 1.3fr) minmax(120px, 1.3fr) minmax(110px, 1fr) 66px 36px 40px; align-items: center; gap: 8px; padding: 0 12px; }
  .tracks-thead { min-height: 40px; border-bottom: 1px solid var(--divider); color: var(--dim); font-size: 12px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; }
  .tracks-trow { position: relative; min-height: 48px; border-bottom: 1px solid var(--divider); }
  .tracks-trow > :not(.row-hit) { position: relative; z-index: 1; pointer-events: none; }
  .tracks-trow a, .tracks-trow button:not(.row-hit) { pointer-events: auto; }
  .tracks-trow:last-child { border-bottom: 0; }
  .tracks-trow:hover { background: var(--raised); }
  .tracks-trow.is-playing { background: var(--brand-soft); }
  .th-btn { display: inline-flex; align-items: center; gap: 4px; width: 100%; padding: 6px 0; border: 0; background: transparent; color: inherit; font: inherit; font-weight: 700; cursor: pointer; text-align: left; }
  .th-btn:hover { color: var(--text); }
  .th-btn.right, .t-right { justify-content: flex-end; text-align: right; font-variant-numeric: tabular-nums; }
  .t-play-btn { position: relative; z-index: 1; display: inline-flex; align-items: center; gap: 10px; min-width: 0; border: 0; background: transparent; color: var(--text); font: inherit; font-weight: 600; text-align: left; cursor: pointer; padding: 4px 0; }
  .t-play-btn .t-no { width: 28px; flex: none; text-align: right; color: var(--dim); font-variant-numeric: tabular-nums; font-size: 13px; }
  .t-play-btn .t-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .t-cell { position: relative; z-index: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13.5px; color: var(--dim); }
  .t-cell a { color: inherit; text-decoration: none; }
  .t-cell a:hover { color: var(--text); text-decoration: underline; }
  .t-sort-pick { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; }
  .t-sort-pick select { max-width: 240px; }
  .tonight-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; margin-bottom: 24px; }
  .az-bar { display: flex; flex-wrap: wrap; gap: 4px; margin: 18px 0 12px; }
  .az-bar button { min-width: 36px; min-height: 36px; padding: 0 8px; border: 1px solid transparent; border-radius: 10px; background: transparent; color: var(--dim); font: inherit; font-size: 13.5px; font-weight: 700; cursor: pointer; }
  .az-bar button:hover { background: var(--raised); color: var(--text); }
  .az-letter { margin: 16px 0 4px; padding: 0 8px; font-size: 13px; font-weight: 800; color: var(--dim); letter-spacing: .05em; }
  .az-list { columns: 3 260px; column-gap: 24px; }
  .az-row { display: flex; align-items: center; gap: 10px; min-height: 44px; padding: 4px 8px; border-radius: 10px; break-inside: avoid; color: var(--text); text-decoration: none; }
  .az-row:hover { background: var(--raised); }
  .az-swatch { width: 10px; height: 26px; border-radius: 4px; flex: none; background: hsl(var(--h, 258) 60% 48%); }
  .shelf-row { margin-bottom: 26px; }
  .shelf-row h2 { margin: 0 0 10px; font-size: 18px; }
  .shelf-wrap { overflow-x: auto; padding: 14px 14px 12px; border-bottom: 10px solid color-mix(in srgb, var(--text) 13%, var(--bg)); border-radius: 0 0 6px 6px; box-shadow: 0 16px 22px -14px rgb(0 0 0 / .55); }
  .spine-shelf { display: flex; align-items: flex-end; gap: 5px; min-height: 224px; }
  .spine { position: relative; flex: none; width: var(--w, 40px); height: calc(196px + var(--tall, 0) * 1px); padding: 10px 4px 8px; border: 0; border-radius: 5px 5px 2px 2px; background: linear-gradient(90deg, hsl(var(--h, 258) 52% 24%), hsl(var(--h, 258) 60% 42%) 22%, hsl(var(--h, 258) 58% 34%) 78%, hsl(var(--h, 258) 50% 20%)); box-shadow: var(--frame-optical); color: #fff; display: flex; flex-direction: column; align-items: center; justify-content: space-between; cursor: pointer; transition: transform var(--t-fast) var(--ease); transform-origin: 50% 100%; }
  .spine:hover, .spine:focus-visible { transform: translateY(-12px); }
  .spine.mark::after { content: ''; position: absolute; top: 0; right: 5px; width: 8px; height: 20px; background: var(--brand-hover); clip-path: polygon(0 0, 100% 0, 100% 100%, 50% 72%, 0 100%); }
  .spine-top { font-size: 10px; font-weight: 800; opacity: .85; }
  .spine-name { writing-mode: vertical-rl; font-size: 13px; font-weight: 800; letter-spacing: .02em; text-transform: uppercase; max-height: 148px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .spine-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--ok); box-shadow: 0 0 0 2px rgb(0 0 0 / .35); }
  .spine-dot.away { background: transparent; box-shadow: inset 0 0 0 2px rgb(255 255 255 / .65); }
  .cover-card { display: grid; grid-template-columns: 140px minmax(0, 1fr); gap: 18px; align-items: start; margin-top: 10px; }
  .onnow-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; margin-bottom: 20px; }
  .guide { overflow-x: auto; border-radius: var(--r-panel); background: var(--card-fill); box-shadow: var(--elevation-card, none); }
  .guide-in { position: relative; width: max-content; min-width: 100%; padding-bottom: 6px; }
  .guide-times, .guide-row { display: flex; align-items: stretch; }
  .guide-times { border-bottom: 1px solid var(--divider); color: var(--dim); font-size: 12px; font-weight: 700; font-variant-numeric: tabular-nums; padding: 8px 0; }
  .guide-row { border-bottom: 1px solid var(--divider); height: 64px; }
  .guide-row:last-child { border-bottom: 0; }
  .guide-ch { position: sticky; left: 0; z-index: 2; flex: none; width: 112px; padding: 6px 12px; background: var(--raised); display: flex; align-items: center; gap: 8px; font-size: 13px; font-weight: 700; }
  .guide-block { flex: none; margin: 6px 2px; padding: 0 10px; border: 0; border-radius: 10px; background: linear-gradient(120deg, hsl(var(--h, 258) 52% 32%), hsl(calc(var(--h, 258) + 40) 56% 20%)); color: #fff; text-align: left; cursor: pointer; display: flex; flex-direction: column; justify-content: center; gap: 2px; overflow: hidden; }
  .guide-block.now { box-shadow: inset 0 0 0 2px #fff; }
  .guide-block strong, .guide-block small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .guide-block small { opacity: .82; font-size: 11px; }
  .guide-now { position: absolute; top: 0; bottom: 0; width: 2px; background: var(--bad); pointer-events: none; z-index: 3; }
  .net-wrap { margin-bottom: 24px; }
  .net-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 18px; }
  .net-head h2 { margin: 0; font-size: 32px; line-height: 1.08; letter-spacing: -.025em; font-weight: 800; }
  .net-head-right { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
  .net-sub { margin-top: 3px; font-size: 13px; color: var(--dim); font-weight: 500; }
  .net-peers-badge { display: inline-flex; align-items: center; gap: 8px; padding: 6px 12px; border-radius: var(--r-pill); background: var(--raised); font-size: 13px; font-weight: 650; font-variant-numeric: tabular-nums; }
  .net-peers-badge .state-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--ok); flex: none; }
  .net-peers-badge[data-peers='0'] .state-dot { background: var(--dim); }
  .p2p-panel { margin-bottom: 18px; border-radius: var(--r-panel); background: var(--card-fill); box-shadow: var(--elevation-card, none); overflow: hidden; }
  .p2p-kpis { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .p2p-kpi { padding: 14px 18px; min-width: 0; }
  .p2p-k { font-size: 12px; font-weight: 650; color: var(--dim); letter-spacing: .01em; }
  .p2p-v { font-size: 24px; font-weight: 800; letter-spacing: -.02em; font-variant-numeric: tabular-nums; margin: 4px 0 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .p2p-note { font-size: 12.5px; color: var(--dim); font-variant-numeric: tabular-nums; }
  .p2p-mid { display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr); }
  .p2p-block { padding: 14px 18px; min-width: 0; }
  .p2p-row-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 10px; font-size: 12.5px; font-weight: 700; color: var(--dim); }
  .p2p-legends { display: inline-flex; align-items: center; gap: 12px; font-weight: 600; }
  .p2p-leg { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--dim); }
  .p2p-leg i { display: inline-block; width: 8px; height: 8px; border-radius: 50%; flex: none; }
  .p2p-spark { width: 100%; height: 60px; display: block; overflow: visible; }
  .p2p-spark .grid { stroke: var(--raised); stroke-width: 1; }
  .p2p-spark .grid.mid { stroke-dasharray: 3 4; }
  .p2p-spark path.line { fill: none; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
  .p2p-spark path.area { stroke: none; opacity: .14; }
  .p2p-foot { display: flex; justify-content: space-between; gap: 10px; margin-top: 8px; font-size: 12px; color: var(--dim); font-variant-numeric: tabular-nums; }
  .p2p-ratio { font-size: 12px; font-weight: 700; color: var(--text); font-variant-numeric: tabular-nums; padding: 2px 8px; border-radius: var(--r-pill); background: var(--raised); }
  .p2p-bands { padding: 14px 18px 16px; }
  .p2p-band-list { display: grid; gap: 8px; }
  .p2p-band { display: grid; grid-template-columns: 10px 180px minmax(64px, 1fr) 70px 172px 156px; align-items: center; gap: 6px 12px; min-height: 30px; font-size: 13.5px; font-variant-numeric: tabular-nums; }
  .p2p-band.off { color: var(--dim); }
  .p2p-band i.dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; flex: none; }
  .p2p-band-name { display: inline-flex; align-items: center; gap: 6px; min-width: 0; font-weight: 600; }
  .p2p-tag { font-size: 11px; font-weight: 700; padding: 1px 6px; border-radius: var(--r-pill); background: var(--raised); color: var(--dim); }
  .p2p-band-bar { height: 6px; border-radius: var(--r-pill); background: var(--raised); overflow: hidden; }
  .p2p-band-bar i { display: block; height: 100%; border-radius: var(--r-pill); }
  .p2p-band-peers { font-weight: 700; text-align: right; white-space: nowrap; }
  .p2p-band-rate, .p2p-band-bytes { font-size: 12.5px; color: var(--dim); text-align: right; white-space: nowrap; }
  .net-grid { display: grid; grid-template-columns: minmax(0, 1.5fr) minmax(300px, 1fr); gap: 20px; align-items: start; }
  .net-scene { position: relative; min-height: 360px; border-radius: 22px; background: radial-gradient(circle at 50% 42%, color-mix(in srgb, var(--brand) 16%, var(--card-fill)), var(--card-fill) 62%); box-shadow: var(--elevation-card, none); overflow: hidden; }
  .net-canvas, .net-flow { width: 100%; aspect-ratio: 4 / 3; min-height: 360px; display: block; }
  .net-flow text { fill: var(--text); font-size: 14px; font-family: inherit; font-weight: 600; }
  .net-flow text.lbl { fill: var(--dim); font-size: 11px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; }
  .net-flow path.rib { fill: none; opacity: .8; stroke-linecap: butt; }
  .net-flow path.dash { fill: none; stroke: rgba(255,255,255,.5); stroke-width: 2; stroke-dasharray: 3 16; animation: netFlow 1.2s linear infinite; }
  @keyframes netFlow { from { stroke-dashoffset: 19; } to { stroke-dashoffset: 0; } }
  .net-scene-key { position: absolute; left: 14px; top: 12px; display: grid; gap: 4px; font-size: 12px; font-weight: 650; color: var(--text); pointer-events: none; }
  .net-scene-key span { display: inline-flex; align-items: center; gap: 7px; }
  .net-scene-key i, .net-route i { display: inline-block; width: 10px; height: 10px; border-radius: 50%; flex: none; }
  .net-scene-cap { position: absolute; left: 0; right: 0; bottom: 14px; text-align: center; font-size: 13px; font-weight: 600; color: var(--dim); pointer-events: none; }
  @media (min-width: 1101px) { .net-scene-key { display: none; } }
  .net-cards { display: flex; flex-direction: column; gap: 14px; }
  .net-cards .card { margin-bottom: 0; }
  .net-nowpair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
  .net-big { font-size: 26px; font-weight: 800; letter-spacing: -.02em; font-variant-numeric: tabular-nums; margin: 2px 0 6px; white-space: nowrap; }
  .net-spark { width: 100%; height: 34px; display: block; overflow: visible; }
  .net-spark path { fill: none; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
  .c-down { color: var(--brand-hover); }
  .c-up { color: var(--ok); }
  .net-say { font-size: 16px; font-weight: 700; letter-spacing: -.01em; margin-bottom: 10px; }
  .net-meter { display: flex; height: 14px; border-radius: 7px; overflow: hidden; background: var(--raised); }
  .p2p-panel .net-say { font-size: 15px; }
  .p2p-panel .net-meter { height: 12px; border-radius: var(--r-pill); }
  .net-meter .give { background: var(--ok); }
  .net-meter .take { background: var(--brand-hover); }
  .net-meter-key { display: flex; justify-content: space-between; gap: 10px; margin-top: 8px; font-size: 13px; font-weight: 650; font-variant-numeric: tabular-nums; }
  .net-route { display: grid; grid-template-columns: 14px minmax(0, 1fr) auto auto; align-items: center; gap: 4px 12px; min-height: 30px; font-size: 14px; font-variant-numeric: tabular-nums; }
  .net-route.off { color: var(--dim); opacity: .75; }
  .net-route .rate { color: var(--dim); font-size: 13px; font-variant-numeric: tabular-nums; }
  @media (prefers-reduced-motion: reduce) { .net-flow path.dash { animation: none; } }
  @media (max-width: 1100px) { .net-grid { grid-template-columns: 1fr; } }
  @media (max-width: 820px) {
    .p2p-kpis, .p2p-mid { grid-template-columns: 1fr; }
    .p2p-band { grid-template-columns: 10px minmax(0, 1fr) auto; }
    .p2p-band-bar, .p2p-band-bytes { display: none; }
    .p2p-band-rate { grid-column: 2 / -1; text-align: left; }
  }
  @media (max-width: 900px) { .home-pair, .tonight-grid, .onnow-grid { grid-template-columns: 1fr; } .az-list { columns: 1; } }
  @media (max-width: 700px) {
    .home-hero, .watch-hero { padding: 20px; min-height: 200px; border-radius: 18px; }
    .home-hero::after, .watch-hero::after, .tonight-card::after { background: var(--hero-lip), linear-gradient(90deg, rgba(6,7,10,.82) 0%, rgba(6,7,10,.64) 60%, rgba(6,7,10,.44) 100%), linear-gradient(180deg, rgba(6,7,10,.56) 0%, rgba(6,7,10,.64) 38%, rgba(6,7,10,.78) 68%, rgba(6,7,10,.90) 86%, var(--hero-end) 100%); }
    .home-collage { grid-template-columns: repeat(2, 58px); gap: 6px; right: 12px; top: 12px; }
    .home-collage .sleeve, .home-collage img { width: 58px; height: 58px; }
    .tracks-thead { display: none; }
    .tracks-trow { grid-template-columns: minmax(0, 1fr) 36px 44px; padding: 6px 10px; }
    .tracks-trow .c-hide-sm { display: none; }
    .cover-card { grid-template-columns: 1fr; }
  }
  /* ==== end Sketch sync ==== */
  /* ==== Socratic Craft: Optical Frame (Law 1), Liked Songs & Hearts, Calm Provenance, The Porch, Signal-Weave Scrubber ==== */
  :root { --frame-optical: inset 0 0 0 1px var(--art-edge); }
  /* Artwork edge: a 1px var(--art-edge) ring drawn above full-bleed artwork images, in dark and light. */
  .sleeve::after, .wide-art::after, .np-art::after, .fp-art::after, .porch-art::after, .liked-pin-art::after {
    content: ''; position: absolute; inset: 0; border-radius: inherit; pointer-events: none; z-index: 2; box-shadow: var(--frame-optical);
  }
  img.poster { outline: 1px solid var(--art-edge); outline-offset: -1px; }
  .poster.gen { box-shadow: var(--frame-optical); }
  .title-page .page-art .poster { box-shadow: var(--frame-optical); }
  /* 1-tap tactile Heart button everywhere */
  .heart-btn { flex: none; width: 34px; height: 34px; padding: 0; border: 0; border-radius: 50%; background: transparent; color: var(--dim); display: inline-flex; align-items: center; justify-content: center; cursor: pointer; transition: color var(--t-fast) var(--ease), transform var(--t-fast) var(--ease), background var(--t-fast) var(--ease), opacity var(--t-fast) var(--ease); }
  .heart-btn svg { width: 18px; height: 18px; display: block; fill: none; stroke: currentColor; stroke-width: 1.9; stroke-linecap: round; stroke-linejoin: round; transition: transform var(--t-fast) var(--ease), fill var(--t-fast) var(--ease), stroke var(--t-fast) var(--ease); }
  .heart-btn:hover { color: var(--text); background: color-mix(in srgb, var(--text) 8%, transparent); }
  .heart-btn:active { transform: scale(.88); }
  .heart-btn[aria-pressed='true'] { color: var(--brand); }
  .heart-btn[aria-pressed='true'] svg { fill: var(--brand); stroke: var(--brand); }
  .heart-btn.pop svg { animation: heartPop 220ms var(--ease); }
  @keyframes heartPop { 0% { transform: scale(1); } 45% { transform: scale(1.28); } 100% { transform: scale(1); } }
  @media (prefers-reduced-motion: reduce) { .heart-btn.pop svg { animation: none; } }
  .rows.tracks .heart-btn, .tracks-trow .heart-btn { opacity: .55; }
  .rows.tracks .row-item:hover .heart-btn, .tracks-trow:hover .heart-btn, .heart-btn:focus-visible, .heart-btn[aria-pressed='true'] { opacity: 1; }
  @media (hover: none) { .rows.tracks .heart-btn, .tracks-trow .heart-btn { opacity: 1; } }
  .np-info .heart-btn { width: 36px; height: 36px; margin-left: 2px; }
  .fp-title-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; }
  .fp-title-row h2 { flex: 1; min-width: 0; }
  .fp-title-row .heart-btn { width: 40px; height: 40px; margin-top: 2px; }
  /* Non-blocking Undo toast */
  #toast.has-act { display: inline-flex; align-items: center; gap: 12px; }
  /* The toast inverts the theme (its background is var(--text)), so its action needs a violet that reads on that background. */
  .toast-act { border: 0; background: transparent; color: #6d28d9; font: inherit; font-weight: 700; padding: 2px 6px; border-radius: 6px; cursor: pointer; }
  html[data-theme='light'] .toast-act { color: #c4b5fd; }
  @media (prefers-color-scheme: light) { html[data-theme='system'] .toast-act, html:not([data-theme]) .toast-act { color: #c4b5fd; } }
  .toast-act:hover { text-decoration: underline; }
  /* Pinned Liked Songs tile on Home */
  .home-pinned { margin-bottom: 32px; }
  .liked-pin { display: flex; align-items: center; gap: 14px; max-width: 440px; padding: 10px 14px 10px 10px; border-radius: var(--r-card); background: var(--card-fill); box-shadow: var(--elevation-card, none); transition: background var(--t-fast) var(--ease); }
  .liked-pin:hover { background: var(--card-step); }
  .liked-pin-link { flex: 1; min-width: 0; display: flex; align-items: center; gap: 14px; color: inherit; text-decoration: none; }
  .liked-pin-art { position: relative; flex: none; width: 52px; height: 52px; border-radius: 10px; overflow: hidden; display: flex; align-items: center; justify-content: center; background: linear-gradient(145deg, color-mix(in srgb, var(--brand) 88%, #fff 12%), color-mix(in srgb, var(--brand) 42%, #0a0b12)); color: #fff; }
  .liked-pin-art svg { width: 24px; height: 24px; fill: currentColor; }
  .liked-pin-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
  .liked-pin-title { font-weight: 700; font-size: 15px; line-height: 1.25; }
  .liked-pin-sub { color: var(--dim); font-size: 12.5px; font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .liked-pin-play { flex: none; width: 38px; height: 38px; padding: 0; border-radius: 50%; border: 0; background: var(--pearl); color: var(--pearl-ink); display: inline-flex; align-items: center; justify-content: center; cursor: pointer; transition: transform var(--t-fast) var(--ease), background var(--t-fast) var(--ease); }
  .liked-pin-play:hover { background: #fff; }
  .liked-pin-play:active { transform: scale(.94); }
  .liked-pin-play svg { width: 16px; height: 16px; fill: currentColor; }
  /* Calm Provenance Truth Line & 3-row disclosure panel (Wave 1 #1) */
  .prov-wrap { margin: 2px 0 6px; }
  .prov-trigger { display: inline-flex; align-items: center; gap: 6px; min-height: 40px; padding: 4px 0; border: 0; background: transparent; color: var(--dim); font: inherit; font-size: 12.5px; font-weight: 500; font-variant-numeric: tabular-nums; cursor: pointer; text-align: left; transition: color var(--t-fast) var(--ease); }
  .prov-trigger:hover { color: var(--text); }
  .prov-chev { display: inline-block; font-size: 11px; transition: transform var(--t-fast) var(--ease); opacity: .78; }
  .prov-trigger[aria-expanded='true'] .prov-chev { transform: rotate(180deg); }
  .prov-panel { margin: 2px 0 8px; padding: 10px 14px; border-radius: var(--r-control); background: var(--card-fill); box-shadow: var(--elevation-card, none); display: flex; flex-direction: column; gap: 6px; max-width: 520px; }
  .prov-row { display: flex; justify-content: space-between; align-items: baseline; gap: 16px; font-size: 12.5px; line-height: 1.4; }
  .prov-row .pk { color: var(--dim); flex: none; }
  .prov-row .pv { color: var(--text); font-weight: 500; text-align: right; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
  /* The Porch: From people you follow (Wave 2 #4) */
  .home-porch { margin-bottom: 36px; }
  .porch-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 14px; }
  .porch-slot { display: flex; align-items: center; gap: 14px; padding: 12px 14px; border-radius: var(--r-card); background: var(--card-fill); box-shadow: var(--elevation-card, none); color: inherit; text-decoration: none; min-width: 0; transition: background var(--t-fast) var(--ease), transform var(--t-fast) var(--ease); }
  .porch-slot:hover { background: var(--card-step); transform: translateY(-2px); }
  .porch-slot:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
  .porch-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
  .porch-who { display: inline-flex; align-items: center; gap: 7px; font-size: 12px; font-weight: 700; color: var(--dim); letter-spacing: .01em; }
  .porch-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; background: hsl(var(--hue, 258) 65% 60%); }
  .porch-title { font-weight: 650; font-size: 15px; line-height: 1.25; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .porch-meta { color: var(--dim); font-size: 12.5px; font-variant-numeric: tabular-nums; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .porch-art { position: relative; flex: none; width: 96px; height: 84px; border-radius: 10px; overflow: hidden; display: flex; align-items: center; justify-content: center; background: var(--raised); }
  .porch-art > .sleeve { width: 84px; height: 84px; border-radius: 8px; }
  .porch-art > .sleeve .sleeve-mono { font-size: 28px; }
  .porch-art > img.poster, .porch-art > .poster.gen { width: 56px; height: 84px; border-radius: 6px; padding: 6px; }
  .porch-art > .wide-art { width: 96px; height: 54px; border-radius: 6px; }
  .porch-art > .sleeve::after, .porch-art > .wide-art::after { display: none; }
  @media (max-width: 640px) {
    .porch-grid { grid-template-columns: 1fr; gap: 10px; }
  }
  /* Signal-Weave Scrubber & Floating Time Loupe (Wave 1 #2) */
  .np-progress { --played: 0; --buffered: 0; }
  /* The buffered part must differ from the unbuffered --line rail by 3:1 (non-text): 3.37:1 dark, 3.38:1 light. */
  .np-progress .scrub-buf, .fp-progress .scrub-buf { position: absolute; left: 0; right: 0; top: 21px; height: 3px; pointer-events: none; background: rgba(234, 230, 221, 0.42); transform: scaleX(var(--buffered, 0)); transform-origin: left; border-radius: 2px; }
  html[data-theme='light'] .np-progress .scrub-buf, html[data-theme='light'] .fp-progress .scrub-buf { background: rgba(13, 16, 22, 0.5); }
  @media (prefers-color-scheme: light) { html[data-theme='system'] .np-progress .scrub-buf, html[data-theme='system'] .fp-progress .scrub-buf, html:not([data-theme]) .np-progress .scrub-buf, html:not([data-theme]) .fp-progress .scrub-buf { background: rgba(13, 16, 22, 0.5); } }
  .fp-progress { position: relative; height: 44px; display: flex; align-items: center; margin: 4px 0 -8px; --played: 0; --buffered: 0; }
  .fp-progress::before, .fp-progress::after { content: ''; position: absolute; left: 0; right: 0; top: 21px; height: 3px; pointer-events: none; background: var(--line); border-radius: 2px; }
  .fp-progress::after { background: var(--brand); transform: scaleX(var(--played, 0)); transform-origin: left; }
  #fpSeek { position: relative; z-index: 1; appearance: none; width: 100%; height: 44px; margin: 0; padding: 0; background: transparent; cursor: pointer; accent-color: var(--brand); touch-action: none; }
  #npSeek { touch-action: none; }
  #fpSeek::-webkit-slider-runnable-track { height: 3px; background: transparent; }
  #fpSeek::-webkit-slider-thumb { appearance: none; width: 12px; height: 12px; border-radius: 50%; margin-top: -4.5px; background: var(--pearl); box-shadow: 0 0 0 2px var(--bg); opacity: 0; transition: opacity var(--t-fast) var(--ease); }
  #fpSeek:hover::-webkit-slider-thumb, #fpSeek:focus-visible::-webkit-slider-thumb, .fp-progress.scrubbing #fpSeek::-webkit-slider-thumb { opacity: 1; }
  .np-progress.scrubbing #npSeek::-webkit-slider-thumb { opacity: 1; }
  .scrub-loupe { position: absolute; bottom: calc(100% + 4px); left: var(--loupe-x, 50%); transform: translateX(-50%); z-index: 40; padding: 5px 10px; border-radius: var(--r-pill); background: var(--pearl); color: var(--pearl-ink); font-size: 12px; font-weight: 700; font-variant-numeric: tabular-nums; letter-spacing: .01em; white-space: nowrap; pointer-events: none; box-shadow: 0 6px 18px rgba(0,0,0,.38); }
  .scrub-loupe.fine { background: var(--brand); color: var(--on-brand); }
  /* Overcast Seek-Undo pill & explicit dock close */
  .seek-undo { position: absolute; bottom: calc(100% + 6px); left: 50%; transform: translateX(-50%); z-index: 42; min-height: 32px; padding: 0 13px; border-radius: var(--r-pill); border: 1px solid var(--float-edge); background: var(--raised); color: var(--text); font: inherit; font-size: 12.5px; font-weight: 650; font-variant-numeric: tabular-nums; white-space: nowrap; cursor: pointer; box-shadow: 0 8px 24px rgba(0,0,0,.42); transition: background var(--t-fast) var(--ease), border-color var(--t-fast) var(--ease), transform var(--t-fast) var(--ease); }
  .seek-undo:hover { background: var(--pearl); color: var(--pearl-ink); border-color: transparent; }
  .seek-undo:active { transform: translateX(-50%) scale(.96); }
  .np-btn.np-close { font-size: 20px; line-height: 1; color: var(--dim); }
  .np-btn.np-close:hover:not(:disabled) { color: var(--text); }
  /* Cinema Title Detail backdrop (12-stop cubic scrim), ClearLogo & series spoiler blur */
  .page.title-page.has-backdrop { position: relative; isolation: isolate; padding-top: clamp(92px, 12vw, 156px); }
  .cinema-hero { position: absolute; inset: 0 0 auto; height: clamp(260px, 34vw, 420px); border-radius: var(--r-panel); overflow: hidden; z-index: -1; pointer-events: none; background: var(--surface); }
  .cinema-backdrop { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; object-position: center 22%; }
  .cinema-scrim { position: absolute; inset: 0; background:
    linear-gradient(90deg, color-mix(in srgb, var(--bg) 52%, transparent), transparent 22%, transparent 78%, color-mix(in srgb, var(--bg) 52%, transparent)),
    linear-gradient(180deg,
      color-mix(in srgb, var(--bg) 10%, transparent) 0%,
      color-mix(in srgb, var(--bg) 12%, transparent) 9%,
      color-mix(in srgb, var(--bg) 16%, transparent) 18%,
      color-mix(in srgb, var(--bg) 23%, transparent) 27%,
      color-mix(in srgb, var(--bg) 32%, transparent) 36%,
      color-mix(in srgb, var(--bg) 43%, transparent) 45%,
      color-mix(in srgb, var(--bg) 56%, transparent) 54%,
      color-mix(in srgb, var(--bg) 69%, transparent) 63%,
      color-mix(in srgb, var(--bg) 81%, transparent) 72%,
      color-mix(in srgb, var(--bg) 91%, transparent) 81%,
      color-mix(in srgb, var(--bg) 97%, transparent) 91%,
      var(--bg) 100%); }
  .detail-title-wrap { margin-bottom: 6px; }
  .detail-logo { max-width: min(340px, 85%); max-height: 82px; width: auto; height: auto; object-fit: contain; object-position: left bottom; display: block; margin: 2px 0 6px; filter: drop-shadow(0 2px 10px rgba(0,0,0,.55)); }
  .sec-bar { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin: 26px 0 8px; }
  .page-body > .sec-bar:first-child { margin-top: 0; }
  .sec-bar .sec-head { margin: 0; }
  .spoiler-row .ep-name, .spoiler-row .meta, .spoiler-row .ep-still { filter: blur(6px); transition: filter var(--t-base) var(--ease); }
  .spoiler-row:hover .ep-name, .spoiler-row:hover .meta, .spoiler-row:hover .ep-still,
  .spoiler-row:focus-within .ep-name, .spoiler-row:focus-within .meta, .spoiler-row:focus-within .ep-still,
  .spoiler-row.revealed .ep-name, .spoiler-row.revealed .meta, .spoiler-row.revealed .ep-still { filter: none; }
  @media (max-width: 700px) {
    .page.title-page.has-backdrop { padding-top: 84px; }
    .cinema-hero { height: 210px; }
  }
  /* Touch targets reach 44 px on phones and coarse pointers without altering fine-pointer desktop sizing. */
  @media (max-width: 700px), (pointer: coarse) {
    .btn, .seg-btn, .bar .btn, .bar .add-link, .bar .icon-btn, .bar .more-btn, .bar .theme-toggle, .disc-bcreator .btn, .disc-acts .btn, .src-note .btn, .cinema-stage-acts .btn, .similar-all-btn, .top-acts .btn, #playerModal .btn, #playerModal #pSkipPrompt .btn, #playerModal #pUpNext .btn, #playerModal.mini .p-mini-controls .btn, #playerModal.mini #pAudioUnlockBtn { min-height: 44px; }
    #playerModal #pSkipPrompt .p-skip-dismiss { width: 44px; min-width: 44px; }
    #playerModal.mini .p-mini-controls .btn, #playerModal.mini #pMiniRestore, #playerModal.mini #pCloseBtn, #playerModal.mini #pCastBtn { min-width: 44px; }
    #playerModal.mini #pAudioUnlockBtn { top: 50%; transform: translate(-50%, -50%); }
    #playerModal.mini #pUpNext { bottom: 80px; }
    #playerModal:not(.mini):not(.chrome-hidden) #pSkipPrompt, #playerModal:not(.mini):not(.chrome-hidden) #pUpNext { bottom: max(120px, calc(var(--p-bar-h, 108px) + 12px)); }
  }
  @media (max-width: 700px), (pointer: coarse) and (max-width: 911px) {
    #playerModal:not(.mini):not(.chrome-hidden) #pSkipPrompt, #playerModal:not(.mini):not(.chrome-hidden) #pUpNext { bottom: max(156px, calc(var(--p-bar-h, 144px) + 12px)); }
  }
  @media (pointer: coarse) and (min-width: 701px) {
    .bar .add-link, .bar .icon-btn, .bar .theme-toggle, .btn.dots { min-width: 44px; }
  }
  @media (pointer: coarse) and (min-width: 701px) and (max-width: 860px) {
    .find-box { flex: 1 1 0; min-width: 96px; }
  }
  /* ==== end Socratic Craft ==== */
</style>
</head>
<body>
<header class="top">
  <div class="bar">
    <a class="brand" href="#home"><svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="8"/><path d="M12 9l12 7-12 7z"/></svg><span class="brand-name">PearTube</span></a>
    <h1 class="place-name" id="placeName">Home</h1>
    <nav class="tabs rooms" aria-label="Rooms">
      <a href="#home" data-tab="home"><svg class="ti" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 11.5 12 4l8 7.5V20h-5.5v-5.5h-5V20H4z"/></svg>Home</a>
      <a href="#listen" data-tab="listen"><svg class="ti" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/></svg>Listen</a>
      <a href="#watch" data-tab="watch"><svg class="ti" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M10.5 9.5v5l4-2.5z"/></svg>Watch</a>
      <a href="#discover" data-tab="discover"><svg class="ti" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M15.5 8.5l-2 5-5 2 2-5z"/></svg>Discover</a>
      <a href="#search" data-tab="search"><svg class="ti" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>Sources</a>
    </nav>
    <div class="find-box">
      <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>
      <input id="srcInput" data-testid="search.field" form="srcForm" type="search" aria-label="Search" spellcheck="false" autocomplete="off" placeholder="Blue Train" required>
    </div>
    <div class="bar-right">
      <div class="pills" id="pills"></div>
      <a class="net-pill" id="netPill" href="#sharing" data-tab="sharing" data-peers="0" aria-label="Network and sharing" title="Network and sharing"><span class="state-dot" aria-hidden="true"></span><span id="netPillPeers">0 peers</span><svg class="net-pill-spark" viewBox="0 0 54 18" aria-hidden="true"><path id="netPillPath" d=""></path></svg><span class="net-pill-rate" id="netPillRate"></span></a>
      <a class="btn add-link" id="addLink" href="#add" data-tab="add" title="Add to library"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg><span>Add to library</span></a>
      <button class="btn quiet icon-btn" id="tvBtn" type="button" aria-haspopup="dialog" aria-label="TVs" title="TVs"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 9V6a1 1 0 0 1 1-1h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1h-6M3 13a6 6 0 0 1 6 6M3 17a2 2 0 0 1 2 2"/></svg><span class="tv-dot" id="tvDot" hidden></span></button>
      <a class="btn quiet icon-btn" id="settingsBtn" href="#settings" data-tab="settings" aria-label="Settings" title="Settings"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg></a>
      <div class="more-wrap">
        <button class="btn quiet more-btn" id="moreBtn" type="button" aria-haspopup="dialog">More</button>
        <nav class="tabs owner" id="ownerNav" aria-label="This relay">
          <a href="#channels" data-tab="channels">Channels</a>
          <a href="#settings" data-tab="settings">Settings</a>
          <button class="btn quiet theme-toggle" id="themeToggle" type="button" aria-label="Theme" title="Theme">
            <svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="6.6" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M10 3.4a6.6 6.6 0 010 13.2z" fill="currentColor"/></svg>
          </button>
        </nav>
      </div>
    </div>
  </div>
</header>
<div id="offlineBar" role="status" hidden>Cannot reach the relay. The page shows the last library it saw.</div>
<main>
  <!-- Shown from the first byte: the library space reads as loading, never as a blank page, until /v1/entries lands. -->
  <div class="boot" id="bootNote" role="status">
    <p class="boot-msg" id="bootMsg">Loading the library…</p>
    <button class="btn" id="bootRetry" type="button" hidden>Try again</button>
    <div class="boot-skel" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i></div>
  </div>
  <form id="authForm" class="card" hidden>
    <div class="field">
      <label for="tokenInput">Access token</label>
      <div class="row"><input class="grow" id="tokenInput" type="password" autocomplete="current-password" placeholder="9f86d081884c7d659a2feaa0c55ad015" required><button class="btn primary" type="submit">Sign in</button></div>
      <span class="hint">This relay asks for the token it was started with.</span>
    </div>
    <div class="msg err" id="authMsg" role="alert"></div>
  </form>

  <!-- ==== Home: paired Listen/Watch quick start, what is not finished, pinned Liked Songs, The Porch, then a row of music and a row of video ==== -->
  <section id="tab-home" data-panel="home">
    <div id="homeHero" hidden></div>
    <section id="keepWrap" hidden>
      <div class="row-head"><h2>Keep playing</h2></div>
      <div class="keep" id="keep"></div>
    </section>
    <div id="homePinned" class="home-pinned" hidden></div>
    <section id="homePorch" class="home-porch" hidden></section>
    <div id="homeRows"></div>
    <div id="homeCurated"></div>
  </section>

  <!-- ==== Listen: the music room ==== -->
  <section id="tab-listen" data-panel="listen" hidden>
    <div class="view-head" id="listenCtl" hidden>
      <h2 class="view-title">Listen</h2>
      <div class="view-end">
        <button class="chip" type="button" id="listenLiked" aria-pressed="false">Liked</button>
        <button class="chip" type="button" id="listenSaved" aria-pressed="false">Saved here</button>
        <div class="seg" id="listenSeg" role="group" aria-label="Show"></div>
      </div>
    </div>
    <div class="listen-row" id="listenRow" hidden>
      <button class="btn primary" type="button" id="shuffleAll" data-testid="library.shuffleAll">Shuffle all</button>
      <div class="top-acts" id="listenActs" hidden></div>
      <span class="count" id="musicCount" hidden></span>
    </div>
    <div class="field filter" id="trackFilterWrap" hidden>
      <label for="trackFilter">Filter tracks</label>
      <input id="trackFilter" type="search" autocomplete="off" spellcheck="false" placeholder="blue in green">
    </div>
    <div class="shelf" id="albums"></div>
  </section>

  <!-- ==== Watch: the video room ==== -->
  <section id="tab-watch" data-panel="watch" hidden>
    <div class="view-head" id="watchHead" hidden>
      <h2 class="view-title" id="watchTitle">Watch</h2>
    </div>
    <div id="watchHero" hidden></div>
    <div class="room-ctl" id="watchCtl" hidden>
      <div class="kinds" id="libKinds" role="group" aria-label="Show"></div>
      <button class="chip" type="button" id="watchSaved" aria-pressed="false">Saved here</button>
    </div>
    <div id="entries"></div>
    <div id="watchCurated"></div>
  </section>

  <!-- ==== One album, one artist, one title: a page of its own, under the room it belongs to ==== -->
  <section id="detail" data-panel="detail" aria-labelledby="detailTitle" hidden>
    <div class="page-bar"><button class="btn quiet" id="detailClose" type="button">Back</button></div>
    <div id="detailBody"></div>
  </section>

  <!-- ==== Search: one field in the top bar; the library first, then what is outside it ==== -->
  <section id="tab-search" data-panel="search" hidden>
    <div id="findLib"></div>
    <h2>Not in your library</h2>
    <!-- ==== Sources: one search over Soulseek, YouTube and other relays ==== -->
    <form id="srcForm" class="card">
      <div class="src-in" id="srcIn"><span class="label" id="srcInLabel">Search in</span><div class="chips" id="srcChips" role="group" aria-labelledby="srcInLabel"></div><button class="btn primary" type="submit" id="srcBtn">Search</button></div>
      <span class="hint" id="srcHint">Finds albums on peers and mirrors them here.</span>
      <div class="meta wrap" id="srcNote" hidden></div>
      <div class="slsk-port" id="slskPort" role="note" hidden></div>
      <div class="list src-jobs" id="srcJobs" aria-label="Adding" hidden></div>
      <div class="msg" id="srcMsg" role="status"></div>
      <nav class="src-summary" id="srcSummary" aria-label="Results by source" hidden></nav>
      <div id="srcGroups"></div>
      <div id="globalWrap" hidden>
        <h3 class="src-head" id="globalHead" tabindex="-1">On other relays</h3>
        <div class="msg" id="globalMsg" role="status"></div>
        <div class="list" id="globalResults"></div>
      </div>
      <div id="extCatalogWrap" hidden>
        <h3 class="src-head" id="extCatalogHead" tabindex="-1">Movies and shows</h3>
        <div class="msg" id="extCatalogMsg" role="status"></div>
        <div class="list" id="extCatalogResults"></div>
      </div>
      <div id="extUnifiedWrap" hidden>
        <h3 class="src-head" id="extUnifiedHead" tabindex="-1">Streams and magnets</h3>
        <div class="msg" id="extUnifiedMsg" role="status"></div>
        <div class="list" id="extUnifiedResults"></div>
      </div>
      <div class="yt-pick" id="ytPick" role="region" aria-label="Selected videos" hidden>
        <span class="grow" id="ytPickText"></span>
        <button class="btn primary" type="button" id="ytPickSave">Save track</button>
        <button class="btn quiet" type="button" id="ytPickClear">Clear</button>
      </div>
    </form>
    <!-- ==== end Sources ==== -->
  </section>

  <!-- ==== Discover: quiet craft unification — no competing search field at rest, borderless topic rail,
       on-demand creator follow disclosure, Movies and shows, visited shelves, and library artists. Nothing asks a
       third-party source until the user clicks a topic, catalog chip, or has followed creators. ==== -->
  <section id="tab-discover" data-panel="discover" hidden>
    <div class="disc-top">
      <h2 class="page-title">Discover</h2>
      <div class="disc-top-acts">
        <button class="btn primary" type="button" id="discAsk"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>Search your sources</button>
        <button class="btn quiet" type="button" id="discFollowToggle" aria-expanded="false" aria-controls="discFollowWrap"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>Follow creator</button>
      </div>
    </div>
    <div id="discFollowWrap" class="disc-follow-wrap" hidden>
      <form id="discFollowForm" class="disc-follow">
        <input id="discFollowInput" type="text" autocomplete="off" spellcheck="false" aria-label="Creator handle or link" placeholder="Paste a YouTube @handle, SoundCloud artist, or Rumble channel link">
        <button class="btn primary" type="submit" id="discFollowBtn">Follow</button>
      </form>
      <div class="msg" id="discFollowMsg" role="status"></div>
    </div>
    <div class="disc-topics" id="discTopics" role="group" aria-label="Browse topics"></div>
    <div class="disc-controls" id="discControls">
      <div class="disc-row" id="discCreators" role="group" aria-label="Followed creators"></div>
      <div class="disc-row" id="discSources" role="group" aria-label="Filter by source"></div>
    </div>
    <div id="discBrowseBar" class="disc-browse-head" hidden>
      <h3 id="discBrowseTitle"></h3>
      <button class="chip" type="button" id="discBackFeed">Back to your feed</button>
    </div>
    <div id="discBrowseCreators" class="disc-browse-creators" hidden></div>
    <div id="discErrors" class="disc-errs" role="status" hidden></div>
    <div id="discFeedGrid"></div>
    <section class="disc-sec" aria-labelledby="extBrowseHead">
      <div class="disc-sec-head">
        <h2 id="extBrowseHead">Movies and shows</h2>
        <div class="disc-sec-chips">
          <button class="chip" type="button" id="extBrowseMovies" aria-pressed="false">Popular movies</button>
          <button class="chip" type="button" id="extBrowseSeries" aria-pressed="false">Popular shows</button>
        </div>
      </div>
      <div class="msg" id="extBrowseMsg" role="status"></div>
      <div class="list" id="extBrowseList"></div>
    </section>
    <section class="disc-sec" aria-labelledby="discShelvesHead"><h2 id="discShelvesHead">Shelves you visited</h2><div class="people" id="discShelves"></div></section>
    <section class="disc-sec" aria-labelledby="discArtistsHead"><h2 id="discArtistsHead">More from artists you have</h2><div class="chips" id="discArtists" role="group" aria-labelledby="discArtistsHead"></div></section>
  </section>

  <!-- ==== A shelf: what one Soulseek user shares ==== -->
  <section id="tab-shelf" data-panel="shelf" hidden>
    <div class="page-bar"><button class="btn quiet" id="shelfBack" type="button">Back</button></div>
    <div class="card slsk-browse" id="slskBrowse"></div>
  </section>

  <!-- ==== Similar titles: full-width infinite-scroll grid ==== -->
  <section id="tab-similar" data-panel="similar" aria-labelledby="similarHeading" hidden>
    <div class="page-bar"><button class="btn quiet" id="similarBack" type="button">Back</button></div>
    <div class="similar-page-head">
      <div>
        <div class="eyebrow" id="similarEyebrow">Similar</div>
        <h2 class="page-title big" id="similarHeading">Similar titles</h2>
        <div class="facts" id="similarMeta"></div>
      </div>
    </div>
    <div class="shelf-grid similar-grid" id="similarGrid"></div>
    <div class="similar-footer" id="similarFooter">
      <div class="similar-status" id="similarStatus" role="status"></div>
      <div class="similar-sentinel" id="similarSentinel" aria-hidden="true"></div>
    </div>
  </section>

  <!-- ==== Add to library: links, pages, folders, catalogs and channels ==== -->
  <section id="tab-add" data-panel="add" hidden>
    <h2 class="page-title">Add to library</h2>
    <div class="card">
      <form id="addForm">
        <div class="field" style="margin:0">
          <label for="addInput">Link to a video, a page or a channel</label>
          <div class="row"><input class="grow" id="addInput" type="text" inputmode="url" autocomplete="off" spellcheck="false" placeholder="https://www.youtube.com/watch?v=aqz-KE-bpKQ"><button class="btn primary" type="submit" id="addBtn">Add</button></div>
        </div>
      </form>
      <div class="chips" role="group" aria-label="More ways to add">
        <button class="chip" type="button" id="folderChip" data-opens="folderForm" aria-expanded="false" hidden>Import folder</button>
        <button class="chip" type="button" data-opens="feedForm" aria-expanded="false">Mirror a catalog</button>
        <button class="chip" type="button" data-opens="copyForm" aria-expanded="false">Copy a channel</button>
      </div>
      <form id="folderForm" class="panel" hidden>
        <div class="row"><button class="btn primary" type="submit">Scan import folder</button></div>
        <span class="hint">New videos in the relay’s import folder are added automatically.</span>
      </form>
      <form id="feedForm" class="panel" hidden>
        <div class="field">
          <label for="feedInput">Catalog URL</label>
          <div class="row"><input class="grow" id="feedInput" type="url" spellcheck="false" placeholder="https://example.org/catalog.json" required><button class="btn primary" type="submit">Mirror</button></div>
          <span class="hint">JSON list of titles and source URLs; another relay's /v1/entries works.</span>
        </div>
        <div class="listedit" id="feedList"></div>
      </form>
      <form id="copyForm" class="panel" hidden>
        <div class="field">
          <label for="copyInput">Channel link</label>
          <div class="row"><input class="grow" id="copyInput" type="text" spellcheck="false" placeholder="peartube://channel/6049da41fd86a20f4883255bd6120bd6b580e19aa209693eb1f3f8c649c76d70" required><button class="btn primary" type="submit">Copy</button></div>
          <span class="hint">Follows the channel and keeps every video on this relay.</span>
        </div>
      </form>
      <form id="preview" class="panel" hidden></form>
      <div class="msg" id="addMsg" role="status"></div>
    </div>
    <div id="jobsWrap" hidden><h2>Adding <span class="count" id="jobCount"></span></h2><div class="list" id="jobs"></div></div>
  </section>

  <section id="tab-channels" data-panel="channels" hidden>
    <h2>This channel</h2>
    <div class="list" id="mine"></div>
    <div id="devicesWrap" hidden>
      <h2>Devices &amp; writers</h2>
      <div id="pairCard" class="card" style="margin-bottom:12px">
        <div class="field">
          <label>Add a device (Keet-style pairing)</label>
          <span class="hint" id="pairSummary">Start a 5-minute QR or code to link another device.</span>
        </div>
        <div id="pairActive" hidden style="margin-top:10px">
          <div id="pairQr" style="max-width:220px;background:#fff;padding:10px;border-radius:12px;margin-bottom:8px"></div>
          <div class="meta" id="pairCodeText" style="font-family:monospace;word-break:break-all;margin-bottom:8px"></div>
          <div class="row" style="gap:8px;flex-wrap:wrap">
            <button class="btn quiet" type="button" id="pairCopyCodeBtn">Copy invite code</button>
            <button class="btn quiet" type="button" id="pairCopyUriBtn">Copy pairing link</button>
            <button class="btn quiet" type="button" id="pairCancelBtn">Cancel</button>
          </div>
        </div>
        <div id="pairPending" hidden style="margin-top:10px;padding:10px;border:1px solid var(--brand);border-radius:10px">
          <div class="name" id="pairPendingTitle">Approve new device?</div>
          <div class="meta" id="pairPendingSas" style="margin:6px 0"></div>
          <div class="row" style="gap:8px">
            <button class="btn primary" type="button" id="pairApproveBtn">Approve device</button>
            <button class="btn quiet" type="button" id="pairDenyBtn">Deny</button>
          </div>
        </div>
        <div class="row" style="margin-top:10px;gap:8px;flex-wrap:wrap">
          <button class="btn primary" type="button" id="pairStartBtn">Add a device</button>
        </div>
        <div class="msg" id="pairMsg" role="status"></div>
      </div>
      <div class="list" id="devices"></div>
      <form id="writerForm" class="card" style="margin-top:12px">
        <div class="field">
          <label for="writerInput">Add device or writer key</label>
          <input id="writerInput" type="text" spellcheck="false" placeholder="6049da41fd86a20f4883255bd6120bd6b580e19aa209693eb1f3f8c649c76d70">
        </div>
        <div class="field">
          <label for="writerRole">Role</label>
          <select id="writerRole"><option value="owner">My device (owner)</option><option value="mod">Moderator</option><option value="writer">Contributor</option></select>
        </div>
        <div class="field">
          <label for="writerName">Label</label>
          <input id="writerName" type="text" placeholder="Phone">
        </div>
        <button class="btn primary" type="submit">Add</button>
        <div class="msg" id="writerMsg" role="status"></div>
      </form>
      <form id="recoverForm" class="card" style="margin-top:12px">
        <div class="field">
          <label for="recoverInput">Restore from 12-word recovery phrase</label>
          <input id="recoverInput" type="text" spellcheck="false" placeholder="abandon ability able about above absent absorb abstract absurd abuse access accident">
          <span class="hint">Links this relay from a 12-word phrase; words are never stored.</span>
        </div>
        <div class="row">
          <button class="btn primary" type="submit">Restore channel</button>
        </div>
        <div class="msg" id="recoverMsg" role="status"></div>
      </form>
      <div id="vaultCard" class="card" style="margin-top:12px">
        <div class="field">
          <label>Vault &amp; Passkey lock</label>
          <span class="hint" id="vaultSummary">Vault encryption is not set up on this relay yet.</span>
        </div>
        <div class="list" id="vaultSlots" style="margin-top:8px"></div>
        <div class="field" style="margin-top:8px">
          <label for="vaultPassInput">Passphrase</label>
          <input id="vaultPassInput" type="password" autocomplete="new-password" placeholder="Optional passphrase for locking or unlocking">
        </div>
        <div class="row" style="margin-top:8px;flex-wrap:wrap;gap:8px">
          <button class="btn primary" type="button" id="vaultPasskeyBtn">Add Passkey</button>
          <button class="btn quiet" type="button" id="vaultPassBtn">Lock with Passphrase</button>
          <button class="btn quiet" type="button" id="vaultUnlockPasskeyBtn" hidden>Unlock with Passkey</button>
          <button class="btn quiet" type="button" id="vaultUnlockPassBtn" hidden>Unlock with Passphrase</button>
          <button class="btn quiet" type="button" id="vaultLockBtn" hidden>Lock now</button>
        </div>
        <div class="msg" id="vaultMsg" role="status"></div>
      </div>
    </div>
    <h2>Following <span class="count" id="followCount"></span></h2>
    <div class="list" id="following"></div>
    <form id="followForm" class="card" style="margin-top:12px">
      <div class="field">
        <label for="followInput">Follow a channel or subscriber pass</label>
        <input id="followInput" type="text" spellcheck="false" placeholder="peartube://channel/6049da41fd86a20f4883255bd6120bd6b580e19aa209693eb1f3f8c649c76d70">
      </div>
      <div class="field">
        <label for="followName">Name</label>
        <input id="followName" type="text" placeholder="Blender Studio">
      </div>
      <button class="btn primary" type="submit">Follow</button>
      <div class="msg" id="followMsg" role="status"></div>
    </form>
    <div id="foundWrap" hidden><h2>Found on the network</h2><div class="list" id="found"></div></div>
  </section>

  <section id="tab-sharing" data-panel="sharing" hidden>
    <div class="net-wrap" id="netSection"></div>
    <h2 id="localDiscoveryHead">Local discovery</h2>
    <div class="card" id="netCard"></div>
    <h2>Keep copies</h2>
    <div class="card" id="copiesCard"></div>
    <h2>Answer searches</h2>
    <div class="card" id="globalCard"></div>
    <h2>HiveRelays</h2>
    <div class="card">
      <div id="hiveStatus"></div>
      <form id="hiveForm" class="panel">
        <div class="field">
          <label for="hiveInput">Ask a HiveRelay to seed</label>
          <input id="hiveInput" type="url" spellcheck="false" placeholder="http://192.168.1.50:9100">
        </div>
        <div class="field">
          <label for="hiveKey">Its access key</label>
          <input id="hiveKey" type="password" autocomplete="off" placeholder="hr_4f1c2a9b7d" >
        </div>
        <button class="btn primary" type="submit">Add HiveRelay</button>
        <div class="msg" id="hiveMsg" role="status"></div>
      </form>
    </div>
    <h2>Other apps</h2>
    <div class="card" id="appsCard"></div>
  </section>

  <section id="tab-settings" data-panel="settings" hidden>
    <div class="view-head"><h2 class="view-title">Settings</h2></div>
    <div id="settingsBody"></div>
  </section>
  <section id="tab-playing" data-panel="playing" aria-label="Music player" hidden>
    <button class="btn quiet fp-close" type="button" id="fpClose">Close player</button>
    <div class="empty" id="fpEmpty">Nothing is playing. <a href="#listen">Listen</a></div>
    <div class="fp-layout" id="fpBody" hidden>
      <div class="fp-record">
        <div id="fpArt" class="fp-art"></div>
        <div class="fp-caption"><div class="fp-title-row"><h2 id="fpName"></h2><button class="heart-btn" id="fpHeart" type="button" aria-pressed="false" aria-label="Like current track" title="Save to Liked Songs"></button></div><a class="music-link" id="fpArtist"></a><div id="fpQuality" class="meta"></div><div id="fpStatus" class="meta" role="status"></div></div>
        <div class="fp-transport">
          <div class="fp-progress" id="fpProgress"><span class="scrub-buf" aria-hidden="true"></span><div class="scrub-loupe" id="fpLoupe" aria-hidden="true" hidden></div><button class="seek-undo" id="fpSeekUndo" type="button" hidden></button><input type="range" id="fpSeek" min="0" max="0" step="any" value="0" aria-label="Seek" title="Nothing is playing." disabled></div>
          <div class="fp-times"><span id="fpAt">0:00</span><span id="fpDur"></span></div>
          <div class="np-ctl" id="fpControls"></div>
          <label class="np-vol fp-volume">Volume <input type="range" id="fpVol" min="0" max="100" value="100" aria-label="Volume"></label>
        </div>
      </div>
      <div class="fp-list" id="npQueue" aria-label="Up next">
        <div class="fp-head"><div class="fp-eyebrow">Playing from</div><h2><a class="music-link" id="fpFrom"></a></h2></div>
        <div class="nq-head"><h3>Up next</h3><button class="btn quiet" type="button" id="npClear">Clear</button><button class="btn quiet" type="button" id="npStop">Stop music</button></div>
        <ol class="nq-list" id="npList"></ol>
      </div>
    </div>
  </section>
</main>
<dialog id="ytSave" aria-labelledby="ytSaveTitle">
  <form id="ytSaveForm" class="yt-save" novalidate data-confirm>
    <h3 id="ytSaveTitle" tabindex="-1">Save from YouTube</h3>
    <div class="meta" id="ytSaveSub"></div>
    <div class="slsk-port alert" id="ytSaveNote" role="note" hidden></div>
    <div class="field"><label for="ytArtist">Artist</label><input id="ytArtist" type="text" required autocomplete="off" spellcheck="false" placeholder="e.g. Miles Davis"></div>
    <div class="field"><label for="ytAlbum">Album</label><input id="ytAlbum" type="text" required autocomplete="off" spellcheck="false" placeholder="e.g. Kind of Blue"></div>
    <div class="field"><label for="ytYear">Year (optional)</label><input id="ytYear" type="text" inputmode="numeric" maxlength="4" autocomplete="off" placeholder="e.g. 1959"></div>
    <span class="hint" id="ytSaveHint" hidden></span>
    <fieldset class="yt-tracks"><legend id="ytTracksLegend">Tracks</legend><ol id="ytTracks"></ol><span class="hint" id="ytTracksHint">Numbered in this order on disc 1.</span></fieldset>
    <div class="msg" id="ytSaveMsg" role="alert"></div>
    <div class="vh" id="ytSaveLive" role="status"></div>
    <div class="row yt-save-acts"><button class="btn primary" type="submit" id="ytSaveBtn">Save track</button><button class="btn quiet" type="button" id="ytSaveCancel" data-cancel>Cancel</button></div>
    <button class="btn quiet" type="button" id="ytSaveClose" data-close>Close</button>
  </form>
</dialog>
<dialog id="tvsDlg" class="sheet" aria-labelledby="tvsTitle">
  <div class="sheet-body">
    <h3 id="tvsTitle" tabindex="-1">TVs</h3>
    <button class="btn quiet sheet-close" id="tvsClose" type="button" data-close>Close</button>
    <div id="castNow" hidden></div>
    <div id="tvs"></div>
    <form id="pairForm" data-confirm>
      <div class="field">
        <label for="pairInput">Code on the TV</label>
        <div class="row"><input class="grow" id="pairInput" type="text" autocomplete="off" spellcheck="false" placeholder="K7M2QX" required><button class="btn primary" type="submit">Pair</button></div>
        <span class="hint">Open PearTube on the TV to see its code.</span>
      </div>
      <div class="msg" id="tvPairMsg" role="status"></div>
    </form>
    <div class="cc-sec" id="ccSection">
      <div class="cc-head"><h4>Cast to TV (Chromecast)</h4><button class="btn" id="ccDiscoverBtn" type="button">Scan TVs</button></div>
      <div id="ccNow" hidden></div>
      <div class="cc-err" id="ccErr" role="alert" hidden></div>
      <div id="ccDevices"></div>
      <form id="ccHostForm">
        <div class="field">
          <label for="ccHostInput">Chromecast IP address</label>
          <div class="row"><input class="grow" id="ccHostInput" type="text" autocomplete="off" spellcheck="false" placeholder="192.168.1.50" required><button class="btn" type="submit">Add TV</button></div>
        </div>
        <div class="msg" id="ccMsg" role="status"></div>
      </form>
    </div>
  </div>
</dialog>
<dialog id="coverDlg" class="sheet" aria-labelledby="coverTitle">
  <div class="sheet-body">
    <h3 id="coverTitle" tabindex="-1"></h3>
    <button class="btn quiet sheet-close" id="coverClose" type="button" data-close>Close</button>
    <div id="coverBody"></div>
  </div>
</dialog>
<dialog id="catTitleDlg" class="sheet wide-sheet" aria-labelledby="catTitleHead">
  <div class="sheet-body">
    <button class="btn quiet sheet-close" id="catTitleClose" type="button" data-close style="z-index:3">Close</button>
    <div id="catTitleBody"></div>
  </div>
</dialog>
<dialog id="shelfDlg" class="sheet wide-sheet" aria-labelledby="shelfDlgTitle">
  <div class="sheet-body">
    <h3 id="shelfDlgTitle" tabindex="-1"></h3>
    <button class="btn quiet sheet-close" id="shelfDlgClose" type="button" data-close>Close</button>
    <div id="shelfDlgBody"></div>
  </div>
</dialog>
<dialog id="extSourcesDlg" class="sheet" aria-labelledby="extSourcesTitle">
  <div class="sheet-body">
    <h3 id="extSourcesTitle" tabindex="-1">Choose a stream</h3>
    <button class="btn quiet sheet-close" id="extSourcesClose" type="button" data-close>Close</button>
    <div class="msg" id="extSourcesMsg" role="status"></div>
    <div class="list" id="extSourcesList"></div>
  </div>
</dialog>
<dialog id="videoQueueDlg" class="sheet" aria-labelledby="videoQueueTitle">
  <div class="sheet-body">
    <h3 id="videoQueueTitle" tabindex="-1">Up next</h3>
    <button class="btn quiet sheet-close" id="videoQueueClose" type="button" data-close>Close</button>
    <div class="row" style="gap:8px;margin-bottom:10px;flex-wrap:wrap">
      <button class="btn" id="vqShuffleBtn" type="button">Shuffle upcoming</button>
      <button class="btn quiet" id="vqClearBtn" type="button">Clear queue</button>
    </div>
    <div class="msg" id="videoQueueMsg" role="status"></div>
    <div class="list" id="videoQueueList"></div>
  </div>
</dialog>
<div id="castBar" hidden></div>
<div class="np" id="np" role="region" aria-label="Music player" hidden>
  <div class="np-progress" id="npProgress"><span class="scrub-buf" aria-hidden="true"></span><div class="scrub-loupe" id="npLoupe" aria-hidden="true" hidden></div><button class="seek-undo" id="npSeekUndo" type="button" hidden></button><input type="range" id="npSeek" min="0" max="0" step="any" value="0" aria-label="Seek" title="Nothing is playing." disabled></div>
  <div class="np-info">
    <a class="np-art" id="npArt" href="#playing" aria-label="Open player" title="Open player"></a>
    <div class="np-text"><a class="np-title" id="npTitle" href="#playing"></a><div class="np-sub" id="npMeta" aria-live="polite"></div></div>
    <button class="heart-btn" id="npHeart" type="button" aria-pressed="false" aria-label="Like current track" title="Save to Liked Songs"></button>
  </div>
  <div class="np-centre"><div class="np-ctl" id="npControls"></div><div class="np-times"><span id="npAt">0:00</span> / <span id="npLeft"></span></div></div>
  <div class="np-side"><span class="np-ctl" id="npModes"></span><a class="np-action" id="npQueueBtn" href="#playing" title="Up next">Up next <span id="npQText"></span></a><label class="np-vol">Volume <input type="range" id="npVol" min="0" max="100" value="100" aria-label="Volume"></label><a class="np-btn" id="npOpen" href="#playing" title="Open player" aria-label="Open player"></a><button class="np-btn np-close" id="npClose" type="button" aria-label="Close player" title="Close player">×</button></div>
</div>
<div id="toast" role="status" hidden></div>
<div id="playerModal" role="dialog" aria-modal="true" aria-labelledby="pTitle">
  <div class="p-top">
    <div class="p-head">
      <div class="p-title" id="pTitle"></div>
      <div class="p-subline" id="pSubline" hidden></div>
      <details class="p-file-info" id="pFileInfo"><summary>File info</summary><div id="pBadge">Loading player…</div></details>
    </div>
    <div class="row">
      <button class="btn icon-btn" id="pCastBtn" type="button" aria-haspopup="dialog" aria-label="Play on a TV" title="Play on a TV" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 9V6a1 1 0 0 1 1-1h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1h-6M3 13a6 6 0 0 1 6 6M3 17a2 2 0 0 1 2 2"/></svg></button>
      <button class="btn primary" id="pSavePtBtn" type="button" hidden>Save to PearTube</button>
      <a class="btn" id="pRawLink" target="_blank" rel="noopener">Open file</a>
      <button class="btn" id="pMiniBtn" type="button" aria-label="Minimize player">Mini player</button>
      <button class="btn" id="pMiniRestore" type="button" aria-label="Expand player">Expand</button>
      <button class="btn" id="pFsBtn" type="button">Fullscreen</button>
      <button class="btn" id="pCloseBtn" type="button" aria-label="Close player">Close</button>
    </div>
  </div>
  <div class="p-stage" id="pStage">
    <div id="pBackdrop"></div>
    <video id="pVideo" muted playsinline></video>
    <canvas id="pDoviCanvas"></canvas>
    <canvas id="pDoviHdrCanvas"></canvas>
    <canvas id="pGlCanvas"></canvas>
    <canvas id="pCanvas"></canvas>
    <canvas id="pSubCanvas"></canvas>
    <div id="pSubText"></div>
    <div id="pStatus"></div>
    <button class="btn primary p-audio-unlock" id="pAudioUnlockBtn" type="button" hidden>Click to enable audio</button>
    <div id="pSkipPrompt" class="p-skip-prompt" role="region" aria-label="Skip prompt" hidden>
      <button class="btn primary p-skip-act" id="pSkipActBtn" type="button"></button>
      <button class="btn quiet p-skip-dismiss" id="pSkipDismissBtn" type="button" aria-label="Dismiss" title="Dismiss">×</button>
    </div>
    <div id="pUpNext" class="p-up-next" role="region" aria-label="Up next" hidden>
      <span class="p-up-next-text" id="pUpNextText"></span>
      <button class="btn primary p-up-next-play" id="pUpNextPlayBtn" type="button">Play Now</button>
      <button class="btn quiet p-up-next-cancel" id="pUpNextCancelBtn" type="button">Cancel</button>
    </div>
  </div>
  <section class="p-chapter-sheet" id="pChapterSheet" aria-label="All chapters" hidden></section>
  <div class="p-bar">
    <div class="p-chapters" id="pChapters" hidden></div>
    <div class="p-seek-wrap"><input type="range" id="pSeek" min="0" max="1000" value="0" step="1" aria-label="Position"><div class="p-seek-segs" id="pSeekSegs" aria-hidden="true"></div></div>
    <div class="row">
      <div class="row">
        <button class="btn" id="pBackBtn" type="button" aria-label="Back 10 seconds">↶ 10</button>
        <button class="btn primary" id="pPlayBtn" type="button">Pause</button>
        <button class="btn" id="pFwdBtn" type="button" aria-label="Forward 10 seconds">10 ↷</button>
        <button class="btn" id="pNextBtn" type="button" aria-label="Next in queue" hidden>Next ⏭</button>
        <button class="btn quiet" id="pQueueBtn" type="button" aria-haspopup="dialog" hidden>Up next</button>
        <button class="btn quiet" id="pChaptersBtn" type="button" aria-expanded="false" aria-controls="pChapters" hidden>Chapters</button>
        <span class="clock" id="pClock">0:00 / 0:00</span>
      </div>
      <div class="row">
        <select id="pQualSel" aria-label="Quality" hidden></select>
        <select id="pAudioSel" aria-label="Audio"></select>
        <select id="pSubSel" aria-label="Subtitles"></select>
        <a class="btn" id="pDownloadBtn" href="#" download>Download</a>
        <button class="btn" id="pMuteBtn" type="button">Mute</button>
        <input type="range" id="pVol" min="0" max="100" value="100" style="width:80px;padding:0;accent-color:var(--brand)" aria-label="Volume">
      </div>
    </div>
    <div class="p-mini-controls">
      <div class="p-seek-wrap"><input type="range" id="pMiniSeek" min="0" max="1000" value="0" step="1" aria-label="Mini player position"><div class="p-seek-segs" id="pMiniSeekSegs" aria-hidden="true"></div></div>
      <div class="row">
        <button class="btn" id="pMiniBack" type="button" aria-label="Back 10 seconds">↶ 10</button>
        <button class="btn primary" id="pMiniPlay" type="button" aria-label="Pause">Pause</button>
        <button class="btn" id="pMiniFwd" type="button" aria-label="Forward 10 seconds">10 ↷</button>
        <span class="clock" id="pMiniClock">0:00 / 0:00</span>
      </div>
    </div>
  </div>
</div>
<script>
const $ = id => document.getElementById(id)
const el = (t, c, txt) => { const e = document.createElement(t); if (t === 'button') e.type = 'button'; if (c) e.className = c; if (txt != null) e.textContent = txt; return e }
// Builds an element: h('button', { class: 'btn', onclick }, 'Label', child, ...). Strings always land as text.
function h (tag, attrs, ...kids) {
  const e = document.createElement(tag)
  if (tag === 'button') e.type = 'button'
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === 'class') e.className = v
    else if (k.startsWith('on') || k === 'checked' || k === 'disabled' || k === 'value' || k === 'hidden') e[k] = v
    else if (v === true) e.setAttribute(k, '')
    else if (v !== false && v != null) e.setAttribute(k, v)
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) e.append(kid instanceof Node ? kid : String(kid))
  return e
}
const size = n => n == null || !Number.isFinite(n) ? '' : n >= 1e9 ? (n / 1e9).toFixed(1) + ' GB' : n >= 1e6 ? (n / 1e6).toFixed(1) + ' MB' : n >= 1e3 ? Math.round(n / 1e3) + ' KB' : n + ' B'
const rate = n => size(n || 0) + '/s'
const short = k => k ? k.slice(0, 8) + '…' : ''
const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many)
function duration (s) {
  if (!s) return ''
  const m = Math.floor(s / 60), r = String(Math.floor(s % 60)).padStart(2, '0')
  return m >= 60 ? Math.floor(m / 60) + ':' + String(m % 60).padStart(2, '0') + ':' + r : m + ':' + r
}

let token = localStorage.getItem('peartube.token') || ''
let needsToken = false
// The token header every owner route needs; a 401 shows the sign-in form. api() and the streamed search share them.
function authHeaders (json) {
  const headers = {}
  if (json) headers['content-type'] = 'application/json'
  if (token) headers.authorization = 'Bearer ' + token
  return headers
}
// sent: the token of the refused request. The answer to an older token says nothing about the one in use now.
function signInFirst (sent) {
  if (sent === token) needsToken = true
  if (needsToken) $('authForm').hidden = false
  return new Error('Sign in with the access token first.')
}
// Every call goes through here: the token rides along, a 401 asks for it, errors come back as messages.
// silence: give up after this many milliseconds without a new byte, for a read that others wait for. A slow one goes on.
async function api (path, { method, body, silence, cuts } = {}) {
  const cut = silence ? new AbortController() : null, sent = token
  let timer = 0
  const heard = () => { clearTimeout(timer); timer = setTimeout(() => cut.abort(), silence) }
  if (cut) heard()
  if (cuts) cuts.push(cut)
  try {
    const res = await fetch(path, { method: method || (body !== undefined ? 'POST' : 'GET'), headers: authHeaders(body !== undefined), body: body !== undefined ? JSON.stringify(body) : undefined, signal: cut ? cut.signal : undefined })
    if (cut && res.status === 401) throw signInFirst(sent)
    let data = null
    try { data = cut ? await readJson(res, heard) : await res.json() } catch (err) { if (cut && cut.signal.aborted) throw err }
    if (res.status === 401) throw signInFirst(sent)
    if (!res.ok) throw Object.assign(new Error((data && data.error) || 'The relay answered ' + res.status), { status: res.status, data })
    return data
  } finally { if (cut) clearTimeout(timer) }
}
async function readJson (res, heard) {
  const reader = res.body.getReader(), text = new TextDecoder()
  let all = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return JSON.parse(all + text.decode())
    heard()
    all += text.decode(value, { stream: true })
  }
}

let toastTimer = 0
function dismissToast () {
  clearTimeout(toastTimer)
  toastTimer = 0
  const t = $('toast')
  if (t) t.hidden = true
}
function toastCloseBtn () {
  const b = h('button', {
    class: 'toast-close',
    'aria-label': 'Dismiss',
    title: 'Dismiss',
    onclick: ev => { ev.stopPropagation(); dismissToast() }
  })
  b.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>'
  return b
}
function toast (text, action) {
  const t = $('toast')
  clearTimeout(toastTimer)
  t.onclick = dismissToast
  if (action && action.label && action.onclick) {
    t.classList.add('has-act')
    t.replaceChildren(
      h('span', null, text),
      h('button', { class: 'toast-act', onclick: ev => { ev.stopPropagation(); dismissToast(); action.onclick() } }, action.label),
      toastCloseBtn())
    t.hidden = false
    toastTimer = setTimeout(dismissToast, 5500)
    return
  }
  t.classList.remove('has-act')
  t.replaceChildren(h('span', null, text), toastCloseBtn())
  t.hidden = false
  toastTimer = setTimeout(dismissToast, 4500)
}
const sayTimers = new Map()
function say (id, text, bad) {
  const m = $(id)
  if (!m) return
  const prev = sayTimers.get(id)
  if (prev) { clearTimeout(prev); sayTimers.delete(id) }
  const next = text || ''
  m.textContent = next
  m.classList.toggle('err', Boolean(bad))
  if (next) {
    const tokenText = next
    const delay = bad ? 6500 : 4500
    const timer = setTimeout(() => {
      if (sayTimers.get(id) === timer) {
        sayTimers.delete(id)
        if (m.textContent === tokenText) {
          m.textContent = ''
          m.classList.remove('err')
        }
      }
    }, delay)
    sayTimers.set(id, timer)
  }
}
// The button is off while its work runs, so it cannot send twice. An off button drops focus, so a keyboard user
// gets it back when the work ends, unless they moved on.
async function act (btn, fn, msgId) {
  const had = Boolean(btn) && document.activeElement === btn
  if (btn) btn.disabled = true
  try { return await fn() } catch (err) {
    if (msgId) say(msgId, err.message, true)
    else toast(err.message)
  } finally {
    if (btn) {
      btn.disabled = false
      if (had && btn.isConnected && (!document.activeElement || document.activeElement === document.body)) btn.focus({ preventScroll: true })
    }
  }
}

function copyText (text) {
  if (!text) return
  let copied = false
  const onCopy = ev => {
    if (!ev.clipboardData) return
    ev.clipboardData.setData('text/plain', text)
    ev.preventDefault()
    copied = true
  }
  document.addEventListener('copy', onCopy, true)
  const prev = document.activeElement
  const dialogs = document.querySelectorAll('dialog[open]')
  const host = dialogs.length ? dialogs[dialogs.length - 1] : document.body
  const ta = el('textarea')
  ta.value = text
  ta.setAttribute('inputmode', 'none')
  ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0'
  host.append(ta)
  ta.focus({ preventScroll: true })
  ta.select()
  ta.setSelectionRange(0, text.length)
  let ok = false
  try { ok = document.execCommand('copy') } catch {}
  document.removeEventListener('copy', onCopy, true)
  ta.remove()
  if (prev && prev.focus) { try { prev.focus({ preventScroll: true }) } catch {} }
  if (ok || copied) { toast('Link copied'); return }
  if (window.isSecureContext && navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => toast('Link copied'), () => toast('Could not copy link'))
    return
  }
  toast('Could not copy link')
}
const copyBtn = (label, text, fk) => h('button', { class: 'btn', 'data-fk': fk || null, disabled: !text, title: text || 'Nothing to copy yet.', onclick: () => copyText(text) }, label)

// Holds the lists still while a finger is down, so an update never moves a button mid-press. Source groups that
// answered during the press wait in srcHeld and are drawn when it ends.
let pressing = false, refreshQueued = false, player = null, playerEntry = null, lastResumeSave = 0
let playerOpener = null, playerSeq = 0, playerState = 0
let srcHeld = null // null, or { names: Set of source groups whose answer is waiting for the press to end, said: the status line for it }
// Where the mouse rests (never a finger, which leaves): what a redraw above it must not move.
let srcPointer = null
addEventListener('pointerdown', () => { pressing = true })
addEventListener('pointermove', ev => { srcPointer = ev.pointerType === 'mouse' ? [ev.clientX, ev.clientY] : null }, { passive: true })
document.documentElement.addEventListener('mouseleave', () => { srcPointer = null })
for (const evName of ['pointerup', 'pointercancel', 'blur']) {
  addEventListener(evName, () => {
    if (!pressing) return
    pressing = false
    if (refreshQueued) flushRefresh(0)
    if (srcHeld) setTimeout(srcFlush, 0)
  })
}

const S = { status: {}, sources: { sources: [], discovered: [], published: [] }, entries: [], jobs: [], plugins: [], cast: null, chromecast: { devices: [], status: null, failClosed: null }, settings: null, identity: null, metaSources: null }
const plugin = name => S.plugins.find(p => p.name === name) || {}
// The sources this page can search, in the order their groups are drawn: the one that can hold the better
// copy first. Display names only; the ids stay off screen.
const SOURCES = [['soulseek', 'Soulseek'], ['youtube', 'YouTube'], ['soundcloud', 'SoundCloud'], ['rumble', 'Rumble']]
const SOURCE_NAMES = new Set(SOURCES.map(s => s[0]))
const sourceLabel = name => (SOURCES.find(s => s[0] === name) || [name, 'This source'])[1]
// A copy saved from YouTube or SoundCloud is lossy at about 128 kbps, and its id says where it came from.
const YT_CODEC = 'AAC 128 kbps'
const YT_LABEL = 'YouTube · ' + YT_CODEC
const SC_LABEL = 'SoundCloud · 128 kbps'
const isYt = e => String((e && e.id) || '').startsWith('yt:')
const isSc = e => String((e && e.id) || '').startsWith('sc:')
const setting = key => S.settings && S.settings.settings[key]
const sval = key => setting(key) ? setting(key).value : undefined

// ---- Places. The address names the place: the rooms (Home, Listen, Watch, Discover), the page of one album, artist
// or title, a person's shelf, Search, Add to library and the relay's own pages. An old link keeps working: #library is
// Home, #music is Listen, #find is Search, and #tv opens the TVs dialog over the room this browser was in last. With
// no place in the address the page opens the room this browser was in last, and Home on a first visit.
const PLACES = { home: 'Home', listen: 'Listen', watch: 'Watch', discover: 'Discover', album: 'Album', artist: 'Artist', title: 'Title', similar: 'Similar', shelf: 'Shelf', search: 'Search', add: 'Add to library', playing: 'Music player', channels: 'Channels', sharing: 'Sharing', settings: 'Settings' }
const OLD_PLACES = { library: 'home', music: 'listen', find: 'search', network: 'sharing' }
const ROOMS = ['home', 'listen', 'watch', 'discover']
// A page of its own belongs to a room: the room stays lit in the bar, and leaving the page returns to it.
const DETAIL_ROOM = { album: 'listen', artist: 'listen', title: 'watch' }
const PAGE_ROOM = { shelf: 'discover', playing: 'listen', similar: 'watch' }
const ROOM_KEY = 'peartube-room'
let tab = 'home'
let placeArg = ''
let cameFrom = ''
let savedListenDetail = false
function lastRoom () {
  let last = ''
  try { last = localStorage.getItem(ROOM_KEY) || '' } catch {}
  return ROOMS.includes(last) ? last : 'home'
}
function readPlace () {
  const raw = location.hash.slice(1)
  const cut = raw.indexOf('/')
  const named = cut < 0 ? raw : raw.slice(0, cut)
  const name = OLD_PLACES[named] || named
  let arg = ''
  try { arg = cut < 0 ? '' : decodeURIComponent(raw.slice(cut + 1)) } catch {}
  if (Object.hasOwn(PLACES, name)) return { name, arg }
  return { name: lastRoom(), arg: '', tvs: named === 'tv' }
}
// A place opens at its top, and Back or Forward returns to where the reader was. Each history entry gets a number
// the first time it is shown; the last scroll position seen under that number is kept while the page lives.
const scrollAt = new Map()
const placeBase = Date.now()
let placeSeq = 0
let placeId = 0
if ('scrollRestoration' in history) history.scrollRestoration = 'manual'
// While a position is being put back (scrollBack), the page's own clamped scrolls are not the reader's and are not
// kept; a wheel, touch, key or press by the reader ends the putting back.
let restoring = 0
addEventListener('scroll', () => { if (placeId && restoring !== placeId) scrollAt.set(placeId, scrollY) }, { passive: true })
for (const type of ['wheel', 'touchstart', 'keydown', 'pointerdown']) addEventListener(type, () => { restoring = 0 }, { passive: true, capture: true })
function enterPlace () {
  const st = history.state
  let id = st && st.place
  const back = typeof id === 'number' && scrollAt.has(id)
  if (typeof id !== 'number') {
    id = placeBase + ++placeSeq
    history.replaceState({ ...st, place: id }, '')
  }
  placeId = id
  return back ? scrollAt.get(id) : 0
}
// Go to a place and do something there once it is drawn (scroll to a card, focus a field).
let afterPlace = null
function goPlace (hash, then) {
  if (location.hash === hash) { if (then) then(); return }
  afterPlace = then || null
  location.hash = hash
}
function showTab () {
  const place = readPlace()
  const fromSavedListen = savedMusicView()
  cameFrom = tab
  tab = place.name
  // At hashchange history.state already belongs to the destination. Carry
  // the previous detail's origin separately for album ↔ artist links.
  if (tab === 'album' || tab === 'artist') {
    savedListenDetail = history.state?.savedListen ?? fromSavedListen
    if (history.state?.savedListen == null) history.replaceState({ ...history.state, savedListen: savedListenDetail }, '')
  } else savedListenDetail = false
  placeArg = place.arg
  if (tab === 'watch') {
    watchSaved = history.state?.savedWatch ?? watchSaved
    if (history.state?.savedWatch == null) history.replaceState({ ...history.state, savedWatch: watchSaved }, '')
  }
  if (tab === 'title' && history.state?.savedWatch == null) {
    history.replaceState({ ...history.state, savedWatch: cameFrom === 'watch' && watchSaved }, '')
  }
  // #tv (the TV page before the TVs became a dialog) names the room it shows, so Back and a reload come back to it.
  if (place.tvs) history.replaceState(history.state, '', '#' + tab)
  const room = DETAIL_ROOM[tab] || PAGE_ROOM[tab] || tab
  if (ROOMS.includes(room)) { try { localStorage.setItem(ROOM_KEY, room) } catch {} }
  const top = enterPlace()
  for (const a of document.querySelectorAll('[data-tab]')) a.setAttribute('aria-current', a.dataset.tab === room ? 'page' : 'false')
  for (const s of document.querySelectorAll('[data-panel]')) s.hidden = s.dataset.panel !== (DETAIL_ROOM[tab] ? 'detail' : tab)
  $('placeName').textContent = PLACES[tab]
  document.body.classList.toggle('at-search', tab === 'search')
  showFindWords(place.arg)
  // A page says how well the files it lists stream here, and asks again every 3 s while it is open. Leaving it
  // stops the asking: nothing polls a page nobody is looking at.
  if (DETAIL_ROOM[tab]) { if (!infoTimer) infoTimer = setInterval(pollInfo, 3000) }
  else { clearInterval(infoTimer); infoTimer = 0; infoShown.clear(); infoWatched.clear(); detailRenderSig = ''; detailPlaceKey = '' }
  if (tab === 'settings') renderSettings()
  if (tab === 'shelf') showShelf(place.arg)
  if (tab === 'similar') showSimilarPage(place.arg)
  else stopSimilarPage()
  if (tab !== 'sharing' && typeof stopNetScene === 'function') stopNetScene()
  if (tab === 'discover' && cameFrom !== tab) discoverOpened()
  render()
  paintBar()
  scrollBack(top)
  const then = afterPlace
  afterPlace = null
  if (then) then()
  if (place.tvs) openTvs()
}
// Back to a long page: its rows may still be drawing, so the position is asked for again until the page is tall
// enough or a second has passed.
function scrollBack (top) {
  scrollTo(0, top)
  if (!top || Math.abs(scrollY - top) < 2) return
  const id = restoring = placeId
  const until = Date.now() + 1000
  const again = () => {
    if (restoring !== id || placeId !== id) return
    scrollTo(0, top)
    if (Math.abs(scrollY - top) < 2 || Date.now() > until) { restoring = 0; return }
    requestAnimationFrame(again)
  }
  requestAnimationFrame(again)
}
addEventListener('hashchange', showTab)

// ---- Overlays. Menus and dialogs are <dialog> elements that open modal, so the browser keeps focus inside and makes
// the page behind inert. This adds the rest: one overlay at a time; a click or tap outside, Escape, Back and the close
// control all close it; typed text is asked about before it goes; focus returns to the control that opened it; the
// page behind does not scroll. A menu is made when it opens and removed when it closes.
let overlay = null // { el, opener }
let overlayPress = null
let overlayBacking = null // set while history.back() runs after a close
let overlayDownOutside = false
const shownEl = el => !!el && el.isConnected && el.getClientRects().length > 0 && !el.disabled
const outsideBox = (el, e) => { const r = el.getBoundingClientRect(); return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom }
const narrowScreen = () => matchMedia('(max-width: 700px)').matches
const overlayMark = el => el.id || 'menu'
addEventListener('pointerdown', e => {
  overlayPress = e.target instanceof Element ? e.target.closest('a,button,[role=button],summary') : null
  overlayDownOutside = !!overlay && e.target === overlay.el && outsideBox(overlay.el, e)
}, true)
addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') overlayPress = document.activeElement }, true)
// A menu opens beside its control; on a narrow screen the style sheet makes it a sheet at the bottom.
function placeMenu (el, anchor) {
  el.style.left = el.style.top = ''
  if (narrowScreen() || !shownEl(anchor)) return
  const a = anchor.getBoundingClientRect()
  const w = el.offsetWidth
  const tall = el.offsetHeight
  const left = Math.max(8, Math.min(a.right - w, innerWidth - w - 8))
  const below = a.bottom + 6
  const top = below + tall <= innerHeight - 8 ? below : Math.max(8, a.top - tall - 6)
  el.style.left = left + 'px'
  el.style.top = top + 'px'
}
async function openOverlay (el, opts = {}) {
  if (!el) return
  if (overlayBacking) await overlayBacking
  let opener = opts.opener || overlayPress || document.activeElement
  let replace = false
  if (overlay) {
    if (overlay.el === el) return
    // An overlay that opens from inside another takes its place, and its opener.
    if (overlay.el.contains(opener)) opener = overlay.opener
    const old = overlay.el
    overlay = null
    if (old.open) old.close()
    if (old.dataset.temp) old.remove()
    replace = true
  }
  overlay = { el, opener }
  el._dirty = false
  el._then = null
  const ask = el.querySelector('.ask')
  if (ask) ask.hidden = true
  if (!el.isConnected) document.body.append(el)
  document.documentElement.classList.add('has-overlay')
  el.showModal()
  if (el.classList.contains('menu')) placeMenu(el, opts.anchor || opener)
  if (replace) history.replaceState({ ...history.state, overlay: overlayMark(el) }, '')
  else history.pushState({ ...history.state, overlay: overlayMark(el) }, '')
  el.dispatchEvent(new CustomEvent('overlay-open', { detail: opts }))
}
// how: 'ui' when a control, a key or a click outside closes it (its history entry is dropped), 'back' when the
// browser's Back already dropped it, 'view' when the view changed under it.
function closeOverlay (how = 'ui') {
  if (!overlay) return overlayBacking || Promise.resolve()
  const { el, opener } = overlay
  overlay = null
  el._dirty = false
  if (el.open) el.close()
  document.documentElement.classList.remove('has-overlay')
  el.dispatchEvent(new CustomEvent('overlay-close'))
  if (el.dataset.temp) el.remove()
  if (shownEl(opener)) opener.focus({ preventScroll: true })
  if (how === 'ui' && history.state && history.state.overlay) {
    overlayBacking = new Promise(resolve => {
      const done = () => { removeEventListener('popstate', done); clearTimeout(timer); overlayBacking = null; resolve() }
      const timer = setTimeout(done, 500)
      addEventListener('popstate', done)
      history.back()
    })
    return overlayBacking
  }
  return Promise.resolve()
}
// Typed text is asked about before it goes, in forms that say so with data-confirm: on the close control, Escape, a
// click outside, a link inside the overlay, Back and reload. Cancel throws it away on purpose.
const overlayAsks = el => !!el && el._dirty && !!el.querySelector('form[data-confirm]')
// then: what to do once the overlay is closed (a link inside it goes to its place).
function askOrClose (el, then) {
  if (!overlayAsks(el)) return closeOverlay('ui').then(() => { if (then) then() })
  el._then = then || null
  let ask = el.querySelector('.ask')
  if (!ask) {
    ask = h('div', { class: 'ask', role: 'group', 'aria-label': 'Discard what you typed?' }, h('span', null, 'Discard what you typed?'),
      h('button', { class: 'btn', 'data-keep': true }, 'Keep editing'), h('button', { class: 'btn armed', 'data-discard': true }, 'Discard'))
    el.append(ask)
  }
  ask.hidden = false
  ask.querySelector('[data-keep]').focus()
}
addEventListener('click', e => {
  if (!overlay) return
  const el = overlay.el
  const t = e.target instanceof Element ? e.target : null
  if (!t) return
  if (t === el) { if (overlayDownOutside && outsideBox(el, e)) askOrClose(el); return }
  if (!el.contains(t)) return
  if (t.closest('[data-keep]')) { el._then = null; el.querySelector('.ask').hidden = true; const f = el.querySelector('input,select,textarea'); if (f) f.focus(); return }
  if (t.closest('[data-discard]')) { const then = el._then; el._then = null; closeOverlay('ui').then(() => { if (then) then() }); return }
  if (t.closest('[data-cancel]')) { e.preventDefault(); closeOverlay('ui'); return }
  if (t.closest('[data-close]')) { e.preventDefault(); askOrClose(el); return }
  // A link inside an overlay closes it first, so that Back from the next place does not land on the overlay's entry.
  const link = t.closest('a[href^="#"]')
  if (link) { e.preventDefault(); const href = link.getAttribute('href'); askOrClose(el, () => { location.hash = href }); return }
  // A menu item has done its work: the menu goes, unless the item changes something in place (data-stay).
  if (el.classList.contains('menu') && t.closest('button') && !t.closest('[data-stay]')) closeOverlay('ui')
})
document.addEventListener('cancel', e => { if (overlay && e.target === overlay.el) { e.preventDefault(); askOrClose(overlay.el) } }, true)
// The browser closes a dialog by itself on a second Escape; the bookkeeping must follow.
document.addEventListener('close', e => { if (overlay && e.target === overlay.el) closeOverlay('ui') }, true)
document.addEventListener('input', e => { const d = e.target instanceof Element ? e.target.closest('dialog') : null; if (d) d._dirty = true }, true)
addEventListener('popstate', e => {
  if (!overlay || (e.state && e.state.overlay === overlayMark(overlay.el))) return
  if (!overlayAsks(overlay.el)) { closeOverlay('back'); return }
  // Back on typed text: the overlay's history entry comes back, and the person is asked.
  history.pushState({ ...history.state, overlay: overlayMark(overlay.el) }, '')
  askOrClose(overlay.el)
})
addEventListener('hashchange', () => { if (overlay) closeOverlay('view') })
// A reload or a closed tab with typed text in an overlay gets the browser's own question.
addEventListener('beforeunload', e => { if (overlay && overlayAsks(overlay.el)) { e.preventDefault(); e.returnValue = '' } })
addEventListener('resize', () => { if (overlay && overlay.el.classList.contains('menu')) placeMenu(overlay.el, overlay.opener) })
// Up and Down move through a menu, as a remote control does.
addEventListener('keydown', e => {
  if (!overlay || !overlay.el.classList.contains('menu') || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return
  const items = [...overlay.el.querySelectorAll('button,a[href]')].filter(shownEl)
  if (!items.length) return
  e.preventDefault()
  const i = items.indexOf(document.activeElement)
  items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1) + items.length) % items.length].focus()
})
// A reload on an entry that an overlay made leaves no overlay open: forget the mark.
if (history.state && history.state.overlay) { const s = { ...history.state }; delete s.overlay; history.replaceState(s, '') }
// A menu: a list of actions or links beside its control (a sheet at the bottom of a narrow screen). The control that
// opened it closes it on a second press.
function openMenu (opener, label, items) {
  if (overlay && overlay.opener === opener && overlay.el.classList.contains('menu')) return closeOverlay('ui').then(() => opener.focus({ preventScroll: true }))
  const el = h('dialog', { class: 'menu', 'data-temp': '1', 'aria-label': label }, items, h('hr'), h('button', { class: 'mi', 'data-close': true }, 'Close'))
  return openOverlay(el, { opener })
}

// ---- More: the relay's own pages fold into a menu when the bar has no room for them in a row.
$('moreBtn').onclick = ev => openMenu(ev.currentTarget, 'This relay', [
  ...[...$('ownerNav').querySelectorAll('a')].map(a => h('a', { class: 'mi', href: a.getAttribute('href'), 'aria-current': a.getAttribute('aria-current') }, a.textContent)),
  h('hr'),
  h('button', { class: 'mi', 'data-stay': true, onclick: e => { $('themeToggle').click(); e.currentTarget.textContent = themeLabel(document.documentElement.dataset.theme || 'system') } }, themeLabel(document.documentElement.dataset.theme || 'system'))
])

// ---- Loading
// The page names its loading or offline state where nothing else can move it.
function paintBoot () {
  const b = $('bootNote')
  if (!b) return
  b.hidden = needsToken || !!S.loaded
  const failed = !b.hidden && Boolean(S.loadError)
  b.classList.toggle('err', failed)
  $('bootMsg').textContent = !failed ? 'Loading the library…'
    : S.offline && !S.loadError.status ? 'Cannot reach the relay. Check that it is running, then try again.'
      : 'The library did not load: ' + S.loadError.message
  $('bootRetry').hidden = !failed
  document.body.classList.toggle('loaded', !!S.loaded)
}
$('bootRetry').onclick = () => { S.loadError = null; paintBoot(); refresh() }
const playerBlocking = () => Boolean(player && !$('playerModal').classList.contains('mini'))
// One refresh at a time. A call while one runs gets one more pass after it, never a second set of requests in
// parallel: /v1/entries is the whole library, and overlapping copies of it starve the first paint on a slow link.
let refreshing = null, refreshAgain = false
let refreshTimer = 0, refreshBegan = -Infinity, eventOwed = false
// Every full read has a number: a status answer from before a newer one began is dropped.
let refreshCount = 0, idleTicks = 0, statusAsked = false
// A read that gets no new byte for this long fails, so that it cannot hold up every later refresh.
const READ_SILENCE_MS = 120000
// A relay event asks for a refresh: 250 ms later, and at least 4 s after the last one began. A busy relay sends many
// events a second, so a wait is never started again, and events during a refresh get one more after it.
// A button calls refresh() itself and does not wait here.
function soon () {
  if (refreshing) { eventOwed = true; return }
  if (!refreshTimer) refreshTimer = setTimeout(() => { refreshTimer = 0; refresh() }, Math.max(250, Math.min(4000, refreshBegan + 4000 - Date.now())))
}
function refresh () {
  if (refreshing) { refreshAgain = true; return refreshing }
  return refreshing = (async () => {
    try {
      do { refreshAgain = false; await refreshNow() } while (refreshAgain)
    } finally {
      refreshing = null
      if (eventOwed) { eventOwed = false; soon() }
    }
  })()
}
// Starts the read that waited for a press or the player. It answers a waiting event too: one read, not two.
function flushRefresh (ms) {
  refreshQueued = false
  if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = 0 }
  setTimeout(refresh, ms)
}
async function refreshNow () {
  if (pressing || playerBlocking()) { refreshQueued = true; return }
  // This read answers every event so far.
  refreshCount++
  idleTicks = 0
  refreshBegan = Date.now()
  if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = 0 }
  eventOwed = false
  // The reads of this pass end with it: a library still on its way would run beside the one of the next try.
  const cuts = []
  const read = path => api(path, { silence: READ_SILENCE_MS, cuts })
  try {
    // A job missing from a list asked for after it started is gone (dismissed or trimmed), not yet to come.
    const asked = Date.now()
    const status = read('/v1/status')
    // Before the first library lands, the header shows the relay's real peers instead of "0 peers".
    const first = !S.loaded
    if (first) status.then(st => { S.status = st; recordNetSample(st) }, () => {})
    const [st, src, ent, jb, pl, set, ident, , pr, ext] = await Promise.all([
      status, read('/v1/sources'), read('/v1/entries'), read('/v1/jobs'),
      read('/v1/plugins').catch(() => ({ plugins: [] })),
      // Another tab, a reopen or the relay itself can change settings; reload them once this page may see them.
      S.settings ? read('/v1/settings').catch(() => S.settings) : null,
      S.settings ? read('/v1/identity').catch(() => S.identity) : null,
      S.settings ? readVault() : null,
      S.settings ? read('/v1/pair/status').catch(() => S.pair) : null,
      S.settings && !needsToken ? read('/v1/external/config').catch(() => extCfg) : null
    ])
    Object.assign(S, { status: st, sources: src, entries: ent.results || [], jobs: jb.jobs || [], jobsAsked: asked, plugins: pl.plugins || [], offline: false, relayError: null })
    if (videoQueue.length) updateVideoQueueControls()
    if (!first && typeof recordNetSample === 'function') recordNetSample(st)
    if (set) S.settings = set
    if (ident) S.identity = ident
    if (pr) S.pair = pr
    if (ext) {
      extCfg = ext
      extCfgLoaded = true
      const card = $('externalSettingsCard')
      if (tab === 'settings' && card && !card.contains(document.activeElement)) paintExternalSettings()
    }
    noticeJobs(!S.loaded)
    S.loaded = true
    S.loadError = null
    restoreMusic()
  } catch (err) {
    for (const cut of cuts) cut.abort()
    noteRelayFailure(err)
    // Before the first library, the loading space turns into this error with a retry instead of loading forever.
    S.loadError = err
  }
  paintBoot()
  if (pressing || playerBlocking()) { refreshQueued = true; return }
  render()
  if (S.jobs.some(srcActive)) pollMirrors()
  if (tab === 'settings') refreshSettingsView()
}
// One rule for every read of the relay: a failed fetch means it cannot be reached; an HTTP error means it answered
// with an error. Either way the page keeps the last library it saw and says so; only a full refresh clears it.
function noteRelayFailure (err) {
  const answered = Boolean(err && err.status)
  S.offline = !needsToken && !answered
  S.relayError = !needsToken && answered ? err : null
}
function paintOfflineBar () {
  const bar = $('offlineBar')
  // Before the first library the boot note says what failed.
  const relayError = S.loaded && S.relayError
  bar.hidden = !S.offline && !relayError
  bar.textContent = relayError
    ? 'The relay answered with an error: ' + relayError.message + '. The page shows the last library it saw.'
    : 'Cannot reach the relay. The page shows the last library it saw.'
}
let settingsShown = ''
function refreshSettingsView () {
  loadMetaSources()
  const shown = JSON.stringify([S.settings, S.status.privateGuard ? S.status.privateGuard.port : 0])
  if (shown === settingsShown || $('settingsBody').contains(document.activeElement)) return
  renderSettings()
}
// ---- The vault's state. Several requests can answer with it at once (the 4-second poll, a relay event, a button);
// the one asked last wins, so a slow old answer cannot undo a lock. Discover is told of every lock and unlock.
let vaultAsked = 0, vaultTold = 0
// Counts the reasons to look at the vault, and the first word on it: see askEmptyAgain.
let vaultNews = 0
// Counts the locks: what was asked for before one must not name anyone after it.
let vaultLocks = 0
// Why the last read failed. Until the first clear answer on the vault nobody knows if the follow list may be shown.
// Only an old relay without the route (404) has nothing to hide; a refusal or a broken answer says nothing.
let vaultError = null
const vaultKnown = () => Boolean(S.vault || (vaultError && vaultError.status === 404))
const vaultClear = v => Boolean(v) && typeof v.configured === 'boolean' && typeof v.locked === 'boolean'
const vaultLocked = () => Boolean(S.vault && S.vault.configured && S.vault.locked)
async function askVault (path, opts, key) {
  const asked = ++vaultAsked
  const r = await api(path, opts)
  setVault(key ? r[key] : r, asked)
  return r
}
// All readers share the read on its way. After its answer comes a pause: vaultCheck() then waits for the end of it.
const VAULT_PAUSE_MS = 1000
let vaultRead = null, vaultPause = 0, vaultOwed = false
function readVault () {
  if (vaultRead) return vaultRead
  clearTimeout(vaultPause)
  vaultPause = 0
  vaultOwed = false
  const read = vaultRead = askVault('/v1/vault/status', { silence: READ_SILENCE_MS }).then(r => {
    if (!vaultClear(r)) throw new Error(DISC_UNKNOWN)
  }).catch(err => {
    if (read !== vaultRead) return
    if (!vaultKnown()) vaultError = err
    if (!S.vault && tab === 'discover') renderDiscoverV2(false)
  }).then(() => {
    if (read !== vaultRead) return
    vaultRead = null
    vaultPause = setTimeout(() => { vaultPause = 0; if (vaultOwed) readVault() }, VAULT_PAUSE_MS)
  })
  return vaultRead
}
function setVault (vault, asked) {
  if (!vaultClear(vault) || asked < vaultTold) return
  vaultTold = asked
  const was = vaultLocked()
  const first = !S.vault
  S.vault = vault
  if (first) vaultNews++
  if (vaultLocked() !== was) {
    emptyAsked = false
    discVaultTurned()
  } else if (first && discState.loaded && !discState.creators.length && askEmptyAgain(0)) reloadDiscover()
  else if (first && tab === 'discover') renderDiscoverV2(false)
}
// An empty Discover answer can come from a lock this page never saw, already over. True when there was a reason to
// look at the vault since the count news was taken, and only once until the vault turns: a busy relay sends many events.
let emptyAsked = false
function askEmptyAgain (news) {
  if (emptyAsked || news === vaultNews || !S.vault || !S.vault.configured || S.vault.locked) return false
  return (emptyAsked = true)
}
// Looks for a lock on its own, whatever refresh() does and whatever the last answer was: at a relay event, at every
// tick of a page that is visible, plays full screen or has a refresh under way, and when a hidden tab comes back.
function vaultCheck () {
  vaultNews++
  if (vaultRead || vaultPause) vaultOwed = true
  else readVault()
}
let settingsLoaded = false
async function loadSettings () {
  try { S.settings = await api('/v1/settings') } catch (err) { void err; S.settings = null }
  try { S.identity = S.settings ? await api('/v1/identity') : null } catch (err) { void err; S.identity = null }
  if (S.settings && !S.vault) await readVault()
  // The page no longer re-reads everything every few seconds, so a pairing already under way shows from the start.
  try { S.pair = S.settings ? await api('/v1/pair/status') : null } catch (err) { void err; S.pair = null }
  if (S.settings && !needsToken) loadExternalConfig()
  settingsLoaded = true
  if (tab === 'settings') renderSettings()
  render()
}
async function loadCast () {
  try { S.cast = await api('/v1/cast/status') } catch { S.cast = null }
  renderCast()
}
async function loadChromecast () {
  try {
    const [d, st] = await Promise.all([api('/v1/chromecast/devices'), api('/v1/chromecast/status')])
    S.chromecast.devices = (d && d.devices) || []
    S.chromecast.status = st || null
    if (st && st.active) S.chromecast.failClosed = null
  } catch (err) {
    void err
    S.chromecast.status = null
  }
  renderChromecast()
  renderCastBar()
}

function render () {
  paintOfflineBar()
  renderPills()
  renderNetPill()
  if (tab === 'home') renderHome()
  if (tab === 'listen') renderMusic()
  if (tab === 'watch') renderLibrary()
  if (DETAIL_ROOM[tab]) renderDetail()
  if (tab === 'search') renderFind()
  if (tab === 'discover') renderDiscover()
  if (tab === 'add') renderAdd()
  if (tab === 'channels') renderChannels()
  if (tab === 'sharing') renderSharing()
  renderCastBar()
}

// ---- Header: only what needs the reader now. Peer counts and rates are on the Sharing page.
function renderPills () {
  const pills = []
  if (S.offline) pills.push(h('span', { class: 'pill warn' }, 'The relay cannot be reached'))
  // An album being added runs for minutes; the header says so on every tab, and a press goes to its progress. A
  // percentage only when every running job knows its total (a YouTube save never does).
  const adding = S.jobs.filter(srcActive)
  if (!S.offline && adding.length) {
    const total = adding.every(j => j.total > 0) ? adding.reduce((n, j) => n + j.total, 0) : 0
    const pct = total ? Math.min(99, Math.floor(adding.reduce((n, j) => n + (j.bytes || 0), 0) / total * 100)) : null
    const btn = h('button', { class: 'pill busy', type: 'button' }, 'Adding' + (adding.length > 1 ? ' ' + adding.length + ' albums' : '') + (pct != null ? ' ' + pct + '%' : ''))
    btn.onclick = () => goPlace('#search', () => $('srcJobs').scrollIntoView({ block: 'center' }))
    pills.push(btn)
  }
  const restart = S.settings ? (S.settings.restartNeeded || []).filter(k => k !== 'channel').length : 0
  if (restart) {
    const btn = h('button', { class: 'pill warn', type: 'button' }, 'Restart to apply ' + plural(restart, 'change', 'changes'))
    btn.onclick = () => act(btn, restartRelay)
    pills.push(btn)
  }
  if (needsToken && !token) pills.push(h('span', { class: 'pill warn' }, 'Read-only until you sign in'))
  $('pills').replaceChildren(...pills)
}
const MIRROR_ACTIVE = new Set(['queued', 'running', 'transferring', 'announcing'])
// When an album lands or fails, say so on whichever tab is open. The first load only learns what is already there.
const jobWas = new Map()
function noticeJobs (first) {
  for (const j of S.jobs) {
    if (!SOURCE_NAMES.has(j.plugin)) continue
    const was = jobWas.get(j.jobId)
    jobWas.set(j.jobId, j.status)
    if (first || was === j.status || (was && !MIRROR_ACTIVE.has(was))) continue
    const title = '“' + (j.title || 'the album') + '”'
    if (j.status === 'done') toast('Added ' + title + ' to your library')
    else if (j.status === 'failed') toast((j.plugin === 'soulseek' ? 'Could not mirror ' + title : 'Could not save ' + title + ' from ' + sourceLabel(j.plugin)) + (j.error ? ': ' + j.error : ''))
  }
}

// ---- Library: add flow
for (const chip of document.querySelectorAll('[data-opens]')) {
  chip.onclick = () => {
    for (const other of document.querySelectorAll('[data-opens]')) {
      const open = other === chip && other.getAttribute('aria-expanded') !== 'true'
      other.setAttribute('aria-expanded', String(open))
      $(other.dataset.opens).hidden = !open
      if (open) $(other.dataset.opens).querySelector('input, button').focus()
    }
    $('preview').hidden = true
    say('addMsg', '')
    renderFeeds()
  }
}

const HEX = /^[0-9a-f]{64}$/i
$('addForm').onsubmit = async ev => {
  ev.preventDefault()
  const val = $('addInput').value.trim()
  say('addMsg', '')
  $('preview').hidden = true
  if (!val) return say('addMsg', 'Paste a link to a video, a page, or a channel.', true)
  if (/^peartube:/i.test(val)) {
    return act($('addBtn'), async () => {
      const watch = /^peartube:(?:[/][/])?watch[/]/i.test(val)
      const access = /^peartube:(?:[/][/])?access[/]/i.test(val)
      const r = await api((watch || access) ? '/v1/open' : '/v1/sources', { body: { uri: val } })
      $('addInput').value = ''
      say('addMsg', watch ? 'Opened. It is in your library now.' : access ? 'Pass saved. Subscriber videos are unlocked.' : 'Following ' + ((r.source && r.source.alias) || 'the channel') + '.')
      refresh()
    }, 'addMsg')
  }
  if (HEX.test(val)) {
    return goPlace('#channels', () => {
      $('followInput').value = val
      $('followInput').dispatchEvent(new Event('input'))
      $('followName').focus()
    })
  }
  if (!/^https?:[/][/]/i.test(val)) return say('addMsg', 'That is not a link. Links start with https://', true)
  await act($('addBtn'), async () => {
    say('addMsg', 'Looking at the link…')
    const r = await api('/v1/identify', { body: { url: val } })
    say('addMsg', '')
    renderPreview(val, r)
  }, 'addMsg')
}

function kindEyebrow (kind) {
  if (kind === 'show' || kind === 'Series') return 'Series'
  if (kind === 'movie' || kind === 'Movie' || kind === 'Film') return 'Film'
  if (kind === 'video' || kind === 'Clip') return 'Clip'
  return ''
}
function generatedPoster (title, cls, kind) {
  const name = (title || 'Untitled').trim()
  const hVal = [...name].reduce((n, c) => (n * 31 + c.codePointAt(0)) % 360, 7)
  const variant = 'v' + (hVal % 4)
  const longCls = name.length > 32 ? ' long' : ''
  const eyebrow = kindEyebrow(kind)
  return h('div', { class: 'poster gen ' + variant + longCls + (cls ? ' ' + cls : ''), style: '--h:' + hVal },
    h('span', { class: 'poster-kind' }, eyebrow || 'Video'),
    h('span', { class: 'poster-title' }, name))
}
function posterBox (src, title, cls, kind) {
  const box = generatedPoster(title, cls, kind)
  if (src) {
    const img = h('img', { class: 'poster' + (cls ? ' ' + cls : ''), alt: '', loading: 'lazy', decoding: 'async', fetchpriority: 'low', src })
    img.onerror = () => img.replaceWith(box)
    return img
  }
  return box
}

function renderPreview (url, r) {
  const p = $('preview')
  const link = r.link
  const isPage = link.kind === 'page'
  const facts = [link.site || r.site, link.uploader, duration(link.duration), r.parsed.resolution, size(link.size)].filter(Boolean)
  let audioOnly = isPage && Boolean(r.audioOnly || r.suggestedAudio || link.audioOnly)
  const choices = [...r.candidates.map(c => ({ id: c.id, title: c.title, label: c.title, poster: c.poster, sub: c.type === 'series' ? 'Episode' : 'Movie' })),
    { id: r.plain.id, title: r.plain.title, label: r.candidates.length ? 'None of these' : r.plain.title, sub: audioOnly ? 'Audio track' : (isPage ? 'Video' : 'Video file') }]
  const chosen = r.match || r.plain.id
  const titleInput = h('input', { id: 'addTitle', type: 'text', value: (choices.find(c => c.id === chosen) || choices[0]).title, placeholder: 'Big Buck Bunny 2008', required: true })
  const artistInput = isPage ? h('input', { id: 'addArtist', type: 'text', value: (r.music && r.music.artist) || link.uploader || '', placeholder: 'Artist' }) : null
  const artistField = isPage ? h('div', { class: 'field', hidden: !audioOnly }, h('label', { for: 'addArtist' }, 'Artist'), artistInput) : null
  const audioToggle = isPage ? h('label', { class: 'switch' },
    h('input', { id: 'addAudioOnly', type: 'checkbox', role: 'switch', checked: audioOnly, onchange: ev => { audioOnly = ev.target.checked; artistField.hidden = !audioOnly } }),
    h('span', null, 'Audio only')) : null
  let privOnly = false
  const privToggle = h('label', { class: 'switch' },
    h('input', { type: 'checkbox', role: 'switch', onchange: ev => { privOnly = ev.target.checked } }),
    h('span', null, 'Subscribers only'))
  const radios = choices.map(c => h('label', { class: 'cand' },
    h('input', { type: 'radio', name: 'cand', value: c.id, checked: c.id === chosen, onchange: () => { titleInput.value = c.title } }),
    c.poster !== undefined ? posterBox(c.poster, c.label) : null,
    h('span', { class: 'grow' }, h('div', null, c.label), h('div', { class: 'meta' }, c.sub))))
  p.replaceChildren(
    h('div', { class: 'row', style: 'flex-wrap:nowrap;align-items:flex-start' },
      link.thumbnail ? posterBox(link.thumbnail, link.name, 'thumb') : null,
      h('div', { class: 'grow' }, h('h3', null, link.name || r.parsed.title), h('div', { class: 'meta' }, facts.join(' · ')))),
    r.candidates.length ? h('fieldset', { class: 'cands' }, h('legend', null, 'Is this one of these?'), radios) : null,
    h('div', { class: 'field' }, h('label', { for: 'addTitle' }, 'Title in your library'), titleInput),
    artistField,
    audioToggle,
    privToggle,
    h('div', { class: 'row' },
      h('button', { class: 'btn primary', type: 'submit', id: 'confirmAdd' }, 'Add to library'),
      h('button', { class: 'btn quiet', onclick: () => { p.hidden = true } }, 'Cancel')))
  p.onsubmit = async ev => {
    ev.preventDefault()
    const picked = p.querySelector('input[name=cand]:checked')
    let id = picked ? picked.value : r.plain.id
    const rawTitle = titleInput.value.trim() || r.plain.title
    let finalTitle = rawTitle
    let music = null
    if (isPage && audioOnly) {
      const artist = artistInput ? artistInput.value.trim() : ((r.music && r.music.artist) || '')
      const trackTitle = artist && rawTitle.startsWith(artist + ' · ') ? rawTitle.slice(artist.length + 3).trim() : rawTitle
      music = { title: trackTitle || rawTitle, ...(artist ? { artist } : {}) }
      if (artist && !rawTitle.startsWith(artist + ' · ')) finalTitle = artist + ' · ' + rawTitle
      if (!id.startsWith('imdb:') && !/:s[0-9]{2}e[0-9]{2,3}$/i.test(id)) id = id + ':s01e01'
    }
    const source = { url, page: isPage, ...(isPage && audioOnly ? { audio: true } : {}) }
    await act($('confirmAdd'), async () => {
      await api('/v1/acquire', { body: { id, title: finalTitle, private: privOnly, source, ...(music ? { music } : {}) } })
      p.hidden = true
      $('addInput').value = ''
      say('addMsg', 'Adding “' + finalTitle + '”.')
      refresh()
    }, 'addMsg')
  }
  p.hidden = false
}

// The import folder is the relay host's (PEARTUBE_WATCH_DIR); the page only asks for a scan and never sees its path.
$('folderForm').onsubmit = async ev => {
  ev.preventDefault()
  await act(ev.submitter, async () => {
    const r = await api('/v1/plugins/watch-dir/run', { body: {} })
    say('addMsg', r.skipped ? 'This relay has no import folder.' : r.busy ? 'A scan is already running.' : 'Scanned the import folder: ' + plural(r.ingested || 0, 'new video', 'new videos') + '.')
    refresh()
  }, 'addMsg')
}
$('feedForm').onsubmit = async ev => {
  ev.preventDefault()
  const url = $('feedInput').value.trim()
  await act(ev.submitter, async () => {
    await saveSettings({ feeds: [...(sval('feeds') || []).map(f => f.ref), url] })
    $('feedInput').value = ''
    say('addMsg', 'Following the feed. Its videos are added as they appear.')
    renderFeeds()
  }, 'addMsg')
}
function renderFeeds () {
  const feeds = sval('feeds') || []
  $('feedList').replaceChildren(...feeds.map(f => h('div', { class: 'entry' }, h('span', null, f.label),
    h('button', { class: 'btn quiet', onclick: e => act(e.currentTarget, async () => { await saveSettings({ feeds: feeds.filter(x => x !== f).map(x => x.ref) }); renderFeeds() }) }, 'Unfollow'))))
}
$('copyForm').onsubmit = async ev => {
  ev.preventDefault()
  const val = $('copyInput').value.trim()
  await act(ev.submitter, async () => {
    const r = await api('/v1/sources', { body: HEX.test(val) ? { key: val.toLowerCase(), kind: 'channel' } : { uri: val } })
    await keepCopy(r.source.key, true)
    $('copyInput').value = ''
    say('addMsg', 'Copying ' + (r.source.alias || 'the channel') + ' to this relay.')
    refresh()
  }, 'addMsg')
}

// ---- Library: jobs and entries
// Copying: the file is already in a followed channel, so the relay takes that copy from peers instead of downloading.
// Albums from music sources have their own card under Find music (srcJobItem); this list is everything else.
const JOB_TEXT = { queued: 'Waiting', copying: 'Copying from peers', running: 'Downloading', announcing: 'Publishing', done: 'Added', failed: 'Failed', cancelled: 'Cancelled' }
function jobItem (j) {
  const active = j.status === 'queued' || j.status === 'copying' || j.status === 'running' || j.status === 'announcing'
  const moving = j.status === 'running' || j.status === 'copying'
  const pct = j.total ? Math.min(100, Math.round((j.bytes || 0) / j.total * 100)) : null
  const verb = j.status === 'copying' ? 'Copying from peers' : 'Downloading'
  const status = moving && j.bytes != null
    ? (pct != null ? verb + ' ' + pct + '% of ' + size(j.total) : verb + ' · ' + size(j.bytes))
    : JOB_TEXT[j.status] || j.status
  const tagClass = j.status === 'done' ? 'tag ok' : j.status === 'failed' ? 'tag bad' : 'tag'
  return h('div', { class: 'item job' },
    h('div', { class: 'info' },
      h('div', { class: 'name' }, j.title || 'Untitled'),
      h('div', { class: 'meta' }, h('span', { class: tagClass }, status), j.status === 'done' && j.size ? ' ' + size(j.size) : ''),
      j.error && (j.status === 'failed' || j.status === 'announcing') ? h('div', { class: 'meta err wrap' }, j.error) : null,
      moving ? h('div', { class: 'bar-track' }, h('div', { style: 'width:' + (pct == null ? 100 : pct) + '%' })) : null),
    h('div', { class: 'acts' }, h('button', { class: 'btn quiet', onclick: e => act(e.currentTarget, async () => { await api('/v1/jobs/' + j.jobId, { method: 'DELETE' }); refresh() }) }, active ? 'Cancel' : 'Dismiss')))
}
function renderJobs () {
  const recent = Date.now() - 6 * 3600_000
  const jobs = S.jobs.filter(j => !SOURCE_NAMES.has(j.plugin) && (j.status !== 'done' || j.created > recent)).sort((a, b) => b.created - a.created).slice(0, 20)
  $('jobsWrap').hidden = !jobs.length
  $('jobCount').textContent = jobs.length ? String(jobs.length) : ''
  $('jobs').replaceChildren(...jobs.map(jobItem))
}

// ---- Library: one tile per title (the relay already returns one entry per file). Episodes group under their show,
// numbered from the id, since their titles are usually just the show's name.
// A replica that has every block holds the file as fully as its owner does.
const saved = e => e.local || e.cachedBytes >= e.size
// What this relay holds of one file: an owned file reports its whole size, a mirrored or pinned one what is on disk,
// plus the other copies of that file the listing folded into the entry (copyBytes: a film that failed over to a
// second publisher's copy holds bytes of both).
const heldBytes = e => Math.min(Number(e.cachedBytes) || 0, Number(e.size) || 0) + (Number(e.copyBytes) || 0)
// A row holds its own file and the other copies merged into it (an album track saved from two releases).
const rowHeldBytes = i => heldBytes(i.e) + (i.alts || []).reduce((n, a) => n + heldBytes(a), 0)
// "Saved here" keeps every title with any of its bytes on this relay, in any copy of any row: a series with one
// saved episode and a film still downloading both stay. Kept adds up those same bytes, so the filter lists
// everything the total counts, and whatever no title points to (a removed title's core, blocks outside any file) is
// named apart instead of hiding inside it.
const heldHere = t => t.items.some(i => rowHeldBytes(i) > 0)
// Rows not wholly saved that still hold bytes here in some copy: the tile reads "Partly saved", not "On the network".
const partlyHere = rows => rows.some(i => !saved(i.e) && rowHeldBytes(i) > 0)
function keptBytes (st, entries) {
  const total = (Number(st.blobBytes) || 0) + (Number(st.pinnedBytes) || 0) + (Number(st.cachedBytes) || 0)
  let listed = 0
  for (const e of entries) listed += e.listedBytes ?? heldBytes(e)
  const unlisted = Math.max(0, total - listed)
  return { total, unlisted }
}
function keptText (st, entries) {
  const k = keptBytes(st, entries)
  const maxB = Number(st.cacheMaxBytes) || 0
  return 'Kept ' + size(k.total) +
    (maxB > 0 ? ' · cache ' + size(Number(st.cachedBytes) || 0) + ' of ' + size(maxB) : '') +
    (k.unlisted ? ' · ' + size(k.unlisted) + ' in no title' : '')
}
const playable = e => Boolean(e?.streamUrl && !e.locked)
const readableHere = e => playable(e) && !e.private && saved(e)
const where = e => saved(e) ? 'Saved here' : e.cachedBytes ? 'Partly saved' : 'On the network'
function sourceName (key) {
  const s = (S.sources.sources || []).find(x => x.key === key)
  if (!s || s.writable) return ''
  return s.alias || (s.kind === 'channel' ? 'Channel ' : 'Tracker ') + short(s.key)
}
// Grouping every entry is the most expensive thing this page does, and Home, both rooms, Find, the music bar and
// every page ask for it many times in one frame. The answer stands until a refresh replaces the entries themselves.
let tilesFrom = null
let tilesCache = []
function libraryTiles () {
  if (tilesFrom === S.entries) return tilesCache
  tilesFrom = S.entries
  tilesCache = buildTiles()
  return tilesCache
}
function buildTiles () {
  const tiles = new Map()
  for (const e of S.entries) {
    const m = e.id.match(/^imdb:(tt[0-9]+)(?::s([0-9]+)e([0-9]+))?$/)
    // An imdb: id is a film or an episode. Anything else with a season and an episode is a track of an album
    // (mb:, discogs: and album: ids carry disc and track in that suffix), and is grouped by its series key so an
    // album is one tile with one row per track instead of one loose video per file.
    const music = !m && e.season != null
    const kind = !m ? (music ? 'album' : 'video') : m[2] ? 'show' : 'movie'
    const key = kind === 'video' ? 'v:' + e.id + '/' + e.sha256 : music ? 'album:' + e.seriesKey : kind + ':' + m[1]
    let t = tiles.get(key)
    if (!t) tiles.set(key, t = { key, kind, imdb: m ? m[1] : null, title: e.title.replace(/\\s+S[0-9]+E[0-9]+$/i, ''), items: [] })
    t.items.push({ e, season: m ? (m[2] ? Number(m[2]) : null) : e.season, episode: m ? (m[3] ? Number(m[3]) : null) : e.episode })
  }
  for (const t of tiles.values()) {
    if (t.kind === 'album') continue
    t.items.sort((a, b) => (a.season - b.season) || (a.episode - b.episode) || (b.e.size - a.e.size))
    t.saved = t.items.filter(i => saved(i.e)).length
    t.partial = partlyHere(t.items)
  }
  for (const t of mergeAlbums(tiles)) tiles.set(t.key, t)
  return [...tiles.values()].sort((a, b) => (a.album || a.title).localeCompare(b.album || b.title) || a.title.localeCompare(b.title))
}
// An album is its artist and its name, not its release id: a peer that tagged by release group and another that
// tagged by release announce the same album under two ids, and both land here as one tile. A track held twice is one
// row, playing the copy saved here (or the larger one). The album's name is what most of its tracks' titles say, so
// one badly tagged track ("Untitled album") neither renames the album nor splits it off.
// Case, width and punctuation fold away; so do the accents of Latin and Greek letters. A mark stays where its
// script uses it as a letter: Cyrillic й and ё, and the marks of Indic, Arabic and other scripts. Turkish has two
// i's; both fold to i, and a Greek final sigma folds to σ.
const ACCENT_BASE = /[A-Za-z\\u00C0-\\u024F\\u1E00-\\u1EFF\\u2C60-\\u2C7F\\uA720-\\uA7FF\\u0370-\\u03FF\\u1F00-\\u1FFF]/
const fold = s => String(s || '').toLowerCase().normalize('NFKD')
  .replace(/(.)[\\u0300-\\u036F]+/gu, (all, base) => ACCENT_BASE.test(base) ? base : all)
  .replace(/ı/g, 'i')
  .replace(/ς/g, 'σ')
  .replace(/[^\\p{L}\\p{N}\\p{M}]+/gu, ' ')
  .trim()
function mergeAlbums (tiles) {
  const groups = new Map()
  for (const t of [...tiles.values()]) {
    if (t.kind !== 'album') continue
    tiles.delete(t.key)
    const votes = new Map()
    for (const i of t.items) {
      const a = (i.e.music && i.e.music.artist) || ''
      const name = a && i.e.title.startsWith(a + ' · ') ? i.e.title.slice(a.length + 3) : i.e.title
      const v = votes.get(a + '\\n' + name) || { a, name, n: 0 }
      v.n++
      votes.set(a + '\\n' + name, v)
    }
    const top = [...votes.values()].sort((x, y) => y.n - x.n)[0]
    const id = fold(top.a) + '\\n' + fold(top.name)
    const g = groups.get(id)
    if (g) g.parts.push(t)
    else groups.set(id, { artist: top.a, album: top.name, parts: [t] })
  }
  const albums = [...groups.values()].map(({ artist, album, parts }) => {
    // The release with the most tracks names the tile, so its key stays put when a duplicate arrives or leaves.
    parts.sort((x, y) => (y.items.length - x.items.length) || x.key.localeCompare(y.key))
    const all = parts.flatMap(p => p.items)
      .sort((a, b) => (a.season - b.season) || (a.episode - b.episode) || (saved(b.e) - saved(a.e)) || (b.e.size - a.e.size))
    const items = []
    for (const i of all) {
      const prev = items[items.length - 1]
      if (prev && prev.season === i.season && prev.episode === i.episode && fold(trackName(prev.e)) === fold(trackName(i.e))) {
        prev.copies++
        prev.alts.push(i.e)
      } else items.push({ ...i, copies: 1, alts: [] })
    }
    // A YouTube copy is numbered by whoever saved it, so the same song can sit under another number than the
    // release's own. Matched by name, it becomes one more copy of that row; the copy saved here (or the larger) plays.
    const named = new Map()
    for (const i of items) if (!isYt(i.e) && !named.has(fold(trackName(i.e)))) named.set(fold(trackName(i.e)), i)
    const rows = items.filter(i => {
      const twin = isYt(i.e) && !i.alts.some(a => !isYt(a)) ? named.get(fold(trackName(i.e))) : null
      if (!twin) return true
      if (saved(i.e) && !saved(twin.e)) [twin.e, i.e] = [i.e, twin.e]
      twin.copies += i.copies
      twin.alts.push(i.e, ...i.alts)
      return false
    })
    return {
      key: parts[0].key,
      kind: 'album',
      imdb: null,
      title: artist ? artist + ' · ' + album : album,
      artist,
      album,
      // A YouTube copy beside a release is one more copy, not one more release.
      releases: parts.filter(p => !p.items.every(i => isYt(i.e))).length,
      // Every announce this tile folded, across all its releases: a delete must reach the sibling release ids, not just
      // the one that happened to sort first, or the tile regroups from the survivors and the album reappears.
      keys: parts.flatMap(p => p.items.map(i => i.e.key)),
      items: rows,
      saved: rows.filter(i => saved(i.e)).length,
      partial: partlyHere(rows),
      seed: sleeveHash(fold(artist) + '\\n' + fold(album))
    }
  })
  // One artist's albums sit side by side, so each takes its own sixth of the colour wheel: its hash picks a sixth,
  // and a sibling already there moves it to the next free one. Taken in hash order, an album keeps its colour unless
  // a newcomer lands on its sixth first, which is rare; up to six albums per artist never share a hue.
  const byArtist = new Map()
  for (const t of albums) {
    const k = fold(t.artist)
    if (!byArtist.has(k)) byArtist.set(k, [])
    byArtist.get(k).push(t)
  }
  for (const list of byArtist.values()) {
    const used = new Set()
    for (const t of list.sort((a, b) => a.seed - b.seed)) {
      let slot = Math.floor((t.seed % 360) / 60)
      for (let k = 0; k < 6 && used.has(slot); k++) slot = (slot + 1) % 6
      used.add(slot)
      t.hue = slot * 60 + (t.seed >>> 11) % 36
    }
  }
  return albums
}
function tileLine (t) {
  const n = t.items.length
  if (t.kind === 'show') {
    const seasons = new Set(t.items.map(i => i.season)).size
    return (seasons > 1 ? plural(seasons, 'season', 'seasons') + ' · ' : '') + plural(n, 'episode', 'episodes')
  }
  if (t.kind === 'album') {
    const discs = new Set(t.items.map(i => i.season)).size
    // Size, not length: a length is known only once every track's header is read, and a shelf where some cards
    // say minutes and others megabytes reads as noise. The album's own page says both.
    return [(discs > 1 ? plural(discs, 'disc', 'discs') + ' · ' : '') + plural(n, 'track', 'tracks'), size(t.items.reduce((sum, i) => sum + (i.e.size || 0), 0))].join(' · ')
  }
  const e = t.items[0].e
  return [t.kind === 'movie' ? 'Movie' : 'Clip', n > 1 ? n + ' versions' : size(e.size)].join(' · ')
}
function tileState (t) {
  if (t.saved === t.items.length) return ['Saved here', 'ok']
  if (t.saved || t.partial) return [t.kind === 'show' ? t.saved + ' saved here' : t.kind === 'album' ? t.saved + ' of ' + t.items.length + ' saved here' : 'Partly saved', '']
  return ['On the network', '']
}

// ---- Music library
// An album's picture is the one its own files carry: a FLAC PICTURE block, read from the bytes this relay already
// holds (never a third party: Cover Art Archive from this page would tell it what the relay holds, and /v1/poster
// serves IMDb ids only). Until one is found, and for albums that carry none, the album wears a sleeve made from its
// name: a hue (spread across the artist's albums by mergeAlbums), and from a hash of artist and album a second hue,
// a lightness, an angle and one of three cuts (a sweep, a record, a split), with the album's initials on top. The
// same album is the same sleeve on every reload, and albums by one artist are told apart at a glance.
function sleeveHash (s) {
  let x = 2166136261
  for (let i = 0; i < s.length; i++) x = Math.imul(x ^ s.charCodeAt(i), 16777619)
  // FNV-1a leaves short strings' high bits poorly mixed; a final avalanche spreads every bit the sleeve reads.
  x ^= x >>> 16
  x = Math.imul(x, 0x85ebca6b)
  x ^= x >>> 13
  x = Math.imul(x, 0xc2b2ae35)
  return (x ^ (x >>> 16)) >>> 0
}
const SMALL_WORDS = new Set(['a', 'an', 'the', 'of', 'and', 'in', 'on', 'to', 'for', 'le', 'la', 'les', 'de', 'der', 'die', 'das'])
function monogram (name) {
  const words = String(name || '').split(/[\\s·:/-]+/).filter(Boolean)
  const big = words.filter(w => !SMALL_WORDS.has(w.toLowerCase()))
  const pick = (big.length ? big : words).map(w => [...w][0]).filter(c => /[\\p{L}\\p{N}]/u.test(c))
  return (pick.slice(0, 2).join('') || '♪').toUpperCase()
}
function albumArt (t, cls) {
  const n = t.seed
  const h1 = t.hue
  const h2 = (h1 + 30 + (n >>> 9) % 120) % 360
  const angle = 120 + (n >>> 17) % 120
  const base = 'hsl(' + h1 + ' 62% ' + (42 + (n >>> 3) % 16) + '%)'
  const deep = 'hsl(' + h2 + ' 64% 20%)'
  const shine = 'radial-gradient(circle at 78% 18%, rgba(255,255,255,.22), transparent 46%), '
  const cuts = [
    shine + 'linear-gradient(' + angle + 'deg, ' + base + ', ' + deep + ')',
    'repeating-radial-gradient(circle, rgba(0,0,0,.14) 0 1px, transparent 1px 4px), radial-gradient(circle, ' + base + ' 0 31%, ' + deep + ' 32%)',
    shine + 'linear-gradient(' + angle + 'deg, ' + base + ' 0 54%, ' + deep + ' 54%)'
  ]
  const box = h('div', { class: 'sleeve' + (cls ? ' ' + cls : ''), 'aria-hidden': 'true', style: 'background:' + cuts[(n >>> 25) % 3] },
    h('span', { class: 'sleeve-mono' }, monogram(t.album)))
  albumCover(t).then(src => { if (src) box.append(h('img', { class: 'sleeve-img', alt: '', src })) })
  return box
}
// Try four public files that this relay holds. A missing cover is not a reason to open a private or remote file.
const covers = new Map() // tile key -> Promise of an object URL or null
function albumCover (t) {
  if (!covers.has(t.key)) {
    covers.set(t.key, (async () => {
      for (const i of t.items.filter(x => readableHere(x.e)).slice(0, 4)) {
        const src = await flacPicture(i.e).catch(() => null)
        if (src) return src
      }
      return null
    })())
  }
  return covers.get(t.key)
}
// Walks a FLAC file's metadata blocks (after an ID3 tag, if one leads) through 16 KB range reads, and returns the
// PICTURE block's image as an object URL.
async function flacPicture (e) {
  const url = resolveStreamUrl(e.streamUrl)
  const read = async (at, n) => {
    const r = await fetch(url, { headers: { range: 'bytes=' + at + '-' + (at + n - 1) } })
    // Anything but a range reply would be the whole file.
    if (r.status !== 206) { if (r.body) r.body.cancel(); return new Uint8Array(0) }
    return new Uint8Array(await r.arrayBuffer())
  }
  let win = { at: 0, b: await read(0, 16384) }
  const bytes = async (at, n) => {
    if (at < win.at || at + n > win.at + win.b.length) win = { at, b: await read(at, Math.max(n, 16384)) }
    const b = win.b.subarray(at - win.at, at - win.at + n)
    if (b.length < n) throw new Error('short read')
    return b
  }
  const ascii = b => String.fromCharCode(...b)
  let at = 0
  const id3 = await bytes(0, 10)
  if (ascii(id3.subarray(0, 3)) === 'ID3') at = 10 + ((id3[6] & 127) << 21 | (id3[7] & 127) << 14 | (id3[8] & 127) << 7 | (id3[9] & 127))
  if (ascii(await bytes(at, 4)) !== 'fLaC') return null
  at += 4
  let pick = null
  for (let n = 0; n < 64; n++) {
    const hd = await bytes(at, 4)
    const len = hd[1] << 16 | hd[2] << 8 | hd[3]
    if ((hd[0] & 127) === 6 && len < 16e6) {
      const block = await bytes(at + 4, len)
      const kind = new DataView(block.buffer, block.byteOffset).getUint32(0)
      if (!pick || kind === 3) pick = block
      if (kind === 3) break
    }
    if (hd[0] & 128) break
    at += 4 + len
  }
  if (!pick) return null
  const v = new DataView(pick.buffer, pick.byteOffset, pick.byteLength)
  let p = 4
  const mime = ascii(pick.subarray(p + 4, p + 4 + v.getUint32(p)))
  p += 4 + v.getUint32(p)
  p += 4 + v.getUint32(p) + 16
  const length = v.getUint32(p)
  if (!/^image[/](jpeg|png|webp|gif)$/.test(mime) || p + 4 + length > pick.length) return null
  return URL.createObjectURL(new Blob([pick.subarray(p + 4, p + 4 + length)], { type: mime }))
}
// The album's running time, once every track's header has been read (its page reads them all); 0 until then.
function albumSecs (t) {
  let secs = 0
  for (const i of t.items) {
    const d = infoData.get(i.e.key)
    if (!d || !d.media || !d.media.duration) return 0
    secs += d.media.duration
  }
  return secs
}
// What a copy of the album is: "FLAC 24-bit 44.1 kHz". The full verdict (bitrate, "lossless container") is the
// album page's; this is the one fact a listener sorts a shelf by. The shelf reads one track's header per album,
// and once a page has read them all it says what most tracks are.
function shortQuality (d) {
  const a = d && d.media && (d.media.audio || [])[0]
  if (!a) return ''
  return [a.codec, a.depth ? a.depth + '-bit' : '', a.rate ? (a.rate / 1000) + ' kHz' : ''].filter(Boolean).join(' ')
}
// What a copy is, for a card, an album's page and a track's line: a YouTube or SoundCloud copy is named by where it came from.
const copyQuality = (e, d) => isYt(e) ? YT_LABEL : isSc(e) ? SC_LABEL : shortQuality(d)
// An album that holds a YouTube copy beside another one (rows playing it, or kept as a second copy of a row).
const hasYt = t => t.items.some(i => isYt(i.e) || (i.alts || []).some(isYt))
const allYt = t => t.items.every(i => isYt(i.e) && !(i.alts || []).some(a => !isYt(a)))
function toggleAlbum (t) {
  if (tileOf(queue[queueIndex])?.key === t.key && canToggleMusic()) musicToggle('selection')
  else startQueue(albumTracks(t), null, t.title)
}
// One card: the album's own cover, its name and who made it. The same card stands in the Listen grid, in a Home
// row and in Find. What a copy is made of belongs on the album's page, not on sixty cards: a shelf that read one
// file header per album asked the relay for sixty headers to draw a wall of small print nobody reads.
// ---- Liked Songs: canonicalSongId strips featured artist credits so the same song matches across copies & albums.
const LIKED_KEY = 'peartube.likedSongs.v1'
const ICON_HEART = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20.4l-1.35-1.23C5.85 14.82 2.75 12 2.75 8.5 2.75 5.65 4.98 3.5 7.8 3.5c1.6 0 3.14.75 4.2 1.94C13.06 4.25 14.6 3.5 16.2 3.5c2.82 0 5.05 2.15 5.05 5 0 3.5-3.1 6.32-7.9 10.68L12 20.4z"/></svg>'
const likedMap = new Map()
function loadLiked () {
  try {
    const raw = JSON.parse(localStorage.getItem(LIKED_KEY) || '[]')
    if (!Array.isArray(raw)) return
    for (const item of raw) {
      if (item && typeof item.id === 'string' && item.id) likedMap.set(item.id, item)
    }
  } catch (err) { /* ignore storage errors */ }
}
loadLiked()
function saveLiked () {
  const list = [...likedMap.values()].sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0))
  try { localStorage.setItem(LIKED_KEY, JSON.stringify(list)) } catch (err) { /* ignore storage errors */ }
}
function stripFeat (s) {
  return String(s || '')
    .replace(/\\s*[\\(\\[]\\s*(?:feat\\.?|ft\\.?|featuring)\\b[^\\)\\]]*[\\)\\]]/gi, '')
    .replace(/\\s+(?:feat\\.?|ft\\.?|featuring)\\b.+$/i, '')
    .trim()
}
function canonicalSongId (e, t) {
  if (!e) return ''
  const rawArtist = (e.music && e.music.artist) || (t && t.artist) || ''
  const artist = fold(stripFeat(rawArtist))
  const title = fold(stripFeat(trackName(e)))
  if (artist || title) return 'song:' + artist + '|' + title
  return 'key:' + String(e.key || '')
}
function isLiked (e, t) {
  const id = canonicalSongId(e, t)
  return Boolean(id && likedMap.has(id))
}
function likedTrackPairs (albums) {
  const seen = new Map()
  for (const t of albums) {
    for (const i of t.items) {
      const id = canonicalSongId(i.e, t)
      if (!likedMap.has(id)) continue
      const prev = seen.get(id)
      if (!prev || (saved(i.e) && !saved(prev.i.e)) || ((i.e.size || 0) > (prev.i.e.size || 0) && saved(i.e) === saved(prev.i.e))) {
        seen.set(id, { t, i, addedAt: (likedMap.get(id) && likedMap.get(id).addedAt) || 0 })
      }
    }
  }
  return [...seen.values()].sort((a, b) => (b.addedAt - a.addedAt) || trackName(a.i.e).localeCompare(trackName(b.i.e)))
}
function paintHeartButton (btn, on, name) {
  if (!btn) return
  btn.setAttribute('aria-pressed', String(Boolean(on)))
  const label = (on ? 'Remove ' : 'Save ') + (name || 'track') + (on ? ' from Liked Songs' : ' to Liked Songs')
  btn.setAttribute('aria-label', label)
  btn.title = on ? 'Remove from Liked Songs' : 'Save to Liked Songs'
}
function paintHearts () {
  for (const btn of document.querySelectorAll('[data-heart]')) {
    const on = likedMap.has(btn.dataset.heart)
    paintHeartButton(btn, on, btn.dataset.heartName || '')
  }
  const cur = queue.length ? queue[queueIndex] : null
  const curTile = cur ? tileOf(cur) : null
  const curLiked = Boolean(cur && isLiked(cur, curTile))
  const curName = cur ? trackName(cur) : 'current track'
  for (const id of ['npHeart', 'fpHeart']) {
    const b = $(id)
    if (!b) continue
    b.disabled = !cur
    paintHeartButton(b, curLiked, curName)
  }
}
function syncLikedUi () {
  paintHearts()
  homeSignature = ''
  musicSignature = ''
  if (tab === 'home') renderHome(true)
  if (tab === 'listen') renderMusic(true)
}
function toggleLiked (e, t, btn) {
  if (!e) return
  const resolvedTile = t || tileOf(e)
  const id = canonicalSongId(e, resolvedTile)
  if (!id) return
  const name = trackName(e)
  if (likedMap.has(id)) {
    const prev = likedMap.get(id)
    likedMap.delete(id)
    saveLiked()
    syncLikedUi()
    toast('Removed “' + name + '” from Liked Songs', {
      label: 'Undo',
      onclick: () => {
        likedMap.set(id, prev)
        saveLiked()
        syncLikedUi()
        toast('Restored “' + name + '” to Liked Songs')
      }
    })
    return
  }
  likedMap.set(id, {
    id,
    addedAt: Date.now(),
    title: name,
    artist: (e.music && e.music.artist) || (resolvedTile && resolvedTile.artist) || '',
    albumKey: resolvedTile ? resolvedTile.key : ''
  })
  saveLiked()
  syncLikedUi()
  if (btn && btn.isConnected) {
    btn.classList.remove('pop')
    void btn.offsetWidth
    btn.classList.add('pop')
  }
  toast('Saved “' + name + '” to Liked Songs')
}
function heartBtn (e, t) {
  const id = canonicalSongId(e, t)
  const on = likedMap.has(id)
  const name = trackName(e)
  const b = h('button', {
    class: 'heart-btn',
    'data-heart': id,
    'data-heart-name': name,
    'aria-pressed': String(on),
    onclick: ev => { ev.stopPropagation(); ev.preventDefault(); toggleLiked(e, t, ev.currentTarget) }
  })
  b.innerHTML = ICON_HEART
  paintHeartButton(b, on, name)
  return b
}
function albumCard (t) {
  return h('div', { class: 'album-card', 'data-tile': t.key },
    h('a', { class: 'album-open', href: '#album/' + encodeURIComponent(t.key) },
      albumArt(t),
      h('span', { class: 'album-text' },
        h('span', { class: 'album-name' }, t.album),
        h('span', { class: 'album-artist' }, t.artist || 'Unknown artist'))))
}
// An artist wears the sleeves of up to three of their albums, stacked. Nothing in the system holds a picture of a
// person, and this page never asks a stranger for one.
function artistCard (a) {
  return h('a', { class: 'artist-card', href: '#artist/' + encodeURIComponent(a.name) },
    h('span', { class: 'stack' }, a.albums.slice(0, 3).map((t, n) => albumArt(t, 'l' + n))),
    h('span', { class: 'album-text' },
      h('span', { class: 'album-name' }, a.name),
      h('span', { class: 'album-artist' }, plural(a.albums.length, 'album', 'albums'))))
}
function artistList (albums) {
  const by = new Map()
  for (const t of albums) {
    const name = t.artist || 'Unknown artist'
    const k = fold(name)
    if (!by.has(k)) by.set(k, { name, albums: [] })
    by.get(k).albums.push(t)
  }
  return [...by.values()].sort((a, b) => a.name.localeCompare(b.name))
}
const albumTracksList = albums => albums.flatMap(t => t.items.map(i => ({ t, i })))
  .sort((a, b) => trackName(a.i.e).localeCompare(trackName(b.i.e)))
// Continue watching: where this browser stopped, remembered locally. No protocol change,
// no relay state; a different browser starts its own list.
const WATCH_KEY = 'peartube-watch'
let watchStore = {}
try { watchStore = JSON.parse(localStorage.getItem(WATCH_KEY) || '{}') || {} } catch {}
const watchId = e => e.sha256 ? 's:' + e.sha256 : 'i:' + e.id
function saveResume (entry, at, dur, far = at) {
  if (!entry || !(dur > 0) || !isFinite(at)) return
  const id = watchId(entry)
  // far is the furthest position ever reached; chapter watched marks read it, resume never does. An old
  // record without far starts from its resume point.
  watchStore[id] = { at: Math.max(0, at), dur, t: Date.now(), far: Math.max(storedFurthest(watchStore[id]), Number(far) || 0, at) }
  const ids = Object.keys(watchStore)
  if (ids.length > 300) ids.sort((a, b) => watchStore[a].t - watchStore[b].t).slice(0, ids.length - 300).forEach(i => delete watchStore[i])
  try { localStorage.setItem(WATCH_KEY, JSON.stringify(watchStore)) } catch {}
}
function resumeTiles (tiles) {
  const out = []
  for (const t of tiles) {
    for (const i of t.items) {
      const w = watchStore[watchId(i.e)]
      if (!w || !(w.dur > 0)) continue
      const pct = w.at / w.dur
      if (pct < 0.02 || pct > 0.95) continue
      out.push({ t, i, w, pct })
    }
  }
  return out.sort((a, b) => b.w.t - a.w.t).slice(0, 6)
}
function artImg (t, kind, cls) {
  const img = h('img', { class: cls || '', alt: '', loading: 'lazy', decoding: 'async', fetchpriority: 'low' })
  if (!t.imdb) { img.style.display = 'none'; return img }
  img.src = '/v1/' + kind + '/' + t.imdb
  img.onerror = () => {
    if (kind !== 'poster') { img.onerror = () => { img.style.visibility = 'hidden' }; img.src = '/v1/poster/' + t.imdb }
    else img.style.visibility = 'hidden'
  }
  return img
}
// Time left, in words: "1 h 36 min left", "31 min left". A clock reading 1:36:12 is a position, not a length.
function timeLeft (secs) {
  const m = Math.max(1, Math.round(Math.max(0, secs) / 60))
  const hrs = Math.floor(m / 60)
  const mins = m % 60
  return (hrs ? hrs + ' h' + (mins ? ' ' + mins + ' min' : '') : mins + ' min') + ' left'
}
// A wide picture for a title: the backdrop IMDb has for it, or a generated geometric card when it has none.
function wideArt (t) {
  const fallback = generatedPoster(t.title, 'wide', t.kind)
  if (!t.imdb) return h('span', { class: 'wide-art' }, fallback)
  const img = h('img', { alt: '', loading: 'lazy', decoding: 'async', fetchpriority: 'low', src: '/v1/backdrop/' + t.imdb })
  img.onerror = () => {
    img.onerror = () => img.replaceWith(fallback)
    img.src = '/v1/poster/' + t.imdb
  }
  return h('span', { class: 'wide-art' }, img)
}
function progressBar (pct) {
  return pct ? h('span', { class: 'tile-progress' }, h('span', { style: 'width:' + Math.round(pct * 100) + '%' })) : null
}
// A clip has no poster, and a half-watched title is found by its picture sooner than by its name: both are wide
// tiles, with what is left of them drawn on the picture.
function wideTile (t, line, pct, onclick) {
  return h('button', { class: 'tile wide', 'data-tile': t.key, onclick },
    h('span', { class: 'tile-art' }, wideArt(t), progressBar(pct)),
    h('span', { class: 'tile-title' }, t.title),
    h('span', { class: 'tile-meta' }, line))
}

let libShown = 60
let libSignature = ''
let watchSaved = false
const KINDS = [['all', 'All', ''], ['movie', 'Movies', 'movies'], ['show', 'Series', 'series'], ['video', 'Clips', 'clips']]
// One poster of the video grid: what it is, where it comes from, and whether a copy is saved here.
function videoTile (t) {
  const [state, tone] = tileState(t)
  return h('a', { class: 'tile', 'data-tile': t.key, href: '#title/' + encodeURIComponent(t.key) },
    posterBox(t.imdb ? '/v1/poster/' + t.imdb : null, t.title, '', t.kind),
    h('span', { class: 'tile-title' }, t.title),
    h('span', { class: 'tile-meta' }, [tileLine(t), sourceName(t.items[0].e.source)].filter(Boolean).join(' · ')),
    h('span', { class: 'tile-meta' + (tone ? ' ' + tone : '') }, state))
}
// What an empty place says: why it is empty, then the way to fill it.
function emptyNote (text) {
  if (S.offline) return h('div', { class: 'empty' }, 'Cannot reach the relay.')
  if (!S.loaded && !needsToken) return h('div', { class: 'empty' }, 'Loading the library…')
  return h('div', { class: 'empty' }, text, h('div', { class: 'empty-acts' }, h('a', { class: 'btn primary', href: '#add' }, 'Add to library')))
}

// ---- Home: what is not finished first, then the start of each room. One line of each; the room holds the rest.
// Keep playing holds video and music in one list, newest first. A video counts while it is between a fiftieth and
// nineteen twentieths watched; the music counts while a queue is loaded and not finished. Newest means when a
// person last moved one of them on, never when this page restored it.
const KEEP_MAX = 4
const HOME_ALBUMS = 8
const HOME_VIDEOS = 8
let homeSignature = ''
function keepPlaying (videos) {
  const items = resumeTiles(videos).map(({ t, i, w, pct }) => ({
    key: 'v:' + watchId(i.e),
    when: w.t || 0,
    pct,
    title: t.kind === 'show' && i.season ? t.title + ' · ' + epWords(i) : t.title,
    sub: timeLeft(w.dur - w.at),
    art: () => wideArt(t),
    go: () => play(i.e)
  }))
  const cur = queue.length ? queue[queueIndex] : null
  const album = cur && npState !== 'done' && (musicActivity || musicPosition() > 0 || queueIndex > 0) ? tileOf(cur) : null
  if (album) {
    items.push({
      key: 'a:' + album.key,
      when: Number(musicStore.t) || 0,
      pct: 0,
      title: album.album,
      sub: 'Track ' + (queueIndex + 1) + ' of ' + queue.length,
      art: () => albumArt(album),
      go: () => musicToggle(),
      album: album.key
    })
  }
  return items.sort((a, b) => b.when - a.when).slice(0, KEEP_MAX)
}
const keepArt = k => h('span', { class: 'keep-art' + (k.album ? ' square' : ''), 'aria-hidden': 'true' }, k.art(), progressBar(k.pct))
const keepLabel = k => (k.album ? 'Play ' : 'Resume ') + k.title
function renderKeep (list) {
  $('keepWrap').hidden = !list.length
  if (!list.length) { $('keep').replaceChildren(); return }
  const first = list[0]
  const rest = list.slice(1)
  $('keep').className = 'keep' + (rest.length ? '' : ' alone')
  $('keep').replaceChildren(...[
    h('div', { class: 'keep-big' },
      h('button', { class: 'keep-face', 'aria-label': keepLabel(first), onclick: first.go }, keepArt(first)),
      h('div', { class: 'keep-foot' },
        h('div', { class: 'grow' },
          h('div', { class: 'keep-name' }, first.title),
          h('div', { class: 'keep-sub' }, first.sub)),
        first.album
          ? h('button', { class: 'btn primary', 'data-album': first.album, onclick: first.go }, playIcons(), h('span', null, 'Resume'))
          : h('button', { class: 'btn primary', onclick: first.go }, playIcon(), h('span', null, 'Resume')))),
    rest.length
      ? h('div', { class: 'keep-rows' }, rest.map(k => h('button', { class: 'keep-row', 'aria-label': keepLabel(k), onclick: k.go },
        keepArt(k),
        h('span', { class: 'grow' },
          h('span', { class: 'keep-name' }, k.title),
          h('span', { class: 'keep-sub' }, k.sub)))))
      : null
  ].filter(Boolean))
}
function homeRow (title, all, href, body) {
  return h('section', { class: 'home-row' },
    h('div', { class: 'row-head' }, h('h2', null, title), all ? h('a', { class: 'row-all', href }, all) : null),
    body)
}
function pickSurpriseVideo (videos, excludeKey) {
  const unwatchedLocal = videos.filter(t => t.key !== excludeKey && t.saved === t.items.length && !t.items.some(i => watchStore[watchId(i.e)]))
  let pool = unwatchedLocal
  if (!pool.length) pool = videos.filter(t => t.key !== excludeKey && t.saved > 0)
  if (!pool.length) pool = videos.filter(t => t.key !== excludeKey)
  if (!pool.length) pool = videos
  if (!pool.length) return null
  return pool[Math.floor(Math.random() * pool.length)]
}
function playSurpriseVideo (videos) {
  const pick = pickSurpriseVideo(videos, '')
  if (!pick) return
  const up = nextUp(pick)
  play(up.i.e)
}
function heroIcon (kind) {
  const paths = {
    play: '<path d="M8 5.5v13l11-6.5z" fill="currentColor" stroke="none"/>',
    pause: '<path d="M8 5v14M16 5v14" stroke-width="2.5"/>',
    shuffle: '<path d="M3 7h3.5c3.5 0 5 10 8.5 10H20M3 17h3.5c1.3 0 2.3-1.3 3.2-3M20 7h-5c-1.2 0-2.1 1-2.9 2.4M17 4l3 3-3 3M17 14l3 3-3 3"/>',
    dice: '<rect x="4" y="4" width="16" height="16" rx="3"/><circle cx="9" cy="9" r="1.2" fill="currentColor"/><circle cx="15" cy="15" r="1.2" fill="currentColor"/><circle cx="15" cy="9" r="1.2" fill="currentColor"/><circle cx="9" cy="15" r="1.2" fill="currentColor"/>'
  }
  const span = h('span', { style: 'display:inline-flex;align-items:center', 'aria-hidden': 'true' })
  span.innerHTML = '<svg class="h-ic" viewBox="0 0 24 24">' + (paths[kind] || '') + '</svg>'
  return span.firstChild
}
function heroBackdropEl (imdb) {
  if (!imdb) return null
  const img = h('img', { class: 'hero-backdrop', alt: '', loading: 'eager', src: '/v1/backdrop/' + imdb })
  img.onerror = () => img.remove()
  return img
}
function checkDarkInkLogo (img) {
  try {
    const c = document.createElement('canvas')
    c.width = 48; c.height = 24
    const ctx = c.getContext('2d', { willReadFrequently: true })
    if (!ctx) return
    ctx.drawImage(img, 0, 0, 48, 24)
    const d = ctx.getImageData(0, 0, 48, 24).data
    let lumSum = 0; let count = 0
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] < 48) continue
      lumSum += (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) / 255
      count++
    }
    if (count > 8 && (lumSum / count) < 0.24) img.classList.add('dark-ink')
  } catch {}
}
function heroTitleEl (imdb, title, isLong) {
  const heading = h('h2', { class: 'hero-title' + (isLong ? ' long' : '') }, title)
  if (!imdb) return heading
  const wrap = h('div', { class: 'hero-title-wrap' }, heading)
  const logo = h('img', { class: 'hero-logo', alt: title, loading: 'eager', hidden: true, src: '/v1/logo/' + imdb + '?optional=1' })
  logo.onload = () => { checkDarkInkLogo(logo); heading.hidden = true; logo.hidden = false }
  logo.onerror = () => logo.remove()
  wrap.appendChild(logo)
  return wrap
}
// ==== Curated Zero-Duplicate Discovery Shelves (parity with Android/iOS/Desktop/TV catalog_shelves) ====
const CURATED_SHELVES = [
  { id: 'home_trending_movies', title: 'Trending Movies', type: 'movie', list: 'top', genre: '' },
  { id: 'home_trending_series', title: 'Trending TV Shows', type: 'series', list: 'top', genre: '' },
  { id: 'home_scifi_movies', title: 'Sci-Fi & Future Cinema', type: 'movie', list: 'top', genre: 'Sci-Fi' },
  { id: 'home_drama_series', title: 'Acclaimed Drama Series', type: 'series', list: 'imdbRating', genre: 'Drama' },
  { id: 'home_action_movies', title: 'Action & Adventure', type: 'movie', list: 'top', genre: 'Action' },
  { id: 'home_crime_series', title: 'Crime & Mystery Series', type: 'series', list: 'top', genre: 'Crime' },
  { id: 'home_thriller_movies', title: 'Edge-of-Your-Seat Thrillers', type: 'movie', list: 'top', genre: 'Thriller' },
  { id: 'home_comedy_series', title: 'Comedy Series', type: 'series', list: 'top', genre: 'Comedy' },
  { id: 'home_top_rated_movies', title: 'Critically Acclaimed Films', type: 'movie', list: 'imdbRating', genre: '' },
  { id: 'home_scifi_series', title: 'Sci-Fi & Fantasy Series', type: 'series', list: 'top', genre: 'Sci-Fi' },
  { id: 'home_mystery_movies', title: 'Mystery & Detective Films', type: 'movie', list: 'top', genre: 'Mystery' },
  { id: 'home_thriller_series', title: 'Binge-Worthy Thriller Series', type: 'series', list: 'top', genre: 'Thriller' },
  { id: 'home_horror_movies', title: 'Horror & Midnight Cinema', type: 'movie', list: 'top', genre: 'Horror' },
  { id: 'home_top_rated_series', title: 'Highest Rated TV Series', type: 'series', list: 'imdbRating', genre: '' },
  { id: 'home_docs_movies', title: 'Documentaries & True Stories', type: 'movie', list: 'top', genre: 'Documentary' },
  { id: 'home_fantasy_movies', title: 'Epic Fantasy & Adventure', type: 'movie', list: 'top', genre: 'Fantasy' },
  { id: 'home_action_series', title: 'Action & Spy Series', type: 'series', list: 'top', genre: 'Action' },
  { id: 'home_comedy_movies', title: 'Comedy Films', type: 'movie', list: 'top', genre: 'Comedy' },
  { id: 'home_docs_series', title: 'Docuseries & Real World', type: 'series', list: 'top', genre: 'Documentary' },
  { id: 'home_animation_movies', title: 'Animation & Family', type: 'movie', list: 'top', genre: 'Animation' }
]
const curatedCache = new Map()
const similarTitlesCache = new Map()
const shelfSessionSeed = ((Math.floor(Math.random() * 0x7fffffff) ^ (Date.now() & 0x7fffffff)) >>> 0) || 1
let curatedStageItem = null
let curatedObserver = null
let catSheetSeq = 0

function hashScope32 (text) {
  let hVal = 0x811c9dc5
  const s = String(text || '')
  for (let i = 0; i < s.length; i++) {
    hVal ^= s.charCodeAt(i)
    hVal = Math.imul(hVal, 0x01000193) >>> 0
  }
  return hVal >>> 0
}
function nextSeededUnit (state) {
  state.v = (state.v + 0x6d2b79f5) >>> 0
  let t = state.v
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
function shuffleForSession (items, scopeKey) {
  if (!Array.isArray(items) || items.length <= 1) return Array.isArray(items) ? items.slice() : []
  const out = items.slice()
  const rng = { v: ((shelfSessionSeed ^ hashScope32(scopeKey)) >>> 0) || 1 }
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(nextSeededUnit(rng) * (i + 1))
    const tmp = out[i]
    out[i] = out[j]
    out[j] = tmp
  }
  return out
}
const CANONICAL_SIMILAR_GENRES = {
  action: 'Action',
  'action & adventure': 'Action',
  adventure: 'Adventure',
  animation: 'Animation',
  biography: 'Biography',
  comedy: 'Comedy',
  crime: 'Crime',
  documentary: 'Documentary',
  drama: 'Drama',
  family: 'Family',
  fantasy: 'Fantasy',
  history: 'History',
  horror: 'Horror',
  music: 'Music',
  mystery: 'Mystery',
  romance: 'Romance',
  'sci-fi': 'Sci-Fi',
  'science fiction': 'Sci-Fi',
  'sci-fi & fantasy': 'Sci-Fi',
  thriller: 'Thriller',
  war: 'War',
  western: 'Western'
}
function canonicalSimilarGenre (raw) {
  const key = String(raw || '').trim().toLowerCase()
  return CANONICAL_SIMILAR_GENRES[key] || ''
}
function similarQuerySpecs (mediaType, genres) {
  const mt = mediaType === 'series' ? 'series' : 'movie'
  const picked = []
  for (const g of Array.isArray(genres) ? genres : []) {
    const canon = canonicalSimilarGenre(g)
    if (canon && !picked.includes(canon)) picked.push(canon)
    if (picked.length >= 2) break
  }
  if (picked.length >= 2) {
    return [
      { type: mt, list: 'top', genre: picked[0] },
      { type: mt, list: 'imdbRating', genre: picked[0] },
      { type: mt, list: 'top', genre: picked[1] }
    ]
  }
  if (picked.length === 1) {
    return [
      { type: mt, list: 'top', genre: picked[0] },
      { type: mt, list: 'imdbRating', genre: picked[0] }
    ]
  }
  return [
    { type: mt, list: 'top', genre: '' },
    { type: mt, list: 'imdbRating', genre: '' }
  ]
}
function rankSimilarTitles (target, candidates, limit) {
  const maxItems = limit || 18
  const targetImdb = normCatalogId(target)
  const targetType = target && target.type === 'series' ? 'series' : 'movie'
  const targetTitleNorm = String((target && target.title) || '').trim().toLowerCase()
  const targetYear = Number(target && target.year) || 0
  const targetGenres = []
  for (const g of Array.isArray(target && target.genres) ? target.genres : []) {
    const canon = canonicalSimilarGenre(g)
    if (canon && !targetGenres.includes(canon)) targetGenres.push(canon)
  }
  const targetGenreSet = new Set(targetGenres)
  const primaryGenre = targetGenres[0] || ''
  const dedup = new Map()
  for (const it of Array.isArray(candidates) ? candidates : []) {
    const id = normCatalogId(it)
    if (!id) continue
    if (targetImdb && id === targetImdb) continue
    const candTitleNorm = String(it.title || '').trim().toLowerCase()
    const candType = it.type === 'series' ? 'series' : 'movie'
    if (targetTitleNorm && candTitleNorm === targetTitleNorm && candType === targetType) continue
    const prev = dedup.get(id)
    const prevRich = prev ? ((Array.isArray(prev.genres) ? prev.genres.length : 0) + (prev.rating ? 1 : 0)) : -1
    const nextRich = (Array.isArray(it.genres) ? it.genres.length : 0) + (it.rating ? 1 : 0)
    if (!prev || nextRich > prevRich) dedup.set(id, it)
  }
  const scored = []
  for (const [id, it] of dedup.entries()) {
    const candGenres = new Set()
    for (const g of Array.isArray(it.genres) ? it.genres : []) {
      const canon = canonicalSimilarGenre(g)
      if (canon) candGenres.add(canon)
    }
    let shared = 0
    for (const g of candGenres) {
      if (targetGenreSet.has(g)) shared += 1
    }
    const unionSize = targetGenreSet.size + candGenres.size - shared
    let score = unionSize > 0 ? (shared / unionSize) * 5.0 : 0
    if (primaryGenre && candGenres.has(primaryGenre)) score += 1.5
    if (shared >= 2) score += 1.2
    const candYear = Number(it.year) || 0
    if (targetYear > 0 && candYear > 0) {
      const diff = Math.abs(targetYear - candYear)
      if (diff <= 3) score += 1.0
      else if (diff <= 8) score += 0.6
      else if (diff <= 15) score += 0.25
    }
    const ratingVal = parseFloat(String(it.rating || ''))
    if (Number.isFinite(ratingVal) && ratingVal > 0) {
      score += Math.max(0, Math.min(4.5, ratingVal - 5.5)) * 0.35
    }
    const jitterRng = { v: ((shelfSessionSeed ^ hashScope32('sim:' + (targetImdb || targetTitleNorm) + ':' + id)) >>> 0) || 1 }
    score += nextSeededUnit(jitterRng) * 0.45
    scored.push({ id, item: it, score })
  }
  scored.sort((a, b) => (b.score - a.score) || a.id.localeCompare(b.id))
  return scored.slice(0, maxItems).map(x => x.item)
}
async function loadSimilarTitles (target) {
  if (S.status && S.status.privateRouting) return []
  const mt = target && target.type === 'series' ? 'series' : 'movie'
  const imdb = normCatalogId(target)
  const cacheKey = mt + ':' + (imdb || String((target && target.title) || '').trim().toLowerCase())
  if (similarTitlesCache.has(cacheKey)) return similarTitlesCache.get(cacheKey)
  // Pin a list only when the engine gave a final answer. A provisional engine list (series
  // lookup still pending, sources degraded) or a fallback built after a relay failure is shown
  // but not kept, so the next open asks the engine again.
  let final = !imdb
  if (imdb) {
    const simRes = await api('/v1/catalog/similar/' + encodeURIComponent(imdb) + '?type=' + encodeURIComponent(mt) + '&limit=18').catch(() => null)
    const simItems = simRes && Array.isArray(simRes.items) ? simRes.items : []
    final = Boolean(simRes) && !simRes.provisional
    if (simItems.length) {
      if (final) {
        if (similarTitlesCache.size > 48) similarTitlesCache.clear()
        similarTitlesCache.set(cacheKey, simItems)
      }
      return simItems
    }
  }
  const specs = similarQuerySpecs(mt, target && target.genres)
  const results = await Promise.all(specs.map(spec => {
    const url = '/v1/catalog/browse?type=' + encodeURIComponent(spec.type) + '&list=' + encodeURIComponent(spec.list) + (spec.genre ? '&genre=' + encodeURIComponent(spec.genre) : '')
    return api(url).then(r => (r && Array.isArray(r.items)) ? r.items : [], () => [])
  }))
  const flat = []
  for (const list of results) {
    for (const item of list) flat.push(item)
  }
  const ranked = rankSimilarTitles(target, flat, 18)
  // An empty list usually means the genre rows failed too: never pin it.
  if (final && ranked.length) {
    if (similarTitlesCache.size > 48) similarTitlesCache.clear()
    similarTitlesCache.set(cacheKey, ranked)
  }
  return ranked
}
function similarCacheKey (target) {
  const mt = target && target.type === 'series' ? 'series' : 'movie'
  const imdb = normCatalogId(target)
  return mt + ':' + (imdb || String((target && target.title) || '').trim().toLowerCase())
}
function renderSimilarSection (items, mediaType, headingTag, target) {
  if (!Array.isArray(items) || !items.length) return null
  const mt = mediaType === 'series' ? 'series' : 'movie'
  const label = mt === 'series' ? 'Similar Shows' : 'Similar Movies'
  const simTarget = target ? { ...target, type: mt } : null
  const viewAllBtn = simTarget && (normCatalogId(simTarget) || simTarget.title)
    ? h('button', {
      class: 'btn quiet similar-all-btn',
      type: 'button',
      'data-view-all-similar': '1',
      onclick: () => openSimilarPage(simTarget, items)
    }, 'View all similar')
    : null
  return h('section', { class: 'cat-similar' },
    h('div', { class: 'cat-similar-head' },
      h(headingTag || 'h4', null, label),
      viewAllBtn),
    h('div', { class: 'cinema-rail' }, ...items.map(it => catalogPosterCard(it, null))))
}
const similarPageSeeds = new Map()
let similarSeq = 0
let similarState = null
let similarObserver = null
function openSimilarPage (target, initialItems) {
  if (!target) return
  if (overlay) closeOverlay('ui')
  const mt = target.type === 'series' ? 'series' : 'movie'
  const imdb = normCatalogId(target)
  const slug = imdb || ('title:' + String(target.title || '').trim())
  const key = mt + '/' + slug
  if (similarPageSeeds.size > 32) similarPageSeeds.clear()
  similarPageSeeds.set(key, {
    target: { imdbId: imdb, title: target.title || '', type: mt, year: target.year || null, genres: Array.isArray(target.genres) ? target.genres.slice() : [] },
    initialItems: Array.isArray(initialItems) ? initialItems.slice() : []
  })
  location.hash = '#similar/' + encodeURIComponent(mt) + '/' + encodeURIComponent(slug)
}
function parseSimilarArg (arg) {
  const raw = String(arg || '').trim()
  const slash = raw.indexOf('/')
  const mt = slash > 0 && raw.slice(0, slash) === 'series' ? 'series' : 'movie'
  let rest = slash > 0 ? raw.slice(slash + 1) : raw
  try { rest = decodeURIComponent(rest) } catch {}
  const isTitle = rest.startsWith('title:')
  const seedTitle = isTitle ? rest.slice(6).trim() : ''
  const seedImdb = isTitle ? '' : rest.toLowerCase().replace(/^imdb:/, '').split(':')[0]
  const slug = isTitle ? ('title:' + seedTitle) : seedImdb
  return { mt, seedImdb, seedTitle, key: mt + '/' + slug }
}
function stopSimilarPage () {
  if (similarObserver) { similarObserver.disconnect(); similarObserver = null }
  similarSeq++
}
function updateSimilarHeader (st) {
  const kindWord = st.mediaType === 'series' ? 'Similar Shows' : 'Similar Movies'
  const heading = st.seedTitle ? ('Similar to ' + st.seedTitle) : kindWord
  $('similarEyebrow').textContent = kindWord
  $('similarHeading').textContent = heading
  $('placeName').textContent = heading
  const countWord = st.items.length ? plural(st.items.length, 'title', 'titles') : (st.loading ? 'Loading…' : 'No titles found')
  $('similarMeta').textContent = [st.mediaType === 'series' ? 'Series' : 'Movies', countWord].filter(Boolean).join(' · ')
}
function paintSimilarStatus (st) {
  const statusEl = $('similarStatus')
  if (!statusEl || !st || st.seq !== similarSeq) return
  if (st.loading) {
    statusEl.replaceChildren(document.createTextNode(st.items.length ? 'Loading more similar titles…' : 'Loading similar titles…'))
  } else if (st.error) {
    statusEl.replaceChildren(
      document.createTextNode(st.error + ' '),
      h('button', { class: 'btn quiet', type: 'button', onclick: () => { st.error = ''; loadMoreSimilarPage(st) } }, 'Try again'))
  } else if (st.done) {
    statusEl.replaceChildren(document.createTextNode(st.items.length ? 'Showing all ' + plural(st.items.length, 'similar title', 'similar titles') + '.' : 'No similar titles found yet.'))
  } else {
    statusEl.replaceChildren()
  }
}
function appendSimilarCards (st, newItems) {
  const grid = $('similarGrid')
  if (!grid || !newItems.length) return
  const frag = document.createDocumentFragment()
  for (const it of newItems) frag.appendChild(catalogPosterCard(it, null))
  grid.appendChild(frag)
}
function clearSimilarSkeletons () {
  const grid = $('similarGrid')
  if (!grid) return
  for (const sk of [...grid.querySelectorAll('.similar-skel')]) sk.remove()
}
function addSimilarSkeletons (count) {
  const grid = $('similarGrid')
  if (!grid) return
  clearSimilarSkeletons()
  const frag = document.createDocumentFragment()
  for (let i = 0; i < count; i++) frag.appendChild(h('div', { class: 'cinema-skel similar-skel', 'aria-hidden': 'true' }))
  grid.appendChild(frag)
}
function collectUniqueSimilar (st, rawItems) {
  const added = []
  for (const it of rawItems || []) {
    const id = normCatalogId(it)
    const fallbackKey = id || String((it && it.title) || '').trim().toLowerCase()
    if (!fallbackKey || st.seen.has(fallbackKey)) continue
    st.seen.add(fallbackKey)
    st.items.push(it)
    added.push(it)
    if (id && !st.expandedSeeds.has(id) && st.seedQueue.length < 240) st.seedQueue.push(id)
  }
  return added
}
async function loadMoreSimilarPage (st) {
  if (!st || st.loading || st.done || tab !== 'similar' || st.seq !== similarSeq) return
  if (S.status && S.status.privateRouting) {
    st.done = true
    updateSimilarHeader(st)
    paintSimilarStatus(st)
    return
  }
  st.loading = true
  st.error = ''
  updateSimilarHeader(st)
  paintSimilarStatus(st)
  if (!st.items.length) addSimilarSkeletons(12)
  let added = []
  try {
    if (st.seedImdb && !st.primaryDone) {
      const r = await api('/v1/catalog/similar/' + encodeURIComponent(st.seedImdb) + '?type=' + encodeURIComponent(st.mediaType) + '&limit=40&skip=' + st.primarySkip)
      if (st.seq !== similarSeq || tab !== 'similar') return
      const got = (r && Array.isArray(r.items)) ? r.items : []
      st.primarySkip += got.length
      if (!got.length || !r || r.hasMore === false) st.primaryDone = true
      added = collectUniqueSimilar(st, got)
    }
    let hops = 0
    while (!added.length && st.primaryDone && st.seedQueue.length > 0 && hops < 3) {
      const nextSeed = st.seedQueue.shift()
      if (!nextSeed || st.expandedSeeds.has(nextSeed)) continue
      st.expandedSeeds.add(nextSeed)
      hops++
      const r = await api('/v1/catalog/similar/' + encodeURIComponent(nextSeed) + '?type=' + encodeURIComponent(st.mediaType) + '&limit=40&skip=0').catch(() => null)
      if (st.seq !== similarSeq || tab !== 'similar') return
      const got = (r && Array.isArray(r.items)) ? r.items : []
      added = collectUniqueSimilar(st, got)
    }
    while (!added.length && st.primaryDone && !st.seedQueue.length && st.browseIdx < st.browseSpecs.length) {
      const spec = st.browseSpecs[st.browseIdx]
      const url = '/v1/catalog/browse?type=' + encodeURIComponent(spec.type) + '&list=' + encodeURIComponent(spec.list) + (spec.genre ? '&genre=' + encodeURIComponent(spec.genre) : '') + '&skip=' + st.browseSkip
      const r = await api(url).catch(() => null)
      if (st.seq !== similarSeq || tab !== 'similar') return
      const got = (r && Array.isArray(r.items)) ? r.items : []
      if (!got.length) {
        st.browseIdx++
        st.browseSkip = 0
      } else {
        st.browseSkip += got.length
        added = collectUniqueSimilar(st, got)
        if (!added.length && st.browseSkip > 200) {
          st.browseIdx++
          st.browseSkip = 0
        }
      }
    }
    if (!added.length && st.primaryDone && !st.seedQueue.length && st.browseIdx >= st.browseSpecs.length) {
      st.done = true
    }
  } catch (err) {
    if (st.seq !== similarSeq || tab !== 'similar') return
    st.error = (err && err.message) ? err.message : 'Could not load more similar titles.'
  } finally {
    if (st.seq === similarSeq) {
      clearSimilarSkeletons()
      st.loading = false
      if (added.length) appendSimilarCards(st, added)
      updateSimilarHeader(st)
      paintSimilarStatus(st)
      const sent = $('similarSentinel')
      if (!st.done && !st.error && tab === 'similar' && sent && st.items.length < 240) {
        const rect = sent.getBoundingClientRect()
        if (rect.top <= window.innerHeight + 480) {
          requestAnimationFrame(() => loadMoreSimilarPage(st))
        }
      }
    }
  }
}
function showSimilarPage (arg) {
  stopSimilarPage()
  const seq = ++similarSeq
  const parsed = parseSimilarArg(arg)
  const seeded = similarPageSeeds.get(parsed.key) || null
  const libTile = parsed.seedImdb ? findLibraryTileByImdb(parsed.seedImdb) : null
  const target = (seeded && seeded.target) || {
    imdbId: parsed.seedImdb,
    title: parsed.seedTitle || (libTile && libTile.title) || '',
    type: parsed.mt,
    year: (libTile && libTile.year) || null,
    genres: []
  }
  const st = {
    seq,
    key: parsed.key,
    mediaType: parsed.mt,
    seedImdb: parsed.seedImdb || normCatalogId(target),
    seedTitle: target.title || '',
    genres: Array.isArray(target.genres) ? target.genres.slice() : [],
    seen: new Set(),
    items: [],
    primarySkip: 0,
    primaryDone: !(parsed.seedImdb || normCatalogId(target)),
    seedQueue: [],
    expandedSeeds: new Set(),
    browseSpecs: similarQuerySpecs(parsed.mt, target.genres),
    browseIdx: 0,
    browseSkip: 0,
    loading: false,
    done: false,
    error: ''
  }
  if (st.seedImdb) {
    st.seen.add(st.seedImdb)
    st.expandedSeeds.add(st.seedImdb)
  }
  similarState = st
  const grid = $('similarGrid')
  if (grid) grid.replaceChildren()
  const initial = (seeded && Array.isArray(seeded.initialItems)) ? seeded.initialItems : []
  if (initial.length) {
    const added = collectUniqueSimilar(st, initial)
    st.primarySkip = initial.length
    appendSimilarCards(st, added)
  }
  updateSimilarHeader(st)
  paintSimilarStatus(st)
  const sent = $('similarSentinel')
  if (sent && typeof IntersectionObserver !== 'undefined') {
    similarObserver = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) loadMoreSimilarPage(st)
    }, { rootMargin: '480px 0px' })
    similarObserver.observe(sent)
  }
  if (st.seedImdb && (!st.seedTitle || !st.genres.length)) {
    api('/v1/catalog/title/' + encodeURIComponent(st.seedImdb) + '?optional=1&type=' + encodeURIComponent(st.mediaType)).then(det => {
      if (!det || st.seq !== similarSeq || tab !== 'similar') return
      if (!st.seedTitle && det.title) st.seedTitle = det.title
      if (Array.isArray(det.genres) && det.genres.length) {
        st.genres = det.genres.slice()
        st.browseSpecs = similarQuerySpecs(st.mediaType, st.genres)
      }
      updateSimilarHeader(st)
    }).catch(() => {})
  }
  loadMoreSimilarPage(st)
}
$('similarBack').onclick = () => {
  if (cameFrom) history.back()
  else location.hash = '#watch'
}
addEventListener('scroll', () => {
  if (tab !== 'similar' || !similarState || similarState.loading || similarState.done || similarState.error) return
  const sent = $('similarSentinel')
  if (!sent) return
  if (sent.getBoundingClientRect().top <= window.innerHeight + 480) loadMoreSimilarPage(similarState)
}, { passive: true })

function normCatalogId (item) {
  const raw = String((item && (item.imdbId || item.id)) || '').trim().toLowerCase()
  return raw.replace(/^imdb:/, '').split(':')[0]
}
function findLibraryTileByImdb (imdb) {
  if (!imdb) return null
  const clean = imdb.toLowerCase().replace(/^imdb:/, '')
  return libraryTiles().find(t => t.imdb && t.imdb.toLowerCase() === clean) || null
}
function stageFactsLine (item, libTile) {
  const parts = []
  if (item.year) parts.push(String(item.year))
  if (item.runtime) parts.push(String(item.runtime))
  if (item.rating) parts.push('★ ' + String(item.rating))
  if (Array.isArray(item.genres) && item.genres.length) parts.push(item.genres.slice(0, 2).join(' · '))
  if (libTile) parts.push(libTile.saved ? 'Saved here' : 'In your library')
  return parts.join(' · ')
}
function paintCinemaStage (box, item, libTile, albumsCount) {
  if (!box || !item) return
  const imdb = normCatalogId(item)
  const title = item.title || (libTile && libTile.title) || 'PearTube'
  const bg = imdb
    ? h('img', { class: 'cinema-stage-bg', src: '/v1/backdrop/' + encodeURIComponent(imdb) + '?optional=1', alt: '', onerror: ev => { ev.currentTarget.style.display = 'none' } })
    : null
  const logoEl = imdb
    ? h('img', {
      class: 'cinema-stage-logo',
      // Art is optional: optional=1 answers a missing logo with 204, not a 404 that the console reports.
      src: '/v1/logo/' + encodeURIComponent(imdb) + '?optional=1',
      alt: title,
      onerror: ev => { ev.currentTarget.replaceWith(h('h2', { class: 'cinema-stage-title' }, title)) }
    })
    : h('h2', { class: 'cinema-stage-title' }, title)
  const facts = stageFactsLine(item, libTile)
  const desc = item.description || item.overview || ''
  const acts = []
  if (libTile) {
    acts.push(h('button', { class: 'btn primary', onclick: () => play(nextUp(libTile).i.e) }, heroIcon('play'), 'Play'))
    acts.push(h('a', { class: 'btn', href: '#title/' + encodeURIComponent(libTile.key) }, 'Details'))
  } else {
    acts.push(h('button', {
      class: 'btn primary',
      onclick: ev => item.type === 'series' ? startCatalogSeriesQueue(item, false, ev.currentTarget) : playExternalTitle(item, ev.currentTarget)
    }, heroIcon('play'), 'Play'))
    acts.push(h('button', { class: 'btn', onclick: ev => openCatalogTitleSheet(item, ev.currentTarget) }, 'Details'))
  }
  if (albumsCount > 0) acts.push(h('a', { class: 'btn', href: '#listen' }, 'Listen (' + albumsCount + ')'))
  box.hidden = false
  box.className = 'cinema-stage'
  // replaceChildren prints a null argument as the text "null"; a title with no IMDb id has no backdrop.
  box.replaceChildren(...(bg ? [bg] : []),
    h('div', { class: 'cinema-stage-body' },
      logoEl,
      facts ? h('div', { class: 'cinema-stage-facts' }, facts) : null,
      desc ? h('p', { class: 'cinema-stage-desc' }, desc) : null,
      h('div', { class: 'cinema-stage-acts' }, ...acts)))
}
function renderHomeHero (albums, videos) {
  const box = $('homeHero')
  if (curatedStageItem) {
    paintCinemaStage(box, curatedStageItem, findLibraryTileByImdb(normCatalogId(curatedStageItem)), albums.length)
    return
  }
  const resuming = resumeTiles(videos)
  const first = resuming[0] || null
  const featured = first ? first.t : (videos.find(t => t.imdb && t.saved === t.items.length) || videos.find(t => t.imdb) || videos[0] || null)
  if (featured) {
    const mockItem = {
      imdbId: featured.imdb || '',
      title: featured.title,
      year: featured.year || null,
      type: featured.kind === 'show' ? 'series' : 'movie',
      description: first ? (timeLeft(first.w.dur - first.w.at) + ' · Continue watching') : ''
    }
    paintCinemaStage(box, mockItem, featured, albums.length)
    return
  }
  if (!albums.length) { box.hidden = true; box.replaceChildren(); return }
  box.hidden = false
  box.className = 'home-pair single'
  const allTracks = albumTracksList(albums).map(p => p.i.e).filter(canQueue)
  box.replaceChildren(h('div', { class: 'home-hero music', style: '--h:258' },
    h('span', { class: 'eyebrow' }, 'Listen'),
    h('h2', { class: 'hero-title' }, plural(albums.length, 'album', 'albums')),
    h('div', { class: 'hero-acts' },
      h('button', { class: 'btn primary', disabled: !allTracks.length, onclick: () => startQueue(allTracks, allTracks[0], 'Library') }, heroIcon('play'), 'Play all'),
      h('button', { class: 'btn', disabled: !allTracks.length, onclick: () => startShuffled(allTracks, 'Library') }, heroIcon('shuffle'), 'Shuffle'))))
}
async function openCatalogTitleSheet (item, opener) {
  const dlg = $('catTitleDlg')
  const body = $('catTitleBody')
  if (!dlg || !body) return
  const seq = ++catSheetSeq
  const imdb = normCatalogId(item)
  const libTile = findLibraryTileByImdb(imdb)
  let currentSimilar = []
  const paint = det => {
    const d = det || item
    const title = d.title || item.title || imdb
    const bg = imdb ? h('img', { class: 'bg', src: '/v1/backdrop/' + encodeURIComponent(imdb), alt: '', onerror: ev => { ev.currentTarget.style.display = 'none' } }) : null
    const facts = [d.year ? String(d.year) : '', d.runtime ? String(d.runtime) : '', d.rating ? ('★ ' + String(d.rating)) : '', Array.isArray(d.genres) && d.genres.length ? d.genres.slice(0, 3).join(' · ') : ''].filter(Boolean).join(' · ')
    const acts = []
    if (libTile) {
      acts.push(h('button', { class: 'btn primary', onclick: () => { closeOverlay('ui'); play(nextUp(libTile).i.e) } }, heroIcon('play'), 'Play from Library'))
      acts.push(h('a', { class: 'btn', href: '#title/' + encodeURIComponent(libTile.key), onclick: () => closeOverlay('ui') }, 'Open in Library'))
    } else if (item.type === 'series') {
      acts.push(h('button', { class: 'btn primary', onclick: ev => startCatalogSeriesQueue(d, false, ev.currentTarget) }, heroIcon('play'), 'Play Series'))
      acts.push(h('button', { class: 'btn', onclick: ev => openExternalSources({ ...d, season: 1, episode: 1, id: d.id + ':s01e01' }, ev.currentTarget) }, 'Sources S1E1'))
    } else {
      acts.push(h('button', { class: 'btn primary', onclick: ev => playExternalTitle(d, ev.currentTarget) }, heroIcon('play'), 'Play'))
      acts.push(h('button', { class: 'btn', onclick: ev => openExternalSources(d, ev.currentTarget) }, 'Sources'))
      acts.push(h('button', { class: 'btn quiet', onclick: () => enqueueVideo({ kind: 'external', item: d, title, sub: d.year ? String(d.year) : 'Movie', id: d.id }) }, 'Queue'))
    }
    const castLine = Array.isArray(d.cast) && d.cast.length ? d.cast.slice(0, 6).join(', ') : ''
    const similarEl = renderSimilarSection(currentSimilar, d.type || item.type, 'h4', { ...d, imdbId: imdb || normCatalogId(d), title })
    body.replaceChildren(
      h('div', { class: 'cat-hero' }, bg, h('h3', { id: 'catTitleHead', tabindex: '-1' }, title), facts ? h('div', { class: 'cat-meta' }, facts) : null),
      d.description ? h('p', { class: 'cat-desc' }, d.description) : null,
      castLine ? h('p', { class: 'cat-cast' }, h('strong', null, 'Cast: '), castLine) : null,
      h('div', { class: 'row' }, ...acts),
      similarEl)
  }
  paint(item)
  if (!dlg.open) openOverlay(dlg, { opener })
  dlg.scrollTop = 0
  let resolved = item
  if (imdb) {
    try {
      const det = await api('/v1/catalog/title/' + encodeURIComponent(imdb) + '?optional=1&type=' + encodeURIComponent(item.type || 'movie'))
      if (det && dlg.open && seq === catSheetSeq) {
        resolved = { ...item, ...det }
        paint(resolved)
      }
    } catch (err) {
      console.warn('catalog title detail failed', err)
    }
  }
  if (dlg.open && seq === catSheetSeq) {
    const sim = await loadSimilarTitles(resolved).catch(() => [])
    if (dlg.open && seq === catSheetSeq && sim.length) {
      currentSimilar = sim
      paint(resolved)
    }
  }
}
function catalogPosterCard (item, onHover) {
  const imdb = normCatalogId(item)
  const posterSrc = item.poster || (imdb ? '/v1/poster/' + encodeURIComponent(imdb) : '')
  const art = posterSrc
    ? h('img', { src: posterSrc, alt: item.title || '', loading: 'lazy', decoding: 'async', fetchpriority: 'low', onerror: ev => { ev.currentTarget.replaceWith(generatedPoster(item.title || '', '', item.type === 'series' ? 'show' : 'movie')) } })
    : generatedPoster(item.title || '', '', item.type === 'series' ? 'show' : 'movie')
  const sub = [item.year ? String(item.year) : '', item.rating ? ('★ ' + item.rating) : ''].filter(Boolean).join(' · ')
  return h('button', {
    class: 'cinema-card',
    onmouseenter: onHover ? () => onHover(item) : null,
    onfocus: onHover ? () => onHover(item) : null,
    onclick: ev => openCatalogTitleSheet(item, ev.currentTarget)
  },
    h('span', { class: 'cinema-card-art' }, art),
    h('span', { class: 'cinema-card-title' }, item.title || imdb),
    sub ? h('span', { class: 'cinema-card-sub' }, sub) : null)
}
async function openShelfBrowseDialog (spec, opener) {
  const dlg = $('shelfDlg')
  const titleEl = $('shelfDlgTitle')
  const body = $('shelfDlgBody')
  if (!dlg || !titleEl || !body) return
  titleEl.textContent = spec.title
  const entry = curatedCache.get(spec.id) || { items: [], skip: 0, done: false }
  const paintGrid = () => {
    const moreBtn = !entry.done
      ? h('div', { class: 'more' }, h('button', { class: 'btn', onclick: ev => loadNext(ev.currentTarget) }, 'Load more'))
      : null
    body.replaceChildren(
      h('div', { class: 'shelf-grid' }, ...entry.items.map(it => catalogPosterCard(it, null))),
      moreBtn)
  }
  const loadNext = async btn => {
    const run = async () => {
      const q = '/v1/catalog/browse?type=' + encodeURIComponent(spec.type) + '&list=' + encodeURIComponent(spec.list) + (spec.genre ? '&genre=' + encodeURIComponent(spec.genre) : '') + '&skip=' + entry.skip
      const r = await api(q)
      const got = (r && Array.isArray(r.items)) ? r.items : []
      const shuffledGot = shuffleForSession(got, spec.id + ':skip:' + entry.skip)
      const seen = new Set(entry.items.map(normCatalogId))
      for (const it of shuffledGot) {
        const id = normCatalogId(it)
        if (id && !seen.has(id)) { seen.add(id); entry.items.push(it) }
      }
      entry.skip += got.length
      if (!got.length) entry.done = true
      curatedCache.set(spec.id, entry)
      paintGrid()
    }
    if (btn) return act(btn, run)
    return run().catch(() => {})
  }
  paintGrid()
  openOverlay(dlg, { opener })
  if (!entry.items.length) loadNext()
}
function fetchCuratedShelf (spec, onDone) {
  const cur = curatedCache.get(spec.id)
  if (cur && (cur.items.length || cur.loading || cur.done)) return
  const state = cur || { items: [], skip: 0, done: false, loading: false }
  state.loading = true
  curatedCache.set(spec.id, state)
  const url = '/v1/catalog/browse?type=' + encodeURIComponent(spec.type) + '&list=' + encodeURIComponent(spec.list) + (spec.genre ? '&genre=' + encodeURIComponent(spec.genre) : '')
  api(url).then(r => {
    const got = (r && Array.isArray(r.items)) ? r.items : []
    state.items = shuffleForSession(got, spec.id + ':p0')
    state.skip = got.length
    state.loading = false
    if (!got.length) state.done = true
    curatedCache.set(spec.id, state)
    onDone()
  }, () => {
    state.loading = false
    state.done = true
    curatedCache.set(spec.id, state)
    onDone()
  })
}
function renderCuratedShelvesInto (container, filterType, updateStage) {
  if (!container) return
  if (S.status && S.status.privateRouting) { container.replaceChildren(); return }
  const specs = filterType ? CURATED_SHELVES.filter(s => s.type === filterType) : CURATED_SHELVES
  const seenIds = new Set()
  const nodes = []
  const onHover = updateStage
    ? item => {
      curatedStageItem = item
      const tiles = libraryTiles()
      paintCinemaStage($('homeHero'), item, findLibraryTileByImdb(normCatalogId(item)), tiles.filter(t => t.kind === 'album').length)
    }
    : null
  let promotedStage = Boolean(curatedStageItem)
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i]
    const cached = curatedCache.get(spec.id)
    const raw = (cached && cached.items) || []
    const visible = []
    for (const it of raw) {
      const id = normCatalogId(it)
      if (!id || seenIds.has(id)) continue
      seenIds.add(id)
      visible.push(it)
    }
    if (!promotedStage && updateStage && visible.length) {
      promotedStage = true
      curatedStageItem = visible[0]
      const tiles = libraryTiles()
      paintCinemaStage($('homeHero'), visible[0], findLibraryTileByImdb(normCatalogId(visible[0])), tiles.filter(t => t.kind === 'album').length)
    }
    if (cached && cached.done && !visible.length) continue
    const rail = visible.length
      ? h('div', { class: 'cinema-rail' }, ...visible.slice(0, 18).map(it => catalogPosterCard(it, onHover)))
      : h('div', { class: 'cinema-rail' }, ...Array.from({ length: 7 }, () => h('div', { class: 'cinema-skel', 'aria-hidden': 'true' })))
    const sec = h('section', { class: 'cinema-shelf', 'data-shelf': spec.id },
      h('div', { class: 'cinema-shelf-head' },
        h('h2', null, spec.title),
        h('button', { class: 'cinema-shelf-all', onclick: ev => openShelfBrowseDialog(spec, ev.currentTarget) }, 'See all ›')),
      rail)
    nodes.push(sec)
  }
  container.replaceChildren(...nodes)
  const triggerRedraw = () => renderCuratedShelvesInto(container, filterType, updateStage)
  // Fetch the first 5 shelves immediately; lazy-load remaining shelves as the user scrolls.
  for (let i = 0; i < Math.min(5, specs.length); i++) fetchCuratedShelf(specs[i], triggerRedraw)
  if ('IntersectionObserver' in window) {
    if (curatedObserver) curatedObserver.disconnect()
    curatedObserver = new IntersectionObserver(entries => {
      for (const e of entries) {
        if (!e.isIntersecting) continue
        const sid = e.target.dataset.shelf
        const spec = specs.find(s => s.id === sid)
        if (spec) fetchCuratedShelf(spec, triggerRedraw)
        curatedObserver.unobserve(e.target)
      }
    }, { rootMargin: '600px' })
    for (const el of container.querySelectorAll('[data-shelf]')) curatedObserver.observe(el)
  } else {
    for (const spec of specs) fetchCuratedShelf(spec, triggerRedraw)
  }
}
function renderHomePinned (albums) {
  const box = $('homePinned')
  const likedPairs = likedTrackPairs(albums)
  if (!albums.length && !likedMap.size) { box.hidden = true; box.replaceChildren(); return }
  const playableLiked = likedPairs.map(p => p.i.e).filter(canQueue)
  const art = h('span', { class: 'liked-pin-art', 'aria-hidden': 'true' })
  art.innerHTML = ICON_HEART
  const subText = likedPairs.length
    ? plural(likedPairs.length, 'song', 'songs') + ' · Saved in this browser'
    : 'Tap the heart on any track'
  const playBtn = playableLiked.length
    ? h('button', {
      class: 'liked-pin-play',
      'aria-label': 'Play Liked Songs',
      title: 'Play Liked Songs',
      onclick: ev => { ev.stopPropagation(); startQueue(playableLiked, playableLiked[0], 'Liked Songs') }
    }, heroIcon('play'))
    : null
  box.hidden = false
  box.replaceChildren(h('div', { class: 'liked-pin' },
    h('a', { class: 'liked-pin-link', href: '#listen/liked' },
      art,
      h('span', { class: 'liked-pin-body' },
        h('span', { class: 'liked-pin-title' }, 'Liked Songs'),
        h('span', { class: 'liked-pin-sub' }, subText))),
    playBtn))
}
function porchArtOf (t) {
  if (t.kind === 'album') return albumArt(t)
  if (t.kind === 'video') return wideArt(t)
  return posterBox(t.imdb ? '/v1/poster/' + t.imdb : null, t.title, '', t.kind)
}
function buildPorchSlots (tiles) {
  const followed = new Map()
  for (const s of (S.sources.sources || [])) {
    if (!s || s.writable || !s.key) continue
    followed.set(s.key, {
      key: s.key,
      name: s.alias || (s.kind === 'channel' ? 'Channel ' : 'Tracker ') + short(s.key),
      hue: hueOf(s.alias || s.key),
      tiles: [],
      seenTiles: new Set(),
      latestTile: null,
      newestTs: -1,
      newestOrder: -1
    })
  }
  if (!followed.size) return []
  const orderOf = new Map()
  for (let idx = 0; idx < S.entries.length; idx++) orderOf.set(S.entries[idx].key, idx)
  for (const t of tiles) {
    for (const i of t.items) {
      const slot = followed.get(i.e.source)
      if (!slot) continue
      if (!slot.seenTiles.has(t.key)) {
        slot.seenTiles.add(t.key)
        slot.tiles.push(t)
      }
      const ts = Number(i.e.ts || i.e.addedAt || i.e.updatedAt) || 0
      const ord = orderOf.has(i.e.key) ? orderOf.get(i.e.key) : -1
      if (ts > slot.newestTs || (ts === slot.newestTs && ord > slot.newestOrder)) {
        slot.newestTs = ts
        slot.newestOrder = ord
        slot.latestTile = t
      }
    }
  }
  return [...followed.values()]
    .filter(s => s.latestTile)
    .sort((a, b) => (b.newestTs - a.newestTs) || (b.newestOrder - a.newestOrder) || a.name.localeCompare(b.name))
}
function porchSummary (slot) {
  const albums = slot.tiles.filter(t => t.kind === 'album').length
  const movies = slot.tiles.filter(t => t.kind === 'movie').length
  const shows = slot.tiles.filter(t => t.kind === 'show').length
  const clips = slot.tiles.filter(t => t.kind === 'video').length
  const parts = []
  if (albums) parts.push(plural(albums, 'album', 'albums'))
  if (movies) parts.push(plural(movies, 'movie', 'movies'))
  if (shows) parts.push(plural(shows, 'series', 'series'))
  if (clips) parts.push(plural(clips, 'clip', 'clips'))
  return parts.slice(0, 2).join(' · ')
}
function renderPorch (tiles) {
  const box = $('homePorch')
  const slots = buildPorchSlots(tiles)
  if (!slots.length) { box.hidden = true; box.replaceChildren(); return }
  box.hidden = false
  box.replaceChildren(
    h('div', { class: 'row-head' },
      h('h2', null, 'From people you follow'),
      h('a', { class: 'row-all', href: '#channels' }, 'Channels')),
    h('div', { class: 'porch-grid' }, slots.map(slot => {
      const t = slot.latestTile
      const href = (t.kind === 'album' ? '#album/' : '#title/') + encodeURIComponent(t.key)
      const label = t.kind === 'album' ? t.album : t.title
      return h('a', { class: 'porch-slot', href, 'data-porch': slot.key },
        h('span', { class: 'porch-body' },
          h('span', { class: 'porch-who' }, h('span', { class: 'porch-dot', style: '--hue:' + slot.hue, 'aria-hidden': 'true' }), slot.name),
          h('span', { class: 'porch-title' }, label),
          h('span', { class: 'porch-meta' }, porchSummary(slot))),
        h('span', { class: 'porch-art', 'aria-hidden': 'true' }, porchArtOf(t)))
    })))
}
function renderHome (force) {
  const tiles = libraryTiles()
  const albums = tiles.filter(t => t.kind === 'album')
  const videos = tiles.filter(t => t.kind !== 'album')
  const keep = keepPlaying(videos)
  const porch = buildPorchSlots(tiles)
  // With no movie and no series the video row is the clips, so a library of clips does not leave Home bare.
  const films = videos.filter(t => t.kind !== 'video')
  const row = (films.length ? films : videos).slice(0, HOME_VIDEOS)
  const first = albums.slice(0, HOME_ALBUMS)
  const curKey = queue.length && queue[queueIndex] ? queue[queueIndex].key : ''
  const signature = [S.offline, S.loaded, needsToken, albums.length, videos.length, likedMap.size, curKey, npState,
    ...porch.map(p => p.key + ':' + p.latestTile.key + ':' + p.tiles.length),
    ...keep.map(k => k.key + Math.round(k.pct * 100) + k.sub),
    ...[...first, ...row].map(t => t.key + tileState(t)[0] + t.items.length + '/' + (t.keys || []).length)].join('|')
  if (!force && signature === homeSignature) return
  homeSignature = signature
  renderHomeHero(albums, videos)
  renderKeep(keep)
  renderHomePinned(albums)
  renderPorch(tiles)
  const rows = []
  if (first.length) rows.push(homeRow('Albums', 'All albums', '#listen', h('div', { class: 'album-grid row-grid' }, first.map(albumCard))))
  if (row.length) rows.push(films.length
    ? homeRow('Movies and series', 'All video', '#watch', h('div', { class: 'grid row-grid' }, row.map(videoTile)))
    : homeRow('Clips', 'All clips', '#watch/clips', h('div', { class: 'grid wide-grid row-grid' }, row.map(t => wideTile(t, tileLine(t), 0, () => openDetail(t.key))))))
  if (!rows.length && !keep.length) rows.push(emptyNote('Nothing in your library yet.'))
  $('homeRows').replaceChildren(...rows)
  paintRows()
  renderCuratedShelvesInto($('homeCurated'), '', true)
}

// ---- Watch: the video room. Four views share one library: Rows (default, with kind chips), Tonight (three picks
// + A-Z index), Video store (spine shelves) and Channels (pseudo-live 4-hour guide).
const WATCH_MODES = [['rows', 'Rows', ''], ['tonight', 'Tonight', 'tonight'], ['shelf', 'Store', 'shelf'], ['channels', 'Channels', 'channels']]
function watchMode () {
  if (placeArg === 'tonight' || placeArg === 'shelf' || placeArg === 'channels') return placeArg
  return 'rows'
}
const libKind = () => (KINDS.find(k => k[2] && k[2] === placeArg) || KINDS[0])[0]
let tonightPickKey = ''
function stripArticle (name) {
  return String(name || '').replace(/^(the|a|an)\\s+/i, '')
}
function videoProgressOf (t) {
  let best = null
  for (const i of t.items) {
    const w = watchStore[watchId(i.e)]
    if (!w || !(w.dur > 0)) continue
    const pct = w.at / w.dur
    if (pct < 0.02 || pct > 0.95) continue
    if (!best || (w.t || 0) > (best.w.t || 0)) best = { i, w, pct }
  }
  return best
}
function openCoverSheet (opener, t) {
  const up = nextUp(t)
  const prog = videoProgressOf(t)
  const [state] = tileState(t)
  const totalBytes = t.items.reduce((n, i) => n + (i.e.size || 0), 0)
  $('coverTitle').textContent = t.title
  $('coverBody').replaceChildren(h('div', { class: 'cover-card' },
    posterBox(t.imdb ? '/v1/poster/' + t.imdb : null, t.title, '', t.kind),
    h('div', { class: 'stack' },
      h('div', { class: 'meta' }, [tileLine(t), totalBytes ? size(totalBytes) : '', state].filter(Boolean).join(' · ')),
      prog ? h('div', { class: 'meta' }, timeLeft(prog.w.dur - prog.w.at)) : null,
      prog ? h('span', { class: 'hero-prog', 'aria-hidden': 'true' }, h('i', { style: 'width:' + Math.max(3, Math.round(prog.pct * 100)) + '%' })) : null,
      h('div', { class: 'row', style: 'margin-top:8px' },
        h('button', { class: 'btn primary', type: 'button', onclick: () => { closeOverlay('ui'); play(up.i.e) } }, prog ? 'Continue' : 'Play'),
        h('button', { class: 'btn', type: 'button', onclick: () => { closeOverlay('ui'); openDetail(t.key) } }, 'Details')))))
  return openOverlay($('coverDlg'), { opener })
}
function renderWatchTonight (all) {
  const started = resumeTiles(all)
  const cont = started[0] || null
  const nextSeries = all.find(t => t.kind === 'show' && (!cont || t.key !== cont.t.key) && nextUp(t).verb === 'Next episode') || null
  if (!tonightPickKey || !all.some(t => t.key === tonightPickKey)) {
    const picked = pickSurpriseVideo(all, cont ? cont.t.key : '')
    tonightPickKey = picked ? picked.key : ''
  }
  const surprise = all.find(t => t.key === tonightPickKey) || all[0]
  const cards = []
  if (cont) {
    cards.push(h('div', { class: 'tonight-card', style: '--h:' + hueOf(cont.t.title) },
      h('span', { class: 'eyebrow' }, 'Continue'),
      h('h3', null, cont.t.kind === 'show' && cont.i.season ? cont.t.title + ' · ' + epWords(cont.i) : cont.t.title),
      h('div', { class: 'meta' }, timeLeft(cont.w.dur - cont.w.at)),
      h('span', { class: 'hero-prog', 'aria-hidden': 'true' }, h('i', { style: 'width:' + Math.max(3, Math.round(cont.pct * 100)) + '%' })),
      h('div', { class: 'hero-acts' }, h('button', { class: 'btn primary', type: 'button', onclick: () => play(cont.i.e) }, 'Play'))))
  }
  if (nextSeries) {
    const up = nextUp(nextSeries)
    cards.push(h('div', { class: 'tonight-card', style: '--h:' + hueOf(nextSeries.title) },
      h('span', { class: 'eyebrow' }, 'Next episode'),
      h('h3', null, nextSeries.title + ' · ' + epWords(up.i)),
      h('div', { class: 'meta' }, tileLine(nextSeries)),
      h('div', { class: 'hero-acts' }, h('button', { class: cont ? 'btn' : 'btn primary', type: 'button', onclick: () => play(up.i.e) }, 'Play'))))
  }
  if (surprise) {
    const up = nextUp(surprise)
    cards.push(h('div', { class: 'tonight-card', style: '--h:' + hueOf(surprise.title) },
      h('span', { class: 'eyebrow' }, 'Surprise me'),
      h('h3', null, surprise.title),
      h('div', { class: 'meta' }, tileLine(surprise)),
      h('div', { class: 'hero-acts' },
        h('button', { class: !cont && !nextSeries ? 'btn primary' : 'btn', type: 'button', onclick: () => play(up.i.e) }, 'Play'),
        h('button', { class: 'btn quiet', type: 'button', onclick: () => { const nxt = pickSurpriseVideo(all, tonightPickKey); tonightPickKey = nxt ? nxt.key : ''; renderLibrary(true) } }, 'Another'))))
  }
  const ordered = all.slice().sort((a, b) => stripArticle(a.title).localeCompare(stripArticle(b.title)))
  const letters = [...new Set(ordered.map(t => (stripArticle(t.title)[0] || '#').toUpperCase()))].sort((a, b) => a.localeCompare(b))
  const azJump = h('div', { class: 'az-bar', role: 'group', 'aria-label': 'Jump to a letter' },
    letters.map(ch => h('button', { type: 'button', onclick: () => { const el = document.getElementById('az-' + ch); if (el) el.scrollIntoView({ block: 'start' }) } }, ch)))
  const listNodes = []
  let prevLetter = ''
  for (const t of ordered) {
    const letter = (stripArticle(t.title)[0] || '#').toUpperCase()
    if (letter !== prevLetter) {
      prevLetter = letter
      listNodes.push(h('div', { class: 'az-letter', id: 'az-' + letter }, letter))
    }
    const prog = videoProgressOf(t)
    listNodes.push(h('a', { class: 'az-row', href: '#title/' + encodeURIComponent(t.key) },
      h('span', { class: 'az-swatch', style: '--h:' + hueOf(t.title), 'aria-hidden': 'true' }),
      h('span', { class: 'grow' }, t.title),
      h('span', { class: 'meta' }, prog ? timeLeft(prog.w.dur - prog.w.at) : tileLine(t))))
  }
  return [h('div', { class: 'tonight-grid' }, ...cards), azJump, h('div', { class: 'az-list' }, ...listNodes)]
}
function renderWatchStore (all) {
  const groups = [
    ['Series', all.filter(t => t.kind === 'show')],
    ['Movies', all.filter(t => t.kind === 'movie')],
    ['Clips', all.filter(t => t.kind === 'video').slice(0, 120)]
  ].filter(g => g[1].length)
  return groups.map(([name, list]) => h('section', { class: 'shelf-row', 'aria-label': name },
    h('h2', null, name),
    h('div', { class: 'shelf-wrap' },
      h('div', { class: 'spine-shelf' }, list.map(t => {
        const prog = videoProgressOf(t)
        const seasons = t.kind === 'show' ? Math.max(1, new Set(t.items.map(i => i.season || 1)).size) : 1
        let width = 32
        if (t.kind === 'show') width = Math.min(84, 42 + seasons * 8)
        else if (t.kind === 'movie') width = 40
        const hVal = hueOf(t.title)
        return h('button', {
          type: 'button',
          class: 'spine' + (prog ? ' mark' : ''),
          style: '--h:' + hVal + ';--w:' + width + 'px;--tall:' + (hVal % 5) * 5,
          'aria-haspopup': 'dialog',
          title: t.title,
          onclick: ev => openCoverSheet(ev.currentTarget, t)
        },
          h('span', { class: 'spine-top', 'aria-hidden': 'true' }, t.kind === 'show' ? '×' + t.items.length : ''),
          h('span', { class: 'spine-name' }, t.title),
          h('span', { class: 'spine-dot' + (t.saved === t.items.length ? '' : ' away'), 'aria-hidden': 'true' }))
      })))))
}
function entryDurationSecs (e, kind) {
  const info = infoData.get(e.key)
  if (info && info.media && info.media.duration > 30) return Math.round(info.media.duration)
  const w = watchStore[watchId(e)]
  if (w && w.dur > 30) return Math.round(w.dur)
  if (kind === 'show') return 42 * 60
  if (kind === 'movie') return 100 * 60
  return 20 * 60
}
function renderWatchChannels (all) {
  const MIN_PX = 4
  const d = new Date()
  const nowSec = d.getHours() * 3600 + d.getMinutes() * 60
  const startSec = Math.floor(nowSec / 1800) * 1800
  const spanSec = 4 * 3600
  const hhmm = s => {
    const x = ((s % 86400) + 86400) % 86400
    return String(Math.floor(x / 3600)).padStart(2, '0') + ':' + String(Math.floor((x % 3600) / 60)).padStart(2, '0')
  }
  const makeProg = kind => {
    if (kind === 'show') {
      return all.filter(t => t.kind === 'show').flatMap(t => t.items.slice(0, 6).map(i => ({ t, e: i.e, sub: epWords(i), secs: entryDurationSecs(i.e, 'show') })))
    }
    return all.filter(t => t.kind === kind).map(t => ({ t, e: t.items[0].e, sub: tileLine(t), secs: entryDurationSecs(t.items[0].e, kind) }))
  }
  const chans = [['1', 'Series', makeProg('show')], ['2', 'Movies', makeProg('movie')], ['3', 'Clips', makeProg('video')]].filter(c => c[2].length)
  if (!chans.length) return [h('div', { class: 'empty' }, 'No video available for channels.')]
  const laid = chans.map(([no, name, list]) => {
    const total = Math.max(1, list.reduce((s, x) => s + x.secs, 0))
    let at = startSec % total
    let idx = 0
    while (at >= list[idx].secs) { at -= list[idx].secs; idx = (idx + 1) % list.length }
    const blocks = []
    let x = startSec
    while (x < startSec + spanSec) {
      const it = list[idx]
      const from = x
      const len = Math.max(300, it.secs - at)
      blocks.push({ it, from, to: Math.min(from + len, startSec + spanSec), into: at, live: nowSec >= from && nowSec < from + len })
      x = from + len
      at = 0
      idx = (idx + 1) % list.length
    }
    return { no, name, blocks, live: blocks.find(b => b.live) || blocks[0] }
  })
  const onNow = h('div', { class: 'onnow-grid' }, laid.map(c => {
    const b = c.live
    const into = Math.max(0, b.into + (nowSec - b.from))
    const pct = Math.min(100, Math.round((into / Math.max(1, b.it.secs)) * 100))
    return h('div', { class: 'tonight-card', style: '--h:' + hueOf(b.it.t.title) },
      h('span', { class: 'eyebrow' }, 'CH ' + c.no + ' · ' + c.name + ' · on now'),
      h('h3', null, b.it.t.title),
      h('div', { class: 'meta' }, [b.it.sub, timeLeft(Math.max(60, b.it.secs - into))].filter(Boolean).join(' · ')),
      h('span', { class: 'hero-prog', 'aria-hidden': 'true' }, h('i', { style: 'width:' + pct + '%' })),
      h('div', { class: 'hero-acts' }, h('button', { class: 'btn primary', type: 'button', onclick: () => play(b.it.e, into) }, 'Watch')))
  }))
  const timesRow = h('div', { class: 'guide-times', 'aria-hidden': 'true' },
    h('span', { class: 'guide-ch' }, 'Today'),
    ...Array.from({ length: spanSec / 1800 }, (_, k) => h('span', { style: 'width:' + (30 * MIN_PX) + 'px' }, hhmm(startSec + k * 1800))))
  const guideRows = laid.map(c => h('div', { class: 'guide-row' },
    h('span', { class: 'guide-ch' }, h('span', { class: 'meta' }, c.no), h('span', null, c.name)),
    ...c.blocks.map(b => h('button', {
      type: 'button',
      class: 'guide-block' + (b.live ? ' now' : ''),
      'aria-haspopup': 'dialog',
      style: '--h:' + hueOf(b.it.t.title) + ';width:' + Math.max(54, Math.round(((b.to - b.from) / 60) * MIN_PX) - 4) + 'px',
      onclick: ev => openCoverSheet(ev.currentTarget, b.it.t)
    }, h('strong', null, b.it.t.title), h('small', null, [b.it.sub, hhmm(b.from)].filter(Boolean).join(' · '))))))
  const nowLeft = 112 + Math.round(((nowSec - startSec) / 60) * MIN_PX)
  return [onNow, h('div', { class: 'guide', role: 'group', 'aria-label': 'Guide', tabindex: '0' },
    h('div', { class: 'guide-in' }, timesRow, ...guideRows, h('span', { class: 'guide-now', style: 'left:' + nowLeft + 'px' })))]
}
// Selection and queues use held rows. Leave the original tile intact for
// availability, version counts and the partial-save badge.
function savedWatchView () {
  return tab === 'watch' ? watchSaved : tab === 'title' && history.state?.savedWatch === true
}
function watchCandidates (t, selected = null) {
  // Keep the explicit Sources choice, but filter every other version before
  // the show queue chooses one file per episode.
  return savedWatchView() ? { ...t, items: t.items.filter(i => i === selected || rowHeldBytes(i) > 0) } : t
}
function renderWatchHero (all, keep) {
  const box = $('watchHero')
  const first = keep[0] || null
  const feat = first ? first.t : all.find(t => t.saved === t.items.length) || all[0]
  if (!feat) { box.hidden = true; box.replaceChildren(); return }
  box.hidden = false
  const up = first ? { i: first.i } : nextUp(watchCandidates(feat))
  const savedHere = feat.saved === feat.items.length
  const sub = first ? [feat.kind === 'show' && first.i.season ? epWords(first.i) : '', timeLeft(first.w.dur - first.w.at)].filter(Boolean).join(' · ') : tileLine(feat)
  const acts = [
    h('button', { class: 'btn primary', type: 'button', onclick: () => play(up.i.e) }, heroIcon('play'), first ? 'Continue' : 'Play'),
    h('a', { class: 'btn', href: '#title/' + encodeURIComponent(feat.key) }, 'Details')
  ]
  box.replaceChildren(h('div', { class: 'watch-hero', style: '--h:' + hueOf(feat.title) },
    heroBackdropEl(feat.imdb),
    h('span', { class: 'eyebrow' }, first ? 'Continue' : (savedHere ? 'On this relay' : 'Featured')),
    heroTitleEl(feat.imdb, feat.title, feat.title.length > 24),
    h('div', { class: 'hero-facts' },
      h('span', null, sub),
      h('span', { class: 'hero-saved-dot' + (savedHere ? '' : ' away'), 'aria-hidden': 'true' }),
      h('span', null, savedHere ? 'On this relay' : tileState(feat)[0])),
    first ? h('span', { class: 'hero-prog', 'aria-hidden': 'true' }, h('i', { style: 'width:' + Math.max(3, Math.round(first.pct * 100)) + '%' })) : null,
    h('div', { class: 'hero-acts' }, ...acts)))
}
function renderLibrary (force) {
  const tiles = libraryTiles()
  const every = tiles.filter(t => t.kind !== 'album')
  const all = watchSaved ? every.filter(heldHere) : every
  const mode = watchMode()
  const kind = libKind()
  const list = all.filter(t => kind === 'all' || t.kind === kind)
  const keep = mode === 'rows' && kind === 'all' ? resumeTiles(watchSaved ? all.map(watchCandidates) : all) : []
  // Progress polls arrive every few seconds; redraw only when what the room shows has changed.
  const signature = [mode, kind, libShown, watchSaved, tonightPickKey, S.offline, S.loaded, needsToken, tiles.length - every.length,
    ...keep.map(k => k.i.e.key + Math.round(k.pct * 100)),
    ...list.slice(0, libShown).map(t => t.key + tileState(t)[0] + t.items.length + (watchSaved ? watchCandidates(t).items.map(i => i.e.key).join('/') : ''))].join('|')
  if (!force && signature === libSignature) return
  libSignature = signature
  $('watchHead').hidden = !every.length
  $('watchTitle').textContent = 'Watch'
  $('watchCtl').hidden = every.length < 2
  $('libKinds').hidden = false
  $('libKinds').replaceChildren(...KINDS.map(([k, label, view]) => {
    const n = k === 'all' ? all.length : all.filter(t => t.kind === k).length
    return n || k === 'all' ? h('button', { class: 'chip', 'aria-pressed': String(kind === k), onclick: () => { libShown = 60; location.replace('#watch' + (view ? '/' + view : '')) } }, label + ' ', h('span', { class: 'count' }, String(n))) : null
  }).filter(Boolean))
  $('watchSaved').setAttribute('aria-pressed', String(watchSaved))
  if (!every.length) {
    $('watchHero').hidden = true
    $('entries').replaceChildren(emptyNote(tiles.length ? 'No video yet. Your albums are in Listen.' : 'Nothing in your library yet.'))
    if (!watchSaved) renderCuratedShelvesInto($('watchCurated'), '', false)
    return
  }
  if (!all.length) {
    $('watchHero').hidden = true
    $('entries').replaceChildren(h('div', { class: 'empty' }, watchSaved ? 'Nothing here is saved on this relay.' : 'Nothing in this view.'))
    return
  }
  if (kind === 'all') renderWatchHero(all, keep)
  else $('watchHero').hidden = true
  if (!list.length) {
    $('entries').replaceChildren(h('div', { class: 'empty' }, watchSaved ? 'Nothing here is saved on this relay.' : 'Nothing in this view.'))
    return
  }
  const films = list.filter(t => t.kind !== 'video')
  const clips = list.filter(t => t.kind === 'video')
  const main = kind === 'all' ? (films.length ? films : clips) : list
  const wide = main.every(t => t.kind === 'video')
  const shown = main.slice(0, libShown)
  const grid = h('div', { class: 'grid' + (wide ? ' wide-grid' : '') },
    ...shown.map(t => wide ? wideTile(t, tileLine(t), 0, () => openDetail(t.key)) : videoTile(t)),
    ...(main.length > libShown ? [h('div', { class: 'more', id: 'libMore' }, h('button', { class: 'btn', onclick: showMore }, 'Show more'))] : []))
  const parts = []
  if (keep.length) parts.push(homeRow('Keep watching', '', '', h('div', { class: 'grid wide-grid' }, keep.map(k => wideTile(k.t, timeLeft(k.w.dur - k.w.at), k.pct, () => play(k.i.e))))))
  const extra = kind === 'all' && films.length ? clips : []
  parts.push(keep.length || extra.length ? homeRow(wide ? 'Clips' : 'Movies and series', '', '', grid) : grid)
  if (extra.length) parts.push(homeRow('Clips', 'All clips', '#watch/clips', h('div', { class: 'grid wide-grid' }, extra.slice(0, 12).map(t => wideTile(t, tileLine(t), 0, () => openDetail(t.key))))))
  $('entries').replaceChildren(...parts)
  let curatedFilter = ''
  if (kind === 'movie') curatedFilter = 'movie'
  else if (kind === 'show') curatedFilter = 'series'
  else if (kind === 'video') curatedFilter = null
  if (curatedFilter === null || watchSaved) $('watchCurated').replaceChildren()
  else renderCuratedShelvesInto($('watchCurated'), curatedFilter, false)
  const more = $('libMore')
  if (more && 'IntersectionObserver' in window) {
    const io = new IntersectionObserver(entries => { if (entries.some(x => x.isIntersecting)) { io.disconnect(); showMore() } }, { rootMargin: '600px' })
    io.observe(more)
  }
}
function showMore () { libShown += 60; renderLibrary() }
$('watchSaved').onclick = () => {
  watchSaved = !watchSaved
  history.replaceState({ ...history.state, savedWatch: watchSaved }, '')
  libShown = 60
  renderLibrary(true)
}

// ---- Listen: the music room. Albums, artists, tracks or liked songs, with Shuffle all and a sortable Tracks table.
const LISTEN_VIEWS = [['albums', 'Albums', ''], ['artists', 'Artists', 'artists'], ['tracks', 'Tracks', 'tracks']]
const listenView = () => placeArg === 'liked' ? 'liked' : (LISTEN_VIEWS.find(v => v[2] && v[2] === placeArg) || LISTEN_VIEWS[0])[0]
const TRACKS_PAGE = 200
let musicSignature = ''
let listenSaved = false
let trackWords = ''
let tracksShown = TRACKS_PAGE
let trackSort = { key: '', up: true }
try {
  const savedSort = JSON.parse(sessionStorage.getItem('peartube-track-sort') || 'null')
  if (savedSort && typeof savedSort.key === 'string') trackSort = { key: savedSort.key, up: savedSort.up !== false }
} catch (err) { /* ignore storage errors */ }
function trackQualityInfo (e) {
  if (isYt(e)) return { label: YT_LABEL, rank: 128 }
  if (isSc(e)) return { label: SC_LABEL, rank: 128 }
  const info = infoData.get(e.key)
  const a = info && info.media && info.media.audio && info.media.audio[0]
  if (!a) return { label: '', rank: 0 }
  const depth = a.depth || 0
  const sr = a.rate || 0
  const parts = [a.codec || '']
  if (depth) parts.push(depth + '-bit')
  if (sr) parts.push((sr / 1000).toFixed(1).replace(/\\.0$/, '') + ' kHz')
  const isLossless = /FLAC|ALAC|PCM|WAV/i.test(a.codec || '')
  const rank = (isLossless ? 100000 : 1000) + depth * 100 + Math.round(sr / 1000)
  return { label: parts.filter(Boolean).join(' '), rank }
}
function sortedTrackPairs (list) {
  if (!trackSort.key) return list
  const k = trackSort.key
  const dir = trackSort.up ? 1 : -1
  const known = []
  const unknown = []
  for (let idx = 0; idx < list.length; idx++) {
    const p = list[idx]
    const e = p.i.e
    if (k === 'quality') {
      const q = trackQualityInfo(e)
      if (q.rank > 0) known.push([q.rank, idx, p])
      else unknown.push(p)
    } else if (k === 'size') {
      if (e.size > 0) known.push([e.size, idx, p])
      else unknown.push(p)
    } else if (k === 'time') {
      const secs = trackSecs(infoData.get(e.key))
      if (secs > 0) known.push([secs, idx, p])
      else unknown.push(p)
    } else if (k === 'title') {
      known.push([trackName(e), idx, p])
    } else if (k === 'artist') {
      known.push([(e.music && e.music.artist) || p.t.artist || '', idx, p])
    } else if (k === 'album') {
      known.push([p.t.album || p.t.title || '', idx, p])
    } else {
      known.push([idx, idx, p])
    }
  }
  known.sort((a, b) => {
    let cmp = 0
    if (typeof a[0] === 'number') cmp = (b[0] - a[0]) * dir
    else cmp = String(a[0]).localeCompare(String(b[0])) * dir
    return cmp !== 0 ? cmp : a[1] - b[1]
  })
  return known.map(x => x[2]).concat(unknown)
}
function setTrackSort (key) {
  if (!key) trackSort = { key: '', up: true }
  else if (trackSort.key === key) trackSort = { key, up: !trackSort.up }
  else trackSort = { key, up: true }
  try { sessionStorage.setItem('peartube-track-sort', JSON.stringify(trackSort)) } catch (err) { /* ignore storage errors */ }
  renderMusic(true)
}
function renderTracksTable (rows, label) {
  const ordered = sortedTrackPairs(rows)
  const queueEntries = ordered.map(p => p.i.e).filter(canQueue)
  const shown = ordered.slice(0, tracksShown)
  const narrow = narrowScreen()
  const parts = []
  if (narrow) {
    const picks = [['', 'Library order'], ['title', 'Title'], ['artist', 'Artist'], ['album', 'Album'], ['quality', 'Best quality first'], ['size', 'Largest first']]
    const sel = h('select', { 'aria-label': 'Sort tracks' }, ...picks.map(([val, text]) => h('option', { value: val, selected: trackSort.key === val }, text)))
    sel.onchange = () => { trackSort = { key: sel.value, up: true }; try { sessionStorage.setItem('peartube-track-sort', JSON.stringify(trackSort)) } catch (err) { /* ignore storage errors */ } renderMusic(true) }
    parts.push(h('div', { class: 't-sort-pick' }, h('span', { class: 'meta' }, 'Sort'), sel))
  }
  const headBtn = (key, text, right) => {
    const on = trackSort.key === key
    let ariaSort = 'none'
    if (on) ariaSort = trackSort.up ? 'ascending' : 'descending'
    const arrow = on ? (trackSort.up ? ' ↑' : ' ↓') : ''
    return h('div', { role: 'columnheader', 'aria-sort': ariaSort },
      h('button', { type: 'button', class: 'th-btn' + (right ? ' right' : ''), onclick: () => setTrackSort(key) }, text + arrow))
  }
  const tblRows = shown.map((p, idx) => {
    const e = p.i.e
    const name = trackName(e)
    const by = (e.music && e.music.artist) || p.t.artist || ''
    const q = trackQualityInfo(e)
    const secs = trackSecs(infoData.get(e.key))
    const go = () => {
      if (!canQueue(e)) return
      if (isCurrent(e)) musicToggle('selection')
      else startQueue(queueEntries, e, label)
    }
    return h('div', { class: 'tracks-trow' + (isCurrent(e) ? ' is-playing' : ''), role: 'row', 'data-track': e.key, 'data-name': name },
      rowHit('Play ' + name, go),
      h('div', { role: 'cell', class: 'c-hide-sm t-right meta' }, String(idx + 1)),
      h('div', { role: 'cell' },
        h('button', { type: 'button', class: 't-play-btn', disabled: !canQueue(e), title: cannotQueue(e), 'aria-label': 'Play ' + name, onclick: ev => { ev.stopPropagation(); go() } },
          h('span', { class: 't-title' }, name))),
      h('div', { role: 'cell', class: 't-cell c-hide-sm' }, by ? h('a', { href: '#artist/' + encodeURIComponent(by) }, by) : ''),
      h('div', { role: 'cell', class: 't-cell c-hide-sm' }, h('a', { href: '#album/' + encodeURIComponent(p.t.key) }, p.t.album)),
      h('div', { role: 'cell', class: 't-cell c-hide-sm' }, q.label),
      h('div', { role: 'cell', class: 't-cell t-right c-hide-sm' }, secs ? clock(secs) : ''),
      h('div', { role: 'cell' }, heartBtn(e, p.t)),
      h('div', { role: 'cell' }, moreMenu('More', queueOptions([e], p.t.title))))
  })
  const head = h('div', { class: 'tracks-thead', role: 'row' },
    h('div', { role: 'columnheader', 'aria-sort': trackSort.key ? 'none' : 'ascending' },
      h('button', { type: 'button', class: 'th-btn right', 'aria-label': 'Library order', onclick: () => setTrackSort('') }, '#')),
    headBtn('title', 'Title', false),
    headBtn('artist', 'Artist', false),
    headBtn('album', 'Album', false),
    headBtn('quality', 'Quality', false),
    headBtn('time', 'Time', true),
    h('div', { role: 'columnheader' }, h('span', { class: 'vh' }, 'Like')),
    h('div', { role: 'columnheader' }, h('span', { class: 'vh' }, 'More')))
  parts.push(h('div', { class: 'tracks-tbl', role: 'table', 'aria-label': label }, head, ...tblRows))
  if (ordered.length > tracksShown) {
    parts.push(h('div', { class: 'more' }, h('button', { class: 'btn', onclick: () => { tracksShown += TRACKS_PAGE; renderMusic(true) } }, 'Show more')))
  }
  return parts
}
// What Shuffle all plays: every playable track the page lists, after Saved here and the track filter.
let shufflePool = []
$('shuffleAll').prepend(heroIcon('shuffle'))
$('shuffleAll').onclick = () => startShuffled(shufflePool, 'Library')
function renderLikedActs (list) {
  const label = 'Liked Songs'
  const playableList = list.filter(canQueue)
  const cur = queue.length ? queue[queueIndex] : null
  const waiting = Boolean(cur && audioEl && audioEl.paused && npState !== 'playing' && canResumeMusic())
  const firstBtn = waiting
    ? h('button', { class: 'btn primary', type: 'button', onclick: () => musicToggle('selection') }, heroIcon('play'), 'Resume')
    : h('button', { class: 'btn primary', type: 'button', disabled: !playableList.length, title: playableList.length ? null : 'No playable tracks yet.', onclick: () => startQueue(playableList, playableList[0], label) }, heroIcon('play'), 'Play')
  $('listenActs').replaceChildren(
    firstBtn,
    h('button', { class: 'btn', type: 'button', disabled: !playableList.length, title: playableList.length ? null : 'No playable tracks yet.', onclick: () => startShuffled(playableList, label) }, heroIcon('shuffle'), 'Shuffle'))
}
function savedMusicView () {
  return tab === 'listen' ? listenSaved : savedListenDetail
}
// Keep full albums for facts and deletion. Every playback action uses the
// held rows, promoting a held alternate before ranking likes or queuing.
function heldAlbum (t) {
  const items = []
  for (const i of t.items) {
    if (heldPlayableSong(i.e)) items.push(i)
    else {
      const e = i.alts?.find(heldPlayableSong)
      if (e) items.push({ ...i, e, alts: i.alts.map(a => a === e ? i.e : a) })
    }
  }
  return { ...t, items }
}
// Catalog ranking may switch publishers between refreshes. A replacement
// key is valid only for the same public file, never a title or episode alone.
function publicFileId (e) {
  if (!e.id || e.private || e.locked || e.epoch || !(e.size > 0) || !/^[a-f0-9]{64}$/.test(e.sha256)) return null
  return e.id + '/' + e.sha256 + '/' + e.size
}
let catalogFrom = null
const catalogByKey = new Map()
let catalogByFile = null
function catalogFiles () {
  if (catalogFrom !== S.entries) {
    catalogByKey.clear()
    for (const e of S.entries) catalogByKey.set(e.key, e)
    catalogByFile = null
    catalogFrom = S.entries
  }
  return catalogByKey
}
function currentFile (entry) {
  const exact = catalogFiles().get(entry.key)
  if (exact) return exact.id === entry.id && exact.sha256 === entry.sha256 && exact.size === entry.size && Boolean(exact.private) === Boolean(entry.private) ? exact : null
  return publicFile(publicFileId(entry))
}
function publicFile (id) {
  if (!id) return null
  if (!catalogByFile) {
    catalogByFile = new Map()
    for (const e of S.entries) {
      const file = publicFileId(e)
      if (file && playable(e)) catalogByFile.set(file, e)
    }
  }
  return catalogByFile.get(id)
}
// Catalog membership survives eviction. Availability only selects which
// copy can play, never whether two keys identify the same song.
let songRowsFrom = null
const songRows = new Map()
function songRowFor (key) {
  if (songRowsFrom !== S.entries) {
    songRows.clear()
    for (const t of libraryTiles()) {
      if (t.kind !== 'album') continue
      for (const row of t.items) {
        songRows.set(row.e.key, row)
        for (const copy of row.alts) songRows.set(copy.key, row)
      }
    }
    songRowsFrom = S.entries
  }
  return songRows.get(key)
}
function songCopy (song, eligible) {
  const key = currentFile(song)?.key
  if (!key) return
  const row = songRowFor(key)
  if (!row) return
  if (row.e.key !== key) {
    const original = row.alts.find(e => e.key === key)
    if (original && eligible(original)) return original
  }
  return eligible(row.e) ? row.e : row.alts.find(eligible)
}
const heldSong = song => songCopy(song, heldPlayableSong)
function heldPlayableSong (e) { return canQueue(e) && heldBytes(e) > 0 }
function canResumeMusic () {
  const current = queue[queueIndex]
  if (!savedMusicView()) return true
  if (!current || npState === 'error') return false
  if (npState === 'done') return queue.every(song => song.savedOnly)
  return Boolean(heldSong(current))
}
function renderMusic (force) {
  const every = libraryTiles().filter(t => t.kind === 'album')
  const all = listenSaved ? every.filter(heldHere) : every
  const view = listenView()
  const artists = view === 'artists' ? artistList(all) : []
  const songs = listenSaved ? all.map(heldAlbum) : all
  const tracks = albumTracksList(songs)
  const likedPairs = likedTrackPairs(songs)
  const has = findIn(trackWords)
  const filterTrackList = list => trackWords ? list.filter(p => has.track(trackName(p.i.e), p.t.title + ' ' + ((p.i.e.music && p.i.e.music.artist) || ''))) : list
  const filteredTracks = view === 'tracks' ? filterTrackList(tracks) : tracks
  const filteredLiked = view === 'liked' ? filterTrackList(likedPairs) : likedPairs
  shufflePool = filteredTracks.map(p => p.i.e).filter(canQueue)
  // The copy count is in it too: removing one copy of a track leaves the rows alone but changes what the page says.
  const signature = [view, listenSaved, trackWords, tracksShown, shufflePool.length, trackSort.key, trackSort.up, likedMap.size, npState, S.offline, S.loaded, needsToken,
    ...(listenSaved ? tracks.map(p => p.i.e.key) : []),
    ...all.map(t => t.key + tileState(t)[0] + t.items.length + '/' + (t.keys || []).length)].join('|')
  if (!force && signature === musicSignature) return
  musicSignature = signature
  const liked = view === 'liked'
  $('listenCtl').hidden = $('listenRow').hidden = !every.length && !liked
  $('shuffleAll').hidden = liked
  $('shuffleAll').disabled = !shufflePool.length
  $('listenActs').hidden = !liked
  if (liked) renderLikedActs(sortedTrackPairs(filteredLiked).map(p => p.i.e))
  $('musicCount').hidden = !every.length || !(listenSaved || (trackWords && (liked || view === 'tracks')))
  $('musicCount').textContent = plural(liked ? filteredLiked.length : shufflePool.length, 'track', 'tracks')
  $('listenSeg').replaceChildren(...LISTEN_VIEWS.map(([name, label, arg]) => h('button', {
    class: 'seg-btn',
    'aria-pressed': String(view === name),
    onclick: () => { tracksShown = TRACKS_PAGE; location.replace('#listen' + (arg ? '/' + arg : '')) }
  }, label)))
  $('listenLiked').setAttribute('aria-pressed', String(view === 'liked'))
  $('listenSaved').setAttribute('aria-pressed', String(listenSaved))
  $('trackFilterWrap').hidden = (view !== 'tracks' && view !== 'liked') || !every.length
  if (!every.length) { $('albums').replaceChildren(emptyNote('No albums yet. Use Search to save one, or add a folder.')); return }
  if (!all.length) { $('albums').replaceChildren(h('div', { class: 'empty' }, 'No album here is saved on this relay.')); return }
  if (view === 'artists') $('albums').replaceChildren(h('div', { class: 'album-grid' }, artists.map(artistCard)))
  else if (view === 'liked') {
    if (!likedPairs.length) $('albums').replaceChildren(h('div', { class: 'empty' }, 'No liked songs yet. Tap the heart on any track to keep it here.'))
    else if (!filteredLiked.length) $('albums').replaceChildren(h('div', { class: 'empty' }, 'No liked song matches those words.'))
    else $('albums').replaceChildren(...renderTracksTable(filteredLiked, 'Liked Songs'))
  } else if (view === 'tracks') {
    $('albums').replaceChildren(...(filteredTracks.length
      ? renderTracksTable(filteredTracks, 'Tracks')
      : [h('div', { class: 'empty' }, 'No track here matches those words.')]))
  } else $('albums').replaceChildren(h('div', { class: 'album-grid' }, all.map(albumCard)))
  paintRows()
}
$('listenLiked').onclick = () => {
  tracksShown = TRACKS_PAGE
  location.replace(listenView() === 'liked' ? '#listen' : '#listen/liked')
}
$('listenSaved').onclick = () => { listenSaved = !listenSaved; renderMusic(true) }
$('trackFilter').addEventListener('input', () => {
  trackWords = $('trackFilter').value.trim()
  tracksShown = TRACKS_PAGE
  renderMusic(true)
})

// ---- Add to library: the add box and what is being added now.
function renderAdd () {
  renderJobs()
  // The scan is offered only on a relay whose host set an import folder.
  const watching = Boolean(plugin('watch-dir').watching)
  $('folderChip').hidden = !watching
  if (!watching && !$('folderForm').hidden) {
    $('folderForm').hidden = true
    $('folderChip').setAttribute('aria-expanded', 'false')
  }
}

// ---- Search: one field, in the top bar, for everything. Typing narrows the library at once and asks nobody. Enter
// (or Search) also asks outside the library: the sources that are on, and other relays. The words are part of the
// address (#search/blue train), so Back returns to them and a reload keeps them.
const FIND_SHOWN = 12
// library-rank:begin  src/search-rank.js, so the library ranks as global search does
const { rankedFirst, catalogRanked } = (${rankKit})()
// library-rank:end
const LINK_WORDS = /^(https?|peartube|magnet):[^ ]+$/i
const findWords = () => $('srcInput').value.trim()
function showFindWords (words) {
  const box = $('srcInput')
  if (tab !== 'search') { box.value = ''; return }
  // A bare #search returns to the last search outside, so its results never stand under an empty field.
  if (!words && srcRun) {
    words = srcRun.query
    history.replaceState(history.state, '', '#search/' + encodeURIComponent(words))
  }
  if (box.value.trim() !== words.trim()) box.value = words
}
$('srcInput').addEventListener('input', () => {
  const words = findWords()
  const to = '#search' + (words ? '/' + encodeURIComponent(words) : '')
  if (readPlace().name !== 'search') { location.hash = to; return }
  history.replaceState(history.state, '', to)
  if (tab === 'search') renderFind()
})
// Every word must be in the text, in any order; case, width, punctuation and the accents of Latin and Greek
// letters do not count. A mark that is a letter (Cyrillic й and ё) still counts. fold() keeps each mark with its
// letter, so a word with an accent inside it stays one word.
function findIn (words) {
  const need = fold(words).split(' ').filter(Boolean)
  const has = text => { const t = fold(text); return need.length > 0 && need.every(w => t.includes(w)) }
  // A track is found by its own name, alone or beside its artist or album: one of the words must be in the name.
  has.track = (name, of) => { const n = fold(name); return need.some(w => n.includes(w)) && has(name + ' ' + of) }
  return has
}
function findGroup (title, { shown, total }, body) {
  const more = total > shown.length
  return h('section', { class: 'find-group' },
    h('div', { class: 'row-head' }, h('h3', null, title), h('span', { class: 'count' }, more ? shown.length + ' of ' + total : String(total))),
    body,
    more ? h('div', { class: 'hint' }, 'Type more words to narrow these.') : null)
}
function findTrack ({ t, e }) {
  return h('button', { class: 'find-track', 'data-find-track': e.key, onclick: () => openDetail(t.key) },
    h('span', { class: 'ft-name' }, trackName(e)),
    h('span', { class: 'ft-of' }, t.title))
}
let findSignature = ''
function renderFind (force) {
  renderSourcesStatus()
  const words = findWords()
  const box = $('findLib')
  if (!words) {
    if (!force && findSignature === 'idle') return
    findSignature = 'idle'
    box.replaceChildren(h('p', { class: 'find-idle' }, 'Type a title, artist, or link to search library and sources.'))
    return
  }
  const tiles = libraryTiles()
  const has = findIn(words)
  // Best match first, so the cap cuts noise and never the title asked for: the series Weeds before "In the Weeds".
  const top = (list, titleOf) => rankedFirst(list, words, titleOf, FIND_SHOWN)
  const albums = top(tiles.filter(t => t.kind === 'album' && has(t.title)), t => t.title)
  const tracks = top(tiles.filter(t => t.kind === 'album').flatMap(t => t.items.filter(i => has.track(trackName(i.e), t.title)).map(i => ({ t, e: i.e }))), r => trackName(r.e))
  const films = top(tiles.filter(t => (t.kind === 'movie' || t.kind === 'show') && has(t.title)), t => t.title)
  const clips = top(tiles.filter(t => t.kind === 'video' && has(t.title)), t => t.title)
  const link = LINK_WORDS.test(words)
  const shown = [...albums.shown, ...films.shown, ...clips.shown]
  const signature = [words, S.offline, S.loaded, needsToken, albums.total, tracks.total, films.total, clips.total,
    ...shown.map(t => t.key + tileState(t)[0] + t.items.length + '/' + (t.keys || []).length), ...tracks.shown.map(r => r.e.key)].join('|')
  if (!force && signature === findSignature) return
  findSignature = signature
  const parts = [h('h2', null, 'In your library')]
  if (link) {
    parts.push(h('div', { class: 'find-link' }, h('span', null, 'This is a link.'), h('button', { class: 'btn primary', onclick: () => goPlace('#add', () => {
      $('addInput').value = words
      $('addInput').focus()
    }) }, 'Add to library')))
  }
  if (albums.total) parts.push(findGroup('Albums', albums, h('div', { class: 'album-grid' }, albums.shown.map(albumCard))))
  if (tracks.total) parts.push(findGroup('Tracks', tracks, h('div', { class: 'find-tracks' }, tracks.shown.map(findTrack))))
  if (films.total) parts.push(findGroup('Movies and series', films, h('div', { class: 'grid' }, films.shown.map(videoTile))))
  if (clips.total) parts.push(findGroup('Clips', clips, h('div', { class: 'grid wide-grid' }, clips.shown.map(t => wideTile(t, tileLine(t), 0, () => openDetail(t.key))))))
  if (!link && !albums.total && !tracks.total && !films.total && !clips.total) {
    parts.push(h('div', { class: 'empty' }, S.offline ? 'Cannot reach the relay.' : !S.loaded && !needsToken ? 'Loading the library…' : 'Nothing in your library matches “' + words + '”.'))
  }
  box.replaceChildren(...parts)
  paintRows()
}

// ---- Other relays (POST /v1/search/global): asked beside the sources, with the same words, while its chip is on.
// Answers that arrive later come with an update event, which asks the same query again for 60 s. A result plays
// from the relay that holds it; nothing is saved here. The relay takes new words from one address every 3 s and
// refuses them before that, so new words wait their turn here: the reader sees "Asking relays…", never the refusal.
const RELAYS = 'relays'
const relaysCan = () => !S.status.privateRouting
const relaysOn = () => relaysCan() && !sourcesOff().includes(RELAYS)
const RELAYS_PACE = 3100
let globalAsk = null // { body, at, sent }
let globalNew = { key: '', at: 0 }
let globalTimer = 0
function globalBody (val) {
  const tt = val.toLowerCase().match(/^(imdb:)?(tt[0-9]+)$/)
  return tt ? { id: 'imdb:' + tt[2] } : { query: val }
}
async function askGlobal () {
  const ask = globalAsk
  if (!ask || !ask.sent || Date.now() - ask.at > 60000) return
  const r = await api('/v1/search/global', { body: ask.body })
  if (ask === globalAsk) renderGlobal(r.results || [])
}
function sendGlobal (ask, again) {
  if (ask !== globalAsk) return
  ask.sent = true
  const key = JSON.stringify(ask.body)
  if (key !== globalNew.key) globalNew = { key, at: Date.now() }
  askGlobal().catch(err => {
    if (ask !== globalAsk) return
    // Another tab, or this page before a reload, asked other words just before: these go once the relay takes them.
    if (err.status === 429 && !again) {
      ask.sent = false
      globalTimer = setTimeout(sendGlobal, RELAYS_PACE, ask, true)
      return
    }
    say('globalMsg', err.message, true)
  })
}
function playRelayEntry (entry) {
  if (!isSeriesEpisodeEntry(entry)) return play(entry, 0)
  if (!playable(entry) || !publicFileId(entry)) return toast('This episode is not available to play.')
  const chosen = currentFile(entry) || entry
  if (!playable(chosen) || !publicFileId(chosen)) return toast('This episode is not available to play.')
  // Sources authorizes this version once, not network playback on later visits
  // to the occurrence. Keep manual additions and the original traversal rules.
  const current = videoQueue[videoQueueIdx]
  if (matchesVideoScope(current, savedWatchView()) && current.entry.id === chosen.id && current.entry.season === chosen.season && current.entry.episode === chosen.episode) {
    openPlayer(chosen, 0, Boolean(current.savedOnly))
    return
  }
  const show = findShowTileForEntry(chosen)
  if (show) {
    const listed = show.items.find(i => i.e.key === chosen.key)
    if (listed) return startShowQueue(watchCandidates(show, listed), listed, false, 0, true)
    // Opening a relay link can finish before its watch key reaches the
    // catalog. Add only this choice to a private copy of the queue candidates.
    const ep = /:s([0-9]+)e([0-9]+)$/i.exec(chosen.id)
    const item = { e: chosen, season: ep ? Number(ep[1]) : chosen.season, episode: ep ? Number(ep[2]) : chosen.episode }
    const candidates = watchCandidates(show)
    return startShowQueue({ ...show, items: [...candidates.items, item] }, item, false, 0, true)
  }
  clearVideoQueue()
  openPlayer(chosen, 0)
}
function renderGlobal (rows) {
  say('globalMsg', rows.length ? '' : 'No relay has it yet. Answers can take a few seconds.')
  $('globalResults').replaceChildren(...rows.map(row => h('div', { class: 'item' },
    h('div', { class: 'info' },
      h('div', { class: 'name' }, row.title || row.id),
      h('div', { class: 'meta' }, [size(row.size), plural(row.relays, 'relay', 'relays')].filter(Boolean).join(' · '))),
    h('div', { class: 'acts' },
      h('button', { class: 'btn primary', onclick: e => act(e.currentTarget, async () => {
        const r = await api('/v1/open', { body: { uri: row.magnetUrl } })
        refresh()
        playRelayEntry(r.entry)
      }, 'globalMsg') }, 'Play'),
      copyBtn('Copy link', row.magnetUrl)))))
}
function searchRelays (words) {
  clearTimeout(globalTimer)
  const on = relaysOn() && Boolean(words)
  globalAsk = null
  $('globalWrap').hidden = !on
  $('globalResults').replaceChildren()
  if (typeof searchExternalCatalog === 'function') searchExternalCatalog(words)
  if (!on) return
  // The relays match whole words of two characters or more.
  if (!fold(words).split(' ').some(w => w.length >= 2)) { say('globalMsg', 'Type at least 2 letters.'); return }
  const ask = globalAsk = { body: globalBody(words), at: Date.now(), sent: false }
  say('globalMsg', 'Asking relays…')
  const wait = JSON.stringify(ask.body) === globalNew.key ? 0 : Math.max(0, globalNew.at + RELAYS_PACE - Date.now())
  globalTimer = setTimeout(sendGlobal, wait, ask)
}
function relaysChip () {
  if (!relaysCan()) return h('button', { class: 'chip', 'data-src': RELAYS, 'aria-disabled': 'true' }, 'Other relays · ', h('span', { class: 'st' }, 'Off with private routing'))
  const on = relaysOn()
  return h('button', { class: 'chip', 'data-src': RELAYS, 'aria-pressed': String(on), 'aria-label': 'Search other relays', onclick: () => {
    setSourceOff(RELAYS, on)
    renderSourcesStatus()
    searchRelays(srcRun ? srcRun.query : '')
  } }, on ? '✓ ' : '', 'Other relays')
}

// ==== Sources: one search over Soulseek and YouTube, browse a peer's folders, save, port and job legibility ====
// POST /v1/search/sources (streamed: each source's part as it finishes), /v1/providers/soulseek/{browse,mirror} and
// /v1/providers/youtube/mirror. Peer paths use backslashes; they are shown with slashes. A Soulseek row is the
// matching files of one peer folder; Browse lists that peer's whole share by folder. A YouTube row is one video.
const slskPath = s => String(s || '').split('\\\\').join('/')
const slskDir = f => slskPath(f).split('/').slice(0, -1).join('/')
const slskLeaf = (path, n) => path.split('/').filter(s => s && !s.startsWith('@@')).slice(-(n || 1)).join(' / ')
const slskKey = (username, dir) => username + '\\n' + dir.toLowerCase()
const slskStarted = new Map()
const ytStarted = new Map()
const scStarted = new Map()
const rmbStarted = new Map()
let slskView = null
function slskRate (bitDepth, sampleRate, bitrate) {
  if (bitDepth && sampleRate) return bitDepth + '-bit/' + (sampleRate / 1000) + ' kHz'
  if (sampleRate) return (sampleRate / 1000) + ' kHz'
  return bitrate ? bitrate + ' kbps' : 'bitrate unknown'
}
const slskMinutes = s => s >= 3600 ? Math.floor(s / 3600) + ' h ' + Math.round(s % 3600 / 60) + ' min' : Math.max(1, Math.round(s / 60)) + ' min'
function slskFolders (files) {
  const groups = new Map()
  for (const f of files) {
    const dir = slskDir(f.filename)
    const key = slskKey(f.username, dir)
    let g = groups.get(key)
    if (!g) groups.set(key, g = { key, username: f.username, dir, title: slskLeaf(dir) || 'Shared files', slots: Boolean(f.slots), queue: Number(f.queue) || 0, files: [], bytes: 0, secs: 0, score: 0, rates: [] })
    g.files.push(f)
    g.bytes += Number(f.size) || 0
    g.secs += Number(f.length) || 0
    g.score = Math.max(g.score, (f.bit_depth || 0) * 1e7 + (f.sample_rate || 0) * 10 + (f.bitrate || 0) / 1000)
    const r = slskRate(f.bit_depth, f.sample_rate, f.bitrate)
    if (!g.rates.includes(r)) g.rates.push(r)
  }
  return [...groups.values()]
}
const slskQuality = g => g.rates.length > 1 ? g.rates[0] + ' (mixed)' : g.rates[0]
// The most common file type of a folder, as a word: "FLAC", "MP3".
function slskFormat (g) {
  const n = new Map()
  for (const f of g.files) {
    const ext = (String(f.filename || '').match(/[.]([a-z0-9]{2,5})$/i) || [])[1]
    if (ext) n.set(ext.toUpperCase(), (n.get(ext.toUpperCase()) || 0) + 1)
  }
  return [...n].sort((a, b) => b[1] - a[1]).map(x => x[0])[0] || ''
}
const LOSSLESS_FORMATS = new Set(['FLAC', 'WAV', 'ALAC', 'AIFF'])

// The button that starts a mirror then follows it ("Queued at 12", "34%", "Saved") across redraws, so the row that
// was pressed answers at once; a failed or cancelled mirror gives the button back.
function slskMirrorBtn (g, pick, label, msgId, name) {
  const b = h('button', { class: 'btn primary', 'data-src-key': 's:' + g.key, 'data-label': label, 'aria-label': name || null, onclick: async () => {
    const files = pick()
    if (!files.length || slskStarted.has(g.key)) return
    // The first mirror of a session signs in first, which can take seconds; the press is answered at once.
    b.textContent = 'Starting'
    const r = await act(b, () => api('/v1/providers/soulseek/mirror', { body: { username: g.username, title: g.title, files: files.map(f => ({ filename: f.filename, size: f.size })) } }), msgId)
    if (!r || !r.job) { b.textContent = b.dataset.label; return }
    slskStarted.set(g.key, { id: r.job.jobId, at: Date.now() })
    if (!S.jobs.some(j => j.jobId === r.job.jobId)) S.jobs.unshift(r.job)
    renderMirrors()
    pollMirrors()
  } }, label)
  srcSyncButton(b)
  if (b.disabled && !b.title) b.title = 'Nothing selected in this folder.'
  return b
}

// ---- Chips: which sources a search asks. The user's "off" choices are kept, so a source that becomes usable later
// (Soulseek after setup) arrives on, and an explicit no sticks across reloads.
const SRC_OFF_KEY = 'peartube.sourcesOff'
function sourcesOff () {
  try { const v = JSON.parse(localStorage.getItem(SRC_OFF_KEY) || '[]'); return Array.isArray(v) ? v : [] } catch { return [] }
}
function setSourceOff (name, off) {
  const set = new Set(sourcesOff())
  if (off) set.add(name)
  else set.delete(name)
  try { localStorage.setItem(SRC_OFF_KEY, JSON.stringify([...set])) } catch {}
}
const SRC_UNAVAILABLE = {
  soulseek: 'Soulseek needs a relay with its add-on.',
  youtube: 'YouTube search needs the relay, not this device.',
  soundcloud: 'SoundCloud search needs the relay, not this device.',
  rumble: 'Rumble search needs the relay, not this device.'
}
// on | off | setup | unavailable, from /v1/plugins and the remembered off-set; null when the relay has no such source.
function sourceState (name) {
  const p = plugin(name)
  if (!p.name) {
    if (name === 'soulseek' && S.settings && setting('slskUser')) {
      return { state: sval('slskUser') ? (sourcesOff().includes('soulseek') ? 'off' : 'on') : 'setup', note: '' }
    }
    return null
  }
  if (p.status === 'unavailable') return { state: 'unavailable', note: p.message || SRC_UNAVAILABLE[name] }
  if (p.configured === false) return { state: 'setup', note: '' }
  const degraded = p.status === 'degraded'
  const blocked = p.canSave === false
  const note = blocked ? (p.message || 'YouTube is refusing saves from this network. Search still works.')
    : degraded ? (p.message || 'YouTube found nothing lately; its search may be out of date.') : ''
  return { state: sourcesOff().includes(name) ? 'off' : 'on', degraded, blocked, note }
}
const sourcesHere = () => SOURCES.map(s => s[0]).filter(n => sourceState(n))
const sourcesOn = () => sourcesHere().filter(n => sourceState(n).state === 'on')
function openSourceSetup () {
  goPlace('#settings', () => {
    const until = Date.now() + 3000
    const find = () => {
      const card = document.querySelector('.card[data-group="Soulseek"]') || document.querySelector('.card[data-group="Sources"]')
      if (card) { card.scrollIntoView({ block: 'start' }); const f = card.querySelector('input'); if (f) f.focus({ preventScroll: true }) } else if (Date.now() < until) setTimeout(find, 100)
    }
    find()
  })
}
function sourceChip (name) {
  const st = sourceState(name)
  const label = sourceLabel(name)
  if (st.state === 'setup') return h('button', { class: 'chip setup', 'data-src': name, 'aria-label': 'Set up ' + label + ' in Settings', onclick: openSourceSetup }, label + ' · ', h('span', { class: 'st' }, 'Set up'))
  if (st.state === 'unavailable') return h('button', { class: 'chip', 'data-src': name, 'aria-disabled': 'true', 'aria-describedby': 'srcNote' }, label + ' · ', h('span', { class: 'st' }, 'Not on this device'))
  const on = st.state === 'on'
  const warn = st.blocked ? 'Saves blocked' : st.degraded ? 'May miss results' : ''
  return h('button', { class: 'chip', 'data-src': name, 'aria-pressed': String(on), 'aria-label': 'Search ' + label + (warn ? ', ' + warn.toLowerCase() : ''), onclick: () => toggleSource(name) },
    on ? '✓ ' : '', warn ? [h('span', { class: 'warn-ic', 'aria-hidden': 'true' }, '⚠'), ' '] : null, label, warn ? [' · ', h('span', { class: 'st' }, warn)] : null)
}
// Turning a source on while results are shown searches it alone for the same words; turning it off drops its group
// at once, and its answer is ignored if it lands later.
function toggleSource (name) {
  const off = sourceState(name).state === 'on'
  setSourceOff(name, off)
  renderSourcesStatus()
  if (!srcRun) {
    if (!off && !findWords() && shownEl($('srcInput'))) $('srcInput').focus()
    return
  }
  if (off) { srcRun.groups.delete(name); renderSrcGroups() } else searchSources(srcRun.query, [name])
}
function renderSourceChips () {
  const here = sourcesHere()
  const box = $('srcChips')
  const focused = box.contains(document.activeElement) ? document.activeElement.dataset.src : ''
  box.replaceChildren(...here.map(sourceChip), relaysChip())
  // Redrawn every second while a mirror runs: focus comes back without scrolling, or the page jumps to the chips.
  if (focused) { const again = box.querySelector('[data-src="' + focused + '"]'); if (again) again.focus({ preventScroll: true }) }
  const on = sourcesOn()
  const usable = here.filter(n => ['on', 'off'].includes(sourceState(n).state))
  const slskNeedsSetup = sourceState('soulseek')?.state === 'setup'
  $('srcHint').textContent = on.length > 1
    ? (on.length === 2 && on[0] === 'soulseek' && on[1] === 'youtube' ? 'Finds lossless albums on Soulseek and videos on YouTube.' : 'Searches ' + on.map(sourceLabel).join(', ') + (slskNeedsSetup ? '. Set up Soulseek for lossless albums.' : '.'))
    : on[0] === 'soulseek' ? 'Finds lossless albums on Soulseek peers and mirrors them here.'
      : on[0] === 'youtube' ? (slskNeedsSetup ? 'Watch or save YouTube videos. Set up Soulseek for lossless albums.' : 'Finds YouTube videos to watch or save here.')
        : on[0] === 'soundcloud' ? 'Finds tracks on SoundCloud to play or save here.'
          : on[0] === 'rumble' ? 'Finds videos on Rumble to watch or save here.'
            : relaysOn() ? 'Finds titles that other relays hold.'
              : usable.length ? 'Pick a source to search.'
                : here.some(n => sourceState(n).state === 'setup') ? 'Set up Soulseek in Settings to search lossless albums.' : 'No search source works on this device.'
  const notes = here.map(n => sourceState(n).note).filter(Boolean)
  $('srcNote').hidden = !notes.length
  $('srcNote').replaceChildren(...notes.map(t => h('div', null, t)))
}

// ---- One search, answered per source as each finishes. Groups keep a fixed order (the better-copy source first)
// and fill their slot when their answer lands, so nothing moves under the finger when the slow one arrives. The
// status line says the start, each arrival and failures; the ticking seconds stay out of it.
let srcRun = null // { query, groups: Map(name -> group), ctrls, said }
let srcAsks = 0
let srcTimer = 0
let slskSortBy = 'ready'
async function readEvents (res, on) {
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buf = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) return
    buf += value
    let at
    while ((at = buf.indexOf('\\n\\n')) !== -1) {
      const block = buf.slice(0, at)
      buf = buf.slice(at + 2)
      let event = 'message'
      let data = ''
      for (const line of block.split('\\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim()
        else if (line.startsWith('data:')) data += line.slice(5).trim()
      }
      if (data) on(event, JSON.parse(data))
    }
  }
}
function srcSay (run, line, bad) {
  run.said = line
  say('srcMsg', line, bad)
}
async function searchSources (query, names) {
  if (!names || !srcRun || srcRun.query !== query) {
    if (srcRun) for (const c of srcRun.ctrls) c.abort()
    srcRun = { query, groups: new Map(), ctrls: new Set(), said: '' }
    ytThumbsPrune()
  }
  const run = srcRun
  const list = names || sourcesOn()
  if (!list.length) { say('srcMsg', relaysOn() ? '' : 'Pick a source to search.', !relaysOn()); renderSrcGroups(); return }
  const ask = ++srcAsks
  for (const n of list) run.groups.set(n, { state: 'pending', started: Date.now(), ask, results: [], truncated: false, error: null })
  renderSrcGroups(list, [run, 'Searching ' + list.map(sourceLabel).join(' and ') + ' for “' + query + '”.'])
  srcTick()
  const ctrl = new AbortController()
  run.ctrls.add(ctrl)
  const land = part => {
    const g = srcRun === run && run.groups.get(part.source)
    if (!g || g.ask !== ask) return
    g.ms = Date.now() - g.started
    g.results = part.results || []
    g.truncated = Boolean(part.truncated)
    g.error = part.error || null
    g.state = g.error ? 'error' : 'done'
    srcRedraw([part.source], [run, srcArrival(part.source, g)])
  }
  try {
    const sent = token
    const res = await fetch('/v1/search/sources', { method: 'POST', headers: authHeaders(true), body: JSON.stringify({ query, sources: list, stream: true }), signal: ctrl.signal })
    if (res.status === 401) throw signInFirst(sent)
    if (!res.ok) {
      let data = null
      try { data = await res.json() } catch {}
      throw new Error((data && data.error) || 'The relay answered ' + res.status)
    }
    if ((res.headers.get('content-type') || '').includes('application/json')) {
      const all = await res.json()
      for (const n of all.sources || list) land({ source: n, results: (all.results || []).filter(r => r.source === n), truncated: Boolean(all.truncated && all.truncated[n]), error: (all.errors || []).find(e => e.source === n) })
    } else await readEvents(res, (event, data) => { if (event === 'source') land(data) })
    // A stream cut before a source answered leaves it with an error, not a spinner forever.
    for (const n of list) { const g = run.groups.get(n); if (g && g.ask === ask && g.state === 'pending') land({ source: n, results: [], error: { status: 502, message: 'The relay stopped answering' } }) }
  } catch (err) {
    if (err.name === 'AbortError' || srcRun !== run) return
    for (const n of list) { const g = run.groups.get(n); if (g && g.ask === ask && g.state === 'pending') run.groups.delete(n) }
    srcRedraw(null, [run, err.message, true])
  } finally { run.ctrls.delete(ctrl) }
}
function srcArrival (name, g) {
  const label = sourceLabel(name)
  if (g.error) return label + ' search failed.'
  if (!g.results.length) return label + ' found nothing.'
  if (name === 'youtube' || name === 'rumble') return label + ': ' + plural(g.results.length, 'video', 'videos') + '.'
  if (name === 'soundcloud') return label + ': ' + plural(g.results.length, 'track', 'tracks') + '.'
  return label + ': ' + slskCount(g.results, ', ') + ' from ' + plural(new Set(g.results.map(r => r.username)).size, 'peer', 'peers') + '.'
}
// A folder where one file matched is a track, not an album, so the count names both.
function slskCount (results, sep) {
  const folders = slskFolders(results)
  const one = folders.filter(f => f.files.length === 1).length
  return [folders.length - one ? plural(folders.length - one, 'album', 'albums') : '', one ? plural(one, 'track', 'tracks') : ''].filter(Boolean).join(sep) || plural(0, 'album', 'albums')
}
// One timer for every pending group: it rewrites only the hidden-from-readers seconds in the headers.
function srcTick () {
  if (srcTimer) return
  srcTimer = setInterval(() => {
    const run = srcRun
    let pending = false
    for (const [name, g] of run ? run.groups : []) {
      if (g.state !== 'pending') continue
      pending = true
      const s = document.querySelector('#srcHead-' + name + ' ~ .count [data-secs]')
      if (s) s.textContent = Math.round((Date.now() - g.started) / 1000) + ' s'
    }
    if (!pending) { clearInterval(srcTimer); srcTimer = 0 }
  }, 1000)
}
$('srcForm').onsubmit = ev => {
  ev.preventDefault()
  const query = findWords()
  if (!query) return
  searchSources(query)
  searchRelays(query)
}

// ---- Groups: one section per source in SOURCES order; only the named ones are redrawn, so a row being pressed in
// one group is not rebuilt when the other answers. An answer that lands while a press is in progress waits for it to
// end, status line included. The slower group sits on top, so its rows would push the faster one's down under the
// pointer or the finger: whatever the reader is on (the row under the mouse, else the first result row on screen,
// else the first heading or line on screen) is measured before anything an answer changes (groups, the YouTube
// note, the summary, the status line, the selection bar) and the page is scrolled by however far it moved. A result
// row, not the heading above it: the YouTube note between them grows when peers answer. A pointer resting on the form
// above the groups keeps the form still instead.
function srcRedraw (only, said) {
  if (!pressing) return renderSrcGroups(only, said)
  srcHeld = srcHeld || { names: new Set(), said: null }
  for (const n of only || SOURCES.map(s => s[0])) srcHeld.names.add(n)
  if (said) srcHeld.said = said
}
function srcFlush () {
  if (pressing || !srcHeld) return
  const held = srcHeld
  srcHeld = null
  renderSrcGroups([...held.names], held.said)
}
function srcAnchor (skip) {
  const box = $('srcGroups')
  const rows = [...box.querySelectorAll('.src-head, .src-note, .msg, .meta, .item')].filter(el => !skip.some(s => s.contains(el)))
  const tail = ['globalWrap', 'extCatalogWrap', 'extUnifiedWrap'].flatMap(id => {
    const w = $(id)
    return w && !w.hidden ? [...w.querySelectorAll('.src-head, .item')] : []
  })
  let el = null
  if (srcPointer) {
    const at = document.elementFromPoint(srcPointer[0], srcPointer[1])
    if (at && !box.contains(at) && $('srcForm').contains(at) && (at.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING)) return null
    el = at ? rows.find(r => r.contains(at)) || tail.find(r => r.contains(at)) || null : null
  }
  const seen = r => { const b = r.getBoundingClientRect(); return b.height && b.bottom > 0 && b.top < innerHeight }
  if (!el) el = rows.find(r => r.classList.contains('item') && seen(r)) || rows.find(seen) || tail.find(r => r.classList.contains('item') && seen(r)) || tail.find(seen) || null
  return el && { el, top: el.getBoundingClientRect().top }
}
// said: [run, line, bad] for the status line, written inside the same measured update as the groups.
function renderSrcGroups (only, said) {
  const run = srcRun
  const names = run ? SOURCES.map(s => s[0]).filter(n => run.groups.has(n)) : []
  const box = $('srcGroups')
  const keep = srcAnchor([...box.children].filter(s => !only || only.includes(s.id.replace('srcGroup-', '')) || !names.includes(s.id.replace('srcGroup-', ''))))
  const secs = names.map(n => {
    let sec = $('srcGroup-' + n)
    const fresh = !sec
    if (fresh) sec = h('section', { class: 'src-group', id: 'srcGroup-' + n, 'aria-labelledby': 'srcHead-' + n })
    if (fresh || !only || only.includes(n)) fillSrcGroup(n, sec)
    return sec
  })
  if (box.children.length !== secs.length || secs.some((s, i) => box.children[i] !== s)) box.replaceChildren(...secs)
  if (said && said[0] === srcRun) srcSay(...said)
  renderYtNote()
  renderSrcSummary()
  renderYtPick()
  if (keep && keep.el.isConnected) {
    const by = keep.el.getBoundingClientRect().top - keep.top
    if (Math.abs(by) >= 1) scrollBy({ top: by, behavior: 'instant' })
  }
}
function renderSrcSummary () {
  const run = srcRun
  const nav = $('srcSummary')
  nav.hidden = !run || sourcesHere().length < 2
  if (nav.hidden) return nav.replaceChildren()
  const parts = sourcesHere().map(n => {
    const g = run.groups.get(n)
    const label = sourceLabel(n)
    // A source with no group was not asked: say why, and lead to the fix when there is one.
    if (!g) {
      const st = sourceState(n).state
      if (st === 'setup') return h('span', null, label + ' not set up: ', h('a', { href: '#settings', onclick: ev => { ev.preventDefault(); openSourceSetup() } }, 'set up in Settings'))
      return h('span', null, label + (st === 'unavailable' ? ' not on this device' : st === 'off' ? ' off' : ' not searched'))
    }
    const what = g.state === 'pending' ? '…' : g.state === 'error' ? 'failed' : (n === 'youtube' || n === 'rumble') ? plural(g.results.length, 'video', 'videos') : n === 'soundcloud' ? plural(g.results.length, 'track', 'tracks') : slskCount(g.results, ', ')
    return h('a', { href: '#srcGroup-' + n, onclick: ev => { ev.preventDefault(); focusSrcHead(n) } }, label + ' ' + what)
  })
  nav.replaceChildren(...parts.flatMap((p, i) => i ? [h('span', { class: 'sep', 'aria-hidden': 'true' }, '·'), p] : [p]))
}
function focusSrcHead (name) {
  const head = $('srcHead-' + name)
  if (!head) return
  head.scrollIntoView({ block: 'start', behavior: 'smooth' })
  head.focus({ preventScroll: true })
}
const SRC_GLYPH = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.6l2 2h8.4A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>'
// The relay's own reason, without repeating the source's name in front of it.
const srcReason = (name, err) => String(err.message || '').replace(new RegExp('^' + sourceLabel(name) + ' search failed: ', 'i'), '')
function fillSrcGroup (name, sec) {
  const g = srcRun.groups.get(name)
  const label = sourceLabel(name)
  const secs = Math.max(1, Math.round((g.ms || 0) / 1000)) + ' s'
  let count
  if (g.state === 'pending') {
    count = [h('span', { class: 'slsk-spin', 'aria-hidden': 'true' }), name === 'soulseek' ? 'Searching peers… ' : 'Searching ' + label + '… ', h('span', { 'data-secs': '', 'aria-hidden': 'true' }, Math.round((Date.now() - g.started) / 1000) + ' s')]
  } else if (g.state === 'done' && g.results.length) {
    count = (name === 'youtube' || name === 'rumble') ? plural(g.results.length, 'video', 'videos') + ' · ' + secs
      : name === 'soundcloud' ? plural(g.results.length, 'track', 'tracks') + ' · ' + secs
        : [slskCount(g.results, ' · '), plural(new Set(g.results.map(r => r.username)).size, 'peer', 'peers'), secs].join(' · ')
  }
  const head = h('div', { class: 'src-head' },
    h('h3', { id: 'srcHead-' + name, tabindex: '-1' }, label, (name === 'youtube' || name === 'soundcloud') ? h('span', { class: 'tag' }, 'Lossy') : null),
    count ? h('span', { class: 'count' }, count) : null)
  const again = h('button', { class: 'btn quiet', onclick: () => searchSources(srcRun.query, [name]) }, 'Try again')
  const kids = [head]
  if (name === 'youtube') kids.push(h('div', { class: 'src-note', id: 'ytNote' }))
  if (g.state === 'pending') {
    if (name === 'soulseek') kids.push(h('div', { class: 'meta' }, 'Peers answer within a few seconds.'))
  } else if (g.state === 'error') {
    const setup = name === 'soulseek' && g.error.status === 400 && /not configured|not set up/i.test(g.error.message)
    const text = setup ? label + ' is not set up.' : g.error.status === 504 ? label + ' did not answer in ' + secs + '.' : label + ' search failed: ' + srcReason(name, g.error)
    kids.push(h('div', { class: 'msg err', role: 'alert' }, h('span', null, text), setup ? h('button', { class: 'btn', onclick: openSourceSetup }, 'Open Settings') : again))
  } else if (!g.results.length) {
    if (name === 'youtube') {
      kids.push(h('div', { class: 'msg' }, 'No videos found for “' + srcRun.query + '”.' + (sourceState('youtube').degraded ? ' YouTube search may be out of date.' : '')))
    } else if (name === 'soundcloud') {
      kids.push(h('div', { class: 'msg' }, 'No tracks found for “' + srcRun.query + '”.'))
    } else if (name === 'rumble') {
      kids.push(h('div', { class: 'msg' }, 'No videos found for “' + srcRun.query + '”.'))
    } else {
      kids.push(h('div', { class: 'msg' }, 'No matching albums found in ' + secs + '.'), h('div', { class: 'meta' }, 'Try fewer words, such as the album name.'))
    }
  } else if (name === 'youtube') {
    if (g.truncated) kids.push(h('div', { class: 'meta wrap' }, 'Showing the first ' + g.results.length + ' videos. Add a word to narrow it.'))
    kids.push(h('div', { class: 'list', id: 'ytResults' }, g.results.map(ytRow)))
  } else if (name === 'soundcloud') {
    if (g.truncated) kids.push(h('div', { class: 'meta wrap' }, 'Showing the first ' + g.results.length + ' tracks. Add a word to narrow it.'))
    kids.push(h('div', { class: 'list', id: 'scResults' }, g.results.map(scRow)))
    kids.push(scPickBar())
  } else if (name === 'rumble') {
    if (g.truncated) kids.push(h('div', { class: 'meta wrap' }, 'Showing the first ' + g.results.length + ' videos. Add a word to narrow it.'))
    kids.push(h('div', { class: 'list', id: 'rmbResults' }, g.results.map(rmbRow)))
  } else {
    if (g.truncated) kids.push(h('div', { class: 'meta wrap' }, 'Showing the first results. Add a word to narrow it.'))
    kids.push(...renderSlskResults(g))
  }
  ytThumbsLetGo(sec)
  sec.replaceChildren(...kids)
}

// ---- Soulseek group: one row per peer folder. What the copy is on the first line, whether it will come on the second.
const slskSorts = { quality: (a, b) => b.score - a.score || b.bytes - a.bytes, size: (a, b) => b.bytes - a.bytes }
function renderSlskResults (part) {
  const groups = slskFolders(part.results)
  const sorter = slskSorts[slskSortBy]
  if (sorter) groups.sort(sorter)
  const sort = h('select', { id: 'slskSort', 'aria-label': 'Sort albums', onchange: ev => { slskSortBy = ev.target.value; renderSrcGroups(['soulseek']); $('slskSort').focus() } },
    [['ready', 'Ready to send first'], ['quality', 'Best quality first'], ['size', 'Largest first']].map(([v, t]) => h('option', { value: v, selected: v === slskSortBy }, t)))
  const glyph = () => { const s = h('span', { class: 'src-glyph', 'aria-hidden': 'true' }); s.innerHTML = SRC_GLYPH; return s }
  return [
    h('div', { class: 'slsk-tools', id: 'slskTools' }, sort, h('span', { class: 'hint' }, 'A queue means the peer sends to others first.')),
    h('div', { class: 'list', id: 'slskResults' }, groups.map(g => {
      const lossy = g.files.filter(f => f.lossy === true).length * 2 > g.files.length
      const q = slskQuality(g)
      const what = [[slskFormat(g), q].filter(Boolean).join(String(q).startsWith('bitrate') ? ' · ' : ' '), plural(g.files.length, 'matching track', 'matching tracks'), size(g.bytes), lossy ? 'lossy' : ''].filter(Boolean).join(' · ')
      const ready = g.slots && !g.queue ? 'Ready now · no queue' : (g.slots ? 'Slots open' : 'Slots full') + ' · ' + (g.queue ? 'queue ' + g.queue : 'no queue')
      return h('div', { class: 'item src-row' },
        glyph(),
        h('div', { class: 'info' },
          h('div', { class: 'name' }, g.title),
          h('div', { class: 'meta wrap' }, h('span', { class: 'tag src-tag' }, 'Soulseek'), what),
          h('div', { class: 'meta wrap' }, ready + ' · from ' + g.username)),
        h('div', { class: 'acts' },
          h('button', { class: 'btn', 'aria-label': 'Browse ' + g.username + '’s ' + g.title, onclick: () => openSlskBrowse(g.username, g.dir) }, 'Browse'),
          slskMirrorBtn(g, () => g.files, g.files.length === 1 ? 'Save track' : 'Save album', 'srcMsg', (g.files.length === 1 ? 'Save track ' + slskLeaf(slskPath(g.files[0].filename)) : 'Save album ' + g.title) + ' from ' + g.username)))
    }))]
}
// The FLAC-like format peers offered for this search, if any: the reason to look above before saving a lossy copy.
function peersLossless () {
  const g = srcRun && srcRun.groups.get('soulseek')
  if (!g || g.state !== 'done') return ''
  const n = new Map()
  for (const f of slskFolders(g.results)) { const x = slskFormat(f); if (LOSSLESS_FORMATS.has(x)) n.set(x, (n.get(x) || 0) + 1) }
  return [...n].sort((a, b) => b[1] - a[1]).map(x => x[0])[0] || ''
}
// The YouTube group's advice follows the Soulseek group's state, so a lossy save is a choice made knowing the rest.
function renderYtNote () {
  const box = $('ytNote')
  if (!box) return
  const g = srcRun.groups.get('soulseek')
  const st = sourceState('soulseek')
  const show = h('button', { class: 'btn', onclick: () => focusSrcHead('soulseek') }, 'Show peer copies')
  let text = 'YouTube copies are lossy ' + YT_CODEC + '.'
  let btn = null
  if (st && !g) {
    text = 'Peers not searched. ' + text
    if (st.state === 'setup') btn = h('button', { class: 'btn', onclick: openSourceSetup }, 'Set up Soulseek')
  } else if (g && g.state === 'pending') text = 'Peers are still answering; better copies may appear above.'
  else if (g && g.state === 'error') text = 'Peers could not be searched. ' + text
  // YouTube answers every query with something, so an empty peer group says nothing about these videos matching.
  else if (g && !g.results.length) text = 'No peer copies. Check these videos match; they are lossy.'
  else if (g) {
    const fmt = peersLossless()
    text = fmt ? 'Peers have ' + fmt + ' copies above. These are lossy ' + YT_CODEC + '.' : 'Peers have copies above. Compare before saving.'
    btn = show
  }
  box.replaceChildren(...[h('span', null, text), btn].filter(Boolean))
}

// ---- YouTube rows: the whole row selects the video as a track; Save track saves it alone. The label is the
// promise of what a save gives, so it is fixed, not read from the row. No row links out to YouTube. The tags sit at
// the start of the first meta line, never in the clamped title, so a phone shows them too.
const ytPicked = new Map() // videoId -> { row, query }, in the order picked: that order numbers the tracks
// A video the title calls a full album, or any long one: either saves as one track.
const ytAlbumVideo = r => /\\bfull\\s+album\\b/i.test(r.title)
const ytFull = r => r.length >= 1200 || ytAlbumVideo(r)
function ytRow (r) {
  const n = [...ytPicked.keys()].indexOf(r.videoId) + 1
  const full = ytFull(r)
  const watchUrl = r.url || (r.videoId ? 'https://www.youtube.com/watch?v=' + encodeURIComponent(r.videoId) : '')
  const watch = watchUrl ? h('button', { class: 'btn primary', 'aria-label': 'Watch “' + r.title + '”', onclick: () => openDiscoverWatch(watchUrl, { title: r.title, duration: r.length || 0, creatorName: r.channel || '', source: 'youtube' }) }, 'Watch') : null
  const save = h('button', { class: 'btn', 'data-src-key': 'y:' + r.videoId, 'data-label': full ? 'Save as one track' : 'Save track', 'aria-label': 'Save “' + r.title + '” as a track', onclick: ev => openYtSave([r], ev.currentTarget) }, full ? 'Save as one track' : 'Save track')
  srcSyncButton(save)
  return h('div', { class: 'item src-row yt-item', 'data-vid': r.videoId },
    h('label', { class: 'yt-pick-row' },
      h('input', { type: 'checkbox', checked: n > 0, 'aria-label': 'Select “' + r.title + '”', onchange: ev => ytPick(r, ev.target.checked) }),
      ytThumbBox(r),
      h('span', { class: 'info' },
        h('span', { class: 'name' }, r.title),
        h('span', { class: 'meta wrap' }, n ? [h('span', { class: 'tag' }, 'Track ' + n), ' '] : null, full ? [h('span', { class: 'tag' }, ytAlbumVideo(r) ? 'Full album video' : 'Long video'), ' '] : null,
          h('span', { class: 'tag src-tag' }, 'YouTube'), ' ' + YT_CODEC + ' · lossy'),
        // The duration is on the picture already; this line is only for the channel, when the relay knows it.
        r.channel ? h('span', { class: 'meta wrap' }, r.channel) : null)),
    h('div', { class: 'acts' }, watch, save))
}
function ytPick (r, on) {
  if (on) ytPicked.set(r.videoId, { row: r, query: srcRun ? srcRun.query : '' })
  else ytPicked.delete(r.videoId)
  say('srcMsg', plural(ytPicked.size, 'video', 'videos') + ' selected.')
  renderYtRows(r.videoId)
  renderYtPick()
}
// Redraws the YouTube rows in place (track numbers follow the picks) and keeps focus on the same checkbox.
function renderYtRows (focusVid) {
  const list = $('ytResults')
  const g = srcRun && srcRun.groups.get('youtube')
  if (!list || !g) return
  ytThumbsLetGo(list)
  list.replaceChildren(...g.results.map(ytRow))
  const box = focusVid && list.querySelector('[data-vid="' + focusVid + '"] input')
  if (box) box.focus()
}
function renderYtPick () {
  const n = ytPicked.size
  $('ytPick').hidden = !n
  if (!n) return
  const earlier = [...ytPicked.values()].filter(p => !srcRun || p.query !== srcRun.query).length
  $('ytPickText').textContent = n + ' selected' + (earlier ? ' · ' + earlier + ' from an earlier search' : '')
  $('ytPickSave').textContent = n === 1 ? 'Save track' : 'Save ' + n + ' as album'
}
$('ytPickSave').onclick = ev => openYtSave([...ytPicked.values()].map(p => p.row), ev.currentTarget)
$('ytPickClear').onclick = () => {
  ytPicked.clear()
  say('srcMsg', '0 videos selected.')
  renderYtRows()
  renderYtPick()
  $('srcInput').focus()
}

// ---- SoundCloud and Rumble rows: SoundCloud saves single tracks or selected albums via /v1/providers/soundcloud/mirror;
// Rumble saves videos (or audio-only tracks) via /v1/providers/rumble/mirror. Both track live job progress.
const scPicked = new Map() // trackId -> { row, query }
async function scSaveTrack (r, btn) {
  if (scStarted.has(r.trackId)) return
  btn.textContent = 'Starting'
  const artist = r.artist || r.channel || 'SoundCloud'
  const res = await act(btn, () => api('/v1/providers/soundcloud/mirror', { body: { trackId: r.trackId, url: r.url, title: r.title, artist, album: r.title } }), 'srcMsg')
  if (!res || !res.job) { btn.textContent = btn.dataset.label; return }
  scStarted.set(r.trackId, { id: res.job.jobId, at: Date.now() })
  if (!S.jobs.some(j => j.jobId === res.job.jobId)) S.jobs.unshift(res.job)
  renderMirrors()
  pollMirrors()
  toast('Saving “' + r.title + '” from SoundCloud')
}
function scRow (r) {
  const n = [...scPicked.keys()].indexOf(r.trackId) + 1
  const playBtn = r.url ? h('button', { class: 'btn primary', 'aria-label': 'Play “' + r.title + '”', onclick: () => openDiscoverWatch(r.url, { title: r.title, duration: r.length || 0, creatorName: r.artist || r.channel || '', source: 'soundcloud', audioOnly: true }) }, 'Play') : null
  const saveTrack = h('button', { class: 'btn', 'data-src-key': 'c:' + r.trackId, 'data-label': 'Save track', 'aria-label': 'Save track “' + r.title + '” from SoundCloud', onclick: ev => scSaveTrack(r, ev.currentTarget) }, 'Save track')
  const saveAlbum = h('button', { class: 'btn', 'aria-label': 'Save “' + r.title + '” as album', onclick: ev => openYtSave([r], ev.currentTarget, 'soundcloud') }, 'Save album')
  srcSyncButton(saveTrack)
  return h('div', { class: 'item src-row yt-item', 'data-scid': r.trackId },
    h('label', { class: 'yt-pick-row' },
      h('input', { type: 'checkbox', checked: n > 0, 'aria-label': 'Select “' + r.title + '”', onchange: ev => scPick(r, ev.target.checked) }),
      ytThumbBox(r),
      h('span', { class: 'info' },
        h('span', { class: 'name' }, r.title),
        h('span', { class: 'meta wrap' }, n ? [h('span', { class: 'tag' }, 'Track ' + n), ' '] : null,
          h('span', { class: 'tag src-tag' }, 'SoundCloud'), ' 128 kbps · lossy'),
        r.artist || r.channel ? h('span', { class: 'meta wrap' }, r.artist || r.channel) : null)),
    h('div', { class: 'acts' }, playBtn, saveAlbum, saveTrack))
}
function scPick (r, on) {
  if (on) scPicked.set(r.trackId, { row: r, query: srcRun ? srcRun.query : '' })
  else scPicked.delete(r.trackId)
  say('srcMsg', plural(scPicked.size, 'track', 'tracks') + ' selected.')
  renderScRows(r.trackId)
}
function scPickBar () {
  const n = scPicked.size
  return h('div', { class: 'yt-pick', id: 'scPick', role: 'region', 'aria-label': 'Selected SoundCloud tracks', hidden: !n },
    h('span', { class: 'grow' }, n + ' selected'),
    h('button', { class: 'btn primary', onclick: ev => openYtSave([...scPicked.values()].map(p => p.row), ev.currentTarget, 'soundcloud') }, n === 1 ? 'Save track' : 'Save ' + n + ' as album'),
    h('button', { class: 'btn quiet', onclick: () => { scPicked.clear(); renderScRows() } }, 'Clear'))
}
function renderScRows (focusId) {
  const list = $('scResults')
  const g = srcRun && srcRun.groups.get('soundcloud')
  if (!list || !g) return
  ytThumbsLetGo(list)
  list.replaceChildren(...g.results.map(scRow))
  const oldBar = $('scPick')
  if (oldBar) oldBar.replaceWith(scPickBar())
  const box = focusId && list.querySelector('[data-scid="' + focusId + '"] input')
  if (box) box.focus()
}
async function rmbSave (r, audio, btn) {
  const key = (audio ? 'a:' : 'v:') + r.rumbleId
  if (rmbStarted.has(key)) return
  btn.textContent = 'Starting'
  const body = audio
    ? { title: r.title, url: r.url, rumbleId: r.rumbleId, audio: true, artist: r.channel || 'Rumble', album: r.title }
    : { title: r.title, url: r.url, rumbleId: r.rumbleId, audio: false }
  const res = await act(btn, () => api('/v1/providers/rumble/mirror', { body }), 'srcMsg')
  if (!res || !res.job) { btn.textContent = btn.dataset.label; return }
  rmbStarted.set(key, { id: res.job.jobId, at: Date.now() })
  if (!S.jobs.some(j => j.jobId === res.job.jobId)) S.jobs.unshift(res.job)
  renderMirrors()
  pollMirrors()
  toast('Saving “' + r.title + '” from Rumble')
}
function rmbRow (r) {
  const watch = r.url ? h('button', { class: 'btn primary', 'aria-label': 'Watch “' + r.title + '”', onclick: () => openDiscoverWatch(r.url, { title: r.title, duration: r.length || 0, creatorName: r.channel || '', source: 'rumble' }) }, 'Watch') : null
  const saveVideo = h('button', { class: 'btn', 'data-src-key': 'r:v:' + r.rumbleId, 'data-label': 'Save video', 'aria-label': 'Save video “' + r.title + '” from Rumble', onclick: ev => rmbSave(r, false, ev.currentTarget) }, 'Save video')
  const saveTrack = h('button', { class: 'btn', 'data-src-key': 'r:a:' + r.rumbleId, 'data-label': 'Save track', 'aria-label': 'Save audio of “' + r.title + '” from Rumble', onclick: ev => rmbSave(r, true, ev.currentTarget) }, 'Save track')
  srcSyncButton(saveVideo)
  srcSyncButton(saveTrack)
  return h('div', { class: 'item src-row yt-item', 'data-rmbid': r.rumbleId },
    h('div', { class: 'yt-pick-row' },
      ytThumbBox(r),
      h('span', { class: 'info' },
        h('span', { class: 'name' }, r.title),
        h('span', { class: 'meta wrap' }, h('span', { class: 'tag src-tag' }, 'Rumble'), ' Video'),
        r.channel ? h('span', { class: 'meta wrap' }, r.channel) : null)),
    h('div', { class: 'acts' }, watch, saveTrack, saveVideo))
}

// ---- Thumbnails: fetched from the relay with the token (never from the source's image host), lazily, four at a time,
// kept as object URLs per item. Until one lands, or when there is none (204), the row shows a drawn placeholder.
const thumbKeyOf = r => r.videoId || (r.trackId ? 'sc-' + r.trackId : r.rumbleId ? 'rmb-' + r.rumbleId : '')
const ytThumbs = new Map() // thumbKey -> object URL, or null for none
const ytThumbWait = []
let ytThumbBusy = 0
const ytThumbIO = 'IntersectionObserver' in window ? new IntersectionObserver(entries => {
  for (const x of entries) if (x.isIntersecting) { ytThumbIO.unobserve(x.target); ytThumbAsk(x.target.dataset.thumb, x.target.dataset.vid) }
}, { rootMargin: '300px' }) : null
function ytThumbBox (r, small) {
  const key = thumbKeyOf(r)
  const box = h('div', { class: 'poster thumb yt-thumb' + (small ? ' sm' : ''), 'aria-hidden': 'true', 'data-vid': key, 'data-thumb': r.thumbnail || '' },
    h('span', { class: 'yt-ph' }), small ? null : h('span', { class: 'yt-dur' }, duration(r.length)))
  const url = ytThumbs.get(key)
  if (url) box.prepend(h('img', { class: 'sleeve-img', alt: '', src: url }))
  else if (url === undefined && r.thumbnail && key) { if (ytThumbIO) ytThumbIO.observe(box); else ytThumbAsk(r.thumbnail, key) }
  return box
}
// Rows about to be redrawn stop being watched, so the observer never holds boxes that left the page.
function ytThumbsLetGo (root) {
  if (ytThumbIO) for (const box of root.querySelectorAll('.yt-thumb')) ytThumbIO.unobserve(box)
}
function ytThumbAsk (path, vid) {
  if (!path || ytThumbs.has(vid) || ytThumbWait.some(w => w[1] === vid)) return
  ytThumbWait.push([path, vid])
  ytThumbPump()
}
function ytThumbPump () {
  while (ytThumbBusy < 4 && ytThumbWait.length) {
    const [path, vid] = ytThumbWait.shift()
    ytThumbBusy++
    fetch(path, { headers: authHeaders() })
      .then(res => res.status === 200 ? res.blob().then(b => URL.createObjectURL(b)) : null)
      .catch(() => null)
      .then(url => {
        ytThumbs.set(vid, url)
        if (url) for (const box of document.querySelectorAll('.yt-thumb[data-vid="' + vid + '"]')) if (!box.querySelector('img')) box.prepend(h('img', { class: 'sleeve-img', alt: '', src: url }))
      })
      .finally(() => { ytThumbBusy--; ytThumbPump() })
  }
}
// A new search lets go of the last one's pictures, except those of picked items, which the save dialog shows.
function ytThumbsPrune () {
  ytThumbWait.length = 0
  for (const [vid, url] of ytThumbs) {
    if (ytPicked.has(vid) || (vid.startsWith('sc-') && scPicked.has(vid.slice(3)))) continue
    if (url) URL.revokeObjectURL(url)
    ytThumbs.delete(vid)
  }
}

// ---- Save dialog: the videos become the tracks of an album the owner names. Suggestions come from the titles and
// are only ever prefilled into fields the owner can change; the relay never guesses them.
let ytSave = null // { tracks: [{ r, title }], opener, done }
// A title is the uploader's, not the album's: brackets about the upload, words trailing it ("Lyrics", "HQ",
// "- Full Album"), decorations (combining underlines, surrounding quotes) all go, so none of it reaches the library.
const YT_BRACKET = /[([][^()[\\]]*\\b(official|video|audio|lyrics?|visuali[sz]er|hd|hq|4k|remaster(ed)?|full\\s+album|black\\s+screen)\\b[^()[\\]]*[)\\]]/gi
const YT_YEAR = /[([]\\s*((19|20)[0-9]{2})\\s*[)\\]]/g
const YT_TAIL = /(\\s*[-–—|~:•]\\s*|\\s+)(full\\s+album|official\\s+(music\\s+)?(video|audio)|lyrics?(\\s+video)?|hd|hq|4k)$/i
// Upload noise wherever it stands, unbracketed too ("Time 1080p BEST QUALITY"): resolutions and frame rates,
// quality boasts, "official video", "lyric video", "full album", remasters. Whole phrases only, so "HDMI", "Lyrical",
// "Official Secrets" or "Remasters" stay.
const YT_NOISE = /\\b(?:(?:best|high|highest|top|super|ultra|max(?:imum)?|great)\\s+(?:sound\\s+|audio\\s+)?quality|(?:hq|hd|hi[- ]?res|4k|8k|uhd|fhd|full\\s+hd|ultra\\s+hd|[0-9]{3,4}p(?:\\s?(?:60|50|30)(?:\\s?fps)?)?|[0-9]{2,3}\\s?fps|[0-9]{3}\\s?kbps)(?:\\s+(?:audio|sound|version|quality))?|official\\s+(?:music\\s+|lyrics?\\s+|hd\\s+|4k\\s+)?(?:video|audio|visuali[sz]er|clip|m\\/v)|official\\s+lyrics?|lyrics?\\s+video|with\\s+lyrics|full\\s+(?:album|ep|lp)|(?:(?:19|20)[0-9]{2}\\s+)?(?:digitally\\s+)?remaster(?:ed)?(?:\\s+(?:19|20)[0-9]{2})?(?:\\s+version)?|m\\/v)\\b/gi
const YT_MARKS = /[\\u0300-\\u036f\\u1ab0-\\u1aff\\u1dc0-\\u1dff\\u20d0-\\u20ff\\ufe20-\\ufe2f]/g
const ytUnquote = s => { const m = s.match(/^["“”„«‹'‘’]\\s*(.+?)\\s*["“”»›'‘’]$/); return m ? m[1] : s }
function ytClean (title) {
  // NFC first, so an accent that has its own letter (é) stays and only decoration left over is dropped.
  let s = String(title || '').normalize('NFC').replace(YT_MARKS, '')
  const year = (s.match(/[([]\\s*((19|20)[0-9]{2})\\s*[)\\]]/) || [])[1] || ''
  s = s.replace(YT_BRACKET, ' ').replace(YT_YEAR, ' ').replace(YT_NOISE, ' ')
  // What the noise leaves behind: empty or padded brackets, doubled or leading separators.
  s = s.replace(/[([]\\s*[)\\]]/g, ' ').replace(/([([])\\s+/g, '$1').replace(/\\s+([)\\]])/g, '$1')
    .replace(/\\s*([-–—|~:•])(?:\\s*[-–—|~:•])+\\s*/g, ' $1 ').replace(/^\\s*[-–—|~:•]+\\s*/, '').replace(/\\s+/g, ' ').trim()
  for (let was = ''; was !== s;) { was = s; s = s.replace(YT_TAIL, '').replace(/\\s*[-–—|~:•]$/, '').trim() }
  return { text: ytUnquote(s), year }
}
const ytCleanTitle = s => ytClean(s).text
const ytSplit = s => { const m = s.match(/^(.+?)\\s+[-–—]\\s+(.+)$/); return m ? [m[1].trim(), ytUnquote(m[2].trim())] : [null, s] }
// The left of " - " is an artist only with evidence: an artist in the library (whose spelling wins), the searched
// words or their initials ("SOAD"), a left side other videos of the search share, or a right side that is what was
// searched for. A left side that is another video's song ("Soldier Side" of "Soldier Side - Intro") is never one.
// Without evidence the field stays empty: better than a wrong one.
const ytTitleCase = s => s === s.toLowerCase() ? s.replace(/(^|\\s)\\S/g, c => c.toUpperCase()) : s
function ytEvidence (queries, pool) {
  const known = new Map()
  for (const q of queries) if (fold(q)) known.set(fold(q), { name: q.trim(), lib: false })
  for (const t of libraryTiles()) if (t.kind === 'album' && fold(t.artist)) known.set(fold(t.artist), { name: t.artist, lib: true })
  const lefts = new Map()
  const rights = new Set()
  for (const r of new Map(pool.map(r => [r.videoId, r])).values()) {
    const [left, right] = ytSplit(ytCleanTitle(r.title))
    if (!left) continue
    lefts.set(fold(left), (lefts.get(fold(left)) || 0) + 1)
    rights.add(fold(right))
  }
  return { known, lefts, rights, queries: queries.map(fold) }
}
function ytArtistOf (left, right, ev) {
  const f = fold(left)
  if (!f) return null
  const hit = ev.known.get(f)
  if (hit && hit.lib) return hit.name
  if (ev.rights.has(f)) return null
  if (hit) return left
  if (ev.queries.some(q => q.startsWith(f + ' '))) return left
  if (!f.includes(' ') && f.length >= 3) {
    for (const [k, v] of ev.known) {
      const words = k.split(' ')
      for (let n = 3; n <= words.length; n++) {
        if (words.slice(0, n).map(w => w[0]).join('') !== f) continue
        if (v.lib) { if (n === words.length) return v.name; continue }
        const lib = ev.known.get(words.slice(0, n).join(' '))
        if (lib && lib.lib) return lib.name
        const typed = v.name.split(/\\s+/)
        if (typed.length === words.length) return ytTitleCase(typed.slice(0, n).join(' '))
      }
    }
  }
  if ((ev.lefts.get(f) || 0) >= 2) return left
  const r = fold(right)
  if (r && ev.queries.some(q => q === r || q.endsWith(' ' + r))) return left
  return null
}
// "System Of A Down Hypnotize", with no separator: an artist at its start when the library has it, or other videos
// of the search put it before their " - " (never one they use as a song name).
function ytPrefix (s, ev) {
  const words = s.split(' ')
  for (let n = words.length - 1; n >= 1; n--) {
    const lead = words.slice(0, n).join(' ')
    const f = fold(lead)
    const hit = ev.known.get(f)
    const rest = ytUnquote(words.slice(n).join(' '))
    if (hit && hit.lib) return [hit.name, rest]
    if (ev.lefts.get(f) && !ev.rights.has(f)) return [lead, rest]
  }
  return null
}
// The album in the library that holds a song of this name, and the name as the library spells it: where one saved
// song belongs. Without a known artist the name must be unique and longer than one word ("Intro" is on many albums).
function ytLibraryTrack (title, artist) {
  const f = fold(title)
  if (!f) return null
  const named = t => t.items.map(i => i.e).find(e => fold(trackName(e)) === f) || t.items.flatMap(i => i.alts).find(e => fold(trackName(e)) === f)
  const hits = libraryTiles().filter(t => t.kind === 'album' && (!artist || fold(t.artist) === fold(artist)) && named(t))
  if (!artist && (hits.length !== 1 || !f.includes(' '))) return null
  const tile = hits.sort((a, b) => allYt(a) - allYt(b))[0]
  return tile ? { tile, name: trackName(named(tile)) } : null
}
function ytSuggest (rows, queries, pool) {
  const ev = ytEvidence(queries, [...rows, ...(pool || [])])
  const known = ev.known
  const clean = rows.map(r => ytClean(r.title))
  const read = clean.map(c => {
    const [left, right] = ytSplit(c.text)
    const a = left && ytArtistOf(left, right, ev)
    if (a) return [a, right]
    if (left) return [null, fold(left) === fold(right) ? right : c.text, true]
    return ytPrefix(c.text, ev) || [null, c.text]
  })
  const count = new Map()
  for (const [a] of read) if (a) count.set(fold(a), (count.get(fold(a)) || 0) + 1)
  const top = [...count].sort((x, y) => y[1] - x[1])[0]
  let artist = top && top[1] * 2 >= rows.length ? read.find(p => p[0] && fold(p[0]) === top[0])[0] : ''
  let titles = read.map((p, i) => p[0] && artist && fold(p[0]) === fold(artist) ? p[1] : p[0] ? clean[i].text : p[1])
  if (!artist) {
    const ch = rows.map(r => r.channel).find(Boolean)
    if (ch) artist = ch.replace(/\\s+-\\s+Topic$/i, '').replace(/(VEVO|\\s+Official)$/i, '').trim()
  }
  let album = ''
  let year = ''
  let hint = ''
  if (rows.length === 1 && ytFull(rows[0])) {
    // One long video is one track named as the album it holds; it is never "a single". Split at " - " with no
    // known artist on either side, which half is the album is a guess, so the field stays empty.
    album = artist || !read[0][2] ? titles[0] : ''
    year = clean[0].year || (rows[0].title.match(/\\b(19|20)[0-9]{2}\\b/) || [''])[0]
  } else if (rows.length === 1) {
    // One song: the album the library already files it under, else its own name, as a single's album usually is.
    const libArtist = artist || ([...known.values()].find(k => k.lib && queries.some(q => fold(q) === fold(k.name) || fold(q).startsWith(fold(k.name) + ' '))) || {}).name || ''
    const lib = ytLibraryTrack(titles[0], libArtist)
    if (lib) {
      artist = lib.tile.artist
      album = lib.tile.album
      titles = [lib.name]
      hint = 'Artist and album match this song in your library. Check them.'
    } else {
      album = titles[0]
      year = clean[0].year
    }
  }
  titles = titles.map(t => t || '')
  if (!hint) {
    const single = rows.length === 1 && !ytFull(rows[0])
    const names = [artist ? 'artist' : '', album && !single ? 'album' : '', year ? 'year' : ''].filter(Boolean)
    const said = names.length > 1 ? names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1] : names[0] || ''
    const from = said ? said[0].toUpperCase() + said.slice(1) + ' from the video ' + (rows.length > 1 ? 'titles' : 'title') : ''
    hint = single ? (from ? from + '; album is the song name.' : 'Album is the song name, as for a single.')
      : from ? from + '. Check ' + (names.length > 1 ? 'them.' : 'it.') : ''
  }
  return { artist, album, year, titles, hint }
}
function openYtSave (rows, opener, provider = 'youtube') {
  if (!rows.length) return
  const isSoundcloud = provider === 'soundcloud'
  const queries = [...new Set(rows.map(r => (isSoundcloud ? (scPicked.get(r.trackId) || {}).query : (ytPicked.get(r.videoId) || {}).query) || (srcRun ? srcRun.query : '')).filter(Boolean))]
  const s = ytSuggest(rows, queries, (srcRun && srcRun.groups.get(provider) || {}).results)
  const fallbackArtist = isSoundcloud ? (rows.map(r => r.artist || r.channel).find(Boolean) || '') : ''
  ytSave = { provider, tracks: rows.map((r, i) => ({ r, title: s.titles[i] || r.title })), opener, done: false }
  $('ytSaveTitle').textContent = isSoundcloud ? 'Save from SoundCloud' : 'Save from YouTube'
  $('ytArtist').value = s.artist || fallbackArtist
  $('ytAlbum').value = s.album || (rows.length === 1 ? rows[0].title : '')
  $('ytYear').value = s.year
  $('ytSaveHint').hidden = !s.hint
  $('ytSaveHint').textContent = s.hint
  say('ytSaveMsg', '')
  $('ytSaveLive').textContent = ''
  renderYtSaveTracks()
  ytSaveNotes()
  openOverlay($('ytSave'), { opener }).then(() => {
    // A focused field on a touch screen raises the keyboard over half the form, so the title takes focus there.
    if (matchMedia('(pointer: coarse)').matches) $('ytSaveTitle').focus()
    else $('ytArtist').focus()
  })
}
// Where each track lands. Saved into an album the library already has, a song it holds takes that song's number (the
// copies then share one row) and a new one goes after the album's last track; otherwise the dialog's order. A song
// the album already has from YouTube is a duplicate: left out unless the owner ticks "Save again" on its row.
function ytPlan () {
  const list = ytSave.tracks
  const has = libraryHas($('ytArtist').value.trim(), $('ytAlbum').value.trim())
  const twins = list.map(() => null)
  const dups = list.map(() => false)
  const plan = () => ({ has, nums, twins, dups, send: list.filter((t, k) => !dups[k] || t.again) })
  let nums = list.map((_, i) => i + 1)
  if (!has) return plan()
  const disc = has.items.filter(i => i.season == null || i.season <= 1)
  nums = list.map(() => 0)
  const used = new Set()
  const isSameSrc = ytSave.provider === 'soundcloud' ? isSc : isYt
  list.forEach((t, k) => {
    const f = fold(t.title.trim() || ytCleanTitle(t.r.title))
    const named = x => [x.e, ...x.alts].some(e => fold(trackName(e)) === f)
    dups[k] = has.items.some(x => named(x) && [x.e, ...x.alts].some(isSameSrc))
    const i = disc.find(named)
    if (i && i.episode >= 1 && i.episode <= 999 && !used.has(i.episode)) { twins[k] = i; nums[k] = i.episode; used.add(i.episode) }
  })
  let last = Math.max(0, ...disc.map(i => i.episode || 0))
  list.forEach((t, k) => {
    if (nums[k]) return
    last++
    while (used.has(last)) last++
    nums[k] = Math.min(last, 999)
    used.add(nums[k])
  })
  return plan()
}
// The numbers beside the titles, each row's duplicate line, the Save button and the line under them follow the plan,
// redrawn in place so typing keeps focus.
function ytNumber (plan) {
  const n = ytSave.tracks.length
  $('ytTracks').querySelectorAll('li > .tn').forEach((s, k) => { s.textContent = String(plan.nums[k]) })
  $('ytTracks').querySelectorAll('li > .yt-dup').forEach((d, k) => { d.hidden = !plan.dups[k] })
  const m = plan.send.length
  $('ytSaveBtn').textContent = n === 1 ? 'Save track' : m === n ? 'Save ' + n + ' as album' : 'Save ' + plural(m, 'track', 'tracks')
  $('ytTracksHint').hidden = n === 1
  $('ytTracksHint').textContent = plan.has ? 'Numbered to fit the album already here.' : 'Numbered in this order on disc 1.'
}
function renderYtSaveTracks (focus) {
  const list = ytSave.tracks
  const n = list.length
  const isScSave = ytSave.provider === 'soundcloud'
  $('ytSaveSub').textContent = plural(n, 'track', 'tracks') + (isScSave ? ' · lossy 128 kbps' : ' · lossy ' + YT_CODEC)
  $('ytTracksLegend').textContent = n === 1 ? 'Track' : 'Tracks'
  const icon = (kind, i, text, label, off, fn) => h('button', { class: 'ic-btn', 'data-mv': kind + '-' + i, 'aria-label': label, 'aria-disabled': off ? 'true' : null, onclick: () => { if (!off) fn() } }, text)
  $('ytTracks').replaceChildren(...list.map((t, i) => {
    const name = t.title.trim() || ytCleanTitle(t.r.title)
    return h('li', null,
      h('span', { class: 'tn', 'aria-hidden': 'true' }, String(i + 1)),
      ytThumbBox(t.r, true),
      h('input', { type: 'text', id: 'ytTrack-' + i, value: t.title, required: true, autocomplete: 'off', spellcheck: 'false', placeholder: ytCleanTitle(t.r.title) || 'e.g. So What', 'aria-label': 'Title of track ' + (i + 1), oninput: ev => { t.title = ev.target.value; ytNotesSoon() } }),
      h('span', { class: 'dur' }, duration(t.r.length)),
      // One track has nothing to reorder or leave out, so it gets no buttons to skip past.
      n > 1 ? h('span', { class: 'mv' },
        icon('up', i, '↑', 'Move ' + name + ' up', i === 0, () => ytMove(i, -1, 'up')),
        icon('down', i, '↓', 'Move ' + name + ' down', i === n - 1, () => ytMove(i, 1, 'down')),
        icon('rm', i, '✕', 'Remove ' + name, false, () => ytRemove(i))) : null,
      // Shown by the plan when the album already has this song from YouTube; the tick is the owner's override.
      h('div', { class: 'yt-dup', hidden: true },
        h('span', null, 'Already saved from ' + sourceLabel(ytSave.provider || 'youtube') + '; left out.'),
        h('label', null, h('input', { type: 'checkbox', checked: Boolean(t.again), 'aria-label': 'Save ' + name + ' again', onchange: ev => { t.again = ev.target.checked; ytSaveNotes() } }), ' Save again')))
  }))
  ytNumber(ytPlan())
  if (focus) { const b = $('ytTracks').querySelector('[data-mv="' + focus + '"]'); if (b) b.focus() }
}
function ytMove (i, by, kind) {
  const list = ytSave.tracks
  const j = i + by
  ;[list[i], list[j]] = [list[j], list[i]]
  renderYtSaveTracks(kind + '-' + j)
  $('ytSaveLive').textContent = (list[j].title.trim() || 'The track') + ' is now track ' + ytPlan().nums[j] + '.'
}
function ytRemove (i) {
  ytSave.tracks.splice(i, 1)
  renderYtSaveTracks(ytSave.tracks.length > 1 ? 'rm-' + Math.min(i, ytSave.tracks.length - 1) : null)
  if (ytSave.tracks.length === 1) $('ytTrack-0').focus()
  ytSaveNotes()
}
// The album already on the shelf under the same artist and name (the shelf's own grouping), or null.
const libraryHas = (artist, album) => libraryTiles().find(t => t.kind === 'album' && fold(t.artist) === fold(artist) && fold(t.album) === fold(album)) || null
// What the save will do to the library, said before it happens: a song already there, where a new one goes.
function ytSaveNotes () {
  const lines = []
  if ((ytSave.provider || 'youtube') === 'youtube' && plugin('youtube').canSave === false) lines.push('YouTube is refusing saves from this network right now.')
  const plan = ytPlan()
  ytNumber(plan)
  if (plan.has) {
    const q = commonQuality(plan.has)
    // A song already here from YouTube says so on its own row, unless the owner chose to save it again.
    const twins = ytSave.tracks.map((t, k) => plan.twins[k] && (!plan.dups[k] || t.again) ? [t, plan.twins[k]] : null).filter(Boolean)
    for (const [t, i] of twins.slice(0, 3)) {
      const what = copyQuality(i.e, infoData.get(i.e.key)) || q
      lines.push((t.title.trim() || 'This song') + ' is already track ' + i.episode + ' here' + (what ? ', in ' + what : '') + '. This adds a second copy.')
    }
    if (twins.length > 3) lines.push(plural(twins.length - 3, 'more song is', 'more songs are') + ' already here.')
    const fresh = plan.nums.filter((_, k) => !plan.twins[k])
    if (fresh.length) {
      lines.push('Your library has this album' + (q ? ' (' + q + ')' : '') + '. ' +
        (fresh.length === 1 ? 'This saves as track ' + fresh[0] + '.' : 'These save as tracks ' + Math.min(...fresh) + '–' + Math.max(...fresh) + '.'))
    }
  }
  if (peersLossless()) {
    // The way to those copies, not just their mention: the dialog closes on the peers' heading.
    lines.push(['Peers offered ' + peersLossless() + ' for this search. ', h('button', { class: 'btn', onclick: () => { ytSave.opener = null; closeYtSave().then(() => focusSrcHead('soulseek')) } }, 'Show peer copies')])
  }
  if (ytSave.tracks.some(t => ytFull(t.r))) lines.push('One long video saves as one track.')
  $('ytSaveNote').hidden = !lines.length
  $('ytSaveNote').replaceChildren(...lines.map(t => h('div', null, t)))
}
let ytNoteTimer = 0
const ytNotesSoon = () => { clearTimeout(ytNoteTimer); ytNoteTimer = setTimeout(() => { if (ytSave && $('ytSave').open) ytSaveNotes() }, 300) }
for (const id of ['ytArtist', 'ytAlbum']) $(id).addEventListener('input', ytNotesSoon)
$('ytSaveForm').onsubmit = async ev => {
  ev.preventDefault()
  const artist = $('ytArtist').value.trim()
  const album = $('ytAlbum').value.trim()
  const year = $('ytYear').value.trim()
  const fail = (id, text) => { say('ytSaveMsg', text, true); $(id).focus() }
  if (!artist) return fail('ytArtist', 'Add the artist, e.g. Miles Davis.')
  if (!album) return fail('ytAlbum', 'Add the album name, e.g. Kind of Blue.')
  if (year && !/^\\d{4}$/.test(year)) return fail('ytYear', 'Year is four digits, e.g. 1959.')
  const empty = ytSave.tracks.findIndex(t => !t.title.trim())
  if (empty !== -1) return fail('ytTrack-' + empty, 'Every track needs a title.')
  const plan = ytPlan()
  if (!plan.send.length) {
    const provLabel = sourceLabel(ytSave.provider || 'youtube')
    say('ytSaveMsg', ytSave.tracks.length === 1 ? 'This song is already saved from ' + provLabel + '. Tick Save again to add another copy.' : 'Every song is already saved from ' + provLabel + '. Tick Save again on one to add it.', true)
    return $('ytTracks').querySelector('.yt-dup input').focus()
  }
  say('ytSaveMsg', '')
  const btn = $('ytSaveBtn')
  const label = btn.textContent
  btn.textContent = 'Saving…'
  // The dialog this save belongs to: Cancel, Close and Esc still work while the relay answers, so by then
  // another save may be on screen, and its selection and form are not this one's to touch.
  const mine = ytSave
  const isScSave = mine.provider === 'soundcloud'
  const body = isScSave
    ? { artist, album, ...(year ? { year } : {}), tracks: plan.send.map(t => ({ trackId: t.r.trackId, url: t.r.url, title: t.title.trim(), track: plan.nums[mine.tracks.indexOf(t)] })) }
    : { artist, album, ...(year ? { year } : {}), tracks: plan.send.map(t => ({ videoId: t.r.videoId, title: t.title.trim(), track: plan.nums[mine.tracks.indexOf(t)] })) }
  const endpoint = isScSave ? '/v1/providers/soundcloud/mirror' : '/v1/providers/youtube/mirror'
  // A refusal the owner can act on (the album folder holds other files) leads; the relay's words stay as detail.
  let r = null
  btn.disabled = true
  btn.title = 'Saving this album.'
  try { r = await api(endpoint, { body }) } catch (err) { if (ytSave === mine) ytSayFail('ytSaveMsg', err.message); else toast('Could not save “' + album + '”: ' + err.message) } finally { btn.disabled = false }
  if (ytSave === mine) btn.textContent = label
  if (!r || !r.job) return
  if (isScSave) {
    for (const t of mine.tracks) scPicked.delete(t.r.trackId)
    for (const t of plan.send) scStarted.set(t.r.trackId, { id: r.job.jobId, at: Date.now() })
  } else {
    for (const t of mine.tracks) ytPicked.delete(t.r.videoId)
    for (const t of plan.send) ytStarted.set(t.r.videoId, { id: r.job.jobId, at: Date.now() })
  }
  mine.done = true
  if (ytSave === mine) closeYtSave()
  if (!S.jobs.some(j => j.jobId === r.job.jobId)) S.jobs.unshift(r.job)
  renderMirrors()
  if (isScSave) renderScRows()
  else { renderYtRows(); renderYtPick() }
  pollMirrors()
  toast('Saving “' + (body.tracks.length === 1 ? body.tracks[0].title : album) + '” from ' + (isScSave ? 'SoundCloud' : 'YouTube'))
  const name = document.querySelector('[data-job="' + r.job.jobId + '"] .name')
  if (name) name.focus()
}
// Cancel (data-cancel) and Close (data-close) are the overlay rules' own: Close asks about typed text, Cancel does not.
const closeYtSave = () => overlay && overlay.el === $('ytSave') ? closeOverlay('ui') : Promise.resolve()
// Esc, Cancel and Close give focus back to the control that opened the dialog (or its redrawn twin).
$('ytSave').addEventListener('close', () => {
  if (!ytSave || ytSave.done) return
  const o = ytSave.opener
  const twin = o && !o.isConnected && o.dataset.srcKey ? document.querySelector('[data-src-key="' + o.dataset.srcKey + '"]') : null
  const back = o && o.isConnected ? o : twin
  if (back) back.focus()
})

// Browse: a peer's shared files open as a page of their own (#shelf/<user>, under Discover), so Back returns to the
// search and Discover lists the shelf to open again. The relay caches a peer's list for a few minutes, so reopening is
// instant; the first fetch can take seconds (up to 30), so it shows a ticking spinner, and a peer that does not answer
// is said plainly.
let shelfFocus = null // { username, dir }: the folder that a Browse press came from, opened first on the shelf
function openSlskBrowse (username, focusDir) {
  shelfFocus = { username, dir: focusDir || '' }
  goPlace('#shelf/' + encodeURIComponent(username))
}
function showShelf (username) {
  if (!username) { location.replace('#discover'); return }
  const focus = shelfFocus && shelfFocus.username === username ? shelfFocus.dir : null
  shelfFocus = null
  // Back or Forward to a shelf that is loaded, or still loading, shows it as it was.
  if (focus === null && slskView && slskView.username === username && !slskView.error) return renderSlskBrowse()
  loadShelf(username, focus || '', false)
}
async function loadShelf (username, focusDir, again) {
  const view = { username, focus: focusDir || '', data: null, error: '', filter: '', open: new Set(), off: new Map(), shown: 40, started: Date.now() }
  if (focusDir) view.open.add(slskKey(username, focusDir))
  slskView = view
  renderSlskBrowse()
  const timer = setInterval(() => {
    const t = $('slskWaitText')
    if (t && slskView === view) t.textContent = slskWaitText(view)
  }, 1000)
  try {
    view.data = await api('/v1/providers/soulseek/browse', { body: { username, refresh: Boolean(again) } })
    view.folders = slskFolders(view.data.files || [])
    const focus = slskKey(username, view.focus)
    view.folders.sort((a, b) => (b.key === focus) - (a.key === focus) || (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0))
    noteShelf(username, view.folders.length)
  } catch (err) {
    view.error = err.message
  } finally { clearInterval(timer) }
  if (slskView === view) renderSlskBrowse()
}
$('shelfBack').onclick = () => { if (cameFrom === 'search' || cameFrom === 'discover') history.back(); else location.hash = '#discover' }
const slskWaitText = v => 'Asking ' + v.username + ' for their shared files… ' + Math.round((Date.now() - v.started) / 1000) + ' s'
function renderSlskBrowse () {
  const box = $('slskBrowse')
  const v = slskView
  box.hidden = !v
  if (!v) return box.replaceChildren()
  const d = v.data
  const summary = d
    ? [plural(v.folders.length, 'folder', 'folders'), plural(d.tracks, 'track', 'tracks'), size(d.size), d.cached ? 'saved list' : 'just fetched'].join(' · ')
    : v.error ? 'Could not list files' : 'Loading'
  const head = h('div', { class: 'slsk-head' },
    h('div', { class: 'grow' }, h('h3', null, v.username), h('div', { class: 'meta' }, summary)),
    h('button', { class: 'btn quiet', disabled: !d && !v.error, title: !d && !v.error ? 'Wait for the list to load.' : null, onclick: () => loadShelf(v.username, v.focus, true) }, 'Refresh'))
  if (!d && !v.error) {
    return box.replaceChildren(head, h('div', { class: 'slsk-wait', role: 'status' }, h('span', { class: 'slsk-spin', 'aria-hidden': 'true' }), h('span', { id: 'slskWaitText' }, slskWaitText(v))))
  }
  if (v.error) return box.replaceChildren(head, h('div', { class: 'msg err', role: 'alert' }, v.error))
  if (!d.files.length) return box.replaceChildren(head, h('div', { class: 'msg' }, v.username + ' shares no music files, or hides them from browsing.'))
  box.replaceChildren(head,
    h('input', { type: 'search', id: 'slskFilter', spellcheck: 'false', placeholder: 'Blue Train', 'aria-label': 'Filter folders', oninput: ev => { v.filter = ev.target.value; v.shown = 40; renderSlskFolders() } }),
    h('div', { class: 'msg', id: 'slskBrowseMsg', role: 'status' }),
    h('div', { class: 'list', id: 'slskFolders' }))
  renderSlskFolders()
}
function renderSlskFolders () {
  const v = slskView
  const q = v.filter.trim().toLowerCase()
  const list = v.folders.filter(g => !q || g.dir.toLowerCase().includes(q))
  const items = list.slice(0, v.shown).map(slskFolderItem)
  if (list.length > v.shown) items.push(h('button', { class: 'btn quiet', onclick: () => { v.shown += 40; renderSlskFolders() } }, 'Show ' + Math.min(40, list.length - v.shown) + ' more folders'))
  if (!list.length) items.push(h('div', { class: 'meta' }, 'No folder matches “' + v.filter.trim() + '”.'))
  $('slskFolders').replaceChildren(...items)
}
function slskFolderItem (g) {
  const v = slskView
  const off = v.off.get(g.key) || new Set()
  v.off.set(g.key, off)
  const open = v.open.has(g.key)
  const picked = () => g.files.filter(f => !off.has(f.filename))
  const label = () => {
    const n = picked().length
    return n === g.files.length ? 'Save folder' : n ? 'Save ' + plural(n, 'track', 'tracks') : 'None selected'
  }
  const mirror = slskMirrorBtn(g, picked, label(), 'slskBrowseMsg')
  // Nothing picked keeps the button off, also when a finished mirror gives it back.
  mirror.toggleAttribute('data-none', !picked().length)
  if (!picked().length) { mirror.disabled = true; mirror.title = 'Nothing selected in this folder.' }
  const where = slskLeaf(g.dir, 2)
  const facts = [plural(g.files.length, 'track', 'tracks'), slskQuality(g), size(g.bytes), g.secs ? slskMinutes(g.secs) : ''].filter(Boolean).join(' · ')
  const toggle = h('button', { class: 'btn quiet', 'aria-expanded': String(open), onclick: () => { if (open) v.open.delete(g.key); else v.open.add(g.key); renderSlskFolders() } }, open ? 'Hide files' : 'Files')
  // Each file can be mirrored on its own: it lands in its album's folder as a track of that album (the relay reads
  // its tags, else this folder's name, and says so on the job), and is followed live like a folder mirror.
  const one = f => {
    const b = slskMirrorBtn({ key: slskKey(g.username, f.filename), username: g.username, title: '', files: [f] }, () => [f], 'Save track', 'slskBrowseMsg')
    b.className = 'btn quiet slsk-one'
    b.setAttribute('aria-label', 'Save track ' + slskLeaf(slskPath(f.filename)))
    return b
  }
  const files = open
    ? h('div', { class: 'slsk-files' }, ...g.files.map(f => h('div', { class: 'slsk-file' },
        h('label', null,
          h('input', { type: 'checkbox', checked: !off.has(f.filename), onchange: ev => {
            if (ev.target.checked) off.delete(f.filename)
            else off.add(f.filename)
            mirror.toggleAttribute('data-none', !picked().length)
            mirror.dataset.label = label()
            if (slskStarted.has(g.key)) return
            mirror.textContent = mirror.dataset.label
            mirror.disabled = !picked().length
            mirror.title = mirror.disabled ? 'Nothing selected in this folder.' : ''
          } }),
          h('span', { class: 'grow' }, slskLeaf(slskPath(f.filename)))),
        h('span', { class: 'meta' }, [slskRate(f.bit_depth, f.sample_rate, f.bitrate), duration(f.length), size(f.size)].filter(Boolean).join(' · ')),
        one(f))))
    : null
  return h('div', { class: 'item slsk-folder' + (slskKey(v.username, v.focus) === g.key ? ' focus' : '') },
    h('div', { class: 'slsk-row' },
      h('div', { class: 'info' }, h('div', { class: 'name' }, g.title), h('div', { class: 'meta' }, where !== g.title ? where + ' · ' + facts : facts)),
      h('div', { class: 'acts' }, toggle, mirror)),
    files)
}

// ---- Discover: follow creators across YouTube, SoundCloud, and Rumble, browse topics on demand, and jump back to
// visited Soulseek shelves or library artists. Nothing asks a third-party source until the user clicks a topic or has
// followed creators. Every creator avatar and item thumbnail is fetched from the relay with authHeaders() into a blob URL.
const SHELVES_KEY = 'peartube-shelves'
function visitedShelves () {
  try {
    const v = JSON.parse(localStorage.getItem(SHELVES_KEY) || '[]')
    return Array.isArray(v) ? v.filter(s => s && typeof s.user === 'string' && s.user) : []
  } catch { return [] }
}
function noteShelf (user, folders) {
  const list = [{ user, folders, at: Date.now() }, ...visitedShelves().filter(s => s.user !== user)].slice(0, 12)
  try { localStorage.setItem(SHELVES_KEY, JSON.stringify(list)) } catch {}
}
const sinceWords = t => {
  const m = Math.round((Date.now() - t) / 60000)
  return m < 2 ? 'just now' : m < 60 ? m + ' min ago' : m < 2880 ? Math.round(m / 60) + ' h ago' : Math.round(m / 1440) + ' days ago'
}
const hueOf = s => [...String(s)].reduce((n, c) => (n * 31 + c.codePointAt(0)) % 360, 7)

const DISC_TOPICS = ['Music', 'Tech', 'Science', 'Podcasts', 'Gaming', 'Documentary']
const DISC_SOURCES = [['', 'All'], ['youtube', 'YouTube'], ['soundcloud', 'SoundCloud'], ['rumble', 'Rumble']]
const DISC_BROWSE_SOURCES = ['youtube', 'soundcloud', 'rumble']
const DISC_ACTIVE_JOB = new Set(['queued', 'copying', 'running', 'transferring', 'announcing'])
const DISC_THUMBS_MAX = 256

const discState = {
  loaded: false,
  loadingCreators: false,
  unavailable: false,
  creators: [],
  feedItems: [],
  feedErrors: [],
  feedLoading: false,
  updatedAt: 0,
  filterSource: '',
  filterCreator: '',
  mode: 'feed',
  browseQuery: '',
  browseCreators: [],
  browseItems: [],
  browseErrors: [],
  browseLoading: false,
  browseSeq: 0,
  feedSeq: 0,
  turn: 0, // counts the reloads and vault turns: an answer to a request from before one is dropped
  feedDirty: false,
  pendingAcquire: new Set()
}

// Proxied thumbnails and avatars for Discover: only relay-relative /v1/ paths, fetched with owner auth into blob URLs.
const discThumbs = new Map()
const discThumbWait = []
let discThumbBusy = 0
const discThumbIO = 'IntersectionObserver' in window ? new IntersectionObserver(entries => {
  for (const x of entries) {
    if (x.isIntersecting) {
      discThumbIO.unobserve(x.target)
      if (x.target.isConnected) discThumbAsk(x.target.dataset.dthumb)
    }
  }
}, { rootMargin: '300px' }) : null

function isRelayThumbPath (p) {
  return typeof p === 'string' && p.startsWith('/v1/')
}
function discThumbsLetGo (root) {
  if (!discThumbIO || !root) return
  for (const box of root.querySelectorAll('[data-dthumb]')) discThumbIO.unobserve(box)
}
function discThumbAsk (path) {
  if (!isRelayThumbPath(path) || discThumbs.has(path) || discThumbWait.includes(path)) return
  discThumbWait.push(path)
  discThumbPump()
}
function discThumbApply (path, url) {
  if (!url) return
  for (const box of document.querySelectorAll('[data-dthumb]')) {
    if (box.dataset.dthumb === path && !box.querySelector('img')) {
      box.prepend(h('img', { alt: '', src: url }))
    }
  }
}
function discThumbPump () {
  while (discThumbBusy < 4 && discThumbWait.length) {
    const path = discThumbWait.shift()
    const turn = discState.turn
    discThumbBusy++
    fetch(path, { headers: authHeaders() })
      .then(res => res.status === 200 ? res.blob().then(b => URL.createObjectURL(b)) : null)
      .catch(() => null)
      .then(url => {
        if (turn !== discState.turn) {
          if (url) URL.revokeObjectURL(url)
          return
        }
        discThumbs.set(path, url)
        while (discThumbs.size > DISC_THUMBS_MAX) {
          const oldest = discThumbs.keys().next().value
          const oldUrl = discThumbs.get(oldest)
          if (oldUrl) URL.revokeObjectURL(oldUrl)
          discThumbs.delete(oldest)
        }
        discThumbApply(path, url)
      })
      .finally(() => { discThumbBusy--; discThumbPump() })
  }
}
function discAttachThumb (box, path) {
  if (!isRelayThumbPath(path)) return
  box.dataset.dthumb = path
  const cached = discThumbs.get(path)
  if (cached) {
    box.prepend(h('img', { alt: '', src: cached }))
  } else if (cached === undefined) {
    if (discThumbIO) discThumbIO.observe(box)
    else discThumbAsk(path)
  }
}
function discAvatarEl (name, avatarPath) {
  const initial = ([...String(name || '?')][0] || '?').toUpperCase()
  const box = h('span', { class: 'disc-ava', 'aria-hidden': 'true', style: '--hue:' + hueOf(name || '?') }, initial)
  discAttachThumb(box, avatarPath)
  return box
}

function discSourceName (src) {
  if (src === 'youtube') return 'YouTube'
  if (src === 'soundcloud') return 'SoundCloud'
  if (src === 'rumble') return 'Rumble'
  return sourceLabel(src)
}
function discLibraryEntry (item) {
  if (!item) return null
  if (item.acquireId) {
    const want = item.acquireId.toLowerCase()
    const hit = S.entries.find(e => typeof e.id === 'string' && e.id.toLowerCase() === want)
    if (hit) return hit
  }
  if (item.id) {
    const wantId = String(item.id).toLowerCase()
    const hit = S.entries.find(e => typeof e.id === 'string' && e.id.toLowerCase() === wantId)
    if (hit) return hit
  }
  return null
}
function discEntryInLibrary (item) {
  if (item.inLibrary) return true
  return Boolean(discLibraryEntry(item))
}
function discActiveJob (item) {
  if (!item.acquireId) return null
  return S.jobs.find(j => j.id === item.acquireId && DISC_ACTIVE_JOB.has(j.status)) || null
}
function discErrorText (err) {
  if (!err) return ''
  const who = err.name || (err.source ? discSourceName(err.source) : '')
  const msg = err.message || err.error || String(err)
  return who ? who + ' (' + msg + ')' : msg
}

// Forgets the followed creators, their feed and every picture, and drops the requests on their way.
function dropDiscover () {
  discState.turn++
  discState.feedSeq++
  Object.assign(discState, { loaded: false, loadingCreators: false, creators: [], feedItems: [], feedErrors: [], feedLoading: false, feedDirty: false })
  discThumbWait.length = 0
  for (const url of discThumbs.values()) if (url) URL.revokeObjectURL(url)
  discThumbs.clear()
}
function reloadDiscover () {
  dropDiscover()
  return loadDiscoverInitial()
}
// Everything on the page that can name a followed creator goes at a lock: topic results too, as they mark who is
// followed, and the last toast, also a dismissed one (one with a button is never from Discover). Drawn also when
// another place is open, or the names would stay in the hidden page. A film that plays goes on.
function clearDiscoverAtLock () {
  vaultLocks++
  dropDiscover()
  discState.browseSeq++
  Object.assign(discState, { filterCreator: '', mode: 'feed', browseQuery: '', browseCreators: [], browseItems: [], browseErrors: [], browseLoading: false })
  say('discFollowMsg', '')
  $('discFollowInput').value = ''
  if (!$('toast').classList.contains('has-act')) {
    dismissToast()
    $('toast').replaceChildren()
  }
  renderDiscoverV2(true)
}
function discVaultTurned () {
  if (vaultLocked()) return clearDiscoverAtLock()
  dropDiscover()
  if (tab === 'discover') loadDiscoverInitial()
  else renderDiscoverV2(true)
}
const DISC_LOCKED = 'The vault is locked. Unlock it in Channels to see and follow creators.'
const DISC_UNKNOWN = 'The relay has not said yet if the vault is locked. The page asks again every few seconds.'
const discUnknown = () => needsToken ? 'Sign in with the access token to see and follow creators.' : DISC_UNKNOWN
const discIds = list => JSON.stringify((list || []).map(c => c.id))
// Follows or unfollows. Null when the vault turned meanwhile: the answer is then not to be painted.
async function changeFollows (path, opts) {
  const locks = vaultLocks
  if (!vaultKnown()) await readVault()
  if (!vaultKnown()) throw !needsToken && vaultError && vaultError.status === 403 ? vaultError : new Error(discUnknown())
  if (vaultLocked()) throw new Error(DISC_LOCKED)
  if (locks !== vaultLocks) return null
  const turn = discState.turn
  let res = null
  try { res = await api(path, opts) } catch (err) {
    if (err.status === 503 && S.vault && S.vault.configured) {
      // A read already on its way may be older than the lock.
      await vaultRead
      await readVault()
    }
    throw vaultLocked() ? new Error(DISC_LOCKED) : err
  }
  if (turn === discState.turn) return res
  // The load after the unlock may hold this change already.
  if (!vaultLocked() && !(discState.loaded && discIds(res.creators) === discIds(discState.creators))) reloadDiscover()
  return null
}

async function loadDiscoverFeed (forceRefresh) {
  if (discState.unavailable) return
  if (!discState.creators.length) {
    discState.feedItems = []
    discState.feedErrors = []
    discState.feedLoading = false
    renderDiscoverV2(true)
    return
  }
  const seq = ++discState.feedSeq
  const news = vaultNews
  discState.feedLoading = true
  renderDiscoverV2(true)
  const qs = new URLSearchParams()
  if (discState.filterSource) qs.set('source', discState.filterSource)
  if (discState.filterCreator) qs.set('creator', discState.filterCreator)
  if (forceRefresh) qs.set('refresh', '1')
  qs.set('limit', '40')
  try {
    const res = await api('/v1/discover/feed?' + qs.toString())
    if (seq !== discState.feedSeq) return
    discState.creators = Array.isArray(res.creators) ? res.creators : discState.creators
    discState.feedItems = Array.isArray(res.items) ? res.items : []
    discState.feedErrors = Array.isArray(res.errors) ? res.errors : []
    discState.updatedAt = Number(res.updatedAt) || Date.now()
    if (!discState.feedItems.length && !discState.feedErrors.length && askEmptyAgain(news)) reloadDiscover()
  } catch (err) {
    if (seq !== discState.feedSeq) return
    if (err.status === 404) {
      discState.unavailable = true
    } else {
      discState.feedErrors = [{ name: 'Feed', message: err.message }]
    }
  } finally {
    if (seq === discState.feedSeq) {
      discState.feedLoading = false
      renderDiscoverV2(true)
    }
  }
}

async function loadDiscoverInitial () {
  if (discState.loaded || discState.loadingCreators || discState.unavailable || vaultLocked()) return
  if (needsToken && !token) return
  const turn = discState.turn
  const news = vaultNews
  discState.loadingCreators = true
  renderDiscoverV2(true)
  try {
    const res = await api('/v1/discover/creators')
    if (turn !== discState.turn) return
    discState.creators = Array.isArray(res.creators) ? res.creators : []
    if (!discState.creators.length && askEmptyAgain(news)) return reloadDiscover()
    discState.loaded = true
    discState.loadingCreators = false
    // Draws the creators too: drawn before it, the page would say for a moment that there are no films.
    await loadDiscoverFeed(false)
  } catch (err) {
    if (turn !== discState.turn) return
    discState.loadingCreators = false
    if (err.status === 404) {
      discState.unavailable = true
      discState.loaded = true
    }
    renderDiscoverV2(true)
  }
}

async function browseDiscoverTopic (topic) {
  const q = String(topic || '').trim()
  if (!q) return
  if (discState.mode === 'browse' && discState.browseQuery === q && !discState.browseLoading) {
    discState.mode = 'feed'
    discState.browseQuery = ''
    if (discState.feedDirty) {
      discState.feedDirty = false
      loadDiscoverFeed(false)
    } else {
      renderDiscoverV2(true)
    }
    return
  }
  const seq = ++discState.browseSeq
  discState.mode = 'browse'
  discState.browseQuery = q
  discState.browseLoading = true
  discState.browseItems = []
  discState.browseCreators = []
  discState.browseErrors = []
  renderDiscoverV2(true)
  try {
    const res = await api('/v1/discover/browse', { body: { query: q, sources: DISC_BROWSE_SOURCES, limit: 12 } })
    if (seq !== discState.browseSeq) return
    discState.browseCreators = Array.isArray(res.creators) ? res.creators : []
    discState.browseItems = Array.isArray(res.items) ? res.items : []
    discState.browseErrors = Array.isArray(res.errors) ? res.errors : []
  } catch (err) {
    if (seq !== discState.browseSeq) return
    discState.browseErrors = [{ name: 'Browse', message: err.message }]
  } finally {
    if (seq === discState.browseSeq) {
      discState.browseLoading = false
      renderDiscoverV2(true)
    }
  }
}

async function followDiscoverCreator (payload, btn, msgId) {
  return act(btn, async () => {
    const res = await changeFollows('/v1/discover/creators', { body: payload })
    if (!res) return
    discState.creators = Array.isArray(res.creators) ? res.creators : discState.creators
    discState.loaded = true
    const who = (res.creator && res.creator.name) || payload.name || 'Creator'
    if (msgId) say(msgId, 'Following ' + who + '.', false)
    else toast('Following ' + who)
    if (discState.mode === 'browse') {
      discState.feedDirty = true
      const followedUrls = new Set(discState.creators.map(c => String(c.url || '').toLowerCase()))
      const followedIds = new Set(discState.creators.map(c => c.id))
      for (const bc of discState.browseCreators) {
        if (followedIds.has(bc.id) || (bc.url && followedUrls.has(bc.url.toLowerCase())) || (res.creator && bc.source === res.creator.source && bc.name === res.creator.name)) {
          bc.followed = true
        }
      }
      renderDiscoverV2(true)
    } else {
      discState.feedDirty = false
      await loadDiscoverFeed(false)
    }
  }, msgId)
}

async function unfollowDiscoverCreator (creator, btn) {
  return act(btn, async () => {
    const res = await changeFollows('/v1/discover/creators/' + encodeURIComponent(creator.id), { method: 'DELETE' })
    if (!res) return
    discState.creators = Array.isArray(res.creators) ? res.creators : discState.creators.filter(c => c.id !== creator.id)
    if (discState.filterCreator === creator.id) discState.filterCreator = ''
    toast('Unfollowed ' + (creator.name || creator.id))
    if (discState.mode === 'feed') {
      discState.feedDirty = false
      await loadDiscoverFeed(false)
    } else {
      discState.feedDirty = true
      renderDiscoverV2(true)
    }
  })
}

async function acquireDiscoverItem (item, audioOnly, btn) {
  const useAudio = Boolean(audioOnly || item.audioOnly)
  const payload = {
    id: item.acquireId,
    title: item.title,
    source: { url: item.url, page: true, audio: useAudio }
  }
  if (audioOnly && !item.audioOnly) {
    payload.music = { title: item.title, artist: item.creatorName }
  } else if (item.music) {
    payload.music = item.music
  }
  const locks = vaultLocks
  discState.pendingAcquire.add(item.acquireId)
  renderDiscoverV2(true)
  try {
    await act(btn, async () => {
      let job = null
      try { job = await api('/v1/acquire', { body: payload }) } catch (err) {
        throw locks === vaultLocks ? err : new Error('A video could not be added.')
      }
      if (!useAudio && item.source === 'youtube') rememberEntrySource(item.acquireId, item.url)
      if (job && job.jobId && !S.jobs.some(j => j.jobId === job.jobId)) S.jobs.unshift(job)
      if (locks === vaultLocks) toast('Adding “' + item.title + '” to PearTube')
      refresh()
    })
  } finally {
    discState.pendingAcquire.delete(item.acquireId)
    renderDiscoverV2(true)
  }
}

let discoverWatchSeq = 0
async function openDiscoverWatch (url, meta = {}, startAt = 0, qualityId = '', opts = {}) {
  const targetUrl = String(url || '').trim()
  if (!targetUrl) return
  if (!opts.fromQueue) primeAudioGesture()
  const reqSeq = ++discoverWatchSeq
  const locks = vaultLocks
  // A newer press, or a lock since: the answer opens nothing. The film or queue that already plays goes on.
  const late = () => reqSeq !== discoverWatchSeq || (locks !== vaultLocks && !opts.fromQueue && !opts.keepQueue)
  if (player) showStatus('Loading video…')
  else toast('Loading video…')
  let w
  try {
    w = await api('/v1/discover/watch', { body: { url: targetUrl, ...(qualityId ? { quality: qualityId } : {}) } })
  } catch (err) {
    if (late()) return
    const msg = (err && err.message) || 'Could not load video.'
    if (player) showStatus(msg, true)
    toast(msg)
    return
  }
  if (late()) return
  if (!w || !w.streamUrl) {
    const msg = 'No playable stream found.'
    if (player) showStatus(msg, true)
    toast(msg)
    return
  }
  const watchUrl = w.webpageUrl || targetUrl
  const title = w.title || meta.title || 'Video'
  const dur = Number(w.duration) || Number(meta.duration) || 0
  const chapters = Array.isArray(w.chapters) ? w.chapters : []
  const synthEntry = {
    id: w.id || watchUrl,
    title,
    streamUrl: w.streamUrl,
    duration: dur,
    size: 0,
    chapters,
    ...(w.storyboard ? { storyboard: w.storyboard } : {}),
    _discoverWatch: { ...w, webpageUrl: watchUrl, _meta: meta },
    _externalStream: true
  }
  if (!opts.keepQueue && !opts.fromQueue) {
    const related = Array.isArray(w.related) ? w.related.filter(r => r && r.url) : []
    if (related.length) {
      const curItem = {
        kind: 'discover',
        url: watchUrl,
        meta: { title, duration: dur, creatorName: w.creator?.name || meta.creatorName || '', source: w.source || meta.source || '' },
        title,
        sub: [w.creator?.name || meta.creatorName || '', discSourceName(w.source || meta.source)].filter(Boolean).join(' · ') || 'Now playing',
        id: synthEntry.id
      }
      const nextItems = related.map(rel => ({
        kind: 'discover',
        url: rel.url,
        meta: { title: rel.title || rel.url, duration: Number(rel.duration) || 0, creatorName: rel.creator || '', thumbnail: rel.thumb || '', source: w.source || meta.source || '' },
        title: rel.title || rel.url,
        sub: [rel.creator || '', rel.duration > 0 ? duration(rel.duration) : ''].filter(Boolean).join(' · ') || discSourceName(w.source || meta.source),
        id: rel.url
      }))
      videoQueue = [curItem, ...nextItems]
      videoQueueIdx = 0
      videoQueueShuffle = false
      videoQueueLabel = w.creator?.name || discSourceName(w.source || meta.source) || 'Up next'
    } else {
      clearVideoQueue()
    }
  }
  openPlayer(synthEntry, startAt)
}

function discCardEl (item) {
  const libEntry = discLibraryEntry(item)
  const inLib = Boolean(libEntry) || Boolean(item.inLibrary)
  const activeJob = discActiveJob(item)
  const isAdding = Boolean(activeJob) || discState.pendingAcquire.has(item.acquireId)
  const onWatch = () => {
    if (libEntry && playable(libEntry)) { play(libEntry); return }
    openDiscoverWatch(item.url, item)
  }
  const thumb = h('div', {
    class: 'disc-thumb',
    role: 'button',
    tabindex: '0',
    'aria-label': (item.audioOnly ? 'Play ' : 'Watch ') + item.title,
    onclick: onWatch,
    onkeydown: ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); onWatch() } }
  },
    h('span', { class: 'yt-ph' }),
    h('span', { class: 'disc-badge-src' }, discSourceName(item.source)),
    item.duration > 0 ? h('span', { class: 'disc-badge-dur' }, duration(item.duration)) : null)
  discAttachThumb(thumb, item.thumbnail)

  const metaParts = [item.creatorName]
  if (item.publishedAt > 0) metaParts.push(sinceWords(item.publishedAt))

  let watchBtn = null
  let mainBtn
  if (inLib) {
    mainBtn = h('button', {
      class: 'btn in-lib',
      type: 'button',
      'data-fk': 'disc-act-' + item.id,
      title: 'Play from your library',
      onclick: onWatch
    }, 'In library')
  } else {
    watchBtn = h('button', {
      class: 'btn primary',
      type: 'button',
      'data-fk': 'disc-watch-' + item.id,
      onclick: onWatch
    }, item.audioOnly ? 'Play' : 'Watch')
    if (isAdding) {
      mainBtn = h('button', { class: 'btn', type: 'button', disabled: true, 'data-fk': 'disc-act-' + item.id }, 'Adding…')
    } else {
      mainBtn = h('button', {
        class: 'btn',
        type: 'button',
        'data-fk': 'disc-act-' + item.id,
        onclick: e => acquireDiscoverItem(item, false, e.currentTarget)
      }, 'Add to PearTube')
    }
  }

  let audioBtn = null
  if (!item.audioOnly && !inLib && !isAdding) {
    audioBtn = h('button', {
      class: 'btn quiet',
      type: 'button',
      'data-fk': 'disc-aud-' + item.id,
      title: 'Save audio only to Listen',
      onclick: e => acquireDiscoverItem(item, true, e.currentTarget)
    }, 'Audio')
  }

  return h('article', { class: 'disc-card' },
    thumb,
    h('div', { class: 'disc-body' },
      h('div', { class: 'disc-title', title: item.title, onclick: onWatch }, item.title),
      h('div', { class: 'disc-meta' }, metaParts.filter(Boolean).join(' · '))),
    h('div', { class: 'disc-acts' }, watchBtn, mainBtn, audioBtn))
}

function discItemState (it) {
  if (discEntryInLibrary(it)) return 'lib'
  if (discActiveJob(it) || discState.pendingAcquire.has(it.acquireId)) return 'add'
  return 'new'
}

let discoverV2Shown = ''
let discWaitShown = ''
function renderDiscoverV2 (force) {
  const isBrowse = discState.mode === 'browse'
  // The follow list, and the marks of it in topic results, stay off the page until the first word on the vault.
  const known = vaultKnown()
  const marked = c => Boolean(known && c.followed)
  const creators = known ? discState.creators : []
  const rawItems = isBrowse ? discState.browseItems : discState.feedItems
  const visibleItems = rawItems.filter(item => {
    if (discState.filterSource && item.source !== discState.filterSource) return false
    if (!isBrowse && discState.filterCreator && item.creatorId !== discState.filterCreator) return false
    return true
  })
  const errors = isBrowse ? discState.browseErrors : known ? discState.feedErrors : []
  const itemStates = visibleItems.map(it => it.id + ':' + discItemState(it))
  const sig = JSON.stringify([
    known, Boolean(vaultError), needsToken,
    discState.loaded, discState.loadingCreators, discState.unavailable,
    discState.mode, discState.browseQuery, discState.browseLoading, discState.feedLoading,
    discState.filterSource, discState.filterCreator,
    creators.map(c => c.id + ':' + c.name),
    discState.browseCreators.map(c => c.id + ':' + (c.followed ? '1' : '0')),
    errors.map(discErrorText),
    itemStates
  ])
  if (!force && sig === discoverV2Shown) return
  discoverV2Shown = sig

  $('discFollowInput').disabled = discState.unavailable
  $('discFollowBtn').disabled = discState.unavailable
  if ($('discFollowToggle')) $('discFollowToggle').disabled = discState.unavailable

  redrawKeepingFocus($('discTopics'), [
    h('span', { class: 'disc-topics-label' }, 'Topics'),
    ...DISC_TOPICS.map(topic => h('button', {
      class: 'chip',
      type: 'button',
      'data-fk': 'disc-topic-' + topic,
      'aria-pressed': String(isBrowse && discState.browseQuery === topic),
      disabled: discState.unavailable,
      onclick: () => browseDiscoverTopic(topic)
    }, topic))
  ])

  const creatorRow = $('discCreators')
  discThumbsLetGo(creatorRow)
  const creatorEls = []
  if (creators.length) {
    creatorEls.push(h('button', {
      class: 'chip',
      type: 'button',
      'data-fk': 'disc-creator-all',
      'aria-pressed': String(!isBrowse && !discState.filterCreator),
      onclick: () => {
        discState.mode = 'feed'
        discState.browseQuery = ''
        discState.filterCreator = ''
        loadDiscoverFeed(false)
      }
    }, 'All creators'))
    for (const c of creators) {
      const active = !isBrowse && discState.filterCreator === c.id
      const selectBtn = h('button', {
        class: 'disc-creator-btn',
        type: 'button',
        'data-fk': 'disc-creator-' + c.id,
        'aria-pressed': String(active),
        onclick: () => {
          discState.mode = 'feed'
          discState.browseQuery = ''
          discState.filterCreator = active ? '' : c.id
          loadDiscoverFeed(false)
        }
      },
        discAvatarEl(c.name, c.avatar),
        h('span', { class: 'disc-creator-name' }, c.name),
        h('span', { class: 'disc-creator-src' }, discSourceName(c.source)))
      const unfollowBtn = h('button', {
        class: 'disc-creator-x',
        type: 'button',
        'data-fk': 'disc-unfollow-' + c.id,
        'aria-label': 'Unfollow ' + c.name,
        title: 'Unfollow ' + c.name,
        onclick: e => { e.stopPropagation(); unfollowDiscoverCreator(c, e.currentTarget) }
      }, '×')
      creatorEls.push(h('span', { class: 'disc-creator', 'data-active': String(active) }, selectBtn, unfollowBtn))
    }
    creatorEls.push(h('button', {
      class: 'btn quiet',
      type: 'button',
      id: 'discRefresh',
      'data-fk': 'disc-refresh',
      disabled: discState.feedLoading,
      onclick: () => {
        discState.mode = 'feed'
        discState.browseQuery = ''
        loadDiscoverFeed(true)
      }
    }, discState.feedLoading ? 'Refreshing…' : 'Refresh'))
  }
  creatorRow.hidden = !creatorEls.length
  redrawKeepingFocus(creatorRow, creatorEls)

  const srcRow = $('discSources')
  const showFilterSources = !discState.unavailable && (creators.length > 0 || isBrowse)
  const showSources = !discState.unavailable
  srcRow.hidden = !showSources
  if (showSources) {
    const srcButtons = showFilterSources ? DISC_SOURCES.map(([val, label]) => h('button', {
      class: 'chip',
      type: 'button',
      'data-fk': 'disc-src-' + (val || 'all'),
      'aria-pressed': String(discState.filterSource === val),
      onclick: () => {
        discState.filterSource = val
        if (discState.mode === 'feed') loadDiscoverFeed(false)
        else renderDiscoverV2(true)
      }
    }, label)) : []
    srcButtons.push(h('button', {
      class: 'chip',
      type: 'button',
      'data-fk': 'disc-src-soulseek',
      onclick: () => {
        if (sourceState('soulseek')?.state === 'off') setSourceOff('soulseek', false)
        goPlace('#search', () => { renderSourcesStatus(); $('srcInput').focus() })
      }
    }, 'Search Soulseek'))
    redrawKeepingFocus(srcRow, srcButtons)
  }

  const browseBar = $('discBrowseBar')
  browseBar.hidden = !isBrowse
  $('discBrowseTitle').textContent = isBrowse ? 'Topic: ' + discState.browseQuery : ''

  const bcBox = $('discBrowseCreators')
  discThumbsLetGo(bcBox)
  const bCreators = isBrowse ? discState.browseCreators.filter(c => !discState.filterSource || c.source === discState.filterSource) : []
  bcBox.hidden = !bCreators.length
  if (bCreators.length) {
    redrawKeepingFocus(bcBox, bCreators.map(c => h('div', { class: 'disc-bcreator' },
      discAvatarEl(c.name, c.avatar),
      h('div', { class: 'info' },
        h('div', { class: 'name', title: c.name }, c.name),
        h('div', { class: 'meta' }, discSourceName(c.source))),
      h('button', {
        class: marked(c) ? 'btn quiet' : 'btn',
        type: 'button',
        disabled: !known || marked(c),
        'data-fk': 'disc-bfollow-' + c.id,
        onclick: e => followDiscoverCreator({ source: c.source, url: c.url, name: c.name, channelId: c.channelId, handle: c.handle }, e.currentTarget)
      }, marked(c) ? 'Following' : 'Follow'))))
  } else {
    bcBox.replaceChildren()
  }

  const errBox = $('discErrors')
  const errLines = errors.map(discErrorText).filter(Boolean)
  errBox.hidden = !errLines.length
  errBox.textContent = errLines.length ? 'Some sources could not be reached: ' + errLines.join(' · ') : ''

  const gridWrap = $('discFeedGrid')
  const loading = isBrowse ? discState.browseLoading : known ? discState.feedLoading || discState.loadingCreators : !vaultError && !needsToken
  const wait = discState.unavailable || !loading ? '' : isBrowse ? 'Browsing ' + discState.browseQuery + '…' : 'Loading creator drops…'
  if (wait && wait === discWaitShown) return
  discWaitShown = wait
  discThumbsLetGo(gridWrap)
  if (discState.unavailable) {
    gridWrap.replaceChildren(h('p', { class: 'disc-empty' }, 'Creator discovery is not available on this peer.'))
    return
  }
  if (wait) {
    gridWrap.replaceChildren(h('div', { class: 'slsk-wait' }, h('span', { class: 'slsk-spin', 'aria-hidden': 'true' }), wait))
    return
  }
  if (!isBrowse && !known) {
    gridWrap.replaceChildren(h('p', { class: 'disc-empty' }, discUnknown()))
    return
  }
  if (!isBrowse && vaultLocked()) {
    gridWrap.replaceChildren(h('p', { class: 'disc-empty' }, DISC_LOCKED), h('div', { class: 'row', style: 'margin-top:12px' },
      h('button', { class: 'btn', type: 'button', onclick: () => goPlace('#channels', () => $('vaultCard').scrollIntoView({ block: 'center' })) }, 'Open Channels')))
    return
  }
  if (!isBrowse && !creators.length) {
    gridWrap.replaceChildren(h('p', { class: 'disc-empty' }, 'Pick a topic above or use Follow creator.'))
    return
  }
  if (!visibleItems.length) {
    const emptyText = isBrowse ? 'No results matched this filter.' : 'No creator drops found for this filter.'
    gridWrap.replaceChildren(h('p', { class: 'disc-empty' }, emptyText))
    return
  }
  redrawKeepingFocus(gridWrap, [h('div', { class: 'disc-grid' }, ...visibleItems.map(discCardEl))])
}

function setDiscFollowOpen (open) {
  const wrap = $('discFollowWrap')
  const toggle = $('discFollowToggle')
  if (!wrap || !toggle) return
  wrap.hidden = !open
  toggle.setAttribute('aria-expanded', String(open))
  if (open) {
    if (tab !== 'discover') goPlace('#discover', () => $('discFollowInput').focus())
    else $('discFollowInput').focus()
  }
}
if ($('discFollowToggle')) {
  $('discFollowToggle').onclick = () => setDiscFollowOpen($('discFollowWrap').hidden)
}
$('discFollowInput').addEventListener('keydown', ev => {
  if (ev.key === 'Escape' && !$('discFollowInput').value.trim()) {
    setDiscFollowOpen(false)
    if ($('discFollowToggle')) $('discFollowToggle').focus()
  }
})
$('discFollowForm').onsubmit = async ev => {
  ev.preventDefault()
  const raw = $('discFollowInput').value.trim()
  if (!raw) {
    say('discFollowMsg', 'Paste a YouTube @handle, SoundCloud artist, or Rumble channel link.', true)
    return
  }
  say('discFollowMsg', '')
  await followDiscoverCreator({ url: raw }, $('discFollowBtn'), 'discFollowMsg')
  if (!$('discFollowMsg').classList.contains('err')) $('discFollowInput').value = ''
}
$('discBackFeed').onclick = () => {
  discState.mode = 'feed'
  discState.browseQuery = ''
  if (discState.feedDirty) {
    discState.feedDirty = false
    loadDiscoverFeed(false)
  } else {
    renderDiscoverV2(true)
  }
}

// Discover may have stayed empty after a lock this page never saw (see askEmptyAgain): opening it again asks again.
function discoverOpened () {
  if (!S.vault || !S.vault.configured || vaultLocked() || !discState.loaded || discState.feedLoading) return
  if (!discState.feedItems.length && !discState.feedErrors.length) reloadDiscover()
}
let discoverShown = ''
function renderDiscover () {
  // Beside the list, not after it: the first drawing waits for both.
  if (!vaultKnown() && !needsToken && !vaultRead && !vaultPause) readVault()
  if (!discState.loaded && !discState.loadingCreators && !discState.unavailable) loadDiscoverInitial()
  renderDiscoverV2(false)
  const shelves = visitedShelves()
  const artists = artistList(libraryTiles().filter(t => t.kind === 'album')).filter(a => a.name !== 'Unknown artist')
    .sort((a, b) => b.albums.length - a.albums.length || a.name.localeCompare(b.name)).slice(0, 24)
  const sig = JSON.stringify([S.loaded, shelves.map(s => [s.user, s.folders, sinceWords(s.at)]), artists.map(a => a.name)])
  if (sig === discoverShown) return
  discoverShown = sig
  redrawKeepingFocus($('discShelves'), shelves.length
    ? shelves.map(s => h('a', { class: 'person', 'data-fk': 'shelf-' + s.user, href: '#shelf/' + encodeURIComponent(s.user), style: '--hue:' + hueOf(s.user) },
      h('span', { class: 'who', 'aria-hidden': 'true' }, [...s.user][0].toUpperCase()),
      h('span', { class: 'text' }, h('strong', null, s.user), h('small', null, [Number.isFinite(s.folders) ? plural(s.folders, 'folder', 'folders') : '', sinceWords(s.at)].filter(Boolean).join(' · ')))))
    : [h('p', { class: 'meta' }, 'A Soulseek shelf you open from Search shows here.')])
  redrawKeepingFocus($('discArtists'), artists.length
    ? artists.map(a => h('button', { class: 'chip', 'data-fk': 'artist-' + a.name, onclick: () => goPlace('#search/' + encodeURIComponent(a.name), () => $('srcForm').requestSubmit()) }, a.name))
    : [h('p', { class: 'meta' }, S.loaded ? 'Artists show here once the library has music.' : 'Loading your artists…')])
}
$('discAsk').onclick = () => {
  if (shownEl($('srcInput'))) $('srcInput').focus()
  goPlace('#search', () => $('srcInput').focus())
}

// ---- Progress: one card per album being added from a source, redrawn every second from /v1/jobs while any is
// active. A queue place is the peer saying yes, later, so it reads as a place in line, never as a stall; only a minute
// of silence with no place is a warning. A YouTube save has no size until it is done, so it counts tracks, never a
// percentage. A failure shows the relay's own reason, plus the port fix when this session has evidence peers cannot
// reach the relay (inbound failures and no transfer yet), or a plain line for YouTube's known refusals.
function srcActive (j) { return SOURCE_NAMES.has(j.plugin) && MIRROR_ACTIVE.has(j.status) }
const slskFor = ms => ms < 90_000 ? Math.round(ms / 1000) + ' s' : Math.round(ms / 60_000) + ' min'
const slskPct = j => j.total ? Math.min(j.status === 'done' ? 100 : 99, Math.floor((j.bytes || 0) / j.total * 100)) : null
const isPageSource = j => j.plugin === 'youtube' || j.plugin === 'soundcloud' || j.plugin === 'rumble'
// What a job is doing: a sentence for its card and a word or two for the button that started it.
const jobState = j => isPageSource(j) ? ytJobState(j) : slskJobState(j)
function ytJobState (j) {
  const n = j.fileCount || 1
  const skipped = (j.skipped || []).length
  const label = sourceLabel(j.plugin)
  const isVideo = j.plugin === 'rumble' && !j.audio
  const unit = isVideo ? ['video', 'videos'] : ['track', 'tracks']
  const what = j.plugin === 'youtube' ? YT_LABEL : j.plugin === 'soundcloud' ? SC_LABEL : ''
  if (j.status === 'done' && skipped) return { tone: 'warn', text: 'Saved ' + (n - skipped) + ' of ' + plural(n, unit[0], unit[1]), short: 'Saved ' + (n - skipped) + ' of ' + n }
  if (j.status === 'done') return { tone: 'ok', text: 'Saved · ' + plural(n, unit[0], unit[1]) + ' · ' + size(j.size || j.bytes || 0), ...(what ? { what } : {}), short: 'Saved' }
  if (j.status === 'failed') return { tone: 'bad', text: 'Failed', short: 'Failed' }
  if (j.status === 'cancelled') return { tone: '', text: 'Cancelled', short: 'Cancelled' }
  if (j.status === 'announcing') return j.phase === 'waiting' ? { tone: '', text: 'Waiting for another import to finish', short: 'Waiting' } : { tone: '', text: 'Adding to your library', short: 'Adding' }
  if (j.status === 'transferring') return n > 1 ? { tone: '', text: 'Downloading ' + unit[0] + ' ' + j.fileIndex + ' of ' + n + ' from ' + label, short: 'Track ' + j.fileIndex + ' of ' + n } : { tone: '', text: 'Downloading from ' + label, short: 'Saving' }
  return { tone: '', text: 'Waiting to start', short: 'Waiting' }
}
function slskJobState (j) {
  const pct = slskPct(j)
  if (j.status === 'done') return { tone: 'ok', text: 'Saved · ' + plural(j.fileCount || 1, 'track', 'tracks') + ' · ' + size(j.size || j.bytes || 0), short: 'Saved' }
  if (j.status === 'failed') return { tone: 'bad', text: 'Failed', short: 'Failed' }
  if (j.status === 'cancelled') return { tone: '', text: 'Cancelled', short: 'Cancelled' }
  if (j.status === 'announcing') return j.phase === 'waiting' ? { tone: '', text: 'Waiting for another import to finish', short: 'Waiting' } : { tone: '', text: 'Adding to your library', short: 'Adding' }
  if (j.status === 'transferring') return { tone: '', text: 'Downloading from ' + j.peer + (pct != null ? ' · ' + pct + '%' : ''), short: pct != null ? pct + '%' : 'Downloading' }
  if (j.phase === 'retrying') return { tone: 'warn', text: j.note || 'Connection paused — retrying…', short: 'Retrying' }
  if (j.phase === 'connecting') return { tone: '', text: 'Connecting to ' + j.peer, short: 'Connecting' }
  if (j.queuePlace > 0) return { tone: '', text: 'Queued at ' + j.queuePlace + ' on ' + j.peer, short: 'Queued at ' + j.queuePlace }
  if (j.queuePlace === 0) return { tone: '', text: 'Next in line on ' + j.peer, short: 'Next in line' }
  if (j.idleMs > 60_000) return { tone: 'warn', text: 'No answer from ' + j.peer + ' for ' + slskFor(j.idleMs), short: 'No answer' }
  return { tone: '', text: 'Asking ' + j.peer + ' to send', short: 'Asking' }
}
// The amount line: bytes of the whole album, the speed while bytes move, and how long nothing has changed.
function slskAmount (j) {
  const got = j.total ? size(j.bytes || 0) + ' of ' + size(j.total) : j.bytes ? size(j.bytes) + ' so far' : ''
  const quiet = j.idleMs > 15_000 ? slskFor(j.idleMs) : ''
  const note = j.status === 'transferring' ? (quiet ? 'no data for ' + quiet : j.speed > 0 ? rate(j.speed) : '')
    : j.phase === 'connecting' ? 'waiting for it to reach port ' + j.listenPort
      : j.queuePlace != null && quiet ? 'waiting ' + quiet : ''
  return [got, note].filter(Boolean).join(' · ')
}
const slskPortFix = n => ['Publish port ' + n + ' (', h('code', null, '-p ' + n + ':' + n), ') and forward it on your router.']
// The album or video a finished job added: by the files it saved, else by the release or entry id.
const jobAlbumEntry = j => (j.sha256s && j.sha256s.length ? S.entries.find(e => j.sha256s.includes(e.sha256)) : null) ||
  (isPageSource(j) && j.id ? S.entries.find(e => e.seriesKey === j.id || e.id === j.id) : null) || null
// Progress a reader can trust: bytes of a known total (Soulseek), else tracks done of tracks asked (page sources).
function jobProgress (j) {
  // Waiting for another import: everything is downloaded but nothing is in the library yet, so no amount is shown.
  if (j.status === 'announcing' && j.phase === 'waiting') return h('div', { class: 'bar-track indef wait', role: 'progressbar', 'aria-valuetext': 'Waiting' }, h('div'))
  if (!isPageSource(j)) {
    return h('div', { class: 'bar-track' + (j.status === 'transferring' || j.status === 'announcing' ? '' : ' wait') }, h('div', { style: 'width:' + (j.status === 'announcing' ? 100 : slskPct(j) || 0) + '%' }))
  }
  const n = j.fileCount || 1
  const doneN = j.status === 'announcing' ? n : j.status === 'transferring' ? (j.fileIndex || 1) - 1 : 0
  const text = plural(doneN, 'track', 'tracks') + ' of ' + n + ' saved'
  if (n === 1) {
    return j.status === 'announcing'
      ? h('div', { class: 'bar-track', role: 'progressbar', 'aria-valuetext': 'Adding' }, h('div', { style: 'width:100%' }))
      : h('div', { class: 'bar-track indef' + (j.status === 'queued' ? ' wait' : ''), role: 'progressbar', 'aria-valuetext': j.status === 'queued' ? 'Waiting' : 'Downloading' }, h('div'))
  }
  const aria = { role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': String(n), 'aria-valuenow': String(doneN), 'aria-valuetext': text }
  if (n > 30) return h('div', { class: 'bar-track', ...aria }, h('div', { style: 'width:' + Math.round(doneN / n * 100) + '%' }))
  return h('div', { class: 'bar-steps', ...aria }, Array.from({ length: n }, (_, i) => h('i', { class: i < doneN ? 'done' : i === doneN && j.status === 'transferring' ? 'now' : '' })))
}
// What went wrong, as a sentence the owner can act on, from YouTube's or the relay's own words (kept as detail).
// Whole words and phrases only: "age" inside "storage" or "webpage" is no age gate. The order matters: YouTube says
// "Video unavailable" before a country block too.
const YT_FAIL_HINTS = [
  [/refusing downloads|\\bbot check\\b|not a bot/i, 'YouTube blocks saves from this relay’s network. Try later, or from another network.'],
  [/\\bcountry\\b|not available in your|geo[- ]?restrict/i, 'This video is blocked where the relay is. Pick another upload.'],
  [/confirm your age|\\bage[- ](restricted|gated?)\\b|inappropriate for some users/i, 'This video is age-restricted, which needs an account. Pick another upload.'],
  [/\\bprivate video\\b|\\bvideo is private\\b|\\bmembers[- ]only\\b|join this channel|\\bremoved\\b|no longer available|video unavailable|\\bterminated\\b|does not exist/i, 'This video is private or was removed. Pick another upload.'],
  [/already holds/i, 'The album folder already holds other files. Change the album name or year.'],
  [/\\bstalled\\b|timed out|\\btimeout\\b|ETIMEDOUT/i, 'YouTube stopped sending. Try again.']
]
const ytFailHint = error => ((YT_FAIL_HINTS.find(([re]) => re.test(String(error || ''))) || [])[1]) || ''
// The provider's or relay's own words, one press away under the sentence.
const ytWhy = (lines, fk) => h('details', { class: 'meta why' }, h('summary', { 'data-fk': fk || null }, 'Details'), lines.map(t => h('div', { class: 'wrap' }, t)))
function ytSayFail (id, error) {
  const hint = ytFailHint(error)
  say(id, hint || error, true)
  if (hint) $(id).append(ytWhy([error]))
}
// The song a one-track save is of, from its file name ("04 - Revenga.m4a"): such a card names the song, not just
// the album it went into.
const ytJobSong = j => (j.plugin === 'youtube' || j.plugin === 'soundcloud' || (j.plugin === 'rumble' && j.audio)) && j.fileCount === 1 && j.file ? j.file.replace(/^[0-9]+ - /, '').replace(/[.][a-z0-9]{2,4}$/i, '') : ''
function srcJobItem (j) {
  const yt = isPageSource(j)
  const st = jobState(j)
  const active = MIRROR_ACTIVE.has(j.status)
  const p = plugin('soulseek')
  const unreachable = !yt && p.inboundFailures > 0 && p.transfersOk === 0
  const album = j.status === 'done' ? jobAlbumEntry(j) : null
  const openLabel = j.plugin === 'rumble' && !j.audio ? 'Open video' : 'Open album'
  const song = ytJobSong(j)
  const track = yt ? (song ? '' : j.file || '') : [j.fileCount > 1 ? 'Track ' + j.fileIndex + ' of ' + j.fileCount : '', j.file].filter(Boolean).join(' · ')
  const skipped = yt && j.status === 'done' ? j.skipped || [] : []
  const hinted = skipped.filter(s => ytFailHint(s.error))
  const failHint = j.status === 'failed' && yt ? ytFailHint(j.error) : ''
  const btn = (label, fn) => h('button', { class: 'btn' + (label === openLabel ? '' : ' quiet'), 'data-fk': j.jobId + ':' + label, onclick: fn }, label)
  return h('div', { class: 'item job src-job', 'data-job': j.jobId, 'data-status': j.status },
    h('div', { class: 'info' },
      h('div', { class: 'name', tabindex: '-1' }, song && song !== j.title ? song + ' — ' + j.title : j.title || 'Album'),
      h('div', { class: 'slsk-state' + (st.tone ? ' ' + st.tone : '') }, st.text, st.what ? h('span', { class: 'what' }, ' · ' + st.what) : null),
      active && track ? h('div', { class: 'meta wrap' }, track) : null,
      active && slskAmount(j) ? h('div', { class: 'meta slsk-amount' }, slskAmount(j)) : null,
      active ? jobProgress(j) : null,
      skipped.map(s => h('div', { class: 'meta wrap' }, 'Not saved: ' + s.title + (ytFailHint(s.error) ? '. ' + ytFailHint(s.error) : s.error ? ' (' + s.error + ')' : ''))),
      hinted.length ? ytWhy(hinted.map(s => s.title + ': ' + s.error), j.jobId + ':why') : null,
      j.status === 'done' && j.note && !skipped.length ? h('div', { class: 'meta wrap' }, j.note) : null,
      j.status === 'failed' && j.error ? h('div', { class: 'meta err wrap slsk-error' }, failHint || j.error) : null,
      failHint ? ytWhy([j.error], j.jobId + ':why') : null,
      j.status === 'failed' && unreachable ? h('div', { class: 'meta wrap slsk-fix' }, ...slskPortFix(p.listenPort || p.listenPortSetting || j.listenPort)) : null),
    h('div', { class: 'acts' },
      album ? btn(openLabel, () => { const t = tileOf(album); if (t) openDetail(t.key) }) : null,
      j.status === 'failed' && j.retryable ? btn('Retry', e => act(e.currentTarget, async () => { await api('/v1/jobs/' + j.jobId + '/retry', { method: 'POST' }); refresh() })) : null,
      // Once a job's own import runs there is nothing left to cancel, so no button offers it.
      active && j.status === 'announcing' && j.phase !== 'waiting' ? null : btn(active ? 'Cancel' : 'Dismiss', e => act(e.currentTarget, async () => { await api('/v1/jobs/' + j.jobId, { method: 'DELETE' }); refresh() }))))
}
// A button that started a job follows it; "s:" Soulseek, "y:" YouTube, "c:" SoundCloud, "r:" Rumble. A job that
// failed, was cancelled, or left the list (dismissed, or trimmed by the relay) gives the button back.
function srcSyncButton (b) {
  const key = b.dataset.srcKey
  const started = key.startsWith('y:') ? ytStarted : key.startsWith('c:') ? scStarted : key.startsWith('r:') ? rmbStarted : slskStarted
  const was = started.get(key.slice(2))
  if (!was) return
  const j = S.jobs.find(x => x.jobId === was.id)
  if (j ? j.status === 'failed' || j.status === 'cancelled' : S.jobsAsked > was.at) {
    started.delete(key.slice(2))
    b.textContent = b.dataset.label
    b.disabled = b.hasAttribute('data-none')
    b.title = b.disabled ? 'Nothing selected in this folder.' : ''
    return
  }
  b.textContent = j ? jobState(j).short : key.startsWith('s:') ? 'Saving' : 'Waiting'
  b.disabled = true
  b.title = 'This save is shown above while it runs.'
}
function renderSrcJobs () {
  const box = $('srcJobs')
  // Focus survives the once-a-second redraw: a card's button, or the name a new save moved focus to. It comes back
  // without scrolling: a plain focus() pulled the page back to the card every second while the owner scrolled away.
  const at = box.contains(document.activeElement) ? document.activeElement : null
  const fk = at ? at.dataset.fk || (at.classList.contains('name') ? 'name:' + at.closest('[data-job]').dataset.job : '') : ''
  const recent = Date.now() - 3600_000
  const jobs = S.jobs.filter(j => SOURCE_NAMES.has(j.plugin) && (j.status !== 'done' || j.created > recent))
    .sort((a, b) => MIRROR_ACTIVE.has(b.status) - MIRROR_ACTIVE.has(a.status) || b.created - a.created).slice(0, 5)
  box.hidden = !jobs.length
  // Opened details stay open too.
  const opened = new Set([...box.querySelectorAll('details[open]')].map(d => d.closest('[data-job]').dataset.job))
  box.replaceChildren(...jobs.map(srcJobItem))
  for (const d of box.querySelectorAll('details')) d.open = opened.has(d.closest('[data-job]').dataset.job)
  const again = fk && (fk.startsWith('name:') ? box.querySelector('[data-job="' + fk.slice(5) + '"] .name') : [...box.querySelectorAll('[data-fk]')].find(b => b.dataset.fk === fk))
  if (again) again.focus({ preventScroll: true })
  for (const b of document.querySelectorAll('button[data-src-key]')) srcSyncButton(b)
}
function renderMirrors () {
  renderPills()
  if (tab === 'search') renderSourcesStatus()
}
// Cheap and independent of the full refresh, which holds still while a film plays. When the last mirror ends, one
// full refresh loads the new album's tracks so its card can open it.
let slskPolling = false
async function pollMirrors () {
  if (slskPolling) return
  slskPolling = true
  let failed = false
  try {
    while (S.jobs.some(srcActive)) {
      await new Promise(resolve => setTimeout(resolve, 1000))
      const asked = Date.now()
      try { S.jobs = (await api('/v1/jobs')).jobs || []; S.jobsAsked = asked } catch { failed = true; break }
      noticeJobs(false)
      if (!pressing) renderMirrors()
    }
  } finally { slskPolling = false }
  if (!failed) refresh()
}

// The port peers send files to. The relay cannot test its own public port, so the strong warning waits for evidence:
// a peer that could not reach it, or a mirror that has waited a minute with no answer at all.
function slskPortNote (p) {
  if (!p.configured || p.status === 'unavailable' || p.listenPortSetting == null) return null
  const port = p.listenPort == null ? p.listenPortSetting : p.listenPort
  const fix = n => [' Publish it (', h('code', null, '-p ' + n + ':' + n), ') and forward it on your router.']
  if (p.listenPortSetting === 0) return { alert: true, kids: ['Soulseek picks a new port each start' + (port ? ' (now ' + port + ')' : '') + ', which cannot be published, so peers cannot send you files. Set a Listen port in Settings.'] }
  if (port === 0) return { alert: true, kids: ['Soulseek could not open port ' + p.listenPortSetting + ' on this relay. Pick a free Listen port in Settings.'] }
  const stalled = S.jobs.some(j => j.plugin === 'soulseek' && j.status === 'queued' && !j.bytes && j.queuePlace == null && j.idleMs > 60_000)
  if ((p.inboundFailures && !p.transfersOk) || stalled) {
    return { alert: true, kids: ['Peers cannot reach this relay, so downloads never start. Soulseek listens on port ' + port + '.', ...fix(port)] }
  }
  return { alert: false, kids: ['Peers send files to this relay on port ' + port + '; keep it reachable.'] }
}
function renderSourcesStatus () {
  renderSourceChips()
  const note = slskPortNote(plugin('soulseek'))
  $('slskPort').hidden = !note
  $('slskPort').classList.toggle('alert', Boolean(note && note.alert))
  $('slskPort').replaceChildren(...(note ? note.kids : []))
  renderSrcJobs()
}
// ==== end Sources ====

// ---- Library: a title, an album and an artist are places of their own. This opens one from anywhere — a tile, the
// music bar, a finished job — without the caller having to know which kind it is.
let detailArg = null
let detailSeason = null
function openDetail (key, season = null) {
  const t = libraryTiles().find(x => x.key === key)
  detailArg = key
  detailSeason = season
  goPlace((t && t.kind === 'album' ? '#album/' : '#title/') + encodeURIComponent(key))
}
// Play on a TV: this browser, the TVs, and the way to pair one, from a film's page, its file rows and the player.
function castButton (e) {
  if (!S.cast && !S.chromecast) return null
  return h('button', { class: 'btn', 'aria-haspopup': 'dialog', onclick: ev => tvMenu(ev.currentTarget, e) }, 'Play on a TV')
}
function tvMenu (opener, e) {
  const here = Boolean(player && playerEntry === e)
  const items = [h('button', { class: 'mi', 'aria-current': here ? 'true' : null, onclick: () => { if (!here) play(e) } }, 'This browser')]
  for (const tv of tvList()) {
    const st = tvState(tv)
    items.push(h('button', { class: 'mi', disabled: !st.ok, title: st.why || null, onclick: () => castTo(tv, e) }, h('span', { class: 'grow' }, tv.name || 'TV'), h('small', { class: 'meta' }, st.word)))
  }
  const ccs = ccList()
  if (ccs.length) {
    items.push(h('hr'))
    for (const dev of ccs) {
      const pName = (dev.profile && dev.profile.name) || dev.model || 'Chromecast'
      items.push(h('button', { class: 'mi', onclick: () => castToChromecast(dev, e, opener) }, h('span', { class: 'grow' }, dev.name || dev.host), h('small', { class: 'meta' }, pName)))
    }
  }
  items.push(h('hr'), h('button', { class: 'mi', onclick: () => openTvs(opener) }, 'Cast to TV / Pair a TV…'))
  return openMenu(opener, 'Play on a TV', items)
}
async function castTo (tv, e) {
  const fromHere = Boolean(player && playerEntry === e)
  const startPositionMs = fromHere ? Math.max(0, Math.round(currentMediaTime() * 1000)) : 0
  try {
    const body = { receiverId: tv.id, key: e.key }
    if (startPositionMs > 0) body.startPositionMs = startPositionMs
    await api('/v1/cast/play', { body })
    if (fromHere) closePlayer()
    toast(startPositionMs > 0 ? ('Playing on ' + (tv.name || 'the TV') + ' · ' + fmtClock(startPositionMs / 1000)) : ('Playing on ' + (tv.name || 'the TV')))
  } catch (err) {
    toast((tv.name || 'The TV') + ' is not reachable: ' + err.message)
  }
  loadCast()
}
async function castToChromecast (dev, e, opener) {
  S.chromecast.failClosed = null
  const body = { deviceId: dev.id, title: (e && e.title) || 'PearTube Stream' }
  if (e && e.key) body.key = e.key
  else if (e && (e.webpageUrl || e.url || e.streamUrl)) body.url = e.webpageUrl || e.url || e.streamUrl
  try {
    await api('/v1/chromecast/play', { body })
    if (player && playerEntry === e) closePlayer()
    toast('Casting to ' + (dev.name || dev.host))
    loadChromecast()
  } catch (err) {
    const d = err && err.data
    if (err.status === 422 || (d && d.error === 'not playable on this device')) {
      S.chromecast.failClosed = {
        deviceName: dev.name || dev.host,
        profile: (d && d.profile) || dev.profile || null,
        error: (d && d.error) || err.message || 'not playable on this device',
        formats: (d && Array.isArray(d.formats)) ? d.formats : []
      }
      toast((dev.name || 'Chromecast') + ': ' + S.chromecast.failClosed.error)
      openTvs(opener)
    } else {
      toast((dev.name || 'Chromecast') + ': ' + err.message)
    }
    loadChromecast()
  }
}
const resumeAtFor = e => {
  const w = watchStore[watchId(e)]
  return w && w.dur > 0 && w.at / w.dur < 0.95 ? w.at : 0
}
function isMovieEntry (e) {
  if (!e) return false
  if (typeof e.id === 'string' && /^imdb:tt[0-9]+$/i.test(e.id)) return true
  const tiles = libraryTiles()
  return Boolean(tiles.find(t => t.kind === 'movie' && t.items.some(i => i.e.key === e.key || (e.id && i.e.id === e.id))))
}
function findShowTileForEntry (e) {
  if (!e) return null
  const tiles = libraryTiles()
  const byItem = tiles.find(t => t.kind === 'show' && t.items.some(i => i.e.key === e.key || (e.id && i.e.id === e.id)))
  if (byItem) return byItem
  const m = typeof e.id === 'string' ? /^imdb:(tt[0-9]+)/i.exec(e.id) : null
  if (m) return tiles.find(t => t.kind === 'show' && t.imdb && t.imdb.toLowerCase() === m[1].toLowerCase()) || null
  return null
}
function isSeriesEpisodeEntry (e) {
  if (!e || e.music) return false
  if (typeof e.id === 'string' && /^imdb:tt[0-9]+:s[0-9]+e[0-9]+/i.test(e.id)) return true
  return e.season != null && e.episode != null
}
function startClipQueue (e, startAt, savedOnly) {
  const clipTiles = libraryTiles().filter(t => t.kind === 'video' && (!savedOnly || heldHere(t)))
  const curIdx = clipTiles.findIndex(t => t.items.some(i => i.e.key === e.key || (e.id && i.e.id === e.id)))
  if (curIdx < 0) return false
  const rotated = [...clipTiles.slice(curIdx + 1), ...clipTiles.slice(0, curIdx)]
  const nextItems = []
  for (const t of rotated) {
    const it = t.items.find(i => playable(i.e) && (!savedOnly || rowHeldBytes(i) > 0))
    if (!it) continue
    if (it.e.key === e.key || (e.id && it.e.id === e.id)) continue
    if (isEpisodeWatched(it.e)) continue
    nextItems.push(videoEntry(it.e, t.title, 'Clip', savedOnly))
    if (nextItems.length >= 49) break
  }
  if (!nextItems.length && !savedOnly) return false
  const curTile = clipTiles[curIdx]
  const list = [videoEntry(e, curTile?.title, 'Clip', savedOnly), ...nextItems]
  startVideoQueue(list, 0, { shuffle: false, label: 'Clips', at: startAt == null ? null : startAt })
  return true
}
function matchesVideoScope (item, savedOnly) {
  return item?.kind === 'entry' && Boolean(item.savedOnly) === savedOnly
}
function play (e, at, fromQueue = false, savedOnly = savedWatchView()) {
  if (!playable(e)) return toast('This file is not available to play.')
  if (!fromQueue) {
    if (isSeriesEpisodeEntry(e)) {
      const matches = q => matchesVideoScope(q, savedOnly) && currentFile(q.entry)?.key === e.key
      const existingIdx = matches(videoQueue[videoQueueIdx]) ? videoQueueIdx : videoQueue.findIndex(matches)
      if (existingIdx >= 0) {
        if (savedOnly) return playVideoQueueAt(existingIdx, at)
        videoQueueIdx = existingIdx
        updateVideoQueueControls()
        prewarmNextVideo()
      } else {
        const showTile = findShowTileForEntry(e)
        if (showTile) {
          const startItem = showTile.items.find(i => i.e.key === e.key) || { e, season: e.season, episode: e.episode }
          startShowQueue(watchCandidates(showTile), startItem, false, at)
          return
        }
        clearVideoQueue()
      }
    } else if (isMovieEntry(e)) {
      clearVideoQueue()
    } else {
      if (startClipQueue(e, at, savedOnly)) return
      if (savedOnly) return toast('This file is no longer saved here.')
      clearVideoQueue()
    }
  }
  openPlayer(e, at == null ? resumeAtFor(e) : at, savedOnly)
}
function downloadHref (e, nameOverride) {
  if (!e || !e.streamUrl) return ''
  const base = resolveStreamUrl(e.streamUrl)
  const name = nameOverride || e.title || e.id || 'video'
  return base + (base.includes('?') ? '&' : '?') + 'download=' + encodeURIComponent(name)
}
function downloadBtn (e, quiet, nameOverride) {
  if (!e || !e.streamUrl) return null
  return h('a', { class: 'btn' + (quiet ? ' quiet' : ''), 'data-download': true, href: downloadHref(e, nameOverride), download: '' }, 'Download')
}
// ---- Delete (DeleteAndSingleMirror)
// Two presses: the first arms the button ("Confirm", and what goes said beside it) for 5 s, the second deletes. The
// owner only, and only this channel's entries: another channel's are its owner's to remove. The toast says whether
// the file left the disk too (a mirrored file does; one in the import folder stays).
const ownEntry = e => Boolean(S.settings && e && e.source === S.status.channel)
const ICON_TRASH = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M10 11v6M14 11v6M9 7l1-3h4l1 3M7 7l1 13h8l1-13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
function removedText (r) {
  const gone = (r && r.removed) || []
  if (!gone.length) return (r && r.notRemoved && r.notRemoved[0] && r.notRemoved[0].reason) || 'Nothing was removed'
  const what = gone.length > 1 ? plural(gone.length, 'track', 'tracks') + ' removed' : 'Removed'
  if (gone.some(x => x.file === 'kept')) return what + ' from the library. Files in the import folder stay.'
  return what + (gone.some(x => x.file === 'deleted') ? ' and deleted from disk' : ' from the library')
}
async function removeEntries (body, after) {
  const r = await api('/v1/entries/remove', { body })
  toast(removedText(r))
  if (after) after()
  await refresh()
}
function armDelete (b, idle, ask, run) {
  let timer = 0
  const reset = () => {
    clearTimeout(timer)
    timer = 0
    b.classList.remove('armed')
    idle()
    if (ask) ask.hidden = true
  }
  b.onclick = ev => {
    ev.stopPropagation()
    if (!timer) {
      b.classList.add('armed')
      b.textContent = 'Confirm'
      if (ask) ask.hidden = false
      timer = setTimeout(reset, 5000)
      return
    }
    reset()
    // A delete chosen in a menu closes the menu first, since the page under it changes.
    if (overlay && overlay.el.classList.contains('menu') && overlay.el.contains(b)) closeOverlay('ui').then(() => act(b, run))
    else act(b, run)
  }
  idle()
  return b
}
function deleteBtn (e, quiet) {
  if (!ownEntry(e)) return null
  const b = h('button', { class: 'btn' + (quiet ? ' quiet' : '') })
  return armDelete(b, () => { b.textContent = 'Delete' }, null, () => removeEntries({ key: e.key }))
}
// A row that holds a YouTube copy beside another one: its trash says which copy it removes (the one that plays), and
// the YouTube copy gets a control of its own, so the lossy copy can go without the better one.
const trackMixed = i => (i.alts || []).some(a => isYt(a) !== isYt(i.e))
function trackDeleteLabel (i) {
  const e = i.e
  if (!trackMixed(i)) return ['Delete', 'Delete ' + trackName(e)]
  const word = isYt(e) ? 'YouTube' : (shortQuality(infoData.get(e.key)) || '').split(' ')[0]
  return word ? ['Delete ' + word + ' copy', 'Delete ' + word + ' copy of ' + trackName(e)] : ['Delete the copy that plays', 'Delete the copy of ' + trackName(e) + ' that plays']
}
function trackDeleteBtn (i) {
  const e = i.e
  if (!ownEntry(e)) return null
  const [title, label] = trackDeleteLabel(i)
  const b = h('button', { class: 'track-del', 'data-del': e.key, title, 'aria-label': label })
  return armDelete(b, () => { b.innerHTML = ICON_TRASH }, null, () => removeEntries({ key: e.key }))
}
function trackYtDeleteBtn (i) {
  if (isYt(i.e)) return null
  const copies = (i.alts || []).filter(a => isYt(a) && ownEntry(a))
  if (!copies.length) return null
  const b = h('button', { class: 'track-alt-del', 'aria-label': 'Remove YouTube copy of ' + trackName(i.e) })
  return armDelete(b, () => { b.textContent = 'Remove YouTube copy' }, null, () => removeEntries({ keys: copies.map(a => a.key) }))
}
// One press for the whole album: every track this channel holds under its release, in one request.
function albumDeleteBtn (t) {
  const own = t.items.filter(i => ownEntry(i.e))
  if (!own.length) return null
  const ask = h('span', { class: 'meta del-ask', role: 'status', hidden: true }, 'Deletes “' + t.album + '” and its ' + plural(own.length, 'track', 'tracks') + '.')
  const b = h('button', { class: 'btn quiet' })
  armDelete(b, () => { b.textContent = 'Delete album' }, ask, () => {
    // The tile's key list spans every release folded into it; its items collapse duplicate copies to one row and
    // would leave the dropped copy's announce behind (mergeAlbums keeps only the first). Fall back to rows we have.
    const keys = Array.isArray(t.keys) && t.keys.length ? t.keys : own.map(i => i.e.key)
    return removeEntries({ keys }, () => leaveDetail())
  })
  return [b, ask]
}
// ---- end Delete
function fileRow (label, e, withHealth, labelText, onPlayOverride) {
  const text = labelText || (typeof label === 'string' ? label : '')
  const from = sourceName(e.source)
  const dlName = /^S\\d+E\\d+$/i.test(text) && e.title && !/s\\d+e\\d+/i.test(e.title) ? e.title + ' ' + text : (e.title || text)
  const accessNote = e.locked ? 'Subscriber pass needed' : (e.private ? 'Subscribers only' : '')
  const shown = infoShown.has(e.key)
  return h('div', null, h('div', { class: 'row-item' },
    h('div', { class: 'grow' }, h('div', { class: 'label' }, label, withHealth ? healthTag(e) : null), h('div', { class: 'meta' }, [size(e.size), where(e), accessNote, from && 'from ' + from].filter(Boolean).join(' · '))),
    h('div', { class: 'acts' },
      !playable(e) ? null : h('button', { class: 'btn primary', 'data-play': true, onpointerenter: () => prewarmEntry(e), onpointerdown: () => prewarmEntry(e), onclick: ev => (onPlayOverride ? onPlayOverride() : playOrCascade(e, null, ev.currentTarget)) }, 'Play'),
      !playable(e) ? null : h('button', { class: 'btn quiet', onclick: () => enqueueVideo(videoEntry(e, e.title || text, text)) }, 'Queue'),
      entrySourcesTarget(e) ? h('button', { class: 'btn quiet', onclick: ev => openExternalSources(entrySourcesTarget(e), ev.currentTarget) }, 'Sources') : null,
      e.locked ? null : castButton(e),
      e.locked ? null : downloadBtn(e, true, dlName),
      h('button', { class: 'btn quiet', onclick: () => copyText(e.magnetUrl) }, 'Copy link'),
      h('button', { class: 'btn quiet', 'aria-expanded': String(shown), onclick: () => { shown ? infoShown.delete(e.key) : infoShown.add(e.key); renderDetail(true) } }, 'File info'),
      deleteBtn(e, true))),
  shown ? infoPanel(e) : null)
}

// ---- Music
// A track is a track, not one of a film's versions: the row shows the number it is addressed by (its disc and track
// from the id's ':sNNeMM' suffix) and the name the announce carries in 'music.title'. The announce title is the album
// on every track, so without 'music' an album's rows would all read the same.
const trackName = e => (e.music && e.music.title) || (e.id.split(':').pop() || '').toUpperCase() || e.title || 'Track'
const trackNo = e => e.season != null && e.episode != null
  ? (e.season > 1 ? e.season + '-' : '') + String(e.episode).padStart(2, '0')
  : ''
// What a track is, in the terms a listener judges a copy by: the sample rate and depth of a lossless file, or the
// bitrate of a lossy one, plus the bitrate the file's own size works out to. The header is read once per file and
// cached; until it arrives the cell is empty rather than a guess.
function qualityOf (e, d) {
  if (isYt(e)) return YT_LABEL + ' · lossy copy'
  if (isSc(e)) return SC_LABEL + ' · lossy copy'
  if (!d || !d.media) return ''
  const secs = d.media.duration
  const a = (d.media.audio || [])[0]
  const bits = a && a.depth ? a.depth + '-bit ' : ''
  // "Lossless container", never "lossless": FLAC stores whatever it was given without further loss, and a file
  // transcoded from a lossy source is still a lossless container of lossy audio. The word on its own invites the
  // reader to believe the recording is lossless, which only the source can decide.
  const containerLossless = d.media.container === 'flac' || d.media.container === 'wav' || (a && a.codec === 'FLAC')
  const base = a ? bits + (a.rate ? (a.rate / 1000) + ' kHz' : '') : ''
  const br = bitrate(e.size, secs)
  return [a && a.codec, base, containerLossless ? 'lossless container' : br, containerLossless ? br + ' file' : ''].filter(Boolean).join(' · ')
}
// A row's second line says only what sets the track apart: an artist who is not the album's, a copy that is not
// what the rest of the album is (one 16-bit track on a 24-bit album, a YouTube copy on a FLAC album), not saved here
// yet, or held twice. On a clean album every row is one line. The tooltip keeps the full verdict. The album page
// gives the common codec, depth and rate once, above the track list.
function trackMeta (i, d, albumArtist, common) {
  const e = i.e
  const artist = e.music && e.music.artist
  const q = copyQuality(e, d)
  const ytAlso = !isYt(e) && i.alts.some(isYt)
  return [artist && artist !== albumArtist ? artist : '', q !== common ? q : '', saved(e) ? '' : where(e), ytAlso ? 'Also from YouTube' : i.copies > 1 ? i.copies + ' copies' : ''].filter(Boolean).join(' · ')
}
// What most of an album's tracks are, among the headers read so far.
function commonQuality (t) {
  const n = new Map()
  for (const i of t.items) {
    const q = copyQuality(i.e, infoData.get(i.e.key))
    if (q) n.set(q, (n.get(q) || 0) + 1)
  }
  return [...n].sort((a, b) => b[1] - a[1]).map(x => x[0])[0] || ''
}
const trackSecs = d => (d && d.media && d.media.duration) || 0
const ICON_DOWNLOAD = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11m0 0l-4.5-4.5M12 15l4.5-4.5M5 19h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
// A row is one pointer target, and that target is a real button; the row's own controls sit above it.
const rowHit = (label, go) => h('button', { class: 'row-hit', type: 'button', tabindex: '-1', 'aria-label': label, onclick: ev => { ev.stopPropagation(); go() } })
// The whole row plays its track; the number turns into play or pause on the row being hovered or playing.
function trackRow (i, t, common) {
  const e = i.e
  const d = infoData.get(e.key)
  infoEntries.set(e.key, e)
  if (!d && readableHere(e)) loadInfo(e.key)
  const go = () => { if (canQueue(e)) isCurrent(e) ? musicToggle('selection') : startQueue(albumTracks(t), e, t.title) }
  const btn = h('button', { class: 'track-play', disabled: !canQueue(e), title: cannotQueue(e), 'aria-label': 'Play ' + trackName(e), onclick: ev => { ev.stopPropagation(); go() } }, h('span', { class: 'tn' }, String(i.episode)))
  btn.insertAdjacentHTML('beforeend', ICON_PLAY + ICON_PAUSE)
  const dl = e.streamUrl ? h('a', { class: 'track-dl', href: downloadHref(e, (trackNo(e) ? trackNo(e) + ' ' : '') + trackName(e) + ' — ' + t.title), download: '', title: 'Download', 'aria-label': 'Download ' + trackName(e) }) : null
  if (dl) dl.innerHTML = ICON_DOWNLOAD
  return h('div', { class: 'row-item track', 'data-track': e.key, 'data-name': trackName(e) },
    rowHit('Play ' + trackName(e), go),
    btn,
    h('div', { class: 'grow', style: 'min-width:0' },
      h('div', { class: 'label' }, trackName(e), h('span', { class: 'tag now', hidden: true })),
      h('div', { class: 'meta', 'data-q': e.key, title: qualityOf(e, d) }, trackMeta(i, d, t.artist, common)),
      trackYtDeleteBtn(i)),
    h('span', { class: 'track-dur', 'data-dur': e.key }, duration(trackSecs(d))),
    heartBtn(e, t),
    dl,
    moreMenu('More', queueOptions([e], t.title)),
    trackDeleteBtn(i))
}
function albumVerdict (t) {
  const common = commonQuality(t)
  return common === YT_LABEL ? 'From ' + YT_LABEL : common
}
// Under the verdict, only when an album mixes a YouTube copy with another: which one plays, and what exists only
// on YouTube.
function albumAlso (t) {
  if (!hasYt(t) || allYt(t)) return ''
  const known = t.items.flatMap(i => [i.e, ...i.alts]).find(e => !isYt(e) && shortQuality(infoData.get(e.key)))
  const codec = known ? shortQuality(infoData.get(known.key)).split(' ')[0] : ''
  const playsYt = t.items.filter(i => isYt(i.e))
  const onNet = playsYt.filter(i => i.alts.some(a => !isYt(a))).length
  const only = playsYt.length - onNet
  const lines = []
  if (t.items.some(i => !isYt(i.e) && i.alts.some(isYt))) lines.push('Also from ' + YT_LABEL + '. ' + (codec ? codec + ' plays first.' : 'The other copy plays first.'))
  if (onNet) lines.push((codec ? 'A ' + codec : 'Another') + ' copy is on the network.')
  if (only) lines.push(plural(only, 'track', 'tracks') + ' only from ' + YT_LABEL + '.')
  return lines.join(' ')
}
// Headers land one by one after the page opens; each redraws the lines that depend on them, never the rows. Those that
// land in one frame share one repaint. A page redrawn before that frame was built from the same headers, so the old
// page's repaint is dropped.
let albumPaint = null
function queueAlbumPaint (am, t) {
  if (!albumPaint) {
    requestAnimationFrame(() => {
      const p = albumPaint
      albumPaint = null
      if (p.am.isConnected) paintAlbumPage(p.t)
    })
  }
  albumPaint = { am, t }
}
function paintAlbumPage (t) {
  const box = $('detailBody')
  const common = commonQuality(t)
  const am = box.querySelector('[data-am]')
  if (am) am.textContent = albumFacts(t)
  const aq = box.querySelector('[data-aq]')
  if (aq) aq.replaceChildren(...albumQuietLine(t))
  const ay = box.querySelector('[data-ay]')
  if (ay) { ay.textContent = albumAlso(t); ay.hidden = !ay.textContent }
  const pv = box.querySelector('[data-prov]')
  if (pv && pv.dataset.prov === t.key) paintProvenanceBlock(pv, t)
  const byKey = new Map(t.items.map(i => [i.e.key, i]))
  for (const line of box.querySelectorAll('[data-q]')) {
    const i = byKey.get(line.dataset.q)
    if (!i) continue
    const d = infoData.get(i.e.key)
    musicText(line, trackMeta(i, d, t.artist, common))
    line.title = qualityOf(i.e, d)
  }
  for (const cell of box.querySelectorAll('[data-dur]')) {
    const i = byKey.get(cell.dataset.dur)
    if (i) musicText(cell, duration(trackSecs(infoData.get(i.e.key))))
  }
  for (const b of box.querySelectorAll('[data-del]')) {
    const i = byKey.get(b.dataset.del)
    if (!i) continue
    const [title, label] = trackDeleteLabel(i)
    b.title = title
    b.setAttribute('aria-label', label)
  }
}

// ---- Music: one queue, one audio element, one bar along the bottom of every tab
// The queue is what plays next, in the order the queue panel shows. Starting one replaces it; shuffling only reorders
// it, so the panel never lies about what comes next. The queue, the spot in it and the volume are kept in this
// browser, so a reload comes back to the same track, paused where it was.
const ICON_PLAY = '<svg class="i-play" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.2-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z"/></svg>'
const ICON_PAUSE = '<svg class="i-pause" viewBox="0 0 24 24" aria-hidden="true"><rect x="6.5" y="5" width="4" height="14" rx="1.2"/><rect x="13.5" y="5" width="4" height="14" rx="1.2"/></svg>'
const MUSIC_KEY = 'peartube-music'
let musicStore = {}
try { musicStore = JSON.parse(localStorage.getItem(MUSIC_KEY) || '{}') || {} } catch {}
let queue = []
let queueIndex = 0
let queueTitle = ''
let audioEl = null
let npState = 'idle' // loading, playing, paused, done or error: what the bar says under the track name
let npAnnounce = '' // said once the first sound of a started track is heard, never before it
let npError = '' // why the current track did not play, in the listener's terms
let npSlowTimer = 0 // a load that has not started after 10 s says it is still looking, rather than spinning in silence
let npSlow = false
function npLoading () {
  npState = 'loading'
  npSlow = false
  clearTimeout(npSlowTimer)
  npSlowTimer = setTimeout(() => { if (npState === 'loading') { npSlow = true; paintBar() } }, 10000)
}
let seekDragging = false
let lastMusicSave = 0
let musicRestored = false
let playedSince = false // sound has come out since this queue was last saved: a pause after that is a person's
const albumName = title => String(title || '').split(' · ').pop()
// Pausing the current audio never starts a file, even if refresh evicted a later song.
const canToggleMusic = () => (audioEl && !audioEl.paused) || canResumeMusic()
// The unfiltered row can name the original even after playback switched to
// its held copy. Only keys folded into that same catalog row can match.
function matchesCurrentSong (key) {
  const song = queue[queueIndex]
  if (!song) return false
  if (song.key === key) return true
  const row = songRowFor(currentFile(song)?.key)
  return Boolean(row && songRowFor(key) === row)
}
const isCurrent = e => npState !== 'done' && matchesCurrentSong(e.key) && canToggleMusic()
const clock = s => duration(s) || '0:00'
const nowLine = (verb, i) => verb + ' “' + trackName(queue[i]) + '”' + (queue.length > 1 ? ', ' + (i + 1) + ' of ' + queue.length : '')

function musicAudio () {
  if (audioEl) return audioEl
  // Attached, not floating: a detached media element has no document to schedule playback against, and its
  // events are the only thing that keeps the bar honest about what is playing.
  const a = audioEl = el('audio')
  a.preload = 'auto'
  a.hidden = true
  a.volume = Number.isFinite(musicStore.vol) ? Math.min(1, Math.max(0, musicStore.vol)) : 1
  document.body.append(a)
  a.addEventListener('playing', () => {
    if (a.paused || heldForVideo) return
    npState = 'playing'
    failedInRow = 0
    playedSince = true
    if (npAnnounce) { toast(npAnnounce); npAnnounce = '' }
    paintBar()
  })
  a.addEventListener('waiting', () => { if (!a.paused) { npLoading(); paintBar() } })
  a.addEventListener('pause', () => {
    if (!a.paused) return
    if (npState !== 'done' && npState !== 'error') npState = 'paused'
    paintBar()
    saveMusic(true, playedSince && !heldForVideo)
    playedSince = false
  })
  a.addEventListener('ended', trackEnded)
  a.addEventListener('timeupdate', () => { paintTime(); saveMusic(false, !a.paused) })
  a.addEventListener('progress', paintTime)
  a.addEventListener('durationchange', paintTime)
  a.addEventListener('error', async () => {
    const src = a.getAttribute('src')
    if (!src || !queue.length) return
    const e = queue[queueIndex]
    const wanted = npState !== 'paused' // the browser itself pauses a track that fails
    npState = 'error'
    npAnnounce = ''
    npError = 'Could not play this track'
    paintBar()
    const why = await whyUnplayable(a.error, src)
    if (a.getAttribute('src') !== src) return
    npError = why
    toast('Could not play “' + trackName(e) + '”. ' + why + '.')
    if (queueShuffled && wanted && npState === 'error' && !heldForVideo && why !== NO_RELAY && ++failedInRow < queue.length && musicNext()) return
    paintBar()
  })
  // Media keys and the system's now-playing panel drive the same queue as the bar.
  const ms = navigator.mediaSession
  const actions = [['play', () => { if (a.paused) musicToggle() }], ['pause', () => { if (!a.paused) a.pause() }], ['previoustrack', musicPrev], ['nexttrack', musicNext], ['seekto', d => musicSeek(d.seekTime)]]
  if (ms) for (const [name, fn] of actions) { try { ms.setActionHandler(name, fn) } catch {} }
  return a
}
// A media error alone cannot tell a missing file from a broken one: code 4 covers both a 404 and a format this
// browser lacks. One byte asked of the same URL tells them apart.
const NO_RELAY = 'Could not reach the relay'
async function whyUnplayable (err, src) {
  if (err && err.code === 3) return 'The file is damaged and could not be decoded'
  let res
  try { res = await fetch(src, { headers: { range: 'bytes=0-0' } }) } catch { return NO_RELAY }
  if (res.body) res.body.cancel().catch(() => {})
  if (res.status === 404) return 'The relay does not have this file'
  if (!res.ok) return 'The relay could not send this file (' + res.status + ')'
  return err && err.code === 2 ? 'The connection to the relay dropped' : 'This browser cannot play this format'
}
function setMediaSession (e) {
  if (!navigator.mediaSession || typeof MediaMetadata !== 'function') return
  try { navigator.mediaSession.metadata = new MediaMetadata({ title: trackName(e), artist: (e.music && e.music.artist) || '', album: albumName(e.title) }) } catch {}
}
// The two players use one list of occurrences, one current index and one audio element. The boundary marks
// where songs added after the original list begin. An entry key can occur more than once.
let queueBoundary = 0
let queueRevision = 0
let queueShuffled = false // a shuffled list goes on past a track that will not play
let failedInRow = 0 // tracks that failed since the last sound, so a list where all fail comes to an end
let repeatList = musicStore.repeat === true
let heldForVideo = false
let parkedAt = 0
let musicActivity = Number(musicStore.t) || 0
const canQueue = e => playable(e) && e.season != null && e.episode != null && !String(e.id).startsWith('imdb:')
const cannotQueue = e => canQueue(e) ? null : 'This file has no track number, so it cannot join the list.'
const musicPosition = () => audioEl && audioEl.getAttribute('src') ? audioEl.currentTime || 0 : parkedAt
const musicLength = () => Number.isFinite(audioEl?.duration) ? audioEl.duration : trackSecs(infoData.get(queue[queueIndex]?.key))
// Save the restriction per occurrence, including additions to mixed queues.
function queuedSongs (list) {
  const songs = list.filter(canQueue)
  if (savedMusicView()) {
    for (let i = 0; i < songs.length; i++) songs[i] = { ...songs[i], savedOnly: true }
  }
  return songs
}
// Every Shuffle that starts a queue goes through here, so each shuffled queue skips a track that does not play.
const startShuffled = (list, title) => startQueue(shuffled(list), null, title, true)
function startQueue (list, start, title, isShuffled = false) {
  const q = queuedSongs(list)
  if (!q.length) return
  queue = q
  queueBoundary = q.length
  queueRevision++
  queueTitle = title || q[0].title
  queueShuffled = isShuffled
  failedInRow = 0
  const verb = isShuffled ? 'Shuffling' : 'Playing'
  const i = start ? Math.max(0, q.findIndex(e => e.key === start.key)) : 0
  playAt(i, i === 0 && q.length > 1 ? verb + ' “' + albumName(queueTitle) + '”, ' + plural(q.length, 'track', 'tracks') : nowLine(verb, i))
}
function addToQueue (list, next, title) {
  const added = queuedSongs(list)
  if (!added.length) return
  if (!queue.length) {
    // Adding is not Play: a fresh list waits on its first song without starting a sound or opening a file.
    queue = added
    queueIndex = 0
    queueBoundary = added.length
    queueTitle = title || added[0].title
    parkedAt = 0
    npState = 'paused'
    musicAudio()
    setMediaSession(added[0])
  } else {
    const at = next ? queueIndex + 1 : queue.length
    queue = queue.slice(0, at).concat(added, queue.slice(at))
    if (next && at < queueBoundary) queueBoundary += added.length
  }
  queueRevision++
  saveMusic(true)
  paintBar()
  toast('Added ' + plural(added.length, 'track', 'tracks') + ' to Up next')
}
function queueOptions (list, title) {
  if (!list.some(canQueue)) return []
  return [['Play next', true], ['Play last', false]].map(([label, next]) => h('button', { class: 'btn quiet', onclick: () => addToQueue(list, next, title) }, label))
}
function resolveQueuedSong (i, resumeSaved = false, allowNetwork = false) {
  const song = queue[i]
  if (!song?.savedOnly && !resumeSaved) return song
  // An explicit unrestricted resume may use the same file from the network
  // once. Keep savedOnly on the occurrence for future traversal and replay.
  const current = heldSong(song) || (allowNetwork && songCopy(song, canQueue))
  if (!current) return null
  if (current.key === song.key && current.streamUrl === song.streamUrl) return song
  queueRevision++
  return (queue[i] = { ...current, savedOnly: true })
}
function playAt (i, announce, offset = 0, e = resolveQueuedSong(i)) {
  if (!e) return toast('This song is no longer saved here.')
  hideSeekUndo()
  closePlayer()
  heldForVideo = false
  queueIndex = i
  parkedAt = 0
  npAnnounce = announce || ''
  npError = ''
  npLoading()
  const a = musicAudio()
  a.preload = 'auto'
  a.src = resolveStreamUrl(e.streamUrl)
  // A second selection can arrive before metadata clears the previous pending seek.
  a.currentTime = offset
  a.play().catch(err => {
    if (err.name === 'NotAllowedError' && queue[queueIndex] === e) { npState = 'paused'; npAnnounce = ''; paintBar() }
  })
  musicActivity = Date.now()
  setMediaSession(e)
  saveMusic(true)
  paintBar()
}
function musicToggle (intent) {
  const a = audioEl
  if (!a || !queue.length) return
  if (npState === 'done') {
    for (let i = 0; i < queue.length; i++) {
      if (resolveQueuedSong(i)) return playAt(i, nowLine('Playing', i))
    }
    return toast('No songs in this queue are still saved here.')
  } else if (a.paused || npState === 'error' || !a.getAttribute('src')) {
    const previous = queue[queueIndex]
    const saved = savedMusicView()
    const current = resolveQueuedSong(queueIndex, saved, intent === 'selection' && !saved)
    if (!current) return toast('This song is no longer saved here.')
    if (npState === 'error' || !a.getAttribute('src')) return playAt(queueIndex, '', parkedAt, current)
    if (current !== previous) return playAt(queueIndex, '', musicPosition(), current)
    closePlayer()
    heldForVideo = false
    a.play().catch(() => { npState = 'paused'; paintBar() })
    saveMusic(true, true)
    paintBar()
  } else a.pause()
}
// Previous and Next are not Play. When a video holds the sound, choose the track without opening it.
function skipMusic (i) {
  hideSeekUndo()
  if (!heldForVideo) { playAt(i); return }
  queueIndex = i
  parkedAt = 0
  audioEl.removeAttribute('src')
  audioEl.load()
  npState = 'paused'
  setMediaSession(queue[i])
  saveMusic(true)
  paintBar()
}
function musicNext () {
  const end = repeatList ? queueIndex + queue.length : queue.length - 1
  for (let n = queueIndex + 1; n <= end; n++) {
    const i = n % queue.length
    if (resolveQueuedSong(i)) { skipMusic(i); return true }
  }
  return false
}
function musicPrev () {
  if (!queue.length) return
  if (queueIndex === 0 || (musicPosition() > 3 && npState !== 'error')) musicSeek(0)
  else {
    for (let i = queueIndex - 1; i >= 0; i--) {
      if (resolveQueuedSong(i)) { skipMusic(i); break }
    }
  }
}
function musicSeek (secs) {
  if (!queue.length || !Number.isFinite(secs)) return
  const to = Math.max(0, Math.min(musicLength() || secs, secs))
  if (audioEl?.getAttribute('src')) audioEl.currentTime = to
  else parkedAt = to
  saveMusic(true)
  paintTime()
}
function shuffleUpcoming () {
  const first = queueIndex + 1
  if (queue.length - first < 2) return
  let changed = false
  for (let i = queue.length - 1; i > first; i--) {
    const j = first + Math.floor(Math.random() * (i - first + 1))
    if (j !== i) { [queue[i], queue[j]] = [queue[j], queue[i]]; changed = true }
  }
  if (!changed) [queue[first], queue[first + 1]] = [queue[first + 1], queue[first]]
  // The order is now the listener's shuffle, not the order of the album and its later additions.
  queueShuffled = true
  queueBoundary = first
  queueRevision++
  saveMusic(true)
  paintBar()
}
function removeUpcoming (i, clear) {
  if (i <= queueIndex || i >= queue.length) return
  queue.splice(i, clear ? queue.length - i : 1)
  queueBoundary = clear ? Math.min(queueBoundary, i) : queueBoundary - Number(i < queueBoundary)
  queueRevision++
  saveMusic(true)
  paintBar()
}
function trackEnded () {
  if (!audioEl?.ended || heldForVideo || player || !queue.length) return
  if (musicNext()) return
  npState = 'done'
  toast('Finished “' + albumName(queueTitle) + '”')
  saveMusic(true)
  paintBar()
}
function musicStop () {
  hideSeekUndo()
  queue = []
  queueShuffled = false
  queueTitle = ''
  queueIndex = queueBoundary = parkedAt = musicActivity = 0
  queueRevision++
  heldForVideo = false
  npState = 'idle'
  clearTimeout(npSlowTimer)
  if (audioEl) { audioEl.pause(); audioEl.removeAttribute('src'); audioEl.load() }
  saveMusic(true)
  paintBar()
}
function saveMusic (now, active = false) {
  const stamp = Date.now()
  if (!now && stamp - lastMusicSave < 5000) return
  lastMusicSave = stamp
  if (active || (!now && audioEl && !audioEl.paused && !heldForVideo)) musicActivity = stamp
  const vol = audioEl ? audioEl.volume : 1
  musicStore = queue.length ? { keys: queue.map(e => e.key), files: queue.map(publicFileId), savedOnly: queue.map(e => Boolean(e.savedOnly)), i: queueIndex, at: musicPosition(), title: queueTitle, t: musicActivity, boundary: queueBoundary, repeat: repeatList, shuffled: queueShuffled, video: heldForVideo, finished: npState === 'done', vol } : { vol, repeat: repeatList }
  try { localStorage.setItem(MUSIC_KEY, JSON.stringify(musicStore)) } catch {}
  if (now && tab === 'home') renderHome()
}
// Restore the same occurrence, even when a song appears twice or a song before it has left the library. Do not
// assign the stream to an audio element until Play: even a metadata preload could fetch a remote song on a visit.
function restoreMusic () {
  if (musicRestored || !S.entries.length) return
  musicRestored = true
  const m = musicStore
  if (queue.length || !Array.isArray(m.keys) || !Number.isInteger(m.i)) return
  const byKey = catalogFiles()
  function restoredSong (n) {
    const file = m.files?.[n]
    const exact = byKey.get(m.keys[n])
    const song = !file || (exact && publicFileId(exact) === file) ? exact : publicFile(file)
    return canQueue(song) ? song : null
  }
  const cur = restoredSong(m.i)
  if (!cur) return
  queue = []
  queueBoundary = 0
  for (let n = 0; n < m.keys.length; n++) {
    const e = n === m.i ? cur : restoredSong(n)
    if (!e) continue
    if (n === m.i) queueIndex = queue.length
    if (n < (Number.isInteger(m.boundary) ? m.boundary : m.keys.length)) queueBoundary++
    queue.push(m.savedOnly?.[n] === true ? { ...e, savedOnly: true } : e)
  }
  queueRevision++
  queueTitle = m.title || cur.title
  parkedAt = Number.isFinite(m.at) ? Math.max(0, m.at) : 0
  heldForVideo = m.video === true
  queueShuffled = m.shuffled === true
  npState = m.finished ? 'done' : 'paused'
  musicAudio()
  setMediaSession(cur)
  paintBar()
}
// All controls write through the same transport. The list redraws only when its order or current index changes.
const musicHref = (place, value) => '#' + place + '/' + encodeURIComponent(value)
const musicText = (node, value) => { if (node.textContent !== value) node.textContent = value }
function musicArt (id, t, e) {
  const box = $(id)
  if (box.dataset.key === e.key) return
  box.dataset.key = e.key
  box.replaceChildren(t ? albumArt(t) : albumName(e.title).charAt(0))
}
const queueCells = new Map()
let queueDrawn = ''
const lengthObserver = new IntersectionObserver(rows => {
  for (const { isIntersecting, target } of rows) {
    if (!isIntersecting) continue
    lengthObserver.unobserve(target)
    const e = infoEntries.get(target.dataset.length)
    if (e && !infoData.has(e.key)) loadInfo(e.key)
  }
}, { rootMargin: '150px' })
function queueLengthReady (key) {
  const secs = trackSecs(infoData.get(key))
  for (const cell of queueCells.get(key) || []) musicText(cell, secs ? duration(secs) : '')
  const e = queue[queueIndex]
  if (tab === 'playing' && e?.key === key) { musicText($('fpQuality'), copyQuality(e, infoData.get(key))); paintTime() }
}
function renderQueue () {
  const full = tab === 'playing' && Boolean(queue.length)
  const sig = full ? queueRevision + ':' + queueIndex : ''
  if (queueDrawn === sig) return
  queueDrawn = sig
  lengthObserver.disconnect()
  queueCells.clear()
  const list = $('npList')
  if (!full) { list.replaceChildren(); return }
  const rows = document.createDocumentFragment()
  for (let i = 0; i < queue.length; i++) {
    const e = queue[i]
    if (i === queueBoundary || (i > queueBoundary && queue[i - 1].title !== e.title)) rows.append(h('li', { class: 'nq-then' }, 'Then · ' + albumName(e.title)))
    const now = i === queueIndex
    const secs = trackSecs(infoData.get(e.key))
    const cell = h('span', { class: 'nq-dur', 'data-length': e.key }, secs ? duration(secs) : '')
    if (!secs && readableHere(e) && !infoData.has(e.key)) {
      if (!queueCells.has(e.key)) queueCells.set(e.key, [])
      queueCells.get(e.key).push(cell)
      infoEntries.set(e.key, e)
      lengthObserver.observe(cell)
    }
    const choice = h('button', { class: 'nq-choice', 'aria-current': now ? 'true' : null, onclick: () => now ? musicToggle() : playAt(i) },
      h('span', { class: 'nq-num' }, String(i + 1)), h('span', { class: 'nq-name' }, trackName(e)), cell)
    const remove = i > queueIndex ? h('button', { class: 'np-btn nq-remove', title: 'Remove', 'aria-label': 'Remove ' + trackName(e), onclick: () => removeUpcoming(i, false) }, '×') : null
    rows.append(h('li', { class: now ? 'now' : i < queueIndex ? 'done' : '' }, choice, remove))
  }
  list.replaceChildren(rows)
}
function paintBar () {
  const e = queue[queueIndex]
  const full = tab === 'playing'
  $('np').hidden = !e || full
  document.body.classList.toggle('at-playing', full)
  document.body.classList.toggle('np-on', Boolean(e) && !full)
  $('fpEmpty').hidden = Boolean(e)
  $('fpBody').hidden = !e
  renderQueue()
  paintRows()
  paintHearts()
  if (tab === 'home') renderHome()
  if (tab === 'listen') renderMusic()
  if (!e) {
    document.title = 'PearTube'
    if (navigator.mediaSession) navigator.mediaSession.metadata = null
    return
  }
  const playing = Boolean(audioEl && !audioEl.paused && !heldForVideo)
  const label = playing ? 'Pause' : 'Play'
  const t = tileOf(e)
  const name = e.music?.artist || t?.artist || 'Unknown artist'
  const album = t?.album || albumName(e.title)
  const albumLink = t ? musicHref('album', t.key) : '#listen'
  const artistLink = musicHref('artist', t?.artist || name)
  const status = heldForVideo ? 'Paused for a video' : npState === 'loading' ? (npSlow ? 'Still looking for this file on the network…' : 'Loading…') : npState === 'error' ? npError : npState === 'done' ? 'Finished' : ''
  const last = queueIndex + 1 === queue.length
  for (const prefix of ['np', 'fp']) {
    const play = $(prefix + 'Play')
    play.classList.toggle('on', playing)
    play.setAttribute('aria-label', label)
    play.title = label
    $(prefix + 'Repeat').setAttribute('aria-pressed', String(repeatList))
    const few = queue.length - queueIndex < 3
    $(prefix + 'Shuffle').disabled = few
    $(prefix + 'Shuffle').title = few ? 'Needs three tracks after this one.' : 'Shuffle the coming tracks.'
    $(prefix + 'Next').disabled = last && !repeatList
    $(prefix + 'Next').title = last && !repeatList ? 'Nothing after this track.' : 'Next track.'
    $(prefix + 'Vol').value = String(Math.round((audioEl?.volume ?? 1) * 100))
  }
  musicArt('npArt', t, e)
  musicText($('npTitle'), trackName(e))
  musicText($('npQText'), (queueIndex + 1) + ' of ' + queue.length)
  const meta = $('npMeta')
  if (status) { musicText(meta, status); delete meta.dataset.track }
  else if (meta.dataset.track !== e.key) {
    meta.replaceChildren(h('a', { href: artistLink }, t?.artist || name), ' · ', h('a', { href: albumLink }, album))
    meta.dataset.track = e.key
  }
  meta.classList.toggle('bad', npState === 'error')
  if (full) {
    musicArt('fpArt', t, e)
    musicText($('fpName'), trackName(e))
    musicText($('fpArtist'), name)
    $('fpArtist').href = artistLink
    musicText($('fpQuality'), copyQuality(e, infoData.get(e.key)))
    musicText($('fpStatus'), status)
    const first = tileOf(queue[0])
    musicText($('fpFrom'), albumName(queueTitle))
    $('fpFrom').href = first && queueTitle === first.title ? musicHref('album', first.key) : musicHref('artist', first?.artist || name)
    $('npClear').disabled = last
    $('npClear').title = last ? 'Nothing after this track.' : 'Remove the tracks after this one.'
  }
  document.title = trackName(e) + ' · ' + album
  paintTime()
}
function musicBufferedFraction (dur) {
  if (!(dur > 0)) return 0
  const cur = queue[queueIndex]
  if (audioEl && audioEl.buffered && audioEl.buffered.length) {
    let maxEnd = 0
    for (let i = 0; i < audioEl.buffered.length; i++) {
      const end = audioEl.buffered.end(i)
      if (end > maxEnd) maxEnd = end
    }
    if (maxEnd > 0) return Math.min(1, maxEnd / dur)
  }
  return cur && saved(cur) ? 1 : 0
}
function paintTime () {
  if (!queue.length) return
  const dur = musicLength() || 0
  const at = seekDragging ? Number(seekDragging.value) : musicPosition()
  const here = clock(at)
  const end = dur ? clock(dur) : '–:––'
  musicText($('npAt'), here)
  musicText($('npLeft'), end)
  if (tab === 'playing') { musicText($('fpAt'), here); musicText($('fpDur'), end) }
  for (const id of ['npSeek', 'fpSeek']) {
    const s = $(id)
    s.disabled = !dur
    s.title = dur ? '' : 'Nothing is playing.'
    if (s !== seekDragging) { s.max = String(dur); s.value = String(at) }
    s.setAttribute('aria-valuetext', dur ? here + ' of ' + end : here)
  }
  const played = String(dur ? Math.min(1, Math.max(0, at / dur)) : 0)
  const buffered = String(musicBufferedFraction(dur))
  $('np').style.setProperty('--played', played)
  for (const pid of ['npProgress', 'fpProgress']) {
    const wrap = $(pid)
    if (!wrap) continue
    wrap.style.setProperty('--played', played)
    wrap.style.setProperty('--buffered', buffered)
  }
}

// Every row and album button that names a track says whether it is the one playing, wherever it is drawn, without
// redrawing anything under the pointer: rows carry data-track, album buttons data-album with the tile key.
function paintRows () {
  const cur = queue[queueIndex]
  const playing = Boolean(cur && audioEl && !audioEl.paused)
  for (const row of document.querySelectorAll('[data-track]')) {
    const now = matchesCurrentSong(row.dataset.track)
    row.classList.toggle('now', now)
    const btn = row.querySelector('.track-play')
    if (btn) {
      btn.classList.toggle('on', now && playing)
      btn.setAttribute('aria-label', (now && playing ? 'Pause ' : 'Play ') + row.dataset.name)
    }
    const tag = row.querySelector('.tag.now')
    if (tag) {
      tag.hidden = !now
      tag.textContent = npState === 'loading' ? 'Loading' : playing ? 'Playing' : 'Paused'
    }
  }
  const buttons = document.querySelectorAll('[data-album]')
  if (!buttons.length) return
  const curTile = cur && canToggleMusic() ? (tileOf(cur) || {}).key : null
  for (const btn of buttons) {
    const mine = Boolean(curTile) && btn.dataset.album === curTile
    const icons = btn.querySelector('.btn-ic')
    if (icons) icons.classList.toggle('on', mine && playing)
    const action = !mine ? 'Play' : playing ? 'Pause' : 'Resume'
    if (btn.lastChild !== icons) musicText(btn.lastChild, action)
    else {
      const card = btn.closest('.album-card')
      const nameEl = card ? card.querySelector('.album-name') : null
      if (nameEl) {
        const label = action + ' ' + nameEl.textContent
        if (btn.title !== label) { btn.title = label; btn.setAttribute('aria-label', label) }
      }
    }
  }
}
// Use the same commands and the same labels for the dock, full player and media keys. Only fixed icon paths go
// through innerHTML. Names from files and channels always go through textContent or h().
const transportIcon = {
  Play: ICON_PLAY + ICON_PAUSE,
  Prev: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5h3v14H5zm14 0v14l-10-7z"/></svg>',
  Next: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16 5h3v14h-3zM5 5l10 7-10 7z"/></svg>',
  Shuffle: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h2c4 0 6 12 11 12h4m-3-3 3 3-3 3M3 18h2c2 0 3-2 5-5m3-4c1-2 2-3 4-3h3m-3-3 3 3-3 3" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>',
  Repeat: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m16 2 4 4-4 4M3 11V9a3 3 0 0 1 3-3h14M8 22l-4-4 4-4m13-1v2a3 3 0 0 1-3 3H4" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>'
}
function tileOf (e) {
  const row = e && songRowFor(currentFile(e)?.key)
  return row && libraryTiles().find(t => t.kind === 'album' && t.items.includes(row))
}
const transportAction = { Prev: musicPrev, Next: musicNext, Play: musicToggle, Shuffle: shuffleUpcoming, Repeat: () => { repeatList = !repeatList; saveMusic(true); paintBar() } }
function transportButton (prefix, name) {
  const label = name === 'Prev' ? 'Previous' : name
  const b = h('button', { id: prefix + name, class: 'np-btn' + (name === 'Play' ? ' np-play' : ''), title: label, 'aria-label': label, onclick: transportAction[name] })
  b.innerHTML = transportIcon[name]
  return b
}
for (const [id, prefix, names] of [['npControls', 'np', ['Prev', 'Play', 'Next']], ['npModes', 'np', ['Shuffle', 'Repeat']], ['fpControls', 'fp', ['Shuffle', 'Prev', 'Play', 'Next', 'Repeat']]]) {
  $(id).append(...names.map(name => transportButton(prefix, name)))
}
$('npOpen').innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 4h18v14h-6v-2h4V6H5v10h4v2H3zM7 21l5-7 5 7z"/></svg>'
for (const hid of ['npHeart', 'fpHeart']) {
  const hb = $(hid)
  if (!hb) continue
  hb.innerHTML = ICON_HEART
  hb.onclick = ev => {
    ev.stopPropagation()
    const cur = queue[queueIndex]
    if (cur) toggleLiked(cur, tileOf(cur), hb)
  }
}
for (const id of ['npQueueBtn', 'npTitle', 'npArt', 'npOpen']) $(id).onclick = ev => {
  if (ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.altKey) return
  ev.preventDefault()
  goPlace('#playing', () => {
    history.replaceState({ ...history.state, fromDock: true }, '')
    const target = id === 'npQueueBtn' && $('npList').querySelector('[aria-current=true]')
    ;(target || $('fpClose')).focus({ preventScroll: true })
  })
}
const closeMusicView = () => history.state?.fromDock ? history.back() : goPlace('#listen')
$('fpClose').onclick = closeMusicView
$('npClose').onclick = musicStop
$('npClear').onclick = () => removeUpcoming(queueIndex + 1, true)
$('npStop').onclick = musicStop
const seekUndo = { from: 0, trackKey: '', timer: 0 }
function hideSeekUndo () {
  clearTimeout(seekUndo.timer)
  seekUndo.timer = 0
  seekUndo.trackKey = ''
  for (const id of ['npSeekUndo', 'fpSeekUndo']) {
    const b = $(id)
    if (b) b.hidden = true
  }
}
function showSeekUndo (fromSecs, prefix) {
  const cur = queue[queueIndex]
  if (!cur) return
  clearTimeout(seekUndo.timer)
  seekUndo.from = Math.max(0, fromSecs)
  seekUndo.trackKey = cur.key
  const label = 'Jump back to ' + clock(seekUndo.from)
  for (const p of ['np', 'fp']) {
    const b = $(p + 'SeekUndo')
    if (!b) continue
    b.textContent = label
    b.setAttribute('aria-label', label)
    b.hidden = p !== prefix
  }
  seekUndo.timer = setTimeout(hideSeekUndo, 4500)
}
function commitUserSeek (prefix, targetSecs, prevSecs) {
  const from = Number.isFinite(prevSecs) ? prevSecs : musicPosition()
  musicSeek(targetSecs)
  if (Math.abs(targetSecs - from) >= 15) showSeekUndo(from, prefix)
  else hideSeekUndo()
}
for (const id of ['npSeekUndo', 'fpSeekUndo']) {
  const b = $(id)
  if (!b) continue
  b.onclick = ev => {
    ev.stopPropagation()
    const backTo = seekUndo.from
    const expectedKey = seekUndo.trackKey
    hideSeekUndo()
    if (queue[queueIndex] && queue[queueIndex].key === expectedKey) musicSeek(backTo)
  }
}
const loupeTimers = { np: 0, fp: 0 }
function showScrubLoupe (prefix, secs, dur, fineLabel, autoHideMs) {
  const wrap = $(prefix + 'Progress')
  const loupe = $(prefix + 'Loupe')
  if (!wrap || !loupe || !(dur > 0)) return
  clearTimeout(loupeTimers[prefix])
  const rect = wrap.getBoundingClientRect()
  const pct = Math.min(1, Math.max(0, secs / dur))
  const pad = 34
  const px = rect.width > pad * 2 ? Math.min(rect.width - pad, Math.max(pad, pct * rect.width)) : rect.width * pct
  loupe.style.setProperty('--loupe-x', Math.round(px) + 'px')
  loupe.textContent = fineLabel ? clock(secs) + ' · ' + fineLabel : clock(secs)
  loupe.classList.toggle('fine', Boolean(fineLabel))
  loupe.hidden = false
  wrap.classList.add('scrubbing')
  if (autoHideMs) {
    loupeTimers[prefix] = setTimeout(() => hideScrubLoupe(prefix), autoHideMs)
  }
}
function hideScrubLoupe (prefix) {
  clearTimeout(loupeTimers[prefix])
  const wrap = $(prefix + 'Progress')
  const loupe = $(prefix + 'Loupe')
  if (loupe) loupe.hidden = true
  if (wrap) wrap.classList.remove('scrubbing')
}
function wireSignalScrubber (prefix) {
  const seek = $(prefix + 'Seek')
  const wrap = $(prefix + 'Progress')
  const scrub = { active: false, pointerId: -1, startY: 0, lastX: 0, val: 0, prevPos: 0, inputPrevPos: null, rect: null }
  seek.oninput = () => {
    if (scrub.active) return
    if (scrub.inputPrevPos === null) scrub.inputPrevPos = musicPosition()
    hideSeekUndo()
    seekDragging = seek
    const dur = musicLength() || 0
    paintTime()
    if (dur > 0) showScrubLoupe(prefix, Number(seek.value), dur, '', 0)
  }
  seek.onchange = () => {
    if (scrub.active) return
    const prev = scrub.inputPrevPos !== null ? scrub.inputPrevPos : musicPosition()
    scrub.inputPrevPos = null
    seekDragging = false
    hideScrubLoupe(prefix)
    commitUserSeek(prefix, Number(seek.value), prev)
  }
  seek.addEventListener('pointerdown', ev => {
    const dur = musicLength() || 0
    if (!(dur > 0) || (ev.pointerType === 'mouse' && ev.button !== 0)) return
    ev.preventDefault()
    hideSeekUndo()
    const rect = (wrap || seek).getBoundingClientRect()
    const pct = Math.min(1, Math.max(0, (ev.clientX - rect.left) / Math.max(1, rect.width)))
    const prevPos = musicPosition()
    scrub.active = true
    scrub.pointerId = ev.pointerId
    scrub.startY = ev.clientY
    scrub.lastX = ev.clientX
    scrub.rect = rect
    scrub.prevPos = prevPos
    scrub.val = ev.shiftKey ? prevPos : pct * dur
    try { seek.setPointerCapture(ev.pointerId) } catch (err) { /* ignore pointer capture errors */ }
    seekDragging = seek
    seek.max = String(dur)
    seek.value = String(scrub.val)
    paintTime()
    showScrubLoupe(prefix, scrub.val, dur, ev.shiftKey ? '0.25×' : '', 0)
  })
  seek.addEventListener('pointermove', ev => {
    if (!scrub.active || ev.pointerId !== scrub.pointerId) return
    const dur = musicLength() || 0
    if (!(dur > 0)) return
    const lift = scrub.startY - ev.clientY
    let factor = 1
    let fineLabel = ''
    if (ev.shiftKey) { factor = 0.25; fineLabel = '0.25×' }
    else if (lift > 36) { factor = 0.25; fineLabel = '0.25×' }
    else if (lift > 18) { factor = 0.5; fineLabel = '0.5×' }
    if (factor < 1) {
      const dx = ev.clientX - scrub.lastX
      scrub.val = Math.min(dur, Math.max(0, scrub.val + (dx / Math.max(1, scrub.rect.width)) * dur * factor))
    } else {
      const pct = Math.min(1, Math.max(0, (ev.clientX - scrub.rect.left) / Math.max(1, scrub.rect.width)))
      scrub.val = pct * dur
    }
    scrub.lastX = ev.clientX
    seek.value = String(scrub.val)
    paintTime()
    showScrubLoupe(prefix, scrub.val, dur, fineLabel, 0)
  })
  seek.addEventListener('pointerup', ev => {
    if (!scrub.active || ev.pointerId !== scrub.pointerId) return
    scrub.active = false
    const target = scrub.val
    const prev = scrub.prevPos
    seekDragging = false
    hideScrubLoupe(prefix)
    commitUserSeek(prefix, target, prev)
  })
  seek.addEventListener('pointercancel', ev => {
    if (scrub.active && ev.pointerId === scrub.pointerId) scrub.active = false
    scrub.inputPrevPos = null
    seekDragging = false
    hideScrubLoupe(prefix)
    paintTime()
  })
  seek.addEventListener('keydown', ev => {
    if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight' && ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return
    const dur = musicLength() || 0
    if (!(dur > 0)) return
    ev.preventDefault()
    const back = ev.key === 'ArrowLeft' || ev.key === 'ArrowDown'
    const step = ev.shiftKey ? 1 : 5
    const next = Math.min(dur, Math.max(0, musicPosition() + (back ? -step : step)))
    musicSeek(next)
    showScrubLoupe(prefix, next, dur, ev.shiftKey ? '1s' : '', 900)
  })
  seek.addEventListener('wheel', ev => {
    if (!ev.shiftKey) return
    const dur = musicLength() || 0
    if (!(dur > 0)) return
    ev.preventDefault()
    const step = ev.deltaY > 0 ? -1 : 1
    const next = Math.min(dur, Math.max(0, musicPosition() + step))
    musicSeek(next)
    showScrubLoupe(prefix, next, dur, '1s', 900)
  }, { passive: false })
}
for (const prefix of ['np', 'fp']) {
  wireSignalScrubber(prefix)
  const vol = $(prefix + 'Vol')
  vol.oninput = () => { if (audioEl) { audioEl.volume = Number(vol.value) / 100; $('npVol').value = $('fpVol').value = vol.value; saveMusic(true) } }
}
addEventListener('keydown', ev => {
  if (ev.defaultPrevented || ev.altKey || ev.ctrlKey || ev.metaKey || player) return
  if (ev.key === 'Escape' && tab === 'playing') { closeMusicView(); ev.preventDefault(); return }
  if (!queue.length || ev.target.isContentEditable || ev.target.closest('input, select, textarea, button, a, summary, dialog[open]')) return
  if (ev.key === ' ') { ev.preventDefault(); musicToggle() }
  else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') {
    ev.preventDefault()
    const step = ev.shiftKey ? 1 : 10
    musicSeek(musicPosition() + (ev.key === 'ArrowLeft' ? -step : step))
  }
})
// Only a queue that this page holds may be written here: a page that could not restore one (the library had not
// arrived, or its song had left) holds nothing, and must not erase the queue that a reload still has to bring back.
addEventListener('pagehide', () => { if (queue.length) saveMusic(true) })

// ---- Library: what a file holds and how well it streams here now (GET /v1/entries/info), redrawn every 3 s while
// a page is open. Episodes and versions open theirs with File info; a single file shows it at once, and each
// version of a film carries its verdict on its row. The relay reads a header only for files it holds or has open;
// for any other, Check sources asks the network on purpose, which tells peers the title is wanted, as Play does.
const infoData = new Map() // entry key -> last reply, or { error }
const infoEntries = new Map() // entry key -> the entry it describes
const infoBusy = new Set()
const infoShown = new Set()
const infoWatched = new Set() // entry keys polled while a page is open: open panels and a film's versions
let infoTimer = 0
const CHANNELS = { 1: 'Mono', 2: 'Stereo', 6: '5.1', 8: '7.1' }
function langName (code) {
  if (!code) return ''
  try { return new Intl.DisplayNames([navigator.language || 'en'], { type: 'language' }).of(code) || code } catch { return code }
}
const trackLine = t => [t.codec, t.channels ? CHANNELS[t.channels] || t.channels + ' channels' : '', langName(t.language), t.name].filter(Boolean).join(' · ')
function bitrate (bytes, secs) {
  const kbps = secs > 0 ? bytes * 8 / secs / 1000 : 0
  return !kbps ? '' : kbps >= 1000 ? (kbps / 1000).toFixed(1) + ' Mbps' : Math.round(kbps) + ' kbps'
}
// Download speed over the file's own bitrate: 1.5 or more keeps ahead of playback.
function headroom (e, d) {
  const secs = d.media && d.media.duration
  return d.health && d.health.rateBps > 0 && secs > 0 ? d.health.rateBps / (e.size / secs) : 0
}
function verdict (e, d) {
  const x = d && d.health
  if (!x) return null
  if (saved(e)) return ['Plays from this relay', 'ok']
  const r = headroom(e, d)
  if (r) return r >= 1.5 ? ['Plays smoothly', 'ok'] : r >= 1 ? ['May buffer', 'warn'] : ['Too slow to play', 'bad']
  if (x.wholePeers) return ['Full copy on ' + plural(x.wholePeers, 'peer', 'peers'), 'ok']
  if (x.peers) return ['Only partial copies connected', 'warn']
  if (x.open) return ['No peers for this copy', 'bad']
  return ['Not checked', '']
}
function healthTag (e) {
  infoEntries.set(e.key, e)
  if (readableHere(e)) infoWatched.add(e.key)
  const tag = h('span', { class: 'tag', 'data-health': e.key, style: 'margin-left:8px' })
  paintTag(tag, e, infoData.get(e.key))
  if (!infoData.has(e.key)) loadInfo(e.key)
  return tag
}
function paintTag (tag, e, d) {
  const v = verdict(e, d)
  tag.hidden = !v
  if (v) { tag.textContent = v[0]; tag.className = 'tag' + (v[1] ? ' ' + v[1] : '') }
}
const checkFile = e => h('button', { class: 'btn quiet', style: 'margin-left:8px', title: 'Tells peers this title is wanted, as Play does', onclick: ev => act(ev.currentTarget, () => loadInfo(e.key, true)) }, 'Check sources')
function infoRows (e, d) {
  if (!d && !readableHere(e)) return [h('div', { class: 'meta' }, 'File details have not been read.', S.settings && playable(e) ? checkFile(e) : null)]
  if (!d) return [h('div', { class: 'meta' }, 'Reading file details…')]
  if (d.error) return [h('div', { class: 'meta err' }, d.error)]
  const rows = []
  const row = (label, ...value) => rows.push(h('div', { class: 'info-row' }, h('span', null, label), h('span', null, ...value)))
  const m = d.media
  if (d.mediaDeferred) {
    row('Format', 'Not read yet: this relay does not hold the file',
      d.health && !e.locked ? checkFile(e) : null)
  } else if (m === undefined) row('Format', 'Reading the file header…')
  else if (!m) row('Format', 'Not recognised')
  else {
    row('Format', [m.container.toUpperCase(), duration(m.duration), bitrate(e.size, m.duration)].filter(Boolean).join(' · '))
    for (const v of m.video) row('Video', [v.codec, v.width && v.height ? v.width + '×' + v.height : '', v.hdr].filter(Boolean).join(' · '))
    m.audio.forEach((a, i) => row(m.audio.length > 1 ? 'Audio ' + (i + 1) : 'Audio', trackLine(a)))
    if (m.subtitles.length) row('Subtitles', m.subtitles.slice(0, 8).map(trackLine).join(', ') + (m.subtitles.length > 8 ? ', +' + (m.subtitles.length - 8) + ' more' : ''))
  }
  const x = d.health
  if (!x) return rows
  const v = verdict(e, d)
  const r = headroom(e, d)
  row('Health', h('span', { class: 'tag' + (v[1] ? ' ' + v[1] : '') }, v[0]),
    x.rateBps ? ' ' + [rate(x.rateBps) + ' from ' + plural(x.sources, 'peer', 'peers'), r ? r.toFixed(1) + '× the bitrate' : ''].filter(Boolean).join(' · ') : '')
  if (x.open) row('Peers', [x.peers + ' connected', x.wholePeers && x.wholePeers + ' with the whole file', x.lanPeers && x.lanPeers + ' on LAN', x.shared && 'counted on a shared older store'].filter(Boolean).join(' · '))
  if (x.otherCopies) row('Copies', 'Same file in ' + plural(x.otherCopies, 'other swarm', 'other swarms') + (x.usingOtherCopy ? ' · playing from one now' : ' · used when this one has no peers'))
  return rows
}
function infoPanel (e) {
  infoEntries.set(e.key, e)
  if (readableHere(e)) infoWatched.add(e.key)
  const box = h('div', { class: 'file-info', 'data-info': e.key }, infoRows(e, infoData.get(e.key)))
  if (!infoData.has(e.key)) loadInfo(e.key)
  return box
}
// A read already in flight is shared, so a caller waiting on it (the shelf's quality line) hears when it lands.
const infoPending = new Map()
function loadInfo (key, read) {
  if (!read && !readableHere(infoEntries.get(key))) return
  if (infoBusy.has(key) && !read) return infoPending.get(key)
  const p = readInfo(key, read)
  infoPending.set(key, p)
  return p
}
async function readInfo (key, read) {
  infoBusy.add(key)
  try {
    infoData.set(key, await api('/v1/entries/info?key=' + encodeURIComponent(key) + (read ? '&read=1' : '')))
  } catch (err) {
    infoData.set(key, { error: err.message })
  } finally {
    infoBusy.delete(key)
    infoPending.delete(key)
  }
  const e = infoEntries.get(key)
  for (const box of $('detailBody').querySelectorAll('[data-info]')) {
    if (box.dataset.info === key) box.replaceChildren(...infoRows(e, infoData.get(key)))
  }
  for (const tag of $('detailBody').querySelectorAll('[data-health]')) {
    if (tag.dataset.health === key) paintTag(tag, e, infoData.get(key))
  }
  // An album page's facts and rows are built from these reads, so they are redrawn as each header lands, and so
  // are a film's version labels.
  const am = $('detailBody').querySelector('[data-am]')
  const at = am && libraryTiles().find(x => x.key === am.dataset.am)
  if (at && at.items.some(i => i.e.key === key)) queueAlbumPaint(am, at)
  for (const lab of $('detailBody').querySelectorAll('[data-vlabel]')) {
    if (lab.dataset.vlabel === key) lab.textContent = versionLabel(e, Number(lab.dataset.vnum) || 1)
  }
  const pv = $('detailBody').querySelector('[data-prov]')
  const pt = pv && libraryTiles().find(x => x.key === pv.dataset.prov)
  if (pt && pv.dataset.entry === key) paintProvenanceBlock(pv, pt, e)
  queueLengthReady(key)
}
function pollInfo () {
  if (document.hidden) return
  for (const key of infoWatched) loadInfo(key)
}
// ---- A title, an album and an artist are places of their own (#title/…, #album/…, #artist/…), drawn into one
// region under the top bar. Leaving one returns to the room it came from, so Back lands on the same grid in the
// same place.
// What a page says when what it was about has gone. It carries the region's label, so the page keeps a name.
const goneNote = what => h('div', { class: 'empty', id: 'detailTitle' }, !S.loaded && !needsToken ? 'Loading the library…' : 'This ' + what + ' is no longer in the library.')
const playIcons = () => { const ic = h('span', { class: 'btn-ic' }); ic.innerHTML = ICON_PLAY + ICON_PAUSE; return ic }
const playIcon = () => { const ic = h('span', { class: 'btn-ic' }); ic.innerHTML = ICON_PLAY; return ic }
// What a page can do beyond its two main actions, in a menu. Real actions only: with none, there is no button.
function moreMenu (label, items) {
  const real = items.flat().filter(Boolean)
  if (!real.length) return null
  return h('button', { class: 'btn dots', 'aria-haspopup': 'dialog', 'aria-label': label, title: label, onclick: ev => openMenu(ev.currentTarget, label, real) }, '…')
}
function shuffled (list) {
  const pool = list.slice()
  for (let n = pool.length - 1; n > 0; n--) {
    const j = Math.floor(Math.random() * (n + 1))
    const swap = pool[n]
    pool[n] = pool[j]
    pool[j] = swap
  }
  return pool
}
let detailRenderSig = ''
let detailPlaceKey = ''
function computeDetailSignature () {
  const base = [
    tab,
    placeArg,
    history.state?.savedWatch,
    history.state?.savedListen,
    S.loaded ? 1 : 0,
    needsToken ? 1 : 0,
    S.status && S.status.privateRouting ? 1 : 0,
    (S.cast || S.chromecast) ? 1 : 0,
    [...infoShown].sort().join(',')
  ]
  if (tab === 'artist') {
    const albums = libraryTiles().filter(t => t.kind === 'album' && fold(t.artist || 'Unknown artist') === fold(placeArg || ''))
      .sort((a, b) => a.album.localeCompare(b.album))
    base.push(artistAll ? 1 : 0, albums.map(a => [a.key, a.album, a.items.map(i => [i.e.key, i.e.size || 0, heldBytes(i.e), i.e.local ? 1 : 0, i.e.locked ? 1 : 0, i.alts?.map(e => [e.key, heldBytes(e)])])]))
    return JSON.stringify(base)
  }
  const t = libraryTiles().find(x => x.key === placeArg)
  if (!t) {
    base.push('gone')
    return JSON.stringify(base)
  }
  const itemsSig = t.items.map(i => {
    const e = i.e
    const w = watchStore[watchId(e)]
    const altsSig = (i.alts || []).map(a => [a.key, a.id || '', a.local ? 1 : 0, a.cachedBytes || 0])
    return [e.key, e.id || '', e.title || '', e.size || 0, e.cachedBytes || 0, e.local ? 1 : 0, e.locked ? 1 : 0, e.private ? 1 : 0, e.source || '', i.season || 0, i.episode || 0, i.copies || 1, altsSig, w ? Math.round(w.at || 0) : 0, w ? Math.round(w.dur || 0) : 0]
  })
  const moreAlbums = t.kind === 'album' && t.artist
    ? relatedAlbums(t).map(x => x.key).sort()
    : []
  base.push(t.key, t.kind, t.title || '', t.album || '', t.artist || '', t.imdb || '', t.year || '', t.saved || 0, t.partial ? 1 : 0, t.releases || 0, (t.keys || []).slice().sort(), detailSeason == null ? '' : detailSeason, blurSpoilers ? 1 : 0, itemsSig, moreAlbums)
  return JSON.stringify(base)
}
function renderDetail (force = false) {
  const box = $('detailBody')
  if (detailArg !== placeArg) { detailArg = placeArg; detailSeason = null; artistAll = false }
  const curPlace = tab + ':' + placeArg
  const sig = computeDetailSignature()
  if (!force && sig === detailRenderSig && detailPlaceKey === curPlace && box.childElementCount > 0) {
    paintRows()
    return
  }
  const samePlace = detailPlaceKey === curPlace && box.childElementCount > 0
  const keepScrollY = samePlace ? window.scrollY : -1
  detailRenderSig = sig
  detailPlaceKey = curPlace
  infoWatched.clear()
  if (tab === 'artist') renderArtistPage(box, placeArg)
  else {
    const t = libraryTiles().find(x => x.key === placeArg)
    if (!t) { $('placeName').textContent = PLACES[tab]; box.replaceChildren(goneNote(tab === 'album' ? 'album' : 'title')) }
    else if (t.kind === 'album') renderAlbumPage(box, t)
    else renderTitlePage(box, t)
  }
  paintRows()
  if (keepScrollY > 0 && Math.abs(window.scrollY - keepScrollY) > 2) {
    window.scrollTo(0, keepScrollY)
  }
}

// ---- Calm Provenance Truth Line (Wave 1 #1): zero background probes; reads local metadata and already-cached infoData only.
function provenanceData (t, selected) {
  const items = t.items || []
  // Albums describe the whole release. Video details describe the file
  // behind Play, with availability still counted across the entire title.
  const bytes = selected ? selected.size : items.reduce((sum, i) => sum + (i.e.size || 0), 0)
  const sizeText = bytes ? size(bytes) : ''
  const from = sourceName(selected ? selected.source : items[0]?.e.source)
  const ytAll = t.kind === 'album' && items.length > 0 && allYt(t)
  const ytMix = t.kind === 'album' && !ytAll && hasYt(t)
  const scAll = selected ? isSc(selected) : items.length > 0 && items.every(i => isSc(i.e))
  const allLocal = selected ? selected.local : items.length > 0 && items.every(i => i.e.local)
  let summary = ''
  let originRow = ''
  if (ytAll) {
    summary = ['YouTube · AAC 128', sizeText].filter(Boolean).join(' · ')
    originRow = 'YouTube copy'
  } else if (scAll) {
    summary = ['SoundCloud · 128 kbps', sizeText].filter(Boolean).join(' · ')
    originRow = 'SoundCloud copy'
  } else if (ytMix) {
    const ytCount = items.filter(i => isYt(i.e)).length
    summary = [t.saved + ' saved', ytCount + ' YouTube', sizeText].filter(Boolean).join(' · ')
    originRow = from ? from + ' · mixed with YouTube' : 'At Home · mixed with YouTube'
  } else if (selected) {
    const here = saved(selected)
    const location = allLocal ? 'At Home' : here ? 'On device' : heldBytes(selected) > 0 ? 'Partly saved' : 'On the network'
    summary = [from, location, sizeText].filter(Boolean).join(' · ')
    originRow = from ? from + ' (followed channel)' : allLocal ? 'This relay (At Home)' : here ? 'Cached on this relay' : heldBytes(selected) > 0 ? 'This relay and peers' : 'Peer network'
  } else if (t.saved === items.length) {
    if (from) {
      summary = [from, 'On device', sizeText].filter(Boolean).join(' · ')
      originRow = from + ' (followed channel)'
    } else if (allLocal) {
      summary = ['At Home', sizeText].filter(Boolean).join(' · ')
      originRow = 'This relay (At Home)'
    } else {
      summary = ['On device', sizeText].filter(Boolean).join(' · ')
      originRow = 'Cached on this relay'
    }
  } else if (t.saved > 0 || t.partial) {
    summary = [from || 'At Home', t.saved + ' of ' + items.length + ' saved', sizeText].filter(Boolean).join(' · ')
    originRow = from ? from + ' (followed channel)' : 'This relay and peers'
  } else {
    summary = [from || 'On the network', sizeText].filter(Boolean).join(' · ')
    originRow = from ? from + ' (followed channel)' : 'Peer network'
  }
  let availRow = ''
  if (t.saved === items.length) availRow = items.length === 1 ? 'Saved here · ready to play' : 'All ' + items.length + ' files saved here'
  else if (t.saved > 0 || t.partial) availRow = t.saved + ' of ' + items.length + ' saved · streams rest on demand'
  else availRow = 'Streams on demand · no background probes'
  let formatRow = ''
  if (ytAll) {
    formatRow = ['AAC 128 kbps', sizeText].filter(Boolean).join(' · ')
  } else if (scAll) {
    formatRow = ['128 kbps', sizeText].filter(Boolean).join(' · ')
  } else if (t.kind === 'album') {
    const common = commonQuality(t)
    formatRow = [common || 'Audio file', sizeText].filter(Boolean).join(' · ')
  } else if (selected) {
    const cached = infoData.get(selected.key)
    const m = cached && cached.media
    const v = m && m.video && m.video[0]
    const a = m && m.audio && m.audio[0]
    const mediaDesc = [resLabel(v), v && v.codec, a && a.codec].filter(Boolean).join(' · ')
    formatRow = [mediaDesc || (m && m.container ? m.container.toUpperCase() : 'Read on Play'), sizeText].filter(Boolean).join(' · ')
  }
  return {
    summary: summary || 'On device',
    rows: [
      ['Origin', originRow || 'This relay'],
      ['Availability', availRow],
      ['Format', formatRow || 'Read on Play']
    ]
  }
}
function paintProvenanceBlock (wrap, t, selected) {
  const data = provenanceData(t, selected)
  const label = wrap.querySelector('.prov-text')
  if (label) label.textContent = data.summary
  const panel = wrap.querySelector('.prov-panel')
  if (panel) {
    panel.replaceChildren(...data.rows.map(([k, v]) => h('div', { class: 'prov-row' },
      h('span', { class: 'pk' }, k),
      h('span', { class: 'pv' }, v))))
  }
}
function provenanceBlock (t, selected) {
  const data = provenanceData(t, selected)
  const panel = h('div', { class: 'prov-panel', hidden: true },
    ...data.rows.map(([k, v]) => h('div', { class: 'prov-row' },
      h('span', { class: 'pk' }, k),
      h('span', { class: 'pv' }, v))))
  const btn = h('button', {
    class: 'prov-trigger',
    type: 'button',
    'aria-expanded': 'false',
    onclick: () => {
      const next = panel.hidden
      panel.hidden = !next
      btn.setAttribute('aria-expanded', String(next))
    }
  }, h('span', { class: 'prov-text' }, data.summary), h('span', { class: 'prov-chev', 'aria-hidden': 'true' }, '▾'))
  return h('div', { class: 'prov-wrap', 'data-prov': t.key, 'data-entry': selected?.key }, btn, panel)
}
// ---- An album: its cover stays in view beside the tracks, and what the album is sits above them. What it holds
// is one line of facts; how it sounds and where it is sit under it, quieter.
const albumTracks = t => t.items.map(i => i.e).filter(canQueue)
function albumFacts (t) {
  const secs = albumSecs(t)
  return [plural(t.items.length, 'track', 'tracks'), secs ? Math.round(secs / 60) + ' min' : ''].filter(Boolean).join(' · ')
}
function albumQuietLine (t) {
  const bytes = t.items.reduce((n, i) => n + (i.e.size || 0), 0)
  const verdict = albumVerdict(t)
  const rest = [bytes ? size(bytes) : '', tileState(t)[0], t.releases > 1 ? 'from ' + t.releases + ' releases' : ''].filter(Boolean).join(' · ')
  return [h('span', { 'data-av': t.key }, verdict), h('span', null, (verdict && rest ? ' · ' : '') + rest)]
}
function relatedAlbums (t) {
  return libraryTiles().filter(x => x.kind === 'album' && x.key !== t.key && fold(x.artist || '') === fold(t.artist) && (!savedMusicView() || heldHere(x)))
}
function renderAlbumPage (box, t) {
  $('placeName').textContent = t.album
  const songs = savedMusicView() ? heldAlbum(t) : t
  const list = albumTracks(songs)
  const common = commonQuality(songs)
  const discs = [...new Set(songs.items.map(i => i.season))].sort((a, b) => a - b)
  const also = albumAlso(t)
  const more = t.artist ? relatedAlbums(t) : []
  box.replaceChildren(h('div', { class: 'page' },
    h('div', { class: 'page-art' }, albumArt(t, 'xl')),
    h('div', { class: 'page-head' },
      h('div', { class: 'eyebrow' }, 'Album'),
      h('h2', { id: 'detailTitle', class: 'page-title big' }, t.album),
      t.artist
        ? h('a', { class: 'page-by', href: '#artist/' + encodeURIComponent(t.artist) }, t.artist)
        : h('div', { class: 'page-by dim' }, 'Unknown artist'),
      h('div', { class: 'facts', 'data-am': t.key }, albumFacts(t)),
      h('div', { class: 'facts quiet', 'data-aq': t.key }, albumQuietLine(t)),
      allYt(t) ? h('div', { class: 'tag-row' }, h('span', { class: 'tag' }, 'Lossy')) : null,
      h('div', { class: 'facts quiet', 'data-ay': t.key, hidden: !also }, also)),
    h('div', { class: 'page-acts' },
      list.length ? h('button', { class: 'btn primary', 'data-album': t.key, onclick: () => toggleAlbum(songs) }, playIcons(), h('span', null, 'Play')) : null,
      list.length > 1 ? h('button', { class: 'btn', onclick: () => startShuffled(list, t.title) }, 'Shuffle') : null,
      moreMenu('More', [...queueOptions(list, t.title), albumDeleteBtn(t)])),
    provenanceBlock(t),
    h('div', { class: 'page-body' },
      discs.map(d => [
        discs.length > 1 ? h('h4', { class: 'disc-head' }, 'Disc ' + d) : null,
        h('div', { class: 'rows tracks' }, songs.items.filter(i => i.season === d).map(i => trackRow(i, songs, common)))]).flat(),
      more.length ? h('h3', { class: 'sec-head' }, 'More by ' + t.artist) : null,
      more.length ? h('div', { class: 'album-grid' }, more.sort((a, b) => a.album.localeCompare(b.album)).map(albumCard)) : null)))
}

// ---- An artist: their albums, then their tracks. Nothing in the system holds a picture of a person, so the work
// itself is the page.
const ARTIST_TRACKS = 8
let artistAll = false
function renderArtistPage (box, name) {
  const savedOnly = savedMusicView()
  const albums = libraryTiles().filter(t => t.kind === 'album' && fold(t.artist || 'Unknown artist') === fold(name || '') && (!savedOnly || heldHere(t)))
    .sort((a, b) => a.album.localeCompare(b.album))
  $('placeName').textContent = name || 'Artist'
  if (!albums.length) { box.replaceChildren(goneNote('artist')); return }
  const label = albums[0].artist || 'Unknown artist'
  const pairs = (savedOnly ? albums.map(heldAlbum) : albums).flatMap(t => t.items.map(i => ({ t, i })))
  const list = pairs.map(p => p.i.e).filter(canQueue)
  const shown = artistAll ? pairs : pairs.slice(0, ARTIST_TRACKS)
  box.replaceChildren(h('div', { class: 'page wide' },
    h('div', { class: 'page-head' },
      h('div', { class: 'eyebrow' }, 'Artist'),
      h('h2', { id: 'detailTitle', class: 'page-title big' }, label),
      h('div', { class: 'facts' }, [plural(albums.length, 'album', 'albums'), plural(pairs.length, 'track', 'tracks')].join(' · '))),
    h('div', { class: 'page-acts' },
      list.length ? h('button', { class: 'btn primary', onclick: () => startQueue(list, list[0], label) }, playIcon(), h('span', null, 'Play')) : null,
      list.length > 1 ? h('button', { class: 'btn', onclick: () => startShuffled(list, label) }, 'Shuffle') : null,
      moreMenu('More', queueOptions(list, label))),
    h('div', { class: 'page-body' },
      h('h3', { class: 'sec-head' }, 'Albums'),
      h('div', { class: 'album-grid' }, albums.map(albumCard)),
      h('h3', { class: 'sec-head' }, 'Tracks'),
      h('div', { class: 'rows tracks flat' }, shown.map(p => songRow(p.t, p.i))),
      !artistAll && pairs.length > ARTIST_TRACKS
        ? h('div', { class: 'more' }, h('button', { class: 'btn', onclick: () => { artistAll = true; renderDetail(true) } }, 'Show all ' + pairs.length))
        : null)))
}
// One track away from its album: its name, who plays it and which album it is on. No length and no file header,
// because a list of every track would read a header for each one.
function songRow (t, i) {
  const e = i.e
  const by = (e.music && e.music.artist) || t.artist || ''
  const btn = h('button', { class: 'track-play flat', disabled: !canQueue(e), title: cannotQueue(e), 'aria-label': 'Play ' + trackName(e), onclick: () => isCurrent(e) ? musicToggle('selection') : startQueue(albumTracks(t), e, t.title) })
  btn.insertAdjacentHTML('beforeend', ICON_PLAY + ICON_PAUSE)
  btn.append(h('span', { class: 'track-name' }, trackName(e)))
  const go = () => { if (canQueue(e)) isCurrent(e) ? musicToggle('selection') : startQueue(albumTracks(t), e, t.title) }
  return h('div', { class: 'row-item', 'data-track': e.key, 'data-name': trackName(e) },
    rowHit('Play ' + trackName(e), go),
    btn,
    h('span', { class: 'track-by' }, by),
    h('a', { class: 'track-of', href: '#album/' + encodeURIComponent(t.key) }, t.album),
    heartBtn(e, t),
    moreMenu('More', queueOptions([e], t.title)))
}

// ---- A title: what it is, how to start it, and the files under it. A film lists its versions, a series its
// episodes a season at a time, a clip just itself.
const pad2 = n => String(n).padStart(2, '0')
const epCode = i => 'S' + pad2(i.season) + 'E' + pad2(i.episode)
const epWords = i => 'S' + i.season + ' E' + i.episode
const RES_TIERS = [[3840, '2160p'], [2560, '1440p'], [1920, '1080p'], [1280, '720p'], [854, '480p']]
function resLabel (v) {
  if (!v || !v.width) return ''
  for (const tier of RES_TIERS) if (v.width >= tier[0]) return tier[1]
  return v.height ? v.height + 'p' : ''
}
// A version is chosen by its picture and its sound, not by a number. The number stands in until a header is read;
// nothing here asks for one, the row's own health check is what reads it.
function versionLabel (e, n) {
  const m = (infoData.get(e.key) || {}).media || {}
  const v = (m.video || [])[0]
  const a = (m.audio || [])[0]
  const sound = a ? [langName(a.language), CHANNELS[a.channels] || '', a.codec].filter(Boolean).join(' ') : ''
  return [resLabel(v), v && v.hdr ? v.hdr : '', sound].filter(Boolean).join(' · ') || 'Version ' + n
}
// Where a title is: the file left part way, else the one after the last finished, else the first.
function nextUp (t) {
  let part = null
  let done = -1
  t.items.forEach((i, n) => {
    const w = watchStore[watchId(i.e)]
    if (!w || !(w.dur > 0)) return
    const pct = w.at / w.dur
    if (pct >= 0.02 && pct <= 0.95) { if (!part || (w.t || 0) > (part.w.t || 0)) part = { i, w, verb: 'Resume' } }
    else if (pct > 0.95) done = Math.max(done, n)
  })
  if (part) return part
  if (t.kind === 'show' && done >= 0 && done + 1 < t.items.length) return { i: t.items[done + 1], w: null, verb: 'Next episode' }
  return { i: t.items[0], w: null, verb: 'Play' }
}
function entrySourcesTarget (e, t) {
  if (!e) return null
  const isMovieOrShow = (t && (t.kind === 'movie' || t.kind === 'show')) || /^imdb:tt\\d+/i.test(e.id || '') || (e.season != null && e.episode != null)
  if (!isMovieOrShow) return null
  const m = /^imdb:(tt\\d+)/i.exec(e.id || '')
  const imdbId = (t && t.imdb) || (m ? m[1].toLowerCase() : '')
  const isShow = (t && t.kind === 'show') || (e.season != null && e.episode != null)
  const title = (t && t.title) || e.baseTitle || e.title || imdbId
  const year = (t && t.year) || e.year || null
  const season = isShow ? (e.season != null ? e.season : 1) : null
  const episode = isShow ? (e.episode != null ? e.episode : 1) : null
  const id = imdbId ? ('imdb:' + imdbId + (season != null && episode != null ? ':s' + String(season).padStart(2, '0') + 'e' + String(episode).padStart(2, '0') : '')) : (e.id || '')
  return { id, imdbId, type: isShow ? 'series' : 'movie', title, year: year ? Number(String(year).slice(0, 4)) || null : null, season, episode }
}
async function playOrCascade (e, t, btn, at, fromQueue = false, savedOnly = savedWatchView()) {
  if (!e) return
  if (!fromQueue) primeAudioGesture()
  if (savedOnly) {
    const current = fromQueue ? e : heldVideoEntry(e)
    if (!current) return toast('This file is no longer saved here.')
    return play(current, at, fromQueue, true)
  }
  if (e.local || (e.size > 0 && e.cachedBytes >= e.size)) return play(e, at, fromQueue, false)
  const target = entrySourcesTarget(e, t)
  if (target && extCfg && extCfg.capabilities && extCfg.capabilities.ready) {
    return playExternalTitle(target, btn, fromQueue)
  }
  return play(e, at, fromQueue, false)
}
const SPOILER_KEY = 'peartube.blurSpoilers.v1'
let blurSpoilers = false
try { blurSpoilers = localStorage.getItem(SPOILER_KEY) === '1' } catch (err) { /* ignore storage errors */ }
function isEpisodeWatched (e) {
  const w = watchStore[watchId(e)]
  return Boolean(w && w.dur > 0 && (w.at / w.dur) > 0.90)
}
function detailTitleEl (imdb, title) {
  const heading = h('h2', { id: 'detailTitle', class: 'page-title big' }, title)
  if (!imdb) return heading
  const wrap = h('div', { class: 'detail-title-wrap' }, heading)
  const logo = h('img', { class: 'detail-logo', alt: title, loading: 'eager', hidden: true, src: '/v1/logo/' + imdb + '?optional=1' })
  logo.onload = () => { heading.classList.add('vh'); logo.hidden = false }
  logo.onerror = () => logo.remove()
  wrap.appendChild(logo)
  return wrap
}
function cinemaBackdropEl (imdb, pageEl) {
  if (!imdb) return null
  const hero = h('div', { class: 'cinema-hero', 'aria-hidden': 'true' })
  const img = h('img', { class: 'cinema-backdrop', alt: '', loading: 'eager', src: '/v1/backdrop/' + imdb + '?optional=1' })
  img.onerror = () => {
    hero.remove()
    if (pageEl) pageEl.classList.remove('has-backdrop')
  }
  hero.append(img, h('div', { class: 'cinema-scrim', 'aria-hidden': 'true' }))
  return hero
}
function renderTitlePage (box, t) {
  $('placeName').textContent = t.title
  const kindWord = t.kind === 'movie' ? 'Movie' : t.kind === 'show' ? 'Series' : 'Clip'
  const candidates = watchCandidates(t)
  if (!candidates.items.length) {
    box.replaceChildren(h('div', { class: 'empty', id: 'detailTitle' }, t.title + ' is no longer saved here.'))
    return
  }
  const up = nextUp(candidates)
  const e = up.i.e
  prewarmEntry(e)
  const from = sourceName(e.source)
  const accessNote = e.locked ? 'Subscriber pass needed' : (e.private ? 'Subscribers only' : '')
  const srcTarget = entrySourcesTarget(e, t)
  const pageEl = h('div', { class: 'page title-page' + (t.imdb ? ' has-backdrop' : '') })
  const hero = cinemaBackdropEl(t.imdb, pageEl)
  if (hero) pageEl.append(hero)
  pageEl.append(
    h('div', { class: 'page-art' }, posterBox(t.imdb ? '/v1/poster/' + t.imdb : null, t.title, '', t.kind)),
    h('div', { class: 'page-head' },
      h('div', { class: 'eyebrow' }, kindWord),
      detailTitleEl(t.imdb, t.title),
      h('div', { class: 'facts' }, [tileLine(t), tileState(t)[0], accessNote, from && 'from ' + from].filter(Boolean).join(' · '))),
    h('div', { class: 'page-acts' },
      !playable(e)
        ? h('span', { class: 'tag warn' }, e.locked ? 'Subscriber pass needed' : 'No playable file')
        : h('button', { class: 'btn primary', 'data-play': true, onpointerenter: () => prewarmEntry(e), onpointerdown: () => prewarmEntry(e), onclick: ev => (t.kind === 'show' ? startShowQueue(candidates, up.i, false) : playOrCascade(e, t, ev.currentTarget)) }, playIcon(),
          h('span', null, up.verb + (t.kind === 'show' ? ' ' + epWords(up.i) : ''))),
      t.kind === 'show' && candidates.items.filter(i => playable(i.e)).length > 1
        ? h('button', { class: 'btn', 'data-shuffle': true, onclick: () => startShowQueue(candidates, null, true) }, heroIcon('shuffle'), 'Shuffle')
        : null,
      playable(e) && t.kind !== 'show'
        ? h('button', { class: 'btn', onclick: () => enqueueVideo(videoEntry(e, t.title, kindWord)) }, 'Add to queue')
        : null,
      srcTarget
        ? h('button', { class: 'btn', onclick: ev => openExternalSources(srcTarget, ev.currentTarget) }, 'Sources')
        : null,
      up.w ? h('span', { class: 'facts quiet' }, timeLeft(up.w.dur - up.w.at)) : null,
      e.locked ? null : castButton(e),
      e.locked ? null : downloadBtn(e),
      moreMenu('More actions', [copyBtn('Copy link', e.magnetUrl), deleteBtn(e, false)])),
    provenanceBlock(t, e),
    h('div', { class: 'page-body' }, titleBody(candidates)))
  let simHost = null
  if ((t.kind === 'movie' || t.kind === 'show') && !(S.status && S.status.privateRouting)) {
    const mediaType = t.kind === 'show' ? 'series' : 'movie'
    const baseTarget = { imdbId: t.imdb || '', title: t.title, type: mediaType, year: t.year || null, genres: [] }
    const simKey = similarCacheKey(baseTarget)
    const existingSim = box.querySelector('.page-similar')
    if (existingSim && existingSim.dataset.simKey === simKey && existingSim.childElementCount > 0) {
      simHost = existingSim
    } else {
      simHost = h('div', { class: 'page-similar', 'data-sim-key': simKey })
      const cachedSim = similarTitlesCache.get(simKey)
      if (cachedSim && cachedSim.length) {
        const sec = renderSimilarSection(cachedSim, mediaType, 'h3', baseTarget)
        if (sec) simHost.replaceChildren(sec)
      } else {
        ;(async () => {
          let target = baseTarget
          if (t.imdb) {
            const det = await api('/v1/catalog/title/' + encodeURIComponent(t.imdb) + '?optional=1&type=' + encodeURIComponent(mediaType)).catch(() => null)
            if (det) target = { ...baseTarget, ...det, type: mediaType }
          }
          const sim = await loadSimilarTitles(target).catch(() => [])
          if (!simHost.isConnected || !sim.length) return
          const sec = renderSimilarSection(sim, mediaType, 'h3', target)
          if (sec) simHost.replaceChildren(sec)
        })()
      }
    }
  }
  box.replaceChildren(...(simHost ? [pageEl, simHost] : [pageEl]))
}
function titleBody (t) {
  if (t.kind === 'show') {
    const seasons = [...new Set(t.items.map(i => i.season))]
    if (detailSeason == null || !seasons.includes(detailSeason)) detailSeason = seasons[0]
    const seasonItems = t.items.filter(i => i.season === detailSeason)
    const multiEp = t.items.length > 1
    const spoilerToggle = multiEp
      ? h('button', {
        class: 'chip',
        id: 'spoilerBlurBtn',
        type: 'button',
        'aria-pressed': String(blurSpoilers),
        onclick: () => {
          blurSpoilers = !blurSpoilers
          try { localStorage.setItem(SPOILER_KEY, blurSpoilers ? '1' : '0') } catch (err) { /* ignore storage errors */ }
          renderDetail(true)
        }
      }, 'Blur unwatched spoilers')
      : null
    const epRows = seasonItems.map(i => {
      const row = fileRow(epLabel(i, t), i.e, false, epCode(i), () => startShowQueue(t, i, false))
      if (multiEp && blurSpoilers && !isEpisodeWatched(i.e)) {
        row.classList.add('spoiler-row')
        row.dataset.spoiler = '1'
        row.addEventListener('click', ev => {
          if (ev.target.closest('button, a')) return
          row.classList.toggle('revealed')
        })
      }
      return row
    })
    return [
      seasons.length > 1
        ? h('div', { class: 'seasons', role: 'group', 'aria-label': 'Season' }, seasons.map(s => h('button', {
          class: 'chip',
          'aria-pressed': String(s === detailSeason),
          onclick: () => { detailSeason = s; renderDetail(true) }
        }, 'Season ' + s)))
        : null,
      h('div', { class: 'sec-bar' },
        h('h3', { class: 'sec-head' }, plural(seasonItems.length, 'episode', 'episodes')),
        spoilerToggle),
      h('div', { class: 'rows' }, epRows)]
  }
  if (t.items.length > 1) {
    // A film's versions are few, so each row shows its verdict; a show's episodes check only under File info.
    return [h('h3', { class: 'sec-head' }, plural(t.items.length, 'version', 'versions')),
      h('div', { class: 'rows' }, t.items.map((i, n) => fileRow(
        h('span', { 'data-vlabel': i.e.key, 'data-vnum': String(n + 1) }, versionLabel(i.e, n + 1)), i.e, n < 8, 'Version ' + (n + 1))))]
  }
  return [infoPanel(t.items[0].e)]
}
// An episode row names the number and then the file, unless the file only repeats the series.
function epLabel (i, t) {
  const title = i.e.title || ''
  const extra = title && fold(title) !== fold(t.title) && fold(title) !== fold(epCode(i)) ? title : ''
  return extra ? h('span', null, epCode(i), h('span', { class: 'ep-name' }, extra)) : epCode(i)
}
function leaveDetail () {
  const room = '#' + (DETAIL_ROOM[tab] || 'home')
  if (cameFrom === DETAIL_ROOM[tab]) history.back()
  else location.hash = room
}
$('detailClose').onclick = leaveDetail
// Escape leaves a page, the way Back does. Anything else that is open takes the key first.
addEventListener('keydown', ev => {
  if (ev.key !== 'Escape' || ev.defaultPrevented || overlay) return
  if ($('playerModal').classList.contains('open')) return
  if (DETAIL_ROOM[tab]) leaveDetail()
  else if (tab === 'similar') {
    if (cameFrom) history.back()
    else location.hash = '#watch'
  }
})

// ---- Channels
$('followForm').onsubmit = async ev => {
  ev.preventDefault()
  const val = $('followInput').value.trim()
  const alias = $('followName').value.trim()
  if (!val) { say('followMsg', 'Add a channel key, a link or a pass.', true); $('followInput').focus(); return }
  await act(ev.submitter, async () => {
    const access = /^peartube:(?:[/][/])?access[/]/i.test(val)
    const body = HEX.test(val) ? { key: val.toLowerCase(), kind: 'channel', alias } : { uri: val, alias }
    const r = await api(access ? '/v1/open' : '/v1/sources', { body })
    $('followInput').value = ''
    $('followName').value = ''
    say('followMsg', access ? 'Pass saved and channel followed.' : 'Following ' + ((r.source && r.source.alias) || short((r.source && r.source.key) || '')) + '.')
    refresh()
  }, 'followMsg')
}
$('writerForm').onsubmit = async ev => {
  ev.preventDefault()
  const writer = $('writerInput').value.trim().toLowerCase()
  const role = $('writerRole').value
  const alias = $('writerName').value.trim()
  if (!writer) { say('writerMsg', 'Add the device’s key to allow it to write.', true); $('writerInput').focus(); return }
  await act(ev.submitter, async () => {
    S.identity = await api('/v1/identity/writers', { body: { writer, role, alias } })
    $('writerInput').value = ''
    $('writerName').value = ''
    say('writerMsg', 'Added ' + (alias || short(writer)) + '.')
    refresh()
  }, 'writerMsg')
}
$('recoverForm').onsubmit = async ev => {
  ev.preventDefault()
  const mnemonic = $('recoverInput').value.trim()
  if (!mnemonic) { say('recoverMsg', 'Add the 12 words that came with the channel.', true); $('recoverInput').focus(); return }
  await act(ev.submitter, async () => {
    S.identity = await api('/v1/identity/recover', { body: { mnemonic } })
    $('recoverInput').value = ''
    say('recoverMsg', 'Channel restored. The 12 words were discarded after deriving your vault key.')
    refresh()
  }, 'recoverMsg')
}

function hexToBytes (hex) {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}
function bytesToHex (buf) {
  return Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('')
}
function bytesToB64Url (buf) {
  let s = ''
  const u8 = new Uint8Array(buf)
  for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i])
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}
function b64UrlToBytes (s) {
  const pad = s.replaceAll('-', '+').replaceAll('_', '/') + '==='.slice((s.length + 3) % 4)
  const raw = atob(pad)
  const out = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}
$('vaultPasskeyBtn').onclick = ev => act(ev.currentTarget, async () => {
  if (!window.PublicKeyCredential || !navigator.credentials) throw new Error('Passkeys require a secure context (HTTPS or localhost).')
  const { challengeHex, saltHex } = await api('/v1/vault/passkey/challenge', { body: {} })
  const saltBytes = hexToBytes(saltHex)
  const rpId = location.hostname
  const cred = await navigator.credentials.create({
    publicKey: {
      rp: { name: 'PearTube Vault', id: rpId },
      user: { id: hexToBytes(challengeHex.slice(0, 32)), name: 'peartube-owner', displayName: 'PearTube Owner' },
      challenge: hexToBytes(challengeHex),
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
      extensions: { prf: { eval: { first: saltBytes } } }
    }
  })
  const ext = cred && cred.getClientExtensionResults ? cred.getClientExtensionResults() : {}
  const first = ext && ext.prf && ext.prf.results && ext.prf.results.first
  if (!first) throw new Error('This browser or authenticator does not support Passkey PRF encryption.')
  const prfOutputHex = bytesToHex(first)
  const credentialId = bytesToB64Url(cred.rawId)
  const payload = { kind: 'passkey', label: 'Passkey (' + rpId + ')', credentialId, rpId, saltHex, prfOutputHex }
  if (S.vault && S.vault.configured) {
    await askVault('/v1/vault/slots', { body: payload }, 'vault')
  } else {
    await askVault('/v1/vault/setup', { body: payload }, 'status')
  }
  say('vaultMsg', 'Passkey added to vault.')
  refresh()
}, 'vaultMsg')
$('vaultPassBtn').onclick = ev => act(ev.currentTarget, async () => {
  const passphrase = $('vaultPassInput').value
  if (!passphrase || passphrase.length < 4) throw new Error('Enter a passphrase of at least 4 characters.')
  if (S.vault && S.vault.configured) {
    await askVault('/v1/vault/slots', { body: { kind: 'passphrase', label: 'Passphrase', passphrase } }, 'vault')
    say('vaultMsg', 'Passphrase slot added.')
  } else {
    await askVault('/v1/vault/setup', { body: { passphrase, slotLabel: 'Passphrase' } }, 'status')
    say('vaultMsg', 'Vault encrypted with passphrase.')
  }
  $('vaultPassInput').value = ''
  refresh()
}, 'vaultMsg')
$('vaultUnlockPasskeyBtn').onclick = ev => act(ev.currentTarget, async () => {
  if (!window.PublicKeyCredential || !navigator.credentials) throw new Error('Passkeys require a secure context (HTTPS or localhost).')
  const slots = ((S.vault && S.vault.slots) || []).filter(s => s.kind === 'passkey' && s.credentialId && s.salt)
  if (!slots.length) throw new Error('No Passkey slot enrolled on this vault.')
  const slot = slots[0]
  const { challengeHex } = await api('/v1/vault/passkey/challenge', { body: {} })
  const assertion = await navigator.credentials.get({
    publicKey: {
      challenge: hexToBytes(challengeHex),
      rpId: slot.rpId || location.hostname,
      allowCredentials: [{ type: 'public-key', id: b64UrlToBytes(slot.credentialId) }],
      userVerification: 'required',
      extensions: { prf: { eval: { first: hexToBytes(slot.salt) } } }
    }
  })
  const ext = assertion && assertion.getClientExtensionResults ? assertion.getClientExtensionResults() : {}
  const first = ext && ext.prf && ext.prf.results && ext.prf.results.first
  if (!first) throw new Error('Passkey did not return PRF output.')
  await askVault('/v1/vault/unlock', { body: { slotId: slot.id, prfOutputHex: bytesToHex(first) } }, 'status')
  say('vaultMsg', 'Vault unlocked with Passkey.')
  refresh()
}, 'vaultMsg')
$('vaultUnlockPassBtn').onclick = ev => act(ev.currentTarget, async () => {
  const passphrase = $('vaultPassInput').value
  if (!passphrase) throw new Error('Enter your vault passphrase.')
  await askVault('/v1/vault/unlock', { body: { passphrase } }, 'status')
  $('vaultPassInput').value = ''
  say('vaultMsg', 'Vault unlocked.')
  refresh()
}, 'vaultMsg')
$('vaultLockBtn').onclick = ev => act(ev.currentTarget, async () => {
  await askVault('/v1/vault/lock', { body: {} })
  say('vaultMsg', 'Vault locked and keys cleared from memory.')
  refresh()
}, 'vaultMsg')
$('pairStartBtn').onclick = ev => act(ev.currentTarget, async () => {
  S.pair = await api('/v1/pair/start', { body: { deviceName: 'PearTube Relay' } })
  say('pairMsg', 'Scan this QR code or enter the invite code on your new device within 5 minutes.')
  render()
}, 'pairMsg')
$('pairCancelBtn').onclick = ev => act(ev.currentTarget, async () => {
  S.pair = await api('/v1/pair/cancel', { body: {} })
  say('pairMsg', 'Pairing session cancelled.')
  render()
}, 'pairMsg')
$('pairCopyCodeBtn').onclick = () => { if (S.pair && S.pair.code) copyText(S.pair.code) }
$('pairCopyUriBtn').onclick = () => { if (S.pair && S.pair.uri) copyText(S.pair.uri) }
$('pairApproveBtn').onclick = ev => act(ev.currentTarget, async () => {
  const reqId = S.pair && S.pair.pendingRequest ? S.pair.pendingRequest.requestId : ''
  const r = await api('/v1/pair/approve', { body: { requestId: reqId } })
  S.pair = r.pair
  say('pairMsg', 'Approved ' + (r.deviceName || 'new device') + '. Everything will sync automatically.')
  refresh()
}, 'pairMsg')
$('pairDenyBtn').onclick = ev => act(ev.currentTarget, async () => {
  const reqId = S.pair && S.pair.pendingRequest ? S.pair.pendingRequest.requestId : ''
  const r = await api('/v1/pair/deny', { body: { requestId: reqId } })
  S.pair = r.pair
  say('pairMsg', 'Denied pairing request.')
  render()
}, 'pairMsg')

function copying (key) {
  if (!sval('replicate')) return false
  const only = sval('replicateSources') || []
  return !only.length || only.includes(key)
}
// Keeping a copy of one source: replicate everything, or only the listed sources.
async function keepCopy (key, on) {
  const followed = (S.sources.sources || []).filter(s => !s.writable).map(s => s.key)
  const only = sval('replicateSources') || []
  if (on) {
    if (!sval('replicate')) return saveSettings({ replicate: true, replicateSources: [key] })
    if (only.length && !only.includes(key)) return saveSettings({ replicateSources: [...only, key] })
    return
  }
  const next = (only.length ? only : followed.concat(key)).filter(k => k !== key)
  return saveSettings(next.length ? { replicateSources: [...new Set(next)] } : { replicate: false, replicateSources: [] })
}
function envNote (key) {
  const s = setting(key)
  return s && s.source === 'env' ? 'From ' + s.env : ''
}
// A switch sends its change and stays in reach: the redraw that follows gives focus back (its data-fk names it), and a
// press while the change is in flight waits for it instead of racing it.
function switchRow (label, checked, onchange, { disabled = false, note = '', fk = '' } = {}) {
  const input = h('input', { id: fk ? 'sw-' + fk : null, 'data-fk': fk || null, type: 'checkbox', role: 'switch', checked: Boolean(checked), 'aria-busy': 'false', title: disabled ? 'Off with private routing.' : null })
  let busy = false
  input.addEventListener('click', e => { if (busy || disabled) e.preventDefault() })
  input.onchange = async () => {
    busy = true
    input.setAttribute('aria-busy', 'true')
    try { await onchange(input.checked) } catch (err) { toast(err.message) } finally {
      busy = false
      input.setAttribute('aria-busy', 'false')
      render()
      // The row is drawn again around its switch: a keyboard or pointer user keeps the same switch under their hands.
      const twin = fk && document.querySelector('[data-fk="' + fk + '"]')
      if (twin && (!document.activeElement || document.activeElement === document.body)) twin.focus({ preventScroll: true })
    }
  }
  return h('label', { class: 'switch' }, input, h('span', null, label), note ? h('span', { class: 'tag' }, note) : null)
}

function renderChannels () {
  const st = S.status
  const src = S.sources
  const ident = S.identity
  const canEdit = Boolean(S.settings)
  const published = new Set((src.published || []).map(p => p.key))
  const mineRows = [
    h('div', { class: 'item' }, h('div', { class: 'info' }, h('div', { class: 'name' }, 'Channel'), h('div', { class: 'meta' }, 'Share publicly · ' + short(st.channel))),
      h('div', { class: 'acts' }, copyBtn('Copy link', st.channel ? 'peartube://channel/' + st.channel : '')))
  ]
  if (canEdit && st.writer) {
    mineRows.push(h('div', { class: 'item' }, h('div', { class: 'info' }, h('div', { class: 'name' }, 'This device'), h('div', { class: 'meta' }, 'Device writer key · ' + short(st.writer))),
      h('div', { class: 'acts' }, copyBtn('Copy key', st.writer))))
  }
  if (canEdit && ident && ident.accessUri) {
    mineRows.push(h('div', { class: 'item' }, h('div', { class: 'info' }, h('div', { class: 'name' }, 'Subscriber pass'), h('div', { class: 'meta' }, 'Epoch ' + ident.epoch + ' · unlocks subscriber videos')),
      h('div', { class: 'acts' },
        copyBtn('Copy pass', ident.accessUri),
        h('button', { class: 'btn quiet', onclick: e => act(e.currentTarget, async () => { S.identity = await api('/v1/identity/epoch', { body: {} }); toast('Rotated to epoch ' + S.identity.epoch); render() }) }, 'Rotate pass'))))
  }
  $('mine').replaceChildren(...mineRows)
  $('devicesWrap').hidden = !canEdit
  if (canEdit) {
    const writers = (ident && ident.writers) || []
    const ownerCount = writers.filter(w => !w.role || w.role === 'owner').length
    const hasAccountAdmin = Boolean(ident && ident.role === 'owner') || Boolean(S.vault && S.vault.configured && !S.vault.locked)
    $('devices').replaceChildren(...(writers.length ? writers.map(w => {
      const customAlias = w.alias && w.alias.toLowerCase() !== 'primary' ? w.alias : ''
      const label = (customAlias || short(w.key)) + (w.self ? ' (this relay)' : '')
      const isOwner = !w.role || w.role === 'owner'
      const canRemove = !w.self && (!isOwner || ownerCount > 1 || hasAccountAdmin)
      return h('div', { class: 'item' },
        h('div', { class: 'info' },
          h('div', { class: 'name' }, label),
          h('div', { class: 'meta' }, (w.role || 'owner') + ' · ' + short(w.key))),
        h('div', { class: 'acts' },
          h('button', { class: 'btn quiet', onclick: e => {
            const next = window.prompt('Device name', customAlias)
            if (next === null) return
            const clean = next.trim()
            if (!clean) return
            act(e.currentTarget, async () => { S.identity = await api('/v1/identity/writers/' + w.key, { method: 'PATCH', body: { name: clean } }); render() })
          } }, 'Rename'),
          canRemove ? h('button', { class: 'btn quiet', onclick: e => act(e.currentTarget, async () => { S.identity = await api('/v1/identity/writers/' + w.key, { method: 'DELETE' }); render() }) }, 'Remove') : null))
    })
      : [h('div', { class: 'empty' }, 'Only this relay writes to your channel.')]))
    const vlt = S.vault
    if (vlt) {
      const hasPasskey = (vlt.slots || []).some(s => s.kind === 'passkey')
      const hasPass = (vlt.slots || []).some(s => s.kind === 'passphrase')
      $('vaultSummary').textContent = !vlt.configured
        ? 'Vault encryption is off. Add a Passkey or passphrase to encrypt.'
        : vlt.locked
          ? 'Locked · secret keys are cleared from RAM.' + (vlt.pendingCount ? ' ' + vlt.pendingCount + ' sealed updates waiting.' : '')
          : 'Unlocked · ' + (vlt.slots || []).length + ' unlock method' + ((vlt.slots || []).length === 1 ? '' : 's') + ' enrolled.'
      $('vaultPasskeyBtn').hidden = Boolean(vlt.locked)
      $('vaultPassBtn').hidden = Boolean(vlt.locked)
      $('vaultPassBtn').textContent = vlt.configured ? 'Add Passphrase' : 'Lock with Passphrase'
      $('vaultUnlockPasskeyBtn').hidden = !(vlt.locked && hasPasskey)
      $('vaultUnlockPassBtn').hidden = !(vlt.locked && hasPass)
      $('vaultLockBtn').hidden = !(vlt.configured && !vlt.locked)
      $('vaultSlots').replaceChildren(...((vlt.slots || []).map(sl => h('div', { class: 'item' },
        h('div', { class: 'info' },
          h('div', { class: 'name' }, sl.label || sl.kind),
          h('div', { class: 'meta' }, sl.kind + ' · ' + sl.kdf)),
        h('div', { class: 'acts' },
          vlt.locked || (vlt.slots || []).length <= 1
            ? null
            : h('button', { class: 'btn quiet', onclick: e => act(e.currentTarget, async () => { await askVault('/v1/vault/slots/' + encodeURIComponent(sl.id), { method: 'DELETE' }, 'vault'); render() }) }, 'Remove'))))))
    }
    const pr = S.pair
    if (pr) {
      $('pairActive').hidden = !pr.active
      $('pairStartBtn').hidden = Boolean(pr.active)
      if (pr.active) {
        const mins = Math.max(0, Math.ceil(((pr.expiresAt || 0) - Date.now()) / 60000))
        $('pairSummary').textContent = 'Pairing active · expires in about ' + mins + ' min.'
        if (pr.qrSvg && $('pairQr').dataset.uri !== pr.uri) {
          $('pairQr').dataset.uri = pr.uri || ''
          $('pairQr').innerHTML = pr.qrSvg
        }
        $('pairCodeText').textContent = pr.code || ''
      } else {
        $('pairSummary').textContent = 'Start a 5-minute QR or code to link another device.'
      }
      const pending = pr.pendingRequest
      $('pairPending').hidden = !pending
      if (pending) {
        $('pairPendingTitle').textContent = 'Approve "' + (pending.deviceName || 'New Device') + '"?'
        $('pairPendingSas').textContent = 'Check code: ' + pending.sasCode + ' · verify this 4-digit code matches the new device.'
      }
    }
  }
  const following = (src.sources || []).filter(s => !s.writable && !s.primary)
  $('followCount').textContent = following.length ? String(following.length) : ''
  redrawKeepingFocus($('following'), following.length ? following.map(s => {
    const listed = published.has(s.key)
    return h('div', { class: 'item' },
      h('div', { class: 'info' },
        h('div', { class: 'name' }, s.alias || 'Channel ' + short(s.key)),
        h('div', { class: 'meta' }, 'Channel' + (listed ? ' · In your directory' : '')),
        canEdit ? switchRow('Keep a copy here', copying(s.key), on => keepCopy(s.key, on), { fk: 'keep-' + s.key }) : null),
      h('div', { class: 'acts' },
        copyBtn('Copy link', 'peartube://channel/' + s.key, 'link-' + s.key),
        listed
          ? h('button', { class: 'btn quiet', 'data-fk': 'dir-' + s.key, onclick: e => act(e.currentTarget, async () => { await api('/v1/channel/sources/' + s.key, { method: 'DELETE' }); refresh() }) }, 'Remove from directory')
          : h('button', { class: 'btn quiet', 'data-fk': 'dir-' + s.key, onclick: e => act(e.currentTarget, async () => { await api('/v1/channel/publish', { body: { type: 'source', sourceKey: s.key, kind: 'channel', title: s.alias || short(s.key) } }); refresh() }) }, 'Add to directory'),
        h('button', { class: 'btn quiet', 'data-fk': 'unfollow-' + s.key, onclick: e => act(e.currentTarget, async () => { await api('/v1/sources/' + s.key, { method: 'DELETE' }); refresh() }) }, 'Unfollow')))
  }) : [h('div', { class: 'empty' }, 'You are not following anything yet.')])
  const found = (src.discovered || []).filter(d => !(src.sources || []).some(s => s.key === d.key))
  $('foundWrap').hidden = !found.length
  $('found').replaceChildren(...found.map(d => h('div', { class: 'item' },
    h('div', { class: 'info' }, h('div', { class: 'name' }, d.title), h('div', { class: 'meta' }, 'Channel')),
    h('div', { class: 'acts' }, h('button', { class: 'btn', onclick: e => act(e.currentTarget, async () => { await api('/v1/sources', { body: { key: d.key, kind: 'channel', alias: d.title } }); refresh() }) }, 'Follow')))))
}

// ---- Network visualizations (Globe, Swarm, Flow) & P2P statistics v1 ("Connections, not locations")
const NET_ROUTES = [
  ['lan', 'Home network', '--ok', 'LAN'],
  ['public', 'Internet', '--brand-hover', 'Public'],
  ['private', 'Private route', '--warn', 'Private']
]
const NET_VIEWS = [['globe', 'Globe'], ['swarm', 'Swarm'], ['flow', 'Flow']]
const P2P_HIST_MAX = 75
const P2P_GAP_MS = 15_000
const netHist = { down: [], up: [] }
const p2pHist = { down: [], up: [], ts: [] }
let netMode = 'globe'
let netActive = null
function normRoutes (st) {
  const r = (st && st.routes) || {}
  const pick = k => {
    const v = r[k] || {}
    return {
      peers: Number(v.peers) || 0,
      downBps: Number(v.downBps) || 0,
      upBps: Number(v.upBps) || 0,
      rxBytes: Number(v.rxBytes) || 0,
      txBytes: Number(v.txBytes) || 0
    }
  }
  const lan = pick('lan')
  if (!lan.peers && st && st.lanPeers) lan.peers = Number(st.lanPeers) || 0
  return { lan, public: pick('public'), private: pick('private') }
}
function totalPeerCount (st, routes) {
  const routeSum = routes.lan.peers + routes.public.peers + routes.private.peers
  const rawPeers = Number(st && st.peers) || 0
  return Math.max(rawPeers, routeSum)
}
function p2pHistSpanLabel () {
  const n = p2pHist.ts.length
  if (n < 2) return 'Live'
  for (let i = 1; i < n; i++) {
    if (p2pHist.ts[i] - p2pHist.ts[i - 1] > P2P_GAP_MS) return plural(n, 'sample', 'samples')
  }
  const spanMs = Math.max(0, p2pHist.ts[n - 1] - p2pHist.ts[0])
  if (spanMs < 5000) return plural(n, 'sample', 'samples')
  if (spanMs < 90_000) return 'Last ' + Math.round(spanMs / 1000) + ' s'
  return 'Last ' + Math.max(1, Math.round(spanMs / 60_000)) + ' min'
}
function recordNetSample (st) {
  if (!st) return
  const down = Number(st.downBps) || 0
  const up = Number(st.upBps) || 0
  netHist.down.push(down)
  netHist.up.push(up)
  if (netHist.down.length > 40) { netHist.down.shift(); netHist.up.shift() }
  p2pHist.down.push(down)
  p2pHist.up.push(up)
  p2pHist.ts.push(Date.now())
  if (p2pHist.down.length > P2P_HIST_MAX) { p2pHist.down.shift(); p2pHist.up.shift(); p2pHist.ts.shift() }
  renderNetPill()
}
function renderNetPill () {
  const pill = $('netPill')
  if (!pill) return
  const st = S.status || {}
  const routes = normRoutes(st)
  const peers = totalPeerCount(st, routes)
  pill.dataset.peers = String(peers)
  $('netPillPeers').textContent = plural(peers, 'peer', 'peers')
  const down = Number(st.downBps) || 0
  const up = Number(st.upBps) || 0
  let rateLabel = ''
  if (down >= up && down > 0) rateLabel = '↓ ' + rate(down)
  else if (up > 0) rateLabel = '↑ ' + rate(up)
  $('netPillRate').textContent = rateLabel
  const pts = netHist.down.slice(-20).map((v, i) => v + (netHist.up.slice(-20)[i] || 0))
  const list = pts.length >= 2 ? pts : [0, 0]
  const top = Math.max(1, ...list)
  const d = list.map((v, i) => (i ? 'L' : 'M') + (i * (54 / Math.max(1, list.length - 1))).toFixed(1) + ' ' + (16 - (v / top) * 14).toFixed(1)).join('')
  $('netPillPath').setAttribute('d', d)
}
function stopNetScene () {
  if (netActive) { netActive.stop(); netActive = null }
}
function netCss (name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim()
}
function netSvg (tag, attrs, ...kids) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag)
  for (const [k, v] of Object.entries(attrs || {})) if (v != null) el.setAttribute(k, String(v))
  for (const k of kids.flat()) {
    if (k == null || k === false) continue
    el.append(typeof k === 'string' ? document.createTextNode(k) : k)
  }
  return el
}
function sparkPath (list) {
  const pts = list.length ? list : [0, 0]
  const top = Math.max(1, ...pts)
  return pts.map((v, i) => (i ? 'L' : 'M') + (i * (200 / Math.max(1, pts.length - 1))).toFixed(1) + ' ' + (32 - (v / top) * 30).toFixed(1)).join('')
}
function speedPaths (list, top) {
  let pts = list
  if (pts.length === 0) pts = [0, 0]
  else if (pts.length === 1) pts = [pts[0], pts[0]]
  const cap = Math.max(1, top)
  const step = 320 / Math.max(1, pts.length - 1)
  const coords = pts.map((v, i) => [+(i * step).toFixed(1), +(56 - (v / cap) * 48).toFixed(1)])
  const line = coords.map(([x, y], i) => (i ? 'L' : 'M') + x + ' ' + y).join('')
  const area = line + 'L320 58L0 58Z'
  return { line, area }
}
function balanceCopy (rx, tx, ratio) {
  if (rx + tx <= 0) return 'Nothing moved yet.'
  if (ratio >= 1) return 'You gave more than you took. Thank you.'
  if (ratio >= 0.1) return 'You shared ' + Math.round(ratio * 10) + ' GB for every 10 GB you got.'
  if (tx > 0) return 'You mostly receive now. Peers take when they ask.'
  return 'You only received so far.'
}
function peersSummaryNote (routes, totalPeers) {
  if (totalPeers === 0) return 'No peers now. Library plays from this relay.'
  const parts = []
  if (routes.lan.peers) parts.push(routes.lan.peers + ' LAN')
  if (routes.public.peers) parts.push(routes.public.peers + ' public')
  if (routes.private.peers) parts.push(routes.private.peers + ' private')
  return parts.length ? parts.join(' · ') : plural(totalPeers, 'connection', 'connections')
}
function mountNetCanvas (kind, getStatus) {
  const canvas = h('canvas', { class: 'net-canvas', role: 'img' })
  const c = canvas.getContext('2d')
  let W = 0, H = 0, raf = 0, then = 0, spin = 0.6
  const turn = [0.3, 1.9, 4.1]
  const pts = Array.from({ length: 380 }, (_, i) => {
    const y = 1 - (i + 0.5) / 190
    const r = Math.sqrt(Math.max(0, 1 - y * y))
    const a = i * 2.399963
    return [Math.cos(a) * r, y, Math.sin(a) * r]
  })
  const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches
  const speedOf = r => 0.07 + 0.85 * Math.min(1, (r.downBps + r.upBps) / 4.2e6)
  const fit = () => {
    const box = canvas.getBoundingClientRect()
    const dpr = Math.min(2, devicePixelRatio || 1)
    W = Math.max(10, Math.round(box.width))
    H = Math.max(10, Math.round(box.height))
    canvas.width = W * dpr
    canvas.height = H * dpr
    if (c) c.setTransform(dpr, 0, 0, dpr, 0, 0)
  }
  const dot = (x, y, r, color, alpha) => { c.globalAlpha = alpha; c.fillStyle = color; c.beginPath(); c.arc(x, y, r, 0, 6.2832); c.fill() }
  const paint = () => {
    if (!c || !W) return
    const routes = normRoutes(getStatus())
    const col = { text: netCss('--text'), line: netCss('--line'), surface: netCss('--surface'), brand: netCss('--brand'), r: NET_ROUTES.map(x => netCss(x[2])) }
    c.clearRect(0, 0, W, H)
    if (kind === 'globe') {
      const cx = W / 2, cy = H * 0.48, R = Math.min(W, H * 1.2) * 0.22
      const squash = 0.36, roll = [-0.2, 0.13, -0.34], reach = [1.42, 1.86, 2.3]
      const at = (k, a) => {
        const x = Math.cos(a) * R * reach[k]
        const y = Math.sin(a) * R * reach[k] * squash
        const s = Math.sin(roll[k]), q = Math.cos(roll[k])
        return [cx + x * q - y * s, cy + x * s + y * q, Math.sin(a) > 0]
      }
      const band = (k, front) => {
        const rv = routes[NET_ROUTES[k][0]]
        c.globalAlpha = front ? 0.5 : 0.22
        c.strokeStyle = rv.peers ? col.r[k] : col.line
        c.lineWidth = 1.2
        c.beginPath()
        for (let i = 0; i <= 40; i++) {
          const [x, y] = at(k, (front ? 0 : Math.PI) + (i / 40) * Math.PI)
          if (i) c.lineTo(x, y); else c.moveTo(x, y)
        }
        c.stroke()
        const n = Math.min(rv.peers, 36)
        const tail = speedOf(rv) * 0.55
        for (let i = 0; i < n; i++) {
          const a = turn[k] + (i / n) * 6.2832
          const [x, y, near] = at(k, a)
          if (near !== front) continue
          for (let j = 1; j <= 6; j++) {
            const [tx, ty, tn] = at(k, a - (tail * j) / 6)
            if (tn === front) dot(tx, ty, (front ? 4.4 : 3.2) * (1 - j / 8), col.r[k], (front ? 0.5 : 0.22) * (1 - j / 7))
          }
          dot(x, y, front ? 5.4 : 3.8, col.r[k], front ? 1 : 0.45)
        }
      }
      for (let k = 2; k >= 0; k--) band(k, false)
      const g = c.createRadialGradient(cx - R * 0.35, cy - R * 0.4, R * 0.1, cx, cy, R * 1.05)
      g.addColorStop(0, col.brand); g.addColorStop(1, col.surface)
      c.globalAlpha = 0.94; c.fillStyle = col.surface; c.beginPath(); c.arc(cx, cy, R, 0, 6.2832); c.fill()
      c.globalAlpha = 0.34; c.fillStyle = g; c.beginPath(); c.arc(cx, cy, R, 0, 6.2832); c.fill()
      const s = Math.sin(spin), q = Math.cos(spin), tilt = 0.38, ts = Math.sin(tilt), tq = Math.cos(tilt)
      for (const [px, py, pz] of pts) {
        const x = px * q + pz * s
        const z0 = -px * s + pz * q
        const y = py * tq - z0 * ts
        const z = py * ts + z0 * tq
        if (z < -0.05) continue
        dot(cx + x * R, cy - y * R, 0.7 + z * 0.9, col.text, 0.16 + z * 0.5)
      }
      for (let k = 0; k < 3; k++) band(k, true)
    } else {
      const cx = W / 2, cy = H * 0.5, top = Math.min(W, H) * 0.42
      const rings = [0.42, 0.7, 0.98]
      for (let k = 2; k >= 0; k--) {
        const rv = routes[NET_ROUTES[k][0]]
        const rad = top * rings[k]
        c.globalAlpha = rv.peers ? 0.55 : 0.3
        c.strokeStyle = rv.peers ? col.r[k] : col.line
        c.lineWidth = rv.peers ? 1 + 5 * Math.min(1, (rv.downBps + rv.upBps) / 4.2e6) : 1
        c.setLineDash(rv.peers ? [] : [4, 7])
        c.beginPath(); c.arc(cx, cy, rad, 0, 6.2832); c.stroke(); c.setLineDash([])
        const n = Math.min(rv.peers, 36)
        for (let i = 0; i < n; i++) {
          const a = turn[k] * 0.35 + (i / n) * 6.2832 + k
          const x = cx + Math.cos(a) * rad, y = cy + Math.sin(a) * rad
          c.globalAlpha = 0.22; c.strokeStyle = col.r[k]; c.lineWidth = 1; c.beginPath(); c.moveTo(cx, cy); c.lineTo(x, y); c.stroke()
          const f = ((turn[k] * 0.9 + i * 0.37) % 1 + 1) % 1
          if (rv.downBps + rv.upBps > 0) dot(x + (cx - x) * f, y + (cy - y) * f, 2.2, col.r[k], 0.75)
          dot(x, y, 6.5, col.r[k], 1)
        }
      }
      dot(cx, cy, 24, col.surface, 1); dot(cx, cy, 24, col.brand, 0.3); dot(cx, cy, 13, col.brand, 1); dot(cx, cy, 5, '#fff', 0.95)
    }
    c.globalAlpha = 1
  }
  const frame = now => {
    raf = requestAnimationFrame(frame)
    const dt = Math.min(0.1, (now - then) / 1000)
    then = now
    if (document.hidden) return
    const routes = normRoutes(getStatus())
    spin += dt * 0.11
    for (let k = 0; k < 3; k++) turn[k] += dt * speedOf(routes[NET_ROUTES[k][0]])
    paint()
  }
  const motion = matchMedia('(prefers-reduced-motion: reduce)')
  const go = () => {
    cancelAnimationFrame(raf); raf = 0
    if (calm()) paint()
    else { then = performance.now(); raf = requestAnimationFrame(frame) }
  }
  const ro = new ResizeObserver(() => { fit(); paint() })
  return {
    el: canvas,
    start () { fit(); ro.observe(canvas); motion.addEventListener('change', go); paint(); go() },
    update () { if (calm()) paint() },
    stop () { cancelAnimationFrame(raf); raf = 0; motion.removeEventListener('change', go); ro.disconnect() }
  }
}
function renderNetFlow (st) {
  const routes = normRoutes(st)
  const wide = v => v > 0 ? Math.max(3, Math.min(64, (v / 4.2e6) * 64)) : 0
  const ys = [170, 300, 430]
  const inW = NET_ROUTES.map(r => wide(routes[r[0]].downBps))
  const outW = NET_ROUTES.map(r => wide(routes[r[0]].upBps))
  const stack = ws => {
    const total = ws.reduce((a, b) => a + b, 0) + 6 * (ws.length - 1)
    let y = 300 - total / 2
    return ws.map(w => { const mid = y + w / 2; y += w + 6; return mid })
  }
  const inY = stack(inW), outY = stack(outW)
  const kids = [
    netSvg('text', { class: 'lbl', x: 24, y: 70 }, 'Received'),
    netSvg('text', { class: 'lbl', x: 776, y: 70, 'text-anchor': 'end' }, 'Shared')
  ]
  NET_ROUTES.forEach((r, k) => {
    const v = routes[r[0]]
    const color = 'var(' + r[2] + ')'
    kids.push(
      netSvg('text', { x: 24, y: ys[k] - 6, opacity: v.peers ? 1 : 0.5 }, r[1]),
      netSvg('text', { class: 'lbl', x: 24, y: ys[k] + 14 }, v.peers ? rate(v.downBps) : 'no peers'),
      netSvg('text', { x: 776, y: ys[k] - 6, 'text-anchor': 'end', opacity: v.peers ? 1 : 0.5 }, r[1]),
      netSvg('text', { class: 'lbl', x: 776, y: ys[k] + 14, 'text-anchor': 'end' }, v.peers ? rate(v.upBps) : 'no peers'))
    if (inW[k]) {
      const d = 'M190 ' + ys[k] + ' C 270 ' + ys[k] + ', 270 ' + inY[k] + ', 340 ' + inY[k]
      kids.push(netSvg('path', { class: 'rib', d, stroke: color, 'stroke-width': inW[k].toFixed(1) }), netSvg('path', { class: 'dash', d }))
    }
    if (outW[k]) {
      const d = 'M460 ' + outY[k] + ' C 530 ' + outY[k] + ', 530 ' + ys[k] + ', 610 ' + ys[k]
      kids.push(netSvg('path', { class: 'rib', d, stroke: color, 'stroke-width': outW[k].toFixed(1) }), netSvg('path', { class: 'dash', d }))
    }
  })
  const cached = Number(st.cachedBytes) || 0
  const maxB = Number(st.cacheMaxBytes) || 0
  const full = maxB > 0 ? Math.min(1, cached / maxB) : (cached > 0 ? 0.45 : 0.08)
  kids.push(
    netSvg('rect', { x: 340, y: 210, width: 120, height: 180, rx: 18, fill: 'var(--raised)' }),
    netSvg('rect', { x: 352, y: 222 + 156 * (1 - full), width: 96, height: 156 * full, rx: 10, fill: 'var(--brand)', opacity: 0.55 }),
    netSvg('text', { x: 400, y: 296, 'text-anchor': 'middle', 'font-weight': 800 }, 'This relay'),
    netSvg('text', { class: 'lbl', x: 400, y: 318, 'text-anchor': 'middle' }, size(keptBytes(st, S.entries).total) + ' kept'))
  return netSvg('svg', { class: 'net-flow', viewBox: '0 0 800 600', role: 'img', 'aria-label': 'Network traffic flow' }, ...kids)
}
function createP2pStatsPanel () {
  const peersCountEl = h('div', { class: 'p2p-v', id: 'p2pPeersCount' }, '0')
  const peersNoteEl = h('div', { class: 'p2p-note', id: 'p2pPeersNote' })
  const downRateEl = h('div', { class: 'p2p-v c-down', id: 'p2pDownRate' }, '0 B/s')
  const rxTotalEl = h('div', { class: 'p2p-note', id: 'p2pRxTotal' }, '0 B total')
  const upRateEl = h('div', { class: 'p2p-v c-up', id: 'p2pUpRate' }, '0 B/s')
  const txTotalEl = h('div', { class: 'p2p-note', id: 'p2pTxTotal' }, '0 B total')

  const kpis = h('div', { class: 'p2p-kpis' },
    h('div', { class: 'p2p-kpi' }, h('div', { class: 'p2p-k' }, 'Peers connected'), peersCountEl, peersNoteEl),
    h('div', { class: 'p2p-kpi' }, h('div', { class: 'p2p-k' }, 'Receiving'), downRateEl, rxTotalEl),
    h('div', { class: 'p2p-kpi' }, h('div', { class: 'p2p-k' }, 'Sharing'), upRateEl, txTotalEl))

  const downArea = netSvg('path', { class: 'area', fill: 'var(--brand-hover)' })
  const downLine = netSvg('path', { class: 'line', stroke: 'var(--brand-hover)' })
  const upArea = netSvg('path', { class: 'area', fill: 'var(--ok)' })
  const upLine = netSvg('path', { class: 'line', stroke: 'var(--ok)' })
  const sparkSvg = netSvg('svg', { class: 'p2p-spark', id: 'p2pSpark', viewBox: '0 0 320 60', preserveAspectRatio: 'none', role: 'img', 'aria-label': 'Speed line over recent minutes' },
    netSvg('line', { class: 'grid mid', x1: 0, y1: 30, x2: 320, y2: 30 }),
    netSvg('line', { class: 'grid', x1: 0, y1: 58, x2: 320, y2: 58 }),
    downArea, upArea, downLine, upLine)
  const spanEl = h('span', { id: 'p2pSpan' }, 'Live')
  const peakEl = h('span', { id: 'p2pPeak' }, 'Peak 0 B/s')
  const speedBlock = h('div', { class: 'p2p-block', id: 'p2pSpeed' },
    h('div', { class: 'p2p-row-head' },
      h('span', null, 'Speed'),
      h('span', { class: 'p2p-legends' },
        h('span', { class: 'p2p-leg' }, h('i', { style: 'background:var(--brand-hover)' }), 'Receiving'),
        h('span', { class: 'p2p-leg' }, h('i', { style: 'background:var(--ok)' }), 'Sharing'))),
    sparkSvg,
    h('div', { class: 'p2p-foot' }, spanEl, peakEl))

  const ratioEl = h('span', { class: 'p2p-ratio', id: 'p2pRatio' }, '—')
  const sayEl = h('div', { class: 'net-say', id: 'p2pSay' })
  const giveEl = h('i', { class: 'give' })
  const takeEl = h('i', { class: 'take' })
  const meterKey = h('div', { class: 'net-meter-key', id: 'p2pMeterKey' })
  const balanceBlock = h('div', { class: 'p2p-block', id: 'p2pBalance' },
    h('div', { class: 'p2p-row-head' }, h('span', null, 'Give and take'), ratioEl),
    sayEl,
    h('div', { class: 'net-meter', id: 'p2pMeter', role: 'img', 'aria-label': 'Send against receive' }, giveEl, takeEl),
    meterKey)

  const keptEl = h('span', { class: 'meta', id: 'p2pKept' })
  const bandListEl = h('div', { class: 'p2p-band-list', id: 'p2pBandList' })
  const bandsBlock = h('div', { class: 'p2p-bands', id: 'p2pBands' },
    h('div', { class: 'p2p-row-head' }, h('span', null, 'Routes'), keptEl),
    bandListEl)

  const el = h('div', { class: 'p2p-panel', id: 'p2pStats', role: 'region', 'aria-label': 'P2P statistics' },
    kpis,
    h('div', { class: 'p2p-mid' }, speedBlock, balanceBlock),
    bandsBlock)

  return {
    el,
    update: (curSt, routes, totalPeers, sayText, share, rx, tx, ratio) => {
      const down = Number(curSt.downBps) || 0
      const up = Number(curSt.upBps) || 0
      peersCountEl.textContent = String(totalPeers)
      peersNoteEl.textContent = peersSummaryNote(routes, totalPeers)
      downRateEl.textContent = rate(down)
      rxTotalEl.textContent = size(rx) + ' total'
      upRateEl.textContent = rate(up)
      txTotalEl.textContent = size(tx) + ' total'

      const peakBps = Math.max(0, down, up, ...p2pHist.down, ...p2pHist.up)
      const dp = speedPaths(p2pHist.down, peakBps)
      const upP = speedPaths(p2pHist.up, peakBps)
      downLine.setAttribute('d', dp.line)
      downArea.setAttribute('d', dp.area)
      upLine.setAttribute('d', upP.line)
      upArea.setAttribute('d', upP.area)
      spanEl.textContent = p2pHistSpanLabel()
      peakEl.textContent = 'Peak ' + rate(peakBps)

      ratioEl.textContent = rx + tx > 0 ? ratio.toFixed(2) + 'x' : '—'
      sayEl.textContent = sayText
      giveEl.style.width = (share * 100).toFixed(1) + '%'
      takeEl.style.width = ((rx + tx > 0 ? 1 - share : 0) * 100).toFixed(1) + '%'
      meterKey.replaceChildren(
        h('span', { class: 'c-up' }, 'Shared ' + size(tx)),
        h('span', { class: 'c-down' }, 'Received ' + size(rx)))

      const denom = Math.max(1, totalPeers)
      bandListEl.replaceChildren(...NET_ROUTES.map(([key, label, token, shortTag]) => {
        const v = routes[key]
        const pct = v.peers > 0 ? Math.max(8, Math.round((v.peers / denom) * 100)) : 0
        const rateTxt = '↓ ' + rate(v.downBps) + ' · ↑ ' + rate(v.upBps)
        const bytesTxt = '↓ ' + size(v.rxBytes) + ' · ↑ ' + size(v.txBytes)
        return h('div', { class: 'p2p-band' + (v.peers ? '' : ' off'), 'data-route': key },
          h('i', { class: 'dot', style: 'background:var(' + token + ')' }),
          h('span', { class: 'p2p-band-name' }, label, h('span', { class: 'p2p-tag' }, shortTag)),
          h('span', { class: 'p2p-band-bar', 'aria-hidden': 'true' }, h('i', { style: 'width:' + pct + '%;background:var(' + token + ')' })),
          h('span', { class: 'p2p-band-peers' }, plural(v.peers, 'peer', 'peers')),
          h('span', { class: 'p2p-band-rate' }, rateTxt),
          h('span', { class: 'p2p-band-bytes' }, bytesTxt))
      }))

      keptEl.textContent = keptText(curSt, S.entries)
    }
  }
}
function renderNetworkViz () {
  if (placeArg === 'swarm' || placeArg === 'flow' || placeArg === 'globe') netMode = placeArg
  const st = S.status || {}
  const routes = normRoutes(st)
  const totalPeers = totalPeerCount(st, routes)
  const rx = Number(st.rxBytes) || 0
  const tx = Number(st.txBytes) || 0
  const share = rx + tx > 0 ? tx / (rx + tx) : 0
  const ratio = st.reciprocity && typeof st.reciprocity.ratio === 'number' ? st.reciprocity.ratio : (rx > 0 ? tx / rx : 0)
  const sayText = balanceCopy(rx, tx, ratio)
  const box = $('netSection')
  if (!box) return
  if (!netActive || netActive.mode !== netMode || !box.firstChild) {
    stopNetScene()
    const peersBadge = h('span', { class: 'net-peers-badge', id: 'p2pPeersBadge', 'data-peers': '0' },
      h('span', { class: 'state-dot', 'aria-hidden': 'true' }),
      h('span', { id: 'p2pPeersText' }, '0 peers connected'))
    const head = h('div', { class: 'net-head' },
      h('div', null,
        h('h2', { style: 'margin:0' }, 'Network'),
        h('div', { class: 'net-sub' }, 'Connections, not locations')),
      h('div', { class: 'net-head-right' },
        peersBadge,
        h('div', { class: 'seg', role: 'group', 'aria-label': 'Network view' }, NET_VIEWS.map(([id, label]) => h('button', {
          type: 'button',
          class: 'seg-btn',
          'aria-pressed': String(netMode === id),
          onclick: () => { netMode = id; renderNetworkViz() }
        }, label)))))
    const statsPanel = createP2pStatsPanel()
    const sceneHost = h('div', { class: 'net-scene' })
    const keyEl = h('div', { class: 'net-scene-key' })
    const capEl = h('div', { class: 'net-scene-cap' })
    let canvasCtrl = null
    let flowSlot = null
    if (netMode === 'flow') {
      flowSlot = h('div', null, renderNetFlow(st))
      sceneHost.append(flowSlot, keyEl, capEl)
    } else {
      canvasCtrl = mountNetCanvas(netMode, () => S.status || {})
      sceneHost.append(canvasCtrl.el, keyEl, capEl)
    }
    const downSpark = netSvg('path', { stroke: 'currentColor' })
    const upSpark = netSvg('path', { stroke: 'currentColor' })
    const downNum = h('div', { class: 'net-big' })
    const upNum = h('div', { class: 'net-big' })
    const sayEl = h('div', { class: 'net-say' })
    const giveEl = h('i', { class: 'give' })
    const takeEl = h('i', { class: 'take' })
    const meterKey = h('div', { class: 'net-meter-key' })
    const routesEl = h('div')
    const keptEl = h('div', { class: 'meta', style: 'margin-top:8px' })
    const cards = h('div', { class: 'net-cards' },
      h('div', { class: 'card' }, h('div', { class: 'net-nowpair' },
        h('div', { class: 'c-down' }, h('div', { class: 'meta' }, 'Receiving'), downNum, netSvg('svg', { class: 'net-spark', viewBox: '0 0 200 34', preserveAspectRatio: 'none', 'aria-hidden': 'true' }, downSpark)),
        h('div', { class: 'c-up' }, h('div', { class: 'meta' }, 'Sharing'), upNum, netSvg('svg', { class: 'net-spark', viewBox: '0 0 200 34', preserveAspectRatio: 'none', 'aria-hidden': 'true' }, upSpark)))),
      h('div', { class: 'card' }, sayEl, h('div', { class: 'net-meter', 'aria-hidden': 'true' }, giveEl, takeEl), meterKey),
      h('div', { class: 'card' }, h('div', { class: 'meta', style: 'margin-bottom:6px;font-weight:700' }, 'Routes'), routesEl, keptEl))
    box.replaceChildren(head, statsPanel.el, h('div', { class: 'net-grid' }, sceneHost, cards))
    if (canvasCtrl) canvasCtrl.start()
    netActive = {
      mode: netMode,
      stop: () => { if (canvasCtrl) canvasCtrl.stop() },
      update: (curSt, curRoutes, peers, curSay, curShare, curRx, curTx, curRatio) => {
        peersBadge.dataset.peers = String(peers)
        $('p2pPeersText').textContent = plural(peers, 'peer', 'peers') + ' connected'
        statsPanel.update(curSt, curRoutes, peers, curSay, curShare, curRx, curTx, curRatio)
        if (flowSlot) flowSlot.replaceChildren(renderNetFlow(curSt))
        if (canvasCtrl) canvasCtrl.update()
        keyEl.replaceChildren(...NET_ROUTES.map(r => h('span', { class: curRoutes[r[0]].peers ? '' : 'meta' }, h('i', { style: 'background:var(' + r[2] + ')' }), r[1] + ' · ' + curRoutes[r[0]].peers)))
        let cap = 'Connections, not locations'
        if (peers === 0) cap = 'No peers now. Your library still plays from this relay.'
        else if (netMode === 'flow') cap = 'Width is speed.'
        capEl.textContent = cap
        downNum.textContent = rate(curSt.downBps)
        upNum.textContent = rate(curSt.upBps)
        downSpark.setAttribute('d', sparkPath(netHist.down))
        upSpark.setAttribute('d', sparkPath(netHist.up))
        sayEl.textContent = curSay
        giveEl.style.width = (curShare * 100).toFixed(1) + '%'
        takeEl.style.width = ((curRx + curTx > 0 ? 1 - curShare : 0) * 100).toFixed(1) + '%'
        meterKey.replaceChildren(h('span', { class: 'c-up' }, 'Shared ' + size(curTx)), h('span', { class: 'c-down' }, 'Received ' + size(curRx)))
        routesEl.replaceChildren(...NET_ROUTES.map(r => {
          const v = curRoutes[r[0]]
          return h('div', { class: 'net-route' + (v.peers ? '' : ' off') },
            h('i', { style: 'background:var(' + r[2] + ')' }),
            h('span', null, r[1]),
            h('strong', null, String(v.peers)),
            h('span', { class: 'rate' }, v.peers ? '↓ ' + rate(v.downBps) + '  ↑ ' + rate(v.upBps) : ''))
        }))
        keptEl.textContent = keptText(curSt, S.entries)
      }
    }
  }
  netActive.update(st, routes, totalPeers, sayText, share, rx, tx, ratio)
}
const stat = (v, k) => h('div', { class: 'stat' }, h('div', { class: 'v' }, v), h('div', { class: 'k' }, k))
function renderSharing () {
  renderNetworkViz()
  const st = S.status
  const lan = st.lan
  const details = []
  if (lan && lan.host) details.push(stat(lan.host, 'LAN address'))
  if (st.privateGuard) details.push(stat(String(st.privateGuard.activeCircuits || 0), 'guard circuits'))
  const localRows = [
    details.length ? h('div', { class: 'stats' }, ...details) : null,
    S.settings ? h('div', { style: details.length ? 'margin-top:12px' : '' }, switchRow('Find peers on this network', sval('lan'), on => saveSettings({ lan: on }), { note: envNote('lan'), fk: 'lan' })) : null
  ].filter(Boolean)
  $('localDiscoveryHead').hidden = !localRows.length
  $('netCard').hidden = !localRows.length
  redrawKeepingFocus($('netCard'), localRows)

  const rep = plugin('p2p-replicate')
  const only = sval('replicateSources') || []
  const copyLines = []
  if (rep.enabled) {
    copyLines.push(h('div', { class: 'stats' },
      stat(String(rep.replicatedEntries || 0) + ' / ' + (rep.totalEntries || 0), 'videos copied'),
      stat(size(rep.replicatedBytes || 0), 'of ' + size(rep.targetBytes || 0)),
      stat(size(rep.freeDiskBytes), 'disk free')))
    if (rep.waitingForViewers) copyLines.push(h('div', { class: 'msg' }, h('span', { class: 'tag warn' }, 'Paused while viewers watch')))
    else if (rep.activeTitles && rep.activeTitles.length) copyLines.push(h('div', { class: 'meta', style: 'margin-top:10px' }, 'Copying ' + rep.activeTitles.map(t => t.split(' · ').slice(1).join(' · ')).join(', ')))
    if (rep.skippedDiskFull) copyLines.push(h('div', { class: 'meta' }, plural(rep.skippedDiskFull, 'video', 'videos') + ' skipped to keep disk space free'))
  }
  redrawKeepingFocus($('copiesCard'), [
    S.settings
      ? switchRow(only.length ? 'Keep copies of ' + plural(only.length, 'followed source', 'followed sources') : 'Keep copies of everything I follow', sval('replicate'), on => saveSettings({ replicate: on, replicateSources: on ? only : [] }), { note: envNote('replicate'), fk: 'replicate' })
      : h('div', { class: 'hint' }, 'Sign in to change sharing.'),
    ...copyLines,
    h('div', { class: 'hint', style: 'margin-top:8px' }, 'Disk and speed limits are in ', h('a', { href: '#settings' }, 'Settings'), '.')])

  const mc = plugin('media-check')
  redrawKeepingFocus($('globalCard'), [
    S.settings
      ? switchRow('Answer searches from other nodes', sval('globalSearch'), on => saveSettings({ globalSearch: on }), { note: envNote('globalSearch'), disabled: Boolean(st.privateRouting), fk: 'globalSearch' })
      : h('div', { class: 'hint' }, 'Sign in to change sharing.'),
    mc.enabled && !st.privateRouting
      ? h('div', { class: 'stats' }, stat(String(mc.mediaFiles || 0), 'files offered'), stat(String(mc.checkedFiles || 0), 'files checked'))
      : null,
    st.privateRouting ? h('div', { class: 'hint' }, 'Off while private routing is on.') : null,
    h('div', { class: 'hint', style: 'margin-top:8px' }, 'Offers media this relay holds; each file is checked once.')])

  const hr = plugin('hiverelay-seed')
  const relays = sval('hiverelays') || []
  const lines = []
  if (S.settings) lines.push(switchRow('Find HiveRelays automatically', sval('hiverelayDiscover'), on => saveSettings({ hiverelayDiscover: on }), { note: envNote('hiverelayDiscover'), fk: 'hiverelayDiscover' }))
  if (hr.enabled) {
    lines.push(h('div', { class: 'stats' },
      stat(String((hr.p2pAcceptedRelays || []).length + (hr.configuredRelays || []).filter(r => r.pubkey && !r.refused).length), 'HiveRelays seeding'),
      stat(String(hr.httpPinnedCores || 0), 'videos pinned'),
      stat(String(hr.bulkPeers || 0), 'relays copying from you')))
    if (hr.servingViewers) lines.push(h('div', { class: 'msg' }, h('span', { class: 'tag ok' }, 'Serving viewers first')))
    if (hr.bulkPaused) lines.push(h('div', { class: 'msg' }, h('span', { class: 'tag warn' }, 'Seeding paused at the upload limit')))
  } else if (st.privateRouting) {
    lines.push(h('div', { class: 'hint' }, 'Off while private routing is on.'))
  }
  if (relays.length) {
    const running = new Map((hr.configuredRelays || []).map(r => [r.url.replace(/^https?:[/][/]/, '').replace(/[/]+$/, ''), r]))
    const later = S.settings.restartNeeded.includes('hiverelays')
    lines.push(h('div', { class: 'listedit', style: 'margin-top:10px' }, relays.map(r => h('div', { class: 'entry' }, h('span', null, r.label, ' ',
      later && !running.has(r.label) ? h('span', { class: 'tag' }, 'Not applied yet')
        : running.get(r.label)?.refused ? h('span', { class: 'tag warn' }, 'Key refused')
          : h('span', { class: 'tag' + (running.get(r.label)?.pubkey ? ' ok' : '') }, running.get(r.label)?.pubkey ? 'Seeding' : 'Not reached yet')),
      h('button', { class: 'btn quiet', 'data-fk': 'hive-' + r.ref, onclick: e => act(e.currentTarget, () => saveSettings({ hiverelays: relays.filter(x => x !== r).map(x => x.ref) })) }, 'Remove')))))
  }
  redrawKeepingFocus($('hiveStatus'), lines)
  $('hiveForm').hidden = !S.settings

  const origin = location.origin
  redrawKeepingFocus($('appsCard'), [
    h('div', { class: 'setting' }, h('div', { class: 'what' }, h('span', { class: 'label' }, 'Stremio add-on'), h('span', { class: 'hint' }, 'Install this address in Stremio.')), copyBtn('Copy address', origin + '/manifest.json', 'stremio')),
    h('div', { class: 'setting' }, h('div', { class: 'what' }, h('span', { class: 'label' }, 'M3U playlist'), h('span', { class: 'hint' }, 'For VLC, Kodi and IPTV players.')), copyBtn('Copy address', origin + '/v1/playlist.m3u', 'm3u'))])
}
$('hiveForm').onsubmit = async ev => {
  ev.preventDefault()
  const url = $('hiveInput').value.trim().replace(/[/]+$/, '')
  const key = $('hiveKey').value.trim()
  if (!url) { say('hiveMsg', 'Add the HiveRelay’s address first.', true); $('hiveInput').focus(); return }
  await act(ev.submitter, async () => {
    await saveSettings({ hiverelays: [...(sval('hiverelays') || []).map(r => r.ref), key ? url + '=' + key : url] })
    $('hiveInput').value = ''
    $('hiveKey').value = ''
    say('hiveMsg', 'Added. Seeding starts once it answers.')
  }, 'hiveMsg')
}

// ---- TVs: one dialog from the TV icon in the top bar (and #tv). It names a TV, never its network address.
const tvList = () => (S.cast && S.cast.receivers) || []
const ccList = () => (S.chromecast && S.chromecast.devices) || []
const tvsOpen = () => Boolean(overlay && overlay.el === $('tvsDlg'))
let tvsShown = ''
let ccShown = ''
function fmtEndsAtClock (remainSec) {
  const d = new Date(Date.now() + Math.max(0, remainSec) * 1000)
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}
// What a TV can do now, in the words of the dialog and of the Play on a TV menu.
function tvState (tv) {
  const s = S.cast && S.cast.session
  if (s && s.receiverId === tv.id) return { word: 'Playing', dot: 'playing', ok: true }
  if (tv.current === false) return { word: 'Needs an update', why: 'This TV runs an older PearTube. Update it to play here.' }
  if (!tv.paired) return { word: 'Needs its code', why: 'Pair it first: type the code that the TV shows.' }
  return { word: 'Ready', dot: 'ready', ok: true }
}
function openTvs (opener) {
  say('tvPairMsg', '')
  say('ccMsg', '')
  tvsShown = ''
  ccShown = ''
  return openOverlay($('tvsDlg'), { opener }).then(() => { renderCast(); renderChromecast(); loadCast(); loadChromecast() })
}
$('tvBtn').onclick = ev => openTvs(ev.currentTarget)
$('pairForm').onsubmit = async ev => {
  ev.preventDefault()
  const val = $('pairInput').value.trim()
  await act(ev.submitter, async () => {
    const body = /^peartube:/i.test(val) ? { uri: val } : { code: val.toUpperCase() }
    const r = await api('/v1/cast/pair', { body })
    $('pairInput').value = ''
    $('tvsDlg')._dirty = false
    say('tvPairMsg', 'Paired with ' + ((r && r.name) || 'the TV') + '.')
    loadCast()
  }, 'tvPairMsg')
}
function castControl (body) {
  return api('/v1/cast/control', { body }).then(s => { S.cast = s; renderCast() }, err => toast(err.message))
}
// The remote's buttons, in the TVs dialog and in the bar at the bottom. They are drawn again with every answer from
// the TV, so each keeps its data-fk and the focus stays on it.
function castButtons () {
  const state = (S.cast && S.cast.session && S.cast.session.state) || {}
  const paused = state.paused === true || state.playing === false
  return [
    h('button', { class: 'btn', 'data-fk': 'cast-back', 'aria-label': 'Back 10 seconds', onclick: () => castControl({ action: 'skip', deltaMs: -10000 }) }, '-10s'),
    h('button', { class: 'btn primary', 'data-fk': 'cast-play', onclick: () => castControl({ action: 'togglePlay' }) }, paused ? 'Play' : 'Pause'),
    h('button', { class: 'btn', 'data-fk': 'cast-fwd', 'aria-label': 'Forward 10 seconds', onclick: () => castControl({ action: 'skip', deltaMs: 10000 }) }, '+10s'),
    h('button', { class: 'btn', 'data-fk': 'cast-stop', onclick: e => act(e.currentTarget, async () => { S.cast = await api('/v1/cast/stop', { body: {} }); renderCast() }) }, 'Stop')
  ]
}
// An empty slot in the list is left out: replaceChildren would print it as the word "null".
function redrawKeepingFocus (box, kids) {
  const fk = box.contains(document.activeElement) ? document.activeElement.dataset.fk : ''
  box.replaceChildren(...kids.filter(k => k != null && k !== false))
  const again = fk && [...box.querySelectorAll('[data-fk]')].find(b => b.dataset.fk === fk)
  if (again) again.focus({ preventScroll: true })
}
function renderCastBar () {
  const session = S.cast && S.cast.session
  const cc = S.chromecast && S.chromecast.status
  const bar = $('castBar')
  if (session) {
    bar.hidden = false
    const state = session.state || {}
    const title = (state.entry && state.entry.title) || state.title || 'A film'
    redrawKeepingFocus(bar, [h('div', { class: 'grow', style: 'min-width:0' }, h('div', { class: 'name' }, title), h('div', { class: 'meta' }, 'on ' + session.receiverName)), ...castButtons()])
    return
  }
  if (cc && cc.active && cc.device) {
    bar.hidden = false
    const clock = cc.duration ? fmtClock(cc.currentTime || 0) + ' / ' + fmtClock(cc.duration) : fmtClock(cc.currentTime || 0)
    redrawKeepingFocus(bar, [h('div', { class: 'grow', style: 'min-width:0' }, h('div', { class: 'name' }, cc.title || 'Casting'), h('div', { class: 'meta' }, 'on ' + (cc.device.name || cc.device.host) + ' · ' + clock)), ...ccButtons(cc)])
    return
  }
  bar.hidden = true
}
function ccControl (body) {
  return api('/v1/chromecast/control', { body }).then(r => { if (r && r.status) S.chromecast.status = r.status; renderChromecast(); renderCastBar() }, err => toast(err.message))
}
function ccButtons (st) {
  const paused = st && st.playerState === 'PAUSED'
  return [
    h('button', { class: 'btn', 'data-fk': 'cc-back', 'aria-label': 'Back 10 seconds', onclick: () => ccControl({ action: 'seek', deltaSec: -10 }) }, '-10s'),
    h('button', { class: 'btn primary', 'data-fk': 'cc-play', onclick: () => ccControl({ action: 'togglePlay' }) }, paused ? 'Play' : 'Pause'),
    h('button', { class: 'btn', 'data-fk': 'cc-fwd', 'aria-label': 'Forward 10 seconds', onclick: () => ccControl({ action: 'seek', deltaSec: 10 }) }, '+10s'),
    h('button', { class: 'btn', 'data-fk': 'cc-stop', onclick: e => act(e.currentTarget, async () => { await api('/v1/chromecast/stop', { body: {} }); await loadChromecast() }) }, 'Stop')
  ]
}
function fmtSummaryLine (f) {
  const parts = []
  if (f.container) parts.push(String(f.container).toUpperCase())
  const codecs = [f.video && f.video !== 'none' ? f.video : '', f.audio && f.audio !== 'none' ? f.audio : ''].filter(Boolean).join('+')
  if (codecs) parts.push(codecs)
  if (f.height) parts.push(f.height + 'p')
  if (f.protocol) parts.push(f.protocol)
  return parts.join(' · ') || 'unknown format'
}
function renderChromecast () {
  const st = S.chromecast && S.chromecast.status
  const active = Boolean(st && st.active && st.device)
  const p2pSession = S.cast && S.cast.session
  if (!p2pSession) {
    $('tvDot').hidden = !active
    const label = active ? 'TVs: casting to ' + (st.device.name || st.device.host) : 'TVs'
    $('tvBtn').setAttribute('aria-label', label)
    $('tvBtn').title = label
  }
  if (!tvsOpen()) return
  $('ccNow').hidden = !active
  if (active) {
    const pct = st.duration > 0 ? Math.max(0, Math.min(100, ((st.currentTime || 0) / st.duration) * 100)) : 0
    const clock = st.duration ? fmtClock(st.currentTime || 0) + ' / ' + fmtClock(st.duration) : fmtClock(st.currentTime || 0)
    const pName = (st.device.profile && st.device.profile.name) || st.device.model || 'Chromecast'
    redrawKeepingFocus($('ccNow'), [
      h('div', { class: 'label' }, 'Casting on ' + (st.device.name || st.device.host), h('span', { class: 'cc-badge' }, pName)),
      h('strong', null, st.title || 'PearTube Stream'),
      h('div', { class: 'meta' }, (st.playerState || 'PLAYING') + ' · ' + clock),
      st.duration > 0 ? h('div', { class: 'cc-bar' }, h('i', { style: 'width:' + pct.toFixed(1) + '%' })) : null,
      h('div', { class: 'row', style: 'margin-top:10px' }, ccButtons(st))
    ])
  } else $('ccNow').replaceChildren()

  const fc = S.chromecast && S.chromecast.failClosed
  const showErr = fc || (st && st.error ? { error: st.error, formats: st.formats || [], deviceName: st.device ? st.device.name : '' } : null)
  $('ccErr').hidden = !showErr
  if (showErr) {
    const title = showErr.deviceName ? (showErr.deviceName + ': ' + showErr.error) : showErr.error
    const kids = [h('strong', null, title)]
    if (showErr.profile && showErr.profile.name) kids.push(h('span', { class: 'cc-badge' }, showErr.profile.name))
    if (showErr.formats && showErr.formats.length) {
      kids.push(h('div', { class: 'meta', style: 'margin-top:4px' }, 'Available formats on this source:'))
      kids.push(h('ul', null, showErr.formats.slice(0, 8).map(f => h('li', null, fmtSummaryLine(f)))))
    }
    $('ccErr').replaceChildren(...kids)
  } else $('ccErr').replaceChildren()

  const devs = ccList()
  const sig = JSON.stringify([active && st.device ? st.device.id : '', devs.map(d => [d.id, d.name, d.model, d.profile && d.profile.id])])
  if (sig === ccShown) return
  ccShown = sig
  redrawKeepingFocus($('ccDevices'), devs.length ? devs.map(dev => {
    const isPlaying = active && st.device && st.device.id === dev.id
    const pName = (dev.profile && dev.profile.name) || 'Chromecast'
    return h('div', { class: 'tv-row' },
      h('span', { class: 'tv-state ' + (isPlaying ? 'playing' : 'ready'), 'aria-hidden': 'true' }),
      h('div', { class: 'text' },
        h('strong', null, dev.name || dev.host, h('span', { class: 'cc-badge' }, pName)),
        h('small', null, (dev.model || 'Chromecast') + ' · ' + dev.host)))
  }) : [h('p', { class: 'empty' }, 'No Chromecasts discovered yet. Click Scan TVs or add an IP.')])
}
$('ccDiscoverBtn').onclick = ev => act(ev.currentTarget, async () => {
  say('ccMsg', 'Scanning LAN for Chromecasts…')
  const r = await api('/v1/chromecast/discover', { body: {} })
  S.chromecast.devices = (r && r.devices) || []
  ccShown = ''
  renderChromecast()
  say('ccMsg', S.chromecast.devices.length ? ('Found ' + S.chromecast.devices.length + ' Chromecast(s).') : 'No Chromecasts answered on this LAN.')
}, 'ccMsg')
$('ccHostForm').onsubmit = async ev => {
  ev.preventDefault()
  const host = $('ccHostInput').value.trim()
  await act(ev.submitter, async () => {
    const r = await api('/v1/chromecast/discover', { body: { host } })
    S.chromecast.devices = (r && r.devices) || []
    $('ccHostInput').value = ''
    ccShown = ''
    renderChromecast()
    say('ccMsg', 'Added Chromecast at ' + host + '.')
  }, 'ccMsg')
}
const CAST_SVG_PATHS = {
  rew: 'M12 5a7 7 0 1 1-6.7 9M12 5L9 2M12 5l-3 3',
  fwd: 'M12 5a7 7 0 1 0 6.7 9M12 5l3-3M12 5l3 3',
  play: 'M8 5.5v13l11-6.5z',
  pause: 'M7 5h3.5v14H7zM13.5 5H17v14h-3.5z',
  stop: 'M6 6h12v12H6z',
  audio: 'M11 5L6 9H3v6h3l5 4V5zM15.5 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12',
  subs: 'M4 6h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1zM7 13h4M13 13h4M7 10h2M11 10h6'
}
function castSvg (name, filled = false) {
  const ns = 'http://www.w3.org/2000/svg'
  const s = document.createElementNS(ns, 'svg')
  s.setAttribute('viewBox', '0 0 24 24')
  s.setAttribute('aria-hidden', 'true')
  const p = document.createElementNS(ns, 'path')
  p.setAttribute('d', CAST_SVG_PATHS[name] || '')
  if (filled) {
    p.setAttribute('fill', 'currentColor')
    p.setAttribute('stroke', 'none')
  } else {
    p.setAttribute('fill', 'none')
    p.setAttribute('stroke', 'currentColor')
    p.setAttribute('stroke-width', '1.65')
    p.setAttribute('stroke-linecap', 'round')
    p.setAttribute('stroke-linejoin', 'round')
  }
  s.appendChild(p)
  return s
}
function castTrackShort (t, idx) {
  if (!t) return 'Off'
  if (t.language) return t.language.slice(0, 10)
  if (t.title) return t.title.slice(0, 10)
  return 'Track ' + (idx + 1)
}
function cycleCastAudio (state, audioTracks) {
  if (!audioTracks.length) return
  const curIdx = audioTracks.findIndex(t => t.stream === state.audio)
  const next = audioTracks[(curIdx + 1) % audioTracks.length]
  castControl({ action: 'selectAudio', stream: next.stream })
}
function cycleCastSub (state, subTracks) {
  if (!subTracks.length) return
  const curIdx = subTracks.findIndex(t => t.stream === state.subtitle)
  if (curIdx === -1) castControl({ action: 'selectSubtitle', stream: subTracks[0].stream })
  else if (curIdx + 1 < subTracks.length) castControl({ action: 'selectSubtitle', stream: subTracks[curIdx + 1].stream })
  else castControl({ action: 'selectSubtitle', stream: -1 })
}
function castStatusBadge (state) {
  if (state.buffering) return 'Buffering'
  if (state.playing) return 'Playing on TV'
  return 'Paused on TV'
}
function renderCast () {
  const c = S.cast
  const session = c && c.session
  const label = session ? 'TVs: playing on ' + session.receiverName : 'TVs'
  $('tvDot').hidden = !session
  $('tvBtn').setAttribute('aria-label', label)
  $('tvBtn').title = label
  renderCastBar()
  if (!tvsOpen()) return
  $('castNow').hidden = !session
  if (session) {
    const state = session.state || {}
    const paused = state.paused === true || state.playing === false
    const posSec = Math.max(0, (Number(state.positionMs) || 0) / 1000)
    const durSec = Math.max(0, (Number(state.durationMs) || 0) / 1000)
    const title = (state.entry && state.entry.title) || state.title || 'A film'
    const stopBtn = h('button', {
      class: 'cast-stop-ic',
      'data-fk': 'cast-stop',
      'aria-label': 'Stop TV playback',
      title: 'Stop',
      onclick: e => act(e.currentTarget, async () => { S.cast = await api('/v1/cast/stop', { body: {} }); renderCast() })
    }, castSvg('stop', true))
    const kids = [
      h('div', { class: 'cast-head' },
        h('div', { class: 'cast-head-meta' },
          h('span', { class: paused ? 'cast-dot paused' : 'cast-dot', 'aria-hidden': 'true' }),
          h('span', { class: 'cast-where' }, (session.receiverName || 'TV') + ' · ' + castStatusBadge(state))),
        stopBtn),
      h('div', { class: 'cast-now-title' }, title)
    ]
    if (durSec > 0) {
      const remainSec = Math.max(0, durSec - posSec)
      const scrub = h('input', {
        type: 'range',
        min: '0',
        max: String(Math.round(durSec)),
        value: String(Math.min(Math.round(durSec), Math.round(posSec))),
        'data-fk': 'cast-seek',
        'aria-label': 'TV playback position',
        onchange: ev => castControl({ action: 'seek', positionMs: Math.round(Number(ev.currentTarget.value) * 1000) })
      })
      kids.push(h('div', { class: 'cast-scrub' },
        scrub,
        h('div', { class: 'cast-times' },
          h('span', null, fmtClock(posSec)),
          h('strong', null, 'Ends at ' + fmtEndsAtClock(remainSec)),
          h('span', null, fmtClock(durSec)))))
    } else if (posSec > 0) {
      kids.push(h('div', { class: 'meta' }, fmtClock(posSec)))
    }
    const tracks = Array.isArray(state.tracks) ? state.tracks : []
    const audioTracks = tracks.filter(t => t.kind === 'audio')
    const subTracks = tracks.filter(t => t.kind === 'subtitle')
    const curAudioIdx = audioTracks.findIndex(t => t.stream === state.audio)
    const curSubIdx = subTracks.findIndex(t => t.stream === state.subtitle)
    const audioBtn = audioTracks.length
      ? h('button', {
        class: 'cast-ic',
        'data-fk': 'cast-audio',
        'aria-label': 'Switch audio track',
        onclick: () => cycleCastAudio(state, audioTracks)
      }, castSvg('audio'), h('span', null, curAudioIdx >= 0 ? castTrackShort(audioTracks[curAudioIdx], curAudioIdx) : 'Audio'))
      : h('span', { style: 'min-width:44px', 'aria-hidden': 'true' })
    const subBtn = subTracks.length
      ? h('button', {
        class: 'cast-ic',
        'data-fk': 'cast-sub',
        'aria-label': 'Switch subtitles',
        onclick: () => cycleCastSub(state, subTracks)
      }, castSvg('subs'), h('span', null, curSubIdx >= 0 ? castTrackShort(subTracks[curSubIdx], curSubIdx) : 'Off'))
      : h('span', { style: 'min-width:44px', 'aria-hidden': 'true' })
    kids.push(h('div', { class: 'cast-transport' },
      audioBtn,
      h('button', { class: 'cast-ic', 'data-fk': 'cast-back', 'aria-label': 'Back 15 seconds', onclick: () => castControl({ action: 'skip', deltaMs: -15000 }) }, castSvg('rew'), h('span', null, '15s')),
      h('button', { class: 'cast-play-disc', 'data-fk': 'cast-play', 'aria-label': paused ? 'Play' : 'Pause', onclick: () => castControl({ action: 'togglePlay' }) }, castSvg(paused ? 'play' : 'pause', true)),
      h('button', { class: 'cast-ic', 'data-fk': 'cast-fwd', 'aria-label': 'Forward 15 seconds', onclick: () => castControl({ action: 'skip', deltaMs: 15000 }) }, castSvg('fwd'), h('span', null, '15s')),
      subBtn))
    redrawKeepingFocus($('castNow'), kids)
  } else $('castNow').replaceChildren()
  // The list is drawn again only when a TV or its state changes, so a Forget that waits for its second press stays.
  const tvs = tvList()
  const sig = JSON.stringify([Boolean(c), tvs.map(tv => [tv.id, tv.name, tvState(tv).word])])
  if (sig === tvsShown) return
  tvsShown = sig
  $('pairForm').hidden = !c
  redrawKeepingFocus($('tvs'), tvs.length ? tvs.map(tvRow) : [h('p', { class: 'empty' }, c ? 'No TVs yet.' : 'TVs are not available on this relay.')])
}
function tvRow (tv) {
  const st = tvState(tv)
  const ask = h('small', { class: 'del-ask', role: 'status', hidden: true }, 'Pairing again needs its code.')
  const b = h('button', { class: 'btn quiet', 'data-fk': 'forget-' + tv.id })
  armDelete(b, () => { b.textContent = 'Forget' }, ask, async () => {
    await api('/v1/cast/receivers/' + encodeURIComponent(tv.id), { method: 'DELETE' })
    await loadCast()
  })
  return h('div', { class: 'tv-row' },
    h('span', { class: 'tv-state' + (st.dot ? ' ' + st.dot : ''), 'aria-hidden': 'true' }),
    h('div', { class: 'text' }, h('strong', null, tv.name || 'TV'), h('small', null, st.word), ask),
    b)
}

// ---- Settings
const GROUPS = [
  { title: 'Network', hint: 'How this relay is reached and who it talks to.', items: [
    { key: 'lan', label: 'Find peers on this network', hint: 'mDNS discovery on the LAN; needs both on the same Wi-Fi.' },
    { key: 'lanHost', label: 'Advertised LAN address', hint: 'Interface peers dial; picks Wi-Fi or Ethernet automatically.', ph: '192.168.1.20' },
    { key: 'dhtPort', label: 'Peer port (UDP)', hint: '0 picks a random port; fix it to forward through NAT.', ph: '49737' },
    { key: 'privateRouting', label: 'Private routing (2-hop guards)', hint: 'Routes your own traffic through two guards; no direct or LAN peers.' },
    { key: 'privateGuard', label: 'Help others route privately (guard)', hint: 'Forwards encrypted 2-hop traffic for others; your connections stay direct.' },
    { key: 'privateGuardPort', label: 'Guard port (UDP)', hint: '0 picks a random port; forward it so others reach it.', ph: '49738' },
    { key: 'relayThrough', label: 'Blind relays', hint: 'DHT relay keys that forward when both sides are behind NAT.', ph: '3a8f0c1e5b7d92f4a6c0e8b1d3f5a7c9e2b4d6f8a0c2e4b6d8f0a2c4e6b8d0f2' },
    { key: 'bootstrap', label: 'DHT bootstrap nodes', hint: 'Leave empty to use the public HyperDHT bootstrap list.', ph: '88.99.3.86:49737' },
    { key: 'allowedPeers', label: 'Only connect to these peers', hint: 'Allowlist of peer keys; empty means anyone.', ph: '3a8f0c1e5b7d92f4a6c0e8b1d3f5a7c9e2b4d6f8a0c2e4b6d8f0a2c4e6b8d0f2' }
  ] },
  { title: 'Library', hint: 'What it collects and publishes.', items: [
    { key: 'publishChannel', label: 'Publish new videos to my channel', hint: 'Off keeps this relay’s library private to itself.' },
    { key: 'directory', label: 'List followed channels in my directory', hint: 'Lets others discover the channels you follow.' },
    { key: 'acquireConcurrency', label: 'Concurrent downloads', hint: 'Each page download runs a ubit process; higher costs CPU.', ph: '4' },
    { key: 'cinemetaUrl', label: 'Title lookup service', hint: 'Matches titles to IMDb ids; supplies posters and backdrops.', ph: 'https://v3-cinemeta.strem.io' },
    { key: 'feeds', label: 'Mirrored catalogs (feeds)', hint: 'JSON list of titles and sources; another relay’s /v1/entries works.', ph: 'https://example.org/catalog.json' },
    // Only on relays with videos in the old format (or with the switch already on), like the Storage card.
    { key: 'rechunk', label: 'Convert old-format videos at every start', hint: 'Moves videos from the old shared storage into their own files.', when: () => plugin('blob-rechunk').running || plugin('blob-rechunk').remaining > 0 || sval('rechunk') }
  ] },
  { title: 'Sharing', hint: 'What it keeps for others.', items: [
    { key: 'replicate', label: 'Keep copies of what I follow', hint: 'Seeds followed content until the free-space floor is hit.' },
    { key: 'replicateFreeGb', label: 'Keep this much disk free (GB)', hint: 'Replication stops when free space reaches this.', ph: '20' },
    { key: 'replicateMbps', label: 'Copy speed limit (Mbps)', hint: '0 removes the limit; applies immediately.', ph: '80' },
    { key: 'globalSearch', label: 'Answer searches from other nodes', hint: 'Offers checked media this relay holds to global search.' },
    { key: 'hiverelayDiscover', label: 'Find HiveRelays automatically', hint: 'Uses a public discovery topic to recruit seeders.' },
    { key: 'hiverelays', label: 'HiveRelays', hint: 'Base URLs of seeding helpers that keep copies.', ph: 'http://192.168.1.50:9100' },
    { key: 'hiverelayApiKey', label: 'HiveRelay access key', hint: 'One key for every HiveRelay listed above.', ph: 'hr_4f1c2a9b7d' },
    { key: 'hiverelayReplicas', label: 'Copies per video on HiveRelays', hint: 'How many HiveRelays hold each video.', ph: '3' },
    { key: 'hiverelayUploadMbps', label: 'HiveRelay upload limit (Mbps)', hint: 'Caps seeding speed to helpers.', ph: '50' }
  ] },
  { title: 'Soulseek', hint: 'Soulseek account for lossless album and track search.', items: [
    { key: 'slskUser', label: 'Soulseek username', hint: 'Username used to sign in and search.', ph: 'coltrane_fan' },
    { key: 'slskPass', label: 'Soulseek password', hint: 'Saved privately on this relay; never logged.', ph: 'correct-horse-battery' },
    { key: 'slskServer', label: 'Server address', hint: 'Host and port of the central server.', ph: 'vps.slsknet.org:2271' },
    { key: 'slskListenPort', label: 'Listen port', hint: 'Peers send files here; publish and forward this port.', ph: '50300' },
    { key: 'slskShare', label: 'Share my albums', hint: 'Lets other users browse and download your album folders.' },
    { key: 'slskShareMaxFiles', label: 'Most files to share', hint: 'Caps how many files other users can see.', ph: '2000' }
  ] }
]

const INPUT_TYPE = { host: 'text', hostport: 'text', text: 'text', port: 'number', number: 'number', key: 'text', path: 'text', url: 'url', secret: 'password' }
// Settings cards with unsaved edits, by title: redraws leave them alone, and saving one card redraws only that card.
const dirtyCards = new Set()

async function saveSettings (patch, card = null) {
  const reopens = Object.keys(patch).some(k => { const s = setting(k); return s && !s.live })
  const msg = card && card.querySelector('.save-msg')
  if (msg) { msg.textContent = ''; msg.hidden = true }
  if (reopens) toast('Applying…')
  let r
  try { r = await api('/v1/settings', { method: 'PUT', body: patch }) } catch (err) {
    if (!msg) throw err
    msg.textContent = err.message
    msg.hidden = false
    return null
  }
  if (!r) return null
  S.settings = r
  if (r.warning) toast(r.warning)
  else toast(reopens && r.changed.length ? 'Saved and applied' : 'Saved')
  if (card) {
    dirtyCards.delete(card.dataset.group)
    const group = GROUPS.find(g => g.title === card.dataset.group)
    if (dirtyCards.size) card.replaceWith(settingsCard(group))
    else renderSettings(true)
  } else if (tab === 'settings') renderSettings()
  refresh()
  return r
}

// Reopens the node, jobs, plugins and cast stack in the relay's process; the page stays connected.
async function restartRelay () {
  toast('Restarting…')
  try {
    S.settings = await api('/v1/restart', { method: 'POST' })
    toast('Restarted')
    if (tab === 'settings') renderSettings()
  } finally {
    refresh()
  }
}

// Nothing on the Settings tab applies until its card's Save: switches, list edits and "Use PEARTUBE_..." go into
// the card's draft (key to value, or null to go back to the env value) beside the text fields.
function settingRow (item, draft) {
  const s = setting(item.key)
  if (!s) return null
  const id = 'set-' + item.key
  const changed = el => {
    const card = el.closest('.card')
    dirtyCards.add(card.dataset.group)
    const save = card.querySelector('.save')
    save.disabled = false
    save.removeAttribute('title')
  }
  const tags = [h('span', { class: 'tag ok' }, s.live ? 'Applies on save' : 'Applies on save, reconnects peers')]
  // A pending "Use PEARTUBE_…" is undone by any later edit of the same setting: the newest edit is what Save sends.
  let cancelReset = () => {}
  if (s.source === 'env') tags.push(h('span', { class: 'tag' }, 'From ' + s.env))
  else if (s.envSet) {
    tags.push(h('span', { class: 'tag' }, 'Overrides ' + s.env))
    const reset = h('button', { class: 'btn quiet' }, 'Use ' + s.env)
    const pending = h('span', { class: 'tag warn' }, 'Uses ' + s.env + ' after saving')
    reset.onclick = () => {
      draft.set(item.key, null)
      reset.replaceWith(pending)
      changed(what)
    }
    cancelReset = () => {
      if (draft.get(item.key) !== null) return
      draft.delete(item.key)
      pending.replaceWith(reset)
    }
    tags.push(reset)
  }
  if (item.key === 'privateGuard' && S.status.privateGuard) tags.push(h('span', { class: 'tag ok' }, 'Guarding on port ' + S.status.privateGuard.port))
  const what = h('div', { class: 'what' }, h('label', { for: id }, item.label), item.hint ? h('div', { class: 'hint' }, item.hint) : null, h('div', { class: 'row' }, tags))
  if (s.type === 'bool') {
    const input = h('input', { id, type: 'checkbox', role: 'switch', checked: Boolean(s.value) })
    input.onchange = () => {
      cancelReset()
      if (input.checked === Boolean(s.value)) draft.delete(item.key)
      else draft.set(item.key, input.checked)
      changed(input)
    }
    return h('div', { class: 'setting' }, what, h('div', { class: 'control narrow' }, h('label', { class: 'switch' }, input)))
  }
  if (s.type === 'keys' || s.type === 'hosts' || s.type === 'urls') {
    const shown = v => s.type === 'urls' ? v.label : v
    const kept = v => s.type === 'urls' ? v.ref : v
    let working = [...(s.value || [])]
    const entries = h('div')
    const draw = () => entries.replaceChildren(...working.map(v => h('div', { class: 'entry' }, h('span', null, shown(v)),
      h('button', { class: 'btn quiet', onclick: e => { working = working.filter(x => x !== v); edited(e.currentTarget) } }, 'Remove'))))
    const edited = el => {
      cancelReset()
      draft.set(item.key, working.map(kept))
      changed(el)
      draw()
    }
    draw()
    const input = h('input', { id, type: s.type === 'urls' ? 'url' : 'text', spellcheck: 'false', placeholder: item.ph })
    const add = h('button', { class: 'btn' }, 'Add')
    add.onclick = () => {
      const v = input.value.trim()
      if (!v) return
      working.push(s.type === 'urls' ? { ref: v, label: v } : v)
      input.value = ''
      edited(add)
    }
    // Enter adds the entry and saves the card, since a card is a form and Enter in it saves.
    input.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); add.click(); input.closest('form')?.requestSubmit() } }
    return h('div', { class: 'setting' }, what, h('div', { class: 'control listedit' }, entries,
      h('div', { class: 'row' }, h('span', { class: 'grow' }, input), add)))
  }
  const detected = item.key === 'lanHost' && S.status.lan ? S.status.lan.host : ''
  const input = h('input', { id, type: INPUT_TYPE[s.type] || 'text', placeholder: detected || item.ph, spellcheck: 'false', value: s.type === 'secret' ? '' : String(s.value ?? '') })
  if (s.type === 'port' || s.type === 'number') { input.min = '0'; input.step = 'any'; input.inputMode = 'numeric' }
  if (s.type === 'secret' && s.set) input.placeholder = 'Saved. Type to replace.'
  input.dataset.key = item.key
  input.oninput = () => {
    cancelReset()
    changed(input)
  }
  return h('div', { class: 'setting' }, what, h('div', { class: 'control' }, input))
}

function readField (input) {
  const s = setting(input.dataset.key)
  if (s.type === 'port' || s.type === 'number') return input.value === '' ? 0 : Number(input.value)
  return input.value.trim()
}

// A card is a form: Enter in any of its fields saves it, as Save changes does.
function settingsCard (g) {
  const draft = new Map()
  const card = h('form', { class: 'card', novalidate: true }, h('h3', null, g.title), g.hint ? h('div', { class: 'hint', style: 'margin:-2px 0 6px' }, g.hint) : null, g.items.filter(item => !item.when || item.when()).map(item => settingRow(item, draft)))
  card.dataset.group = g.title
  const save = h('button', { class: 'btn primary save', type: 'submit', disabled: true, title: 'Change a setting first.' }, 'Save changes')
  card.onsubmit = ev => {
    ev.preventDefault()
    if (save.disabled) return
    const patch = Object.fromEntries(draft)
    for (const input of card.querySelectorAll('input[data-key]')) {
      if (draft.has(input.dataset.key)) continue
      const s = setting(input.dataset.key)
      const v = readField(input)
      if (s.type === 'secret' ? v !== '' : v !== s.value) patch[input.dataset.key] = v
    }
    if (Object.keys(patch).length) act(save, () => saveSettings(patch, card))
  }
  card.append(h('div', { class: 'row', style: 'margin-top:12px' }, save), h('div', { class: 'msg err save-msg', role: 'alert', hidden: true }))
  return card
}

let metaSourcesLoading = false
let metaSourcesAt = 0
async function loadMetaSources (force) {
  if (metaSourcesLoading) return
  if (!force && S.metaSources && Date.now() - metaSourcesAt < 4000) return
  metaSourcesLoading = true
  try {
    const data = await api('/v1/meta/sources')
    metaSourcesAt = Date.now()
    const changed = force || JSON.stringify(S.metaSources) !== JSON.stringify(data)
    S.metaSources = data
    if (changed && tab === 'settings') renderMetaCard()
  } catch (err) {
    void err
    metaSourcesAt = Date.now()
  } finally {
    metaSourcesLoading = false
  }
}

function metaSourceLabel (src) {
  const short = src.key ? src.key.slice(0, 12) + '…' : ''
  if (src.alias) return src.alias + (short ? ' (' + short + ')' : '')
  return src.uri || ('peartube://meta/' + short)
}

function fillMetaCard (box) {
  const st = S.status || {}
  const ms = S.metaSources
  const pm = ms && ms.peerMesh
  const peers = Number(pm && (pm.peers ?? pm.connectedPeers)) || 0
  const peerHits = Number(pm && (pm.peerHits ?? pm.hits)) || 0
  const priv = Boolean(st.privateRouting)
  const p2pOnly = Boolean(setting('p2pOnlyMetadata') ? sval('p2pOnlyMetadata') : (ms && ms.p2pOnlyMetadata))
  const seedFull = Boolean(setting('seedFullMetadata') ? sval('seedFullMetadata') : (ms && ms.seedFullMetadata))
  const autoMirror = Boolean(sval('autoMirrorMetadata'))
  const list = (ms && ms.sources) || []
  const p2pNote = envNote('p2pOnlyMetadata') || (priv ? 'Independent of private routing; enable to block clearnet metadata and IntroDB lookups' : '')
  let mirrorNote = envNote('autoMirrorMetadata')
  if (priv) mirrorNote = 'Off with private routing'
  else if (p2pOnly) mirrorNote = 'Off in P2P-only mode'
  const rows = [
    h('div', { class: 'meta wrap', style: 'margin:8px 0 10px' }, 'Peer metadata mesh: ' + peers + ' connected peers · ' + peerHits + ' peer hits'),
    h('div', { style: 'margin-top:8px' }, switchRow('P2P-only metadata', p2pOnly, on => saveSettings({ p2pOnlyMetadata: on }).then(() => { if (S.metaSources) S.metaSources.p2pOnlyMetadata = on; return loadMetaSources(true) }).catch(err => { renderMetaCard(); throw err }), { note: p2pNote, fk: 'p2pOnlyMetadata' })),
    h('div', { style: 'margin-top:8px' }, switchRow('Seed full metadata catalog', seedFull, on => saveSettings({ seedFullMetadata: on }).then(() => { if (S.metaSources) S.metaSources.seedFullMetadata = on; return loadMetaSources(true) }).catch(err => { renderMetaCard(); throw err }), { note: envNote('seedFullMetadata'), fk: 'seedFullMetadata' })),
    h('div', { style: 'margin-top:8px' }, switchRow('Auto-mirror library metadata', autoMirror, on => saveSettings({ autoMirrorMetadata: on }).catch(err => { renderMetaCard(); throw err }), { disabled: priv || p2pOnly, note: mirrorNote, fk: 'autoMirrorMetadata' })),
    list.length
      ? h('div', { class: 'listedit', style: 'margin-top:12px' }, list.map(src => h('div', { class: 'entry' },
        h('span', null, metaSourceLabel(src), src.writable ? [' ', h('span', { class: 'tag ok' }, 'Yours')] : null),
        h('button', {
          class: 'btn quiet',
          'data-fk': 'meta-rm-' + src.key,
          onclick: e => act(e.currentTarget, async () => {
            const r = await api('/v1/meta/sources/' + encodeURIComponent(src.key), { method: 'DELETE' })
            S.metaSources = { ...(S.metaSources || {}), ...r, sources: r.sources || [] }
            renderMetaCard()
            toast('Removed metadata channel')
            refresh()
          })
        }, 'Remove'))))
      : h('div', { class: 'hint', style: 'margin-top:10px' }, ms ? 'No metadata channels yet. Add a link or use connected peers.' : 'Loading metadata sources…')
  ]
  redrawKeepingFocus(box, rows)
}

function renderMetaCard () {
  const box = $('metaSettingsDynamic')
  if (box) fillMetaCard(box)
}

function metaSettingsCard () {
  const dyn = h('div', { id: 'metaSettingsDynamic' })
  fillMetaCard(dyn)
  const addInput = h('input', { id: 'metaSourceInput', type: 'text', spellcheck: 'false', placeholder: 'peartube://meta/… or 64-hex key', 'aria-label': 'Metadata channel link or key' })
  const addBtn = h('button', { class: 'btn', type: 'submit', 'data-fk': 'meta-add' }, 'Add')
  const addMsg = h('div', { class: 'msg', id: 'metaSourceMsg', role: 'status' })
  const addForm = h('form', { class: 'row', style: 'margin-top:10px', novalidate: true }, h('span', { class: 'grow' }, addInput), addBtn)
  addForm.onsubmit = async ev => {
    ev.preventDefault()
    const spec = addInput.value.trim()
    if (!spec) { say('metaSourceMsg', 'Paste a peartube://meta/ link or 64-hex key first.', true); addInput.focus(); return }
    say('metaSourceMsg', '')
    await act(addBtn, async () => {
      const body = /^peartube:/i.test(spec) ? { uri: spec } : { key: spec }
      const r = await api('/v1/meta/sources', { body })
      S.metaSources = r
      addInput.value = ''
      renderMetaCard()
      toast('Metadata channel added')
      refresh()
    }, 'metaSourceMsg')
  }
  return h('div', { class: 'card', id: 'metaSettingsCard' },
    h('h3', null, 'Metadata & artwork'),
    h('div', { class: 'hint', style: 'margin:-2px 0 6px' }, 'Connected peers share verified metadata and artwork directly, with no central server.'),
    dyn,
    addForm,
    addMsg)
}

// ==== External Streaming Providers, Indexers & Unified Play Cascade ====
let extCfg = null
let extCfgLoaded = false
let extCfgPromise = null
const DEBRID_LABELS = {
  realdebrid: 'Real-Debrid',
  torbox: 'TorBox',
  alldebrid: 'AllDebrid',
  premiumize: 'Premiumize',
  debridlink: 'Debrid-Link',
  torrin: 'Torrin'
}
const INDEXER_LABELS = {
  stremio: 'Stremio addon (Torrentio / Comet / AIOStreams)',
  torznab: 'Torznab (Prowlarr / Jackett)',
  newznab: 'Newznab (Usenet indexer)',
  zilean: 'Zilean',
  nyaa: 'Nyaa'
}

function normalizePlayReply (r) {
  const isPeartube = Boolean(r && (r.mode === 'peartube' || r.kind === 'peartube') && r.entry)
  const token = (r && (r.token || r.streamToken)) || ''
  let canSave = false
  if (r && typeof r.canSaveToPearTube === 'boolean') canSave = r.canSaveToPearTube
  else if (r && typeof r.canSave === 'boolean') canSave = r.canSave
  return { isPeartube, token, canSave }
}

async function loadExternalConfig () {
  if (!S.settings || needsToken || S.status.settingsOpen === false) return extCfg
  if (extCfgPromise) return extCfgPromise
  extCfgPromise = api('/v1/external/config').then(cfg => {
    extCfg = cfg
    extCfgLoaded = true
    const card = $('externalSettingsCard')
    if (card && !card.contains(document.activeElement)) paintExternalSettings()
    return extCfg
  }).catch(err => {
    void err
    return extCfg
  }).finally(() => {
    extCfgPromise = null
  })
  return extCfgPromise
}

async function ensureExternalConfig () {
  if (extCfgLoaded || needsToken || S.status.settingsOpen === false) return extCfg
  if (!S.settings) {
    try { S.settings = await api('/v1/settings') } catch (err) { void err; return extCfg }
  }
  return loadExternalConfig()
}

async function playExternalTitle (item, btn, fromQueue = false) {
  if (!fromQueue) primeAudioGesture()
  const run = async () => {
    if (!fromQueue) {
      clearVideoQueue()
      const isMovie = (item.type === 'movie') || (!item.type && item.season == null && item.episode == null)
      if (!isMovie && Array.isArray(item.related) && item.related.length) {
        const nextItems = []
        const seen = new Set([item.id || item.imdbId || item.title])
        for (const rel of item.related) {
          if (!rel) continue
          const rk = rel.id || rel.imdbId || rel.title
          if (!rk || seen.has(rk)) continue
          seen.add(rk)
          if (isEpisodeWatched(rel)) continue
          nextItems.push({ kind: 'external', item: rel, title: rel.title || rel.id || 'Next video', sub: rel.sub || 'Related', id: rel.id || rk })
          if (nextItems.length >= 25) break
        }
        if (nextItems.length) {
          const curItem = { kind: 'external', item, title: item.title || item.id || 'Video', sub: item.sub || '', id: item.id || '' }
          videoQueue = [curItem, ...nextItems]
          videoQueueIdx = 0
          videoQueueShuffle = false
          videoQueueLabel = item.feedTitle || item.title || 'Up next'
          updateVideoQueueControls()
          prewarmNextVideo()
        }
      }
    }
    toast('Finding best stream…')
    const r = await api('/v1/external/play', {
      body: {
        id: item.id,
        imdbId: item.imdbId,
        type: item.type || 'movie',
        title: item.title,
        year: item.year || null,
        season: item.season ?? null,
        episode: item.episode ?? null
      }
    })
    const norm = normalizePlayReply(r)
    if (norm.isPeartube) {
      openPlayer(r.entry, 0)
      return
    }
    const extEntry = {
      key: 'ext:' + norm.token,
      id: item.id || ('imdb:' + (item.imdbId || '')),
      title: item.title + (r.provider ? ' · ' + r.provider : ''),
      streamUrl: r.streamUrl,
      externalToken: norm.token,
      canSaveToPearTube: norm.canSave,
      homeRelayConfigured: Boolean(r.homeRelayConfigured),
      year: item.year || null,
      season: item.season ?? null,
      episode: item.episode ?? null
    }
    openPlayer(extEntry, 0)
  }
  if (btn) return act(btn, run)
  return run().catch(err => toast(err.message))
}

async function saveExternalStream (payload, btn) {
  const run = async () => {
    const r = await api('/v1/external/save', { body: payload })
    toast(r.target === 'relay' ? 'Queued on Home Relay: ' + r.title : 'Saving to PearTube: ' + r.title)
    refresh()
  }
  if (btn) return act(btn, run)
  return run().catch(err => toast(err.message))
}

function collectPearTubeSourceRows (r) {
  const seen = new Set()
  const out = []
  const rawList = Array.isArray(r.peartubeHits) && r.peartubeHits.length
    ? r.peartubeHits
    : [
        ...((r.peartube && r.peartube.library) || []).map(e => ({ ...e, sourceKind: 'peartube-library' })),
        ...((r.peartube && r.peartube.global) || []).map(e => ({ ...e, sourceKind: 'peartube-global' }))
      ]
  for (const e of rawList) {
    const isGlobal = e.sourceKind === 'peartube-global' || (!e.streamUrl && Boolean(e.magnetUrl))
    const k = (isGlobal ? 'g:' : 'l:') + (e.key || e.id || e.magnetUrl || '')
    if (seen.has(k)) continue
    seen.add(k)
    out.push({ entry: e, isGlobal })
  }
  return out
}

function externalCandidateRow (c, meta, homeRelayConfigured, msgId, onPlayResolve) {
  let kindLabel = 'Magnet'
  if (c.cached) kindLabel = 'Cached'
  else if (c.kind === 'nzb') kindLabel = 'Usenet'
  else if (c.sourceKind === 'p2p-magnet') kindLabel = 'P2P Magnet'
  const metaBits = [
    kindLabel,
    ...(c.badges || []),
    size(c.sizeBytes),
    c.seeders ? c.seeders + ' peers' : '',
    c.relays ? plural(c.relays, 'relay', 'relays') : '',
    (c.indexers || []).join(', ')
  ].filter(Boolean)
  const itemTitle = meta.title || c.title || 'Stream'
  const itemId = meta.id || (c.imdbId ? ('imdb:' + c.imdbId) : '')
  return h('div', { class: 'item' },
    h('div', { class: 'info' },
      h('div', { class: 'name' }, c.title),
      h('div', { class: 'meta' }, metaBits.join(' · ') + (c.rejectedReason ? ' (' + c.rejectedReason + ')' : ''))),
    h('div', { class: 'acts' },
      h('button', { class: 'btn primary', onclick: ev => { primeAudioGesture(); return act(ev.currentTarget, async () => {
        const res = await api('/v1/external/resolve', { body: { candidateId: c.id } })
        const norm = normalizePlayReply(res)
        if (onPlayResolve) await onPlayResolve()
        if (!(meta && meta.season != null && meta.episode != null)) clearVideoQueue()
        openPlayer({
          key: 'ext:' + norm.token,
          id: itemId,
          title: itemTitle + (res.provider ? ' · ' + res.provider : ''),
          streamUrl: res.streamUrl,
          externalToken: norm.token,
          canSaveToPearTube: norm.canSave,
          homeRelayConfigured: Boolean(res.homeRelayConfigured),
          year: meta.year || null,
          season: meta.season ?? null,
          episode: meta.episode ?? null
        }, 0)
      }, msgId) } }, 'Play'),
      h('button', { class: 'btn', onclick: ev => saveExternalStream({
        candidateId: c.id,
        id: itemId,
        title: itemTitle,
        year: meta.year || null,
        season: meta.season ?? null,
        episode: meta.episode ?? null
      }, ev.currentTarget) }, homeRelayConfigured ? 'Save to Relay' : 'Save to PearTube')))
}

function pearTubeSourceRow ({ entry: e, isGlobal }, msgId, onPlayResolve) {
  const meta = isGlobal
    ? ['PearTube P2P', e.relays ? plural(e.relays, 'relay', 'relays') : ''].filter(Boolean).join(' · ')
    : 'PearTube Library' + ((e.local || (e.size > 0 && e.cachedBytes >= e.size)) ? ' · Saved here' : ' · P2P')
  return h('div', { class: 'item' },
    h('div', { class: 'info' },
      h('div', { class: 'name' }, e.title || e.id),
      h('div', { class: 'meta' }, meta)),
    h('div', { class: 'acts' },
      h('button', { class: 'btn primary', onclick: ev => {
        return act(ev.currentTarget, async () => {
          const entry = e.streamUrl ? e : (await api('/v1/open', { body: { uri: e.magnetUrl } })).entry
          if (!e.streamUrl) refresh()
          if (onPlayResolve) await onPlayResolve()
          if (isGlobal || publicFileId(entry)) playRelayEntry(entry)
          else play(entry, 0)
        }, msgId)
      } }, 'Play')))
}

// Release search that shows each source's results as it answers: onUpdate(r) for every merged
// answer until every source is done or isCurrent() turns false. Resolves with the last answer.
async function streamExternalSearch (body, onUpdate, isCurrent) {
  let r = await api('/v1/external/search', { body: { ...body, partial: true } })
  for (;;) {
    if (!isCurrent()) return null
    onUpdate(r)
    if (!r || !r.searchId || r.complete !== false) return r
    r = await api('/v1/external/search', { body: { ...body, partial: true, searchId: r.searchId, version: r.version } })
  }
}

let extSourcesSeq = 0
async function openExternalSources (item, trigger) {
  const dlg = $('extSourcesDlg')
  if (!dlg) return
  const seq = ++extSourcesSeq
  $('extSourcesTitle').textContent = (item.title || item.imdbId || 'Title') + ' — Sources'
  say('extSourcesMsg', 'Searching PearTube and configured indexers…')
  $('extSourcesList').replaceChildren()
  openOverlay(dlg, trigger)
  const body = {
    id: item.id,
    imdbId: item.imdbId,
    type: item.type || 'movie',
    title: item.title,
    year: item.year || null,
    season: item.season ?? null,
    episode: item.episode ?? null
  }
  try {
    await streamExternalSearch(body, r => {
      const rows = []
      for (const hit of collectPearTubeSourceRows(r)) {
        rows.push(pearTubeSourceRow(hit, 'extSourcesMsg', () => closeOverlay('ui')))
      }
      for (const c of r.candidates || []) {
        rows.push(externalCandidateRow(c, item, r.homeRelayConfigured, 'extSourcesMsg', () => closeOverlay('ui')))
      }
      const more = r.complete === false ? ' Still asking ' + (r.pending || []).join(', ') + '…' : ''
      if (!rows.length) {
        let emptyMsg = 'No sources found. Configure indexers in Settings.'
        if (r.errors && r.errors.length) emptyMsg = r.errors.map(x => x.indexer + ': ' + x.error).join('; ')
        else if (r.warnings && r.warnings.length) emptyMsg = r.warnings.join('; ')
        say('extSourcesMsg', more ? 'Searching…' + more : emptyMsg)
        return
      }
      say('extSourcesMsg', plural(rows.length, 'source', 'sources') + ' found.' + more)
      $('extSourcesList').replaceChildren(...rows)
    }, () => seq === extSourcesSeq && dlg.open)
  } catch (err) {
    if (seq === extSourcesSeq) say('extSourcesMsg', err.message, true)
  }
}

function renderCatalogItemRow (item) {
  const sub = [item.year ? String(item.year) : '', item.type === 'series' ? 'Series' : 'Movie', item.rating ? 'IMDb ' + item.rating : '', item.inLibrary ? 'In PearTube' : ''].filter(Boolean).join(' · ')
  return h('div', { class: 'item' },
    h('div', { class: 'info' },
      h('div', { class: 'name' }, item.title),
      h('div', { class: 'meta' }, sub)),
    h('div', { class: 'acts' },
      item.type === 'series'
        ? [
            h('button', { class: 'btn primary', onclick: ev => startCatalogSeriesQueue(item, false, ev.currentTarget) }, 'Play'),
            h('button', { class: 'btn', onclick: ev => startCatalogSeriesQueue(item, true, ev.currentTarget) }, 'Shuffle'),
            h('button', { class: 'btn quiet', onclick: ev => openExternalSources({ ...item, season: 1, episode: 1, id: item.id + ':s01e01' }, ev.currentTarget) }, 'Sources S1E1')
          ]
        : [
            h('button', { class: 'btn primary', onclick: ev => playExternalTitle(item, ev.currentTarget) }, 'Play'),
            h('button', { class: 'btn', onclick: ev => enqueueVideo({ kind: 'external', item, title: item.title, sub: item.year ? String(item.year) : 'Movie', id: item.id }) }, 'Queue'),
            h('button', { class: 'btn quiet', onclick: ev => openExternalSources(item, ev.currentTarget) }, 'Sources')
          ]))
}

// ==== Unified Video Playback Queue (Sequential, Shuffle & Manual Up Next) ====
// The same file can appear twice, once from Saved here and once from Find.
// Keep the choice on the occurrence, not the file or the current page.
function videoEntry (entry, title, sub, savedOnly = savedWatchView()) {
  return { kind: 'entry', entry, savedOnly, title: title || entry.title || entry.id, sub: sub || '', id: entry.id }
}
function heldVideoEntry (entry) {
  const current = currentFile(entry)
  return playable(current) && heldBytes(current) > 0 ? current : null
}

let videoQueue = []
let videoQueueIdx = -1
let videoQueueShuffle = false
let videoQueueLabel = ''
let videoAutoTimer = 0

function cancelVideoAutoAdvance () {
  if (videoAutoTimer) { clearInterval(videoAutoTimer); videoAutoTimer = 0 }
  const u = $('pUpNext')
  if (u) u.hidden = true
}

function clearVideoQueue () {
  checkingVideo = null
  cancelVideoAutoAdvance()
  videoQueue = []
  videoQueueIdx = -1
  videoQueueShuffle = false
  videoQueueLabel = ''
  updateVideoQueueControls()
}

function startVideoAutoAdvance (p, nextTitle) {
  cancelVideoAutoAdvance()
  const box = $('pUpNext')
  const txt = $('pUpNextText')
  let secsLeft = 5
  const label = nextTitle || 'Next episode'
  if (txt) txt.textContent = 'Up next: ' + label + ' · ' + secsLeft + 's'
  if (box) box.hidden = false
  if (!overlay && !$('playerModal').classList.contains('mini')) {
    $('pUpNextPlayBtn')?.focus({ preventScroll: true })
  }
  videoAutoTimer = setInterval(() => {
    if (player !== p || !p.ended) {
      cancelVideoAutoAdvance()
      return
    }
    // Keep the remaining seconds while a choice is being checked. Success
    // cancels this timer; only the latest failed choice can release it.
    if (checkingVideo) return
    secsLeft -= 1
    if (secsLeft <= 0) {
      cancelVideoAutoAdvance()
      playNextQueuedVideo()
      return
    }
    if (txt) txt.textContent = 'Up next: ' + label + ' · ' + secsLeft + 's'
  }, 1000)
}

// Skip evicted Saved occurrences without wrapping, removing them or changing
// the current index. A later refresh can make the same occurrence playable.
function availableVideoIndex (idx, step) {
  for (; idx >= 0 && idx < videoQueue.length; idx += step) {
    const item = videoQueue[idx]
    if (!item.savedOnly || heldVideoEntry(item.entry)) return idx
  }
  return -1
}
function nextQueuedVideo () {
  return videoQueueIdx < 0 ? null : videoQueue[availableVideoIndex(videoQueueIdx + 1, 1)]
}

function updateVideoQueueControls () {
  const nextBtn = $('pNextBtn')
  const qBtn = $('pQueueBtn')
  const next = nextQueuedVideo()
  if (nextBtn) {
    nextBtn.hidden = !next
    if (next) nextBtn.title = 'Next: ' + (next.title || '')
  }
  if (qBtn) {
    qBtn.hidden = videoQueue.length < 2
    const rem = Math.max(0, videoQueue.length - Math.max(0, videoQueueIdx) - 1)
    qBtn.textContent = (videoQueueShuffle ? 'Shuffle · ' : '') + 'Up next (' + rem + ')'
  }
  if ($('videoQueueDlg')?.open) renderVideoQueueDialog()
}

function prewarmNextVideo () {
  const next = nextQueuedVideo()
  if (next && next.kind === 'external' && next.item) {
    api('/v1/external/prewarm', { body: next.item }).catch(() => {})
  }
}

let checkingVideo = null
async function playVideoQueueAt (idx, at = null, step = 0, staged = null) {
  const list = staged ? staged.list : videoQueue
  if (idx < 0 || idx >= list.length) return
  checkingVideo = null
  if (list[idx].savedOnly && !staged?.direct) {
    const selection = list[idx]
    // The full player defers rendering, not availability checks. Never use
    // an old response after another selection, queue edit or player close.
    const active = videoQueue
    const playing = player
    const request = api('/v1/entries').catch(() => null)
    checkingVideo = request
    const entries = await request
    if (request !== checkingVideo) return
    checkingVideo = null
    if (playing !== player || active !== videoQueue || selection !== list[idx]) return
    if (!Array.isArray(entries?.results)) return toast('Could not check what is saved here.')
    S.entries = entries.results
    updateVideoQueueControls()
    if (step) {
      idx = availableVideoIndex(idx, step)
      if (idx < 0) return
    }
  }
  const q = list[idx]
  const entry = q.savedOnly && !staged?.direct ? heldVideoEntry(q.entry) : q.entry
  if (q.savedOnly && !entry) return toast('This file is no longer saved here.')
  cancelVideoAutoAdvance()
  if (staged) {
    videoQueue = list
    videoQueueShuffle = Boolean(staged.shuffle)
    videoQueueLabel = staged.label || ''
  }
  videoQueueIdx = idx
  updateVideoQueueControls()
  prewarmNextVideo()
  if (q.kind === 'entry' && entry) {
    if (staged?.direct) play(entry, at, true, Boolean(q.savedOnly))
    else await playOrCascade(entry, null, null, at, true, Boolean(q.savedOnly))
    updateVideoQueueControls()
    return
  }
  if (q.kind === 'external' && q.item) {
    await playExternalTitle(q.item, null, true)
    updateVideoQueueControls()
    return
  }
  if (q.kind === 'discover' && q.url) {
    await openDiscoverWatch(q.url, q.meta || {}, at || 0, '', { fromQueue: true })
    updateVideoQueueControls()
  }
}

function startVideoQueue (items, startIdx = 0, opts = {}) {
  const list = (items || []).filter(Boolean)
  if (!list.length) return
  return playVideoQueueAt(Math.max(0, Math.min(startIdx, list.length - 1)), opts.at ?? null, 0, { ...opts, list })
}

function startShowQueue (t, startItem, doShuffle, startAt, direct = false) {
  if (startItem && (!playable(startItem.e) || !t.items.some(i => i.e.key === startItem.e.key))) {
    return toast('This episode is not available to play.')
  }
  const startSeason = startItem && startItem.season != null
    ? Number(startItem.season)
    : (startItem && startItem.e && startItem.e.season != null ? Number(startItem.e.season) : null)
  const wantSpecials = startSeason === 0
  const filtered = t.items.filter(i => {
    if (!playable(i.e)) return false
    const s = Number(i.season)
    return wantSpecials || !Number.isFinite(s) || s > 0
  })
  const sorted = (filtered.length ? filtered : t.items.filter(i => playable(i.e))).slice().sort((a, b) => {
    const sa = Number(a.season) || 0
    const sb = Number(b.season) || 0
    if (sa !== sb) return sa - sb
    return (Number(a.episode) || 0) - (Number(b.episode) || 0)
  })
  const seenEp = new Set()
  const deduped = []
  for (const i of sorted) {
    const epKey = String(i.season) + ':' + String(i.episode)
    if (startItem && i.season === startItem.season && i.episode === startItem.episode && playable(startItem.e)) {
      if (!seenEp.has(epKey)) {
        seenEp.add(epKey)
        deduped.push(startItem)
      }
      continue
    }
    if (seenEp.has(epKey)) continue
    seenEp.add(epKey)
    deduped.push(i)
  }
  const ordered = deduped.map(i => videoEntry(i.e, t.title + ' · ' + epCode(i), epWords(i)))
  if (!ordered.length) return toast('No playable episodes yet.')
  if (doShuffle) {
    startVideoQueue(shuffled(ordered), 0, { shuffle: true, label: t.title, at: 0 })
    return
  }
  const idx = startItem ? ordered.findIndex(x => x.entry.key === startItem.e.key) : 0
  if (idx < 0) return toast('This episode is not available to play.')
  startVideoQueue(ordered, idx, { shuffle: false, label: t.title, at: startAt == null ? null : startAt, direct })
}

async function startCatalogSeriesQueue (item, doShuffle, btn) {
  primeAudioGesture()
  const run = async () => {
    const det = await api('/v1/catalog/title/' + encodeURIComponent(item.imdbId) + '?type=series')
    const rawEps = (det && det.episodes) || []
    if (!rawEps.length) {
      await playExternalTitle({ ...item, season: 1, episode: 1, id: item.id + ':s01e01' }, null)
      return
    }
    const wantSpecials = Number(item.season) === 0
    const filtered = rawEps.filter(ep => {
      const s = Number(ep.season)
      const e = Number(ep.episode)
      if (!Number.isFinite(s) || !Number.isFinite(e)) return false
      return wantSpecials || s > 0
    })
    const eps = (filtered.length ? filtered : rawEps).slice().sort((a, b) => {
      const sa = Number(a.season) || 0
      const sb = Number(b.season) || 0
      if (sa !== sb) return sa - sb
      return (Number(a.episode) || 0) - (Number(b.episode) || 0)
    })
    const items = eps.map(ep => {
      const code = 'S' + String(ep.season).padStart(2, '0') + 'E' + String(ep.episode).padStart(2, '0')
      return {
        kind: 'external',
        item: { id: ep.id, imdbId: item.imdbId, type: 'series', title: item.title + ' ' + code, year: item.year || null, season: ep.season, episode: ep.episode },
        title: item.title + ' · ' + code + (ep.title ? ' — ' + ep.title : ''),
        sub: code,
        id: ep.id
      }
    })
    let startIdx = 0
    if (!doShuffle && item.season != null && item.episode != null) {
      const found = items.findIndex(x => Number(x.item.season) === Number(item.season) && Number(x.item.episode) === Number(item.episode))
      if (found >= 0) startIdx = found
    }
    startVideoQueue(doShuffle ? shuffled(items) : items, startIdx, { shuffle: doShuffle, label: item.title, at: 0 })
  }
  if (btn) return act(btn, run)
  return run().catch(err => toast(err.message))
}

function enqueueVideo (item, playNext = false) {
  if (!item) return
  if (!player || videoQueueIdx < 0 || !videoQueue.length) {
    if (player && playerEntry) {
      videoQueue = [videoEntry(playerEntry, playerEntry.title, 'Now playing', player.savedOnly), item]
      videoQueueIdx = 0
      updateVideoQueueControls()
      prewarmNextVideo()
      toast('Queued: ' + (item.title || item.id))
      return
    }
    startVideoQueue([item], 0, { shuffle: false })
    return
  }
  if (playNext) videoQueue.splice(videoQueueIdx + 1, 0, item)
  else videoQueue.push(item)
  updateVideoQueueControls()
  prewarmNextVideo()
  toast((playNext ? 'Playing next: ' : 'Queued: ') + (item.title || item.id))
}

function playNextQueuedVideo (step = 1) {
  if (videoQueueIdx < 0 || (step !== 1 && step !== -1)) return
  return playVideoQueueAt(videoQueueIdx + step, 0, step)
}

function shuffleUpcomingVideos () {
  if (videoQueueIdx < 0 || videoQueueIdx + 2 >= videoQueue.length) return
  const head = videoQueue.slice(0, videoQueueIdx + 1)
  const tail = shuffled(videoQueue.slice(videoQueueIdx + 1))
  videoQueue = [...head, ...tail]
  videoQueueShuffle = true
  updateVideoQueueControls()
  prewarmNextVideo()
  toast('Shuffled upcoming queue')
}

function renderVideoQueueDialog () {
  const list = $('videoQueueList')
  if (!list) return
  const modeLabel = videoQueueShuffle ? 'Shuffle queue' : 'Up next'
  $('videoQueueTitle').textContent = videoQueueLabel ? (videoQueueLabel + ' — ' + modeLabel) : modeLabel
  say('videoQueueMsg', videoQueue.length ? plural(Math.max(0, videoQueue.length - Math.max(0, videoQueueIdx) - 1), 'video', 'videos') + ' remaining.' : 'Queue is empty.')
  const rows = videoQueue.map((item, i) => {
    const isNow = i === videoQueueIdx
    return h('div', { class: 'item' + (isNow ? ' active' : '') },
      h('div', { class: 'info' },
        h('div', { class: 'name' }, (isNow ? '▶ ' : '') + (item.title || item.id)),
        h('div', { class: 'meta' }, isNow ? 'Now playing' : (item.sub || (item.kind === 'external' ? 'External / PearTube' : 'Library')))),
      h('div', { class: 'acts' },
        !isNow ? h('button', { class: 'btn primary', onclick: async () => {
          // Finish popping the dialog before replacing the player's history entry.
          await closeOverlay('ui')
          if (videoQueue[i] === item) playVideoQueueAt(i, 0)
        } }, 'Play') : null,
        !isNow ? h('button', { class: 'btn quiet', onclick: () => {
          videoQueue.splice(i, 1)
          if (i < videoQueueIdx) videoQueueIdx -= 1
          updateVideoQueueControls()
        } }, 'Remove') : null))
  })
  list.replaceChildren(...rows)
}

if ($('pNextBtn')) $('pNextBtn').onclick = () => playNextQueuedVideo()
if ($('pQueueBtn')) $('pQueueBtn').onclick = ev => { renderVideoQueueDialog(); openOverlay($('videoQueueDlg'), ev.currentTarget) }
$('pChaptersBtn').onclick = () => {
  if (!player) return
  const open = $('pChapters').hidden
  $('pChapters').hidden = !open
  $('pChaptersBtn').setAttribute('aria-expanded', String(open))
  if (!open) $('pChapterSheet').hidden = true
  player.chapterUiKey = ''
  updateChapterUi(player, player.currentMediaTime())
}
if ($('vqShuffleBtn')) $('vqShuffleBtn').onclick = () => shuffleUpcomingVideos()
if ($('vqClearBtn')) $('vqClearBtn').onclick = () => {
  if (videoQueueIdx >= 0 && videoQueue[videoQueueIdx]) {
    videoQueue = [videoQueue[videoQueueIdx]]
    videoQueueIdx = 0
  } else {
    videoQueue = []
    videoQueueIdx = -1
  }
  updateVideoQueueControls()
}

async function loadExtBrowse (type, btn) {
  if ($('extBrowseMovies')) $('extBrowseMovies').setAttribute('aria-pressed', String(type === 'movie'))
  if ($('extBrowseSeries')) $('extBrowseSeries').setAttribute('aria-pressed', String(type === 'series'))
  say('extBrowseMsg', 'Loading catalog…')
  $('extBrowseList').replaceChildren()
  try {
    const r = await api('/v1/catalog/browse?type=' + encodeURIComponent(type) + '&list=top')
    const items = shuffleForSession((r && r.items) || [], 'ext_browse:' + type)
    if (!items.length) { say('extBrowseMsg', r && r.note ? r.note : 'No catalog titles returned.'); return }
    say('extBrowseMsg', '')
    $('extBrowseList').replaceChildren(...items.slice(0, 24).map(renderCatalogItemRow))
  } catch (err) {
    say('extBrowseMsg', err.message, true)
  }
  if (btn) btn.blur()
}

function parseUnifiedFindQuery (words) {
  const trimmed = String(words || '').trim()
  const imdbMatch = /^(?:imdb:)?(tt\\d{5,10})(?::s(\\d{1,2})e(\\d{1,3})|:(\\d{1,2}):(\\d{1,3}))?$/i.exec(trimmed)
  if (imdbMatch) {
    const imdbId = imdbMatch[1].toLowerCase()
    const season = imdbMatch[2] || imdbMatch[4]
    const episode = imdbMatch[3] || imdbMatch[5]
    if (season && episode) {
      return {
        id: 'imdb:' + imdbId + ':s' + String(Number(season)).padStart(2, '0') + 'e' + String(Number(episode)).padStart(2, '0'),
        imdbId,
        type: 'series',
        season: Number(season),
        episode: Number(episode),
        title: imdbId,
        query: trimmed
      }
    }
    return { id: 'imdb:' + imdbId, imdbId, title: imdbId, query: trimmed }
  }
  const ep = /\\bS(\\d{1,2})E(\\d{1,3})\\b/i.exec(trimmed)
  if (ep) {
    return { query: trimmed, title: trimmed, type: 'series', season: Number(ep[1]), episode: Number(ep[2]) }
  }
  return { query: trimmed, title: trimmed }
}

let unifiedSearchSeq = 0
async function searchUnifiedStreams (words) {
  const wrap = $('extUnifiedWrap')
  const list = $('extUnifiedResults')
  if (!wrap || !list) return
  const seq = ++unifiedSearchSeq
  const hasWord = fold(words).split(' ').some(w => w.length >= 2)
  const parsed = parseUnifiedFindQuery(words)
  if (!words || !extCfg || !extCfg.capabilities || !extCfg.capabilities.ready || (!hasWord && !parsed.imdbId)) {
    wrap.hidden = true
    list.replaceChildren()
    return
  }
  wrap.hidden = false
  say('extUnifiedMsg', 'Searching streams and magnets…')
  list.replaceChildren()
  try {
    await streamExternalSearch(parsed, r => {
      const rows = []
      for (const hit of collectPearTubeSourceRows(r)) {
        rows.push(pearTubeSourceRow(hit, 'extUnifiedMsg', null))
      }
      for (const c of r.candidates || []) {
        rows.push(externalCandidateRow(c, parsed, r.homeRelayConfigured, 'extUnifiedMsg', null))
      }
      const more = r.complete === false ? ' Still asking ' + (r.pending || []).join(', ') + '…' : ''
      if (!rows.length) {
        if (more) return say('extUnifiedMsg', 'Searching…' + more)
        wrap.hidden = true
        list.replaceChildren()
        return
      }
      say('extUnifiedMsg', plural(rows.length, 'stream', 'streams') + ' found.' + more)
      list.replaceChildren(...rows.slice(0, 24))
    }, () => seq === unifiedSearchSeq)
  } catch (err) {
    if (seq !== unifiedSearchSeq) return
    say('extUnifiedMsg', err.message, true)
  }
}

async function searchExternalCatalog (words) {
  const wrap = $('extCatalogWrap')
  const list = $('extCatalogResults')
  if (!wrap || !list) return
  await ensureExternalConfig()
  if (!words || !extCfg || !extCfg.capabilities || !extCfg.capabilities.ready) {
    wrap.hidden = true
    list.replaceChildren()
    const uWrap = $('extUnifiedWrap')
    if (uWrap) uWrap.hidden = true
    return
  }
  searchUnifiedStreams(words)
  wrap.hidden = false
  say('extCatalogMsg', 'Searching movies and shows…')
  list.replaceChildren()
  try {
    const parsed = parseUnifiedFindQuery(words)
    const [m, s, detail] = await Promise.all([
      api('/v1/catalog/browse?type=movie&q=' + encodeURIComponent(words)).catch(() => ({ items: [] })),
      api('/v1/catalog/browse?type=series&q=' + encodeURIComponent(words)).catch(() => ({ items: [] })),
      parsed.imdbId ? api('/v1/catalog/title/' + encodeURIComponent(parsed.imdbId) + '?optional=1').catch(() => null) : Promise.resolve(null)
    ])
    const items = catalogRanked(m.items || [], s.items || [], words, 12)
    if (detail && detail.imdbId && !items.some(i => i.imdbId === detail.imdbId)) {
      items.unshift(detail)
    }
    if (!items.length) { say('extCatalogMsg', 'No matching movies or shows.'); return }
    say('extCatalogMsg', '')
    list.replaceChildren(...items.map(renderCatalogItemRow))
  } catch (err) {
    say('extCatalogMsg', err.message, true)
  }
}

function torrentEngineLabel (t) {
  const mode = t && t.mode ? t.mode : ''
  if (mode === 'embedded' || (t && t.available && mode !== 'http-engine')) return 'Embedded BitTorrent engine ready'
  if (mode === 'http-engine') return 'HTTP BitTorrent engine ready'
  if (mode === 'disabled') return 'BitTorrent disabled'
  return 'BitTorrent unavailable'
}

function paintExternalSettings () {
  const host = $('extSettingsDyn')
  if (!host) return
  if (!extCfgLoaded) { host.replaceChildren(h('div', { class: 'hint' }, 'Loading providers…')); return }
  if (!extCfg) { host.replaceChildren(h('div', { class: 'hint' }, 'External providers unavailable.')); return }
  const parts = []
  const caps = extCfg.capabilities || {}
  const tCap = caps.torrent || {}
  const tCfg = extCfg.torrent || {}
  const priv = Boolean(S.status.privateRouting)

  const btStats = [
    torrentEngineLabel(tCap),
    tCap.activeTorrents ? plural(tCap.activeTorrents, 'active torrent', 'active torrents') : '0 active torrents',
    tCap.cacheMaxBytes ? (size(tCap.cacheBytes || 0) + ' / ' + size(tCap.cacheMaxBytes) + ' cache') : '',
    'P2P magnet index: ' + (caps.p2pMagnetIndex ? 'active' : (priv ? 'Off with private routing' : 'off'))
  ].filter(Boolean).join(' · ')

  parts.push(h('div', { class: 'panel', style: 'margin-bottom:8px' },
    h('div', { class: 'row', style: 'align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap' },
      h('div', { class: 'info', style: 'min-width:0;max-width:100%' },
        h('div', { class: 'name' }, 'BitTorrent & P2P Magnet Index'),
        h('div', { class: 'meta wrap' }, btStats)),
      h('button', { class: 'btn', type: 'button', onclick: ev => act(ev.currentTarget, async () => {
        const res = await api('/v1/external/test', { body: { kind: 'torrent' } })
        toast(res.detail || 'Embedded BitTorrent ready')
      }, 'extCfgMsg') }, 'Test BitTorrent'))))

  const btEnabled = h('input', { id: 'extTorrentEnabled', type: 'checkbox', role: 'switch', name: 'torrentEnabled', checked: tCfg.enabled !== false })
  const btCacheMb = h('input', { id: 'extTorrentCacheMb', type: 'number', min: '64', max: '32768', name: 'cacheMaxMb', placeholder: '2048', value: String(tCfg.cacheMaxMb || 2048) })
  const btSeeding = h('input', { id: 'extTorrentSeeding', type: 'checkbox', role: 'switch', name: 'seedingEnabled', checked: Boolean(tCfg.seedingEnabled) })
  const btUploadKbps = h('input', { id: 'extTorrentUploadKbps', type: 'number', min: '0', max: '1000000', name: 'maxUploadKbps', placeholder: '0', value: String(tCfg.maxUploadKbps || 0) })
  const btRatio = h('input', { id: 'extTorrentRatio', type: 'number', min: '0', max: '100', step: '0.1', name: 'seedRatioLimit', placeholder: '1.0', value: String(tCfg.seedRatioLimit ?? 1.0) })
  const btDht = h('input', { id: 'extTorrentDht', type: 'checkbox', role: 'switch', name: 'dhtEnabled', checked: !priv && tCfg.dhtEnabled !== false, disabled: priv })
  const shareMagnet = h('input', { id: 'extShareMagnetIndex', type: 'checkbox', role: 'switch', name: 'shareMagnetIndex', checked: !priv && extCfg.shareMagnetIndex !== false, disabled: priv })
  const allowClearnet = priv ? h('input', { id: 'extAllowClearnet', type: 'checkbox', role: 'switch', name: 'allowExternalOverClearnet', checked: Boolean(extCfg.allowExternalOverClearnet) }) : null

  const btSwitchRow = (labelText, inputEl) => h('div', { class: 'setting' },
    h('div', { class: 'what' }, h('span', null, labelText)),
    h('label', { class: 'switch' }, inputEl))
  const btNumRow = (idFor, labelText, inputEl) => h('div', { class: 'setting' },
    h('div', { class: 'what' }, h('label', { for: idFor }, labelText)),
    h('div', { class: 'control narrow' }, inputEl))
  const btForm = h('form', { id: 'extTorrentForm', class: 'panel', style: 'margin-bottom:8px' },
    btSwitchRow('Enable embedded BitTorrent engine', btEnabled),
    btNumRow('extTorrentCacheMb', 'BitTorrent cache limit (MB)', btCacheMb),
    btSwitchRow('Seed downloaded torrent pieces', btSeeding),
    btNumRow('extTorrentUploadKbps', 'Max upload speed (KB/s, 0 = unlimited)', btUploadKbps),
    btNumRow('extTorrentRatio', 'Seed ratio limit', btRatio),
    btSwitchRow('Enable BitTorrent DHT' + (priv ? ' (off with private routing)' : ''), btDht),
    btSwitchRow('Share P2P magnet index with PearTube peers' + (priv ? ' (off with private routing)' : ''), shareMagnet),
    allowClearnet ? btSwitchRow('Allow external providers while private routing is on', allowClearnet) : null,
    h('div', { class: 'row', style: 'margin-top:12px' }, h('button', { class: 'btn primary', type: 'submit' }, 'Save BitTorrent & P2P settings')))
  btForm.onsubmit = ev => {
    ev.preventDefault()
    act(btForm.querySelector('button[type=submit]'), async () => {
      const torrentPatch = {
        enabled: btEnabled.checked,
        cacheMaxMb: Number(btCacheMb.value) || 2048,
        seedingEnabled: btSeeding.checked,
        maxUploadKbps: Number(btUploadKbps.value) || 0,
        seedRatioLimit: Number(btRatio.value) || 0
      }
      if (!priv) torrentPatch.dhtEnabled = btDht.checked
      const patch = { torrent: torrentPatch }
      if (!priv) patch.shareMagnetIndex = shareMagnet.checked
      if (allowClearnet) patch.allowExternalOverClearnet = allowClearnet.checked
      extCfg = await api('/v1/external/config', { method: 'PUT', body: patch })
      paintExternalSettings()
      say('extCfgMsg', 'BitTorrent & P2P settings saved.')
    }, 'extCfgMsg')
  }
  parts.push(btForm)

  const debridRows = (extCfg.debrid || []).map(d => h('div', { class: 'item' },
    h('div', { class: 'info' },
      h('div', { class: 'name' }, d.name + ' (' + (DEBRID_LABELS[d.type] || d.type) + ')'),
      h('div', { class: 'meta' }, d.hasApiKey ? 'Key ' + d.apiKeyPreview : 'No API key')),
    h('div', { class: 'acts' },
      h('button', { class: 'btn', onclick: ev => act(ev.currentTarget, async () => {
        const res = await api('/v1/external/test', { body: { kind: 'debrid', id: d.id } })
        toast(res.detail || 'Connected')
      }, 'extCfgMsg') }, 'Test'),
      h('button', { class: 'btn quiet', onclick: ev => act(ev.currentTarget, async () => {
        extCfg = await api('/v1/external/config', { method: 'PUT', body: { debrid: extCfg.debrid.filter(x => x.id !== d.id) } })
        paintExternalSettings()
      }, 'extCfgMsg') }, 'Remove'))))
  parts.push(h('div', { class: 'field' }, h('label', null, 'Debrid providers'),
    debridRows.length ? h('div', { class: 'list' }, debridRows) : h('div', { class: 'hint' }, 'None configured yet.')))

  const ixRows = (extCfg.indexers || []).map(ix => h('div', { class: 'item' },
    h('div', { class: 'info' },
      h('div', { class: 'name' }, ix.name + ' (' + ix.type + ')'),
      h('div', { class: 'meta' }, ix.url)),
    h('div', { class: 'acts' },
      h('button', { class: 'btn', onclick: ev => act(ev.currentTarget, async () => {
        const res = await api('/v1/external/test', { body: { kind: 'indexer', id: ix.id } })
        toast(res.detail || 'Indexer reachable')
      }, 'extCfgMsg') }, 'Test'),
      h('button', { class: 'btn quiet', onclick: ev => act(ev.currentTarget, async () => {
        extCfg = await api('/v1/external/config', { method: 'PUT', body: { indexers: extCfg.indexers.filter(x => x.id !== ix.id) } })
        paintExternalSettings()
      }, 'extCfgMsg') }, 'Remove'))))
  parts.push(h('div', { class: 'field' }, h('label', null, 'Magnet & NZB indexers'),
    ixRows.length ? h('div', { class: 'list' }, ixRows) : h('div', { class: 'hint' }, 'None configured yet.')))

  const summary = [
    plural(caps.debridCount || 0, 'debrid', 'debrid'),
    plural(caps.indexerCount || 0, 'indexer', 'indexers'),
    caps.usenetReady ? 'Usenet ready' : '',
    caps.homeRelayConfigured ? 'Home relay linked' : ''
  ].filter(Boolean).join(' · ')
  parts.push(h('div', { class: 'meta wrap', style: 'margin-bottom:8px' }, summary || 'Not configured'))
  host.replaceChildren(...parts)
}

function externalSettingsCard () {
  const dyn = h('div', { id: 'extSettingsDyn' })
  const msg = h('div', { class: 'msg', id: 'extCfgMsg', role: 'status' })

  const dType = h('select', { id: 'extDebridType' },
    ...Object.entries(DEBRID_LABELS).map(([k, v]) => h('option', { value: k }, v)))
  const dKey = h('input', { id: 'extDebridKey', type: 'password', autocomplete: 'off', placeholder: 'e.g. rd_api_token_1234' })
  const addDebridForm = h('form', { class: 'panel', style: 'margin-top:8px' },
    h('div', { class: 'field' }, h('label', { for: 'extDebridType' }, 'Add debrid provider'), dType),
    h('div', { class: 'field' }, h('label', { for: 'extDebridKey' }, 'Debrid API key'),
      h('div', { class: 'row' }, dKey, h('button', { class: 'btn primary', type: 'submit' }, 'Add'))))
  addDebridForm.onsubmit = ev => {
    ev.preventDefault()
    const key = dKey.value.trim()
    if (!key) { say('extCfgMsg', 'Paste an API key first.', true); return }
    act(addDebridForm.querySelector('button[type=submit]'), async () => {
      const next = [...((extCfg && extCfg.debrid) || []), { type: dType.value, name: DEBRID_LABELS[dType.value] || dType.value, apiKey: key }]
      extCfg = await api('/v1/external/config', { method: 'PUT', body: { debrid: next } })
      dKey.value = ''
      paintExternalSettings()
      say('extCfgMsg', 'Debrid provider saved.')
    }, 'extCfgMsg')
  }

  const iType = h('select', { id: 'extIxType' },
    ...Object.entries(INDEXER_LABELS).map(([k, v]) => h('option', { value: k }, v)))
  const iUrl = h('input', { id: 'extIxUrl', type: 'url', spellcheck: 'false', placeholder: 'https://torrentio.strem.fun' })
  const iKey = h('input', { id: 'extIxKey', type: 'password', autocomplete: 'off', placeholder: 'Optional API key for Torznab/Newznab' })
  const addIxForm = h('form', { class: 'panel', style: 'margin-top:8px' },
    h('div', { class: 'field' }, h('label', { for: 'extIxType' }, 'Add indexer'), iType),
    h('div', { class: 'field' }, h('label', { for: 'extIxUrl' }, 'Indexer URL'), iUrl),
    h('div', { class: 'field' }, h('label', { for: 'extIxKey' }, 'Indexer API key'),
      h('div', { class: 'row' }, iKey, h('button', { class: 'btn primary', type: 'submit' }, 'Add'))))
  addIxForm.onsubmit = ev => {
    ev.preventDefault()
    const url = iUrl.value.trim()
    if (!url) { say('extCfgMsg', 'Enter an indexer URL first.', true); return }
    act(addIxForm.querySelector('button[type=submit]'), async () => {
      const next = [...((extCfg && extCfg.indexers) || []), { type: iType.value, name: iType.value, url, apiKey: iKey.value.trim() }]
      extCfg = await api('/v1/external/config', { method: 'PUT', body: { indexers: next } })
      iUrl.value = ''
      iKey.value = ''
      paintExternalSettings()
      say('extCfgMsg', 'Indexer saved.')
    }, 'extCfgMsg')
  }

  const hrUrl = h('input', { id: 'extHomeRelayUrl', type: 'url', spellcheck: 'false', placeholder: 'http://192.168.1.50:8174', value: (extCfg && extCfg.homeRelay && extCfg.homeRelay.url) || '' })
  const hrTok = h('input', { id: 'extHomeRelayToken', type: 'password', autocomplete: 'off', placeholder: 'Optional relay access token' })
  const hrForm = h('form', { class: 'panel', style: 'margin-top:8px' },
    h('div', { class: 'field' }, h('label', { for: 'extHomeRelayUrl' }, 'Home relay for Save to PearTube'), hrUrl,
      h('div', { class: 'hint' }, 'With a URL set, this device also connects directly to that relay when both are at home.')),
    h('div', { class: 'field' }, h('label', { for: 'extHomeRelayToken' }, 'Home relay token'),
      h('div', { class: 'row' }, hrTok, h('button', { class: 'btn', type: 'submit' }, 'Save relay'))))
  hrForm.onsubmit = ev => {
    ev.preventDefault()
    const url = hrUrl.value.trim()
    act(hrForm.querySelector('button[type=submit]'), async () => {
      // This page has no switch for where saves go: the same URL keeps what another page set.
      const cur = (extCfg && extCfg.homeRelay) || {}
      const enabled = url === cur.url ? Boolean(cur.enabled) : Boolean(url)
      extCfg = await api('/v1/external/config', { method: 'PUT', body: { homeRelay: { enabled, url, apiToken: hrTok.value.trim() } } })
      hrTok.value = ''
      paintExternalSettings()
      say('extCfgMsg', url ? 'Home relay saved.' : 'Home relay cleared.')
    }, 'extCfgMsg')
  }

  return h('div', { class: 'card', id: 'externalSettingsCard' },
    h('h3', null, 'Streaming providers & indexers'),
    h('div', { class: 'hint', style: 'margin:-2px 0 6px' }, 'Play titles not yet seeded on PearTube, then save if desired.'),
    dyn,
    addDebridForm,
    addIxForm,
    hrForm,
    msg)
}

if ($('extBrowseMovies')) $('extBrowseMovies').onclick = ev => loadExtBrowse('movie', ev.currentTarget)
if ($('extBrowseSeries')) $('extBrowseSeries').onclick = ev => loadExtBrowse('series', ev.currentTarget)
if ($('pSavePtBtn')) {
  $('pSavePtBtn').onclick = ev => {
    if (!playerEntry) return
    const dw = playerEntry._discoverWatch
    if (dw) {
      const btn = ev.currentTarget
      const useAudio = dw.source === 'soundcloud'
      const payload = {
        id: dw.acquireId || dw.id,
        title: dw.title || playerEntry.title || 'Video',
        source: { url: dw.webpageUrl || playerEntry.id, page: true, audio: useAudio }
      }
      if (useAudio) payload.music = { title: payload.title, artist: dw.creator?.name || 'SoundCloud' }
      act(btn, async () => {
        const job = await api('/v1/acquire', { body: payload })
        if (!useAudio && dw.source === 'youtube' && payload.id && dw.webpageUrl) rememberEntrySource(payload.id, dw.webpageUrl)
        if (job && job.jobId && !S.jobs.some(j => j.jobId === job.jobId)) S.jobs.unshift(job)
        dw.inLibrary = true
        btn.disabled = true
        btn.textContent = 'Saving to PearTube…'
        toast('Saving “' + payload.title + '” to PearTube')
        refresh()
      })
      return
    }
    if (!playerEntry.externalToken) return
    saveExternalStream({
      token: playerEntry.externalToken,
      id: playerEntry.id,
      title: String(playerEntry.title || '').split(' · ')[0],
      year: playerEntry.year || null,
      season: playerEntry.season ?? null,
      episode: playerEntry.episode ?? null
    }, ev.currentTarget)
  }
}

function renderSettings (force) {
  const body = $('settingsBody')
  if (!S.settings) {
    body.replaceChildren(h('div', { class: 'card' }, settingsLoaded && needsToken
      ? [h('h3', null, 'Sign in to see settings'), h('div', { class: 'hint' }, 'Use the access token above.')]
      : h('div', { class: 'hint' }, !settingsLoaded ? 'Loading…' : S.status.settingsOpen === false ? 'Over the internet, settings need the relay’s access token.' : 'Settings are not available on this relay.')))
    return
  }
  if (dirtyCards.size && !force) return
  dirtyCards.clear()
  settingsShown = JSON.stringify([S.settings, S.status.privateGuard ? S.status.privateGuard.port : 0])
  const blocks = []
  const pending = (S.settings.restartNeeded || []).filter(k => k !== 'channel')
  if (pending.length) {
    const names = pending.map(k => (GROUPS.flatMap(g => g.items).find(i => i.key === k) || { label: k }).label)
    const again = h('button', { class: 'btn primary' }, 'Restart now')
    again.onclick = () => act(again, restartRelay)
    blocks.push(h('div', { class: 'banner' }, h('div', { class: 'label' }, plural(pending.length, 'change is', 'changes are') + ' not applied yet.'),
      h('div', { class: 'row', style: 'margin-top:8px' }, names.map(n => h('span', { class: 'tag' }, n)), again)))
  }
  for (const g of GROUPS) blocks.push(settingsCard(g))
  blocks.push(metaSettingsCard())
  loadMetaSources()
  blocks.push(externalSettingsCard())
  loadExternalConfig()
  const rechunk = plugin('blob-rechunk')
  if (rechunk.running || rechunk.remaining > 0) {
    const done = (rechunk.migrated || 0) + (rechunk.deduped || 0)
    blocks.push(h('div', { class: 'card' }, h('h3', null, 'Storage'),
      h('div', { class: 'meta' }, rechunk.running ? 'Converting old-format videos: ' + done + ' of ' + rechunk.total : plural(rechunk.remaining, 'video uses', 'videos use') + ' the old storage format.'),
      rechunk.running ? h('div', { class: 'bar-track' }, h('div', { style: 'width:' + Math.round(done / Math.max(1, rechunk.total) * 100) + '%' })) : null,
      h('div', { class: 'row', style: 'margin-top:12px' },
        h('button', { class: 'btn primary', disabled: Boolean(rechunk.running), title: rechunk.running ? 'A conversion is already running.' : null, onclick: e => act(e.currentTarget, async () => { api('/v1/plugins/blob-rechunk/run', { body: { foreground: true } }).then(refresh, err => toast(err.message)); toast('Converting now'); setTimeout(refresh, 500) }) }, 'Convert now'))))
  }
  blocks.push(h('div', { class: 'card' }, h('h3', null, 'Access'),
    h('div', { class: 'row' }, h('span', { class: 'grow hint' }, token ? 'Signed in on this browser.' : 'No token needed on this relay.'),
      token ? h('button', { class: 'btn', onclick: () => { token = ''; localStorage.removeItem('peartube.token'); location.reload() } }, 'Sign out') : null),
    h('div', { class: 'row', style: 'margin-top:12px' }, h('span', { class: 'grow hint' }, 'Reopens peers, downloads and plugins in a few seconds.'),
      h('button', { class: 'btn', onclick: e => act(e.currentTarget, restartRelay) }, 'Restart relay'))))
  body.replaceChildren(...blocks)
}

$('authForm').onsubmit = async ev => {
  ev.preventDefault()
  const prev = token
  token = $('tokenInput').value.trim()
  try {
    S.settings = await api('/v1/settings')
    localStorage.setItem('peartube.token', token)
    needsToken = false
    // A vault read from before the sign-in changes nothing when it ends; refresh() asks at once with the new token.
    vaultRead = null
    vaultTold = ++vaultAsked
    $('authForm').hidden = true
    $('tokenInput').value = ''
    say('authMsg', '')
    loadExternalConfig()
    renderSettings(true)
    refresh()
  } catch (err) {
    void err
    token = prev
    say('authMsg', 'That token did not work.', true)
  }
}

showTab()
paintBoot()
// Settings need the token: ask for it first instead of probing with a request that fails.
refresh().then(() => {
  if (S.status.tokenRequired && !token) {
    needsToken = true
    settingsLoaded = true
    $('authForm').hidden = false
    render()
    if (tab === 'settings') renderSettings()
  } else if (S.status.settingsOpen === false) {
    settingsLoaded = true
    render()
    if (tab === 'settings') renderSettings()
  } else loadSettings()
})
loadCast()
loadChromecast()
const events = new EventSource('/v1/events')
// Left open, each visit's stream keeps a connection to the relay; after six reloads the browser has none left.
addEventListener('pagehide', () => events.close())
// The stream tells this page when anything changes, but not what changed while it was down or the page was asleep.
let eventsOpened = false
events.onopen = () => { if (eventsOpened) soon(); eventsOpened = true }
events.onmessage = ev => {
  let event = 'update'
  try { event = JSON.parse(ev.data).event } catch {}
  if (event === 'cast') loadCast()
  else if (event === 'chromecast') loadChromecast()
  else {
    vaultCheck()
    soon()
    askGlobal().catch(() => {})
  }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { vaultCheck(); soon() } })
// Idle, the page reads only /v1/status (peers and traffic for the header and Sharing) and the vault's state. /v1/events
// says when anything else changes; a full read once a minute finds what came through no event.
async function refreshTick () {
  const busy = S.jobs.some(j => j.status === 'running' || j.status === 'queued' || j.status === 'copying' || j.status === 'transferring' || j.status === 'announcing') || plugin('p2p-replicate').replicating || plugin('blob-rechunk').running
  const visible = document.visibilityState === 'visible'
  if (visible || refreshing || playerBlocking()) vaultCheck()
  if (busy) return soon()
  if (!visible || refreshing) return
  if (++idleTicks >= 15) return soon()
  if (!S.loaded || statusAsked || playerBlocking()) return
  const count = refreshCount
  statusAsked = true
  const [st, err] = await api('/v1/status', { silence: READ_SILENCE_MS }).then(st => [st], err => [null, err])
  statusAsked = false
  if (count !== refreshCount) return
  if (err) noteRelayFailure(err)
  // Answering again after a failure: only a full read clears it, and what changed meanwhile came through no event.
  else if (S.offline || S.relayError) return refresh()
  else recordNetSample(S.status = st)
  if (!pressing && !playerBlocking()) render()
}
setInterval(refreshTick, 4000)
setInterval(() => { if (tvsOpen()) loadCast() }, 2000)
setInterval(() => { if (!tvsOpen() && S.cast && S.cast.session) loadCast() }, 5000)
setInterval(() => { if (tvsOpen() || (S.chromecast && S.chromecast.status && S.chromecast.status.active)) loadChromecast() }, 5000)

// In-browser peartube-media WebAssembly player: demuxes MKV/AVI/MP4/TS over same-origin HTTP Range,
// hardware-accelerates H.264/HEVC via fMP4 MSE when supported, falls back to WASM SIMD software video,
// and decodes surround AC-3/DTS/TrueHD/Opus/MP3 + SRT/ASS/PGS subtitles straight in the browser.
// Track menus name languages and layouts ("English · 5.1 · TrueHD"); a number tells same-named tracks apart.
const CODEC_NAMES = { eac3: 'E-AC-3', ac3: 'AC-3', truehd: 'TrueHD', dts: 'DTS', aac: 'AAC', opus: 'Opus', flac: 'FLAC', mp3: 'MP3', vorbis: 'Vorbis', pcm_s16le: 'PCM', hdmv_pgs_subtitle: 'PGS', pgs: 'PGS', dvd_subtitle: 'DVD', dvdsub: 'DVD' }
function languageName (code) {
  if (!code || code === 'und') return ''
  try { return new Intl.DisplayNames([navigator.language || 'en'], { type: 'language' }).of(code) || code } catch { return code }
}
function trackLabels (tracks, kind) {
  const layout = n => n === 1 ? 'Mono' : n === 2 ? 'Stereo' : n === 6 ? '5.1' : n === 8 ? '7.1' : n ? n + ' channels' : ''
  const labels = tracks.map((t, i) => [languageName(t.language) || (kind === 'audio' ? 'Audio ' : 'Subtitles ') + (i + 1),
    kind === 'audio' ? layout(t.channels) : '', CODEC_NAMES[t.codec] && (kind === 'audio' || /pgs|dvd/i.test(t.codec)) ? CODEC_NAMES[t.codec] : ''].filter(Boolean).join(' · '))
  const total = {}
  for (const l of labels) total[l] = (total[l] || 0) + 1
  const seen = {}
  return labels.map(l => total[l] > 1 ? l + ' (' + (seen[l] = (seen[l] || 0) + 1) + ')' : l)
}
function fmtClock (s) {
  if (!Number.isFinite(s) || s < 0) s = 0
  const t = Math.floor(s)
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), r = String(t % 60).padStart(2, '0')
  return h > 0 ? h + ':' + String(m).padStart(2, '0') + ':' + r : m + ':' + r
}

function resolveStreamUrl (rawUrl) {
  try {
    const u = new URL(rawUrl, location.href)
    if (u.searchParams.has('key') && (u.searchParams.has('blob') || u.searchParams.has('pointer'))) {
      return location.origin + '/v1/blob' + u.search
    }
    return u.href
  } catch {
    return rawUrl
  }
}

// GPU BT.709 / BT.601 / BT.2020 YUV420P WebGL renderer: uploads planar Y/U/V straight to textures in ~0.15ms with zero CPU color conversion.
let yuvGl = null
function getYuvGl () {
  if (yuvGl !== null) return yuvGl
  const c = $('pGlCanvas')
  if (!c.__ptCtxBound) {
    c.__ptCtxBound = true
    c.addEventListener('webglcontextlost', ev => { ev.preventDefault(); yuvGl = null })
    c.addEventListener('webglcontextrestored', () => { yuvGl = null })
  }
  const gl = c.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false }) ||
    c.getContext('webgl', { alpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false })
  if (!gl) { yuvGl = false; return false }
  const isGl2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext
  const texInternalFmt = isGl2 ? gl.R8 : gl.LUMINANCE
  const texFmt = isGl2 ? gl.RED : gl.LUMINANCE
  const vs = gl.createShader(gl.VERTEX_SHADER)
  gl.shaderSource(vs, 'precision highp float;attribute vec2 a_pos;varying vec2 v_uv;uniform vec4 u_crop;void main(){vec2 uv=vec2(a_pos.x*0.5+0.5,0.5-a_pos.y*0.5);v_uv=mix(u_crop.xy,u_crop.zw,uv);gl_Position=vec4(a_pos,0.0,1.0);}')
  gl.compileShader(vs)
  const fs = gl.createShader(gl.FRAGMENT_SHADER)
  const fsPrec = gl.getShaderPrecisionFormat?.(gl.FRAGMENT_SHADER, gl.HIGH_FLOAT)?.precision ? 'precision highp float;' : 'precision mediump float;'
  gl.shaderSource(fs, fsPrec + 'varying vec2 v_uv;uniform int u_mode;uniform int u_matrix;uniform int u_full;uniform sampler2D u_y;uniform sampler2D u_u;uniform sampler2D u_v;void main(){if(u_mode==1){gl_FragColor=vec4(texture2D(u_y,v_uv).rgb,1.0);return;}float y=texture2D(u_y,v_uv).r;float u=texture2D(u_u,v_uv).r-(128.0/255.0);float v=texture2D(u_v,v_uv).r-(128.0/255.0);if(u_full==0){y=(y-(16.0/255.0))*(255.0/219.0);u*=255.0/224.0;v*=255.0/224.0;}vec3 rgb;if(u_matrix==1){rgb=vec3(y+1.402*v,y-0.34413629*u-0.71413629*v,y+1.772*u);}else if(u_matrix==2){rgb=vec3(y+1.4746*v,y-0.16455313*u-0.57135313*v,y+1.8814*u);}else{rgb=vec3(y+1.5748*v,y-0.18732427*u-0.46812427*v,y+1.8556*u);}gl_FragColor=vec4(clamp(rgb,0.0,1.0),1.0);}')
  gl.compileShader(fs)
  const prog = gl.createProgram()
  gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog); gl.useProgram(prog)
  const quad = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, quad)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
  const loc = gl.getAttribLocation(prog, 'a_pos')
  gl.enableVertexAttribArray(loc)
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0)
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
  const mkTex = unit => {
    gl.activeTexture(gl.TEXTURE0 + unit)
    const t = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, t)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    return t
  }
  const texY = mkTex(0), texU = mkTex(1), texV = mkTex(2)
  gl.uniform1i(gl.getUniformLocation(prog, 'u_y'), 0)
  gl.uniform1i(gl.getUniformLocation(prog, 'u_u'), 1)
  gl.uniform1i(gl.getUniformLocation(prog, 'u_v'), 2)
  const modeLoc = gl.getUniformLocation(prog, 'u_mode')
  const matrixLoc = gl.getUniformLocation(prog, 'u_matrix')
  const fullLoc = gl.getUniformLocation(prog, 'u_full')
  const cropLoc = gl.getUniformLocation(prog, 'u_crop')
  gl.uniform1i(modeLoc, 0)
  gl.uniform1i(matrixLoc, 0)
  gl.uniform1i(fullLoc, 0)
  gl.uniform4f(cropLoc, 0, 0, 1, 1)
  yuvGl = { gl, canvas: c, texY, texU, texV, texInternalFmt, texFmt, modeLoc, matrixLoc, fullLoc, cropLoc, mode: 0, matrix: 0, full: 0, cs: 'srgb', w: 0, h: 0 }
  return yuvGl
}

// Dolby Vision profile 5 colour pass. Profile 5 has no compatible base layer: the HEVC picture holds reshaped
// IPT-PQ-c2 codes. The worker hands the stream to MSE as plain HEVC tagged BT.601 full range and sends each frame's
// RPU parameters (layout: web/src/dovi_p5.rs). This pass inverts the carrier matrix to recover the codes, then follows
// libplacebo 7.360 (pl_shader_dovi_reshape, the DV decode in pl_shader_decode_color, and pl_shader_color_map_ex with
// bt2390 tone mapping in IPT) to SDR BT.709 sRGB through WebGL2, or on an HDR screen through WebGPU to extended linear
// BT.709 (1 = 203 nits, Chromium's SDR white for PQ video) with highlights mapped into DOVI_HDR_PEAK nits.
// doviP5Shade is the same math in JS for tests.
const DOVI_P5_HEADER = 28
// HDR target peak: the common HDR10 mastering peak. Displays with less headroom clip above their own peak.
const DOVI_HDR_PEAK = 1000
const DOVI_P5_COMP = 234
const DOVI_P5_LEN = DOVI_P5_HEADER + 3 * DOVI_P5_COMP
const DOVI_PQ_M1 = 2610 / 16384
const DOVI_PQ_M2 = 2523 / 4096 * 128
const DOVI_PQ_C1 = 3424 / 4096
const DOVI_PQ_C2 = 2413 / 4096 * 32
const DOVI_PQ_C3 = 2392 / 4096 * 32
// Row-major 3x3 matrices. DOVI_LMS2RGB is libplacebo's dovi_lms2rgb; the IPT matrices are pl_ipt_lms2ipt and
// pl_ipt_ipt2lms; RGB2020_LMS is pl_ipt_rgb2lms(BT.2020) and LMS_RGB709 is pl_ipt_lms2rgb(BT.709).
const DOVI_LMS2RGB = [3.06441879, -2.16597676, 0.10155818, -0.65612108, 1.78554118, -0.12943749, 0.01736321, -0.04725154, 1.03004253]
const DOVI_RGB2020_LMS = [0.412036387, 0.523911912, 0.0640549816, 0.166660219, 0.720395213, 0.112946123, 0.0241123586, 0.0754749628, 0.900407937]
const DOVI_LMS_RGB709 = [6.17353266, -5.32089882, 0.147354885, -1.32403191, 2.56026977, -0.236238618, -0.0115983879, -0.264921447, 1.27652634]
const DOVI_LMS2IPT = [0.4, 0.4, 0.2, 4.455, -4.851, 0.396, 0.8056, 0.3572, -1.1628]
const DOVI_IPT2LMS = [1, 0.0975689, 0.205226, 1, -0.113876, 0.133217, 1, 0.0326151, -0.676887]
// Carrier tag: BT.601 full range. Chromium's decoded RGB has chroma centred at 128/255, not 512/1023 (measured in
// Brave); inverting with 512/1023 shifts every pixel by about 1.5 10-bit chroma codes.
const DOVI_CARRIER_KR = 0.299
const DOVI_CARRIER_KB = 0.114
const DOVI_CARRIER_MID = 128 / 255

function doviPqEotf (x) {
  const p = Math.pow(Math.max(x, 0), 1 / DOVI_PQ_M2)
  return Math.pow(Math.max(p - DOVI_PQ_C1, 0) / (DOVI_PQ_C2 - DOVI_PQ_C3 * p), 1 / DOVI_PQ_M1)
}
function doviPqOetf (y) {
  const p = Math.pow(Math.max(y, 0), DOVI_PQ_M1)
  return Math.pow((DOVI_PQ_C1 + DOVI_PQ_C2 * p) / (1 + DOVI_PQ_C3 * p), DOVI_PQ_M2)
}
function doviMul (m, v) {
  return [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]]
}
function doviMatMul (a, b) {
  const o = new Array(9)
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) o[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c]
  return o
}

// Worker message layout (f64): [setCount, frameCount, setCount x DOVI_P5_LEN params, frameCount x (ptsSecs, setIndex)].
function doviP5Parse (buf) {
  if (!buf || buf.byteLength < 16 || buf.byteLength % 8) return null
  const f = new Float64Array(buf)
  const nSets = f[0]
  const nFrames = f[1]
  if (!(nSets > 0) || !(nFrames > 0) || f.length !== 2 + nSets * DOVI_P5_LEN + nFrames * 2) return null
  const sets = []
  for (let i = 0; i < nSets; i++) sets.push(Float32Array.from(f.subarray(2 + i * DOVI_P5_LEN, 2 + (i + 1) * DOVI_P5_LEN)))
  const frames = []
  const at = 2 + nSets * DOVI_P5_LEN
  for (let j = 0; j < nFrames; j++) {
    const set = sets[f[at + j * 2 + 1]]
    if (set) frames.push({ pts: f[at + j * 2], set })
  }
  return frames
}

// Shader inputs for one parameter set: reshape tables, colour matrices, and bt2390 constants (pl_tone_map_params_infer).
// hdr targets DOVI_HDR_PEAK nits with HDR black; otherwise SDR 203 nits at 1000:1 contrast.
function doviP5Uniforms (params, hdr) {
  const piv = new Float32Array(24).fill(1e9)
  const rng = new Float32Array(6)
  const coef = new Float32Array(96)
  const mmr = new Float32Array(576)
  for (let c = 0; c < 3; c++) {
    const b = DOVI_P5_HEADER + c * DOVI_P5_COMP
    const n = params[b]
    if (n >= 2) {
      for (let i = 1; i < n - 1; i++) piv[c * 8 + i - 1] = params[b + i + 1]
      rng[c * 2] = params[b + 1]
      rng[c * 2 + 1] = params[b + n]
      coef.set(params.subarray(b + 10, b + 42), c * 32)
      mmr.set(params.subarray(b + 42, b + 234), c * 192)
    } else {
      rng[c * 2 + 1] = 1
      coef[c * 32 + 1] = 1
    }
  }
  const pq = nits => doviPqOetf(nits / 10000)
  const inMin = pq(1e-6)
  let inMax = params[23] > 0 ? params[23] : params[22]
  if (!(inMax > 0)) inMax = 1
  let outMax = pq(hdr ? DOVI_HDR_PEAK : 203)
  const outMin = hdr ? inMin : pq(0.203)
  inMax = Math.max(inMax, Math.min(outMax, pq(100)))
  outMax = Math.min(outMax, inMax)
  const span = inMax - inMin
  const minL = (outMin - inMin) / span
  const maxL = (outMax - inMin) / span
  const bp = minL > 0 ? Math.min(1 / minL, 4) : 4
  const gain = maxL < 1 ? 1 / (1 + minL / maxL * Math.pow(1 - maxL, bp)) : 1
  return {
    piv,
    rng,
    coef,
    mmr,
    nl: Array.from(params.subarray(0, 9)),
    off: Array.from(params.subarray(9, 12)),
    lms2rgb: doviMatMul(DOVI_LMS2RGB, Array.from(params.subarray(12, 21))),
    scale: params[25] || 1,
    tone: [inMin, inMax, outMin, outMax],
    knee: [minL, maxL, 2 * maxL - 1, bp],
    gain,
    hdr: Boolean(hdr)
  }
}

function doviP5ToneMap (u, x) {
  const [inMin, inMax, outMin, outMax] = u.tone
  const [minL, maxL, ks, bp] = u.knee
  x = (Math.min(Math.max(x, inMin), inMax) - inMin) / (inMax - inMin)
  if (ks < 1 && x >= ks) {
    const t = (x - ks) / (1 - ks)
    const t2 = t * t
    const t3 = t2 * t
    x = (2 * t3 - 3 * t2 + 1) * ks + (t3 - 2 * t2 + t) * (1 - ks) + (-2 * t3 + 3 * t2) * maxL
  }
  if (x < 1) {
    x += minL * Math.pow(1 - x, bp)
    x = u.gain * (x - minL) + minL
  }
  return Math.min(Math.max(x * (inMax - inMin) + inMin, outMin), outMax)
}

function doviP5Reshape (u, c, sig) {
  const s = sig[c]
  let i = 0
  for (let k = 0; k < 8; k++) if (s >= u.piv[c * 8 + k]) i++
  const k = c * 32 + i * 4
  let v
  if (u.coef[k + 3] === 0) {
    v = (u.coef[k + 2] * s + u.coef[k + 1]) * s + u.coef[k]
  } else {
    const m = c * 192 + u.coef[k + 1] * 4
    const x = [sig[0] * sig[1], sig[0] * sig[2], sig[1] * sig[2], sig[0] * sig[1] * sig[2]]
    v = u.coef[k]
    for (let o = 0; o < u.coef[k + 3]; o++) {
      const at = m + o * 8
      const p = o + 1
      for (let j = 0; j < 3; j++) v += u.mmr[at + j] * Math.pow(sig[j], p)
      for (let j = 0; j < 4; j++) v += u.mmr[at + 4 + j] * Math.pow(x[j], p)
    }
  }
  return Math.min(Math.max(v, u.rng[c * 2]), u.rng[c * 2 + 1])
}

// One pixel: carrier RGB as the browser decodes it (0..1) to display sRGB (0..1), or with u.hdr to extended linear
// BT.709. Mirrors DOVI_P5_FS and DOVI_P5_WGSL line by line.
function doviP5Shade (u, rgb) {
  const y = DOVI_CARRIER_KR * rgb[0] + (1 - DOVI_CARRIER_KR - DOVI_CARRIER_KB) * rgb[1] + DOVI_CARRIER_KB * rgb[2]
  const code = [y, (rgb[2] - y) / (2 - 2 * DOVI_CARRIER_KB) + DOVI_CARRIER_MID, (rgb[0] - y) / (2 - 2 * DOVI_CARRIER_KR) + DOVI_CARRIER_MID]
  const sig = code.map(v => Math.min(Math.max(v * u.scale, 0), 1))
  const shaped = [doviP5Reshape(u, 0, sig), doviP5Reshape(u, 1, sig), doviP5Reshape(u, 2, sig)]
  const lms = doviMul(u.nl, shaped.map((v, i) => v - u.off[i])).map(doviPqEotf)
  const lin = doviMul(u.lms2rgb, lms).map(v => Math.max(v, 0) * 10000 / 203)
  const ipt = doviMul(DOVI_LMS2IPT, doviMul(DOVI_RGB2020_LMS, lin).map(v => doviPqOetf(v * 203 / 10000)))
  const i0 = ipt[0]
  const i1 = doviP5ToneMap(u, i0)
  const h0 = ((i0 - 6) * i0 + 9) * i0
  const h1 = ((i1 - 6) * i1 + 9) * i1
  const k = Math.min(i0 / i1, h1 / h0)
  const lms2 = doviMul(DOVI_IPT2LMS, [i1, ipt[1] * k, ipt[2] * k]).map(v => doviPqEotf(v) * 10000 / 203)
  const out = doviMul(DOVI_LMS_RGB709, lms2)
  if (u.hdr) return out
  return out.map(v => {
    v = Math.max((v - 0.001) / 0.999, 0)
    return Math.min(v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055, 1)
  })
}

const doviGlMat = m => 'mat3(' + [0, 3, 6, 1, 4, 7, 2, 5, 8].map(i => m[i].toFixed(10)).join(',') + ')'
const DOVI_P5_FS = [
  '#version 300 es',
  'precision highp float;in vec2 v_uv;out vec4 o;uniform sampler2D u_tex;uniform float u_scale;',
  'uniform vec4 u_piv[6];uniform vec2 u_rng[3];uniform vec4 u_coef[24];uniform vec4 u_mmr[144];',
  'uniform mat3 u_nl;uniform vec3 u_off;uniform mat3 u_lms2rgb;uniform vec4 u_tone;uniform vec4 u_knee;uniform float u_gain;',
  'const float M1=' + DOVI_PQ_M1.toFixed(10) + ',M2=' + DOVI_PQ_M2.toFixed(10) + ',C1=' + DOVI_PQ_C1.toFixed(10) + ',C2=' + DOVI_PQ_C2.toFixed(10) + ',C3=' + DOVI_PQ_C3.toFixed(10) + ';',
  'vec3 eotf(vec3 x){x=pow(max(x,0.0),vec3(1.0/M2));return pow(max(x-C1,0.0)/(C2-C3*x),vec3(1.0/M1));}',
  'vec3 oetf(vec3 y){y=pow(max(y,0.0),vec3(M1));return pow((C1+C2*y)/(1.0+C3*y),vec3(M2));}',
  'float reshape(int c,vec3 sig){float s=sig[c];',
  'int i=int(dot(vec4(greaterThanEqual(vec4(s),u_piv[2*c])),vec4(1.0))+dot(vec4(greaterThanEqual(vec4(s),u_piv[2*c+1])),vec4(1.0)));',
  'vec4 k=u_coef[c*8+i];float v;',
  'if(k.w==0.0){v=(k.z*s+k.y)*s+k.x;}else{int m=c*48+int(k.y);vec4 x=vec4(sig.x*sig.y,sig.x*sig.z,sig.y*sig.z,sig.x*sig.y*sig.z);',
  'v=k.x+dot(u_mmr[m].xyz,sig)+dot(u_mmr[m+1],x);',
  'if(k.w>=2.0){v+=dot(u_mmr[m+2].xyz,sig*sig)+dot(u_mmr[m+3],x*x);}',
  'if(k.w>=3.0){v+=dot(u_mmr[m+4].xyz,sig*sig*sig)+dot(u_mmr[m+5],x*x*x);}}',
  'return clamp(v,u_rng[c].x,u_rng[c].y);}',
  'float tone(float x){x=(clamp(x,u_tone.x,u_tone.y)-u_tone.x)/(u_tone.y-u_tone.x);float ks=u_knee.z;',
  'if(ks<1.0&&x>=ks){float t=(x-ks)/(1.0-ks);float t2=t*t;float t3=t2*t;x=(2.0*t3-3.0*t2+1.0)*ks+(t3-2.0*t2+t)*(1.0-ks)+(-2.0*t3+3.0*t2)*u_knee.y;}',
  'if(x<1.0){x+=u_knee.x*pow(1.0-x,u_knee.w);x=u_gain*(x-u_knee.x)+u_knee.x;}',
  'return clamp(x*(u_tone.y-u_tone.x)+u_tone.x,u_tone.z,u_tone.w);}',
  'void main(){vec3 c=texture(u_tex,v_uv).rgb;',
  'float y=dot(c,vec3(' + DOVI_CARRIER_KR + ',' + (1 - DOVI_CARRIER_KR - DOVI_CARRIER_KB).toFixed(10) + ',' + DOVI_CARRIER_KB + '));',
  'vec3 sig=clamp(vec3(y,(c.b-y)/' + (2 - 2 * DOVI_CARRIER_KB).toFixed(10) + '+' + DOVI_CARRIER_MID.toFixed(10) + ',(c.r-y)/' + (2 - 2 * DOVI_CARRIER_KR).toFixed(10) + '+' + DOVI_CARRIER_MID.toFixed(10) + ')*u_scale,0.0,1.0);',
  'vec3 lms=eotf(u_nl*(vec3(reshape(0,sig),reshape(1,sig),reshape(2,sig))-u_off));',
  'vec3 lin=max(u_lms2rgb*lms,0.0)*(10000.0/203.0);',
  'vec3 ipt=' + doviGlMat(DOVI_LMS2IPT) + '*oetf(' + doviGlMat(DOVI_RGB2020_LMS) + '*lin*(203.0/10000.0));',
  'float i0=ipt.x;float i1=tone(i0);vec2 h=vec2(i0,i1);h=((h-6.0)*h+9.0)*h;ipt.yz*=min(i0/i1,h.y/h.x);ipt.x=i1;',
  'vec3 rgb=' + doviGlMat(DOVI_LMS_RGB709) + '*(eotf(' + doviGlMat(DOVI_IPT2LMS) + '*ipt)*(10000.0/203.0));',
  'rgb=max((rgb-0.001)/0.999,0.0);',
  'o=vec4(min(mix(12.92*rgb,1.055*pow(rgb,vec3(1.0/2.4))-0.055,step(vec3(0.0031308),rgb)),1.0),1.0);}'
].join(String.fromCharCode(10))

// The HDR pass in WGSL: DOVI_P5_FS up to the tone map, then extended linear BT.709 out. Uniforms: doviP5Pack.
const doviWgslMat = m => 'mat3x3f(' + [0, 3, 6, 1, 4, 7, 2, 5, 8].map(i => m[i].toFixed(10)).join(',') + ')'
const DOVI_P5_WGSL = [
  'struct P{piv:array<vec4f,6>,rng:array<vec4f,3>,coef:array<vec4f,24>,mmr:array<vec4f,144>,nl:mat3x3f,lms2rgb:mat3x3f,off:vec4f,tone:vec4f,knee:vec4f,misc:vec4f};',
  '@group(0) @binding(0) var smp:sampler;@group(0) @binding(1) var tex:texture_external;@group(0) @binding(2) var<uniform> u:P;',
  'struct V{@builtin(position) pos:vec4f,@location(0) uv:vec2f};',
  '@vertex fn vs(@builtin(vertex_index) i:u32)->V{let p=vec2f(f32((i<<1u)&2u),f32(i&2u));var o:V;o.pos=vec4f(p*2.0-1.0,0.0,1.0);o.uv=vec2f(p.x,1.0-p.y);return o;}',
  'const M1=' + DOVI_PQ_M1.toFixed(10) + ';const M2=' + DOVI_PQ_M2.toFixed(10) + ';const C1=' + DOVI_PQ_C1.toFixed(10) + ';const C2=' + DOVI_PQ_C2.toFixed(10) + ';const C3=' + DOVI_PQ_C3.toFixed(10) + ';',
  'fn eotf(x:vec3f)->vec3f{let p=pow(max(x,vec3f(0.0)),vec3f(1.0/M2));return pow(max(p-C1,vec3f(0.0))/(C2-C3*p),vec3f(1.0/M1));}',
  'fn oetf(y:vec3f)->vec3f{let p=pow(max(y,vec3f(0.0)),vec3f(M1));return pow((C1+C2*p)/(1.0+C3*p),vec3f(M2));}',
  'fn reshape(c:i32,sig:vec3f)->f32{let s=sig[c];let one=vec4f(1.0);let z=vec4f(0.0);',
  'let i=i32(dot(select(z,one,vec4f(s)>=u.piv[2*c]),one)+dot(select(z,one,vec4f(s)>=u.piv[2*c+1]),one));',
  'let k=u.coef[c*8+i];var v:f32;',
  'if(k.w==0.0){v=(k.z*s+k.y)*s+k.x;}else{let m=c*48+i32(k.y);let x=vec4f(sig.x*sig.y,sig.x*sig.z,sig.y*sig.z,sig.x*sig.y*sig.z);',
  'v=k.x+dot(u.mmr[m].xyz,sig)+dot(u.mmr[m+1],x);',
  'if(k.w>=2.0){v+=dot(u.mmr[m+2].xyz,sig*sig)+dot(u.mmr[m+3],x*x);}',
  'if(k.w>=3.0){v+=dot(u.mmr[m+4].xyz,sig*sig*sig)+dot(u.mmr[m+5],x*x*x);}}',
  'return clamp(v,u.rng[c].x,u.rng[c].y);}',
  'fn tone(x0:f32)->f32{var x=(clamp(x0,u.tone.x,u.tone.y)-u.tone.x)/(u.tone.y-u.tone.x);let ks=u.knee.z;',
  'if(ks<1.0&&x>=ks){let t=(x-ks)/(1.0-ks);let t2=t*t;let t3=t2*t;x=(2.0*t3-3.0*t2+1.0)*ks+(t3-2.0*t2+t)*(1.0-ks)+(-2.0*t3+3.0*t2)*u.knee.y;}',
  'if(x<1.0){x+=u.knee.x*pow(1.0-x,u.knee.w);x=u.misc.y*(x-u.knee.x)+u.knee.x;}',
  'return clamp(x*(u.tone.y-u.tone.x)+u.tone.x,u.tone.z,u.tone.w);}',
  '@fragment fn fs(f:V)->@location(0) vec4f{let c=textureSampleBaseClampToEdge(tex,smp,f.uv).rgb;',
  'let y=dot(c,vec3f(' + DOVI_CARRIER_KR + ',' + (1 - DOVI_CARRIER_KR - DOVI_CARRIER_KB).toFixed(10) + ',' + DOVI_CARRIER_KB + '));',
  'let sig=clamp(vec3f(y,(c.b-y)/' + (2 - 2 * DOVI_CARRIER_KB).toFixed(10) + '+' + DOVI_CARRIER_MID.toFixed(10) + ',(c.r-y)/' + (2 - 2 * DOVI_CARRIER_KR).toFixed(10) + '+' + DOVI_CARRIER_MID.toFixed(10) + ')*u.misc.x,vec3f(0.0),vec3f(1.0));',
  'let lms=eotf(u.nl*(vec3f(reshape(0,sig),reshape(1,sig),reshape(2,sig))-u.off.xyz));',
  'let lin=max(u.lms2rgb*lms,vec3f(0.0))*(10000.0/203.0);',
  'let ipt=' + doviWgslMat(DOVI_LMS2IPT) + '*oetf(' + doviWgslMat(DOVI_RGB2020_LMS) + '*lin*(203.0/10000.0));',
  'let i0=ipt.x;let i1=tone(i0);var h=vec2f(i0,i1);h=((h-6.0)*h+9.0)*h;',
  'let rgb=' + doviWgslMat(DOVI_LMS_RGB709) + '*(eotf(' + doviWgslMat(DOVI_IPT2LMS) + '*vec3f(i1,ipt.yz*min(i0/i1,h.y/h.x)))*(10000.0/203.0));',
  'return vec4f(rgb,1.0);}'
].join(String.fromCharCode(10))
const DOVI_P5_WGSL_FLOATS = 748
// doviP5Uniforms in the DOVI_P5_WGSL struct layout: vec4 arrays, mat3x3f as three padded columns.
function doviP5Pack (u) {
  const f = new Float32Array(DOVI_P5_WGSL_FLOATS)
  f.set(u.piv, 0)
  for (let c = 0; c < 3; c++) f.set(u.rng.subarray(c * 2, c * 2 + 2), 24 + c * 4)
  f.set(u.coef, 36)
  f.set(u.mmr, 132)
  for (let j = 0; j < 3; j++) {
    for (let r = 0; r < 3; r++) {
      f[708 + j * 4 + r] = u.nl[r * 3 + j]
      f[720 + j * 4 + r] = u.lms2rgb[r * 3 + j]
    }
  }
  f.set(u.off, 732)
  f.set(u.tone, 736)
  f.set(u.knee, 740)
  f[744] = u.scale
  f[745] = u.gain
  return f
}

// Parameter sets by presentation time, from the worker's per-segment messages.
function createDoviP5Frames (video) {
  let frames = []
  return {
    ingest (buf) {
      const add = doviP5Parse(buf)
      if (!add || add.length === 0) return
      add.sort((a, b) => a.pts - b.pts)
      const lo = add[0].pts - 0.0005
      const hi = add[add.length - 1].pts + 0.0005
      const keepFrom = (video.currentTime || 0) - 30
      frames = frames.filter(f => f.pts >= keepFrom && (f.pts < lo || f.pts > hi)).concat(add)
      frames.sort((a, b) => a.pts - b.pts)
    },
    // The set of the last frame at or before t (1 ms slack for rounding of the 90 kHz clock).
    pick (t) {
      let lo = 0
      let hi = frames.length - 1
      if (hi < 0 || t < frames[0].pts - 0.001) return null
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1
        if (frames[mid].pts <= t + 0.001) lo = mid
        else hi = mid - 1
      }
      return frames[lo].set
    }
  }
}

// Draws each presented MSE frame keyed by requestVideoFrameCallback mediaTime: WebGPU with extended range on an HDR
// screen, WebGL2 SDR otherwise or when WebGPU fails. It switches when the window moves between SDR and HDR screens.
// onFail(err) runs once if the pass cannot draw any more (no WebGL2, or its context is lost).
function createDoviP5 (video, onFail) {
  if (typeof video.requestVideoFrameCallback !== 'function') throw new Error('no requestVideoFrameCallback')
  const frames = createDoviP5Frames(video)
  const hdrQuery = window.matchMedia('(dynamic-range: high)')
  let out = null
  let gen = 0
  let cb = 0
  let lastTime = -1
  let stopped = false
  const fail = err => { if (!stopped) onFail(err) }
  const draw = t => {
    const set = frames.pick(t)
    if (!set || !out || !out.draw(set)) return false
    lastTime = t
    return true
  }
  const use = r => {
    out?.stop()
    out = r
    if (lastTime >= 0) draw(lastTime)
  }
  const useGl = () => use(createDoviP5Gl(video, $('pDoviCanvas'), () => fail(new Error('WebGL context lost'))))
  const choose = () => {
    const g = ++gen
    if (!hdrQuery.matches || !navigator.gpu) {
      if (!out || out.hdr) useGl()
      return
    }
    // WebGPU trouble (setup or a lost device) costs HDR only: the pass carries on in SDR.
    const toSdr = err => {
      if (stopped || g !== gen) return
      gen++
      console.warn('[peartube] dolby vision HDR pass, using SDR', err)
      try { useGl() } catch (e) { fail(e) }
    }
    createDoviP5Gpu(video, $('pDoviHdrCanvas'), toSdr, () => !stopped && g === gen).then(r => {
      if (!r) return
      if (stopped || g !== gen) r.stop()
      else use(r)
    }, toSdr)
  }
  const onFrame = (now, meta) => {
    cb = video.requestVideoFrameCallback(onFrame)
    draw(meta.mediaTime)
  }
  // On an SDR screen a missing WebGL2 throws here, so the caller hears about it at once.
  choose()
  const onRange = () => { try { choose() } catch (e) { fail(e) } }
  hdrQuery.addEventListener('change', onRange)
  cb = video.requestVideoFrameCallback(onFrame)
  return {
    ingest (buf) { frames.ingest(buf) },
    stop () {
      stopped = true
      gen++
      hdrQuery.removeEventListener('change', onRange)
      if (cb) { try { video.cancelVideoFrameCallback(cb) } catch {} cb = 0 }
      out?.stop()
      out = null
    }
  }
}

// HDR renderer: imports the frame as an external texture each draw and writes extended linear BT.709.
// Every player shares the canvas, so the setup touches it only while current() says it still belongs to the pass
// that asked; a setup that a stop or a newer setup replaced resolves to null and leaves the canvas alone.
async function createDoviP5Gpu (video, canvas, onLost, current) {
  const adapter = await navigator.gpu.requestAdapter()
  if (!adapter) throw new Error('no WebGPU adapter')
  const device = await adapter.requestDevice()
  let stopped = false
  let ctx = null
  try {
    const module = device.createShaderModule({ code: DOVI_P5_WGSL })
    const errors = (await module.getCompilationInfo()).messages.filter(m => m.type === 'error')
    if (errors.length) throw new Error('dovi wgsl: ' + errors.map(m => m.lineNum + ': ' + m.message).join('; '))
    const pipeline = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: 'fs', targets: [{ format: 'rgba16float' }] },
      primitive: { topology: 'triangle-list' }
    })
    if (!current()) {
      stopped = true
      device.destroy()
      return null
    }
    ctx = canvas.getContext('webgpu')
    if (!ctx) throw new Error('no WebGPU canvas context')
    // Extended tone mapping keeps values above 1 (SDR white) up to the screen's HDR headroom.
    ctx.configure({ device, format: 'rgba16float', colorSpace: 'srgb-linear', toneMapping: { mode: 'extended' }, alphaMode: 'opaque' })
    if (ctx.getConfiguration?.().toneMapping?.mode !== 'extended') throw new Error('no extended-range canvas')
    const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
    const ubuf = device.createBuffer({ size: DOVI_P5_WGSL_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const packed = new WeakMap()
    let bound = null
    device.lost.then(info => { if (!stopped) onLost(new Error('WebGPU device lost: ' + info.message)) })
    return {
      hdr: true,
      draw (set) {
        const w = video.videoWidth
        const h = video.videoHeight
        if (!w || !h) return false
        if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h }
        let f = packed.get(set)
        if (!f) { f = doviP5Pack(doviP5Uniforms(set, true)); packed.set(set, f) }
        if (f !== bound) { device.queue.writeBuffer(ubuf, 0, f); bound = f }
        const bindGroup = device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: sampler },
            { binding: 1, resource: device.importExternalTexture({ source: video }) },
            { binding: 2, resource: { buffer: ubuf } }
          ]
        })
        const enc = device.createCommandEncoder()
        const pass = enc.beginRenderPass({ colorAttachments: [{ view: ctx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }] })
        pass.setPipeline(pipeline)
        pass.setBindGroup(0, bindGroup)
        pass.draw(3)
        pass.end()
        device.queue.submit([enc.finish()])
        canvas.style.display = 'block'
        return true
      },
      stop () {
        stopped = true
        canvas.style.display = 'none'
        ctx.unconfigure()
        device.destroy()
      }
    }
  } catch (err) {
    stopped = true
    ctx?.unconfigure()
    device.destroy()
    throw err
  }
}

// SDR renderer: DOVI_P5_FS on a WebGL2 canvas, the frame uploaded as RGBA16F.
function createDoviP5Gl (video, canvas, onLost) {
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false })
  if (!gl || gl.isContextLost()) throw new Error('no WebGL2 context')
  const compile = (type, src) => {
    const s = gl.createShader(type)
    gl.shaderSource(s, src)
    gl.compileShader(s)
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('dovi shader: ' + gl.getShaderInfoLog(s))
    return s
  }
  const prog = gl.createProgram()
  const shaders = [
    compile(gl.VERTEX_SHADER, '#version 300 es' + String.fromCharCode(10) + 'in vec2 a_pos;out vec2 v_uv;void main(){v_uv=vec2(a_pos.x*0.5+0.5,0.5-a_pos.y*0.5);gl_Position=vec4(a_pos,0.0,1.0);}'),
    compile(gl.FRAGMENT_SHADER, DOVI_P5_FS)
  ]
  for (const s of shaders) gl.attachShader(prog, s)
  gl.linkProgram(prog)
  // The linked program keeps the code; the shader objects are not needed after the link.
  for (const s of shaders) { gl.detachShader(prog, s); gl.deleteShader(s) }
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error('dovi link: ' + gl.getProgramInfoLog(prog))
  gl.useProgram(prog)
  const quad = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, quad)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
  const aPos = gl.getAttribLocation(prog, 'a_pos')
  gl.enableVertexAttribArray(aPos)
  gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0)
  const tex = gl.createTexture()
  gl.activeTexture(gl.TEXTURE0)
  gl.bindTexture(gl.TEXTURE_2D, tex)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  const loc = {}
  for (const n of ['u_tex', 'u_scale', 'u_piv', 'u_rng', 'u_coef', 'u_mmr', 'u_nl', 'u_off', 'u_lms2rgb', 'u_tone', 'u_knee', 'u_gain']) loc[n] = gl.getUniformLocation(prog, n)
  gl.uniform1i(loc.u_tex, 0)
  const uniformsOf = new WeakMap()
  let bound = null
  const bind = set => {
    let u = uniformsOf.get(set)
    if (!u) { u = doviP5Uniforms(set); uniformsOf.set(set, u) }
    if (u === bound) return
    bound = u
    gl.uniform1f(loc.u_scale, u.scale)
    gl.uniform4fv(loc.u_piv, u.piv)
    gl.uniform2fv(loc.u_rng, u.rng)
    gl.uniform4fv(loc.u_coef, u.coef)
    gl.uniform4fv(loc.u_mmr, u.mmr)
    gl.uniformMatrix3fv(loc.u_nl, true, u.nl)
    gl.uniform3fv(loc.u_off, u.off)
    gl.uniformMatrix3fv(loc.u_lms2rgb, true, u.lms2rgb)
    gl.uniform4fv(loc.u_tone, u.tone)
    gl.uniform4fv(loc.u_knee, u.knee)
    gl.uniform1f(loc.u_gain, u.gain)
  }
  const lost = () => onLost()
  canvas.addEventListener('webglcontextlost', lost, { once: true })
  return {
    draw (set) {
      const w = video.videoWidth
      const h = video.videoHeight
      if (!w || !h) return false
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h }
      gl.viewport(0, 0, w, h)
      bind(set)
      // A float texture keeps the 10-bit carrier codes; an 8-bit upload bands the IPT signal.
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, video)
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
      canvas.style.display = 'block'
      return true
    },
    stop () {
      canvas.removeEventListener('webglcontextlost', lost)
      bound = null
      canvas.style.display = 'none'
      gl.deleteTexture(tex)
      gl.deleteBuffer(quad)
      gl.deleteProgram(prog)
    }
  }
}
function stopDoviP5 (p) {
  if (!p?.doviP5) return
  p.doviP5.stop()
  p.doviP5 = null
}
// Without the pass the carrier plays with wrong colours: say so once instead of retrying every segment.
function failDoviP5 (p, err) {
  stopDoviP5(p)
  if (p.doviP5Failed) return
  p.doviP5Failed = true
  console.warn('[peartube] dolby vision pass', err)
  p.updateBadge?.()
  tellDoviP5Failure(p)
}
// Start-up statuses replace the toast, so it waits until playback runs; the next parameters message retries.
function tellDoviP5Failure (p) {
  if (!p.doviP5Failed || p.doviP5Told || !p.primed) return
  p.doviP5Told = true
  showStatus('Dolby Vision colours are not available in this browser', true)
}

function audioOutTime (ctx) {
  if (!ctx) return 0
  const ts = ctx.getOutputTimestamp ? ctx.getOutputTimestamp() : null
  return (ts && ts.contextTime > 0) ? ts.contextTime : ctx.currentTime
}
// One shared WASM Worker, compiled when a Play button is about to be used, so playback opens without a compile wait.
const ASSET_VER = ${JSON.stringify(ASSET_VER)}
let sharedWorker = null
let workerWarm = false
let workerIdleTimer = 0
let lastWorkerWasmBytes = 0
const WORKER_BLOAT_BYTES = 96 * 1024 * 1024
let lastSeekPrewarmAt = 0
let streamBlockBytes = 0
let maxCacheBlocks = 48
let pStatusTimer = 0
function showStatus (text, isErr = false, persistent = false) {
  const el = $('pStatus')
  clearTimeout(pStatusTimer)
  pStatusTimer = 0
  el.classList.toggle('err', Boolean(isErr))
  el.textContent = text
  el.style.display = 'inline-flex'
  const isPersistent = persistent || Boolean(isErr) || text === 'Buffering…' || text === 'Opening stream…' || text === 'Loading player…' || text === 'Starting playback…'
  el.dataset.persistent = isPersistent ? '1' : '0'
  el.dataset.shownAt = String(Date.now())
  if (!isPersistent) {
    const shownText = text
    pStatusTimer = setTimeout(() => {
      pStatusTimer = 0
      const p = player
      if (p && p.primed && !p.buffering && !p.rebuffering && !p.ended && !p.paused && el.textContent === shownText) {
        hideStatus()
      }
    }, 4500)
  }
}
// Stage texts that only describe a wait; the first frame or the 'playing' event after it clears them.
function isResumeClearedStatus (text) {
  return text === 'Buffering…' || text === 'Loading full codec pack…'
}
function hideStatus () {
  clearTimeout(pStatusTimer)
  pStatusTimer = 0
  const el = $('pStatus')
  el.classList.remove('err')
  el.style.display = 'none'
  el.dataset.persistent = '0'
  $('pBackdrop')?.classList.remove('vis')
}

const SKIP_INTRO_RE = /\\b(intro|opening|theme|title\\s+sequence|op)\\b/i
const SKIP_RECAP_RE = /\\b(recap|previously\\s+on)\\b/i
const SKIP_CREDITS_RE = /\\b(credits|outro|ending|end\\s+credits|preview|next\\s+time)\\b/i

function skipChapterBounds (ch, durSec) {
  if (!ch || typeof ch !== 'object') return null
  const title = String(ch.title || ch.name || '').trim()
  const start = Number(ch.start ?? ch.startSec ?? ch.start_sec)
  let end = Number(ch.end ?? ch.endSec ?? ch.end_sec)
  if (!Number.isFinite(start) || start < 0) return null
  if (!Number.isFinite(end) || end <= start) end = durSec > start ? durSec : NaN
  if (!Number.isFinite(end) || end <= start) return null
  return { title, start, end }
}

function detectSkipIntro (posSec, durSec, chapters, isEpisode) {
  if (!Number.isFinite(posSec) || !Number.isFinite(durSec) || durSec <= 0) return null
  const list = Array.isArray(chapters) ? chapters : []
  const maxStart = Math.min(durSec * 0.35, 600)
  let hasIntroChapter = false
  for (const ch of list) {
    const b = skipChapterBounds(ch, durSec)
    if (!b || !b.title) continue
    const len = b.end - b.start
    if (b.start > maxStart || len < 8 || len > 240) continue
    const isRecap = SKIP_RECAP_RE.test(b.title)
    const isIntro = !isRecap && SKIP_INTRO_RE.test(b.title)
    if (!isRecap && !isIntro) continue
    hasIntroChapter = true
    if (posSec >= b.start && posSec < b.end - 1.5) {
      const kind = isRecap ? 'recap' : 'intro'
      return {
        kind,
        label: isRecap ? 'Skip Recap' : 'Skip Intro',
        targetSec: b.end,
        key: kind + ':' + Math.round(b.start) + '-' + Math.round(b.end)
      }
    }
  }
  if (!hasIntroChapter && isEpisode && durSec >= 720 && posSec >= 0 && posSec < 95) {
    return {
      kind: 'intro',
      label: 'Skip Intro',
      targetSec: Math.min(posSec + 85, durSec - 30),
      key: 'intro:fallback'
    }
  }
  return null
}

function detectSkipCredits (posSec, durSec, chapters, isEpisode, hasNext, nextTitle) {
  if (!hasNext) return null
  if (!Number.isFinite(posSec) || !Number.isFinite(durSec) || durSec <= 0) return null
  const list = Array.isArray(chapters) ? chapters : []
  const minStart = durSec * 0.65
  let hasCreditsChapter = false
  for (const ch of list) {
    const b = skipChapterBounds(ch, durSec)
    if (!b || !b.title) continue
    if (b.start < minStart || b.start >= durSec) continue
    if (!SKIP_CREDITS_RE.test(b.title)) continue
    hasCreditsChapter = true
    if (posSec >= b.start) {
      return {
        kind: 'credits',
        label: 'Skip Credits · Next Episode',
        nextTitle: nextTitle || '',
        key: 'credits:' + Math.round(b.start)
      }
    }
  }
  if (!hasCreditsChapter && isEpisode) {
    const remaining = durSec - posSec
    const longHit = durSec >= 900 && remaining <= 60 && posSec >= 60
    const shortHit = durSec >= 240 && remaining <= 30 && posSec >= 30
    if (longHit || shortHit) {
      return {
        kind: 'credits',
        label: 'Next Episode',
        nextTitle: nextTitle || '',
        key: 'credits:fallback'
      }
    }
  }
  return null
}

function hideSkipPrompt () {
  const box = $('pSkipPrompt')
  if (box) box.hidden = true
  if (player) {
    player.activeSkipPrompt = null
    player.lastSkipKey = ''
    player.lastSkipText = ''
  }
}

function updateSkipPrompt (p, now) {
  const box = p?.dom?.skipPrompt || $('pSkipPrompt')
  const btn = p?.dom?.skipActBtn || $('pSkipActBtn')
  if (!box || !btn || !p) return
  if (!p.primed || p.ended || !(p.duration > 0)) {
    if (p.lastSkipKey || !box.hidden) hideSkipPrompt()
    return
  }
  const chapters = (p.manifest && Array.isArray(p.manifest.chapters) && p.manifest.chapters) ||
    (p.entry && Array.isArray(p.entry.chapters) && p.entry.chapters) || []
  let prompt = detectSkipIntro(now, p.duration, chapters, p.isEpisode)
  if (!prompt && videoQueueIdx >= 0 && videoQueueIdx + 1 < videoQueue.length) {
    prompt = detectSkipCredits(now, p.duration, chapters, p.isEpisode, true, '')
    if (prompt) {
      const next = nextQueuedVideo()
      if (next) prompt.nextTitle = next.title || 'Next episode'
      else prompt = null
    }
  }
  if (prompt && p.dismissedSkipKeys && p.dismissedSkipKeys.has(prompt.key)) prompt = null
  p.activeSkipPrompt = prompt
  const nextKey = prompt ? prompt.key : ''
  const nextText = prompt ? prompt.label : ''
  if (nextKey === p.lastSkipKey && nextText === p.lastSkipText) return
  p.lastSkipKey = nextKey
  p.lastSkipText = nextText
  if (prompt) {
    btn.textContent = nextText
    btn.title = prompt.nextTitle ? 'Up next: ' + prompt.nextTitle : nextText
    box.hidden = false
    if (!overlay && !$('playerModal').classList.contains('mini')) {
      btn.focus({ preventScroll: true })
    }
  } else {
    box.hidden = true
  }
}
// chapter-nav:begin
// Chapter logic for the seek bar, Now card, filmstrip, and See all sheet. All times are seconds.
// Chapter bounds, the same rule on every surface: drop bad and duplicate starts and starts at or past the end;
// keep an explicit end clamped to the next start and the duration; else end at the next start, else the duration;
// a last chapter with neither stays open (end Infinity) until the duration is known; zero-length spans go.
function chapterList (chapters, durSec) {
  const raw = []
  for (const ch of Array.isArray(chapters) ? chapters : []) {
    if (!ch || typeof ch !== 'object') continue
    const start = Number(ch.start ?? ch.startSec ?? ch.start_sec)
    if (!Number.isFinite(start) || start < 0 || (durSec > 0 && start >= durSec)) continue
    raw.push({ title: String(ch.title || ch.name || '').trim(), start, end: Number(ch.end ?? ch.endSec ?? ch.end_sec) })
  }
  raw.sort((a, b) => a.start - b.start)
  const kept = raw.filter((ch, i) => i === 0 || ch.start > raw[i - 1].start)
  const out = []
  for (let i = 0; i < kept.length; i++) {
    const ch = kept[i]
    const limit = Math.min(i + 1 < kept.length ? kept[i + 1].start : Infinity, durSec > 0 ? durSec : Infinity)
    const end = Number.isFinite(ch.end) && ch.end > ch.start ? Math.min(ch.end, limit) : limit
    if (!(end > ch.start)) continue
    out.push({ index: out.length, title: ch.title || 'Chapter ' + (out.length + 1), start: ch.start, end })
  }
  return out
}
// Seek bar gaps as fractions of the whole: one at each chapter start above 0 (a late first start too), and one
// at each end that leaves uncovered time before the next start. One chapter needs no gaps. Phone, TV, iOS and
// desktop cut the bar at the same bounds.
function chapterGaps (list, durSec) {
  if (!(durSec > 0) || list.length < 2) return []
  const at = []
  list.forEach((ch, i) => {
    if (ch.start > 0) at.push(ch.start / durSec)
    const next = list[i + 1]
    if (ch.end < durSec && (!next || ch.end < next.start)) at.push(ch.end / durSec)
  })
  return at
}
// The chapter that holds the position, or -1 before the first chapter, in uncovered time, and after the last.
// The last chapter keeps its final instant, so a finished title still shows it.
function currentChapterIndex (list, posSec) {
  for (const ch of list) {
    if (posSec >= ch.start && (posSec < ch.end || (ch.index === list.length - 1 && posSec === ch.end))) return ch.index
  }
  return -1
}
// The chapter the Now card names: the current one, else the next to start, else the last.
function shownChapterIndex (list, posSec) {
  const idx = currentChapterIndex(list, posSec)
  if (idx >= 0 || !list.length) return idx
  const next = list.find(ch => ch.start > posSec)
  return next ? next.index : list.length - 1
}
// Watched means the furthest position ever reached (not the resume point) is at or past the chapter end.
// The end is always after the start, so a chapter never entered is never watched.
function chapterWatched (ch, furthestSec) {
  return Number.isFinite(furthestSec) && furthestSec >= ch.end
}
// Old records have no far; their resume point is a known lower bound.
function storedFurthest (w) {
  return w ? Math.max(Number(w.far) || 0, Number(w.at) || 0) : 0
}
// The skip prompts' classifiers name the tag.
function chapterTag (title) {
  const t = String(title || '')
  if (SKIP_INTRO_RE.test(t)) return 'Intro'
  if (SKIP_RECAP_RE.test(t)) return 'Recap'
  if (SKIP_CREDITS_RE.test(t)) return 'Credits'
  return ''
}
// chapter-nav:end

// chapter-frames:begin
// Where a library entry came from: the Discover YouTube page it was added from, kept in this browser only. Only a
// Discover clip id counts: the relay makes it from the page URL (clip:<16 hex>), so it names that source alone. A
// shared catalog id (imdb:, a show) can hold files from other sources, so those entries keep the fallback tiles.
const ENTRY_SOURCE_KEY = 'peartube-entry-source'
const ENTRY_SOURCE_MAX = 500
function entrySources () {
  try {
    const v = JSON.parse(localStorage.getItem(ENTRY_SOURCE_KEY) || '{}')
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
  } catch { return {} }
}
function isYoutubePageUrl (url) {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && ['www.youtube.com', 'youtube.com', 'm.youtube.com', 'youtu.be'].includes(u.hostname)
  } catch { return false }
}
const SOURCE_ID_RE = /^clip:[0-9a-f]{16}$/
function rememberEntrySource (acquireId, url) {
  if (typeof acquireId !== 'string' || !SOURCE_ID_RE.test(acquireId.toLowerCase()) || !isYoutubePageUrl(url)) return
  const all = entrySources()
  const id = acquireId.toLowerCase()
  delete all[id]
  all[id] = url
  const keys = Object.keys(all)
  for (let i = 0; i < keys.length - ENTRY_SOURCE_MAX; i++) delete all[keys[i]]
  try { localStorage.setItem(ENTRY_SOURCE_KEY, JSON.stringify(all)) } catch {}
}
function entrySourceUrl (entry) {
  const id = entry && typeof entry.id === 'string' && SOURCE_ID_RE.test(entry.id.toLowerCase()) ? entry.id.toLowerCase() : ''
  const url = id ? entrySources()[id] : ''
  return isYoutubePageUrl(url) ? url : ''
}
// A frame a little into the chapter skips the fade at its first second.
function chapterFrameTime (ch) { return ch.start + Math.min(5, (ch.end - ch.start) / 4) }
// One cell of a storyboard sprite sheet: sheet path, grid cell, and the pixel crop inside the sheet.
function storyboardFrame (sb, tSec) {
  if (!sb || !(sb.intervalMs > 0) || !(sb.count > 0) || !(sb.cols > 0) || !(sb.rows > 0) || !Array.isArray(sb.sheets)) return null
  const per = sb.cols * sb.rows
  const idx = Math.min(sb.count - 1, Math.max(0, Math.floor((tSec * 1000) / sb.intervalMs)))
  const sheet = Math.floor(idx / per)
  if (!sb.sheets[sheet]) return null
  const cell = idx % per
  const col = cell % sb.cols
  const row = Math.floor(cell / sb.cols)
  return { url: sb.sheets[sheet], col, row, cols: sb.cols, x: col * sb.width, y: row * sb.height, w: sb.width, h: sb.height }
}
// After playback starts: one storyboardOnly watch call for an entry with a known source. The relay answers null
// while a privacy mode blocks clearnet metadata; every sheet must be a relay path.
async function loadEntryStoryboard (p, onReady) {
  const url = entrySourceUrl(p.entry)
  if (!url || p.storyboardAsked) return
  p.storyboardAsked = true
  let res = null
  try { res = await api('/v1/discover/watch', { body: { url, storyboardOnly: true } }) } catch { return }
  const sb = res && res.storyboard
  if (!sb || !Array.isArray(sb.sheets) || sb.sheets.length === 0 || !sb.sheets.every(isRelayThumbPath)) return
  p.storyboard = sb
  onReady()
}
// Sheets are owner-only on the relay, so a plain img src fails behind a token: each sheet is fetched once with the
// token and shown from a blob URL. Null until it loads (or when it fails); onReady runs once it is there.
function chapterSheetUrl (p, path, onReady) {
  if (!p.sheetUrls) p.sheetUrls = new Map()
  if (p.sheetUrls.has(path)) return p.sheetUrls.get(path)
  p.sheetUrls.set(path, null)
  fetch(path, { headers: authHeaders() })
    .then(res => res.status === 200 ? res.blob() : null)
    .then(blob => {
      if (!blob) return
      const u = URL.createObjectURL(blob)
      if (p.sheetsClosed) { URL.revokeObjectURL(u); return }
      p.sheetUrls.set(path, u)
      onReady()
    })
    .catch(() => {})
  return null
}
function releaseChapterSheets (p) {
  p.sheetsClosed = true
  for (const u of p.sheetUrls ? p.sheetUrls.values() : []) if (u) URL.revokeObjectURL(u)
}
// The frame source for a chapter tile: storyboard sprites (Discover YouTube). A relay chapter sheet or a one-frame
// decode answers here later. Null means the tile keeps its fallback (the chapter number on a tint).
const chapterFrameSource = {
  frameFor (p, ch) { return storyboardFrame(p && p.storyboard, chapterFrameTime(ch)) }
}
// Puts the frame into one tile once its sheet is there. The sheet is scaled so one cell fills the tile.
function fillChapterFrame (p, el, ch, onReady) {
  if (el.querySelector('img')) return
  const f = chapterFrameSource.frameFor(p, ch)
  if (!f) return
  el.style.aspectRatio = f.w + ' / ' + f.h
  const src = chapterSheetUrl(p, f.url, onReady)
  if (!src) return
  const img = document.createElement('img')
  img.alt = ''
  img.decoding = 'async'
  img.src = src
  img.style.cssText = 'position:absolute;max-width:none;height:auto;width:' + (f.cols * 100) + '%;left:' + (-f.col * 100) + '%;top:' + (-f.row * 100) + '%'
  img.onerror = () => img.remove()
  el.insertBefore(img, el.querySelector('.p-ch-at'))
}
// When the storyboard or a sheet arrives: only the images of the tiles on screen change, so the focused chapter
// button and the scroll of the strip stay where the user left them.
function paintChapterFrames (p, root, list) {
  for (const el of root.querySelectorAll('.p-ch-frame[data-ch]')) {
    const ch = list[Number(el.dataset.ch)]
    if (ch) fillChapterFrame(p, el, ch, () => paintChapterFrames(p, root, list))
  }
}
// chapter-frames:end
function refreshChapterFrames (p) {
  if (player === p) paintChapterFrames(p, $('playerModal'), playerChapters(p))
}
function chapterFrameEl (p, ch, done) {
  const el = h('div', { class: 'p-ch-frame', 'data-ch': String(ch.index) }, h('span', { class: 'p-ch-num' }, String(ch.index + 1)))
  el.append(h('span', { class: 'p-ch-at' }, fmtClock(ch.start)))
  if (done) el.append(h('span', { class: 'p-ch-check', 'aria-label': 'Watched' }, '✓'))
  fillChapterFrame(p, el, ch, () => refreshChapterFrames(p))
  return el
}
function playerChapters (p) {
  const src = (p.manifest && Array.isArray(p.manifest.chapters) && p.manifest.chapters.length && p.manifest.chapters) ||
    (p.entry && Array.isArray(p.entry.chapters) && p.entry.chapters.length && p.entry.chapters) ||
    (p.entry && p.entry._discoverWatch && Array.isArray(p.entry._discoverWatch.chapters) && p.entry._discoverWatch.chapters) || []
  if (p.chapterSrc !== src || p.chapterDur !== p.duration) {
    p.chapterSrc = src
    p.chapterDur = p.duration
    p.chapterList = chapterList(src, p.duration)
    p.chapterUiKey = ''
    const gaps = chapterGaps(p.chapterList, p.duration)
    const marks = () => gaps.map(at => {
      const gap = h('span')
      gap.style.left = (at * 100) + '%'
      return gap
    })
    $('pSeekSegs').replaceChildren(...marks())
    $('pMiniSeekSegs').replaceChildren(...marks())
    $('pChaptersBtn').hidden = gaps.length === 0
    if (!gaps.length) closeChapterViews()
  }
  return p.chapterList
}
function chapterFurthest (p, now) {
  p.furthest = Math.max(p.furthest || 0, storedFurthest(p.entry ? watchStore[watchId(p.entry)] : null), now || 0)
  return p.furthest
}
const chapterEndsAt = secs => new Date(Date.now() + Math.max(0, secs) * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
function chapterTitleLine (ch) {
  const tag = chapterTag(ch.title)
  return h('div', { class: 'p-ch-title', title: ch.title }, (ch.index + 1) + ' ' + ch.title, tag ? h('span', { class: 'p-ch-tag' }, tag) : null)
}
// mode is NOW inside a chapter; in uncovered time the card names the next chapter (UP NEXT) or the last (ENDED).
function renderChapterPanel (p, list, idx, far, mode) {
  const cur = list[idx]
  const next = list[cur.index + 1]
  const pill = mode + ' · '
  const now = h('div', { class: 'p-ch-now' },
    chapterFrameEl(p, cur, false),
    h('div', { style: 'display:grid;gap:4px;min-width:0' },
      h('div', null, h('span', { class: 'p-ch-pill' }, pill + (cur.index + 1) + ' of ' + list.length)),
      chapterTitleLine(cur),
      h('div', { class: 'p-ch-prog' }, h('i', { 'data-ch-prog': cur.index })),
      h('div', { class: 'p-ch-sub', 'data-ch-left': cur.index, 'data-ch-ends': '1' })),
    next ? h('button', { class: 'p-ch-next', 'aria-label': 'Next chapter: ' + next.title, onpointerenter: () => prewarmSeek(next.start, false), onpointerdown: () => prewarmSeek(next.start, true), onclick: () => seekTo(next.start) }, 'Next ⏭', h('b', null, fmtClock(next.start))) : h('span'))
  const strip = h('div', { class: 'p-ch-strip', role: 'list', 'aria-label': 'Chapters' },
    list.map(ch => {
      const done = ch.index !== cur.index && chapterWatched(ch, far)
      return h('button', { class: 'p-ch-card' + (ch.index === cur.index ? ' cur' : '') + (done ? ' done' : ''), role: 'listitem', 'data-ch': ch.index, onpointerenter: () => prewarmSeek(ch.start, false), onpointerdown: () => prewarmSeek(ch.start, true), onclick: () => seekTo(ch.start) },
        chapterFrameEl(p, ch, done),
        chapterTitleLine(ch),
        ch.index === cur.index
          ? [h('div', { class: 'p-ch-sub', 'data-ch-left': ch.index }), h('div', { class: 'p-ch-prog' }, h('i', { 'data-ch-prog': ch.index }))]
          : h('div', { class: 'p-ch-sub' }, fmtClock(ch.end - ch.start)))
    }),
    h('button', { class: 'btn quiet p-ch-all', onclick: () => openChapterSheet() }, 'See all'))
  $('pChapters').replaceChildren(now, strip)
  const card = strip.querySelector('.p-ch-card.cur')
  if (card) strip.scrollLeft = Math.max(0, card.offsetLeft - (strip.clientWidth - card.clientWidth) / 2)
}
function renderChapterSheet (p, list, idx, far, now) {
  const cur = list[idx]
  let watchedLead = 0
  while (watchedLead < cur.index && chapterWatched(list[watchedLead], far)) watchedLead++
  const fold = watchedLead >= 2 && !p.chapterSheetUnfold
  const longest = Math.max(...list.map(ch => ch.end - ch.start))
  const rows = list.filter(ch => !fold || ch.index >= watchedLead).map(ch => {
    const done = ch.index !== cur.index && chapterWatched(ch, far)
    const len = ch.end - ch.start
    const lenBar = h('i')
    lenBar.style.width = Math.max(4, (len / longest) * 100) + '%'
    return h('button', { class: 'p-cs-row' + (ch.index === cur.index ? ' cur' : '') + (done ? ' done' : ''), 'data-ch': ch.index, onpointerenter: () => prewarmSeek(ch.start, false), onpointerdown: () => prewarmSeek(ch.start, true), onclick: () => seekTo(ch.start) },
      chapterFrameEl(p, ch, done),
      h('div', { style: 'min-width:0' },
        chapterTitleLine(ch),
        ch.index === cur.index
          ? h('div', { class: 'p-ch-sub', 'data-ch-left': ch.index, 'data-ch-playing': '1' })
          : h('div', { class: 'p-ch-sub' }, fmtClock(ch.start) + ' · ' + fmtClock(len)),
        h('div', { class: 'p-cs-len' }, lenBar)))
  })
  $('pChapterSheet').replaceChildren(
    h('header', null,
      h('div', null, h('h3', null, 'Chapters'),
        h('div', { class: 'p-ch-sub' }, plural(list.length, 'chapter', 'chapters') + ' · ' + timeLeft(p.duration).replace(/ left$/, '') + ' · ' + fmtClock(Math.max(0, p.duration - now)) + ' left')),
      h('button', { class: 'btn quiet', 'aria-label': 'Close chapters', onclick: () => closeChapterSheet() }, '×')),
    fold
      ? h('div', { class: 'p-cs-fold' }, 'Chapters 1–' + watchedLead + ' watched',
        h('button', { class: 'btn quiet', onclick: () => { p.chapterSheetUnfold = true; p.chapterUiKey = ''; updateChapterUi(p, p.currentMediaTime()) } }, 'Show'))
      : null,
    rows)
}
// Runs once a second from the player tick: a full redraw only when the chapter or the watched set changes.
function updateChapterUi (p, now) {
  const list = playerChapters(p)
  const panelOpen = !$('pChapters').hidden
  const sheetOpen = !$('pChapterSheet').hidden
  if (list.length < 2 || (!panelOpen && !sheetOpen)) return
  const far = chapterFurthest(p, now)
  const idx = shownChapterIndex(list, now)
  const ch = list[idx]
  const live = currentChapterIndex(list, now) === idx
  const ahead = !live && ch.start > now
  const mode = live ? 'NOW' : ahead ? 'UP NEXT' : 'ENDED'
  const watched = list.reduce((n, c) => n + (chapterWatched(c, far) ? 1 : 0), 0)
  const key = idx + ':' + mode + ':' + watched + ':' + panelOpen + ':' + sheetOpen + ':' + Boolean(p.chapterSheetUnfold)
  if (key !== p.chapterUiKey) {
    p.chapterUiKey = key
    if (panelOpen) renderChapterPanel(p, list, idx, far, mode)
    if (sheetOpen) renderChapterSheet(p, list, idx, far, now)
  }
  const left = Math.max(0, ch.end - now)
  const frac = live ? Math.min(1, Math.max(0, (now - ch.start) / (ch.end - ch.start))) : ahead ? 0 : 1
  for (const el of $('playerModal').querySelectorAll('[data-ch-prog]')) el.style.width = (frac * 100) + '%'
  for (const el of $('playerModal').querySelectorAll('[data-ch-left]')) {
    el.textContent = ahead
      ? 'Starts in ' + fmtClock(ch.start - now)
      : live ? (el.dataset.chPlaying ? 'Playing · ' : '') + fmtClock(left) + ' left' + (el.dataset.chEnds ? ' · ends ' + chapterEndsAt(left) : '') : 'Ended'
  }
}
function openChapterSheet () {
  if (!player) return
  $('pChapterSheet').hidden = false
  player.chapterUiKey = ''
  updateChapterUi(player, player.currentMediaTime())
  $('pChapterSheet').querySelector('.p-cs-row.cur')?.scrollIntoView({ block: 'center' })
}
function closeChapterSheet () {
  $('pChapterSheet').hidden = true
  if (!$('pChapters').hidden) $('pChapters').querySelector('.p-ch-all')?.focus({ preventScroll: true })
}
function closeChapterViews () {
  $('pChapters').hidden = true
  $('pChapterSheet').hidden = true
  $('pChaptersBtn').setAttribute('aria-expanded', 'false')
}
function nowWallMs () { return (performance.timeOrigin || 0) + performance.now() }
function getWorker () {
  clearTimeout(workerIdleTimer)
  workerIdleTimer = 0
  if (!sharedWorker) {
    sharedWorker = new Worker('/web/player-worker.js' + ASSET_VER)
    sharedWorker.onmessage = ev => {
      if (ev.data?.type === 'warm') workerWarm = true
      if (ev.data?.streamBlock) streamBlockBytes = ev.data.streamBlock
      if (ev.data?.limits?.maxCacheBlocks > 0) maxCacheBlocks = ev.data.limits.maxCacheBlocks
    }
    // The Worker's OffscreenCanvas renderer dropped pictures on long titles (18 fps on Batman's
    // VC-1 where this page-side GL holds 24). Keep the canvas here and let the worker post frames.
    sharedWorker.postMessage({ cmd: 'warmup', wasmUrl: location.origin + '/web/peartube_web.wasm' + ASSET_VER })
  }
  return sharedWorker
}
// Warm the WASM engine immediately on boot so worker + WASM grab the first HTTP/1.1 sockets
// before library posters load, and compile before Play is clicked.
if (typeof Worker === 'function') {
  try { getWorker() } catch {}
}
for (const evName of ['pointerover', 'focusin', 'touchstart', 'click']) {
  addEventListener(evName, ev => {
    if (!sharedWorker && ev.target.closest && ev.target.closest('[data-play], [data-tile]')) { try { getWorker() } catch {} }
  }, { passive: true })
}

// Unload background library posters/backdrops and collapse compositor layers behind the
// fullscreen player modal so Blink frees decoded image/GPU surfaces while watching video.
let playerSavedScrollY = 0
function setPlayerFsActive (active) {
  const body = document.body
  if (!body) return
  const wasActive = body.classList.contains('player-fs-active')
  if (active) {
    if (!wasActive) {
      playerSavedScrollY = window.scrollY || document.documentElement?.scrollTop || 0
      body.classList.add('player-fs-active')
    }
  } else if (wasActive) {
    body.classList.remove('player-fs-active')
    if (playerSavedScrollY > 0 && typeof window.scrollTo === 'function') {
      window.scrollTo(0, playerSavedScrollY)
    }
    playerSavedScrollY = 0
  }
}
function deferLibraryImagesForPlayer () {
  const modal = $('playerModal')
  if (modal && modal.classList.contains('mini')) return
  for (const img of document.querySelectorAll('img')) {
    if (img.closest('#playerModal')) continue
    const src = img.getAttribute('src')
    const srcset = img.getAttribute('srcset')
    if (src) {
      img.dataset.deferSrc = src
      img.src = ''
      img.removeAttribute('src')
    }
    if (srcset) {
      img.dataset.deferSrcset = srcset
      img.removeAttribute('srcset')
    }
  }
}
function restoreDeferredLibraryImages () {
  for (const img of document.querySelectorAll('img[data-defer-src], img[data-defer-srcset]')) {
    const src = img.dataset.deferSrc
    const srcset = img.dataset.deferSrcset
    delete img.dataset.deferSrc
    delete img.dataset.deferSrcset
    if (srcset) img.setAttribute('srcset', srcset)
    if (src) img.setAttribute('src', src)
  }
}

let openCounter = 0
let chromeTimer = 0
function syncPlayerBarHeight () {
  const modal = $('playerModal')
  if (!modal || !modal.classList.contains('open') || modal.classList.contains('mini') || typeof modal.querySelector !== 'function') return
  const bar = modal.querySelector('.p-bar')
  if (!bar) return
  const h = Math.ceil(bar.getBoundingClientRect().height)
  if (h > 0) modal.style.setProperty('--p-bar-h', h + 'px')
}
if (typeof ResizeObserver === 'function') {
  const modalEl = $('playerModal')
  const pBarEl = modalEl && typeof modalEl.querySelector === 'function' && modalEl.querySelector('.p-bar')
  if (pBarEl) new ResizeObserver(syncPlayerBarHeight).observe(pBarEl)
}
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('resize', syncPlayerBarHeight)
}
function showPlayerChrome () {
  const modal = $('playerModal')
  modal.classList.remove('chrome-hidden')
  if (typeof syncPlayerBarHeight === 'function') syncPlayerBarHeight()
  clearTimeout(chromeTimer)
  if (player && !player.paused && !modal.classList.contains('mini')) {
    chromeTimer = setTimeout(() => {
      if (player && !player.paused && !modal.classList.contains('mini') && !modal.matches(':focus-within') && $('pChapters').hidden && $('pChapterSheet').hidden) {
        modal.classList.add('chrome-hidden')
      }
    }, 3000)
  }
}
function setMiniPlayer (mini) {
  if (!player) return
  if (mini && document.fullscreenElement) document.exitFullscreen().catch(() => {})
  const modal = $('playerModal')
  modal.classList.toggle('mini', mini)
  modal.setAttribute('aria-modal', String(!mini))
  modal.classList.remove('chrome-hidden')
  if (mini) {
    if (typeof setPlayerFsActive === 'function') setPlayerFsActive(false)
    if (typeof restoreDeferredLibraryImages === 'function') restoreDeferredLibraryImages()
    if (refreshQueued && !pressing) flushRefresh(0)
  } else {
    if (typeof deferLibraryImagesForPlayer === 'function') deferLibraryImagesForPlayer()
    if (typeof setPlayerFsActive === 'function') setPlayerFsActive(true)
    if (!(history.state && history.state.player === playerState)) {
      playerState = ++playerSeq
      history.pushState({ ...history.state, player: playerState }, '')
    }
    showPlayerChrome()
  }
  if (typeof syncPlayerBarHeight === 'function') syncPlayerBarHeight()
}

// Pure Web Audio unlock and sample-rate policy helpers (unit-tested directly from src/ui.js).
function createAudioContext (AudioCtx, rate) {
  if (!AudioCtx) return null
  if (rate > 0) {
    try { return new AudioCtx({ sampleRate: rate, latencyHint: 'playback' }) } catch {}
  }
  try { return new AudioCtx({ latencyHint: 'playback' }) } catch {}
  try { return new AudioCtx() } catch { return null }
}

function trySwitchAudioContext (p, targetRate, makeCtx, hasUserActivation) {
  if (!p?.audioCtx || p.audioStarted || p.audioRateChecked) return false
  if (!(targetRate > 0) || targetRate === p.audioCtx.sampleRate) return false
  p.audioRateChecked = true
  const prev = p.audioCtx
  const prevRunning = prev.state === 'running'
  // Never replace a running AudioContext outside a live user activation: on low-MEI origins
  // (such as a LAN IP), the replacement context starts suspended and silences playback.
  if (prevRunning && !hasUserActivation) return false
  const next = makeCtx(targetRate)
  if (!next || !next.audioCtx) return false
  if (prevRunning && next.audioCtx.state !== 'running') {
    try { next.audioCtx.close() } catch {}
    return false
  }
  try { prev.onstatechange = null } catch {}
  try { p.gainNode?.disconnect?.() } catch {}
  Object.assign(p, next)
  try { prev.close() } catch {}
  return true
}

function createAudioResampler () {
  return { prevL: 0, prevR: 0, phase: 0, srcRate: 0, hasPrev: false }
}

function applyEdgeFade (L, R, rate, fadeIn) {
  const len = Math.min(L.length, R.length)
  if (len <= 0) return
  const n = Math.min(len, Math.max(1, Math.round((rate || 48000) * 0.004)))
  for (let i = 0; i < n; i++) {
    const t = n > 1 ? i / (n - 1) : 1
    const g = 0.5 * (1 - Math.cos(Math.PI * t))
    const idx = fadeIn ? i : (len - 1 - i)
    L[idx] *= g
    R[idx] *= g
  }
}

function resampleStereoContinuous (lSub, rSub, samples, srcRate, dstRate, state) {
  if (!(samples > 0) || !(srcRate > 0) || !(dstRate > 0)) {
    return { lOut: new Float32Array(0), rOut: new Float32Array(0), outSamples: 0 }
  }
  const st = state || createAudioResampler()
  if (!st.hasPrev || st.srcRate !== srcRate) {
    st.prevL = lSub[0]
    st.prevR = rSub[0]
    st.phase = 0
    st.srcRate = srcRate
    st.hasPrev = true
  }
  const step = srcRate / dstRate
  const maxOut = Math.max(1, Math.ceil((samples + 2) / step) + 2)
  const lOut = new Float32Array(maxOut)
  const rOut = new Float32Array(maxOut)
  let outIdx = 0
  let phase = st.phase
  const lastIdx = samples - 1
  while (phase <= lastIdx) {
    const i0 = Math.floor(phase)
    const frac = phase - i0
    const l0 = i0 < 0 ? st.prevL : lSub[i0]
    const r0 = i0 < 0 ? st.prevR : rSub[i0]
    const i1 = i0 + 1
    const l1 = i1 <= lastIdx ? lSub[i1] : lSub[lastIdx]
    const r1 = i1 <= lastIdx ? rSub[i1] : rSub[lastIdx]
    lOut[outIdx] = l0 + (l1 - l0) * frac
    rOut[outIdx] = r0 + (r1 - r0) * frac
    outIdx++
    phase += step
  }
  st.prevL = lSub[lastIdx]
  st.prevR = rSub[lastIdx]
  st.phase = phase - samples
  return {
    lOut: outIdx === maxOut ? lOut : lOut.subarray(0, outIdx),
    rOut: outIdx === maxOut ? rOut : rOut.subarray(0, outIdx),
    outSamples: outIdx
  }
}

function createDecodedAudioBuffer (ctx, f32, samples, rate, resampler) {
  if (!ctx || !(samples > 0)) return null
  const lSub = f32.subarray(0, samples)
  const rSub = f32.subarray(samples, samples * 2)
  const copyStereo = (ab, left, right) => {
    if (ab.copyToChannel) {
      ab.copyToChannel(left, 0)
      ab.copyToChannel(right, 1)
    } else {
      ab.getChannelData(0).set(left)
      ab.getChannelData(1).set(right)
    }
    return ab
  }
  const dstRate = ctx.sampleRate || 48000
  const srcRate = rate > 0 ? rate : dstRate
  if (resampler) {
    if (srcRate !== dstRate) {
      const res = resampleStereoContinuous(lSub, rSub, samples, srcRate, dstRate, resampler)
      if (res.outSamples <= 0) return null
      try {
        return copyStereo(ctx.createBuffer(2, res.outSamples, dstRate), res.lOut, res.rOut)
      } catch {
        return null
      }
    }
    resampler.hasPrev = false
    resampler.phase = 0
    resampler.srcRate = srcRate
  }
  try {
    return copyStereo(ctx.createBuffer(2, samples, srcRate), lSub, rSub)
  } catch {
    // Fallback for sample rates rejected by the browser's createBuffer range (e.g. >96 kHz on WebKit).
    const res = resampleStereoContinuous(lSub, rSub, samples, srcRate, dstRate, resampler || createAudioResampler())
    if (res.outSamples <= 0) return null
    try {
      return copyStereo(ctx.createBuffer(2, res.outSamples, dstRate), res.lOut, res.rOut)
    } catch {
      return null
    }
  }
}

function setGainSmooth (p, target) {
  if (p?.useMseAudio) {
    const v = $('pVideo')
    if (v) {
      v.muted = target <= 0
      if (target > 0) v.volume = Math.max(0, Math.min(1, target))
    }
    return
  }
  const g = p?.gainNode?.gain
  if (!g) return
  const now = p.audioCtx?.currentTime || 0
  if (typeof g.setTargetAtTime === 'function') {
    try {
      g.cancelScheduledValues?.(now)
      g.setTargetAtTime(target, now, 0.008)
      return
    } catch {}
  }
  g.value = target
}

function ensureAudioGenGain (p) {
  if (!p?.audioCtx || !p.gainNode) return null
  if (p.audioGenGain) return p.audioGenGain
  if (typeof p.audioCtx.createGain !== 'function') return p.gainNode
  const gg = p.audioCtx.createGain()
  gg.gain.value = 1
  gg.connect(p.gainNode)
  p.audioGenGain = gg
  p.audioGuardStart = 0
  p.audioGuardEnd = 0
  p.audioRecoverEnd = 0
  return gg
}

// Schedule a proactive 10 ms fade-out ending 2 ms before the tail of the audio queue so
// any sudden network stall ducks cleanly on the OS audio thread instead of clicking at a
// non-zero sample. Normal back-to-back chunks cancel and extend the guard transparently
// while preserving any in-progress recovery/fade-in ramp.
function armAudioUnderrunGuard (p, nowCtx, endCtx, startCtx) {
  const gg = ensureAudioGenGain(p)
  if (!gg || gg === p.gainNode || !gg.gain || typeof gg.gain.linearRampToValueAtTime !== 'function') return
  const g = gg.gain
  const guardDur = 0.01
  const recoverAt = Math.max(nowCtx, (typeof startCtx === 'number' && Number.isFinite(startCtx)) ? startCtx : nowCtx)
  const guardEnd = Math.max(recoverAt + 0.004, endCtx - 0.002)
  const guardStart = Math.max(recoverAt + 0.002, guardEnd - guardDur)
  try {
    const prevStart = p.audioGuardStart || 0
    const prevEnd = p.audioGuardEnd || (prevStart > 0 ? prevStart + guardDur : 0)
    const finishedDuck = Boolean(prevStart > 0 && nowCtx >= prevEnd)
    const midDuck = Boolean(!finishedDuck && prevStart > 0 && nowCtx >= prevStart - 0.01)
    const activeRecover = Boolean(!finishedDuck && !midDuck && (p.audioRecoverEnd || 0) > nowCtx + 0.0005)
    const hasHold = typeof g.cancelAndHoldAtTime === 'function'
    let minGuardStart = nowCtx + 0.012
    if (activeRecover) {
      const cancelAt = p.audioRecoverEnd
      if (hasHold) g.cancelAndHoldAtTime(cancelAt)
      else g.cancelScheduledValues?.(cancelAt)
      minGuardStart = Math.max(cancelAt + 0.002, nowCtx + 0.012)
    } else if (hasHold && !finishedDuck && !midDuck && prevStart > nowCtx + 0.012) {
      // Steady-state playback: move the future underrun-duck anchor without touching the
      // active CoreAudio render quantum at nowCtx (eliminates per-chunk AudioParam jitter).
      p.audioRecoverEnd = 0
      const cancelAt = Math.max(nowCtx + 0.006, prevStart - 0.004)
      if (typeof g.cancelScheduledValues === 'function') g.cancelScheduledValues(cancelAt)
      else if (hasHold) g.cancelAndHoldAtTime(cancelAt)
    } else {
      if (hasHold) g.cancelAndHoldAtTime(nowCtx)
      else g.cancelScheduledValues?.(nowCtx)
      if (finishedDuck) {
        g.setValueAtTime(0.0001, nowCtx)
        if (recoverAt > nowCtx + 0.0005) g.setValueAtTime(0.0001, recoverAt)
        g.linearRampToValueAtTime(1, recoverAt + 0.008)
        p.audioRecoverEnd = recoverAt + 0.008
        minGuardStart = recoverAt + 0.01
      } else if (midDuck) {
        if (!hasHold) {
          const liveVal = Number.isFinite(g.value) ? g.value : 1
          const cur = nowCtx <= prevStart
            ? 1
            : (liveVal > 0.001 && liveVal < 0.999)
              ? liveVal
              : Math.max(0.0001, Math.min(1, 1 - 0.9999 * ((nowCtx - prevStart) / Math.max(0.001, prevEnd - prevStart))))
          g.setValueAtTime(cur, nowCtx)
        }
        g.linearRampToValueAtTime(1, nowCtx + 0.008)
        p.audioRecoverEnd = nowCtx + 0.008
        minGuardStart = nowCtx + 0.01
      } else {
        p.audioRecoverEnd = 0
        g.setValueAtTime(1, nowCtx)
      }
    }
    if (guardStart > minGuardStart && guardEnd > guardStart + 0.002) {
      g.setValueAtTime(1, guardStart)
      g.linearRampToValueAtTime(0.0001, guardEnd)
      p.audioGuardStart = guardStart
      p.audioGuardEnd = guardEnd
    } else {
      p.audioGuardStart = 0
      p.audioGuardEnd = 0
    }
  } catch {}
}

function rotateAudioGenGain (p, fadeInNew = true) {
  const oldNodes = p.audioNodes ? p.audioNodes.splice(0, p.audioNodes.length) : []
  const oldGen = p.audioGenGain
  p.audioGenGain = null
  p.audioGuardStart = 0
  p.audioGuardEnd = 0
  p.audioRecoverEnd = 0
  const ctx = p.audioCtx
  if (!ctx || !p.gainNode || typeof ctx.createGain !== 'function') {
    for (const s of oldNodes) { try { s.node.stop(); s.node.disconnect() } catch {} }
    return p.gainNode || null
  }
  const now = ctx.currentTime
  if (oldGen && oldNodes.length > 0 && ctx.state === 'running') {
    try {
      if (typeof oldGen.gain.cancelAndHoldAtTime === 'function') oldGen.gain.cancelAndHoldAtTime(now)
      else {
        oldGen.gain.cancelScheduledValues?.(now)
        oldGen.gain.setValueAtTime(oldGen.gain.value, now)
      }
      oldGen.gain.linearRampToValueAtTime(0, now + 0.008)
    } catch {}
    for (const s of oldNodes) {
      try { s.node.stop(now + 0.01) } catch { try { s.node.stop() } catch {} }
    }
    if (typeof setTimeout === 'function') {
      setTimeout(() => {
        for (const s of oldNodes) { try { s.node.disconnect() } catch {} }
        try { oldGen.disconnect() } catch {}
      }, 25)
    } else {
      for (const s of oldNodes) { try { s.node.disconnect() } catch {} }
      try { oldGen.disconnect() } catch {}
    }
  } else {
    for (const s of oldNodes) { try { s.node.stop(); s.node.disconnect() } catch {} }
    try { oldGen?.disconnect?.() } catch {}
  }
  if (!fadeInNew) return null
  const nextGen = ctx.createGain()
  if (typeof nextGen.gain.linearRampToValueAtTime === 'function') {
    try {
      nextGen.gain.setValueAtTime(0, now)
      nextGen.gain.linearRampToValueAtTime(1, now + 0.008)
      p.audioRecoverEnd = now + 0.008
    } catch {
      nextGen.gain.value = 1
    }
  } else {
    nextGen.gain.value = 1
  }
  nextGen.connect(p.gainNode)
  p.audioGenGain = nextGen
  return nextGen
}

function rampAndSuspendAudio (p) {
  if (!p?.audioCtx) return
  p.audioResuming = false
  const gen = (p.audioFadeGen = (p.audioFadeGen || 0) + 1)
  const ctx = p.audioCtx
  const g = p.gainNode?.gain
  if (g && typeof g.linearRampToValueAtTime === 'function' && ctx.state === 'running') {
    const now = ctx.currentTime
    try {
      if (typeof g.cancelAndHoldAtTime === 'function') g.cancelAndHoldAtTime(now)
      else {
        g.cancelScheduledValues?.(now)
        g.setValueAtTime(g.value, now)
      }
      g.linearRampToValueAtTime(0, now + 0.006)
    } catch {}
    if (typeof setTimeout === 'function') {
      setTimeout(() => {
        if (p.audioFadeGen === gen && p.audioCtx === ctx && ctx.state === 'running') {
          ctx.suspend?.().catch(() => {})
        }
      }, 9)
      return
    }
  }
  ctx.suspend?.().catch(() => {})
}

function resumeAndRampAudio (p, targetVol, onResumed) {
  if (!p?.audioCtx) return
  const gen = (p.audioFadeGen = (p.audioFadeGen || 0) + 1)
  const ctx = p.audioCtx
  const g = p.gainNode?.gain
  p.audioResuming = true
  const applyRamp = () => {
    if (p.audioFadeGen !== gen || p.audioCtx !== ctx) return
    p.audioResuming = false
    if (g && typeof g.linearRampToValueAtTime === 'function') {
      const now = ctx.currentTime
      try {
        if (typeof g.cancelAndHoldAtTime === 'function') g.cancelAndHoldAtTime(now)
        else {
          g.cancelScheduledValues?.(now)
          g.setValueAtTime(0, now)
        }
        g.linearRampToValueAtTime(targetVol, now + 0.01)
      } catch {}
    } else if (g) {
      g.value = targetVol
    }
    if (onResumed) onResumed()
  }
  if (ctx.state === 'running') {
    applyRamp()
    return
  }
  if (g && typeof g.setValueAtTime === 'function') {
    const now = ctx.currentTime
    try {
      g.cancelScheduledValues?.(now)
      g.setValueAtTime(0, now)
    } catch {}
  }
  ctx.resume?.().then(applyRamp).catch(() => {
    if (p.audioFadeGen === gen) p.audioResuming = false
  })
}

function classifyAudioContextForChunk (ctx, paused, rebuffering) {
  if (!ctx || ctx.state === 'closed') return 'drop'
  if (!paused && !rebuffering && ctx.state !== 'running') return 'blocked'
  return 'schedule'
}

let primedAudioCtx = null
function primeAudioGesture () {
  const AudioCtx = window.AudioContext || window.webkitAudioContext
  if (!AudioCtx) return
  if (!primedAudioCtx || primedAudioCtx.state === 'closed') {
    primedAudioCtx = createAudioContext(AudioCtx, 48000)
  }
  primedAudioCtx?.resume?.().catch(() => {})
}
function takePrimedAudioCtx () {
  const ctx = primedAudioCtx
  primedAudioCtx = null
  if (ctx && ctx.state !== 'closed') return ctx
  return null
}
function releasePrimedAudioCtx () {
  const ctx = primedAudioCtx
  primedAudioCtx = null
  if (ctx && ctx.state !== 'closed') { try { ctx.close() } catch {} }
}
function showAudioUnlockPrompt () {
  const btn = $('pAudioUnlockBtn')
  if (btn) btn.hidden = false
}
function hideAudioUnlockPrompt () {
  const btn = $('pAudioUnlockBtn')
  if (btn) btn.hidden = true
}
function ensureAudioRunning (p) {
  if (!p || p.paused || p.rebuffering) return
  if (p.useMseAudio) {
    hideAudioUnlockPrompt()
    const v = $('pVideo')
    if (v) {
      const vol = Number($('pVol').value) / 100
      v.muted = $('pMuteBtn').dataset.muted === '1'
      v.volume = Math.max(0, Math.min(1, Number.isFinite(vol) ? vol : 1))
      if (p.primed && v.paused) v.play().catch(() => {})
    }
    return
  }
  if (!p.audioCtx) return
  if (p.audioCtx.state === 'running') {
    hideAudioUnlockPrompt()
    return
  }
  if (p.audioCtx.state === 'closed') return
  p.audioCtx.resume().then(() => {
    if (player !== p || !p.audioCtx || p.audioCtx.state !== 'running') return
    clearTimeout(p.audioUnlockTimer)
    p.audioUnlockTimer = 0
    hideAudioUnlockPrompt()
    const now = p.currentMediaTime ? p.currentMediaTime() : (p.freeBaseMedia || 0)
    p.audioBaseMedia = now
    p.audioBaseCtx = p.audioCtx.currentTime
    p.syncWorkerClock?.(now, !p.paused)
  }).catch(() => {})
}

function targetAudioVolume () {
  return ($('pMuteBtn').dataset.muted === '1') ? 0 : (Number($('pVol').value) / 100)
}

function prewarmSeek (targetSecs, immediate = false) {
  const p = player
  if (!p || !p.worker || !p.manifest || !(p.duration > 0) || !Number.isFinite(targetSecs)) return
  const now = performance.now()
  if (!immediate && (now - lastSeekPrewarmAt) < 60) return
  lastSeekPrewarmAt = now
  const clamped = Math.max(0, Math.min(p.duration, targetSecs))
  try { p.worker.postMessage({ cmd: 'prewarmSeek', time: clamped }) } catch {}
}

function pointerSeekTime (el, ev) {
  if (!player || !(player.duration > 0)) return -1
  const rect = el.getBoundingClientRect()
  if (!(rect.width > 0)) return -1
  const frac = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width))
  return (Math.round(frac * 1000) / 1000) * player.duration
}

const MAX_SUB_CUES = 16
const MSE_RECOVER_MAX = 3
const MAX_SUB_CANVAS_W = 1920
const MAX_SUB_CANVAS_H = 1080

function clampSubCanvasDims (cw, ch) {
  if (!(cw > 0) || !(ch > 0)) return { w: cw, h: ch, scale: 1 }
  if (cw <= MAX_SUB_CANVAS_W && ch <= MAX_SUB_CANVAS_H) return { w: cw, h: ch, scale: 1 }
  const scale = Math.min(MAX_SUB_CANVAS_W / cw, MAX_SUB_CANVAS_H / ch)
  return {
    w: Math.max(1, Math.round(cw * scale)),
    h: Math.max(1, Math.round(ch * scale)),
    scale
  }
}

function closeSubCue (c) {
  if (!c) return
  c.closed = true
  if (c.bitmap) {
    try { c.bitmap.close() } catch (err) { void err }
    c.bitmap = null
  }
  c.buf = null
}

function pruneExpiredSubCues (p, nowSec) {
  if (!p || !Array.isArray(p.subCues) || p.subCues.length === 0) return
  const expireAt = Number.isFinite(nowSec) ? (nowSec - 2) : -Infinity
  let writeIdx = 0
  for (let i = 0; i < p.subCues.length; i++) {
    const c = p.subCues[i]
    if (c.end < expireAt) {
      closeSubCue(c)
      continue
    }
    if (writeIdx !== i) p.subCues[writeIdx] = c
    writeIdx++
  }
  if (writeIdx !== p.subCues.length) p.subCues.length = writeIdx
  while (p.subCues.length > MAX_SUB_CUES) {
    closeSubCue(p.subCues.shift())
  }
}

function applyPgsClearCue (p, clearPts, nowSec) {
  if (!p || !Array.isArray(p.subCues) || p.subCues.length === 0) return
  if (Number.isFinite(clearPts)) {
    for (let i = 0; i < p.subCues.length; i++) {
      const c = p.subCues[i]
      if (c.kind === 'bitmap' && c.start <= clearPts && c.end > clearPts) {
        c.end = clearPts
      }
    }
  }
  pruneExpiredSubCues(p, nowSec)
}

// Normalize UHD/HDR Blu-ray PGS bitmaps that master "white" at low luminance (Y ~ 140-195)
// onto SDR reference white (#F8F8F8) while keeping black outlines at 0 and preserving hue/fades.
function normalizeBitmapSubRgba (buf, durSec = 0) {
  if (!buf) return
  const data = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  const len = data.byteLength
  if (len < 4) return
  const cHist = new Uint32Array(256)
  const aHist = new Uint32Array(256)
  let cCount = 0
  let aCount = 0
  for (let i = 0; i < len; i += 4) {
    const a = data[i + 3]
    if (a < 128) continue
    const r = data[i]
    const g = data[i + 1]
    const b = data[i + 2]
    const cmax = r > g ? (r > b ? r : b) : (g > b ? g : b)
    if (cmax < 64) continue
    aHist[a]++
    aCount++
    if (a >= 192) {
      cHist[cmax]++
      cCount++
    }
  }
  if (cCount < 16 && aCount >= 16) {
    cHist.fill(0)
    cCount = 0
    for (let i = 0; i < len; i += 4) {
      const a = data[i + 3]
      if (a < 128) continue
      const r = data[i]
      const g = data[i + 1]
      const b = data[i + 2]
      const cmax = r > g ? (r > b ? r : b) : (g > b ? g : b)
      if (cmax >= 64) {
        cHist[cmax]++
        cCount++
      }
    }
  }
  if (cCount < 16) return
  const pct98 = (hist, total) => {
    const target = Math.max(1, Math.ceil(total * 0.98))
    let acc = 0
    for (let v = 0; v < 256; v++) {
      acc += hist[v]
      if (acc >= target) return v
    }
    return 255
  }
  const peak = pct98(cHist, cCount)
  const peakAlpha = aCount >= 16 ? pct98(aHist, aCount) : 255
  let rgbLut = null
  if (peak >= 80 && peak < 235) {
    const scale = Math.min(248 / peak, 1.85)
    rgbLut = new Uint8Array(256)
    for (let v = 0; v < 256; v++) rgbLut[v] = Math.min(255, Math.round(v * scale))
  }
  let alphaLut = null
  if (!(durSec > 0 && durSec < 0.8) && peakAlpha >= 165 && peakAlpha <= 235) {
    const aScale = Math.min(255 / peakAlpha, 1.35)
    alphaLut = new Uint8Array(256)
    for (let v = 0; v < 256; v++) alphaLut[v] = Math.min(255, Math.round(v * aScale))
  }
  if (!rgbLut && !alphaLut) return
  for (let i = 0; i < len; i += 4) {
    const a = data[i + 3]
    if (a === 0) continue
    if (rgbLut) {
      data[i] = rgbLut[data[i]]
      data[i + 1] = rgbLut[data[i + 1]]
      data[i + 2] = rgbLut[data[i + 2]]
    }
    if (alphaLut) data[i + 3] = alphaLut[a]
  }
}

function closePlayer (opts = {}) {
  cancelVideoAutoAdvance()
  hideSkipPrompt()
  hideAudioUnlockPrompt()
  if (!opts.keepQueue) clearVideoQueue()
  if (!opts.keepAudio) releasePrimedAudioCtx()
  if (!player) return
  const drop = !opts.keepEntry && history.state && history.state.player === playerState
  const opener = playerOpener
  clearTimeout(seekTimer)
  clearTimeout(chromeTimer)
  hideStatus()
  $('playerModal').classList.remove('mini', 'chrome-hidden')
  $('playerModal').setAttribute('aria-modal', 'true')
  seekTarget = null
  const p = player
  if (p.primed && p.duration > 0 && !p.seeking) {
    const at = p.ended ? p.duration : p.currentMediaTime()
    saveResume(p.entry, at, p.duration, Math.max(p.furthest || 0, at))
  }
  player = null
  try { p.domAbort?.abort?.() } catch {}
  releaseChapterSheets(p)
  $('playerModal').classList.remove('open')
  cancelAnimationFrame(p.raf)
  clearInterval(p.creditTimer)
  clearInterval(p.frameTimer)
  clearTimeout(p.audioUnlockTimer)
  if (p.prefetchInFlight) { for (const ctl of p.prefetchInFlight.values()) { try { ctl.abort() } catch {} } p.prefetchInFlight.clear() }
  try { p.worker?.postMessage({ cmd: 'close' }) } catch {}
  if (p.worker) {
    p.worker.onmessage = null
    p.worker.onerror = null
  }
  while (p.swFrames?.length > 0) p.releaseFrame?.(p.swFrames.shift())
  p.audioRing.length = 0
  p.pendingAudio.length = 0
  p.mseQueue.length = 0
  if (p.mseAudioQueue) p.mseAudioQueue.length = 0
  p.sb = null
  p.audioSb = null
  p.ms = null
  p.mseQuotaBackpressure = false
  p.useMseAudio = false
  p.mseAudioSeekAppended = false
  p.mseAudioNewStart = null
  p.mseAudioNewEnd = null
  p.mseAudioInFlightItem = null
  p.staleMseAudioRange = null
  p.pendingAudioClearAll = false
  p.mseSeekAppended = false
  p.msePaintedSeek = false
  p.msePaintedAt = 0
  if (p.msePrimeWaitTimer) { clearTimeout(p.msePrimeWaitTimer); p.msePrimeWaitTimer = 0 }
  if (p.rebufferDebounceTimer) { clearTimeout(p.rebufferDebounceTimer); p.rebufferDebounceTimer = 0 }
  if (p.mseDecodeReadyTimer) { clearTimeout(p.mseDecodeReadyTimer); p.mseDecodeReadyTimer = 0 }
  p.mseNewStart = null
  p.mseNewEnd = null
  p.mseInFlightItem = null
  stopDoviP5(p)
  for (const c of p.subCues) { c.closed = true; try { c.bitmap?.close?.() } catch {} }
  p.subCues.length = 0
  p.lastSubBmp = null
  p.lastSubRect = null
  p.subIdleSinceMs = 0
  p.imgData = null
  p.nextAudioFrame = 0
  p.nextAudioCtxTime = 0
  p.staleMseRange = null
  rotateAudioGenGain(p, false)
  if (p.audioCtx) {
    const closingCtx = p.audioCtx
    try { closingCtx.onstatechange = null } catch {}
    if (closingCtx.state === 'running' && typeof setTimeout === 'function') {
      setTimeout(() => { try { closingCtx.close() } catch {} }, 15)
    } else {
      try { closingCtx.close() } catch {}
    }
  }
  const v = $('pVideo')
  v.onloadeddata = null
  v.oncanplay = null
  v.onseeked = null
  v.onerror = null
  v.pause()
  v.muted = true
  v.removeAttribute('src')
  v.load()
  if (p.msUrl) { try { URL.revokeObjectURL(p.msUrl) } catch (err) { void err } }
  p.msUrl = ''
  $('pSubText').textContent = ''
  $('pBackdrop').style.backgroundImage = ''
  $('pBackdrop').classList.remove('vis')
  const sc = $('pSubCanvas')
  sc.getContext('2d')?.clearRect(0, 0, sc.width, sc.height)
  if (sc.style) sc.style.visibility = 'hidden'
  sc.width = 0
  sc.height = 0
  const c2d = $('pCanvas')
  c2d.width = 0
  c2d.height = 0
  const glc = $('pGlCanvas')
  glc.width = 0
  glc.height = 0
  if (yuvGl) {
    const { gl, texY, texU, texV, texInternalFmt, texFmt } = yuvGl
    if (gl && !gl.isContextLost?.()) {
      try {
        const px = new Uint8Array(4)
        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, texY)
        gl.texImage2D(gl.TEXTURE_2D, 0, texInternalFmt, 1, 1, 0, texFmt, gl.UNSIGNED_BYTE, px)
        gl.activeTexture(gl.TEXTURE1)
        gl.bindTexture(gl.TEXTURE_2D, texU)
        gl.texImage2D(gl.TEXTURE_2D, 0, texInternalFmt, 1, 1, 0, texFmt, gl.UNSIGNED_BYTE, px)
        gl.activeTexture(gl.TEXTURE2)
        gl.bindTexture(gl.TEXTURE_2D, texV)
        gl.texImage2D(gl.TEXTURE_2D, 0, texInternalFmt, 1, 1, 0, texFmt, gl.UNSIGNED_BYTE, px)
      } catch (err) { void err }
    }
    yuvGl.w = 0
    yuvGl.h = 0
  }
  if (!opts.transitioning) {
    setPlayerFsActive(false)
    restoreDeferredLibraryImages()
  }
  playerOpener = null
  // Focus goes back to what opened the player, whichever way it closed (its own control, Escape, or Back).
  let back = opener
  if (back && $('playerModal').contains(back)) back = document.querySelector('#detail [data-play]') || null
  if (back && back.isConnected && !opts.noFocus) back.focus({ preventScroll: true })
  if (!opts.keepEntry && drop) history.back()
  if (!opts.keepEntry) {
    clearTimeout(workerIdleTimer)
    const idleMs = lastWorkerWasmBytes > WORKER_BLOAT_BYTES ? 3000 : 15000
    workerIdleTimer = setTimeout(() => {
      workerIdleTimer = 0
      if (!player && sharedWorker) {
        try { sharedWorker.terminate() } catch (err) { void err }
        sharedWorker = null
        workerWarm = false
        lastWorkerWasmBytes = 0
      }
    }, idleMs)
  }
  if (refreshQueued) flushRefresh(50)
}

function prewarmEntry (e) {
  if (player || !e || !playable(e) || !e.streamUrl || e.externalToken || e._externalStream) return
  if (typeof Worker !== 'function') return
  if (sharedWorker && lastWorkerWasmBytes > WORKER_BLOAT_BYTES) {
    clearTimeout(workerIdleTimer)
    workerIdleTimer = 0
    try { sharedWorker.terminate() } catch (err) { void err }
    sharedWorker = null
    workerWarm = false
    lastWorkerWasmBytes = 0
  }
  clearTimeout(workerIdleTimer)
  workerIdleTimer = 0
  try {
    const w = getWorker()
    w.postMessage({ cmd: 'prewarm', streamUrl: resolveStreamUrl(e.streamUrl), wasmUrl: location.origin + '/web/peartube_web.wasm' + ASSET_VER })
  } catch (err) { void err }
}

function openPlayer (entry, at = 0, savedOnly = false) {
  checkingVideo = null
  const wasOpen = Boolean(player)
  const opener = wasOpen ? playerOpener : document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null
  // Carry a running AudioContext across in-player transitions (such as episode auto-advance)
  // so timer-driven transitions keep audio unlocked without a fresh click.
  clearTimeout(workerIdleTimer)
  workerIdleTimer = 0
  if (player && player.audioCtx && player.audioCtx.state === 'running') {
    for (const s of player.audioNodes) { try { s.node.stop(); s.node.disconnect() } catch {} }
    player.audioNodes.length = 0
    try { player.audioGenGain?.disconnect() } catch {}
    player.audioGenGain = null
    try { player.gainNode?.disconnect() } catch {}
    try { player.audioCtx.onstatechange = null } catch {}
    if (primedAudioCtx && primedAudioCtx !== player.audioCtx) releasePrimedAudioCtx()
    primedAudioCtx = player.audioCtx
    player.audioCtx = null
    player.gainNode = null
  }
  closePlayer({ keepEntry: true, keepQueue: true, keepAudio: true, transitioning: true })
  playerOpener = opener
  // One sound at a time: a film or a clip pauses the album, which stays on its bar to resume after.
  if (audioEl && !audioEl.paused) {
    heldForVideo = true
    npAnnounce = ''
    audioEl.pause()
    saveMusic(true)
    paintBar()
  }
  playerEntry = entry
  const streamUrl = resolveStreamUrl(entry.streamUrl)
  const worker = getWorker()
  // Dispatch open immediately before synchronous AudioContext / DOM setup so the Worker
  // initial Range fetch overlaps with cold CoreAudio initialization.
  const seq = ++openCounter
  const extMatch = (entry.streamUrl || '').split('?')[0].split('.').pop() || ''
  const MS = window.MediaSource || window.ManagedMediaSource
  const supportedMseCodecs = []
  let mseAudioSupported = false
  let nativeDoviP5 = false
  if (MS && typeof MS.isTypeSupported === 'function') {
    for (const [pref, probe] of [
      ['avc1', 'video/mp4; codecs="avc1.640028"'],
      ['hvc1', 'video/mp4; codecs="hvc1.1.6.L153.B0"'],
      ['hev1', 'video/mp4; codecs="hev1.1.6.L153.B0"'],
      ['av01', 'video/mp4; codecs="av01.0.08M.08"'],
      ['vp09', 'video/mp4; codecs="vp09.00.41.08"']
    ]) {
      try { if (MS.isTypeSupported(probe)) supportedMseCodecs.push(pref) } catch {}
    }
    try { mseAudioSupported = Boolean(MS.isTypeSupported('audio/mp4; codecs="flac"')) } catch {}
    // Safari decodes Dolby Vision profile 5 in MediaSource and ManagedMediaSource; it keeps the native dvcC path.
    try { nativeDoviP5 = Boolean(MS.isTypeSupported('video/mp4; codecs="dvh1.05.06"')) } catch {}
  }
  const autoStart = {
    time: Math.max(0, Number(at) || 0),
    preferMse: Boolean(MS),
    preferMseAudio: mseAudioSupported,
    mseCodecs: supportedMseCodecs,
    nativeDoviP5,
    allowWebCodecs: true,
    subStream: -1
  }
  worker.postMessage({ cmd: 'open', seq, streamUrl, wasmUrl: location.origin + '/web/peartube_web.wasm' + ASSET_VER, ext: extMatch.length <= 5 ? extMatch : '', autoStart })
  $('pTitle').textContent = entry.title || entry.id
  const subline = $('pSubline')
  if (subline) {
    const dw = entry._discoverWatch
    if (dw) {
      const parts = []
      if (dw.source) parts.push(h('span', { class: 'p-src-badge' }, discSourceName(dw.source)))
      const creatorName = dw.creator?.name || dw._meta?.creatorName || ''
      const who = [creatorName, dw.creator?.subscriberText || ''].filter(Boolean).join(' · ')
      if (who) parts.push(h('span', null, who))
      subline.replaceChildren(...parts)
      subline.hidden = parts.length === 0
    } else {
      subline.replaceChildren()
      subline.hidden = true
    }
  }
  const qSel = $('pQualSel')
  if (qSel) {
    const dw = entry._discoverWatch
    const quals = dw && Array.isArray(dw.qualities) ? dw.qualities : []
    if (quals.length > 1) {
      qSel.replaceChildren(...quals.map(q => {
        const o = el('option', null, q.label || (q.height ? q.height + 'p' : q.id))
        o.value = String(q.id)
        if (q.id === dw.selectedQuality || q.streamUrl === entry.streamUrl) o.selected = true
        return o
      }))
      qSel.hidden = false
      qSel.disabled = false
      qSel.title = 'Pick video quality.'
    } else {
      qSel.replaceChildren()
      qSel.hidden = true
    }
  }
  $('pDownloadBtn').href = downloadHref(entry)
  $('pFileInfo').open = false
  $('pBadge').textContent = workerWarm ? 'Opening…' : 'Loading player…'
  $('pRawLink').href = streamUrl
  $('pCastBtn').hidden = (!S.cast && !S.chromecast) || entry.locked
  const saveBtn = $('pSavePtBtn')
  if (saveBtn) {
    const dw = entry._discoverWatch
    const canSaveExt = Boolean(entry.externalToken && entry.canSaveToPearTube)
    const canSaveDisc = Boolean(dw && !dw.inLibrary && !discEntryInLibrary({ acquireId: dw.acquireId, id: dw.id, inLibrary: dw.inLibrary }))
    saveBtn.hidden = !(canSaveExt || canSaveDisc)
    saveBtn.disabled = false
    saveBtn.textContent = canSaveExt && entry.homeRelayConfigured ? 'Save to Home Relay' : 'Save to PearTube'
  }
  cancelVideoAutoAdvance()
  updateVideoQueueControls()
  showStatus(workerWarm ? 'Opening stream…' : 'Loading player…')
  const imdbId = (entry.id && (entry.id.match(/^imdb:(tt[0-9]+)/) || [])[1]) || null
  const cachedArt = imdbId ? [...document.querySelectorAll('#detail img.poster, #entries img.poster')].find(i => i.complete && i.naturalWidth > 0 && i.src.includes(imdbId)) : null
  const discThumbUrl = entry._discoverWatch?.thumbnail ? discThumbs.get(entry._discoverWatch.thumbnail) : null
  if (cachedArt?.currentSrc) {
    $('pBackdrop').style.backgroundImage = 'url(' + JSON.stringify(cachedArt.currentSrc) + ')'
    $('pBackdrop').classList.add('vis')
  } else if (discThumbUrl) {
    $('pBackdrop').style.backgroundImage = 'url(' + JSON.stringify(discThumbUrl) + ')'
    $('pBackdrop').classList.add('vis')
  }
  $('pSubText').textContent = ''
  $('pPlayBtn').textContent = 'Pause'
  $('pSeek').value = '0'
  $('pSeekSegs').replaceChildren()
  $('pMiniSeekSegs').replaceChildren()
  $('pChaptersBtn').hidden = true
  closeChapterViews()
  $('pClock').textContent = '0:00 / 0:00'
  $('pMiniSeek').value = '0'
  $('pMiniClock').textContent = '0:00 / 0:00'
  $('playerModal').classList.remove('mini', 'chrome-hidden')
  $('playerModal').setAttribute('aria-modal', 'true')
  $('playerModal').classList.add('open')
  deferLibraryImagesForPlayer()
  setPlayerFsActive(true)
  showPlayerChrome()
  // Back closes the player and leaves the view under it; a second film in the same player reuses its entry.
  if (wasOpen && history.state && history.state.player) {
    playerState = ++playerSeq
    history.replaceState({ ...history.state, player: playerState }, '')
  } else {
    playerState = ++playerSeq
    history.pushState({ ...history.state, player: playerState }, '')
  }
  $('pCloseBtn').focus({ preventScroll: true })

  // Most film audio is 48 kHz; adopt any gesture-primed AudioContext so async play calls keep audio unlocked.
  const AudioCtx = window.AudioContext || window.webkitAudioContext
  function makeAudio (rate, adoptPrimed = false, force = false) {
    if (!force && mseAudioSupported) return { audioCtx: null, gainNode: null }
    const ctx = (adoptPrimed ? takePrimedAudioCtx() : null) || createAudioContext(AudioCtx, rate)
    if (!ctx) return { audioCtx: null, gainNode: null }
    const gain = ctx.createGain()
    gain.gain.value = ($('pMuteBtn').dataset.muted === '1') ? 0 : (Number($('pVol').value) / 100)
    gain.connect(ctx.destination)
    ctx.resume?.().catch(() => {})
    return { audioCtx: ctx, gainNode: gain }
  }
  const { audioCtx, gainNode } = makeAudio(48000, true)

  const initialAt = Math.max(0, Number(at) || 0)
  const p = {
    entry,
    savedOnly,
    startAt: initialAt,
    streamUrl,
    worker,
    audioCtx,
    gainNode,
    audioGenGain: null,
    audioFadeGen: 0,
    audioResampler: createAudioResampler(),
    audioCreatedAt: performance.now(),
    audioRateChecked: false,
    audioUnlockTimer: 0,
    pendingAudio: [],
    audioNodes: [],
    audioRing: [],
    lastAudioPts: 0,
    nextAudioFrame: 0,
    nextAudioCtxTime: 0,
    audioBaseMedia: initialAt,
    audioBaseCtx: 0,
    audioStarted: false,
    hasPlayedAudioOnce: false,
    seekAudioPrime: false,
    freeBaseMedia: initialAt,
    freeBasePerf: performance.now(),
    primed: false,
    primedAt: 0,
    rebuffering: false,
    lastRebufCheckWall: 0,
    paused: false,
    seeking: false,
    seq,
    domAbort: new AbortController(),
    manifest: null,
    videoStream: -1,
    audioStream: -1,
    subStream: -1,
    videoCrop: null,
    lastReadBlock: -1,
    workerPrefetch: false,
    prefetchInFlight: new Map(),
    prefetchDone: new Set(),
    useMse: false,
    mseAudioSupported,
    useMseAudio: false,
    allowWebCodecs: false,
    usingWebCodecs: false,
    workerGlPrimed: false,
    ms: null,
    msUrl: '',
    sb: null,
    audioSb: null,
    mseQueue: [],
    mseAudioQueue: [],
    mseAudioSeekAppended: false,
    mseAudioNewStart: null,
    mseAudioNewEnd: null,
    mseAudioInFlightItem: null,
    staleMseAudioRange: null,
    pendingAudioClearAll: false,
    measuredNetBps: 0,
    measuredSrttMs: 0,
    rebufStreak: 0,
    rebufLastExitWall: 0,
    mseReady: false,
    mseSeekAppended: false,
    msePaintedSeek: false,
    msePaintedAt: 0,
    msePrimeWaitTimer: 0,
    mseNewStart: null,
    mseNewEnd: null,
    mseInFlightItem: null,
    mseQuotaBackpressure: false,
    mseLazyClear: true,
    mseReusedSb: false,
    mseKeyframes: [],
    mseRecoverTries: 0,
    mseRecoverAt: 0,
    mseInitSentStream: -1,
    staleMseRange: null,
    pendingClearAll: false,
    lastMseTime: 0,
    lastMseAdvanceWall: 0,
    lastHardSync: 0,
    swFrames: [],
    lastSwPts: null,
    drawnFrames: 0,
    imgData: null,
    consumedVideoSec: 0,
    consumedAudioSec: 0,
    subCues: [],
    subBackfillPending: false,
    eof: false,
    isEpisode: isSeriesEpisodeEntry(entry),
    dismissedSkipKeys: new Set(),
    activeSkipPrompt: null,
    lastSkipKey: '',
    lastSkipText: '',
    lastClockSec: -1,
    lastClockDur: -1,
    frameTimer: 0,
    raf: 0
  }
  player = p
  showPlayerChrome()

  const canvas = $('pCanvas')
  const glCanvas = $('pGlCanvas')
  const ctx2d = canvas.getContext('2d', { alpha: false, desynchronized: true }) || canvas.getContext('2d')
  const subCanvas = $('pSubCanvas')
  const subCtx = subCanvas.getContext('2d')
  const video = $('pVideo')
  const domStatus = $('pStatus')
  const domSubText = $('pSubText')
  const domClock = $('pClock')
  const domMiniClock = $('pMiniClock')
  const domSeek = $('pSeek')
  const domMiniSeek = $('pMiniSeek')
  const domSkipPrompt = $('pSkipPrompt')
  const domSkipActBtn = $('pSkipActBtn')
  p.dom = {
    status: domStatus,
    subText: domSubText,
    clock: domClock,
    miniClock: domMiniClock,
    seek: domSeek,
    miniSeek: domMiniSeek,
    skipPrompt: domSkipPrompt,
    skipActBtn: domSkipActBtn
  }
  // Pre-open MediaSource in parallel with Worker open() so sourceopen has already fired by the
  // time manifest arrives (saves ~25-40 ms of sequential MSE setup on every cold/warm start).
  const PreMS = window.MediaSource || window.ManagedMediaSource
  if (PreMS) {
    try {
      const preMs = new PreMS()
      p.ms = preMs
      p.msUrl = URL.createObjectURL(preMs)
      p.preOpenedMs = true
      video.pause()
      video.playbackRate = 1
      video.style.display = 'block'
      canvas.style.display = 'none'
      glCanvas.style.display = 'none'
      video.src = p.msUrl
    } catch {}
  }

  function currentMediaTime () {
    if (!p.primed || p.paused || p.rebuffering) return p.freeBaseMedia
    if (!p.useMseAudio && p.audioStream >= 0 && p.audioCtx && p.audioStarted && p.audioCtx.state === 'running' && p.audioNodes.length > 0) {
      const outT = audioOutTime(p.audioCtx)
      for (const a of p.audioNodes) {
        if (outT >= a.startCtx && outT <= a.endCtx) {
          p.audioBaseMedia = a.pts + (outT - a.startCtx)
          p.audioBaseCtx = outT
          break
        }
      }
      const lastEnd = p.audioNodes[p.audioNodes.length - 1].endCtx
      if (outT >= p.audioBaseCtx && outT <= lastEnd + 0.08) {
        const t = p.audioBaseMedia + (outT - p.audioBaseCtx)
        p.freeBaseMedia = t
        p.freeBasePerf = performance.now()
        return t
      }
    }
    if (p.useMse && !video.paused && video.readyState >= 2) {
      p.freeBaseMedia = video.currentTime
      p.freeBasePerf = performance.now()
      return video.currentTime
    }
    return p.freeBaseMedia + Math.max(0, (performance.now() - p.freeBasePerf) / 1000)
  }
  p.currentMediaTime = currentMediaTime

  function recycleVideoBuf (buf) {
    if (buf && buf.byteLength > 0) {
      try { worker.postMessage({ cmd: 'recycleVideo', buf }, [buf]) } catch {}
    }
  }
  function releaseFrame (f) {
    if (!f) return
    if (f.hwFrame) {
      try { f.hwFrame.close() } catch {}
      f.hwFrame = null
      try { worker.postMessage({ cmd: 'releaseHwFrame', seq: f.seq }) } catch {}
    }
    if (f.buf) { recycleVideoBuf(f.buf); f.buf = null }
  }
  p.releaseFrame = releaseFrame
  function effectiveHidden () {
    return document.visibilityState !== 'visible' || Boolean(p.windowOccluded)
  }
  function ensureFallbackAudio () {
    if (p.audioCtx) return
    const res = makeAudio(48000, true, true)
    p.audioCtx = res.audioCtx
    p.gainNode = res.gainNode
    bindAudioContextEvents(p.audioCtx)
  }
  function syncWorkerClock (timeSecs, playing, extra = null) {
    const pf = performance.now()
    const nowForBuf = (typeof timeSecs === 'number' && Number.isFinite(timeSecs)) ? timeSecs : p.freeBaseMedia
    const active = mseActiveRange(nowForBuf)
    const vRange = mseVideoActiveRange(nowForBuf)
    const b0 = vRange.b0 >= 0 ? vRange.b0 : active.b0
    const bEnd = active.bEnd
    const mseStalled = Boolean(p.useMse && p.lastMseAdvanceWall && (pf - p.lastMseAdvanceWall) > 650)
    const canHardSync = Boolean(!p.useMseAudio && p.audioStarted && !video.seeking && (p.lastHardSync === 0 || (pf - p.lastHardSync) > 1200))
    const audioAhead = queuedAudioAheadSec()
    try {
      worker.postMessage({
        cmd: 'clock',
        time: timeSecs,
        wallMs: nowWallMs(),
        playing,
        hidden: effectiveHidden(),
        vt: p.useMse ? video.currentTime : undefined,
        b0,
        bEnd,
        readyState: p.useMse ? video.readyState : 0,
        mseStalled,
        canHardSync,
        duration: p.duration || 0,
        primed: Boolean(p.primed),
        rebuffering: Boolean(p.rebuffering),
        mseBufferedAhead: p.useMse ? mseBufferedAhead(nowForBuf) : 0,
        audioQueuedAhead: audioAhead,
        ...(p.useMseAudio ? { setAudioQueued: audioAhead } : {}),
        ...extra
      })
    } catch {}
  }
  p.syncWorkerClock = syncWorkerClock
  function bindAudioContextEvents (ctx) {
    if (!ctx) return
    ctx.onstatechange = () => {
      if (player !== p || p.audioCtx !== ctx) return
      if (ctx.state === 'running') {
        clearTimeout(p.audioUnlockTimer)
        p.audioUnlockTimer = 0
        hideAudioUnlockPrompt()
        if (!p.paused && !p.rebuffering && !p.audioResuming && !p.primingAudioFlush) {
          if (p.primed && p.pendingAudio.length > 0) {
            const batch = p.pendingAudio.splice(0, p.pendingAudio.length)
            for (const chunk of batch) scheduleAudioChunk(chunk)
          }
          const now = currentMediaTime()
          p.audioBaseMedia = now
          p.audioBaseCtx = ctx.currentTime
          syncWorkerClock(now, true)
        }
      }
    }
  }
  bindAudioContextEvents(p.audioCtx)
  function recycleAudioBuf (m) {
    if (m?.buf?.byteLength) {
      try { worker.postMessage({ cmd: 'recycleAudio', buf: m.buf }, [m.buf]) } catch {}
    }
  }
  function scheduleAudioChunk (m) {
    if (m.samples > 0 && m.rate > 0) {
      const hasActivation = Boolean(navigator.userActivation?.isActive)
      if (trySwitchAudioContext(p, m.rate, r => makeAudio(r, false), hasActivation)) {
        p.audioCreatedAt = performance.now()
        p.nextAudioFrame = 0
        p.nextAudioCtxTime = 0
        p.audioGenGain = null
        p.audioResampler = createAudioResampler()
        bindAudioContextEvents(p.audioCtx)
      }
    }
    if (!p.audioCtx || !p.gainNode || m.samples <= 0) {
      recycleAudioBuf(m)
      return
    }
    if (p.rebuffering || p.audioResuming) {
      if (p.pendingAudio.length >= 64) {
        const dropped = p.pendingAudio.shift()
        if (dropped) {
          p.consumedAudioSec += (dropped.samples || 0) / (dropped.rate || 48000)
          recycleAudioBuf(dropped)
        }
      }
      p.pendingAudio.push(m)
      return
    }
    const mode = classifyAudioContextForChunk(p.audioCtx, p.paused, p.rebuffering)
    if (mode !== 'schedule') {
      if (mode === 'blocked') {
        p.audioCtx.resume?.().catch(() => {})
        const ageMs = performance.now() - (p.audioCreatedAt || 0)
        if (p.audioCtx.state === 'suspended' && ageMs < 450 && p.pendingAudio.length < 16) {
          p.pendingAudio.push(m)
          if (!p.audioUnlockTimer) {
            p.audioUnlockTimer = setTimeout(() => {
              p.audioUnlockTimer = 0
              if (player === p && !p.paused && !p.rebuffering && p.audioCtx && p.audioCtx.state !== 'running') {
                showAudioUnlockPrompt()
              }
            }, Math.max(20, 450 - ageMs))
          }
          return
        }
        recycleAudioBuf(m)
        p.consumedAudioSec += m.samples / (m.rate || 48000)
        if (ageMs >= 450) {
          showAudioUnlockPrompt()
        } else if (!p.audioUnlockTimer) {
          p.audioUnlockTimer = setTimeout(() => {
            p.audioUnlockTimer = 0
            if (player === p && !p.paused && !p.rebuffering && p.audioCtx && p.audioCtx.state !== 'running') {
              showAudioUnlockPrompt()
            }
          }, Math.max(20, 450 - ageMs))
        }
        return
      }
      recycleAudioBuf(m)
      return
    }
    if (!p.paused && !p.rebuffering) hideAudioUnlockPrompt()
    const f32 = new Float32Array(m.buf, 0, m.samples * 2)
    const ab = createDecodedAudioBuffer(p.audioCtx, f32, m.samples, m.rate, p.audioResampler)
    recycleAudioBuf(m)
    if (!ab) return
    if (p.useMse) {
      const endPts = m.pts + ab.duration
      if (endPts > p.lastAudioPts) p.lastAudioPts = endPts
      p.audioRing.push({ pts: m.pts, endPts, buf: ab })
      const ringFloor = currentMediaTime() - 30
      while (p.audioRing.length > 1 && (p.audioRing[0].endPts < ringFloor || (p.lastAudioPts - p.audioRing[0].pts) > 30)) {
        p.audioRing.shift()
      }
    }
    const ctxRate = p.audioCtx.sampleRate || ab.sampleRate || 48000
    const outSamples = ab.length
    const nowCtx = p.audioCtx.currentTime
    const copyBuf = () => {
      if (!p.useMse || typeof p.audioCtx.createBuffer !== 'function') return ab
      const c = p.audioCtx.createBuffer(ab.numberOfChannels || 2, ab.length, ab.sampleRate || ctxRate)
      for (let k = 0; k < c.numberOfChannels; k++) c.getChannelData(k).set(ab.getChannelData(k))
      return c
    }
    let playBuf = ab
    let startCtx = 0
    if (p.nextAudioFrame > 0 && p.nextAudioCtxTime > nowCtx - 0.004) {
      let isMicroGap = false
      if (p.nextAudioCtxTime < nowCtx + 0.012) {
        p.nextAudioFrame = Math.round((nowCtx + 0.02) * ctxRate)
        isMicroGap = true
      }
      startCtx = p.nextAudioFrame / ctxRate
      if (isMicroGap && ab.getChannelData) {
        playBuf = copyBuf()
        applyEdgeFade(playBuf.getChannelData(0), playBuf.getChannelData(1), playBuf.sampleRate || ctxRate, true)
      }
    } else {
      const isUnderrun = Boolean(p.audioNodes.length > 0 || p.hasPlayedAudioOnce)
      const leadIn = (!isUnderrun && p.seekAudioPrime) ? 0.015 : 0.035
      p.seekAudioPrime = false
      startCtx = nowCtx + leadIn
      p.nextAudioFrame = Math.round(startCtx * ctxRate)
      startCtx = p.nextAudioFrame / ctxRate
      if (isUnderrun && ab.getChannelData) {
        playBuf = copyBuf()
        applyEdgeFade(playBuf.getChannelData(0), playBuf.getChannelData(1), playBuf.sampleRate || ctxRate, true)
      }
    }
    p.nextAudioFrame += outSamples
    p.nextAudioCtxTime = p.nextAudioFrame / ctxRate
    p.hasPlayedAudioOnce = true
    const node = p.audioCtx.createBufferSource()
    node.buffer = playBuf
    node.connect(ensureAudioGenGain(p) || p.gainNode)
    armAudioUnderrunGuard(p, nowCtx, p.nextAudioCtxTime, startCtx)
    if (!p.audioStarted || (p.audioNodes.length === 0 && !p.rebuffering)) {
      p.audioStarted = true
      p.audioBaseMedia = m.pts
      p.audioBaseCtx = startCtx
    }
    const rec = { node, startCtx, endCtx: p.nextAudioCtxTime, pts: m.pts, dur: ab.duration }
    p.audioNodes.push(rec)
    node.onended = () => {
      const idx = p.audioNodes.indexOf(rec)
      if (idx !== -1) p.audioNodes.splice(idx, 1)
      if (player === p) p.consumedAudioSec += rec.dur
    }
    node.start(startCtx)
  }

  function pendingAudioSec () {
    let s = 0
    for (const m of p.pendingAudio) s += m.samples / (m.rate || 48000)
    return s
  }
  p.scheduleAudioChunk = scheduleAudioChunk
  function mseAudioBufferedAhead (atTime) {
    if (!p.audioSb) return 0
    let best = 0
    for (let i = 0; i < p.audioSb.buffered.length; i++) {
      const bs = p.audioSb.buffered.start(i), be = p.audioSb.buffered.end(i)
      if (atTime + 0.35 >= bs && atTime <= be + 0.05) {
        best = Math.max(best, be - Math.max(atTime, bs))
      }
    }
    return best
  }
  function queuedAudioAheadSec () {
    if (p.useMseAudio && p.audioStream >= 0) {
      return mseAudioBufferedAhead(video.currentTime > 0 ? video.currentTime : p.freeBaseMedia)
    }
    const queued = (p.audioCtx && p.audioNodes.length > 0)
      ? Math.max(0, p.audioNodes[p.audioNodes.length - 1].endCtx - p.audioCtx.currentTime)
      : 0
    const pend = pendingAudioSec()
    if (p.rebuffering && p.useMse && p.audioRing.length > 0) {
      const vt = video.currentTime > 0 ? video.currentTime : p.freeBaseMedia
      const ringAhead = Math.max(0, p.audioRing[p.audioRing.length - 1].endPts - vt)
      return Math.max(queued + pend, ringAhead)
    }
    return queued + pend
  }
  function mseBufferedAhead (atTime) {
    if (!p.sb) return 0
    let best = 0
    for (let i = 0; i < p.sb.buffered.length; i++) {
      const bs = p.sb.buffered.start(i), be = p.sb.buffered.end(i)
      if (atTime + 0.35 >= bs && atTime <= be + 0.05) {
        best = Math.max(best, be - Math.max(atTime, bs))
      }
    }
    if (p.useMseAudio && p.audioStream >= 0 && p.audioSb) {
      return Math.min(best, mseAudioBufferedAhead(atTime))
    }
    return best
  }
  p.mseBufferedAhead = mseBufferedAhead
  function mseActiveRange (atTime) {
    if (!p.useMse) return { b0: -1, bEnd: -1 }
    const buf = video.buffered
    if (buf && buf.length > 0) {
      for (let i = 0; i < buf.length; i++) {
        const bs = buf.start(i), be = buf.end(i)
        if (atTime + 0.35 >= bs && atTime <= be + 0.35) return { b0: bs, bEnd: be }
      }
      if (typeof p.mseNewStart === 'number' && typeof p.mseNewEnd === 'number') {
        for (let i = 0; i < buf.length; i++) {
          const bs = buf.start(i), be = buf.end(i)
          if (be >= p.mseNewStart - 0.15 && bs <= p.mseNewEnd + 0.15) return { b0: bs, bEnd: be }
        }
        return { b0: p.mseNewStart, bEnd: p.mseNewEnd }
      }
      if (!p.staleMseRange) {
        return { b0: buf.start(0), bEnd: buf.end(buf.length - 1) }
      }
      return { b0: -1, bEnd: -1 }
    }
    if (typeof p.mseNewStart === 'number' && typeof p.mseNewEnd === 'number') {
      return { b0: p.mseNewStart, bEnd: p.mseNewEnd }
    }
    return { b0: -1, bEnd: -1 }
  }
  function mseVideoActiveRange (atTime) {
    if (!p.useMse) return { b0: -1, bEnd: -1 }
    const buf = p.sb?.buffered
    if (buf && buf.length > 0) {
      for (let i = 0; i < buf.length; i++) {
        const bs = buf.start(i), be = buf.end(i)
        if (atTime + 0.35 >= bs && atTime <= be + 0.35) return { b0: bs, bEnd: be }
      }
      if (typeof p.mseNewStart === 'number' && typeof p.mseNewEnd === 'number') {
        for (let i = 0; i < buf.length; i++) {
          const bs = buf.start(i), be = buf.end(i)
          if (be >= p.mseNewStart - 0.15 && bs <= p.mseNewEnd + 0.15) return { b0: bs, bEnd: be }
        }
        return { b0: p.mseNewStart, bEnd: p.mseNewEnd }
      }
      if (!p.staleMseRange) {
        return { b0: buf.start(0), bEnd: buf.end(buf.length - 1) }
      }
      return { b0: -1, bEnd: -1 }
    }
    if (typeof p.mseNewStart === 'number' && typeof p.mseNewEnd === 'number') {
      return { b0: p.mseNewStart, bEnd: p.mseNewEnd }
    }
    return { b0: -1, bEnd: -1 }
  }
  function computeRebufferExitSec (st) {
    const dur = st.duration || st.manifest?.duration || 0
    const base = dur >= 120 ? 0.65 : 0.3
    const totalBytes = st.entry?.size || 0
    const mediaBps = (totalBytes > 0 && dur > 0) ? (totalBytes / dur) : 0
    const netBps = st.measuredNetBps > 0 ? st.measuredNetBps : 0
    const rttSec = st.measuredSrttMs > 0 ? (st.measuredSrttMs / 1000) : 0
    const streak = Math.max(1, st.rebufStreak || 1)
    const pressure = (mediaBps > 0 && netBps > 0) ? (mediaBps / netBps) : (mediaBps >= 3_000_000 ? 1.0 : 0)
    let target = base
    if (pressure > 0.35 || rttSec >= 0.15 || streak > 1) {
      const cushion = Math.min(5.0, Math.max(base, base + Math.max(0, pressure - 0.35) * 2.5 + rttSec * 2))
      target = Math.min(8.0, cushion * Math.pow(1.4, Math.min(streak - 1, 3)))
    }
    const now = st.freeBaseMedia || 0
    const rem = dur > 0 ? Math.max(0.25, dur - now - 0.5) : 8.0
    return Math.min(target, rem, 10.0)
  }
  function enterRebuffer () {
    if (p.rebuffering || !p.primed || p.paused || p.seeking || p.eof || !p.useMse) return
    p.rebuffering = true
    p.rebufStreak = (p.rebufStreak || 0) + 1
    p.lastRebufCheckWall = performance.now()
    const hold = video.currentTime > 0 ? video.currentTime : p.freeBaseMedia
    p.freeBaseMedia = hold
    p.freeBasePerf = performance.now()
    video.pause()
    if (!p.useMseAudio) rampAndSuspendAudio(p)
    syncWorkerClock(hold, !p.paused)
    showStatus('Buffering…')
    if (!p.workerPrefetch) pumpPrefetch(p)
  }
  function maybeExitRebuffer () {
    if (!p.rebuffering || player !== p) return
    syncWorkerClock(p.freeBaseMedia, !p.paused)
  }
  function resyncAudioToVideo (targetSecs) {
    if (!p.useMse || p.audioStream < 0 || !p.audioCtx || !p.gainNode || p.audioRing.length === 0) return false
    const first = p.audioRing[0]
    const last = p.audioRing[p.audioRing.length - 1]
    if (targetSecs < first.pts - 0.1 || targetSecs > last.endPts - 0.05) return false
    const dstGain = typeof rotateAudioGenGain === 'function' ? rotateAudioGenGain(p, true) : null
    if (!dstGain) {
      for (const s of p.audioNodes) { try { s.node.stop(); s.node.disconnect() } catch {} }
      p.audioNodes.length = 0
    }
    p.nextAudioFrame = 0
    p.nextAudioCtxTime = 0
    const ctxRate = p.audioCtx.sampleRate || 48000
    const nowCtx = p.audioCtx.currentTime
    let cursorFrame = Math.round((nowCtx + 0.02) * ctxRate)
    let firstStartCtx = cursorFrame / ctxRate
    let scheduledAny = false
    for (const seg of p.audioRing) {
      if (seg.endPts <= targetSecs + 0.005) continue
      const bufRate = seg.buf.sampleRate || ctxRate
      const offSamples = Math.round(Math.max(0, targetSecs - seg.pts) * bufRate)
      const off = offSamples / bufRate
      const rem = seg.buf.duration - off
      if (rem <= 0.004) continue
      const startCtx = cursorFrame / ctxRate
      const remFrames = Math.max(1, Math.round(rem * ctxRate))
      const node = p.audioCtx.createBufferSource()
      node.buffer = seg.buf
      node.connect(dstGain || ensureAudioGenGain(p) || p.gainNode)
      cursorFrame += remFrames
      const endCtx = cursorFrame / ctxRate
      const rec = { node, startCtx, endCtx, pts: seg.pts + off, dur: rem }
      p.audioNodes.push(rec)
      node.onended = () => {
        const idx = p.audioNodes.indexOf(rec)
        if (idx !== -1) p.audioNodes.splice(idx, 1)
        if (player === p) p.consumedAudioSec += rec.dur
      }
      node.start(startCtx, off)
      if (!scheduledAny) {
        firstStartCtx = startCtx
        p.audioStarted = true
        p.audioBaseMedia = seg.pts + off
        p.audioBaseCtx = startCtx
        scheduledAny = true
      }
    }
    if (!scheduledAny) return false
    if (dstGain && dstGain !== p.gainNode && typeof dstGain.gain?.linearRampToValueAtTime === 'function') {
      try {
        dstGain.gain.cancelScheduledValues?.(nowCtx)
        dstGain.gain.setValueAtTime(0, nowCtx)
        dstGain.gain.setValueAtTime(0, firstStartCtx)
        dstGain.gain.linearRampToValueAtTime(1, firstStartCtx + 0.008)
        p.audioRecoverEnd = firstStartCtx + 0.008
      } catch {}
    }
    p.nextAudioFrame = cursorFrame
    p.nextAudioCtxTime = cursorFrame / ctxRate
    armAudioUnderrunGuard(p, nowCtx, p.nextAudioCtxTime, firstStartCtx)
    p.freeBaseMedia = targetSecs
    p.freeBasePerf = performance.now()
    return true
  }
  function enforceMseAvSync () {
    if (!p.useMse || p.useMseAudio || !p.primed || p.paused || p.rebuffering || p.eof || video.seeking) return
    if (document.hidden || effectiveHidden() || video.paused) return
    if (typeof document.hasFocus === 'function' && !document.hasFocus()) return
    if (p.audioStream < 0 || !p.audioStarted || !p.audioCtx || p.audioCtx.state !== 'running') return
    const vt = video.currentTime
    const aClock = currentMediaTime()
    if (!Number.isFinite(vt) || !Number.isFinite(aClock)) return
    const drift = aClock - vt
    const { b0, bEnd } = mseActiveRange(vt)
    const vAhead = (bEnd > vt) ? (bEnd - vt) : 0
    const pf = performance.now()
    if ((pf - (p.primedAt || 0)) > 1500 && video.readyState <= 2 && vAhead < 0.12 && drift > 0.45) {
      enterRebuffer()
      return
    }
    if (Math.abs(drift) > 0.35 && bEnd > 0 && aClock >= b0 && aClock <= bEnd - 0.5 && (pf - (p.lastHardSync || 0)) > 1200) {
      p.lastHardSync = pf
      p.lastMseTime = aClock
      p.lastMseAdvanceWall = pf
      try { video.currentTime = aClock } catch {}
      if (Math.abs(video.playbackRate - 1) > 0.005) video.playbackRate = 1
      if (video.paused) video.play().catch(() => {})
      return
    }
    if (drift < -0.35 && (pf - (p.lastAudioResyncWall || 0)) > 1200) {
      if (resyncAudioToVideo(vt)) {
        p.lastAudioResyncWall = pf
        if (Math.abs(video.playbackRate - 1) > 0.005) video.playbackRate = 1
        return
      }
    }
    // Preserve native 1.000x 24p cadence within ±120 ms; only apply a gentle 1.02/0.98 nudge
    // outside ±120 ms, and never speed up a video element with <0.80 s buffered ahead.
    const desiredRate = (drift > 0.12 && vAhead >= 0.8) ? 1.02 : drift < -0.12 ? 0.98 : Math.abs(drift) < 0.06 ? 1 : (video.playbackRate > 1 && vAhead < 0.5 ? 1 : video.playbackRate)
    if (Math.abs(video.playbackRate - desiredRate) > 0.005) {
      video.playbackRate = desiredRate
    }
  }
  function applyRebufferExit (snapTo) {
    if (!p.rebuffering || player !== p) return
    p.rebuffering = false
    p.rebufLastExitWall = performance.now()
    hideStatus()
    p.freeBasePerf = performance.now()
    p.lastMseAdvanceWall = p.freeBasePerf
    if (typeof snapTo === 'number' && snapTo >= 0) {
      try { video.currentTime = snapTo; p.freeBaseMedia = snapTo; p.lastMseTime = snapTo } catch {}
    }
    const resumeAt = (p.useMse && video.currentTime > 0) ? video.currentTime : p.freeBaseMedia
    if (!p.paused) {
      if (!p.useMseAudio && p.audioCtx) {
        const gg = p.audioGenGain
        if (gg && gg !== p.gainNode && gg.gain && typeof gg.gain.setValueAtTime === 'function') {
          try {
            const nowC = p.audioCtx.currentTime
            if (typeof gg.gain.cancelAndHoldAtTime === 'function') gg.gain.cancelAndHoldAtTime(nowC)
            else {
              gg.gain.cancelScheduledValues?.(nowC)
              gg.gain.setValueAtTime(1, nowC)
            }
            if (typeof gg.gain.linearRampToValueAtTime === 'function') {
              gg.gain.linearRampToValueAtTime(1, nowC + 0.008)
              p.audioRecoverEnd = nowC + 0.008
            } else {
              gg.gain.setValueAtTime(1, nowC)
            }
          } catch {}
        }
        p.audioGuardStart = 0
        p.audioGuardEnd = 0
        let videoStarted = false
        const startVid = () => {
          if (videoStarted || player !== p || p.paused || p.rebuffering) return
          videoStarted = true
          video.play().catch(() => {})
        }
        const vidFallback = typeof setTimeout === 'function' ? setTimeout(startVid, 40) : 0
        resumeAndRampAudio(p, targetAudioVolume(), () => {
          clearTimeout(vidFallback)
          startVid()
          if (player === p && !p.paused && !p.rebuffering) {
            const curA = p.audioStarted ? (p.audioBaseMedia + (p.audioCtx.currentTime - p.audioBaseCtx)) : resumeAt
            if (p.audioNodes.length === 0 && resyncAudioToVideo(Math.max(resumeAt, curA))) {
              const tail = p.pendingAudio.splice(0, p.pendingAudio.length)
              for (const chunk of tail) {
                if ((chunk.pts || 0) >= p.lastAudioPts - 0.02) scheduleAudioChunk(chunk)
                else recycleAudioBuf(chunk)
              }
            } else {
              if (p.useMse && p.audioNodes.length > 0 && Math.abs(curA - resumeAt) > 0.18) {
                const { b0, bEnd } = mseActiveRange(resumeAt)
                if (bEnd > 0 && curA >= b0 && curA <= bEnd - 0.15) {
                  try { video.currentTime = curA; p.lastMseTime = curA } catch {}
                }
              }
              if (p.audioNodes.length === 0) {
                p.audioBaseMedia = resumeAt
                p.audioBaseCtx = p.audioCtx.currentTime
              }
              const batch = p.pendingAudio.splice(0, p.pendingAudio.length)
              for (const chunk of batch) scheduleAudioChunk(chunk)
            }
            syncWorkerClock(currentMediaTime(), true)
          }
        })
      } else {
        video.play().catch(() => {})
      }
      syncWorkerClock(resumeAt, true)
    }
  }

  function tryPrime () {
    if (p.primed || !p.manifest) return
    const rules = p.manifest.rules
    const minSwFrames = rules?.minSwPrimeFrames ?? 2
    const totalBytes = p.entry?.size || 0
    const dur = p.duration || p.manifest?.duration || 0
    const mediaBps = (totalBytes > 0 && dur > 0) ? (totalBytes / dur) : 0
    const netBps = p.measuredNetBps > 0 ? p.measuredNetBps : 8_000_000
    const pressure = mediaBps > 0 ? (mediaBps / netBps) : 0
    const baseAudioSec = rules?.minAudioPrimeSec ?? 0.01
    const minAudioSec = pressure > 0.2
      ? Math.min(0.35, Math.max(baseAudioSec, pressure * 0.3))
      : baseAudioSec
    const mseReadyWaitMs = p.mseReadyAt ? (performance.now() - p.mseReadyAt) : 0
    const mseDecReady = p.mseReady && (video.readyState >= 3 || (video.readyState >= 2 && mseReadyWaitMs >= 120))
    if (p.useMse && p.mseReady && video.readyState === 2 && !p.mseDecodeReadyTimer && !p.eof) {
      p.mseDecodeReadyTimer = setTimeout(() => {
        p.mseDecodeReadyTimer = 0
        if (player === p && !p.primed) tryPrime()
      }, 125)
    }
    const vReady = p.videoStream < 0 || (p.useMse ? mseDecReady : (p.workerGlPrimed || p.drawnFrames >= 1 || p.swFrames.length >= minSwFrames)) || p.eof
    const aReady = p.audioStream < 0 || (p.useMseAudio ? p.mseReady : pendingAudioSec() >= minAudioSec) || p.eof
    if (!vReady || !aReady) return
    if (p.mseDecodeReadyTimer) { clearTimeout(p.mseDecodeReadyTimer); p.mseDecodeReadyTimer = 0 }
    p.primed = true
    p.trackRevert = null
    p.primedAt = performance.now()
    hideStatus()
    p.freeBasePerf = p.primedAt
    p.lastMseAdvanceWall = p.primedAt
    const flushPrimedAudio = () => {
      p.primingAudioFlush = false
      if (player !== p || p.paused || p.rebuffering || p.useMseAudio) return
      const batch = p.pendingAudio.splice(0, p.pendingAudio.length)
      for (const chunk of batch) scheduleAudioChunk(chunk)
    }
    if (p.useMse && !p.paused) {
      p.lastMseTime = video.currentTime
      if (p.useMseAudio) {
        const playP = video.play()
        if (playP && typeof playP.catch === 'function') {
          playP.catch(err => {
            if (player === p && !p.paused && err?.name === 'NotAllowedError') showAudioUnlockPrompt(p)
          })
        }
      } else {
        p.primingAudioFlush = true
        let playP = null
        try { playP = video.play() } catch {}
        if (playP && typeof playP.then === 'function') {
          let flushed = false
          const once = () => { if (!flushed) { flushed = true; flushPrimedAudio() } }
          playP.then(once, once)
          if (typeof setTimeout === 'function') setTimeout(once, 80)
        } else {
          flushPrimedAudio()
        }
      }
    } else {
      flushPrimedAudio()
    }
    syncWorkerClock(currentMediaTime(), !p.paused)
    if (p.useMse && (p.staleMseRange || (p.sb && p.sb.buffered.length > 1))) drainMseQueue()
    if (p.useMseAudio && (p.staleMseAudioRange || (p.audioSb && p.audioSb.buffered.length > 1))) drainMseAudioQueue()
  }

  video.onloadeddata = () => { if (player === p) { $('pBackdrop')?.classList.remove('vis'); tryPrime() } }
  video.oncanplay = () => { if (player === p) { $('pBackdrop')?.classList.remove('vis'); tryPrime() } }
  video.onseeked = () => { if (player === p) tryPrime() }

  function canInstantInBufferSeek (targetSecs) {
    if (!p.useMse || !p.primed || p.rebuffering || !p.sb || p.ms?.readyState !== 'open' || p.sb.updating || p.pendingClearAll) return false
    let rangeEnd = -1
    for (let i = 0; i < p.sb.buffered.length; i++) {
      const bs = p.sb.buffered.start(i), be = p.sb.buffered.end(i)
      if (targetSecs >= bs && targetSecs <= be - 0.15) { rangeEnd = be; break }
    }
    if (rangeEnd < 0) return false
    if (p.audioStream >= 0) {
      if (p.useMseAudio) {
        if (!p.audioSb || p.audioSb.updating || p.pendingAudioClearAll) return false
        let aOk = false
        for (let i = 0; i < p.audioSb.buffered.length; i++) {
          const bs = p.audioSb.buffered.start(i), be = p.audioSb.buffered.end(i)
          if (targetSecs >= bs && be >= Math.min(targetSecs + 0.35, rangeEnd - 0.15)) { aOk = true; break }
        }
        return aOk
      }
      if (!p.audioCtx || p.audioRing.length === 0) return false
      const first = p.audioRing[0]
      const last = p.audioRing[p.audioRing.length - 1]
      if (targetSecs < first.pts - 0.06) return false
      if (last.endPts < Math.min(targetSecs + 0.35, rangeEnd - 0.15)) return false
      if (last.endPts < p.lastAudioPts - 0.5) return false
    }
    return true
  }
  p.canInstantInBufferSeek = canInstantInBufferSeek

  function tryInstantInBufferSeek (targetSecs) {
    if (!canInstantInBufferSeek(targetSecs)) return false
    if (p.useMseAudio) {
      p.freeBaseMedia = targetSecs
      p.freeBasePerf = performance.now()
      p.lastMseTime = targetSecs
      p.lastMseAdvanceWall = p.freeBasePerf
      try { video.currentTime = targetSecs } catch {}
      if (!p.paused && video.paused) video.play().catch(() => {})
      hideStatus()
      syncWorkerClock(targetSecs, !p.paused, { setAudioQueued: mseAudioBufferedAhead(targetSecs) })
      return true
    }
    const dstGain = typeof rotateAudioGenGain === 'function' ? rotateAudioGenGain(p, true) : null
    if (!dstGain) {
      for (const s of p.audioNodes) { try { s.node.stop(); s.node.disconnect() } catch {} }
      p.audioNodes.length = 0
    }
    p.pendingAudio.length = 0
    p.nextAudioFrame = 0
    p.nextAudioCtxTime = 0
    let newAudioQueued = 0
    if (p.audioStream >= 0 && p.audioCtx && p.gainNode) {
      const ctxRate = p.audioCtx.sampleRate || 48000
      const nowCtx = p.audioCtx.currentTime
      let cursorFrame = Math.round((nowCtx + 0.015) * ctxRate)
      let firstStartCtx = cursorFrame / ctxRate
      let scheduledAny = false
      for (const seg of p.audioRing) {
        if (seg.endPts <= targetSecs + 0.005) continue
        const bufRate = seg.buf.sampleRate || ctxRate
        const rawOff = Math.max(0, targetSecs - seg.pts)
        const offsetSamples = Math.round(rawOff * bufRate)
        const offsetInBuf = offsetSamples / bufRate
        const totalSamples = seg.buf.length || Math.round(seg.buf.duration * bufRate)
        const playSamples = totalSamples - offsetSamples
        const playDur = seg.buf.duration - offsetInBuf
        if (playDur <= 0.005 || playSamples <= 0) continue
        const node = p.audioCtx.createBufferSource()
        node.buffer = seg.buf
        node.connect(dstGain || p.gainNode)
        const startCtx = cursorFrame / ctxRate
        const stepFrames = bufRate === ctxRate ? playSamples : Math.round(playDur * ctxRate)
        cursorFrame += stepFrames
        if (!scheduledAny) { firstStartCtx = startCtx; scheduledAny = true }
        const rec = { node, startCtx, endCtx: cursorFrame / ctxRate, pts: seg.pts + offsetInBuf, dur: playDur }
        p.audioNodes.push(rec)
        node.onended = () => {
          const idx = p.audioNodes.indexOf(rec)
          if (idx !== -1) p.audioNodes.splice(idx, 1)
          if (player === p) p.consumedAudioSec += rec.dur
        }
        node.start(startCtx, offsetInBuf)
        newAudioQueued += playDur
      }
      p.nextAudioFrame = scheduledAny ? cursorFrame : 0
      p.nextAudioCtxTime = scheduledAny ? cursorFrame / ctxRate : 0
      if (scheduledAny && dstGain && dstGain !== p.gainNode && typeof dstGain.gain?.linearRampToValueAtTime === 'function') {
        try {
          dstGain.gain.cancelScheduledValues?.(nowCtx)
          dstGain.gain.setValueAtTime(0, nowCtx)
          dstGain.gain.setValueAtTime(0, firstStartCtx)
          dstGain.gain.linearRampToValueAtTime(1, firstStartCtx + 0.005)
        } catch {}
      }
      p.audioStarted = scheduledAny
      if (scheduledAny) p.hasPlayedAudioOnce = true
      p.audioBaseMedia = targetSecs
      p.audioBaseCtx = firstStartCtx
    }
    p.freeBaseMedia = targetSecs
    p.freeBasePerf = performance.now()
    p.lastMseTime = targetSecs
    p.lastMseAdvanceWall = p.freeBasePerf
    p.lastHardSync = p.freeBasePerf
    try { video.currentTime = targetSecs } catch {}
    if (!p.paused && video.paused) video.play().catch(() => {})
    hideStatus()
    syncWorkerClock(targetSecs, !p.paused, { setAudioQueued: newAudioQueued })
    return true
  }
  p.tryInstantInBufferSeek = tryInstantInBufferSeek

  function reuseOrSetupMse (startAt) {
    p.mseReusedSb = false
    p.mseSeekAppended = false
    p.msePaintedSeek = false
    p.msePaintedAt = 0
    if (p.msePrimeWaitTimer) { clearTimeout(p.msePrimeWaitTimer); p.msePrimeWaitTimer = 0 }
    p.mseNewStart = null
    p.mseNewEnd = null
    p.mseInFlightItem = null
    if (p.mseAudioQueue) p.mseAudioQueue.length = 0
    p.mseAudioSeekAppended = false
    p.mseAudioNewStart = null
    p.mseAudioNewEnd = null
    p.mseAudioInFlightItem = null
    const wantAudioSb = Boolean(p.useMseAudio && p.audioStream >= 0)
    const audioSbMatches = wantAudioSb === Boolean(p.audioSb)
    if (p.ms?.readyState === 'open' && p.sb && audioSbMatches) {
      try {
        video.pause()
        video.playbackRate = 1
        p.mseQueue.length = 0
        p.mseKeyframes = []
        p.mseReady = false
        p.mseStartAt = startAt
        p.pendingEvictTo = 0
        let abortedUpdating = false
        if (p.sb.updating) {
          p.sb.abort()
          abortedUpdating = true
        }
        if (p.audioSb && p.audioSb.updating) {
          p.audioSb.abort()
        }
        if (p.mseLazyClear) {
          p.pendingClearAll = false
          p.pendingAudioClearAll = false
          if (p.sb.buffered.length > 0) {
            p.staleMseRange = {
              start: p.sb.buffered.start(0),
              end: p.sb.buffered.end(p.sb.buffered.length - 1)
            }
          } else {
            p.staleMseRange = null
          }
          if (p.audioSb && p.audioSb.buffered.length > 0) {
            p.staleMseAudioRange = {
              start: p.audioSb.buffered.start(0),
              end: p.audioSb.buffered.end(p.audioSb.buffered.length - 1)
            }
          } else {
            p.staleMseAudioRange = null
          }
          p.mseReusedSb = !abortedUpdating && p.mseInitSentStream === p.videoStream
        } else {
          if (p.sb.buffered.length > 0) {
            const removeEnd = Math.max(p.duration || 0, p.sb.buffered.end(p.sb.buffered.length - 1) + 10)
            p.pendingClearAll = true
            p.sb.remove(0, removeEnd)
          } else {
            p.pendingClearAll = false
          }
          if (p.audioSb && p.audioSb.buffered.length > 0) {
            const removeEnd = Math.max(p.duration || 0, p.audioSb.buffered.end(p.audioSb.buffered.length - 1) + 10)
            p.pendingAudioClearAll = true
            p.audioSb.remove(0, removeEnd)
          } else {
            p.pendingAudioClearAll = false
          }
        }
        return
      } catch {
        p.pendingClearAll = false
        p.pendingAudioClearAll = false
        p.staleMseRange = null
        p.staleMseAudioRange = null
      }
    }
    setupMse(startAt)
  }

  function resetMediaOutputs (targetSecs) {
    rotateAudioGenGain(p, true)
    p.audioRing.length = 0
    p.lastAudioPts = 0
    p.pendingAudio.length = 0
    p.nextAudioFrame = 0
    p.nextAudioCtxTime = 0
    p.audioResampler = createAudioResampler()
    p.audioStarted = false
    p.hasPlayedAudioOnce = false
    p.seekAudioPrime = true
    p.primed = false
    p.primedAt = 0
    p.primingAudioFlush = false
    p.audioResuming = false
    p.audioRecoverEnd = 0
    if (p.rebufferDebounceTimer) { clearTimeout(p.rebufferDebounceTimer); p.rebufferDebounceTimer = 0 }
    if (p.mseDecodeReadyTimer) { clearTimeout(p.mseDecodeReadyTimer); p.mseDecodeReadyTimer = 0 }
    p.mseReadyAt = 0
    p.rebuffering = false
    p.rebufStreak = 0
    p.rebufLastExitWall = 0
    p.returnSyncPending = false
    p.audioBaseMedia = targetSecs
    p.freeBaseMedia = targetSecs
    p.freeBasePerf = performance.now()
    while (p.swFrames.length > 0) releaseFrame(p.swFrames.shift())
    p.videoCrop = null
    p.workerGlPrimed = false
    p.lastSwPts = null
    p.lastDrawWall = 0
    p.lastMseAdvanceWall = 0
    p.lastHardSync = 0
    p.mseSeekAppended = false
    p.msePaintedSeek = false
    p.msePaintedAt = 0
    if (p.msePrimeWaitTimer) { clearTimeout(p.msePrimeWaitTimer); p.msePrimeWaitTimer = 0 }
    p.mseNewStart = null
    p.mseNewEnd = null
    p.mseInFlightItem = null
    p.mseQuotaBackpressure = false
    p.lastClockSec = -1
    p.consumedVideoSec = 0
    p.consumedAudioSec = 0
    for (const c of p.subCues) { c.closed = true; try { c.bitmap?.close?.() } catch {} }
    p.subCues.length = 0
    p.lastSubBmp = null
    p.lastSubRect = null
    p.subBackfillPending = false
    $('pSubText').textContent = ''
    subCtx.clearRect(0, 0, subCanvas.width, subCanvas.height)
    if (subCanvas.style) subCanvas.style.visibility = 'hidden'
    if (p.useMse) reuseOrSetupMse(targetSecs)
  }
  p.resetMediaOutputs = resetMediaOutputs

  function finalizeMsePrimeIfReady () {
    if (!p.useMse || p.mseReady || !p.sb || p.ms?.readyState !== 'open' || p.sb.buffered.length === 0) return
    if (!p.mseSeekAppended) return
    const pickActiveRange = (sb, newStart, newEnd, staleRange) => {
      const hasNew = typeof newStart === 'number' && typeof newEnd === 'number'
      for (let i = 0; i < sb.buffered.length; i++) {
        const rs = sb.buffered.start(i)
        const re = sb.buffered.end(i)
        if (hasNew) {
          if (re < newStart - 0.15 || rs > newEnd + 0.15) continue
          const isPureStale = Boolean(
            staleRange &&
            rs >= staleRange.start - 0.05 &&
            re <= staleRange.end + 0.05 &&
            (newEnd > staleRange.end + 0.15 || newStart < staleRange.start - 0.15)
          )
          if (isPureStale) continue
          return { start: rs, end: re }
        }
        if (p.mseStartAt >= rs - 1.5 && p.mseStartAt <= re + 1.5) {
          const isPureStale = Boolean(
            staleRange &&
            rs >= staleRange.start - 0.05 &&
            re <= staleRange.end + 0.05 &&
            (p.mseStartAt < staleRange.start - 0.15 || p.mseStartAt > staleRange.end + 0.15)
          )
          if (isPureStale) continue
          return { start: rs, end: re }
        }
      }
      return null
    }
    const vRange = pickActiveRange(p.sb, p.mseNewStart, p.mseNewEnd, p.staleMseRange)
    if (!vRange) return
    const bStart = vRange.start
    const bEnd = vRange.end
    const baseMseLead = p.manifest?.rules?.minMsePrimeLeadSec ?? 0.04
    const eofDone = p.eof && !p.sb.updating && p.mseQueue.length === 0 && (!p.useMseAudio || (!p.audioSb?.updating && (!p.mseAudioQueue || p.mseAudioQueue.length === 0)))
    if (bEnd < p.mseStartAt + baseMseLead && !eofDone) return
    // Paint the seek/open target frame immediately when Seg 0 covers p.mseStartAt so visuals respond
    // on the first segment while the physical bitrate-vs-throughput runway builds before unpausing.
    const vSnap = Math.max(bStart, Math.min(p.mseStartAt, bEnd > bStart + 0.02 ? bEnd - 0.02 : bStart))
    if (!p.msePaintedSeek) {
      p.msePaintedSeek = true
      p.msePaintedAt = performance.now()
      video.currentTime = vSnap
      p.lastMseTime = vSnap
    }
    let jointStart = Math.max(bStart, p.mseStartAt)
    let jointEnd = bEnd
    if (p.useMseAudio && p.audioStream >= 0) {
      if (!p.audioSb || p.audioSb.buffered.length === 0 || !p.mseAudioSeekAppended) {
        if (!eofDone) return
      } else {
        const aRange = pickActiveRange(p.audioSb, p.mseAudioNewStart, p.mseAudioNewEnd, p.staleMseAudioRange)
        if (!aRange) {
          if (!eofDone) return
        } else {
          jointStart = Math.max(bStart, aRange.start, p.mseStartAt)
          jointEnd = Math.min(bEnd, aRange.end)
          // Align currentTime to the playable intersection of video + audio so Chromium MSE never
          // waits on a tiny leading audio offset (e.g. 20-50 ms MKV interleave skew after a seek).
          if (jointStart > video.currentTime + 0.005 && jointStart < jointEnd - 0.02) {
            video.currentTime = jointStart
            p.lastMseTime = jointStart
          }
        }
      }
    }
    const waitElapsed = p.msePaintedAt ? (performance.now() - p.msePaintedAt) : 0
    // Physical start gate: derive required pre-unpause runway from media bitrate vs measured link
    // throughput and RTT, eliminating file-size and duration magic thresholds.
    const totalBytes = p.entry?.size || 0
    const dur = p.duration || p.manifest?.duration || 0
    const mediaBps = (totalBytes > 0 && dur > 0) ? (totalBytes / dur) : 0
    const netBps = p.measuredNetBps > 0 ? p.measuredNetBps : 8_000_000
    const rttSec = p.measuredSrttMs > 0 ? (p.measuredSrttMs / 1000) : 0
    const pressure = mediaBps > 0 ? (mediaBps / netBps) : 0
    let targetLead = baseMseLead
    let capMs = 0
    if (pressure > 0.2 || rttSec >= 0.15) {
      const idealLead = Math.min(1.25, Math.max(baseMseLead, baseMseLead + pressure * 0.85 + rttSec * 2))
      capMs = Math.round(Math.max(400, idealLead * 1650))
      targetLead = waitElapsed >= capMs ? Math.max(baseMseLead, idealLead * 0.55) : idealLead
    }
    const anchorT = Math.min(jointStart, jointEnd)
    if (jointEnd >= anchorT + targetLead || eofDone) {
      if (p.msePrimeWaitTimer) { clearTimeout(p.msePrimeWaitTimer); p.msePrimeWaitTimer = 0 }
      p.mseReady = true
      p.mseReadyAt = performance.now()
      p.lastHardSync = 0
      tryPrime()
    } else if (capMs > 0 && !p.msePrimeWaitTimer) {
      const rem = Math.max(16, Math.round(capMs - waitElapsed + 5))
      p.msePrimeWaitTimer = setTimeout(() => {
        p.msePrimeWaitTimer = 0
        if (player === p) finalizeMsePrimeIfReady()
      }, rem)
    }
  }

  function setupMse (startAt) {
    video.pause()
    video.playbackRate = 1
    const vol = Number($('pVol').value) / 100
    video.volume = Math.max(0, Math.min(1, Number.isFinite(vol) ? vol : 1))
    video.muted = p.useMseAudio ? ($('pMuteBtn').dataset.muted === '1') : true
    p.mseQueue.length = 0
    if (p.mseAudioQueue) p.mseAudioQueue.length = 0
    p.mseKeyframes = []
    p.sb = null
    p.audioSb = null
    p.mseReady = false
    p.mseSeekAppended = false
    p.mseAudioSeekAppended = false
    p.msePaintedSeek = false
    p.msePaintedAt = 0
    if (p.msePrimeWaitTimer) { clearTimeout(p.msePrimeWaitTimer); p.msePrimeWaitTimer = 0 }
    p.mseNewStart = null
    p.mseNewEnd = null
    p.mseAudioNewStart = null
    p.mseAudioNewEnd = null
    p.mseInFlightItem = null
    p.mseAudioInFlightItem = null
    p.mseReusedSb = false
    p.mseInitSentStream = -1
    p.staleMseRange = null
    p.staleMseAudioRange = null
    p.pendingClearAll = false
    p.pendingAudioClearAll = false
    p.mseStartAt = startAt
    const MS = window.MediaSource || window.ManagedMediaSource
    if (!MS || !p.manifest?.mseType) {
      p.preOpenedMs = false
      if (p.msUrl) { try { URL.revokeObjectURL(p.msUrl) } catch {} p.msUrl = ''; p.ms = null }
      fallbackSw(startAt)
      return
    }
    const mime = p.manifest.mseType
    if (!MS.isTypeSupported(mime)) {
      p.preOpenedMs = false
      if (p.msUrl) { try { URL.revokeObjectURL(p.msUrl) } catch {} p.msUrl = ''; p.ms = null }
      fallbackSw(startAt)
      return
    }
    const attachSb = (ms) => {
      if (player !== p || p.ms !== ms) return
      try {
        const sb = ms.addSourceBuffer(mime)
        sb.mode = 'segments'
        p.sb = sb
        sb.addEventListener('updateend', () => {
          if (player !== p || p.sb !== sb || p.ms?.readyState !== 'open') return
          if (p.pendingClearAll) p.pendingClearAll = false
          const doneItem = p.mseInFlightItem
          p.mseInFlightItem = null
          if (p.mseQuotaBackpressure && p.mseQueue.length < 8) p.mseQuotaBackpressure = false
          if (doneItem && doneItem.type === 'mseSeg' && doneItem.seq === p.seq) {
            p.mseSeekAppended = true
            if (typeof doneItem.start === 'number' && Number.isFinite(doneItem.start)) {
              p.mseNewStart = p.mseNewStart === null ? doneItem.start : Math.min(p.mseNewStart, doneItem.start)
            }
            if (typeof doneItem.end === 'number' && Number.isFinite(doneItem.end)) {
              p.mseNewEnd = p.mseNewEnd === null ? doneItem.end : Math.max(p.mseNewEnd, doneItem.end)
            }
          }
          if (
            doneItem &&
            doneItem.type === 'mseSeg' &&
            !doneItem.merged &&
            doneItem.buf instanceof ArrayBuffer &&
            doneItem.buf.byteLength > 0 &&
            doneItem.buf.byteLength <= 6 * 1024 * 1024
          ) {
            const recycleBuf = doneItem.buf
            doneItem.buf = null
            try {
              worker.postMessage({ cmd: 'recycleMse', buf: recycleBuf }, [recycleBuf])
            } catch (err) {
              console.debug('recycleMse failed:', err)
            }
          }
          if (p.rebufferDebounceTimer && mseBufferedAhead(video.currentTime > 0 ? video.currentTime : currentMediaTime()) >= 0.12) {
            clearTimeout(p.rebufferDebounceTimer)
            p.rebufferDebounceTimer = 0
          }
          finalizeMsePrimeIfReady()
          maybeExitRebuffer()
          drainMseQueue()
          if (p.pendingReturnSnap && !p.sb.updating && p.mseQueue.length === 0) {
            p.pendingReturnSnap = false
            resyncOnReturn()
          }
        })
        drainMseQueue()
        if (p.useMseAudio && p.audioStream >= 0) {
          try {
            const asb = ms.addSourceBuffer('audio/mp4; codecs="flac"')
            asb.mode = 'segments'
            p.audioSb = asb
            asb.addEventListener('updateend', () => {
              if (player !== p || p.audioSb !== asb || p.ms?.readyState !== 'open') return
              if (p.pendingAudioClearAll) p.pendingAudioClearAll = false
              const doneItem = p.mseAudioInFlightItem
              p.mseAudioInFlightItem = null
              if (doneItem && doneItem.type === 'mseAudioSeg' && doneItem.seq === p.seq) {
                p.mseAudioSeekAppended = true
                if (typeof doneItem.start === 'number' && Number.isFinite(doneItem.start)) {
                  p.mseAudioNewStart = p.mseAudioNewStart === null ? doneItem.start : Math.min(p.mseAudioNewStart, doneItem.start)
                }
                if (typeof doneItem.end === 'number' && Number.isFinite(doneItem.end)) {
                  p.mseAudioNewEnd = p.mseAudioNewEnd === null ? doneItem.end : Math.max(p.mseAudioNewEnd, doneItem.end)
                }
              }
              if (p.rebufferDebounceTimer && mseBufferedAhead(video.currentTime > 0 ? video.currentTime : currentMediaTime()) >= 0.12) {
                clearTimeout(p.rebufferDebounceTimer)
                p.rebufferDebounceTimer = 0
              }
              finalizeMsePrimeIfReady()
              maybeExitRebuffer()
              drainMseAudioQueue()
            })
            drainMseAudioQueue()
          } catch {
            p.useMseAudio = false
            p.audioSb = null
            video.muted = true
            ensureFallbackAudio()
            seekTo(currentMediaTime(), { forceFull: true })
          }
        }
      } catch {
        recoverMse(currentMediaTime())
      }
    }
    if (p.preOpenedMs && p.ms && p.msUrl && (p.ms.readyState === 'open' || p.ms.readyState === 'closed')) {
      p.preOpenedMs = false
      const ms = p.ms
      if (ms.readyState === 'open') attachSb(ms)
      else ms.addEventListener('sourceopen', () => attachSb(ms), { once: true })
      return
    }
    p.preOpenedMs = false
    if (p.msUrl) { try { URL.revokeObjectURL(p.msUrl) } catch {} p.msUrl = '' }
    const ms = new MS()
    p.ms = ms
    p.msUrl = URL.createObjectURL(ms)
    video.style.display = 'block'
    canvas.style.display = 'none'
    glCanvas.style.display = 'none'
    video.src = p.msUrl
    ms.addEventListener('sourceopen', () => attachSb(ms), { once: true })
  }

  function takeMseBatch (queue, segType, seq, maxBytes, allowBatch) {
    let first = null
    while (queue.length > 0) {
      const cand = queue.shift()
      if (!cand || (cand.seq && cand.seq !== seq)) continue
      first = cand
      break
    }
    if (!first) return null
    if (!allowBatch || !first.buf || first.type !== segType || queue.length === 0) {
      return { item: first, batch: [first] }
    }
    const getByteLen = (it) => {
      if (typeof it.byteLen === 'number') return it.byteLen
      if (it.buf) return it.buf.byteLength || 0
      return 0
    }
    const batch = [first]
    let totalBytes = getByteLen(first)
    let curEnd = typeof first.end === 'number' && Number.isFinite(first.end) ? first.end : null
    while (queue.length > 0) {
      const nxt = queue[0]
      if (!nxt || !nxt.buf || nxt.type !== segType) break
      if (nxt.seq && nxt.seq !== first.seq) break
      const nxtBytes = getByteLen(nxt)
      if (nxtBytes <= 0 || totalBytes + nxtBytes > maxBytes) break
      if (curEnd !== null && typeof nxt.start === 'number' && Number.isFinite(nxt.start) && Math.abs(nxt.start - curEnd) > 0.15) {
        break
      }
      queue.shift()
      batch.push(nxt)
      totalBytes += nxtBytes
      if (typeof nxt.end === 'number' && Number.isFinite(nxt.end)) curEnd = nxt.end
    }
    if (batch.length === 1) return { item: first, batch }
    const merged = new Uint8Array(totalBytes)
    let off = 0
    for (let i = 0; i < batch.length; i++) {
      const len = getByteLen(batch[i])
      const view = batch[i].buf instanceof Uint8Array
        ? batch[i].buf.subarray(0, len)
        : new Uint8Array(batch[i].buf, 0, len)
      merged.set(view, off)
      off += view.byteLength
    }
    const last = batch[batch.length - 1]
    return {
      item: {
        type: segType,
        seq: first.seq,
        start: first.start,
        end: last.end,
        buf: merged.buffer,
        byteLen: totalBytes,
        merged: true,
        retries: first.retries || 0
      },
      batch
    }
  }

  function safeMseEvictCut (now, keepBehind) {
    if (!p.sb || p.sb.buffered.length === 0) return 0
    const b0 = p.sb.buffered.start(0)
    const bEnd = p.sb.buffered.end(p.sb.buffered.length - 1)
    const maxSafe = (typeof p.rustMaxEvictCap === 'number' && p.rustMaxEvictCap > 0) ? p.rustMaxEvictCap : (now - Math.max(keepBehind, 10))
    const cut = Math.min(bEnd - 0.5, now - keepBehind, maxSafe)
    return cut > b0 + 0.2 ? cut : 0
  }
  p.safeMseEvictCut = safeMseEvictCut

  function applyMseEvict (cut) {
    if (!p.sb || p.ms?.readyState !== 'open' || p.sb.updating || p.sb.buffered.length === 0 || !(cut > 0)) return false
    const b0 = p.sb.buffered.start(0)
    const bEnd = p.sb.buffered.end(p.sb.buffered.length - 1)
    if (cut <= b0 + 0.2) return false
    const now = p.primed ? currentMediaTime() : p.mseStartAt
    if (video.currentTime < cut + 0.5) {
      try { video.currentTime = Math.min(Math.max(b0, bEnd - 0.25), Math.max(cut + 0.5, now - 0.5)) } catch {}
    }
    try { p.sb.remove(0, cut); return true } catch { return false }
  }

  function removeDisjointMseRange (now) {
    if (!p.sb || p.ms?.readyState !== 'open' || p.sb.updating || p.sb.buffered.length <= 1) return false
    let best = null
    for (let i = 0; i < p.sb.buffered.length; i++) {
      const bs = p.sb.buffered.start(i), be = p.sb.buffered.end(i)
      if (be < now - 2 || bs > now + 6) {
        const span = be - bs
        if (!best || span > best.span) best = { bs, be, span }
      }
    }
    if (!best) return false
    try { p.sb.remove(best.bs, best.be); return true } catch { return false }
  }

  function clearStaleMseRangeIfSafe (force = false) {
    if (!p.sb || p.ms?.readyState !== 'open' || p.sb.updating) return false
    const now = p.primed ? currentMediaTime() : p.mseStartAt
    if (!force && (!p.primed || p.mseQueue.length > 0 || (mseBufferedAhead(now) < 2.0 && !p.eof))) return false
    if (p.staleMseRange) {
      const { start, end } = p.staleMseRange
      p.staleMseRange = null
      if (end <= now - 2 || start >= now + 6) {
        try { p.sb.remove(start, end); return true } catch {}
      } else if (start < now - 2) {
        try { p.sb.remove(start, now - 2); return true } catch {}
      }
    }
    return removeDisjointMseRange(now)
  }

  function drainMseQueue () {
    if (!p.sb || p.ms?.readyState !== 'open' || p.sb.updating || p.pendingClearAll) return
    if (p.pendingEvictTo > 0) {
      const cut = p.pendingEvictTo
      p.pendingEvictTo = 0
      if (applyMseEvict(cut)) return
    }
    if (p.primed && p.sb.buffered.length > 0 && typeof evictMseVideoRange === 'function') {
      if (evictMseVideoRange(currentMediaTime())) return
    }
    while (p.mseQueue.length > 0) {
      const taken = takeMseBatch(p.mseQueue, 'mseSeg', p.seq, 4 * 1024 * 1024, !p.mseQuotaBackpressure)
      if (!taken) break
      const { item, batch } = taken
      const rawBuf = (item && item.buf) ? item.buf : item
      let appendBuf = rawBuf
      if (
        rawBuf instanceof ArrayBuffer &&
        item &&
        typeof item.byteLen === 'number' &&
        item.byteLen >= 0 &&
        item.byteLen < rawBuf.byteLength
      ) {
        appendBuf = new Uint8Array(rawBuf, 0, item.byteLen)
      }
      try {
        p.mseInFlightItem = (item && item.buf) ? item : null
        p.sb.appendBuffer(appendBuf)
      } catch (err) {
        p.mseInFlightItem = null
        // High-bitrate 4K remuxes can brush SourceBuffer QuotaExceededError on bitrate spikes; ask Rust
        // (pt_ctrl_evict_cut / rustMaxEvictCap) for the keyframe-safe cutoff instead of removing activeKf.
        if (err?.name === 'QuotaExceededError') {
          let retries = 0
          const lead = batch[0]
          if (lead && lead.buf) {
            lead.retries = (lead.retries || 0) + 1
            retries = lead.retries
          } else {
            rawBuf.__retries = (rawBuf.__retries || 0) + 1
            retries = rawBuf.__retries
          }
          p.mseQuotaBackpressure = true
          if (p.staleMseRange || p.sb.buffered.length > 1) {
            p.mseQueue.unshift(...batch)
            if (clearStaleMseRangeIfSafe(true)) return
            p.mseQueue.splice(0, batch.length)
          }
          if (p.sb.buffered.length > 0 && retries <= 6) {
            const now = p.primed ? currentMediaTime() : p.mseStartAt
            const keepBehind = Math.max(1.5, 5 - retries)
            const b0 = p.sb.buffered.start(0)
            const bEnd = p.sb.buffered.end(p.sb.buffered.length - 1)
            p.worker?.postMessage({ cmd: 'evictCut', now, keepBehind, b0, bEnd })
            const cut = safeMseEvictCut(now, keepBehind)
            if (cut > 0) {
              p.mseQueue.unshift(...batch)
              if (applyMseEvict(cut)) return
              p.mseQueue.splice(0, batch.length)
            }
          }
          if (p.primed) {
            p.mseQueue.unshift(...batch)
            syncWorkerClock(currentMediaTime(), !p.paused, { cmd: 'consumed', videoSec: 0, audioSec: 0, credit: 0 })
            setTimeout(() => { if (player === p) drainMseQueue() }, 250)
            return
          }
        }
        recoverMse(currentMediaTime())
      }
      return
    }
    if (p.primed && (p.staleMseRange || p.sb.buffered.length > 1)) clearStaleMseRangeIfSafe()
  }
  p.drainMseQueue = drainMseQueue

  function evictMseVideoRange (now) {
    if (!p.sb || p.ms?.readyState !== 'open' || p.sb.updating || p.sb.buffered.length === 0) return false
    if (!Number.isFinite(now)) return false
    const dur = p.duration || p.manifest?.duration || 0
    const totalBytes = p.entry?.size || 0
    const mediaBps = (totalBytes > 0 && dur > 0) ? (totalBytes / dur) : 0
    const highBitrate = mediaBps >= 5_000_000
    const triggerSec = highBitrate ? 3.0 : 6.0
    const keepBehind = highBitrate ? 1.5 : 3.0
    const b0 = p.sb.buffered.start(0)
    if (now - b0 <= triggerSec) return false
    const cut = safeMseEvictCut(now, keepBehind)
    const safeCut = (typeof video !== 'undefined' && video && Number.isFinite(video.currentTime) && video.currentTime > 0)
      ? Math.min(cut, video.currentTime - 0.5)
      : cut
    if (safeCut > b0 + 0.5) {
      try {
        p.sb.remove(0, safeCut)
        return true
      } catch (err) {
        console.debug('evictMseVideoRange remove failed:', err)
      }
    }
    return false
  }

  function evictMseAudioRange (now, force = false) {
    if (!p.audioSb || p.ms?.readyState !== 'open' || p.audioSb.updating || p.audioSb.buffered.length === 0) return false
    if (p.staleMseAudioRange) {
      const { start, end } = p.staleMseAudioRange
      p.staleMseAudioRange = null
      if (end <= now - 2 || start >= now + 6) {
        try {
          p.audioSb.remove(start, end)
          return true
        } catch (err) {
          console.debug('evictMseAudioRange stale remove failed:', err)
        }
      } else if (start < now - 2) {
        try {
          p.audioSb.remove(start, now - 2)
          return true
        } catch (err) {
          console.debug('evictMseAudioRange stale trim failed:', err)
        }
      }
    }
    if (p.audioSb.buffered.length > 1) {
      for (let i = 0; i < p.audioSb.buffered.length; i++) {
        const bs = p.audioSb.buffered.start(i), be = p.audioSb.buffered.end(i)
        if (be < now - 2 || bs > now + 6 || (force && bs > now + 2)) {
          try {
            p.audioSb.remove(bs, be)
            return true
          } catch (err) {
            console.debug('evictMseAudioRange disjoint remove failed:', err)
          }
        }
      }
    }
    const b0 = p.audioSb.buffered.start(0)
    const dur = p.duration || p.manifest?.duration || 0
    const totalBytes = p.entry?.size || 0
    const highBitrate = totalBytes > 0 && dur > 0 && (totalBytes / dur) >= 5_000_000
    let audioTrigger = 6.0
    let audioKeep = 4.0
    if (highBitrate) {
      audioTrigger = force ? 2.5 : 3.5
      audioKeep = 1.5
    } else if (force) {
      audioTrigger = 4.0
    }
    if (now - b0 > audioTrigger) {
      const cut = Math.max(b0 + 0.5, now - audioKeep)
      if (cut > b0 + 0.2 && cut < now - 0.5) {
        try {
          p.audioSb.remove(0, cut)
          return true
        } catch (err) {
          console.debug('evictMseAudioRange trim failed:', err)
        }
      }
    }
    if (force && now - b0 > 1.5) {
      const cut = now - 1.0
      if (cut > b0 + 0.2) {
        try {
          p.audioSb.remove(0, cut)
          return true
        } catch (err) {
          console.debug('evictMseAudioRange force trim failed:', err)
        }
      }
    }
    return false
  }

  function drainMseAudioQueue () {
    if (!p.audioSb || p.ms?.readyState !== 'open' || p.audioSb.updating || p.pendingAudioClearAll) return
    const now = p.primed ? currentMediaTime() : p.mseStartAt
    if (p.primed && p.audioSb.buffered.length > 0 && evictMseAudioRange(now, false)) return
    while (p.mseAudioQueue.length > 0) {
      const taken = takeMseBatch(p.mseAudioQueue, 'mseAudioSeg', p.seq, 512 * 1024, true)
      if (!taken) break
      const { item, batch } = taken
      try {
        p.mseAudioInFlightItem = item
        p.audioSb.appendBuffer(item.buf)
      } catch (err) {
        p.mseAudioInFlightItem = null
        if (err?.name === 'QuotaExceededError' && p.audioSb.buffered.length > 0) {
          const lead = batch[0]
          lead.retries = (lead.retries || 0) + 1
          if (lead.retries <= 6) {
            p.mseAudioQueue.unshift(...batch)
            if (p.mseAudioQueue.length > 64) {
              syncWorkerClock(now, !p.paused, { setAudioQueued: Math.max(queuedAudioAheadSec(), 30) })
            }
            if (evictMseAudioRange(now, true)) return
            syncWorkerClock(now, !p.paused, { setAudioQueued: Math.max(queuedAudioAheadSec(), 30) })
            setTimeout(() => { if (player === p) drainMseAudioQueue() }, 200)
            return
          }
        }
        p.useMseAudio = false
        p.audioSb = null
        video.muted = true
        ensureFallbackAudio()
        seekTo(currentMediaTime(), { forceFull: true })
      }
      return
    }
  }
  p.drainMseAudioQueue = drainMseAudioQueue

  function fallbackSw (atSecs) {
    if (!p.useMse && (canvas.style.display === 'block' || glCanvas.style.display === 'block')) return
    p.useMse = false
    p.useMseAudio = false
    p.sb = null
    p.audioSb = null
    p.ms = null
    p.mseQueue.length = 0
    if (p.mseAudioQueue) p.mseAudioQueue.length = 0
    p.mseReady = false
    p.mseSeekAppended = false
    p.mseAudioSeekAppended = false
    p.msePaintedSeek = false
    p.msePaintedAt = 0
    if (p.msePrimeWaitTimer) { clearTimeout(p.msePrimeWaitTimer); p.msePrimeWaitTimer = 0 }
    p.mseNewStart = null
    p.mseNewEnd = null
    p.mseAudioNewStart = null
    p.mseAudioNewEnd = null
    p.mseInFlightItem = null
    p.mseAudioInFlightItem = null
    p.mseReusedSb = false
    p.mseInitSentStream = -1
    p.staleMseRange = null
    p.staleMseAudioRange = null
    video.pause()
    video.muted = true
    video.removeAttribute('src')
    video.load()
    if (p.msUrl) { try { URL.revokeObjectURL(p.msUrl) } catch {} p.msUrl = '' }
    video.style.display = 'none'
    stopDoviP5(p)
    ensureFallbackAudio()
    p.allowWebCodecs = Boolean(p.manifest?.webCodecs && p.webCodecsSupported)
    p.usingWebCodecs = p.allowWebCodecs
    syncFrameTimer()
    updateBadge()
    p.seq = ++openCounter
    resetMediaOutputs(atSecs)
    p.worker.postMessage({ cmd: 'seek', seq: p.seq, time: atSecs, videoStream: p.videoStream, audioStream: p.audioStream, subStream: p.subStream, useMse: false, useMseAudio: false, allowWebCodecs: p.allowWebCodecs })
  }
  // An MSE decode or append failure never switches engines: the full codec pack is chosen at open only. Hardware
  // WebCodecs downloads nothing, so it may take over; otherwise rebuild the SourceBuffer and resume at the next
  // keyframe, at most MSE_RECOVER_MAX times per 30 s of playback, then stop with a clear error.
  function recoverMse (atSecs) {
    if (player !== p || !p.useMse) return
    if (p.videoStream >= 0 && p.manifest?.webCodecs && p.webCodecsSupported) {
      fallbackSw(atSecs)
      return
    }
    if (p.mseRecoverTries > 0 && Math.abs(atSecs - p.mseRecoverAt) > 30) p.mseRecoverTries = 0
    if (p.mseRecoverTries >= MSE_RECOVER_MAX) {
      p.useMse = false
      p.paused = true
      p.playbackFailed = true
      $('pPlayBtn').textContent = 'Play'
      $('pMiniPlay').textContent = 'Play'
      teardownMse()
      syncWorkerClock(atSecs, false)
      rampAndSuspendAudio(p)
      showStatus('Playback error: this video keeps failing to decode in this browser', true)
      $('pBadge').textContent = 'Can’t play this file'
      return
    }
    // A repeat failure at or past the last resume point skips that keyframe; one before it (after a seek back) does not.
    const from = p.mseRecoverTries > 0 && atSecs >= p.mseRecoverAt - 0.05 ? Math.max(atSecs, p.mseRecoverAt + 0.05) : atSecs
    p.mseRecoverTries++
    const kf = p.mseKeyframes.find(k => k >= from - 0.001)
    const target = kf ?? from
    p.mseRecoverAt = target
    teardownMse()
    seekTo(target, { forceFull: true, snapKeyframe: true })
  }
  p.recoverMse = recoverMse

  // Keyframe times of appended segments, ascending, so MSE recovery can resume at the next IDR.
  function noteMseKeyframe (pts) {
    const kfs = p.mseKeyframes
    const last = kfs.length > 0 ? kfs[kfs.length - 1] : -1
    if (Math.abs(pts - last) < 0.001) return
    if (pts > last) kfs.push(pts)
    else {
      const at = kfs.findIndex(k => k >= pts)
      if (Math.abs(kfs[at] - pts) >= 0.001) kfs.splice(at, 0, pts)
    }
    if (kfs.length > 512) kfs.shift()
  }

  function teardownMse () {
    p.sb = null
    p.audioSb = null
    p.ms = null
    p.preOpenedMs = false
    p.mseQueue.length = 0
    if (p.mseAudioQueue) p.mseAudioQueue.length = 0
    p.mseInFlightItem = null
    p.mseAudioInFlightItem = null
    video.pause()
    video.removeAttribute('src')
    video.load()
    if (p.msUrl) { try { URL.revokeObjectURL(p.msUrl) } catch {} p.msUrl = '' }
  }

  video.onerror = () => { if (player === p && p.useMse) recoverMse(currentMediaTime()) }

  function updateBadge () {
    if (!p.manifest) return
    const vt = p.manifest.tracks.find(t => t.stream === p.videoStream)
    const at = p.manifest.tracks.find(t => t.stream === p.audioStream)
    const parts = [p.manifest.container]
    if (vt) {
      let tag = ' (WASM)'
      if (p.useMse) {
        tag = ' (MSE+WASM)'
      } else if (p.usingWebCodecs) {
        tag = ' (WebCodecs+WASM)'
      } else if (getYuvGl()) {
        tag = ' (WASM+GPU)'
      }
      parts.push(vt.codec + tag)
    }
    if (at) parts.push(at.codec)
    if (p.doviP5Failed) parts.push('Dolby Vision colours off')
    $('pBadge').textContent = parts.join(' \\u00b7 ')
  }
  p.updateBadge = updateBadge

  worker.onerror = err => {
    if (player !== p) return
    showStatus('Worker error: ' + (err?.message || 'failed'), true)
  }
  worker.onmessage = ev => {
    const m = ev.data || {}
    if (typeof m.wasmBytes === 'number' && m.wasmBytes > 0) lastWorkerWasmBytes = m.wasmBytes
    if (m.type === 'mem' && typeof m.wasm === 'number' && m.wasm > 0) lastWorkerWasmBytes = m.wasm
    if (player !== p) {
      try { m.hwFrame?.close?.() } catch (err) { void err }
      try { m.bitmap?.close?.() } catch (err) { void err }
      return
    }
    if (m.type === 'warm') {
      workerWarm = true
      if (m.streamBlock) streamBlockBytes = m.streamBlock
      if (m.limits?.maxCacheBlocks > 0) maxCacheBlocks = m.limits.maxCacheBlocks
      return
    }
    if (m.seq && m.seq !== p.seq) {
      try { m.hwFrame?.close?.() } catch (err) { void err }
      try { m.bitmap?.close?.() } catch (err) { void err }
      return
    }
    if (m.type === 'stage') {
      if (!p.primed && m.status) showStatus(m.status)
      return
    }
    if (m.type === 'error') {
      showStatus('Playback error: ' + m.error, true)
      $('pBadge').textContent = 'Can’t play this file'
      return
    }
    if (m.type === 'manifest') {
      if (m.streamBlock) streamBlockBytes = m.streamBlock
      if (m.limits?.maxCacheBlocks > 0) maxCacheBlocks = m.limits.maxCacheBlocks
      if (typeof m.netBps === 'number' && m.netBps > 0) p.measuredNetBps = m.netBps
      if (typeof m.srttMs === 'number' && m.srttMs > 0) p.measuredSrttMs = m.srttMs
      p.workerPrefetch = Boolean(m.workerPrefetch)
      p.fileBlocks = Math.ceil(m.byteLength / streamBlockBytes)
      const mf = m.manifest
      p.manifest = mf
      p.duration = mf.duration || p.entry?.duration || 0
      // Playback has started: a chaptered entry added from Discover YouTube asks for its storyboard now.
      if (playerChapters(p).length >= 2) loadEntryStoryboard(p, () => refreshChapterFrames(p))
      if (p.duration > 0) {
        const initClk = fmtClock(p.startAt) + ' / ' + fmtClock(p.duration)
        $('pClock').textContent = initClk
        $('pMiniClock').textContent = initClk
      }
      if (!p.primed) showStatus('Starting playback…')
      p.videoStream = mf.defaultVideo ?? -1
      p.audioStream = mf.defaultAudio ?? -1
      const subs = mf.tracks.filter(t => t.kind === 'subtitle')
      const auds = mf.tracks.filter(t => t.kind === 'audio')
      p.subStream = -1

      const aSel = $('pAudioSel')
      const audLabels = trackLabels(auds, 'audio')
      const subLabels = trackLabels(subs, 'subtitle')
      aSel.replaceChildren(...(auds.length ? auds.map((t, i) => {
        const o = el('option', null, audLabels[i])
        o.value = String(t.stream)
        if (t.stream === p.audioStream) o.selected = true
        return o
      }) : [Object.assign(el('option', null, 'No Audio'), { value: '-1' })]))
      aSel.disabled = auds.length <= 1
      aSel.title = aSel.disabled ? 'This file has one audio track.' : 'Pick the audio track.'

      const sSel = $('pSubSel')
      const offOpt = el('option', null, 'Subtitles off'); offOpt.value = '-1'
      sSel.replaceChildren(offOpt, ...subs.map((t, i) => {
        const o = el('option', null, subLabels[i])
        o.value = String(t.stream)
        return o
      }))
      sSel.disabled = subs.length === 0
      sSel.title = sSel.disabled ? 'This file has no subtitles.' : 'Pick subtitles.'

      p.webCodecsSupported = Boolean(m.webCodecsSupported)
      const MS = window.MediaSource || window.ManagedMediaSource
      // A music file has no video track, so the fast path is gated on the manifest's own MIME type, not on a
      // video stream: an audio-only manifest still plays through MSE, while a video one needs its video track.
      p.mseSupported = Boolean(mf.mseType && MS && MS.isTypeSupported(mf.mseType) && (p.videoStream >= 0 || mf.defaultAudio >= 0))
      // Prefer MSE (<video>) first whenever supported so macOS/iOS promote directly to AVSampleBufferDisplayLayer
      // (native BT.709/BT.1886 colors, 10-bit P010/HDR, zero per-frame JS copy). Fall back to WebCodecs -> WASM+GPU.
      p.useMse = Boolean(p.mseSupported)
      p.useMseAudio = Boolean(p.useMse && p.mseAudioSupported && p.audioStream >= 0)
      p.allowWebCodecs = Boolean(!p.useMse && p.videoStream >= 0 && p.webCodecsSupported)
      p.usingWebCodecs = p.allowWebCodecs
      if (!p.useMseAudio) ensureFallbackAudio()
      if (p.useMse) {
        setupMse(p.startAt)
      } else {
        video.style.display = 'none'
        stopDoviP5(p)
        if (p.msUrl) {
          video.pause()
          video.muted = true
          video.removeAttribute('src')
          video.load()
          try { URL.revokeObjectURL(p.msUrl) } catch (err) { void err }
          p.ms = null
          p.msUrl = ''
          p.preOpenedMs = false
        }
        glCanvas.style.display = Boolean(getYuvGl()) ? 'block' : 'none'
        canvas.style.display = 'none'
      }
      syncFrameTimer()
      updateBadge()
      if (p.startAt > 0) {
        for (const ctl of p.prefetchInFlight.values()) { try { ctl.abort() } catch {} }
        p.prefetchInFlight.clear()
        p.prefetchDone.clear()
        p.lastReadBlock = -1
      } else {
        // probeStream already cached block 0 without HTTP/1.1 socket contention; now stream blocks 1..N ahead while start runs.
        p.prefetchDone.add(0)
        p.lastReadBlock = 1
        if (!p.workerPrefetch) pumpPrefetch(p)
      }
      const fullPack = startNeedsFullPack(mf, p)
      const autoMatched = Boolean(
        m.autoStarted &&
        Math.abs((m.autoStarted.time || 0) - (p.startAt || 0)) < 0.01 &&
        m.autoStarted.videoStream === p.videoStream &&
        m.autoStarted.audioStream === p.audioStream &&
        m.autoStarted.subStream === p.subStream &&
        Boolean(m.autoStarted.useMse) === Boolean(p.useMse) &&
        Boolean(m.autoStarted.useMseAudio) === Boolean(p.useMseAudio)
      ) && !fullPack
      if (!autoMatched) {
        worker.postMessage({ cmd: 'start', seq: p.seq, time: p.startAt, videoStream: p.videoStream, audioStream: p.audioStream, subStream: p.subStream, useMse: p.useMse, useMseAudio: p.useMseAudio, allowWebCodecs: p.allowWebCodecs, ...(fullPack ? { fullPack: true } : {}) })
      }
    } else if (m.type === 'webCodecsError') {
      p.webCodecsSupported = false
      p.allowWebCodecs = false
      p.usingWebCodecs = false
      p.useMse = Boolean(p.mseSupported)
      p.useMseAudio = Boolean(p.useMse && p.mseAudioSupported && p.audioStream >= 0)
      updateBadge()
      seekTo(currentMediaTime(), { forceFull: true })
    } else if (m.type === 'doviP5') {
      tellDoviP5Failure(p)
      if (!p.doviP5 && !p.doviP5Failed) {
        try {
          p.doviP5 = createDoviP5(video, err => { if (player === p) failDoviP5(p, err) })
        } catch (err) {
          failDoviP5(p, err)
        }
      }
      p.doviP5AwaitParams = false
      p.doviP5?.ingest(m.buf)
    } else if (m.type === 'mseInit' || m.type === 'mseSeg') {
      if (m.type === 'mseInit') {
        p.mseInitSentStream = p.videoStream
        // The worker sends Dolby Vision parameters before every profile 5 segment; a segment without them after a
        // new init means the stream is not profile 5.
        p.doviP5AwaitParams = true
      } else if (p.doviP5AwaitParams) {
        p.doviP5AwaitParams = false
        stopDoviP5(p)
      }
      if (m.type === 'mseSeg') {
        if (typeof m.keyPts === 'number' && Number.isFinite(m.keyPts)) noteMseKeyframe(m.keyPts)
        if (typeof m.maxEvictCap === 'number' && m.maxEvictCap > 0) p.rustMaxEvictCap = m.maxEvictCap
        if (typeof m.netBps === 'number' && m.netBps > 0) p.measuredNetBps = m.netBps
        if (typeof m.srttMs === 'number' && m.srttMs > 0) p.measuredSrttMs = m.srttMs
      }
      let segByteLen = 0
      if (typeof m.byteLen === 'number') segByteLen = m.byteLen
      else if (m.buf) segByteLen = m.buf.byteLength
      p.mseQueue.push({
        type: m.type,
        seq: m.seq || p.seq,
        start: typeof m.start === 'number' ? m.start : null,
        end: typeof m.end === 'number' ? m.end : null,
        buf: m.buf,
        byteLen: segByteLen,
        retries: 0
      })
      drainMseQueue()
    } else if (m.type === 'mseAudioInit' || m.type === 'mseAudioSeg') {
      p.mseAudioQueue.push({
        type: m.type,
        seq: m.seq || p.seq,
        start: typeof m.start === 'number' ? m.start : null,
        end: typeof m.end === 'number' ? m.end : null,
        buf: m.buf
      })
      drainMseAudioQueue()
    } else if (m.type === 'mseCtrl') {
      if (typeof m.maxEvictCap === 'number' && m.maxEvictCap > 0) p.rustMaxEvictCap = m.maxEvictCap
      if (typeof m.netBps === 'number' && m.netBps > 0) p.measuredNetBps = m.netBps
      if (typeof m.srttMs === 'number' && m.srttMs > 0) p.measuredSrttMs = m.srttMs
      if (m.exitRebuffer && p.rebuffering) {
        const needSec = computeRebufferExitSec(p)
        const ahead = mseBufferedAhead(p.freeBaseMedia)
        if (p.eof || ahead >= needSec) applyRebufferExit(m.snapTo)
      }
      if (m.evictTo > 0 && p.useMse) {
        if (!applyMseEvict(m.evictTo)) p.pendingEvictTo = m.evictTo
      }
      if (p.useMse && !p.useMseAudio && p.primed && !p.paused && !p.rebuffering && !video.seeking) {
        // enforceMseAvSync is the sole owner of playbackRate nudging (preventing dual-controller
        // 1.05 <-> 1.00 ping-ponging); mseCtrl only performs catastrophic hard-sync snaps when
        // the target has >=0.50 s buffered ahead so it never seeks into HAVE_METADATA (rs=1).
        if (m.snapTo >= 0 && Math.abs(video.currentTime - m.snapTo) > 1.2 && mseBufferedAhead(m.snapTo) >= 0.5) {
          p.drainMseQueue?.()
          p.lastHardSync = performance.now()
          p.lastMseTime = m.snapTo
          p.lastMseAdvanceWall = p.lastHardSync
          try { video.currentTime = m.snapTo } catch {}
          if (video.paused) video.play().catch(() => {})
        }
      }
    } else if (m.type === 'returnCtrl') {
      p.returnSyncPending = false
      if (p.paused || !p.primed || p.seeking) return
      if (m.mode === 1) {
        p.pendingReturnSnap = true
      } else if (m.mode === 2) {
        p.pendingReturnSnap = false
        try { video.currentTime = m.target } catch {}
        p.lastMseTime = m.target
        p.lastHardSync = performance.now()
      } else if (m.mode === 3) {
        p.pendingReturnSnap = false
        if (p.useMse) {
          const pf = performance.now()
          if (p.mseQueue.length > 0 || p.sb?.updating || mseBufferedAhead(m.target) > 0.05) {
            p.pendingReturnSnap = true
          } else if ((pf - (p.lastReturnSeekWall || 0)) > 8000) {
            p.lastReturnSeekWall = pf
            seekTo(m.target, { forceFull: true })
          }
        } else {
          seekTo(m.target, { forceFull: true })
        }
      } else {
        p.pendingReturnSnap = false
        if (p.useMse) {
          p.lastMseTime = m.target
          p.lastHardSync = performance.now()
        } else {
          p.lastDrawWall = performance.now()
          p.lastSwPts = null
        }
      }
    } else if (m.type === 'videoPrimed') {
      p.workerGlPrimed = true
      p.usingWebCodecs = Boolean(m.hw)
      if (!p.useMse) { glCanvas.style.display = 'block'; canvas.style.display = 'none' }
      updateBadge()
      tryPrime()
    } else if (m.type === 'videoFrame') {
      if (m.hwFrame && !p.usingWebCodecs) {
        p.usingWebCodecs = true
        updateBadge()
      }
      // Worker MAX_WC_ACTIVE paces future frames; here only trim already-past-due frames when hidden, and keep PTS sorted across B-frames.
      if (effectiveHidden() && p.swFrames.length >= (m.hwFrame ? 6 : 72)) {
        const now = currentMediaTime()
        while (p.swFrames.length > 0 && p.swFrames[0].pts <= now) releaseFrame(p.swFrames.shift())
      }
      let ins = p.swFrames.length
      while (ins > 0 && p.swFrames[ins - 1].pts > m.pts) ins--
      p.swFrames.splice(ins, 0, m)
      if (p.drawnFrames === 0) drawSwFrame(p.swFrames[0])
      tryPrime()
    } else if (m.type === 'audioChunk' && m.samples > 0) {
      if (p.useMseAudio) {
        recycleAudioBuf(m)
      } else {
        ensureFallbackAudio()
        if (!p.primed || p.primingAudioFlush || p.audioResuming || p.pendingAudio.length > 0) {
          p.pendingAudio.push(m)
          if (!p.primed) tryPrime()
        } else {
          scheduleAudioChunk(m)
          if (p.rebuffering) maybeExitRebuffer()
        }
      }
    } else if (m.type === 'subText') {
      p.subCues.push({ kind: 'text', start: m.start, end: m.end, text: m.text })
    } else if (m.type === 'subBitmap') {
      const now = currentMediaTime()
      pruneExpiredSubCues(p, now)
      const clearPts = typeof m.start === 'number' ? m.start : m.pts
      const isClear = !(m.w > 0 && m.h > 0) || (!m.bitmap && (!m.buf || m.buf.byteLength === 0))
      if (isClear) {
        try { m.bitmap?.close?.() } catch (err) { void err }
        applyPgsClearCue(p, clearPts, now)
        return
      }
      if (effectiveHidden() || (typeof m.end === 'number' && m.end < now - 2)) {
        try { m.bitmap?.close?.() } catch (err) { void err }
        return
      }
      if (m.bitmap) {
        const cue = { kind: 'bitmap', start: m.start, end: m.end, x: m.x, y: m.y, w: m.w, h: m.h, cw: m.cw, ch: m.ch, buf: null, bitmap: m.bitmap, closed: false }
        p.subCues.push(cue)
        pruneExpiredSubCues(p, now)
        return
      }
      if (!m.normalized) normalizeBitmapSubRgba(m.buf, (m.end || 0) - (m.start || 0))
      const cue = { kind: 'bitmap', start: m.start, end: m.end, x: m.x, y: m.y, w: m.w, h: m.h, cw: m.cw, ch: m.ch, buf: m.buf, bitmap: null, closed: false }
      if (m.w > 0 && m.h > 0 && m.buf && typeof createImageBitmap === 'function' && typeof ImageData === 'function') {
        try {
          createImageBitmap(new ImageData(new Uint8ClampedArray(m.buf), m.w, m.h)).then(bmp => {
            if (cue.closed || player !== p) { try { bmp.close() } catch (err) { void err } return }
            cue.bitmap = bmp
            cue.buf = null
          }).catch(() => {})
        } catch (err) { void err }
      }
      p.subCues.push(cue)
      pruneExpiredSubCues(p, now)
    } else if (m.type === 'subNeedsFull') {
      // The engine is fixed at open; this subtitle codec is not in it, so keep playing without subtitles.
      p.subStream = -1
      $('pSubSel').value = '-1'
      showStatus('These subtitles cannot play here')
    } else if (m.type === 'trackNeedsFull') {
      // A track picked mid-stream needs a codec the engine chosen at open lacks: go back to the tracks that played.
      const back = p.trackRevert
      p.trackRevert = null
      if (back && (back.audioStream !== p.audioStream || back.subStream !== p.subStream)) {
        const audioChanged = back.audioStream !== p.audioStream
        p.audioStream = back.audioStream
        p.subStream = back.subStream
        p.useMseAudio = Boolean(p.useMse && p.mseAudioSupported && p.audioStream >= 0)
        $('pAudioSel').value = String(p.audioStream)
        $('pSubSel').value = String(p.subStream)
        seekTo(currentMediaTime(), { forceFull: true })
        showStatus(audioChanged ? 'This audio track can’t play here' : 'These subtitles cannot play here')
      } else {
        showStatus('Playback error: this video needs a codec the player did not load', true)
        $('pBadge').textContent = 'Can’t play this file'
      }
    } else if (m.type === 'subReady') {
      p.lastSubReadyAt = performance.now()
      p.subBackfillPending = Boolean(m.backfillPending)
    } else if (m.type === 'readBlock') {
      p.lastReadBlock = m.block
      if (typeof m.endBlock === 'number') p.prefetchEndBlock = m.endBlock
      if (typeof m.evictBefore === 'number') p.prefetchEvictBefore = m.evictBefore
      if (typeof m.maxInFlight === 'number' && m.maxInFlight > 0) p.prefetchMaxInFlight = m.maxInFlight
      // When force is true, the Worker's own sync XHR is already fetching m.block to blockEnd;
      // mark m.block done here so pumpPrefetch puts full P2P bandwidth onto m.block + 1..N instead of duplicating it.
      if (m.force && !p.prefetchInFlight.has(m.block)) p.prefetchDone.add(m.block)
      if (!p.workerPrefetch) pumpPrefetch(p)
    } else if (m.type === 'cacheEvict') {
      p.prefetchDone.delete(m.block)
    } else if (m.type === 'videoCrop') {
      p.videoCrop = m.full ? null : { x: m.left, y: m.top, w: m.right - m.left, h: m.bottom - m.top, cw: m.w, ch: m.h }
    } else if (m.type === 'flushed') {
      if (typeof m.time === 'number' && Number.isFinite(m.time) && Math.abs(m.time - p.mseStartAt) > 0.05) {
        p.mseStartAt = m.time
        p.freeBaseMedia = m.time
        p.audioBaseMedia = m.time
      }
      // Only clear Seeking… if already primed; otherwise tryPrime() clears it once target audio+video land.
      if (player === p && p.primed) $('pStatus').style.display = 'none'
    } else if (m.type === 'eof') {
      p.eof = true
      finalizeMsePrimeIfReady()
      maybeExitRebuffer()
      tryPrime()
    }
  }

  // Executes the block prefetch plan (block..endBlock, evictBefore, maxInFlight) computed by Rust's pt_ctrl_prefetch_plan.
  function pumpPrefetch (p) {
    if (!p || player !== p || !p.worker || !p.streamUrl || !streamBlockBytes) return
    if (effectiveHidden()) return
    const base = p.lastReadBlock
    if (!Number.isFinite(base) || base < 0) return
    const evictBefore = typeof p.prefetchEvictBefore === 'number' ? p.prefetchEvictBefore : Math.max(0, base - (p.manifest?.rules?.evictTrailBlocks ?? 4))
    if (p.prefetchDone.size > maxCacheBlocks) {
      for (const k of p.prefetchDone) {
        if (k < evictBefore) p.prefetchDone.delete(k)
      }
      for (const k of p.prefetchDone) {
        if (p.prefetchDone.size <= maxCacheBlocks) break
        p.prefetchDone.delete(k)
      }
    }
    const maxInFlight = p.prefetchMaxInFlight || p.manifest?.rules?.prefetchInFlight || 6
    // The first read after open can precede the worker's next plan. Stop at the length its Range probe measured.
    const windowEnd = p.prefetchEndBlock ?? (base + (p.manifest?.rules?.prefetchLookahead ?? 24) + 1)
    const endBlock = Math.min(windowEnd, p.fileBlocks ?? p.prefetchEndBlock ?? 0)
    for (let idx = base; idx < endBlock; idx++) {
      if (p.prefetchInFlight.size >= maxInFlight) break
      if (idx < 0) continue
      if (p.prefetchDone.has(idx) || p.prefetchInFlight.has(idx)) continue
      const start = idx * streamBlockBytes
      const end = start + streamBlockBytes - 1
      const ctl = new AbortController()
      p.prefetchInFlight.set(idx, ctl)
      const killTimer = setTimeout(() => { try { ctl.abort() } catch {} }, 15000)
      const settle = () => { clearTimeout(killTimer); p.prefetchInFlight.delete(idx) }
      fetch(p.streamUrl, { headers: { range: 'bytes=' + start + '-' + end }, signal: ctl.signal })
        .then(r => (r.ok || r.status === 206) ? r.arrayBuffer() : null)
        .then(ab => {
          clearTimeout(killTimer)
          p.prefetchInFlight.delete(idx)
          if (!ab || player !== p) return
          p.prefetchDone.add(idx)
          try { p.worker.postMessage({ cmd: 'block', block: idx, buf: ab }, [ab]) } catch {}
          pumpPrefetch(p)
        })
        .catch(() => {
          settle()
          if (player === p && !effectiveHidden()) setTimeout(() => { if (player === p) pumpPrefetch(p) }, 400)
        })
    }
  }
  p.pumpPrefetch = pumpPrefetch

  function drawSwFrame (f) {
    p.lastDrawWall = performance.now()
    if (isResumeClearedStatus($('pStatus').textContent)) hideStatus()
    const r = (f.yuv || f.hwFrame) ? getYuvGl() : false
    if (f.hwFrame) {
      const fw = f.w || f.hwFrame.displayWidth || f.hwFrame.codedWidth || 0
      const fh = f.h || f.hwFrame.displayHeight || f.hwFrame.codedHeight || 0
      if (fw <= 0 || fh <= 0) return
      const crop = p.videoCrop && p.videoCrop.w > 0 && p.videoCrop.cw === fw && p.videoCrop.ch === fh ? p.videoCrop : null
      const ow = crop ? crop.w : fw, oh = crop ? crop.h : fh
      if (r) {
        if (glCanvas.style.display !== 'block') { glCanvas.style.display = 'block'; canvas.style.display = 'none' }
        const { gl } = r
        const framePrim = f.hwFrame.colorSpace?.primaries || p.manifest?.videoColor?.primaries || ''
        const targetCs = (framePrim === 'bt2020' || framePrim === 'smpte432') ? 'display-p3' : 'srgb'
        if (r.cs !== targetCs) {
          r.cs = targetCs
          try {
            if ('drawingBufferColorSpace' in gl) gl.drawingBufferColorSpace = targetCs
            if ('unpackColorSpace' in gl) gl.unpackColorSpace = targetCs
          } catch {}
        }
        if (r.w !== ow || r.h !== oh) {
          r.w = ow; r.h = oh
          glCanvas.width = ow; glCanvas.height = oh
          gl.viewport(0, 0, ow, oh)
        }
        if (r.mode !== 1) { r.mode = 1; gl.uniform1i(r.modeLoc, 1) }
        gl.uniform4f(r.cropLoc, crop ? crop.x / fw : 0, crop ? crop.y / fh : 0,
          crop ? (crop.x + crop.w) / fw : 1, crop ? (crop.y + crop.h) / fh : 1)
        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, r.texY)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, f.hwFrame)
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
      } else {
        if (canvas.style.display !== 'block') { canvas.style.display = 'block'; glCanvas.style.display = 'none' }
        if (canvas.width !== ow || canvas.height !== oh) { canvas.width = ow; canvas.height = oh }
        ctx2d.drawImage(f.hwFrame, crop ? crop.x : 0, crop ? crop.y : 0, ow, oh, 0, 0, ow, oh)
      }
      p.drawnFrames++
      return
    }
    const crop = p.videoCrop && p.videoCrop.w > 0 && p.videoCrop.cw === f.w && p.videoCrop.ch === f.h ? p.videoCrop : null
    const ow = crop ? crop.w : f.w, oh = crop ? crop.h : f.h
    if (r) {
      if (glCanvas.style.display !== 'block') { glCanvas.style.display = 'block'; canvas.style.display = 'none' }
      const { gl } = r
      if (r.cs !== 'srgb') {
        r.cs = 'srgb'
        try {
          if ('drawingBufferColorSpace' in gl) gl.drawingBufferColorSpace = 'srgb'
          if ('unpackColorSpace' in gl) gl.unpackColorSpace = 'srgb'
        } catch {}
      }
      const modeChanged = r.mode !== 0
      if (modeChanged) { r.mode = 0; gl.uniform1i(r.modeLoc, 0) }
      const nextMat = typeof f.matrix === 'number' ? f.matrix : (p.manifest?.videoColor?.matrix || 0)
      const nextFull = (typeof f.full === 'boolean' ? f.full : Boolean(p.manifest?.videoColor?.fullRange)) ? 1 : 0
      if (r.matrix !== nextMat) { r.matrix = nextMat; gl.uniform1i(r.matrixLoc, nextMat) }
      if (r.full !== nextFull) { r.full = nextFull; gl.uniform1i(r.fullLoc, nextFull) }
      const cw = (f.w + 1) >> 1, ch = (f.h + 1) >> 1
      const u8 = new Uint8Array(f.buf, 0, f.byteLen || f.buf.byteLength)
      const yLen = f.w * f.h, cLen = cw * ch
      const ySub = u8.subarray(0, yLen)
      const uSub = u8.subarray(yLen, yLen + cLen)
      const vSub = u8.subarray(yLen + cLen, yLen + cLen * 2)
      const resized = (r.w !== ow || r.h !== oh) || modeChanged
      if (r.w !== ow || r.h !== oh) {
        r.w = ow; r.h = oh
        glCanvas.width = ow; glCanvas.height = oh
        gl.viewport(0, 0, ow, oh)
      }
      const u0 = crop ? crop.x / f.w : 0, u1 = crop ? (crop.x + crop.w) / f.w : 1
      const v0 = crop ? crop.y / f.h : 0, v1 = crop ? (crop.y + crop.h) / f.h : 1
      gl.uniform4f(r.cropLoc, u0, v0, u1, v1)
      const up = (unit, tex, tw, th, data) => {
        gl.activeTexture(gl.TEXTURE0 + unit)
        gl.bindTexture(gl.TEXTURE_2D, tex)
        const intFmt = r.texInternalFmt ?? gl.LUMINANCE
        const fmt = r.texFmt ?? gl.LUMINANCE
        if (resized) gl.texImage2D(gl.TEXTURE_2D, 0, intFmt, tw, th, 0, fmt, gl.UNSIGNED_BYTE, data)
        else gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, tw, th, fmt, gl.UNSIGNED_BYTE, data)
      }
      up(0, r.texY, f.w, f.h, ySub)
      up(1, r.texU, cw, ch, uSub)
      up(2, r.texV, cw, ch, vSub)
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
      p.drawnFrames++
      return
    }
    if (canvas.style.display !== 'block') { canvas.style.display = 'block'; glCanvas.style.display = 'none' }
    if (canvas.width !== f.w || canvas.height !== f.h || !p.imgData) {
      canvas.width = f.w
      canvas.height = f.h
      p.imgData = ctx2d.createImageData(f.w, f.h)
    }
    p.imgData.data.set(new Uint8ClampedArray(f.buf, 0, f.w * f.h * 4))
    ctx2d.putImageData(p.imgData, 0, 0)
    p.drawnFrames++
  }
  function tick () {
    if (player !== p) return
    p.raf = requestAnimationFrame(tick)
    if (!p.primed) tryPrime()
    let now = currentMediaTime()
    const pf = performance.now()
    // The demuxer has delivered everything: stop at the end instead of letting the free clock run past it.
    if (p.eof && p.primed && !p.paused) {
      const drained = p.audioNodes.length === 0 && p.swFrames.length === 0
      if (p.duration > 0 ? now >= p.duration - 0.25 : drained) {
        now = p.duration > 0 ? p.duration : now
        p.paused = true
        p.ended = true
        p.freeBaseMedia = now
        rampAndSuspendAudio(p)
        if (p.useMse) video.pause()
        syncWorkerClock(now, false)
        $('pPlayBtn').textContent = 'Replay'
        $('pMiniPlay').textContent = 'Replay'
        hideSkipPrompt()
        hideStatus()
        showPlayerChrome()
        const next = nextQueuedVideo()
        if (next) startVideoAutoAdvance(p, next.title || 'Next episode')
      }
    }

    if (p.rebuffering && pf - (p.lastRebufCheckWall || 0) >= 100) {
      p.lastRebufCheckWall = pf
      maybeExitRebuffer()
    }
    if (p.primed && p.useMse && p.mseReady && !p.paused && !p.rebuffering) {
      const vt = video.currentTime
      if (vt > p.lastMseTime) {
        const dt = Math.min(1.0, vt - p.lastMseTime)
        p.consumedVideoSec += dt
        if (p.useMseAudio) p.consumedAudioSec += dt
        p.lastMseTime = vt
        p.lastMseAdvanceWall = pf
        if (p.rebufStreak > 0 && p.rebufLastExitWall > 0 && (pf - p.rebufLastExitWall) >= 30000) {
          p.rebufStreak = 0
        }
        if (!video.seeking && video.readyState >= 2 && domStatus.textContent === 'Buffering…') {
          domStatus.style.display = 'none'
        }
      }
    } else if (p.primed && !p.useMse && p.swFrames.length > 0 && !p.paused) {
      stepCanvasFrames(now, true)
    }
    let activeBmp = null
    if (p.subCues.length > 0) {
      pruneExpiredSubCues(p, now)
      let activeTexts = null
      for (let i = 0; i < p.subCues.length; i++) {
        const c = p.subCues[i]
        if (now >= c.start && now <= c.end) {
          if (c.kind === 'text') {
            if (!activeTexts) activeTexts = [c.text]
            else activeTexts.push(c.text)
          } else {
            activeBmp = c
          }
        }
      }
      const joined = activeTexts ? activeTexts.join('\\n') : ''
      if (domSubText.textContent !== joined) domSubText.textContent = joined
    } else if (domSubText.textContent) {
      domSubText.textContent = ''
    }
    if (activeBmp !== p.lastSubBmp) {
      p.lastSubBmp = activeBmp
      const hasPixels = Boolean(activeBmp && activeBmp.w > 0 && activeBmp.h > 0)
      if (hasPixels) {
        p.subIdleSinceMs = 0
        const dims = clampSubCanvasDims(activeBmp.cw, activeBmp.ch)
        let resized = false
        if (subCanvas.width !== dims.w || subCanvas.height !== dims.h) {
          subCanvas.width = dims.w
          subCanvas.height = dims.h
          p.lastSubRect = null
          resized = true
        }
        if (!resized && p.lastSubRect) {
          subCtx.clearRect(p.lastSubRect.x, p.lastSubRect.y, p.lastSubRect.w, p.lastSubRect.h)
        }
        const scaled = dims.scale < 1
        const dx = scaled ? Math.round(activeBmp.x * dims.scale) : activeBmp.x
        const dy = scaled ? Math.round(activeBmp.y * dims.scale) : activeBmp.y
        const dw = scaled ? Math.max(1, Math.round(activeBmp.w * dims.scale)) : activeBmp.w
        const dh = scaled ? Math.max(1, Math.round(activeBmp.h * dims.scale)) : activeBmp.h
        if (scaled && activeBmp.bitmap) {
          subCtx.drawImage(activeBmp.bitmap, dx, dy, dw, dh)
        } else if (activeBmp.bitmap) {
          subCtx.drawImage(activeBmp.bitmap, activeBmp.x, activeBmp.y)
        } else if (activeBmp.buf) {
          const imgData = new ImageData(new Uint8ClampedArray(activeBmp.buf), activeBmp.w, activeBmp.h)
          if (scaled && typeof document !== 'undefined' && typeof document.createElement === 'function') {
            const tmp = document.createElement('canvas')
            tmp.width = activeBmp.w
            tmp.height = activeBmp.h
            tmp.getContext('2d')?.putImageData(imgData, 0, 0)
            subCtx.drawImage(tmp, dx, dy, dw, dh)
            tmp.width = 0
            tmp.height = 0
          } else {
            subCtx.putImageData(imgData, activeBmp.x, activeBmp.y)
          }
        }
        p.lastSubRect = { x: dx, y: dy, w: dw, h: dh }
        if (subCanvas.style && subCanvas.style.visibility !== 'visible') subCanvas.style.visibility = 'visible'
      } else {
        if (p.lastSubRect && subCanvas.width > 0 && subCanvas.height > 0) {
          subCtx.clearRect(p.lastSubRect.x, p.lastSubRect.y, p.lastSubRect.w, p.lastSubRect.h)
        }
        p.lastSubRect = null
        if (subCanvas.style && subCanvas.style.visibility !== 'hidden') subCanvas.style.visibility = 'hidden'
        if (typeof performance !== 'undefined' && subCanvas.width > 0 && subCanvas.height > 0) {
          p.subIdleSinceMs = performance.now()
        }
      }
    } else if (!activeBmp && p.subIdleSinceMs > 0 && subCanvas.width > 0 && subCanvas.height > 0) {
      if (typeof performance !== 'undefined' && (performance.now() - p.subIdleSinceMs) > 2000) {
        subCanvas.width = 0
        subCanvas.height = 0
        p.lastSubRect = null
        p.subIdleSinceMs = 0
      }
    }

    if (!p.seeking && p.duration > 0) {
      // The furthest position is captured every frame; the resume write below only stores it.
      if (now > (p.furthest || 0)) p.furthest = now
      const seekVal = String(Math.min(1000, Math.round((now / p.duration) * 1000)))
      if (seekVal !== p.lastSeekVal) { p.lastSeekVal = seekVal; domSeek.value = seekVal; domMiniSeek.value = seekVal }
    }
    // Rewriting the same text node every frame makes the clock shimmer; only recompute clock/skip
    // UI when the whole second changes (1 Hz instead of 120 Hz).
    const clockSec = Math.floor(now)
    if (clockSec !== p.lastClockSec || p.duration !== p.lastClockDur) {
      p.lastClockSec = clockSec
      p.lastClockDur = p.duration
      const clockText = fmtClock(now) + ' / ' + fmtClock(p.duration)
      if (clockText !== p.lastClockText) {
        p.lastClockText = clockText
        domClock.textContent = clockText
        domMiniClock.textContent = clockText
        updateChapterUi(p, now)
      }
      updateSkipPrompt(p, now)
    }
    if (domStatus && domStatus.style.display !== 'none' && domStatus.dataset.persistent !== '1' &&
        p.primed && !p.buffering && !p.rebuffering && !p.ended && !p.paused &&
        Date.now() - Number(domStatus.dataset.shownAt || 0) >= 4500) {
      hideStatus()
    }
    if (p.duration > 0 && playerEntry && Date.now() - lastResumeSave > 4000) {
      lastResumeSave = Date.now()
      saveResume(playerEntry, now, p.duration, p.furthest)
    }
    const prevTickGap = p.lastTickWall ? (pf - p.lastTickWall) : 0
    if (prevTickGap > 200) {
      p.lastDrawWall = pf
    }
    p.lastTickWall = pf
    // macOS throttles covered windows to ~0.5 Hz rAF (~1.8 s gap); only clear occlusion on real 60 Hz cadence or focus.
    if (p.windowOccluded && (document.hasFocus() || (prevTickGap > 0 && prevTickGap < (p.useMse ? 60 : 250)))) {
      resyncOnReturn(true)
    }
    if (p.primed && !p.paused && !p.seeking && !p.useMse && !p.eof && p.swFrames.length === 0 &&
        document.visibilityState === 'visible' && !p.windowOccluded &&
        p.lastDrawWall && pf - p.lastDrawWall > 1500 &&
        domStatus.style.display === 'none') {
      showStatus('Buffering…')
    }
  }
  function stepCanvasFrames (now, draw) {
    let pick = null
    while (p.swFrames.length > 0 && p.swFrames[0].pts <= now + 0.015) {
      const f = p.swFrames.shift()
      if (pick) releaseFrame(pick)
      const step = p.lastSwPts !== null ? Math.max(0.01, Math.min(0.2, f.pts - p.lastSwPts)) : (1 / 30)
      p.lastSwPts = f.pts
      p.consumedVideoSec += step
      pick = f
    }
    if (pick) {
      if (draw) drawSwFrame(pick)
      releaseFrame(pick)
    }
  }
  p.lastTickWall = performance.now()
  p.raf = requestAnimationFrame(tick)
  // Backup 50 ms frame stepper ONLY for non-MSE (WebCodecs/WASM) canvas playback during macOS window drags.
  // MSE paints natively via the browser compositor; creditTimer (250 ms) handles occlusion, PGS pruning, and clock sync.
  function syncFrameTimer () {
    if (p.useMse) {
      if (p.frameTimer) {
        clearInterval(p.frameTimer)
        p.frameTimer = 0
      }
      return
    }
    if (p.frameTimer) return
    p.frameTimer = setInterval(() => {
      if (player !== p) { clearInterval(p.frameTimer); p.frameTimer = 0; return }
      if (!p.primed || p.paused) return
      const pf = performance.now()
      const rafGap = pf - (p.lastTickWall || pf)
      if (rafGap <= 65) return
      p.lastDrawWall = pf
      const now = currentMediaTime()
      if (!p.useMse && p.swFrames.length > 0) {
        const shouldDraw = document.visibilityState === 'visible' && rafGap < 1500
        stepCanvasFrames(now, shouldDraw)
      }
      if (rafGap >= 1500 && !p.windowOccluded) {
        p.windowOccluded = true
        syncWorkerClock(now, true)
      }
    }, 50)
  }
  p.syncFrameTimer = syncFrameTimer
  p.creditTimer = setInterval(() => {
    if (player !== p) { clearInterval(p.creditTimer); return }
    if (!p.primed || !p.worker) return
    const now = currentMediaTime()
    pruneExpiredSubCues(p, now)
    const pf = performance.now()
    if (!p.paused && p.lastTickWall && (pf - p.lastTickWall) >= 1500 && !p.windowOccluded) {
      p.windowOccluded = true
    }
    const holdVideoCredit = Boolean(p.mseQuotaBackpressure || p.mseQueue.length >= 16)
    const vSec = holdVideoCredit ? 0 : p.consumedVideoSec
    const aSec = p.consumedAudioSec
    if (!holdVideoCredit) p.consumedVideoSec = 0
    p.consumedAudioSec = 0
    syncWorkerClock(now, !p.paused, {
      cmd: 'consumed',
      videoSec: vSec,
      audioSec: aSec,
      ...(holdVideoCredit ? { credit: 0 } : {})
    })
    enforceMseAvSync()
  }, 250)

  const vid = $('pVideo')
  if (vid) {
    vid.addEventListener('waiting', () => {
      if (player !== p || !p.useMse || document.hidden || effectiveHidden() || vid.seeking || p.mseQueue.length > 0 || p.sb?.updating || p.mseInFlightItem) return
      if (p.useMseAudio && (p.mseAudioQueue.length > 0 || p.audioSb?.updating || p.mseAudioInFlightItem)) return
      if (p.primedAt && (performance.now() - p.primedAt) < 350) return
      if (p.lastTickWall && performance.now() - p.lastTickWall > 200) return
      const checkAt = video.currentTime > 0 ? video.currentTime : currentMediaTime()
      if (mseBufferedAhead(checkAt) >= 0.06) return
      if (p.rebufferDebounceTimer) return
      p.rebufferDebounceTimer = setTimeout(() => {
        p.rebufferDebounceTimer = 0
        if (player !== p || !p.useMse || p.paused || p.rebuffering || p.seeking || p.eof || document.hidden || effectiveHidden() || vid.seeking) return
        if (p.mseQueue.length > 0 || p.sb?.updating || p.mseInFlightItem) return
        if (p.useMseAudio && (p.mseAudioQueue.length > 0 || p.audioSb?.updating || p.mseAudioInFlightItem)) return
        const nowAt = video.currentTime > 0 ? video.currentTime : currentMediaTime()
        if (mseBufferedAhead(nowAt) >= 0.08 || video.readyState >= 3) return
        enterRebuffer()
      }, 180)
    }, { signal: p.domAbort.signal })
    vid.addEventListener('playing', () => {
      if (p.rebufferDebounceTimer) { clearTimeout(p.rebufferDebounceTimer); p.rebufferDebounceTimer = 0 }
      if (player === p && !p.rebuffering && isResumeClearedStatus($('pStatus').textContent)) hideStatus()
    }, { signal: p.domAbort.signal })
  }
  return p
}

// The worker checked the MSE type against a codec list; the page's exact isTypeSupported can still reject it. A lite
// engine left with no hardware path for the video loads the full pack on its first start, before any frame.
function startNeedsFullPack (mf, p) {
  return Boolean(mf.tier === 'lite' && p.videoStream >= 0 && !p.useMse && !p.allowWebCodecs)
}

function togglePlay () {
  if (!player || player.playbackFailed) return
  if (player.ended) {
    cancelVideoAutoAdvance()
    player.ended = false
    player.paused = false
    $('pPlayBtn').textContent = 'Pause'
    $('pMiniPlay').textContent = 'Pause'
    player.audioCtx?.resume?.().catch(() => {})
    seekTo(0)
    return
  }
  const now = player.currentMediaTime ? player.currentMediaTime() : player.freeBaseMedia
  player.paused = !player.paused
  player.freeBaseMedia = now
  player.freeBasePerf = performance.now()
  $('pPlayBtn').textContent = player.paused ? 'Play' : 'Pause'
  $('pMiniPlay').textContent = $('pPlayBtn').textContent
  showPlayerChrome()
  if (player.paused) {
    hideAudioUnlockPrompt()
    if (!player.useMseAudio) rampAndSuspendAudio(player)
    if (player.useMse) $('pVideo').pause()
    player.syncWorkerClock?.(now, false)
  } else {
    if (!player.useMseAudio) {
      resumeAndRampAudio(player, targetAudioVolume(), () => {
        if (player && !player.paused && !player.rebuffering && player.primed && player.pendingAudio.length > 0) {
          const batch = player.pendingAudio.splice(0, player.pendingAudio.length)
          for (const chunk of batch) player.scheduleAudioChunk?.(chunk)
        }
      })
    }
    ensureAudioRunning(player)
    if (player.useMse && player.primed) $('pVideo').play().catch(() => {})
    if (player.primed) player.syncWorkerClock?.(now, true)
  }
}

function seekTo (targetSecs, opts = {}) {
  // After the MSE recovery bound the player stays stopped with its error showing; reopen the video to retry.
  if (!player || player.playbackFailed) return
  ensureAudioRunning(player)
  if (player.ended) {
    cancelVideoAutoAdvance()
    player.ended = false
    $('pPlayBtn').textContent = 'Pause'
    $('pMiniPlay').textContent = 'Pause'
  }
  const clamped = Math.max(0, player.duration > 0 ? Math.min(player.duration, targetSecs) : targetSecs)
  // If open is still probing the container before manifest lands, update startAt in place instead of dropping manifest's seq.
  if (!player.manifest) {
    player.startAt = clamped
    player.freeBaseMedia = clamped
    player.audioBaseMedia = clamped
    showStatus('Seeking…')
    return
  }
  // A user seek starts a fresh MSE recovery budget; recovery and engine restarts seek with forceFull.
  if (!opts.forceFull) player.mseRecoverTries = 0
  if (!opts.forceFull && !opts.skipInBuffer && player.tryInstantInBufferSeek?.(clamped)) return
  const curTime = player.currentMediaTime ? player.currentMediaTime() : (player.freeBaseMedia || 0)
  const snapKeyframe = opts.snapKeyframe ?? (!opts.forceFull && (player.duration || 0) >= 600 && Math.abs(clamped - curTime) >= 10)
  player.seq = ++openCounter
  player.eof = false
  showStatus('Seeking…')
  player.drawnFrames = 0
  player.videoCrop = null
  for (const ctl of player.prefetchInFlight.values()) { try { ctl.abort() } catch {} }
  player.prefetchInFlight.clear()
  player.prefetchDone.clear()
  player.lastReadBlock = -1
  player.updateBadge?.()
  player.resetMediaOutputs(clamped)
  const reuseSb = Boolean(player.mseReusedSb && !opts.forceFull)
  player.worker.postMessage({
    cmd: 'seek',
    seq: player.seq,
    time: clamped,
    snapKeyframe,
    reuseSb,
    videoStream: player.videoStream,
    audioStream: player.audioStream,
    subStream: player.subStream,
    useMse: player.useMse,
    useMseAudio: player.useMseAudio,
    allowWebCodecs: player.allowWebCodecs
  })
}

$('pCloseBtn').onclick = closePlayer
$('pCastBtn').onclick = ev => { if (playerEntry) tvMenu(ev.currentTarget, playerEntry) }
$('pMiniBtn').onclick = () => setMiniPlayer(true)
$('pMiniRestore').onclick = () => setMiniPlayer(false)
$('pMiniPlay').onclick = togglePlay
$('pMiniBack').onclick = () => { ensureAudioRunning(player); nudge(-10) }
$('pMiniFwd').onclick = () => { ensureAudioRunning(player); nudge(10) }
$('pPlayBtn').onclick = togglePlay
$('playerModal').onpointermove = showPlayerChrome
$('playerModal').onfocusin = showPlayerChrome
$('pStage').onclick = () => {
  if ($('playerModal').classList.contains('mini')) { setMiniPlayer(false); return }
  // A click into an unfocused window only focuses it; the first click after returning must not
  // pause the film. Real clicks (document focused, outside the grace window) still toggle.
  if (!document.hasFocus()) return
  if (player && performance.now() < (player.suppressStageClickUntil || 0)) return
  togglePlay()
}
$('pStage').ondblclick = () => $('pFsBtn').click()
if ($('pAudioUnlockBtn')) {
  $('pAudioUnlockBtn').onclick = ev => {
    ev.stopPropagation()
    ensureAudioRunning(player)
  }
  $('pAudioUnlockBtn').ondblclick = ev => ev.stopPropagation()
}
if ($('pSkipPrompt')) {
  $('pSkipPrompt').onclick = ev => ev.stopPropagation()
  $('pSkipPrompt').ondblclick = ev => ev.stopPropagation()
}
if ($('pSkipActBtn')) {
  $('pSkipActBtn').onclick = ev => {
    ev.stopPropagation()
    if (!player || !player.activeSkipPrompt) return
    const prompt = player.activeSkipPrompt
    player.dismissedSkipKeys?.add(prompt.key)
    hideSkipPrompt()
    if (prompt.kind === 'credits') {
      playNextQueuedVideo()
    } else if (Number.isFinite(prompt.targetSec)) {
      seekTo(prompt.targetSec)
    }
  }
}
if ($('pSkipDismissBtn')) {
  $('pSkipDismissBtn').onclick = ev => {
    ev.stopPropagation()
    if (player && player.activeSkipPrompt) player.dismissedSkipKeys?.add(player.activeSkipPrompt.key)
    hideSkipPrompt()
  }
}
if ($('pUpNext')) {
  $('pUpNext').onclick = ev => ev.stopPropagation()
  $('pUpNext').ondblclick = ev => ev.stopPropagation()
}
if ($('pUpNextPlayBtn')) {
  $('pUpNextPlayBtn').onclick = ev => {
    ev.stopPropagation()
    cancelVideoAutoAdvance()
    playNextQueuedVideo()
  }
}
if ($('pUpNextCancelBtn')) {
  $('pUpNextCancelBtn').onclick = ev => {
    ev.stopPropagation()
    cancelVideoAutoAdvance()
  }
}
// Repeated ±10 s presses add up into one seek: each seek restarts the demuxer and its range reads.
let seekTimer = 0
let seekTarget = null
function nudge (deltaSecs) {
  if (!player) return
  const liveNow = player.currentMediaTime ? player.currentMediaTime() : (player.freeBaseMedia || 0)
  const from = seekTarget ?? liveNow
  const next = Math.max(0, player.duration > 0 ? Math.min(player.duration, from + deltaSecs) : from + deltaSecs)
  if (!seekTimer && player.canInstantInBufferSeek?.(next)) {
    seekTarget = null
    seekTo(next)
    return
  }
  seekTarget = next
  showStatus('Seeking to ' + fmtClock(seekTarget))
  clearTimeout(seekTimer)
  seekTimer = setTimeout(() => { const t = seekTarget; seekTarget = null; seekTimer = 0; seekTo(t) }, 120)
}
$('pBackBtn').onclick = () => { ensureAudioRunning(player); nudge(-10) }
$('pFwdBtn').onclick = () => { ensureAudioRunning(player); nudge(10) }
$('pFsBtn').onclick = () => {
  ensureAudioRunning(player)
  const m = $('playerModal')
  if (m.classList.contains('mini')) setMiniPlayer(false)
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {})
  else m.requestFullscreen?.().catch(() => {})
}
$('pSeek').onpointermove = ev => {
  const t = pointerSeekTime($('pSeek'), ev)
  if (t >= 0) prewarmSeek(t, false)
}
$('pSeek').onpointerdown = ev => {
  if (player) player.seeking = true
  const t = pointerSeekTime($('pSeek'), ev)
  if (t >= 0) prewarmSeek(t, true)
}
$('pSeek').onpointerup = () => {
  if (player) player.seeking = false
}
$('pSeek').onpointercancel = () => {
  if (player) player.seeking = false
}
$('pSeek').onchange = () => {
  if (!player) return
  player.seeking = false
  if (player.duration > 0) seekTo((Number($('pSeek').value) / 1000) * player.duration)
}
$('pMiniSeek').onpointermove = ev => {
  const t = pointerSeekTime($('pMiniSeek'), ev)
  if (t >= 0) prewarmSeek(t, false)
}
$('pMiniSeek').onpointerdown = ev => {
  if (player) player.seeking = true
  const t = pointerSeekTime($('pMiniSeek'), ev)
  if (t >= 0) prewarmSeek(t, true)
}
$('pMiniSeek').onpointerup = () => {
  if (player) player.seeking = false
}
$('pMiniSeek').onpointercancel = () => {
  if (player) player.seeking = false
}
$('pMiniSeek').onchange = () => {
  if (!player) return
  player.seeking = false
  if (player.duration > 0) seekTo((Number($('pMiniSeek').value) / 1000) * player.duration)
}
if ($('pQualSel')) {
  $('pQualSel').onchange = () => {
    if (!player || !playerEntry || !playerEntry._discoverWatch) return
    const dw = playerEntry._discoverWatch
    const qualId = $('pQualSel').value
    const at = player.currentMediaTime ? player.currentMediaTime() : (player.freeBaseMedia || 0)
    const picked = (dw.qualities || []).find(q => String(q.id) === String(qualId))
    if (picked && picked.streamUrl) {
      const nextEntry = {
        ...playerEntry,
        streamUrl: picked.streamUrl,
        _discoverWatch: { ...dw, selectedQuality: picked.id, streamUrl: picked.streamUrl }
      }
      openPlayer(nextEntry, at)
      return
    }
    openDiscoverWatch(dw.webpageUrl || playerEntry.id, dw._meta || {}, at, qualId, { keepQueue: true })
  }
}
$('pAudioSel').onchange = () => {
  if (!player) return
  player.trackRevert = player.trackRevert || { audioStream: player.audioStream, subStream: player.subStream }
  player.audioStream = Number($('pAudioSel').value)
  player.useMseAudio = Boolean(player.useMse && player.mseAudioSupported && player.audioStream >= 0)
  seekTo(player.currentMediaTime ? player.currentMediaTime() : (player.freeBaseMedia || 0), { forceFull: true })
}
$('pSubSel').onchange = () => {
  if (!player) return
  player.subBackfillPending = false
  const prevSub = player.subStream
  player.subStream = Number($('pSubSel').value)
  for (const c of player.subCues) { c.closed = true; try { c.bitmap?.close?.() } catch {} }
  player.subCues.length = 0
  player.lastSubBmp = null
  player.lastSubRect = null
  $('pSubText').textContent = ''
  const sc = $('pSubCanvas')
  if (sc && sc.width > 0 && sc.height > 0) sc.getContext('2d')?.clearRect(0, 0, sc.width, sc.height)
  if (sc?.style) sc.style.visibility = 'hidden'
  if (sc) {
    sc.width = 0
    sc.height = 0
  }
  const now = player.currentMediaTime ? player.currentMediaTime() : (player.freeBaseMedia || 0)
  if (player.manifest && player.primed && player.worker) {
    player.worker.postMessage({ cmd: 'setSub', seq: player.seq, subStream: player.subStream, time: now })
    return
  }
  player.trackRevert = player.trackRevert || { audioStream: player.audioStream, subStream: prevSub }
  seekTo(now, { forceFull: true })
}
$('pMuteBtn').onclick = () => {
  const muted = $('pMuteBtn').dataset.muted === '1' ? '0' : '1'
  $('pMuteBtn').dataset.muted = muted
  $('pMuteBtn').textContent = muted === '1' ? 'Unmute' : 'Mute'
  setGainSmooth(player, muted === '1' ? 0 : (Number($('pVol').value) / 100))
  if (muted === '0') ensureAudioRunning(player)
}
$('pVol').oninput = () => {
  $('pMuteBtn').dataset.muted = '0'
  $('pMuteBtn').textContent = 'Mute'
  setGainSmooth(player, Number($('pVol').value) / 100)
  ensureAudioRunning(player)
}
addEventListener('popstate', e => { if (player && !$('playerModal').classList.contains('mini') && !(e.state && e.state.player === playerState)) closePlayer({ keepEntry: true }) })
// The player covers the page like a dialog: Tab walks its controls and comes round, never the page behind.
addEventListener('keydown', ev => {
  if (ev.key !== 'Tab' || !player || overlay) return
  const m = $('playerModal')
  if (m.classList.contains('mini')) return
  const items = [...m.querySelectorAll('button, a[href], select, input, summary, [tabindex]:not([tabindex="-1"])')].filter(shownEl)
  if (!items.length) return
  const i = items.indexOf(document.activeElement)
  if (ev.shiftKey && i <= 0) { ev.preventDefault(); items[items.length - 1].focus() }
  else if (!ev.shiftKey && (i === -1 || i === items.length - 1)) { ev.preventDefault(); items[0].focus() }
})
addEventListener('keydown', ev => {
  if (!player || overlay || ev.altKey || ev.ctrlKey || ev.metaKey || /^(INPUT|SELECT|TEXTAREA)$/.test(ev.target.tagName) || ev.target.isContentEditable) return
  if ($('playerModal').classList.contains('mini') && !$('playerModal').contains(document.activeElement)) return
  if (ev.key === 'Enter') {
    if ($('pUpNext') && !$('pUpNext').hidden) { ev.preventDefault(); $('pUpNextPlayBtn')?.click(); return }
    if ($('pSkipPrompt') && !$('pSkipPrompt').hidden) { ev.preventDefault(); $('pSkipActBtn')?.click(); return }
  }
  if (ev.key === 'Escape') {
    if ($('pSkipPrompt') && !$('pSkipPrompt').hidden) { ev.preventDefault(); $('pSkipDismissBtn')?.click(); return }
    if ($('pUpNext') && !$('pUpNext').hidden) { ev.preventDefault(); $('pUpNextCancelBtn')?.click(); return }
    ev.preventDefault(); if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); else closePlayer()
  }
  else if (ev.key === ' ') { ev.preventDefault(); togglePlay() }
  else if (ev.key === 'ArrowLeft') { ev.preventDefault(); $('pBackBtn').click() }
  else if (ev.key === 'ArrowRight') { ev.preventDefault(); $('pFwdBtn').click() }
  else if (ev.key === 'f' || ev.key === 'F') { ev.preventDefault(); $('pFsBtn').click() }
  else if (ev.key === 'm' || ev.key === 'M') { ev.preventDefault(); $('pMuteBtn').click() }
})
// A hidden tab has no picture to show, but the player keeps its timeline (the Worker owns decode and
// the clock). On return, make the browser's video element play again if it paused it in the
// background; the GL path restarts its render loop from the first clock message of the next frame.
function resyncOnReturn (fromHidden = false) {
  if (!player) return
  const p = player
  const wasHidden = fromHidden || p.windowOccluded
  p.windowOccluded = false
  p.lastTickWall = performance.now()
  if (wasHidden) p.lastDrawWall = p.lastTickWall
  if (p.paused || !p.primed || p.seeking) return
  const audio = p.currentMediaTime ? p.currentMediaTime() : (p.freeBaseMedia || 0)
  if (p.returnSyncPending) {
    if (wasHidden) p.syncWorkerClock?.(audio, true)
    return
  }
  p.suppressStageClickUntil = performance.now() + 900
  if (p.audioCtx?.state === 'suspended') p.audioCtx.resume().catch(() => {})
  if (p.useMse) {
    const v = $('pVideo')
    v.playbackRate = 1
    p.drainMseQueue?.()
    if (p.useMseAudio) p.drainMseAudioQueue?.()
    if (v.paused) v.play().catch(() => {})
  }
  p.returnSyncPending = true
  p.syncWorkerClock?.(audio, true, {
    returnSync: true,
    wasHidden,
    isAvi: p.manifest?.container === 'avi',
    mseBufferedAtAudio: p.useMse ? p.mseBufferedAhead?.(audio) : 0,
    sbUpdating: Boolean(p.sb?.updating || p.mseQueue.length > 0)
  })
  p.pumpPrefetch?.(p)
}
addEventListener('visibilitychange', () => {
  if (!player) return
  const hidden = document.visibilityState !== 'visible'
  if (hidden) {
    const liveNow = player.currentMediaTime ? player.currentMediaTime() : (player.freeBaseMedia || 0)
    player.syncWorkerClock?.(liveNow, !player.paused)
  } else {
    resyncOnReturn(true)
  }
})
addEventListener('focus', () => {
  if (document.visibilityState === 'visible') resyncOnReturn()
})


// Theme follows the device until someone picks dark or light; the choice sticks per browser.
const THEME_KEY = 'peartube-theme'
const THEME_ORDER = ['system', 'dark', 'light']
const themeLabel = mode => mode === 'system' ? 'Theme: follow this device' : 'Theme: ' + mode
function applyTheme (mode) {
  document.documentElement.dataset.theme = mode
  const t = $('themeToggle')
  if (!t) return
  t.setAttribute('aria-label', themeLabel(mode))
  t.title = themeLabel(mode) + ' — click to change'
}
applyTheme(document.documentElement.dataset.theme || 'system')
$('themeToggle').onclick = () => {
  const now = document.documentElement.dataset.theme || 'system'
  const next = THEME_ORDER[(THEME_ORDER.indexOf(now) + 1) % THEME_ORDER.length]
  try { localStorage.setItem(THEME_KEY, next) } catch {}
  applyTheme(next)
}
</script>
</body>
</html>
`
