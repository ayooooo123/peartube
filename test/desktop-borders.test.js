import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const DESKTOP_SRC = join(process.cwd(), "desktop/src");

function readDesktop(name) {
  return readFileSync(join(DESKTOP_SRC, name), "utf8");
}

function desktopRsFiles() {
  return readdirSync(DESKTOP_SRC)
    .filter((f) => f.endsWith(".rs"))
    .sort();
}

function extractBlock(source, marker, endMarker) {
  const start = source.indexOf(marker);
  assert.ok(start >= 0, `Missing marker: ${marker}`);
  const end = endMarker ? source.indexOf(endMarker, start + marker.length) : -1;
  return source.slice(start, end < 0 ? source.length : end);
}

function findClosingParen(src, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    if (src[i] === "(") depth++;
    else if (src[i] === ")") depth--;
    if (depth === 0) return i + 1;
  }
  return openIdx + 1;
}

test("desktop theme.rs exposes semantic edge helpers, borderless card_surface, FIELD_EDGE input, and retires ad-hoc hairlines", () => {
  const theme = readDesktop("theme.rs");

  for (const snippet of [
    "pub fn divider() -> Hsla",
    "DIVIDER",
    "DIVIDER_ALPHA",
    "pub fn field_edge() -> Hsla",
    "FIELD_EDGE",
    "pub fn art_edge() -> Hsla",
    "ART_EDGE",
    "ART_EDGE_ALPHA",
    "pub fn float_edge() -> Hsla",
    "FLOAT_EDGE",
    "FLOAT_EDGE_ALPHA",
    "pub fn over_video_edge() -> Hsla",
    "OVER_VIDEO_EDGE",
    "OVER_VIDEO_EDGE_ALPHA",
  ]) {
    assert.ok(theme.includes(snippet), `theme.rs must reference ${snippet}`);
  }

  for (const retired of [
    "GLASS_BORDER",
    "HAIRLINE_SUBTLE",
    "HAIRLINE_BRIGHT",
  ]) {
    assert.equal(
      theme.includes(retired),
      false,
      `theme.rs must retire ${retired}`,
    );
  }

  const cardSurface = extractBlock(theme, "pub fn card_surface()", "\n}");
  assert.ok(
    cardSurface.includes("rgb(CARD_ELEVATED)"),
    "card_surface() must default to CARD_ELEVATED",
  );
  assert.doesNotMatch(
    cardSurface,
    /\.border_/,
    "card_surface() must not draw a resting border",
  );

  const applyBlock = extractBlock(theme, "pub fn apply(", "\n}");
  assert.match(
    applyBlock,
    /theme\.input\s*=\s*(?:field_edge\(\)|color\(FIELD_EDGE\))/,
    "theme::apply must wire theme.input to FIELD_EDGE for WCAG 1.4.11 contrast",
  );
  assert.doesNotMatch(
    applyBlock,
    /theme\.input\s*=\s*color\(LINE\)/,
    "theme::apply must not wire theme.input to LINE",
  );
  assert.doesNotMatch(
    applyBlock,
    /theme\.border\s*=\s*color\(LINE\)/,
    "theme::apply must wire theme.border to divider() instead of LINE",
  );
});

