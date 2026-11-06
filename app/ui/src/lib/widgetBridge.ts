// src/lib/widgetBridge.ts
// Sandbox scaffolding and bidirectional MessageChannel bridge for Ovolve in-conversation widgets.

export interface BuildWidgetHtmlOptions {
  fragment: string
  title?: string
  theme: 'light' | 'dark'
  initialState?: Record<string, unknown> | null
}

const WIDGET_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob: data: https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://esm.sh https://unpkg.com",
  "style-src 'unsafe-inline' https://fonts.googleapis.com",
  "img-src blob: data: https:",
  "font-src data: https://fonts.gstatic.com",
  "connect-src blob: data:",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ')

const HOST_BRIDGE_SCRIPT = `
(() => {
  const root = document.documentElement;
  const initialStateEl = document.getElementById("ovolve-widget-initial-state");
  let state = null;
  try {
    state = JSON.parse(initialStateEl?.textContent || "null");
  } catch (e) {}
  initialStateEl?.remove();

  let hostPort = null;
  const pendingStateWrites = new Map();
  let nextStateRequestId = 0;

  const postToHost = (type, payload) => {
    if (hostPort != null) {
      hostPort.postMessage({ type, ...payload });
    }
  };

  const openExternal = ({ href }) => {
    if (globalThis.navigator.userActivation?.isActive === true) {
      postToHost("open-external", { href });
    }
  };

  const sendFollowUpMessage = ({ prompt, title }) => {
    if (globalThis.navigator.userActivation?.isActive === true) {
      postToHost("follow-up", { prompt, title });
    }
    return Promise.resolve();
  };

  const setWidgetState = async (next) => {
    const nextState = typeof next === "function" ? next(state) : next;
    if (!nextState || typeof nextState !== "object" || Array.isArray(nextState)) {
      throw new TypeError("Widget state must be a JSON object");
    }
    const serialized = JSON.stringify(nextState);
    if (new TextEncoder().encode(serialized).length > 16 * 1024) {
      throw new TypeError("Widget state exceeds 16 KiB limit");
    }

    state = nextState;
    globalThis.ovolve.widgetState = state;
    globalThis.dispatchEvent(
      new CustomEvent("ovolve:set_globals", {
        detail: { globals: { widgetState: state } },
      })
    );

    const id = ++nextStateRequestId;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pendingStateWrites.delete(id);
        resolve(); // best effort
      }, 5000);
      pendingStateWrites.set(id, { resolve, reject, timeout });
      postToHost("widget-state-write", { id, state: nextState });
    });
  };

  const sendHeight = () => {
    const h = Math.ceil(
      Math.max(document.body.scrollHeight, document.body.getBoundingClientRect().height, document.documentElement.scrollHeight)
    );
    postToHost("height", { height: h });
  };

  globalThis.ovolve = {
    widgetState: state,
    setWidgetState,
    sendFollowUpMessage,
    openExternal,
    theme: root.dataset.theme || "dark",
  };

  globalThis.addEventListener("message", (event) => {
    if (event.data?.type === "ovolve-widget-initialize" && event.ports?.[0]) {
      hostPort = event.ports[0];
      hostPort.onmessage = (e) => {
        const msg = e.data;
        if (msg?.type === "measure") {
          sendHeight();
        } else if (msg?.type === "theme-change") {
          root.dataset.theme = msg.theme;
          globalThis.ovolve.theme = msg.theme;
          globalThis.dispatchEvent(
            new CustomEvent("ovolve:set_globals", { detail: { globals: globalThis.ovolve } })
          );
        } else if (msg?.type === "widget-state-ack") {
          const req = pendingStateWrites.get(msg.id);
          if (req) {
            clearTimeout(req.timeout);
            pendingStateWrites.delete(msg.id);
            req.resolve();
          }
        }
      };
      hostPort.start();
      sendHeight();
    }
  });

  // Link interception
  globalThis.addEventListener("click", (e) => {
    const a = e.target?.closest?.("a[href]");
    if (!a) return;
    const href = a.getAttribute("href");
    if (!href) return;
    if (href.startsWith("#")) {
      e.preventDefault();
      const target = document.getElementById(href.slice(1));
      if (target) target.scrollIntoView({ behavior: "smooth" });
      return;
    }
    e.preventDefault();
    openExternal({ href });
  });

  new ResizeObserver(sendHeight).observe(document.body);
  window.addEventListener("load", sendHeight);
})();
`

