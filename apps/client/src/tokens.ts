export const color = {
  neutralBackground1: "#FFFDF8",
  paper: "#F7F1E7",
  neutralForeground1: "#242923",
  neutralForeground2: "#505B52",
  fieldStroke: "#77766A",
  subtleStroke: "#DED4C6",
  brandBackground: "#234F43",
  brandBackgroundHover: "#1B4136",
  brandBackgroundPressed: "#143129",
  brandBackground2: "#E5EFE8",
  brandForeground: "#234F43",
  reviewBackground: "#F7E5CB",
  reviewForeground: "#694724",
  clay: "#B66046",
  dangerBackground: "#a4262c",
  dangerBackgroundHover: "#8e1e25",
  focusStroke: "#242923",
} as const;

export const space = { xs: 4, s: 8, m: 12, l: 16, xl: 24, xxl: 32 } as const;
export const radius = { medium: 8, large: 14 } as const;

export const webFocus = {
  outlineColor: color.focusStroke,
  outlineStyle: "solid",
  outlineWidth: 2,
  outlineOffset: 2,
} as const;