test("desktop shared primitives drop resting borders and keep functional edges semantic", () => {
  const receiverScreens = readDesktop("receiver_screens.rs");
  const focusRing = extractBlock(receiverScreens, "pub fn focus_ring(", "\n}");
  assert.ok(
    focusRing.includes("rgb(RING)"),
    "focus_ring(true) must return RING",
  );
  assert.ok(
    focusRing.includes("transparent_black()"),
    "focus_ring(false) must return transparent_black()",
  );
  assert.doesNotMatch(
    focusRing,
    /\bLINE\b/,
    "focus_ring(false) must not return LINE",
  );

  const settings = readDesktop("settings_screen.rs");
  const cardSection = extractBlock(
    settings,
    "pub(crate) fn card_section(",
    "\n}",
  );
  assert.ok(
    cardSection.includes("card_surface()"),
    "settings card_section() must use borderless card_surface()",
  );
  assert.doesNotMatch(
    cardSection,
    /\.border_/,
    "settings card_section() must not draw a resting border",
  );

  const overlays = readDesktop("receiver_overlays.rs");
  const cardBox = extractBlock(overlays, "fn card_box(", "\n}");
  assert.ok(
    cardBox.includes("card_surface()"),
    "receiver card_box() must use borderless card_surface()",
  );
  assert.doesNotMatch(
    cardBox,
    /\.border_/,
    "receiver card_box() must not draw a resting border",
  );

  const sleeves = readDesktop("sleeves.rs");
  const hairline = extractBlock(
    sleeves,
    "pub fn optical_hairline_color()",
    "\n}",
  );
  assert.ok(
    hairline.includes("art_edge()"),
    "optical_hairline_color() must source from generated art_edge()",
  );
  assert.doesNotMatch(
    hairline,
    /0x8c91a0/i,
    "optical_hairline_color() must not hardcode 0x8c91a0",
  );
  const innerFrame = extractBlock(
    sleeves,
    "pub fn optical_inner_frame(",
    "\n}",
  );
  assert.doesNotMatch(
    innerFrame,
    /\.border_/,
    "optical_inner_frame() must not draw a decorative dark inner border stroke",
  );

  const home = readDesktop("home.rs");
  const specPill = extractBlock(home, "fn hero_spec_pill(", "\n}");
  assert.doesNotMatch(
    specPill,
    /\.border_/,
    "hero_spec_pill() must separate by tonal fill without a border",
  );
});

test("desktop/src has zero decorative LINE, retired hairline, or raw white-alpha border_color calls", () => {
  const forbiddenColor =
    /\b(LINE|GLASS_BORDER|HAIRLINE_SUBTLE|HAIRLINE_BRIGHT)\b|hsla\(\s*0\.?0*\s*,\s*0\.?0*\s*,\s*1\.?0*\s*,|0x[fF]{6}\b/;
  const retiredTokens = /\b(GLASS_BORDER|HAIRLINE_SUBTLE|HAIRLINE_BRIGHT)\b/;
  const violations = [];

  for (const file of desktopRsFiles()) {
    const src = readDesktop(file);

    for (const match of src.matchAll(new RegExp(retiredTokens.source, "g"))) {
      const line = src.slice(0, match.index).split("\n").length;
      violations.push(`${file}:${line}: retired token reference ${match[0]}`);
    }

    for (const match of src.matchAll(/\.border_color\s*\(/g)) {
      const end = findClosingParen(src, match.index + match[0].length - 1);
      const callText = src.slice(match.index, end);
      if (!forbiddenColor.test(callText)) continue;
      const line = src.slice(0, match.index).split("\n").length;
      violations.push(
        `${file}:${line}: ${callText.replace(/\s+/g, " ").slice(0, 120)}`,
      );
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Found forbidden desktop border colors or retired hairline tokens:\n${violations.join("\n")}`,
  );
});

test("optical_hairline_color() is restricted to artwork surfaces and rs-no-line-border is enforced at error severity", () => {
  for (const nonArtworkFile of [
    "home.rs",
    "music_player.rs",
    "watch.rs",
    "external_ui.rs",
  ]) {
    const src = readDesktop(nonArtworkFile);
    assert.equal(
      src.includes("optical_hairline_color"),
      false,
      `${nonArtworkFile} must not use optical_hairline_color() on non-artwork chrome`,
    );
  }

  const rule = readFileSync(
    join(process.cwd(), "ast-grep/rules/rs-no-line-border.yml"),
    "utf8",
  );
  assert.match(
    rule,
    /^severity:\s*error$/m,
    "rs-no-line-border.yml must enforce severity: error",
  );
});
