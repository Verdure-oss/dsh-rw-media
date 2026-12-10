window.__ModuleLoader__.load({ id: "dsh-rw-media", factory: (require) => {
var module = { exports: {} }; var exports = module.exports;
Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

let react = require("react");

// ── Address parsing ───────────────────────────────────────────────────────────
// The sidebar opens a file by asking the tab registry to `claim(address)`, and
// the winner is the registration whose matched pattern is LONGEST (see
// SidebarRightTabRegistry.candidates). dsh-remote claims
// `dsh-resource://file/session/**` for its text editor, which answers a video
// with "请用下载查看". Claiming the media extensions with a longer pattern is
// therefore the whole mechanism this plugin needs on the client side — no
// monkey-patching of either plugin.

const CORE_FILE_PREFIX = "dsh-resource://file/";
const REMOTE_FILE_PREFIX = "dsh-resource://dsh-remote/";

/** Media extensions this plugin claims. Mirrored by the host's MIME table. */
const VIDEO_EXTS = ["mp4", "webm", "mov", "m4v", "ogv"];
const AUDIO_EXTS = ["mp3", "wav", "m4a", "flac", "aac", "opus", "ogg"];
const ALL_EXTS = VIDEO_EXTS.concat(AUDIO_EXTS);

/**
 * The patterns that claim media addresses.
 *
 * dsh-remote's explorer does NOT mint `dsh-resource://file/session/**` for the
 * files it lists; it mints `dsh-resource://dsh-remote/<sessionId>/<encodedPath>`
 * and registers `dsh-resource://dsh-remote/**` for its editor. So the claim has
 * to be made on BOTH address shapes.
 *
 * On each shape the pattern is `***{,/**\/*}` appended to the incumbent's, and
 * that suffix is doing two jobs:
 *
 *  - REGISTRY RANK. `SidebarRightTabRegistry.candidates` sorts by
 *    `matcher.pattern.length` before registration order, so a pattern that
 *    merely MATCHES does not win — it has to be the longer STRING. This suffix
 *    takes the remote claim from 28 to 36 characters, past dsh-remote's 28, and
 *    the core claim from 30 to 38, past its 30.
 *  - MATCHING EVERY SHAPE. `**` alone does not match an address carrying
 *    `?query`; the `/**\/*` alternative covers deep paths and the empty
 *    alternative covers everything `**` already did. Between them every media
 *    address dsh-remote can mint matches.
 *
 * The patterns therefore match non-media files too; the extension filter lives
 * in `canOpen`, which the registry runs BEFORE accepting a candidate, so an
 * unclaimed file still falls through to dsh-remote's own editor.
 */
const SUFFIX = "{,/**/*}";
const CORE_MEDIA_PATTERN = `${CORE_FILE_PREFIX}session/**${SUFFIX}`;
const REMOTE_MEDIA_PATTERN = `${REMOTE_FILE_PREFIX}**${SUFFIX}`;
const MEDIA_PATTERNS = [CORE_MEDIA_PATTERN, REMOTE_MEDIA_PATTERN];

const KIND = "rw-media";

/** Read either address shape back into `{ sessionId, path }`. */
function parseFileAddress(address) {
  if (typeof address !== "string") return undefined;
  const end = address.search(/[?#]/);
  const clean = end === -1 ? address : address.slice(0, end);

  if (clean.startsWith(REMOTE_FILE_PREFIX)) {
    // `dsh-resource://dsh-remote/<sessionId>/<encodeURIComponent(path)>`, the
    // exact grammar dsh-remote's own remoteFilePath() decodes.
    const body = clean.slice(REMOTE_FILE_PREFIX.length);
    const slash = body.indexOf("/");
    if (slash <= 0) return undefined;
    const id = body.slice(0, slash);
    const encoded = body.slice(slash + 1);
    if (encoded === "") return undefined;
    try {
      return { sessionId: decodeURIComponent(id), path: decodeURIComponent(encoded) };
    } catch {
      return undefined;
    }
  }

  if (clean.startsWith(CORE_FILE_PREFIX)) {
    const body = clean.slice(CORE_FILE_PREFIX.length);
    const parts = body.split("/");
    if (parts[0] !== "session") return undefined;
    const id = parts[1];
    const segments = parts.slice(2);
    if (id === undefined || id === "" || segments.length === 0) return undefined;
    try {
      return { sessionId: decodeURIComponent(id), path: segments.map(decodeURIComponent).join("/") };
    } catch {
      return undefined;
    }
  }

  return undefined;
}

function extensionOf(file) {
  const match = /\.([A-Za-z0-9]+)$/.exec(String(file || ""));
  return match === null ? "" : match[1].toLowerCase();
}

function isVideo(file) {
  return VIDEO_EXTS.includes(extensionOf(file));
}

/**
 * Whether this plugin should own the address.
 *
 * `canOpen` runs on every routing decision, so it stays pure and cheap: no
 * network, no filesystem, no service lookup. The host is the one that refuses a
 * session it cannot bind; claiming here only decides WHO renders.
 */
function canOpen(address) {
  const parsed = parseFileAddress(address);
  if (parsed === undefined) return false;
  return ALL_EXTS.includes(extensionOf(parsed.path));
}

function titleOf(address) {
  const parsed = parseFileAddress(address);
  if (parsed === undefined) return "媒体";
  const parts = parsed.path.split(/[\\/]/);
  return parts[parts.length - 1] || "媒体";
}

/** The streaming URL for one address, served by this plugin's host half. */
function streamUrlFor(parsed) {
  const query = new URLSearchParams();
  query.set("sessionId", parsed.sessionId);
  query.set("path", parsed.path);
  return `/rw-media?${query.toString()}`;
}

// ── The tab body ──────────────────────────────────────────────────────────────

const containerStyle = {
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  width: "100%",
  height: "100%",
  minHeight: 0,
  background: "#000",
  overflow: "hidden",
};

const mediaStyle = {
  width: "100%",
  height: "100%",
  minHeight: 0,
  objectFit: "contain",
  background: "#000",
  outline: "none",
};

const noteStyle = {
  padding: "16px",
  fontSize: "12px",
  lineHeight: 1.6,
  color: "var(--dsw-alias-label-secondary, #A6B2C7)",
  textAlign: "center",
  whiteSpace: "pre-wrap",
};

function MediaTab(props) {
  const info = props.useTabInfo();
  const address = info.tab.navigation.address;
  const parsed = parseFileAddress(address);
  const url = parsed === undefined ? "" : streamUrlFor(parsed);
  const video = parsed !== undefined && isVideo(parsed.path);
  const [error, setError] = react.useState("");

  react.useEffect(() => {
    setError("");
  }, [url]);

  if (parsed === undefined) {
    return react.createElement("div", { style: noteStyle }, "无法解析这个文件地址。");
  }

  const onError = () => {
    setError(
      "无法播放这个文件。\n" +
      "可能的原因：远程机不可达、SSH 凭据失效，或该格式浏览器不支持。\n" +
      "目标：" + parsed.path
    );
  };

  const media = video
    ? react.createElement("video", {
        key: url,
        src: url,
        controls: true,
        preload: "metadata",
        playsInline: true,
        style: mediaStyle,
        onError,
      })
    : react.createElement("audio", {
        key: url,
        src: url,
        controls: true,
        preload: "metadata",
        style: { width: "100%" },
        onError,
      });

  return react.createElement(
    "div",
    { style: containerStyle },
    media,
    error === "" ? null : react.createElement("div", { style: noteStyle }, error)
  );
}

function MediaTitle(props) {
  const info = props.useTabInfo();
  return react.createElement(react.Fragment, null, titleOf(info.tab.navigation.address));
}

// ── Registration ──────────────────────────────────────────────────────────────

const inject = ["sidebarRightTabs", "slots"];

function apply(ctx) {
  const disposers = [];

  // The type claim. `priority` is deliberately omitted: the default band is
  // `extension`, which is where dsh-remote's claim lives too, so the ranking
  // falls through to the pattern length this plugin wins on.
  disposers.push(
    ctx.sidebarRightTabs.register({
      id: KIND,
      kind: KIND,
      keepMounted: true,
      patterns: MEDIA_PATTERNS,
      canOpen,
      title: titleOf,
    })
  );

  disposers.push(
    ctx.slots.inject("sidebar.right.pane.tab", () =>
      ctx.slots.register({ name: "sidebar.right.pane.tab", key: KIND }, MediaTab)
    )
  );
  disposers.push(
    ctx.slots.inject("sidebar.right.pane.tab.title", () =>
      ctx.slots.register({ name: "sidebar.right.pane.tab.title", key: KIND }, MediaTitle)
    )
  );

  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose();
      } catch {
        /* already released */
      }
    }
  };
}

exports.apply = apply;
exports.inject = inject;
return module.exports; } });
