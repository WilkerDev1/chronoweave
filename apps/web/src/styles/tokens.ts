// CSS uses --cw- + kebab-case role names. Dimensions are CSS px at 16px root.
export const colors = {
  "light": {
    "primary": "#943B20",
    "onPrimary": "#FFFFFF",
    "primaryContainer": "#FFDBCD",
    "onPrimaryContainer": "#491804",
    "secondary": "#315F4B",
    "onSecondary": "#FFFFFF",
    "secondaryContainer": "#CDEBD7",
    "onSecondaryContainer": "#123727",
    "tertiary": "#765000",
    "onTertiary": "#FFFFFF",
    "tertiaryContainer": "#FFE1A2",
    "onTertiaryContainer": "#402A00",
    "error": "#A32623",
    "onError": "#FFFFFF",
    "errorContainer": "#FFDAD6",
    "onErrorContainer": "#570004",
    "surface": "#FFF8F2",
    "onSurface": "#241C17",
    "onSurfaceVariant": "#574941",
    "surfaceDim": "#E4D8CE",
    "surfaceBright": "#FFF8F2",
    "surfaceContainerLowest": "#FFFFFF",
    "surfaceContainerLow": "#FBF2E9",
    "surfaceContainer": "#F5ECE2",
    "surfaceContainerHigh": "#EFE5DB",
    "surfaceContainerHighest": "#E9DED4",
    "outline": "#796A60",
    "outlineVariant": "#D5C5B9",
    "inverseSurface": "#372F29",
    "inverseOnSurface": "#FBF2E9",
    "inversePrimary": "#FFAF91",
    "surfaceTint": "#943B20",
    "background": "#FFF8F2",
    "onBackground": "#241C17",
    "surfaceVariant": "#E9DED4",
    "shadow": "#000000",
    "scrim": "#000000",
    "focus": "#773017",
    "primaryFixed": "#FFDBCD",
    "primaryFixedDim": "#FFAF91",
    "onPrimaryFixed": "#391000",
    "onPrimaryFixedVariant": "#762909",
    "secondaryFixed": "#CDEBD7",
    "secondaryFixedDim": "#A5D3B7",
    "onSecondaryFixed": "#062116",
    "onSecondaryFixedVariant": "#204634",
    "tertiaryFixed": "#FFE1A2",
    "tertiaryFixedDim": "#F7C464",
    "onTertiaryFixed": "#271900",
    "onTertiaryFixedVariant": "#563800"
  },
  "dark": {
    "primary": "#FFAF91",
    "onPrimary": "#552009",
    "primaryContainer": "#763015",
    "onPrimaryContainer": "#FFDCCC",
    "secondary": "#A5D3B7",
    "onSecondary": "#0D3727",
    "secondaryContainer": "#254D3B",
    "onSecondaryContainer": "#D0EFDA",
    "tertiary": "#F7C464",
    "onTertiary": "#412B00",
    "tertiaryContainer": "#594000",
    "onTertiaryContainer": "#FFE4AC",
    "error": "#FFB4AB",
    "onError": "#690005",
    "errorContainer": "#850C12",
    "onErrorContainer": "#FFDAD6",
    "surface": "#171411",
    "onSurface": "#F5EAE1",
    "onSurfaceVariant": "#D4C3B8",
    "surfaceDim": "#171411",
    "surfaceBright": "#403833",
    "surfaceContainerLowest": "#100E0C",
    "surfaceContainerLow": "#201C19",
    "surfaceContainer": "#26211D",
    "surfaceContainerHigh": "#302A25",
    "surfaceContainerHighest": "#3B342E",
    "outline": "#AC9B90",
    "outlineVariant": "#574B43",
    "inverseSurface": "#F0E6DE",
    "inverseOnSurface": "#372F29",
    "inversePrimary": "#943B20",
    "surfaceTint": "#FFAF91",
    "background": "#171411",
    "onBackground": "#F5EAE1",
    "surfaceVariant": "#3B342E",
    "shadow": "#000000",
    "scrim": "#000000",
    "focus": "#FFC5AA",
    "primaryFixed": "#FFDBCD",
    "primaryFixedDim": "#FFAF91",
    "onPrimaryFixed": "#391000",
    "onPrimaryFixedVariant": "#762909",
    "secondaryFixed": "#CDEBD7",
    "secondaryFixedDim": "#A5D3B7",
    "onSecondaryFixed": "#062116",
    "onSecondaryFixedVariant": "#204634",
    "tertiaryFixed": "#FFE1A2",
    "tertiaryFixedDim": "#F7C464",
    "onTertiaryFixed": "#271900",
    "onTertiaryFixedVariant": "#563800"
  }
} as const
export type Theme = keyof typeof colors
export type ColorRole = keyof typeof colors.light
export const projectSwatches = {
  "light": {
    "copper": "#943B20",
    "forest": "#315F4B",
    "ocean": "#165879",
    "ochre": "#765000",
    "brick": "#972E3F",
    "teal": "#006462",
    "olive": "#535D1C",
    "slate": "#405869"
  },
  "dark": {
    "copper": "#FFAF91",
    "forest": "#A5D3B7",
    "ocean": "#92CDF1",
    "ochre": "#F7C464",
    "brick": "#FFA8B0",
    "teal": "#7AD8CC",
    "olive": "#CAD882",
    "slate": "#B7CCDB"
  }
} as const
export type ProjectColor = keyof typeof projectSwatches.light
export const seriesOrder = ['copper', 'forest', 'ocean', 'ochre', 'brick', 'teal', 'olive', 'slate'] as const satisfies readonly ProjectColor[]
export const chartSeries = {
  light: seriesOrder.map(key => projectSwatches.light[key]),
  dark: seriesOrder.map(key => projectSwatches.dark[key]),
} as const