const BASE_STYLES = `
:root {
  --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
:root[data-theme="dark"] {
  --background: #0f1218;
  --foreground: #f3f4f6;
  --card: rgba(26, 32, 44, 0.7);
  --card-foreground: #f3f4f6;
  --popover: #1f2937;
  --popover-foreground: #f9fafb;
  --primary: #3b82f6;
  --primary-foreground: #ffffff;
  --secondary: #27272a;
  --secondary-foreground: #f4f4f5;
  --muted: #1e2430;
  --muted-foreground: #9ca3af;
  --accent: #2563eb;
  --accent-foreground: #ffffff;
  --border: rgba(255, 255, 255, 0.1);
  --input: rgba(255, 255, 255, 0.12);
  --ring: #3b82f6;
  --viz-series-1: #3b82f6;
  --viz-series-2: #10b981;
  --viz-series-3: #f59e0b;
  --viz-series-4: #ec4899;
  --viz-series-5: #8b5cf6;
  --viz-series-6: #06b6d4;
}
:root[data-theme="light"] {
  --background: #ffffff;
  --foreground: #111827;
  --card: rgba(243, 244, 246, 0.85);
  --card-foreground: #111827;
  --popover: #ffffff;
  --popover-foreground: #111827;
  --primary: #2563eb;
  --primary-foreground: #ffffff;
  --secondary: #f4f4f5;
  --secondary-foreground: #18181b;
  --muted: #f3f4f6;
  --muted-foreground: #6b7280;
  --accent: #3b82f6;
  --accent-foreground: #ffffff;
  --border: rgba(0, 0, 0, 0.1);
  --input: rgba(0, 0, 0, 0.12);
  --ring: #2563eb;
  --viz-series-1: #2563eb;
  --viz-series-2: #059669;
  --viz-series-3: #d97706;
  --viz-series-4: #db2777;
  --viz-series-5: #7c3aed;
  --viz-series-6: #0891b2;
}

* {
  box-sizing: border-box;
  margin: 0;
  padding: 0;
}
body {
  font-family: var(--font-sans);
  background-color: transparent;
  color: var(--foreground);
  font-size: 14px;
  line-height: 1.5;
  padding: 12px;
  -webkit-font-smoothing: antialiased;
}

.card {
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 14px;
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1), 0 2px 4px -2px rgba(0, 0, 0, 0.05);
}

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 500;
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--secondary);
  color: var(--secondary-foreground);
  cursor: pointer;
  transition: all 0.15s ease;
}
.btn:hover {
  opacity: 0.9;
}
.btn:active {
  transform: scale(0.98);
}
.btn-primary {
  background: var(--primary);
  color: var(--primary-foreground);
  border-color: var(--primary);
}

.form-range {
  width: 100%;
  accent-color: var(--primary);
  cursor: pointer;
}

.form-label {
  display: block;
  font-size: 12px;
  font-weight: 500;
  color: var(--muted-foreground);
  margin-bottom: 4px;
}

.viz-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
  gap: 10px;
}

.viz-stat-value {
  font-size: 22px;
  font-weight: 600;
  color: var(--foreground);
}

.tabular-nums {
  font-variant-numeric: tabular-nums;
}
`

export function buildWidgetHtml({
  fragment,
  title = 'Interactive Widget',
  theme,
  initialState = null,
}: BuildWidgetHtmlOptions): string {
  const safeState = JSON.stringify(initialState || {}).replaceAll('<', '\\u003c')

  return `<!doctype html>
<html lang="en" data-theme="${theme}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="${WIDGET_CSP}">
  <title>${title}</title>
  <style>${BASE_STYLES}</style>
</head>
<body>
  <script type="application/json" id="ovolve-widget-initial-state">${safeState}</script>
  <script>${HOST_BRIDGE_SCRIPT}</script>
  ${fragment}
</body>
</html>`
}
