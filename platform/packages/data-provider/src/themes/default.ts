import type { IThemeRGB } from './types';

/**
 * Default light theme
 * RGB values extracted from the existing CSS variables
 */
export const defaultTheme: IThemeRGB = {
  // Text colors
  'rgb-text-primary': '28 11 61', // #1c0b3d (gray-800)
  'rgb-text-secondary': '78 64 108', // #4e406c (gray-600)
  'rgb-text-secondary-alt': '107 95 134', // #6b5f86 (gray-500)
  'rgb-text-tertiary': '107 95 134', // #6b5f86 (gray-500)
  'rgb-text-muted': '105 110 121', // #696e79 (Click UI text.muted)
  'rgb-badge-label': '28 11 61', // #1c0b3d (gray-800, matching text-primary)
  'rgb-text-warning': '180 83 9', // #b45309 (amber-700)
  'rgb-text-destructive': '185 28 28', // #b91c1c (red-700)
  'rgb-shimmer-base': '28 11 61', // #1c0b3d (gray-800), matching text-primary
  'rgb-shimmer-dip': '129 130 134', // #818286

  // Link and accent colors
  'rgb-link': '37 99 235', // #2563eb (blue-600)
  'rgb-link-hover': '29 78 216', // #1d4ed8 (blue-700)
  'rgb-link-visited': '147 51 234', // #9333ea (purple-600)
  'rgb-link-prose': '37 99 235', // #2563eb (blue-600, matching link)
  'rgb-accent-primary': '106 75 184', // #6a4bb8
  'rgb-accent-primary-hover': '90 66 156', // #5a429c

  // Ring colors
  'rgb-ring-primary': '107 95 134', // #6b5f86 (gray-500)
  'rgb-focus-outline': '0 0 0', // #000000
  'rgb-focus-control': '28 11 61', // #1c0b3d (gray-800)

  // Header colors
  'rgb-header-primary': '255 255 255', // #fff (white)
  'rgb-header-hover': '246 242 253', // #f6f2fd (gray-50)
  'rgb-header-button-hover': '246 242 253', // #f6f2fd (gray-50)

  // Surface colors
  'rgb-surface-active': '239 233 255', // #efe9ff (gray-100)
  'rgb-surface-active-alt': '230 221 245', // #e6ddf5 (gray-200)
  'rgb-surface-hover': '230 221 245', // #e6ddf5 (gray-200)
  'rgb-surface-hover-alt': '208 196 232', // #d0c4e8 (gray-300)
  'rgb-surface-pressed': '230 221 245', // #e6ddf5 (gray-200), the hover fill
  'rgb-surface-composer-hover': '230 221 245', // #e6ddf5 (gray-200)
  'rgb-surface-primary': '255 255 255', // #fff (white)
  'rgb-chart-widget-surface': '255 255 255', // #fff (matching surface-primary)
  'rgb-chart-widget-stroke': '230 221 245', // #e6ddf5 (gray-200, matching border-light)
  'rgb-surface-primary-alt': '246 242 253', // #f6f2fd (gray-50)
  'rgb-surface-primary-contrast': '239 233 255', // #efe9ff (gray-100)
  'rgb-surface-secondary': '246 242 253', // #f6f2fd (gray-50)
  'rgb-surface-secondary-alt': '230 221 245', // #e6ddf5 (gray-200)
  'rgb-surface-tertiary': '239 233 255', // #efe9ff (gray-100)
  'rgb-surface-tertiary-alt': '255 255 255', // #fff (white)
  'rgb-surface-dialog': '255 255 255', // #fff (white)
  'rgb-dialog-title': '28 11 61', // #1c0b3d (gray-800, matching text-primary)
  'rgb-surface-overlay': '60 46 92', // #3c2e5c (gray-650)
  'rgb-surface-media-overlay': '0 0 0', // #000 (black, over the user's media in both modes)
  'rgb-text-on-media': '255 255 255', // #fff (white)
  'rgb-surface-media-chip': '255 255 255', // #fff (white), carried at 0.75 alpha
  'rgb-surface-submit': '59 10 143', // #3b0a8f (violet profond, charte d’accès)
  'rgb-surface-submit-hover': '42 7 114', // #2a0772
  'rgb-surface-destructive': '185 28 28', // #b91c1c (red-700)
  'rgb-surface-destructive-hover': '153 27 27', // #991b1b (red-800)
  'rgb-surface-chat': '255 255 255', // #fff (white)
  'rgb-surface-code': '246 242 253', // #f6f2fd (gray-50)
  'rgb-surface-code-body': '255 255 255', // #fff (white)
  'rgb-surface-code-inline': '230 221 245', // #e6ddf5 (gray-200)
  'rgb-prose-bullet': '208 196 232', // #d0c4e8 (gray-300)
  'rgb-prose-quote-bar': '208 196 232', // #d0c4e8 (gray-300)
  'rgb-surface-qr': '255 255 255', // #fff (white)
  'rgb-surface-inverted': '24 15 46', // #180f2e (gray-850)
  'rgb-surface-inverted-hover': '42 26 77', // #2a1a4d (gray-700)
  'rgb-surface-inverted-pressed': '42 26 77', // #2a1a4d (gray-700), the hover fill
  'rgb-button-primary': '24 15 46', // #180f2e (gray-850, matching surface-inverted)
  'rgb-button-primary-hover': '42 26 77', // #2a1a4d (gray-700, matching surface-inverted-hover)
  'rgb-text-inverted': '255 255 255', // #fff (white)
  'rgb-surface-fixed': '255 255 255', // #fff (white) — same in light + dark
  'rgb-surface-fixed-hover': '239 233 255', // #efe9ff (gray-100) — same in light + dark
  'rgb-text-fixed': '28 11 61', // #1c0b3d (gray-800) — same in light + dark

  // Border colors
  'rgb-border-light': '230 221 245', // #e6ddf5 (gray-200)
  'rgb-border-medium': '208 196 232', // #d0c4e8 (gray-300)
  'rgb-border-medium-alt': '208 196 232', // #d0c4e8 (gray-300)
  'rgb-border-heavy': '169 156 200', // #a99cc8 (gray-400)
  'rgb-border-xheavy': '107 95 134', // #6b5f86 (gray-500)
  'rgb-drawer-edge': '246 242 253', // #f6f2fd (gray-50, the drawer's own fill)
  'rgb-border-destructive': '220 38 38', // #dc2626 (red-600)
  'rgb-border-control': '230 221 245', // #e6ddf5 (gray-200), the stock field edge
  'rgb-border-field-focus': '28 11 61', // #1c0b3d (gray-800, matching focus-control)
  'rgb-focus-subtle': '169 156 200', // #a99cc8 (gray-400, matching border-heavy)
  'rgb-field-fill': '255 255 255', // #fff (white, matching surface-primary)
  'rgb-field-text': '28 11 61', // #1c0b3d (gray-800, matching text-primary)
  'rgb-surface-tooltip': '255 255 255', // matching surface-primary
  'rgb-text-tooltip': '28 11 61', // matching text-primary
  'rgb-alert-error-fill': '254 242 242', // matching status-error-subtle
  'rgb-alert-error-border': '252 165 165', // matching status-error-border
  'rgb-surface-canvas': '246 242 253', // matching surface-primary-alt
  'rgb-surface-user-message': '239 233 255', // matching surface-tertiary
  'rgb-surface-card': '246 242 253', // matching surface-secondary
  'rgb-surface-card-hover': '239 233 255', // matching surface-tertiary
  'rgb-surface-nav-hover': '230 221 245', // matching surface-active-alt
  'rgb-surface-nav-selected': '230 221 245', // matching surface-active-alt
  'rgb-surface-tab-selected': '239 233 255', // matching surface-tertiary
  'rgb-surface-menu': '255 255 255', // matching presentation
  'rgb-surface-popover': '255 255 255', // matching surface-primary
  'rgb-border-menu': '230 221 245', // matching border-light
  'rgb-surface-composer': '255 255 255', // matching surface-chat
  'rgb-surface-search': '246 242 253', // matching surface-secondary
  'rgb-surface-sidebar': '246 242 253', // matching surface-primary-alt
  'rgb-surface-disabled': '239 233 255', // #efe9ff (gray-100)
  'rgb-text-disabled': '169 156 200', // #a99cc8 (gray-400)
  'rgb-border-disabled': '230 221 245', // #e6ddf5 (gray-200)

  // Status colors
  'rgb-status-success': '4 120 87', // #047857 (green-700)
  'rgb-status-success-subtle': '236 253 245', // #ecfdf5 (green-50)
  'rgb-status-success-border': '110 231 183', // #6ee7b7 (green-300)
  'rgb-status-success-strong': '2 133 94', // #02855e
  'rgb-status-info': '37 99 235', // #2563eb (blue-600)
  'rgb-status-info-subtle': '239 246 255', // #eff6ff (blue-50)
  'rgb-status-info-border': '147 197 253', // #93c5fd (blue-300)
  'rgb-status-info-strong': '107 95 134', // #6b5f86 (gray-500)
  'rgb-status-warning': '180 83 9', // #b45309 (amber-700)
  'rgb-status-warning-subtle': '255 251 235', // #fffbeb (amber-50)
  'rgb-status-warning-border': '252 211 77', // #fcd34d (amber-300)
  'rgb-status-warning-strong': '199 82 9', // #c75209
  'rgb-status-error': '185 28 28', // #b91c1c (red-700)
  'rgb-status-error-subtle': '254 242 242', // #fef2f2 (red-50)
  'rgb-status-error-border': '252 165 165', // #fca5a5 (red-300)
  'rgb-status-error-strong': '224 47 31', // #e02f1f
  'rgb-status-neutral': '78 64 108', // #4e406c (gray-600)
  'rgb-status-neutral-subtle': '239 233 255', // #efe9ff (gray-100)
  'rgb-status-neutral-border': '208 196 232', // #d0c4e8 (gray-300)
  /** Verified mark. `blue-600` doubles as `status-info` here, and that is the
   *  point: one blue for "this is informational/first-party", 5.17:1 under the
   *  white label and 4.83:1 against the panel. */
  'rgb-status-verified': '37 99 235', // #2563eb (blue-600)
  'rgb-text-on-status': '255 255 255', // #fff (white)

  // Brand colors
  'rgb-brand-purple': '109 18 224', // #6d12e0 (purple-700)
  'rgb-avatar-fill': '118 83 196', // #7653c4 (the default avatar fill in every bundled theme)
  'rgb-avatar-text': '28 11 61', // #1c0b3d (gray-800, matching text-primary)
  'rgb-avatar-placeholder': '246 242 253', // #f6f2fd (gray-50, matching surface-secondary)
  'rgb-avatar-edge': '240 246 252', // #f0f6fc at 10%, a hairline that only shows against a dark page
  'rgb-illustration-subtle': '175 193 255', // #afc1ff
  'rgb-illustration': '121 137 255', // #7989ff
  'rgb-illustration-strong': '60 70 255', // #3c46ff
  'rgb-scrollbar-thumb': '0 0 0', // #000000
  'rgb-page-canvas': '246 242 253', // #f6f2fd (gray-50, matching surface-primary-alt)
  'rgb-select-fill': '255 255 255', // #ffffff
  'rgb-select-edge': '142 142 160', // #8e8ea0
  'rgb-button-neutral-border': '0 0 0', // #000000 at 10%
  'rgb-button-neutral-text': '64 65 79', // #40414f
  'rgb-button-neutral-hover': '242 237 251', // #f2edfb (gray-20)
  'rgb-link-inline': '0 102 204', // #0066cc
  'rgb-toast-edge': '67 90 111', // #435a6f
  'rgb-stroke-ink': '0 0 0', // #000000 at 10%
  'rgb-file-document': '255 85 136', // #ff5588
  'rgb-file-sheet': '16 163 127', // #10a37f
  'rgb-file-code': '255 110 60', // #ff6e3c
  'rgb-file-artifact': '45 48 92', // #2d305c
  'rgb-file-audio': '255 107 53', // #ff6b35
  'rgb-file-video': '139 92 246', // #8b5cf6
  'rgb-file-generic': '0 0 255', // #0000ff
  'rgb-file-ink': '255 255 255', // #ffffff

  /** Code syntax highlighting, measured against the `surface-code` and `surface-code-body` fills. */
  'rgb-syntax-text': '28 11 61', // #1c0b3d (gray-800)
  'rgb-syntax-comment': '107 95 134', // #6b5f86 (gray-500)
  'rgb-syntax-meta': '78 64 108', // #4e406c (gray-600)
  'rgb-syntax-builtin': '154 103 0', // #9a6700
  'rgb-syntax-keyword': '5 80 174', // #0550ae
  'rgb-syntax-string': '10 123 98', // #0a7b62
  'rgb-syntax-attr': '154 47 106', // #9a2f6a
  'rgb-syntax-title': '180 35 24', // #b42318

  /** Categorical series scale. Steps clear 3:1 against BOTH the popover surface
   *  and the #ececec meter track, with worst adjacent CVD ΔE 12.4 and worst
   *  adjacent normal-vision ΔE 19.0. Slot order is the CVD-safety mechanism:
   *  indigo(8) sits beside green(7) because blue separates from green under
   *  protanopia/deuteranopia where red would not. */
  'rgb-series-1': '5 110 189', // #056ebd (cerulean)
  'rgb-series-2': '233 86 13', // #e9560d (orange)
  'rgb-series-3': '0 148 142', // #00948e (aqua)
  'rgb-series-4': '182 123 5', // #b67b05 (amber)
  'rgb-series-5': '216 90 142', // #d85a8e (magenta)
  'rgb-series-6': '126 35 205', // #7e23cd (violet)
  'rgb-series-7': '1 131 1', // #018301 (green)
  'rgb-series-8': '63 81 181', // #3f51b5 (indigo)
  'rgb-category-icon-1': '5 110 189', // #056ebd (matching series-1)
  'rgb-category-icon-2': '233 86 13', // #e9560d (matching series-2)
  'rgb-category-icon-4': '182 123 5', // #b67b05 (matching series-4)
  'rgb-category-icon-5': '216 90 142', // #d85a8e (matching series-5)
  'rgb-category-icon-6': '126 35 205', // #7e23cd (matching series-6)
  'rgb-category-icon-7': '1 131 1', // #018301 (matching series-7)

  /** Unchecked switch track. 3.03:1 against the white page and the
   *  `surface-primary` thumb, 5.91:1 against the checked `surface-inverted`
   *  track, so the control reads in either state. */
  'rgb-switch-unchecked': '148 148 148', // #949494
  'rgb-switch-thumb': '255 255 255', // #fff (white, matching surface-primary)
  'rgb-checkbox-fill': '255 255 255', // #fff (white, matching surface-primary)
  'rgb-table-header-text': '78 64 108', // #4e406c (gray-600, matching text-secondary)
  'rgb-table-header-fill': '255 255 255', // #fff (white, matching surface-dialog)

  // Presentation
  'rgb-presentation': '255 255 255', // #fff (white)
};