export const breakpoints = { compact: 0, medium: 600, expanded: 840, wide: 1200 } as const
export const shape = {
  "none": 0,
  "xs": 4,
  "sm": 8,
  "md": 12,
  "lg": 16,
  "lgPlus": 20,
  "xl": 28,
  "xlPlus": 32,
  "xxl": 48,
  "full": 9999
} as const
export const motion = {
  "spatialFast": {
    "ms": 200,
    "easing": "cubic-bezier(.2, .9, .3, 1.12)",
    "dampingRatio": 0.72,
    "stiffness": 1200
  },
  "spatial": {
    "ms": 360,
    "easing": "cubic-bezier(.22, .8, .25, 1.08)",
    "dampingRatio": 0.8,
    "stiffness": 500
  },
  "spatialSlow": {
    "ms": 500,
    "easing": "cubic-bezier(.25, .75, .25, 1.04)",
    "dampingRatio": 0.86,
    "stiffness": 260
  },
  "effectFast": {
    "ms": 120,
    "easing": "cubic-bezier(.2, 0, 0, 1)",
    "dampingRatio": 1,
    "stiffness": 1800
  },
  "effect": {
    "ms": 200,
    "easing": "cubic-bezier(.2, 0, 0, 1)",
    "dampingRatio": 1,
    "stiffness": 800
  },
  "effectSlow": {
    "ms": 300,
    "easing": "cubic-bezier(.2, 0, 0, 1)",
    "dampingRatio": 1,
    "stiffness": 400
  }
} as const
export const fonts = {
  "display": "\"Fraunces\", Georgia, serif",
  "sans": "\"Source Sans 3\", system-ui, sans-serif",
  "mono": "\"IBM Plex Mono\", ui-monospace, monospace"
} as const
// [size, line height, weight, family]
export const typeScale = {
  displayLarge: [57,64,740,"display"],
  displayMedium: [45,52,720,"display"],
  displaySmall: [36,44,720,"display"],
  headlineLarge: [32,40,700,"sans"],
  headlineMedium: [28,36,700,"sans"],
  headlineSmall: [24,32,680,"sans"],
  titleLarge: [22,28,660,"sans"],
  titleMedium: [16,24,650,"sans"],
  titleSmall: [14,20,650,"sans"],
  bodyLarge: [16,24,430,"sans"],
  bodyMedium: [14,20,430,"sans"],
  bodySmall: [12,16,450,"sans"],
  labelLarge: [14,20,650,"sans"],
  labelMedium: [12,16,650,"sans"],
  labelSmall: [11,16,650,"sans"],
} as const

export function calendarBlock(theme: Theme, key: ProjectColor, planned = false) {
  const ink = projectSwatches[theme][key]
  const paper = colors[theme].surface
  return {
    color: planned ? ink : paper,
    backgroundColor: planned ? paper : ink,
    border: planned ? `2px dashed ${ink}` : `2px solid ${ink}`,
    borderRadius: shape.sm,
  } as const
}

