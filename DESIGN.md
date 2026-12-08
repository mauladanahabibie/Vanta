---
version: alpha
name: Danzz Computer
description: Precision Instrument desktop automation workbench for technical operators.
colors:
  background: "#F6F5F1"
  surface: "#FFFFFF"
  surface-alt: "#EDEAE2"
  primary: "#16181D"
  secondary: "#4E5461"
  tertiary: "#B8381B"
  background-dark: "#111317"
  surface-dark: "#181B20"
  surface-alt-dark: "#21252C"
  primary-dark: "#ECEEF2"
  secondary-dark: "#A3AAB8"
  tertiary-dark: "#E05A36"
  accent-text-dark: "#F0714F"
typography:
  h1:
    fontFamily: IBM Plex Sans
    fontSize: 1.75rem
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: "-0.02em"
  h2:
    fontFamily: IBM Plex Sans
    fontSize: 1.125rem
    fontWeight: 600
    lineHeight: 1.3
    letterSpacing: "-0.01em"
  body-md:
    fontFamily: IBM Plex Sans
    fontSize: 0.9375rem
    fontWeight: 400
    lineHeight: 1.5
  label-sm:
    fontFamily: IBM Plex Sans
    fontSize: 0.75rem
    fontWeight: 500
    lineHeight: 1.2
    letterSpacing: "0.02em"
  mono-sm:
    fontFamily: IBM Plex Mono
    fontSize: 0.8125rem
    fontWeight: 400
    lineHeight: 1.45
  mono-xs:
    fontFamily: IBM Plex Mono
    fontSize: 0.75rem
    fontWeight: 400
    lineHeight: 1.4
rounded:
  sm: 4px
  md: 6px
  lg: 8px
spacing:
  xs: 4px
  sm: 8px
  md: 16px
  lg: 24px
components:
  page-canvas:
    backgroundColor: "{colors.background}"
    textColor: "{colors.primary}"
    typography: "{typography.body-md}"
    padding: "{spacing.lg}"
  page-canvas-dark:
    backgroundColor: "{colors.background-dark}"
    textColor: "{colors.primary-dark}"
    typography: "{typography.body-md}"
    padding: "{spacing.lg}"
  heading-display:
    backgroundColor: "{colors.background}"
    textColor: "{colors.primary}"
    typography: "{typography.h1}"
  panel-surface:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.primary}"
    typography: "{typography.h2}"
    rounded: "{rounded.md}"
    padding: "{spacing.md}"
  panel-surface-dark:
    backgroundColor: "{colors.surface-dark}"
    textColor: "{colors.primary-dark}"
    typography: "{typography.h2}"
    rounded: "{rounded.md}"
    padding: "{spacing.md}"
  panel-alt:
    backgroundColor: "{colors.surface-alt}"
    textColor: "{colors.secondary}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.sm}"
    padding: "{spacing.sm}"
  panel-alt-dark:
    backgroundColor: "{colors.surface-alt-dark}"
    textColor: "{colors.secondary-dark}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.sm}"
    padding: "{spacing.sm}"
  button-primary:
    backgroundColor: "{colors.tertiary}"
    textColor: "#FFFFFF"
    typography: "{typography.label-sm}"
    rounded: "{rounded.sm}"
    padding: "{spacing.sm}"
  button-primary-dark:
    backgroundColor: "{colors.tertiary-dark}"
    textColor: "#111317"
    typography: "{typography.label-sm}"
    rounded: "{rounded.sm}"
    padding: "{spacing.sm}"
  link-accent:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.tertiary}"
    typography: "{typography.body-md}"
  link-accent-dark:
    backgroundColor: "{colors.surface-dark}"
    textColor: "{colors.accent-text-dark}"
    typography: "{typography.body-md}"
  code-trace:
    backgroundColor: "{colors.surface-alt}"
    textColor: "{colors.primary}"
    typography: "{typography.mono-sm}"
    rounded: "{rounded.lg}"
    padding: "{spacing.xs}"
  code-trace-dark:
    backgroundColor: "{colors.surface-alt-dark}"
    textColor: "{colors.primary-dark}"
    typography: "{typography.mono-xs}"
    rounded: "{rounded.lg}"
    padding: "{spacing.xs}"
