---
name: visualize
description: "Create visualizations and interactive tools directly in conversation. Proactively use to show how something works; explore 'what happens when', 'what changes', or 'help me understand'; compare or inspect; create simulations, maps, charts, graphs, and mockups. Use standard tools for static scientific figures."
---

# Ovolve Visualize / Sci-Widget

Create dynamic, interactive user interfaces and data visualizations embedded directly into Ovolve chat conversations.

## When to Use

- Proactively use to show how a system works, physics simulations, state machines, and algorithmic steps.
- Create interactive dashboards, live metrics monitors, D3 Cartesian/statistical charts, and financial/resource projections.
- Interactive mockups with adjustable parameters (sliders, toggles, color pickers).
- Do NOT use for static tables (use Markdown tables).
- Do NOT use for static node/edge diagrams (use Mermaid).

## Output Contract

### 1. HTML Fragment File
- Write a clean HTML fragment (do NOT include `<!doctype>`, `<html>`, `<head>`, or `<body>`).
- Write literal markup and keep styles/scripts scoped to the widget container.
- Save the fragment file to `scratch/widgets/<title>.html` or the session output directory using an absolute path.
- Keep fragment size under 1 MB.

### 2. Conversation Directive
In your final assistant response, emit the directive on its own line:

```text
::widget{"path":"<absolute-path>/<title>.html","title":"<Title>"}
```

For full-width or complex comparison panels, add `"mode":"wide"`:

```text
::widget{"path":"<absolute-path>/<title>.html","title":"<Title>","mode":"wide"}
```

(The legacy `::visualize{"path":"..."}` syntax is also supported for compatibility.)

## Runtime API (`window.ovolve`)

The host pre-injects `window.ovolve` before fragment scripts execute:

```javascript
// Read restored state
const savedState = window.ovolve.widgetState;

// Save user interaction snapshot
await window.ovolve.setWidgetState({
  modelContent: { count: 5, series: "CPU" }, // Transmitted to Agent on next turn
  privateContent: { scrollY: 120 }            // Preserved locally only
});

// Trigger a follow-up Agent turn from a button click
await window.ovolve.sendFollowUpMessage({
  prompt: "Explain why memory usage spiked in this scenario",
  title: "Memory Deep-Dive"
});

// Open external links safely
await window.ovolve.openExternal({ href: "https://example.com" });
```

## Styling & Design Tokens

Widgets automatically adopt Ovolve Frosted Glass styling tokens:
- `--background`, `--foreground`, `--card`, `--card-foreground`
- `--primary`, `--primary-foreground`, `--secondary`, `--muted`, `--border`
- `--viz-series-1` through `--viz-series-6` for consistent multi-metric charts

Pre-styled helper classes:
- `.card`: Frosted glass panel with subtle backdrop blur and border.
- `.btn`, `.btn-primary`: Styled tactile action buttons.
- `.form-range`, `.form-label`: Native sliders and labels.
- `.viz-grid`: Responsive multi-column layout.
- `.viz-stat-value`: Highlighted metric numbers with `.tabular-nums`.