---

## Overview

Reading this as: Local desktop automation workbench for technical operators, in a Precision Instrument style, dial ENERGY 2 / RHYTHM 2 / MOTION 1.

Danzz Computer treats desktop automation as an inspectable instrument rather than a black-box chat toy. Warm paper surfaces in light mode and calibrated slate panels in dark mode frame live screen captures, tool call traces, and approval gates with crisp hierarchy and zero decorative noise.

## Colors

- **Light Canvas (`#F6F5F1`) and Surface (`#FFFFFF`):** Warm technical paper separates the workbench frame from crisp elevated panels and screenshot viewports.
- **Light Surface Alt (`#EDEAE2`):** Recessed background for trace logs, capability badges, and secondary rail regions.
- **Light Ink (`#16181D`) and Muted (`#4E5461`):** High-contrast neutral ink for headings, labels, and secondary metadata.
- **Signal Vermilion (`#B8381B`):** Sole high-emphasis accent for primary actions, active focus indicators, and approval prompts (5.80:1 against `#FFFFFF`).
- **Dark Canvas (`#111317`), Surface (`#181B20`), and Surface Alt (`#21252C`):** Low-glare instrument surfaces tuned for extended desktop monitoring.
- **Dark Ink (`#ECEEF2`) and Muted (`#A3AAB8`):** Legible primary and secondary text across dark panels.
- **Dark Vermilion (`#E05A36`) and Dark Accent Text (`#F0714F`):** Calibrated dark-mode accent pairs maintaining 5.03:1 against `#111317` on filled buttons and 5.90:1 against `#181B20` on text links.

## Typography

`IBM Plex Sans` handles navigation, headers, approval dialogs, and operator prose across `h1`, `h2`, `body-md`, and `label-sm`. `IBM Plex Mono` renders tool names, JSON payloads, coordinates, timestamps, and error codes (`mono-sm`, `mono-xs`) with tabular alignment.

## Layout

A split workbench anchors the operator in a narrow left navigation rail, a central task and live-screen canvas, and an inspectable activity or approval drawer. Spacing uses the 4px-based scale (`xs` 4px, `sm` 8px, `md` 16px, `lg` 24px) to keep dense telemetry scannable without crowding touch or click targets.

## Elevation & Depth

Hierarchy relies on tonal surface steps (`background` to `surface` to `surface-alt`) and crisp 1px borders rather than soft drop shadows. Only transient approval modals or floating command overlays introduce subtle elevation.

## Shapes

Controlled, rectangular radii (`sm` 4px, `md` 6px, `lg` 8px) reinforce the precision instrument character. Interactive controls and status chips stay crisp-edged rather than pill-shaped.

## Components

- `page-canvas` and `page-canvas-dark`: Root viewport frames in light and dark modes.
- `heading-display`: Top-level view header using `h1`.
- `panel-surface` and `panel-surface-dark`: Primary content cards and viewport frames.
- `panel-alt` and `panel-alt-dark`: Recessed metadata strips, capability indicators, and inspector headers.
- `button-primary` and `button-primary-dark`: High-emphasis execution and approval triggers in Signal Vermilion.
- `link-accent` and `link-accent-dark`: Inline actionable links preserving WCAG AA contrast in both themes.
- `code-trace` and `code-trace-dark`: Monospace trace blocks for tool arguments, schema errors, and runtime events.

## Do's and Don'ts

- **Do** validate every color pair across both light and dark themes against WCAG AA (4.5:1 minimum for normal text).
- **Do** use Signal Vermilion sparingly so approval prompts and active execution states stand out immediately.
- **Don't** introduce generic purple/blue gradients, full-page glassmorphism, or decorative glow effects.
- **Don't** present untrusted observation text (OCR, accessibility labels, window titles) with system-trusted styling.
